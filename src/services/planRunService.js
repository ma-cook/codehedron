import useAuthStore from '../stores/authStore';
import useCodeStore from '../stores/codeStore';
import usePlanStore from '../stores/planStore';
import usePlanRunStore from '../stores/planRunStore';
import useWorkflowStore from '../stores/workflowStore';
import { notify } from '../stores/dialogStore';
import {
  claimNextTaskApi,
  finishTaskApi,
  heartbeatTaskApi,
  releaseTaskApi,
  removeTaskApi,
  deletePlanApi,
  emitPlanTaskUpdated,
  emitPlanDeleted,
} from './planApiService';
import {
  createTicket,
  updateTicket,
  getTickets,
  rejectTicket,
  emitTicketCreated,
  emitTicketUpdated,
} from './workflowService';
import {
  dispatchPlanTask,
  waitForPlanRunWorker,
  getPlanWorkerStatuses,
} from './planWorkerRegistry';
import {
  createPlanPullRequest,
  approveAndMergePlanPullRequest,
  syncPlanPullRequest,
  syncPlanRepoHead,
  closePlanPullRequest,
  refreshRepoContextAfterMerge,
  rebaseTaskPullRequest,
  getDefaultBranch,
} from './planPullRequestService';
import { getBranchRef } from './githubIssuesService';
import { isGithubAuthenticated } from './githubRepoService';
import { buildOrchestratedPlanRunPrompt } from './planExecution';
import { hasSearchReplaceMarkers } from './githubPushService';
import { validateChanges, matchPlanProvider, buildPlaceholderContent } from './context/importValidator';

const REVIEW_POLL_MS = 15_000;
const HEARTBEAT_MS = 20_000;

// One run per plan; plans run concurrently on their own handles.
const activeRuns = new Map();

// Single-line ellipsized snippet of a plan task's text, for gate errors and
// retry prompts that quote which task provides a missing module.
function truncateTaskText(text, max = 90) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

function describeWorkerShortage(spaceId) {
  const statuses = getPlanWorkerStatuses(spaceId);
  if (statuses.length === 0) {
    return 'No configured Code chat window is open. Open one, pick a provider, API key and model, then press Play again.';
  }
  const reasons = statuses.map((status) => {
    const label = `chat ${status.windowId}`;
    switch (status.reason) {
      case 'busy':
        return `${label} is still finishing its response`;
      case 'window closed':
        return `${label} is closed`;
      case 'provider cooldown':
        return `${label}'s provider${status.providerId ? ` (${status.providerId})` : ''} is rate-limited for about ${Math.max(1, Math.round((status.cooldownMs || 0) / 60000))}m`;
      default:
        return status.reason ? `${label} is ${status.reason}` : `${label} is unavailable`;
    }
  });
  return `No idle configured Code chat right now: ${reasons.join('; ')}. Resolve that or open another chat, then press Play again.`;
}

function getRepoCoordinates() {
  const state = useCodeStore.getState();
  const owner = state.selectedRepo?.owner?.login || state.selectedRepo?.owner || state.repoOwner;
  const repo = state.selectedRepo?.name || state.repoName;
  return { owner, repo, state };
}

function applyPlanTask(row) {
  if (!row?.id) return;
  usePlanStore.getState()._applyTaskUpdate(row);
  emitPlanTaskUpdated(row, row.plan_id, row.space_id);
}

function applyWorkflowTicket(ticket) {
  if (!ticket?.id) return;
  useWorkflowStore.getState().updateTicket(ticket);
  emitTicketUpdated(ticket);
}

function sleep(handle, ms) {
  return new Promise((resolve) => {
    if (handle.cancelled) {
      resolve();
      return;
    }
    const id = setTimeout(() => {
      handle.timers.delete(id);
      resolve();
    }, ms);
    handle.timers.set(id, resolve);
  });
}

function clearTimers(handle) {
  for (const [id, resolve] of handle.timers) {
    clearTimeout(id);
    resolve();
  }
  handle.timers.clear();
}

