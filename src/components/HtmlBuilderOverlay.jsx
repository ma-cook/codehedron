// ---------------------------------------------------------------------------
// HtmlBuilderOverlay — stage 1 overlay for the plane HTML builder.
//
// A full-screen modal mounted once at app level (AppShell, beside DialogHost;
// renders nothing while htmlBuilderStore.open is false). It opens from the
// plane object menu buttons (FaceUI isPlane branch). Stage 1 owns:
//   • the page canvas (logical size = htmlBuilderStore.canvasSize, scaled to
//     fit the viewport) with click-to-place tools, drag-drawn shapes,
//     selection, move and resize gestures
//   • the tool/palette toolbar (store-driven: setTool/setFontFamily/setColor)
//   • the live code view: store.getHtml() made editable and re-parsed back
//     through store.applyHtml() on Apply/blur (htmlMarkupService round-trip)
//   • the exit gate: closing requires a page header — when the header is
//     empty the overlay asks for one via dialogStore.requestPrompt
//     (promptDialog) and stays open until a header is provided.
// The header is overlay-local state for now; saving/persisting to the plane
// lands in a later stage.
// ---------------------------------------------------------------------------

import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import useHtmlBuilderStore, {
  HTML_BUILDER_TOOLS,
  HTML_BUILDER_FONTS,
  HTML_BUILDER_PRESET_COLORS,
} from '../stores/htmlBuilderStore';
import useDialogStore, { promptDialog, notify } from '../stores/dialogStore';
import {
  FX_ANIMATION_PRESETS,
  FX_EFFECT_STYLES,
  FX_FILTER_PRESETS,
  FX_GLOW_PRESETS,
  FX_TEXT_GLOW_PRESETS,
  elementFxClassNames,
} from '../services/htmlMarkupService';
import { createDragSession } from '../utils/dragSession';
import './HtmlBuilderOverlay.css';

// Toolbar metadata for the store's tool ids (see HTML_BUILDER_TOOLS).
const TOOL_META = {
  select: { icon: '⬚', title: 'Select, move and resize' },
  heading: { icon: 'H', title: 'Place a heading (click)' },
  paragraph: { icon: '¶', title: 'Place a paragraph (click)' },
  section: { icon: '▭', title: 'Draw a section box (drag)' },
  divider: { icon: '─', title: 'Draw a divider (drag)' },
  image: { icon: '🖼️', title: 'Place an image (click)' },
  button: { icon: 'B', title: 'Place a button (click)' },
};

const PLACE_TOOLS = new Set(['heading', 'paragraph', 'image', 'button']);
const DRAW_TOOLS = new Set(['section', 'divider']);
// Types whose text can be edited in place (double-click).
const TEXT_EDITABLE_TYPES = new Set(['heading', 'paragraph', 'button']);

// ---------------------------------------------------------------------------
// HtmlBuilderElement — one preview element on the canvas, memoized.
//
// During move/resize gestures the store replaces only the dragged element's
// object (`.map()` keeps every other element's reference), so a per-element
// React.memo makes each frame re-render exactly one element instead of the
// whole canvas. Interactive callbacks are passed as stable parent refs, so
// they never break memoization; only a real element data change re-renders.
// ---------------------------------------------------------------------------

const HtmlBuilderElement = memo(function HtmlBuilderElement({
  el,
  isDraft,
  selected,
  editing,
  editingValue,
  onPointerDown,
  onDoubleClick,
  onResizePointerDown,
  onEditChange,
  onEditCommit,
  onEditCancel,
}) {
  const axis = el.type === 'section' || el.type === 'image' ? 'both' : 'x';
  return (
    <div
      className={[
        'hbo-el',
        `hbo-el--${el.type}`,
        selected ? 'hbo-el--selected' : '',
        elementFxClassNames(el),
      ]
        .filter(Boolean)
        .join(' ')}
      style={elementStyle(el)}
      onPointerDown={
        isDraft || editing ? undefined : (e) => onPointerDown(e, el)
      }
      onDoubleClick={
        isDraft || editing ? undefined : (e) => onDoubleClick(e, el)
      }
    >
      {el.type === 'image' ? (
        <img src={el.src} alt={el.alt || ''} draggable={false} />
      ) : el.type === 'section' || el.type === 'container' || el.type === 'divider' ? null : (
        el.text
      )}
      {selected && !editing && (
        <span
          className={`hbo-resize-handle hbo-resize-handle--${axis}`}
          onPointerDown={(e) => onResizePointerDown(e, el, axis)}
        />
      )}
      {editing && (
        <textarea
          className="hbo-el-editor"
          style={{
            fontSize: el.fontSize || 16,
            color: el.color || '#000',
            fontFamily: el.fontFamily,
            textAlign: el.align || 'left',
            width: '100%',
            height: '100%',
            minHeight: el.height || undefined,
          }}
          value={editingValue}
          autoFocus
          onChange={onEditChange}
          onBlur={onEditCommit}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              onEditCommit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              onEditCancel();
            }
          }}
        />
      )}
    </div>
  );
});

