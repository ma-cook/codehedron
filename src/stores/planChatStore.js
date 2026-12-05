import { create } from 'zustand';

/**
 * Shared plan-mode conversation history, keyed by planId.
 *
 * Every chat window bound to the same plan reads and writes the same message
 * list here, so all LLMs assigned to a plan share one context: a window that
 * binds to a plan later adopts the transcript the previous LLM produced.
 * Persistence is per-space + per-plan in localStorage, mirroring the
 * per-window keys SpaceChat uses for unbound windows.
 */

const MAX_PERSISTED_MESSAGES = 50;
const PERSIST_DELAY_MS = 1000;

const planChatKey = (spaceId, planId) => `chat:${spaceId}:plan:p${planId}`;

export function readPersistedPlanMessages(spaceId, planId) {
  if (!spaceId || !planId) return [];
  try {
    const raw = localStorage.getItem(planChatKey(spaceId, planId));
    return raw ? JSON.parse(raw) : [];
  } catch { return []; }
}

function persistPlanMessages(spaceId, planId, messages) {
  if (!spaceId || !planId) return;
  try {
    const toSave = (messages || []).slice(-MAX_PERSISTED_MESSAGES);
    localStorage.setItem(planChatKey(spaceId, planId), JSON.stringify(toSave));
  } catch { /* ignore */ }
}

// Module-level timers so the store state itself stays plain data.
const persistTimers = new Map();

function schedulePersist(spaceId, planId) {
  const key = planChatKey(spaceId, planId);
  const existing = persistTimers.get(key);
  if (existing) clearTimeout(existing);
  persistTimers.set(key, setTimeout(() => {
    persistTimers.delete(key);
    const state = usePlanChatStore.getState();
    if (state.spaceId !== spaceId) return;
    persistPlanMessages(spaceId, planId, state.messagesByPlan[planId] || []);
  }, PERSIST_DELAY_MS));
}

const usePlanChatStore = create((set, get) => ({
  spaceId: null,
  messagesByPlan: {}, // planId -> messages[]
  loadedPlans: {},    // planId -> true once hydrated from localStorage

  // Multiple windows call this for the same space — only the first switches.
  initSpace: (spaceId) => {
    if (get().spaceId === spaceId) return;
    // Flush any pending persists for the previous space before dropping it.
    for (const [key, timer] of persistTimers) {
      clearTimeout(timer);
      persistTimers.delete(key);
    }
    const previous = get();
    if (previous.spaceId) {
      for (const [planId, messages] of Object.entries(previous.messagesByPlan)) {
        persistPlanMessages(previous.spaceId, planId, messages);
      }
    }
    set({ spaceId: spaceId || null, messagesByPlan: {}, loadedPlans: {} });
  },

  // Lazy hydrate a plan's transcript. `seedMessages` (the window's legacy
  // per-window history) is copied in when the plan has no stored history yet,
  // so pre-binding conversations survive the switch to shared keys.
  ensureLoaded: (planId, seedMessages = []) => {
    const { spaceId, loadedPlans } = get();
    if (!spaceId || !planId || loadedPlans[planId]) return;
    let messages = readPersistedPlanMessages(spaceId, planId);
    if (messages.length === 0 && seedMessages.length > 0) {
      messages = seedMessages;
      persistPlanMessages(spaceId, planId, messages);
    }
    set((state) => ({
      loadedPlans: { ...state.loadedPlans, [planId]: true },
      messagesByPlan: { ...state.messagesByPlan, [planId]: messages },
    }));
  },

  // Functional updater over the plan's shared list — the write path bound
  // windows use. Returns the committed array so callers can mirror it into
  // their local state.
  applyUpdater: (planId, updater) => {
    const { spaceId } = get();
    if (!spaceId || !planId) return [];
    const current = get().messagesByPlan[planId] || [];
    const next = typeof updater === 'function' ? updater(current) : (updater || []);
    set((state) => ({
      messagesByPlan: { ...state.messagesByPlan, [planId]: next },
    }));
    schedulePersist(spaceId, planId);
    return next;
  },

  // Drop a plan's history entirely (plan deleted) — store entry and the
  // persisted key both go away.
  removePlan: (planId) => {
    const { spaceId } = get();
    if (!planId) return;
    const key = planChatKey(spaceId, planId);
    const timer = persistTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      persistTimers.delete(key);
    }
    if (spaceId) {
      try { localStorage.removeItem(key); } catch { /* ignore */ }
    }
    set((state) => {
      if (!(planId in state.messagesByPlan) && !(planId in state.loadedPlans)) return state;
      const messagesByPlan = { ...state.messagesByPlan };
      const loadedPlans = { ...state.loadedPlans };
      delete messagesByPlan[planId];
      delete loadedPlans[planId];
      return { messagesByPlan, loadedPlans };
    });
  },

  // Synchronous flush of a plan's pending debounced persist (unmount path).
  flushNow: (planId) => {
    const { spaceId } = get();
    if (!spaceId || !planId) return;
    const key = planChatKey(spaceId, planId);
    const timer = persistTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      persistTimers.delete(key);
    }
    persistPlanMessages(spaceId, planId, get().messagesByPlan[planId] || []);
  },
}));

export default usePlanChatStore;
