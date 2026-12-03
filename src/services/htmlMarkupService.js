// ---------------------------------------------------------------------------
// htmlMarkupService — plane-element-to-HTML serializer for the plane HTML
// builder overlay.
//
// Converts the HTML builder store's element list (produced by the builder
// overlay's canvas tools: sections, headings, paragraphs, images, buttons and
// dividers) into a standalone HTML document that can be saved through the
// storage API and re-parsed later for re-editing.
//
// This module is the single source of truth for the HTML document that reaches
// storage. The builder's live code view delegates its serialization to
// `buildHtmlDocument`, so what the user previews is byte-for-byte what gets
// saved/exported. The module is pure (no imports, no DOM) so it also runs in
// tests and workers.
//
// Element schema (see src/stores/htmlBuilderStore.js — Stage 2):
//   section: { id, type:'section', x, y, width, height,            color }
//   heading: { id, type:'heading', x, y, width, text,              color, fontSize, align }
//   paragraph: { id, type:'paragraph', x, y, width, text,          color, fontSize, align }
//   image:   { id, type:'image',   x, y, width, height, src, alt }
//   button:  { id, type:'button',  x, y, width, height, text,      color, background, href }
//   divider: { id, type:'divider', x, y, width }
//   container: { id, type:'container', x, y, width, height,       color } (alias of section)
//   text:    { id, type:'text',    x, y, width, text,             color, fontSize, align } (alias of paragraph)
//
// The inverse parser (`htmlToElements`) understands exactly the markup this
// module emits — including the `data-el-id` identity attributes — so a saved
// page round-trips through storage without losing element identity.
// ---------------------------------------------------------------------------

// Elements are positioned absolutely on the page canvas; `data-el-*`
// attributes carry editor identity so the saved page stays re-editable.
export const HTML_MARKUP_ATTR_ID = 'data-el-id';

// Matches the builder overlay's default page canvas so serialization never
// invents a different page size than the one the user composed against.
export const DEFAULT_HTML_CANVAS_SIZE = { width: 1280, height: 720 };

const DEFAULT_PRECISION = 2;
const DEFAULT_FONT_SIZE = 16;
const DEFAULT_HEADING_FONT_SIZE = 32;
const MIN_DIMENSION = 1;

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

// Round to `precision` decimals to keep saved files compact and stable.
function round(n, precision = DEFAULT_PRECISION) {
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** precision;
  return Math.round(n * factor) / factor;
}

