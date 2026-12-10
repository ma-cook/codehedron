const PLAN_RUN_PATTERNS = [
  /\b(?:work|go|walk|run)\s+(?:through|thru)\s+(?:the\s+)?plan\b/i,
  /\b(?:work|go|walk|run)\s+(?:on|with)\s+(?:the\s+)?plan\b/i,
  /\b(?:execute|implement|start|begin|continue|resume|proceed\s+with|pick\s+up)\b.{0,40}\bplan\b/i,
  /\b(?:start|begin|execute|do|work\s+on|pick\s+up)\s+(?:the\s+)?(?:first|next)\s+(?:plan\s+)?task\b/i,
  /\b(?:first|next)\s+plan\s+task\b/i,
];

const QUESTION_PREFIX = /^\s*(?:what|which|who|where|when|why|how|show|list|tell|explain|describe|summarize)\b/i;

export function isQuestionPrompt(text) {
  return QUESTION_PREFIX.test(String(text || ''));
}

export function isPlanRunRequest(text) {
  if (!text || QUESTION_PREFIX.test(text)) return false;
  return PLAN_RUN_PATTERNS.some((pattern) => pattern.test(text));
}

export function resolvePlanRunRequest(text, planState) {
  if (!isPlanRunRequest(text)) return null;

  const plan = planState?.plan;
  if (!plan) {
    return { error: 'No active plan in this space. Create a plan in Plan mode first.' };
  }

  const activeTask = (planState.tasks || []).find(
    (task) => task.status === 'working_on' || task.status === 'to_review'
  );
  if (activeTask) {
    return {
      error: 'A plan task is already active. Finish or review it before starting another.',
    };
  }

  const completedIds = new Set(
    (planState.tasks || [])
      .filter((task) => task.status === 'completed')
      .map((task) => task.id)
  );

  const todoTasks = (planState.tasks || [])
    .filter((task) =>
      task.status === 'todo' &&
      (task.dependsOn || []).every((id) => completedIds.has(id))
    )
    .sort((a, b) => {
      const orderDiff = (a.sortOrder || 0) - (b.sortOrder || 0);
      if (orderDiff !== 0) return orderDiff;
      return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
    });

  if (todoTasks.length === 0) {
    return { error: 'All plan tasks are complete. Add another task to keep working.' };
  }

  const task = todoTasks[0];
  const remainingTasks = todoTasks.slice(1);

  return {
    plan,
    task,
    prompt: buildPlanRunPrompt(plan, task, remainingTasks),
  };
}

export function buildPlanRunPrompt(plan, task, remainingTasks = []) {
  const lines = [
    `Execute the next task in the existing plan "${plan.title}".`,
    '',
    `Current task: ${task.text}`,
    '',
    'Instructions:',
    '- Work only on the current task. Do not start the remaining tasks.',
    '- Do not call create_plan or add_task. Use the existing plan.',
    '- Work incrementally: implement ONE file (or one coherent change) per turn, then continue with the next in the following turn.',
    `- When the current task is fully implemented, call complete_task("${task.id}").`,
  ];

  if (remainingTasks.length > 0) {
    lines.push('');
    lines.push('Remaining tasks after this one:');
    remainingTasks.forEach((item, index) => {
      lines.push(`${index + 2}. ${item.text}`);
    });
  }

  lines.push(
    '',
    'IMPORT CONTRACT:',
    '- Every import you add must resolve to a repo file, a file this task creates, or a package.json dependency.',
    '- Never leave a dangling import. If a module your file needs is assigned to a LATER task, create a minimal placeholder file at that path now (stub bodies that throw or return null) and import it normally — the later task replaces the placeholder with the real implementation. Dangling imports fail the delivery gate.'
  );

  return lines.join('\n');
}

