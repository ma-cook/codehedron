import { create } from 'zustand';
import {
  DEFAULT_HTML_CANVAS_SIZE,
  sanitizeCanvasSize,
  buildHtmlDocument,
  htmlToElements,
} from '../services/htmlMarkupService';

// ---------------------------------------------------------------------------
// HTML builder store
//
// State for the plane HTML builder overlay (HtmlBuilderOverlay.jsx): the
// active tool, current font/color settings, the committed element list plus an
// in-progress draft element, selection, undo/redo history and the code view.
//
// Elements follow the schema documented in src/services/htmlMarkupService.js —
// that module owns serialization (buildHtmlDocument) and re-parsing
// (htmlToElements), so the store never hand-writes markup and the live code
// view is byte-for-byte what gets saved/exported.
//
// Tool model:
//   select     — marquee/multi-select, drag/move/resize existing elements
//   heading    — click to place a heading (h2) text element
//   paragraph  — click to place a paragraph text element
//   list       — click to place a bulleted/numbered list
//   quote      — click to place a blockquote
//   link       — click to place an inline text link
//   section    — drag to draw a container box (background shape)
//   shape      — drag to draw a rectangle (ellipse via the inspector)
//   divider    — drag to draw a horizontal rule
//   image      — click to place an image (placeholder src, editable)
//   button     — click to place a button
//   icon       — click to place an emoji/icon glyph
//   spacer     — click to place an invisible spacing box
//   video      — click to place a YouTube/Vimeo embed or media file
//   embed      — click to place a generic https iframe
//
// Selection is multi: `selectedElementIds` is the source of truth and
// `selectedElementId` (the last-selected id) is kept in sync for the
// inspector/FX panel. Z-order is the `elements` array order (later elements
// paint on top); reorderElements() reshuffles the array.
//
// Effects (`glow`, `blur`, `float`, `shake`, `pulse`) live on `element.fx`
// via setElementStyle(id, { glow, filter, animation }); the FX_*_STYLES block
// in htmlMarkupService keeps the overlay preview and exported documents in
// agreement.
// ---------------------------------------------------------------------------

export const HTML_BUILDER_TOOLS = [
  'select',
  'heading',
  'paragraph',
  'section',
  'shape',
  'divider',
  'image',
  'button',
  'list',
  'quote',
  'link',
  'icon',
  'spacer',
  'video',
  'embed',
];

// Tools offered in the toolbar's "Insert" dropdown (the rest stay as direct
// toolbar buttons).
export const HTML_BUILDER_INSERT_TOOLS = [
  'list',
  'quote',
  'link',
  'icon',
  'spacer',
  'video',
  'embed',
];

// Font stack palette applied to newly placed text elements (and changeable on
// the selected element). Kept short and web-safe — these serialize into the
// `font-family` inline style verbatim.
export const HTML_BUILDER_FONTS = [
  { label: 'Mono', value: 'monospace' },
  { label: 'Sans', value: "'Helvetica Neue', Arial, sans-serif" },
  { label: 'Serif', value: 'Georgia, "Times New Roman", serif' },
  { label: 'Cursive', value: "'Comic Sans MS', 'Segoe Script', cursive" },
  { label: 'Impact', value: 'Impact, "Arial Black", sans-serif' },
];

export const HTML_BUILDER_PRESET_COLORS = [
  '#ffffff', '#000000', '#ff4d4f', '#ffa940',
  '#ffd666', '#52c41a', '#40a9ff', '#b197fc',
];

// Default palette colors for a section fill dropdown (transparent first, so a
// plain layout box is the default shape).
export const HTML_BUILDER_SECTION_COLORS = [
  'transparent', '#ffffff', '#f0f2f5', '#1e1e22',
  '#1d4ed8', '#52c41a', '#ffa940', '#ff4d4f',
];

// Tiny neutral placeholder so new image elements serialize (empty src would be
// dropped by the serializer) and are visible on the canvas until a real URL
// is set in the inspector.
const PLACEHOLDER_IMAGE_SRC =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="150">' +
      '<rect width="100%" height="100%" fill="#8a8a8a"/>' +
      '<text x="50%" y="50%" fill="#fff" font-family="monospace" font-size="14" text-anchor="middle">image</text>' +
      '</svg>'
  );

let nextElementId = 1;
function makeElementId() {
  return `el-${Date.now().toString(36)}-${nextElementId++}`;
}

