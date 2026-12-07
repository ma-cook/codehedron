import crypto from 'crypto';
import pool from '../db.js';

// API keys look like `chd_<43 url-safe base64 chars>` (32 random bytes).
// Only the SHA-256 hash is stored; the plaintext is shown exactly once at
// creation. This middleware authenticates the MCP endpoint (and any other
// machine-to-machine surface) — it shapes req.user identically to the JWT
// middleware so shared handlers keep working.

const KEY_PATTERN = /^chd_[A-Za-z0-9_-]{43}$/;

// `last_used_at` is best-effort: at most one UPDATE per key per minute per
// instance, so heavy tool loops don't turn every call into a write.
const LAST_USED_FLUSH_MS = 60_000;
const pendingLastUsed = new Map(); // apiKeyId -> scheduled
let lastUsedTimer = null;

export function hashApiKey(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

function scheduleLastUsedTouch(keyId) {
  if (pendingLastUsed.has(keyId)) return;
  const runAt = Date.now() + LAST_USED_FLUSH_MS;
  pendingLastUsed.set(keyId, runAt);
  if (!lastUsedTimer) {
    lastUsedTimer = setTimeout(flushLastUsed, LAST_USED_FLUSH_MS);
    lastUsedTimer.unref?.();
  }
}

async function flushLastUsed() {
  lastUsedTimer = null;
  const ids = [...pendingLastUsed.keys()];
  pendingLastUsed.clear();
  if (ids.length === 0) return;
  try {
    await pool.query(
      `UPDATE api_keys SET last_used_at = NOW() WHERE id = ANY($1::uuid[])`,
      [ids]
    );
  } catch (err) {
    console.error('API key last_used_at update failed:', err.message);
  }
}

export function generateApiKey() {
  const secret = crypto.randomBytes(32).toString('base64url'); // 43 chars
  return `chd_${secret}`;
}

export function apiKeyPrefix(key) {
  return key.slice(0, 12);
}

export async function authenticateApiKey(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing authorization header' });
  }

  const token = header.slice(7).trim();
  if (!KEY_PATTERN.test(token)) {
    return res.status(401).json({ error: 'Invalid API key format' });
  }

  try {
    const { rows } = await pool.query(
      `SELECT k.id AS key_id, k.revoked_at,
              u.id AS user_id, u.email, u.display_name, u.photo_url
         FROM api_keys k
         JOIN users u ON u.id = k.user_id
        WHERE k.key_hash = $1`,
      [hashApiKey(token)]
    );
    const row = rows[0];
    if (!row) {
      return res.status(401).json({ error: 'Invalid API key' });
    }
    if (row.revoked_at) {
      return res.status(401).json({ error: 'API key has been revoked' });
    }

    // Same req.user shape as the JWT middleware (sub/uid/name/picture plus
    // the email the JWT payload carries) so shared handlers work unchanged.
    req.user = {
      sub: row.user_id,
      uid: row.user_id,
      email: row.email,
      name: row.display_name,
      displayName: row.display_name,
      picture: row.photo_url,
      photoURL: row.photo_url,
      viaApiKey: true,
    };
    req.auth = { apiKeyId: row.key_id };

    scheduleLastUsedTouch(row.key_id);
    next();
  } catch (err) {
    console.error('API key auth error:', err);
    return res.status(500).json({ error: 'Failed to verify API key' });
  }
}
