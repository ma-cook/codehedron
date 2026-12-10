import { getContentStore, ContentCategory, waitForContentStoreHydration } from './contentStore';
import { fetchFileContent, fetchFileContentDetailed } from '../githubRepoService';
import { fetchStoredMarkdown } from '../storageService';
import {
  isStoragePath,
  isSvgPath,
  isSvgPlaneObject,
  storagePathFromSvgUrl,
  extractSvgDocument,
} from '../objectCodeService';
import { getBase64Store, waitForBase64StoreHydration } from './base64Store';
import { chunkTextWithYield, MAX_INDEXED_FILE_CHARS, joinChunks } from './chunkIndex';
import { getContentStoreWorker, getContentStoreWorkerHealth } from '../../workers/contentStoreWorkerClient';
import useObjectsStore from '../../stores/objectsStore';
import useCodeStore from '../../stores/codeStore';
import usePlanStore from '../../stores/planStore';
import usePlanRunStore from '../../stores/planRunStore';
import useAuthStore from '../../stores/authStore';
import { completeTaskApi } from '../planApiService';
import { notifyFileEdited } from '../fileChangeService';
import { validateFileImports, matchPlanProvider } from './importValidator';
import { getNodeInfo, getDependencies, findPath, searchNodes, getCommunityInfo, getCommunityNodes, searchCommunities, getLspDefinition, getLspReferences, getLspTypeInfo, getLspCallGraph, getLspOverview } from './graphQuery';
import { computeSubAgentTools } from './toolProvider';
import { SKILL_MANAGEMENT_TOOL_DEFS } from './skillManager';
import { recordFileRead } from './toolState';
import { diffToHunks } from './diffUtils';

const TOOL_TIMEOUT_MS = 20_000;
const DEFAULT_READ_LINES = 8000;
const MAX_READ_LINES = 10000;
const MAX_HITS_PER_FILE = 5;

// Anchor for read_file staleness. Entries persisted before this page load
// (e.g. a content store hydrated from a previous session's IndexedDB) are
// treated as stale: read_file re-fetches them from GitHub once, then
// persistFileContent re-stamps lastUpdated so later reads are served locally.
const SESSION_STAMP = Date.now();

// A store entry is untrustworthy when its lastUpdated predates this page load
// (cross-session staleness) or when the joined chunk text drifts from the
// entry's totalChars — the signature of the legacy chunk-id collision bug
// where chunks from one file were served under another entry's id (wrong-file
// text like a lockfile's JSON for a source file), or of duplicated/missing
// chunks. joinChunks is byte-exact on indexed chunks, so any drift >1% means
// corruption; legitimate entries always rejoin to exactly totalChars.
function storeReadSuspect(entry, joinedText) {
  if (!entry || !joinedText) return true;
  if ((entry.lastUpdated || 0) < SESSION_STAMP) return true;
  const totalChars = entry.totalChars || joinedText.length;
  return totalChars > 0 && Math.abs(joinedText.length - totalChars) / totalChars > 0.01;
}

// Whole-file rewrite guard for the edit tool. An oldString that covers the
// bulk of a file (or more than an absolute line budget) means the model is
// regenerating the file instead of making a targeted edit — refuse it so the
// rewrite can never be applied. Files at or below MIN_EDIT_CAP_FILE_LINES are
// exempt (a full rewrite of a tiny file is legitimate and harmless).
const MAX_EDIT_OLD_LINES = 200;
const MAX_EDIT_OLD_RATIO = 0.5;
const MIN_EDIT_CAP_FILE_LINES = 40;

// Returns a refusal result when the oldString would rewrite most of the file,
// or null when the edit is acceptably targeted.
function refuseWholeFileEdit(content, cleanedOldString, filePath) {
  const fileLineCount = content.split('\n').length;
  if (fileLineCount <= MIN_EDIT_CAP_FILE_LINES) return null;
  const oldLineCount = cleanedOldString.split('\n').length;
  if (oldLineCount > MAX_EDIT_OLD_LINES || oldLineCount / fileLineCount > MAX_EDIT_OLD_RATIO) {
    return {
      success: false,
      content: `edit refused: oldString spans ${oldLineCount}/${fileLineCount} lines of ${filePath} — this is a whole-file rewrite, not a targeted edit. A file this large never fits fully in context, so a whole-file oldString means you are reconstructing from memory instead of editing real content. Read the exact region you need to change first with read_file("${filePath}", offset=<line>, limit=<50-200>) and copy its output verbatim as oldString. Make several small, targeted edits (one function or block per edit call) rather than one big one.`,
    };
  }
  return null;
}

const normalizePath = (p) => (p || '').replace(/^\.\//, '').replace(/\\/g, '/');

// Models occasionally HTML-escape tool-call arguments (measured: a
// search_code pattern "AI &amp;" missing the literal "Chat & AI" button label
// it was looking for, sending exploration down a long detour). Unescape the
// common entities before the pattern meets the corpus text. &amp; is
// replaced last so a double-encoded "&amp;lt;" decodes to "&lt;", not "<".
const HTML_ENTITY_REPLACEMENTS = [
  [/&lt;/g, '<'],
  [/&gt;/g, '>'],
  [/&quot;/g, '"'],
  [/&#0?39;/g, "'"],
  [/&apos;/g, "'"],
  [/&#x2F;/gi, '/'],
  [/&amp;/g, '&'],
];
function unescapeHtmlEntities(value) {
  let out = String(value ?? '');
  for (const [re, replacement] of HTML_ENTITY_REPLACEMENTS) out = out.replace(re, replacement);
  return out;
}

// SVG documents are read/edited as their `<svg>…</svg>` body: storage uploads
// may wrap the document in an XML prolog or trailing newline, and the code
// workspace applies the same extraction, so oldStrings line up on both sides.
const svgAware = (filePath, text) => (isSvgPath(filePath) ? extractSvgDocument(text) : text);

// Last-resort read source mirroring buildRepoCorpus's fallback: the per-space
// repoFileContents map (restored from IndexedDB on load). It is the same
// corpus search_code/grep scan via the worker, so consulting it keeps reads
// consistent with search even when the content store itself has no `repo:`
// entries for the session (e.g. the store was never populated because the
// repo selection was lost, but the cache survived).
export function repoFileContentFor(filePath) {
  try {
    const contents = useCodeStore.getState().repoFileContents;
    const hit = contents ? contents[filePath] : null;
    return typeof hit === 'string' && hit.length > 0 ? hit : null;
  } catch {
    return null;
  }
}

// Serve a path from the cached repoFileContents map and re-persist it into the
// content store (self-heal) so later rounds hit the store. Returns the
// svgAware'd text (matching the GitHub-fetch branches, which also persist
// svgAware'd content) or null when the cache has no copy.
async function memContentFallback(storeId, filePath) {
  const hit = repoFileContentFor(filePath);
  if (!hit) return null;
  try {
    await persistFileContent(storeId, filePath, svgAware(filePath, hit));
  } catch { /* self-heal is best-effort */ }
  return svgAware(filePath, hit);
}

// Human-readable result for a detailed fetch failure, or null when the fetch
// genuinely reported the file missing (callers then keep the classic
// "File not found" message).
function fetchFailureMessage(path, reason) {
  if (reason === 'rate-limited') {
    return `Error: GitHub is rate-limited for ${path} and no cached copy is available. Wait briefly and retry, or rely on other reads.`;
  }
  if (reason === 'timeout') {
    return `Error: GitHub was unresponsive for ${path} and no cached copy is available. Retry shortly.`;
  }
  if (reason === 'error') {
    return `Error: could not fetch ${path} from GitHub (proxy or network failure) and no cached copy is available. Retry shortly.`;
  }
  return null;
}

// A file can exist in the repository tree yet be absent from every content
// source: text assets (stylesheets, markup, data, docs) were excluded from
// the corpus until the scan classifiers learned them, so spaces scanned
// before that hold trees advertising files no read can serve. Say so
// instead of a bare "File not found" — the model otherwise burns rounds
// re-trying paths that list_files itself listed.
function notIndexedMessage(path, fileTree) {
  if (!fileTree || !fileTree.includes(path)) return null;
  return `${path} exists in the repository tree but is not in the content index — it was not fetched when this space was scanned (text assets such as stylesheets, markup and data files are indexed at scan time). Ask the user to rescan the repository to index it, or locate what you need in the files that ARE indexed.`;
}

// Resolve the Git ref to pin every GitHub fetch to. Callers thread the space's
// scanned commit SHA through githubContext.commitSha so reads/edit/write and the
// pre-run refresh all re-anchor to the SAME commit the search index was built
// from — otherwise fetchFileContent silently falls back to the module-global
// repoRefSha (last scan/rescan in the tab), which routinely points at a
// different commit and makes search line numbers disagree with reads.
const repoRefOf = (githubContext) => githubContext?.commitSha || undefined;

/**
 * Build the full-text search corpus (filePath → text) for search_code/grep.
 * Prefers the worker-backed content store (the source of truth). If it holds
 * no "repo:" entries — e.g. right after a reload before the worker finishes,
 * or when the cached repo context was saved without contents (the old
 * "407 files, 0 contents" bug) — it falls back to the in-memory
 * repoFileContents map so searches don't silently report "no matches" for
 * symbols that actually exist.
 *
 * The repoFileContents-derived corpus is memoized per reference: it is stable
 * across calls, so concurrent search_code/grep rounds share the build instead
 * of re-scanning it. Store-backed entries are always rebuilt (cheap — it just
 * concatenates each entry's chunks).
 */
let _fileContentsRef = null;
let _fileContentsCorpus = null;

function buildRepoCorpus(store, codeStoreState) {
  const corpus = new Map();
  let repoEntries = 0;
  for (const [id, entry] of store.entries) {
    // totalChars guard also covers entries persisted before the oversized flag
    // existed (a multi-MB file chunked by an older session).
    if (id.startsWith('repo:')
      && (entry.totalChars || 0) <= MAX_INDEXED_FILE_CHARS
      && !entry.chunks?.some((c) => c.oversized)) {
      const text = joinChunks(entry.chunks);
      if (text) corpus.set(id.slice(5), text);
      repoEntries++;
    }
  }
  if (repoEntries === 0) {
    const contents = codeStoreState?.repoFileContents;
    if (contents && contents !== _fileContentsRef) {
      _fileContentsRef = contents;
      _fileContentsCorpus = new Map();
      for (const [filePath, content] of Object.entries(contents)) {
        // Skip oversized files — scanning them on the main thread blocks the UI.
        if (content && content.length <= MAX_INDEXED_FILE_CHARS) {
          _fileContentsCorpus.set(filePath, content);
        }
      }
    }
    if (_fileContentsCorpus && _fileContentsCorpus.size > 0) {
      for (const [filePath, content] of _fileContentsCorpus) corpus.set(filePath, content);
      console.warn(`[search] Content store empty — fell back to in-memory repoFileContents (${_fileContentsCorpus.size} files)`);
    }
  }
  return corpus;
}

/**
 * Reference to the repoFileContents map already handed to the worker. Sending
 * it again on every search would re-structured-clone the whole corpus on the
 * main thread for nothing; the reference only changes when the repo contents
 * actually change (repo switch / refetch).
 */
let _sentRepoContentsRef = null;
let _workerCooldownUntil = 0;
const WORKER_PING_TIMEOUT_MS = 8000;
const WORKER_SEARCH_TIMEOUT_MS = 25000;
const WORKER_RETRY_AFTER_MS = 15000;

/**
 * Run a full-text search in the content-store worker so a large repo corpus
 * is scanned off the main thread. The worker indexes the in-memory
 * repoFileContents on demand if its store is missing them (e.g. the code-gen
 * flow fetched contents while population was still in flight). Returns null
 * when the worker can't serve this search, which signals the caller to fall
 * back to the main-thread scan.
 *
 * A Comlink call to a dead/unresponsive worker never settles, so every round
 * trip is bounded by a timeout race. A slow worker (its one-time on-demand
 * index of a large repo can exceed the timeout) is NOT latched off forever —
 * that previously turned a single slow round into a permanent main-thread
 * scan for the whole session. Instead we enter a short cooldown and retry the
 * worker afterwards, by which time its index is ready and searches are fast.
 */
async function searchInWorker(rawPattern, codeStoreState, extra = {}) {
  if (Date.now() < _workerCooldownUntil) return null;
  try {
    const worker = getContentStoreWorker();
    const pingStartedAt = Date.now();
    await Promise.race([
      worker.ping(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('worker health check timed out')), WORKER_PING_TIMEOUT_MS)
      ),
    ]);
    console.log(`[search] worker ping ok in ${Date.now() - pingStartedAt}ms, heartbeatAgeMs=${getContentStoreWorkerHealth().lastHeartbeatAgeMs}`);
    const payload = { pattern: rawPattern, ...extra };
    const repoFileContents = codeStoreState?.repoFileContents;
    if (repoFileContents && repoFileContents !== _sentRepoContentsRef) {
      _sentRepoContentsRef = repoFileContents;
      payload.repoFileContents = repoFileContents;
    }
    const searchStartedAt = Date.now();
    const hits = await Promise.race([
      worker.search(payload),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('worker search timed out')), WORKER_SEARCH_TIMEOUT_MS)
      ),
    ]);
    console.log(`[search] worker search done in ${Date.now() - searchStartedAt}ms`);
    if (hits === null) return null; // worker has no corpus → caller scans main thread
    return hits || [];
  } catch (err) {
    _workerCooldownUntil = Date.now() + WORKER_RETRY_AFTER_MS;
    console.warn('[search] Content-store worker unavailable, scanning on main thread:', err.message, `heartbeatAgeMs=${getContentStoreWorkerHealth().lastHeartbeatAgeMs}`);
    return null;
  }
}

