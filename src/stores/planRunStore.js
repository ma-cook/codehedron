import { create } from 'zustand';

/**
 * Per-plan run status. Each plan window's Play button starts its own run, so
 * state is keyed by planId. Consumers subscribe with
 * usePlanRunStore((s) => s.runs[planId]) and treat an absent entry as idle.
 */
export const EMPTY_PLAN_RUN = {
  status: 'idle',
  error: null,
  mergeError: null,
  currentTaskId: null,
  currentTicketId: null,
  lastFailedTaskId: null,
  spaceId: null,
};

const usePlanRunStore = create((set, get) => ({
  runs: {},

  _update: (planId, patch) => set((state) => ({
    runs: {
      ...state.runs,
      [planId]: { ...EMPTY_PLAN_RUN, ...(state.runs[planId] || {}), ...patch },
    },
  })),

  start: (planId, spaceId) => get()._update(planId, {
    status: 'running',
    error: null,
    mergeError: null,
    currentTaskId: null,
    currentTicketId: null,
    spaceId,
  }),

  setStatus: (planId, status) => get()._update(planId, { status, mergeError: null }),
  setError: (planId, error) => get()._update(planId, { error, status: error ? 'error' : 'idle', mergeError: null }),
  setCurrentTask: (planId, taskId, ticketId = null) => get()._update(planId, {
    currentTaskId: taskId,
    currentTicketId: ticketId,
  }),
  setLastFailedTaskId: (planId, taskId) => get()._update(planId, { lastFailedTaskId: taskId }),
  setWaitingForReview: (planId, taskId, ticketId) => get()._update(planId, {
    status: 'waiting_for_review',
    mergeError: null,
    currentTaskId: taskId,
    currentTicketId: ticketId,
  }),
  setWaitingForPush: (planId, taskId, ticketId, mergeError = null) => get()._update(planId, {
    status: 'waiting_for_push',
    mergeError: mergeError || null,
    currentTaskId: taskId,
    currentTicketId: ticketId,
  }),
  reset: (planId) => set((state) => {
    if (!(planId in state.runs)) return state;
    const runs = { ...state.runs };
    delete runs[planId];
    return { runs };
  }),
  clearError: (planId) => get()._update(planId, { error: null }),

  getRun: (planId) => get().runs[planId] || { ...EMPTY_PLAN_RUN },
}));

export default usePlanRunStore;
