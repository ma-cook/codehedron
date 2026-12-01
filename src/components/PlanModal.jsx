import { useCallback, useEffect, useRef, useState } from 'react';
import usePlanStore from '../stores/planStore';
import usePlanRunStore from '../stores/planRunStore';
import { startPlanRun, stopPlanRun } from '../services/planRunService';
import PlanTaskRow from './PlanTaskRow';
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

export default function PlanModal({ onEnsureWorkers }) {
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

function PlanWindow({ planId, onEnsureWorkers }) {
  const plan = usePlanStore((s) => s.plans[planId] || null);
  const tasks = usePlanStore((s) => s.tasksByPlan[planId] || EMPTY_TASKS);
  const win = usePlanStore((s) => s.planWindows[planId] || EMPTY_WIN);
  const view = usePlanStore((s) => s.viewByPlan[planId] || 'todo');
  const isLoading = usePlanStore((s) => s.isLoading);
  const run = usePlanRunStore((s) => s.runs[planId]);

  const setPlanView = usePlanStore((s) => s.setPlanView);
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

  // ── Drag (header) ─────────────────────────────────────────────────────────

  useEffect(() => {
    if (!dragging) return undefined;
    const handleMove = (e) => {
      const cl = layoutRef.current;
      const dx = e.clientX - dragging.startX;
      const dy = e.clientY - dragging.startY;
      const minX = PLAN_BOUNDS_LEFT;
      const minY = PLAN_BOUNDS_TOP;
      const maxX = Math.max(minX, window.innerWidth - PLAN_BOUNDS_MARGIN - cl.width);
      const maxY = Math.max(minY, window.innerHeight - PLAN_BOUNDS_MARGIN - cl.height);
      setPlanWindowLayout(planId, {
        x: Math.min(maxX, Math.max(minX, dragging.startLeft + dx)),
        y: Math.min(maxY, Math.max(minY, dragging.startTop + dy)),
      });
    };
    const handleUp = () => setDragging(null);
    document.addEventListener('mousemove', handleMove);
    document.addEventListener('mouseup', handleUp);
    return () => {
      document.removeEventListener('mousemove', handleMove);
      document.removeEventListener('mouseup', handleUp);
    };
  }, [dragging, planId, setPlanWindowLayout]);

  // ── Resize (edge/corner handles) ──────────────────────────────────────────

  useEffect(() => {
    if (!resizing) return undefined;
    const handleMove = (e) => {
      const cl = layoutRef.current;
      const dx = e.clientX - resizing.startX;
      const dy = e.clientY - resizing.startY;
      const next = {};
      const maxW = Math.max(PLAN_MIN_WIDTH, window.innerWidth - PLAN_BOUNDS_MARGIN - cl.x);
      const maxH = Math.max(PLAN_MIN_HEIGHT, window.innerHeight - PLAN_BOUNDS_MARGIN - cl.y);
      if (resizing.edge === 'right' || resizing.edge === 'corner') {
        next.width = Math.min(maxW, Math.max(PLAN_MIN_WIDTH, resizing.startWidth + dx));
      }
      if (resizing.edge === 'left') {
        const maxNewX = resizing.startLeft + resizing.startWidth - PLAN_MIN_WIDTH;
        const newX = Math.min(maxNewX, Math.max(PLAN_BOUNDS_LEFT, resizing.startLeft + dx));
        next.x = newX;
        next.width = resizing.startLeft + resizing.startWidth - newX;
      }
      if (resizing.edge === 'bottom' || resizing.edge === 'corner') {
        next.height = Math.min(maxH, Math.max(PLAN_MIN_HEIGHT, resizing.startHeight + dy));
      }
      setPlanWindowLayout(planId, next);
    };
    const handleUp = () => setResizing(null);
    document.addEventListener('mousemove', handleMove);
    document.addEventListener('mouseup', handleUp);
    return () => {
      document.removeEventListener('mousemove', handleMove);
      document.removeEventListener('mouseup', handleUp);
    };
  }, [resizing, planId, setPlanWindowLayout]);

  const handleDragStart = (e) => {
    if (e.target.closest('button') || e.target.closest('input')) return;
    e.preventDefault();
    bringPlanWindowToFront(planId);
    setDragging({
      startX: e.clientX,
      startY: e.clientY,
      startLeft: layoutRef.current.x,
      startTop: layoutRef.current.y,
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

  const filteredTasks = tasks.filter((t) => {
    if (view === 'active') {
      return t.status === 'working_on' || t.status === 'to_review';
    }
    return t.status === view;
  });
  const todoCount = tasks.filter((t) => t.status === 'todo').length;
  const activeCount = tasks.filter(
    (t) => t.status === 'working_on' || t.status === 'to_review'
  ).length;
  const completedCount = tasks.filter((t) => t.status === 'completed').length;

  const runActive = run ? ACTIVE_RUN_STATUSES.includes(run.status) : false;
  const runError = run?.error || null;
  const mergeError = run?.mergeError || null;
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

      {(runActive || runError) && (
        <div className={`plan-panel-run-status ${runError ? 'error' : ''}`}>
          {runError || RUN_LABELS[run?.status] || run?.status}
          {!runError && mergeError && (
            <span className="plan-panel-merge-error">{mergeError}</span>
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
