// ---------------------------------------------------------------------------
// HtmlAlignBar — alignment/distribution row shown while elements are selected.
//
// With a single selection the align buttons operate against the page canvas;
// with multiple selections they align the elements to each other (their
// bounding box). Distribute buttons need three or more selected elements.
// Fully store-driven — the overlay just mounts it above the stage.
// ---------------------------------------------------------------------------

import { memo, useCallback } from 'react';
import useHtmlBuilderStore from '../../stores/htmlBuilderStore';

const ALIGN_ACTIONS = [
  { mode: 'left', label: '⇤', title: 'Align left edges' },
  { mode: 'hcenter', label: '⇔', title: 'Center horizontally' },
  { mode: 'right', label: '⇥', title: 'Align right edges' },
  { mode: 'top', label: '⇧', title: 'Align top edges' },
  { mode: 'vcenter', label: '⇕', title: 'Center vertically' },
  { mode: 'bottom', label: '⇩', title: 'Align bottom edges' },
];

const HtmlAlignBar = memo(function HtmlAlignBar() {
  const count = useHtmlBuilderStore((s) => s.selectedElementIds.length);
  const align = useCallback((mode) => {
    useHtmlBuilderStore.getState().alignSelection(mode);
  }, []);
  const distribute = useCallback((axis) => {
    useHtmlBuilderStore.getState().distributeSelection(axis);
  }, []);
  if (!count) return null;
  return (
    <div className="hbo-align-bar">
      <span className="hbo-align-title">
        {count > 1 ? `${count} selected` : 'Align to page'}
      </span>
      {ALIGN_ACTIONS.map((a) => (
        <button
          key={a.mode}
          type="button"
          className="hbo-align-btn"
          title={a.title}
          onClick={() => align(a.mode)}
        >
          {a.label}
        </button>
      ))}
      {count > 2 && (
        <>
          <button
            type="button"
            className="hbo-align-btn"
            title="Distribute horizontally"
            onClick={() => distribute('h')}
          >
            ⬌
          </button>
          <button
            type="button"
            className="hbo-align-btn"
            title="Distribute vertically"
            onClick={() => distribute('v')}
          >
            ⬍
          </button>
        </>
      )}
    </div>
  );
});

export default HtmlAlignBar;
