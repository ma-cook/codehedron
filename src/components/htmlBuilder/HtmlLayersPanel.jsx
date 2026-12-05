// ---------------------------------------------------------------------------
// HtmlLayersPanel — z-order list of the page's elements (top of the right
// rail). Rows are rendered in paint order (topmost element first). Each row
// supports select (shift = additive), one-slot reorder, and hide/lock
// toggles. Hidden elements stay on the canvas at reduced opacity and are
// skipped by the serializer; locked elements cannot be selected or dragged
// from the canvas (only from here).
// ---------------------------------------------------------------------------

import { memo, useCallback } from 'react';
import useHtmlBuilderStore from '../../stores/htmlBuilderStore';

const TYPE_GLYPHS = {
  heading: 'H',
  paragraph: '¶',
  section: '▭',
  shape: '◆',
  divider: '─',
  image: '🖼️',
  button: 'B',
  list: '☰',
  quote: '❝',
  link: '🔗',
  icon: '★',
  spacer: '␣',
  video: '▶',
  embed: '⛶',
};

function elementLabel(el) {
  switch (el.type) {
    case 'heading':
    case 'paragraph':
    case 'button':
    case 'quote':
    case 'link':
      return el.text || el.type;
    case 'list':
      return (el.items && el.items[0]) || 'List';
    case 'image':
      return el.alt || 'Image';
    case 'icon':
      return el.glyph || 'Icon';
    case 'video':
      return 'Video';
    case 'embed':
      return 'Embed';
    default:
      return el.type.charAt(0).toUpperCase() + el.type.slice(1);
  }
}

const HtmlLayersPanel = memo(function HtmlLayersPanel() {
  const elements = useHtmlBuilderStore((s) => s.elements);
  const selectedIds = useHtmlBuilderStore((s) => s.selectedElementIds);

  const select = useCallback((e, el) => {
    e.stopPropagation();
    useHtmlBuilderStore.getState().selectElement(el.id, { additive: e.shiftKey });
  }, []);

  const reorder = useCallback((el, action) => {
    useHtmlBuilderStore.getState().reorderElements([el.id], action);
  }, []);

  const toggleFlag = useCallback((el, key) => {
    const current = useHtmlBuilderStore
      .getState()
      .elements.find((candidate) => candidate.id === el.id);
    if (!current) return;
    useHtmlBuilderStore.getState().updateElement(el.id, { [key]: !current[key] });
  }, []);

  // Paint order = array order; the panel lists topmost first.
  const rows = [...elements].reverse();

  return (
    <div className="hbo-layers">
      <div className="hbo-rail-head">
        <span>Layers</span>
        <span className="hbo-rail-count">{elements.length}</span>
      </div>
      {rows.length === 0 && (
        <div className="hbo-layers-empty">Nothing on the page yet.</div>
      )}
      <div className="hbo-layers-list">
        {rows.map((el) => {
          const selected = selectedIds.includes(el.id);
          return (
            <div
              key={el.id}
              className={[
                'hbo-layer-row',
                selected ? 'active' : '',
                el.hidden ? 'is-hidden' : '',
                el.locked ? 'is-locked' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              <button
                type="button"
                className="hbo-layer-select"
                title={el.hidden ? `${elementLabel(el)} (hidden)` : elementLabel(el)}
                onClick={(e) => select(e, el)}
              >
                <span className="hbo-layer-glyph">{TYPE_GLYPHS[el.type] || '?'}</span>
                <span className="hbo-layer-label">{elementLabel(el)}</span>
              </button>
              <button
                type="button"
                className="hbo-layer-btn"
                title="Move backward (down in z-order)"
                onClick={() => reorder(el, 'backward')}
              >
                ↓
              </button>
              <button
                type="button"
                className="hbo-layer-btn"
                title="Move forward (up in z-order)"
                onClick={() => reorder(el, 'forward')}
              >
                ↑
              </button>
              <button
                type="button"
                className="hbo-layer-btn"
                title={el.hidden ? 'Show element' : 'Hide element'}
                onClick={() => toggleFlag(el, 'hidden')}
              >
                {el.hidden ? '🚫' : '👁️'}
              </button>
              <button
                type="button"
                className="hbo-layer-btn"
                title={el.locked ? 'Unlock element' : 'Lock element'}
                onClick={() => toggleFlag(el, 'locked')}
              >
                {el.locked ? '🔒' : '🔓'}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
});

export default HtmlLayersPanel;