async function syncLatestHead(handle, coordinates, defaultBranch) {
  const { owner, repo } = coordinates;
  if (!handle.baseContextLoaded) {
    const ref = await getBranchRef(undefined, owner, repo, defaultBranch);
    if (ref.ok) {
      await refreshRepoContextAfterMerge({
        spaceId: handle.spaceId,
        owner,
        repo,
        defaultBranch,
        mergeCommitSha: ref.data?.object?.sha || null,
      });
      handle.baseContextLoaded = true;
      handle.baseCommitSha = ref.data?.object?.sha || null;
    }
    return;
  }

  const sha = await syncPlanRepoHead({
    spaceId: handle.spaceId,
    owner,
    repo,
    branch: defaultBranch,
  });
  if (sha) handle.baseCommitSha = sha;
}

async function fetchTickets(spaceId) {
  try {
    const tickets = await getTickets(spaceId);
    useWorkflowStore.getState().setTickets(tickets);
    return tickets;
  } catch (err) {
    console.warn('[PlanRun] Failed to refresh workflow tickets:', err.message);
    return useWorkflowStore.getState().tickets;
  }
}

async function rejectPlanTicket(ticket, reason) {
  if (!ticket?.id) return null;
  try {
    const rejected = await rejectTicket(ticket.id, reason);
    useWorkflowStore.getState().updateTicket(rejected);
    emitTicketUpdated(rejected);
    if (rejected.planTask) applyPlanTask(rejected.planTask);
    return rejected;
  } catch (err) {
    console.warn('[PlanRun] Failed to reject ticket:', err.message);
    return null;
  }
}

async function clearStaleAttemptTickets(handle, coordinates, task) {
  const tickets = await fetchTickets(handle.spaceId);
  const stale = tickets.filter(
    (item) => item.planTaskId === task.id && item.status !== 'merged'
  );

  for (const ticket of stale) {
    if (coordinates.owner && coordinates.repo) {
      await closePlanPullRequest({
        owner: coordinates.owner,
        repo: coordinates.repo,
        ticket,
      });
    }
    if (ticket.status === 'rejected') continue;
    try {
      const updated = await updateTicket(ticket.id, { status: 'rejected' });
      useWorkflowStore.getState().updateTicket(updated);
      emitTicketUpdated(updated);
    } catch (err) {
      console.warn('[PlanRun] Failed to clear a stale ticket:', err.message);
    }
  }
}

