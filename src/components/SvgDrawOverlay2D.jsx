import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HexColorPicker } from 'react-colorful';
import useSvgDrawStore from '../stores/svgDrawStore';
import useDialogStore, { notify } from '../stores/dialogStore';
import { buildSvgDocument } from '../services/svgBuilder';
import { saveSvgPlane, saveSvgToPlane } from '../services/svgPlaneService';
import { createDragSession } from '../utils/dragSession';

// ---------------------------------------------------------------------------
// SvgDrawOverlay2D — drawing panel for SVG spaces.
//
// Floating panel (right side) with:
//   - tool buttons: pencil, rect, circle, line, text
//   - per-tool color picker (react-colorful) + preset swatches
//   - per-tool size control (stroke width for shapes, font size for text)
//   - drawing canvas with live rendering of committed elements + draft
//   - undo / redo / clear
//   - live SVG syntax preview of the current drawing
// ---------------------------------------------------------------------------

const TOOLS = [
  { key: 'pencil', glyph: '✏️', label: 'Pencil' },
  { key: 'rect', glyph: '▭', label: 'Rectangle' },
  { key: 'circle', glyph: '◯', label: 'Circle' },
  { key: 'line', glyph: '╱', label: 'Line' },
  { key: 'text', glyph: 'T', label: 'Text' },
];

const PRESET_COLORS = [
  '#ffffff', '#000000', '#ff4d4f', '#ffa940',
  '#ffd666', '#52c41a', '#40a9ff', '#b197fc',
];

// Displayed canvas width (px); height follows the logical aspect ratio.
const CANVAS_DISPLAY_WIDTH = 520;

const SIZE_RANGE = {
  stroke: { min: 1, max: 16, step: 1 },
  text: { min: 8, max: 72, step: 1 },
};

