import { useEffect, useRef, useState, useCallback, useMemo, memo, forwardRef, useImperativeHandle } from 'react';
import { onSocket, emitSocket, api } from '../api-client';
import {
  makeSession,
  startScanJob,
  pollScanJob,
  hydrateServerResult,
  isLocalFallbackError,
} from '../services/durableScan';
import { saveScanSession, loadScanSession } from '../services/scanJobSession';
import { buildZenMessages, buildCodeGenMessages, fetchRepoContext, populateContentStoreWorker, getProviderCooldownRemainingMs } from '../services/zenService';
import { sendWithRetrieval, getContentStore, waitForContentStoreHydration } from '../services/context';
import { getEditedFileSnapshots } from '../services/context/toolExecutor';
import { extractFaerieBlocks } from '../services/faerieExtractor';
import { enrichPlanMerfolk } from '../services/planMerfolkEnricher';
import { extractCodeBlocks } from '../services/codeExtractor';
import useObjectsStore from '../stores/objectsStore';
import useCodeStore from '../stores/codeStore';
import useLlmStore from '../stores/llmStore';
import useChatArchiveStore from '../stores/chatArchiveStore';
import useDiagramStore from '../stores/diagramStore';
import useLlmEditActivityStore from '../stores/llmEditActivityStore';
import { PROVIDERS, REASONING_EFFORTS, fetchModels, isFreeUsageLimit, modelSupportsReasoningEffort } from '../services/llmProviders';
import { markdownDiagramService } from '../services/markdownDiagramService';
import { renderMerfolkMarkdownToScene } from '../services/sceneRenderService';
import {
  getGithubToken,
  isGithubAuthenticated,
  getGithubOAuthUrl,
  fetchRepositories,
  fetchFileContent,
  fetchLatestCommitSha,
  refreshGithubConnection,
} from '../services/githubRepoService';
import {
  getBranchRef,
  createBranchRef,
} from '../services/githubIssuesService';
import { githubProxyRequest } from '../services/githubApiProxy';
import { listBranches, applySearchReplace, hasSearchReplaceMarkers, parseSearchReplaceBlocks } from '../services/githubPushService';
import { diffToHunks, buildSearchReplaceBlock } from '../services/context/diffUtils';
import { scanRepositoryAndGenerateDiagram } from '../services/githubRepoService';
import { uploadMarkdownToStorage } from '../services/storageService';
import { saveDiagramDigest } from '../services/graphPersistence';
import { createTicket, updateTicket, emitTicketCreated, emitTicketUpdated } from '../services/workflowService';
import { buildWorkflowContext } from '../services/workflowCoordination';
import { resolvePlanRunRequest, buildDirectCodePrompt, isQuestionPrompt } from '../services/planExecution';
import { createCodeModePullRequest, getDefaultBranch } from '../services/planPullRequestService';
import { registerPlanWorker, unregisterPlanWorker } from '../services/planWorkerRegistry';
import { createDragSession } from '../utils/dragSession';
import { useShallow } from 'zustand/react/shallow';
import usePlanStore from '../stores/planStore';
import usePlanChatStore, { readPersistedPlanMessages } from '../stores/planChatStore';
import { initFileChangeSync } from '../services/fileChangeService';
import PlanAssignMenu from './PlanAssignMenu';
import CoachMark from './onboarding/CoachMark';
import {
  isEncryptedSecret,
  readStoredSecret,
  persistStoredSecret,
} from '../utils/encryptedStorage';

