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
// Element schema (see src/stores/htmlBuilderStore.js):
//   section:   { id, type:'section', x, y, width, height,  color, borderRadius? }
//   heading:   { id, type:'heading', x, y, width, text,    color, fontSize, align, level? }
//   paragraph: { id, type:'paragraph', x, y, width, text,  color, fontSize, align }
//   image:     { id, type:'image', x, y, width, height, src, alt, fit?, borderRadius? }
//   button:    { id, type:'button', x, y, width, text,     color, background, href, paddingY, paddingX, borderRadius? }
//   divider:   { id, type:'divider', x, y, width }
//   list:      { id, type:'list', x, y, width, items: string[], ordered, color, fontSize, align }
//   quote:     { id, type:'quote', x, y, width, text, citation?, color, fontSize, align }
//   link:      { id, type:'link', x, y, width, text, href, color, fontSize }
//   shape:     { id, type:'shape', x, y, width, height, shape:'rect'|'ellipse', color?, borderWidth?, borderColor?, borderRadius? }
//   icon:      { id, type:'icon', x, y, glyph, fontSize?, color? }
//   spacer:    { id, type:'spacer', x, y, width, height }
//   video:     { id, type:'video', x, y, width, height, src } (YouTube/Vimeo embed or direct media file)
//   embed:     { id, type:'embed', x, y, width, height, src } (https-only generic iframe)
//   container: { id, type:'container', x, y, width, height, color } (alias of section)
//   text:      { id, type:'text', x, y, width, text, color, fontSize, align } (alias of paragraph)
//
// Optional properties understood across types:
//   opacity      — 0..1, serialized inline when < 1
//   lineHeight / letterSpacing / fontWeight — text types, serialized when set
//   hidden       — editor-only visibility flag, skipped by the serializer
//
// Every element may also carry an optional `fx` effect record:
//   fx: { glow, textGlow, filter, animation } — preset values from
//   FX_GLOW_PRESETS / FX_TEXT_GLOW_PRESETS / FX_FILTER_PRESETS /
//   FX_ANIMATION_PRESETS (or legacy booleans for glow/textGlow). Presets are
//   rendered as `fx-*` classes (elementFxClassNames) styled by
//   FX_EFFECT_STYLES and parsed back by fxFromClassName.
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
const DEFAULT_ICON_FONT_SIZE = 32;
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