const appliedEdits = new Map();

// Per-edit records of every successfully applied edit, in application order.
// Used by the orchestrator to synthesize minimal SEARCH/REPLACE patches for
// files whose pre-edit original content wasn't cached (so the harness never has
// to fall back to emitting a whole-file block).
const appliedEditRecords = [];

// Full post-edit content per file, captured when the edit/write tool persists.
// The push/apply pass uses these as authoritative proposals - re-deriving the
// content by applying SEARCH/REPLACE against a GitHub snapshot can reject valid
// hunks whenever that snapshot is not the exact commit the harness edited
// against (diagramCommitSha lags HEAD, cache is stale, etc).
const editedFileSnapshots = new Map();

// Files the write tool CREATED this run (they passed the exists-checks).
// The synthetic-block pass must emit these as full-content blocks without
// any baseline diffing: the write tool mirrors new files into the per-space
// repoFileContents cache and cached file tree, so a baseline lookup finds
// the file's own fresh content and wrongly concludes "no net change" —
// which made every write-created file invisible to PR delivery.
const createdFilePaths = new Set();

// Last successful edit's 1-based line, keyed by normalized filePath. Used to
// disambiguate exact matches that appear more than once: the model is most
// likely continuing to work near its most recent edit in that file.
const lastEditLines = new Map();

async function persistFileContent(storeId, filePath, content) {
    const store = getContentStore();
    const base64Store = getBase64Store();

    const existing = store.entries.get(storeId);
    if (existing) {
      for (const chunk of existing.chunks) {
        for (const kw of chunk.keywords) {
          const set = store.invertedIndex.get(kw);
          if (set) {
            set.delete(chunk.id);
            if (set.size === 0) store.invertedIndex.delete(kw);
          }
        }
      }
      // Delete the entry's old chunk text from the flat Base64Store map too -
      // a file that shrinks or is rewritten otherwise leaves orphaned chunk
      // entries behind whose stale text can resurface through fallback
      // lookups (the cross-file content-bleed bug class).
      if (base64Store?.encodedChunks) {
        for (const chunk of existing.chunks) {
          base64Store.encodedChunks.delete(chunk.id);
        }
      }
      store.totalChunks -= existing.chunks.length;
    }

    await new Promise(r => setTimeout(r, 0));

    const cfg = { chunkSize: 3000, overlap: 300, delimiter: '\n\n' };
    const chunks = content.length > MAX_INDEXED_FILE_CHARS
      ? [{
          // Oversized file: keep one raw chunk (no chunking/keywords) so storing
          // it never blocks the main thread for seconds; full-text scan skips it.
          id: `${storeId}:chunk-0`,
          text: content,
          startIndex: 0,
          endIndex: content.length,
          keywords: [],
          charCount: content.length,
          oversized: true,
        }]
      : await chunkTextWithYield(content, { ...cfg, idPrefix: storeId }, 10);

    const entry = {
      id: storeId,
      category: ContentCategory.REPO_FILE,
      chunks,
      sourcePath: filePath,
      tags: [],
      lastUpdated: Date.now(),
      totalChars: content.length,
    };

    for (const chunk of chunks) {
      for (const kw of chunk.keywords) {
        if (!store.invertedIndex.has(kw)) store.invertedIndex.set(kw, new Set());
        store.invertedIndex.get(kw).add(chunk.id);
      }
    }

    store.entries.set(storeId, entry);
    store.totalChunks += chunks.length;
    store._persist();

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      base64Store.encodedChunks.set(chunk.id, {
        text: chunk.text,
        meta: {
          entryId: storeId,
          sourcePath: filePath,
          category: ContentCategory.REPO_FILE,
          keywords: chunk.keywords,
          charCount: chunk.charCount,
          byteSize: chunk.text.length,
          startIndex: chunk.startIndex,
          endIndex: chunk.endIndex,
        },
      });
      if (i % 25 === 0) await new Promise(r => setTimeout(r, 0));
    }

    // Integrity probe (content-corruption diagnosis): the chunk store must
    // round-trip the exact content that was handed in. A mismatch means the
    // chunk/overlap/ID machinery corrupted the file in storage - the bug class
    // behind foreign text (e.g. fragments of other files) appearing in
    // read_file output. Logged only on mismatch.
    const rejoined = joinChunks(entry.chunks);
    if (rejoined !== content) {
      let diffIdx = 0;
      const minLen = Math.min(rejoined.length, content.length);
      while (diffIdx < minLen && rejoined[diffIdx] === content[diffIdx]) diffIdx++;
      const ctx = (s) => JSON.stringify(s.slice(Math.max(0, diffIdx - 40), diffIdx + 60));
      console.error(`[persistFileContent] INTEGRITY MISMATCH for ${filePath}: stored ${rejoined.length} chars vs source ${content.length} chars, first diff at ${diffIdx} — stored=${ctx(rejoined)} source=${ctx(content)}`);
    }
}

// Cooperative yield for the main-thread matchers: lets the browser paint
// between scan slices so the 2.5s fuzzy-match budget never reads as a dead
// app. Strategies check elapsed time every iteration and yield every ~15ms.
const matchYield = () => new Promise((r) => setTimeout(r, 0));

function levenshteinDistance(a, b) {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  // Length-delta bound: |len(a) - len(b)| is a lower bound on the edit
  // distance, so when it already dominates the maximum there is no need to
  // allocate the O(len^2) DP matrix — return the bound instead (monotonic and
  // good enough for the fuzzy scorer; the primary guard against the
  // multi-minute main-thread freezes seen on long-line pairs).
  const maxLen = Math.max(a.length, b.length);
  if (Math.abs(a.length - b.length) >= maxLen * 0.6) return maxLen;
  const matrix = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      matrix[i][j] = a[i - 1] === b[j - 1]
        ? matrix[i - 1][j - 1]
        : Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j - 1] + 1);
  return matrix[a.length][b.length];
}

async function lineTrimmedMatch(content, oldString, deadline = Infinity) {
  const contentLines = content.split('\n');
  const searchLines = oldString.split('\n').filter(l => l !== '');
  if (searchLines.length === 0) return null;
  let lastYield = Date.now();
  for (let i = 0; i <= contentLines.length - searchLines.length; i++) {
    if (Date.now() - lastYield > 15) {
      await matchYield();
      lastYield = Date.now();
      if (Date.now() > deadline) return null;
    }
    let matches = true;
    for (let j = 0; j < searchLines.length; j++) {
      if (contentLines[i + j].trim() !== searchLines[j].trim()) { matches = false; break; }
    }
    if (matches) {
      const start = contentLines.slice(0, i).join('\n').length + (i > 0 ? 1 : 0);
      const end = contentLines.slice(0, i + searchLines.length).join('\n').length;
      return { index: start, length: end - start };
    }
  }
  return null;
}

