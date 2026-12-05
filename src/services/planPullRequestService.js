import useCodeStore from '../stores/codeStore';
import { emitSocket } from '../api-client';
import { safeSetItem } from '../utils/safeLocalStorage';
import { fetchRepoContext, populateContentStoreWorker } from './zenService';
import { isGithubAuthenticated, fetchFileContent } from './githubRepoService';
import { diffToHunks } from './context/diffUtils';
import { findMatch } from './context/toolExecutor';
import {
  getRepoInfo,
  getBranchRef,
  createBranchRef,
  deleteBranchRef,
  multiFileCommit,
  createPullRequest,
  approvePullRequest,
  mergePullRequest,
  getPullRequest,
  getPullRequestFiles,
  closePullRequest,
} from './githubIssuesService';
import {
  updateTicket,
  acceptTicket,
  rejectTicket,
  markTicketMerged,
  emitTicketUpdated,
} from './workflowService';

const TOKEN = undefined;

function prBranchName(kind, refId) {
  const shortId = String(refId || '').replace(/[^a-z0-9]/gi, '').slice(0, 12);
  return `hoverchart/${kind}-${shortId || Date.now()}`;
}

function describeError(result, fallback) {
  return result?.error || fallback;
}

function ticketMatchesRepo(ticket, owner, repo) {
  if (!ticket?.githubPrUrl || !owner || !repo) return true;
  const path = `/${owner}/${repo}/pull/${ticket.githubPrNumber}`.toLowerCase();
  return ticket.githubPrUrl.toLowerCase().includes(path);
}

export async function getDefaultBranch(owner, repo) {
  const result = await getRepoInfo(TOKEN, owner, repo);
  if (!result.ok) throw new Error(describeError(result, 'Failed to read repository'));
  return result.data.default_branch;
}

// Parse a GitHub unified-diff patch into capped changed-region hints for
// freshness notices. One region per hunk; line numbers refer to the pre-merge
// (old) file, matching what a receiving harness has in context.
function regionsFromPatch(patch, maxRegions = 3) {
  if (!patch || typeof patch !== 'string') return null;
  const regions = [];
  let lineStart = null;
  let lineEnd = null;
  let added = 0;
  let removed = 0;
  const flush = () => {
    if (lineStart == null) return;
    if (regions.length < maxRegions) {
      regions.push({ lineStart, lineEnd, added, removed });
    }
    lineStart = null;
    lineEnd = null;
    added = 0;
    removed = 0;
  };
  for (const line of patch.split('\n')) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      flush();
      lineStart = Number(header[1]);
      lineEnd = lineStart - 1;
      continue;
    }
    if (lineStart == null) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) {
      removed += 1;
      lineEnd += 1;
    }
  }
  flush();
  return regions.length > 0 ? regions : null;
}

/**
 * After a merge, tell every other browser in the space which files changed
 * (with changed-region hints) so their content stores and any RUNNING LLM
 * harnesses pick up the new state immediately instead of at the next rescan
 * or space reopen. Fire-and-forget on purpose: a broadcast failure must
 * never fail the merge.
 */
export async function broadcastRepoFilesMerged({ spaceId, owner, repo, ticket, sha }) {
  const resolvedSpaceId = spaceId || ticket?.spaceId || null;
  if (!resolvedSpaceId || !ticket?.githubPrNumber || !owner || !repo) return;
  let files = [];
  try {
    const result = await getPullRequestFiles(TOKEN, owner, repo, ticket.githubPrNumber);
    if (result.ok && Array.isArray(result.data)) {
      files = result.data
        .filter((f) => f?.filename)
        .slice(0, 100)
        .map((f) => ({
          path: f.filename,
          regions: regionsFromPatch(f.patch),
        }));
    }
  } catch { /* non-fatal */ }
  if (files.length === 0) return;
  if (sha) safeSetItem(`diagramCommitSha_${resolvedSpaceId}`, sha);
  emitSocket('repo:files-changed', { spaceId: resolvedSpaceId, sha: sha || null, files });
}

/**
 * Shared branch + commit + PR + ticket-update machinery. The plan-task flow
 * and the direct code-mode flow differ only in naming; both deliver through a
 * real GitHub PR so ticket review has real consequences (accept → merge).
 */
