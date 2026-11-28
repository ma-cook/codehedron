// ---------------------------------------------------------------------------
// svgAnimationController — orchestrates playback of animated SVG drawings.
//
// Saved drawings become `svg_plane` objects (see svgPlaneLayoutService). A
// drawing is "animated" when its SVG markup contains SMIL elements
// (<animate>, <animateTransform>, <animateMotion>, <set>). The planes stay
// dumb: they listen for two window events (below) and simply start/stop
// re-drawing their texture frames. This controller decides WHO plays WHEN:
//
//   • playAll()        — every plane starts at the same moment.
//   • playSequential() — planes start one after another, ordered by their
//                        grid index; each plane's slot lasts as long as its
//                        longest SMIL cycle (estimated from the SVG file,
//                        fallback: DEFAULT_PLANE_DURATION_MS).
//   • stop()           — halts everything (timers cleared, stop broadcast).
//
// Event contract (consumed by SvgPlaneUI):
//   SVG_PLANES_PLAY_EVENT  detail: { objectId, mode, playToken }
//       objectId === null  → every plane plays (simultaneous mode)
//       objectId set       → only that plane plays (sequential mode)
//   SVG_PLANES_STOP_EVENT  no detail — every plane stops redrawing.
//
// Keeping the orchestration here (instead of inside TopBar or SvgPlaneUI)
// means any UI can drive playback and the event contract stays stable.
// ---------------------------------------------------------------------------

import useObjectsStore from '../stores/objectsStore';
import { collectSvgPlanes } from './svgPlaneLayoutService';

// Window event names — see the contract in the header comment.
export const SVG_PLANES_PLAY_EVENT = 'svg-planes-play';
export const SVG_PLANES_STOP_EVENT = 'svg-planes-stop';

// Fallback slot length when a drawing's animation length can't be measured
// (fetch failed, no SMIL present, or the file is unreachable).
export const DEFAULT_PLANE_DURATION_MS = 4000;
// Pause between consecutive planes in sequential mode.
const SEQUENTIAL_GAP_MS = 300;
// Hard cap for a single plane's slot so a long/indefinite loop can't stall
// the whole sequence forever.
const MAX_PLANE_DURATION_MS = 30000;

// Parse a SMIL clock value ("2s", "350ms", "1.5min", "1h", "4") into
// milliseconds. Returns null for anything that isn't a plain clock value.
export function parseSmilClock(value) {
  const m = String(value ?? '').trim().match(/^([0-9]*\.?[0-9]+)(ms|s|min|h)?$/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  switch ((m[2] || 's').toLowerCase()) {
    case 'ms':
      return n;
    case 'min':
      return n * 60000;
    case 'h':
      return n * 3600000;
    default:
      return n * 1000; // unitless SMIL time is seconds
  }
}

// Begin offsets count toward a cycle's length; only the first entry of a
// begin list matters ("2s;other.end" → 2s, non-clock begins count as 0).
function beginOffsetMs(beginAttr) {
  if (!beginAttr) return 0;
  const first = String(beginAttr).split(';')[0].trim();
  return parseSmilClock(first) ?? 0;
}

// Estimate how long a drawing's animation runs, from its SVG text: the max
// (begin + dur) across all SMIL animation elements. repeatCount="indefinite"
// loops forever, so only one cycle is counted (and capped at
// MAX_PLANE_DURATION_MS). Returns null when nothing is measurable.
export function estimateSvgDurationMs(svgText) {
  if (!svgText) return null;
  let maxEnd = 0;
  let sawAnimation = false;
  const tagRe = /<(animate|animateTransform|animateMotion|set)\b[^>]*>/gi;
  const attrRe = /\b(dur|begin)\s*=\s*"([^"]*)"/gi;
  let tagMatch;
  while ((tagMatch = tagRe.exec(svgText)) !== null) {
    sawAnimation = true;
    const attrs = {};
    let attrMatch;
    attrRe.lastIndex = 0;
    while ((attrMatch = attrRe.exec(tagMatch[0])) !== null) {
      attrs[attrMatch[1].toLowerCase()] = attrMatch[2];
    }
    const durMs = parseSmilClock(attrs.dur);
    if (durMs == null) continue; // no measurable duration on this element
    const end = beginOffsetMs(attrs.begin) + durMs;
    if (end > maxEnd) maxEnd = end;
  }
  if (!sawAnimation || maxEnd <= 0) return null;
  return Math.min(maxEnd, MAX_PLANE_DURATION_MS);
}