// Inline style for a builder element on the preview canvas. Mirrors the
// inline styles elementToHtmlMarkup emits so preview ≈ exported page.
function elementStyle(el) {
  const base = {
    position: 'absolute',
    left: el.x,
    top: el.y,
    width: el.width,
  };
  switch (el.type) {
    case 'section':
    case 'container':
      return { ...base, height: el.height, background: el.color || 'transparent' };
    case 'heading':
      return {
        ...base,
        margin: 0,
        fontSize: el.fontSize,
        textAlign: el.align || 'left',
        color: el.color || '#000',
        fontFamily: el.fontFamily,
        fontWeight: 600,
        lineHeight: 1.25,
        whiteSpace: 'pre-wrap',
      };
    case 'paragraph':
    case 'text':
      return {
        ...base,
        margin: 0,
        fontSize: el.fontSize,
        textAlign: el.align || 'left',
        color: el.color || '#000',
        fontFamily: el.fontFamily,
        lineHeight: 1.5,
        whiteSpace: 'pre-wrap',
      };
    case 'image':
      return { ...base, height: el.height, objectFit: 'cover', display: 'block' };
    case 'button':
      return {
        ...base,
        padding: `${el.paddingY != null ? el.paddingY : 10}px ${
          el.paddingX != null ? el.paddingX : 18
        }px`,
        background: el.background || '#1d4ed8',
        color: el.color || '#fff',
        border: 0,
        borderRadius: 6,
        textAlign: 'center',
        fontSize: 16,
        fontFamily: el.fontFamily,
        cursor: 'default',
      };
    case 'divider':
      return {
        ...base,
        height: 0,
        borderTop: '1px solid rgba(0, 0, 0, 0.2)',
        margin: 0,
      };
    default:
      return base;
  }
}

// ---------------------------------------------------------------------------
// HtmlBuilderToolbar — tool / palette / history / code-view row.
//
// Fully self-subscribed: palette clicks, undo/redo depth and code-view
// toggles re-render only this row, never the canvas or the code pane.
// ---------------------------------------------------------------------------

