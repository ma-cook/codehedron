import { useUIOverlayStore, useDiagramStore, useSpatialManagerStore, useSpaceManagerStore } from '../stores';
import useConnectionStore from '../stores/connectionStore';
import useObjectsStore from '../stores/objectsStore';
import useCodeStore from '../stores/codeStore';
import useChatArchiveStore from '../stores/chatArchiveStore';
import useChatWindowStore from '../stores/chatWindowStore';
import { useRef, useCallback, useEffect, useState, useMemo, memo } from 'react';
import {
  uploadModelToStorage,
  uploadMarkdownToStorage,
  fetchStoredMarkdown,
} from '../services/storageService';
import { markdownDiagramService } from '../services/markdownDiagramService';
import { populateContentStoreWorker } from '../services/zenService';
import { saveRepoFileContents, saveSpaceMeta, loadSpaceMeta, removeSpaceMeta } from '../services/context/contentStorePersistence';
import { saveDiagramDigest, rehydrateFromDigest } from '../services/graphPersistence';
import { renderMerfolkMarkdownToScene } from '../services/sceneRenderService';
import { safeSetItem, safeGetItem, safeRemoveItem } from '../utils/safeLocalStorage';
import CoachMark from './onboarding/CoachMark';
import { clearAllObjectCaches, cleanupSpatialObjectSubscriptions, deleteAllCellsInSpace } from '../services/spatialObjectsService';
import { clearCellCachesForSpace } from '../services/cellObjectCache';
import { api } from '../api-client';
import { confirmDialog, notify, dismissToast } from '../stores/dialogStore';
import * as THREE from 'three';
import {
  handleGithubCallback,
  isGithubAuthenticated as checkGithubAuth,
  rescanRepositoryForChanges,
  refreshGithubConnection,
  scanRepositoryAndGenerateDiagram,
} from '../services/githubRepoService';
import {
  makeSession,
  startScanJob,
  cancelScanJob,
  fetchScanJob,
  pollScanJob,
  hydrateServerResult,
  hydrateRepoContentsFromArtifact,
  isLocalFallbackError,
  getErrorStatus,
} from '../services/durableScan';
import { saveScanSession, loadScanSession, clearScanSession } from '../services/scanJobSession';
import { checkSpaceForRepoUpdates } from '../services/mergeRescanService';
import {
  scanWebsiteAndGenerateDiagram,
  validateScanUrl,
} from '../services/runtimeScanService';
import SpacePresenceAvatars from './SpacePresenceAvatars';
import TopBar from './TopBar';
import SvgDrawOverlay2D from './SvgDrawOverlay2D';
import { OrganizationManager } from '../landing/components/OrganizationManager';
import { signOut } from '../services/authService';
import WebcamStreamCluster from './uioverlay/WebcamStreamCluster';
import TopActionCluster, { ThemeToggleButton } from './uioverlay/TopActionCluster';
import SpaceTypeUI from './uioverlay/SpaceTypeUI';
import SpaceChat, { SPACE_CHAT_DEFAULT_WIDTH, SPACE_CHAT_DEFAULT_HEIGHT, SPACE_CHAT_GAP, CHAT_BOUNDS_LEFT, CHAT_BOUNDS_TOP, CHAT_BOUNDS_MARGIN, GROUP_CHAT_WINDOW_ID } from './SpaceChat';

const defaultChatLayout = {
  x: CHAT_BOUNDS_LEFT,
  y: CHAT_BOUNDS_TOP,
  width: SPACE_CHAT_DEFAULT_WIDTH,
  height: SPACE_CHAT_DEFAULT_HEIGHT,
};

// Stable fallbacks: a selector returning a fresh [] would fail Object.is and
// re-render the whole overlay on every chat-archive write.
const EMPTY_ARCHIVED = [];

// Reusable element: the SVG-harness TopBar's actions slot never changes, so
// keep a single instance instead of recreating it per render.
const THEME_TOGGLE_ELEMENT = <ThemeToggleButton />;

function isArchivedWindowConfigured(windowId) {
  if (!windowId) return false;
  try {
    const providerId = JSON.parse(localStorage.getItem(`llm:window:${windowId}:providerId`) || 'null');
    const apiKey = localStorage.getItem(`llm:window:${windowId}:apiKey`);
    const selectedModel = JSON.parse(localStorage.getItem(`llm:window:${windowId}:selectedModel`) || 'null');
    return !!(providerId && apiKey && selectedModel);
  } catch {
    return false;
  }
}

function isPrimaryWindowConfigured() {
  const llm = useLlmStore.getState();
  return !!(llm.providerId && llm.apiKey && llm.selectedModel);
}

// Per-user "seen" flags for the first-login onboarding coach marks
// (one impression each, per browser). Scoped by uid so multiple accounts
// on one machine each get their own walkthrough.
const aiCoachFlagKey = (uid) => `hoverchart:onboarding:${uid || 'anon'}:ai-tip`;
const githubCoachFlagKey = (uid) => `hoverchart:onboarding:${uid || 'anon'}:github-tip`;

// True when the flag is set. Storage failures count as "seen" so a broken
// quota can never trap the user in a repeating popup.
function coachFlagSeen(key) {
  try {
    return safeGetItem(key) === '1';
  } catch {
    return true;
  }
}

function markCoachFlag(key) {
  try {
    safeSetItem(key, '1');
  } catch {
    /* ignore */
  }
}

const ChatWindowInstance = memo(({ windowId = 0, ...props }) => {
  const layout = useChatWindowStore(
    (state) => state.layouts[windowId] || defaultChatLayout
  );
  const setLayout = useChatWindowStore((state) => state.setLayout);
  const handleLayoutChange = useCallback(
    (nextLayout) => setLayout(windowId, nextLayout),
    [setLayout, windowId]
  );

  return (
    <SpaceChat
      {...props}
      windowId={windowId}
      layout={layout}
      onLayoutChange={handleLayoutChange}
    />
  );
});
ChatWindowInstance.displayName = 'ChatWindowInstance';
import CodeWorkspace from './CodeWorkspace';
import PendingChangesPanel from './PendingChangesPanel';
import RepoAnalysisOverlay from './RepoAnalysisOverlay';
import WorkflowModal from './WorkflowModal';
import PlanModal from './PlanModal';
import usePlanStore from '../stores/planStore';
import useLlmStore from '../stores/llmStore';
import './RepoAnalysisOverlay.css';
import './TopBar.css';
import usePipelineStore from '../stores/pipelineStore';
import PipelineTaskSync from './uioverlay/PipelineTaskSync';

/**
 * Unified progress toast — bottom-right, handles scan, render, and data
 * loading.
 *
 * Isolated behind React.memo with its own store subscriptions on purpose:
 * `diagramStore.renderProgress` is replaced with a fresh object on every
 * progressive-mount progress write, so subscribing to it from the main
 * UIOverlay component re-rendered the entire 2500-line overlay (chat windows,
 * code workspace, top bar) every ~500ms while objects were mounting — the
 * multi-second block that followed each `pump vN` mark.  Here only this small
 * subtree re-renders, and only when one of its own selectors actually changes.
 */
const ProgressToast = memo(() => {
  const scanProgress = useDiagramStore((state) => state.scanProgress);
  const renderProgress = useDiagramStore((state) => state.renderProgress);
  const isInitialLoading = useObjectsStore((state) => state.isInitialLoading);
  const objectCount = useObjectsStore((state) => state.objects?.length ?? 0);
  const isCellsLoading = useSpatialManagerStore((state) => state.loadingCells.size > 0);
  const currentSpaceId = useSpaceManagerStore((state) => state.currentSpaceId);

  // Silent backend rescans tag their progress with the space that owns them so
  // the toast never lingers after the user switches to another space.
  const showScan =
    scanProgress.isScanning &&
    (!scanProgress.spaceId || scanProgress.spaceId === (currentSpaceId || window.currentSpaceId));
  const showData = (isInitialLoading || isCellsLoading) && objectCount > 0;

  if (!showScan && !renderProgress && !showData) {
    return null;
  }

  return (
    <div className="progress-toast">
      {showData && (
        <div className="progress-toast-row">
          <div className="progress-toast-label">
            {isInitialLoading
              ? objectCount > 0
                ? `Loading ${objectCount.toLocaleString()} object${objectCount !== 1 ? 's' : ''}…`
                : 'Loading objects…'
              : 'Loading objects…'}
          </div>
          <div className="progress-toast-track">
            <div className="progress-toast-fill progress-toast-fill--data progress-toast-fill--indeterminate" />
          </div>
        </div>
      )}
      {showScan && (
        <div className={`progress-toast-row${showData ? ' progress-toast-row--divider' : ''}`}>
          <div className="progress-toast-label">{scanProgress.stage || 'Scanning…'}</div>
          <div className="progress-toast-track">
            <div className="progress-toast-fill progress-toast-fill--scan" style={{ width: `${scanProgress.progress}%` }} />
          </div>
          <div className="progress-toast-pct">{Math.round(scanProgress.progress)}%</div>
        </div>
      )}
      {renderProgress && (
        <div className={`progress-toast-row${showData || showScan ? ' progress-toast-row--divider' : ''}`}>
          <div className="progress-toast-label">
            Rendering {renderProgress.total.toLocaleString()} objects
            <span className="progress-toast-count"> ({renderProgress.mounted.toLocaleString()} / {renderProgress.total.toLocaleString()})</span>
          </div>
          <div className="progress-toast-track">
            <div className="progress-toast-fill progress-toast-fill--render" style={{ width: `${Math.round((renderProgress.mounted / renderProgress.total) * 100)}%` }} />
          </div>
          <div className="progress-toast-pct">{Math.round((renderProgress.mounted / renderProgress.total) * 100)}%</div>
        </div>
      )}
    </div>
  );
});
ProgressToast.displayName = 'ProgressToast';