// Escape a value for use in both attribute values and text content.
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Inverse of escapeHtml for re-parsing saved documents.
function unescapeHtml(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Clamp a page canvas size to finite, positive integers.
export function sanitizeCanvasSize(size) {
  const src = size && typeof size === 'object' ? size : {};
  const width = Math.max(1, Math.round(num(src.width, DEFAULT_HTML_CANVAS_SIZE.width)));
  const height = Math.max(1, Math.round(num(src.height, DEFAULT_HTML_CANVAS_SIZE.height)));
  return { width, height };
}

// Element ids are generated as `el-...` (safe HTML attribute values). Only ids
// matching a conservative pattern are embedded; anything else is dropped
// rather than producing ambiguous markup.
function safeElementId(id) {
  return typeof id === 'string' && /^[\w:.-]+$/.test(id) ? id : null;
}

// Only http(s), protocol-relative and data: image sources are embedded;
// anything else (javascript:, vbscript:, …) is dropped as unsafe.
function safeImageSrc(src) {
  const value = typeof src === 'string' ? src.trim() : '';
  if (!value) return '';
  if (/^(https?:)?\/\//i.test(value)) return value;
  if (/^data:image\//i.test(value)) return value;
  if (/^\//.test(value)) return value;
  return '';
}

// ---------------------------------------------------------------------------
// Element -> HTML markup
// ---------------------------------------------------------------------------

/**
 * Serialize one builder element to its HTML markup, or '' if the element is
 * unusable (null, unknown type, empty text, empty image source, or degenerate
 * geometry such as a zero-size box).
 *
 * `options.precision` controls coordinate rounding (default 2).
 * `options.includeElementId` embeds the editor element id as a `data-el-id`
 * attribute (default true) so a saved page can be re-edited without losing
 * identity. `options.indent` prefixes each serialized element's lines (the
 * element serializer itself never indents; see elementsToHtml for body
 * indentation).
 */
export function elementToHtmlMarkup(el, options = {}) {
  if (!el || typeof el !== 'object') return '';
  const precision = Number.isFinite(options.precision)
    ? options.precision
    : DEFAULT_PRECISION;
  const includeElementId = options.includeElementId !== false;
  const r = (n) => round(num(n), precision);
  const idAttr = includeElementId && safeElementId(el.id)
    ? ` data-el-id="${safeElementId(el.id)}"`
    : '';

  switch (el.type) {
    case 'section':
    case 'container': {
      let width = num(el.width);
      let height = num(el.height);
      if (width < 0) width = -width;
      if (height < 0) height = -height;
      if (width <= 0 || height <= 0) return '';
      const styles = [
        'position:absolute',
        `left:${r(num(el.x))}px`,
        `top:${r(num(el.y))}px`,
        `width:${r(width)}px`,
        `height:${r(height)}px`,
      ];
      const color = typeof el.color === 'string' && el.color ? el.color : 'transparent';
      styles.push(`background:${color}`);
      return `<section style="${styles.join('; ')}"${idAttr}></section>`;
    }
    case 'heading': {
      const text = el.text == null ? '' : String(el.text);
      if (!text.trim()) return '';
      const fontSize = Math.max(MIN_DIMENSION, num(el.fontSize, DEFAULT_HEADING_FONT_SIZE));
      const align = ['left', 'center', 'right'].includes(el.align) ? el.align : 'left';
      const level = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(el.level) ? el.level : 'h2';
      const styles = [
        'position:absolute',
        `left:${r(num(el.x))}px`,
        `top:${r(num(el.y))}px`,
        `width:${r(num(el.width))}px`,
        `margin:0`,
        `font-size:${r(fontSize)}px`,
        `text-align:${align}`,
        `color:${typeof el.color === 'string' && el.color ? el.color : '#000'}`,
      ];
      if (typeof el.fontFamily === 'string' && el.fontFamily.trim()) {
        styles.push(`font-family:${el.fontFamily.trim()}`);
      }
      return `<${level} style="${styles.join('; ')}"${idAttr}>${escapeHtml(text)}</${level}>`;
    }
    case 'paragraph':
    case 'text': {
      const text = el.text == null ? '' : String(el.text);
      if (!text.trim()) return '';
      const fontSize = Math.max(MIN_DIMENSION, num(el.fontSize, DEFAULT_FONT_SIZE));
      const align = ['left', 'center', 'right'].includes(el.align) ? el.align : 'left';
      const styles = [
        'position:absolute',
        `left:${r(num(el.x))}px`,
        `top:${r(num(el.y))}px`,
        `width:${r(num(el.width))}px`,
        `margin:0`,
        `font-size:${r(fontSize)}px`,
        `text-align:${align}`,
        `color:${typeof el.color === 'string' && el.color ? el.color : '#000'}`,
      ];
      if (typeof el.fontFamily === 'string' && el.fontFamily.trim()) {
        styles.push(`font-family:${el.fontFamily.trim()}`);
      }
      return `<p style="${styles.join('; ')}"${idAttr}>${escapeHtml(text)}</p>`;
    }
    case 'image': {
      const src = safeImageSrc(el.src);
      if (!src) return '';
      const width = Math.max(MIN_DIMENSION, num(el.width, 160));
      const height = Math.max(MIN_DIMENSION, num(el.height, 90));
      const styles = [
        'position:absolute',
        `left:${r(num(el.x))}px`,
        `top:${r(num(el.y))}px`,
        `width:${r(width)}px`,
        `height:${r(height)}px`,
        'object-fit:cover',
      ];
      const alt = typeof el.alt === 'string' ? el.alt : '';
      return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" style="${styles.join('; ')}"${idAttr} />`;
    }
    case 'button': {
      const text = el.text == null ? '' : String(el.text);
      if (!text.trim()) return '';
      const href = typeof el.href === 'string' && el.href.trim() ? el.href.trim() : '#';
      const styles = [
        'position:absolute',
        `left:${r(num(el.x))}px`,
        `top:${r(num(el.y))}px`,
        `width:${r(num(el.width))}px`,
        'border:0',
        'cursor:pointer',
        'font:inherit',
        `padding:${r(num(el.paddingY, 10), precision)}px ${r(num(el.paddingX, 18), precision)}px`,
        `background:${typeof el.background === 'string' && el.background ? el.background : '#1d4ed8'}`,
        `color:${typeof el.color === 'string' && el.color ? el.color : '#fff'}`,
      ];
      const label = escapeHtml(text);
      if (/^https?:\/\//i.test(href)) {
        return `<a href="${escapeHtml(href)}" style="${styles.join('; ')}; display:inline-block; text-decoration:none"${idAttr}>${label}</a>`;
      }
      return `<button type="button" style="${styles.join('; ')}"${idAttr}>${label}</button>`;
    }
    case 'divider': {
      const width = num(el.width);
      if (width <= 0) return '';
      const styles = [
        'position:absolute',
        `left:${r(num(el.x))}px`,
        `top:${r(num(el.y))}px`,
        `width:${r(width)}px`,
        'border:0',
        'border-top:1px solid rgba(0,0,0,0.2)',
        'margin:0',
      ];
      return `<hr style="${styles.join('; ')}"${idAttr} />`;
    }
    default:
      return '';
  }
}

/**
 * Serialize an element list to the HTML document body (one element per line,
 * indented). Unknown/unusable elements are skipped.
 */
export function elementsToHtml(elements, options = {}) {
  const list = Array.isArray(elements) ? elements : [];
  const indent = typeof options.indent === 'string' ? options.indent : '  ';
  const lines = list
    .map((el) => elementToHtmlMarkup(el, options))
    .filter(Boolean)
    .map((markup) => indent + markup);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Document assembly
// ---------------------------------------------------------------------------

/**
 * Build a complete standalone HTML document from builder elements.
 *
 * @param {Array} elements - Builder elements (canvas tool edits) from the
 *   HTML builder store.
 * @param {{width:number, height:number}} [canvasSize] - Logical page canvas
 *   the composition was made against; becomes the page's stage size.
 * @param {Object} [options]
 * @param {string|null} [options.background] - Optional page background color
 *   (e.g. '#ffffff'); omit/undefined keeps the page transparent.
 * @param {number} [options.precision] - Coordinate decimal places (default 2).
 * @param {boolean} [options.includeElementIds=true] - Embed editor element ids
 *   as `data-el-id` attributes so saved pages stay re-editable.
 * @param {string} [options.title] - Document title (default 'Plane Page').
 * @param {boolean} [options.includeFxStyles=true] - Include the shared
 *   effect-CSS block (`fx-glow`, `fx-blur`, `fx-*` animation classes) in the
 *   document head, matching the overlay's live code view.
 * @returns {string} Full HTML file content.
 */
export function buildHtmlDocument(elements, canvasSize, options = {}) {
  const { width, height } = sanitizeCanvasSize(canvasSize);
  const precision = Number.isFinite(options.precision)
    ? options.precision
    : DEFAULT_PRECISION;
  const includeElementIds = options.includeElementId !== false;
  const opts = { precision, includeElementId: includeElementIds };

  const title = typeof options.title === 'string' && options.title.trim()
    ? options.title.trim()
    : 'Plane Page';
  const background = options.background !== undefined ? options.background : '#ffffff';
  const fxStyles = options.includeFxStyles === false
    ? ''
    : `\n  <style>\n${FX_EFFECT_STYLES.split('\n').map((l) => `    ${l}`).join('\n')}\n  </style>\n`;

  const body = elementsToHtml(elements, opts);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />${fxStyles}
  <title>${escapeHtml(title)}</title>
  <style>
    html, body { margin: 0; padding: 0; }
    body {
      position: relative;
      width: ${round(width, precision)}px;
      height: ${round(height, precision)}px;
      background: ${escapeHtml(background)};
      overflow: hidden;
    }
  </style>
</head>
<body>
${body || ''}
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Effect (fx-*) styles shared by the live code view and exported documents
// ---------------------------------------------------------------------------

/**
 * Canonical CSS for builder element effects (`glow`, `blur`, `shake`, `float`,
 * `pulse`). The overlay's effect controls toggle these classes via
 * `setElementStyle(id, {glow, filter, animation})` in the htmlBuilderStore;
 * keeping the definitions here means the live code view and the exported
 * document always agree on how an effect renders.
 */
export const FX_EFFECT_STYLES = `/* Effect classes applied by the plane HTML builder */
.fx-glow { box-shadow: 0 0 12px 2px currentColor; }
.fx-blur { filter: blur(2px); }
@keyframes fx-float {
  0% { transform: translateY(0); }
  50% { transform: translateY(-8px); }
  100% { transform: translateY(0); }
}
@keyframes fx-shake {
  0% { transform: translateX(0); }
  25% { transform: translateX(-4px); }
  75% { transform: translateX(4px); }
  100% { transform: translateX(0); }
}
@keyframes fx-pulse {
  0% { opacity: 1; }
  50% { opacity: 0.6; }
  100% { opacity: 1; }
}
.fx-float { animation: fx-float 3s ease-in-out infinite; }
.fx-shake { animation: fx-shake 0.4s linear infinite; }
.fx-pulse { animation: fx-pulse 2s ease-in-out infinite; }`;

// ---------------------------------------------------------------------------
// HTML -> elements (inverse parser)
// ---------------------------------------------------------------------------

// Minimal, dependency-free HTML scanner for the exact markup this module
// emits. Extracts a balanced `<tag ...attrs>...</tag>`, `<tag ... />` self-
// closing tag, or `<tag ...>` void element starting at `from`.
function extractTag(html, from) {
  const open = html.indexOf('<', from);
  if (open === -1) return null;
  const nameMatch = /^<([a-zA-Z][a-zA-Z0-9]*)/.exec(html.slice(open));
  if (!nameMatch) return null;
  const tag = nameMatch[1].toLowerCase();
  const gt = html.indexOf('>', open);
  if (gt === -1) return null;
  const rawAttrs = html.slice(open + 1 + tag.length, gt);
  const isSelfClosing = rawAttrs.endsWith('/');
  const attrs = parseAttrs(rawAttrs);
  const voidElement = VOID_ELEMENTS.has(tag);
  if (isSelfClosing || voidElement) {
    return { tag, attrs, inner: '', start: open, end: gt + 1 };
  }
  const close = html.indexOf(`</${tag}`, gt + 1);
  if (close === -1) return null;
  const end = html.indexOf('>', close);
  if (end === -1) return null;
  return { tag, attrs, inner: html.slice(gt + 1, close), start: open, end: end + 1 };
}

const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

// Parses `a="b" c='d' e=f g` attribute text into an object.
function parseAttrs(raw) {
  const attrs = {};
  const re = /([a-zA-Z_:][-\w:.]*)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const name = m[1].toLowerCase();
    if (name === 'style') continue; // style parsed separately below
    const value = m[2] !== undefined
      ? (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : m[5]))
      : '';
    attrs[name] = unescapeHtml(value);
  }
  const styleMatch = /style\s*=\s*("([^"]*)"|'([^']*)')/i.exec(raw);
  if (styleMatch) attrs.style = unescapeHtml(styleMatch[2] ?? styleMatch[3] ?? '');
  return attrs;
}

// Parses an inline `style` string into a lowercase-keyed object.
function parseStyle(style) {
  const out = {};
  String(style || '').split(';').forEach((decl) => {
    const idx = decl.indexOf(':');
    if (idx === -1) return;
    const key = decl.slice(0, idx).trim().toLowerCase();
    const value = decl.slice(idx + 1).trim();
    if (key && value) out[key] = value;
  });
  return out;
}

// Strips a trailing `px` unit and parses as a finite number.
function px(value, fallback = 0) {
  const n = parseFloat(String(value).replace(/px\s*$/, ''));
  return Number.isFinite(n) ? n : fallback;
}

function pxNum(styles, key, fallback = 0) {
  const value = styles[key];
  return value === undefined ? fallback : px(value, fallback);
}

function alignOf(align) {
  return ['left', 'center', 'right'].includes(align) ? align : 'left';
}

// Parses a CSS `padding` shorthand ("10px 18px") back into the vertical /
// horizontal pair the serializer emits.
function parsePadding(value, fallbackY, fallbackX) {
  const parts = String(value || '').split(/\s+/).filter(Boolean);
  if (!parts.length) return { paddingY: fallbackY, paddingX: fallbackX };
  const nums = parts.map((p) => px(p, NaN)).filter((n) => Number.isFinite(n));
  if (!nums.length) return { paddingY: fallbackY, paddingX: fallbackX };
  if (nums.length === 1) return { paddingY: nums[0], paddingX: nums[0] };
  return { paddingY: nums[0], paddingX: nums[1] };
}

// Colors other than `transparent` round-trip as-is.
function colorOf(value, fallback) {
  return typeof value === 'string' && value && value !== 'transparent'
    ? value
    : fallback;
}

/**
 * Parse a single HTML element (as emitted by elementToHtmlMarkup) back into a
 * builder element, or null if the markup does not map to a builder element.
 */
export function htmlToElement(html) {
  if (typeof html !== 'string') return null;
  const trimmed = html.trim();
  if (!trimmed) return null;

  const tag = extractTag(trimmed, 0);
  if (!tag) return null;
  const { attrs } = tag;
  const styles = parseStyle(attrs.style);
  const id = typeof attrs[HTML_MARKUP_ATTR_ID] === 'string' ? attrs[HTML_MARKUP_ATTR_ID] : '';

  const base = {
    id: id || undefined,
    x: pxNum(styles, 'left'),
    y: pxNum(styles, 'top'),
    width: pxNum(styles, 'width', 0) || undefined,
  };

  switch (tag.tag) {
    case 'section': {
      const height = pxNum(styles, 'height', 0);
      if (!base.width || height <= 0) return null;
      return {
        ...base,
        type: 'section',
        height,
        color: styles.background && styles.background !== 'transparent'
          ? styles.background
          : undefined,
      };
    }
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const text = unescapeHtml(tag.inner).replace(/<[^>]*>/g, '').trim();
      if (!text) return null;
      return {
        ...base,
        type: 'heading',
        level: tag.tag,
        text,
        fontSize: pxNum(styles, 'font-size', DEFAULT_HEADING_FONT_SIZE),
        align: alignOf(styles['text-align']),
        color: colorOf(styles.color, '#000'),
        fontFamily: styles['font-family'] || undefined,
      };
    }
    case 'p': {
      const text = unescapeHtml(tag.inner).replace(/<[^>]*>/g, '').trim();
      if (!text) return null;
      return {
        ...base,
        type: 'paragraph',
        text,
        fontSize: pxNum(styles, 'font-size', DEFAULT_FONT_SIZE),
        align: alignOf(styles['text-align']),
        color: colorOf(styles.color, '#000'),
        fontFamily: styles['font-family'] || undefined,
      };
    }
    case 'img': {
      const src = typeof attrs.src === 'string' ? attrs.src : '';
      if (!src) return null;
      return {
        ...base,
        type: 'image',
        src,
        alt: typeof attrs.alt === 'string' ? attrs.alt : '',
        height: pxNum(styles, 'height', 90),
      };
    }
    case 'a': case 'button': {
      const text = unescapeHtml(tag.inner).replace(/<[^>]*>/g, '').trim();
      if (!text) return null;
      return {
        ...base,
        type: 'button',
        text,
        href: tag.tag === 'a' && typeof attrs.href === 'string' ? attrs.href : '',
        background: colorOf(styles.background, '#1d4ed8'),
        color: colorOf(styles.color, '#fff'),
        ...parsePadding(styles.padding, 10, 18),
      };
    }
    case 'hr':
      if (!base.width) return null;
      return { ...base, type: 'divider' };
    default:
      return null;
  }
}

/**
 * Parse a saved/exported HTML document back into builder elements.
 *
 * Understands exactly the markup `buildHtmlDocument` emits — including the
 * `data-el-id` identity attributes — so a saved page round-trips through
 * storage without losing element identity. Returns `[]` for empty or foreign
 * documents rather than throwing.
 */
export function htmlToElements(html) {
  const source = typeof html === 'string' ? html : '';
  const bodyStart = source.search(/<body[^>]*>/i);
  const searchFrom = bodyStart === -1 ? 0 : bodyStart;
  const elements = [];
  let cursor = searchFrom;
  while (cursor < source.length) {
    const open = source.indexOf('<', cursor);
    if (open === -1) break;
    const tag = extractTag(source, open);
    if (!tag) {
      // Stray '<' (text content, comment fragment, …) — skip it and keep
      // scanning rather than aborting the whole document.
      cursor = open + 1;
      continue;
    }
    const element = htmlToElement(source.slice(tag.start, tag.end));
    if (element) elements.push(element);
    cursor = tag.end;
  }
  return elements;
}