async function waitForReviewResolution(handle, coordinates, task, ticketId, defaultBranch) {
  const { owner, repo } = coordinates;
  let mergeError = null;

  while (!handle.cancelled) {
    const tickets = await fetchTickets(handle.spaceId);
    let ticket = tickets.find((item) => item.id === ticketId);
    if (!ticket) {
      throw new Error('The workflow ticket for this plan task no longer exists');
    }

    if (ticket.status === 'rejected') {
      usePlanRunStore.getState().setLastFailedTaskId(handle.planId, task.id);
      await usePlanStore.getState().refreshPlan(handle.planId);
      const failedTask = usePlanStore.getState()
        .getPlanState(handle.planId).tasks
        .find((item) => item.id === task.id);
      throw new Error(failedTask?.lastError || 'The plan task was rejected');
    }

    if (ticket.status === 'to_review' && ticket.githubPrNumber) {
      const sync = await syncPlanPullRequest({ owner, repo, ticket });
      if (sync.ok && sync.state === 'merged') {
        applyWorkflowTicket(sync.ticket);
        if (sync.ticket.planTask) applyPlanTask(sync.ticket.planTask);
        await refreshRepoContextAfterMerge({
          spaceId: handle.spaceId,
          owner,
          repo,
          defaultBranch,
          mergeCommitSha: sync.ticket.githubMergeCommitSha || sync.pr?.merge_commit_sha,
        });
        handle.baseContextLoaded = true;
        return 'merged';
      }
      if (sync.ok && sync.state === 'closed') {
        if (sync.ticket.planTask) applyPlanTask(sync.ticket.planTask);
        usePlanRunStore.getState().setLastFailedTaskId(handle.planId, task.id);
        throw new Error('The pull request was closed without merging');
      }
    }

    if (ticket.status === 'merged') {
      let mergeSha = ticket.githubMergeCommitSha;
      if (ticket.githubPrNumber) {
        const merged = await syncPlanPullRequest({ owner, repo, ticket });
        if (merged.ok && merged.state === 'merged') {
          applyWorkflowTicket(merged.ticket);
          if (merged.ticket.planTask) applyPlanTask(merged.ticket.planTask);
          mergeSha = merged.ticket.githubMergeCommitSha || merged.pr?.merge_commit_sha || mergeSha;
        }
      }
      if (!mergeSha) {
        mergeSha = await syncPlanRepoHead({
          spaceId: handle.spaceId,
          owner,
          repo,
          branch: defaultBranch,
        });
      }
      await refreshRepoContextAfterMerge({
        spaceId: handle.spaceId,
        owner,
        repo,
        defaultBranch,
        mergeCommitSha: mergeSha,
      });
      await usePlanStore.getState().refreshPlan(handle.planId);
      handle.baseContextLoaded = true;
      return 'merged';
    }

    if (ticket.status === 'committed') {
      usePlanRunStore.getState().setStatus(handle.planId, 'running');
      const merged = await approveAndMergePlanPullRequest({ owner, repo, ticket });
      if (merged.ok) {
        applyWorkflowTicket(merged.ticket);
        if (merged.ticket.planTask) applyPlanTask(merged.ticket.planTask);
        await refreshRepoContextAfterMerge({
          spaceId: handle.spaceId,
          owner,
          repo,
          defaultBranch,
          mergeCommitSha: merged.ticket.githubMergeCommitSha,
        });
        handle.baseContextLoaded = true;
        return 'merged';
      }

      // Conflicted merge (405/409): once per task, rebase the task's branch
      // onto the current HEAD — re-applying the ticket's recorded diffs with
      // the edit tool's matcher — and try the merge again. A precise
      // conflict list surfaces when re-application fails, so the waiting
      // state explains exactly what is blocked instead of a generic error.
      let mergeFailure = merged.error;
      if (merged.permanent && !handle.rebaseAttempted.has(task.id)) {
        handle.rebaseAttempted.add(task.id);
        console.warn('[PlanRun] Merge conflicted — attempting rebase of the task branch');
        try {
          const rebased = await rebaseTaskPullRequest({ owner, repo, ticket, defaultBranch });
          if (rebased.ok) {
            const retried = await approveAndMergePlanPullRequest({ owner, repo, ticket });
            if (retried.ok) {
              applyWorkflowTicket(retried.ticket);
              if (retried.ticket.planTask) applyPlanTask(retried.ticket.planTask);
              await refreshRepoContextAfterMerge({
                spaceId: handle.spaceId,
                owner,
                repo,
                defaultBranch,
                mergeCommitSha: retried.ticket.githubMergeCommitSha,
              });
              handle.baseContextLoaded = true;
              return 'merged';
            }
            mergeFailure = retried.error;
          } else {
            mergeFailure = rebased.error;
          }
        } catch (err) {
          mergeFailure = err.message;
        }
      }

      mergeError = mergeFailure;
      usePlanRunStore.getState().setWaitingForPush(handle.planId, task.id, ticket.id, mergeError);
      const sync = await syncPlanPullRequest({ owner, repo, ticket });
      if (sync.ok && sync.state === 'merged') {
        applyWorkflowTicket(sync.ticket);
        if (sync.ticket.planTask) applyPlanTask(sync.ticket.planTask);
        await refreshRepoContextAfterMerge({
          spaceId: handle.spaceId,
          owner,
          repo,
          defaultBranch,
          mergeCommitSha: sync.ticket.githubMergeCommitSha || sync.pr?.merge_commit_sha,
        });
        handle.baseContextLoaded = true;
        return 'merged';
      }
      if (sync.ok && sync.state === 'closed') {
        if (sync.ticket.planTask) applyPlanTask(sync.ticket.planTask);
        usePlanRunStore.getState().setLastFailedTaskId(handle.planId, task.id);
        throw new Error('The pull request was closed without merging');
      }
    } else {
      usePlanRunStore.getState().setWaitingForReview(handle.planId, task.id, ticket.id);
    }

    await sleep(handle, REVIEW_POLL_MS);
  }

  if (mergeError && !handle.cancelled) {
    throw new Error(mergeError);
  }
  return 'stopped';
}