async function blockAnchorMatch(content, oldString, deadline = Infinity) {
  const searchLines = oldString.split('\n').filter(l => l !== '');
  if (searchLines.length < 3) return null;
  const firstLine = searchLines[0].trim();
  const lastLine = searchLines[searchLines.length - 1].trim();
  const contentLines = content.split('\n');
  const n = contentLines.length;
  let lastYield = Date.now();
  // Tight span tolerance: a valid fuzzy match may extend at most 2 lines past
  // the oldString's own length. The old 25%+1 allowance let a near-duplicate
  // block elsewhere in the file match a span that included extra content.
  const maxExtra = 2;
  // span = j - i + 1 must satisfy |span - searchLines.length| <= maxExtra,
  // i.e. j in [i + searchLines.length - maxExtra - 1, i + searchLines.length + maxExtra - 1].
  const jMinBase = searchLines.length - maxExtra - 1;
  const jMaxBase = searchLines.length + maxExtra - 1;

  // Precompute lastLine positions once, then advance a monotonic pointer per
  // start anchor. The old nested `for j` scan was O(n²) whenever the lastLine
  // anchor was absent or rare — a file full of `}` lines (minified bundles)
  // left the edit tool spinning on the fuzzy fallback. This keeps the original
  // semantics exactly (first valid end anchor per start anchor, then break)
  // while running in O(n) for the enumeration.
  const lastPositions = [];
  for (let i = 0; i < n; i++) {
    if (Date.now() - lastYield > 15) {
      await matchYield();
      lastYield = Date.now();
      if (Date.now() > deadline) return null;
    }
    if (contentLines[i].trim() === lastLine) lastPositions.push(i);
  }
  if (lastPositions.length === 0) return null;

  const candidates = [];
  let p = 0;
  for (let i = 0; i < n; i++) {
    if (Date.now() - lastYield > 15) {
      await matchYield();
      lastYield = Date.now();
      if (Date.now() > deadline) return null;
    }
    if (contentLines[i].trim() !== firstLine) continue;
    const jMin = Math.max(i + 2, i + jMinBase);
    const jMax = i + jMaxBase;
    while (p < lastPositions.length && lastPositions[p] < jMin) p++;
    if (p < lastPositions.length && lastPositions[p] <= jMax) {
      candidates.push({ startLine: i, endLine: lastPositions[p] });
    }
  }

  let best = null, bestScore = 0;
  // Cap scored candidates: repetitive files can produce long anchor lists and
  // each block's line-by-line scoring is the expensive part of this strategy.
  const scored = candidates.slice(0, 100);
  for (const c of scored) {
    if (Date.now() - lastYield > 15) {
      await matchYield();
      lastYield = Date.now();
      if (Date.now() > deadline) return null;
    }
    let score = 0, count = 0;
    const maxK = Math.min(searchLines.length - 1, c.endLine - c.startLine);
    for (let k = 1; k < maxK; k++) {
      const a = contentLines[c.startLine + k].trim();
      const b = searchLines[k].trim();
      const maxLen = Math.max(a.length, b.length);
      if (maxLen === 0) continue;
      // levenshtein is O(len^2) per pair; on long lines across many candidates
      // that froze the main thread (measured). Bound it: skip pairs whose
      // length delta already dominates, and use cheap equality for very long
      // lines.
      if (Math.abs(a.length - b.length) >= maxLen * 0.6) continue;
      if (maxLen > 300) {
        if (a === b) { score += 1; count++; }
        continue;
      }
      score += 1 - levenshteinDistance(a, b) / maxLen; count++;
    }
    score = count > 0 ? score / count : 1;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  // Tightened similarity floor (0.65 → 0.92): interior lines must be nearly
  // identical, so a similar-but-different block cannot be substituted for the
  // block the model actually located. This is the guard that stops corrupting
  // edits from landing on the wrong duplicate of a fragment.
  if (!best || bestScore < 0.92) return null;
  const start = contentLines.slice(0, best.startLine).join('\n').length + (best.startLine > 0 ? 1 : 0);
  const end = contentLines.slice(0, best.endLine + 1).join('\n').length;
  return { index: start, length: end - start };
}

async function whitespaceNormalizedMatch(content, oldString, deadline = Infinity) {
  const normalize = (s) => s.replace(/\s+/g, ' ').trim();
  const normOld = normalize(oldString);
  const contentLines = content.split('\n');
  const oldLines = oldString.split('\n');
  let lastYield = Date.now();
  for (let i = 0; i <= contentLines.length - oldLines.length; i++) {
    if (Date.now() - lastYield > 15) {
      await matchYield();
      lastYield = Date.now();
      if (Date.now() > deadline) return null;
    }
    const block = contentLines.slice(i, i + oldLines.length).join('\n');
    if (normalize(block) === normOld) {
      const start = contentLines.slice(0, i).join('\n').length + (i > 0 ? 1 : 0);
      const end = contentLines.slice(0, i + oldLines.length).join('\n').length;
      return { index: start, length: end - start };
    }
  }
  return null;
}

async function indentationFlexibleMatch(content, oldString, deadline = Infinity) {
  const stripIndent = (s) => {
    const lines = s.split('\n');
    const nonEmpty = lines.filter(l => l.trim().length > 0);
    if (nonEmpty.length === 0) return s;
    const minIndent = Math.min(...nonEmpty.map(l => { const m = l.match(/^(\s*)/); return m ? m[1].length : 0; }));
    return lines.map(l => l.trim().length === 0 ? l : l.slice(minIndent)).join('\n');
  };
  const normOld = stripIndent(oldString);
  const contentLines = content.split('\n');
  const oldLines = oldString.split('\n');
  let lastYield = Date.now();
  for (let i = 0; i <= contentLines.length - oldLines.length; i++) {
    if (Date.now() - lastYield > 15) {
      await matchYield();
      lastYield = Date.now();
      if (Date.now() > deadline) return null;
    }
    const block = contentLines.slice(i, i + oldLines.length).join('\n');
    if (stripIndent(block) === normOld) {
      const start = contentLines.slice(0, i).join('\n').length + (i > 0 ? 1 : 0);
      const end = contentLines.slice(0, i + oldLines.length).join('\n').length;
      return { index: start, length: end - start };
    }
  }
  return null;
}

function offsetToLine(content, index) {
  return content.slice(0, index).split('\n').length;
}

/**
 * Numbered, verbatim view of a line range. Used in edit-failure messages so the
 * model can copy the exact current text instead of guessing from compressed
 * context. Line numbers are stripped automatically by the edit tool, so they
 * are safe to include.
 */
function regionText(content, fromLine, toLine) {
  const lines = content.split('\n');
  const from = Math.max(1, fromLine);
  const to = Math.min(lines.length, toLine);
  if (from > to) return '';
  return lines.slice(from - 1, to).map((l, i) => `${from + i}: ${l}`).join('\n');
}

/**
 * F3: Diagnostic-only nearest-region search used when an edit oldString does not
 * match. Returns the verbatim numbered lines around the content line that shares
 * the most distinctive tokens with oldString, so the failure message can show
 * the model the current text to copy. Never applies the edit.
 */
function findNearestRegion(content, oldString) {
  const searchLines = oldString.split('\n').filter(l => l.trim().length > 0);
  if (searchLines.length === 0) return null;
  // Caps: this is a diagnostic-only helper on the edit not-found path, and it
  // runs on the main thread — an unguarded scan over polluted/large content
  // froze the entire app (measured). Bounded tokens, bounded lines, and a hard
  // time check; degrading to no-hint is free.
  const distinctiveTokens = [];
  const tokenRe = /[A-Za-z_]\w{5,}|['"`][^'"`\n]{6,}['"`]/g;
  for (const line of searchLines) {
    if (distinctiveTokens.length >= 60) break;
    const matches = line.match(tokenRe);
    if (matches) distinctiveTokens.push(...matches.slice(0, 60 - distinctiveTokens.length));
  }
  if (distinctiveTokens.length === 0) return null;

  const contentLines = content.split('\n');
  const scanLimit = Math.min(contentLines.length, 5000);
  const deadline = Date.now() + 1500;
  let bestLine = -1;
  let bestScore = 0;
  for (let i = 0; i < scanLimit; i++) {
    if ((i & 127) === 0 && Date.now() > deadline) break;
    let score = 0;
    for (const tok of distinctiveTokens) {
      if (contentLines[i].includes(tok)) score++;
    }
    if (score > bestScore) { bestScore = score; bestLine = i; }
  }
  if (bestLine === -1 || bestScore === 0) return null;
  const startLine = bestLine + 1;
  return {
    line: startLine,
    text: regionText(content, startLine - 15, startLine + 15),
  };
}

function findAllExactMatches(content, oldString) {
  const matches = [];
  let from = 0;
  while (from <= content.length) {
    const i = content.indexOf(oldString, from);
    if (i === -1) break;
    matches.push(i);
    from = i + oldString.length;
    if (matches.length > 50) break;
  }
  return matches;
}

function hasDistinctiveToken(s) {
  return /[A-Za-z_]\w{5,}|['"`][^'"`\n]{6,}['"`]/.test(s);
}

/**
 * Find the edit target. Exact matches are always preferred and safe. When an
 * exact match exists but is ambiguous (appears in multiple places), we either
 * pick the occurrence nearest the last successful edit in that file (locality
 * bias) or reject the edit and report the candidate lines so the model can
 * disambiguate — we never guess. Fuzzy strategies are only consulted when there
 * is NO exact match, and only for multi-line oldStrings containing a
 * distinctive token, with the tightened thresholds above. This combination is
 * what stops tiny/hallucinated fragments from being fuzz-matched onto the wrong
 * block and silently corrupting the file.
 */
// Fuzzy-match time budget: the strategies scan the whole file (some are
// O(fileLines x blockLines)) and run on the main thread - without a deadline a
// large oldString on a large/repetitive file froze the entire app (measured).
// When the budget is spent, findMatch reports a timeout instead of matching,
// and the edit fails with re-read guidance.
const MATCH_TOTAL_BUDGET_MS = 2500;

export async function findMatch(content, oldString, { filePath } = {}) {
  const exactMatches = findAllExactMatches(content, oldString);
  if (exactMatches.length === 1) {
    return { index: exactMatches[0], length: oldString.length, strategy: 'exact' };
  }
  if (exactMatches.length > 1) {
    const lineNumbers = exactMatches.map(i => offsetToLine(content, i));
    const lastLine = filePath ? lastEditLines.get(filePath) : undefined;
    if (lastLine != null) {
      let best = exactMatches[0];
      let bestDist = Infinity;
      for (const i of exactMatches) {
        const d = Math.abs(offsetToLine(content, i) - lastLine);
        if (d < bestDist) { bestDist = d; best = i; }
      }
      return { index: best, length: oldString.length, strategy: 'exact' };
    }
    return { ambiguous: lineNumbers };
  }

  const nonEmptyLines = oldString.split('\n').filter(l => l.trim().length > 0);
  if (nonEmptyLines.length < 3) return null;
  if (!hasDistinctiveToken(oldString)) return null;

  // Size guard: the whitespace/indentation-normalized strategies build and
  // normalize a block per file line - O(fileLines x blockLines). Skip them
  // when that product makes the scan untenable; the edit then fails with the
  // not-found diagnostics instead of locking the app.
  const contentLineCount = (content.match(/\n/g) || []).length + 1;
  if (contentLineCount * nonEmptyLines.length > 2_000_000) {
    console.warn(`[Edit] fuzzy match skipped - file (${contentLineCount} lines) x oldString (${nonEmptyLines.length} lines) exceeds the scan budget`);
    return { timeout: true };
  }

  const deadline = Date.now() + MATCH_TOTAL_BUDGET_MS;
  const strategies = [
    { name: 'lineTrimmed', fn: lineTrimmedMatch },
    { name: 'blockAnchor', fn: blockAnchorMatch },
    { name: 'whitespaceNormalized', fn: whitespaceNormalizedMatch },
    { name: 'indentationFlexible', fn: indentationFlexibleMatch },
  ];
  let timedOut = false;
  for (const strategy of strategies) {
    const result = await strategy.fn(content, oldString, deadline);
    if (result) {
      console.log(`[Edit] Matched via ${strategy.name} strategy (index ${result.index}, length ${result.length})`);
      return { index: result.index, length: result.length, strategy: strategy.name };
    }
    if (Date.now() > deadline) timedOut = true;
    // Yield to the event loop between strategies so the UI stays responsive
    // even while a strategy is mid-scan.
    await new Promise((r) => setTimeout(r, 0));
  }
  return timedOut ? { timeout: true } : null;
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function generateFileOutline(content, filePath) {
  const lines = content.split('\n');
  const totalLines = lines.length;
  const totalChars = content.length;
  const isJSX = /\.(jsx|tsx)$/.test(filePath);
  const isJS = /\.(js|jsx|ts|tsx|mjs)$/.test(filePath);

  const imports = [];
  const exports = [];
  const components = [];
  const functions = [];
  const hooks = [];
  const stateVars = [];
  const classes = [];
  const types = [];

  for (let i = 0; i < totalLines; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const lineNum = i + 1;

    if (trimmed.startsWith('import ') || trimmed.startsWith('import{')) {
      imports.push(lineNum);
      continue;
    }
    if (trimmed.startsWith('export default ') || trimmed.startsWith('export const ') || trimmed.startsWith('export function ') || trimmed.startsWith('export class ') || trimmed.startsWith('export type ') || trimmed.startsWith('export interface ')) {
      exports.push({ line: lineNum, text: trimmed.slice(0, 80) });
    }

    if (isJS) {
      const compMatch = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:function|const|var)\s+([A-Z]\w+)/);
      if (compMatch) {
        const name = compMatch[1];
        const tag = trimmed.includes('export') ? ' [exported]' : '';
        const isDefault = trimmed.includes('export default') ? ' [default export]' : '';
        components.push({ line: lineNum, name: name + tag + isDefault, text: trimmed.slice(0, 80) });
      }

      const funcMatch = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+(\w+)/);
      if (funcMatch && !compMatch) {
        functions.push({ line: lineNum, name: funcMatch[1], text: trimmed.slice(0, 80) });
      }

      if (isJSX) {
        const hookMatch = trimmed.match(/(?:const|let|var)\s+\[?\w+\]?\s*=\s*(use\w+)\(/);
        if (hookMatch) {
          hooks.push({ line: lineNum, hook: hookMatch[1], text: trimmed.slice(0, 80) });
        }
        const useStateMatch = trimmed.match(/(?:const|let|var)\s+(\w+)\s*,\s*\w+\]\s*=\s*useState/);
        if (useStateMatch) {
          stateVars.push({ line: lineNum, name: useStateMatch[1], text: trimmed.slice(0, 80) });
        }
      }

      const classMatch = trimmed.match(/^(?:export\s+)?(?:default\s+)?class\s+(\w+)/);
      if (classMatch) {
        classes.push({ line: lineNum, name: classMatch[1], text: trimmed.slice(0, 80) });
      }

      const typeMatch = trimmed.match(/^(?:export\s+)?(?:type|interface)\s+(\w+)/);
      if (typeMatch) {
        types.push({ line: lineNum, name: typeMatch[1], text: trimmed.slice(0, 80) });
      }
    }
    if (i % 200 === 199) await new Promise(r => setTimeout(r, 0));
  }

  const parts = [];
  parts.push(`FILE: ${filePath} (${totalLines} lines, ${totalChars} chars)\n`);

  if (imports.length > 0) {
    parts.push(`Lines 1-${Math.max(...imports)}: imports`);
  }

  if (components.length > 0) {
    parts.push('');
    for (const c of components) {
      parts.push(`  ${c.line}: ${c.name} — ${c.text}`);
    }
  }

  if (functions.length > 0) {
    if (components.length > 0) parts.push('');
    parts.push('Functions:');
    for (const f of functions) {
      parts.push(`  ${f.line}: ${f.name}() — ${f.text}`);
    }
  }

  if (classes.length > 0) {
    parts.push('');
    parts.push('Classes:');
    for (const c of classes) {
      parts.push(`  ${c.line}: class ${c.name} — ${c.text}`);
    }
  }

  if (types.length > 0) {
    parts.push('');
    parts.push('Types:');
    for (const t of types) {
      parts.push(`  ${t.line}: ${t.name} — ${t.text}`);
    }
  }

  if (hooks.length > 0) {
    parts.push('');
    parts.push('Hooks:');
    for (const h of hooks) {
      parts.push(`  ${h.line}: ${h.hook}() — ${h.text}`);
    }
  }

  if (stateVars.length > 0) {
    parts.push('');
    parts.push('State:');
    for (const s of stateVars) {
      parts.push(`  ${s.line}: ${s.name} — ${s.text}`);
    }
  }

  if (exports.length > 0) {
    parts.push('');
    parts.push('Exports:');
    for (const e of exports) {
      parts.push(`  ${e.line}: ${e.text}`);
    }
  }

  return parts.join('\n');
}

