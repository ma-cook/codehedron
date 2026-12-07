import { z } from 'zod';
import pool from '../../db.js';
import { McpToolError, assertSpaceReadable } from './data.js';

function json(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

export function registerScanTools(server, user) {
  const userId = user?.sub || null;

  server.registerTool(
    'list_scan_jobs',
    {
      title: 'List scan jobs',
      description: 'List recent repository scan jobs enqueued by the authenticated user (status, progress, results).',
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 20)'),
      },
    },
    async ({ limit }) => {
      const cap = Math.min(Math.max(limit ?? 20, 1), 50);
      const result = await pool.query(
        `SELECT * FROM scan_jobs WHERE owner_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [userId, cap]
      );
      return json({ jobs: result.rows });
    }
  );

  server.registerTool(
    'get_scan_job',
    {
      title: 'Get scan job',
      description: 'Get one scan job: status, stage, progress, error, generated object/connection counts, and output storage URLs.',
      inputSchema: { jobId: z.string().describe('Scan job id (uuid)') },
    },
    async ({ jobId }) => {
      const result = await pool.query(`SELECT * FROM scan_jobs WHERE id = $1`, [jobId]);
      const job = result.rows[0];
      if (!job) throw new McpToolError('not_found', 'Scan job not found');
      if (job.owner_id !== userId) {
        await assertSpaceReadable(job.space_id, userId);
      }
      return json(job);
    }
  );
}
