import { randomUUID } from 'crypto';
import pool from '../db.js';

// planTaskEngine — the authoritative plan-task lifecycle, shared by the REST
// routes (backend/src/api/plans.js) and the MCP worker tools so both entry
// points can never drift apart on claim semantics.
//
// Functions throw PlanEngineError with a `code` the caller maps to HTTP
// status / MCP errors:
//   invalid   → 400  bad input
//   not_found → 404  plan/task missing
//   conflict  → 409  claim lost / active task exists

export class PlanEngineError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

// Best-effort activity feed entry (best-effort: never fails the operation).
export async function logPlanActivity(
  plan,
  { userId = '', userName = '', providerId = '', model = '', kind, detail = null }
) {
  if (!kind) return;
  try {
    await pool.query(
      `INSERT INTO plan_activity (plan_id, space_id, user_id, user_name, provider_id, model, kind, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [plan.id, plan.space_id, userId, userName, providerId, model, kind, detail]
    );
    await pool.query(
      `DELETE FROM plan_activity
        WHERE plan_id = $1 AND id NOT IN (
          SELECT id FROM plan_activity WHERE plan_id = $1 ORDER BY created_at DESC LIMIT 200
        )`,
      [plan.id]
    );
  } catch (err) {
    console.error('logPlanActivity error:', err.message);
  }
}

export async function createPlan(spaceId, title = 'Plan') {
  const result = await pool.query(
    `INSERT INTO plans (space_id, title) VALUES ($1, $2) RETURNING *`,
    [spaceId, title]
  );
  const plan = result.rows[0];
  return { ...plan, tasks: [] };
}

export async function getPlanWithTasks(planId) {
  const planResult = await pool.query(`SELECT * FROM plans WHERE id = $1`, [planId]);
  const plan = planResult.rows[0];
  if (!plan) {
    throw new PlanEngineError('not_found', 'Plan not found');
  }
  const tasks = await pool.query(
    `SELECT * FROM plan_tasks WHERE plan_id = $1 ORDER BY sort_order ASC, created_at ASC`,
    [plan.id]
  );
  return { ...plan, tasks: tasks.rows };
}

export async function listPlansWithTasks(spaceId, { all = false } = {}) {
  if (all) {
    const plans = await pool.query(
      `SELECT * FROM plans WHERE space_id = $1 ORDER BY created_at ASC`,
      [spaceId]
    );
    const tasks = await pool.query(
      `SELECT * FROM plan_tasks WHERE space_id = $1 ORDER BY sort_order ASC, created_at ASC`,
      [spaceId]
    );
    const byPlan = new Map();
    for (const plan of plans.rows) byPlan.set(plan.id, []);
    for (const task of tasks.rows) {
      if (!byPlan.has(task.plan_id)) byPlan.set(task.plan_id, []);
      byPlan.get(task.plan_id).push(task);
    }
    return plans.rows.map((plan) => ({ ...plan, tasks: byPlan.get(plan.id) || [] }));
  }
  // Active plan mode: the most recent plan, auto-created when absent (only
  // for signed-in users — mirrors the REST route).
  let result = await pool.query(
    `SELECT * FROM plans WHERE space_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [spaceId]
  );
  if (result.rows.length === 0) {
    result = await pool.query(
      `INSERT INTO plans (space_id, title) VALUES ($1, 'Plan') RETURNING *`,
      [spaceId]
    );
  }
  const plan = result.rows[0];
  const tasks = await pool.query(
    `SELECT * FROM plan_tasks WHERE plan_id = $1 ORDER BY sort_order ASC, created_at ASC`,
    [plan.id]
  );
  return { ...plan, tasks: tasks.rows };
}

// Append a task. Chain semantics mirror the REST route: by default the new
// task depends on the plan's current last task (sequential execution);
// `independent` breaks the chain. An explicit `dependsOn` array overrides.
export async function addPlanTask(
  plan,
  { text, userId = 'anonymous', userName = 'Anonymous', userPicture = null, independent = false, dependsOn = null }
) {
  if (!text || typeof text !== 'string') {
    throw new PlanEngineError('invalid', 'text is required');
  }

  let effectiveDependsOn;
  if (Array.isArray(dependsOn)) {
    effectiveDependsOn = dependsOn.filter((id) => typeof id === 'string');
  } else if (independent) {
    effectiveDependsOn = [];
  } else {
    const previous = await pool.query(
      `SELECT id FROM plan_tasks
        WHERE plan_id = $1
        ORDER BY sort_order DESC, created_at DESC
        LIMIT 1`,
      [plan.id]
    );
    effectiveDependsOn = previous.rows[0]?.id ? [previous.rows[0].id] : [];
  }

  const maxOrder = await pool.query(
    `SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM plan_tasks WHERE plan_id = $1`,
    [plan.id]
  );

  const result = await pool.query(
    `INSERT INTO plan_tasks
       (plan_id, space_id, user_id, user_name, user_picture, text, sort_order, depends_on)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[]) RETURNING *`,
    [
      plan.id,
      plan.space_id,
      userId,
      userName,
      userPicture,
      text,
      maxOrder.rows[0].next_order,
      effectiveDependsOn,
    ]
  );

  await logPlanActivity(plan, {
    userId,
    userName,
    kind: 'task_added',
    detail: text.slice(0, 200),
  });
  return result.rows[0];
}

// Manual status flip (todo ↔ completed) — mirrors PATCH /tasks/:taskId.
export async function updatePlanTask(plan, taskId, { status, lastError } = {}) {
  const hasStatus = status !== undefined;
  const hasError = lastError !== undefined;
  if (!hasStatus && !hasError) {
    throw new PlanEngineError('invalid', 'status or lastError is required');
  }
  if (hasStatus && status !== 'completed' && status !== 'todo') {
    throw new PlanEngineError('invalid', 'status must be "completed" or "todo"');
  }
  if (hasError && lastError !== null && typeof lastError !== 'string') {
    throw new PlanEngineError('invalid', 'lastError must be a string or null');
  }

  const result = await pool.query(
    `UPDATE plan_tasks
      SET status = COALESCE($3, status),
          completed_at = CASE
            WHEN $3 = 'completed' THEN NOW()
            WHEN $3 = 'todo' THEN NULL
            ELSE completed_at
          END,
          last_error = CASE WHEN $4::boolean THEN $5 ELSE last_error END,
          claimed_by = CASE WHEN $3 IN ('completed', 'todo') THEN NULL ELSE claimed_by END,
          claimed_at = CASE WHEN $3 IN ('completed', 'todo') THEN NULL ELSE claimed_at END,
          claim_token = CASE WHEN $3 IN ('completed', 'todo') THEN NULL ELSE claim_token END,
          ticket_id = CASE WHEN $3 = 'todo' THEN NULL ELSE ticket_id END
      WHERE id = $1 AND plan_id = $2
      RETURNING *`,
    [taskId, plan.id, status ?? null, hasError, lastError ?? null]
  );

  if (result.rows.length === 0) {
    throw new PlanEngineError('not_found', 'Task not found');
  }
  return result.rows[0];
}

// The claim transaction — extracted verbatim in spirit from the REST route:
// advisory lock on the plan, stale-claim sweep, one-active-task rule,
// dependency-aware selection with FOR UPDATE SKIP LOCKED, claim_token mint.
export async function claimNextPlanTask(plan, userId, { retryTaskId = null } = {}) {
  const client = await pool.connect();
  let txnDone = false;
  let conflict = null;
  let result;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [plan.id]);

    await client.query(
      `WITH stale AS (
         UPDATE plan_tasks
         SET status = 'todo',
             claimed_by = NULL,
             claimed_at = NULL,
             claim_token = NULL,
             completed_at = NULL,
             ticket_id = NULL,
             last_error = COALESCE(last_error, 'Run interrupted')
         WHERE plan_id = $1
           AND status = 'working_on'
           AND (claimed_at IS NULL OR claimed_at < NOW() - INTERVAL '2 minutes')
         RETURNING id
       )
       UPDATE workflow_tickets
       SET status = 'rejected', updated_at = NOW()
       WHERE plan_task_id IN (SELECT id FROM stale)
         AND status IN ('in_progress', 'to_review')`,
      [plan.id]
    );

    const active = await client.query(
      `SELECT id, status FROM plan_tasks
       WHERE plan_id = $1 AND status IN ('working_on', 'to_review')
       ORDER BY sort_order ASC, created_at ASC
       LIMIT 1`,
      [plan.id]
    );

    let task = null;
    if (active.rows.length === 0) {
      if (retryTaskId) {
        const retry = await client.query(
          `SELECT t.* FROM plan_tasks t
           WHERE t.id = $2
             AND t.plan_id = $1
             AND t.status = 'todo'
             AND NOT EXISTS (
               SELECT 1 FROM plan_tasks d
               WHERE d.id = ANY(t.depends_on) AND d.status <> 'completed'
             )
           FOR UPDATE SKIP LOCKED`,
          [plan.id, retryTaskId]
        );
        task = retry.rows[0] || null;
      }

      if (!task) {
        const next = await client.query(
          `SELECT t.* FROM plan_tasks t
           WHERE t.plan_id = $1
             AND t.status = 'todo'
             AND NOT EXISTS (
               SELECT 1 FROM plan_tasks d
               WHERE d.id = ANY(t.depends_on) AND d.status <> 'completed'
             )
           ORDER BY t.sort_order ASC, t.created_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED`,
          [plan.id]
        );
        task = next.rows[0] || null;
      }
    }

    if (active.rows.length > 0) {
      // Commit the stale-claim sweep (an intended side effect), then surface
      // the conflict outside the transaction so the catch never re-rolls back.
      await client.query('COMMIT');
      txnDone = true;
      conflict = { activeTask: active.rows[0] };
    } else if (!task) {
      await client.query('COMMIT');
      txnDone = true;
      result = { task: null, claimToken: null };
    } else {
      const claimToken = randomUUID();
      const claimed = await client.query(
        `UPDATE plan_tasks
         SET status = 'working_on',
             claimed_by = $1,
             claimed_at = NOW(),
             claim_token = $2::uuid,
             completed_at = NULL,
             ticket_id = NULL,
             last_error = NULL
         WHERE id = $3
         RETURNING *`,
        [userId, claimToken, task.id]
      );
      await client.query('COMMIT');
      txnDone = true;
      result = { task: claimed.rows[0], claimToken };
    }
  } catch (err) {
    if (!txnDone) {
      try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    }
    throw err;
  } finally {
    client.release();
  }

  if (conflict) {
    throw new PlanEngineError('conflict', 'The plan already has an active task', conflict);
  }
  if (result?.task) {
    await logPlanActivity(plan, {
      userId,
      kind: 'task_claimed',
      detail: (result.task.text || '').slice(0, 200),
    });
  }
  return result;
}