export const CODE_GEN_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'quick_look',
      description: 'Quick preview of a file — shows the first N lines (and optionally last N lines). Faster than read_file for checking imports, exports, or overall structure without loading the entire file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to repo root' },
          head: { type: 'number', description: 'Number of lines from the top (default 40)' },
          tail: { type: 'number', description: 'Number of lines from the bottom (default 20, 0 to disable)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'file_outline',
      description: 'Get a structural outline of a file: function names, component names, exports, hooks, state variables, and their line numbers. Uses ~500 chars vs 32K for read_file. Use this FIRST to understand file structure before reading full content.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to repo root' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read the contents of a file from the repository. Returns up to 8000 lines by default — prefer reading large sections in one call rather than many tiny slices. Each line is prefixed with its line number (e.g. "42:  code here"). Use offset to read later sections of large files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to repo root, e.g. "src/components/Button.tsx"' },
          offset: { type: 'number', description: 'Line number to start reading from (default 1, 1-indexed)' },
          limit: { type: 'number', description: 'Max lines to return (default 8000). Use a large value to read the full file in one call.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files in a directory. Returns file names and subdirectories.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path relative to repo root. Use "" or "/" for root.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_code',
      description: 'Search for files matching a pattern or containing specific text. Returns matching file paths and graph context.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Search term or glob pattern, e.g. "Button" or "*.tsx"' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_node_info',
      description: 'Get full details about a component/function/store in the diagram: its type, file path, all connections (with labels and types), parent, and children. Use this to understand a component\'s relationships before modifying it.',
      parameters: {
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'The node ID from the diagram, e.g. "Button", "AuthStore", "useAuth"' },
        },
        required: ['nodeId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_dependencies',
      description: 'Find what depends on a node (upstream) or what the node depends on (downstream). Use this to understand the blast radius of changes.',
      parameters: {
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'The node ID to check dependencies for' },
          direction: { type: 'string', description: '"upstream" (who depends on me), "downstream" (what I depend on), or "both" (default)' },
        },
        required: ['nodeId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_path',
      description: 'Find the shortest data-flow path between two components in the diagram. Use this to understand how data flows between parts of the system.',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'Starting node ID' },
          target: { type: 'string', description: 'Ending node ID' },
        },
        required: ['source', 'target'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_nodes',
      description: 'Search for components, functions, stores, or hooks by name or type in the diagram. Returns matching nodes with their file paths.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search term — matches against node names, types, and IDs' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_community_info',
      description: 'Get architectural overview of a community: its summary, node count, key components, internal and external connections. Use this to understand what a subsystem does before diving into specific nodes.',
      parameters: {
        type: 'object',
        properties: {
          communityId: { type: 'number', description: 'The community ID (number, e.g. 0, 1, 2...). Use search_communities to find IDs.' },
        },
        required: ['communityId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_community_nodes',
      description: 'List all nodes in a community with their types and file paths. Use this to see every component/function/hook in a subsystem.',
      parameters: {
        type: 'object',
        properties: {
          communityId: {
            type: 'number',
            description: 'The ID of the community to list nodes for',
          },
        },
        required: ['communityId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_communities',
      description: 'Search communities by keyword (name, node types, file paths). Returns matching communities with summaries. Use this to find which subsystem handles a feature.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search term (e.g. "auth", "database", "dashboard")' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_lsp_definition',
      description: 'Resolve where an import resolves to across the codebase using LSP type information. Shows the actual target file, line, and symbol. More accurate than the import graph for barrel re-exports.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Import name (e.g. "useAuth"), file name (e.g. "Button"), or symbol name' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_lsp_references',
      description: 'Find all files that reference a given symbol using LSP. Shows which consumers import or use a specific export.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Symbol name (e.g. "fetchUser"), file name, or export name' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_lsp_type_info',
      description: 'Get type signatures and documentation for a symbol from LSP. Shows parameter types, return types, and JSDoc/TSDoc.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Symbol name (e.g. "Props", "useAuth", "fetchUser")' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_lsp_call_graph',
      description: 'Show the call graph for a function — who calls it, and what it calls. Useful for understanding the impact of changing a function.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Function name (e.g. "handleSubmit") or file name' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_lsp_overview',
      description: 'Get a summary of available LSP metadata: how many definitions, references, type entries, and call graph entries are available.',
      parameters: { type: 'object' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'task',
      description: 'Spawn a sub-agent to research a question about the codebase. The sub-agent can read files, search code, and query the graph — but cannot modify anything. Use this for complex exploration that would take many tool calls, to keep the main conversation clean.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Clear, specific research question or task for the sub-agent. E.g. "Find all components that use the useAuth hook and list their file paths" or "Read TopBar.jsx and summarize its props, state, and child components"' },
        },
        required: ['prompt'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit',
      description: 'Make a targeted edit to a file by replacing a string match. Line number prefixes (e.g. "10: code") from read_file output are automatically stripped before matching. Copy oldString EXACTLY from read_file output — exact matches are always applied and are the only option for short (<3 line) fragments. If oldString appears in multiple places, the edit is rejected so you can add more surrounding context. Fuzzy matching is only used for multi-line blocks and only when nothing matches exactly.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'File path relative to repo root' },
          oldString: { type: 'string', description: 'The text to find and replace. Should match reasonably closely — exact match is preferred but whitespace/indentation differences are tolerated.' },
          newString: { type: 'string', description: 'The replacement string' },
        },
        required: ['filePath', 'oldString', 'newString'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write',
      description: 'Create a new file or completely overwrite an existing file. Use for NEW files only. For modifying existing files, use the edit tool — it handles whitespace differences, line number prefixes from read_file output, and fuzzy matching so you never need to rewrite the whole file.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'File path relative to repo root' },
          content: { type: 'string', description: 'The complete file content' },
        },
        required: ['filePath', 'content'],
      },
    },
  },
];

const SUB_AGENT_SYSTEM_PROMPT = `You are a research sub-agent. Your job is to answer a specific question about a codebase by reading files and searching code.

TOOLS: You can read files, list directories, search code, and query the component graph. You CANNOT modify any files.

INSTRUCTIONS:
1. Use the tools to gather the information requested in the prompt
2. Read files fully (8000+ chars) — do not read tiny slices
3. Each file should be read ONCE
4. After each round of tool use, include a text summary of what you found so far
5. When you have enough information, write a clear, structured summary as your final response

OUTPUT FORMAT:
- Start with a direct answer to the prompt
- Include file paths and line numbers for key findings
- Include relevant code snippets (keep them short)
- Do NOT generate code or suggest changes — only report what exists
- ALWAYS include text in your response, even if you are also using tools`;

export function resetEditTracker() {
  appliedEdits.clear();
  appliedEditRecords.length = 0;
  editedFileSnapshots.clear();
  createdFilePaths.clear();
  lastEditLines.clear();
}

export function getAppliedEditRecords() {
  return appliedEditRecords;
}

export function getEditedFileSnapshots() {
  return editedFileSnapshots;
}

export function getCreatedFilePaths() {
  return createdFilePaths;
}

/**
 * F1: Re-anchor every repo file in the content store to GitHub HEAD at the
 * start of a code-gen run. The store persists in IndexedDB across sessions, so
 * without a refresh the model can end up editing a stale or previously-corrupted
 * copy (bad fuzzy edits from older harness versions survive a reload). Fetching
 * fresh content for each entry makes read/edit/write and the final synthetic
 * diffs reflect the true GitHub baseline.
 *
 * `skipPaths` keeps files with local uncommitted edits (another window's
 * in-flight plan work, pending changes) on their working copy — re-anchoring
 * those to HEAD would revert concurrent work in the shared store.
 *
 * Returns `{ originals, corpusMismatch }`: the fresh content per path (so
 * callers can seed their "original" map) and whether the re-anchor aborted
 * because the corpus's path set is wholesale out-of-sync with the anchor
 * ref. Degrades gracefully: a file that fails to fetch keeps its existing
 * entry, a GitHub rate limit aborts early with whatever was refreshed so
 * far, and a first batch that is entirely 404 (the repository tree was
 * restructured — the stored paths no longer exist at the anchor commit)
 * aborts the remaining batches instead of burning ~500 doomed requests.
 */
export async function refreshRepoWorkingCopies({ githubContext, skipPaths } = {}) {
  const store = getContentStore();
  const originals = new Map();
  if (!githubContext?.owner || !githubContext?.repo) {
    return { originals, corpusMismatch: false };
  }

  const skip = skipPaths instanceof Set ? skipPaths : new Set(skipPaths || []);
  const paths = new Set();
  for (const id of store.entries.keys()) {
    if (id.startsWith('repo:')) paths.add(id.slice(5));
    else if (id.startsWith('github:')) paths.add(id.slice(7));
  }
  for (const path of skip) paths.delete(path);
  if (paths.size === 0) return { originals, corpusMismatch: false };

  const BATCH_SIZE = 8;
  const anchorRef = repoRefOf(githubContext);
  const list = [...paths];
  for (let i = 0; i < list.length; i += BATCH_SIZE) {
    const batch = list.slice(i, i + BATCH_SIZE);
    let rateLimited = false;
    let notFoundCount = 0;
    await Promise.all(batch.map(async (path) => {
      try {
        // Detailed variant: `reason` tells a genuine 404 (path gone from the
        // anchor commit) apart from rate limits/timeouts, which the plain
        // variant collapses into a null the caller can't classify.
        const { content, reason } = await withTimeout(
          fetchFileContentDetailed(githubContext.owner, githubContext.repo, path, githubContext.token, anchorRef),
          TOOL_TIMEOUT_MS,
          `refresh(${path})`,
        );
        if (reason === 'rate-limited') {
          rateLimited = true;
          return;
        }
        if (reason === 'not-found') {
          notFoundCount += 1;
          console.warn(`[refresh] ${path} does not exist at ${anchorRef || 'HEAD'} — keeping the stored copy`);
          return;
        }
        if (content) {
          await persistFileContent(`repo:${path}`, path, content);
          originals.set(path, content.replace(/\r\n/g, '\n'));
        }
      } catch (err) {
        const msg = err?.message || String(err);
        if (/rate limit|too many requests|403|429/i.test(msg)) {
          rateLimited = true;
          return;
        }
        console.warn(`[refresh] could not refresh ${path}: ${msg}`);
      }
    }));
    if (rateLimited) {
      console.warn(`[refresh] GitHub rate limit hit — keeping existing entries for the remaining ${list.length - i - batch.length} files`);
      break;
    }
    // Whole first batch 404 at the anchor ref: the corpus's path set came
    // from a scan of a structurally different tree. Fetching the remaining
    // batches would produce the same 404 storm (~500 raw-CDN failures per
    // send, all logged in the browser console) with nothing to show for it.
    // Abort and let the caller tell the user a rescan is needed.
    if (i === 0 && notFoundCount === batch.length) {
      console.warn(
        `[refresh] all ${batch.length} probed corpus paths are missing at ${anchorRef || 'HEAD'} — the repository tree changed since the last scan. Skipping the per-file re-anchor of the remaining ${list.length - batch.length} files; a rescan will rebuild the store.`
      );
      return { originals, corpusMismatch: true };
    }
    await new Promise(r => setTimeout(r, 0));
  }
  console.log(`[refresh] Re-anchored ${originals.size}/${list.length} repo files to GitHub HEAD`);
  return { originals, corpusMismatch: false };
}

// Plan tools resolve their target plan from the chat window's LIVE binding
// (planContext.windowId — rebinds take effect mid-run, e.g. create_plan
// binding the window after the caller snapshotted planContext.planId), then
// the pre-run snapshot, then the primary plan for unbound callers.
function resolvePlanStateForTool(planContext) {
  const store = usePlanStore.getState();
  const liveBinding = planContext?.windowId != null
    ? store.getBoundPlanId(planContext.windowId)
    : null;
  const planId = (liveBinding && store.plans[liveBinding] ? liveBinding : null)
    || planContext?.planId
    || store.getPrimaryPlanId();
  return { store, planId, ...store.getPlanState(planId) };
}

// Broadcast a successful edit/write: other windows and other users' LLMs get
// a freshness marker for the file (with changed regions so their harness can
// point a re-read at the exact lines), and the plan's activity feed records
// who touched it. Fire-and-forget — a failed broadcast never fails the edit.
function notifyFileEditedForTool(filePath, planContext, { before, after } = {}) {
  try {
    const { plan } = resolvePlanStateForTool(planContext);
    notifyFileEdited({
      spaceId: planContext?.spaceId || plan?.spaceId || null,
      filePath,
      planId: plan ? plan.id : null,
      planTitle: plan?.title || null,
      windowId: planContext?.windowId ?? null,
      providerId: planContext?.providerId || null,
      model: planContext?.model || null,
      before,
      after,
    });
  } catch { /* non-fatal */ }
}

// Soft (advisory) import check on every successful edit/write. The end-of-run
// hard gate in planRunService is authoritative; this mid-run note steers the
// model BEFORE the gate ever fires. The note is plan-aware: when the bound
// plan has tasks that name the missing module, the note says WHICH task
// provides it and what to do — a module the CURRENT task provides may be
// created in a later tool call of this same run, while a module a LATER
// (todo) task provides gets a PLACEHOLDER now (safe stub exports so this
// file's imports resolve and the build stays intact; the providing task
// replaces the placeholder with the real implementation).
function importValidationNote(filePath, content, fileTree, planContext) {
  try {
    const runFiles = Array.from(editedFileSnapshots.keys());
    const { errors } = validateFileImports({
      filePath,
      content,
      fileTree,
      extraFiles: runFiles,
      tsconfigContent: repoFileContentFor('tsconfig.json'),
      packageJsonContent: repoFileContentFor('package.json'),
    });
    const unresolved = errors.filter(
      (e) => e.kind === 'unresolved' || e.kind === 'unresolved-package'
    );
    if (unresolved.length === 0) return '';
    if (unresolved.length > 8) return '';

    // Classify each unresolved import against the plan's task texts.
    let planTasks = null;
    try {
      const planState = resolvePlanStateForTool(planContext);
      planTasks = Array.isArray(planState?.tasks) ? planState.tasks : null;
    } catch { planTasks = null; }

    const lines = unresolved.map((e) => {
      const provider = planTasks
        ? matchPlanProvider(e.specifier, filePath, planTasks)
        : null;
      if (provider && provider.status === 'working_on') {
        return `- ${e.message}\n  → This is part of YOUR CURRENT task ("${truncateText(provider.text, 90)}"). Create the real implementation with write in this run BEFORE finishing the task.`;
      }
      if (provider) {
        const target = provider.candidatePath || e.specifier;
        const exports = formatPlaceholderExports(e);
        return `- ${e.message}\n  → A LATER task in this plan will create the real implementation ("${truncateText(provider.text, 90)}"). Keep your import and create a PLACEHOLDER file now with write: path "${target}"${exports} Stub bodies should throw or return null, with a comment noting the later task replaces them. Without the placeholder, the delivery gate rejects this task and the build is broken until that task lands.`;
      }
      return `- ${e.message}\n  → No repo file, no file created this run, and no plan task provides it. Create the module with write (if your task should provide it), or fix the path.`;
    });

    const more = unresolved.length > 5 ? `\n(and ${unresolved.length - 5} more)` : '';
    const firstFive = lines.slice(0, 5).join('\n');
    return `\n\n[Harness import check — resolve these before finishing the task. The delivery gate rejects dangling imports.]\n${firstFive}${more}`;
  } catch {
    return ''; // non-fatal
  }
}

