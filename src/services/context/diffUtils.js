// Minimal line-diff utilities for turning an edit into SEARCH/REPLACE hunks.
// Shared by toolExecutor (records minimal applied edits) and
// retrievalOrchestrator (synthesizes minimal code blocks). Hunks are produced
// so that:
//   - each hunk is a contiguous region of change (insert/delete/replace),
//   - a pure insertion NEVER yields an empty oldString (downstream consumers
//     match via indexOf, which would anchor an empty search at position 0 and
//     corrupt the file) — insertions are anchored to a unique neighboring
//     run of lines,
//   - whole-file rewrites are returned as a single full-content hunk (a real
//     diff, never an echo of a model-supplied block).

// Cap the LCS DP table to avoid catastrophic O(n*m) allocation for large
// files. 2M entries ≈ 8 MB (Int32Array) — a safe main-thread budget.
// Files exceeding this fall back to a simple prefix/suffix diff that still
// produces valid SEARCH/REPLACE hunks without the allocation.
const MAX_DP_ENTRIES = 2_000_000;

function lineDiff(beforeLines, afterLines) {
  const n = beforeLines.length;
  const m = afterLines.length;
  const dp = new Int32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const idx = i * (m + 1) + j;
      if (beforeLines[i] === afterLines[j]) {
        dp[idx] = dp[(i + 1) * (m + 1) + j + 1] + 1;
      } else {
        const keep = dp[(i + 1) * (m + 1) + j];
        const take = dp[i * (m + 1) + j + 1];
        dp[idx] = keep >= take ? keep : take;
      }
    }
  }
  return dp;
}

// Fallback diff for files too large for the O(n*m) LCS table. Finds the
// common prefix/suffix and returns a single hunk covering the changed region.
// Produces valid SEARCH/REPLACE hunks without the Int32Array allocation.
function simpleDiff(beforeLines, afterLines) {
  let prefixLen = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefixLen < minLen && beforeLines[prefixLen] === afterLines[prefixLen]) {
    prefixLen++;
  }
  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    beforeLines[beforeLines.length - 1 - suffixLen] === afterLines[afterLines.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }
  const oldLines = beforeLines.slice(prefixLen, beforeLines.length - suffixLen);
  const newLines = afterLines.slice(prefixLen, afterLines.length - suffixLen);
  if (oldLines.length === 0 && newLines.length === 0) return [];
  return [{ oldString: oldLines.join('\n'), newString: newLines.join('\n') }];
}

function countOccurrences(haystack, anchorLines) {
  const needle = anchorLines.join('\n');
  // An empty needle matches at EVERY position and indexOf('', pos + 1) always
  // advances without ever returning -1: an INFINITE LOOP (measured — the app
  // froze when an inserted hunk's first anchor line was blank, which happens
  // whenever code is inserted after a blank line). Callers only test
  // uniqueness, so report "never unique".
  if (needle.length === 0) return Infinity;
  let count = 0;
  let pos = haystack.indexOf(needle);
  while (pos !== -1) {
    count++;
    if (count > 2) return count; // callers only test uniqueness — stop early
    pos = haystack.indexOf(needle, pos + 1);
  }
  return count;
}

// Grow an anchor around a pure insertion so the resulting SEARCH block matches
// uniquely. Anchor above the insert point when possible (preceding lines),
// otherwise anchor below it (following lines, e.g. top-of-file inserts).
// Whitespace-only anchors are skipped: they join to an empty needle, which is
// never unique (and was the infinite loop). The haystack is joined once —
// countOccurrences runs per candidate anchor length.
function anchorInsert(beforeLines, insertLineIndex, insertedLines) {
  const haystack = beforeLines.join('\n');
  const isBlank = (ls) => ls.every((l) => l.trim().length === 0);
  if (insertLineIndex > 0) {
    let len = 1;
    while (len <= insertLineIndex) {
      const anchor = beforeLines.slice(insertLineIndex - len, insertLineIndex);
      if (!isBlank(anchor) && countOccurrences(haystack, anchor) === 1) {
        return { search: anchor, replace: [...anchor, ...insertedLines] };
      }
      len++;
    }
  } else {
    let len = 1;
    while (len <= beforeLines.length) {
      const anchor = beforeLines.slice(0, len);
      if (!isBlank(anchor) && countOccurrences(haystack, anchor) === 1) {
        return { search: anchor, replace: [...insertedLines, ...anchor] };
      }
      len++;
    }
  }
  return null;
}

export function diffToHunks(before, after) {
  const t0 = Date.now();
  const hunks = diffToHunksInner(before, after);
  const took = Date.now() - t0;
  // Visibility for any remaining slow path: this runs on the main thread
  // after every successful edit, so a slow diff would read as an app freeze.
  if (took > 250) {
    console.warn(`[diffToHunks] slow: ${took}ms for ${before.length} -> ${after.length} chars (${hunks.length} hunks)`);
  }
  return hunks;
}

