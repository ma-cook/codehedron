/**
 * importValidator.js
 *
 * Validates import statements in LLM-generated file content against the
 * repository file tree plus the files the current run creates. The plan-run
 * pipeline was previously import-blind end to end: the edit/write guards are
 * purely textual, the PR commit is raw git plumbing, and the post-merge
 * scanner silently drops unresolvable imports. This module closes that gap at
 * two points:
 *   - Soft (mid-run): after each successful edit/write, unresolved imports
 *     get an advisory harness note so the model self-corrects before the run
 *     ends (a later tool call in the same run may still create the target).
 *   - Hard (pre-PR): over the run's complete final file set, where every
 *     relative/alias import must resolve exactly and named imports must
 *     exist in the target's exports. Broken imports never reach a PR.
 *
 * Validation is deliberately permissive to avoid false positives: bare
 * package specifiers are only checked when package.json is available; named
 * imports are only checked when the target module's content is known; and
 * type-only imports (`import type`) are ignored entirely.
 */

import { parseTsConfig, buildFileIndex, resolveImport } from '../moduleResolver';

const JS_FILE_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'];
const ASSET_EXTENSIONS = ['.css', '.scss', '.sass', '.less', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.json', '.woff', '.woff2', '.ttf', '.eot', '.mp3', '.mp4', '.wav', '.glb', '.gltf'];

// Node builtins commonly imported in tooling/scripts — never flagged.
const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto',
  'dgram', 'dns', 'domain', 'events', 'fs', 'http', 'http2', 'https', 'inspector',
  'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring',
  'readline', 'repl', 'stream', 'string_decoder', 'timers', 'tls', 'tty', 'url',
  'util', 'v8', 'vm', 'worker_threads', 'zlib',
]);

const isJsFile = (filePath) => JS_FILE_EXTENSIONS.some((ext) => filePath.endsWith(ext));

