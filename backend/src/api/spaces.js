import { Router } from 'express';
import { Storage } from '@google-cloud/storage';
import pool from '../db.js';
import { buildSpaceSlug, uniqueSlug } from '../utils/slug.js';
import { deleteSpaceChildren } from '../utils/spaceCleanup.js';
import { isAppAdmin } from '../auth/admin.js';

export const router = Router();

const bucketName = process.env.GCS_BUCKET;
const storage = bucketName ? new Storage() : null;

const VALID_SPACE_TYPES = [
  'diagram',
  'brain_space',
  'earth',
  'github_control_panel',
  'svg',
];

const isValidSpaceType = (type) => VALID_SPACE_TYPES.includes(type);
const normalizeSpaceType = (type) => (isValidSpaceType(type) ? type : 'diagram');

/**
 * API-shape mapping: the frontend reads/writes camelCase for the diagram
 * persistence fields, while the DB (and the scanner worker) use snake_case.
 * Emitting both keeps the row backward-compatible for any snake_case readers.
 */
export function serializeSpace(row) {
  if (!row) return row;
  return {
    ...row,
    slug: row.slug || null,
    ownerId: row.owner_id,
    sharedWith: row.shared_with,
    isPublic: row.is_public,
    markdownStorageUrl: row.markdown_storage_url,
    repoContentsStorageUrl: row.repo_contents_storage_url,
    diagramCommitSha: row.diagram_commit_sha,
    diagramRepo: row.diagram_repo,
    // Top-level convenience read for clients (SpacesTable renders an icon per
    // type); the authoritative value stays in metadata.type.
    type: normalizeSpaceType(row.metadata?.type),
    isHome: row.is_home === true,
  };
}

// Accept either case from clients; the DB column + scanner worker use snake_case.
function pick(req, camel, snake) {
  return req.body[camel] !== undefined ? req.body[camel] : req.body[snake];
}

router.get('/', async (req, res) => {
  const userId = req.user.sub;
  try {
    const result = await pool.query(
      `SELECT s.* FROM spaces s
       WHERE s.owner_id = $1
          OR s.shared_with @> $2::jsonb
          OR EXISTS (
            SELECT 1
            FROM organizations o
            LEFT JOIN org_members m ON m.org_id = o.id AND m.user_id = $1
            WHERE (o.owner_id = $1 OR m.user_id = $1)
              AND s.shared_with_orgs ? o.id::text
          )
       ORDER BY s.updated_at DESC`,
      [userId, JSON.stringify([userId])]
    );
    res.json(result.rows.map(serializeSpace));
  } catch (err) {
    console.error('List spaces error:', err);
    res.status(500).json({ error: 'Failed to list spaces' });
  }
});

