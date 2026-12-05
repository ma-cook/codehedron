import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import usePlanStore from '../stores/planStore';
import usePlanRunStore from '../stores/planRunStore';
import { startPlanRun, stopPlanRun } from '../services/planRunService';
import PlanTaskRow from './PlanTaskRow';
import { createDragSession } from '../utils/dragSession';
import './PlanModal.css';

const RUN_LABELS = {
  running: 'Working...',
  waiting_for_review: 'Waiting for ticket review',
  waiting_for_push: 'Accepted - waiting for PR merge',
  stopping: 'Stopping...',
};

const ACTIVE_RUN_STATUSES = ['running', 'waiting_for_review', 'waiting_for_push', 'stopping'];

// Window geometry — mirrors the space chat window's move/resize behavior,
// with bounds matching the old fixed .plan-panel position.
const PLAN_MIN_WIDTH = 280;
const PLAN_MIN_HEIGHT = 240;
const PLAN_BOUNDS_LEFT = 8;
const PLAN_BOUNDS_TOP = 64;
const PLAN_BOUNDS_MARGIN = 16;
const PLAN_DEFAULT_LAYOUT = { x: 8, y: 64, width: 380, height: 480 };

const EMPTY_TASKS = [];
const EMPTY_WIN = { ...PLAN_DEFAULT_LAYOUT, zIndex: 1800 };
const EMPTY_WORKERS = [];
const EMPTY_ACTIVITY = [];

// Compact label for an activity row, shared by the chip list rendering.
function describeActivity(entry) {
  switch (entry.kind) {
    case 'assigned': return 'was assigned to this plan';
    case 'prompt': return `asked: "${entry.detail || ''}"`;
    case 'task_claimed': return `started task "${entry.detail || ''}"`;
    case 'task_completed': return `completed task "${entry.detail || ''}"`;
    case 'file_edited': return `edited ${entry.detail || 'a file'}`;
    default: return entry.kind;
  }
}

function shortModelLabel(model) {
  if (!model) return '';
  return model.length > 26 ? `${model.slice(0, 24)}…` : model;
}