async function createTicketPullRequest({
  owner,
  repo,
  ticket,
  files,
  diffs,
  defaultBranch,
  branch,
  commitMessage,
  prTitle,
  prBody,
}) {
  if (!isGithubAuthenticated()) {
    return { ok: false, error: 'GitHub is not connected' };
  }
  if (!owner || !repo) {
    return { ok: false, error: 'Select a GitHub repository first' };
  }
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, error: 'No generated files to commit' };
  }

  const baseRef = await getBranchRef(TOKEN, owner, repo, defaultBranch);
  if (!baseRef.ok) {
    return { ok: false, error: describeError(baseRef, 'Failed to read the default branch') };
  }

  let branchResult = await createBranchRef(TOKEN, owner, repo, branch, baseRef.data.object.sha);
  if (!branchResult.ok) {
    await deleteBranchRef(TOKEN, owner, repo, branch);
    branchResult = await createBranchRef(TOKEN, owner, repo, branch, baseRef.data.object.sha);
  }
  if (!branchResult.ok) {
    return { ok: false, error: describeError(branchResult, 'Failed to create the task branch') };
  }

  const commit = await multiFileCommit(TOKEN, owner, repo, branch, files, commitMessage);
  if (!commit.ok) {
    await deleteBranchRef(TOKEN, owner, repo, branch);
    return { ok: false, error: describeError(commit, 'Failed to commit generated files') };
  }

  const prResult = await createPullRequest(TOKEN, owner, repo, {
    title: prTitle,
    body: prBody,
    head: branch,
    base: defaultBranch,
  });
  if (!prResult.ok) {
    await deleteBranchRef(TOKEN, owner, repo, branch);
    return { ok: false, error: describeError(prResult, 'Failed to open a pull request') };
  }

  try {
    const updated = await updateTicket(ticket.id, {
      status: 'to_review',
      filesTouched: files.map((file) => file.path),
      diffs: diffs || [],
      githubBranch: branch,
      githubBaseBranch: defaultBranch,
      githubPrNumber: prResult.data.number,
      githubPrUrl: prResult.data.html_url,
      githubPrState: prResult.data.state || 'open',
    });
    emitTicketUpdated(updated);
    return { ok: true, ticket: updated, pr: prResult.data, branch };
  } catch (err) {
    await closePullRequest(TOKEN, owner, repo, prResult.data.number).catch(() => {});
    await deleteBranchRef(TOKEN, owner, repo, branch);
    return { ok: false, error: `Pull request created but ticket update failed: ${err.message}` };
  }
}

export async function createPlanPullRequest({
  owner,
  repo,
  task,
  ticket,
  files,
  diffs,
  defaultBranch,
}) {
  return createTicketPullRequest({
    owner,
    repo,
    ticket,
    files,
    diffs,
    defaultBranch,
    branch: prBranchName('plan', task?.id),
    commitMessage: `plan(${task.id.slice(0, 8)}): ${task.text.slice(0, 72)}`,
    prTitle: `Plan task: ${task.text.slice(0, 90)}`,
    prBody: `Automated plan task from hoverchart.\n\n**Task**\n${task.text}\n\n**Files**\n${files.map((file) => `- ${file.path}`).join('\n')}`,
  });
}

/**
 * Direct code-mode delivery: same PR-backed flow the plan pipeline uses for
 * every task, so a code-mode ticket's review has real consequences — the
 * ticket lands in to_review with an open PR; Accept commits it, Merge PR
 * merges it. Falls back to the pending-changes panel only when the caller
 * chooses not to use the PR (or the PR creation fails).
 */
export async function createCodeModePullRequest({
  owner,
  repo,
  ticket,
  files,
  diffs,
  defaultBranch,
}) {
  const promptPreview = String(ticket?.promptPreview || 'code change').trim();
  const promptFull = String(ticket?.promptFull || promptPreview).trim();
  return createTicketPullRequest({
    owner,
    repo,
    ticket,
    files,
    diffs,
    defaultBranch,
    branch: prBranchName('code', ticket?.id),
    commitMessage: `code(${String(ticket?.id || '').slice(0, 8)}): ${promptPreview.slice(0, 72)}`,
    prTitle: `Code change: ${promptPreview.slice(0, 90)}`,
    prBody: `Automated code change from hoverchart.\n\n**Prompt**\n${promptFull}\n\n**Files**\n${files.map((file) => `- ${file.path}`).join('\n')}`,
  });
}

