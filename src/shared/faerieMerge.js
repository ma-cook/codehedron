/**
 * faerieMerge.js — pure, browser-agnostic Faerie markdown merge utilities.
 *
 * Extracted from src/services/githubRepoService.js so the backend scanner can
 * apply diff-only rescan merges in Node without pulling in any DOM/browser
 * dependencies. Contains no imports — safe to bundle from either side.
 */

/**
 * Extract node IDs from a Faerie markdown string.
 * Matches node declarations like  ID{Component: ...}, ID[Function: ...], etc.
 * @param {string} markdown - Faerie markdown (may include code fences)
 * @returns {Set<string>} - Set of node ID strings
 */
export const extractFaerieNodeIds = (markdown) => {
  const nodeIds = new Set();
  // ```faerie (new) or ```merfolk (legacy) diagram blocks; optional title
  // may follow the fence language.
  const content =
    markdown.match(/```(?:faerie|merfolk)[^\n]*\n([\s\S]*?)```/)?.[1] || markdown;
  // Match lines starting with a word-char identifier followed by a bracket type
  const nodePattern = /^(\w+)(?:\{|\[\[|\[|\(\(|<)/gm;
  let match;
  while ((match = nodePattern.exec(content))) {
    nodeIds.add(match[1]);
  }
  return nodeIds;
};

/**
 * Filter new Faerie content so that only truly new node declarations are kept.
 * All connection/arrow lines and comments are always kept.
 * @param {string} newContent - Raw Faerie content (without fences)
 * @param {Set<string>} existingIds - Node IDs already present in the diagram
 * @returns {string} - Filtered Faerie content
 */
export const filterNewFaerieNodes = (newContent, existingIds) => {
  const lines = newContent.split('\n');
  const kept = [];
  const nodePattern = /^(\w+)(?:\{|\[\[|\[|\(\(|<)/;
  // Track IDs seen within the new content itself — in case
  // generateMerfolkMarkdown produced multiple nodes with the same
  // sanitized ID across the changed files.
  const localIds = new Set();
  for (const line of lines) {
    const m = line.match(nodePattern);
    if (m) {
      const id = m[1];
      if (existingIds.has(id) || localIds.has(id)) {
        continue;
      }
      localIds.add(id);
    }
    kept.push(line);
  }
  return kept.join('\n');
};

/**
 * Strip duplicate node declarations from raw Faerie content (no fences).
 * Keeps the first occurrence of each node ID; later declarations are dropped.
 * Connection lines, comments, and blank lines pass through unchanged.
 */
export const deduplicateFaerieNodes = (content) => {
  const lines = content.split('\n');
  const kept = [];
  const seenIds = new Set();
  const nodePattern = /^(\w+)(?:\{|\[\[|\[|\(\(|<)/;
  for (const line of lines) {
    const m = line.match(nodePattern);
    if (m) {
      if (seenIds.has(m[1])) {
        continue;
      }
      seenIds.add(m[1]);
    }
    kept.push(line);
  }
  return kept.join('\n');
};

/**
 * Merge newly generated Faerie entries into an existing Faerie markdown.
 * Duplicate node declarations (by ID) are stripped; new connections are appended.
 * @param {string} existingMarkdown - The full existing Faerie markdown (with fences)
 * @param {string} newMarkdown - The newly generated Faerie markdown (with fences)
 * @returns {string} - Merged Faerie markdown (single code block)
 */
export const mergeFaerieMarkdown = (existingMarkdown, newMarkdown) => {
  // Accept both fences (optional title) on input; merged output is emitted
  // as ```faerie.
  const extractContent = (md) =>
    md.match(/```(?:faerie|merfolk)[^\n]*\n([\s\S]*?)```/)?.[1]?.trimEnd() ||
    md.trimEnd();

  const existingContent = extractContent(existingMarkdown);
  const newRawContent = extractContent(newMarkdown);

  // Deduplicate existing content first (may have accumulated duplicates
  // from previous rescans before the merge fix).
  const cleanExisting = deduplicateFaerieNodes(existingContent);

  const existingIds = extractFaerieNodeIds(existingMarkdown);
  const filteredNew = filterNewFaerieNodes(newRawContent, existingIds);

  // Only append if there is actual new content after filtering
  const trimmed = filteredNew.replace(/^[\s%]*$/gm, '').trim();
  if (!trimmed) {
    return `\`\`\`faerie\n${cleanExisting}\n\`\`\`\n`;
  }

  return `\`\`\`faerie\n${cleanExisting}\n\n%% === Rescan Additions ===\n${filteredNew}\n\`\`\`\n`;
};