function PlanModal({ onEnsureWorkers }) {
  const openPlanWindows = usePlanStore((s) => s.openPlanWindows);
  const closeAllPlanWindows = usePlanStore((s) => s.closeAllPlanWindows);

  // Escape closes every plan window (old single-panel behavior).
  useEffect(() => {
    if (openPlanWindows.length === 0) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') closeAllPlanWindows();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openPlanWindows.length, closeAllPlanWindows]);

  return openPlanWindows.map((planId) => (
    <PlanWindow key={planId} planId={planId} onEnsureWorkers={onEnsureWorkers} />
  ));
}

// Tabs + run status + task list. Memoized so a drag/resize frame (a win-only
// update) re-renders just the small frame element that renders it; the body
// keeps its own subscriptions for the slices it renders (per-plan loading
// gate, plan presence, run status) and bails out while the derived props stay
// referentially stable.
//
// NOTE: declared BEFORE PlanWindow. The built chunk lazily initializes
// modules, and a memoized sibling referenced as a later `const` from a
// hoisted parent function hits a temporal-dead-zone access on first render
// ("Cannot access '<name>' before initialization").
const PlanWindowBody = memo(function PlanWindowBody({
  planId,
  view,
  filteredTasks,
  todoCount,
  activeCount,
  completedCount,
}) {
  const plan = usePlanStore((s) => s.plans[planId] || null);
  // Per-plan gate on the space-wide refresh flag: a global isLoading flip
  // only re-renders windows whose plan actually shows the loading state.
  const isLoading = usePlanStore((s) => s.isLoading && !!s.plans[planId]);
  const run = usePlanRunStore((s) => s.runs[planId]);
  const setPlanView = usePlanStore((s) => s.setPlanView);
  // Cross-user visibility: LLMs assigned to this plan + recent activity.
  const assignments = usePlanStore((s) => s.assignmentsByPlan[planId] || EMPTY_WORKERS);
  const activity = usePlanStore((s) => s.activityByPlan[planId] || EMPTY_ACTIVITY);

  const runActive = run ? ACTIVE_RUN_STATUSES.includes(run.status) : false;
  const runError = run?.error || null;
  const mergeError = run?.mergeError || null;

  return (
    <>
      {(runActive || runError) && (
        <div className={`plan-panel-run-status ${runError ? 'error' : ''}`}>
          {runError || RUN_LABELS[run?.status] || run?.status}
          {!runError && mergeError && (
            <span className="plan-panel-merge-error">{mergeError}</span>
          )}
        </div>
      )}

      {(assignments.length > 0 || activity.length > 0) && (
        <div className="plan-panel-workers">
          {assignments.length > 0 && (
            <div className="plan-panel-worker-chips">
              {assignments.map((a) => (
                <span
                  key={a.id}
                  className="plan-panel-worker-chip"
                  title={`${a.userName}${a.model ? ` · ${a.model}` : ''}`}
                >
                  {a.userName}
                  {a.model ? ` · ${shortModelLabel(a.model)}` : ''}
                </span>
              ))}
            </div>
          )}
          {activity.length > 0 && (
            <details className="plan-panel-activity">
              <summary>Recent activity</summary>
              <ul className="plan-panel-activity-list">
                {activity.slice(0, 15).map((a) => (
                  <li key={a.id}>
                    <span className="plan-panel-activity-who">{a.userName || 'An LLM'}</span>
                    {' '}
                    {describeActivity(a)}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      <div className="plan-panel-tabs">
        <button
          className={`plan-panel-tab ${view === 'todo' ? 'active' : ''}`}
          onClick={() => setPlanView(planId, 'todo')}
        >
          To Do
          <span className="plan-panel-tab-count">{todoCount}</span>
        </button>
        <button
          className={`plan-panel-tab ${view === 'active' ? 'active' : ''}`}
          onClick={() => setPlanView(planId, 'active')}
        >
          Active
          <span className="plan-panel-tab-count">{activeCount}</span>
        </button>
        <button
          className={`plan-panel-tab ${view === 'completed' ? 'active' : ''}`}
          onClick={() => setPlanView(planId, 'completed')}
        >
          Completed
          <span className="plan-panel-tab-count">{completedCount}</span>
        </button>
      </div>

      <div className="plan-panel-body">
        {isLoading && (
          <div className="plan-panel-empty">Loading plan...</div>
        )}
        {!isLoading && !plan && (
          <div className="plan-panel-empty">
            No active plan. The LLM will create one when you send a multi-step request.
          </div>
        )}
        {!isLoading && plan && filteredTasks.length === 0 && (
          <div className="plan-panel-empty">
            {view === 'todo' && 'All tasks completed!'}
            {view === 'active' && 'No task is running or waiting for review.'}
            {view === 'completed' && 'No completed tasks yet.'}
          </div>
        )}
        {filteredTasks.map((task) => (
          <PlanTaskRow key={task.id} task={task} />
        ))}
      </div>
    </>
  );
});

function PlanWindow({ planId, onEnsureWorkers }) {
  const plan = usePlanStore((s) => s.plans[planId] || null);
  const tasks = usePlanStore((s) => s.tasksByPlan[planId] || EMPTY_TASKS);
  const win = usePlanStore((s) => s.planWindows[planId] || EMPTY_WIN);
  const view = usePlanStore((s) => s.viewByPlan[planId] || 'todo');
  const run = usePlanRunStore((s) => s.runs[planId]);

  const setPlanWindowLayout = usePlanStore((s) => s.setPlanWindowLayout);
  const togglePlanWindowExpanded = usePlanStore((s) => s.togglePlanWindowExpanded);
  const closePlanWindow = usePlanStore((s) => s.closePlanWindow);
  const bringPlanWindowToFront = usePlanStore((s) => s.bringPlanWindowToFront);
  const renamePlan = usePlanStore((s) => s.renamePlan);

  const isExpanded = !!win.isExpanded;
  const [dragging, setDragging] = useState(null);
  const [resizing, setResizing] = useState(null);
  const layoutRef = useRef(win);
  layoutRef.current = win;
  // rAF-batched commit pipeline for the active move/resize gesture
  // (dragSession): at most one setPlanWindowLayout per frame, with the final
  // position applied on pointerup.
  const moveSessionRef = useRef(null);
  const resizeSessionRef = useRef(null);

  // Compute the bounded layout for a move gesture step.
  const moveLayout = useCallback((start, e) => {
    const cl = layoutRef.current;
    const dx = e.clientX - start.startX;
    const dy = e.clientY - start.startY;
    const minX = PLAN_BOUNDS_LEFT;
    const minY = PLAN_BOUNDS_TOP;
    const maxX = Math.max(minX, window.innerWidth - PLAN_BOUNDS_MARGIN - cl.width);
    const maxY = Math.max(minY, window.innerHeight - PLAN_BOUNDS_MARGIN - cl.height);
    return {
      x: Math.min(maxX, Math.max(minX, start.startLeft + dx)),
      y: Math.min(maxY, Math.max(minY, start.startTop + dy)),
    };
  }, []);

  // Compute the bounded partial layout for a resize gesture step.
  const resizeLayout = useCallback((start, e) => {
    const cl = layoutRef.current;
    const dx = e.clientX - start.startX;
    const dy = e.clientY - start.startY;
    const next = {};
    const maxW = Math.max(PLAN_MIN_WIDTH, window.innerWidth - PLAN_BOUNDS_MARGIN - cl.x);
    const maxH = Math.max(PLAN_MIN_HEIGHT, window.innerHeight - PLAN_BOUNDS_MARGIN - cl.y);
    if (start.edge === 'right' || start.edge === 'corner') {
      next.width = Math.min(maxW, Math.max(PLAN_MIN_WIDTH, start.startWidth + dx));
    }
    if (start.edge === 'left') {
      const maxNewX = start.startLeft + start.startWidth - PLAN_MIN_WIDTH;
      const newX = Math.min(maxNewX, Math.max(PLAN_BOUNDS_LEFT, start.startLeft + dx));
      next.x = newX;
      next.width = start.startLeft + start.startWidth - newX;
    }
    if (start.edge === 'bottom' || start.edge === 'corner') {
      next.height = Math.min(maxH, Math.max(PLAN_MIN_HEIGHT, start.startHeight + dy));
    }
    return next;
  }, []);

  // ── Drag (header) ─────────────────────────────────────────────────────────

  useEffect(() => {
    if (!dragging) return undefined;
    moveSessionRef.current = createDragSession({
      onMove: (e) => setPlanWindowLayout(planId, moveLayout(dragging, e)),
      onEnd: () => setDragging(null),
    });
    moveSessionRef.current.begin();
    return undefined;
  }, [dragging, planId, setPlanWindowLayout, moveLayout]);

  // ── Resize (edge/corner handles) ──────────────────────────────────────────

  useEffect(() => {
    if (!resizing) return undefined;
    resizeSessionRef.current = createDragSession({
      onMove: (e) => setPlanWindowLayout(planId, resizeLayout(resizing, e)),
      onEnd: () => setResizing(null),
    });
    resizeSessionRef.current.begin();
    return undefined;
  }, [resizing, planId, setPlanWindowLayout, resizeLayout]);

  const handleDragStart = (e) => {
    if (e.target.closest('button') || e.target.closest('input')) return;
    e.preventDefault();
    bringPlanWindowToFront(planId);
    setDragging({
      startX: e.clientX,
      startY: e.clientY,
      startLeft: win.x,
      startTop: win.y,
    });
  };

  const handleResizeStart = (edge, e) => {
    e.preventDefault();
    e.stopPropagation();
    bringPlanWindowToFront(planId);
    setResizing({
      edge,
      startX: e.clientX,
      startY: e.clientY,
      startWidth: layoutRef.current.width,
      startHeight: layoutRef.current.height,
      startLeft: layoutRef.current.x,
    });
  };

  // Window-level pointer routing for the active move/resize gesture. The
  // sessions no-op while inactive, so these listeners live for the window's
  // lifetime: moves commit at most one setPlanWindowLayout per frame,
  // pointerup applies the final position and clears the gesture state, and
  // pointercancel aborts (keeping the last committed layout).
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

  // ── Inline title editing ──────────────────────────────────────────────────

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const titleInputRef = useRef(null);

  useEffect(() => {
    if (!editingTitle) return;
    const input = titleInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [editingTitle]);

  const startTitleEdit = useCallback(() => {
    setTitleDraft(plan?.title || 'Plan');
    setEditingTitle(true);
  }, [plan?.title]);

  const commitTitleEdit = useCallback(() => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (plan && trimmed && trimmed !== plan.title) {
      renamePlan(planId, trimmed);
    }
  }, [titleDraft, plan, planId, renamePlan]);

  const cancelTitleEdit = useCallback(() => setEditingTitle(false), []);

  // ── Run controls ──────────────────────────────────────────────────────────

  const handlePlay = useCallback(() => {
    if (!plan) return;
    // The chat window bound to this plan gets first claim on its tasks.
    const store = usePlanStore.getState();
    let boundWindowId = null;
    for (const [windowId, boundPlanId] of Object.entries(store.windowPlan)) {
      if (boundPlanId === planId) {
        boundWindowId = Number(windowId);
        break;
      }
    }
    startPlanRun({
      spaceId: plan.spaceId,
      planId,
      boundWindowId,
      ensureWorkers: onEnsureWorkers,
    });
  }, [plan, planId, onEnsureWorkers]);

  const handleStop = useCallback(() => {
    stopPlanRun(planId);
  }, [planId]);

  // ── Derived view data ─────────────────────────────────────────────────────

  // Memoized so drag/resize frames (win-only updates) hand PlanWindowBody
  // stable references and skip re-rendering the tabs + task list.
  const { filteredTasks, todoCount, activeCount, completedCount } = useMemo(() => {
    const filtered = tasks.filter((t) => {
      if (view === 'active') {
        return t.status === 'working_on' || t.status === 'to_review';
      }
      return t.status === view;
    });
    let todo = 0;
    let active = 0;
    let completed = 0;
    for (const t of tasks) {
      if (t.status === 'todo') todo += 1;
      else if (t.status === 'working_on' || t.status === 'to_review') active += 1;
      else if (t.status === 'completed') completed += 1;
    }
    return {
      filteredTasks: filtered,
      todoCount: todo,
      activeCount: active,
      completedCount: completed,
    };
  }, [tasks, view]);

  const runActive = run ? ACTIVE_RUN_STATUSES.includes(run.status) : false;
  const canPlay = !!plan && !runActive;

  return (
    <div
      className={`plan-panel${isExpanded ? ' expanded' : ''}`}
      onMouseDown={() => bringPlanWindowToFront(planId)}
      style={isExpanded ? undefined : {
        left: win.x,
        top: win.y,
        width: win.width,
        height: win.height,
        zIndex: win.zIndex || 1800,
      }}
    >
      <div className="plan-panel-header" onMouseDown={handleDragStart}>
        {editingTitle ? (
          <input
            ref={titleInputRef}
            className="plan-panel-title-input"
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={commitTitleEdit}
            onKeyDown={(e) => {
              // Keep the window-level Escape handler from closing the panel
              // while renaming.
              e.stopPropagation();
              if (e.key === 'Enter') commitTitleEdit();
              else if (e.key === 'Escape') cancelTitleEdit();
            }}
            onMouseDown={(e) => e.stopPropagation()}
            maxLength={120}
          />
        ) : (
          <h2
            className="plan-panel-title plan-panel-title-editable"
            onClick={startTitleEdit}
            title="Click to rename"
          >
            {plan?.title || 'Plan'}
          </h2>
        )}
        <span className="plan-panel-count">
          {tasks.length} task{tasks.length !== 1 ? 's' : ''}
        </span>
        <div className="plan-panel-run-actions">
          {runActive ? (
            <button
              className="plan-panel-run-button plan-panel-stop"
              onClick={handleStop}
              disabled={run?.status === 'stopping'}
              title="Stop plan run"
            >
              {run?.status === 'stopping' ? 'Stopping...' : 'Stop'}
            </button>
          ) : (
            <button
              className="plan-panel-run-button plan-panel-play"
              onClick={handlePlay}
              disabled={!canPlay}
              title="Run the next plan task"
            >
              Play
            </button>
          )}
        </div>
        <button
          className="plan-panel-resize"
          onClick={() => togglePlanWindowExpanded(planId)}
          title={isExpanded ? 'Collapse' : 'Expand'}
        >
          {isExpanded ? '\u2921' : '\u2922'}
        </button>
        <button className="plan-panel-close" onClick={() => closePlanWindow(planId)} title="Close">
          {'\u2715'}
        </button>
      </div>

      <PlanWindowBody
        planId={planId}
        view={view}
        filteredTasks={filteredTasks}
        todoCount={todoCount}
        activeCount={activeCount}
        completedCount={completedCount}
      />

      {!isExpanded && (
        <>
          <div className="plan-panel-resize-handle plan-panel-resize-left" onMouseDown={(e) => handleResizeStart('left', e)} />
          <div className="plan-panel-resize-handle plan-panel-resize-right" onMouseDown={(e) => handleResizeStart('right', e)} />
          <div className="plan-panel-resize-handle plan-panel-resize-bottom" onMouseDown={(e) => handleResizeStart('bottom', e)} />
          <div className="plan-panel-resize-handle plan-panel-resize-corner" onMouseDown={(e) => handleResizeStart('corner', e)} />
        </>
      )}
    </div>
  );
}

// Memoized — the only prop (onEnsureWorkers) is a useCallback in the parent,
// so unrelated parent re-renders skip re-mapping the window list.
export default memo(PlanModal);
