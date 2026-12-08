// ---------------------------------------------------------------------------
// ApiKeysPanel — create/list/revoke personal access tokens (chd_…) used to
// authenticate machine-to-machine clients (MCP server, CLI tooling) against
// the CodeHedron API.
//
// Opened from the landing top-bar avatar dropdown ("API keys"). The plaintext
// key is returned by the server exactly once — the panel shows it with a copy
// button and a one-time warning until the user dismisses it.
// ---------------------------------------------------------------------------

import { memo, useCallback, useEffect, useState } from 'react';
import { api } from '../../api-client';
import { confirmDialog, notify } from '../../stores/dialogStore';
import './ApiKeysPanel.css';

function formatDate(value) {
  if (!value) return '—';
  try {
    return new Date(value).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return '—';
  }
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through */
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

const ApiKeysPanel = memo(function ApiKeysPanel({ show, onClose }) {
  const [keys, setKeys] = useState([]);
  const [loading, setLoading] = useState(false);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  // Plaintext key shown exactly once after creation, until dismissed.
  const [freshKey, setFreshKey] = useState(null);
  const [copied, setCopied] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      // api() returns the parsed JSON body (null on 204/304) and THROWS on
      // HTTP errors — it never returns a fetch Response. Treating its result
      // as a Response (res.json()/res.ok) made every load fail with
      // "res.json is not a function" and left the list permanently empty.
      const data = await api('/api/keys');
      setKeys(Array.isArray(data) ? data : []);
    } catch {
      notify('Failed to load API keys', { type: 'error' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (show) {
      setFreshKey(null);
      void refresh();
    }
  }, [show, refresh]);

  const handleCreate = useCallback(async () => {
    if (creating) return;
    setCreating(true);
    try {
      // api() throws on non-2xx (with the server's error message) and
      // returns the parsed body on success — no Response object to inspect.
      const created = await api('/api/keys', {
        method: 'POST',
        body: { name: newName.trim() || 'MCP key' },
      });
      if (!created || typeof created.key !== 'string') {
        throw new Error(created?.error || 'Failed to create API key');
      }
      setFreshKey({ key: created.key, name: created.name, prefix: created.key_prefix });
      setCopied(false);
      setNewName('');
      void refresh();
    } catch (err) {
      notify(err.message || 'Failed to create API key', { type: 'error' });
    } finally {
      setCreating(false);
    }
  }, [creating, newName, refresh]);

  const handleCopy = useCallback(async () => {
    if (!freshKey) return;
    const ok = await copyText(freshKey.key);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      notify('Copy failed — select the key and copy it manually', { type: 'error' });
    }
  }, [freshKey]);

  const handleRevoke = useCallback(
    async (key) => {
      const confirmed = await confirmDialog({
        title: 'Revoke API key',
        message: `Revoke "${key.name}" (${key.key_prefix}…)? Clients using it will immediately lose access.`,
        confirmLabel: 'Revoke',
        cancelLabel: 'Cancel',
      });
      if (!confirmed) return;
      try {
        // api() throws on failure (with the HTTP status/message), so a
        // resolved promise means the revoke landed.
        await api(`/api/keys/${key.id}`, { method: 'DELETE' });
        notify('API key revoked', { type: 'success' });
        void refresh();
      } catch (err) {
        notify(err.message || 'Failed to revoke API key', { type: 'error' });
      }
    },
    [refresh]
  );

  if (!show) return null;

  return (
    <div className="api-keys-overlay" onMouseDown={(e) => e.stopPropagation()}>
      <div className="api-keys-panel">
        <div className="api-keys-head">
          <h2>API keys</h2>
          <button type="button" className="api-keys-close" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <p className="api-keys-intro">
          Personal access tokens authenticate external clients — such as MCP
          servers, coding agents and CLI tooling — against your CodeHedron
          account. Treat them like passwords: they are shown only once.
        </p>

        {freshKey && (
          <div className="api-keys-fresh">
            <div className="api-keys-fresh-title">
              &ldquo;{freshKey.name}&rdquo; created — copy it now, it will not be shown again
            </div>
            <div className="api-keys-fresh-row">
              <code className="api-keys-fresh-key">{freshKey.key}</code>
              <button type="button" className="api-keys-btn" onClick={handleCopy}>
                {copied ? 'Copied ✓' : 'Copy'}
              </button>
              <button
                type="button"
                className="api-keys-btn api-keys-btn-secondary"
                onClick={() => setFreshKey(null)}
              >
                Done
              </button>
            </div>
          </div>
        )}

        <div className="api-keys-create">
          <input
            type="text"
            value={newName}
            placeholder="Key name (e.g. Claude Desktop)"
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleCreate();
            }}
            maxLength={100}
          />
          <button
            type="button"
            className="api-keys-btn api-keys-btn-primary"
            disabled={creating}
            onClick={() => void handleCreate()}
          >
            {creating ? '…' : 'Create key'}
          </button>
        </div>

        <div className="api-keys-list">
          {loading && <div className="api-keys-empty">Loading…</div>}
          {!loading && keys.length === 0 && (
            <div className="api-keys-empty">No API keys yet.</div>
          )}
          {keys.map((key) => (
            <div
              key={key.id}
              className={`api-keys-row ${key.revoked_at ? 'revoked' : ''}`}
            >
              <div className="api-keys-row-main">
                <span className="api-keys-row-name">{key.name}</span>
                <span className="api-keys-row-prefix">{key.key_prefix}…</span>
              </div>
              <div className="api-keys-row-meta">
                <span>Created {formatDate(key.created_at)}</span>
                <span>Last used {formatDate(key.last_used_at)}</span>
                {key.revoked_at ? (
                  <span className="api-keys-revoked-label">Revoked</span>
                ) : (
                  <button
                    type="button"
                    className="api-keys-btn api-keys-btn-danger"
                    onClick={() => void handleRevoke(key)}
                  >
                    Revoke
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
});

ApiKeysPanel.displayName = 'ApiKeysPanel';

export default ApiKeysPanel;
