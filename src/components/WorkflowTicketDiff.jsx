import { memo, useMemo } from 'react';
import { computeDiffLines } from '../services/diffLines';

const MAX_DIFF_LINES = 400;

const typeColor = { add: '#4ec9b0', remove: '#f14c4c', same: 'rgba(255,255,255,0.5)' };
const typeBg = { add: 'rgba(78,201,176,0.08)', remove: 'rgba(241,76,76,0.08)', same: 'transparent' };

function WorkflowTicketDiff({ original, proposed }) {
  const lines = useMemo(() => computeDiffLines(original, proposed), [original, proposed]);
  const additions = lines.filter((l) => l.type === 'add').length;
  const deletions = lines.filter((l) => l.type === 'remove').length;
  const truncated = lines.length > MAX_DIFF_LINES;
  const displayLines = truncated ? lines.slice(0, MAX_DIFF_LINES) : lines;

  return (
    <div style={{ fontSize: '11px', marginTop: '6px' }}>
      <div style={{ display: 'flex', gap: '8px', marginBottom: '4px', fontSize: '11px' }}>
        <span style={{ color: '#4ec9b0' }}>+{additions}</span>
        <span style={{ color: '#f14c4c' }}>-{deletions}</span>
        {truncated && (
          <span style={{ color: '#aaa' }}>
            (showing {MAX_DIFF_LINES} of {lines.length} lines)
          </span>
        )}
      </div>
      <pre style={{
        background: 'rgba(0,0,0,0.3)',
        borderRadius: '4px',
        padding: '8px',
        maxHeight: '260px',
        overflowY: 'auto',
        margin: 0,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        lineHeight: '1.4',
      }}>
        {displayLines.map((line, idx) => (
          <div key={idx} style={{ color: typeColor[line.type], background: typeBg[line.type], whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
            <span style={{ userSelect: 'none', opacity: 0.4, display: 'inline-block', width: '16px', textAlign: 'right', marginRight: '8px' }}>
              {line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}
            </span>
            {line.text || ' '}
          </div>
        ))}
      </pre>
    </div>
  );
}

// Memoized — both props are strings, so an expanded ticket re-renders its
// rows without recomputing sibling diffs.
export default memo(WorkflowTicketDiff);