// Deep-clone an element list so history snapshots and store state never share
// object references (same pattern as svgDrawStore).
function cloneElements(elements) {
  if (!Array.isArray(elements)) return [];
  try {
    const cloned = JSON.parse(JSON.stringify(elements));
    return Array.isArray(cloned)
      ? cloned.filter((el) => el && typeof el === 'object')
      : [];
  } catch {
    return [];
  }
}

// Elements parsed back from hand-edited HTML may lack ids (no data-el-id);
// assign fresh ones so selection/move/resize keep working.
function withIds(elements) {
  return cloneElements(elements).map((el) => ({
    ...el,
    id: typeof el.id === 'string' && el.id ? el.id : makeElementId(),
  }));
}

const clampCoord = (n) => (Number.isFinite(n) && n > 0 ? n : 0);

// Fallback hit-test bounds for elements without explicit geometry (text
// elements carry only a width; icons carry only a font size).
function elementBounds(el) {
  const fallbackTextHeight = Number.isFinite(el.fontSize)
    ? Math.max(18, el.fontSize * 1.6)
    : 24;
  return {
    x: el.x,
    y: el.y,
    width: el.width || (el.type === 'icon' ? Math.max(24, (el.fontSize || 24) * 1.5) : 24),
    height: el.height || fallbackTextHeight,
  };
}

// Selection state writer: `selectedElementIds` is the source of truth and
// `selectedElementId` (last id) stays in sync for the inspector/FX panel.
function selectionState(ids) {
  const clean = (Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id);
  return {
    selectedElementIds: clean,
    selectedElementId: clean.length ? clean[clean.length - 1] : null,
  };
}

// Arrow-key nudging within this window counts as one gesture for history.
const NUDGE_BURST_MS = 600;
let lastNudgeAt = 0;

// Element types whose height is editable (boxes); the rest are width-only.
const RESIZABLE_TYPES = new Set(['section', 'image', 'shape', 'spacer', 'video', 'embed']);
export { RESIZABLE_TYPES as HTML_BUILDER_RESIZABLE_TYPES };
export { elementBounds as builderElementBounds };