router.post('/', async (req, res) => {
  const userId = req.user.sub;
  const { name, is_public, metadata } = req.body;
  if (!name) return res.status(400).json({ error: 'Name is required' });
  // Reject unknown space types up front so bad payloads never reach the DB.
  if (metadata?.type !== undefined && !isValidSpaceType(metadata.type)) {
    return res.status(400).json({
      error: `Invalid space type: ${JSON.stringify(metadata.type)}. Valid types: ${VALID_SPACE_TYPES.join(', ')}`,
    });
  }
  // "Home" (the space showcased on the pre-login landing page) is an
  // admin-only flag. Non-admins can send it — it is silently ignored.
  // Home spaces are forced public: pre-login visitors must be able to read
  // them. Only one space can be Home at a time — the new Home replaces the
  // previous one (the partial unique index is the hard backstop).
  const wantsHome = req.body.isHome === true && isAppAdmin(req.user);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    if (wantsHome) {
      await client.query(`UPDATE spaces SET is_home = false WHERE is_home = true`);
    }

    // Derive the URL slug from the owner's display name + the space name. The
    // uniqueness check + insert share a transaction so two concurrent creates
    // can't observe the same free slug (the unique index is the backstop).
    const ownerResult = await client.query(
      `SELECT display_name, email FROM users WHERE id = $1`,
      [userId]
    );
    const base = buildSpaceSlug(ownerResult.rows[0] || {}, name);
    const slug = await uniqueSlug(base, async (candidate) => {
      const hit = await client.query(
        `SELECT 1 FROM spaces WHERE slug = $1`,
        [candidate]
      );
      return hit.rows.length > 0;
    });

    const result = await client.query(
      `INSERT INTO spaces (owner_id, name, is_public, metadata, slug, is_home)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [userId, name, wantsHome ? true : is_public || false, metadata || {}, slug, wantsHome]
    );
    await client.query('COMMIT');
    res.status(201).json(serializeSpace(result.rows[0]));
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Create space error:', err);
    res.status(500).json({ error: 'Failed to create space' });
  } finally {
    client.release();
  }
});

// Translate a human-readable slug into the canonical space UUID. Minimal,
// non-owner-scoped metadata: the slug is the shareable capability, and the
// caller (browser) still needs its own credentials for the space's actual
// data routes. Exported and mounted with optionalAuth in index.js BEFORE the
// authenticate-guarded router so anonymous visitors can resolve open-space
// share links — previously this lived inside the auth router and 401'd the
// token-less, dead-ending the anonymous slug URL flow.
export async function resolveSpaceSlugHandler(req, res) {
  try {
    const result = await pool.query(
      `SELECT id, owner_id, name, is_public, metadata
       FROM spaces WHERE slug = $1`,
      [req.params.slug]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Space not found' });
    }
    const row = result.rows[0];
    res.json({
      id: row.id,
      ownerId: row.owner_id,
      name: row.name,
      isPublic: row.is_public,
      metadata: row.metadata,
      type: normalizeSpaceType(row.metadata?.type),
    });
  } catch (err) {
    console.error('Resolve space error:', err);
    res.status(500).json({ error: 'Failed to resolve space' });
  }
}

export async function getSpaceHandler(req, res) {
  // A presented-but-invalid token must surface as 401, not as "Space not
  // found": api-client refreshes on 401 (self-healing an expired access
  // token), but a 404 here makes owned spaces look deleted.
  if (req.authFailed) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  const userId = req.user?.sub || '';
  try {
    const result = await pool.query(
      `SELECT s.* FROM spaces s
       WHERE s.id = $1
          AND (
            s.is_public
            OR s.owner_id = $2
            OR s.shared_with @> $3::jsonb
            OR EXISTS (
              SELECT 1
              FROM organizations o
              LEFT JOIN org_members m ON m.org_id = o.id AND m.user_id = $2
              WHERE (o.owner_id = $2 OR m.user_id = $2)
                AND s.shared_with_orgs ? o.id::text
            )
          )`,
       [req.params.id, userId, JSON.stringify([userId])]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Space not found' });
    res.json(serializeSpace(result.rows[0]));
  } catch (err) {
    console.error('Get space error:', err);
    res.status(500).json({ error: 'Failed to get space' });
  }
}

router.get('/:id', getSpaceHandler);

router.patch('/:id', async (req, res) => {
  const userId = req.user.sub;
  const {
    name,
    is_public,
    shared_with,
    shared_with_orgs,
    metadata,
    markdown_storage_url = pick(req, 'markdownStorageUrl', 'markdown_storage_url'),
    diagram_commit_sha = pick(req, 'diagramCommitSha', 'diagram_commit_sha'),
    diagram_repo = pick(req, 'diagramRepo', 'diagram_repo'),
  } = req.body;
  try {
    let orgIds;
    if (shared_with_orgs !== undefined) {
      if (!Array.isArray(shared_with_orgs)) {
        return res.status(400).json({ error: 'shared_with_orgs must be an array' });
      }
      orgIds = [...new Set(shared_with_orgs.filter((id) => typeof id === 'string'))];
      if (orgIds.length > 0) {
        const allowed = await pool.query(
          `SELECT o.id::text AS id
           FROM organizations o
           LEFT JOIN org_members m ON m.org_id = o.id AND m.user_id = $1
           WHERE o.id::text = ANY($2::text[])
             AND (o.owner_id = $1 OR m.user_id = $1)`,
          [userId, orgIds]
        );
        if (allowed.rows.length !== orgIds.length) {
          return res.status(403).json({ error: 'You can only share with organizations you belong to' });
        }
      }
    }

    // Same type guard as POST: a PATCH must never overwrite metadata.type
    // with an unknown value (frontend routing keys off it).
    if (metadata !== undefined && metadata !== null && metadata.type !== undefined
        && !isValidSpaceType(metadata.type)) {
      return res.status(400).json({
        error: `Invalid space type: ${JSON.stringify(metadata.type)}. Valid types: ${VALID_SPACE_TYPES.join(', ')}`,
      });
    }

    const result = await pool.query(
      `UPDATE spaces SET
        name = COALESCE($1, name),
        is_public = COALESCE($2, is_public),
        shared_with = COALESCE($3, shared_with),
        metadata = COALESCE($4, metadata),
        markdown_storage_url = COALESCE($5, markdown_storage_url),
        diagram_commit_sha = COALESCE($6, diagram_commit_sha),
        diagram_repo = COALESCE($7, diagram_repo),
        shared_with_orgs = COALESCE($8, shared_with_orgs),
        updated_at = NOW()
       WHERE id = $9 AND owner_id = $10
       RETURNING *`,
      [
        name,
        is_public,
        shared_with === undefined ? undefined : JSON.stringify(shared_with),
        metadata,
        markdown_storage_url,
        diagram_commit_sha,
        diagram_repo,
        orgIds === undefined ? undefined : JSON.stringify(orgIds),
        req.params.id,
        userId,
      ]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Space not found or not owner' });
    res.json(serializeSpace(result.rows[0]));
  } catch (err) {
    console.error('Update space error:', err);
    res.status(500).json({ error: 'Failed to update space' });
  }
});

router.delete('/:id', async (req, res) => {
  const userId = req.user.sub;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const auth = await client.query(
      `SELECT id, markdown_storage_url, repo_contents_storage_url
       FROM spaces WHERE id = $1 AND owner_id = $2`,
      [req.params.id, userId]
    );
    if (auth.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Space not found or not owner' });
    }

    const storedFiles = [
      auth.rows[0].markdown_storage_url,
      auth.rows[0].repo_contents_storage_url,
    ].filter((filePath) => filePath?.startsWith('uploads/'));

    const spaceId = req.params.id;
    await deleteSpaceChildren(client, [spaceId]);
    await client.query(`DELETE FROM spaces WHERE id = $1`, [spaceId]);

    await client.query('COMMIT');

    if (storage && storedFiles.length > 0) {
      await Promise.all(
        storedFiles.map((filePath) =>
          storage.bucket(bucketName).file(filePath).delete().catch((cleanupErr) => {
            if (cleanupErr.code !== 404) {
              console.warn(`[spaces] failed to delete ${filePath}: ${cleanupErr.message}`);
            }
          })
        )
      );
    }

    res.json({ deleted: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Delete space error:', err);
    res.status(500).json({ error: 'Failed to delete space' });
  } finally {
    client.release();
  }
});

// GET /api/home-space — public, unauthenticated: identifies the space that is
// currently showcased on the pre-login landing page. Returns { home: null }
// when no Home space is assigned (or it was deleted — the flag dies with the
// row). Mounted in index.js outside the authenticate-gated /api/spaces router
// because anonymous visitors need it before they have credentials.
export async function getHomeSpaceHandler(req, res) {
  try {
    const result = await pool.query(
      `SELECT id, owner_id, name, slug, is_public FROM spaces WHERE is_home = true LIMIT 1`
    );
    const row = result.rows[0];
    if (!row) return res.json({ home: null });
    res.json({
      home: {
        id: row.id,
        ownerId: row.owner_id,
        name: row.name,
        slug: row.slug,
        isPublic: row.is_public,
      },
    });
  } catch (err) {
    console.error('Get home space error:', err);
    res.status(500).json({ error: 'Failed to resolve home space' });
  }
}
