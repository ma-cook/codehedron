/**
 * Shared rAF-batched pointer drag session.
 *
 * The 2D overlay panels (plan windows, HTML builder, SVG draw) all commit
 * gesture-driven store updates through one session so pointermove bursts are
 * coalesced to at most one `onMove` per animation frame. A session is created
 * once per gesture host and reused across gestures: every method no-ops while
 * the session is inactive, so window-level pointer listeners can route events
 * unconditionally for the component's lifetime.
 *
 * Semantics:
 * - begin(): activate. move()/end()/cancel() apply to this gesture only.
 * - move(e): remember the latest event (later events in the same frame win)
 *   and schedule one rAF flush that calls onMove with it.
 * - end(e): flush any pending coalesced move first (the final position always
 *   lands), then call onEnd(e), then deactivate.
 * - cancel(): drop the pending coalesced move (the position update is lost by
 *   design) and call onCancel when provided, else onEnd, then deactivate.
 */
export function createDragSession({ onMove, onEnd, onCancel } = {}) {
  let active = false;
  let pendingEvent = null;
  let rafId = null;

  const clearFrame = () => {
    if (rafId != null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  return {
    begin() {
      clearFrame();
      pendingEvent = null;
      active = true;
    },

    move(e) {
      if (!active) return;
      pendingEvent = e;
      if (rafId == null) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (!active || pendingEvent == null) return;
          const ev = pendingEvent;
          pendingEvent = null;
          onMove?.(ev);
        });
      }
    },

    end(e) {
      if (!active) return;
      active = false;
      clearFrame();
      if (pendingEvent != null) {
        const ev = pendingEvent;
        pendingEvent = null;
        onMove?.(ev);
      }
      onEnd?.(e);
    },

    cancel() {
      if (!active) return;
      active = false;
      clearFrame();
      pendingEvent = null;
      (onCancel ?? onEnd)?.();
    },
  };
}