async function releaseClaim(handle, reason) {
  const claim = handle.activeClaim;
  if (!claim) return;
  handle.activeClaim = null;
  try {
    const released = await releaseTaskApi(handle.planId, claim.taskId, {
      claimToken: claim.claimToken,
      error: reason,
    });
    if (released?.task) applyPlanTask(released.task);
  } catch (err) {
    // A 409 means the claim expired during a long round - nothing left to
    // release, so this is expected fallout of a slow turn, not an error.
    if (/409|no longer active/i.test(err?.message || '')) {
      console.log('[PlanRun] Task claim already expired - nothing to release');
    } else {
      console.warn('[PlanRun] Failed to release task claim:', err.message);
    }
  }
}

// Cross-user digest for plan-run prompts: what OTHER users' LLMs on this
// plan have been doing (assignments + recent activity), so concurrent
// workers on different browsers don't duplicate each other's effort.
function buildSharedContextNote(planId) {
  try {
    const store = usePlanStore.getState();
    const ownUser = useAuthStore.getState().getUser();
    const ownUserId = ownUser?.uid || ownUser?.sub || 'anonymous';
    const assignments = (store.assignmentsByPlan[planId] || [])
      .filter((a) => a.userId !== ownUserId);
    const activity = (store.activityByPlan[planId] || [])
      .filter((a) => a.userId !== ownUserId)
      .slice(0, 8);
    if (assignments.length === 0 && activity.length === 0) return null;
    const lines = [];
    if (assignments.length > 0) {
      lines.push(
        `Assigned LLMs: ${assignments.map((a) => `${a.userName}${a.model ? ` (${a.model})` : ''}`).join(', ')}`
      );
    }
    const describe = (a) => {
      switch (a.kind) {
        case 'assigned': return 'was assigned to this plan';
        case 'prompt': return `asked: "${a.detail || ''}"`;
        case 'task_claimed': return `started task "${a.detail || ''}"`;
        case 'task_completed': return `completed task "${a.detail || ''}"`;
        case 'file_edited': return `edited ${a.detail || 'a file'}`;
        default: return a.kind;
      }
    };
    for (const a of activity) {
      lines.push(`- ${a.userName || 'an LLM'} ${describe(a)}`);
    }
    return lines.join('\n');
  } catch {
    return null;
  }
}

