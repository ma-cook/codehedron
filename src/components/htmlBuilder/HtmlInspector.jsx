// ---------------------------------------------------------------------------
// HtmlInspector — per-element property panel (bottom of the right rail).
//
// Renders for the last-selected element only (returns null with no
// selection). Sections are shown per element type: transform, typography,
// appearance (fills/borders/radius/media), effects and element actions.
// Numeric/text inputs are local-state fields that commit on blur/Enter so
// typing never floods the undo history (one updateElement entry per commit).
// ---------------------------------------------------------------------------

import { memo, useCallback, useEffect, useState } from 'react';
import useHtmlBuilderStore, {
  HTML_BUILDER_FONTS,
  HTML_BUILDER_PRESET_COLORS,
  HTML_BUILDER_RESIZABLE_TYPES,
} from '../../stores/htmlBuilderStore';
import {
  FX_ANIMATION_PRESETS,
  FX_FILTER_PRESETS,
  FX_GLOW_PRESETS,
  FX_TEXT_GLOW_PRESETS,
} from '../../services/htmlMarkupService';

const TEXT_TYPES = ['heading', 'paragraph', 'button', 'list', 'quote', 'link'];
const HREF_TYPES = ['button', 'link'];
const FILL_TYPES = ['section', 'shape'];
const RADIUS_TYPES = ['section', 'shape', 'image', 'button'];

const TYPE_TITLES = {
  section: 'Section',
  shape: 'Shape',
  divider: 'Divider',
  heading: 'Heading',
  paragraph: 'Paragraph',
  list: 'List',
  quote: 'Quote',
  link: 'Link',
  image: 'Image',
  button: 'Button',
  icon: 'Icon',
  spacer: 'Spacer',
  video: 'Video',
  embed: 'Embed',
};

const FONT_WEIGHTS = [
  { value: '', label: 'Weight —' },
  { value: '300', label: 'Light (300)' },
  { value: '400', label: 'Regular (400)' },
  { value: '500', label: 'Medium (500)' },
  { value: '600', label: 'Semibold (600)' },
  { value: '700', label: 'Bold (700)' },
  { value: '800', label: 'Extra bold (800)' },
];

// Numeric field with local draft state; commits on blur/Enter only.
function NumberField({ label, value, min, max, step, onCommit }) {
  const [draft, setDraft] = useState(value == null ? '' : String(value));
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setDraft(value == null ? '' : String(value));
  }, [value, editing]);
  const commit = () => {
    setEditing(false);
    const n = parseFloat(draft);
    if (Number.isFinite(n)) onCommit(n);
    else setDraft(value == null ? '' : String(value));
  };
  return (
    <label className="hbo-ins-field">
      <span>{label}</span>
      <input
        type="number"
        value={draft}
        min={min}
        max={max}
        step={step}
        onChange={(e) => {
          setEditing(true);
          setDraft(e.target.value);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.target.blur();
          }
        }}
      />
    </label>
  );
}

// Text field with local draft state; commits on blur/Enter only.
function TextField({ label, value, placeholder, onCommit }) {
  const [draft, setDraft] = useState(value == null ? '' : value);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setDraft(value == null ? '' : value);
  }, [value, editing]);
  const commit = () => {
    setEditing(false);
    onCommit(draft);
  };
  return (
    <label className="hbo-ins-field hbo-ins-field--wide">
      <span>{label}</span>
      <input
        type="text"
        value={draft}
        placeholder={placeholder}
        onChange={(e) => {
          setEditing(true);
          setDraft(e.target.value);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.target.blur();
          }
        }}
      />
    </label>
  );
}

