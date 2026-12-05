import { useEffect, useRef } from 'react';
import usePlanStore from '../stores/planStore';

/**
 * Plan assignment dropdown for a chat window's Plan mode button. Lists the
 * space's plans with a tick on the plan this window's LLM is assigned to;
 * clicking another plan rebinds the window (and adopts that plan's shared
 * transcript).
 */
function PlanAssignMenu({ windowId, boundPlanId, plans, llmIdentity, onClose }) {
  const ref = useRef(null);

  useEffect(() => {
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) onClose?.();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [onClose]);

  const assign = (planId) => {
    if (planId !== boundPlanId) {
      usePlanStore.getState().bindPlanToWindow(windowId, planId, llmIdentity);
    }
    onClose?.();
  };

  return (
    <div className="plan-assign-menu" ref={ref} onClick={(e) => e.stopPropagation()}>
      <div className="plan-assign-menu-header">This chat works on</div>
      {plans.length === 0 && (
        <div className="plan-assign-empty">No plans yet — create one with the + button.</div>
      )}
      {plans.map((plan) => (
        <button
          key={plan.id}
          type="button"
          className={`plan-assign-item${plan.id === boundPlanId ? ' bound' : ''}`}
          onClick={() => assign(plan.id)}
          title={plan.id === boundPlanId
            ? 'Currently assigned to this chat'
            : `Assign this chat to "${plan.title}"`}
        >
          <span className="plan-assign-tick">
            {plan.id === boundPlanId ? '\u2713' : ''}
          </span>
          <span className="plan-assign-title">{plan.title}</span>
        </button>
      ))}
    </div>
  );
}

export default PlanAssignMenu;
