import { api, onSocket, emitSocket } from '../api-client';

/**
 * Plan API service — CRUD for collaborative task plans + socket.io real-time sync.
 *
 * Backend contract (SQL):
 *   GET    /api/plans?spaceId=X         - get active plan + tasks
 *   GET    /api/plans?spaceId=X&all=1   - get all plans + their tasks
 *   GET    /api/plans/:planId           - get one plan + its tasks
 *   POST   /api/plans                   - create plan (spaces may hold many)
 *   PATCH  /api/plans/:planId           - update plan title
 *   POST   /api/plans/:planId/tasks     - add task
 *   PATCH  /api/plans/:planId/tasks/:id - complete/uncomplete task
 *   DELETE /api/plans/:planId/tasks/:id - remove task
 *
 * Socket events (server → client):
 *   plan:task:created  - new task added
 *   plan:task:updated  - task status changed
 *   plan:task:deleted  - task removed
 *   plan:updated       - plan metadata changed (e.g. renamed title)
 *   plan:sync          - full multi-plan state on connect
 */

// ── API calls ────────────────────────────────────────────────────────

export async function getPlan(spaceId) {
  const plan = await api.get('/api/plans', { params: { spaceId } });
  return plan;
}

// All plans for a space (each chat window's + button can mint one), each with
// its own task list, ordered by creation so plan windows can be numbered.
export async function getAllPlans(spaceId) {
  const data = await api.get('/api/plans', { params: { spaceId, all: 1 } });
  return data?.plans || [];
}

export async function renamePlanApi(planId, title) {
  const plan = await api.patch(`/api/plans/${planId}`, { title });
  return plan;
}

export async function getPlanById(planId) {
  const plan = await api.get(`/api/plans/${planId}`);
  return plan;
}

export async function createPlanApi(spaceId, title) {
  const plan = await api.post('/api/plans', { spaceId, title });
  return plan;
}

export async function addTaskApi(planId, { text, userId, userName, userPicture }) {
  const task = await api.post(`/api/plans/${planId}/tasks`, {
    text,
    userId,
    userName,
    userPicture: userPicture || null,
  });
  return task;
}

export async function completeTaskApi(planId, taskId) {
  const task = await api.patch(`/api/plans/${planId}/tasks/${taskId}`, { status: 'completed' });
  return task;
}

export async function uncompleteTaskApi(planId, taskId) {
  const task = await api.patch(`/api/plans/${planId}/tasks/${taskId}`, { status: 'todo' });
  return task;
}

export async function removeTaskApi(planId, taskId) {
  await api.delete(`/api/plans/${planId}/tasks/${taskId}`);
  return taskId;
}

export async function deletePlanApi(planId) {
  return api.delete(`/api/plans/${planId}`);
}

export async function upsertPlanAssignmentApi(planId, { userId, userName, providerId, model }) {
  return api.post(`/api/plans/${planId}/assignments`, {
    userId: userId || 'anonymous',
    userName: userName || 'Anonymous',
    providerId: providerId || '',
    model: model || '',
  });
}

export async function removePlanAssignmentApi(planId, { userId, providerId, model }) {
  return api.delete(`/api/plans/${planId}/assignments`, {
    body: { userId: userId || 'anonymous', providerId: providerId || '', model: model || '' },
  });
}

export async function addPlanActivityApi(planId, { userId, userName, providerId, model, kind, detail }) {
  return api.post(`/api/plans/${planId}/activity`, {
    userId: userId || '',
    userName: userName || '',
    providerId: providerId || '',
    model: model || '',
    kind,
    detail: detail || null,
  });
}

export async function claimNextTaskApi(planId, { retryTaskId } = {}) {
  return api.post(`/api/plans/${planId}/claim-next`, { retryTaskId: retryTaskId || null });
}

export async function heartbeatTaskApi(planId, taskId, claimToken) {
  return api.post(`/api/plans/${planId}/tasks/${taskId}/heartbeat`, { claimToken });
}

export async function finishTaskApi(planId, taskId, { claimToken, ticketId }) {
  return api.post(`/api/plans/${planId}/tasks/${taskId}/finish`, { claimToken, ticketId });
}

export async function releaseTaskApi(planId, taskId, { claimToken, error }) {
  return api.post(`/api/plans/${planId}/tasks/${taskId}/release`, { claimToken, error });
}

export async function setTaskErrorApi(planId, taskId, lastError) {
  return api.patch(`/api/plans/${planId}/tasks/${taskId}`, { lastError });
}

// ── Socket subscription ───────────────────────────────────────────────

export function subscribeToPlan(spaceId, callbacks) {
  const {
    onTaskCreated, onTaskUpdated, onTaskDeleted, onPlanUpdated, onSync,
    onAssignment, onAssignmentRemoved, onActivity, onPlanDeleted,
  } = callbacks;

  const unsubs = [
    onSocket('plan:task:created', (data) => {
      if (data?.spaceId === spaceId) onTaskCreated?.(data.task);
    }),
    onSocket('plan:task:updated', (data) => {
      if (data?.spaceId === spaceId) onTaskUpdated?.(data.task);
    }),
    onSocket('plan:task:deleted', (data) => {
      if (data?.spaceId === spaceId) onTaskDeleted?.(data.taskId);
    }),
    onSocket('plan:updated', (data) => {
      if (data?.spaceId === spaceId) onPlanUpdated?.(data.plan);
    }),
    onSocket('plan:assignment', (data) => {
      if (data?.spaceId === spaceId) onAssignment?.(data.assignment);
    }),
    onSocket('plan:assignment:removed', (data) => {
      if (data?.spaceId === spaceId) onAssignmentRemoved?.(data);
    }),
    onSocket('plan:activity', (data) => {
      if (data?.spaceId === spaceId) onActivity?.(data.activity);
    }),
    onSocket('plan:deleted', (data) => {
      if (data?.spaceId === spaceId) onPlanDeleted?.(data.planId);
    }),
    onSocket('plan:sync', (data) => {
      onSync?.(data);
    }),
  ];

  return () => unsubs.forEach((fn) => fn?.());
}

// ── Emit helpers (client → server) ────────────────────────────────────

export function emitPlanTaskCreated(task, planId, spaceId) {
  emitSocket('plan:task:created', { task, planId, spaceId });
}

export function emitPlanTaskUpdated(task, planId, spaceId) {
  emitSocket('plan:task:updated', { task, planId, spaceId });
}

export function emitPlanTaskDeleted(taskId, planId, spaceId) {
  emitSocket('plan:task:deleted', { taskId, planId, spaceId });
}

export function emitPlanUpdated(plan, spaceId) {
  emitSocket('plan:updated', { plan, spaceId });
}

export function emitPlanAssignment(assignment, spaceId) {
  emitSocket('plan:assignment', { assignment, spaceId });
}

export function emitPlanAssignmentRemoved(planId, identity, spaceId) {
  emitSocket('plan:assignment:removed', { planId, ...identity, spaceId });
}

export function emitPlanActivity(activity, spaceId) {
  emitSocket('plan:activity', { activity, spaceId });
}

export function emitPlanDeleted(planId, spaceId) {
  emitSocket('plan:deleted', { planId, spaceId });
}

export function emitPlanSync(spaceId) {
  emitSocket('plan:sync', { spaceId });
}