// Direct media file extensions accepted for the video element.
const MEDIA_FILE_RE = /\.(mp4|webm|ogv|ogg)(\?|#|$)/i;

/**
 * Normalize a user-supplied video URL into a safe, embeddable source, or ''
 * when the URL is not recognized. Accepts YouTube watch/short/youtu.be URLs,
 * Vimeo page URLs (normalized to player embeds), already-normalized embed
 * URLs (round-trip), and direct https media files. Everything else is
 * rejected so arbitrary pages cannot be iframed through the video element.
 */
export function normalizeEmbedSrc(src) {
  const value = typeof src === 'string' ? src.trim() : '';
  if (!value) return '';
  // Already-normalized embed URLs pass through untouched (round-trip).
  if (/^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/[\w-]+/i.test(value)) return value;
  if (/^https:\/\/player\.vimeo\.com\/video\/\d+/i.test(value)) return value;
  // Direct media files.
  if (/^https?:\/\/\S+$/i.test(value) && MEDIA_FILE_RE.test(value)) return value;
  let m;
  if ((m = /^https?:\/\/(?:www\.)?youtube\.com\/watch\?(?:[^#]*&)?v=([\w-]+)/i.exec(value))) {
    return `https://www.youtube.com/embed/${m[1]}`;
  }
  if ((m = /^https?:\/\/(?:www\.)?youtube\.com\/shorts\/([\w-]+)/i.exec(value))) {
    return `https://www.youtube.com/embed/${m[1]}`;
  }
  if ((m = /^https?:\/\/youtu\.be\/([\w-]+)/i.exec(value))) {
    return `https://www.youtube.com/embed/${m[1]}`;
  }
  if ((m = /^https?:\/\/(?:www\.)?vimeo\.com\/(\d+)/i.exec(value))) {
    return `https://player.vimeo.com/video/${m[1]}`;
  }
  return '';
}

// Generic embed (iframe) sources must be plain https URLs — anything else is
// rejected rather than embedded.
function safeEmbedSrc(src) {
  const value = typeof src === 'string' ? src.trim() : '';
  return /^https:\/\/\S+$/i.test(value) ? value : '';
}

// ---------------------------------------------------------------------------
// Optional style parts shared across serializers
// ---------------------------------------------------------------------------

// Inline `opacity` declaration, or '' when the element is fully opaque.
function opacityStyle(el, r) {
  if (Number.isFinite(el.opacity) && el.opacity >= 0 && el.opacity < 1) {
    return `opacity:${r(el.opacity, 2)}`;
  }
  return '';
}

// Inline `border-radius` declaration, or '' when unset/zero.
function radiusStyle(el, r) {
  const radius = num(el.borderRadius, 0);
  return radius > 0 ? `border-radius:${r(radius)}px` : '';
}

// Optional typography refinements shared by the text-bearing serializers.
function textStyleExtras(el, r) {
  const parts = [];
  if (Number.isFinite(el.lineHeight) && el.lineHeight > 0) {
    parts.push(`line-height:${r(el.lineHeight, 2)}`);
  }
  if (Number.isFinite(el.letterSpacing) && el.letterSpacing !== 0) {
    parts.push(`letter-spacing:${r(el.letterSpacing, 2)}px`);
  }
  if (Number.isFinite(el.fontWeight) && el.fontWeight > 0) {
    parts.push(`font-weight:${Math.round(el.fontWeight)}`);
  }
  return parts;
}

// ---------------------------------------------------------------------------
// Effect (fx-*) presets and class helpers
// ---------------------------------------------------------------------------

// Presets offered by the overlay's effects panel. Values are stored on the
// element's `fx` record; the classes below render them (see FX_EFFECT_STYLES).
export const FX_GLOW_PRESETS = [
  { value: '', label: 'None' },
  { value: 'soft', label: 'Soft' },
  { value: 'medium', label: 'Glow' },
  { value: 'strong', label: 'Strong' },
  { value: 'outline', label: 'Outline' },
];

export const FX_TEXT_GLOW_PRESETS = [
  { value: '', label: 'None' },
  { value: 'soft', label: 'Soft' },
  { value: 'strong', label: 'Strong' },
];

export const FX_FILTER_PRESETS = [
  { value: '', label: 'None' },
  { value: 'grayscale', label: 'Grayscale' },
  { value: 'sepia', label: 'Sepia' },
  { value: 'invert', label: 'Invert' },
  { value: 'blur', label: 'Blur' },
  { value: 'brightness', label: 'Brighten' },
  { value: 'contrast', label: 'Contrast' },
  { value: 'saturate', label: 'Saturate' },
];

export const FX_ANIMATION_PRESETS = [
  { value: '', label: 'None' },
  { value: 'float', label: 'Float' },
  { value: 'shake', label: 'Shake' },
  { value: 'pulse', label: 'Pulse' },
  { value: 'shine', label: 'Shine sweep' },
  { value: 'dash', label: 'Marching dash' },
];

// `fx-*` class for one stored preset value. Legacy booleans keep their
// original classes via elementFxClassNames; unknown values yield ''.
export function fxClassForPreset(kind, value) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) return '';
  switch (kind) {
    case 'glow':
      return FX_GLOW_PRESETS.some((p) => p.value === v) ? `fx-glow-${v}` : '';
    case 'textGlow':
      return FX_TEXT_GLOW_PRESETS.some((p) => p.value === v) ? `fx-text-glow-${v}` : '';
    case 'filter':
      return FX_FILTER_PRESETS.some((p) => p.value === v) ? `fx-filter-${v}` : '';
    default:
      return '';
  }
}

/**
 * All `fx-*` classes for an element's `fx` record (space-joined), or '' when
 * the element carries no recognized effects. Shared by the overlay preview and
 * elementToHtmlMarkup so both render identical class lists.
 */
export function elementFxClassNames(el) {
  const fx = el && typeof el === 'object' ? el.fx : null;
  if (!fx || typeof fx !== 'object') return '';
  const classes = [];
  // Legacy shape: glow/filter as booleans keep their original classes.
  if (fx.glow === true) classes.push('fx-glow');
  else classes.push(fxClassForPreset('glow', fx.glow));
  classes.push(fxClassForPreset('textGlow', fx.textGlow));
  if (fx.filter === true) classes.push('fx-blur');
  else classes.push(fxClassForPreset('filter', fx.filter));
  if (typeof fx.animation === 'string' && fx.animation) {
    if (FX_ANIMATION_PRESETS.some((p) => p.value === fx.animation)) {
      classes.push(`fx-${fx.animation}`);
    }
  }
  return classes.filter(Boolean).join(' ');
}

// Class-name patterns understood by the inverse parser (serializer output and
// the original legacy classes).
const FX_CLASS_PATTERNS = [
  { re: /^fx-glow$/, apply: (fx) => { fx.glow = true; } },
  { re: /^fx-glow-(soft|medium|strong|outline)$/, apply: (fx, m) => { fx.glow = m[1]; } },
  { re: /^fx-text-glow-(soft|strong)$/, apply: (fx, m) => { fx.textGlow = m[1]; } },
  { re: /^fx-blur$/, apply: (fx) => { fx.filter = 'blur'; } },
  {
    re: /^fx-filter-(grayscale|sepia|invert|blur|brightness|contrast|saturate)$/,
    apply: (fx, m) => { fx.filter = m[1]; },
  },
  { re: /^fx-(float|shake|pulse|shine|dash)$/, apply: (fx, m) => { fx.animation = m[1]; } },
];

/**
 * Parse `fx-*` class tokens (as emitted by elementFxClassNames) back into the
 * `fx` record they came from. Returns {} when nothing matches.
 */
export function fxFromClassName(classAttr) {
  const out = {};
  const tokens = String(classAttr || '').split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    for (const { re, apply } of FX_CLASS_PATTERNS) {
      const m = re.exec(token);
      if (m) {
        apply(out, m);
        break;
      }
    }
  }
  return out;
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
  // Effects travel as `fx-*` classes (see FX_EFFECT_STYLES) so exports and
  // re-parsed pages keep their glow/filter/animation styling.
  const fxClass = elementFxClassNames(el);
  const fxAttr = fxClass ? ` class="${fxClass}"` : '';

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
      const radius = radiusStyle(el, r);
      if (radius) styles.push(radius);
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      return `<section style="${styles.join('; ')}"${idAttr}${fxAttr}></section>`;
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
      styles.push(...textStyleExtras(el, r));
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      return `<${level} style="${styles.join('; ')}"${idAttr}${fxAttr}>${escapeHtml(text)}</${level}>`;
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
      styles.push(...textStyleExtras(el, r));
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      return `<p style="${styles.join('; ')}"${idAttr}${fxAttr}>${escapeHtml(text)}</p>`;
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
        `object-fit:${el.fit === 'contain' ? 'contain' : 'cover'}`,
      ];
      const radius = radiusStyle(el, r);
      if (radius) styles.push(radius);
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      const alt = typeof el.alt === 'string' ? el.alt : '';
      return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" style="${styles.join('; ')}"${idAttr}${fxAttr} />`;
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
        `border-radius:${r(num(el.borderRadius, 6))}px`,
      ];
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      const label = escapeHtml(text);
      if (/^https?:\/\//i.test(href)) {
        return `<a href="${escapeHtml(href)}" style="${styles.join('; ')}; display:inline-block; text-decoration:none"${idAttr}${fxAttr}>${label}</a>`;
      }
      return `<button type="button" style="${styles.join('; ')}"${idAttr}${fxAttr}>${label}</button>`;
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
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      return `<hr style="${styles.join('; ')}"${idAttr}${fxAttr} />`;
    }
    case 'list': {
      const items = Array.isArray(el.items)
        ? el.items.map((item) => String(item == null ? '' : item).trim()).filter(Boolean)
        : [];
      if (!items.length) return '';
      const fontSize = Math.max(MIN_DIMENSION, num(el.fontSize, DEFAULT_FONT_SIZE));
      const align = ['left', 'center', 'right'].includes(el.align) ? el.align : 'left';
      const tag = el.ordered ? 'ol' : 'ul';
      const styles = [
        'position:absolute',
        `left:${r(num(el.x))}px`,
        `top:${r(num(el.y))}px`,
        `width:${r(num(el.width))}px`,
        'margin:0',
        `font-size:${r(fontSize)}px`,
        `text-align:${align}`,
        `color:${typeof el.color === 'string' && el.color ? el.color : '#000'}`,
      ];
      if (typeof el.fontFamily === 'string' && el.fontFamily.trim()) {
        styles.push(`font-family:${el.fontFamily.trim()}`);
      }
      styles.push(...textStyleExtras(el, r));
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      const lis = items.map((item) => `<li>${escapeHtml(item)}</li>`).join('');
      return `<${tag} style="${styles.join('; ')}"${idAttr}${fxAttr}>${lis}</${tag}>`;
    }
    case 'quote': {
      const text = el.text == null ? '' : String(el.text);
      if (!text.trim()) return '';
      const citation = el.citation == null ? '' : String(el.citation).trim();
      const fontSize = Math.max(MIN_DIMENSION, num(el.fontSize, DEFAULT_FONT_SIZE));
      const align = ['left', 'center', 'right'].includes(el.align) ? el.align : 'left';
      const styles = [
        'position:absolute',
        `left:${r(num(el.x))}px`,
        `top:${r(num(el.y))}px`,
        `width:${r(num(el.width))}px`,
        'margin:0',
        `font-size:${r(fontSize)}px`,
        `text-align:${align}`,
        `color:${typeof el.color === 'string' && el.color ? el.color : '#000'}`,
        'border-left:3px solid rgba(0,0,0,0.2)',
        'padding-left:12px',
      ];
      if (typeof el.fontFamily === 'string' && el.fontFamily.trim()) {
        styles.push(`font-family:${el.fontFamily.trim()}`);
      }
      styles.push(...textStyleExtras(el, r));
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      const cite = citation
        ? `<cite style="display:block; font-size:0.85em; margin-top:6px; opacity:0.7">${escapeHtml(citation)}</cite>`
        : '';
      return `<blockquote style="${styles.join('; ')}"${idAttr}${fxAttr}>${escapeHtml(text)}${cite}</blockquote>`;
    }
    case 'link': {
      const text = el.text == null ? '' : String(el.text);
      if (!text.trim()) return '';
      const rawHref = typeof el.href === 'string' ? el.href.trim() : '';
      // Only http(s), root-relative and anchor hrefs are embedded.
      const href = /^(https?:\/\/|\/|#)/i.test(rawHref) ? rawHref : '#';
      const fontSize = Math.max(MIN_DIMENSION, num(el.fontSize, DEFAULT_FONT_SIZE));
      const styles = [
        'position:absolute',
        `left:${r(num(el.x))}px`,
        `top:${r(num(el.y))}px`,
        `width:${r(num(el.width))}px`,
        'margin:0',
        `font-size:${r(fontSize)}px`,
        `color:${typeof el.color === 'string' && el.color ? el.color : '#1d4ed8'}`,
        'text-decoration:underline',
      ];
      if (typeof el.fontFamily === 'string' && el.fontFamily.trim()) {
        styles.push(`font-family:${el.fontFamily.trim()}`);
      }
      styles.push(...textStyleExtras(el, r));
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      return `<a href="${escapeHtml(href)}" style="${styles.join('; ')}"${idAttr}${fxAttr}>${escapeHtml(text)}</a>`;
    }
    case 'shape': {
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
      if (el.shape === 'ellipse') {
        styles.push('border-radius:50%');
      } else {
        const radius = radiusStyle(el, r);
        if (radius) styles.push(radius);
      }
      const borderWidth = num(el.borderWidth, 0);
      if (borderWidth > 0) {
        const borderColor =
          typeof el.borderColor === 'string' && el.borderColor ? el.borderColor : '#000';
        styles.push(`border:${r(borderWidth)}px solid ${borderColor}`);
      }
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      return `<div style="${styles.join('; ')}" data-el-kind="shape"${idAttr}${fxAttr}></div>`;
    }
    case 'icon': {
      const glyph = el.glyph == null ? '' : String(el.glyph);
      if (!glyph.trim()) return '';
      const fontSize = Math.max(MIN_DIMENSION, num(el.fontSize, DEFAULT_ICON_FONT_SIZE));
      const styles = [
        'position:absolute',
        `left:${r(num(el.x))}px`,
        `top:${r(num(el.y))}px`,
        `font-size:${r(fontSize)}px`,
        'line-height:1',
      ];
      if (typeof el.color === 'string' && el.color) {
        styles.push(`color:${el.color}`);
      }
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      return `<span style="${styles.join('; ')}"${idAttr}${fxAttr}>${escapeHtml(glyph)}</span>`;
    }
    case 'spacer': {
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
      return `<div style="${styles.join('; ')}" data-el-kind="spacer"${idAttr}${fxAttr}></div>`;
    }
    case 'video': {
      const src = normalizeEmbedSrc(el.src);
      if (!src) return '';
      const width = Math.max(MIN_DIMENSION, num(el.width, 320));
      const height = Math.max(MIN_DIMENSION, num(el.height, 180));
      const styles = [
        'position:absolute',
        `left:${r(num(el.x))}px`,
        `top:${r(num(el.y))}px`,
        `width:${r(width)}px`,
        `height:${r(height)}px`,
        'border:0',
      ];
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      if (MEDIA_FILE_RE.test(src)) {
        return `<video controls src="${escapeHtml(src)}" style="${styles.join('; ')}"${idAttr}${fxAttr}></video>`;
      }
      return `<iframe src="${escapeHtml(src)}" style="${styles.join('; ')}" allowfullscreen${idAttr}${fxAttr}></iframe>`;
    }
    case 'embed': {
      const src = safeEmbedSrc(el.src);
      if (!src) return '';
      const width = Math.max(MIN_DIMENSION, num(el.width, 320));
      const height = Math.max(MIN_DIMENSION, num(el.height, 200));
      const styles = [
        'position:absolute',
        `left:${r(num(el.x))}px`,
        `top:${r(num(el.y))}px`,
        `width:${r(width)}px`,
        `height:${r(height)}px`,
        'border:0',
      ];
      const opacity = opacityStyle(el, r);
      if (opacity) styles.push(opacity);
      return `<iframe src="${escapeHtml(src)}" style="${styles.join('; ')}" sandbox="allow-scripts allow-same-origin allow-popups allow-forms" allowfullscreen${idAttr}${fxAttr}></iframe>`;
    }
    default:
      return '';
  }
}