// Preset swatches + custom color input. `allowTransparent` adds a "no fill"
// swatch that commits the literal 'transparent'.
function ColorField({ label, value, onCommit, allowTransparent }) {
  return (
    <div className="hbo-ins-field hbo-ins-field--wide">
      <span>{label}</span>
      <div className="hbo-ins-swatches">
        {allowTransparent && (
          <button
            type="button"
            className={`hbo-ins-swatch hbo-ins-swatch--none ${
              !value || value === 'transparent' ? 'active' : ''
            }`}
            title="Transparent"
            onClick={() => onCommit('transparent')}
          >
            ∅
          </button>
        )}
        {HTML_BUILDER_PRESET_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            className={`hbo-ins-swatch ${
              (value || '').toLowerCase() === c.toLowerCase() ? 'active' : ''
            }`}
            style={{ background: c }}
            title={c}
            onClick={() => onCommit(c)}
          />
        ))}
        <input
          type="color"
          className="hbo-ins-color-input"
          title="Custom color"
          value={/^#[0-9a-fA-F]{6}$/.test(value || '') ? value : '#000000'}
          onChange={(e) => onCommit(e.target.value)}
        />
      </div>
    </div>
  );
}

function SelectField({ label, value, options, onChange, title }) {
  return (
    <label className="hbo-ins-field" title={title}>
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

const HtmlInspector = memo(function HtmlInspector() {
  const el = useHtmlBuilderStore((s) =>
    s.selectedElementId
      ? s.elements.find((candidate) => candidate.id === s.selectedElementId) || null
      : null
  );

  const patch = useCallback((p) => {
    const id = useHtmlBuilderStore.getState().selectedElementId;
    if (id) useHtmlBuilderStore.getState().updateElement(id, p);
  }, []);

  const setFx = useCallback((key, value) => {
    const id = useHtmlBuilderStore.getState().selectedElementId;
    if (id) useHtmlBuilderStore.getState().setElementStyle(id, { [key]: value });
  }, []);

  // Element-scoped action helper: narrows the selection to this element and
  // runs the store action so duplicate/reorder act on the inspected element
  // even while a larger multi-selection exists.
  const act = useCallback((run) => {
    const s = useHtmlBuilderStore.getState();
    const id = s.selectedElementId;
    if (!id) return;
    s.setSelection([id]);
    run(s);
  }, []);

  if (!el) return null;

  const resizable = HTML_BUILDER_RESIZABLE_TYPES.has(el.type);
  const isText = TEXT_TYPES.includes(el.type);
  const alignValue = el.align || 'left';

  return (
    <div className="hbo-inspector">
      <div className="hbo-rail-head">
        <span>{TYPE_TITLES[el.type] || el.type}</span>
        <span className="hbo-rail-count">properties</span>
      </div>
      <div className="hbo-ins-body" key={el.id}>
        {/* --- transform ---------------------------------------------------- */}
        <div className="hbo-ins-section">
          <div className="hbo-ins-section-title">Transform</div>
          <div className="hbo-ins-grid">
            <NumberField
              label="X"
              value={Math.round(el.x)}
              min={0}
              onCommit={(n) => patch({ x: Math.max(0, n) })}
            />
            <NumberField
              label="Y"
              value={Math.round(el.y)}
              min={0}
              onCommit={(n) => patch({ y: Math.max(0, n) })}
            />
            <NumberField
              label="W"
              value={Math.round(el.width || 0)}
              min={1}
              onCommit={(n) => patch({ width: Math.max(1, n) })}
            />
            {resizable && (
              <NumberField
                label="H"
                value={Math.round(el.height || 0)}
                min={1}
                onCommit={(n) => patch({ height: Math.max(1, n) })}
              />
            )}
          </div>
        </div>

        {/* --- typography --------------------------------------------------- */}
        {isText && (
          <div className="hbo-ins-section">
            <div className="hbo-ins-section-title">Typography</div>
            <div className="hbo-ins-grid">
              <NumberField
                label="Size"
                value={el.fontSize}
                min={1}
                onCommit={(n) => patch({ fontSize: Math.max(1, n) })}
              />
              <SelectField
                label="Weight"
                value={el.fontWeight != null ? String(el.fontWeight) : ''}
                options={FONT_WEIGHTS}
                onChange={(v) => patch({ fontWeight: v ? Number(v) : undefined })}
              />
              <NumberField
                label="Line h."
                value={el.lineHeight}
                min={0}
                step={0.1}
                onCommit={(n) => patch({ lineHeight: n > 0 ? n : undefined })}
              />
              <NumberField
                label="Spacing"
                value={el.letterSpacing}
                step={0.5}
                onCommit={(n) => patch({ letterSpacing: n || undefined })}
              />
            </div>
            <div className="hbo-ins-row">
              <span className="hbo-ins-label">Align</span>
              <div className="hbo-ins-seg">
                {['left', 'center', 'right'].map((a) => (
                  <button
                    key={a}
                    type="button"
                    className={`hbo-ins-seg-btn ${alignValue === a ? 'active' : ''}`}
                    title={`Align ${a}`}
                    onClick={() => patch({ align: a })}
                  >
                    {a === 'left' ? '⇤' : a === 'center' ? '↔' : '⇥'}
                  </button>
                ))}
              </div>
            </div>
            <ColorField
              label="Text color"
              value={el.color}
              onCommit={(c) => patch({ color: c })}
            />
            <SelectField
              label="Font"
              value={el.fontFamily || HTML_BUILDER_FONTS[0].value}
              options={HTML_BUILDER_FONTS}
              onChange={(v) => patch({ fontFamily: v })}
            />
          </div>
        )}

        {/* --- appearance ---------------------------------------------------- */}
        <div className="hbo-ins-section">
          <div className="hbo-ins-section-title">Appearance</div>
          {FILL_TYPES.includes(el.type) && (
            <ColorField
              label="Fill"
              value={el.color}
              allowTransparent
              onCommit={(c) => patch({ color: c })}
            />
          )}
          {el.type === 'shape' && (
            <>
              <div className="hbo-ins-grid">
                <NumberField
                  label="Border"
                  value={el.borderWidth}
                  min={0}
                  onCommit={(n) => patch({ borderWidth: Math.max(0, n) })}
                />
                <SelectField
                  label="Shape"
                  value={el.shape === 'ellipse' ? 'ellipse' : 'rect'}
                  options={[
                    { value: 'rect', label: 'Rectangle' },
                    { value: 'ellipse', label: 'Ellipse' },
                  ]}
                  onChange={(v) => patch({ shape: v })}
                />
              </div>
              <ColorField
                label="Border color"
                value={el.borderColor}
                onCommit={(c) => patch({ borderColor: c })}
              />
            </>
          )}
          {RADIUS_TYPES.includes(el.type) && (
            <NumberField
              label="Radius"
              value={el.borderRadius}
              min={0}
              onCommit={(n) => patch({ borderRadius: Math.max(0, n) })}
            />
          )}
          <NumberField
            label="Opacity"
            value={el.opacity != null ? el.opacity : 1}
            min={0}
            max={1}
            step={0.05}
            onCommit={(n) => patch({ opacity: n >= 1 ? undefined : Math.max(0, n) })}
          />
          {el.type === 'image' && (
            <>
              <SelectField
                label="Fit"
                value={el.fit === 'contain' ? 'contain' : 'cover'}
                options={[
                  { value: 'cover', label: 'Cover (fill box)' },
                  { value: 'contain', label: 'Contain (fit box)' },
                ]}
                onChange={(v) => patch({ fit: v })}
              />
              <TextField
                label="Alt text"
                value={el.alt}
                placeholder="Accessibility description"
                onCommit={(v) => patch({ alt: v })}
              />
            </>
          )}
          {el.type === 'icon' && (
            <>
              <TextField
                label="Glyph"
                value={el.glyph}
                placeholder="Paste any emoji or character"
                onCommit={(v) => patch({ glyph: v.trim() || el.glyph })}
              />
              <ColorField
                label="Color"
                value={el.color}
                onCommit={(c) => patch({ color: c })}
              />
            </>
          )}
          {el.type === 'list' && (
            <>
              <div className="hbo-ins-row">
                <span className="hbo-ins-label">Numbered</span>
                <input
                  type="checkbox"
                  checked={!!el.ordered}
                  onChange={(e) => patch({ ordered: e.target.checked })}
                />
              </div>
              <label className="hbo-ins-field hbo-ins-field--wide">
                <span>Items (one per line)</span>
                <textarea
                  className="hbo-ins-items"
                  rows={4}
                  defaultValue={(el.items || []).join('\n')}
                  onBlur={(e) =>
                    patch({
                      items: e.target.value
                        .split('\n')
                        .map((item) => item.trim())
                        .filter(Boolean),
                    })
                  }
                />
              </label>
            </>
          )}
          {el.type === 'quote' && (
            <TextField
              label="Citation"
              value={el.citation}
              placeholder="— Author"
              onCommit={(v) => patch({ citation: v.trim() })}
            />
          )}
          {HREF_TYPES.includes(el.type) && (
            <TextField
              label={el.type === 'button' ? 'Link URL' : 'URL'}
              value={el.href}
              placeholder="https://…"
              onCommit={(v) => patch({ href: v.trim() })}
            />
          )}
          {(el.type === 'video' || el.type === 'embed') && (
            <TextField
              label={el.type === 'video' ? 'Video URL' : 'Embed URL (https)'}
              value={el.src}
              placeholder="https://…"
              onCommit={(v) => patch({ src: v.trim() })}
            />
          )}
        </div>

        {/* --- effects -------------------------------------------------------- */}
        <div className="hbo-ins-section">
          <div className="hbo-ins-section-title">Effects</div>
          <SelectField
            label="Glow"
            value={typeof el.fx?.glow === 'string' ? el.fx.glow : ''}
            options={FX_GLOW_PRESETS}
            onChange={(v) => setFx('glow', v)}
            title="Box shadow glow (uses the element color)"
          />
          {isText && (
            <SelectField
              label="Text glow"
              value={typeof el.fx?.textGlow === 'string' ? el.fx.textGlow : ''}
              options={FX_TEXT_GLOW_PRESETS}
              onChange={(v) => setFx('textGlow', v)}
              title="Text shadow glow (text elements)"
            />
          )}
          <SelectField
            label="Filter"
            value={typeof el.fx?.filter === 'string' ? el.fx.filter : ''}
            options={FX_FILTER_PRESETS}
            onChange={(v) => setFx('filter', v)}
            title="CSS filter preset"
          />
          <SelectField
            label="Animate"
            value={typeof el.fx?.animation === 'string' ? el.fx.animation : ''}
            options={FX_ANIMATION_PRESETS}
            onChange={(v) => setFx('animation', v)}
            title="Animation preset (shine sweep / marching dash paint ::after overlays)"
          />
          <button
            type="button"
            className="hbo-ins-clear-fx"
            onClick={() => patch({ fx: {} })}
            title="Remove all effects from this element"
          >
            Clear effects
          </button>
        </div>

        {/* --- actions -------------------------------------------------------- */}
        <div className="hbo-ins-section">
          <div className="hbo-ins-section-title">Actions</div>
          <div className="hbo-ins-actions">
            <button type="button" onClick={() => act((s) => s.duplicateSelection())}>
              Duplicate
            </button>
            <button type="button" onClick={() => act((s) => s.reorderElements([el.id], 'front'))}>
              Front
            </button>
            <button type="button" onClick={() => act((s) => s.reorderElements([el.id], 'back'))}>
              Back
            </button>
            <button
              type="button"
              onClick={() => patch({ locked: !el.locked })}
              title={el.locked ? 'Unlock this element' : 'Lock this element'}
            >
              {el.locked ? 'Unlock' : 'Lock'}
            </button>
            <button
              type="button"
              onClick={() => patch({ hidden: !el.hidden })}
              title={el.hidden ? 'Show this element' : 'Hide this element'}
            >
              {el.hidden ? 'Show' : 'Hide'}
            </button>
            <button
              type="button"
              className="hbo-ins-danger"
              onClick={() => useHtmlBuilderStore.getState().deleteElements([el.id])}
            >
              Delete
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});

export default HtmlInspector;
