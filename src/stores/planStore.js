import { create } from 'zustand';
import {
  getAllPlans,
  getPlanById,
  createPlanApi,
  renamePlanApi,
  addTaskApi,
  completeTaskApi,
  uncompleteTaskApi,
  removeTaskApi,
  subscribeToPlan,
  emitPlanTaskCreated,
  emitPlanTaskUpdated,
  emitPlanTaskDeleted,
  emitPlanUpdated,
} from '../services/planApiService';

/**
 * Plan overlay store — tracks LLM-created task plans for the current space.
 * Plans are persisted to the SQL backend and synced across users via socket.io.
 *
 * A space holds MANY plans: each chat window's + button (plan mode) mints one,
 * opens its own plan window, and binds the window's LLM to it. Unbound
 * consumers (top-bar Plan button, legacy tool calls) fall back to the primary
 * plan — the oldest one in creation order.
 *
 * Plan shape:
 * {
 *   id: string,
 *   spaceId: string,
 *   title: string,
 *   createdAt: string,
 * }
 *
 * Task shape:
 * {
 *   id: string,
 *   planId: string,
 *   spaceId: string,
 *   userId: string,
 *   userName: string,
 *   userPicture: string | null,
 *   text: string,
 *   status: 'todo' | 'working_on' | 'to_review' | 'completed',
 *   sortOrder: number,
 *   dependsOn: string[],
 *   claimedBy: string | null,
 *   claimedAt: string | null,
 *   ticketId: string | null,
 *   lastError: string | null,
 *   createdAt: string,
 *   completedAt: string | null,
 * }
 */

// Default plan window geometry mirrors the old fixed .plan-panel CSS
// (top 64px, left 8px, 380px wide) with an explicit height so the window can
// be resized/expanded like a chat window.
const PLAN_WINDOW_DEFAULT = { x: 8, y: 64, width: 380, height: 480, isExpanded: false };

// ── Per-space localStorage persistence ──────────────────────────────────────

const bindingsKey = (spaceId) => `plan:binding:${spaceId}`;
const windowsKey = (spaceId) => `plan:windows:${spaceId}`;

function loadBindings(spaceId) {
  if (!spaceId) return {};
  try {
    const raw = JSON.parse(localStorage.getItem(bindingsKey(spaceId)) || '{}');
    const out = {};
    for (const [key, value] of Object.entries(raw)) {
      out[Number(key)] = value;
    }
    return out;
  } catch { return {}; }
}

function persistBindings(spaceId, windowPlan) {
  if (!spaceId) return;
  try {
    localStorage.setItem(bindingsKey(spaceId), JSON.stringify(windowPlan));
  } catch { /* ignore */ }
}

function loadWindowLayouts(spaceId) {
  if (!spaceId) return {};
  try {
    return JSON.parse(localStorage.getItem(windowsKey(spaceId)) || '{}') || {};
  } catch { return {}; }
}

function persistWindowLayouts(spaceId, planWindows) {
  if (!spaceId) return;
  const out = {};
  for (const [planId, win] of Object.entries(planWindows || {})) {
    if (!win || win.x == null) continue;
    out[planId] = {
      x: win.x,
      y: win.y,
      width: win.width,
      height: win.height,
      isExpanded: !!win.isExpanded,
    };
  }
  try {
    localStorage.setItem(windowsKey(spaceId), JSON.stringify(out));
  } catch { /* ignore */ }
}

// Debounced trailing persist for the drag/resize path — setPlanWindowLayout
// commits once per rAF frame during a gesture, so the (non-critical)
// localStorage write is coalesced into a single write ~300ms after the last
// layout change. One-shot callers (open/expand) keep persisting directly,
// and any later interaction re-persists the full layout anyway.
const LAYOUT_PERSIST_DELAY_MS = 300;
const layoutPersistTimers = new Map();