function renderSvgElement(el, isDraft) {
  const opacity = isDraft ? 0.85 : 1;
  switch (el.type) {
    case 'pencil':
      return (
        <polyline
          key={el.id}
          points={el.points.map((p) => `${p[0]},${p[1]}`).join(' ')}
          fill="none"
          stroke={el.color}
          strokeWidth={el.strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={opacity}
        />
      );
    case 'rect':
      return (
        <rect
          key={el.id}
          x={el.x}
          y={el.y}
          width={el.width}
          height={el.height}
          fill="none"
          stroke={el.color}
          strokeWidth={el.strokeWidth}
          opacity={opacity}
        />
      );
    case 'circle':
      return (
        <circle
          key={el.id}
          cx={el.cx}
          cy={el.cy}
          r={el.r}
          fill="none"
          stroke={el.color}
          strokeWidth={el.strokeWidth}
          opacity={opacity}
        />
      );
    case 'line':
      return (
        <line
          key={el.id}
          x1={el.x1}
          y1={el.y1}
          x2={el.x2}
          y2={el.y2}
          stroke={el.color}
          strokeWidth={el.strokeWidth}
          strokeLinecap="round"
          opacity={opacity}
        />
      );
    case 'text':
      return (
        <text
          key={el.id}
          x={el.x}
          y={el.y}
          fill={el.color}
          fontSize={el.fontSize}
          fontFamily="sans-serif"
          opacity={opacity}
        >
          {el.text}
        </text>
      );
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Extracted children — each owns the store subscriptions for what it renders,
// so per-frame draft updates re-render only the canvas subtree instead of the
// whole panel (parent, toolbar, settings row and syntax preview stay idle).
// ---------------------------------------------------------------------------

// Memoized single-element renderer. The store replaces `elements` wholesale
// and never mutates element objects, so unchanged elements keep stable
// identity and skip re-rendering when a sibling is committed or the draft
// extends.
const SvgDrawElement = memo(function SvgDrawElement({ element, isDraft = false }) {
  return renderSvgElement(element, isDraft);
});

// Toolbar (tool buttons + history/clear/save/close). Subscribes via narrow
// selectors so it stays idle while a stroke is drawn: `draft !== null` only
// flips at stroke start/end, and the element list is read as a boolean
// emptiness check.
const SvgDrawToolbar = memo(function SvgDrawToolbar({
  fullPage,
  saving,
  onToolSelect,
  onSave,
  onClose,
}) {
  const tool = useSvgDrawStore((s) => s.tool);
  const historyLen = useSvgDrawStore((s) => s.history.length);
  const futureLen = useSvgDrawStore((s) => s.future.length);
  const hasElements = useSvgDrawStore((s) => s.elements.length > 0);
  const hasDraft = useSvgDrawStore((s) => s.draft !== null);
  const editorTargetPlaneId = useSvgDrawStore((s) => s.editorTargetPlaneId);
  const setTool = useSvgDrawStore((s) => s.setTool);
  const undo = useSvgDrawStore((s) => s.undo);
  const redo = useSvgDrawStore((s) => s.redo);
  const clearAll = useSvgDrawStore((s) => s.clearAll);

  const saveTitle = editorTargetPlaneId
    ? 'Save drawing onto the plane'
    : 'Save drawing as an SVG plane in the space';

  return (
    <div className="svg-draw-toolbar">
      <div className="svg-draw-tools">
        {TOOLS.map(({ key, glyph, label }) => (
          <button
            key={key}
            type="button"
            className={`svg-draw-tool-btn${tool === key ? ' is-active' : ''}`}
            onClick={() => {
              onToolSelect(key);
              setTool(key);
            }}
            title={label}
            aria-label={label}
            aria-pressed={tool === key}
          >
            {glyph}
          </button>
        ))}
      </div>
      <div className="svg-draw-history">
        <button
          type="button"
          className="svg-draw-tool-btn"
          onClick={undo}
          disabled={historyLen === 0}
          title="Undo (Ctrl+Z)"
          aria-label="Undo"
        >
          ↩
        </button>
        <button
          type="button"
          className="svg-draw-tool-btn"
          onClick={redo}
          disabled={futureLen === 0}
          title="Redo (Ctrl+Y)"
          aria-label="Redo"
        >
          ↪
        </button>
        <button
          type="button"
          className="svg-draw-tool-btn svg-draw-clear"
          onClick={clearAll}
          disabled={!hasElements}
          title="Clear drawing"
          aria-label="Clear drawing"
        >
          ✕
        </button>
        <button
          type="button"
          className="svg-draw-tool-btn svg-draw-save"
          onClick={onSave}
          disabled={saving || (!hasElements && !hasDraft)}
          title={saveTitle}
          aria-label={saveTitle}
        >
          {saving ? '…' : '💾'}
        </button>
        {fullPage && (
          <button
            type="button"
            className="svg-draw-tool-btn svg-draw-close"
            onClick={onClose}
            title="Close editor (Esc)"
            aria-label="Close editor"
          >
            ⨯
          </button>
        )}
      </div>
    </div>
  );
});

// Canvas — the only place the committed elements and the live draft render.
// Owns the elements/draft/canvasSize/tool subscriptions: while a stroke is
// drawn (draft updates at most once per animation frame through the drag
// session) only this subtree re-renders, and the memoized SvgDrawElement
// children with stable identity skip reconciliation.
const SvgDrawCanvas = memo(function SvgDrawCanvas({
  svgRef,
  displayWidth,
  displayHeight,
  onPointerDown,
  onPointerMove,
  onPointerUp,
}) {
  const elements = useSvgDrawStore((s) => s.elements);
  const draft = useSvgDrawStore((s) => s.draft);
  const canvasSize = useSvgDrawStore((s) => s.canvasSize);
  const tool = useSvgDrawStore((s) => s.tool);
  const isTextTool = tool === 'text';

  return (
    <svg
      ref={svgRef}
      className="svg-draw-canvas"
      width={displayWidth}
      height={displayHeight}
      viewBox={`0 0 ${canvasSize.width} ${canvasSize.height}`}
      style={{ cursor: isTextTool ? 'text' : 'crosshair', touchAction: 'none' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      <rect
        x={0}
        y={0}
        width={canvasSize.width}
        height={canvasSize.height}
        fill="rgba(255,255,255,0.02)"
      />
      {elements.map((el) => (
        <SvgDrawElement key={el.id} element={el} />
      ))}
      {draft ? <SvgDrawElement element={draft} isDraft /> : null}
    </svg>
  );
});

// Rebuild throttle for the live syntax preview while a stroke is in progress:
// the drag session rAF-batches draft updates (once per animation frame), so
// without a throttle the preview would re-serialize the whole document on
// every frame.
const SYNTAX_THROTTLE_MS = 120;

// Live SVG syntax preview — subscribes to the committed elements directly and
// mirrors the in-progress draft through a throttled store subscription (at
// most one re-serialization per SYNTAX_THROTTLE_MS while drawing). The mirror
// converges immediately when the draft is cleared (commit, undo, tool switch)
// so the preview never shows a stale stroke.
const SvgDrawSyntaxPreview = memo(function SvgDrawSyntaxPreview() {
  const elements = useSvgDrawStore((s) => s.elements);
  const canvasSize = useSvgDrawStore((s) => s.canvasSize);
  const [draftMirror, setDraftMirror] = useState(null);

  useEffect(() => {
    let lastFlush = 0;
    let timer = null;
    const flushTrailing = () => {
      timer = null;
      lastFlush = Date.now();
      setDraftMirror(useSvgDrawStore.getState().draft);
    };
    const unsubscribe = useSvgDrawStore.subscribe((state, prevState) => {
      if (state.draft === prevState.draft) return;
      if (state.draft === null) {
        // Stroke committed/undone/cancelled — drop the mirror at once.
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        lastFlush = Date.now();
        setDraftMirror(null);
        return;
      }
      if (timer) return; // a trailing flush is already scheduled
      const elapsed = Date.now() - lastFlush;
      if (elapsed >= SYNTAX_THROTTLE_MS) {
        lastFlush = Date.now();
        setDraftMirror(state.draft);
      } else {
        timer = setTimeout(flushTrailing, SYNTAX_THROTTLE_MS - elapsed);
      }
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Committed + mirrored draft, serialized through the canonical svgBuilder so
  // the preview is exactly what gets saved.
  const svgSyntax = useMemo(
    () => buildSvgDocument(draftMirror ? [...elements, draftMirror] : elements, canvasSize),
    [elements, draftMirror, canvasSize]
  );

  return (
    <div className="svg-draw-syntax">
      <div className="svg-draw-syntax-header">
        <span>SVG</span>
        <span className="svg-draw-syntax-meta">
          {elements.length} element{elements.length === 1 ? '' : 's'}
        </span>
      </div>
      <pre
        className="svg-draw-code"
        onDoubleClick={() => navigator.clipboard?.writeText(svgSyntax)}
        title="Double-click to copy"
      >
        {svgSyntax}
      </pre>
    </div>
  );
});

const SvgDrawOverlay2D = ({ fullPage = false } = {}) => {
  // Store slices the parent still needs: per-tool settings (settings row +
  // text input), current tool (settings row + pointer routing), the save
  // target and the editor actions. The element list, draft and history
  // lengths are subscribed by the extracted children, so per-frame draft
  // updates re-render only the canvas subtree.
  const tool = useSvgDrawStore((s) => s.tool);
  const toolSettings = useSvgDrawStore((s) => s.toolSettings);
  const canvasSize = useSvgDrawStore((s) => s.canvasSize);
  const editorTargetPlaneId = useSvgDrawStore((s) => s.editorTargetPlaneId);
  const closeEditor = useSvgDrawStore((s) => s.closeEditor);

  const setToolColor = useSvgDrawStore((s) => s.setToolColor);
  const setToolSize = useSvgDrawStore((s) => s.setToolSize);
  const beginElement = useSvgDrawStore((s) => s.beginElement);
  const updateDraft = useSvgDrawStore((s) => s.updateDraft);
  const commitDraft = useSvgDrawStore((s) => s.commitDraft);
  const addTextElement = useSvgDrawStore((s) => s.addTextElement);

  // Local UI state
  const [colorPopopen, setColorPopopen] = useState(false);
  const [textPlacement, setTextPlacement] = useState(null); // { x, y, value }
  const [saving, setSaving] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window === 'undefined' ? 1024 : window.innerWidth
  );

  const svgRef = useRef(null);
  // rAF-batched commit pipeline for the active stroke (dragSession). The
  // session no-ops while inactive, so pointer move/up can be forwarded
  // unconditionally without a `dragging` state re-render.
  const dragSessionRef = useRef(null);

  const settings = toolSettings[tool];
  const isTextTool = tool === 'text';
  const sizeRange = isTextTool ? SIZE_RANGE.text : SIZE_RANGE.stroke;

  const displayWidth = fullPage
    ? Math.min(900, Math.max(220, Math.round(viewportWidth * 0.68)))
    : CANVAS_DISPLAY_WIDTH;
  const scale = displayWidth / canvasSize.width;
  const displayHeight = Math.round(canvasSize.height * scale);

  // Keep the full-page canvas responsive to window resizes.
  useEffect(() => {
    if (!fullPage) return undefined;
    const onResize = () => setViewportWidth(window.innerWidth);
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [fullPage]);

  // --- save flow ------------------------------------------------------------

  const handleSave = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    try {
      if (editorTargetPlaneId) {
        const result = await saveSvgToPlane(editorTargetPlaneId);
        if (!result) return; // name prompt cancelled
        notify(`Drawing saved to the plane as “${result.headerText}”.`, {
          type: 'success',
          title: 'SVG saved',
        });
        closeEditor();
      } else {
        const result = await saveSvgPlane();
        const col = (result.index % 8) + 1;
        const row = Math.floor(result.index / 8) + 1;
        notify(
          `Drawing saved — SVG plane #${result.index + 1} placed in front of the camera (row ${row}, column ${col}).`,
          { type: 'success', title: 'SVG saved' }
        );
      }
    } catch (err) {
      notify(err?.message || 'Failed to save the drawing.', {
        type: 'error',
        title: 'SVG save failed',
        duration: 6000,
      });
    } finally {
      setSaving(false);
    }
  }, [saving, editorTargetPlaneId, closeEditor]);

  const handleClose = useCallback(() => {
    closeEditor();
  }, [closeEditor]);

  // --- pointer handling -----------------------------------------------------

  const toCanvasPoint = useCallback(
    (clientX, clientY) => {
      const rect = svgRef.current?.getBoundingClientRect();
      if (!rect) return [0, 0];
      const x = (clientX - rect.left) / scale;
      const y = (clientY - rect.top) / scale;
      return [
        Math.max(0, Math.min(canvasSize.width, x)),
        Math.max(0, Math.min(canvasSize.height, y)),
      ];
    },
    [scale, canvasSize.width, canvasSize.height]
  );

  const handlePointerDown = useCallback(
    (e) => {
      setColorPopopen(false);
      const [x, y] = toCanvasPoint(e.clientX, e.clientY);
      if (isTextTool) {
        setTextPlacement({ x, y, value: '' });
        return;
      }
      e.currentTarget.setPointerCapture?.(e.pointerId);
      beginElement(x, y);
      // rAF-batched commits: at most one updateDraft per frame while the
      // pointer moves, and one final commitDraft on pointerup so the undo
      // history records exactly one entry per stroke. Pointercancel goes
      // through the same onEnd and commits the partial stroke.
      dragSessionRef.current = createDragSession({
        onMove: (ev) => {
          const [px, py] = toCanvasPoint(ev.clientX, ev.clientY);
          updateDraft(px, py);
        },
        onEnd: () => {
          commitDraft();
        },
      });
      dragSessionRef.current.begin();
    },
    [toCanvasPoint, isTextTool, beginElement, updateDraft, commitDraft]
  );

  // Pointer capture keeps move/up events on the canvas; the session no-ops
  // while inactive, so these handlers forward events unconditionally and
  // stay referentially stable across strokes.
  const handlePointerMove = useCallback(
    (e) => {
      dragSessionRef.current?.move(e);
    },
    []
  );

  const handlePointerUp = useCallback(
    (e) => {
      dragSessionRef.current?.end(e);
    },
    []
  );

  // Abort the active stroke if the gesture is cancelled (e.g. touch
  // interrupted); the session's onEnd commits the partial stroke.
  useEffect(() => {
    const routeCancel = () => dragSessionRef.current?.cancel();
    window.addEventListener('pointercancel', routeCancel);
    return () => window.removeEventListener('pointercancel', routeCancel);
  }, []);

  // --- text tool ------------------------------------------------------------

  const commitTextPlacement = useCallback(() => {
    if (!textPlacement) return;
    addTextElement(textPlacement.x, textPlacement.y, textPlacement.value);
    setTextPlacement(null);
  }, [textPlacement, addTextElement]);

  const handleTextKeyDown = useCallback(
    (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        commitTextPlacement();
      } else if (e.key === 'Escape') {
        setTextPlacement(null);
      }
    },
    [commitTextPlacement]
  );

  // --- keyboard shortcuts (undo/redo) ---------------------------------------
  // Actions are stable on the store, so they are read via getState() and the
  // effect never needs to re-subscribe.

  useEffect(() => {
    const onKeyDown = (e) => {
      const dialog = useDialogStore.getState();
      if (dialog.promptState || dialog.confirmState) return;
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault();
        useSvgDrawStore.getState().undo();
      } else if ((key === 'z' && e.shiftKey) || key === 'y') {
        e.preventDefault();
        useSvgDrawStore.getState().redo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Full-page editors close on Escape (unless a dialog is in front).
  useEffect(() => {
    if (!fullPage) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const dialog = useDialogStore.getState();
      if (dialog.promptState || dialog.confirmState) return;
      e.preventDefault();
      closeEditor();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullPage, closeEditor]);

  // --- render helpers ---------------------------------------------------------

  // Tool selection from the toolbar: dismiss the color popover and any pending
  // text placement; the toolbar commits the tool change itself.
  const handleToolSelect = useCallback(() => {
    setColorPopopen(false);
    setTextPlacement(null);
  }, []);

  const overlay = (
    <div
      className={`svg-draw-overlay${fullPage ? ' svg-draw-overlay--fullpage' : ''}`}
      role="dialog"
      aria-modal={fullPage ? 'true' : undefined}
      aria-label={fullPage ? 'SVG drawing editor' : undefined}
    >
      <SvgDrawToolbar
        fullPage={fullPage}
        saving={saving}
        onToolSelect={handleToolSelect}
        onSave={handleSave}
        onClose={handleClose}
      />

      <div className="svg-draw-settings">
        <div className="svg-draw-color-wrap">
          <button
            type="button"
            className="svg-draw-color-swatch"
            style={{ background: settings.color }}
            onClick={() => setColorPopopen((v) => !v)}
            title={`Color for ${tool} tool`}
            aria-label={`Color for ${tool} tool`}
          />
          {colorPopopen && (
            <div
              className="svg-draw-color-popover"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <HexColorPicker
                color={settings.color}
                onChange={(color) => setToolColor(tool, color)}
              />
              <div className="svg-draw-color-presets">
                {PRESET_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`svg-draw-preset${c.toLowerCase() === settings.color.toLowerCase() ? ' is-active' : ''}`}
                    style={{ background: c }}
                    onClick={() => setToolColor(tool, c)}
                    title={c}
                    aria-label={c}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
        <label className="svg-draw-size">
          <span className="svg-draw-size-label">
            {isTextTool ? 'Font' : 'Stroke'} {settings.size}
          </span>
          <input
            type="range"
            min={sizeRange.min}
            max={sizeRange.max}
            step={sizeRange.step}
            value={settings.size}
            onChange={(e) => setToolSize(tool, e.target.value)}
            aria-label={`${isTextTool ? 'Font size' : 'Stroke width'} for ${tool} tool`}
          />
        </label>
      </div>

      <div
        className="svg-draw-canvas-wrap"
        style={
          fullPage
            ? {
                width: displayWidth,
                maxWidth: '100%',
                alignSelf: 'center',
              }
            : undefined
        }
      >
        <SvgDrawCanvas
          svgRef={svgRef}
          displayWidth={displayWidth}
          displayHeight={displayHeight}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
        />
        {textPlacement && (
          <input
            className="svg-draw-text-input"
            autoFocus
            type="text"
            value={textPlacement.value}
            style={{
              left: textPlacement.x * scale,
              top: (textPlacement.y - toolSettings.text.size * 0.9) * scale,
              height: toolSettings.text.size * 1.2 * scale,
              fontSize: toolSettings.text.size * scale,
              color: toolSettings.text.color,
            }}
            onChange={(e) =>
              setTextPlacement((p) => ({ ...p, value: e.target.value }))
            }
            onKeyDown={handleTextKeyDown}
            onBlur={commitTextPlacement}
            placeholder="type…"
          />
        )}
      </div>

      <SvgDrawSyntaxPreview />
    </div>
  );

  if (!fullPage) return overlay;

  return (
    <div className="svg-draw-backdrop">
      {overlay}
    </div>
  );
};

export default SvgDrawOverlay2D;