const getGuestId = () => {
  let guestId = sessionStorage.getItem('guestPresenceId');
  if (!guestId) {
    guestId = `guest_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    sessionStorage.setItem('guestPresenceId', guestId);
  }
  return guestId;
};

// The provider cooldown badge owns its 1 Hz poll so a counting-down rate
// limit re-renders this badge alone, not the whole chat window. It also stops
// ticking when the window is closed (the old parent-level interval kept
// running — and re-rendering the parent — even for closed windows).
const CooldownBadge = memo(function CooldownBadge({ providerId, active }) {
  const [remainingMs, setRemainingMs] = useState(0);

  useEffect(() => {
    if (!active || !providerId) {
      setRemainingMs(0);
      return undefined;
    }
    const tick = () => setRemainingMs(getProviderCooldownRemainingMs(providerId));
    tick();
    const intervalId = setInterval(tick, 1000);
    return () => clearInterval(intervalId);
  }, [active, providerId]);

  if (remainingMs <= 0) return null;

  return (
    <div
      className="space-chat-cooldown"
      title="The provider returned a rate limit recently. New requests wait in a local cooldown until it clears."
    >
      ⏳ {Math.ceil(remainingMs / 1000)}s
    </div>
  );
});

// The streaming bubble owns the live LLM text as LOCAL state, updated through
// an imperative handle (rAF-batched by the sender). Streaming chunks no longer
// rebuild the messages array — the whole chat window stops re-rendering at
// stream frame-rate; only this bubble does.
const StreamingBubble = forwardRef(function StreamingBubble({ initialText }, ref) {
  const [text, setText] = useState(initialText || '');

  useImperativeHandle(ref, () => ({
    update(fullText) {
      setText(fullText ?? '');
    },
  }), []);

  return (
    <>
      {text}
      <span className="space-chat-streaming-cursor" />
    </>
  );
});

// Memoized group-chat row: each row re-renders only when its own message
// object identity changes (presence/history socket appends keep every other
// row's reference), not on every parent pass.
const GroupMessageRow = memo(function GroupMessageRow({ msg, isOwn }) {
  return (
    <div className={`space-chat-message ${isOwn ? 'own' : ''}`}>
      {!isOwn && (
        <div className="space-chat-avatar" title={msg.displayName || 'User'}>
          {msg.photoURL ? (
            <img src={msg.photoURL} alt={msg.displayName} referrerPolicy="no-referrer"
              onError={(e) => { e.target.style.display = 'none'; e.target.nextSibling.style.display = 'flex'; }}
            />
          ) : null}
          <span style={{ display: msg.photoURL ? 'none' : 'flex' }}>
            {senderInitials(msg.displayName)}
          </span>
        </div>
      )}
      <div className="space-chat-bubble-wrap">
        {!isOwn && <div className="space-chat-name">{msg.displayName || 'User'}</div>}
        <div className="space-chat-bubble">{msg.text}</div>
      </div>
    </div>
  );
});

// Memoized plan/code row. Streaming rows render the StreamingBubble slot; the
// finalized row (same key, streaming: false) unmounts it, so stale local
// stream state never outlives the run.
const LlmMessageRow = memo(function LlmMessageRow({ msg, streamBubbleRef }) {
  const isUser = msg.role === 'user';
  return (
    <div className={`space-chat-message ${isUser ? 'own llm-user' : 'llm-assistant'}`}>
      <div className="space-chat-bubble-wrap">
        <div className="space-chat-bubble">
          {msg.streaming ? (
            <StreamingBubble ref={streamBubbleRef} initialText={msg.content} />
          ) : (
            msg.content
          )}
        </div>
        {msg.diagramCreated && (
          <div className="space-chat-merfolk-badge">✦ 3D diagram created</div>
        )}
        {msg.codeCreated && (
          <div className="space-chat-merfolk-badge">✦ Code generated</div>
        )}
      </div>
    </div>
  );
});

// The commit SHA the current space's diagram was scanned/rescanned at (persisted
// by UIOverlay). Threaded into githubContext so every GitHub fetch in the tool
// loop pins to that commit instead of falling back to the module-global
// repoRefSha — which can point at a different space's scan and makes search line
// numbers disagree with reads.
const getSpaceCommitSha = (spaceId) => {
  if (!spaceId) return undefined;
  try {
    return localStorage.getItem(`diagramCommitSha_${spaceId}`) || undefined;
  } catch {
    return undefined;
  }
};

const senderInitials = (name) => {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/);
  return parts.length === 1
    ? parts[0][0].toUpperCase()
    : (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
};

async function renderMerfolkToScene(merfolkBlocks, spaceId, user) {
  if (!merfolkBlocks || merfolkBlocks.length === 0) return false;

  const markdown = merfolkBlocks
    .map(block => '```faerie\n' + block + '\n```')
    .join('\n\n');

  return renderMerfolkMarkdownToScene(markdown, spaceId, user);
}

async function associateCodeWithScene(codeBlocks, _spaceId, _user) {
  if (!codeBlocks || codeBlocks.length === 0) return { count: 0 };

  const objectsStore = useObjectsStore.getState();
  const objects = objectsStore.objects;
  let associatedCount = 0;

  // Attach generated code to the matching scene object via associateCodeWithObject,
  // which makes the object's `</>` code button light up. Code is no longer
  // spawned as floating 3D text objects — the multi-window CodeWorkspace popups
  // render it instead (see CodeWorkspace.jsx / openCodeWindow in the code store).
  for (const block of codeBlocks) {
    if (block.nodeId) {
      const target = objects.find(o =>
        o.merfolkData?.nodeId === block.nodeId
      );
      if (target) {
        objectsStore.associateCodeWithObject(target.id, {
          code: block.code,
          language: block.language,
          filePath: block.filePath,
        });
        associatedCount++;
      }
    }
  }

  return { count: associatedCount };
}


export const SPACE_CHAT_MIN_WIDTH = 240;
export const SPACE_CHAT_MIN_HEIGHT = 200;
export const SPACE_CHAT_DEFAULT_WIDTH = 300;
export const SPACE_CHAT_DEFAULT_HEIGHT = 360;
export const SPACE_CHAT_GAP = 16;

// Movable area for chat windows: clear of the top-left menu bar and the
// left-side tools column, with a small inset from the right/bottom edges.
export const CHAT_BOUNDS_LEFT = 88;
export const CHAT_BOUNDS_TOP = 72;
export const CHAT_BOUNDS_MARGIN = 16;

// Sentinel window id for the dedicated group chat window. Negative ids are
// excluded from the AI window archive and use their own localStorage keys.
export const GROUP_CHAT_WINDOW_ID = -1;

const MAX_PERSISTED_MESSAGES = 50;

const AI_CHAT_MODES = ['plan', 'code'];
const GROUP_CHAT_MODES = ['group'];

const chatStorageKey = (spaceId, suffix, windowId) =>
  windowId !== 0 ? `chat:${spaceId}:${suffix}:w${windowId}` : `chat:${spaceId}:${suffix}`;

function loadPersistedMessages(spaceId, mode, windowId) {
  try {
    const raw = localStorage.getItem(chatStorageKey(spaceId, mode, windowId));
    return raw ? JSON.parse(raw) : [];
  } catch { return []; }
}

function persistMessages(spaceId, mode, messages, windowId) {
  try {
    const toSave = messages.slice(-MAX_PERSISTED_MESSAGES);
    localStorage.setItem(chatStorageKey(spaceId, mode, windowId), JSON.stringify(toSave));
  } catch { /* ignore */ }
}

function loadPersistedMode(spaceId, windowId) {
  try {
    return localStorage.getItem(chatStorageKey(spaceId, 'mode', windowId)) || 'plan';
  } catch { return 'plan'; }
}

function persistMode(spaceId, mode, windowId) {
  try {
    localStorage.setItem(chatStorageKey(spaceId, 'mode', windowId), mode);
  } catch { /* ignore */ }
}

function loadWindowLlm(windowId) {
  const s = useLlmStore.getState();
  if (windowId === 0) {
    return { providerId: s.providerId, apiKey: s.apiKey, selectedModel: s.selectedModel, reasoningEffort: s.reasoningEffort || 'low' };
  }
  let persisted = { providerId: null, apiKey: null, selectedModel: null, reasoningEffort: null };
  // When this window has its own persisted API key entry, it is the key of
  // record — an encrypted entry cannot be decrypted synchronously here (the
  // async hydration effect fills it in), and falling back to the global key
  // would silently authenticate this window's provider with the wrong key.
  let hasOwnKey = false;
  try {
    const rawApiKeyItem = localStorage.getItem(`llm:window:${windowId}:apiKey`);
    hasOwnKey = rawApiKeyItem != null && rawApiKeyItem !== 'null';
    const rawApiKey = JSON.parse(rawApiKeyItem || 'null');
    persisted = {
      providerId: JSON.parse(localStorage.getItem(`llm:window:${windowId}:providerId`) || 'null'),
      apiKey: isEncryptedSecret(rawApiKey) ? null : rawApiKey,
      selectedModel: JSON.parse(localStorage.getItem(`llm:window:${windowId}:selectedModel`) || 'null'),
      reasoningEffort: JSON.parse(localStorage.getItem(`llm:window:${windowId}:reasoningEffort`) || 'null'),
    };
  } catch { /* ignore */ }
  return {
    providerId: persisted.providerId || s.providerId || null,
    apiKey: hasOwnKey ? (persisted.apiKey || null) : (s.apiKey || null),
    selectedModel: persisted.selectedModel || s.selectedModel || null,
    reasoningEffort: persisted.reasoningEffort || s.reasoningEffort || 'low',
  };
}

function persistWindowLlm(windowId, key, value) {
  if (windowId === 0) return;
  if (key === 'apiKey') {
    persistStoredSecret(`llm:window:${windowId}:apiKey`, value);
    return;
  }
  try {
    localStorage.setItem(`llm:window:${windowId}:${key}`, JSON.stringify(value));
  } catch { /* ignore */ }
}

// Constant slices for group-only windows: shallow-equal every poll, so the
// group window never re-renders on code/LLM store churn it cannot display.
const EMPTY_GROUP_SLICE = {
  githubConnected: false,
  selectedRepo: null,
  selectedBranch: null,
  branchStrategy: null,
  techStack: null,
};
const EMPTY_GROUP_LLM_SLICE = {
  providerId: null,
  apiKey: null,
  selectedModel: null,
  reasoningEffort: null,
  setProviderId: null,
  setApiKey: null,
  setSelectedModel: null,
  setReasoningEffort: null,
};
// Constant plan slice for group-only windows — they never render plan UI.
const EMPTY_PLAN_BINDING = { boundPlanId: null, planOptions: [] };

const SpaceChat = ({ spaceId, user, isOpen, onClose, onCreateObject, onDiagramGenerated, onAddChat, onCreatePlan, windowId = 0, layout, onLayoutChange, launchRequest, variant = 'ai', githubCoachVisible = false, onGithubCoachDismiss }) => {
  const isPrimary = windowId === 0;
  // Group-variant windows host only the real-time group chat; AI windows host
  // the Plan/Code LLM modes. The dedicated group window is opened from its own
  // toolbar button and never joins the AI window archive.
  const isGroupOnly = variant === 'group';
  const availableModes = isGroupOnly ? GROUP_CHAT_MODES : AI_CHAT_MODES;
  const canSwitchModes = availableModes.length > 1;

  const [isExpanded, setIsExpanded] = useState(false);
  const [dragging, setDragging] = useState(null);
  const [resizing, setResizing] = useState(null);

  const currentLayout =
    layout && layout.x != null && layout.y != null
      ? layout
      : { x: CHAT_BOUNDS_LEFT, y: CHAT_BOUNDS_TOP, width: SPACE_CHAT_DEFAULT_WIDTH, height: SPACE_CHAT_DEFAULT_HEIGHT };
  const currentLayoutRef = useRef(currentLayout);
  currentLayoutRef.current = currentLayout;

  // rAF-batched move/resize sessions (dragSession): pointer bursts coalesce to
  // at most one chatWindowStore write per frame instead of one per event.
  const moveSessionRef = useRef(null);
  const resizeSessionRef = useRef(null);

  useEffect(() => {
    if (!dragging) return undefined;
    moveSessionRef.current = createDragSession({
      onMove: (e) => {
        const cl = currentLayoutRef.current;
        const dx = e.clientX - dragging.startX;
        const dy = e.clientY - dragging.startY;
        const minX = CHAT_BOUNDS_LEFT;
        const minY = CHAT_BOUNDS_TOP;
        const maxX = Math.max(minX, window.innerWidth - CHAT_BOUNDS_MARGIN - cl.width);
        const maxY = Math.max(minY, window.innerHeight - CHAT_BOUNDS_MARGIN - cl.height);
        if (onLayoutChange) {
          onLayoutChange({
            ...cl,
            x: Math.min(maxX, Math.max(minX, dragging.startLeft + dx)),
            y: Math.min(maxY, Math.max(minY, dragging.startTop + dy)),
          });
        }
      },
      onEnd: () => setDragging(null),
    });
    moveSessionRef.current.begin();
    return undefined;
  }, [dragging, onLayoutChange]);

  useEffect(() => {
    if (!resizing) return undefined;
    resizeSessionRef.current = createDragSession({
      onMove: (e) => {
        const cl = currentLayoutRef.current;
        const dx = e.clientX - resizing.startX;
        const dy = e.clientY - resizing.startY;
        const next = { ...cl };
        const maxW = Math.max(SPACE_CHAT_MIN_WIDTH, window.innerWidth - CHAT_BOUNDS_MARGIN - cl.x);
        const maxH = Math.max(SPACE_CHAT_MIN_HEIGHT, window.innerHeight - CHAT_BOUNDS_MARGIN - cl.y);
        if (resizing.edge === 'right' || resizing.edge === 'corner') {
          next.width = Math.min(maxW, Math.max(SPACE_CHAT_MIN_WIDTH, resizing.startWidth + dx));
        }
        if (resizing.edge === 'left') {
          const maxNewX = resizing.startLeft + resizing.startWidth - SPACE_CHAT_MIN_WIDTH;
          const newX = Math.min(maxNewX, Math.max(CHAT_BOUNDS_LEFT, resizing.startLeft + dx));
          next.x = newX;
          next.width = resizing.startLeft + resizing.startWidth - newX;
        }
        if (resizing.edge === 'bottom' || resizing.edge === 'corner') {
          next.height = Math.min(maxH, Math.max(SPACE_CHAT_MIN_HEIGHT, resizing.startHeight + dy));
        }
        if (onLayoutChange) onLayoutChange(next);
      },
      onEnd: () => setResizing(null),
    });
    resizeSessionRef.current.begin();
    return undefined;
  }, [resizing, onLayoutChange]);

  // Window-level pointer routing for the active move/resize gesture. The
  // sessions no-op while inactive, so these listeners live for the window's
  // lifetime: moves are coalesced to ≤1 chatWindowStore write per frame,
  // pointerup applies the final position, and pointercancel aborts cleanly.
  // Without this routing the sessions begin on mousedown but never receive
  // an event — the window neither moves nor resizes.
  useEffect(() => {
    const routeMove = (e) => {
      moveSessionRef.current?.move(e);
      resizeSessionRef.current?.move(e);
    };
    const routeUp = (e) => {
      moveSessionRef.current?.end(e);
      resizeSessionRef.current?.end(e);
    };
    const routeCancel = () => {
      moveSessionRef.current?.cancel();
      resizeSessionRef.current?.cancel();
    };
    window.addEventListener('pointermove', routeMove);
    window.addEventListener('pointerup', routeUp);
    window.addEventListener('pointercancel', routeCancel);
    return () => {
      window.removeEventListener('pointermove', routeMove);
      window.removeEventListener('pointerup', routeUp);
      window.removeEventListener('pointercancel', routeCancel);
    };
  }, []);

  const handleResizeStart = (edge, e) => {
    e.preventDefault();
    e.stopPropagation();
    setResizing({
      edge,
      startX: e.clientX,
      startY: e.clientY,
      startWidth: currentLayout.width,
      startHeight: currentLayout.height,
      startLeft: currentLayout.x,
    });
  };

  const handleDragStart = (e) => {
    if (e.target.closest('button')) return;
    e.preventDefault();
    setDragging({
      startX: e.clientX,
      startY: e.clientY,
      startLeft: currentLayout.x,
      startTop: currentLayout.y,
    });
  };

  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [loadingMore] = useState(false);

  const textareaRef = useRef(null);
  const bottomRef = useRef(null);
  const scrollContainerRef = useRef(null);
  const oldestTimestampRef = useRef(null);
  const isNearBottomRef = useRef(true);
  const liveKeysRef = useRef(new Set());

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || isExpanded) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 200) + 'px';
  }, [input, isExpanded]);

  const [chatMode, setChatMode] = useState(() => {
    if (isGroupOnly) return 'group';
    const persisted = loadPersistedMode(spaceId, windowId);
    return AI_CHAT_MODES.includes(persisted) ? persisted : 'plan';
  });
  // Plan binding for this window + the space's plan list (for the assignment
  // dropdown). Group-only windows select a constant slice and never re-render
  // on plan store churn.
  const {
    boundPlanId, planOptions,
  } = usePlanStore(useShallow((s) => (
    isGroupOnly ? EMPTY_PLAN_BINDING : {
      boundPlanId: s.windowPlan[windowId] || null,
      planOptions: s.planOrder.map((id) => s.plans[id]).filter(Boolean),
    }
  )));
  const boundPlanIdRef = useRef(boundPlanId);
  boundPlanIdRef.current = boundPlanId;
  const [planMenuOpen, setPlanMenuOpen] = useState(false);
  // Group-only windows never render plan/code history — skip the per-mount
  // localStorage JSON.parse they would otherwise pay on every space switch.
  const [planMessages, setPlanMessages] = useState(() =>
    isGroupOnly ? [] : loadPersistedMessages(spaceId, 'plan', windowId));
  const [codeMessages, setCodeMessages] = useState(() =>
    isGroupOnly ? [] : loadPersistedMessages(spaceId, 'code', windowId));
  const [streaming, setStreaming] = useState(false);
  const [llmError, setLlmError] = useState(null);
  const streamingRef = useRef('');
  const streamingMsgKeyRef = useRef(0);
  const abortControllerRef = useRef(null);
  const sendCodeTextRef = useRef(null);
  const workerLlmRef = useRef(null);
  const workerOpenRef = useRef(isOpen);
  const workerStreamingRef = useRef(false);
  const rafPendingRef = useRef(false);
  // Imperative channel to the live StreamingBubble — chunk flushes update the
  // bubble directly instead of rebuilding the messages array.
  const streamBubbleRef = useRef(null);
  const correctionsRef = useRef([]);
  const handledLaunchRequestRef = useRef(null);
  // Cancel handle for the durable server-scan poller started by this
  // window's scanRepoForDiagram — without it the poller survives unmount
  // and space switches, 404-ing a job whose row is long gone.
  const scanPollCancelRef = useRef(null);

  // Presence identity for group-chat row ownership — hoisted so the map does
  // not read sessionStorage per row per render.
  const ownPresenceId = user ? user.uid : getGuestId();

  // rAF-coalesced flush of the live stream text into the StreamingBubble.
  // Chunk cadence never touches the messages arrays — the window body stops
  // re-rendering at stream frame-rate; only the bubble does.
  const updateStreamBubble = useCallback(() => {
    if (rafPendingRef.current) return;
    rafPendingRef.current = true;
    requestAnimationFrame(() => {
      rafPendingRef.current = false;
      streamBubbleRef.current?.update(streamingRef.current || '');
    });
  }, []);

  // Unmount flush: the chat remounts on a space switch (space-scoped key in
  // UIOverlay), and the debounced persist effects never fire for the final <1s
  // of messages - their cleanup only clears the timer - so an in-flight run's
  // transcript would be lost. Persist synchronously under the space the
  // messages belong to: at unmount time these refs still hold the OLD spaceId
  // (the new spaceId belongs to the newly mounted instance).
  const spaceIdRef = useRef(spaceId);
  spaceIdRef.current = spaceId;
  const planMessagesRef = useRef(planMessages);
  planMessagesRef.current = planMessages;
  const codeMessagesRef = useRef(codeMessages);
  codeMessagesRef.current = codeMessages;
  useEffect(() => {
    if (isGroupOnly) return undefined;
    return () => {
      // Bound windows flush the shared plan store (its own persist is
      // debounced); unbound windows keep the per-window localStorage key.
      const boundId = boundPlanIdRef.current;
      if (boundId) {
        usePlanChatStore.getState().flushNow(boundId);
      } else {
        persistMessages(spaceIdRef.current, 'plan', planMessagesRef.current, windowId);
      }
      persistMessages(spaceIdRef.current, 'code', codeMessagesRef.current, windowId);
    };
  }, [windowId, isGroupOnly]);

  // Pending clarification from the LLM's ask_user tool. While set, the run is
  // paused waiting on the user; the resolver carries their answer back to the
  // harness so it can continue.
  const [clarification, setClarification] = useState(null);
  const [clarificationText, setClarificationText] = useState('');
  const clarificationResolverRef = useRef(null);

  // Called by the harness (via sendWithRetrieval's onClarify) when the model
  // asks the user a question. Returns a promise resolved by the user's answer.
  // Declared before the send handlers so its dependency-array reference is not
  // in the temporal dead zone.
  const handleClarify = useCallback(({ question, options, context }) => {
    return new Promise((resolve) => {
      clarificationResolverRef.current = resolve;
      setClarification({
        question: String(question || '').trim(),
        options: Array.isArray(options) && options.length > 0 ? options.map(String) : null,
        context: context ? String(context).trim() : '',
      });
      setClarificationText('');
    });
  }, []);

  const resolveClarification = useCallback((answer) => {
    const resolve = clarificationResolverRef.current;
    clarificationResolverRef.current = null;
    setClarification(null);
    setClarificationText('');
    if (resolve) resolve(answer ?? '');
  }, []);

  // Collapsed store subscriptions (useShallow): two selector runs per store
  // write instead of thirteen, multiplied by every mounted window. Group-only
  // windows select a constant empty slice — they never render plan/code UI.
  const {
    githubConnected, selectedRepo, selectedBranch, branchStrategy, techStack,
  } = useCodeStore(useShallow((s) => (
    isGroupOnly ? EMPTY_GROUP_SLICE : {
      githubConnected: s.githubConnected,
      selectedRepo: s.selectedRepo,
      selectedBranch: s.selectedBranch,
      branchStrategy: s.branchStrategy,
      techStack: s.techStack,
    }
  )));
  const {
    providerId: llmProviderId,
    apiKey: llmApiKey,
    selectedModel: llmSelectedModel,
    reasoningEffort: llmReasoningEffort,
    setProviderId: llmSetProviderId,
    setApiKey: llmSetApiKey,
    setSelectedModel: llmSetSelectedModel,
    setReasoningEffort: llmSetReasoningEffort,
  } = useLlmStore(useShallow((s) => (
    isGroupOnly ? EMPTY_GROUP_LLM_SLICE : {
      providerId: s.providerId,
      apiKey: s.apiKey,
      selectedModel: s.selectedModel,
      reasoningEffort: s.reasoningEffort,
      setProviderId: s.setProviderId,
      setApiKey: s.setApiKey,
      setSelectedModel: s.setSelectedModel,
      setReasoningEffort: s.setReasoningEffort,
    }
  )));

  const [windowLlm, setWindowLlm] = useState(() => loadWindowLlm(windowId));
  workerLlmRef.current = windowLlm;
  workerOpenRef.current = isOpen;
  workerStreamingRef.current = streaming;

  // Mark this window as "significant" so that, if it's closed, UIOverlay will
  // archive it and surface a numbered icon below the top bar to reopen it.
  const markSignificant = useCallback(() => {
    if (windowId < 0 || !spaceId) return;
    useChatArchiveStore.getState().markSignificant(spaceId, windowId);
  }, [spaceId, windowId]);

  // A window is already significant if it carries its own persisted provider
  // config or plan/code messages — e.g. it was reopened from an archive after
  // a reload, where the in-session significance flags were lost. A bound
  // window's plan-scoped shared history counts too.
  useEffect(() => {
    if (windowId < 0 || !spaceId) return;
    try {
      const hasOwnProvider = localStorage.getItem(`llm:window:${windowId}:providerId`) !== null;
      const hasOwnApiKey = localStorage.getItem(`llm:window:${windowId}:apiKey`) !== null;
      const hasMessages =
        loadPersistedMessages(spaceId, 'plan', windowId).length > 0 ||
        loadPersistedMessages(spaceId, 'code', windowId).length > 0 ||
        (boundPlanId ? readPersistedPlanMessages(spaceId, boundPlanId).length > 0 : false);
      if (hasOwnProvider || hasOwnApiKey || hasMessages) markSignificant();
    } catch { /* ignore */ }
  }, [spaceId, windowId, boundPlanId, markSignificant]);

  const setWindowProvider = useCallback((id) => {
    setWindowLlm((prev) => ({ ...prev, providerId: id, selectedModel: null }));
    if (isPrimary) {
      llmSetProviderId(id);
    } else {
      persistWindowLlm(windowId, 'providerId', id);
      persistWindowLlm(windowId, 'selectedModel', null);
    }
    markSignificant();
  }, [isPrimary, windowId, llmSetProviderId, markSignificant]);

  const setWindowApiKey = useCallback((key) => {
    setWindowLlm((prev) => ({ ...prev, apiKey: key }));
    if (isPrimary) llmSetApiKey(key);
    else persistWindowLlm(windowId, 'apiKey', key);
    markSignificant();
  }, [isPrimary, windowId, llmSetApiKey, markSignificant]);

  const setWindowSelectedModel = useCallback((model) => {
    setWindowLlm((prev) => ({ ...prev, selectedModel: model }));
    if (isPrimary) llmSetSelectedModel(model);
    else persistWindowLlm(windowId, 'selectedModel', model);
    markSignificant();
  }, [isPrimary, windowId, llmSetSelectedModel, markSignificant]);

  const setWindowReasoningEffort = useCallback((effort) => {
    setWindowLlm((prev) => ({ ...prev, reasoningEffort: effort }));
    if (isPrimary) llmSetReasoningEffort(effort);
    else persistWindowLlm(windowId, 'reasoningEffort', effort);
    markSignificant();
  }, [isPrimary, windowId, llmSetReasoningEffort, markSignificant]);

  useEffect(() => {
    if (!isPrimary) return;
    const s = useLlmStore.getState();
    setWindowLlm((prev) =>
      prev.providerId !== s.providerId || prev.apiKey !== s.apiKey || prev.selectedModel !== s.selectedModel || prev.reasoningEffort !== s.reasoningEffort
        ? { providerId: s.providerId, apiKey: s.apiKey, selectedModel: s.selectedModel, reasoningEffort: s.reasoningEffort || 'low' }
        : prev
    );
  }, [isPrimary, llmProviderId, llmApiKey, llmSelectedModel, llmReasoningEffort]);

  useEffect(() => {
    if (isPrimary || isGroupOnly) return;
    let cancelled = false;
    // The persisted per-window key is this window's key of record: apply it
    // even when the global-key fallback already filled the slot (which is the
    // wrong key whenever this window uses a different provider/account).
    readStoredSecret(`llm:window:${windowId}:apiKey`)
      .then((key) => {
        if (cancelled || key == null || key === '') return;
        setWindowLlm((prev) => (prev.apiKey === key ? prev : { ...prev, apiKey: key }));
      })
      .catch(() => { /* ignore */ });
    return () => { cancelled = true; };
  }, [isPrimary, isGroupOnly, windowId]);

  useEffect(() => {
    if (spaceId) useCodeStore.getState().setSpaceId(spaceId);
  }, [spaceId]);

  // Stop this window's durable scan poller when the window goes away — the
  // chat remounts per space, so an uncancelled poller would keep polling the
  // OLD space's job id into the new space (the observed 404 noise).
  useEffect(() => () => {
    scanPollCancelRef.current?.();
    scanPollCancelRef.current = null;
  }, []);

  useEffect(() => {
    if (spaceId) usePlanStore.getState().initSpace(spaceId);
  }, [spaceId]);

  // Shared plan transcripts + cross-LLM file freshness live per space.
  useEffect(() => {
    if (!spaceId) return;
    usePlanChatStore.getState().initSpace(spaceId);
    initFileChangeSync(spaceId);
  }, [spaceId]);

  // Unbound plan-mode windows adopt the oldest plan so their tool calls and
  // run dispatch land on an explicit plan with a shared transcript (they
  // previously fell back to the primary plan silently, with private history).
  useEffect(() => {
    if (isGroupOnly || chatMode !== 'plan' || !spaceId || boundPlanId) return;
    const { planOrder, windowPlan, bindPlanToWindow } = usePlanStore.getState();
    const primaryId = planOrder[0];
    if (!primaryId || windowPlan[windowId] === primaryId) return;
    bindPlanToWindow(windowId, primaryId, {
      providerId: windowLlm.providerId || '',
      model: windowLlm.selectedModel || '',
    });
  }, [isGroupOnly, chatMode, spaceId, windowId, boundPlanId, windowLlm]);

  // Binding a plan adopts its shared transcript as this window's plan-mode
  // history: an LLM assigned to a plan continues where the previous LLM left
  // off. The window's legacy per-window transcript seeds the plan history
  // when the plan has none yet (pre-feature conversations).
  useEffect(() => {
    if (isGroupOnly || !spaceId || !boundPlanId) return;
    usePlanChatStore.getState().ensureLoaded(
      boundPlanId,
      loadPersistedMessages(spaceId, 'plan', windowId),
    );
    setPlanMessages(usePlanChatStore.getState().messagesByPlan[boundPlanId] || []);
  }, [isGroupOnly, spaceId, boundPlanId, windowId]);

  // Mirror the shared transcript into local state while this window is idle —
  // a sending window owns its local array until the stream commits, other
  // windows follow plan-store writes live.
  useEffect(() => {
    if (isGroupOnly || !boundPlanId || streaming) return undefined;
    let last = usePlanChatStore.getState().messagesByPlan[boundPlanId];
    return usePlanChatStore.subscribe(() => {
      const next = usePlanChatStore.getState().messagesByPlan[boundPlanId];
      if (next !== last) {
        last = next;
        setPlanMessages(next || []);
      }
    });
  }, [isGroupOnly, boundPlanId, streaming]);

  useEffect(() => {
    const handleObjectsCleared = () => {
      setMessages([]);
      setPlanMessages([]);
      setCodeMessages([]);
      const planId = boundPlanIdRef.current;
      if (planId) usePlanChatStore.getState().applyUpdater(planId, []);
    };
    window.addEventListener('space-objects-cleared', handleObjectsCleared);
    return () => window.removeEventListener('space-objects-cleared', handleObjectsCleared);
  }, []);

  const [showGithubPanel, setShowGithubPanel] = useState(false);
  const [repos, setRepos] = useState([]);
  const [showRepos, setShowRepos] = useState(false);
  const [showNewRepoInput, setShowNewRepoInput] = useState(false);
  const [newRepoName, setNewRepoName] = useState('');
  const [showBranchPrompt, setShowBranchPrompt] = useState(false);
  const [branchNameInput, setBranchNameInput] = useState('');
  const [availableBranches, setAvailableBranches] = useState([]);
  const [branchFetching, setBranchFetching] = useState(false);
  const [showProviderModal, setShowProviderModal] = useState(false);
  const [showApiKeyInput, setShowApiKeyInput] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [providerModels, setProviderModels] = useState([]);
  const [modelQuery, setModelQuery] = useState('');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelFetchError, setModelFetchError] = useState(null);
  const [showManualModelInput, setShowManualModelInput] = useState(false);
  const [manualModelInput, setManualModelInput] = useState('');
  const [pendingProviderId, setPendingProviderId] = useState(null);
  const [showModelDropdown, setShowModelDropdown] = useState(false);
  const [authError, setAuthError] = useState(null);
  const [pushNotification, setPushNotification] = useState(null);
  const [associatedCount, setAssociatedCount] = useState(0);
  const [scanProgress, setScanProgress] = useState(null);

  const llmMessages = chatMode === 'plan' ? planMessages : codeMessages;

  // Plan/code modes need an LLM provider API key before the user can send.
  // Group mode is a real-time chat and never locked.
  const llmLocked = chatMode !== 'group' && !windowLlm.apiKey;
  const reasoningEffortSupported = modelSupportsReasoningEffort(windowLlm.selectedModel);

  // The provider cooldown poll lives in the CooldownBadge child — a counting
  // rate limit no longer re-renders this whole window at 1 Hz.

  // Hide the "create a 3D diagram" suggestion once the user has actually
  // asked for a diagram in this plan conversation.
  const planRequestedDiagram = useMemo(
    () => planMessages.some(
      (m) => m.role === 'user' && /diagram/i.test(m.content || '')
    ),
    [planMessages]
  );

  useEffect(() => {
    if (!spaceId || !isOpen || chatMode !== 'group') return;

    setMessages([]);
    setHasMore(false);
    oldestTimestampRef.current = null;
    liveKeysRef.current = new Set();

    const unsubHistory = onSocket('chat:history', (msgs) => {
      const mapped = (msgs || []).map((m) => ({ key: m.id, ...m }));
      liveKeysRef.current = new Set(mapped.map((m) => m.key));
      setMessages(mapped);
      if (mapped.length > 0) {
        oldestTimestampRef.current = mapped[0].timestamp || null;
      }
    });

    const unsubMessage = onSocket('chat:message', (msg) => {
      const wrapped = { ...msg, key: msg.id };
      setMessages((prev) => {
        if (prev.some((m) => m.key === wrapped.key || m.key === msg._tempKey)) return prev;
        const next = [...prev, wrapped];
        if (next.length > 0) {
          oldestTimestampRef.current = next[0].timestamp || null;
        }
        return next;
      });
      liveKeysRef.current.add(msg.id);
    });

    const joinChat = () => emitSocket('chat:join', { spaceId });
    const unsubConnect = onSocket('connect', joinChat);
    joinChat();

    return () => {
      emitSocket('chat:leave', { spaceId });
      unsubHistory();
      unsubMessage();
      unsubConnect();
      setMessages([]);
      liveKeysRef.current = new Set();
    };
  }, [spaceId, isOpen, chatMode]);

  useEffect(() => {
    if (isOpen && isNearBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: streaming ? 'auto' : 'smooth' });
    }
  }, [messages, planMessages, codeMessages, isOpen, streaming]);

  const handleScroll = useCallback(async () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (chatMode === 'group' && el.scrollTop < 60 && hasMore && !loadingMore) {
      setHasMore(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- extra dep is a deliberate cache-invalidation key; not referenced in the body by design
  }, [spaceId, chatMode, hasMore, loadingMore]);

  useEffect(() => {
    // Bound windows persist through the shared plan store instead.
    if (isGroupOnly || boundPlanId) return undefined;
    const timer = setTimeout(() => persistMessages(spaceId, 'plan', planMessages, windowId), 1000);
    return () => clearTimeout(timer);
  }, [spaceId, planMessages, windowId, isGroupOnly, boundPlanId]);

  useEffect(() => {
    if (isGroupOnly) return undefined;
    const timer = setTimeout(() => persistMessages(spaceId, 'code', codeMessages, windowId), 1000);
    return () => clearTimeout(timer);
  }, [spaceId, codeMessages, windowId, isGroupOnly]);

  const handleSend = useCallback(async () => {
    const text = input.trim();
    if (!text || !spaceId) return;
    setSending(true);
    try {
      // Guests attach their local guest id so their own rows come back with
      // a matching user_id (the server stores it for guest sockets); real
      // users are identified server-side from their JWT.
      const payload = { spaceId, text };
      if (!user) payload.guestId = ownPresenceId;
      emitSocket('chat:message', payload);
      setInput('');
      isNearBottomRef.current = true;
      markSignificant();
    } catch (err) {
      console.warn('[chat] Failed to send message:', err.message);
    } finally {
      setSending(false);
    }
  }, [input, spaceId, user, ownPresenceId, markSignificant]);

  // Plan-mode message writes: bound windows commit through the shared
  // per-plan store so every window on the plan sees the same transcript;
  // unbound windows keep their private per-window state. An explicit planId
  // (snapshotted at send start) keeps one send atomic across rebinding.
  const setPlanMessagesShared = useCallback((updater, planId = boundPlanIdRef.current) => {
    if (planId) {
      const next = usePlanChatStore.getState().applyUpdater(planId, updater);
      setPlanMessages(next);
    } else {
      setPlanMessages(updater);
    }
  }, []);

  const handlePlanSend = useCallback(async () => {
    const text = input.trim();
    if (!text || streaming) return;
    const sendPlanId = boundPlanIdRef.current;

    setLlmError(null);
    setInput('');
    isNearBottomRef.current = true;

    // Stable row key: persisted user messages load back without one, which
    // silently falls back to index keys against the stream row's remove/re-append.
    const userMessage = { key: `user-${Date.now()}`, role: 'user', content: text };
    const updatedMessages = [...planMessages, userMessage];
    setPlanMessagesShared((prev) => [...prev, userMessage], sendPlanId);
    markSignificant();

    // Warm the content-store worker (off the main thread) before tools run.
    // Include any cached repo contents so search_code/grep can scan the repo.
    const _csState = useCodeStore.getState();
    const cachedContents = (_csState.repoFileTree && Object.keys(_csState.repoFileContents || {}).length > 0)
      ? _csState.repoFileContents
      : null;
    populateContentStoreWorker(cachedContents, null);

    const sceneObjects = useObjectsStore.getState().objects;
    const zenMessages = await buildZenMessages({
      llmMessages: updatedMessages,
      sceneObjects,
      modelId: windowLlm.selectedModel,
      signal: new AbortController().signal,
    });

    setStreaming(true);
    streamingRef.current = '';
    streamingMsgKeyRef.current = `llm-stream-${Date.now()}`;
    const currentStreamKey = streamingMsgKeyRef.current;

    setPlanMessagesShared((prev) => [
      ...prev.filter(m => m.key !== currentStreamKey),
      { key: currentStreamKey, role: 'assistant', content: 'Starting…', streaming: true },
    ], sendPlanId);

    const abortController = new AbortController();
    abortControllerRef.current = abortController;

    try {
      const githubContext = selectedRepo && selectedBranch ? {
        owner: selectedRepo.owner?.login || selectedRepo.owner,
        repo: selectedRepo.name,
        branch: selectedBranch,
        token: null,
        commitSha: getSpaceCommitSha(spaceId),
        spaceId,
      } : null;

      // Plan tools target the plan bound to this chat window (its + button),
      // falling back to the primary plan when the window has no binding. The
      // provider/model ride along so assignment records and file-change
      // events name the LLM behind the action.
      const planStoreState = usePlanStore.getState();
      const planContext = {
        spaceId,
        windowId,
        chatMode: 'plan',
        planId: planStoreState.getBoundPlanId(windowId),
        providerId: windowLlm.providerId || null,
        model: windowLlm.selectedModel || null,
      };
      if (sendPlanId) {
        planStoreState.logPlanActivity(sendPlanId, 'prompt', text.slice(0, 80), {
          providerId: planContext.providerId || '',
          model: planContext.model || '',
        });
      }

      const planResponse = await sendWithRetrieval({
        messages: zenMessages,
        onClarify: handleClarify,
        signal: abortController.signal,
        llmConfig: { providerId: windowLlm.providerId, apiKey: windowLlm.apiKey, selectedModel: windowLlm.selectedModel, reasoningEffort: windowLlm.reasoningEffort },
        githubContext,
        planContext,
        fileTree: useCodeStore.getState().repoFileTree || [],
        fileSizes: useCodeStore.getState().fileSizes,
        sceneObjects,
        onChunk: (delta, fullText) => {
          streamingRef.current = fullText;
          updateStreamBubble();
        },
        onRetrieval: ({ chunkIds, round }) => {
          console.log(`[ToolRound] Plan tool round ${round}: ${chunkIds.join(', ')}`);
        },
        onToolProgress: ({ tool, index, total, status, detail }) => {
          const currentText = streamingRef.current || '';
          let label;
          if (status === 'complete') {
            label = 'Processing results...';
          } else if (status === 'error') {
            label = `Tool ${tool} failed`;
          } else {
            label = `Executing ${tool} (${index}/${total})${detail ? ` — ${detail}` : ''}...`;
          }
          streamingRef.current = currentText + '\n' + label;
          updateStreamBubble();
        },
      });

      const finalText = planResponse;

      // Plan tasks are managed via plan tools (create_plan, add_task, etc.)
      // which write directly to the plan store. No need to save to text objects.

      const blocks = extractFaerieBlocks(finalText);

      // Keep whatever the user actually saw: prefer the canonical final text,
      // but never end up with an empty bubble (and lost output) when the run
      // finished without returning text — fall back to the streamed content.
      const preservedPlanText = (finalText && finalText.trim())
        ? finalText
        : (streamingRef.current || '');
      setPlanMessagesShared((prev) => {
        const withoutStream = prev.filter(m => m.key !== currentStreamKey);
        if (!preservedPlanText.trim()) return withoutStream;
        return [...withoutStream, {
          key: currentStreamKey,
          role: 'assistant',
          content: preservedPlanText,
          streaming: false,
          diagramCreated: false,
        }];
      }, sendPlanId);

      setStreaming(false);
      streamingRef.current = '';
      abortControllerRef.current = null;

      if (blocks.length > 0) {
        (async () => {
          try {
            let enrichedBlocks = blocks;
            if (selectedRepo && selectedBranch) {
              const repoContext = {
                owner: selectedRepo.owner?.login || selectedRepo.owner,
                repo: selectedRepo.name,
                branch: selectedBranch,
                token: null,
                fileTree: useCodeStore.getState().repoFileTree || [],
                fileContents: useCodeStore.getState().repoFileContents || {},
              };
              enrichedBlocks = await Promise.all(
                blocks.map((block) => enrichPlanMerfolk(block, repoContext)),
              );
            }
            const rendered = await renderMerfolkToScene(enrichedBlocks, spaceId, user);
            if (rendered?.success) {
              setPlanMessagesShared((prev) =>
                prev.map(m =>
                  m.key === currentStreamKey
                    ? { ...m, diagramCreated: true }
                    : m
                )
              , sendPlanId);
              const enrichedMarkdown = enrichedBlocks
                .map((block) => '```faerie\n' + block + '\n```')
                .join('\n\n');

              // Persist the plan-generated diagram with the same guarantees a repo
              // scan has. Without this, plan tasks find no Faerie context and a
              // post-merge rescan has no diagram to update:
              // - hydrate the 2D graph store (graph tools + GRAPH SUMMARY),
              // - index the markdown as `faerie:diagram` (architecture-map skill),
              // - upload to storage + record HEAD so the space record gets
              //   markdownStorageUrl / diagramCommitSha (server rescan + staleness).
              markdownDiagramService
                .hydrateStoreFromMarkdown(enrichedMarkdown)
                .catch((err) => console.warn('[PlanSend] 2D graph hydration failed:', err.message));
              populateContentStoreWorker(null, enrichedMarkdown);

              let storageUrl = null;
              let commitSha = null;
              const owner = selectedRepo?.owner?.login || selectedRepo?.owner;
              const repoName = selectedRepo?.name;
              if (user?.uid && !user.isGuest && owner && repoName) {
                try {
                  storageUrl = (await uploadMarkdownToStorage(
                    enrichedMarkdown,
                    user.uid,
                    spaceId,
                    `${repoName}-diagram.md`,
                  )) || null;
                } catch (persistErr) {
                  console.warn('[PlanSend] Diagram upload failed:', persistErr.message);
                }
                try {
                  commitSha = (await fetchLatestCommitSha(owner, repoName)) || null;
                } catch (persistErr) {
                  console.warn('[PlanSend] HEAD SHA fetch failed:', persistErr.message);
                }
              }

              onDiagramGenerated?.({
                markdown: enrichedMarkdown,
                storageUrl,
                commitSha,
                repo: selectedRepo,
              });
            }
          } catch (tailErr) {
            console.warn('[PlanSend] Diagram post-processing failed:', tailErr.message);
          }
        })();
      }
    } catch (err) {
      if (err.name === 'AbortError') return;
      const msg = err.message || 'Failed to reach LLM. Check your connection.';
      if (isFreeUsageLimit(err)) {
        setLlmError('Free usage limit reached for Opencode Zen. This free tier is shared per-IP across hoverchart, so its daily budget is often exhausted. Switch to a paid provider in the model picker (Anthropic, Google, or Nvidia) for reliable use.');
      } else {
        setLlmError(msg);
      }
      if (/401|auth|invalid api key/i.test(msg)) {
        setAuthError(msg);
      }
      setPlanMessagesShared((prev) => prev.filter(m => m.key !== currentStreamKey), sendPlanId);
    } finally {
      setStreaming(false);
      streamingRef.current = '';
      abortControllerRef.current = null;
    }
  }, [input, streaming, planMessages, spaceId, user, windowId, windowLlm, selectedRepo, selectedBranch, onDiagramGenerated, markSignificant, handleClarify, updateStreamBubble, setPlanMessagesShared]);

  const sendCodeText = useCallback(async (rawText, options = {}) => {
    const text = String(rawText || '').trim();
    if (!text || streaming) {
      return {
        ok: false,
        error: streaming ? 'This chat is already running a task' : 'No request text',
      };
    }

    if (options.switchMode) {
      setChatMode('code');
      persistMode(spaceId, 'code', windowId);
    }

    // "Work through the plan" commands target the plan bound to this window.
    const planStoreState = usePlanStore.getState();
    const planRun = options.planTask
      ? { task: options.planTask, prompt: options.prompt || text }
      : resolvePlanRunRequest(text, planStoreState.getPlanState(planStoreState.getBoundPlanId(windowId)));
    if (planRun?.error) {
      setLlmError(planRun.error);
      return { ok: false, error: planRun.error };
    }
    // Direct code-mode sends (no plan task, no plan-run phrasing) get the same
    // per-turn discipline the plan pipeline sends with every task: incremental
    // single-change turns with scoped reasoning. Without it a compound prompt
    // invites planning the whole implementation in one giant deliberation,
    // which stalls reasoning-heavy models until the budget guard kills the
    // run. Question-shaped prompts stay as-is — they are answers, not work
    // orders.
    const isDirectSend = !options.planTask && !planRun;
    const userRequest = options.prompt
      || planRun?.prompt
      || (isDirectSend && !isQuestionPrompt(text) ? buildDirectCodePrompt(text) : text);

    setLlmError(null);
    if (options.clearInput !== false) setInput('');
    isNearBottomRef.current = true;

    // Stable row key (see the plan-mode send path).
    const userMessage = { key: `user-${Date.now()}`, role: 'user', content: options.userMessageText || text };
    const updatedMessages = [...codeMessages, userMessage];
    setCodeMessages(updatedMessages);
    markSignificant();
    let workflowTicket = options.workflowTicket || null;
    let generatedChanges = [];
    let generatedBlocks = 0;

    const sceneObjects = useObjectsStore.getState().objects;

    setStreaming(true);
    streamingRef.current = '';
    const currentStreamKey = `code-stream-${Date.now()}`;
    streamingMsgKeyRef.current = currentStreamKey;

    setCodeMessages((prev) => [
      ...prev.filter(m => m.key !== currentStreamKey),
      { key: currentStreamKey, role: 'assistant', content: 'Starting…', streaming: true },
    ]);

    if (!workflowTicket) {
      try {
        workflowTicket = await createTicket({
          spaceId,
          userId: user?.uid || user?.sub,
          userName: user?.name || 'Anonymous',
          userPicture: user?.picture || null,
          promptPreview: (planRun?.task?.text || text).slice(0, 120),
          promptFull: userRequest,
          planTaskId: options.planTask?.id || null,
        });
        emitTicketCreated(workflowTicket);
      } catch (ticketErr) {
        console.warn('[CodeSend] Failed to create workflow ticket:', ticketErr.message);
      }
    }

    const abortController = new AbortController();
    abortControllerRef.current = abortController;

    try {
      let repoContext = null;
      // Effective repo selection. A reload can lose the per-space localStorage
      // selection (selectedRepo/selectedBranch) while the IndexedDB caches
      // (repoFileTree/repoFileContents) survive. Without a connection the run
      // served a half-broken tool environment: search_code kept working off
      // the cached corpus while read_file/list_files answered "not found" and
      // no push was possible. When the durable scan session still knows the
      // repo, rebuild the connection from it (same source UIOverlay's resume
      // path uses) so reads and commits work again.
      let effRepo = selectedRepo;
      let effBranch = selectedBranch;
      let repoSource = effRepo && effBranch ? 'connected' : 'none';
      const _cs = useCodeStore.getState();
      if ((!effRepo || !effBranch) && (_cs.repoFileTree?.length ?? 0) > 0) {
        const scanSession = loadScanSession(spaceId);
        if (scanSession?.repoOwner && scanSession?.repoName && isGithubAuthenticated()) {
          effRepo = {
            owner: { login: scanSession.repoOwner },
            name: scanSession.repoName,
            default_branch: scanSession.branch || 'main',
          };
          effBranch = scanSession.branch || 'main';
          repoSource = `rebuilt from scan session (${scanSession.repoOwner}/${scanSession.repoName})`;
          try {
            useCodeStore.getState().setSelectedRepo(effRepo);
            useCodeStore.getState().setSelectedBranch(effBranch);
          } catch { /* persistence best-effort — the run works either way */ }
        }
      }
      if (effRepo && effBranch) {
        // The search corpus lives in the content store (persisted to IndexedDB).
        // If it already holds repo: entries, we don't need to re-fetch the
        // contents from GitHub just to search — reuse the cached tree.
        let storeHasRepoContents = false;
        try {
          await waitForContentStoreHydration();
          const store = getContentStore();
          for (const id of store.entries.keys()) {
            if (id.startsWith('repo:')) { storeHasRepoContents = true; break; }
          }
        } catch { /* treat store as empty */ }
        if (_cs.repoFileTree && (Object.keys(_cs.repoFileContents || {}).length > 0 || storeHasRepoContents)) {
          repoContext = {
            fileTree: _cs.repoFileTree,
            fileContents: _cs.repoFileContents || {},
            fileSizes: _cs.fileSizes || null,
          };
          console.log(`[CodeSend] Using cached repo context: ${repoContext.fileTree.length} files, ${Object.keys(repoContext.fileContents).length} contents${storeHasRepoContents && !_cs.repoFileContents ? ' (corpus from content store)' : ''}`);
          // Warm the content-store worker with the cached contents so
          // search_code/grep are fast and run off the main thread. The fetch
          // path below does the same; without it the worker is empty and the
          // first search pays a full on-demand index inside its timeout race,
          // then falls back to a freezing main-thread scan.
          if (Object.keys(_cs.repoFileContents || {}).length > 0) {
            populateContentStoreWorker(_cs.repoFileContents, null)
              .catch((err) => console.warn('[CodeSend] populateContentStoreWorker failed:', err));
          }
        } else {
          const owner = effRepo.owner?.login || effRepo.owner;
          const repoName = effRepo.name;
          const branchName = effBranch;
          console.log(_cs.repoFileTree
            ? '[CodeSend] Cached tree present but contents empty — refetching repo context from GitHub...'
            : '[CodeSend] Fetching repo context from GitHub...');
          repoContext = await fetchRepoContext(undefined, owner, repoName, branchName);
          if (repoContext.fileTree.length > 0) {
            useCodeStore.getState().setRepoContext(repoContext.fileTree, repoContext.fileContents);
            console.log(`[CodeSend] Fetched: ${repoContext.fileTree.length} files, ${Object.keys(repoContext.fileContents).length} contents`);
            // Rebuild + persist the search corpus (IndexedDB) so search_code has
            // full-text to scan even when no scan has run yet. Fire-and-forget.
            if (Object.keys(repoContext.fileContents).length > 0) {
              populateContentStoreWorker(repoContext.fileContents, null)
                .catch((err) => console.warn('[CodeSend] populateContentStoreWorker failed:', err));
            }
          } else if ((_cs.repoFileTree?.length ?? 0) > 0) {
            // The fetch errored (network/rate-limit). Keep the cached tree
            // instead of clobbering it with an empty one — wiping the cache
            // here used to permanently break the cached-context path.
            console.warn(`[CodeSend] Repo refetch failed (${repoContext.error || 'empty tree'}) — serving the cached tree (${_cs.repoFileTree.length} files) instead`);
            repoContext = {
              fileTree: _cs.repoFileTree,
              fileContents: _cs.repoFileContents || {},
              fileSizes: _cs.fileSizes || null,
            };
          } else {
            console.warn(`[CodeSend] Repo refetch failed (${repoContext.error || 'empty tree'}) — no cached tree to fall back on`);
          }
        }
      } else if ((_cs.repoFileTree?.length ?? 0) > 0) {
        // No repo connection and no scan session to rebuild one from: still
        // serve the cached tree/contents so the system prompt, tool
        // availability and tool results agree (read_file/file_outline/list_files
        // fall back to this same cache in the tool layer). Pushes stay
        // unavailable until a repo is reconnected in the UI.
        repoContext = {
          fileTree: _cs.repoFileTree,
          fileContents: _cs.repoFileContents || {},
          fileSizes: _cs.fileSizes || null,
        };
        repoSource = 'cache-only (no repo connection — commits unavailable)';
        if (Object.keys(_cs.repoFileContents || {}).length > 0) {
          populateContentStoreWorker(_cs.repoFileContents, null)
            .catch((err) => console.warn('[CodeSend] populateContentStoreWorker failed:', err));
        }
      }
      console.log(`[CodeSend] repoContext: ${repoContext ? `${repoContext.fileTree?.length || 0} files` : 'null'}; repo connection: ${repoSource}`);

      console.log('[CodeSend] Building code gen messages...');
      const workflowCtx = buildWorkflowContext(spaceId, user?.uid || user?.sub);
      const codeGenMessages = await buildCodeGenMessages({
        userRequest,
        sceneObjects,
        techStack,
        repoContext,
        corrections: correctionsRef.current,
        workflowContext: workflowCtx,
      });
      const systemLen = codeGenMessages[0]?.content?.length || 0;
      console.log(`[CodeSend] Messages built. System message: ${systemLen} chars`);

      const githubContext = effRepo && effBranch ? {
        owner: effRepo.owner?.login || effRepo.owner,
        repo: effRepo.name,
        branch: effBranch,
        token: null,
        commitSha: getSpaceCommitSha(spaceId),
        spaceId,
      } : null;

      // Plan tools target the plan bound to this chat window (its + button).
      // The provider/model ride along for assignment + file-change records.
      const planContext = {
        spaceId,
        windowId,
        chatMode: 'code',
        planId: usePlanStore.getState().getBoundPlanId(windowId),
        providerId: windowLlm.providerId || null,
        model: windowLlm.selectedModel || null,
      };

      console.log('[CodeSend] Sending to LLM...');
      const codeResponse = await sendWithRetrieval({
        messages: codeGenMessages,
        onClarify: handleClarify,
        signal: abortController.signal,
        llmConfig: { providerId: windowLlm.providerId, apiKey: windowLlm.apiKey, selectedModel: windowLlm.selectedModel, reasoningEffort: windowLlm.reasoningEffort },
        githubContext,
        planContext,
        fileTree: repoContext?.fileTree || [],
        fileSizes: useCodeStore.getState().fileSizes,
        sceneObjects,
        onChunk: (delta, fullText) => {
          streamingRef.current = fullText;
          updateStreamBubble();
        },
        onRetrieval: ({ chunkIds, round }) => {
          console.log(`[ToolRound] Tool execution round ${round}: ${chunkIds.join(', ')}`);
        },
        onToolProgress: ({ tool, index, total, status, detail }) => {
          const currentText = streamingRef.current || '';
          let label;
          if (status === 'complete') {
            label = 'Processing results...';
          } else if (status === 'error') {
            label = `Tool ${tool} failed`;
          } else {
            label = `Executing ${tool} (${index}/${total})${detail ? ` — ${detail}` : ''}...`;
          }
          streamingRef.current = currentText + '\n' + label;
          updateStreamBubble();
        },
      });

      const codeBlocks = extractCodeBlocks(codeResponse);
      const mergedBlocks = codeBlocks;
      const csState = useCodeStore.getState();
      // Full post-edit content per file, recorded by the edit/write harness
      // during this run. Copy at read time - the orchestrator clears the map
      // at the start of the next run.
      const editedSnapshots = new Map(getEditedFileSnapshots());
      // Recording changes must not require a repo connection: the edit/write
      // tools already applied the work against the content store, so dropping
      // it here (the old `effRepo && effBranch` gate) silently discarded a
      // finished run in spaces whose repo selection was lost — the chat showed
      // raw code blocks while the pending-changes panel stayed empty. Baselines
      // come from the repoFileContents cache when GitHub is unreachable, and
      // the push button already reports "GitHub not connected" honestly.
      const repoConnected = !!(effRepo && effBranch);
      console.log(`[CodeSend] Apply pass: ${mergedBlocks.length} block(s); repo connection: ${repoSource}`);
      if (mergedBlocks.length > 0) {
        // The code-gen prompt requires SEARCH/REPLACE markers for existing
        // files. Apply them against the current file content here so the
        // pending-change diff shows the real edit (imports preserved) instead
        // of raw marker text, and so a later push writes the merged file rather
        // than the markers. Applied blocks are marked fullContent so the push
        // service can skip its own SEARCH/REPLACE pass.
        const repoFileTree = repoContext?.fileTree || [];
        const appliedBlocks = [];
        const fetchRepoFile = async (filePath, ref) => {
          if (!effRepo) return null;
          const owner = effRepo.owner?.login || effRepo.owner;
          if (!owner) return null;
          try {
            return await fetchFileContent(owner, effRepo.name, filePath, undefined, ref);
          } catch {
            return null;
          }
        };
        // The harness edits and diffs against the content-store working copy,
        // which F1 re-anchors to the pinned diagram commit. Applying a patch
        // against a stale repoFileContents cache (fetched at an older commit)
        // rejects valid hunks with "SEARCH did not match", so prefer the pinned
        // snapshot here; the cache is only a fallback when that fetch fails.
        const getExistingContent = async (filePath) => {
          const pinnedSha = getSpaceCommitSha(spaceId);
          const pinned = pinnedSha ? await fetchRepoFile(filePath, pinnedSha) : null;
          if (pinned) {
            console.log(`[CodeSend] ${filePath}: apply baseline from pinned ${pinnedSha.slice(0, 7)} (${pinned.length} chars)`);
            return pinned;
          }
          const cached = csState.repoFileContents?.[filePath];
          if (cached) {
            console.log(`[CodeSend] ${filePath}: apply baseline from repoFileContents cache (${cached.length} chars, pinned fetch ${pinnedSha ? 'failed' : 'absent'})`);
            return cached;
          }
          const fetched = await fetchRepoFile(filePath);
          console.log(`[CodeSend] ${filePath}: apply baseline from unpinned fetch (${fetched ? `${fetched.length} chars` : 'not found'})`);
          return fetched;
        };
        const autoDiffToPatch = (existing, proposed, filePath) => {
          const normExisting = existing.replace(/\r\n/g, '\n');
          const normProposed = proposed.replace(/\r\n/g, '\n');
          const hunks = diffToHunks(normExisting, normProposed);
          if (hunks.length === 0) return { noChange: true };
          const existingLines = normExisting.split('\n').length;
          const changedLines = hunks.reduce((sum, h) => sum + h.oldString.split('\n').length, 0);
          const isRewrite = existingLines > 0 && changedLines / existingLines >= 0.8;
          if (isRewrite) return null;
          const markers = buildSearchReplaceBlock(normExisting, normProposed, filePath);
          const applied = markers ? applySearchReplace(existing, markers) : null;
          return applied ? { code: applied } : null;
        };

        const corrections = [];

        for (const block of mergedBlocks) {
          if (!block.filePath || !block.code) {
            appliedBlocks.push(block);
            continue;
          }
          // The edit/write harness persisted the full post-edit content for
          // this file - that content IS the authoritative proposal. Re-applying
          // the model's or the synthesized SEARCH/REPLACE markers against a
          // freshly fetched GitHub snapshot can only reject valid hunks (the
          // snapshot may be a different commit than the one the harness edited
          // against), so trust the harness output and skip marker matching.
          const harnessSnapshot = editedSnapshots.get(block.filePath);
          if (harnessSnapshot) {
            console.log(`[CodeSend] ${block.filePath}: using harness edit snapshot (${harnessSnapshot.length} chars) as proposal`);
            appliedBlocks.push({ ...block, code: harnessSnapshot, fullContent: true });
            continue;
          }
          const existsInContents = !!csState.repoFileContents?.[block.filePath];
          const existsInTree = repoFileTree.includes(block.filePath);
          const isExisting = existsInContents || existsInTree;
          if (isExisting && hasSearchReplaceMarkers(block.code)) {
            const existing = await getExistingContent(block.filePath);
            let applied = existing ? applySearchReplace(existing, block.code) : null;
            if (!applied && existing) {
              // Snapshot-skew retry: the first attempt may have applied against
              // the pinned commit while the cache holds another commit (or vice
              // versa) — e.g. after a merged PR moved HEAD but only one of the
              // two was refreshed. Try the alternative snapshot before keeping
              // the raw block, so a valid patch is not rejected over stale state.
              const pinnedSha = getSpaceCommitSha(spaceId);
              const candidates = [
                await fetchRepoFile(block.filePath),
                pinnedSha ? await fetchRepoFile(block.filePath, pinnedSha) : null,
              ];
              for (const alt of new Set(candidates.filter(Boolean))) {
                if (alt === existing) continue;
                const retried = applySearchReplace(alt, block.code);
                if (retried) {
                  applied = retried;
                  break;
                }
              }
            }
            if (applied) {
              appliedBlocks.push({ ...block, code: applied, fullContent: true });
              continue;
            }
            // applySearchReplace refused the block (whole-file SEARCH side, or a
            // SEARCH block that did not match the current content). When the
            // model dumps the ENTIRE file as the SEARCH side, the REPLACE side IS
            // its intended full file — recover it by diffing against the current
            // content into a minimal patch instead of keeping the marker blob.
            const markerBlocks = parseSearchReplaceBlocks(block.code);
            if (existing && markerBlocks.length === 1) {
              const searchLines = markerBlocks[0].search.replace(/\r\n/g, '\n').split('\n').length;
              const existingLines = existing.replace(/\r\n/g, '\n').split('\n').length;
              const isWholeFileSearch = existingLines > 0 && searchLines / existingLines >= 0.8;
              if (isWholeFileSearch) {
                const patch = autoDiffToPatch(existing, markerBlocks[0].replace, block.filePath);
                if (patch && patch.noChange) continue;
                if (patch && patch.code) {
                  appliedBlocks.push({ ...block, code: patch.code, fullContent: true });
                  continue;
                }
                // Genuine restructure or failed diff — keep raw for review but
                // flag it so the panel warns and push is blocked.
                appliedBlocks.push({ ...block, rawWholeFile: true });
                corrections.push(`Your proposal for ${block.filePath} re-emitted the ENTIRE file as the SEARCH side and was kept for manual review — it cannot be pushed. Use the edit tool (read_file first for the exact oldString) or output a narrow SEARCH/REPLACE hunk covering ONLY the changed lines.`);
                continue;
              }
            }
            console.warn(`[CodeSend] SEARCH/REPLACE did not match existing content for ${block.filePath} — keeping raw block for review`);
            corrections.push(`Your SEARCH/REPLACE for ${block.filePath} did not match the current file content. Re-read the file with read_file and provide hunks that match the exact current text (copy oldString verbatim, line numbers are stripped automatically).`);
          } else if (isExisting) {
            // Full-file block for an existing file: the model ignored the
            // "NEVER output an entire existing file" rule. Diff it against the
            // current content and emit a minimal SEARCH/REPLACE patch instead of
            // a whole-file proposal. Only a genuine restructure (>= 80% of the
            // file changed) or a block that diverges from the current content
            // stays as a whole-file proposal for explicit review.
            const existing = await getExistingContent(block.filePath);
            if (existing) {
              const patch = autoDiffToPatch(existing, block.code, block.filePath);
              if (patch && patch.noChange) continue;
              if (patch && patch.code) {
                appliedBlocks.push({ ...block, code: patch.code, fullContent: true });
                continue;
              }
              console.warn(`[CodeSend] Auto-diff of full-file block did not apply cleanly for ${block.filePath} — keeping raw block for review`);
              corrections.push(`Your full-file block for ${block.filePath} did not apply cleanly — it diverges from the current content and was kept for manual review. Use the edit tool with an exact oldString copied from read_file output, and verify each change applies.`);
            }
          }
          appliedBlocks.push(block);
        }

        correctionsRef.current = corrections;

        const { count } = await associateCodeWithScene(appliedBlocks, spaceId, user);
        setAssociatedCount(count);

        const newChanges = appliedBlocks
          .filter(block => block.filePath && block.code)
          .map(block => {
            const existsInContents = !!csState.repoFileContents?.[block.filePath];
            const existsInTree = repoFileTree.includes(block.filePath);
            const isExisting = existsInContents || existsInTree;
            return {
              filePath: block.filePath,
              original: csState.repoFileContents?.[block.filePath] || null,
              proposed: block.code,
              fullContent: !!block.fullContent,
              isWholeFileProposal: isExisting && !block.fullContent && (block.rawWholeFile || !hasSearchReplaceMarkers(block.code)),
              action: isExisting ? 'modify' : 'create',
              request: text,
            };
          })
          // A file can appear twice (the model echoing a block plus the
          // harness's canonical synthetic patch). Keep the LAST occurrence -
          // the synthetic patch is appended after the model's text - so the
          // PR never receives duplicate paths with diverging content.
          .reduce((changes, change) => {
            const existingIndex = changes.findIndex((c) => c.filePath === change.filePath);
            if (existingIndex !== -1) {
              changes[existingIndex] = change;
              return changes;
            }
            changes.push(change);
            return changes;
          }, []);
        generatedChanges = newChanges;
        generatedBlocks = mergedBlocks.length;

        // Delivery, aligned with the plan pipeline: a direct send on a
        // connected repo with fully-applied proposals delivers through a real
        // branch + commit + PR, exactly like pressing play on a plan task —
        // the ticket lands in to_review with an open PR, Accept commits it
        // and Merge PR merges it. The pending-changes panel is only the
        // fallback (no repo, PR failure, or a plan-task send whose own runner
        // creates the PR) — never a second delivery surface for the same
        // changes, which used to make "committed" a status with nothing
        // behind it.
        const prEligible = isDirectSend
          && repoConnected
          && newChanges.length > 0
          && !newChanges.some((c) => c.isWholeFileProposal || hasSearchReplaceMarkers(c.proposed));
        let prCreated = null;
        if (workflowTicket && prEligible) {
          try {
            const prOwner = effRepo.owner?.login || effRepo.owner;
            const prRepoName = effRepo.name;
            let prBaseBranch = effRepo.default_branch || null;
            if (!prBaseBranch) {
              prBaseBranch = await getDefaultBranch(prOwner, prRepoName).catch(() => null);
            }
            const prFiles = newChanges.map((c) => ({ path: c.filePath, content: c.proposed }));
            const prDiffs = newChanges.map((c) => ({
              filePath: c.filePath,
              original: c.original,
              proposed: c.proposed,
              action: c.action,
            }));
            const pr = await createCodeModePullRequest({
              owner: prOwner,
              repo: prRepoName,
              ticket: workflowTicket,
              files: prFiles,
              diffs: prDiffs,
              defaultBranch: prBaseBranch || 'main',
            });
            if (pr.ok) {
              prCreated = pr;
              workflowTicket = pr.ticket;
              console.log(`[CodeSend] Opened PR #${pr.ticket.githubPrNumber} for ticket ${workflowTicket.id}: ${pr.ticket.githubPrUrl}`);
            } else {
              console.warn(`[CodeSend] PR delivery failed (${pr.error}) — falling back to the pending-changes panel`);
            }
          } catch (prErr) {
            console.warn('[CodeSend] PR delivery failed — falling back to the pending-changes panel:', prErr.message);
          }
        }
        if (!prCreated && !options.skipPendingChanges) {
          csState.addPendingChanges(newChanges);
        }

        // Update workflow ticket with completed status and file diffs.
        // Skipped when a PR was created: createCodeModePullRequest already
        // moved the ticket to to_review with diffs + PR fields.
        if (workflowTicket && !prCreated) {
          try {
            const ticketDiffs = newChanges.map((c) => ({
              filePath: c.filePath,
              original: c.original,
              proposed: c.proposed,
              action: c.action,
            }));
            const updated = await updateTicket(workflowTicket.id, {
              status: 'to_review',
              filesTouched: newChanges.map((c) => c.filePath),
              diffs: ticketDiffs,
            });
            workflowTicket = updated;
            emitTicketUpdated(updated);
          } catch (ticketErr) {
            console.warn('[CodeSend] Failed to update workflow ticket:', ticketErr.message);
          }
        }

        const modifiedCount = newChanges.filter(c => c.action === 'modify').length;
        const createdCount = newChanges.filter(c => c.action === 'create').length;
        let summary;
        if (prCreated) {
          summary = `Generated ${mergedBlocks.length} file(s). ${modifiedCount} modified, ${createdCount} created. Opened PR #${prCreated.ticket.githubPrNumber} — review and merge it in the workflow panel.`;
        } else {
          summary = `Generated ${mergedBlocks.length} file(s). ${modifiedCount} modified, ${createdCount} created. Review in the sidebar panel.`;
          if (!repoConnected) {
            summary += ' No repository is connected — changes were recorded against the cached snapshot. Reconnect the repo in the top bar to push them.';
          }
        }

        // PRESERVE the model's output. The streamed assistant message used to be
        // dropped here and replaced by only the one-line summary, so the user's
        // full response vanished the moment the run finished. Finalise it in
        // place and append the summary as a separate message instead.
        const preservedContent = (codeResponse && codeResponse.trim())
          ? codeResponse
          : (streamingRef.current || '');
        const commitKey = `pending-${Date.now()}`;
        setCodeMessages((prev) => {
          const withoutStream = prev.filter(m => m.key !== currentStreamKey);
          const next = [...withoutStream];
          if (preservedContent.trim()) {
            next.push({
              key: currentStreamKey,
              role: 'assistant',
              content: preservedContent,
              streaming: false,
            });
          }
          next.push({
            key: commitKey,
            role: 'assistant',
            content: summary,
            streaming: false,
          });
          return next;
        });
      } else {
        const hasCode = /```[\s\S]+?```/.test(codeResponse);
        const streamedFallback = streamingRef.current || '';
        let displayContent;
        if (hasCode) {
          displayContent = codeResponse;
        } else if (codeResponse && codeResponse.trim().length > 20) {
          displayContent = codeResponse.trim() + '\n\n_No code blocks were generated. The LLM may need more specific instructions or different files._';
        } else if (streamedFallback.trim()) {
          // Keep what the user already saw rather than replacing it with the
          // generic "no code blocks" notice.
          displayContent = streamedFallback;
        } else {
          displayContent = 'No code blocks were generated. The tools could not locate the needed files, or the LLM did not produce code after reading them. Try:\n- Providing the exact file paths to modify\n- Reducing the scope of the change\n- Checking that the repository is connected and the files exist';
        }
        setCodeMessages((prev) => {
          const withoutStream = prev.filter(m => m.key !== currentStreamKey);
          return [...withoutStream, {
            key: currentStreamKey,
            role: 'assistant',
            content: displayContent,
            streaming: false,
          }];
        });
        // No file changes — mark ticket as committed (nothing to review)
        if (workflowTicket && !options.skipEmptyTicketCommit) {
          try {
            const updated = await updateTicket(workflowTicket.id, { status: 'committed' });
            workflowTicket = updated;
            emitTicketUpdated(updated);
          } catch (ticketErr) {
            console.warn('[CodeSend] Failed to update workflow ticket:', ticketErr.message);
          }
        }
      }

      return {
        ok: true,
        hasCode: generatedBlocks > 0,
        newChanges: generatedChanges,
        ticket: workflowTicket,
      };
    } catch (err) {
      if (err.name === 'AbortError') {
        return { ok: false, aborted: true, ticket: workflowTicket };
      }
      const msg = err.message || 'Failed to reach LLM. Check your connection.';
      if (isFreeUsageLimit(err)) {
        setLlmError('Free usage limit reached for Opencode Zen. This free tier is shared per-IP across hoverchart, so its daily budget is often exhausted. Switch to a paid provider in the model picker (Anthropic, Google, or Nvidia) for reliable use.');
      } else {
        setLlmError(msg);
      }
      if (/401|auth|invalid api key/i.test(msg)) {
        setAuthError(msg);
      }
      setCodeMessages((prev) => prev.filter(m => m.key !== currentStreamKey));
      return { ok: false, error: msg, ticket: workflowTicket };
    } finally {
      setStreaming(false);
      streamingRef.current = '';
      abortControllerRef.current = null;
      // Safety: clear any lingering "LLM is editing this file" highlights even
      // if the run exited early (abort, error) before its own endRun().
      useLlmEditActivityStore.getState().endRun();
    }
  }, [streaming, codeMessages, spaceId, windowId, user, selectedRepo, selectedBranch, techStack, windowLlm, markSignificant, handleClarify, updateStreamBubble]);

  const handleCodeSend = useCallback(async () => {
    if (!input.trim() || streaming) return;
    await sendCodeText(input);
  }, [input, streaming, sendCodeText]);

  sendCodeTextRef.current = sendCodeText;

  useEffect(() => {
    if (!spaceId || isGroupOnly) return undefined;
    const worker = {
      spaceId,
      windowId,
      get configured() {
        const llm = workerLlmRef.current;
        return !!(workerOpenRef.current && llm?.providerId && llm?.apiKey && llm?.selectedModel);
      },
      get providerId() {
        return workerLlmRef.current?.providerId || null;
      },
      get busy() {
        return workerStreamingRef.current;
      },
      get open() {
        return !!workerOpenRef.current;
      },
      get configGaps() {
        const llm = workerLlmRef.current;
        const gaps = [];
        if (!llm?.providerId) gaps.push('provider');
        if (!llm?.apiKey) gaps.push('API key');
        if (!llm?.selectedModel) gaps.push('model');
        return gaps;
      },
      sendTask: (payload) => {
        if (!sendCodeTextRef.current) {
          return Promise.resolve({ ok: false, error: 'Chat is not ready' });
        }
        return sendCodeTextRef.current(payload.prompt, {
          workflowTicket: payload.ticket,
          planTask: payload.task,
          prompt: payload.prompt,
          userMessageText: payload.task?.text,
          skipPendingChanges: true,
          skipEmptyTicketCommit: true,
          switchMode: true,
          clearInput: false,
        });
      },
      stop: () => abortControllerRef.current?.abort(),
    };
    registerPlanWorker(worker);
    return () => unregisterPlanWorker(spaceId, windowId);
  }, [spaceId, windowId, isGroupOnly]);

  const handleKeyDown = useCallback(
    (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (chatMode === 'group') handleSend();
        else if (chatMode === 'plan') handlePlanSend();
        else handleCodeSend();
      }
    },
    [chatMode, handleSend, handlePlanSend, handleCodeSend]
  );

  const handleModeSwitch = useCallback((mode) => {
    if (!availableModes.includes(mode)) return;
    setChatMode(mode);
    persistMode(spaceId, mode, windowId);
    setLlmError(null);
    setAuthError(null);
    setAssociatedCount(0);
    setPushNotification(null);
  }, [spaceId, windowId, availableModes]);

  const handleStop = useCallback(() => {
    // Unblock a pending clarification so the harness's awaited promise settles
    // and the run can unwind cleanly.
    if (clarificationResolverRef.current) {
      const resolve = clarificationResolverRef.current;
      clarificationResolverRef.current = null;
      setClarification(null);
      setClarificationText('');
      resolve('');
    }
    abortControllerRef.current?.abort();
  }, []);

  useEffect(() => {
    const isAuth = isGithubAuthenticated();
    if (isAuth !== githubConnected) {
      useCodeStore.getState().setGithubConnected(isAuth);
    }
    // Authoritative sync with the server-side token record (pushes a stale
    // github_login marker back to false when the token was revoked).
    refreshGithubConnection().catch(() => {});
  }, [githubConnected]);

  useEffect(() => {
    if (!showBranchPrompt) return;
    if (branchStrategy !== 'existing') return;

    const repo = selectedRepo;
    if (!repo) return;
    const owner = repo.owner?.login || repo.owner;
    const repoName = repo.name;

    setBranchFetching(true);
    listBranches(undefined, owner, repoName)
      .then(branches => {
        setAvailableBranches(branches || []);
        if (branches?.length > 0) {
          setBranchNameInput(branches[0].name);
        }
      })
      .catch(() => setAvailableBranches([]))
      .finally(() => setBranchFetching(false));
  }, [showBranchPrompt, branchStrategy, selectedRepo]);

  const handleApiKeySubmit = useCallback(async () => {
    const key = apiKeyInput.trim();
    if (!key || !pendingProviderId) return;
    // NVIDIA keys are nvapi- JWTs; anything else 401s with an opaque
    // "Invalid JWT serialization" error. Catch the bad paste up front.
    if (pendingProviderId === 'nvidia' && !key.startsWith('nvapi-')) {
      setModelFetchError('NVIDIA API keys normally start with "nvapi-". Double-check that you copied the complete key from build.nvidia.com.');
      return;
    }
    setFetchingModels(true);
    setModelFetchError(null);
    try {
      const models = await fetchModels(pendingProviderId, key);
      setWindowProvider(pendingProviderId);
      setWindowApiKey(key);
      setProviderModels(models);
      setModelQuery('');
      setShowApiKeyInput(false);
      setShowProviderModal(false);
      setAuthError(null);
      setLlmError(null);
      if (models.length > 0) {
        setShowModelDropdown(true);
      } else {
        setShowManualModelInput(true);
        setManualModelInput('');
      }
    } catch (err) {
      setModelFetchError(err.message);
    } finally {
      setFetchingModels(false);
    }
  }, [apiKeyInput, pendingProviderId, setWindowProvider, setWindowApiKey]);

  const handleManualModelSubmit = () => {
    const model = manualModelInput.trim();
    if (model) {
      setWindowSelectedModel(model);
    }
    setShowManualModelInput(false);
    setManualModelInput('');
    setProviderModels([]);
    setShowProviderModal(false);
    setShowModelDropdown(false);
  };

  const handleModelSelect = (modelId) => {
    setWindowSelectedModel(modelId);
    setProviderModels([]);
    setShowModelDropdown(false);
  };

  const handleModelButtonClick = useCallback(async () => {
    if (!windowLlm.providerId || !windowLlm.apiKey) {
      setShowProviderModal(true);
      return;
    }
    if (showModelDropdown) {
      setShowModelDropdown(false);
      return;
    }
    setFetchingModels(true);
    setModelFetchError(null);
    try {
      const models = await fetchModels(windowLlm.providerId, windowLlm.apiKey);
      setProviderModels(models);
      setModelQuery('');
      setShowModelDropdown(true);
    } catch (err) {
      setModelFetchError(err.message);
      setPendingProviderId(windowLlm.providerId);
      setApiKeyInput(windowLlm.apiKey || '');
      setShowApiKeyInput(true);
      setShowProviderModal(false);
    } finally {
      setFetchingModels(false);
    }
  }, [windowLlm.providerId, windowLlm.apiKey, showModelDropdown]);

  const handleGithubLogin = () => {
    window.location.href = getGithubOAuthUrl();
  };

  const handleFetchRepos = useCallback(async () => {
    if (!isGithubAuthenticated()) return;
    try {
      const reposData = await fetchRepositories();
      setRepos(reposData);
    } catch { /* ignore */ }
  }, []);

  // Apply a one-shot launch request from the toolbar. The nonce is tracked so
  // closing and manually reopening the window keeps the user's mode.
  useEffect(() => {
    if (isGroupOnly || !isOpen || !launchRequest) return;
    if (handledLaunchRequestRef.current === launchRequest.id) return;
    handledLaunchRequestRef.current = launchRequest.id;

    handleModeSwitch(launchRequest.mode);
    if (launchRequest.showGithub) {
      setShowGithubPanel(true);
      if (isGithubAuthenticated() && !useCodeStore.getState().selectedRepo) {
        setShowRepos(true);
        handleFetchRepos();
      }
    }
    if (launchRequest.prefill) {
      // Pre-configured launch (e.g. SvgPlaneUI's AI button) — seed the input
      // so the request is bound to the plane's SVG file from the first message.
      setInput(launchRequest.prefill);
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [isGroupOnly, isOpen, launchRequest, handleModeSwitch, handleFetchRepos]);

  const applyGithubSelection = (repo) => {
    const cs = useCodeStore.getState();
    cs.setGithubToken(getGithubToken());
    cs.setRepoOwner(repo.owner?.login || repo.owner);
    cs.setRepoName(repo.name);
  };

  const handleSelectRepo = async (repo) => {
    useCodeStore.getState().setSelectedRepo(repo);
    applyGithubSelection(repo);
    setShowRepos(false);
    setShowBranchPrompt(true);
    await scanRepoForDiagram(repo);
  };

  const scanRepoForDiagram = async (repo) => {
    if (!repo || !user || !spaceId || !onCreateObject) return;
    setScanProgress({ stage: 'Starting scan...', progress: 0 });
    let lastProgressTime = 0;
    window._connectionUpdateSkip = true;
    useDiagramStore.getState().clearConnectionsProgress();

    // Durable server-side scan first. The job survives tab minimize/close and
    // the browser reattaches it from the saved session on reopen. Falls back
    // to the in-browser scan below when server scans are unavailable
    // (guest account, 401/429, or no previous scan to diff against).
    if (user?.uid && !user.isGuest) {
      const branch = selectedBranch || repo.default_branch || 'main';
      const repoForJob = { ...repo, default_branch: branch };
      try {
        const job = await startScanJob({ api, spaceId, repo: repoForJob, rescan: false });
        const session = makeSession(job, 'full', repoForJob);
        saveScanSession(spaceId, session);
        setScanProgress({ stage: 'Queued server scan — keeps running if you close this tab', progress: 2 });
        // Cancel any poller this window still has running before starting a
        // new one — two pollers for the same space would double-poll.
        scanPollCancelRef.current?.();
        scanPollCancelRef.current = pollScanJob({
          api,
          session,
          spaceId,
          onProgress: (p) =>
            setScanProgress(
              p.isScanning === false
                ? null
                : { stage: p.stage || `Background scan (${p.status})...`, progress: p.progress || 0 }
            ),
          hydrate: async (doneJob) => {
            const markdown = await hydrateServerResult({
              job: doneJob,
              spaceId,
              storeMarkdown: () => {},
              setLatestMarkdownUrl: () => {},
            });
            await markdownDiagramService.hydrateStoreFromMarkdown(markdown);
            // hydrateStoreFromMarkdown only rebuilds the 2D graph — materialize
            // the 3D objects/connections (and persist them) from the same
            // markdown, otherwise a server scan leaves the canvas empty.
            let sceneCounts = null;
            try {
              sceneCounts = await renderMerfolkMarkdownToScene(markdown, spaceId, user);
            } catch (sceneErr) {
              console.warn('[scan] 3D scene build from server markdown failed:', sceneErr.message);
            }
            // Scan regenerated the diagram: stored line ranges match again.
            useCodeStore.getState().clearEditedCodeFiles();
            setTimeout(() => saveDiagramDigest(spaceId), 0);
            onDiagramGenerated?.({
              markdown,
              storageUrl: doneJob.markdown_storage_url,
              commitSha: doneJob.sha,
              repo,
            });
            setScanProgress(null);
            window._connectionUpdateSkip = false;
            // Prefer the counts from the scene that was actually materialized —
            // the server-side estimate is only a fallback.
            const objectsCreated =
              sceneCounts?.objectsCreated ?? doneJob.objects_created ?? 0;
            const connectionsCreated =
              sceneCounts?.connectionsCreated ?? doneJob.connections_created ?? 0;
            setPushNotification({
              type: 'success',
              message: `Diagram created via server scan: ${objectsCreated} objects, ${connectionsCreated} connections`,
            });
            setTimeout(() => setPushNotification(null), 5000);
          },
          onFailed: (doneJob) => {
            window._connectionUpdateSkip = false;
            setScanProgress(null);
            setPushNotification({
              type: 'error',
              message: doneJob.status === 'cancelled'
                ? 'Scan cancelled'
                : `Server scan failed: ${doneJob.error || 'unknown error'}`,
            });
            setTimeout(() => setPushNotification(null), 5000);
          },
        });
        return;
      } catch (err) {
        if (!isLocalFallbackError(err)) {
          console.warn('[scan] server scan unavailable, falling back to local:', err.message);
        }
      }
    }

    try {
      const result = await scanRepositoryAndGenerateDiagram(
        repo,
        onCreateObject,
        user,
        spaceId,
        uploadMarkdownToStorage,
        markdownDiagramService,
        (progress, stage) => {
          const now = Date.now();
          if (now - lastProgressTime > 300) {
            lastProgressTime = now;
            setScanProgress({ stage, progress });
          }
        }
      );
      if (result.success) {
        setScanProgress(null);
        if (result.contentIndex) useCodeStore.getState().setContentIndex(result.contentIndex);
        if (result.fileSizes) useCodeStore.getState().setFileSizes(result.fileSizes);
        if (result.importGraph) useCodeStore.getState().setImportGraph(result.importGraph);
        if (result.fileIndexByPath) useCodeStore.getState().setFileIndexByPath(result.fileIndexByPath);
        if (result.importIndexByFile) useCodeStore.getState().setImportIndexByFile(result.importIndexByFile);
        // Write the scan's own fetched file bodies into the code store right
        // away and persist them — do NOT wait on the fetchRepoContext
        // enrichment below, so a failed/slow re-fetch can never leave objects
        // with "no code associated" even though the scan already fetched every
        // file. This also lights up the object `</>` buttons immediately.
        if (result.repoFileContents && Object.keys(result.repoFileContents).length > 0) {
          useCodeStore.getState().setRepoFileContents(result.repoFileContents);
          import('../services/context/contentStorePersistence.js')
            .then((m) => m.saveRepoFileContents(spaceId, result.repoFileContents))
            .catch((err) => console.warn('[scan] persist repoFileContents failed:', err.message));
        }
        // Index the repo corpus off the main thread immediately (independent of
        // fetchRepoContext) so ContentStore `repo:` entries land for the code
        // button fallback. populateContentStoreWorker self-catches errors.
        populateContentStoreWorker(result.repoFileContents, result.markdown);
        // Scan regenerated the diagram: stored line ranges match again.
        useCodeStore.getState().clearEditedCodeFiles();
        // Deferred so the scan-complete state can paint before the digest
        // snapshot (graphs + hierarchy + communities) is serialized.
        setTimeout(() => saveDiagramDigest(spaceId), 0);
        onDiagramGenerated?.({
          markdown: result.markdown,
          storageUrl: result.storageUrl,
          commitSha: result.commitSha,
          repo,
        });
        // If the scan pushed the tab close to its heap limit, surface a
        // non-blocking warning instead of silently heading toward an OOM crash.
        const highMemory = window._memoryPressureHigh;
        setPushNotification({
          type: highMemory ? 'warning' : 'success',
          message: highMemory
            ? `Diagram created (${result.objectsCreated} objects, ${result.connectionsCreated} connections) — memory usage is high. Consider a smaller repo or closing other tabs.`
            : `Diagram created: ${result.objectsCreated} objects, ${result.connectionsCreated} connections`,
        });
        setTimeout(() => setPushNotification(null), highMemory ? 10000 : 5000);

        const owner = repo.owner?.login || repo.owner;
        const repoName = repo.name;
        const branch = selectedBranch || repo.default_branch || 'main';
        fetchRepoContext(undefined, owner, repoName, branch)
          .then(ctx => {
            const applyContext = async () => {
              // Prefer the scan's own (more complete) file bodies — matching
              // what populateContentStoreWorker just indexed — so the code
              // viewer and chat context never regress to a partial refetch.
              const scanned = useCodeStore.getState().repoFileContents;
              useCodeStore.getState().setRepoContext(
                ctx.fileTree,
                scanned && Object.keys(scanned).length > 0 ? scanned : ctx.fileContents
              );
              window._connectionUpdateSkip = false;
            };
            const waitForMount = () => {
              const progress = useDiagramStore.getState().renderProgress;
              const connProgress = useDiagramStore.getState().connectionsProgress;
              const objectsDone = !progress || progress.mounted >= progress.total;
              const connectionsDone = !connProgress || connProgress.mounted >= connProgress.total;
              if (objectsDone && connectionsDone) {
                applyContext();
              } else {
                requestIdleCallback(waitForMount);
              }
            };
            if (typeof requestIdleCallback === 'function') {
              requestIdleCallback(waitForMount);
            } else {
              setTimeout(waitForMount, 100);
            }
          })
          .catch(err => console.warn('[scan] fetchRepoContext failed:', err.message, err.stack));
      } else {
        window._connectionUpdateSkip = false;
        setScanProgress(null);
        setPushNotification({ type: 'error', message: 'Failed to create diagram from repo.' });
        setTimeout(() => setPushNotification(null), 5000);
      }
    } catch (err) {
      window._connectionUpdateSkip = false;
      setScanProgress(null);
      setPushNotification({ type: 'error', message: `Scan error: ${err.message}` });
      setTimeout(() => setPushNotification(null), 5000);
    }
  };

  const handleCreateNewRepo = async () => {
    const name = newRepoName.trim();
    if (!name) return;
    if (!isGithubAuthenticated()) return;
    try {
      const res = await githubProxyRequest('/user/repos', {
        method: 'POST',
        body: JSON.stringify({ name, private: false, auto_init: true }),
      });
      if (!res.ok) throw new Error(`Failed to create repo: ${res.status}`);
      const repo = await res.json();
      useCodeStore.getState().setSelectedRepo(repo);
      applyGithubSelection(repo);
      setShowNewRepoInput(false);
      setNewRepoName('');
      setShowBranchPrompt(true);
      setPushNotification({ type: 'success', message: `Created repo ${name}` });
      setTimeout(() => setPushNotification(null), 3000);
    } catch (err) {
      setPushNotification({ type: 'error', message: err.message });
      setTimeout(() => setPushNotification(null), 5000);
    }
  };

  const handleBranchConfirm = async () => {
    const repo = selectedRepo;
    if (!repo) return;
    const owner = repo.owner?.login || repo.owner;
    const repoName = repo.name;
    const strategy = branchStrategy;
    let branch = 'main';

    if (strategy === 'new') {
      const newBranch = branchNameInput.trim();
      if (!newBranch) return;
      try {
        const mainRef = await getBranchRef(undefined, owner, repoName, repo.default_branch || 'main');
        const sha = mainRef.data?.object?.sha;
        if (sha) await createBranchRef(undefined, owner, repoName, newBranch, sha);
        branch = newBranch;
      } catch (err) {
        setPushNotification({ type: 'error', message: `Failed to create branch: ${err.message}` });
        setTimeout(() => setPushNotification(null), 5000);
        return;
      }
    } else if (strategy === 'existing') {
      branch = branchNameInput.trim() || repo.default_branch || 'main';
    } else {
      branch = repo.default_branch || 'main';
    }

    useCodeStore.getState().setSelectedBranch(branch);
    setShowBranchPrompt(false);
    setBranchNameInput('');
    setPushNotification({ type: 'success', message: `Working in ${owner}/${repoName}:${branch}` });
    setTimeout(() => setPushNotification(null), 3000);
  };

  const getInputPlaceholder = () => {
    if (chatMode === 'group') return 'Send a message…';
    if (chatMode === 'plan') return 'Describe architecture or ask a question…';
    return 'Describe what code to generate…';
  };

  const getSendButtonLabel = () => {
    if (chatMode === 'group') return 'Send';
    if (chatMode === 'plan') return 'Send';
    return 'Generate code';
  };

  const modelQueryLower = modelQuery.trim().toLowerCase();
  const filteredModels = modelQueryLower
    ? providerModels.filter((m) =>
        `${m.name || ''} ${m.id || ''}`.toLowerCase().includes(modelQueryLower)
      )
    : providerModels;

  if (!isOpen) return null;

  return (
    <div
      className={`space-chat-window${isExpanded ? ' expanded' : ''}`}
      onClick={(e) => e.stopPropagation()}
      style={isExpanded ? undefined : {
        width: currentLayout.width,
        height: currentLayout.height,
        left: currentLayout.x,
        top: currentLayout.y,
      }}
    >
      <div className="space-chat-header" onMouseDown={handleDragStart}>
        {canSwitchModes ? (
          <div className="space-chat-mode-toggle">
            <div className="space-chat-plan-mode-wrap">
              <button
                className={`space-chat-mode-btn ${chatMode === 'plan' ? 'active' : ''}`}
                onClick={() => handleModeSwitch('plan')}
              >
                Plan
              </button>
              {chatMode === 'plan' && (
                <button
                  type="button"
                  className={`space-chat-plan-caret${planMenuOpen ? ' open' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPlanMenuOpen((v) => !v);
                  }}
                  title="Choose which plan this chat works on"
                  aria-label="Assign a plan to this chat"
                  aria-expanded={planMenuOpen}
                >
                  {'\u25be'}
                </button>
              )}
              {planMenuOpen && (
                <PlanAssignMenu
                  windowId={windowId}
                  boundPlanId={boundPlanId}
                  plans={planOptions}
                  llmIdentity={{ providerId: windowLlm.providerId || '', model: windowLlm.selectedModel || '' }}
                  onClose={() => setPlanMenuOpen(false)}
                />
              )}
            </div>
            {chatMode === 'plan' && onCreatePlan && (
              <button
                className="space-chat-mode-add"
                onClick={onCreatePlan}
                title="New plan window"
              >
                +
              </button>
            )}
            <button
              className={`space-chat-mode-btn ${chatMode === 'code' ? 'active' : ''}`}
              onClick={() => handleModeSwitch('code')}
            >
              Code
            </button>
          </div>
        ) : (
          <span className="space-chat-title">Group chat</span>
        )}
        <div className="space-chat-header-actions">
          {(chatMode === 'plan' || chatMode === 'code') && (
            <span className="space-chat-github-anchor">
              <button
                className="space-chat-github-btn"
                onClick={() => {
                  // Following the onboarding guidance (opening the GitHub
                  // panel) dismisses the coach mark.
                  onGithubCoachDismiss?.();
                  setShowGithubPanel(v => !v);
                }}
                title="GitHub"
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="none"
                  xmlns="http://www.w3.org/2000/svg"
                  style={{ display: 'block' }}
                >
                  <path
                    d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"
                    fill={githubConnected ? '#6cc644' : '#ccc'}
                  />
                </svg>
              </button>
              {githubCoachVisible && (
                <CoachMark
                  placement="bottom-left"
                  text="Click the GitHub icon to connect with GitHub — click again to select or create a new repository"
                  onDismiss={onGithubCoachDismiss}
                />
              )}
            </span>
          )}
          {onAddChat && (
            <button
              className="space-chat-new-window-btn"
              onClick={onAddChat}
              title="New chat window"
            >
              +
            </button>
          )}
          <button
            className="space-chat-expand"
            onClick={() => setIsExpanded(v => !v)}
            title={isExpanded ? 'Collapse' : 'Expand'}
          >
            {isExpanded ? '⤡' : '⤢'}
          </button>
          {onClose && (
            <button
              className="space-chat-close"
              onClick={onClose}
              title="Close chat"
            >
              ✕
            </button>
          )}
        </div>
      </div>

      {!isExpanded && (
        <>
          <div className="space-chat-resize-handle space-chat-resize-left" onMouseDown={(e) => handleResizeStart('left', e)} />
          <div className="space-chat-resize-handle space-chat-resize-right" onMouseDown={(e) => handleResizeStart('right', e)} />
          <div className="space-chat-resize-handle space-chat-resize-bottom" onMouseDown={(e) => handleResizeStart('bottom', e)} />
          <div className="space-chat-resize-handle space-chat-resize-corner" onMouseDown={(e) => handleResizeStart('corner', e)} />
        </>
      )}

      {showBranchPrompt && (
        <div className="space-chat-modal-overlay" onClick={() => {}}>
          <div className="space-chat-modal" onClick={e => e.stopPropagation()}>
            <div className="space-chat-modal-title">Commit Strategy</div>
            <div className="space-chat-modal-body">
              <p>How should code be committed to {selectedRepo?.name}?</p>
              <div className="space-chat-modal-options">
                <label className="space-chat-modal-option">
                  <input
                    type="radio"
                    name="branchStrategy"
                    checked={branchStrategy === 'main'}
                    onChange={() => useCodeStore.getState().setBranchStrategy('main')}
                  />
                  <span>Commit to main/master</span>
                </label>
                <label className="space-chat-modal-option">
                  <input
                    type="radio"
                    name="branchStrategy"
                    checked={branchStrategy === 'new'}
                    onChange={() => useCodeStore.getState().setBranchStrategy('new')}
                  />
                  <span>Create new branch</span>
                </label>
                <label className="space-chat-modal-option">
                  <input
                    type="radio"
                    name="branchStrategy"
                    checked={branchStrategy === 'existing'}
                    onChange={() => useCodeStore.getState().setBranchStrategy('existing')}
                  />
                  <span>Select existing branch</span>
                </label>
              </div>
              {branchStrategy === 'new' && (
                <input
                  className="space-chat-modal-input"
                  type="text"
                  placeholder="New branch name…"
                  value={branchNameInput}
                  onChange={e => setBranchNameInput(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') handleBranchConfirm(); }}
                  autoFocus
                />
              )}
              {branchStrategy === 'existing' && (
                <select
                  className="space-chat-modal-input space-chat-modal-select"
                  value={branchNameInput}
                  onChange={e => setBranchNameInput(e.target.value)}
                  disabled={branchFetching}
                  autoFocus
                >
                  {branchFetching ? (
                    <option value="">Loading branches…</option>
                  ) : availableBranches.length === 0 ? (
                    <option value="">No branches found</option>
                  ) : (
                    availableBranches.map(b => (
                      <option key={b.name} value={b.name}>{b.name}</option>
                    ))
                  )}
                </select>
              )}
              <div className="space-chat-modal-actions">
                <button className="space-chat-modal-btn primary" onClick={handleBranchConfirm}>
                  Confirm
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* GitHub Panel */}
      {showGithubPanel && (chatMode === 'plan' || chatMode === 'code') && (
        <div className="space-chat-github-panel">
          {!githubConnected ? (
            <button className="github-login-button" onClick={handleGithubLogin}>
              Connect to GitHub
            </button>
          ) : (
            <div className="space-chat-github-connected">
              {selectedRepo ? (
                <div className="space-chat-repo-info">
                  <span className="space-chat-repo-name">
                    {selectedRepo.full_name || selectedRepo.name}
                  </span>
                  <span className="space-chat-branch-name">:{selectedBranch}</span>
                  <button
                    className="space-chat-small-btn"
                    onClick={() => setShowBranchPrompt(true)}
                    title="Switch branch"
                  >
                    Switch
                  </button>
                </div>
              ) : (
                <div className="space-chat-repo-select">
                  <button
                    className="space-chat-small-btn"
                    onClick={() => { handleFetchRepos(); setShowRepos(v => !v); }}
                  >
                    {showRepos ? 'Hide repos' : 'Select repo'}
                  </button>
                  <button
                    className="space-chat-small-btn"
                    onClick={() => setShowNewRepoInput(v => !v)}
                  >
                    New repo
                  </button>
                  {showRepos && (
                    <div className="space-chat-repo-list">
                      {repos.map(repo => (
                        <button
                          key={repo.id}
                          className="space-chat-repo-item"
                          onClick={() => handleSelectRepo(repo)}
                        >
                          {repo.name}
                        </button>
                      ))}
                    </div>
                  )}
                  {showNewRepoInput && (
                    <div className="space-chat-new-repo">
                      <input
                        type="text"
                        placeholder="Repository name"
                        value={newRepoName}
                        onChange={e => setNewRepoName(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') handleCreateNewRepo(); }}
                      />
                      <button className="space-chat-small-btn" onClick={handleCreateNewRepo}>
                        Create
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div
        className="space-chat-messages"
        ref={scrollContainerRef}
        onScroll={handleScroll}
      >
        {chatMode === 'group' && (
          <>
            {loadingMore && <div className="space-chat-load-more">Loading…</div>}
            {!loadingMore && !hasMore && messages.length > 0 && (
              <div className="space-chat-load-more">Beginning of chat</div>
            )}
            {messages.length === 0 && !loadingMore && (
              <div className="space-chat-empty">No messages yet. Say hello!</div>
            )}
            {messages.map((msg) => (
              <GroupMessageRow
                key={msg.key}
                msg={msg}
                isOwn={msg.userId === ownPresenceId}
              />
            ))}
          </>
        )}

        {(chatMode === 'plan' || chatMode === 'code') && (
          <>
            {llmMessages.length === 0 && !streaming && (
              <div className="space-chat-empty">
                {chatMode === 'plan' ? (
                  <>
                    {!githubConnected && (
                      <>
                        Click the Github button to login to Github and scan your code repositories.
                        <br /><br />
                      </>
                    )}
                    {!planRequestedDiagram && (
                      <>
                        {!githubConnected ? 'Or ' : ''}Give me requirements for your architecture to create a 3D diagram to your specifications.
                      </>
                    )}
                  </>
                ) : (
                  <>
                    Generate code from your architecture diagram.
                    <br /><br />
                    {techStack ? (
                      <>Tech stack: {techStack}</>
                    ) : (
                      <>Tech stack will be auto-detected from your codebase.</>
                    )}
                  </>
                )}
              </div>
            )}
            {llmError && <div className="space-chat-error">{llmError}</div>}
            {authError && (
              <div className="space-chat-auth-error">
                <span>Invalid API key for {windowLlm.providerId ? PROVIDERS.find(p => p.id === windowLlm.providerId)?.name || windowLlm.providerId : 'provider'}</span>
                <button
                  className="space-chat-auth-error-btn"
                  onClick={() => {
                    setAuthError(null);
                    setLlmError(null);
                    setShowProviderModal(true);
                  }}
                >
                  Configure
                </button>
                <button
                  className="space-chat-auth-error-dismiss"
                  onClick={() => setAuthError(null)}
                >
                  ✕
                </button>
              </div>
            )}
            {streaming && !llmMessages.some(m => m.streaming) && (
              <div className="space-chat-loading">
                <span className="space-chat-spinner" />
                <span>Thinking…</span>
              </div>
            )}
            {pushNotification && (
              <div className={`space-chat-notification ${pushNotification.type}`}>
                {pushNotification.message}
              </div>
            )}
            {scanProgress && (
              <div className="space-chat-notification info">
                <span className="space-chat-spinner" />
                <span>{scanProgress.stage} ({scanProgress.progress}%)</span>
              </div>
            )}
            {associatedCount > 0 && chatMode === 'code' && (
              <div className="space-chat-notification success">
                Associated {associatedCount} file(s) with objects
              </div>
            )}
            {llmMessages.map((msg) => {
              if (msg.role === 'system') {
                return (
                  <div key={msg.key} className={`space-chat-commit ${msg.type === 'commit-error' ? 'error' : ''}`}>
                    {msg.type === 'commit' ? '✓' : '✕'} {msg.content}
                  </div>
                );
              }
              return (
                <LlmMessageRow
                  key={msg.key}
                  msg={msg}
                  streamBubbleRef={streamBubbleRef}
                />
              );
            })}
          </>
        )}
        <div ref={bottomRef} />
      </div>

      {(chatMode === 'plan' || chatMode === 'code') && (
        <div className="space-chat-model-bar">
          <button
            className="space-chat-model-btn"
            onClick={() => setShowProviderModal(true)}
            disabled={streaming}
          >
            {windowLlm.providerId
              ? PROVIDERS.find(p => p.id === windowLlm.providerId)?.name || windowLlm.providerId
              : 'Provider'}
            <span className="space-chat-model-arrow">▼</span>
          </button>
          <button
            className="space-chat-model-btn"
            onClick={handleModelButtonClick}
            disabled={streaming || fetchingModels}
          >
            {fetchingModels
              ? 'Loading…'
              : windowLlm.selectedModel || 'Model'}
            <span className="space-chat-model-arrow">▼</span>
          </button>
          <select
            className="space-chat-model-btn space-chat-reasoning-select"
            value={windowLlm.reasoningEffort || 'low'}
            onChange={e => setWindowReasoningEffort(e.target.value)}
            disabled={streaming}
            title={reasoningEffortSupported
              ? (windowLlm.reasoningEffort === 'low'
                ? 'Reason: low disables GLM thinking for the fastest response'
                : 'Reason: high/max enables GLM thinking, which can add minutes before the first token')
              : 'Reasoning effort applies to GLM 5.3 models'}
          >
            {REASONING_EFFORTS.map(effort => (
              <option key={effort} value={effort}>Reason: {effort}</option>
            ))}
          </select>
          <CooldownBadge
            providerId={windowLlm.providerId || useLlmStore.getState().providerId}
            active={(chatMode === 'plan' || chatMode === 'code') && isOpen}
          />
        </div>
      )}

      {/* Provider Selection Modal */}
      {showProviderModal && !showApiKeyInput && (
        <div className="space-chat-modal-overlay" onClick={() => setShowProviderModal(false)}>
          <div className="space-chat-modal" onClick={e => e.stopPropagation()}>
            <div className="space-chat-modal-title">Select Provider</div>
            <div className="space-chat-provider-list">
              {PROVIDERS.map(p => (
                <button
                  key={p.id}
                  className={`space-chat-provider-option ${windowLlm.providerId === p.id ? 'selected' : ''}`}
                    onClick={() => {
                    setPendingProviderId(p.id);
                    setApiKeyInput(windowLlm.providerId === p.id && windowLlm.apiKey ? windowLlm.apiKey : '');
                    setShowApiKeyInput(true);
                  }}
                >
                  {p.name}
                  {windowLlm.providerId === p.id && windowLlm.apiKey && <span className="space-chat-model-check">✓</span>}
                </button>
              ))}
            </div>
            {windowLlm.providerId === 'opencode-zen' && (
              <div className="space-chat-provider-hint">
                Opencode Zen&rsquo;s free models share a per-IP daily usage cap across hoverchart and can hit limits quickly. A paid provider (Anthropic, Google, or Nvidia) is recommended for reliable use.
              </div>
            )}
            <div className="space-chat-modal-actions">
              <button className="space-chat-modal-btn" onClick={() => setShowProviderModal(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* API Key Input Modal */}
      {showApiKeyInput && (
        <div className="space-chat-modal-overlay" onClick={() => { setShowApiKeyInput(false); setShowProviderModal(false); }}>
          <div className="space-chat-modal" onClick={e => e.stopPropagation()}>
            <div className="space-chat-modal-title">
              {PROVIDERS.find(p => p.id === pendingProviderId)?.name || 'Provider'} API Key
            </div>
            <div className="space-chat-modal-body">
              <input
                className="space-chat-modal-input"
                type="password"
                placeholder={`Enter your ${PROVIDERS.find(p => p.id === pendingProviderId)?.name || ''} API key…`}
                value={apiKeyInput}
                onChange={e => setApiKeyInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') handleApiKeySubmit(); }}
                autoFocus
              />
              {modelFetchError && <div className="space-chat-provider-error">{modelFetchError}</div>}
            </div>
            <div className="space-chat-modal-actions">
              <button className="space-chat-modal-btn" onClick={() => { setShowApiKeyInput(false); setShowProviderModal(false); setModelFetchError(null); }}>Back</button>
              <button className="space-chat-modal-btn primary" onClick={handleApiKeySubmit} disabled={!apiKeyInput.trim() || fetchingModels}>
                {fetchingModels ? 'Loading…' : 'Fetch Models'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Model Selection Modal (loading) */}
      {fetchingModels && !modelFetchError && (
        <div className="space-chat-modal-overlay">
          <div className="space-chat-modal">
            <div className="space-chat-modal-title">Loading models…</div>
          </div>
        </div>
      )}

      {/* Model Selection Dropdown */}
      {showModelDropdown && providerModels.length > 0 && (
        <div className="space-chat-modal-overlay" onClick={() => { setShowModelDropdown(false); setProviderModels([]); }}>
          <div className="space-chat-modal" onClick={e => e.stopPropagation()}>
            <div className="space-chat-modal-title">
              Select Model <span className="space-chat-model-count">({providerModels.length})</span>
            </div>
            <input
              className="space-chat-modal-input space-chat-model-search"
              type="text"
              placeholder="Search models…"
              value={modelQuery}
              onChange={e => setModelQuery(e.target.value)}
              autoFocus
            />
            <div className="space-chat-provider-list">
              {filteredModels.map(m => (
                <button
                  key={m.id}
                  className={`space-chat-provider-option ${windowLlm.selectedModel === m.id ? 'selected' : ''}`}
                  onClick={() => handleModelSelect(m.id)}
                >
                  {m.name}
                  {windowLlm.selectedModel === m.id && <span className="space-chat-model-check">✓</span>}
                </button>
              ))}
              {filteredModels.length === 0 && (
                <div className="space-chat-model-empty">No models match “{modelQuery}”</div>
              )}
            </div>
            {windowLlm.providerId === 'opencode-zen' && /free|-free$|-free\b/i.test(windowLlm.selectedModel || '') && (
              <div className="space-chat-provider-hint">
                Free Zen models share a per-IP daily usage cap across hoverchart and can hit limits quickly. A paid provider (Anthropic, Google, or Nvidia) is recommended for reliable use.
              </div>
            )}
            <div className="space-chat-modal-actions">
              <button className="space-chat-modal-btn" onClick={() => { setShowModelDropdown(false); setProviderModels([]); }}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {showManualModelInput && (
        <div className="space-chat-modal-overlay" onClick={() => setShowManualModelInput(false)}>
          <div className="space-chat-modal" onClick={e => e.stopPropagation()}>
            <div className="space-chat-modal-title">Enter Model Name</div>
            <div className="space-chat-modal-body">
              <p>Could not fetch model list. Type your model name manually:</p>
              <input
                className="space-chat-modal-input"
                type="text"
                placeholder="e.g., gpt-4o, claude-3-opus-20240229"
                value={manualModelInput}
                onChange={e => setManualModelInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') handleManualModelSubmit(); }}
                autoFocus
              />
              <div className="space-chat-modal-actions">
                <button className="space-chat-modal-btn" onClick={() => setShowManualModelInput(false)}>Cancel</button>
                <button className="space-chat-modal-btn primary" onClick={handleManualModelSubmit} disabled={!manualModelInput.trim()}>
                  Confirm
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {clarification && (
        <div
          className="space-chat-clarify"
          style={{
            margin: '0 12px 8px',
            padding: '12px 14px',
            border: '1px solid #3a3a40',
            borderLeft: '3px solid #cc8500',
            borderRadius: '8px',
            background: '#1e1e22',
            color: '#e6e6e6',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
          }}
        >
          <div style={{ fontSize: '13px', fontWeight: 600, color: '#ffb733' }}>
            The assistant needs clarification
          </div>
          <div style={{ fontSize: '13px', lineHeight: 1.45 }}>{clarification.question}</div>
          {clarification.context && (
            <div style={{ fontSize: '11px', color: '#999' }}>{clarification.context}</div>
          )}
          {clarification.options && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
              {clarification.options.map((opt, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => resolveClarification(opt)}
                  style={{
                    padding: '6px 12px',
                    borderRadius: '6px',
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontFamily: 'inherit',
                    border: '1px solid #cc8500',
                    background: 'rgba(204, 133, 0, 0.12)',
                    color: '#ffb733',
                  }}
                >
                  {opt}
                </button>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', gap: '8px' }}>
            <input
              type="text"
              value={clarificationText}
              onChange={(e) => setClarificationText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  resolveClarification(clarificationText);
                }
              }}
              placeholder={clarification.options ? 'Or type your own answer…' : 'Type your answer…'}
              autoFocus
              style={{
                flex: 1,
                padding: '8px 10px',
                borderRadius: '6px',
                border: '1px solid #3a3a40',
                background: '#141417',
                color: '#e6e6e6',
                fontSize: '13px',
                fontFamily: 'inherit',
              }}
            />
            <button
              type="button"
              onClick={() => resolveClarification(clarificationText)}
              style={{
                padding: '8px 16px',
                borderRadius: '6px',
                cursor: 'pointer',
                fontSize: '13px',
                fontWeight: 600,
                fontFamily: 'inherit',
                border: '1px solid #cc8500',
                background: '#cc8500',
                color: '#111',
              }}
            >
              Send
            </button>
          </div>
        </div>
      )}

      <div
        className={`space-chat-input-row${llmLocked ? ' space-chat-input-row--locked' : ''}`}
        onClick={llmLocked ? () => setShowProviderModal(true) : undefined}
        role={llmLocked ? 'button' : undefined}
        aria-disabled={llmLocked || undefined}
        title={llmLocked ? 'Connect to provider' : undefined}
      >
        <textarea
          ref={textareaRef}
          className="space-chat-input"
          rows={1}
          placeholder={llmLocked ? 'connect to provider' : getInputPlaceholder()}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          maxLength={chatMode === 'group' ? 500 : 4000}
          disabled={chatMode !== 'group' && (streaming || llmLocked)}
          tabIndex={llmLocked ? -1 : undefined}
        />
        <button
          className="space-chat-send"
          onClick={
            streaming
              ? handleStop
              : (chatMode === 'group' ? handleSend : chatMode === 'plan' ? handlePlanSend : handleCodeSend)
          }
          disabled={streaming ? false : (llmLocked || !input.trim() || (chatMode === 'group' ? sending : streaming))}
          title={streaming ? 'Stop' : getSendButtonLabel()}
        >
          {streaming ? '◼' : '➤'}
        </button>
      </div>
    </div>
  );
};

SpaceChat.displayName = 'SpaceChat';
export default SpaceChat;