const normalizeSlashes = (p) => (p || '').replace(/\\/g, '/').replace(/^\.\//, '');

// ── Import statement parsing ─────────────────────────────────────────────────

/**
 * Extract import statements from JS/TS content.
 * Returns [{ specifier, named: string[], hasDefault: boolean, isTypeOnly }]
 *   - named: the EXPORTED names being imported (for `{ A as B }` that's A).
 *   - Side-effect imports carry no named/default.
 *   - `import type ...` statements are marked isTypeOnly and skipped by checks.
 * Re-export specifiers (`export ... from 'm'`) are collected as
 * { kind: 'reexport' } — their target must resolve, but no named check runs.
 */
export function collectImports(content) {
  // Strip full-line comments first: commented-out imports are dead code and
  // must not be validated (a naive scan would flag `// import X from './Old'`).
  const text = String(content || '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  const results = [];
  const seen = new Set();

  const push = (entry) => {
    const key = `${entry.kind}:${entry.specifier}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(entry);
  };

  // import Default, { A, B as C } from 'spec'   (possibly multi-line).
  // The negative lookahead excludes side-effect imports (`import 'spec'`) —
  // without it the lazy clause swallows the quote and rolls into the NEXT
  // statement's `from`, corrupting that statement's default/named parsing.
  const importFrom = /import\s+(?!['"])([\s\S]*?)\s+from\s*['"]([^'"]+)['"]/g;
  // export { A } from 'spec' / export * from 'spec' / export * as ns from 'spec'
  const reexportFrom = /export\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)\s*from\s*['"]([^'"]+)['"]/g;
  // Side-effect / dynamic imports: import 'spec'; import('spec');
  const sideEffect = /(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]/g;
  const dynamicImport = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

  let match;
  while ((match = importFrom.exec(text)) !== null) {
    const clause = match[1] || '';
    const specifier = match[2];
    const isTypeOnly = /^\s*type\b/.test(clause);
    push({
      kind: 'import',
      specifier,
      isTypeOnly,
      named: isTypeOnly ? [] : parseNamedClause(clause),
      hasDefault: !isTypeOnly && parseHasDefault(clause),
    });
  }
  while ((match = reexportFrom.exec(text)) !== null) {
    push({ kind: 'reexport', specifier: match[1], isTypeOnly: false, named: [], hasDefault: false });
  }
  while ((match = sideEffect.exec(text)) !== null) {
    push({ kind: 'import', specifier: match[1], isTypeOnly: false, named: [], hasDefault: false });
  }
  while ((match = dynamicImport.exec(text)) !== null) {
    push({ kind: 'import', specifier: match[1], isTypeOnly: false, named: [], hasDefault: false });
  }
  return results;
}

function parseNamedClause(clause) {
  const braceMatch = /\{([\s\S]*?)\}/.exec(clause);
  if (!braceMatch) return [];
  const names = [];
  for (const part of braceMatch[1].split(',')) {
    const cleaned = part.trim();
    if (!cleaned || cleaned.startsWith('*')) continue;
    // `A as B` imports the exported name A (B is the local alias).
    const asMatch = /^([\w$]+)\s+as\s+[\w$]+$/.exec(cleaned);
    names.push(asMatch ? asMatch[1] : cleaned.split(/\s+/)[0]);
  }
  return names.filter(Boolean);
}

function parseHasDefault(clause) {
  const withoutBraces = clause.replace(/\{[\s\S]*?\}/, '').trim();
  return withoutBraces.length > 0 && !withoutBraces.startsWith('*');
}

// ── Export parsing (for named-import checks) ────────────────────────────────

/**
 * Extract the exported names of a module from its content. Permissive by
 * design: includes value exports, type exports, interfaces, and re-exports;
 * a module using `export * from` reports `wildcard: true` and importers of
 * it skip named checks entirely (names may come from the re-exported module).
 */
export function collectExports(content) {
  const text = String(content || '');
  const names = new Set();
  let hasDefault = false;
  let wildcard = false;

  if (/\bexport\s+default\b/.test(text)) hasDefault = true;

  let match;
  const declRe = /\bexport\s+(?:declare\s+)?(?:async\s+)?(?:const|let|var|function\s*\*?|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
  while ((match = declRe.exec(text)) !== null) names.add(match[1]);

  const listRe = /\bexport\s+(?:type\s+)?\{([^}]*)\}/g;
  while ((match = listRe.exec(text)) !== null) {
    for (const part of match[1].split(',')) {
      const cleaned = part.trim();
      if (!cleaned || cleaned.startsWith('*')) continue;
      // `export { a as b }` exports b.
      const asMatch = /^[\w$]+\s+as\s+([\w$]+)$/.exec(cleaned);
      names.add(asMatch ? asMatch[1] : cleaned.split(/\s+/)[0]);
    }
  }

  if (/\bexport\s+\*\s+from\b/.test(text)) wildcard = true;

  return { names, hasDefault, wildcard };
}

// ── Validation ──────────────────────────────────────────────────────────────

function isRelative(specifier) {
  return specifier.startsWith('./') || specifier.startsWith('../');
}

function isAssetSpecifier(specifier) {
  return ASSET_EXTENSIONS.some((ext) => specifier.toLowerCase().endsWith(ext));
}

function resolveAssetPath(specifier, fromFile, validPaths) {
  const baseDir = fromFile.split('/').slice(0, -1).join('/');
  const raw = baseDir ? `${baseDir}/${specifier}` : specifier;
  // Normalize '.'/'..' segments the same way resolveRelative does, so
  // '../styles.css' from src/pages/ resolves against the tree correctly.
  const parts = raw.split('/');
  const normalized = [];
  for (const part of parts) {
    if (part === '..') normalized.pop();
    else if (part !== '.' && part !== '') normalized.push(part);
  }
  const joined = normalized.join('/');
  const candidates = [joined, joined.replace(/^\//, '')];
  for (const candidate of candidates) {
    if (validPaths.has(candidate)) return candidate;
  }
  return null;
}

function packageJsonDependencyNames(packageJsonContent) {
  if (!packageJsonContent) return null;
  try {
    const pkg = JSON.parse(packageJsonContent);
    const names = new Set();
    for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const dep of Object.keys(pkg[key] || {})) names.add(dep);
    }
    return names;
  } catch {
    return null;
  }
}

function bareSpecifierRoot(specifier) {
  if (specifier.startsWith('@')) {
    const segments = specifier.split('/');
    return segments.slice(0, 2).join('/');
  }
  return specifier.split('/')[0];
}

/**
 * Validate the imports of one file's content.
 *
 * @param {Object} opts
 * @param {string} opts.filePath - The importing file's repo path.
 * @param {string} opts.content - The file's (post-edit) content.
 * @param {string[]} opts.fileTree - Repo file paths (existence set).
 * @param {string[]} [opts.extraFiles] - Files created/edited this run — also
 *   valid resolution targets (paths, repo-style).
 * @param {Object<string, string>} [opts.fileContents] - path → content, used
 *   for named-import checks (repoFileContents + the run's final contents).
 * @param {string} [opts.tsconfigContent] - Raw tsconfig.json (alias support).
 * @param {string} [opts.packageJsonContent] - Raw package.json; when absent,
 *   bare/package specifiers are skipped (warn-level only).
 * @returns {{ errors: Array<{ specifier, kind, message }> }}
 */
export function validateFileImports({
  filePath,
  content,
  fileTree = [],
  extraFiles = [],
  fileContents = {},
  tsconfigContent = null,
  packageJsonContent = null,
}) {
  const errors = [];
  if (!isJsFile(filePath)) return { errors };

  const filePathNorm = normalizeSlashes(filePath);
  const allPaths = [...fileTree.map(normalizeSlashes), ...extraFiles.map(normalizeSlashes)];
  const validPaths = new Set(allPaths);
  const tsConfig = parseTsConfig(tsconfigContent);
  const fileIndex = buildFileIndex(allPaths);
  const dependencies = packageJsonDependencyNames(packageJsonContent);

  for (const entry of collectImports(content)) {
    if (entry.isTypeOnly) continue;
    const { specifier } = entry;

    // Relative and aliased specifiers must resolve to a real file.
    if (isRelative(specifier) || isAssetSpecifier(specifier)) {
      if (isAssetSpecifier(specifier)) {
        const resolved = resolveAssetPath(specifier, filePathNorm, validPaths);
        if (!resolved) {
          errors.push({
            specifier,
            file: filePath,
            kind: 'unresolved',
            names: entry.named || [],
            hasDefault: !!entry.hasDefault,
            message: `import '${specifier}' in ${filePath} does not resolve to any file in the repo or created this run`,
          });
        }
        continue;
      }
      const resolved = resolveImport(specifier, filePathNorm, tsConfig, fileIndex);
      if (!resolved) {
        errors.push({
          specifier,
          file: filePath,
          kind: 'unresolved',
          names: entry.named || [],
          hasDefault: !!entry.hasDefault,
          message: `import '${specifier}' in ${filePath} does not resolve to any file in the repo or created this run`,
        });
        continue;
      }
      checkNamedImports(entry, resolved, fileContents, errors);
      continue;
    }

    // Bare/package specifier: resolve local basenames first (monorepo style),
    // then package.json dependencies, then node builtins.
    const resolved = resolveImport(specifier, filePathNorm, tsConfig, fileIndex);
    if (resolved) {
      checkNamedImports(entry, resolved, fileContents, errors);
      continue;
    }
    if (specifier.startsWith('node:')) continue;
    if (NODE_BUILTINS.has(bareSpecifierRoot(specifier))) continue;
    if (dependencies) {
      if (!dependencies.has(bareSpecifierRoot(specifier))) {
        errors.push({
          specifier,
          file: filePath,
          kind: 'unresolved-package',
          names: entry.named || [],
          hasDefault: !!entry.hasDefault,
          message: `import '${specifier}' in ${filePath} is not a repo module and '${bareSpecifierRoot(specifier)}' is not in package.json dependencies`,
        });
      }
      continue;
    }
    // package.json unavailable — bare specifiers cannot be judged; skip.
  }

  return { errors };
}

function checkNamedImports(entry, resolvedPath, fileContents, errors) {
  if (entry.kind !== 'import') return;
  const targetContent = fileContents[resolvedPath] ?? fileContents[normalizeSlashes(resolvedPath)];
  if (targetContent == null) return; // content unknown — no named check
  const exports = collectExports(targetContent);
  if (exports.wildcard) return;
  if (entry.hasDefault && !exports.hasDefault) {
    errors.push({
      specifier: entry.specifier,
      kind: 'named',
      message: `default import from '${entry.specifier}' (resolves to ${resolvedPath}) but that module has no default export`,
    });
  }
  for (const name of entry.named) {
    if (!exports.names.has(name)) {
      errors.push({
        specifier: entry.specifier,
        kind: 'named',
        message: `imported name '${name}' from '${entry.specifier}' (resolves to ${resolvedPath}) is not exported by that module`,
      });
    }
  }
}

/**
 * Validate a complete set of final file contents (the pre-PR hard gate).
 * Every changed file is a valid resolution target, and named imports are
 * checked against the FINAL content of their targets (changed or unchanged).
 *
 * @param {Object} opts
 * @param {Array<{ filePath: string, proposed: string }>} opts.changes
 * @param {string[]} [opts.fileTree]
 * @param {Object<string, string>} [opts.repoFileContents]
 * @returns {{ errors: Array<{ specifier, kind, message }> }}
 */
export function validateChanges({ changes, fileTree = [], repoFileContents = {} }) {
  const changePaths = changes.map((change) => normalizeSlashes(change.filePath));
  const fileContents = { ...repoFileContents };
  for (const change of changes) {
    fileContents[normalizeSlashes(change.filePath)] = change.proposed;
  }
  const tsconfigContent = fileContents['tsconfig.json'] ?? repoFileContents['tsconfig.json'] ?? null;
  const packageJsonContent = fileContents['package.json'] ?? repoFileContents['package.json'] ?? null;

  const errors = [];
  for (const change of changes) {
    const report = validateFileImports({
      filePath: change.filePath,
      content: change.proposed,
      fileTree,
      extraFiles: changePaths,
      fileContents,
      tsconfigContent,
      packageJsonContent,
    });
    errors.push(...report.errors);
  }
  return { errors };
}

// ── Plan-provider classification ───────────────────────────────────────────

/**
 * Match an UNRESOLVED import specifier against the plan's task texts to
 * determine who will provide the module (the planner's task contract makes
 * tasks state exact file paths, so a consumer written before its provider
 * task runs can be steered precisely instead of failing the delivery gate).
 *
 * Resolution: a relative specifier is joined against the importing file's
 * directory to a candidate repo path ('../robot/RobotFactory.js' from
 * src/player/ → 'src/robot/RobotFactory.js'); task texts are then searched
 * for that path, or its basename as a fallback. Non-relative specifiers
 * match on the basename only.
 *
 * @param {string} specifier - The unresolved import specifier.
 * @param {string} importingFilePath - Repo path of the importing file.
 * @param {Array<{ text?: string, status?: string }>} tasks - Plan tasks
 *   (any shape carrying `.text` and `.status`).
 * @returns {{ task: Object, status: string, text: string, candidatePath: string | null } | null}
 *   The providing plan task, its status ('working_on' for the current task,
 *   'todo' for a later one), and the resolved candidate repo path for the
 *   module (where a placeholder should be created), or null when no task
 *   text references it.
 */
export function matchPlanProvider(specifier, importingFilePath, tasks = []) {
  if (!specifier || !Array.isArray(tasks) || tasks.length === 0) return null;

  const spec = normalizeSlashes(specifier);
  const importingDir = normalizeSlashes(importingFilePath || '').split('/').slice(0, -1).join('/');

  let candidatePath = null;
  let basename = null;
  if (spec.startsWith('./') || spec.startsWith('../')) {
    const parts = `${importingDir}/${spec}`.split('/');
    const resolved = [];
    for (const part of parts) {
      if (part === '..') resolved.pop();
      else if (part !== '.' && part !== '') resolved.push(part);
    }
    candidatePath = resolved.join('/');
    basename = candidatePath.split('/').pop() || null;
  } else {
    basename = spec.split('/').pop() || null;
  }
  if (!candidatePath && !basename) return null;

  for (const task of tasks) {
    const text = String(task?.text || '');
    if (!text) continue;
    if (candidatePath && text.includes(candidatePath)) {
      return { task, status: task.status || 'todo', text, candidatePath };
    }
  }
  // Path miss: basename fallback (covers loosely-worded task texts). Both the
  // full basename ('RobotFactory.js') and the extension-stripped stem
  // ('RobotFactory') are tried, so tasks that name the module without its
  // extension still classify. Advisory-only consequences keep the slight
  // false-positive risk acceptable.
  const basenameStem = basename?.replace(/\.[a-z0-9]+$/i, '') || null;
  if (basename) {
    for (const task of tasks) {
      const text = String(task?.text || '');
      if (!text) continue;
      if (text.includes(basename) || (basenameStem && text.includes(basenameStem))) {
        return { task, status: task.status || 'todo', text, candidatePath };
      }
    }
  }
  return null;
}

// ── Placeholder generation (delivery-gate self-healing) ───────────────────

const PLACEHOLDER_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx']);

/**
 * Deterministic placeholder module for an unresolved import that a LATER
 * plan task provides. The consumer's import resolves, the PR builds, and
 * any premature call fails loudly with a pointer to the replacing task —
 * the providing task overwrites this file with the real implementation.
 *
 * Kept deliberately tiny: the file exists to make imports resolve, not to
 * implement anything, and its small size keeps the LATER task's
 * read-then-edit replacement cheap within its reasoning budget.
 *
 * @param {Object} opts
 * @param {string} opts.filePath - Repo path for the placeholder (an
 *   extension is appended when missing).
 * @param {string[]} [opts.names] - Exported names the consumer imports.
 * @param {boolean} [opts.hasDefault] - Whether a default export is needed.
 * @param {string} [opts.providerText] - Snippet of the providing task's
 *   text, quoted in the header and the stub error messages.
 * @returns {{ filePath: string, content: string }}
 */
export function buildPlaceholderContent({ filePath, names = [], hasDefault = false, providerText = '' }) {
  let path = normalizeSlashes(filePath || '');
  const extension = path.slice(path.lastIndexOf('.'));
  if (!PLACEHOLDER_EXTENSIONS.has(extension)) {
    path = `${path}.js`;
  }

  const provider = String(providerText || '').replace(/\s+/g, ' ').trim().slice(0, 110);
  const lines = [
    `// PLACEHOLDER — auto-created by the plan delivery gate.`,
    `// Replaced by the plan task: ${provider || '(a later task in this plan)'}`,
    `// Do not extend this stub — implement the real module in that task instead.`,
  ];
  if (names.length === 0 && !hasDefault) {
    lines.push(`// Side-effect import placeholder: the module only needs to exist.`);
  } else {
    const message = `Placeholder for ${path} — the real implementation is provided by a later plan task.`;
    for (const name of names) {
      lines.push('');
      lines.push(`export function ${name}() {`);
      lines.push(`  throw new Error(${JSON.stringify(message)});`);
      lines.push(`}`);
    }
    if (hasDefault) {
      lines.push('');
      lines.push(`export default function __placeholder() {`);
      lines.push(`  throw new Error(${JSON.stringify(message)});`);
      lines.push(`}`);
    }
  }
  lines.push('');
  return { filePath: path, content: lines.join('\n') };
}