export async function approveAndMergePlanPullRequest({ owner, repo, ticket }) {
  if (!ticket?.githubPrNumber) {
    return { ok: false, error: 'Ticket has no pull request', permanent: true };
  }
  if (!ticketMatchesRepo(ticket, owner, repo)) {
    return {
      ok: false,
      error: `This pull request belongs to a different repository. Switch to the ticket's repository before merging.`,
      permanent: true,
    };
  }

  await approvePullRequest(TOKEN, owner, repo, ticket.githubPrNumber).catch(() => {});

  const merge = await mergePullRequest(TOKEN, owner, repo, ticket.githubPrNumber);
  if (!merge.ok) {
    return {
      ok: false,
      error: describeError(merge, 'Merge is blocked'),
      permanent: merge.status === 405 || merge.status === 409,
    };
  }

  const mergeSha = merge.data?.sha || merge.data?.merge_commit_sha || null;
  const updated = await markTicketMerged(ticket.id, mergeSha);
  emitTicketUpdated(updated);
  broadcastRepoFilesMerged({ spaceId: ticket?.spaceId, owner, repo, ticket: updated, sha: mergeSha }).catch(() => {});
  return { ok: true, ticket: updated };
}

export async function syncPlanPullRequest({ owner, repo, ticket }) {
  if (!ticket?.githubPrNumber) {
    return { ok: false, error: 'Ticket has no pull request' };
  }
  if (!ticketMatchesRepo(ticket, owner, repo)) {
    return { ok: false, error: 'Ticket belongs to a different repository' };
  }

  const result = await getPullRequest(TOKEN, owner, repo, ticket.githubPrNumber);
  if (!result.ok) {
    return { ok: false, error: describeError(result, 'Failed to read pull request') };
  }

  if (result.data.merged) {
    if (ticket.status !== 'committed' && ticket.status !== 'merged') {
      await acceptTicket(ticket.id).catch(() => {});
    }
    const mergeSha = result.data.merge_commit_sha || null;
    const updated = await markTicketMerged(ticket.id, mergeSha);
    emitTicketUpdated(updated);
    broadcastRepoFilesMerged({ spaceId: ticket?.spaceId, owner, repo, ticket: updated, sha: mergeSha }).catch(() => {});
    return { ok: true, state: 'merged', ticket: updated, pr: result.data };
  }

  if (result.data.state === 'closed') {
    const updated = await rejectTicket(ticket.id, 'Pull request was closed without merging');
    emitTicketUpdated(updated);
    return { ok: true, state: 'closed', ticket: updated, pr: result.data };
  }

  return { ok: true, state: 'open', ticket, pr: result.data };
}

/**
 * Rebase a task's PR onto the current default-branch HEAD after a conflicted
 * merge (405/409): re-apply the ticket's recorded diffs onto fresh HEAD
 * content with the same exact-then-fuzzy matcher the edit tool uses, then
 * move the existing PR branch to the new HEAD (the pull request tracks the
 * branch automatically). Files whose hunks cannot be applied are reported as
 * precise conflicts so the run surfaces them instead of a generic
 * "Merge is blocked".
 */