async function executeTask(handle, coordinates, task) {
  const { owner, repo } = coordinates;
  const planState = usePlanStore.getState().getPlanState(handle.planId);
  const plan = planState.plan;
  const auth = useAuthStore.getState().authState;
  const user = auth.user;
  // Remaining tasks give the worker awareness of what LATER tasks will
  // create, so it never imports a module that only a future task provides.
  // On a retry, the failed attempt's recorded error is fed back so the
  // worker fixes the actual cause instead of repeating it blind.
  const remainingTasks = (planState.tasks || [])
    .filter((t) => t.id !== task.id && t.status === 'todo')
    .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  const isRetry = handle.claimIsRetry === true;
  const previousError = isRetry ? (handle.lastTaskError || null) : null;
  const prompt = buildOrchestratedPlanRunPrompt(
    plan,
    task,
    buildSharedContextNote(handle.planId),
    { remainingTasks, previousError }
  );

  usePlanRunStore.getState().setStatus(handle.planId, 'running');
  usePlanRunStore.getState().setCurrentTask(handle.planId, task.id);

  let ticket = null;
  try {
    await clearStaleAttemptTickets(handle, coordinates, task);
    ticket = await createTicket({
      spaceId: handle.spaceId,
      userId: user?.uid || user?.sub,
      userName: user?.name || user?.email || 'Anonymous',
      userPicture: user?.picture || null,
      promptPreview: task.text.slice(0, 120),
      promptFull: prompt,
      planTaskId: task.id,
    });
    emitTicketCreated(ticket);
    usePlanRunStore.getState().setCurrentTask(handle.planId, task.id, ticket.id);

    // The chat window bound to this plan gets first claim on the task; when
    // it is busy or rate-limited the next available window takes over.
    const worker = await waitForPlanRunWorker(handle.spaceId, handle.boundWindowId);
    if (!worker) {
      throw new Error(describeWorkerShortage(handle.spaceId));
    }
    handle.activeWorker = worker;

    await syncLatestHead(handle, coordinates, handle.defaultBranch);

    const heartbeat = setInterval(() => {
      heartbeatTaskApi(handle.planId, task.id, handle.activeClaim?.claimToken).catch(() => {});
    }, HEARTBEAT_MS);

    let result;
    try {
      result = await dispatchPlanTask(worker, {
        task,
        prompt,
        ticket,
        spaceId: handle.spaceId,
      });
    } finally {
      clearInterval(heartbeat);
      handle.activeWorker = null;
    }

    if (handle.cancelled || result?.aborted) {
      await rejectPlanTicket(result?.ticket || ticket, 'Plan run stopped');
      await releaseClaim(handle, 'Plan run stopped');
      return 'stopped';
    }

    if (!result?.ok) {
      throw new Error(result?.error || 'The LLM did not complete the task');
    }

    let newChanges = (result.newChanges || []).filter(
      (change) => change.filePath && typeof change.proposed === 'string'
    );
    if (newChanges.length === 0 || !result.hasCode) {
      throw new Error('The LLM did not generate any file changes');
    }

    const unapplied = newChanges.find(
      (change) => change.isWholeFileProposal || hasSearchReplaceMarkers(change.proposed)
    );
    if (unapplied) {
      throw new Error(`Generated changes for ${unapplied.filePath} did not apply cleanly`);
    }

    // Import gate — the last check before a PR is created. Every relative or
    // aliased import must resolve to a repo file or a file this task creates,
    // and named imports must exist in their target's exports. Imports whose
    // modules a LATER plan task provides are SELF-HEALING: the gate
    // deterministically generates placeholder modules (throwing stub exports)
    // and includes them in the PR, so the run never stalls on them and the
    // app builds after every task — the providing task replaces each
    // placeholder per its task text. Hard failure is reserved for the two
    // cases where a stub would be wrong: a module the CURRENT task itself
    // provides (stubbing it would silently ship an incomplete task with
    // nothing scheduled to replace it) and a module no plan task provides
    // (a hallucinated path).
    const codeState = useCodeStore.getState();
    const gateValidation = () => validateChanges({
      changes: newChanges.map((change) => ({
        filePath: change.filePath,
        proposed: change.proposed,
      })),
      fileTree: codeState.repoFileTree || [],
      repoFileContents: codeState.repoFileContents || {},
    });
    let importReport = gateValidation();
    if (importReport.errors.length > 0) {
      const planTasks = (planState.tasks || []);
      const unresolved = importReport.errors.filter(
        (e) => e.kind === 'unresolved' || e.kind === 'unresolved-package'
      );
      const existingPaths = new Set(newChanges.map((change) => change.filePath));
      const blockers = [];
      // Placeholder specs grouped by target path so multiple consumers of
      // the same missing module get ONE placeholder exporting the union of
      // their named imports.
      const placeholderSpecs = new Map();
      for (const e of unresolved) {
        const provider = matchPlanProvider(e.specifier, e.file, planTasks);
        // Self-healing: later (todo) task provides the module → generate a
        // placeholder now so this task's PR builds. Current-task and
        // no-provider imports remain hard blockers.
        if (provider && provider.status !== 'working_on' && provider.candidatePath) {
          if (existingPaths.has(provider.candidatePath)) continue;
          const spec = placeholderSpecs.get(provider.candidatePath);
          if (spec) {
            spec.names = [...new Set([...spec.names, ...(e.names || [])])];
            spec.hasDefault = spec.hasDefault || !!e.hasDefault;
          } else {
            placeholderSpecs.set(provider.candidatePath, {
              names: [...(e.names || [])],
              hasDefault: !!e.hasDefault,
              provider,
            });
          }
          continue;
        }
        if (provider) {
          blockers.push(
            `- ${e.message}\n  → This module is part of YOUR CURRENT task ("${truncateTaskText(provider.text)}") — create the real implementation with write before finishing. A placeholder is not acceptable here: nothing later replaces it.`
          );
          continue;
        }
        blockers.push(
          `- ${e.message}\n  → No repo file, no file created this run, and no plan task provides it: create the module in this task, or import something that exists.`
        );
      }

      const placeholders = [];
      for (const [path, spec] of placeholderSpecs) {
        const { filePath, content } = buildPlaceholderContent({
          filePath: path,
          names: spec.names,
          hasDefault: spec.hasDefault,
          providerText: spec.provider.text,
        });
        if (!existingPaths.has(filePath)) {
          existingPaths.add(filePath);
          placeholders.push({ filePath, content });
        }
      }

      if (placeholders.length > 0) {
        newChanges = [
          ...newChanges,
          ...placeholders.map(({ filePath, content }) => ({
            filePath,
            original: null,
            proposed: content,
            isWholeFileProposal: false,
            action: 'create',
            request: task.text,
          })),
        ];
        console.log(
          `[PlanRun] Import gate auto-created ${placeholders.length} placeholder module(s): ${placeholders.map((p) => p.filePath).join(', ')}`
        );
        notify(
          `Delivery auto-created ${placeholders.length} placeholder module${placeholders.length !== 1 ? 's' : ''} for imports provided by later plan tasks (${placeholders.map((p) => p.filePath).join(', ')}). The providing tasks will replace them.`,
          { type: 'info', title: 'Placeholders added', duration: 5000 }
        );
        // Re-validate with the placeholders in the change set — their stub
        // exports must actually satisfy the consumers' named imports.
        importReport = gateValidation();
      }

      const remaining = importReport.errors.filter(
        (e) => e.kind === 'unresolved' || e.kind === 'unresolved-package'
      );
      // Any unresolved import that could NOT be self-healed (current-task or
      // no-provider) plus any named-import mismatch still standing.
      const stillBlocking = [
        ...blockers,
        ...remaining.map((e) => {
          const provider = matchPlanProvider(e.specifier, e.file, planTasks);
          if (provider && provider.status !== 'working_on' && provider.candidatePath) {
            return `- ${e.message}\n  → The auto-generated placeholder for this import does not satisfy it (check the exported names).`;
          }
          return `- ${e.message}`;
        }),
        ...importReport.errors
          .filter((e) => e.kind === 'named')
          .slice(0, 4)
          .map((e) => `- ${e.message}`),
      ];
      if (stillBlocking.length > 0) {
        throw new Error(
          `The generated code contains imports that do not resolve — fix them before delivery:\n${stillBlocking.slice(0, 8).join('\n')}`
        );
      }
    }

    const files = newChanges.map((change) => ({
      path: change.filePath,
      content: change.proposed,
    }));
    const diffs = newChanges.map((change) => ({
      filePath: change.filePath,
      original: change.original,
      proposed: change.proposed,
      action: change.action,
    }));

    const ticketForPr = result.ticket || ticket;
    const pr = await createPlanPullRequest({
      owner,
      repo,
      task,
      ticket: ticketForPr,
      files,
      diffs,
      defaultBranch: handle.defaultBranch,
    });
    if (!pr.ok) {
      throw new Error(pr.error || 'Failed to create the plan pull request');
    }
    applyWorkflowTicket(pr.ticket);
    ticket = pr.ticket;

    const finished = await finishTaskApi(handle.planId, task.id, {
      claimToken: handle.activeClaim?.claimToken,
      ticketId: ticket.id,
    });
    handle.activeClaim = null;
    if (finished?.task) applyPlanTask(finished.task);

    if (handle.cancelled) {
      usePlanRunStore.getState().setStatus(handle.planId, 'idle');
      return 'stopped';
    }

    return await waitForReviewResolution(
      handle,
      coordinates,
      task,
      ticket.id,
      handle.defaultBranch
    );
  } catch (err) {
    // Remember WHY this task failed so a retry (handle.retryTaskId) can
    // feed the reason back to the worker instead of re-running blind.
    handle.lastTaskError = err.message || String(err);
    if (ticket?.githubPrNumber && ticket.status !== 'merged') {
      await closePlanPullRequest({ owner, repo, ticket });
    }
    await rejectPlanTicket(ticket, err.message);
    await releaseClaim(handle, err.message);
    throw err;
  }
}

