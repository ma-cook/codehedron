import pool from '../db.js';

// workflowTickets — workflow-ticket creation shared by the REST route
// (backend/src/api/workflow.js) and the MCP worker tools.

const MAX_PROMPT_LENGTH = 200000;
const MAX_FILES = 500;
const MAX_DIFFS = 500;

export class TicketError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // 'invalid' | 'conflict'
  }
}

export function serializeTicket(row) {
  return {
    id: row.id,
    spaceId: row.space_id,
    userId: row.user_id,
    userName: row.user_name,
    userPicture: row.user_picture,
    promptPreview: row.prompt_preview,
    promptFull: row.prompt_full,
    status: row.status,
    filesTouched: row.files_touched || [],
    diffs: row.diffs || [],
    planTaskId: row.plan_task_id || null,
    githubBranch: row.github_branch || null,
    githubBaseBranch: row.github_base_branch || null,
    githubPrNumber: row.github_pr_number || null,
    githubPrUrl: row.github_pr_url || null,
    githubMergeCommitSha: row.github_merge_commit_sha || null,
    githubPrState: row.github_pr_state || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    committedAt: row.committed_at,
  };
}

// Create a ticket; when `planTaskId` is provided the task must be claimed by
// the same user (mirrors the REST route's transaction).
export async function createWorkflowTicket(
  spaceId,
  user,
  { promptFull = '', promptPreview = '', filesTouched = [], diffs = [], planTaskId = null } = {}
) {
  const cleanFull = (typeof promptFull === 'string' ? promptFull : '').slice(0, MAX_PROMPT_LENGTH);
  const cleanPreview = (promptPreview || cleanFull).slice(0, 120);
  if (!cleanPreview) {
    throw new TicketError('invalid', 'promptPreview is required');
  }

  const cleanFiles = (Array.isArray(filesTouched) ? filesTouched : [])
    .filter((file) => typeof file === 'string')
    .slice(0, MAX_FILES);
  const cleanDiffs = (Array.isArray(diffs) ? diffs : [])
    .filter((diff) => diff && typeof diff === 'object')
    .slice(0, MAX_DIFFS);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    if (planTaskId) {
      const claim = await client.query(
        `SELECT id FROM plan_tasks
         WHERE id = $1 AND space_id = $2 AND status = 'working_on' AND claimed_by = $3
         FOR UPDATE`,
        [planTaskId, spaceId, user.sub]
      );
      if (claim.rows.length === 0) {
        await client.query('ROLLBACK');
        throw new TicketError('conflict', 'Plan task is not claimed by this user');
      }
    }

    const result = await client.query(
      `INSERT INTO workflow_tickets
         (space_id, user_id, user_name, user_picture, prompt_preview, prompt_full,
          files_touched, diffs, plan_task_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)
       RETURNING *`,
      [
        spaceId,
        user.sub,
        user.name || user.email || 'Anonymous',
        user.picture || null,
        cleanPreview,
        cleanFull,
        JSON.stringify(cleanFiles),
        JSON.stringify(cleanDiffs),
        planTaskId,
      ]
    );

    if (planTaskId) {
      await client.query(`UPDATE plan_tasks SET ticket_id = $1 WHERE id = $2`, [
        result.rows[0].id,
        planTaskId,
      ]);
    }

    await client.query('COMMIT');
    return serializeTicket(result.rows[0]);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    throw err;
  } finally {
    client.release();
  }
}

