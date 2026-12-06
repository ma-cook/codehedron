// ---------------------------------------------------------------------------
// CoachMark — small one-shot onboarding bubble ("coach mark") that anchors to
// an existing button and points at it with an arrow.
//
// Used by the first-login walkthrough:
//   • UIOverlay renders one beside the Chat & AI (✦) button (placement
//     "right"), pointing first-time users at the scan & AI tools.
//   • SpaceChat renders one beside the header's GitHub button (placement
//     "bottom-left"), pointing first-time users at GitHub connect/repo flow.
//
// Purely presentational: visibility and "seen" persistence live with the
// host component (localStorage flags via safeLocalStorage).
// ---------------------------------------------------------------------------

import { memo } from 'react';
import './CoachMark.css';

const CoachMark = memo(function CoachMark({ text, placement = 'right', onDismiss }) {
  if (!text) return null;
  return (
    <div
      className={`coach-mark coach-mark--${placement}`}
      role="note"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <span className="coach-mark-arrow" aria-hidden="true" />
      <span className="coach-mark-text">{text}</span>
      {onDismiss && (
        <button
          type="button"
          className="coach-mark-close"
          aria-label="Dismiss"
          title="Dismiss"
          onClick={onDismiss}
        >
          ✕
        </button>
      )}
    </div>
  );
});

CoachMark.displayName = 'CoachMark';

export default CoachMark;
