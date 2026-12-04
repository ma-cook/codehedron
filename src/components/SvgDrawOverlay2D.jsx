import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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

const SvgDrawOverlay2D = ({ fullPage = false } = {}) => {
  // Store slices (narrow selectors keep redraws cheap while drawing).
  const tool = useSvgDrawStore((s) => s.tool);
  const toolSettings = useSvgDrawStore((s) => s.toolSettings);
  const elements = useSvgDrawStore((s) => s.elements);
  const draft = useSvgDrawStore((s) => s.draft);
  const canvasSize = useSvgDrawStore((s) => s.canvasSize);
  const historyLen = useSvgDrawStore((s) => s.history.length);
  const futureLen = useSvgDrawStore((s) => s.future.length);
  const editorTargetPlaneId = useSvgDrawStore((s) => s.editorTargetPlaneId);
  const closeEditor = useSvgDrawStore((s) => s.closeEditor);

  const setTool = useSvgDrawStore((s) => s.setTool);
  const setToolColor = useSvgDrawStore((s) => s.setToolColor);
  const setToolSize = useSvgDrawStore((s) => s.setToolSize);
  const beginElement = useSvgDrawStore((s) => s.beginElement);
  const updateDraft = useSvgDrawStore((s) => s.updateDraft);
  const commitDraft = useSvgDrawStore((s) => s.commitDraft);
  const addTextElement = useSvgDrawStore((s) => s.addTextElement);
  const undo = useSvgDrawStore((s) => s.undo);
  const redo = useSvgDrawStore((s) => s.redo);
  const clearAll = useSvgDrawStore((s) => s.clearAll);

  // Local UI state
  const [colorPopopen, setColorPopopen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [textPlacement, setTextPlacement] = useState(null); // { x, y, value }
  const [saving, setSaving] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window === 'undefined' ? 1024 : window.innerWidth
  );

  const svgRef = useRef(null);
  // rAF-batched commit pipeline for the active stroke (dragSession).
  const dragSessionRef = useRef(null);

  const settings = toolSettings[tool];
  const isTextTool = tool === 'text';
  const sizeRange = isTextTool ? SIZE_RANGE.text : SIZE_RANGE.stroke;

  const displayWidth = fullPage
    ? Math.min(900, Math.max(220, Math.round(viewportWidth * 0.68)))
    : CANVAS_DISPLAY_WIDTH;
  const scale = displayWidth / canvasSize.width;
  const displayHeight = Math.round(canvasSize.height * scale);

  // Live SVG syntax: committed + in-progress draft, serialized through the
  // canonical svgBuilder so the preview is exactly what gets saved.
  const svgSyntax = useMemo(
    () => buildSvgDocument(draft ? [...elements, draft] : elements, canvasSize),
    [elements, draft, canvasSize]
  );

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
      setDragging(true);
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
          setDragging(false);
          commitDraft();
        },
      });
      dragSessionRef.current.begin();
    },
    [toCanvasPoint, isTextTool, beginElement, updateDraft, commitDraft]
  );

  // Pointer capture keeps move/up events on the canvas; the session no-ops
  // while inactive, so these handlers forward events unconditionally.
  const handlePointerMove = useCallback(
    (e) => {
      if (!dragging) return;
      dragSessionRef.current?.move(e);
    },
    [dragging]
  );

  const handlePointerUp = useCallback(
    (e) => {
      if (!dragging) return;
      dragSessionRef.current?.end(e);
    },
    [dragging]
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

  useEffect(() => {
    const onKeyDown = (e) => {
      const dialog = useDialogStore.getState();
      if (dialog.promptState || dialog.confirmState) return;
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if ((key === 'z' && e.shiftKey) || key === 'y') {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [undo, redo]);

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

  const renderToolButton = ({ key, glyph, label }) => (
    <button
      key={key}
      type="button"
      className={`svg-draw-tool-btn${tool === key ? ' is-active' : ''}`}
      onClick={() => {
        setColorPopopen(false);
        setTextPlacement(null);
        setTool(key);
      }}
      title={label}
      aria-label={label}
      aria-pressed={tool === key}
    >
      {glyph}
    </button>
  );

  const overlay = (
    <div
      className={`svg-draw-overlay${fullPage ? ' svg-draw-overlay--fullpage' : ''}`}
      role="dialog"
      aria-modal={fullPage ? 'true' : undefined}
      aria-label={fullPage ? 'SVG drawing editor' : undefined}
    >
      <div className="svg-draw-toolbar">
        <div className="svg-draw-tools">{TOOLS.map(renderToolButton)}</div>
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
            disabled={elements.length === 0}
            title="Clear drawing"
            aria-label="Clear drawing"
          >
            ✕
          </button>
          <button
            type="button"
            className="svg-draw-tool-btn svg-draw-save"
            onClick={handleSave}
            disabled={saving || (elements.length === 0 && !draft)}
            title={
              editorTargetPlaneId
                ? 'Save drawing onto the plane'
                : 'Save drawing as an SVG plane in the space'
            }
            aria-label={
              editorTargetPlaneId
                ? 'Save drawing onto the plane'
                : 'Save drawing as an SVG plane in the space'
            }
          >
            {saving ? '…' : '💾'}
          </button>
          {fullPage && (
            <button
              type="button"
              className="svg-draw-tool-btn svg-draw-close"
              onClick={handleClose}
              title="Close editor (Esc)"
              aria-label="Close editor"
            >
              ⨯
            </button>
          )}
        </div>
      </div>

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
        <svg
          ref={svgRef}
          className="svg-draw-canvas"
          width={displayWidth}
          height={displayHeight}
          viewBox={`0 0 ${canvasSize.width} ${canvasSize.height}`}
          style={{ cursor: isTextTool ? 'text' : 'crosshair', touchAction: 'none' }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        >
          <rect
            x={0}
            y={0}
            width={canvasSize.width}
            height={canvasSize.height}
            fill="rgba(255,255,255,0.02)"
          />
          {elements.map((el) => renderSvgElement(el, false))}
          {draft && renderSvgElement(draft, true)}
        </svg>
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
