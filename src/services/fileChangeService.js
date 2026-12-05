import { onSocket, emitSocket } from '../api-client';
import useAuthStore from '../stores/authStore';
import { safeSetItem } from '../utils/safeLocalStorage';
import { getContentStore } from './context/contentStore';
import { summarizeChangeRegions } from './context/diffUtils';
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

// Paths with local (this browser, not yet superseded by a merge) edits — the
// F1 re-anchor skips these so a concurrent run never reverts another
// window's in-flight uncommitted work to GitHub HEAD.
export function getLocallyEditedPaths() {
  const paths = new Set();
  for (const [path, change] of changesByPath) {
    if (change.source === 'local') paths.add(path);
  }
  return paths;
}

// Space-scoped socket subscriptions (single global listener; the last space
// that initialized wins, matching how the rest of the app tracks spaces).
let _unsubs = [];
let _spaceId = null;

// Mark a content-store entry suspect so the next read_file re-fetches it from
// GitHub instead of serving a pre-merge copy. In-memory only: a reload resets
// the session stamp and revalidates everything anyway.
function invalidateContentStoreEntry(filePath) {
  try {
    const store = getContentStore();
    for (const id of [`repo:${filePath}`, `github:${filePath}`]) {
      const entry = store.getEntry(id);
      if (entry) entry.lastUpdated = 0;
    }
  } catch { /* non-fatal */ }
}

export function initFileChangeSync(spaceId) {
  if (_spaceId === spaceId && _unsubs.length > 0) return;
  _unsubs.forEach((fn) => fn?.());
  _unsubs = [];
  _spaceId = spaceId || null;
  clearFileChanges();
  if (!spaceId) return;
  _unsubs.push(onSocket('file:changed', (data) => {
    if (data?.spaceId !== spaceId || !data?.filePath) return;
    recordChange(data.filePath, {
      at: data.at || Date.now(),
      by: data.userName || 'another LLM',
      planTitle: null,
      regions: Array.isArray(data.regions) ? data.regions : null,
      source: 'socket',
      originWindowId: data.originWindowId ?? null,
      originSpaceId: spaceId,
    });
  }));
  // Another browser merged a PR: record change entries (with regions parsed
  // from the PR patch) and invalidate the local copies so the next read is
  // fresh from GitHub. This is the live cross-user merge propagation path.
  _unsubs.push(onSocket('repo:files-changed', (data) => {
    if (data?.spaceId !== spaceId || !Array.isArray(data.files)) return;
    for (const file of data.files) {
      if (!file?.path) continue;
      recordChange(file.path, {
        at: Date.now(),
        by: 'a merged pull request',
        planTitle: null,
        regions: Array.isArray(file.regions) ? file.regions : null,
        source: 'merge',
        originWindowId: null,
        originSpaceId: spaceId,
      });
      invalidateContentStoreEntry(file.path);
    }
    if (data.sha) safeSetItem(`diagramCommitSha_${spaceId}`, data.sha);
  }));
}

/**
 * Record + broadcast a repo file edit by this browser's LLM.
 * - local map entry (same-browser freshness for other windows)
 * - `file:changed` socket broadcast (other browsers)
 * - plan activity row when a plan is bound (cross-user feed)
 * `before`/`after` (the pre- and post-edit content, when the caller has them)
 * produce compact changed-regions so receiving harnesses can re-read a small
 * window instead of the whole file.
 */
export function notifyFileEdited({
  spaceId,
  filePath,
  planId,
  planTitle,
  windowId,
  providerId,
  model,
  before,
  after,
}) {
  if (!filePath) return;
  const user = useAuthStore.getState().getUser();
  const userName = user?.name || user?.email || 'Anonymous';
  const at = Date.now();
  let regions = null;
  try {
    regions = summarizeChangeRegions(before, after);
  } catch { /* non-fatal */ }

  recordChange(filePath, {
    at,
    by: userName,
    planTitle: planTitle || null,
    regions,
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
      regions,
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