async function runPlan(handle) {
  const runStore = usePlanRunStore.getState();
  const auth = useAuthStore.getState().authState;
  if (!auth.isAuthenticated || auth.user?.isGuest) {
    throw new Error('Sign in to run a plan');
  }
  if (!isGithubAuthenticated()) {
    throw new Error('Connect GitHub before running a plan');
  }

  const coordinates = getRepoCoordinates();
  if (!coordinates.owner || !coordinates.repo) {
    throw new Error('Select a GitHub repository before running a plan');
  }
  if (!coordinates.state.selectedBranch) {
    throw new Error('Select the repository default branch before running a plan');
  }
  if ((coordinates.state.pendingChanges || []).length > 0) {
    throw new Error('Resolve pending code changes before running a plan');
  }

  const defaultBranch = await getDefaultBranch(coordinates.owner, coordinates.repo);
  if (coordinates.state.selectedBranch !== defaultBranch) {
    throw new Error(`Switch to the default branch (${defaultBranch}) before running a plan`);
  }
  handle.defaultBranch = defaultBranch;

  await usePlanStore.getState().refreshPlan(handle.planId);
  const planState = usePlanStore.getState().getPlanState(handle.planId);
  if (!planState.plan) {
    throw new Error('No active plan in this space');
  }
  const hasRunnable = planState.tasks.some(
    (task) => task.status === 'todo' || task.status === 'to_review' || task.status === 'working_on'
  );
  if (!hasRunnable) {
    throw new Error('All plan tasks are complete. Add another task to keep working.');
  }

  const worker = await waitForPlanRunWorker(handle.spaceId, handle.boundWindowId);
  if (!worker) {
    throw new Error(describeWorkerShortage(handle.spaceId));
  }

  runStore.start(handle.planId, handle.spaceId);

  while (!handle.cancelled) {
    const currentPlan = usePlanStore.getState().getPlanState(handle.planId);
    if (!currentPlan.plan) {
      throw new Error('The plan was deleted while the run was in progress');
    }

    const reviewTask = currentPlan.tasks.find((task) => task.status === 'to_review');
    if (reviewTask?.ticketId) {
      const outcome = await waitForReviewResolution(
        handle,
        coordinates,
        reviewTask,
        reviewTask.ticketId,
        defaultBranch
      );
      if (outcome === 'merged') {
        usePlanStore.getState().logPlanActivity(handle.planId, 'task_completed', reviewTask.text?.slice(0, 80) || null);
        usePlanRunStore.getState().setLastFailedTaskId(handle.planId, null);
        continue;
      }
      break;
    }

    const claim = await claimNextTaskApi(currentPlan.plan.id, {
      retryTaskId: handle.retryTaskId,
    });
    if (!claim?.task) {
      usePlanRunStore.getState().setStatus(handle.planId, 'idle');
      break;
    }
    // Capture whether THIS claim is the retry before the retryTaskId is
    // consumed — executeTask feeds the previous failure back to the worker.
    handle.claimIsRetry = handle.retryTaskId != null
      && handle.retryTaskId === claim.task.id;
    handle.retryTaskId = null;
    handle.activeClaim = {
      taskId: claim.task.id,
      claimToken: claim.claimToken,
    };
    applyPlanTask(claim.task);
    usePlanStore.getState().logPlanActivity(handle.planId, 'task_claimed', claim.task.text?.slice(0, 80) || null);

    const task = usePlanStore.getState().getPlanState(handle.planId).tasks
      .find((item) => item.id === claim.task.id)
      || claim.task;
    const outcome = await executeTask(handle, coordinates, task);
    handle.activeClaim = null;
    handle.claimIsRetry = false;
    if (outcome === 'merged') {
      handle.lastTaskError = null;
      usePlanStore.getState().logPlanActivity(handle.planId, 'task_completed', task.text?.slice(0, 80) || null);
      usePlanRunStore.getState().setLastFailedTaskId(handle.planId, null);
      continue;
    }
    break;
  }
}

