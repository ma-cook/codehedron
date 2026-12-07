import { z } from 'zod';
import pool from '../../db.js';
import {
  McpToolError,
  assertSpaceReadable,
  assertSpaceWritable,
  resolvePlanForTools,
} from './data.js';
import {
  PlanEngineError,
  getPlanWithTasks,
  listPlansWithTasks,
  createPlan as createPlanInDb,
  addPlanTask as addPlanTaskInDb,
  updatePlanTask as updatePlanTaskInDb,
  claimNextPlanTask,
  heartbeatPlanTask,
  finishPlanTask,
  releasePlanTask,
} from '../../services/planTaskEngine.js';
import {
  TicketError,
  createWorkflowTicket,
  serializeTicket,
} from '../../services/workflowTickets.js';

function json(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

// Space-plan read access: the plan's space must be readable; plan *writes*
// (claims/edits) additionally require write access.
async function getReadablePlan(planId, userId) {
  const plan = await resolvePlanForTools(planId);
  await assertSpaceReadable(plan.space_id, userId);
  return plan;
}

async function getWritablePlan(planId, userId) {
  const plan = await resolvePlanForTools(planId);
  await assertSpaceWritable(plan.space_id, userId);
  return plan;
}

export function registerPlanTools(server, user) {
  const userId = user?.sub || null;

  server.registerTool(
    'list_plans',
    {
      title: 'List plans',
      description: 'List all plans (with tasks) for a space.',
      inputSchema: { spaceId: z.string().describe('Space id (uuid)') },
    },
    async ({ spaceId }) => {
      await assertSpaceReadable(spaceId, userId);
      const plans = await listPlansWithTasks(spaceId, { all: true });
      return json({ plans });
    }
  );

  server.registerTool(
    'get_plan',
    {
      title: 'Get plan',
      description: 'Get one plan with all of its tasks (id, text, status, dependencies, claims).',
      inputSchema: { planId: z.string().describe('Plan id (uuid)') },
    },
    async ({ planId }) => {
      const plan = await getReadablePlan(planId, userId);
      const full = await getPlanWithTasks(plan.id);
      return json(full);
    }
  );

  server.registerTool(
    'create_plan',
    {
      title: 'Create plan',
      description: 'Create a new plan in a space. Plans hold an ordered task list that agents can work through.',
      inputSchema: {
        spaceId: z.string().describe('Space id (uuid)'),
        title: z.string().optional().describe('Plan title (default "Plan")'),
      },
    },
    async ({ spaceId, title }) => {
      await assertSpaceWritable(spaceId, userId);
      const plan = await createPlanInDb(spaceId, title ?? 'Plan');
      return json(plan);
    }
  );

  server.registerTool(
    'add_task',
    {
      title: 'Add plan task',
      description:
        'Append a task to a plan. By default the task depends on the current last task (sequential execution); pass dependsOn to control the chain explicitly or independent: true to break it.',
      inputSchema: {
        planId: z.string().describe('Plan id (uuid)'),
        text: z.string().describe('Task description — what the worker should do'),
        dependsOn: z.array(z.string()).optional().describe('Explicit task-id dependencies'),
        independent: z.boolean().optional().describe('Break the sequential chain (no dependency on the last task)'),
      },
    },
    async ({ planId, text, dependsOn, independent }) => {
      const plan = await getWritablePlan(planId, userId);
      try {
        const task = await addPlanTaskInDb(plan, {
          text,
          userId: userId || 'anonymous',
          userName: user?.name || user?.email || 'MCP agent',
          dependsOn: dependsOn ?? null,
          independent: !!independent,
        });
        return json(task);
      } catch (err) {
        if (err instanceof PlanEngineError) throw new McpToolError(err.code, err.message);
        throw err;
      }
    }
  );

  server.registerTool(
    'update_task_status',
    {
      title: 'Update task status',
      description: 'Manually flip a task between "completed" and "todo" (clears any claim).',
      inputSchema: {
        planId: z.string().describe('Plan id (uuid)'),
        taskId: z.string().describe('Task id (uuid)'),
        status: z.enum(['completed', 'todo']).describe('New status'),
        lastError: z.string().nullable().optional().describe('Optional error note to record'),
      },
    },
    async ({ planId, taskId, status, lastError }) => {
      const plan = await getWritablePlan(planId, userId);
      try {
        const task = await updatePlanTaskInDb(plan, taskId, {
          status,
          lastError: lastError === undefined ? undefined : lastError,
        });
        return json(task);
      } catch (err) {
        if (err instanceof PlanEngineError) throw new McpToolError(err.code, err.message);
        throw err;
      }
    }
  );

  server.registerTool(
    'claim_next_task',
    {
      title: 'Claim next task',
      description:
        'Atomically claim the next ready task in a plan (dependency-aware, one active task per plan). Returns { task, claimToken } — or task: null when nothing is ready. Pass the claimToken to heartbeat/finish/release.',
      inputSchema: {
        planId: z.string().describe('Plan id (uuid)'),
        retryTaskId: z.string().optional().describe('Re-claim a specific todo task (e.g. after a release)'),
      },
    },
    async ({ planId, retryTaskId }) => {
      const plan = await getWritablePlan(planId, userId);
      try {
        const result = await claimNextPlanTask(plan, userId, { retryTaskId: retryTaskId ?? null });
        return json(result);
      } catch (err) {
        if (err instanceof PlanEngineError) throw new McpToolError(err.code, err.message);
        throw err;
      }
    }
  );

  server.registerTool(
    'heartbeat_task',
    {
      title: 'Heartbeat task',
      description:
        'Keep a claimed task alive. Claims idle for over 2 minutes are swept back to the queue — call this at least every 2 minutes while working.',
      inputSchema: {
        planId: z.string().describe('Plan id (uuid)'),
        taskId: z.string().describe('Task id (uuid)'),
        claimToken: z.string().describe('Token returned by claim_next_task'),
      },
    },
    async ({ planId, taskId, claimToken }) => {
      const plan = await getWritablePlan(planId, userId);
      try {
        const task = await heartbeatPlanTask(plan, taskId, claimToken);
        return json({ task });
      } catch (err) {
        if (err instanceof PlanEngineError) throw new McpToolError(err.code, err.message);
        throw err;
      }
    }
  );

  server.registerTool(
    'finish_task',
    {
      title: 'Finish task (submit for review)',
      description:
        'Move a claimed task to to_review, bound to a workflow ticket. Submit the ticket first (submit_workflow_ticket) and pass its id here.',
      inputSchema: {
        planId: z.string().describe('Plan id (uuid)'),
        taskId: z.string().describe('Task id (uuid)'),
        claimToken: z.string().describe('Token returned by claim_next_task'),
        ticketId: z.string().describe('Workflow ticket id from submit_workflow_ticket'),
      },
    },
    async ({ planId, taskId, claimToken, ticketId }) => {
      const plan = await getWritablePlan(planId, userId);
      try {
        const task = await finishPlanTask(plan, taskId, { claimToken, ticketId });
        return json({ task });
      } catch (err) {
        if (err instanceof PlanEngineError) throw new McpToolError(err.code, err.message);
        throw err;
      }
    }
  );

  server.registerTool(
    'release_task',
    {
      title: 'Release task',
      description:
        'Give up a claim: the task returns to the queue (status todo) with an optional error note explaining why.',
      inputSchema: {
        planId: z.string().describe('Plan id (uuid)'),
        taskId: z.string().describe('Task id (uuid)'),
        claimToken: z.string().describe('Token returned by claim_next_task'),
        error: z.string().nullable().optional().describe('Why the task was released'),
      },
    },
    async ({ planId, taskId, claimToken, error }) => {
      const plan = await getWritablePlan(planId, userId);
      try {
        const task = await releasePlanTask(plan, taskId, {
          claimToken,
          error: error === undefined ? null : error,
        });
        return json({ task });
      } catch (err) {
        if (err instanceof PlanEngineError) throw new McpToolError(err.code, err.message);
        throw err;
      }
    }
  );

  server.registerTool(
    'submit_workflow_ticket',
    {
      title: 'Submit workflow ticket',
      description:
        'Submit a work result as a workflow ticket (prompt summary + touched files + diffs). When planTaskId is given it must be the currently claimed task; the ticket gets bound to it so finish_task can reference it.',
      inputSchema: {
        spaceId: z.string().describe('Space id (uuid)'),
        promptPreview: z.string().optional().describe('Short summary (max 120 chars, defaults to promptFull)'),
        promptFull: z.string().optional().describe('Full work description / handoff notes'),
        filesTouched: z.array(z.string()).optional().describe('Repo paths changed'),
        diffs: z.array(z.record(z.unknown())).optional().describe('Diff payloads ({ path, diff } style)'),
        planTaskId: z.string().nullable().optional().describe('Claimed plan task to bind (from claim_next_task)'),
      },
    },
    async ({ spaceId, promptPreview, promptFull, filesTouched, diffs, planTaskId }) => {
      await assertSpaceWritable(spaceId, userId);
      try {
        const ticket = await createWorkflowTicket(spaceId, user, {
          promptFull: promptFull ?? '',
          promptPreview: promptPreview ?? '',
          filesTouched: filesTouched ?? [],
          diffs: diffs ?? [],
          planTaskId: planTaskId ?? null,
        });
        return json(ticket);
      } catch (err) {
        if (err instanceof TicketError) {
          throw new McpToolError(err.code === 'conflict' ? 'conflict' : 'invalid', err.message);
        }
        throw err;
      }
    }
  );

  server.registerTool(
    'get_workflow_ticket',
    {
      title: 'Get workflow ticket',
      description: 'Get one workflow ticket (status, prompt, touched files, diffs, GitHub PR fields).',
      inputSchema: { ticketId: z.string().describe('Workflow ticket id (uuid)') },
    },
    async ({ ticketId }) => {
      const result = await pool.query(`SELECT * FROM workflow_tickets WHERE id = $1`, [ticketId]);
      const row = result.rows[0];
      if (!row) throw new McpToolError('not_found', 'Workflow ticket not found');
      await assertSpaceReadable(row.space_id, userId);
      return json(serializeTicket(row));
    }
  );

  server.registerTool(
    'list_workflow_tickets',
    {
      title: 'List workflow tickets',
      description: 'List a space\u2019s workflow tickets, newest first (optionally filtered by status).',
      inputSchema: {
        spaceId: z.string().describe('Space id (uuid)'),
        status: z
          .enum(['in_progress', 'to_review', 'committed', 'merged', 'rejected'])
          .optional()
          .describe('Filter by status'),
        limit: z.number().int().min(1).max(100).optional().describe('Max results (default 25)'),
      },
    },
    async ({ spaceId, status, limit }) => {
      await assertSpaceReadable(spaceId, userId);
      const cap = Math.min(Math.max(limit ?? 25, 1), 100);
      const result = status
        ? await pool.query(
            `SELECT * FROM workflow_tickets WHERE space_id = $1 AND status = $2
             ORDER BY updated_at DESC LIMIT $3`,
            [spaceId, status, cap]
          )
        : await pool.query(
            `SELECT * FROM workflow_tickets WHERE space_id = $1
             ORDER BY updated_at DESC LIMIT $2`,
            [spaceId, cap]
          );
      return json({ tickets: result.rows.map(serializeTicket) });
    }
  );
}