export async function rebaseTaskPullRequest({ owner, repo, ticket, defaultBranch }) {
  if (!owner || !repo || !ticket?.githubBranch) {
    return { ok: false, error: 'Ticket has no task branch to rebase' };
  }
  if (!Array.isArray(ticket.diffs) || ticket.diffs.length === 0) {
    return { ok: false, error: 'Ticket has no recorded diffs to re-apply' };
  }
  const headRef = await getBranchRef(TOKEN, owner, repo, defaultBranch);
  if (!headRef.ok) {
    return { ok: false, error: describeError(headRef, 'Failed to read the default branch HEAD') };
  }
  const headSha = headRef.data.object.sha;

  const files = [];
  const conflicts = [];
  for (const diff of ticket.diffs) {
    if (!diff?.filePath || typeof diff.proposed !== 'string') continue;
    let theirs = null;
    try {
      theirs = await fetchFileContent(owner, repo, diff.filePath, TOKEN, headSha);
    } catch { theirs = null; }
    if (theirs == null && (diff.action === 'create' || diff.action === 'new')) {
      // New file: nothing to re-apply against — the proposed content IS the file.
      files.push({ path: diff.filePath, content: diff.proposed });
      continue;
    }
    if (theirs == null) {
      conflicts.push(diff.filePath);
      continue;
    }
    if (theirs === diff.proposed) {
      // The change already landed on the default branch — nothing to commit.
      continue;
    }
    const hunks = diffToHunks(String(diff.original ?? ''), diff.proposed);
    let content = theirs;
    let failed = false;
    for (const hunk of hunks) {
      const match = await findMatch(content, hunk.oldString, { filePath: diff.filePath });
      if (!match || match.ambiguous || match.timeout) {
        failed = true;
        break;
      }
      content = content.slice(0, match.index) + hunk.newString + content.slice(match.index + match.length);
    }
    if (failed) {
      conflicts.push(diff.filePath);
      continue;
    }
    files.push({ path: diff.filePath, content });
  }

  if (conflicts.length > 0) {
    return {
      ok: false,
      error: `Rebase conflicts in: ${conflicts.join(', ')}. Another change landed on the same regions — resolve manually or retry the task.`,
      conflicts,
    };
  }
  if (files.length === 0) {
    return { ok: false, error: 'Every change is already on the default branch' };
  }

  await deleteBranchRef(TOKEN, owner, repo, ticket.githubBranch).catch(() => {});
  const branchResult = await createBranchRef(TOKEN, owner, repo, ticket.githubBranch, headSha);
  if (!branchResult.ok) {
    return { ok: false, error: describeError(branchResult, 'Failed to move the task branch to the new HEAD') };
  }
  const commit = await multiFileCommit(
    TOKEN,
    owner,
    repo,
    ticket.githubBranch,
    files,
    `rebase: ${ticket.githubBranch} onto ${defaultBranch}`
  );
  if (!commit.ok) {
    return { ok: false, error: describeError(commit, 'Failed to commit the rebased files') };
  }
  return { ok: true, files: files.map((f) => f.path), headSha };
}

export async function closePlanPullRequest({ owner, repo, ticket }) {
  if (!ticket?.githubPrNumber || !owner || !repo) return;
  if (!ticketMatchesRepo(ticket, owner, repo)) return;

  if (ticket.githubPrState !== 'merged' && ticket.status !== 'merged') {
    await closePullRequest(TOKEN, owner, repo, ticket.githubPrNumber).catch(() => {});
  }
  if (ticket.githubBranch) {
    await deleteBranchRef(TOKEN, owner, repo, ticket.githubBranch).catch(() => {});
  }
}

export async function syncPlanRepoHead({ spaceId, owner, repo, branch }) {
  const ref = await getBranchRef(TOKEN, owner, repo, branch);
  if (!ref.ok) return null;
  const sha = ref.data?.object?.sha || null;
  if (sha) {
    try {
      safeSetItem(`diagramCommitSha_${spaceId}`, sha);
    } catch { /* ignore */ }
  }
  return sha;
}

function isSelectedRepo(spaceId, owner, repo) {
  const state = useCodeStore.getState();
  if (!state._spaceId || state._spaceId !== spaceId) return false;
  const selected = state.selectedRepo;
  if (!selected) return false;
  const ownerLogin = typeof selected.owner === 'string' ? selected.owner : selected.owner?.login;
  const fullName = selected.full_name || (ownerLogin && selected.name ? `${ownerLogin}/${selected.name}` : '');
  return fullName.toLowerCase() === `${owner}/${repo}`.toLowerCase();
}

export async function refreshRepoContextAfterMerge({
  spaceId,
  owner,
  repo,
  defaultBranch,
  mergeCommitSha,
}) {
  // Update the space's diagram commit SHA even when the repo-context refetch
  // below is skipped (repo not currently selected in this tab). The SHA pins
  // every GitHub fetch the harness and rescan flow make - letting it lag HEAD
  // after a merge makes patch application fail against outdated snapshots.
  try {
    safeSetItem(`diagramCommitSha_${spaceId}`, mergeCommitSha || '');
  } catch { /* ignore */ }

  if (!isSelectedRepo(spaceId, owner, repo)) return;

  try {
    const context = await fetchRepoContext(undefined, owner, repo, defaultBranch);
    if (!context?.fileTree) return;
    if (!isSelectedRepo(spaceId, owner, repo)) return;
    useCodeStore.getState().setRepoContext(context.fileTree, context.fileContents);
    if (Object.keys(context.fileContents || {}).length > 0) {
      populateContentStoreWorker(context.fileContents, null).catch(() => {});
    }
  } catch (err) {
    console.warn('[PlanPR] Failed to refresh repository context:', err.message);
  }
}