export async function startPlanRun({ spaceId, planId, boundWindowId, ensureWorkers }) {
  if (!planId || activeRuns.has(planId)) return false;

  const runStore = usePlanRunStore.getState();
  const handle = {
    spaceId,
    planId,
    boundWindowId: boundWindowId ?? null,
    defaultBranch: null,
    retryTaskId: runStore.getRun(planId).lastFailedTaskId,
    activeClaim: null,
    activeWorker: null,
    baseContextLoaded: false,
    cancelled: false,
    timers: new Map(),
    rebaseAttempted: new Set(),
    claimIsRetry: false,
    lastTaskError: null,
  };

  runStore.clearError(planId);
  runStore.setStatus(planId, 'running');
  runStore.setLastFailedTaskId(planId, runStore.getRun(planId).lastFailedTaskId);

  const promise = (async () => {
    try {
      await ensureWorkers?.();
      await runPlan(handle);
      if (!handle.cancelled) usePlanRunStore.getState().setStatus(planId, 'idle');
    } catch (err) {
      if (handle.cancelled) {
        usePlanRunStore.getState().setStatus(planId, 'idle');
      } else {
        usePlanRunStore.getState().setError(planId, err.message || 'Plan run failed');
      }
    } finally {
      clearTimers(handle);
      handle.activeClaim = null;
      handle.activeWorker = null;
      activeRuns.delete(planId);
    }
  })();

  activeRuns.set(planId, { handle, promise });
  return true;
}

