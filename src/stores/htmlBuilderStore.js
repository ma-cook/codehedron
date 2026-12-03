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
//   select     — drag/move/resize existing elements
//   heading    — click to place a heading (h2) text element
//   paragraph  — click to place a paragraph text element
//   section    — drag to draw a container box (background shape)
//   divider    — drag to draw a horizontal rule
//   image      — click to place an image (placeholder src, editable)
//   button     — click to place a button
//
// Effects (`glow`, `blur`, `float`, `shake`, `pulse`) live on `element.fx`
// via setElementStyle(id, { glow, filter, animation }); the FX_*_STYLES block
// in htmlMarkupService keeps the overlay preview and exported documents in
// agreement as the effects UI lands (stage 2).
// ---------------------------------------------------------------------------

export const HTML_BUILDER_TOOLS = [
  'select',
  'heading',
  'paragraph',
  'section',
  'divider',
  'image',
  'button',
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

  // Committed elements (htmlMarkupService schema).
  elements: [],

  // In-progress drag-drawn element (section/divider), or null.
  draft: null,

  // Selected element id (select tool), or null.
  selectedElementId: null,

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
    const { elements: prev, history } = get();
    set({
      elements,
      draft: null,
      selectedElementId: elements.some((el) => el.id === get().selectedElementId)
        ? get().selectedElementId
        : null,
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
      selectedElementId: null,
      history: [],
      future: [],
      canvasSize: sanitizeCanvasSize(canvasSize),
    });
  },

  resetDocument: () => {
    set({
      elements: [],
      draft: null,
      selectedElementId: null,
      history: [],
      future: [],
      canvasSize: { ...DEFAULT_HTML_CANVAS_SIZE },
    });
  },

  // --- selection ----------------------------------------------------------

  selectElement: (id) => {
    const { elements } = get();
    set({ selectedElementId: id && elements.some((el) => el.id === id) ? id : null });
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

  // Click-to-place tools (heading/paragraph/image/button) and click-fallback
  // for shapes. Returns the new element id (and selects it), or null.
  addElement: (type, at = null) => {
    const { elements, history, color, fontFamily } = get();
    const el = makeElement(type, at, { color, fontFamily });
    if (!el) return null;
    // Clicked placement: center click-to-place text on the click point so the
    // element lands under the cursor rather than offset to its bottom-right.
    const centered = el.type === 'heading' || el.type === 'paragraph';
    if (centered) el.y = Math.max(0, el.y - el.fontSize);
    set({
      elements: [...elements, el],
      history: [...history, elements],
      future: [],
      selectedElementId: el.id,
      draft: null,
    });
    return el.id;
  },

  // Drag-drawn shapes (section/divider): start a draft at [x, y].
  beginElement: (x, y) => {
    const { tool } = get();
    if (tool !== 'section' && tool !== 'divider') return null;
    const draft = makeElement(tool, { x, y }, get());
    // Drag-drawn shapes start degenerate (0×0) and grow with the pointer.
    draft.width = 0;
    if (draft.type === 'section') draft.height = 0;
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
      selectedElementId: committed.id,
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
  // (section/image) also take `height` (the serializer derives button size
  // from padding, so button height would be dead data). Minimums keep
  // elements grabbable. No history push (see moveElement).
  resizeElement: (id, { width, height } = {}) => {
    set((state) => ({
      elements: state.elements.map((el) => {
        if (el.id !== id) return el;
        const next = { ...el };
        if (Number.isFinite(width)) {
          next.width = Math.max(24, Math.round(width));
        }
        const resizable = el.type === 'section' || el.type === 'image';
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

  deleteElement: (id) => {
    const { elements, history, selectedElementId } = get();
    if (!elements.some((el) => el.id === id)) return;
    set({
      elements: elements.filter((el) => el.id !== id),
      history: [...history, elements],
      future: [],
      selectedElementId: selectedElementId === id ? null : selectedElementId,
    });
  },

  clearAll: () => {
    const { elements, history } = get();
    if (!elements.length) return;
    set({
      elements: [],
      history: [...history, elements],
      future: [],
      selectedElementId: null,
      draft: null,
    });
  },
}));

export default useHtmlBuilderStore;