export async function heartbeatPlanTask(plan, taskId, claimToken) {
  if (!claimToken || typeof claimToken !== 'string') {
    throw new PlanEngineError('invalid', 'claimToken is required');
  }
  const result = await pool.query(
    `UPDATE plan_tasks
     SET claimed_at = NOW()
     WHERE id = $1
       AND plan_id = $2
       AND status = 'working_on'
       AND claim_token = $3::uuid
     RETURNING *`,
    [taskId, plan.id, claimToken]
  );
  if (result.rows.length === 0) {
    throw new PlanEngineError('conflict', 'Task claim is no longer active');
  }
  return result.rows[0];
}

// Finish = move the claimed task to `to_review` bound to a workflow ticket.
export async function finishPlanTask(plan, taskId, { claimToken, ticketId }) {
  if (!claimToken || !ticketId) {
    throw new PlanEngineError('invalid', 'claimToken and ticketId are required');
  }
  const client = await pool.connect();
  let txnDone = false;
  try {
    await client.query('BEGIN');

    const ticket = await client.query(
      `SELECT id FROM workflow_tickets
       WHERE id = $1 AND space_id = $2
         AND (plan_task_id IS NULL OR plan_task_id = $3)
         AND status IN ('in_progress', 'to_review', 'committed')`,
      [ticketId, plan.space_id, taskId]
    );
    if (ticket.rows.length === 0) {
      await client.query('ROLLBACK');
      txnDone = true;
      throw new PlanEngineError('invalid', 'Workflow ticket not found in this space');
    }

    const existing = await client.query(
      `SELECT * FROM plan_tasks
       WHERE id = $1 AND plan_id = $2 AND status = 'to_review' AND ticket_id = $3
       FOR UPDATE`,
      [taskId, plan.id, ticketId]
    );
    if (existing.rows.length > 0) {
      await client.query(
        `UPDATE workflow_tickets
         SET plan_task_id = COALESCE(plan_task_id, $1), updated_at = NOW()
         WHERE id = $2 AND space_id = $3`,
        [taskId, ticketId, plan.space_id]
      );
      await client.query('COMMIT');
      txnDone = true;
      return existing.rows[0];
    }

    const result = await client.query(
      `UPDATE plan_tasks
       SET status = 'to_review',
           ticket_id = $1,
           claimed_by = NULL,
           claimed_at = NULL,
           claim_token = NULL,
           completed_at = NULL
       WHERE id = $2
         AND plan_id = $3
         AND status = 'working_on'
         AND claim_token = $4::uuid
       RETURNING *`,
      [ticketId, taskId, plan.id, claimToken]
    );

    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      txnDone = true;
      throw new PlanEngineError('conflict', 'Task claim is no longer active');
    }

    await client.query(
      `UPDATE workflow_tickets
       SET plan_task_id = COALESCE(plan_task_id, $1), updated_at = NOW()
       WHERE id = $2 AND space_id = $3`,
      [taskId, ticketId, plan.space_id]
    );

    await client.query('COMMIT');
    txnDone = true;
    await logPlanActivity(plan, {
      kind: 'task_to_review',
      detail: (result.rows[0].text || '').slice(0, 200),
    });
    return result.rows[0];
  } catch (err) {
    if (!txnDone) {
      try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function releasePlanTask(plan, taskId, { claimToken, error = null }) {
  if (!claimToken || typeof claimToken !== 'string') {
    throw new PlanEngineError('invalid', 'claimToken is required');
  }
  if (error !== undefined && error !== null && typeof error !== 'string') {
    throw new PlanEngineError('invalid', 'error must be a string or null');
  }

  const result = await pool.query(
    `UPDATE plan_tasks
     SET status = 'todo',
         claimed_by = NULL,
         claimed_at = NULL,
         claim_token = NULL,
         completed_at = NULL,
         ticket_id = NULL,
         last_error = $1
     WHERE id = $2
       AND plan_id = $3
       AND status = 'working_on'
       AND claim_token = $4::uuid
     RETURNING *`,
    [error || null, taskId, plan.id, claimToken]
  );
  if (result.rows.length === 0) {
    throw new PlanEngineError('conflict', 'Task claim is no longer active');
  }
  await logPlanActivity(plan, {
    kind: 'task_released',
    detail: (result.rows[0].text || '').slice(0, 200),
  });
  return result.rows[0];
}
