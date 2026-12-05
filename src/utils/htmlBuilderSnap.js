// ---------------------------------------------------------------------------
// htmlBuilderSnap — pure snapping/guide math for the plane HTML builder.
//
// Consumed by the HtmlBuilderOverlay move gesture: while an element (or
// selection group) is dragged, computeSnap() nudges the intended position so
// the moving bounds' edges/centers align with other elements' edges/centers
// or the canvas edges/center, and returns the guide lines to render.
//
// Pure module (no DOM, no imports) so it is trivial to reason about and to
// exercise from scripts.
// ---------------------------------------------------------------------------

// Default snap distance in logical canvas px.
export const DEFAULT_SNAP_THRESHOLD = 6;

// Bounds of an element (or any rectangle) in logical canvas coordinates.
// { x, y, width, height }

/**
 * Candidate snap lines for one axis. Verticals are x positions (element
 * left / center / right); horizontals are y positions (top / middle / bottom).
 * The canvas contributes its edges + center; every static element the same
 * three lines as the moving box.
 */
function axisLines(bounds) {
  return [bounds.x, bounds.x + bounds.width / 2, bounds.x + bounds.width];
}

/**
 * Find the smallest delta that aligns any moving line with any target line
 * within `threshold`. Returns { delta, at, guideFrom, guideTo } or null.
 *
 * `at` is the matched target position (the guide line's coordinate on this
 * axis); guideFrom/guideTo span the moving line against the target extent so
 * the rendered guide visually connects the two.
 */
function snapAxis(movingLines, targets, threshold) {
  let best = null;
  for (const { lines: targetLines, from, to } of targets) {
    for (const target of targetLines) {
      for (const moving of movingLines) {
        const delta = target - moving;
        if (Math.abs(delta) > threshold) continue;
        if (!best || Math.abs(delta) < Math.abs(best.delta)) {
          best = { delta, at: target, guideFrom: Math.min(from, to), guideTo: Math.max(from, to) };
        }
      }
    }
  }
  return best;
}

/**
 * Compute the snapped position for a moving rectangle.
 *
 * @param {{x:number,y:number,width:number,height:number}} bounds - Intended
 *   (unsnapped) moving bounds.
 * @param {Array<{x:number,y:number,width:number,height:number}>} statics -
 *   Other element bounds to snap against (already excludes the moving ones).
 * @param {{width:number,height:number}} canvas - Logical canvas size; its
 *   edges and center lines participate.
 * @param {number} [threshold] - Snap distance in px (default 6).
 * @returns {{ dx:number, dy:number, guides:Array<{orientation:'v'|'h', at:number, from:number, to:number}> }}
 *   Deltas to add to the intended position plus the guide lines to render
 *   (empty when nothing snapped).
 */
export function computeSnap(bounds, statics, canvas, threshold = DEFAULT_SNAP_THRESHOLD) {
  const list = Array.isArray(statics) ? statics.filter((b) => b && Number.isFinite(b.x)) : [];
  const canvasBounds = {
    x: 0,
    y: 0,
    width: Number(canvas?.width) || 0,
    height: Number(canvas?.height) || 0,
  };

  // Targets for the vertical (x) axis: canvas plus each static element. The
  // guide extent spans the full canvas height for canvas lines and the union
  // of both boxes for element lines (so the guide visually connects them).
  const vTargets = [
    {
      lines: axisLines(canvasBounds),
      from: 0,
      to: canvasBounds.height,
    },
    ...list.map((b) => ({
      lines: axisLines(b),
      from: Math.min(bounds.y, b.y),
      to: Math.max(bounds.y + bounds.height, b.y + b.height),
    })),
  ];
  const hTargets = [
    {
      lines: axisLines(canvasBounds),
      from: 0,
      to: canvasBounds.width,
    },
    ...list.map((b) => ({
      lines: [b.y, b.y + b.height / 2, b.y + b.height],
      from: Math.min(bounds.x, b.x),
      to: Math.max(bounds.x + bounds.width, b.x + b.width),
    })),
  ];

  const v = snapAxis(axisLines(bounds), vTargets, threshold);
  const h = snapAxis(
    [bounds.y, bounds.y + bounds.height / 2, bounds.y + bounds.height],
    hTargets,
    threshold
  );

  const guides = [];
  if (v) guides.push({ orientation: 'v', at: v.at, from: v.guideFrom, to: v.guideTo });
  if (h) guides.push({ orientation: 'h', at: h.at, from: h.guideFrom, to: h.guideTo });

  return { dx: v ? v.delta : 0, dy: h ? h.delta : 0, guides };
}
