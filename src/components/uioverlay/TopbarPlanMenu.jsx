import { useEffect, useRef, useState } from 'react';
import usePlanStore from '../../stores/planStore';
import { confirmDialog } from '../../stores/dialogStore';
import { deletePlan } from '../../services/planRunService';

/**
 * Top-bar Plan button. With zero or one plan it keeps the legacy behavior
 * (toggle the primary plan window, creating the first plan when none
 * exists). With more than one plan it opens a dropdown: each row opens that
 * plan's window, an x button deletes the plan (with confirmation), and a
 * "+ New plan" row keeps creation reachable from the top bar.
 */
function TopbarPlanMenu() {
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef(null);

  const planOrder = usePlanStore((s) => s.planOrder);
  const plans = usePlanStore((s) => s.plans);
  const tasksByPlan = usePlanStore((s) => s.tasksByPlan);
  const assignmentsByPlan = usePlanStore((s) => s.assignmentsByPlan);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  const handleMainClick = () => {
    if (planOrder.length > 1) {
      setMenuOpen((v) => !v);
    } else {
      usePlanStore.getState().togglePrimaryPlanWindow();
    }
  };

  const handleOpenPlan = (planId) => {
    usePlanStore.getState().openPlanWindow(planId);
    setMenuOpen(false);
  };

  const handleNewPlan = async () => {
    setMenuOpen(false);
    const store = usePlanStore.getState();
    const plan = await store.createPlan(`Plan ${store.planOrder.length + 1}`);
    if (plan) store.openPlanWindow(plan.id);
  };

  const handleDeletePlan = async (plan) => {
    const confirmed = await confirmDialog({
      title: `Delete plan "${plan.title}"?`,
      message: 'This stops any active run and permanently deletes the plan, its tasks, and its shared chat history. Linked workflow tickets are rejected and their pull requests closed.',
      confirmLabel: 'Delete plan',
      tone: 'danger',
    });
    if (!confirmed) return;
    const ok = await deletePlan(plan.id);
    if (!ok) setMenuOpen(false);
  };

  return (
    <div className="top-bar-plan-wrap" ref={wrapRef}>
      <button
        type="button"
        className="top-bar-btn plan-btn"
        onClick={handleMainClick}
        title={planOrder.length > 1
          ? 'Plan — choose a plan or create a new one'
          : 'Plan - View LLM task plan'}
        aria-label="Open plan"
        aria-expanded={menuOpen}
      >
        ☑
      </button>
      {menuOpen && (
        <div className="top-bar-dropdown top-bar-plan-dropdown">
          {planOrder.map((planId) => {
            const plan = plans[planId];
            if (!plan) return null;
            const taskCount = (tasksByPlan[planId] || []).length;
            const workerCount = (assignmentsByPlan[planId] || []).length;
            return (
              <div key={planId} className="top-bar-plan-row">
                <button
                  type="button"
                  className="avatar-dropdown-item top-bar-plan-row-main"
                  onClick={() => handleOpenPlan(planId)}
                  title={`Open "${plan.title}"`}
                >
                  <span className="top-bar-plan-row-title">{plan.title}</span>
                  <span className="top-bar-plan-row-meta">
                    {taskCount} task{taskCount !== 1 ? 's' : ''}
                    {workerCount > 0 ? ` · ${workerCount} LLM${workerCount !== 1 ? 's' : ''}` : ''}
                  </span>
                </button>
                <button
                  type="button"
                  className="top-bar-plan-row-delete"
                  onClick={() => handleDeletePlan(plan)}
                  title={`Delete "${plan.title}"`}
                  aria-label={`Delete plan ${plan.title}`}
                >
                  ✕
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="avatar-dropdown-item top-bar-plan-new"
            onClick={handleNewPlan}
          >
            + New plan
          </button>
        </div>
      )}
    </div>
  );
}

export default TopbarPlanMenu;