/**
 * Serialize an element list to the HTML document body (one element per line,
 * indented). Unknown/unusable/hidden elements are skipped. Array order is
 * paint order — later elements render on top of earlier ones.
 */
export function elementsToHtml(elements, options = {}) {
  const list = Array.isArray(elements) ? elements : [];
  const indent = typeof options.indent === 'string' ? options.indent : '  ';
  const lines = list
    .filter((el) => el && typeof el === 'object' && !el.hidden)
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
 * Canonical CSS for builder element effects. The overlay's effects panel and
 * `setElementStyle(id, { glow, textGlow, filter, animation })` in the
 * htmlBuilderStore toggle these classes via `elementFxClassNames`; keeping the
 * definitions here means the live code view, the overlay preview and the
 * exported document always agree on how an effect renders.
 *
 * Glow presets use `currentColor`, so they follow each element's own color.
 * Shine and dash are painted on ::after pseudo-elements (never inline styles)
 * so they compose with any inline styling the serializer emits.
 */
export const FX_EFFECT_STYLES = `/* Effect classes applied by the plane HTML builder */
.fx-glow { box-shadow: 0 0 12px 2px currentColor; }
.fx-glow-soft { box-shadow: 0 0 8px 1px currentColor; }
.fx-glow-medium { box-shadow: 0 0 14px 3px currentColor; }
.fx-glow-strong { box-shadow: 0 0 24px 6px currentColor; }
.fx-glow-outline { box-shadow: 0 0 0 3px currentColor; }
.fx-text-glow-soft { text-shadow: 0 0 6px currentColor; }
.fx-text-glow-strong { text-shadow: 0 0 4px currentColor, 0 0 14px currentColor, 0 0 28px currentColor; }
.fx-blur { filter: blur(2px); }
.fx-filter-grayscale { filter: grayscale(1); }
.fx-filter-sepia { filter: sepia(0.8); }
.fx-filter-invert { filter: invert(1); }
.fx-filter-blur { filter: blur(3px); }
.fx-filter-brightness { filter: brightness(1.4); }
.fx-filter-contrast { filter: contrast(1.6); }
.fx-filter-saturate { filter: saturate(1.8); }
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
@keyframes fx-shine {
  0% { transform: translateX(-120%) skewX(-18deg); }
  60%, 100% { transform: translateX(260%) skewX(-18deg); }
}
@keyframes fx-dash {
  to {
    background-position:
      24px 0,
      -24px 100%,
      0 -24px,
      100% 24px;
  }
}
.fx-float { animation: fx-float 3s ease-in-out infinite; }
.fx-shake { animation: fx-shake 0.4s linear infinite; }
.fx-pulse { animation: fx-pulse 2s ease-in-out infinite; }
.fx-shine {
  position: absolute;
  overflow: hidden;
}
.fx-shine::after {
  content: '';
  position: absolute;
  top: -10%;
  bottom: -10%;
  left: 0;
  width: 34%;
  background: linear-gradient(100deg, transparent, rgba(255,255,255,0.55), transparent);
  animation: fx-shine 2.6s ease-in-out infinite;
  pointer-events: none;
}
.fx-dash {
  position: absolute;
}
.fx-dash::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background-image:
    linear-gradient(90deg, currentColor 50%, transparent 0),
    linear-gradient(90deg, currentColor 50%, transparent 0),
    linear-gradient(0deg, currentColor 50%, transparent 0),
    linear-gradient(0deg, currentColor 50%, transparent 0);
  background-size: 16px 2px, 16px 2px, 2px 16px, 2px 16px;
  background-position: 0 0, 0 100%, 0 0, 100% 0;
  background-repeat: repeat-x, repeat-x, repeat-y, repeat-y;
  animation: fx-dash 0.8s linear infinite;
}`;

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

// Extract plain text from a tag's inner markup: strip real tags on the RAW
// inner (escaped entities like &lt; never form real tags), then unescape —
// the reverse of the serializer's escapeHtml, so text containing literal
// angle brackets round-trips intact.
function innerTextOf(inner) {
  return unescapeHtml(String(inner).replace(/<[^>]*>/g, '')).trim();
}

// Inline `opacity` back into the optional schema field (undefined when absent
// or fully opaque — the serializer only emits values below 1).
function opacityOf(styles) {
  if (styles.opacity === undefined) return undefined;
  const n = parseFloat(styles.opacity);
  if (!Number.isFinite(n) || n >= 1) return undefined;
  return Math.max(0, n);
}

// Shared typography properties for the text-bearing element types.
function textPropsOf(styles) {
  const lineHeight =
    styles['line-height'] !== undefined ? px(styles['line-height'], 0) : undefined;
  const letterSpacing =
    styles['letter-spacing'] !== undefined ? px(styles['letter-spacing'], 0) : undefined;
  const fontWeight =
    styles['font-weight'] !== undefined
      ? parseFloat(styles['font-weight']) || undefined
      : undefined;
  return {
    fontSize: pxNum(styles, 'font-size', DEFAULT_FONT_SIZE),
    align: alignOf(styles['text-align']),
    color: colorOf(styles.color, '#000'),
    fontFamily: styles['font-family'] || undefined,
    lineHeight: lineHeight || undefined,
    letterSpacing: letterSpacing || undefined,
    fontWeight: fontWeight || undefined,
  };
}

// Splits a `border` shorthand ("1px solid #fff") into width + color, or null.
function parseBorder(value) {
  const m = /^([\d.]+)px\s+[a-z]+\s+(.+)$/i.exec(String(value || '').trim());
  if (!m) return null;
  const width = parseFloat(m[1]);
  return Number.isFinite(width) && width > 0
    ? { borderWidth: width, borderColor: m[2].trim() }
    : null;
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
    opacity: opacityOf(styles),
    // Effects round-trip: `fx-*` classes recorded by the serializer are
    // restored onto the element's `fx` record (no-op when absent).
    ...fxFromClassName(attrs.class),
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
        borderRadius: pxNum(styles, 'border-radius', 0) || undefined,
      };
    }
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const text = innerTextOf(tag.inner);
      if (!text) return null;
      return {
        ...base,
        type: 'heading',
        level: tag.tag,
        text,
        ...textPropsOf(styles),
        fontSize: pxNum(styles, 'font-size', DEFAULT_HEADING_FONT_SIZE),
      };
    }
    case 'p': {
      const text = innerTextOf(tag.inner);
      if (!text) return null;
      return {
        ...base,
        type: 'paragraph',
        text,
        ...textPropsOf(styles),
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
        fit: styles['object-fit'] === 'contain' ? 'contain' : undefined,
        borderRadius: pxNum(styles, 'border-radius', 0) || undefined,
      };
    }
    case 'a': case 'button': {
      const text = innerTextOf(tag.inner);
      if (!text) return null;
      // Inline text links are serialized with text-decoration:underline;
      // everything else (including the button-as-<a> link form, which emits
      // text-decoration:none) parses back as a button.
      if (tag.tag === 'a' && String(styles['text-decoration'] || '').includes('underline')) {
        return {
          ...base,
          type: 'link',
          text,
          href: typeof attrs.href === 'string' ? attrs.href : '',
          ...textPropsOf(styles),
          color: colorOf(styles.color, '#1d4ed8'),
        };
      }
      return {
        ...base,
        type: 'button',
        text,
        href: tag.tag === 'a' && typeof attrs.href === 'string' ? attrs.href : '',
        background: colorOf(styles.background, '#1d4ed8'),
        color: colorOf(styles.color, '#fff'),
        borderRadius: pxNum(styles, 'border-radius', 6),
        ...parsePadding(styles.padding, 10, 18),
      };
    }
    case 'hr':
      if (!base.width) return null;
      return { ...base, type: 'divider' };
    case 'ul':
    case 'ol': {
      const items = [];
      const liRe = /<li[^>]*>([\s\S]*?)<\/li>/gi;
      let li;
      while ((li = liRe.exec(tag.inner)) !== null) {
        const item = innerTextOf(li[1]);
        if (item) items.push(item);
      }
      if (!items.length) return null;
      return {
        ...base,
        type: 'list',
        ordered: tag.tag === 'ol',
        items,
        ...textPropsOf(styles),
      };
    }
    case 'blockquote': {
      let inner = tag.inner;
      let citation = '';
      const citeMatch = /<cite[^>]*>([\s\S]*?)<\/cite>/i.exec(inner);
      if (citeMatch) {
        citation = innerTextOf(citeMatch[1]);
        inner = inner.slice(0, citeMatch.index) + inner.slice(citeMatch.index + citeMatch[0].length);
      }
      const text = innerTextOf(inner);
      if (!text) return null;
      return {
        ...base,
        type: 'quote',
        text,
        citation: citation || undefined,
        ...textPropsOf(styles),
      };
    }
    case 'div': {
      const height = pxNum(styles, 'height', 0);
      if (!base.width || height <= 0) return null;
      // Spacer and shape both serialize as <div>; the kind attribute
      // disambiguates them (shape is the default for foreign markup).
      if (attrs['data-el-kind'] === 'spacer') {
        return { ...base, type: 'spacer', height };
      }
      const isEllipse = String(styles['border-radius'] || '').trim() === '50%';
      const border = parseBorder(styles.border);
      return {
        ...base,
        type: 'shape',
        shape: isEllipse ? 'ellipse' : 'rect',
        height,
        color: styles.background && styles.background !== 'transparent'
          ? styles.background
          : undefined,
        borderRadius: isEllipse ? undefined : pxNum(styles, 'border-radius', 0) || undefined,
        borderWidth: border ? border.borderWidth : undefined,
        borderColor: border ? border.borderColor : undefined,
      };
    }
    case 'span': {
      const glyph = innerTextOf(tag.inner);
      if (!glyph) return null;
      return {
        ...base,
        type: 'icon',
        glyph,
        fontSize: pxNum(styles, 'font-size', DEFAULT_ICON_FONT_SIZE),
        color: colorOf(styles.color, undefined),
      };
    }
    case 'iframe': {
      const src = typeof attrs.src === 'string' ? attrs.src.trim() : '';
      const height = pxNum(styles, 'height', 0);
      if (!src || height <= 0) return null;
      // Sandboxed iframes are generic embeds; plain ones are video embeds and
      // must normalize to a whitelisted embed/media URL.
      if (attrs.sandbox !== undefined) {
        return /^https:\/\//i.test(src) ? { ...base, type: 'embed', src, height } : null;
      }
      const normalized = normalizeEmbedSrc(src);
      return normalized ? { ...base, type: 'video', src: normalized, height } : null;
    }
    case 'video': {
      const src = typeof attrs.src === 'string' ? attrs.src.trim() : '';
      const height = pxNum(styles, 'height', 0);
      if (!src || height <= 0) return null;
      const normalized = normalizeEmbedSrc(src);
      return normalized ? { ...base, type: 'video', src: normalized, height } : null;
    }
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
  // Start scanning after the <body> open tag — extracting the body tag itself
  // would swallow the whole document as one giant balanced tag. Fragments
  // without a <body> are scanned from the start.
  const bodyMatch = /<body[^>]*>/i.exec(source);
  const searchFrom = bodyMatch ? bodyMatch.index + bodyMatch[0].length : 0;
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