// Compact change regions for freshness notices: [{ lineStart, lineEnd, added,
// removed, preview }] capped at `maxRegions`. Lets a harness tell the model
// WHICH lines changed so it can re-read a 50-line window instead of the whole
// file — or skip the re-read entirely when the preview suffices. A missing
// `before` (new file) yields a single whole-file region.
export function summarizeChangeRegions(before, after, maxRegions = 3) {
  const afterLines = String(after ?? '').split('\n');
  if (before == null || before === '') {
    if (after == null || after === '') return [];
    return [{
      lineStart: 1,
      lineEnd: afterLines.length,
      added: afterLines.length,
      removed: 0,
      preview: afterLines.slice(0, 3).map((l) => `+ ${l}`).join('\n').slice(0, 200),
      newFile: true,
    }];
  }
  if (before === after) return [];
  const beforeText = String(before);
  const hunks = diffToHunksInner(beforeText, String(after ?? ''));
  if (hunks.length === 0) return [];
  const regions = [];
  for (const hunk of hunks) {
    if (regions.length >= maxRegions) break;
    const idx = beforeText.indexOf(hunk.oldString);
    const lineStart = idx === -1 ? 1 : beforeText.slice(0, idx).split('\n').length;
    const oldLineCount = hunk.oldString.split('\n').length;
    const newLineCount = hunk.newString.split('\n').length;
    const preview = hunk.newString
      .split('\n')
      .slice(0, 3)
      .map((l) => `+ ${l}`)
      .join('\n')
      .slice(0, 200);
    regions.push({
      lineStart,
      lineEnd: lineStart + oldLineCount - 1,
      added: newLineCount,
      removed: oldLineCount,
      preview,
    });
  }
  return regions;
}

function diffToHunksInner(before, after) {
  if (before === after) return [];
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  if (beforeLines.length === 0 || afterLines.length === 0) {
    return [{ oldString: before, newString: after }];
  }
  if (beforeLines.length * afterLines.length > MAX_DP_ENTRIES) {
    return simpleDiff(beforeLines, afterLines);
  }
  const dp = lineDiff(beforeLines, afterLines);
  const m = afterLines.length;
  const hunks = [];
  let i = 0;
  let j = 0;
  let search = [];
  let replace = [];
  const flush = () => {
    if (search.length === 0 && replace.length === 0) return;
    if (search.length === 0) {
      const anchored = anchorInsert(beforeLines, i, replace);
      if (anchored) {
        hunks.push({ oldString: anchored.search.join('\n'), newString: anchored.replace.join('\n') });
      }
    } else {
      hunks.push({ oldString: search.join('\n'), newString: replace.join('\n') });
    }
    search = [];
    replace = [];
  };
  while (i < beforeLines.length || j < afterLines.length) {
    if (i < beforeLines.length && j < afterLines.length && beforeLines[i] === afterLines[j]) {
      flush();
      i++;
      j++;
      continue;
    }
    const keep = i < beforeLines.length ? dp[(i + 1) * (m + 1) + j] : -1;
    const take = j < afterLines.length ? dp[i * (m + 1) + j + 1] : -1;
    if (i < beforeLines.length && (j >= afterLines.length || keep >= take)) {
      search.push(beforeLines[i]);
      i++;
    } else if (j < afterLines.length) {
      replace.push(afterLines[j]);
      j++;
    }
  }
  flush();
  return hunks;
}

// Render minimal SEARCH/REPLACE hunks as a fenced, file-labeled code block.
// Single source of truth for patch building — shared by retrievalOrchestrator
// (synthesizing patches from edit/write tool results) and SpaceChat (converting
// a model's full-file block into a targeted diff). Same format that
// applySearchReplace (githubPushService) consumes.
export function buildSearchReplaceBlock(original, modified, filePath) {
  if (!original || !modified || original === modified) return null;
  const hunks = diffToHunks(original, modified);
  if (hunks.length === 0) return null;
  const origLines = original.split('\n');
  const blocks = hunks.map(h => {
    const idx = original.indexOf(h.oldString);
    let contextBefore = '';
    let contextAfter = '';
    if (idx !== -1) {
      const lineBefore = original.slice(0, idx).split('\n').length;
      contextBefore = lineBefore > 1 ? origLines[lineBefore - 2] : '';
      const lineAfter = lineBefore - 1 + h.oldString.split('\n').length;
      contextAfter = lineAfter < origLines.length ? origLines[lineAfter] : '';
    }
    return {
      search: h.oldString,
      replace: h.newString,
      contextBefore,
      contextAfter,
    };
  });
  const ext = filePath.split('.').pop() || 'txt';
  const patchParts = blocks.map(b => {
    const lines = [];
    if (b.contextBefore) lines.push(` ${b.contextBefore}`);
    lines.push(`<<<<<<< SEARCH`);
    lines.push(b.search);
    lines.push(`=======`);
    lines.push(b.replace);
    lines.push(`>>>>>>> REPLACE`);
    if (b.contextAfter) lines.push(` ${b.contextAfter}`);
    return lines.join('\n');
  });
  return `\`\`\`${ext}:${filePath}\n${patchParts.join('\n\n')}\n\`\`\``;
}