function scheduleWindowLayoutPersist(spaceId) {
  if (!spaceId) return;
  const existing = layoutPersistTimers.get(spaceId);
  if (existing) clearTimeout(existing);
  layoutPersistTimers.set(spaceId, setTimeout(() => {
    layoutPersistTimers.delete(spaceId);
    // Read fresh state at fire time so synchronous writes that landed in
    // the meantime aren't clobbered; skip if the space has since switched.
    if (usePlanStore.getState().spaceId === spaceId) {
      persistWindowLayouts(spaceId, usePlanStore.getState().planWindows);
    }
  }, LAYOUT_PERSIST_DELAY_MS));
}

function normalizePlan(row) {
  if (!row) return null;
  return {
    id: row.id,
    spaceId: row.space_id || row.spaceId,
    title: row.title,
    createdAt: row.created_at || row.createdAt,
  };
}

function normalizeTask(row) {
  return {
    id: row.id,
    planId: row.plan_id || row.planId,
    spaceId: row.space_id || row.spaceId,
    userId: row.user_id || row.userId,
    userName: row.user_name || row.userName,
    userPicture: row.user_picture ?? row.userPicture,
    text: row.text,
    status: row.status,
    sortOrder: row.sort_order ?? row.sortOrder,
    dependsOn: row.depends_on || row.dependsOn || [],
    claimedBy: row.claimed_by || row.claimedBy || null,
    claimedAt: row.claimed_at || row.claimedAt || null,
    ticketId: row.ticket_id || row.ticketId || null,
    lastError: row.last_error || row.lastError || null,
    createdAt: row.created_at || row.createdAt,
    completedAt: row.completed_at ?? row.completedAt,
  };
}

// Replace the whole multi-plan payload (REST /all or plan:sync).
function applyPlansPayload(set, planRows) {
  const plans = {};
  const tasksByPlan = {};
  const planOrder = [];
  for (const row of planRows || []) {
    const plan = normalizePlan(row);
    if (!plan) continue;
    plans[plan.id] = plan;
    tasksByPlan[plan.id] = (row.tasks || []).map(normalizeTask);
    planOrder.push(plan.id);
  }
  set({ plans, tasksByPlan, planOrder });
}