const HtmlBuilderToolbar = memo(function HtmlBuilderToolbar() {
  const tool = useHtmlBuilderStore((s) => s.tool);
  const color = useHtmlBuilderStore((s) => s.color);
  const fontFamily = useHtmlBuilderStore((s) => s.fontFamily);
  const historyLen = useHtmlBuilderStore((s) => s.history.length);
  const futureLen = useHtmlBuilderStore((s) => s.future.length);
  const codeViewOpen = useHtmlBuilderStore((s) => s.codeViewOpen);
  const toolButtons = useMemo(
    () => HTML_BUILDER_TOOLS.map((name) => ({ name, ...TOOL_META[name] })),
    []
  );
  return (
    <div className="hbo-toolbar">
      <div className="hbo-tool-group">
        {toolButtons.map((t) => (
          <button
            key={t.name}
            type="button"
            className={`hbo-tool-btn ${tool === t.name ? 'active' : ''}`}
            title={t.title}
            onClick={() => useHtmlBuilderStore.getState().setTool(t.name)}
          >
            {t.icon}
          </button>
        ))}
      </div>
      <select
        className="hbo-font-select"
        value={fontFamily}
        title="Font for new elements"
        onChange={(e) =>
          useHtmlBuilderStore.getState().setFontFamily(e.target.value)
        }
      >
        {HTML_BUILDER_FONTS.map((f) => (
          <option key={f.value} value={f.value}>
            {f.label}
          </option>
        ))}
      </select>
      <div className="hbo-colors">
        {HTML_BUILDER_PRESET_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            className={`hbo-color-swatch ${
              color.toLowerCase() === c.toLowerCase() ? 'active' : ''
            }`}
            style={{ background: c }}
            title={c}
            onClick={() => useHtmlBuilderStore.getState().setColor(c)}
          />
        ))}
        <input
          type="color"
          className="hbo-color-custom"
          title="Custom color"
          value={/^#[0-9a-fA-F]{6}$/.test(color) ? color : '#000000'}
          onChange={(e) =>
            useHtmlBuilderStore.getState().setColor(e.target.value)
          }
        />
      </div>
      <div className="hbo-tool-group">
        <button
          type="button"
          className="hbo-tool-btn"
          title="Undo"
          disabled={historyLen === 0}
          onClick={() => useHtmlBuilderStore.getState().undo()}
        >
          ↶
        </button>
        <button
          type="button"
          className="hbo-tool-btn"
          title="Redo"
          disabled={futureLen === 0}
          onClick={() => useHtmlBuilderStore.getState().redo()}
        >
          ↷
        </button>
        <button
          type="button"
          className={`hbo-tool-btn ${codeViewOpen ? 'active' : ''}`}
          title="Toggle code view"
          onClick={() => useHtmlBuilderStore.getState().toggleCodeView()}
        >
          {'</>'}
        </button>
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// HtmlCodePane — live HTML code view (copy / apply / editable textarea).
//
// Props are stable during gestures: `value` is the frozen serialized document
// string and every handler is a stable parent callback, so the pane — and its
// buildHtmlDocument string — stays untouched while elements are dragged.
// ---------------------------------------------------------------------------

const HtmlCodePane = memo(function HtmlCodePane({
  value,
  textareaRef,
  onChange,
  onBlur,
  onApply,
}) {
  // Transient "Copied ✓" feedback for the code view copy button.
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef(null);

  // Copy the committed document (store.getHtml(), not the possibly-edited
  // buffer) to the clipboard. Uses the async Clipboard API when available and
  // falls back to a temporary textarea + execCommand elsewhere (non-secure
  // contexts). Success feedback is the button label; failure raises a toast.
  const copyCodeToClipboard = useCallback(async () => {
    const html = useHtmlBuilderStore.getState().getHtml();
    let ok = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(html);
        ok = true;
      } catch {
        ok = false; // fall through to the execCommand fallback
      }
    }
    if (!ok) {
      const ta = document.createElement('textarea');
      ta.value = html;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      document.body.removeChild(ta);
    }
    if (ok) {
      setCopied(true);
      if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
    } else {
      notify('Copy failed — select the code and copy it manually', {
        type: 'error',
      });
    }
  }, []);

  // Clear the pending "Copied ✓" timer on unmount.
  useEffect(
    () => () => {
      if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current);
    },
    []
  );

  return (
    <div className="hbo-code-panel">
      <div className="hbo-code-head">
        <span>HTML</span>
        <div className="hbo-code-head-actions">
          <button
            type="button"
            className="hbo-mini-btn"
            title="Copy the page HTML to the clipboard"
            onClick={() => void copyCodeToClipboard()}
          >
            {copied ? 'Copied ✓' : 'Copy'}
          </button>
          <button
            type="button"
            className="hbo-mini-btn"
            title="Re-parse the edited HTML into elements"
            onClick={onApply}
          >
            Apply
          </button>
        </div>
      </div>
      <textarea
        ref={textareaRef}
        className="hbo-code-textarea"
        value={value}
        spellCheck={false}
        onChange={onChange}
        onBlur={onBlur}
      />
    </div>
  );
});