function truncateText(text, max) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

// " exporting: buildRobotMesh, spawnRobot (plus a default export)" — the
// exact symbol list a placeholder must stub so the consumer's named imports
// resolve. Side-effect imports just need the file to exist.
function formatPlaceholderExports(e) {
  if (Array.isArray(e?.names) && e.names.length > 0) {
    const parts = [` exporting: ${e.names.join(', ')}`];
    if (e.hasDefault) parts.push(' plus a default export');
    return parts.join('');
  }
  if (e?.hasDefault) return ' exporting a default export';
  return ' (side-effect import — the file only needs to exist)';
}

export async function executeTool(name, args, githubContext, fileTree = [], { runSubAgent, depth = 0, planContext, onSubAgentProgress } = {}) {
  await Promise.race([
    Promise.all([waitForContentStoreHydration(), waitForBase64StoreHydration()]),
    new Promise(r => setTimeout(r, 5000)),
  ]);
  await new Promise(r => setTimeout(r, 0));
  const store = getContentStore();
  const base64Store = getBase64Store();

  // Wait for IndexedDB hydration before tools read the store — otherwise
  // search_code/grep/read_file can see an empty corpus right after a reload
  // and report "no matches" for symbols that actually exist. Bounded like the
  // first race: a stuck hydration promise must never leave a tool hanging
  // (which the orchestrator's hard timeout would otherwise abort as a
  // "timed out" failure).
  try {
    await Promise.race([
      Promise.all([waitForContentStoreHydration(), waitForBase64StoreHydration()]),
      new Promise(r => setTimeout(r, 5000)),
    ]);
  } catch { /* hydration failure is non-fatal */ }

  // A caller can pass an empty tree while the per-space cache (restored from
  // IndexedDB) still holds one — e.g. the repo selection was lost but the
  // cached repoFileTree survived. Without this normalization every tree-based
  // tool silently degraded: list_files answered "No files found" for the
  // root, search_code's filename section went empty and write's existence
  // guard stopped recognizing existing files, all while the system prompt
  // advertised the cached tree. Fall back to the same source buildRepoMap
  // and hasRepo consult so the prompt, tool availability and tool results
  // always agree.
  const effectiveFileTree = (fileTree && fileTree.length > 0)
    ? fileTree
    : (useCodeStore.getState().repoFileTree || []);

  switch (name) {
    case 'quick_look': {
      const path = normalizePath(args.path);
      const headLines = Math.min(parseInt(args.head, 10) || 40, 100);
      const tailArg = args.tail;
      const tailLines = tailArg != null ? Math.min(parseInt(tailArg, 10), 50) : 20;
      const storeId = `repo:${path}`;
      const altId = `github:${path}`;

      let content = null;
      const entry = store.getEntry(storeId) || store.getEntry(altId);
      if (entry) {
        const chunks = base64Store.getChunks(entry.chunks.map(c => c.id));
        if (chunks.length > 0) {
          await new Promise(r => setTimeout(r, 0));
          content = joinChunks(chunks);
        }
      }

      let fetchReason = null;
      if (!content && githubContext) {
        try {
          const detailed = await withTimeout(
            fetchFileContentDetailed(githubContext.owner, githubContext.repo, path, githubContext.token, repoRefOf(githubContext)),
            TOOL_TIMEOUT_MS,
            `quick_look(${path})`,
          );
          content = detailed.content;
          if (!content) fetchReason = detailed.reason;
        } catch (err) {
          return { success: false, content: `Error reading ${path}: ${err.message}` };
        }
      }

      // No store entry and no GitHub answer — serve the cached copy (the same
      // corpus search_code scans) instead of a false "File not found".
      if (!content) {
        content = await memContentFallback(storeId, path);
      }
      if (!content) {
        const failure = fetchFailureMessage(path, fetchReason);
        if (failure) return { success: false, content: failure };
        const notIndexed = notIndexedMessage(path, effectiveFileTree);
        if (notIndexed) return { success: false, content: notIndexed };
        return { success: false, content: `File not found: ${path}` };
      }

      recordFileRead();
      await new Promise(r => setTimeout(r, 0));
      const lines = content.split('\n');
      const totalLines = lines.length;
      const head = lines.slice(0, headLines).map((l, i) => `${i + 1}: ${l}`).join('\n');
      if (totalLines <= headLines + tailLines || tailLines === 0) {
        return { success: true, content: head };
      }
      const tail = lines.slice(-tailLines).map((l, i) => `${totalLines - tailLines + i + 1}: ${l}`).join('\n');
      return { success: true, content: `${head}\n\n... (${totalLines - headLines - tailLines} lines omitted) ...\n\n${tail}` };
    }

    case 'file_outline': {
      const path = normalizePath(args.path);
      const storeId = `repo:${path}`;
      const altId = `github:${path}`;
      let fullContent = null;
      const entry = store.getEntry(storeId) || store.getEntry(altId);
      if (entry) {
        const chunks = base64Store.getChunks(entry.chunks.map(c => c.id));
        if (chunks.length > 0) {
          await new Promise(r => setTimeout(r, 0));
          fullContent = joinChunks(chunks);
        }
      }
      let fetchReason = null;
      if (!fullContent && githubContext) {
        try {
          const detailed = await withTimeout(
            fetchFileContentDetailed(githubContext.owner, githubContext.repo, path, githubContext.token, repoRefOf(githubContext)),
            TOOL_TIMEOUT_MS,
            `file_outline(${path})`,
          );
          fullContent = detailed.content;
          if (!fullContent) fetchReason = detailed.reason;
        } catch (err) {
          return { success: false, content: `Error reading ${path}: ${err.message}` };
        }
      }
      if (!fullContent) {
        fullContent = await memContentFallback(storeId, path);
      }
      if (!fullContent) {
        const failure = fetchFailureMessage(path, fetchReason);
        if (failure) return { success: false, content: failure };
        const notIndexed = notIndexedMessage(path, effectiveFileTree);
        if (notIndexed) return { success: false, content: notIndexed };
        return { success: false, content: `File not found: ${path}` };
      }
      recordFileRead();
      await new Promise(r => setTimeout(r, 0));
      const outline = await generateFileOutline(fullContent, path);
      return { success: true, content: outline };
    }

    case 'read_file': {
      const path = normalizePath(args.path);
      const startLine = Math.max(1, parseInt(args.offset, 10) || 1);
      // Honour an explicit `limit`. This used to rewrite any limit below 200 to a
      // fixed 200 (via `Math.min(200, DEFAULT_READ_LINES)`, which collapses to
      // 200 because the default is 8000), so the caller never got the window it
      // asked for. Only the MAX_READ_LINES ceiling is enforced here.
      const requestedLines = parseInt(args.limit, 10) || DEFAULT_READ_LINES;
      const lineLimit = Math.min(Math.max(requestedLines, 1), MAX_READ_LINES);
      const storeId = `repo:${path}`;
      const altId = `github:${path}`;

      let fullContent = null;
      let refetched = false;
      let servedFromMem = false;
      let fetchReason = null;
      let hadStoreEntry = false;
      const entry = store.getEntry(storeId) || store.getEntry(altId);
      if (entry) {
        hadStoreEntry = true;
        const chunks = base64Store.getChunks(entry.chunks.map(c => c.id));
        if (chunks.length > 0) {
          await new Promise(r => setTimeout(r, 0));
          fullContent = joinChunks(chunks);
        }
        // Self-heal stale/corrupt entries: re-fetch once from GitHub (which
        // persistFileContent re-stamps fresh, so later reads are served from
        // the store). On fetch failure keep the store copy — stale beats nothing.
        if (fullContent && storeReadSuspect(entry, fullContent) && githubContext && !isStoragePath(path)) {
          try {
            const fresh = await withTimeout(
              fetchFileContent(githubContext.owner, githubContext.repo, path, githubContext.token, repoRefOf(githubContext)),
              TOOL_TIMEOUT_MS,
              `read_file(${path})`,
            );
            if (fresh) {
              persistFileContent(storeId, path, fresh);
              fullContent = fresh;
              refetched = true;
            }
          } catch (err) {
            console.warn(`[read_file] store entry suspect and GitHub re-fetch failed (serving store copy): ${err.message}`);
          }
        }
      }

      if (!fullContent && githubContext && !isStoragePath(path)) {
        try {
          const detailed = await withTimeout(
            fetchFileContentDetailed(githubContext.owner, githubContext.repo, path, githubContext.token, repoRefOf(githubContext)),
            TOOL_TIMEOUT_MS,
            `read_file(${path})`,
          );
          fullContent = detailed.content;
          if (fullContent) {
            persistFileContent(storeId, path, svgAware(path, fullContent));
            refetched = true;
          } else {
            fetchReason = detailed.reason;
          }
        } catch (err) {
          return { success: false, content: hadStoreEntry ? `Error re-fetching ${path} from GitHub: ${err.message}` : `Error reading ${path}: ${err.message}` };
        }
      }

      // Storage-backed files (SVG plane uploads) are not on GitHub — fetch the
      // document through the authenticated storage API.
      if (!fullContent && isStoragePath(path)) {
        try {
          fullContent = await withTimeout(
            fetchStoredMarkdown(path),
            TOOL_TIMEOUT_MS,
            `read_file(${path})`,
          );
          if (fullContent) {
            fullContent = svgAware(path, fullContent);
            persistFileContent(storeId, path, fullContent);
            refetched = true;
          }
        } catch (err) {
          return { success: false, content: `Error reading ${path}: ${err.message}` };
        }
      }

      // A store copy for a storage file persisted by an earlier session is
      // suspect too — re-fetch from the storage API once (stale beats nothing
      // when the re-fetch fails).
      if (!refetched && fullContent && isStoragePath(path) && storeReadSuspect(entry, fullContent)) {
        try {
          const fresh = await withTimeout(
            fetchStoredMarkdown(path),
            TOOL_TIMEOUT_MS,
            `read_file(${path})`,
          );
          if (fresh) {
            fullContent = svgAware(path, fresh);
            persistFileContent(storeId, path, fullContent);
            refetched = true;
          }
        } catch (err) {
          console.warn(`[read_file] storage entry suspect and re-fetch failed (serving store copy): ${err.message}`);
        }
      }

      // No store entry, no GitHub answer and not a storage file — serve the
      // cached copy (the same corpus search_code scans) instead of a false
      // "File not found".
      if (!fullContent && !isStoragePath(path)) {
        fullContent = await memContentFallback(storeId, path);
        if (fullContent) servedFromMem = true;
      }

      if (!fullContent) {
        const failure = fetchFailureMessage(path, fetchReason);
        if (failure) return { success: false, content: failure };
        const notIndexed = notIndexedMessage(path, effectiveFileTree);
        if (notIndexed) return { success: false, content: notIndexed };
        return { success: false, content: `File not found: ${path}` };
      }

      // SVG files are always surfaced as their <svg>…</svg> body so the model
      // sees the same text the editable code workspace shows.
      fullContent = svgAware(path, fullContent);

      recordFileRead();
      await new Promise(r => setTimeout(r, 0));
      const allLines = fullContent.split('\n');
      const totalLines = allLines.length;
      const endLine = Math.min(startLine + lineLimit - 1, totalLines);
      if (startLine > totalLines) {
        return { success: true, content: `[End of file: ${path} has ${totalLines} lines. Use offset=${totalLines} to read the last lines.]` };
      }
      const selectedLines = allLines.slice(startLine - 1, endLine);
      const numbered = selectedLines.map((line, i) => `${startLine + i}: ${line}`).join('\n');
      const sourceNote = refetched
        ? ' [fetched fresh — store copy was stale]'
        : servedFromMem
          ? ' [served from cached repo contents]'
          : '';
      const sectionLabel = `[Read ${path}: lines ${startLine}-${endLine} of ${totalLines}]${sourceNote}`;
      const suffix = endLine < totalLines
        ? `\n\n(Use offset=${endLine + 1} to continue reading.)`
        : '\n\n(End of file)';
      return { success: true, content: `${sectionLabel}\n${numbered}${suffix}`, _fullContent: fullContent };
    }

    case 'list_files': {
      const prefix = (args.path || '').replace(/^\//, '');
      const files = effectiveFileTree.filter(f => {
        if (prefix && !f.startsWith(prefix)) return false;
        return true;
      }).slice(0, 200);
      return { success: true, content: files.join('\n') || 'No files found' };
    }

    case 'search_code': {
      // Normalize BOTH the query and the searched text the same way (lowercase,
      // strip - _ .). The old code normalized the query but not the corpus, so
      // searches for snake_case / kebab-case identifiers or filenames with an
      // extension failed to match text that clearly contained them.
      const normalize = (s) => (s || '').toLowerCase().replace(/[-_.]/g, '');
      const rawPattern = unescapeHtmlEntities(args.pattern || '');
      const pattern = normalize(rawPattern);
      if (!pattern) return { success: false, content: 'search_code requires a "pattern" parameter' };
      // Fall back to the pattern without a trailing extension ("SpaceChat.jsx"
      // → "spacechat") so content lines like `import SpaceChat ...` still hit.
      const basePattern = normalize(rawPattern.replace(/\.[a-z0-9]+$/, ''));
      const matchesPattern = (normLine) => normLine.includes(pattern) ||
        (basePattern.length >= 3 && normLine.includes(basePattern));
      const READ_FILE_HINT = '\n\n→ Use read_file("path", offset=LINE, limit=N) to jump to an exact line, or quick_look("path") for a preview.';
      const MAX_RESULTS = 20;

      const results = [];
      const codeStoreState = useCodeStore.getState();
      const fileSizeMap = new Map(codeStoreState.fileSizes || []);
      const sizeHint = (filePath) => {
        const sz = fileSizeMap.get(filePath);
        return sz ? ` (${sz} chars)` : '';
      };

      // 1. Scene objects — highest relevance (directly in diagram)
      const sceneObjects = useObjectsStore.getState().objects || [];
      for (const obj of sceneObjects) {
        const nodeId = obj.merfolkData?.nodeId || '';
        const name = (obj.headerText || '').toLowerCase();
        // SVG plane objects keep their document as a storage upload rather than
        // a repo path — surface the virtual uploads/….svg path so the agent can
        // discover and read_file/edit them like any other code file.
        const filePath = obj.merfolkData?.codeFilePath || obj.metadata?.codeFilePath
          || (isSvgPlaneObject(obj) ? storagePathFromSvgUrl(obj.metadata.svgUrl) : '');
        if (!filePath) continue;
        if (normalize(nodeId).includes(pattern) || normalize(name).includes(pattern)) {
          const nodeType = obj.merfolkData?.nodeType || obj.type || 'unknown';
          results.push({ rank: 0, text: `[${nodeType}:${obj.headerText || nodeId}] → ${filePath}${sizeHint(filePath)}` });
        }
      }

      // 2. Content index — semantic matches (exports, functions, classes, CSS)
      const fileIndex = useCodeStore.getState().fileIndexByPath;
      if (fileIndex) {
        for (const [filePath, entry] of fileIndex) {
          if (results.length >= MAX_RESULTS) break;
          const searchable = [
            filePath,
            ...(entry.exports || []),
            ...(entry.functions || []),
            ...(entry.cssClasses || []),
            ...(entry.htmlElements || []),
          ].join(' ');
          if (normalize(searchable).includes(pattern)) {
            const parts = [];
            if (entry.exports?.size > 0) parts.push(`exports:${[...entry.exports].join(',')}`);
            if (entry.functions?.size > 0) parts.push(`fn:${[...entry.functions].join(',')}`);
            if (entry.cssClasses?.size > 0) parts.push(`css:${[...entry.cssClasses].join(',')}`);
            results.push({ rank: 1, text: `${filePath}${sizeHint(filePath)}: ${parts.join(' | ')}` });
          }
        }
      }

      // 3. File tree — filename matches
      const matchingFiles = effectiveFileTree.filter(f => normalize(f).includes(pattern)).slice(0, 10);
      for (const f of matchingFiles) {
        if (results.length >= MAX_RESULTS) break;
        results.push({ rank: 2, text: `${f}${sizeHint(f)}` });
      }

      // 4. Full-text search with line numbers, ranked by per-file hit count.
      //    The most-referenced files (definition + heaviest usage) surface
      //    first. Runs in the content-store worker so a large repo can't
      //    freeze the UI while searching; falls back to an in-memory main-thread
      //    scan only if the worker is unavailable.
      const workerHits = await searchInWorker(rawPattern, codeStoreState);
      if (workerHits) {
        for (const hit of workerHits.slice(0, 8)) {
          if (results.length >= MAX_RESULTS) break;
          for (const s of hit.samples) {
            results.push({ rank: 3, text: `${hit.filePath}${sizeHint(hit.filePath)}:${s.lineNum}: ${s.text}` });
          }
        }
      } else {
        await new Promise(r => setTimeout(r, 0));
        const normLine = (line) => line.toLowerCase().replace(/[-_.]/g, '');
        const corpus = buildRepoCorpus(store, codeStoreState);
        const fileHitCounts = new Map();
        const fileHitSamples = new Map();
        let scanCount = 0;
        let lineBudget = 0;
        for (const [filePath, fullText] of corpus) {
          if (fullText == null || fullText.length === 0) continue;
          const lines = fullText.split('\n');
          let count = 0;
          const samples = [];
          for (let li = 0; li < lines.length && count < MAX_HITS_PER_FILE; li++) {
            if (matchesPattern(normLine(lines[li]))) {
              count++;
              if (samples.length < 3) {
                samples.push({ lineNum: li + 1, text: lines[li].trim().slice(0, 200) });
              }
            }
            if (++lineBudget % 8000 === 0) await new Promise(r => setTimeout(r, 0));
          }
          if (count > 0) {
            fileHitCounts.set(filePath, count);
            fileHitSamples.set(filePath, samples);
          }
          scanCount++;
          if (scanCount % 10 === 0) await new Promise(r => setTimeout(r, 0));
        }

        const topFiles = [...fileHitCounts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8);
        for (const [filePath] of topFiles) {
          if (results.length >= MAX_RESULTS) break;
          for (const s of fileHitSamples.get(filePath)) {
            results.push({ rank: 3, text: `${filePath}${sizeHint(filePath)}:${s.lineNum}: ${s.text}` });
          }
        }
      }

      if (results.length === 0) {
        const fuzzyMatches = effectiveFileTree
          .filter(f => normalize(f).includes(pattern.slice(0, 4)))
          .slice(0, 10);
        let hint = fuzzyMatches.length > 0
          ? `No exact matches for "${args.pattern}". Closest files: ${fuzzyMatches.join(', ')}`
          : `No matching files found. Try different search terms or use list_files("path") to browse directories.`;
        // Spaces scanned before text assets (stylesheets, markup, data, docs)
        // were indexed advertise CSS files that no read can serve — flag that
        // state instead of letting the model hunt for unopenable styles.
        const unindexedStyles = effectiveFileTree
          .filter(f => /\.(css|scss|sass|less)$/i.test(f) && !repoFileContentFor(f) && !store.getEntry(`repo:${f}`));
        if (unindexedStyles.length > 0) {
          hint += ` NOTE: ${unindexedStyles.length} stylesheet file(s) exist in the tree but are not in the content index (e.g. ${unindexedStyles.slice(0, 3).join(', ')}) — ask the user to rescan the repository to index text assets.`;
        }
        return { success: true, content: hint };
      }

      results.sort((a, b) => a.rank - b.rank);
      const output = results.slice(0, MAX_RESULTS).map(r => r.text).join('\n');
      return { success: true, content: output + READ_FILE_HINT };
    }

    case 'grep': {
      const patternSrc = unescapeHtmlEntities(args.pattern || '');
      if (!patternSrc) return { success: false, content: 'grep requires a "pattern" parameter' };
      let re;
      try {
        re = new RegExp(patternSrc, args.caseSensitive ? '' : 'i');
      } catch (e) {
        return { success: false, content: `Invalid regex pattern: ${e.message}` };
      }
      const prefix = normalizePath(args.path || '').replace(/\/+$/, '');
      const MAX_GREP_RESULTS = 25;
      const MAX_PER_FILE = 8;
      const results = [];
      const grepCodeStoreState = useCodeStore.getState();
      const fileSizeMap = new Map(grepCodeStoreState.fileSizes || []);
      const sizeHint = (filePath) => {
        const sz = fileSizeMap.get(filePath);
        return sz ? ` (${sz} chars)` : '';
      };
      // Run the scan in the content-store worker to keep a large corpus off the
      // main thread; fall back to an in-memory scan only if the worker is gone.
      const grepHits = await searchInWorker(null, grepCodeStoreState, {
        regex: patternSrc,
        caseSensitive: !!args.caseSensitive,
        pathPrefix: prefix,
        maxSamplesPerFile: MAX_PER_FILE,
      });
      if (grepHits) {
        for (const hit of grepHits) {
          for (const s of hit.samples) {
            results.push(`${hit.filePath}${sizeHint(hit.filePath)}:${s.lineNum}: ${s.text}`);
            if (results.length >= MAX_GREP_RESULTS) break;
          }
          if (results.length >= MAX_GREP_RESULTS) break;
        }
      } else {
        const corpus = buildRepoCorpus(store, grepCodeStoreState);
        let scanCount = 0;
        let lineBudget = 0;
        for (const [filePath, fullText] of corpus) {
          if (prefix && !filePath.startsWith(prefix)) continue;
          const lines = fullText.split('\n');
          let fileHits = 0;
          for (let li = 0; li < lines.length && fileHits < MAX_PER_FILE; li++) {
            if (re.test(lines[li])) {
              results.push(`${filePath}${sizeHint(filePath)}:${li + 1}: ${lines[li].trim().slice(0, 200)}`);
              fileHits++;
            }
            if (++lineBudget % 8000 === 0) await new Promise(r => setTimeout(r, 0));
          }
          if (results.length >= MAX_GREP_RESULTS) break;
          scanCount++;
          if (scanCount % 10 === 0) await new Promise(r => setTimeout(r, 0));
        }
      }
      if (results.length === 0) {
        const scope = prefix ? ` under "${prefix}"` : '';
        return {
          success: true,
          content: `No matches for /${patternSrc}/${scope}. The content index may be empty for this repo — try search_code for filename/symbol matches, or quick_look/read_file on candidate files.`,
        };
      }
      return { success: true, content: results.join('\n') };
    }

    case 'get_node_info': {
      const nodeId = args.nodeId;
      if (!nodeId) return { success: false, content: 'get_node_info requires a "nodeId" parameter' };
      const result = getNodeInfo(nodeId);
      return { success: true, content: result };
    }

    case 'get_dependencies': {
      const nodeId = args.nodeId;
      if (!nodeId) return { success: false, content: 'get_dependencies requires a "nodeId" parameter' };
      const direction = args.direction || 'both';
      const result = getDependencies(nodeId, direction);
      return { success: true, content: result };
    }

    case 'find_path': {
      const source = args.source;
      const target = args.target;
      if (!source || !target) return { success: false, content: 'find_path requires "source" and "target" parameters' };
      const result = findPath(source, target);
      return { success: true, content: result };
    }

    case 'search_nodes': {
      const query = args.query;
      if (!query) return { success: false, content: 'search_nodes requires a "query" parameter' };
      const result = searchNodes(query);
      return { success: true, content: result };
    }

    case 'get_community_info': {
      const communityId = parseInt(args.communityId, 10);
      if (isNaN(communityId)) return { success: false, content: 'get_community_info requires a numeric "communityId" parameter' };
      const result = getCommunityInfo(communityId);
      return { success: true, content: result };
    }

    case 'get_community_nodes': {
      const communityId = parseInt(args.communityId, 10);
      if (isNaN(communityId)) return { success: false, content: 'get_community_nodes requires a numeric "communityId" parameter' };
      const result = getCommunityNodes(communityId);
      return { success: true, content: result };
    }

    case 'search_communities': {
      const query = args.query;
      if (!query) return { success: false, content: 'search_communities requires a "query" parameter' };
      const result = searchCommunities(query);
      return { success: true, content: result };
    }

    case 'get_lsp_definition': {
      const query = args.query;
      if (!query) return { success: false, content: 'get_lsp_definition requires a "query" parameter' };
      const result = getLspDefinition(query);
      return { success: true, content: result };
    }

    case 'get_lsp_references': {
      const query = args.query;
      if (!query) return { success: false, content: 'get_lsp_references requires a "query" parameter' };
      const result = getLspReferences(query);
      return { success: true, content: result };
    }

    case 'get_lsp_type_info': {
      const query = args.query;
      if (!query) return { success: false, content: 'get_lsp_type_info requires a "query" parameter' };
      const result = getLspTypeInfo(query);
      return { success: true, content: result };
    }

    case 'get_lsp_call_graph': {
      const query = args.query;
      if (!query) return { success: false, content: 'get_lsp_call_graph requires a "query" parameter' };
      const result = getLspCallGraph(query);
      return { success: true, content: result };
    }

    case 'get_lsp_overview': {
      const result = getLspOverview();
      return { success: true, content: result };
    }

    case 'edit': {
      const filePath = normalizePath(args.filePath);
      const oldString = args.oldString;
      const newString = args.newString;
      if (!filePath || oldString == null || newString == null) {
        return { success: false, content: 'edit requires "filePath", "oldString", and "newString" parameters' };
      }
      const storeId = `repo:${filePath}`;
      const altId = `github:${filePath}`;

      let entry = store.getEntry(storeId) || store.getEntry(altId);
      if (!entry && githubContext) {
        try {
          const fresh = await withTimeout(
            fetchFileContent(githubContext.owner, githubContext.repo, filePath, githubContext.token, repoRefOf(githubContext)),
            TOOL_TIMEOUT_MS,
            `edit-load(${filePath})`,
          );
          if (fresh) {
            await persistFileContent(storeId, filePath, fresh);
            entry = store.getEntry(storeId);
          }
        } catch (err) {
          return { success: false, content: `edit failed: could not load ${filePath}: ${err.message}` };
        }
      }
      // Storage-backed files (SVG plane uploads) are not on GitHub — load them
      // through the authenticated storage API instead.
      if (!entry && isStoragePath(filePath)) {
        try {
          const fresh = await withTimeout(
            fetchStoredMarkdown(filePath),
            TOOL_TIMEOUT_MS,
            `edit-load(${filePath})`,
          );
          if (fresh) {
            await persistFileContent(storeId, filePath, svgAware(filePath, fresh));
            entry = store.getEntry(storeId);
          }
        } catch (err) {
          return { success: false, content: `edit failed: could not load ${filePath}: ${err.message}` };
        }
      }
      // No store entry and no GitHub/storage source — serve the cached copy
      // (the same corpus search_code scans and read_file falls back to) so an
      // edit never fails with "File not loaded" for a file the run can read.
      if (!entry && !isStoragePath(filePath)) {
        const memHit = await memContentFallback(storeId, filePath);
        if (memHit) entry = store.getEntry(storeId);
      }
      if (!entry) {
        return { success: false, content: `File not loaded: ${filePath}. Use read_file("${filePath}") first to load it into memory.` };
      }

      const stripLineNumbers = (s) => s.split('\n').map(l => l.replace(/^\d+:\s*/, '')).join('\n');
      const cleanedOldString = stripLineNumbers(oldString);
      const hadLineNumbers = cleanedOldString !== oldString;
      const editKey = `${filePath}\0${cleanedOldString}`;
      const prevCount = appliedEdits.get(editKey) || 0;
      if (prevCount >= 2) {
        return { success: false, content: `This edit was already applied ${prevCount} time(s) to ${filePath}. The oldString still matches the current file — the edit likely succeeded already. Re-read the file with read_file to see the current state, then make a DIFFERENT edit.` };
      }

      const loadContent = () => {
        const chunks = base64Store.getChunks(entry.chunks.map(c => c.id));
        let content = joinChunks(chunks);
        // Reconcile CRLF files (from local/vcs sources) against LF oldStrings.
        if (content.includes('\r\n') && !cleanedOldString.includes('\r\n')) {
          content = content.replace(/\r\n/g, '\n');
        }
        return content;
      };
      let matchContent = loadContent();
      console.log(`[Edit] ${filePath}: loaded ${matchContent.length} chars (${entry.chunks.length} chunks)`);

      // Content-bleed guard: the joined content should be the file itself. A
      // multi-hundred-KB join for a file the model read as tens of lines means
      // the store entry is polluted (pre-fix chunk bleed) — scans against it
      // are where the app froze. Refresh from GitHub if possible, otherwise
      // fail fast with guidance instead of scanning corrupt content.
      if (matchContent.length > 1_000_000) {
        console.error(`[Edit] ${filePath}: abnormal joined content size ${matchContent.length} chars (content-bleed signature)`);
        if (githubContext) {
          try {
            const fresh = await withTimeout(
              fetchFileContent(githubContext.owner, githubContext.repo, filePath, githubContext.token, repoRefOf(githubContext)),
              TOOL_TIMEOUT_MS,
              `edit-bleed-refresh(${filePath})`,
            );
            if (fresh) {
              await persistFileContent(storeId, filePath, fresh);
              entry = store.getEntry(storeId);
              matchContent = loadContent();
              console.warn(`[Edit] ${filePath}: re-fetched from GitHub after content-bleed signature (${matchContent.length} chars)`);
            }
          } catch (err) {
            console.warn(`[Edit] bleed-refresh failed for ${filePath}: ${err.message}`);
          }
        }
        if (matchContent.length > 1_000_000) {
          return {
            success: false,
            content: `edit failed: ${filePath}'s stored content is abnormally large (${Math.round(matchContent.length / 1000)}k chars — store corruption signature). Call read_file("${filePath}") to see the current stored text, then re-try with a targeted oldString; re-scanning the repository will also rebuild the store.`,
          };
        }
      }

      const wholeFileRefusal = refuseWholeFileEdit(matchContent, cleanedOldString, filePath);
      if (wholeFileRefusal) return wholeFileRefusal;

      const attemptEdit = async (content) => {
        console.log(`[Edit] ${filePath}: matching ${cleanedOldString.length}-char oldString...`);
        const match = await findMatch(content, cleanedOldString, { filePath });
        console.log(`[Edit] ${filePath}: match stage done (${match ? (match.timeout ? 'timeout' : match.ambiguous ? `ambiguous x${match.ambiguous.length}` : `via ${match.strategy}`) : 'no match'})`);
        if (!match) return { match: null };
        if (match.timeout) return { timeout: true };
        if (match.ambiguous) return { ambiguous: match };
        if (match.strategy !== 'exact' && match.length > cleanedOldString.length * 2) {
          return { oversized: true, match };
        }
        const updated = content.slice(0, match.index) + newString + content.slice(match.index + match.length);
        return { match, updated };
      };

      let attempt = await attemptEdit(matchContent);
      if (!attempt.match && !attempt.oversized && githubContext && !isStoragePath(filePath)) {
        // The content store may hold a stale copy (persisted from an earlier
        // session). Re-fetch the current file from GitHub and retry once.
        try {
          const fresh = await withTimeout(
            fetchFileContent(githubContext.owner, githubContext.repo, filePath, githubContext.token, repoRefOf(githubContext)),
            TOOL_TIMEOUT_MS,
            `edit-refresh(${filePath})`,
          );
          if (fresh) {
            await persistFileContent(storeId, filePath, fresh);
            entry = store.getEntry(storeId);
            matchContent = loadContent();
            const refreshRefusal = refuseWholeFileEdit(matchContent, cleanedOldString, filePath);
            if (refreshRefusal) return refreshRefusal;
            attempt = await attemptEdit(matchContent);
            if (attempt.match) {
              console.log(`[Edit] ${filePath}: store was stale — re-fetched from GitHub and matched`);
            }
          }
        } catch (err) {
          console.warn(`[Edit] refresh failed for ${filePath}: ${err.message}`);
        }
      }

      const COMPRESSION_NOTE = `\n\nThe exact text may have been compressed or summarized in context — copy oldString verbatim from the numbered lines above (line numbers are stripped automatically), or call read_file for the exact range.`;

      if (attempt.ambiguous) {
        const lines = attempt.ambiguous.ambiguous.join(', ');
        const firstOccurrence = attempt.ambiguous.ambiguous[0];
        const region = regionText(matchContent, firstOccurrence - 6, firstOccurrence + 6);
        return {
          success: false,
          content: `edit failed: oldString appears at ${attempt.ambiguous.ambiguous.length} locations in ${filePath} (lines ${lines}). Include more surrounding context in oldString to disambiguate which block you intend to change.\n\nCurrent text near the first occurrence (line ${firstOccurrence}):\n${region}${COMPRESSION_NOTE}`,
        };
      }

      if (!attempt.match) {
        const firstLine = oldString.split('\n')[0].slice(0, 80);
        const cleanedFirstLine = cleanedOldString.split('\n')[0].slice(0, 80);
        const contentLines = matchContent.split('\n');
        let closestLine = -1;
        let closestContent = '';
        for (let i = 0; i < contentLines.length; i++) {
          if (contentLines[i].includes(cleanedFirstLine)) { closestLine = i + 1; closestContent = contentLines[i].slice(0, 120); break; }
        }
        let hint = '';
        if (attempt.timeout) {
          hint = ` The match search ran out of its time budget - the oldString is too large for this file. Use a SMALLER, targeted oldString (one block, ~5-40 lines you have read this session).`;
        } else if (hadLineNumbers) {
          hint = ` Line number prefixes (e.g. "10: code") were stripped from oldString but still no match.`;
        }
        let regionBlock = '';
        if (closestLine !== -1) {
          regionBlock = `\n\nCurrent text around line ${closestLine}:\n${regionText(matchContent, closestLine - 15, closestLine + 15)}`;
          hint += ` The first line was found near line ${closestLine}:\n  Provided:   "${firstLine}"\n  File near ${closestLine}: "${closestContent}"\n  Match the indentation and content exactly — line numbers are automatically stripped.`;
        } else {
          const nearest = findNearestRegion(matchContent, cleanedOldString);
          if (nearest) {
            regionBlock = `\n\nClosest matching region (near line ${nearest.line}):\n${nearest.text}`;
            hint += ` The oldString was not found verbatim in the file's current content.`;
          } else {
            hint += ` The oldString was not found in the file's current content. Re-read the file with read_file and provide the exact text from its output (line numbers are stripped automatically).`;
          }
        }
        return { success: false, content: `edit failed: oldString not found in ${filePath}.${hint}${regionBlock}${COMPRESSION_NOTE}` };
      }
      if (attempt.oversized) {
        const startLine = offsetToLine(matchContent, attempt.match.index);
        const endLine = offsetToLine(matchContent, attempt.match.index + attempt.match.length);
        return {
          success: false,
          content: `edit failed: fuzzy match span (${attempt.match.length} chars) is more than 2x the oldString (${cleanedOldString.length} chars). This usually means the oldString matched a larger block than intended.\n\nCurrent text the fuzzy matcher latched onto (lines ${startLine}-${endLine}):\n${regionText(matchContent, startLine - 8, endLine + 8)}${COMPRESSION_NOTE}`,
        };
      }

      const updated = attempt.updated;
      appliedEdits.set(editKey, (appliedEdits.get(editKey) || 0) + 1);
      // Record the edit as a MINIMAL diff (pre-edit → post-edit), not the
      // model's raw oldString/newString. Consumers (synthetic code blocks,
      // pending changes) then show only the changed lines even when the model
      // passed a whole-file oldString/newString.
      const minimalHunks = diffToHunks(matchContent, updated);
      if (minimalHunks.length > 0) {
        for (const h of minimalHunks) {
          appliedEditRecords.push({ filePath, oldString: h.oldString, newString: h.newString, minimal: true });
        }
      } else {
        appliedEditRecords.push({ filePath, oldString: cleanedOldString, newString });
      }
      console.log(`[Edit] ${filePath}: persisting ${updated.length} chars...`);
      await persistFileContent(storeId, filePath, updated);
      console.log(`[Edit] ${filePath}: persisted (round-trip integrity check ran)`);
      editedFileSnapshots.set(filePath, updated);
      notifyFileEditedForTool(filePath, planContext, { before: matchContent, after: updated });

      const oldLines = cleanedOldString.split('\n');
      const newLines = newString.split('\n');
      const startLine = matchContent.slice(0, attempt.match.index).split('\n').length;
      lastEditLines.set(filePath, startLine);
      const updatedLines = updated.split('\n');
      const contextBefore = 5;
      const contextAfter = 5;
      const showStart = Math.max(0, startLine - 1 - contextBefore);
      const showEnd = Math.min(updatedLines.length, startLine - 1 + newLines.length + contextAfter);
      const contextBlock = updatedLines.slice(showStart, showEnd)
        .map((line, i) => `${showStart + i + 1}: ${line}`)
        .join('\n');
      const summary = `Successfully edited ${filePath} at line ${startLine} (${matchContent.length} → ${updated.length} chars, ${newLines.length - oldLines.length >= 0 ? '+' : ''}${newLines.length - oldLines.length} lines). File now has ${updatedLines.length} lines.`;
      let minimalNote = '';
      const preLines = matchContent.split('\n').length;
      if (preLines > 40 && oldLines.length / preLines > 0.5) {
        const changedLines = minimalHunks.reduce((n, h) => n + h.oldString.split('\n').length + h.newString.split('\n').length, 0);
        minimalNote = `\n\nNote: your oldString spanned ${oldLines.length}/${preLines} lines of ${filePath}. The edit was applied as a minimal ${changedLines}-line diff — prefer targeted edits (one function or block per call) so changes stay reviewable.`;
      }
      const importLines = updatedLines.slice(0, 30).map((line, i) => `${i + 1}: ${line}`).join('\n');
      console.log(`[Edit] ${filePath}: replaced ${cleanedOldString.length} chars at line ${startLine} → ${newString.length} chars${hadLineNumbers ? ' (line numbers stripped)' : ''}`);
      const importNote = importValidationNote(filePath, updated, effectiveFileTree, planContext);
      return { success: true, content: `${summary}${minimalNote}${importNote}\n\nImports at top of file (lines 1-${Math.min(30, updatedLines.length)}):\n${importLines}\n\nContext around edit (${showStart + 1}-${showEnd}):\n${contextBlock}` };
    }

    case 'write': {
      const filePath = normalizePath(args.filePath);
      const content = args.content;
      if (!filePath || content == null) {
        return { success: false, content: 'write requires "filePath" and "content" parameters' };
      }
      if (isStoragePath(filePath)) {
        return { success: false, content: `write rejected: "${filePath}" is a storage upload (an SVG plane document), not a repository file. Use the edit tool to change its content.` };
      }
      const existingFile = effectiveFileTree.some(f => f === filePath) || !!repoFileContentFor(filePath);
      const storeId = `repo:${filePath}`;
      const existsInStore = !!store.getEntry(storeId) || !!store.getEntry(`github:${filePath}`);
      if (existingFile || existsInStore) {
        return {
          success: false,
          content: `write rejected: "${filePath}" already exists in the repository. Use the edit tool (filePath/oldString/newString) to modify existing files, or pick a different path for a genuinely new file.`,
        };
      }
      if (!existingFile) {
        // Anti-hallucination guard, relaxed to the repo ROOT: new
        // subdirectories under a known root are legitimate greenfield work
        // (there is no mkdir tool — measured: the model fell back to
        // delivering text blocks for files in new directories, which lands
        // them outside the editable store). A fabricated root directory is
        // still rejected — but only in ESTABLISHED trees, and only for
        // paths that actually have a directory component:
        //   1. A root-LEVEL file (no "/") has no directory to verify — its
        //      "root segment" is the filename itself, which can never be in
        //      the tree for a file that doesn't exist yet. Guarding it made
        //      every new root-level file (package.json, index.html, …)
        //      un-writable in any non-empty repo.
        //   2. A scaffold-stage tree (a handful of files) is greenfield by
        //      definition — new top-level directories ARE the work product,
        //      and blocking them re-triggers the exact text-block fallback
        //      this guard was relaxed to avoid.
        const treeIsScaffold = effectiveFileTree.length <= 5;
        if (!treeIsScaffold && filePath.includes('/')) {
          const rootSegment = filePath.split('/')[0];
          const rootKnown = effectiveFileTree.some((f) => f.split('/')[0] === rootSegment);
          if (!rootKnown) {
            return {
              success: false,
              content: `Cannot create "${filePath}": its root directory "${rootSegment}/" does not exist in the repository. Use list_files to check the real tree, or edit existing files instead of inventing paths.`,
            };
          }
        }
      }
      await persistFileContent(storeId, filePath, content);
      editedFileSnapshots.set(filePath, content);
      createdFilePaths.add(filePath);
      notifyFileEditedForTool(filePath, planContext, { before: null, after: content });

      // Register the new path in the cached repo tree so subsequent rounds'
      // FILE TREE sees model-created files (previously they stayed invisible
      // until a rescan, and the model had to re-discover them from the
      // component index).
      let newDirNote = '';
      if (!existingFile) {
        try {
          const cs = useCodeStore.getState();
          const tree = Array.isArray(cs.repoFileTree) ? cs.repoFileTree : [];
          if (!tree.includes(filePath)) {
            cs.setRepoContext(
              [...tree, filePath],
              { ...(cs.repoFileContents || {}), [filePath]: content },
            );
            const parentDir = filePath.split('/').slice(0, -1).join('/');
            if (parentDir && !tree.some((f) => f.startsWith(parentDir + '/'))) {
              newDirNote = ` Created in new directory ${parentDir}/.`;
            }
          }
        } catch { /* tree update is best-effort */ }
      }

      console.log(`[Write] ${filePath}: wrote ${content.length} chars (persisted to store)`);
      const importNote = importValidationNote(filePath, content, effectiveFileTree, planContext);
      return { success: true, content: `Successfully wrote ${content.length} chars to ${filePath}.${newDirNote}${importNote}` };
    }

    case 'ask_user': {
      // Normally intercepted in the orchestrator (which owns the UI round-trip).
      // Reaching here means the tool was called outside a user-interactive run
      // (e.g. a sub-agent), so no answer can be collected — tell the caller to
      // proceed on a stated assumption instead of blocking.
      const question = typeof args.question === 'string' ? args.question.trim() : '';
      if (!question) return { success: false, content: 'ask_user requires a "question" parameter' };
      if (depth >= 1) {
        return { success: false, content: 'ask_user is unavailable inside a sub-agent. Decide on a reasonable assumption, state it in your summary, and continue.' };
      }
      return { success: false, content: `ask_user is unavailable in this context. Proceed on a reasonable assumption and state it clearly in your response.` };
    }

    case 'task': {
      if (depth >= 1) {
        return { success: false, content: 'Sub-agents cannot spawn further sub-agents. Complete your research with the available tools instead.' };
      }
      if (!runSubAgent) {
        return { success: false, content: 'Sub-agent execution is not available in this context.' };
      }
      const prompt = args.prompt;
      if (!prompt) return { success: false, content: 'task requires a "prompt" parameter' };
      try {
        console.log(`[SubAgent] Spawning sub-agent (depth=${depth + 1}): "${prompt.slice(0, 100)}..."`);
        const subResult = await runSubAgent({
          prompt,
          tools: computeSubAgentTools(),
          systemPrompt: SUB_AGENT_SYSTEM_PROMPT,
          githubContext,
          fileTree: effectiveFileTree,
          depth: depth + 1,
          onProgress: onSubAgentProgress,
        });
        console.log(`[SubAgent] Sub-agent returned ${subResult.length} chars`);
        return { success: true, content: subResult };
      } catch (err) {
        console.warn(`[SubAgent] Sub-agent failed:`, err.message);
        return { success: false, content: `Sub-agent error: ${err.message}` };
      }
    }

    case 'create_plan': {
      const title = args.title;
      if (!title) return { success: false, content: 'create_plan requires a "title" parameter' };
      try {
        const store = usePlanStore.getState();
        // Live binding first — an earlier create_plan in the same run may
        // have rebound the window after the caller snapshotted planContext.
        const liveBinding = planContext?.windowId != null
          ? store.getBoundPlanId(planContext.windowId)
          : null;
        const boundPlanId = (liveBinding && store.plans[liveBinding] ? liveBinding : null)
          || planContext?.planId
          || null;
        if (boundPlanId && store.plans[boundPlanId]) {
          // This chat window already owns a plan — reuse it and just retitle,
          // so its task list and run history stay intact.
          await store.renamePlan(boundPlanId, title);
          store.openPlanWindow(boundPlanId);
          const { tasks } = store.getPlanState(boundPlanId);
          return { success: true, content: `Using this window's plan "${title}" (id: ${boundPlanId}, ${tasks.length} existing tasks). Add tasks with add_task.` };
        }
        const { plan, tasks } = store.getPlanState(boundPlanId);
        const hasActiveTask = (tasks || []).some(
          (task) => task.status === 'working_on' || task.status === 'to_review'
        );
        if (plan && hasActiveTask) {
          return {
            success: false,
            content: 'This plan has a task in progress or awaiting review. Finish or reject it before creating a new plan.',
          };
        }
        if (plan) {
          // Unbound window with an existing plan: adopt that plan instead of
          // minting a second, window-less one. add_task's fallback routes to
          // the fallback plan anyway, so a freshly minted plan would diverge
          // from where the tasks actually land.
          await store.renamePlan(plan.id, title);
          if (planContext?.windowId != null) {
            store.bindPlanToWindow(planContext.windowId, plan.id);
          }
          store.openPlanWindow(plan.id);
          return { success: true, content: `Using this space's plan "${title}" (id: ${plan.id}, ${tasks.length} existing tasks). Add tasks with add_task.` };
        }
        const newPlan = await store.createPlan(title);
        if (!newPlan) return { success: false, content: 'Failed to create plan.' };
        if (planContext?.windowId != null) {
          // Auto-bind: the window whose LLM created the plan now works it.
          store.bindPlanToWindow(planContext.windowId, newPlan.id);
        }
        store.openPlanWindow(newPlan.id);
        return { success: true, content: `Created plan "${newPlan.title}" (id: ${newPlan.id}). Add tasks with add_task.` };
      } catch (err) {
        return { success: false, content: `Failed to create plan: ${err.message}` };
      }
    }

    case 'add_task': {
      const text = args.text;
      if (!text) return { success: false, content: 'add_task requires a "text" parameter' };
      try {
        const { plan } = resolvePlanStateForTool(planContext);
        if (!plan) return { success: false, content: 'No active plan. Call create_plan first.' };
        const user = useAuthStore.getState().getUser();
        const task = await usePlanStore.getState().addTask(
          plan.id,
          text,
          user?.uid || user?.sub || 'anonymous',
          user?.name || 'Anonymous',
          user?.picture || null,
        );
        if (!task) return { success: false, content: 'Failed to add task.' };
        return { success: true, content: `Added task: "${task.text}" (id: ${task.id})` };
      } catch (err) {
        return { success: false, content: `Failed to add task: ${err.message}` };
      }
    }

    case 'complete_task': {
      const taskRef = args.task;
      if (!taskRef) return { success: false, content: 'complete_task requires a "task" parameter (text or id)' };
      try {
        const { planId, plan, tasks } = resolvePlanStateForTool(planContext);
        if (!plan) return { success: false, content: 'No active plan.' };
        const run = usePlanRunStore.getState().getRun(planId);
        const runActive = ['running', 'waiting_for_review', 'waiting_for_push', 'stopping']
          .includes(run.status);
        if (runActive && run.spaceId === plan.spaceId) {
          return {
            success: false,
            content: 'Plan runs manage task completion automatically after ticket acceptance and PR merge.',
          };
        }
        const task = tasks.find((t) => t.id === taskRef || t.text.includes(taskRef));
        if (!task) return { success: false, content: `No matching task found for "${taskRef}". Use get_plan to see available tasks.` };
        await completeTaskApi(plan.id, task.id);
        usePlanStore.getState().completeTask(task.id);
        return { success: true, content: `Completed task: "${task.text}"` };
      } catch (err) {
        return { success: false, content: `Failed to complete task: ${err.message}` };
      }
    }

    case 'get_plan': {
      const { store, planId, plan, tasks } = resolvePlanStateForTool(planContext);
      if (!plan) return { success: true, content: 'No active plan. Call create_plan to start one.' };
      const todoTasks = tasks.filter((t) => t.status === 'todo');
      const completedTasks = tasks.filter((t) => t.status === 'completed');
      let output = `Plan: "${plan.title}" (${tasks.length} tasks)\n`;
      if (todoTasks.length > 0) {
        output += `\nTo Do:\n${todoTasks.map((t, i) => `  ${i + 1}. ${t.text} (by ${t.userName})`).join('\n')}`;
      }
      if (completedTasks.length > 0) {
        output += `\nCompleted:\n${completedTasks.map((t, i) => `  ${i + 1}. ${t.text} (by ${t.userName})`).join('\n')}`;
      }
      if (tasks.length === 0) output += '\nNo tasks yet. Use add_task to add one.';

      // Cross-user visibility: other LLMs assigned to this plan (any browser)
      // and what they last did, so workers never duplicate effort. Own
      // identity (this window's user + provider + model) is filtered out.
      const ownUser = useAuthStore.getState().getUser();
      const ownUserId = ownUser?.uid || ownUser?.sub || 'anonymous';
      const ownKey = `${ownUserId}\0${planContext?.providerId || ''}\0${planContext?.model || ''}`;
      const assignments = (store.assignmentsByPlan[planId] || []).filter(
        (a) => `${a.userId}\0${a.providerId}\0${a.model}` !== ownKey
      );
      if (assignments.length > 0) {
        output += `\nOther LLMs assigned to this plan:\n${
          assignments.map((a) => `  - ${a.userName}${a.model ? ` (${a.model})` : ''}`).join('\n')
        }`;
      }
      const activity = (store.activityByPlan[planId] || [])
        .filter((a) => `${a.userId}\0${a.providerId}\0${a.model}` !== ownKey)
        .slice(0, 10);
      if (activity.length > 0) {
        const describe = (a) => {
          const who = a.userName || 'another LLM';
          const what = a.kind === 'file_edited'
            ? `edited ${a.detail || 'a file'}`
            : a.kind === 'task_claimed'
              ? `started task "${a.detail || ''}"`
              : a.kind === 'task_completed'
                ? `completed task "${a.detail || ''}"`
                : a.kind === 'prompt'
                  ? `was asked: "${a.detail || ''}"`
                  : a.kind;
          return `  - ${who} ${what}`;
        };
        output += `\nRecent activity by other workers (newest first):\n${activity.map(describe).join('\n')}`;
      }
      return { success: true, content: output };
    }

    case 'list_skills':
    case 'activate_skill':
    case 'deactivate_skill': {
      const toolDef = SKILL_MANAGEMENT_TOOL_DEFS.find(t => t.name === name);
      if (!toolDef) return { success: false, content: `Unknown skill tool: ${name}` };
      return toolDef.execute(args);
    }

    default:
      return { success: false, content: `Unknown tool: ${name}` };
  }
}
