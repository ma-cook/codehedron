import { Router } from 'express';
import pool from '../db.js';
import {
  generateApiKey,
  apiKeyPrefix,
  hashApiKey,
} from '../auth/apiKeyAuth.js';

export const router = Router();

// All routes require a regular signed-in JWT (mounted with `authenticate` in
// index.js) — API keys never manage API keys.

// POST /api/keys — mint a key. The plaintext is returned exactly once.
router.post('/', async (req, res) => {
  if (!req.user || req.guest) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const name = typeof req.body?.name === 'string' && req.body.name.trim()
    ? req.body.name.trim().slice(0, 100)
    : 'MCP key';

  try {
    const key = generateApiKey();
    const result = await pool.query(
      `INSERT INTO api_keys (user_id, name, key_hash, key_prefix)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, key_prefix, created_at`,
      [req.user.sub, name, hashApiKey(key), apiKeyPrefix(key)]
    );
    res.status(201).json({ ...result.rows[0], key });
  } catch (err) {
    console.error('Create API key error:', err);
    res.status(500).json({ error: 'Failed to create API key' });
  }
});

// GET /api/keys — list the caller's keys (never the key material).
router.get('/', async (req, res) => {
  if (!req.user || req.guest) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  try {
    const result = await pool.query(
      `SELECT id, name, key_prefix, created_at, last_used_at, revoked_at
         FROM api_keys
        WHERE user_id = $1
        ORDER BY created_at DESC`,
      [req.user.sub]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('List API keys error:', err);
    res.status(500).json({ error: 'Failed to list API keys' });
  }
});

// DELETE /api/keys/:id — revoke (soft delete keeps the audit trail).
router.delete('/:id', async (req, res) => {
  if (!req.user || req.guest) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  try {
    const result = await pool.query(
      `UPDATE api_keys SET revoked_at = NOW()
        WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
        RETURNING id`,
      [req.params.id, req.user.sub]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'API key not found' });
    }
    res.json({ revoked: true });
  } catch (err) {
    console.error('Revoke API key error:', err);
    res.status(500).json({ error: 'Failed to revoke API key' });
  }
});
