// Diagram blocks are fenced as ```faerie (new) or ```merfolk (legacy, still
// accepted so previously saved markdown keeps parsing). An optional quoted
// title may follow the fence language before the newline.
const FAERIE_BLOCK_REGEX = /```(?:merfolk|faerie)[^\n]*\n([\s\S]*?)```/g;

export function extractFaerieBlocks(text) {
  if (!text) return [];
  const blocks = [];
  let match;
  while ((match = FAERIE_BLOCK_REGEX.exec(text)) !== null) {
    if (match[1] && match[1].trim()) {
      blocks.push(match[1].trim());
    }
  }
  return blocks;
}

export function hasFaerieBlocks(text) {
  if (!text) return false;
  return FAERIE_BLOCK_REGEX.test(text);
}