// Measured duration for one plane's drawing; falls back to the default slot
// length when the file can't be fetched or contains no measurable SMIL.
async function estimatePlaneDurationMs(svgUrl) {
  if (!svgUrl) return DEFAULT_PLANE_DURATION_MS;
  try {
    const res = await fetch(svgUrl, { cache: 'force-cache' });
    if (!res.ok) return DEFAULT_PLANE_DURATION_MS;
    const measured = estimateSvgDurationMs(await res.text());
    return measured ?? DEFAULT_PLANE_DURATION_MS;
  } catch {
    return DEFAULT_PLANE_DURATION_MS;
  }
}

// All saved SVG planes in the current space, in grid order (svgGridIndex is
// written at save time — see svgPlaneLayoutService); array order as fallback.
function getSvgPlanes() {
  const objects = useObjectsStore.getState().objects || [];
  return collectSvgPlanes(objects)
    .slice()
    .sort((a, b) => (Number(a?.svgGridIndex) || 0) - (Number(b?.svgGridIndex) || 0));
}

// Same resolution order SvgPlaneUI uses for the drawing URL.
function svgUrlOf(plane) {
  return plane?.metadata?.svgUrl || plane?.svgUrl || null;
}

const svgAnimationController = {
  _timers: [],
  _playing: false,

  isPlaying() {
    return this._playing;
  },

  // All planes start together: a single play event with objectId=null (the
  // "every plane" wildcard) is enough — each plane decides membership.
  // Returns the number of planes included (0 = nothing to play).
  playAll() {
    const planes = getSvgPlanes();
    if (!planes.length) return 0;
    this._cancelSequence();
    this._playing = true;
    window.dispatchEvent(
      new CustomEvent(SVG_PLANES_PLAY_EVENT, {
        detail: { objectId: null, mode: 'all', playToken: Date.now() },
      })
    );
    return planes.length;
  },

  // Planes start one after another (grid order). Each plane's slot lasts as
  // long as its measured animation (fallback: DEFAULT_PLANE_DURATION_MS),
  // plus a small gap so consecutive planes don't blend into each other.
  // Returns the number of planes included (0 = nothing to play).
  async playSequential() {
    const planes = getSvgPlanes();
    if (!planes.length) return 0;
    this._cancelSequence();
    this._playing = true;

    const durations = await Promise.all(
      planes.map((plane) => estimatePlaneDurationMs(svgUrlOf(plane)))
    );

    // A stop() during the duration measurement must not schedule anything.
    if (!this._playing) return planes.length;

    let delay = 0;
    planes.forEach((plane, i) => {
      this._timers.push(
        window.setTimeout(() => {
          if (!this._playing) return;
          window.dispatchEvent(
            new CustomEvent(SVG_PLANES_PLAY_EVENT, {
              detail: {
                objectId: plane.id,
                mode: 'sequential',
                playToken: Date.now(),
              },
            })
          );
        }, delay)
      );
      delay += (durations[i] || DEFAULT_PLANE_DURATION_MS) + SEQUENTIAL_GAP_MS;
    });

    // The sequence ends by itself — broadcast stop so the UI's play button
    // resets without an explicit stop click.
    this._timers.push(
      window.setTimeout(
        () => {
          if (this._playing) this.stop();
        },
        delay + SEQUENTIAL_GAP_MS
      )
    );
    return planes.length;
  },

  // Halt playback: clear pending plane starts, then tell every plane to stop.
  stop() {
    const wasPlaying = this._playing;
    this._cancelSequence();
    this._playing = false;
    if (wasPlaying) {
      window.dispatchEvent(new CustomEvent(SVG_PLANES_STOP_EVENT));
    }
  },

  _cancelSequence() {
    this._timers.forEach((t) => window.clearTimeout(t));
    this._timers = [];
  },
};

export default svgAnimationController;