const usePlanStore = create((set, get) => ({
  plans: {},           // planId -> plan
  tasksByPlan: {},     // planId -> Task[]
  planOrder: [],       // planId[] in creation order (oldest first)
  windowPlan: {},      // chat windowId -> planId binding
  planWindows: {},     // planId -> { x, y, width, height, isExpanded, zIndex }
  openPlanWindows: [], // planId[] in open order
  nextZIndex: 1801,
  viewByPlan: {},      // planId -> 'todo' | 'active' | 'completed'
  spaceId: null,
  isLoading: false,
  _unsub: null,

  initSpace: async (spaceId) => {
    const { _unsub } = get();
    if (_unsub) _unsub();

    if (!spaceId) {
      set({
        plans: {}, tasksByPlan: {}, planOrder: [],
        windowPlan: {}, planWindows: {}, openPlanWindows: [],
        viewByPlan: {}, spaceId: null, isLoading: false, _unsub: null,
      });
      return;
    }

    set({
      spaceId,
      isLoading: true,
      windowPlan: loadBindings(spaceId),
      planWindows: loadWindowLayouts(spaceId),
      openPlanWindows: [],
    });

    try {
      await get().refreshAll();
    } finally {
      set({ isLoading: false });
    }

    // Subscribe to real-time updates
    const unsub = subscribeToPlan(spaceId, {
      onTaskCreated: (task) => {
        const normalized = normalizeTask(task);
        if (!get().tasksByPlan[normalized.planId]) {
          // Task for a plan this client doesn't know yet (created elsewhere) —
          // pull the full multi-plan state.
          get().refreshAll();
          return;
        }
        set((state) => ({
          tasksByPlan: {
            ...state.tasksByPlan,
            [normalized.planId]: [...state.tasksByPlan[normalized.planId], normalized],
          },
        }));
      },
      onTaskUpdated: (task) => {
        const normalized = normalizeTask(task);
        set((state) => {
          const tasks = state.tasksByPlan[normalized.planId];
          if (!tasks) return state;
          return {
            tasksByPlan: {
              ...state.tasksByPlan,
              [normalized.planId]: tasks.map((t) => t.id === normalized.id ? normalized : t),
            },
          };
        });
      },
      onTaskDeleted: (taskId) => {
        set((state) => {
          const tasksByPlan = { ...state.tasksByPlan };
          let changed = false;
          for (const [planId, tasks] of Object.entries(tasksByPlan)) {
            const next = tasks.filter((t) => t.id !== taskId);
            if (next.length !== tasks.length) {
              tasksByPlan[planId] = next;
              changed = true;
            }
          }
          return changed ? { tasksByPlan } : state;
        });
      },
      onPlanUpdated: (plan) => {
        const normalized = normalizePlan(plan);
        if (!normalized) return;
        set((state) => ({
          plans: { ...state.plans, [normalized.id]: normalized },
        }));
      },
      onSync: (data) => {
        if (Array.isArray(data?.plans)) {
          applyPlansPayload(set, data.plans);
        }
      },
    });

    set({ _unsub: unsub });
  },

  refreshAll: async () => {
    const { spaceId } = get();
    if (!spaceId) return null;
    try {
      const planRows = await getAllPlans(spaceId);
      applyPlansPayload(set, planRows);
      return planRows;
    } catch (err) {
      console.warn('[PlanStore] Failed to fetch plans:', err.message);
      return null;
    }
  },

  refreshPlan: async (planId) => {
    const { spaceId } = get();
    if (!spaceId) return null;
    // No id → refresh everything (workflow modal and other legacy callers).
    if (!planId) return get().refreshAll();
    try {
      const planData = await getPlanById(planId);
      if (!planData) return null;
      const plan = normalizePlan(planData);
      set((state) => ({
        plans: { ...state.plans, [plan.id]: plan },
        tasksByPlan: {
          ...state.tasksByPlan,
          [plan.id]: (planData.tasks || []).map(normalizeTask),
        },
        planOrder: state.planOrder.includes(plan.id)
          ? state.planOrder
          : [...state.planOrder, plan.id],
      }));
      return planData;
    } catch (err) {
      console.warn('[PlanStore] Failed to refresh plan:', err.message);
      return null;
    }
  },

  createPlan: async (title) => {
    const { spaceId } = get();
    if (!spaceId) return null;
    try {
      const planData = await createPlanApi(spaceId, title);
      const plan = normalizePlan(planData);
      set((state) => ({
        plans: { ...state.plans, [plan.id]: plan },
        tasksByPlan: { ...state.tasksByPlan, [plan.id]: [] },
        planOrder: [...state.planOrder, plan.id],
      }));
      return plan;
    } catch (err) {
      console.warn('[PlanStore] Failed to create plan:', err.message);
      return null;
    }
  },

  // The + button path: mint a plan, bind it to the chat window it was created
  // from, and open its plan window.
  createPlanForWindow: async (windowId, title) => {
    const plan = await get().createPlan(
      title || `Plan ${get().planOrder.length + 1}`
    );
    if (!plan) return null;
    get().bindPlanToWindow(windowId, plan.id);
    get().openPlanWindow(plan.id);
    return plan;
  },

  bindPlanToWindow: (windowId, planId) => {
    if (windowId == null || !planId) return;
    set((state) => {
      const windowPlan = { ...state.windowPlan, [windowId]: planId };
      persistBindings(state.spaceId, windowPlan);
      return { windowPlan };
    });
  },

  renamePlan: async (planId, title) => {
    const trimmed = (title || '').trim();
    if (!planId || !trimmed) return;
    const { spaceId } = get();
    try {
      const planData = await renamePlanApi(planId, trimmed);
      const plan = normalizePlan(planData);
      set((state) => ({
        plans: { ...state.plans, [plan.id]: plan },
      }));
      emitPlanUpdated(plan, spaceId);
    } catch (err) {
      console.warn('[PlanStore] Failed to rename plan:', err.message);
    }
  },

  addTask: async (planId, text, userId, userName, userPicture) => {
    const plan = get().plans[planId];
    if (!planId || !plan) return null;
    try {
      const taskData = await addTaskApi(plan.id, { text, userId, userName, userPicture });
      const task = normalizeTask(taskData);
      set((state) => ({
        tasksByPlan: {
          ...state.tasksByPlan,
          [plan.id]: [...(state.tasksByPlan[plan.id] || []), task],
        },
      }));
      emitPlanTaskCreated(taskData, plan.id, plan.spaceId);
      return task;
    } catch (err) {
      console.warn('[PlanStore] Failed to add task:', err.message);
      return null;
    }
  },

  findTaskPlanId: (taskId) => {
    for (const [planId, tasks] of Object.entries(get().tasksByPlan)) {
      if (tasks.some((t) => t.id === taskId)) return planId;
    }
    return null;
  },

  completeTask: async (taskId) => {
    const planId = get().findTaskPlanId(taskId);
    const plan = planId ? get().plans[planId] : null;
    if (!plan) return false;
    try {
      const taskData = await completeTaskApi(plan.id, taskId);
      const task = normalizeTask(taskData);
      set((state) => ({
        tasksByPlan: {
          ...state.tasksByPlan,
          [plan.id]: (state.tasksByPlan[plan.id] || []).map((t) => t.id === taskId ? task : t),
        },
      }));
      emitPlanTaskUpdated(taskData, plan.id, plan.spaceId);
      return true;
    } catch (err) {
      console.warn('[PlanStore] Failed to complete task:', err.message);
      return false;
    }
  },

  uncompleteTask: async (taskId) => {
    const planId = get().findTaskPlanId(taskId);
    const plan = planId ? get().plans[planId] : null;
    if (!plan) return false;
    try {
      const taskData = await uncompleteTaskApi(plan.id, taskId);
      const task = normalizeTask(taskData);
      set((state) => ({
        tasksByPlan: {
          ...state.tasksByPlan,
          [plan.id]: (state.tasksByPlan[plan.id] || []).map((t) => t.id === taskId ? task : t),
        },
      }));
      emitPlanTaskUpdated(taskData, plan.id, plan.spaceId);
      return true;
    } catch (err) {
      console.warn('[PlanStore] Failed to uncomplete task:', err.message);
      return false;
    }
  },

  removeTask: async (taskId) => {
    const planId = get().findTaskPlanId(taskId);
    const plan = planId ? get().plans[planId] : null;
    if (!plan) return;
    try {
      await removeTaskApi(plan.id, taskId);
      set((state) => ({
        tasksByPlan: {
          ...state.tasksByPlan,
          [plan.id]: (state.tasksByPlan[plan.id] || []).filter((t) => t.id !== taskId),
        },
      }));
      emitPlanTaskDeleted(taskId, plan.id, plan.spaceId);
    } catch (err) {
      console.warn('[PlanStore] Failed to remove task:', err.message);
    }
  },

  // ── Plan window UI ────────────────────────────────────────────────────────

  openPlanWindow: (planId) => {
    if (!planId) return;
    set((state) => {
      const planWindows = { ...state.planWindows };
      if (!planWindows[planId]) {
        const lastId = state.openPlanWindows[state.openPlanWindows.length - 1];
        const last = lastId ? planWindows[lastId] : null;
        planWindows[planId] = last
          ? { ...last, x: last.x + 24, y: last.y + 24, isExpanded: false }
          : { ...PLAN_WINDOW_DEFAULT };
      }
      const openPlanWindows = state.openPlanWindows.includes(planId)
        ? state.openPlanWindows
        : [...state.openPlanWindows, planId];
      const zIndex = state.nextZIndex + 1;
      planWindows[planId] = { ...planWindows[planId], zIndex };
      persistWindowLayouts(state.spaceId, planWindows);
      return { planWindows, openPlanWindows, nextZIndex: zIndex };
    });
  },

  closePlanWindow: (planId) => {
    set((state) => ({
      openPlanWindows: state.openPlanWindows.filter((id) => id !== planId),
    }));
  },

  // Layout state stays immediate; the localStorage persist is debounced
  // (see scheduleWindowLayoutPersist) so drags don't stringify per frame.
  setPlanWindowLayout: (planId, layout) => {
    if (!planId || !layout) return;
    set((state) => {
      if (!state.planWindows[planId]) return state;
      const planWindows = {
        ...state.planWindows,
        [planId]: { ...state.planWindows[planId], ...layout },
      };
      scheduleWindowLayoutPersist(state.spaceId);
      return { planWindows };
    });
  },

  togglePlanWindowExpanded: (planId) => {
    set((state) => {
      const win = state.planWindows[planId];
      if (!win) return state;
      const planWindows = {
        ...state.planWindows,
        [planId]: { ...win, isExpanded: !win.isExpanded },
      };
      persistWindowLayouts(state.spaceId, planWindows);
      return { planWindows };
    });
  },

  bringPlanWindowToFront: (planId) => {
    set((state) => {
      const win = state.planWindows[planId];
      if (!win || win.zIndex === state.nextZIndex) return state;
      const zIndex = state.nextZIndex + 1;
      return {
        planWindows: { ...state.planWindows, [planId]: { ...win, zIndex } },
        nextZIndex: zIndex,
      };
    });
  },

  setPlanView: (planId, view) => {
    set((state) => ({
      viewByPlan: { ...state.viewByPlan, [planId]: view },
    }));
  },

  // Top-bar Plan button: toggle the primary (oldest) plan window, creating a
  // plan first when the space has none.
  togglePrimaryPlanWindow: () => {
    const { planOrder, openPlanWindows } = get();
    const primaryId = planOrder[0];
    if (!primaryId) {
      get().createPlan().then((plan) => {
        if (plan) get().openPlanWindow(plan.id);
      });
      return;
    }
    if (openPlanWindows.includes(primaryId)) {
      get().closePlanWindow(primaryId);
    } else {
      get().openPlanWindow(primaryId);
    }
  },

  closeAllPlanWindows: () => set({ openPlanWindows: [] }),

  // ── Selectors / helpers ───────────────────────────────────────────────────

  getPrimaryPlanId: () => get().planOrder[0] || null,

  getBoundPlanId: (windowId) => {
    if (windowId == null) return null;
    return get().windowPlan[windowId] || null;
  },

  // Plan state for a given plan id, falling back to the primary plan so
  // legacy unbound consumers keep working.
  getPlanState: (planId) => {
    const { plans, tasksByPlan, planOrder } = get();
    const id = planId || planOrder[0];
    if (!id) return { plan: null, tasks: [] };
    return { plan: plans[id] || null, tasks: tasksByPlan[id] || [] };
  },

  // Called by toolExecutor — synchronous local update for immediate UI
  // feedback. The API call is made by the tool executor; this just updates
  // the store. Tasks route to their own plan by planId.
  _applyTaskUpdate: (row) => {
    if (!row?.id) return;
    const task = normalizeTask(row);
    set((state) => {
      const tasks = state.tasksByPlan[task.planId];
      if (!tasks) return state;
      const next = tasks.some((t) => t.id === task.id)
        ? tasks.map((t) => (t.id === task.id ? task : t))
        : [...tasks, task];
      return { tasksByPlan: { ...state.tasksByPlan, [task.planId]: next } };
    });
  },
}));

export default usePlanStore;
