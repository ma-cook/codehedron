import { onSocket, emitSocket } from '../api-client';
import useAuthStore from '../stores/authStore';
import {
  addPlanActivityApi,
  emitPlanActivity,
} from './planApiService';

/**
 * Cross-LLM file freshness tracking.
 *
 * When an LLM edits or writes a repo file, every other session (same-browser
 * windows and other users' browsers via socket) records the change. Running
 * harnesses consult getFileChange() before read/edit dispatch: if the file
 * changed after the run last saw it, the model gets a stale-content notice
 * instead of silently working from an outdated copy.
 *
 * Entries are in-memory only — they matter for live sessions; plan activity
 * rows persist the durable record of who changed what.
 */

const MAX_TRACKED_PATHS = 200;

// normalized path → { at, by, planTitle, source, originWindowId, originSpaceId }
const changesByPath = new Map();

const normalizePath = (p) => (p || '').replace(/^\.\//, '').replace(/\\/g, '/');

function recordChange(filePath, entry) {
  if (!filePath) return;
  const path = normalizePath(filePath);
  if (!changesByPath.has(path) && changesByPath.size >= MAX_TRACKED_PATHS) {
    // Prune oldest entry when the cap is hit.
    const oldest = changesByPath.keys().next().value;
    changesByPath.delete(oldest);
  }
  const previous = changesByPath.get(path);
  if (previous && previous.at > entry.at) return;
  changesByPath.set(path, entry);
}

export function getFileChange(filePath) {
  return changesByPath.get(normalizePath(filePath)) || null;
}

export function clearFileChanges() {
  changesByPath.clear();
}

// Space-scoped socket subscription (single global listener; the last space
// that initialized wins, matching how the rest of the app tracks spaces).
let _unsub = null;
let _spaceId = null;

export function initFileChangeSync(spaceId) {
  if (_spaceId === spaceId && _unsub) return;
  _unsub?.();
  _spaceId = spaceId || null;
  clearFileChanges();
  if (!spaceId) return;
  _unsub = onSocket('file:changed', (data) => {
    if (data?.spaceId !== spaceId || !data?.filePath) return;
    recordChange(data.filePath, {
      at: data.at || Date.now(),
      by: data.userName || 'another LLM',
      planTitle: null,
      source: 'socket',
      originWindowId: data.originWindowId ?? null,
      originSpaceId: spaceId,
    });
  });
}

/**
 * Record + broadcast a repo file edit by this browser's LLM.
 * - local map entry (same-browser freshness for other windows)
 * - `file:changed` socket broadcast (other browsers)
 * - plan activity row when a plan is bound (cross-user feed)
 */
export function notifyFileEdited({
  spaceId,
  filePath,
  planId,
  planTitle,
  windowId,
  providerId,
  model,
}) {
  if (!filePath) return;
  const user = useAuthStore.getState().getUser();
  const userName = user?.name || user?.email || 'Anonymous';
  const at = Date.now();

  recordChange(filePath, {
    at,
    by: userName,
    planTitle: planTitle || null,
    source: 'local',
    originWindowId: windowId ?? null,
    originSpaceId: spaceId || null,
  });

  if (spaceId) {
    emitSocket('file:changed', {
      spaceId,
      filePath,
      planId: planId || null,
      userName,
      providerId: providerId || null,
      model: model || null,
      at,
      originWindowId: windowId ?? null,
    });
  }

  if (planId) {
    const activity = {
      userId: user?.uid || user?.sub || '',
      userName,
      providerId: providerId || '',
      model: model || '',
      kind: 'file_edited',
      detail: filePath,
    };
    addPlanActivityApi(planId, activity)
      .then((row) => {
        if (row) emitPlanActivity(row, spaceId);
      })
      .catch(() => { /* non-fatal */ });
  }
}
