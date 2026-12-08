/**
 * guestSocketService.js
 *
 * Mints short-lived guest JWTs for anonymous visitors so they can use the
 * websocket surface (group chat, presence) on public spaces. The backend
 * already accepts guest tokens everywhere: POST /api/auth/guest (no auth)
 * mints a 1h guest JWT, the WS handshake verifies it against
 * JWT_GUEST_SECRET, and the chat/presence handlers store the guest id.
 *
 * The token is deliberately kept OUT of the main token slots: a guest Bearer
 * attached to REST requests would 500 some handlers (e.g. GET /api/spaces
 * reads req.user.sub when only req.guest is set). It is used exclusively by
 * the socket handshake, and re-minted when stale.
 */

const TOKEN_KEY = 'guestSocketToken';
const MINTED_AT_KEY = 'guestSocketTokenMintedAt';

// Guest JWTs live 1h (backend/src/auth/handlers.js). Re-mint well before
// expiry so a long-lived tab never silently drops off the socket.
const STALE_AFTER_MS = 45 * 60 * 1000;

let mintPromise = null;

function readCached() {
  try {
    const token = sessionStorage.getItem(TOKEN_KEY);
    const mintedAt = Number(sessionStorage.getItem(MINTED_AT_KEY)) || 0;
    if (!token || !mintedAt) return null;
    if (Date.now() - mintedAt > STALE_AFTER_MS) return null;
    return token;
  } catch {
    return null;
  }
}

function cache(token) {
  try {
    sessionStorage.setItem(TOKEN_KEY, token);
    sessionStorage.setItem(MINTED_AT_KEY, String(Date.now()));
  } catch { /* non-fatal */ }
}

/**
 * Returns a usable guest socket token, or null when minting fails.
 * `force` skips the cache (used on auth-related connect errors, where the
 * cached token may be the thing that expired).
 */
export async function getGuestSocketToken(force = false) {
  if (!force) {
    const cached = readCached();
    if (cached) return cached;
  }
  if (mintPromise) return mintPromise;

  mintPromise = (async () => {
    try {
      // Raw fetch, not api(): the guest route is unauthenticated and must
      // not trigger the token refresh dance.
      const res = await fetch(
        `${import.meta.env.VITE_API_URL || 'http://localhost:8080'}/api/auth/guest`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' } }
      );
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      const token = data?.accessToken || data?.token || null;
      if (!token) return null;
      cache(token);
      return token;
    } catch {
      return null;
    } finally {
      mintPromise = null;
    }
  })();

  return mintPromise;
}
