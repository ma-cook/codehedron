import { safeSetItem, safeGetItem, safeRemoveItem } from './utils/safeLocalStorage';
import { io } from 'socket.io-client';
import { getGuestSocketToken } from './services/guestSocketService';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8080';
const WS_URL = import.meta.env.VITE_WS_URL || API_BASE;

let accessToken = null;
let refreshToken = null;
let refreshPromise = null;

export function setTokens(access, refresh) {
  accessToken = access;
  refreshToken = refresh;
  if (access) {
    safeSetItem('accessToken', access);
  } else {
    safeRemoveItem('accessToken');
  }
  if (refresh) {
    safeSetItem('refreshToken', refresh);
  } else {
    safeRemoveItem('refreshToken');
  }
}

export function loadTokens() {
  accessToken = safeGetItem('accessToken');
  refreshToken = safeGetItem('refreshToken');
  return { accessToken, refreshToken };
}

export function clearTokens() {
  accessToken = null;
  refreshToken = null;
  safeRemoveItem('accessToken');
  safeRemoveItem('refreshToken');
}

async function refreshAccessToken() {
  if (!refreshToken) throw new Error('No refresh token');
  if (refreshPromise) return refreshPromise;
  refreshPromise = fetch(`${API_BASE}/api/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken }),
  }).then(async (res) => {
  // 304 Not Modified: the browser already holds the identical cached body
  // (conditional GET revalidation), so there is no payload. Returning null
  // lets pollers treat it as a clean "nothing changed" signal instead of an
  // error.
  if (res.status === 304) {
    return null;
  }

  if (!res.ok) {
      clearTokens();
      throw new Error('Refresh failed');
    }
    const data = await res.json();
    setTokens(data.accessToken, data.refreshToken || refreshToken);
    return data.accessToken;
  }).finally(() => { refreshPromise = null; });
  return refreshPromise;
}

export async function api(path, options = {}) {
  const { body, method, headers = {}, retries = 1, params } = options;
  let url = path;
  if (params) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) search.append(key, item);
      } else {
        search.set(key, value);
      }
    }
    const qs = search.toString();
    if (qs) {
      url = `${path}${path.includes('?') ? '&' : '?'}${qs}`;
    }
  }
  loadTokens();
  const makeRequest = async (token) => {
    const res = await fetch(`${API_BASE}${url}`, {
      method: method || (body ? 'POST' : 'GET'),
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    });
    return res;
  };

  let res = await makeRequest(accessToken);
  if (res.status === 401 && retries > 0 && refreshToken) {
    try {
      const newToken = await refreshAccessToken();
      res = await makeRequest(newToken);
    } catch {
      clearTokens();
      // For public space access, don't force logout/throw session expired
      if (url && (url.includes('/api/spaces/') || url.includes('/spaces/'))) {
        try {
          res = await makeRequest(null);
          if (res.ok) {
            const text = await res.text();
            return text ? JSON.parse(text) : null;
          }
        } catch { /* anonymous retry failed — fall through to logout */ }
      }
      window.dispatchEvent(new CustomEvent('auth:logout'));
      throw new Error('Session expired');
    }
  }

  if (res.status === 401 && (url && (url.includes('/api/spaces/') || url.includes('/spaces/')))) {
    try {
      const resNoAuth = await makeRequest(null);
      if (resNoAuth.ok) {
        const text = await resNoAuth.text();
        return text ? JSON.parse(text) : null;
      }
    } catch { /* anonymous retry failed — surface the original 401 */ }
  }

  if (res.status === 304) {
    return null; // Not Modified — nothing changed, no payload (see pollers)
  }

  if (!res.ok) {
    const err = await res.text().catch(() => 'Request failed');
    throw new Error(`${res.status}: ${err}`);
  }

  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

api.get = (path, opts) => api(path, { ...opts, method: 'GET' });
api.post = (path, body, opts) => api(path, { ...opts, method: 'POST', body });
api.patch = (path, body, opts) => api(path, { ...opts, method: 'PATCH', body });
api.delete = (path, opts) => api(path, { ...opts, method: 'DELETE' });

let socket = null;
let socketCallbacks = new Map();
// Anonymous-visitor socket: while a guest token is being minted, emissions
// are buffered and flushed on connect; callbacks registered via onSocket
// are stored in socketCallbacks and replayed onto the socket at creation.
let guestConnecting = false;
let guestPendingEmits = [];

function attachStoredCallbacks(s) {
  socketCallbacks.forEach((callback, key) => {
    if (!key.startsWith('event:')) return;
    s.on(key.slice('event:'.length), callback);
  });
}

async function connectAsGuest() {
  if (guestConnecting) return;
  guestConnecting = true;
  try {
    const guestToken = await getGuestSocketToken();
    if (!guestToken) return;

    const globalIo = window.__SOCKET_IO__?.io;
    const ioImpl = globalIo || io;
    if (!ioImpl) return;

    const s = ioImpl(WS_URL, {
      auth: { token: guestToken },
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionAttempts: 20,
    });
    s._isGuestSocket = true;
    socket = s;

    attachStoredCallbacks(s);
    s.on('connect', () => {
      const pending = guestPendingEmits;
      guestPendingEmits = [];
      for (const [event, data] of pending) s.emit(event, data);
    });
    s.on('connect_error', async (err) => {
      if (!/auth|token/i.test(err.message)) return;
      // Guest tokens expire after 1h — force a fresh mint and reconnect.
      const fresh = await getGuestSocketToken(true);
      if (fresh) {
        s.auth = { token: fresh };
        s.connect();
      }
    });
    s.connect();
  } finally {
    guestConnecting = false;
  }
}

export function getSocket() {
  if (socket) return socket;
  loadTokens();
  if (!accessToken) {
    // Anonymous visitor (e.g. viewing a public space): mint a guest token
    // and connect the websocket for it. Callers see null until it lands —
    // the same value they already handle — and buffered emissions/stored
    // callbacks are flushed on connect.
    connectAsGuest();
    return null;
  }

  const globalIo = window.__SOCKET_IO__?.io;
  const ioImpl = globalIo || io;
  if (!ioImpl) return null;

  socket = ioImpl(WS_URL, {
    auth: { token: accessToken },
    transports: ['websocket'],
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionAttempts: 20,
  });

  attachStoredCallbacks(socket);

  socket.on('connect_error', async (err) => {
    if (/auth|token/i.test(err.message) && refreshToken) {
      try {
        const newToken = await refreshAccessToken();
        socket.auth = { token: newToken };
        socket.connect();
      } catch { /* ignore */ }
    }
  });

  socket.on('disconnect', () => {
    socketCallbacks.forEach((cb, event) => {
      if (event.startsWith('internal:')) return;
    });
  });

  return socket;
}

export function connectSocket() {
  const s = getSocket();
  if (s && !s.connected) s.connect();
  return s;
}

export function disconnectSocket() {
  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
    socket = null;
  }
  guestPendingEmits = [];
}

export function onSocket(event, callback) {
  const s = getSocket();
  if (s) s.on(event, callback);
  socketCallbacks.set(`event:${event}`, callback);
  return () => {
    if (socket) socket.off(event, callback);
    socketCallbacks.delete(`event:${event}`);
  };
}

export function emitSocket(event, data) {
  const s = getSocket();
  if (s?.connected) {
    s.emit(event, data);
    return;
  }
  // While the anonymous visitor's guest socket is still connecting, buffer
  // the emission and flush it on connect — previously these were silently
  // dropped (e.g. guest presence and chat joins at mount time).
  if (!accessToken && (!s || !s.connected)) {
    if (guestPendingEmits.length < 50) guestPendingEmits.push([event, data]);
  }
}
