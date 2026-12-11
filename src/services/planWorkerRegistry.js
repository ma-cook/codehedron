import { getProviderCooldownRemainingMs } from './zenService';

const workers = new Map();
const busyWorkers = new Set();

const workerKey = (spaceId, windowId) => `${spaceId}:${windowId}`;

export function registerPlanWorker(worker) {
  if (!worker?.spaceId || worker.windowId == null) return;
  workers.set(workerKey(worker.spaceId, worker.windowId), worker);
}

export function unregisterPlanWorker(spaceId, windowId) {
  if (!spaceId || windowId == null) return;
  workers.delete(workerKey(spaceId, windowId));
  busyWorkers.delete(workerKey(spaceId, windowId));
}

export function getPlanWorkers(spaceId) {
  if (!spaceId) return [];
  return [...workers.values()].filter((worker) => worker.spaceId === spaceId);
}

export function getPlanWorker(spaceId, windowId) {
  if (!spaceId || windowId == null) return null;
  return workers.get(workerKey(spaceId, windowId)) || null;
}

export function isPlanWorkerBusy(spaceId, windowId) {
  return busyWorkers.has(workerKey(spaceId, windowId));
}

// A rate-limited worker can't take work right now even though it reports
// idle — skip it so the next chat window's LLM can take over.
function isWorkerCoolingDown(worker) {
  try {
    return getProviderCooldownRemainingMs(worker.providerId) > 0;
  } catch {
    return false;
  }
}

function isWorkerEligible(spaceId, worker) {
  return (
    worker.configured &&
    !worker.busy &&
    !isPlanWorkerBusy(spaceId, worker.windowId) &&
    !isWorkerCoolingDown(worker)
  );
}

export function getAvailablePlanWorker(spaceId) {
  return getPlanWorkers(spaceId).find(
    (worker) => isWorkerEligible(spaceId, worker)
  ) || null;
}

// Pick the worker for a plan run: the chat window bound to the plan gets
// first claim, then any other idle configured window takes over (e.g. when
// the bound LLM is busy or hit a provider rate limit).
export function getPlanRunWorker(spaceId, boundWindowId) {
  const ordered = [...getPlanWorkers(spaceId)].sort((a, b) => {
    const aBound = a.windowId === boundWindowId ? 0 : 1;
    const bBound = b.windowId === boundWindowId ? 0 : 1;
    if (aBound !== bBound) return aBound - bBound;
    return a.windowId - b.windowId;
  });
  return ordered.find((worker) => isWorkerEligible(spaceId, worker)) || null;
}

function describeWorkerIneligibility(spaceId, worker) {
  if (worker.busy || isPlanWorkerBusy(spaceId, worker.windowId)) return 'busy';
  if (!worker.open) return 'window closed';
  const gaps = worker.configGaps || [];
  if (gaps.length > 0) return `missing ${gaps.join(' and ')}`;
  if (isWorkerCoolingDown(worker)) return 'provider cooldown';
  return 'unavailable';
}

export function getPlanWorkerStatuses(spaceId) {
  return getPlanWorkers(spaceId).map((worker) => {
    const eligible = isWorkerEligible(spaceId, worker);
    return {
      windowId: worker.windowId,
      providerId: worker.providerId || null,
      eligible,
      reason: eligible ? null : describeWorkerIneligibility(spaceId, worker),
      cooldownMs: getProviderCooldownRemainingMs(worker.providerId),
    };
  });
}

export async function waitForPlanRunWorker(
  spaceId,
  boundWindowId,
  { timeoutMs = 8000, intervalMs = 150 } = {}
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const worker = getPlanRunWorker(spaceId, boundWindowId);
    if (worker) return worker;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

export function hasConfiguredPlanWorker(spaceId) {
  return getPlanWorkers(spaceId).some((worker) => worker.configured);
}

export async function waitForConfiguredPlanWorker(
  spaceId,
  { timeoutMs = 8000, intervalMs = 150 } = {}
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const worker = getAvailablePlanWorker(spaceId);
    if (worker) return worker;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

export async function dispatchPlanTask(worker, payload) {
  if (!worker) throw new Error('No plan worker is available');
  const key = workerKey(worker.spaceId, worker.windowId);
  if (!worker.configured) throw new Error('The selected chat window is not configured');
  if (worker.busy || busyWorkers.has(key)) throw new Error('The selected chat window is busy');

  busyWorkers.add(key);
  try {
    return await worker.sendTask(payload);
  } finally {
    busyWorkers.delete(key);
  }
}

export function stopPlanWorker(worker) {
  if (!worker) return;
  worker.stop?.();
}

export function stopPlanWorkers(spaceId) {
  for (const worker of getPlanWorkers(spaceId)) {
    if (!isPlanWorkerBusy(spaceId, worker.windowId)) continue;
    worker.stop?.();
  }
}