const HtmlBuilderOverlay = () => {
  // --- store state ---------------------------------------------------------
  // Palette/history state (color, fontFamily, historyLen, futureLen) is
  // subscribed inside HtmlBuilderToolbar — the parent only needs what the
  // canvas and code view render.
  const open = useHtmlBuilderStore((s) => s.open);
  const tool = useHtmlBuilderStore((s) => s.tool);
  const elements = useHtmlBuilderStore((s) => s.elements);
  const draft = useHtmlBuilderStore((s) => s.draft);
  const selectedElementId = useHtmlBuilderStore((s) => s.selectedElementId);
  const canvasSize = useHtmlBuilderStore((s) => s.canvasSize);
  const codeViewOpen = useHtmlBuilderStore((s) => s.codeViewOpen);

  // --- local state ---------------------------------------------------------
  // Required page header (exit gate). Overlay-local for stage 1.
  const [headerText, setHeaderText] = useState('');
  // Code view buffer; synced from getHtml() when not being edited.
  const [codeText, setCodeText] = useState('');
  // In-place text edit (double-click on heading/paragraph/button). Refs mirror
  // the state so blur/Enter commit the latest id/text without side effects
  // inside state updaters (StrictMode double-invokes updaters), and the id-ref
  // guard prevents a double commit when unmount-blur follows Enter/Escape.
  const [editingId, setEditingId] = useState(null);
  const [editingValue, setEditingValue] = useState('');
  const editingIdRef = useRef(null);
  const editingValueRef = useRef('');
  // Measured size of the stage wrapper → canvas scale-to-fit.
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });

  const stageWrapRef = useRef(null);
  const canvasInnerRef = useRef(null);
  const codeTextRef = useRef(null);
  // Mirror of the code textarea value so blur/apply handlers stay stable
  // instead of being re-created (and breaking HtmlCodePane memo) per keystroke.
  const codeValueRef = useRef('');
  // Set when a document change lands during an active gesture; the gesture-end
  // handler performs the single deferred code-view reserialization.
  const codeDirtyRef = useRef(false);
  const lastAppliedHtmlRef = useRef('');
  const scaleRef = useRef(1);
  // Active pointer gesture: { kind: 'draw'|'move'|'resize', ... }
  const dragRef = useRef(null);
  // rAF-batched commit pipeline for the active gesture (dragSession).
  const dragSessionRef = useRef(null);

  // --- canvas scale (fit the logical page into the stage area) -------------
  const scale = useMemo(() => {
    if (!stageSize.width || !stageSize.height) return 1;
    return Math.min(
      1,
      stageSize.width / canvasSize.width,
      stageSize.height / canvasSize.height
    );
  }, [stageSize, canvasSize]);

  useEffect(() => {
    scaleRef.current = scale;
  }, [scale]);

  useEffect(() => {
    if (!open) return undefined;
    const el = stageWrapRef.current;
    if (!el) return undefined;
    const update = () =>
      setStageSize({ width: el.clientWidth, height: el.clientHeight });
    update();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, codeViewOpen]);

  // Fresh session feel each open: select tool, no dangling draft. Code view
  // visibility is intentionally NOT reset here so the plane menu's
  // "Code View" button (open + show code) survives the open transition.
  useEffect(() => {
    if (!open) return;
    const s = useHtmlBuilderStore.getState();
    s.setTool('select');
    s.cancelDraft();
  }, [open]);

  // Inject the canonical effect CSS (FX_EFFECT_STYLES) while the builder is
  // open so the live preview renders the same fx-* classes the exported
  // document carries (buildHtmlDocument embeds them in the document head).
  useEffect(() => {
    if (!open) return undefined;
    const style = document.createElement('style');
    style.id = 'hbo-fx-styles';
    style.textContent = FX_EFFECT_STYLES;
    document.head.appendChild(style);
    return () => {
      style.remove();
    };
  }, [open]);

  // --- coordinate helpers --------------------------------------------------
  const toLogical = useCallback((clientX, clientY) => {
    const el = canvasInnerRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    const s = scaleRef.current || 1;
    return { x: (clientX - rect.left) / s, y: (clientY - rect.top) / s };
  }, []);

  // History snapshot with an explicit pre-gesture element list. The store's
  // pushHistory() snapshots the *current* elements, which during a gesture
  // would capture the already-moved state; gestures therefore capture the
  // elements array reference at pointer-down and push it on first movement.
  const pushHistorySnapshot = useCallback((snapshot) => {
    useHtmlBuilderStore.setState((st) => ({
      history: [...st.history, snapshot],
      future: [],
    }));
  }, []);

  // Code-view reserialization (store.getHtml() → buildHtmlDocument). Hoisted
  // so the drag pipeline can resync exactly once per gesture instead of the
  // sync effect re-serializing on every per-frame elements commit.
  const syncCodeFromDocument = useCallback(() => {
    const ta = codeTextRef.current;
    if (ta && document.activeElement === ta) return;
    const html = useHtmlBuilderStore.getState().getHtml();
    codeValueRef.current = html;
    setCodeText(html);
    lastAppliedHtmlRef.current = html;
  }, []);

  // Freeze endpoint: called on gesture end (pointerup / pointercancel). While
  // dragging, the sync effect only records dirtiness via codeDirtyRef; this
  // runs the deferred reserialization exactly once per gesture.
  const endCodeFreeze = useCallback(() => {
    if (!codeDirtyRef.current) return;
    codeDirtyRef.current = false;
    syncCodeFromDocument();
  }, [syncCodeFromDocument]);

  // Window-level pointer tracking for the active gesture (draw/move/resize).
  // Commits are rAF-batched via the shared drag session: the store updates at
  // most once per frame during the gesture, and the final position is applied
  // on pointerup so history records exactly one entry per drag.
  const attachWindowDrag = useCallback(() => {
    const onMove = (ev) => {
      const d = dragRef.current;
      if (!d) return;
      const s = useHtmlBuilderStore.getState();
      const pt = toLogical(ev.clientX, ev.clientY);
      if (d.kind === 'draw') {
        s.updateDraft(pt.x, pt.y);
      } else if (d.kind === 'move') {
        if (!d.pushed) {
          pushHistorySnapshot(d.prevElements);
          d.pushed = true;
        }
        s.moveElement(d.id, pt.x - d.offX, pt.y - d.offY);
      } else if (d.kind === 'resize') {
        if (!d.pushed) {
          pushHistorySnapshot(d.prevElements);
          d.pushed = true;
        }
        s.resizeElement(d.id, {
          width: pt.x - d.x0 + d.w0,
          height: d.axis === 'both' ? pt.y - d.y0 + d.h0 : undefined,
        });
      }
    };
    const onUp = () => {
      const d = dragRef.current;
      dragRef.current = null;
      if (d && d.kind === 'draw') {
        const s = useHtmlBuilderStore.getState();
        if (s.commitDraft()) s.setTool('select');
      }
      // Code-view freeze ends with the gesture: the one deferred
      // buildHtmlDocument run happens here, not per frame.
      endCodeFreeze();
    };
    const onCancel = () => {
      dragRef.current = null;
      // Position updates were dropped (dragSession.cancel), but code dirtiness
      // may still be flagged from earlier frames — resync to the store truth.
      endCodeFreeze();
    };
    dragSessionRef.current = createDragSession({
      onMove,
      onEnd: onUp,
      onCancel,
    });
  }, [endCodeFreeze, pushHistorySnapshot, toLogical]);

  // Window-level pointer routing for the active gesture. The session itself
  // no-ops while inactive, so these listeners can live for the overlay's
  // lifetime: moves are coalesced to ≤1 store commit per frame, pointerup
  // applies the final position and runs the gesture's end handler, and
  // pointercancel aborts cleanly (drops the pending position).
  useEffect(() => {
    const routeMove = (ev) => dragSessionRef.current?.move(ev);
    const routeUp = (ev) => dragSessionRef.current?.end(ev);
    const routeCancel = () => dragSessionRef.current?.cancel();
    window.addEventListener('pointermove', routeMove);
    window.addEventListener('pointerup', routeUp);
    window.addEventListener('pointercancel', routeCancel);
    return () => {
      window.removeEventListener('pointermove', routeMove);
      window.removeEventListener('pointerup', routeUp);
      window.removeEventListener('pointercancel', routeCancel);
    };
  }, []);

  // --- canvas gestures -----------------------------------------------------
  const handleCanvasPointerDown = useCallback((e) => {
    if (e.button !== 0) return;
    const s = useHtmlBuilderStore.getState();
    if (s.tool === 'select') {
      s.selectElement(null);
      return;
    }
    const pt = toLogical(e.clientX, e.clientY);
    if (DRAW_TOOLS.has(s.tool)) {
      s.beginElement(pt.x, pt.y);
      dragRef.current = { kind: 'draw' };
      attachWindowDrag();
      dragSessionRef.current.begin();
    } else if (PLACE_TOOLS.has(s.tool)) {
      if (s.addElement(s.tool, pt)) s.setTool('select');
    }
  }, [attachWindowDrag, toLogical]);

  const handleElementPointerDown = useCallback((e, el) => {
    if (e.button !== 0) return;
    if (useHtmlBuilderStore.getState().tool !== 'select') return;
    e.stopPropagation();
    const s = useHtmlBuilderStore.getState();
    s.selectElement(el.id);
    const pt = toLogical(e.clientX, e.clientY);
    dragRef.current = {
      kind: 'move',
      id: el.id,
      offX: pt.x - el.x,
      offY: pt.y - el.y,
      prevElements: s.elements,
    };
    attachWindowDrag();
    dragSessionRef.current.begin();
  }, [attachWindowDrag, toLogical]);

  const handleResizePointerDown = useCallback((e, el, axis) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const s = useHtmlBuilderStore.getState();
    const pt = toLogical(e.clientX, e.clientY);
    dragRef.current = {
      kind: 'resize',
      id: el.id,
      x0: pt.x,
      y0: pt.y,
      w0: el.width,
      h0: el.height,
      axis,
      prevElements: s.elements,
    };
    attachWindowDrag();
    dragSessionRef.current.begin();
  }, [attachWindowDrag, toLogical]);

  // --- in-place text editing -------------------------------------------------
  const startTextEdit = useCallback((el) => {
    editingIdRef.current = el.id;
    editingValueRef.current = el.text || '';
    setEditingValue(el.text || '');
    setEditingId(el.id);
  }, []);

  const commitTextEdit = useCallback(() => {
    const id = editingIdRef.current;
    if (id == null) return;
    editingIdRef.current = null;
    useHtmlBuilderStore
      .getState()
      .updateElement(id, { text: editingValueRef.current });
    setEditingId(null);
  }, []);

  const cancelTextEdit = useCallback(() => {
    editingIdRef.current = null;
    setEditingId(null);
  }, []);

  // Stable textarea change handler for in-place editing (mirrors the value
  // into editingValueRef so commit always sees the latest text).
  const handleTextEditChange = useCallback((e) => {
    editingValueRef.current = e.target.value;
    setEditingValue(e.target.value);
  }, []);

  const promptForImageUrl = useCallback(async (el) => {
    const value = await promptDialog({
      title: 'Image URL',
      message: 'Enter the image source URL for this element.',
      label: 'Image URL',
      placeholder: 'https://…',
      initialValue: el.src || '',
      confirmLabel: 'Apply',
    });
    if (typeof value === 'string' && value.trim()) {
      useHtmlBuilderStore
        .getState()
        .updateElement(el.id, { src: value.trim() });
    }
  }, []);

  const handleElementDoubleClick = useCallback(
    (e, el) => {
      e.stopPropagation();
      if (TEXT_EDITABLE_TYPES.has(el.type)) startTextEdit(el);
      else if (el.type === 'image') promptForImageUrl(el);
    },
    [promptForImageUrl, startTextEdit]
  );

  // --- code view -------------------------------------------------------------
  // Re-parse the edited code view back into elements (htmlToElements on edit).
  const applyCodeText = useCallback(
    (text) => {
      if (text === lastAppliedHtmlRef.current) return;
      const count = useHtmlBuilderStore.getState().applyHtml(text);
      lastAppliedHtmlRef.current = text;
      if (count === 0) {
        notify('No builder elements found in that HTML', { type: 'warning' });
      }
    },
    [] // eslint-disable-line react-hooks/exhaustive-deps
  );

  // Code textarea change handler. Reads/writes through codeValueRef so this
  // callback stays referentially stable (HtmlCodePane is memoized and its
  // other props never change during a drag).
  const handleCodeChange = useCallback((e) => {
    codeValueRef.current = e.target.value;
    setCodeText(e.target.value);
  }, []);

  const handleCodeBlur = useCallback(() => {
    applyCodeText(codeValueRef.current);
  }, [applyCodeText]);

  const handleCodeApply = useCallback(() => {
    applyCodeText(codeValueRef.current);
  }, [applyCodeText]);

  // Keep the code text in sync with the document while the textarea is not
  // being edited (canvas edits, undo/redo, re-parses). During an active drag
  // gesture the reserialization is frozen: changes are only marked dirty in
  // codeDirtyRef and buildHtmlDocument runs once on gesture end
  // (endCodeFreeze), so a drag never re-serializes the document per frame.
  useEffect(() => {
    if (!codeViewOpen) return;
    if (dragRef.current) {
      codeDirtyRef.current = true;
      return;
    }
    syncCodeFromDocument();
  }, [codeViewOpen, elements, canvasSize, syncCodeFromDocument]);

  // (Copy/clipboard logic lives inside the memoized HtmlCodePane.)

  // --- exit gate -------------------------------------------------------------
  // Closing requires a page header: when it is empty, ask via
  // dialogStore.requestPrompt; cancelling keeps the builder open.
  const handleClose = useCallback(async () => {
    let header = headerText;
    if (!header.trim()) {
      const value = await promptDialog({
        title: 'Header required',
        message:
          'This page needs a header before you can exit the builder.',
        label: 'Header text',
        placeholder: 'e.g. My landing page',
        initialValue: header,
        confirmLabel: 'Save header & exit',
        cancelLabel: 'Keep editing',
      });
      if (typeof value !== 'string' || !value.trim()) return; // stay open
      header = value.trim();
      setHeaderText(header);
    }
    const s = useHtmlBuilderStore.getState();
    s.setOpen(false);
    s.setCodeViewOpen(false);
    s.setTool('select');
    s.cancelDraft();
    setEditingId(null);
  }, [headerText]);

  // --- keyboard --------------------------------------------------------------
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      // Never fight the dialog host's own Escape handling.
      const dialog = useDialogStore.getState();
      if (dialog.promptState || dialog.confirmState) return;
      const s = useHtmlBuilderStore.getState();
      const tag = e.target && e.target.tagName;
      const inTextField = tag === 'INPUT' || tag === 'TEXTAREA';
      if (e.key === 'Escape') {
        // Text fields manage their own Escape (cancel edit / dismiss).
        if (inTextField) return;
        e.preventDefault();
        if (editingId != null) cancelTextEdit();
        else void handleClose();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (inTextField || editingId != null) return;
        if (s.selectedElementId) {
          e.preventDefault();
          s.deleteElement(s.selectedElementId);
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, editingId, handleClose, cancelTextEdit]);

  // --- derived ---------------------------------------------------------------
  // The element the effects panel edits (select tool selection).
  const selectedEl = useMemo(
    () =>
      selectedElementId
        ? elements.find((el) => el.id === selectedElementId) || null
        : null,
    [elements, selectedElementId]
  );

  // --- effects panel handlers ------------------------------------------------
  const setElementFx = useCallback((key, value) => {
    const id = useHtmlBuilderStore.getState().selectedElementId;
    if (!id) return;
    useHtmlBuilderStore.getState().setElementStyle(id, { [key]: value });
  }, []);

  const clearElementFx = useCallback(() => {
    const id = useHtmlBuilderStore.getState().selectedElementId;
    if (!id) return;
    useHtmlBuilderStore.getState().updateElement(id, { fx: {} });
  }, []);

  // Thin wrapper around the per-element memoized component. Non-dragged
  // elements keep their props (el reference + stable handlers) identical
  // across gesture frames, so React.memo skips them and only the moving
  // element re-renders.
  const renderElement = (el, isDraft) => (
    <HtmlBuilderElement
      key={isDraft ? 'draft' : el.id}
      el={el}
      isDraft={isDraft}
      selected={!isDraft && el.id === selectedElementId}
      editing={!isDraft && el.id === editingId}
      editingValue={editingValue}
      onPointerDown={handleElementPointerDown}
      onDoubleClick={handleElementDoubleClick}
      onResizePointerDown={handleResizePointerDown}
      onEditChange={handleTextEditChange}
      onEditCommit={commitTextEdit}
      onEditCancel={cancelTextEdit}
    />
  );
  if (!open) return null;

  return (
    <div className="hbo-backdrop" onPointerDown={(e) => e.stopPropagation()}>
      <div className="hbo-window">
        {/* Header row: title, required page header, exit */}
        <div className="hbo-topbar">
          <span className="hbo-title">Plane HTML Builder</span>
          <label className="hbo-header-label" htmlFor="hbo-header-input">
            Page header
          </label>
          <input
            id="hbo-header-input"
            className="hbo-header-input"
            type="text"
            value={headerText}
            placeholder="Required to exit"
            onChange={(e) => setHeaderText(e.target.value)}
          />
          <button
            type="button"
            className="hbo-done-btn"
            onClick={() => void handleClose()}
            title="Exit the builder (a page header is required)"
          >
            ✓ Done
          </button>
        </div>

        {/* LLM usage hint: the page header doubles as the reference name for
            this plane's HTML when directing the LLM at it. */}
        <div className="hbo-hint" role="note">
          Tip: reference this HTML via the plane header name
          {headerText.trim() ? ` "${headerText.trim()}"` : ' (set above)'} when
          asking the LLM to edit it.
        </div>

        {/* Toolbar: tools, palette, history, code view. Self-subscribed so
            palette/history interactions re-render only this row. */}
        <HtmlBuilderToolbar />

        {/* Effects panel: presets for the selected element (stage 2). Hidden
            with nothing selected — the canvas hint tells the user to select. */}
        {selectedEl && (
          <div className="hbo-fx-panel">
            <span className="hbo-fx-title">Effects</span>
            <label className="hbo-fx-field">
              <span>Glow</span>
              <select
                value={typeof selectedEl.fx?.glow === 'string' ? selectedEl.fx.glow : ''}
                onChange={(e) => setElementFx('glow', e.target.value)}
                title="Box shadow glow (uses the element color)"
              >
                {FX_GLOW_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="hbo-fx-field">
              <span>Text glow</span>
              <select
                value={
                  typeof selectedEl.fx?.textGlow === 'string'
                    ? selectedEl.fx.textGlow
                    : ''
                }
                onChange={(e) => setElementFx('textGlow', e.target.value)}
                title="Text shadow glow (text elements)"
              >
                {FX_TEXT_GLOW_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="hbo-fx-field">
              <span>Filter</span>
              <select
                value={
                  typeof selectedEl.fx?.filter === 'string'
                    ? selectedEl.fx.filter
                    : ''
                }
                onChange={(e) => setElementFx('filter', e.target.value)}
                title="CSS filter preset"
              >
                {FX_FILTER_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="hbo-fx-field">
              <span>Animate</span>
              <select
                value={
                  typeof selectedEl.fx?.animation === 'string'
                    ? selectedEl.fx.animation
                    : ''
                }
                onChange={(e) => setElementFx('animation', e.target.value)}
                title="Animation preset (shine sweep / marching dash paint ::after overlays)"
              >
                {FX_ANIMATION_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="hbo-fx-clear"
              onClick={clearElementFx}
              title="Remove all effects from the selected element"
            >
              Clear all
            </button>
          </div>
        )}

        {/* Stage: canvas (+ code view side panel) */}
        <div
          className={`hbo-stage ${codeViewOpen ? 'hbo-stage--split' : ''}`}
        >
          <div className="hbo-stage-wrap" ref={stageWrapRef}>
            <div
              className="hbo-canvas-outer"
              style={{
                width: canvasSize.width * scale,
                height: canvasSize.height * scale,
              }}
            >
              <div
                ref={canvasInnerRef}
                className={`hbo-canvas ${
                  tool === 'select' ? '' : 'hbo-canvas--place'
                }`}
                style={{
                  width: canvasSize.width,
                  height: canvasSize.height,
                  transform: `scale(${scale})`,
                }}
                onPointerDown={handleCanvasPointerDown}
              >
                {elements.map((el) => renderElement(el, false))}
                {draft && renderElement(draft, true)}
              </div>
            </div>
          </div>
          {codeViewOpen && (
            <HtmlCodePane
              value={codeText}
              textareaRef={codeTextRef}
              onChange={handleCodeChange}
              onBlur={handleCodeBlur}
              onApply={handleCodeApply}
            />
          )}
        </div>
      </div>
    </div>
  );
};

HtmlBuilderOverlay.displayName = 'HtmlBuilderOverlay';

export default HtmlBuilderOverlay;