export async function stopPlanRun(planId) {
  if (!activeRuns.has(planId)) return;
  const { handle, promise } = activeRuns.get(planId);
  handle.cancelled = true;
  usePlanRunStore.getState().setStatus(planId, 'stopping');
  // Stop only this run's dispatched worker — other plans may be running
  // concurrently on their own chat windows.
  handle.activeWorker?.stop?.();
  clearTimers(handle);
  await releaseClaim(handle, 'Plan run stopped');
  await promise;
  usePlanRunStore.getState().setStatus(planId, 'idle');
}

export function isPlanRunActive(planId) {
  if (planId != null) return activeRuns.has(planId);
  return activeRuns.size > 0;
}

export async function deletePlanTask(task) {
  if (!task || !task.id) return false;
  const run = usePlanRunStore.getState().getRun(task.planId);

  const isActiveTask = task.status === 'working_on' || task.status === 'to_review';
  if (
    activeRuns.has(task.planId)
    && isActiveTask
    && (run.currentTaskId === task.id || task.status === 'working_on')
  ) {
    await stopPlanRun(task.planId);
  }

  const coordinates = getRepoCoordinates();
  const tickets = await fetchTickets(task.spaceId);
  const linkedTickets = tickets.filter(
    (item) => item.id === task.ticketId || item.planTaskId === task.id
  );

  for (const ticket of linkedTickets) {
    if (ticket.status === 'merged' || ticket.status === 'rejected') continue;
    if (coordinates.owner && coordinates.repo) {
      await closePlanPullRequest({ owner: coordinates.owner, repo: coordinates.repo, ticket });
    }
    await rejectPlanTicket(ticket, 'Plan task deleted');
  }

  await removeTaskApi(task.planId, task.id);
  usePlanStore.setState((state) => {
    const tasks = state.tasksByPlan[task.planId];
    if (!tasks) return state;
    return {
      tasksByPlan: {
        ...state.tasksByPlan,
        [task.planId]: tasks.filter((item) => item.id !== task.id),
      },
    };
  });

  return true;
}

// Delete a whole plan: stop its run, reject linked workflow tickets and close
// their PRs, delete the plan server-side (tasks/assignments/activity
// cascade), then drop every local trace (bindings, windows, shared chat
// history, run status) and broadcast the deletion to other clients.
export async function deletePlan(planId) {
  if (!planId) return false;
  const store = usePlanStore.getState();
  const plan = store.plans[planId];
  if (!plan) return false;

  if (activeRuns.has(planId)) {
    await stopPlanRun(planId);
  }

  const coordinates = getRepoCoordinates();
  const tasks = store.tasksByPlan[planId] || [];
  const ticketIds = new Set(tasks.map((t) => t.ticketId).filter(Boolean));
  const taskIds = new Set(tasks.map((t) => t.id));
  const tickets = await fetchTickets(plan.spaceId);
  const linkedTickets = tickets.filter(
    (item) => ticketIds.has(item.id) || taskIds.has(item.planTaskId)
  );

  for (const ticket of linkedTickets) {
    if (ticket.status === 'merged' || ticket.status === 'rejected') continue;
    if (coordinates.owner && coordinates.repo) {
      await closePlanPullRequest({ owner: coordinates.owner, repo: coordinates.repo, ticket });
    }
    await rejectPlanTicket(ticket, 'Plan deleted');
  }

  try {
    await deletePlanApi(planId);
  } catch (err) {
    console.warn('[PlanRun] Failed to delete plan:', err.message);
    return false;
  }

  usePlanStore.getState().removePlanLocally(planId);
  emitPlanDeleted(planId, plan.spaceId);
  return true;
}