export function buildOrchestratedPlanRunPrompt(
  plan,
  task,
  sharedContextNote = null,
  { remainingTasks = [], previousError = null } = {}
) {
  const lines = [
    `Execute the next task in the existing plan "${plan.title}".`,
    '',
    `Current task: ${task.text}`,
    '',
    'Instructions:',
    '- Work only on the current task. Do not implement any other plan task.',
    '- Do not call create_plan, add_task, complete_task, or any plan editing tool.',
    '- Work incrementally: implement ONE file (or one coherent change) per turn - as soon as its design is settled, call write/edit for it, then move on to the next file in the following turn. Keep each turn\'s internal reasoning scoped to the file you are currently working on; do not plan the entire implementation in a single turn.',
    '- Read the relevant files before editing. Use the edit tool with exact current text.',
    '- Do not create a branch, commit, push, or open a pull request. The runner handles delivery.',
    '- Do not output SEARCH/REPLACE markers in the final file content.',
    '- Do not end the run until every file of the task is written and a final summary is given.',
  ];
  if (previousError) {
    lines.push(
      '',
      `PREVIOUS ATTEMPT FAILED: ${previousError}`,
      'The task was reset after that failure. Fix its cause in this attempt — read the relevant files first if the failure was about file contents.'
    );
  }
  if (remainingTasks.length > 0) {
    lines.push(
      '',
      `Later tasks in this plan (listed for AWARENESS ONLY — do not implement them):`
    );
    remainingTasks.forEach((item, index) => {
      lines.push(`  ${index + 2}. ${item.text}`);
    });
  }
  lines.push(
    '',
    'IMPORT CONTRACT:',
    '- Every import you add must resolve to one of: (a) a file that already exists in the repository, (b) a file your current task creates in this run, or (c) an external package already listed in the repo\'s package.json.',
    '- Never leave a dangling import — a file that does not exist. The delivery gate rejects the run for them, and the build would be broken in the meantime.',
    '- PLACEHOLDER RULE: if a module your file needs is assigned to a LATER task, create a minimal placeholder file at that path NOW — stub implementations (throw or return null) with a comment naming the later task that provides the real version — and import it normally. The app stays buildable after your task; the later task REPLACES the placeholder with the real implementation (it reads the placeholder first, then edits it).',
    '- WORK SEQUENCE within your own task: when your task provides several files, create the low-level module files first and the consumers last, so every import you write already resolves.',
    `- When your task imports something created by an EARLIER task, use the exact path and exported name stated in that task's text.`
  );
  if (sharedContextNote) {
    lines.push(
      '',
      'Other workers on this plan (avoid duplicating their work; their file changes may not be in your cached reads):',
      sharedContextNote
    );
  }
  return lines.join('\n');
}

/**
 * Direct code-mode sends get the same per-turn discipline the plan-task
 * pipeline sends with every task (buildOrchestratedPlanRunPrompt). Measured:
 * without it, a compound free-form prompt invites the model to plan the whole
 * implementation in a single deliberation — GLM 5.3 at reasoning=max burned a
 * ~17k-token thinking round, then stalled in reasoning-only turns until the
 * harness's budget guard killed the run with zero edits. With the scoped
 * per-turn instruction, plan-task runs of the same shape complete normally
 * (even at larger contexts), so direct prompts are wrapped the same way.
 * Question-shaped prompts are exempt — they are answers, not work orders.
 */
export function buildDirectCodePrompt(userText) {
  return [
    String(userText || '').trim(),
    '',
    'Instructions:',
    '- Work incrementally: implement ONE file (or one coherent change) per turn - as soon as its design is settled, call write/edit for it, then move on to the next change in the following turn. Keep each turn\'s internal reasoning scoped to the change you are currently working on; do not plan the entire implementation in a single turn.',
    '- Read the relevant files before editing. Use the edit tool with exact current text.',
    '- Do not create a branch, commit, push, or open a pull request. The pending-changes panel handles delivery.',
    '- Do not output SEARCH/REPLACE markers in the final file content.',
    '- When the task is fully implemented, give a final summary of the changes made.',
  ].join('\n');
}