// Default element factories for the click-to-place tools. `at` is the canvas
// point that was clicked; store-level color/font settings are baked in here so
// each new element carries the palette state the user picked.
function makeElement(type, at, { color, fontFamily }) {
  const x = clampCoord(at?.x);
  const y = clampCoord(at?.y);
  switch (type) {
    case 'heading':
      return {
        id: makeElementId(),
        type: 'heading',
        x,
        y,
        width: 360,
        text: 'Heading',
        color: color || '#000000',
        fontSize: 32,
        align: 'left',
        level: 'h2',
        fontFamily: fontFamily || 'monospace',
      };
    case 'paragraph':
      return {
        id: makeElementId(),
        type: 'paragraph',
        x,
        y,
        width: 360,
        text: 'Paragraph text',
        color: color || '#000000',
        fontSize: 16,
        align: 'left',
        fontFamily: fontFamily || 'monospace',
      };
    case 'section':
      return {
        id: makeElementId(),
        type: 'section',
        x,
        y,
        width: 320,
        height: 200,
        color: 'transparent',
      };
    case 'shape':
      return {
        id: makeElementId(),
        type: 'shape',
        x,
        y,
        width: 320,
        height: 200,
        shape: 'rect',
        color: color || '#1d4ed8',
        borderRadius: 8,
        borderWidth: 0,
      };
    case 'divider':
      return { id: makeElementId(), type: 'divider', x, y, width: 320 };
    case 'image':
      return {
        id: makeElementId(),
        type: 'image',
        x,
        y,
        width: 240,
        height: 150,
        src: PLACEHOLDER_IMAGE_SRC,
        alt: '',
      };
    case 'button':
      return {
        id: makeElementId(),
        type: 'button',
        x,
        y,
        width: 160,
        text: 'Button',
        color: '#ffffff',
        background: color || '#1d4ed8',
        href: '',
        paddingY: 10,
        paddingX: 18,
      };
    case 'list':
      return {
        id: makeElementId(),
        type: 'list',
        x,
        y,
        width: 360,
        items: ['First item', 'Second item', 'Third item'],
        ordered: false,
        color: color || '#000000',
        fontSize: 16,
        align: 'left',
        fontFamily: fontFamily || 'monospace',
      };
    case 'quote':
      return {
        id: makeElementId(),
        type: 'quote',
        x,
        y,
        width: 360,
        text: 'Quote text',
        citation: '',
        color: color || '#000000',
        fontSize: 18,
        align: 'left',
        fontFamily: fontFamily || 'monospace',
      };
    case 'link':
      return {
        id: makeElementId(),
        type: 'link',
        x,
        y,
        width: 200,
        text: 'Link text',
        href: 'https://',
        color: '#1d4ed8',
        fontSize: 16,
        fontFamily: fontFamily || 'monospace',
      };
    case 'icon':
      return {
        id: makeElementId(),
        type: 'icon',
        x,
        y,
        glyph: '★',
        fontSize: 32,
        color: color || '#000000',
      };
    case 'spacer':
      return {
        id: makeElementId(),
        type: 'spacer',
        x,
        y,
        width: 320,
        height: 80,
      };
    case 'video':
      return {
        id: makeElementId(),
        type: 'video',
        x,
        y,
        width: 480,
        height: 270,
        src: '',
      };
    case 'embed':
      return {
        id: makeElementId(),
        type: 'embed',
        x,
        y,
        width: 480,
        height: 300,
        src: '',
      };
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const useHtmlBuilderStore = create((set, get) => ({
  // Active tool: see HTML_BUILDER_TOOLS.
  tool: 'select',

  // Current palette settings; applied to newly created elements. Defaults to
  // black because the exported page background is white (buildHtmlDocument).
  color: '#000000',
  fontFamily: HTML_BUILDER_FONTS[0].value,

  // Committed elements (htmlMarkupService schema). Array order is z-order:
  // later elements paint on top of earlier ones.
  elements: [],

  // In-progress drag-drawn element (section/divider/shape), or null.
  draft: null,

  // Multi-selection (select tool): ids into `elements`, last-selected last.
  selectedElementIds: [],

  // Backward-compatible single selection (last of selectedElementIds); kept
  // in sync by selectionState() for the inspector/FX panel subscriptions.
  selectedElementId: null,

  // Internal clipboard (deep-cloned elements) for copy/cut/paste/duplicate.
  clipboard: [],

  // Snap-to-edges toggle for move gestures (guides rendered by the overlay).
  snapEnabled: true,

  // Overlay visibility: any host UI opens the builder with setOpen(true);
  // HtmlBuilderOverlay renders nothing while this is false.
  open: false,
  setOpen: (open) => set({ open: !!open }),

  // Live code view visibility; the code text itself is derived (getHtml()).
  codeViewOpen: false,

  // Logical page canvas the composition is made against.
  canvasSize: { ...DEFAULT_HTML_CANVAS_SIZE },

  // Undo/redo stacks (each entry is a previous `elements` array).
  history: [],
  future: [],

  // --- tool / palette -----------------------------------------------------

  setTool: (tool) => {
    if (!HTML_BUILDER_TOOLS.includes(tool)) return;
    set({ tool, draft: null });
  },

  setColor: (color) => {
    if (typeof color !== 'string' || !color) return;
    set({ color });
  },

  setFontFamily: (fontFamily) => {
    if (typeof fontFamily !== 'string' || !fontFamily) return;
    set({ fontFamily });
  },

  setCanvasSize: (width, height) => {
    set({ canvasSize: sanitizeCanvasSize({ width, height }) });
  },

  // --- code view ----------------------------------------------------------

  setCodeViewOpen: (open) => set({ codeViewOpen: !!open }),
  toggleCodeView: () => set((s) => ({ codeViewOpen: !s.codeViewOpen })),

  // The HTML shown in the code view (and what gets saved/exported).
  getHtml: () => {
    const { elements, canvasSize } = get();
    return buildHtmlDocument(elements, canvasSize);
  },

  // Re-parse hand-edited HTML from the code view into elements. Returns the
  // number of recognized elements (0 for empty/foreign documents — the caller
  // decides whether to warn instead of silently clearing the canvas).
  applyHtml: (text) => {
    const parsed = htmlToElements(text);
    if (!Array.isArray(parsed)) return 0;
    const elements = withIds(parsed);
    const { elements: prev, history, selectedElementIds } = get();
    set({
      elements,
      draft: null,
      ...selectionState(
        selectedElementIds.filter((id) => elements.some((el) => el.id === id))
      ),
      history: [...history, prev],
      future: [],
    });
    return elements.length;
  },

  // --- session ------------------------------------------------------------

  // Replace the working document (e.g. re-editing a saved page).
  loadDocument: ({ elements, canvasSize } = {}) => {
    set({
      elements: withIds(elements),
      draft: null,
      ...selectionState([]),
      history: [],
      future: [],
      canvasSize: sanitizeCanvasSize(canvasSize),
    });
  },

  resetDocument: () => {
    set({
      elements: [],
      draft: null,
      ...selectionState([]),
      history: [],
      future: [],
      canvasSize: { ...DEFAULT_HTML_CANVAS_SIZE },
    });
  },

  // --- selection ----------------------------------------------------------

  // Select one element. With `additive` (shift-click) the id is toggled in/out
  // of the current selection instead of replacing it.
  selectElement: (id, { additive } = {}) => {
    const { elements, selectedElementIds } = get();
    if (!id || !elements.some((el) => el.id === id)) {
      set(selectionState([]));
      return;
    }
    if (additive) {
      const next = selectedElementIds.includes(id)
        ? selectedElementIds.filter((sid) => sid !== id)
        : [...selectedElementIds, id];
      set(selectionState(next));
      return;
    }
    set(selectionState([id]));
  },

  // Replace the selection with the given ids (order preserved).
  setSelection: (ids) => set(selectionState(Array.isArray(ids) ? ids : [])),

  // Select every visible, unlocked element.
  selectAll: () => {
    const { elements } = get();
    set(selectionState(elements.filter((el) => !el.locked && !el.hidden).map((el) => el.id)));
  },

  clearSelection: () => set(selectionState([])),

  // Select all selectable elements intersecting a canvas-space rect (marquee).
  selectInRect: (rect) => {
    const { elements } = get();
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) {
      set(selectionState([]));
      return;
    }
    const rx = rect.x;
    const ry = rect.y;
    const rw = rect.width;
    const rh = rect.height;
    const hit = elements
      .filter((el) => {
        if (el.locked || el.hidden) return false;
        const b = elementBounds(el);
        return b.x < rx + rw && b.x + b.width > rx && b.y < ry + rh && b.y + b.height > ry;
      })
      .map((el) => el.id);
    set(selectionState(hit));
  },

  // Snap-to-edges toggle (move gestures).
  setSnapEnabled: (enabled) => set({ snapEnabled: !!enabled }),

  // --- clipboard ----------------------------------------------------------

  // Deep-copy the selection into the internal clipboard. Returns the count.
  copySelection: () => {
    const { elements, selectedElementIds } = get();
    const selected = elements.filter((el) => selectedElementIds.includes(el.id));
    if (!selected.length) return 0;
    set({ clipboard: cloneElements(selected) });
    return selected.length;
  },

  // Copy then delete the selection. Returns the count.
  cutSelection: () => {
    const count = get().copySelection();
    if (count) get().deleteElements([...get().selectedElementIds]);
    return count;
  },

  // Paste the clipboard with a small offset; pasted elements become the
  // selection. Returns the pasted ids.
  pasteClipboard: () => {
    const { clipboard, elements, history } = get();
    if (!clipboard.length) return [];
    const clones = cloneElements(clipboard).map((el) => ({
      ...el,
      id: makeElementId(),
      x: clampCoord((el.x || 0) + 16),
      y: clampCoord((el.y || 0) + 16),
    }));
    const ids = clones.map((el) => el.id);
    set({
      elements: [...elements, ...clones],
      history: [...history, elements],
      future: [],
      ...selectionState(ids),
    });
    return ids;
  },

  // Copy+paste the selection in one step. Returns the new ids.
  duplicateSelection: () => {
    const { elements, selectedElementIds } = get();
    const selected = elements.filter((el) => selectedElementIds.includes(el.id));
    if (!selected.length) return [];
    const clones = cloneElements(selected).map((el) => ({
      ...el,
      id: makeElementId(),
      x: clampCoord((el.x || 0) + 16),
      y: clampCoord((el.y || 0) + 16),
    }));
    const ids = clones.map((el) => el.id);
    set({
      elements: [...elements, ...clones],
      history: [...history, elements],
      future: [],
      ...selectionState(ids),
    });
    return ids;
  },

  // --- keyboard nudge -----------------------------------------------------

  // Move the selection by (dx, dy) px. Arrow-key bursts count as one history
  // entry: the first nudge after NUDGE_BURST_MS of silence pushes history.
  // Returns false when there is nothing movable selected.
  nudgeSelection: (dx, dy) => {
    const { elements, selectedElementIds, history } = get();
    const idSet = new Set(selectedElementIds);
    if (!idSet.size) return false;
    const now = Date.now();
    const shouldPushHistory = now - lastNudgeAt > NUDGE_BURST_MS;
    lastNudgeAt = now;
    set({
      elements: elements.map((el) =>
        idSet.has(el.id) && !el.locked
          ? { ...el, x: clampCoord(el.x + dx), y: clampCoord(el.y + dy) }
          : el
      ),
      ...(shouldPushHistory ? { history: [...history, elements], future: [] } : {}),
    });
    return true;
  },

  // --- z-order ------------------------------------------------------------

  // Reorder the given elements within the array (paint order). 'front'/'back'
  // move the group to the top/bottom; 'forward'/'backward' swap it one slot
  // past the adjacent unselected element.
  reorderElements: (ids, action) => {
    const { elements, history } = get();
    const idSet = new Set(Array.isArray(ids) ? ids : []);
    if (!idSet.size) return;
    if (!elements.some((el) => idSet.has(el.id))) return;
    const moving = elements.filter((el) => idSet.has(el.id));
    const rest = elements.filter((el) => !idSet.has(el.id));
    let next;
    if (action === 'front') {
      next = [...rest, ...moving];
    } else if (action === 'back') {
      next = [...moving, ...rest];
    } else if (action === 'forward' || action === 'backward') {
      const arr = [...elements];
      const indices = elements
        .map((el, i) => (idSet.has(el.id) ? i : -1))
        .filter((i) => i >= 0);
      if (action === 'forward') {
        if (indices[indices.length - 1] >= elements.length - 1) return;
        for (let k = indices.length - 1; k >= 0; k--) {
          let j = indices[k] + 1;
          while (j < arr.length && idSet.has(arr[j].id)) j++;
          if (j >= arr.length) continue;
          [arr[indices[k]], arr[j]] = [arr[j], arr[indices[k]]];
        }
      } else {
        if (indices[0] <= 0) return;
        for (let k = 0; k < indices.length; k++) {
          let j = indices[k] - 1;
          while (j >= 0 && idSet.has(arr[j].id)) j--;
          if (j < 0) continue;
          [arr[indices[k]], arr[j]] = [arr[j], arr[indices[k]]];
        }
      }
      next = arr;
    } else {
      return;
    }
    set({ elements: next, history: [...history, elements], future: [] });
  },

  // --- align / distribute -------------------------------------------------

  // Align the selection. With multiple elements the alignment frame is the
  // selection's bounding box; a single element aligns against the canvas.
  alignSelection: (mode) => {
    const { elements, selectedElementIds, canvasSize, history } = get();
    const selected = elements.filter(
      (el) => selectedElementIds.includes(el.id) && !el.locked
    );
    if (!selected.length) return;
    const multi = selected.length > 1;
    const boundsList = selected.map((el) => ({ el, b: elementBounds(el) }));
    const frame = multi
      ? boundsList.reduce(
          (acc, { b }) => ({
            x: Math.min(acc.x, b.x),
            y: Math.min(acc.y, b.y),
            width: null,
            height: null,
            right: Math.max(acc.right, b.x + b.width),
            bottom: Math.max(acc.bottom, b.y + b.height),
          }),
          { x: Infinity, y: Infinity, right: -Infinity, bottom: -Infinity, width: null, height: null }
        )
      : { x: 0, y: 0, right: canvasSize.width, bottom: canvasSize.height };
    frame.width = frame.right - frame.x;
    frame.height = frame.bottom - frame.y;

    const deltas = new Map();
    for (const { el, b } of boundsList) {
      let dx = 0;
      let dy = 0;
      switch (mode) {
        case 'left':
          dx = frame.x - b.x;
          break;
        case 'hcenter':
          dx = frame.x + (frame.width - b.width) / 2 - b.x;
          break;
        case 'right':
          dx = frame.right - (b.x + b.width);
          break;
        case 'top':
          dy = frame.y - b.y;
          break;
        case 'vcenter':
          dy = frame.y + (frame.height - b.height) / 2 - b.y;
          break;
        case 'bottom':
          dy = frame.bottom - (b.y + b.height);
          break;
        default:
          return;
      }
      deltas.set(el.id, { dx, dy });
    }
    set({
      elements: elements.map((el) => {
        const d = deltas.get(el.id);
        return d
          ? { ...el, x: clampCoord(el.x + d.dx), y: clampCoord(el.y + d.dy) }
          : el;
      }),
      history: [...history, elements],
      future: [],
    });
  },

  // Distribute 3+ selected elements evenly along an axis (by leading edge).
  distributeSelection: (axis) => {
    if (axis !== 'h' && axis !== 'v') return;
    const { elements, selectedElementIds, history } = get();
    const selected = elements.filter(
      (el) => selectedElementIds.includes(el.id) && !el.locked
    );
    if (selected.length < 3) return;
    const items = selected
      .map((el) => ({ el, b: elementBounds(el) }))
      .sort((a, b) => (axis === 'h' ? a.b.x - b.b.x : a.b.y - b.b.y));
    const first = items[0];
    const last = items[items.length - 1];
    const startKey = axis === 'h' ? 'x' : 'y';
    const start = first.b[startKey];
    const end = last.b[startKey];
    const deltas = new Map();
    const n = items.length - 1;
    for (let i = 1; i < n; i++) {
      const target = start + ((end - start) * i) / n;
      const current = items[i].b[startKey];
      const delta = target - current;
      if (Math.abs(delta) > 0.01) deltas.set(items[i].el.id, delta);
    }
    if (!deltas.size) return;
    set({
      elements: elements.map((el) => {
        if (!deltas.has(el.id)) return el;
        const d = deltas.get(el.id);
        return axis === 'h'
          ? { ...el, x: clampCoord(el.x + d) }
          : { ...el, y: clampCoord(el.y + d) };
      }),
      history: [...history, elements],
      future: [],
    });
  },

  // --- history ------------------------------------------------------------

  // Snapshot the current elements onto the undo stack. Long-running gestures
  // (drag move / resize) call this once at pointer-down; the per-frame updates
  // then mutate without flooding history.
  pushHistory: () => {
    const { elements, history } = get();
    set({ history: [...history, elements], future: [] });
  },

  undo: () => {
    const { elements, history, future } = get();
    if (!history.length) return;
    const prev = history[history.length - 1];
    set({
      elements: prev,
      history: history.slice(0, -1),
      future: [elements, ...future],
      draft: null,
    });
  },

  redo: () => {
    const { elements, history, future } = get();
    if (!future.length) return;
    const next = future[0];
    set({
      elements: next,
      history: [...history, elements],
      future: future.slice(1),
      draft: null,
    });
  },

  // --- element creation ---------------------------------------------------

  // Click-to-place tools (heading/paragraph/image/button and the insert
  // types). Returns the new element id (and selects it), or null.
  addElement: (type, at = null) => {
    const { elements, history, color, fontFamily } = get();
    const el = makeElement(type, at, { color, fontFamily });
    if (!el) return null;
    // Clicked placement: center click-to-place text on the click point so the
    // element lands under the cursor rather than offset to its bottom-right.
    const centered = ['heading', 'paragraph', 'quote', 'link'].includes(el.type);
    if (centered) el.y = Math.max(0, el.y - el.fontSize);
    set({
      elements: [...elements, el],
      history: [...history, elements],
      future: [],
      ...selectionState([el.id]),
      draft: null,
    });
    return el.id;
  },

  // Drag-drawn shapes (section/divider/shape): start a draft at [x, y].
  beginElement: (x, y) => {
    const { tool } = get();
    if (tool !== 'section' && tool !== 'divider' && tool !== 'shape') return null;
    const draft = makeElement(tool, { x, y }, get());
    // Drag-drawn shapes start degenerate (0×0) and grow with the pointer.
    draft.width = 0;
    if (draft.type === 'section' || draft.type === 'shape') draft.height = 0;
    // Drag anchor (pointer-down point), stripped again on commit so the
    // committed element stays schema-clean.
    draft.ax = clampCoord(x);
    draft.ay = clampCoord(y);
    set({ draft });
    return draft.id;
  },

  // Extend the current draft to [x, y], normalized against the drag anchor
  // (draft.ax/ay) so the box follows the pointer in any direction.
  updateDraft: (x, y) => {
    const { draft } = get();
    if (!draft) return;
    const px = clampCoord(x);
    const py = clampCoord(y);
    const ax = Number.isFinite(draft.ax) ? draft.ax : draft.x;
    const ay = Number.isFinite(draft.ay) ? draft.ay : draft.y;
    const next = {
      ...draft,
      x: Math.min(ax, px),
      width: Math.abs(px - ax),
    };
    if (draft.type === 'section') {
      next.y = Math.min(ay, py);
      next.height = Math.abs(py - ay);
    }
    set({ draft: next });
  },

  // Commit the draft into `elements` (pushes undo history). Tiny/no-op shapes
  // (stray clicks) are discarded. Committed elements stay on the current tool;
  // the overlay returns to `select` after a successful commit.
  commitDraft: () => {
    const { draft, elements, history } = get();
    if (!draft) return null;
    const isTrivial =
      draft.width < 4 || (draft.type === 'section' && (draft.height || 0) < 4);
    if (isTrivial) {
      set({ draft: null });
      return null;
    }
    const committed = { ...draft, id: draft.id || makeElementId() };
    delete committed.ax; // drag anchor helpers are not element schema
    delete committed.ay;
    set({
      elements: [...elements, committed],
      history: [...history, elements],
      future: [],
      draft: null,
      ...selectionState([committed.id]),
    });
    return committed.id;
  },

  cancelDraft: () => set({ draft: null }),

  // --- element mutation ---------------------------------------------------

  // Move an element (canvas coordinates, clamped to the positive quadrant).
  // No history push: the overlay snapshots via pushHistory() on drag start.
  moveElement: (id, x, y) => {
    set((state) => ({
      elements: state.elements.map((el) =>
        el.id === id
          ? { ...el, x: clampCoord(x), y: clampCoord(y) }
          : el
      ),
    }));
  },

  // Resize an element. Text elements and dividers only take `width`; boxes
  // (section/image/shape/spacer/video/embed) also take `height` (the
  // serializer derives button size from padding, so button height would be
  // dead data). Minimums keep elements grabbable. No history push (see
  // moveElement).
  resizeElement: (id, { width, height } = {}) => {
    set((state) => ({
      elements: state.elements.map((el) => {
        if (el.id !== id) return el;
        const next = { ...el };
        if (Number.isFinite(width)) {
          next.width = Math.max(24, Math.round(width));
        }
        const resizable = RESIZABLE_TYPES.has(el.type);
        if (resizable && Number.isFinite(height)) {
          next.height = Math.max(16, Math.round(height));
        }
        return next;
      }),
    }));
  },

  // Generic inspector edit (text, colors, font size, alignment, src, href…).
  // Pushes history: inspector edits are discrete actions.
  updateElement: (id, patch) => {
    if (!patch || typeof patch !== 'object') return;
    const { elements, history } = get();
    if (!elements.some((el) => el.id === id)) return;
    set({
      elements: elements.map((el) => (el.id === id ? { ...el, ...patch } : el)),
      history: [...history, elements],
      future: [],
    });
  },

  // Effects on selection (stage 2 UI): merge { glow, filter, animation } into
  // the element's `fx` record. Classes are defined in FX_EFFECT_STYLES
  // (htmlMarkupService) so the overlay preview and exports stay in sync.
  setElementStyle: (id, style) => {
    if (!style || typeof style !== 'object') return;
    const { elements, history } = get();
    if (!elements.some((el) => el.id === id)) return;
    set({
      elements: elements.map((el) =>
        el.id === id
          ? { ...el, fx: { ...(el.fx || {}), ...style } }
          : el
      ),
      history: [...history, elements],
      future: [],
    });
  },

  // Delete one element (delegates to deleteElements).
  deleteElement: (id) => get().deleteElements([id]),

  // Delete a batch of elements with a single history entry; dangling
  // selection ids are dropped.
  deleteElements: (ids) => {
    const { elements, history, selectedElementIds } = get();
    const idSet = new Set(Array.isArray(ids) ? ids : []);
    if (!idSet.size) return;
    const next = elements.filter((el) => !idSet.has(el.id));
    if (next.length === elements.length) return;
    set({
      elements: next,
      history: [...history, elements],
      future: [],
      ...selectionState(selectedElementIds.filter((id) => !idSet.has(id))),
    });
  },

  clearAll: () => {
    const { elements, history } = get();
    if (!elements.length) return;
    set({
      elements: [],
      history: [...history, elements],
      future: [],
      ...selectionState([]),
      draft: null,
    });
  },
}));

export default useHtmlBuilderStore;