const UIOverlay = ({
  onCreateObject,

  user,
  onLogin,
  isAuthReady,
  isLoading,
  showLoginButton,
  isConnectMode,
  currentCell, // Add currentCell prop
  currentSpaceId, // Add currentSpaceId prop for model uploads
  trialMode, // Trial mode - no account, local-only objects
  spaceType = 'diagram', // Space type - 'diagram' or 'earth'
}) => {
  // Use UI overlay store
  const [isGithubAuthenticated, setIsGithubAuthenticated] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const isScanning = useDiagramStore((state) => state.scanProgress.isScanning);
  const setScanProgress = useDiagramStore((state) => state.setScanProgress);
  const [currentDiagramRepo, setCurrentDiagramRepo] = useState(null);
  const [lastGeneratedMarkdownUrl, setLastGeneratedMarkdownUrl] = useState(null);
  const [latestMarkdownUrl, setLatestMarkdownUrl] = useState(null);
  const [lastCommitSha, setLastCommitSha] = useState(null);
  const lastGeneratedMarkdownBlobRef = useRef(null);
  const lastGeneratedMarkdownTextRef = useRef(null);
  const backgroundJobRef = useRef(null);
  const activePollRef = useRef(null); // { spaceId, cancel } — durable poll for the current space

  const storeGeneratedMarkdown = useCallback((markdown, spaceId) => {
    if (lastGeneratedMarkdownBlobRef.current) {
      URL.revokeObjectURL(lastGeneratedMarkdownBlobRef.current);
    }
    if (!markdown) {
      lastGeneratedMarkdownBlobRef.current = null;
      lastGeneratedMarkdownTextRef.current = null;
      setLastGeneratedMarkdownUrl(null);
      if (spaceId) {
        try { localStorage.removeItem(`diagramMarkdownText_${spaceId}`); } catch { /* ignore */ }
        removeSpaceMeta(spaceId, 'diagramMarkdownText');
      }
      return;
    }
    lastGeneratedMarkdownTextRef.current = markdown;
    const blob = new Blob([markdown], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    lastGeneratedMarkdownBlobRef.current = url;
    setLastGeneratedMarkdownUrl(url);
    if (spaceId) {
      // IndexedDB: full markdown copies (hundreds of KB per space) were a top
      // localStorage quota consumer. Remove any legacy copy so it is reclaimed.
      saveSpaceMeta(spaceId, 'diagramMarkdownText', markdown);
      try { localStorage.removeItem(`diagramMarkdownText_${spaceId}`); } catch { /* ignore */ }
    }
  }, []);

  const fetchGeneratedMarkdown = useCallback(async () => {
    if (lastGeneratedMarkdownTextRef.current) {
      return lastGeneratedMarkdownTextRef.current;
    }
    if (lastGeneratedMarkdownBlobRef.current) {
      try {
        const resp = await fetch(lastGeneratedMarkdownBlobRef.current);
        return await resp.text();
      } catch { return null; }
    }
    return null;
  }, []);

  useEffect(() => {
    return () => {
      if (lastGeneratedMarkdownBlobRef.current) {
        URL.revokeObjectURL(lastGeneratedMarkdownBlobRef.current);
      }
    };
  }, []);


  // Pipeline task sync lives in uioverlay/PipelineTaskSync.jsx (memoized,
  // headless, owns the objects-store subscription so this host never
  // re-renders on object writes).

  // Restore pipeline state when space changes
  useEffect(() => {
    if (currentSpaceId && spaceType === 'github_control_panel') {
      usePipelineStore.getState().restoreState(currentSpaceId);
    }
  }, [currentSpaceId, spaceType]);

  // Load persisted repo + markdown URL for this space on mount / space change
  useEffect(() => {
    if (!currentSpaceId) {
      setCurrentDiagramRepo(null);
      setLatestMarkdownUrl(null);
      storeGeneratedMarkdown(null);
      return;
    }
    let stored = null;
    try {
      stored = localStorage.getItem(`diagramRepo_${currentSpaceId}`);
      setCurrentDiagramRepo(stored ? JSON.parse(stored) : null);
    } catch {
      setCurrentDiagramRepo(null);
    }
    const localUrl = localStorage.getItem(`diagramMarkdownUrl_${currentSpaceId}`) || null;
    setLatestMarkdownUrl(localUrl);
    const localSha = localStorage.getItem(`diagramCommitSha_${currentSpaceId}`) || null;
    setLastCommitSha(localSha);
    const localMd = localStorage.getItem(`diagramMarkdownText_${currentSpaceId}`) || null;
    let cancelled = false;
    (async () => {
      // IndexedDB first (current storage); the legacy localStorage copy is the
      // migration source for spaces saved before the move.
      let md = await loadSpaceMeta(currentSpaceId, 'diagramMarkdownText');
      if (!md && localMd) {
        md = localMd;
        saveSpaceMeta(currentSpaceId, 'diagramMarkdownText', localMd);
        try { localStorage.removeItem(`diagramMarkdownText_${currentSpaceId}`); } catch { /* ignore */ }
      }
      if (cancelled) return;
      if (md) {
        lastGeneratedMarkdownTextRef.current = md;
        const blob = new Blob([md], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        lastGeneratedMarkdownBlobRef.current = url;
        setLastGeneratedMarkdownUrl(url);
      } else {
        storeGeneratedMarkdown(null);
      }
    })();

    // Hydrate any missing pieces from the backend (cross-device support)
    api.get(`/api/spaces/${currentSpaceId}`)
      .then((space) => {
        if (!space || cancelled) return;
        if (!localUrl && space.markdownStorageUrl) {
          setLatestMarkdownUrl(space.markdownStorageUrl);
          safeSetItem(`diagramMarkdownUrl_${currentSpaceId}`, space.markdownStorageUrl);
        }
        if (!localSha && space.diagramCommitSha) {
          setLastCommitSha(space.diagramCommitSha);
        }
        if (!stored && space.diagramRepo) {
          setCurrentDiagramRepo(space.diagramRepo);
        }
        if (space.repoContentsStorageUrl) {
          hydrateRepoContentsFromArtifact({
            storageUrl: space.repoContentsStorageUrl,
            spaceId: currentSpaceId,
            markdown: lastGeneratedMarkdownTextRef.current || null,
          }).catch(() => {});
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [currentSpaceId, user, storeGeneratedMarkdown]);

  // Hydrator shared by every durable-scan entry point (BG button, rescan
  // button, reopened-tab re-attach): fetch the uploaded markdown, persist it,
  // repopulate the content store, update space metadata, and re-hydrate 3D.
  const clearDurablePoll = useCallback((jobId) => {
    if (activePollRef.current?.jobId === jobId) activePollRef.current = null;
    if (backgroundJobRef.current?.jobId === jobId) backgroundJobRef.current = null;
  }, []);

  const buildDurableHydrate = useCallback((kind, repo) => {
    return async (doneJob) => {
      try {
        const markdown = await hydrateServerResult({
          job: doneJob,
          spaceId: currentSpaceId,
          storeMarkdown: storeGeneratedMarkdown,
          setLatestMarkdownUrl,
        });
        if (doneJob.sha) setLastCommitSha(doneJob.sha);
        if (repo) setCurrentDiagramRepo(repo);
        if (currentSpaceId) {
          const payload = { diagramRepo: repo };
          if (doneJob.markdown_storage_url) payload.markdownStorageUrl = doneJob.markdown_storage_url;
          if (doneJob.sha) payload.diagramCommitSha = doneJob.sha;
          api.patch(`/api/spaces/${currentSpaceId}`, payload).catch(() => {});
        }
        diagramIsBeingGenerated.current = true;
        await markdownDiagramService.hydrateStoreFromMarkdown(markdown);
        // hydrateStoreFromMarkdown only rebuilds the 2D graph — materialize
        // the 3D objects/connections (and persist them) from the same
        // markdown, otherwise a server scan leaves the canvas empty.
        let sceneCounts = null;
        try {
          sceneCounts = await renderMerfolkMarkdownToScene(markdown, currentSpaceId, user);
        } catch (sceneErr) {
          console.warn('[durableScan] 3D scene build from server markdown failed:', sceneErr.message);
        }
        // The scan regenerated the diagram, so stored line ranges match the code
        // again — re-enable follow-mode highlighting for edited files.
        useCodeStore.getState().clearEditedCodeFiles();
        setTimeout(() => saveDiagramDigest(currentSpaceId), 0);
        // Prefer the counts from the scene that was actually materialized —
        // the server-side estimate is only a fallback.
        const nodesCreated =
          sceneCounts?.objectsCreated ?? doneJob.objects_created ?? 0;
        const connectionsCreated =
          sceneCounts?.connectionsCreated ?? doneJob.connections_created ?? 0;
        notify(kind === 'rescan'
            ? `Rescan complete: ${nodesCreated} nodes, ${connectionsCreated} connections`
            : `Background scan complete: ${nodesCreated} nodes, ${connectionsCreated} connections`, { duration: 4000 });
      } finally {
        clearDurablePoll(doneJob.id);
      }
    };
  }, [currentSpaceId, user, storeGeneratedMarkdown, clearDurablePoll]);

  const buildDurableFailed = useCallback(() => (doneJob) => {
    try {
      notify(doneJob.status === 'cancelled'
          ? 'Scan cancelled'
          : `Scan failed: ${doneJob.error || 'unknown error'}`, { duration: 5000 });
    } finally {
      clearDurablePoll(doneJob.id);
    }
  }, [clearDurablePoll]);

  const registerDurablePoll = useCallback((spaceId, jobId, cancel) => {
    if (activePollRef.current?.cancel && activePollRef.current.spaceId !== spaceId) {
      activePollRef.current.cancel();
    }
    const wrapped = () => {
      cancel();
      if (activePollRef.current?.jobId === jobId) activePollRef.current = null;
      if (backgroundJobRef.current?.jobId === jobId) backgroundJobRef.current = null;
    };
    activePollRef.current = { spaceId, jobId, cancel: wrapped };
    return wrapped;
  }, []);

  // Re-attach a durable server scan session on (re)open: a minimized/closed
  // tab resumes progress from where the server left off, and a finished job
  // hydrates the diagram right away.
  useEffect(() => {
    if (!currentSpaceId || !user?.uid || user.isGuest) return;
    let disposed = false;
    (async () => {
      const session = loadScanSession(currentSpaceId);
      if (!session?.jobId || disposed) return;
      if (backgroundJobRef.current?.jobId === session.jobId) return;
      const job = await fetchScanJob({ api, jobId: session.jobId });
      if (disposed) return;
      if (!job) {
        clearScanSession(currentSpaceId);
        return;
      }
      const repo = {
        owner: { login: session.repoOwner },
        name: session.repoName,
        default_branch: session.branch,
        branch: session.branch,
      };
      const cancel = pollScanJob({
        api,
        session: {
          ...session,
          status: job.status,
          progress: job.progress || 0,
          stage: job.stage || null,
        },
        spaceId: currentSpaceId,
        onProgress: setScanProgress,
        hydrate: buildDurableHydrate(session.kind === 'rescan' ? 'rescan' : 'full', repo),
        onFailed: buildDurableFailed(),
      });
      const wrapped = registerDurablePoll(currentSpaceId, session.jobId, cancel);
      backgroundJobRef.current = { cancelled: wrapped, jobId: session.jobId, kind: session.kind };
    })();
    return () => {
      disposed = true;
      if (activePollRef.current?.spaceId === currentSpaceId) {
        activePollRef.current.cancel();
        activePollRef.current = null;
      }
    };
  }, [currentSpaceId, user, buildDurableHydrate, buildDurableFailed, registerDurablePoll, setScanProgress]);

  // Auto-rescan on open: if the connected repo has new commits since the
  // diagram was generated, silently rescan so the space reflects main.
  const autoRescanCheckedRef = useRef(null);
  useEffect(() => {
    if (!currentSpaceId) return;
    if (autoRescanCheckedRef.current === currentSpaceId) return;
    autoRescanCheckedRef.current = currentSpaceId;
    // Let initial load + markdown hydration settle before probing GitHub.
    const timer = setTimeout(() => {
      checkSpaceForRepoUpdates(currentSpaceId).catch(() => {});
    }, 4000);
    return () => clearTimeout(timer);
  }, [currentSpaceId]);

  // Chat scans run inside SpaceChat which has no access to latestMarkdownUrl
  // persistence. Mirror the in-canvas scan's success handling so the markdown
  // storage URL is persisted and the hydration effect re-renders the 2D /
  // analysis buttons after a page refresh.
  const handleChatDiagramGenerated = useCallback(({ markdown, storageUrl, commitSha, repo }) => {
    if (markdown) storeGeneratedMarkdown(markdown, currentSpaceId);
    if (repo) setCurrentDiagramRepo(repo);
    if (storageUrl) setLatestMarkdownUrl(storageUrl);
    if (commitSha) setLastCommitSha(commitSha);
    if (currentSpaceId) {
      const payload = { diagramRepo: repo };
      if (storageUrl) payload.markdownStorageUrl = storageUrl;
      if (commitSha) payload.diagramCommitSha = commitSha;
      api.patch(`/api/spaces/${currentSpaceId}`, payload).catch(() => {});
    }
  }, [currentSpaceId, storeGeneratedMarkdown]);

  // Persist whenever the active repo changes
  useEffect(() => {
    if (!currentSpaceId) return;
    if (currentDiagramRepo) {
      safeSetItem(`diagramRepo_${currentSpaceId}`, JSON.stringify(currentDiagramRepo));
    } else {
      safeRemoveItem(`diagramRepo_${currentSpaceId}`);
    }
  }, [currentDiagramRepo, currentSpaceId]);

  // Persist markdown storage URL whenever it changes
  useEffect(() => {
    if (!currentSpaceId) return;
    if (latestMarkdownUrl) {
      safeSetItem(`diagramMarkdownUrl_${currentSpaceId}`, latestMarkdownUrl);
    } else {
      safeRemoveItem(`diagramMarkdownUrl_${currentSpaceId}`);
    }
  }, [latestMarkdownUrl, currentSpaceId]);

  // Persist commit SHA whenever it changes
  useEffect(() => {
    if (!currentSpaceId) return;
    if (lastCommitSha) {
      safeSetItem(`diagramCommitSha_${currentSpaceId}`, lastCommitSha);
    } else {
      safeRemoveItem(`diagramCommitSha_${currentSpaceId}`);
    }
  }, [lastCommitSha, currentSpaceId]);

  const [chatOpen, setChatOpen] = useState(false);
  const [groupChatOpen, setGroupChatOpen] = useState(false);
  const [loginTooltipVisible, setLoginTooltipVisible] = useState(false);
  const [chatTooltipVisible, setChatTooltipVisible] = useState(false);
  const [chatLaunchRequest, setChatLaunchRequest] = useState(null);
  // First-login onboarding coach marks: one beside the Chat & AI button on
  // first space access, one beside the chat's GitHub button on first chat
  // open. "Seen" flags are per-user localStorage (one impression each).
  const [aiCoachVisible, setAiCoachVisible] = useState(false);
  const [githubCoachVisible, setGithubCoachVisible] = useState(false);
  const chatLocked = !user;

  // Remember that this user has logged in so the first-visit login tooltip
  // never shows again for previously-logged-in users.
  useEffect(() => {
    if (user) {
      try { safeSetItem('hoverchart:hasLoggedInBefore', '1'); } catch { /* ignore */ }
    }
  }, [user]);

  // First-visit login tooltip: show next to the trial-mode login button only
// for users who have never logged in before.
  useEffect(() => {
    const hasLoggedInBefore = safeGetItem('hoverchart:hasLoggedInBefore') === '1';
    if (trialMode && !user && !hasLoggedInBefore) {
      setLoginTooltipVisible(true);
    } else {
      setLoginTooltipVisible(false);
    }
  }, [trialMode, user]);

  // Onboarding coach mark #1: beside the Chat & AI button on a user's first
  // space access after login. One impression — the flag is written the moment
  // the popup shows.
  useEffect(() => {
    if (!user || !currentSpaceId) {
      setAiCoachVisible(false);
      return undefined;
    }
    if (!coachFlagSeen(aiCoachFlagKey(user.uid))) {
      markCoachFlag(aiCoachFlagKey(user.uid));
      setAiCoachVisible(true);
    }
    return undefined;
  }, [user, currentSpaceId]);

  // Onboarding coach mark #2: beside the GitHub button when the user first
  // opens the chat after the walkthrough started. Hides mark #1 (they found
  // the button) and stamps the AI flag too, so a user who dove straight into
  // chat is never shown the first popup retroactively.
  useEffect(() => {
    if (!user || !chatOpen) return undefined;
    setAiCoachVisible(false);
    if (!coachFlagSeen(aiCoachFlagKey(user.uid))) {
      markCoachFlag(aiCoachFlagKey(user.uid));
    }
    if (!coachFlagSeen(githubCoachFlagKey(user.uid))) {
      markCoachFlag(githubCoachFlagKey(user.uid));
      setGithubCoachVisible(true);
    }
    return undefined;
  }, [user, chatOpen]);
  const [chatWindows, setChatWindows] = useState([]);
  const nextChatWindowIdRef = useRef(1);

  useEffect(() => {
    return () => useChatWindowStore.getState().clearLayouts();
  }, [currentSpaceId]);

  const cascadeWindowLayout = useCallback((fromLayout) => {
    let x = fromLayout.x + fromLayout.width + SPACE_CHAT_GAP;
    let y = fromLayout.y;
    if (x + SPACE_CHAT_DEFAULT_WIDTH > window.innerWidth - CHAT_BOUNDS_MARGIN) {
      x = CHAT_BOUNDS_LEFT;
      y = fromLayout.y + fromLayout.height + SPACE_CHAT_GAP;
    }
    const maxY = window.innerHeight - CHAT_BOUNDS_MARGIN - SPACE_CHAT_DEFAULT_HEIGHT;
    if (y > maxY) y = maxY;
    return {
      x,
      y: Math.max(CHAT_BOUNDS_TOP, y),
      width: SPACE_CHAT_DEFAULT_WIDTH,
      height: SPACE_CHAT_DEFAULT_HEIGHT,
    };
  }, []);

  const handleAddChat = useCallback((fromWindowId = 0) => {
    // Never mint an id that collides with an open window or an archived
    // window that may be reopened from the archive bar below the top bar.
    const archivedIds = useChatArchiveStore.getState().archivedIds(currentSpaceId);
    const used = new Set([...chatWindows, ...archivedIds]);
    let id = nextChatWindowIdRef.current;
    while (used.has(id)) id++;
    nextChatWindowIdRef.current = id + 1;
    const layouts = useChatWindowStore.getState().layouts;
    const prev = layouts[fromWindowId] || defaultChatLayout;
    const layout = cascadeWindowLayout(prev);
    useChatWindowStore.getState().setLayout(id, layout);
    setChatWindows((prev) => [...prev, id]);
  }, [currentSpaceId, chatWindows, cascadeWindowLayout]);

  // The + button in a chat window's plan mode: mint a fresh plan + plan window
  // and bind that window's LLM to it.
  const handleCreatePlanWindow = useCallback((windowId) => {
    if (!currentSpaceId) return;
    usePlanStore.getState().createPlanForWindow(windowId);
  }, [currentSpaceId]);

  // Cascade code-viewer popups into the same chain as chat windows: each new
  // code window docks next to the most recently opened one (or the last chat
  // window when no code window has a layout yet) using identical wrap math.
  const codeWindows = useCodeStore((s) => s.codeWindows);
  useEffect(() => {
    if (codeWindows.length === 0) return;
    const store = useCodeStore.getState();
    const sortedCode = [...codeWindows].sort((a, b) => a.createdAt - b.createdAt);
    const sortedChat = [...chatWindows].sort((a, b) => a - b);

    let anchor = null;
    for (const w of [...sortedCode].reverse()) {
      if (store.codeWindowLayouts[w.id]) {
        anchor = store.codeWindowLayouts[w.id];
        break;
      }
    }
    if (!anchor) {
      const chatLayouts = useChatWindowStore.getState().layouts;
      for (const id of [...sortedChat].reverse()) {
        if (chatLayouts[id]) {
          anchor = chatLayouts[id];
          break;
        }
      }
    }
    if (!anchor) anchor = defaultChatLayout;

    for (const w of sortedCode) {
      if (store.codeWindowLayouts[w.id]) {
        anchor = store.codeWindowLayouts[w.id];
        continue;
      }
      const next = cascadeWindowLayout(anchor);
      anchor = next;
      store.setCodeWindowLayout(w.id, next);
    }
  }, [codeWindows, chatWindows, cascadeWindowLayout]);
  const handleCloseChat = useCallback((id) => {
    setChatWindows((prev) => prev.filter((w) => w !== id));
    useChatWindowStore.getState().removeLayout(id);
    // Surface closed chat windows that were actually used (provider configured
    // or interacted with) as numbered icons below the top bar so the user can
    // reopen them. The primary window (id 0) is included now too.
    if (currentSpaceId && id >= 0 &&
        useChatArchiveStore.getState().isSignificant(currentSpaceId, id)) {
      useChatArchiveStore.getState().archiveWindow(currentSpaceId, id);
    }
  }, [currentSpaceId]);

  // Close the primary chat window (id 0, toggled via chatOpen) and archive it
  // like the extra windows so it shows as a numbered icon below the top bar.
  const handleClosePrimaryChat = useCallback(() => {
    setChatOpen(false);
    if (currentSpaceId &&
        useChatArchiveStore.getState().isSignificant(currentSpaceId, 0)) {
      useChatArchiveStore.getState().archiveWindow(currentSpaceId, 0);
    }
  }, [currentSpaceId]);

  // Reopen an archived chat window from the numbered icon bar. Its messages and
  // per-window LLM config are persisted under the same windowId, so reopening
  // after a close (or even a reload) restores the exact conversation.
  const handleOpenArchivedChat = useCallback((id) => {
    if (!currentSpaceId) return;
    const archive = useChatArchiveStore.getState();
    archive.unarchiveWindow(currentSpaceId, id);
    if (id === 0) {
      setChatOpen(true);
      return;
    }
    if (chatWindows.includes(id)) return;
    const lastId = chatWindows[chatWindows.length - 1];
    const layouts = useChatWindowStore.getState().layouts;
    const anchor = (lastId != null && layouts[lastId]) || defaultChatLayout;
    const layout = cascadeWindowLayout(anchor);
    useChatWindowStore.getState().setLayout(id, layout);
    setChatWindows((prev) => (prev.includes(id) ? prev : [...prev, id]));
  }, [currentSpaceId, chatWindows, cascadeWindowLayout]);

  const handleEnsurePlanWorkers = useCallback(() => {
    if (!currentSpaceId) return;
    const archive = useChatArchiveStore.getState();
    const archived = archive.archivedIds(currentSpaceId);

    if (isPrimaryWindowConfigured()) {
      if (archived.includes(0)) archive.unarchiveWindow(currentSpaceId, 0);
      setChatOpen(true);
      return;
    }

    if (archive.isSignificant(currentSpaceId, 0)) {
      archive.unarchiveWindow(currentSpaceId, 0);
    }

    const configuredArchived = archived.filter(
      (id) => id > 0 && isArchivedWindowConfigured(id)
    );
    if (configuredArchived.length === 0) return;

    const layouts = useChatWindowStore.getState().layouts;
    let anchor = layouts[0] || defaultChatLayout;
    const toOpen = [];
    for (const id of configuredArchived) {
      archive.unarchiveWindow(currentSpaceId, id);
      if (chatWindows.includes(id)) continue;
      const layout = cascadeWindowLayout(anchor);
      useChatWindowStore.getState().setLayout(id, layout);
      anchor = layout;
      toOpen.push(id);
    }
    if (toOpen.length > 0) {
      setChatWindows((prev) => [...prev, ...toOpen.filter((id) => !prev.includes(id))]);
    }
  }, [currentSpaceId, chatWindows, cascadeWindowLayout]);

  // The space-chat icon opens/closes ALL chat windows as one unit: the primary
  // chat plus every archived chat window. Opening reopens each archived window
  // (cascading layouts so they don't stack), closing archives the primary and
  // all currently-open extras that were significant.
  const handleToggleAllChats = useCallback(() => {
    if (!currentSpaceId) return;
    const anyOpen = chatOpen || chatWindows.length > 0;
    if (anyOpen) {
      setChatOpen(false);
      chatWindows.forEach((id) => handleCloseChat(id));
      if (useChatArchiveStore.getState().isSignificant(currentSpaceId, 0)) {
        useChatArchiveStore.getState().archiveWindow(currentSpaceId, 0);
      }
      return;
    }
    const archive = useChatArchiveStore.getState();
    const archived = archive.archivedIds(currentSpaceId);
    setChatOpen(true);
    archived.forEach((id) => archive.unarchiveWindow(currentSpaceId, id));
    if (archived.length === 0) return;
    const layouts = useChatWindowStore.getState().layouts;
    let anchor = layouts[0] || defaultChatLayout;
    for (const id of archived) {
      if (id === 0) continue;
      const layout = cascadeWindowLayout(anchor);
      useChatWindowStore.getState().setLayout(id, layout);
      anchor = layout;
    }
    setChatWindows((prev) => {
      const toAdd = archived.filter((id) => id !== 0 && !prev.includes(id));
      return [...prev, ...toAdd];
    });
  }, [currentSpaceId, chatOpen, chatWindows, handleCloseChat, cascadeWindowLayout]);

  // Open the primary chat directly in a specific mode. The launch request is
  // passed down to SpaceChat, which applies it once per nonce so manually
  // reopening the window later keeps the user's chosen mode.
  const openChatMode = useCallback((mode, { showGithub = false } = {}) => {
    if (!currentSpaceId || chatLocked) return;
    setChatOpen(true);
    setChatLaunchRequest((prev) => ({
      mode,
      showGithub,
      id: (prev?.id || 0) + 1,
    }));
  }, [currentSpaceId, chatLocked]);

  // Stable dismiss callback for the GitHub coach mark (ChatWindowInstance is
  // memoized — an inline arrow would break memoization every render).
  const handleGithubCoachDismiss = useCallback(() => setGithubCoachVisible(false), []);

  // Dedicated group chat window: a singleton per space, toggled from its own
  // launcher button beneath Chat & AI. Kept fully separate from the AI chat
  // windows (no archive entry, no "+ new window" nesting). On first open it
  // cascades off the primary window's layout so the two don't overlap.
  const handleToggleGroupChat = useCallback(() => {
    // Any visitor with an open space can use the group chat — anonymous
    // users participate as guests (guest socket token + server-side guest
    // identity). Only the AI chat requires sign-in.
    if (!currentSpaceId) return;
    setGroupChatOpen((open) => {
      if (open) return false;
      const layouts = useChatWindowStore.getState().layouts;
      if (!layouts[GROUP_CHAT_WINDOW_ID]) {
        const anchor = layouts[0] || defaultChatLayout;
        useChatWindowStore.getState().setLayout(
          GROUP_CHAT_WINDOW_ID,
          cascadeWindowLayout(anchor)
        );
      }
      return true;
    });
  }, [currentSpaceId, cascadeWindowLayout]);

  // AI button on an SVG plane (SvgPlaneUI) — open the primary chat in code
  // mode, pre-configured for the plane's saved SVG file. The event detail
  // carries the object id, display name and storage svgUrl; the prefill
  // prompt seeds the input so the first message is already bound to the
  // drawing (the agent can read it via the object's virtual uploads/ path).
  useEffect(() => {
    const handleSvgPlaneAiChat = (event) => {
      if (chatLocked) return;
      const detail = event?.detail || {};
      // Bind the plane as the active code object so code mode resolves its
      // virtual uploads/*.svg file context (objectCodeService) on send.
      if (detail.objectId) {
        useCodeStore.getState().setActiveCodeObjectId(detail.objectId);
      }
      setChatOpen(true);
      setChatLaunchRequest((prev) => ({
        mode: 'code',
        prefill: `Review the saved SVG drawing "${detail.name || 'drawing'}"${
          detail.svgUrl ? ` (${detail.svgUrl})` : ''
        } in this space. Ask me what changes you'd like, or propose concrete improvements to the SVG markup directly.`,
        id: (prev?.id || 0) + 1,
      }));
    };
    window.addEventListener('svg-plane-ai-chat', handleSvgPlaneAiChat);
    return () => window.removeEventListener('svg-plane-ai-chat', handleSvgPlaneAiChat);
  }, [chatLocked]);

  // Keep the archive store's cached list in sync with the current space so the
  // numbered icon bar below the top bar reflects the persisted archive.
  useEffect(() => {
    if (!currentSpaceId) return;
    useChatArchiveStore.getState().refresh(currentSpaceId);
  }, [currentSpaceId]);

  const archivedChatWindows = useChatArchiveStore(
    (s) => s.archivedBySpace[currentSpaceId] || EMPTY_ARCHIVED
  );

  const [analysisOpen, setAnalysisOpen] = useState(false);
  const [showOrgManager, setShowOrgManager] = useState(false);
  const [runtimeScanUrl, setRuntimeScanUrl] = useState('');
  const [runtimeScanDuration, setRuntimeScanDuration] = useState(10);
  const [lastScannedUrl, setLastScannedUrl] = useState(null);
  const toggleMenu = useUIOverlayStore((state) => state.toggleMenu);

  // Operation states from store
  const isUploadingModel = useUIOverlayStore(
    (state) => state.getUIOverlay('main').isUploadingModel
  );
  const isProcessingMarkdown = useUIOverlayStore(
    (state) => state.getUIOverlay('main').isProcessingMarkdown
  );
  const isRecording = useUIOverlayStore(
    (state) => state.getUIOverlay('main').isRecording
  );
  const setIsUploadingModel = useUIOverlayStore(
    (state) => state.setIsUploadingModel
  );
  const setIsProcessingMarkdown = useUIOverlayStore(
    (state) => state.setIsProcessingMarkdown
  );
  const setIsRecording = useCallback(
    (val) => useUIOverlayStore.getState().setIsRecording('main', val),
    []
  );

  // Connection store: reset on scan/clear (visibility + hint live in
  // TopActionCluster's own subscriptions).
  const resetConnections = useConnectionStore(
    (state) => state.resetConnections
  );

  // Model upload functionality
  const modelFileInputRef = useRef(null);

  // 2D/3D view mode toggle
  const viewMode = useUIOverlayStore((state) => state.viewMode);
  const setViewMode = useUIOverlayStore((state) => state.setViewMode);
  const is2DReady = useDiagramStore((state) => state.is2DReady);
  // NOTE: renderProgress / isInitialLoading / objectCount / isCellsLoading are
  // NOT subscribed here — they live in <ProgressToast>, which is memoized.
  // `renderProgress` gets a fresh object identity on every progressive-mount
  // progress write (~every 500ms while objects mount), so subscribing to it
  // from this 2500-line component re-rendered the entire overlay (all chat
  // windows, code workspace, top bar) on every tick — measured as a multi-
  // second main-thread block right after the mount pump's `pump vN` mark.

  // Save a diagram digest whenever the diagram graph becomes available.
  // This covers the Space Chat scan path, which may not persist a storageUrl
  // (only the in-canvas scan handler uploads markdown to storage) and
  // therefore cannot rely on the latestMarkdownUrl hydration to restore
  // the 2D/analysis buttons after a page refresh.
  useEffect(() => {
    if (!currentSpaceId || !is2DReady) return;
    saveDiagramDigest(currentSpaceId);
  }, [currentSpaceId, is2DReady]);

  // Hydrate diagramStore from stored markdown URL when loading an existing space
  useEffect(() => {
    if (!currentSpaceId || !latestMarkdownUrl || is2DReady) return;

    // Wait a short time for objects to start loading from Firebase
    const timer = setTimeout(async () => {
      // Double-check — another scan may have populated it in the meantime
      if (useDiagramStore.getState().is2DReady) return;

      try {
        const content = await fetchStoredMarkdown(latestMarkdownUrl, { spaceId: currentSpaceId });
        if (!content) throw new Error('empty markdown');
        await markdownDiagramService.hydrateStoreFromMarkdown(content);
        // Persist a complete digest backup now that hydration populated the
        // store, so a later refresh can restore the 2D/analysis buttons even
        // if the markdown URL later disappears or expires.
        saveDiagramDigest(currentSpaceId);
      } catch (err) {
        console.warn('[UIOverlay] Could not hydrate 2D diagram from stored markdown:', err);
        // Fall back to the persisted digest so the 2D/analysis buttons and
        // graph/community tools still restore even when the stored markdown
        // cannot be fetched or parsed (e.g. expired signed URL). The standalone
        // digest effect below is gated on !latestMarkdownUrl, so it never fires
        // in this case — this fallback covers it.
        try {
          if (!useDiagramStore.getState().is2DReady) {
            const restored = await rehydrateFromDigest(currentSpaceId);
            if (restored) {
              console.log(`[UIOverlay] Restored diagram graph from digest after markdown hydration failure: ${err.message}`);
            }
          }
        } catch (e) {
          console.warn('[UIOverlay] Digest fallback after markdown hydration failure also failed:', e);
        }
      }
    }, 2000);

    return () => clearTimeout(timer);
  }, [currentSpaceId, latestMarkdownUrl, is2DReady]);

  // Fallback: restore the diagram graph context from the persisted digest so
  // the 2D/analysis buttons and graph/community tools still work after a page
  // refresh. This runs whenever the graph is still missing after a grace period,
  // regardless of latestMarkdownUrl — a stored markdown URL that fails to
  // re-parse (hydrateStoreFromMarkdown now throws) or a missing URL (upload
  // failed, or the space was scanned before the storageUrl fix) both land here.
  // When a markdown URL exists, wait longer so the preferred markdown hydration
  // path (2s timer + fetch + parse) gets to finish before the digest steps in.
  useEffect(() => {
    if (!currentSpaceId || useDiagramStore.getState().is2DReady) return;

    let cancelled = false;
    const attemptRestore = async () => {
      if (cancelled || useDiagramStore.getState().is2DReady) return;
      try {
        const restored = await rehydrateFromDigest(currentSpaceId);
        if (restored) {
          console.log(`[UIOverlay] Restored diagram graph from digest for space ${currentSpaceId}`);
          return;
        }
        // No usable digest on the first attempt (e.g. the chat-scan write via
        // setTimeout had not landed yet). Retry once shortly after so the
        // 2D/analysis buttons still come back on refresh.
        setTimeout(attemptRestore, 4000);
      } catch (err) {
        console.warn('[UIOverlay] Could not restore diagram graph from digest:', err);
      }
    };

    const timer = setTimeout(attemptRestore, latestMarkdownUrl ? 6000 : 2500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [currentSpaceId, latestMarkdownUrl, is2DReady]);

  // Local rescan: the durable server path's in-browser fallback (401/429 or
  // guest account). Compares locally, filters changed files, merges markdown.
  const runLocalRescan = async (repo) => {
    try {
      setScanProgress({ isScanning: true, progress: 0, stage: 'Checking for changes...' });

      if (!lastCommitSha) {
        setScanProgress({ isScanning: false, progress: 0, stage: '' });
        notify('No previous scan commit found. Run a full scan first.', { duration: 3000 });
        return;
      }

      // Resolve existing markdown: prefer in-memory blob URL, then fetch from storage
      let existingMarkdown = await fetchGeneratedMarkdown();
      if (!existingMarkdown && latestMarkdownUrl) {
        try {
          existingMarkdown = await fetchStoredMarkdown(latestMarkdownUrl, { spaceId: currentSpaceId });
        } catch {
          console.warn('Could not fetch existing markdown from storage');
        }
      }

      if (!existingMarkdown) {
        setScanProgress({ isScanning: false, progress: 0, stage: '' });
        notify('No existing diagram found. Run a full scan first.', { duration: 3000 });
        return;
      }

      const rescanResult = await rescanRepositoryForChanges(
        repo,
        lastCommitSha,
        existingMarkdown,
        (progress, stage) => {
          setScanProgress({ isScanning: true, progress, stage });
        },
      );

      if (rescanResult.noChanges) {
        setScanProgress({ isScanning: false, progress: 100, stage: 'Complete' });
        setLastCommitSha(rescanResult.commitSha);
        notify(rescanResult.message || `No changes detected in ${repo.name}`, { duration: 3000 });
        return;
      }

      let storageUrl = null;
      if (user?.uid && currentSpaceId) {
        setScanProgress({ isScanning: true, progress: 50, stage: 'Uploading updated diagram...' });
        try {
          storageUrl = await uploadMarkdownToStorage(
            rescanResult.mergedMarkdown,
            user.uid,
            currentSpaceId,
            `${repo.name}-diagram.md`,
          );
        } catch (uploadErr) {
          console.error('Failed to upload merged markdown:', uploadErr);
        }
      }

      diagramIsBeingGenerated.current = true;
      setScanProgress({ isScanning: true, progress: 65, stage: 'Recomputing diagram layout...' });
      const mergedBlob = new Blob([rescanResult.mergedMarkdown], { type: 'text/markdown' });
      const mergedFile = new File([mergedBlob], `${repo.name}-merged.md`, { type: 'text/markdown' });

      const result = await markdownDiagramService.processMarkdownFile(
        mergedFile,
        onCreateObject,
        currentSpaceId,
        user,
      );

      setScanProgress({ isScanning: false, progress: 100, stage: 'Complete' });

      setLastCommitSha(rescanResult.commitSha);
      storeGeneratedMarkdown(rescanResult.mergedMarkdown, currentSpaceId);
      useCodeStore.getState().clearEditedCodeFiles();
      setTimeout(() => saveDiagramDigest(currentSpaceId), 0);
      const codeStoreState = useCodeStore.getState();
      const baseContents = codeStoreState.repoFileContents;
      let mergedContents = null;
      if (baseContents && typeof baseContents === 'object') {
        mergedContents = { ...baseContents };
        for (const [p, c] of Object.entries(rescanResult.repoFileContents || {})) {
          if (c) mergedContents[p] = c;
        }
        codeStoreState.setRepoFileContents(mergedContents);
        if (currentSpaceId && Object.keys(mergedContents).length > 0) {
          saveRepoFileContents(currentSpaceId, mergedContents).catch((err) =>
            console.warn('[UIOverlay] save merged repoFileContents failed:', err.message)
          );
        }
      }
      populateContentStoreWorker(mergedContents, rescanResult.mergedMarkdown);
      if (rescanResult.contentIndex) useCodeStore.getState().setContentIndex(rescanResult.contentIndex);
      if (rescanResult.fileSizes) useCodeStore.getState().setFileSizes(rescanResult.fileSizes);
      if (rescanResult.importGraph) useCodeStore.getState().setImportGraph(rescanResult.importGraph);
      if (rescanResult.fileIndexByPath) useCodeStore.getState().setFileIndexByPath(rescanResult.fileIndexByPath);
      if (rescanResult.importIndexByFile) useCodeStore.getState().setImportIndexByFile(rescanResult.importIndexByFile);
      if (storageUrl) {
        setLatestMarkdownUrl(storageUrl);
      }

      if (currentSpaceId) {
        const payload = { diagramRepo: repo, diagramCommitSha: rescanResult.commitSha };
        if (storageUrl) payload.markdownStorageUrl = storageUrl;
        api.patch(`/api/spaces/${currentSpaceId}`, payload).catch(() => {});
      }

      const parts = [];
      if (rescanResult.addedFiles > 0) parts.push(`${rescanResult.addedFiles} added`);
      if (rescanResult.modifiedFiles > 0) parts.push(`${rescanResult.modifiedFiles} modified`);
      if (rescanResult.removedFiles > 0) parts.push(`${rescanResult.removedFiles} removed`);
      const summary = parts.length ? parts.join(', ') : `${rescanResult.changedFileCount} changed`;

      notify(result.success
          ? `Rescan complete! Files: ${summary}. New objects: ${result.objectsCreated}, connections: ${result.connectionsCreated}`
          : `Rescan found changes (${summary}) but no new objects were created`, { duration: 4000 });
    } catch (error) {
      console.error('Error during rescan:', error);
      setScanProgress({ isScanning: false, progress: 0, stage: '' });
      notify(`Rescan failed: ${error.message}`, { duration: 4000 });
    }
  };

  // Rescan button: prefer a durable server-side diff rescan (survives tab
  // minimize/close). Falls back to the in-browser local rescan when server
  // scans are unavailable (guest account, 401, 429, or no previous commit).
  const handleRescan = async (repo) => {
    if (!repo || !currentSpaceId) return;

    if (!lastCommitSha) {
      setScanProgress({ isScanning: false, progress: 0, stage: '' });
      notify('No previous scan commit found. Run a full scan first.', { duration: 3000 });
      return;
    }

    if (!user?.uid || user.isGuest) {
      await runLocalRescan(repo);
      return;
    }

    if (backgroundJobRef.current?.cancelled) {
      const handle = backgroundJobRef.current;
      backgroundJobRef.current = null;
      handle.cancelled();
      setScanProgress({ isScanning: false, progress: 0, stage: '' });
    }

    setScanProgress({ isScanning: true, progress: 2, stage: 'Queuing server rescan...' });
    try {
      const job = await startScanJob({ api, spaceId: currentSpaceId, repo, rescan: true });
      const session = makeSession(job, 'rescan', repo);
      saveScanSession(currentSpaceId, session);
      const cancel = pollScanJob({
        api,
        session,
        spaceId: currentSpaceId,
        onProgress: setScanProgress,
        hydrate: buildDurableHydrate('rescan', repo),
        onFailed: buildDurableFailed(),
      });
      const wrapped = registerDurablePoll(currentSpaceId, job.id, cancel);
      backgroundJobRef.current = { cancelled: wrapped, jobId: job.id, kind: 'rescan' };
    } catch (err) {
      if (isLocalFallbackError(err)) {
        notify('Server scans unavailable — running local rescan instead', { duration: 3000 });
        await runLocalRescan(repo);
      } else if (getErrorStatus(err) === 400) {
        setScanProgress({ isScanning: false, progress: 0, stage: '' });
        notify(err.message.replace(/^\d+: /, ''), { duration: 4000 });
      } else {
        setScanProgress({ isScanning: false, progress: 0, stage: '' });
        notify(`Could not start rescan: ${err.message}`, { duration: 5000 });
      }
    }
  };

  // Local full-scan fallback when server scans are unavailable (guest account,
  // 401, or 429): run the established in-browser full repository scan, then
  // persist the result exactly like a chat scan would.
  const runLocalFullScan = useCallback(async (repo) => {
    try {
      setScanProgress({ isScanning: true, progress: 0, stage: 'Local scan (server unavailable)...' });
      const result = await scanRepositoryAndGenerateDiagram(
        repo,
        onCreateObject,
        user,
        currentSpaceId,
        uploadMarkdownToStorage,
        markdownDiagramService,
        (progress, stage) => setScanProgress({ isScanning: true, progress, stage }),
      );
      setScanProgress({ isScanning: false, progress: 100, stage: 'Complete' });
      if (result.commitSha) setLastCommitSha(result.commitSha);
      if (result.markdown) storeGeneratedMarkdown(result.markdown, currentSpaceId);
      useCodeStore.getState().clearEditedCodeFiles();
      if (result.storageUrl) setLatestMarkdownUrl(result.storageUrl);
      if (currentSpaceId) {
        const payload = { diagramRepo: repo };
        if (result.storageUrl) payload.markdownStorageUrl = result.storageUrl;
        if (result.commitSha) payload.diagramCommitSha = result.commitSha;
        api.patch(`/api/spaces/${currentSpaceId}`, payload).catch(() => {});
      }
      notify(`Local scan complete: ${result.objectsCreated} objects, ${result.connectionsCreated} connections`, { duration: 4000 });
    } catch (err) {
      console.error('Local full scan failed:', err);
      setScanProgress({ isScanning: false, progress: 0, stage: '' });
      notify(`Local scan failed: ${err.message}`, { duration: 5000 });
    }
  }, [onCreateObject, user, currentSpaceId, storeGeneratedMarkdown, setScanProgress]);

  // Background scan: the heavy repository scan runs server-side (dedicated
  // scanner Cloud Run service). The job is durable — the session survives tab
  // minimize/close and is reattached on reopen.
  const handleBackgroundScan = useCallback(async (repo) => {
    if (!repo) return;
    if (!user?.uid || user.isGuest) {
      notify('Background scans require a signed-in account', { duration: 4000 });
      return;
    }

    // If a background job is already running, this button cancels it.
    if (backgroundJobRef.current) {
      const handle = backgroundJobRef.current;
      backgroundJobRef.current = null;
      cancelScanJob({ api, jobId: handle.jobId }).finally(() => handle.cancelled());
      setScanProgress({ isScanning: false, progress: 0, stage: '' });
      return;
    }

    try {
      setScanProgress({ isScanning: true, progress: 1, stage: 'Queuing background scan...' });
      const job = await startScanJob({ api, spaceId: currentSpaceId, repo, rescan: false });
      const session = makeSession(job, 'full', repo);
      saveScanSession(currentSpaceId, session);
      const cancel = pollScanJob({
        api,
        session,
        spaceId: currentSpaceId,
        onProgress: setScanProgress,
        hydrate: buildDurableHydrate('full', repo),
        onFailed: buildDurableFailed(),
      });
      const wrapped = registerDurablePoll(currentSpaceId, job.id, cancel);
      backgroundJobRef.current = { cancelled: wrapped, jobId: job.id, kind: 'full' };
    } catch (err) {
      if (isLocalFallbackError(err)) {
        setScanProgress({ isScanning: false, progress: 0, stage: '' });
        notify('Server scan unavailable — running local in-browser scan', { duration: 3000 });
        await runLocalFullScan(repo);
      } else {
        console.error('Background scan start failed:', err);
        setScanProgress({ isScanning: false, progress: 0, stage: '' });
        notify(`Could not start background scan: ${err.message}`, { duration: 5000 });
      }
    }
  }, [currentSpaceId, user, buildDurableHydrate, buildDurableFailed, registerDurablePoll, runLocalFullScan, setScanProgress]);

  // Download the latest generated markdown file
  const handleDownloadMarkdown = useCallback(async () => {
    const repoName = currentDiagramRepo?.name || 'diagram';
    const fileName = `${repoName}-diagram.md`;

    const triggerDownload = (content) => {
      const blob = new Blob([content], { type: 'text/markdown' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
    };

    const markdown = await fetchGeneratedMarkdown();
    if (markdown) {
      triggerDownload(markdown);
    } else if (latestMarkdownUrl) {
      try {
        const text = await fetchStoredMarkdown(latestMarkdownUrl, { spaceId: currentSpaceId });
        if (!text) {
          alert('The stored markdown URL is no longer valid. Generate a new diagram to re-download.');
          return;
        }
        triggerDownload(text);
      } catch {
        alert('Failed to download markdown file.');
      }
    } else {
      alert('No markdown available. Generate a diagram first via the space chat.');
    }
  }, [fetchGeneratedMarkdown, latestMarkdownUrl, currentDiagramRepo, currentSpaceId]);

  // Scan a live website and generate a runtime diagram
  const handleRuntimeScan = async () => {
    const url = runtimeScanUrl.trim();
    const urlError = validateScanUrl(url);
    if (!urlError.valid) {
      notify(urlError.error, { duration: 3000 });
      return;
    }

    try {
      setScanProgress({ isScanning: true, progress: 0, stage: 'Validating URL...' });

      const result = await scanWebsiteAndGenerateDiagram(
        url,
        runtimeScanDuration,
        onCreateObject,
        user,
        currentSpaceId,
        uploadMarkdownToStorage,
        markdownDiagramService,
        (progress, stage) => {
          setScanProgress({ isScanning: true, progress, stage });
        },
      );

      setScanProgress({ isScanning: false, progress: 100, stage: 'Complete' });

      if (result.success) {
        setLastScannedUrl(url);
        if (result.markdown) storeGeneratedMarkdown(result.markdown, currentSpaceId);
        useCodeStore.getState().clearEditedCodeFiles();
        // Deferred so the scan-complete state can paint before the digest
        // snapshot is serialized.
        setTimeout(() => saveDiagramDigest(currentSpaceId), 0);
        // Fire-and-forget: index the generated markdown off the main thread.
        populateContentStoreWorker(null, result.markdown);
        if (result.storageUrl) {
          setLatestMarkdownUrl(result.storageUrl);
          if (currentSpaceId) {
            api.patch(`/api/spaces/${currentSpaceId}`, { markdownStorageUrl: result.storageUrl }).catch(() => {});
          }
        }

        notify(`Runtime diagram created! Generated: ${result.objectsCreated} objects, ${result.connectionsCreated} connections`, { duration: 3000 });
      }
    } catch (error) {
      console.error('Error scanning website runtime:', error);
      setScanProgress({ isScanning: false, progress: 0, stage: '' });
      notify(`Runtime scan failed: ${error.message}`, { duration: 4000 });
    }
  };

  // Handle GitHub OAuth callback
  useEffect(() => {
    handleGithubCallback().then((result) => {
      if (result && result.status === 'connected') {
        setIsGithubAuthenticated(true);
        alert('GitHub login successful!');
      }
    });
  }, []);

  // Check for existing GitHub connection on mount (authoritative sync with the
  // server-side token record, plus the optimistic marker).
  useEffect(() => {
    setIsGithubAuthenticated(checkGithubAuth());
    refreshGithubConnection().catch(() => {});
  }, []);

  // Get the resetObjects function from the objects store
  const resetObjects = useObjectsStore((state) => state.resetObjects);

  const handleDeleteAllCells = useCallback(async () => {
    if (!user?.uid || !currentSpaceId) {
      notify('You must be logged in to delete cells.', {
        type: 'error',
        title: 'Sign in required',
      });
      return;
    }

    // Prevent concurrent delete operations
    if (window._bulkDeleteInProgress) {
      notify('A delete operation is already in progress. Please wait for it to finish.', {
        type: 'warning',
        title: 'Delete in progress',
      });
      return;
    }

    const confirmed = await confirmDialog({
      title: 'Delete all objects',
      message:
        'Every object and connection in this space will be permanently deleted. This cannot be undone.',
      confirmLabel: 'Delete everything',
      tone: 'danger',
    });

    if (!confirmed) return;

    setIsDeleting(true);
    window._bulkDeleteInProgress = currentSpaceId;

    let clearingToastId = null;
    try {
      clearAllObjectCaches();
      // The cell-object cache is the "persistent fallback" hydration source
      // (cellObjectCache) — it must die with the wipe or the spatial
      // re-initialization below would resurrect the deleted objects.
      clearCellCachesForSpace(currentSpaceId);
      resetObjects();
      resetConnections();

      const loadedCellIds = Array.from(useSpatialManagerStore.getState().loadedCells ?? []);
      cleanupSpatialObjectSubscriptions(loadedCellIds);
      useSpatialManagerStore.getState().resetSpatialManager();

      clearingToastId = notify('Clearing space…', {
        type: 'info',
        title: 'Working',
        duration: 0,
      });

      await deleteAllCellsInSpace(user.uid, currentSpaceId);

      clearAllObjectCaches();
      // Second sweep: covers anything cached into the space's keys while the
      // deletion request was in flight.
      clearCellCachesForSpace(currentSpaceId);
      resetObjects();
      resetConnections();
      const finalLoadedCellIds = Array.from(
        useSpatialManagerStore.getState().loadedCells ?? []
      );
      cleanupSpatialObjectSubscriptions(finalLoadedCellIds);
      useSpatialManagerStore.getState().resetSpatialManager();

      useDiagramStore.getState().clear();
      useCodeStore.getState().reset();
      window.dispatchEvent(new CustomEvent('space-objects-cleared'));

      setCurrentDiagramRepo(null);
      storeGeneratedMarkdown(null, currentSpaceId);
      setLatestMarkdownUrl(null);
      setLastCommitSha(null);
      setAnalysisOpen(false);
      notify('All objects deleted.', { type: 'success', title: 'Space cleared' });
    } catch (error) {
      console.error('Bulk delete error:', error);
      notify(`Error deleting space: ${error.message}`, {
        type: 'error',
        title: 'Delete failed',
        duration: 6000,
      });
    } finally {
      // Re-initialize the spatial system BEFORE disarming the bulk-delete
      // guard: the guards in spatialManagerStore / App / spatialObjectsService
      // all key on window._bulkDeleteInProgress and must stay armed while the
      // cells reload, or stale caches could re-hydrate deleted objects.
      try {
        await useSpatialManagerStore
          .getState()
          .initializeSpatialSystem(user, currentSpaceId, window.cameraRef);
      } catch (reinitError) {
        console.error('Spatial re-initialization failed after delete-all:', reinitError);
      } finally {
        window._bulkDeleteInProgress = null;
        setIsDeleting(false);
        if (clearingToastId) dismissToast(clearingToastId);
      }
    }
  }, [user, currentSpaceId, resetObjects, resetConnections, storeGeneratedMarkdown]);

  const handleModelUpload = useCallback(() => {
    if (modelFileInputRef.current) {
      modelFileInputRef.current.click();
    }
  }, []);

  const handleModelFileSelect = useCallback(
    async (e) => {
      const file = e.target.files?.[0];
      if (!file || !user?.uid || !currentSpaceId) {
        if (!user?.uid) {
          alert('You must be logged in to upload 3D models');
        }
        return;
      }

      // Validate file type
      const validExtensions = ['.glb', '.gltf'];
      const fileExtension = file.name
        .toLowerCase()
        .substring(file.name.lastIndexOf('.'));
      if (!validExtensions.includes(fileExtension)) {
        alert('Please select a GLB or GLTF file');
        return;
      }
      setIsUploadingModel(true);

      try {
        const modelUrl = await uploadModelToStorage(
          file,
          user.uid,
          currentSpaceId
        );

        // Get camera position and direction to position model 50 units in front
        let modelPosition = [0, 0, -50]; // Default fallback position

        try {
          // Try to get camera from various sources
          const camera =
            window.cameraRef?.current?.camera ||
            window.camera ||
            window.orbitControls?.object;

          if (camera) {
            // Get camera position and direction
            const cameraPosition = camera.position;
            const cameraDirection = new THREE.Vector3();
            camera.getWorldDirection(cameraDirection);

            // Position model 50 units in front of camera
            modelPosition = [
              cameraPosition.x + cameraDirection.x * 50,
              cameraPosition.y + cameraDirection.y * 50,
              cameraPosition.z + cameraDirection.z * 50,
            ];
          }
        } catch {
          // Using default position
        }

        // Create model object
        onCreateObject('model', modelPosition, { modelUrl });

        alert('3D model uploaded successfully!');
      } catch {
        alert('Failed to upload model. Please try again.');
      } finally {
        setIsUploadingModel(false);
        // Reset file input
        if (modelFileInputRef.current) {
          modelFileInputRef.current.value = '';
        }
      }
    },
    [user, currentSpaceId, onCreateObject, setIsUploadingModel]
  );

  // Get store state for main overlay - use direct selectors for better reactivity
  const menuOpen = useUIOverlayStore((state) => {
    const overlay = state.overlays['main'];
    return overlay ? overlay.menuOpen : state.defaultOverlay.menuOpen;
  });
  const handleMenuToggle = useCallback(() => {
    toggleMenu('main');
  }, [toggleMenu]);

  // Stable setters for memoized children (OrganizationManager, RepoAnalysisOverlay).
  const handleOpenOrgManager = useCallback(() => setShowOrgManager(true), []);
  const handleCloseOrgManager = useCallback(() => setShowOrgManager(false), []);
  const handleAnalysisClose = useCallback(() => setAnalysisOpen(false), []);
  const handleGroupChatClose = useCallback(() => setGroupChatOpen(false), []);

  // TopActionCluster is memoized but re-renders on view mode changes anyway —
  // keep the toggle handler stable so nothing else it renders pays for it.
  const handleToggleViewMode = useCallback(() => {
    setViewMode(useUIOverlayStore.getState().viewMode === '3d' ? '2d' : '3d');
  }, [setViewMode]);

  // Track whether the user has explicitly toggled visibility.
  // (Declared BEFORE the slot memos: their dependency arrays read these refs
  // during render — a later declaration is a temporal-dead-zone crash.)
  const userHasManuallyToggled = useRef(false);
  // Track when a diagram was auto-generated (GitHub scan, markdown upload, etc.)
  const diagramIsBeingGenerated = useRef(false);

  // handleRescan closes over scan state that changes per render; memoized
  // TopActionCluster needs a stable prop, so route through the latest closure.
  const handleRescanRef = useRef(handleRescan);
  handleRescanRef.current = handleRescan;
  const handleRescanStable = useCallback(
    (repo) => handleRescanRef.current?.(repo),
    []
  );

  // Stable per-window dispatchers so memoized ChatWindowInstance windows stop
  // re-rendering on every host pass. Rebuilt only when the window list or the
  // underlying handlers change. The primary window (id 0) is gated by chatOpen
  // and never enters the chatWindows list, so its dispatchers are seeded
  // explicitly — without them `add.get(0)`/`plan.get(0)` are undefined and the
  // primary window loses its "+" buttons.
  const chatWindowDispatch = useMemo(() => {
    const close = new Map();
    const add = new Map();
    const plan = new Map();
    close.set(0, () => handleClosePrimaryChat());
    add.set(0, () => handleAddChat(0));
    plan.set(0, () => handleCreatePlanWindow(0));
    for (const id of chatWindows) {
      close.set(id, () => handleCloseChat(id));
      add.set(id, () => handleAddChat(id));
      plan.set(id, () => handleCreatePlanWindow(id));
    }
    return { close, add, plan };
  }, [chatWindows, handleCloseChat, handleAddChat, handleCreatePlanWindow, handleClosePrimaryChat]);

  // Slot elements are props of the memoized TopBar: wrap them so their
  // identity survives host re-renders and TopBar can skip rendering entirely
  // unless something it renders actually changed.
  const presenceSlot = useMemo(
    () => (
      <SpacePresenceAvatars
        spaceId={currentSpaceId}
        currentCell={currentCell}
        inline
      />
    ),
    [currentSpaceId, currentCell]
  );

  const actionsSlot = useMemo(
    () => (
      <>
        <ThemeToggleButton />
        {(user || trialMode) && (
          <TopActionCluster
            user={user}
            trialMode={trialMode}
            isConnectMode={isConnectMode}
            currentSpaceId={currentSpaceId}
            spaceType={spaceType}
            currentDiagramRepo={currentDiagramRepo}
            isScanning={isScanning}
            isDeleting={isDeleting}
            backgroundJobRef={backgroundJobRef}
            lastGeneratedMarkdownUrl={lastGeneratedMarkdownUrl}
            latestMarkdownUrl={latestMarkdownUrl}
            isRecording={isRecording}
            onSetRecording={setIsRecording}
            isProcessingMarkdown={isProcessingMarkdown}
            onSetProcessingMarkdown={setIsProcessingMarkdown}
            is2DReady={is2DReady}
            viewMode={viewMode}
            onToggleViewMode={handleToggleViewMode}
            onRescan={handleRescanStable}
            onBackgroundScan={handleBackgroundScan}
            onDeleteAllCells={handleDeleteAllCells}
            onSetAnalysisOpen={setAnalysisOpen}
            onDownloadMarkdown={handleDownloadMarkdown}
            onCreateObject={onCreateObject}
            userHasManuallyToggledRef={userHasManuallyToggled}
            diagramIsBeingGeneratedRef={diagramIsBeingGenerated}
          />
        )}
      </>
    ),
    [
      user,
      trialMode,
      isConnectMode,
      currentSpaceId,
      spaceType,
      currentDiagramRepo,
      isScanning,
      isDeleting,
      backgroundJobRef,
      lastGeneratedMarkdownUrl,
      latestMarkdownUrl,
      isRecording,
      isProcessingMarkdown,
      is2DReady,
      viewMode,
      handleToggleViewMode,
      handleRescanStable,
      handleBackgroundScan,
      handleDeleteAllCells,
      setAnalysisOpen,
      setIsRecording,
      setIsProcessingMarkdown,
      handleDownloadMarkdown,
      onCreateObject,
      userHasManuallyToggled,
      diagramIsBeingGenerated,
    ]
  );

  const handleLogout = useCallback(() => {
    signOut();
  }, []);

  // Connection lines are intentionally NOT auto-shown. They only appear when the
  // user explicitly clicks the "show all connection lines" button
  // (TopActionCluster's arrow button -> toggleConnectionsVisible). The previous
  // auto-show effect fired during progressive connection loading (count passing
  // through the <=100 window) and turned connections on at startup, which we do
  // not want.

  // Pinned webcam overlay lives in uioverlay/WebcamStreamCluster.jsx (memoized,
  // self-subscribing to pinnedWebcamPlaneId only).
  // Template menu lives in uioverlay/TemplateMenu.jsx (memoized, self-subscribing
  // to templateOpen/templateConfig only).

  if (!isAuthReady) {
    return (
      <div className="ui-stack">
        <div className="ui-overlay ui-panel">Initializing...</div>
      </div>
    );
  }

  // Minimal harness for SVG spaces: only the top bar (chat/AI button, theme
  // toggle, presence avatars, org/user avatar with logout) and the chat/AI
  // launcher are rendered. All code/diagram/object tooling is hidden until
  // the SVG drawing canvas is wired into this space type.
  const isSvgSpace = spaceType === 'svg';

  if (isSvgSpace) {
    return (
      <>
        <SvgDrawOverlay2D />
        <TopBar
          view="space"
          user={user}
          onMenuToggle={handleMenuToggle}
          onLogout={handleLogout}
          onOpenOrgManager={handleOpenOrgManager}
          svgAnimControls
          actions={THEME_TOGGLE_ELEMENT}
          presence={presenceSlot}
        />
        <OrganizationManager
          user={user}
          show={showOrgManager}
          onClose={handleCloseOrgManager}
        />
        {(currentSpaceId || (trialMode && !user)) && (
          <div className="ui-stack svg-space-harness">
            <div className="coms-container">
              <div
                className="chat-tooltip-row"
                onMouseEnter={chatLocked ? () => setChatTooltipVisible(true) : undefined}
                onMouseLeave={chatLocked ? () => setChatTooltipVisible(false) : undefined}
              >
                {chatLocked && chatTooltipVisible && (
                  <>
                    <span className="chat-tooltip-line" />
                    <div className="chat-tooltip">login to access the chat window</div>
                  </>
                )}
                <div className="chat-split">
                  <button
                    className={`shape-button chat-split-main${chatLocked ? ' shape-button--locked' : ''}`}
                    onClick={() => {
                      if (chatLocked) {
                        setChatTooltipVisible((v) => !v);
                        return;
                      }
                      handleToggleAllChats();
                    }}
                    title={chatLocked ? 'login to access the chat window' : 'Chat & AI'}
                    aria-label={chatLocked ? 'login to access the chat window' : 'Chat & AI'}
                  >
                    ✦
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
        {!trialMode && (
          <ChatWindowInstance
            key={currentSpaceId ? `primary-${currentSpaceId}` : 'primary-no-space'}
            windowId={0}
            spaceId={currentSpaceId}
            user={user}
            isOpen={chatOpen}
            onClose={handleClosePrimaryChat}
            onCreateObject={onCreateObject}
            onDiagramGenerated={handleChatDiagramGenerated}
            onAddChat={chatWindowDispatch.add.get(0)}
            launchRequest={chatLaunchRequest}
          />
        )}
      </>
    );
  }

  return (
    <>
      {/* Pinned webcam overlay — isolated component: it subscribes only to
          pinnedWebcamPlaneId, so diagram-store ticks and overlay writes no
          longer re-render the live <video> element. */}
      <WebcamStreamCluster />
      {' '}
      {/* Professional top bar — side menu, brand, action buttons, presence info */}
      <TopBar
        view="space"
        user={user}
        onMenuToggle={handleMenuToggle}
        onLogout={handleLogout}
        onOpenOrgManager={handleOpenOrgManager}
        actions={actionsSlot}
        presence={presenceSlot}
      />

      {/* Closed-but-used chat windows: numbered space-chat icons centered just
          below the top bar. Click to reopen that window's archived chat. */}
      {!trialMode && archivedChatWindows.length > 0 && (
        <div className="chat-archive-bar" onClick={(e) => e.stopPropagation()}>
          {[...archivedChatWindows]
            .sort((a, b) => (a === 0 ? -1 : b === 0 ? 1 : a - b))
            .map((windowId, index) => (
            <button
              key={windowId}
              className="chat-archive-icon"
              onClick={() => handleOpenArchivedChat(windowId)}
              title={`Reopen space chat ${index + 1}`}
              aria-label={`Reopen space chat ${index + 1}`}
            >
              💬
              <span className="chat-archive-number" aria-hidden="true">
                {index + 1}
              </span>
            </button>
          ))}
        </div>
      )}

      <RepoAnalysisOverlay
        open={analysisOpen}
        onClose={handleAnalysisClose}
        repoName={currentDiagramRepo?.full_name || currentDiagramRepo?.name || lastScannedUrl}
      />
      <OrganizationManager
        user={user}
        show={showOrgManager}
        onClose={handleCloseOrgManager}
      />
      <CodeWorkspace repo={currentDiagramRepo} commitSha={lastCommitSha} />
      <div className={`sidebar-menu ${menuOpen ? 'open' : ''}`}>
        <div className="menu-content">
         
            <SpaceTypeUI
              user={user}
              spaceType={spaceType}
              currentSpaceId={currentSpaceId}
              isGithubAuthenticated={isGithubAuthenticated}
            />
         
          {/* Runtime Website Scanner section */}
          {user && (
            <div className="runtime-scan-section">
              <p className="runtime-scan-label">Scan Live Website</p>
              <input
                className="runtime-scan-input"
                type="url"
                placeholder="https://example.com"
                value={runtimeScanUrl}
                onChange={(e) => setRuntimeScanUrl(e.target.value)}
                disabled={isScanning}
              />
              <div className="runtime-scan-controls">
                <select
                  className="runtime-scan-duration"
                  value={runtimeScanDuration}
                  onChange={(e) => setRuntimeScanDuration(Number(e.target.value))}
                  disabled={isScanning}
                  title="Capture duration"
                >
                  <option value={5}>5s</option>
                  <option value={10}>10s</option>
                  <option value={20}>20s</option>
                  <option value={30}>30s</option>
                </select>
                <button
                  className="runtime-scan-button"
                  onClick={handleRuntimeScan}
                  disabled={isScanning || !runtimeScanUrl.trim()}
                  title="Scan runtime behavior of the website"
                >
                  {isScanning ? 'Scanning...' : '🌐 Scan Runtime'}
                </button>
              </div>
              {lastScannedUrl && (
                <p className="runtime-scan-last" title={lastScannedUrl}>
                  Last: {lastScannedUrl.length > 35 ? `${lastScannedUrl.slice(0, 35)}…` : lastScannedUrl}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
      {/* Trial-mode login button - fixed under the top bar, top right */}
      {trialMode && !user && (
        <div className="login-bar">
          <div className="login-tooltip-row">
            <button onClick={onLogin} className="login-button" title="Login">
              login
            </button>
            {loginTooltipVisible && (
              <>
                <span className="login-tooltip-line" />
                <div className="login-tooltip">
                  Log in to save your space and unlock chat.
                  <button className="login-tooltip-close" onClick={() => setLoginTooltipVisible(false)} title="Close">
                    ✕
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
      <div className="ui-stack" onClick={(e) => e.stopPropagation()}>
        <div className="ui-overlay">
        {isLoading ? (
          <div className="ui-panel">Loading...</div>
        ) : !user && !trialMode && showLoginButton ? (
          <div className="login-container">
            <button onClick={onLogin} className="login-button">
              Login with Google
            </button>
          </div>
        ) : (user || trialMode) ? (
          <>
            <div className="tools-container">
              <button
                className="shape-button"
                onClick={() => onCreateObject('cube')}
                title="Add Cube"
              >
                □
              </button>
              <button
                className="shape-button"
                onClick={() => onCreateObject('tetrahedron')}
                title="Add Tetrahedron"
              >
                ▲
              </button>
              <button
                className="shape-button"
                onClick={() => onCreateObject('dodecahedron')}
                title="Add Dodecahedron"
              >
                ○
              </button>
              <button
                className="shape-button"
                onClick={() => onCreateObject('plane')}
                title="Add Plane"
              >
                ▭
              </button>
              <button
                className="shape-button"
                onClick={() => onCreateObject('text')}
                title="Add Text"
              >
                T
              </button>{' '}
              {!trialMode && (
                <button
                  className="shape-button"
                  onClick={handleModelUpload}
                  title="Add 3D Model"
                  disabled={isUploadingModel}
                >
                  {isUploadingModel ? '...' : '3D'}
                </button>
              )}
              {/* Hidden file input for model upload */}
              <input
                ref={modelFileInputRef}
                type="file"
                accept=".glb,.gltf"
                style={{ display: 'none' }}
                onChange={handleModelFileSelect}
              />
            </div>
          </>
        ) : null}
        </div>

        {/* Comms container - sits below the tools panel; chat icons show greyed-out for non-logged-in users.
            Stacked launchers: Chat & AI (Plan/Code chat) on top, Group chat beneath it. */}
        {(currentSpaceId || (trialMode && !user)) && (
          <div className="coms-container">
            <div
              className="chat-tooltip-row"
              onMouseEnter={chatLocked ? () => setChatTooltipVisible(true) : undefined}
              onMouseLeave={chatLocked ? () => setChatTooltipVisible(false) : undefined}
            >
              {chatLocked && chatTooltipVisible && (
                <>
                  <span className="chat-tooltip-line" />
                  <div className="chat-tooltip">login to access the chat window</div>
                </>
              )}
              <button
                className={`shape-button chat-split-main${chatLocked ? ' shape-button--locked' : ''}${(chatOpen || chatWindows.length > 0) && !chatLocked ? ' shape-button--active' : ''}`}
                onClick={() => {
                  if (chatLocked) {
                    setChatTooltipVisible((v) => !v);
                    return;
                  }
                  setAiCoachVisible(false);
                  if (chatOpen || chatWindows.length > 0) {
                    handleToggleAllChats();
                  } else {
                    // Opening from closed lands the primary chat straight in
                    // Plan mode; Code stays reachable via the header tabs.
                    handleToggleAllChats();
                    openChatMode('plan');
                  }
                }}
                title={chatLocked ? 'login to access the chat window' : 'Chat & AI'}
                aria-label={chatLocked ? 'login to access the chat window' : 'Chat & AI'}
              >
                ✦
              </button>
              {aiCoachVisible && !chatLocked && (
                <CoachMark
                  placement="right"
                  text="Click here to access scan & AI tools"
                  onDismiss={() => setAiCoachVisible(false)}
                />
              )}
            </div>
            <div
              className="chat-tooltip-row"
              onMouseEnter={chatLocked ? () => setChatTooltipVisible(true) : undefined}
              onMouseLeave={chatLocked ? () => setChatTooltipVisible(false) : undefined}
            >
              {chatLocked && chatTooltipVisible && (
                <>
                  <span className="chat-tooltip-line" />
                  <div className="chat-tooltip">login to access the chat window</div>
                </>
              )}
              <button
                type="button"
                className={`shape-button chat-group-main${groupChatOpen ? ' shape-button--active' : ''}`}
                onClick={() => {
                  // Group chat is open to every visitor of an open space —
                  // anonymous users join as guests (server-side guest
                  // identity). Only the ✦ AI chat requires sign-in.
                  handleToggleGroupChat();
                }}
                title={chatLocked ? 'Group chat (guests welcome)' : 'Group chat'}
                aria-label={chatLocked ? 'Group chat (guests welcome)' : 'Group chat'}
                aria-pressed={groupChatOpen}
              >
                💬
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Primary AI chat window (Plan/Code) - opens at the top-left of the chat
          area. Keyed per space: chat state (plan/code history, mode) loads from
          per-space localStorage on mount only, so switching spaces must
          remount the chat or the previous space's history persists and the
          debounced persist effects write it into the new space's keys. */}
      {!trialMode && <ChatWindowInstance key={currentSpaceId ? `primary-${currentSpaceId}` : 'primary-no-space'} windowId={0} spaceId={currentSpaceId} user={user} isOpen={chatOpen} onClose={handleClosePrimaryChat} onCreateObject={onCreateObject} onDiagramGenerated={handleChatDiagramGenerated} onAddChat={chatWindowDispatch.add.get(0)} onCreatePlan={chatWindowDispatch.plan.get(0)} launchRequest={chatLaunchRequest} githubCoachVisible={githubCoachVisible} onGithubCoachDismiss={handleGithubCoachDismiss} />}

      {/* Extra chat windows - each is an independent LLM chat */}
      {!trialMode && chatWindows.map((id) => (
        <ChatWindowInstance
          key={`${currentSpaceId}:${id}`}
          windowId={id}
          spaceId={currentSpaceId}
          user={user}
          isOpen
          onClose={chatWindowDispatch.close.get(id)}
          onCreateObject={onCreateObject}
          onDiagramGenerated={handleChatDiagramGenerated}
          onAddChat={chatWindowDispatch.add.get(id)}
          onCreatePlan={chatWindowDispatch.plan.get(id)}
        />
      ))}

      {/* Dedicated group chat window - its own space chat window, toggled from
          the group chat button beneath Chat & AI. Uses the sentinel negative
          windowId so it never collides with AI windows, stays out of the
          archive bar, and keeps its group-only mode. Keyed per space so the
          socket history/subscription remounts on space switch. */}
      {!trialMode && (
        <ChatWindowInstance
          key={currentSpaceId ? `group-${currentSpaceId}` : 'group-no-space'}
          windowId={GROUP_CHAT_WINDOW_ID}
          variant="group"
          spaceId={currentSpaceId}
          user={user}
          isOpen={groupChatOpen}
          onClose={handleGroupChatClose}
          onCreateObject={onCreateObject}
          onDiagramGenerated={handleChatDiagramGenerated}
        />
      )}

      {/* Unified progress toast - bottom-right, handles scan, render, and data
          loading.  Isolated in a memoized child so progressive-mount progress
          writes don't re-render the whole overlay. */}
      <ProgressToast />

      <PendingChangesPanel />
      <WorkflowModal />
      <PlanModal onEnsureWorkers={handleEnsurePlanWorkers} />
      <PipelineTaskSync spaceType={spaceType} />
    </>
  );
};

UIOverlay.displayName = 'UIOverlay';
// memo: App re-renders per drag frame (its objects subscription feeds the 3D
// scene). With stable props the entire 2D overlay tree stops re-rendering at
// drag frame-rate.
export default memo(UIOverlay);

