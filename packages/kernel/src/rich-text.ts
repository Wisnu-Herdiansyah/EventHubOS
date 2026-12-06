/**
 * Rich text as structured blocks (ADR-0077): the stored types, the limits and the link rule,
 * and the plain-text and email-HTML renderings. Shared by the API's schema, the worker's emails
 * and the site's renderer (@eventhub/microsite), so all three agree. No HTML is ever stored or
 * accepted; the HTML below is produced by EventHub from validated blocks, every piece escaped.
 */

/** Limits, enforced by the API's schema. */
export const RICH_TEXT_LIMITS = {
  blocks: 100,
  inlinesPerBlock: 100,
  listItems: 50,
  runLength: 2000,
  hrefLength: 2000,
  totalText: 20000,
} as const;

/**
 * A link address EventHub will render: `https:` or `mailto:` only, parsed as a URL, with no
 * whitespace or control characters. Anything else (javascript:, data:, http:, relative) is refused.
 */
export function isSafeHref(href: string): boolean {
  if (href.length === 0 || href.length > RICH_TEXT_LIMITS.hrefLength) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(href)) return false;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return url.hostname.length > 0;
  if (url.protocol === 'mailto:') return url.pathname.includes('@');
  return false;
}

/** A run of text with optional marks. */
export interface TextRun {
  type: 'text';
  text: string;
  /** Present only when set (the stored format has no `false`). */
  bold?: true;
  italic?: true;
}

/** A link: `https:` or `mailto:` only; its text is one or more runs. */
export interface LinkRun {
  type: 'link';
  href: string;
  children: TextRun[];
}

export type Inline = TextRun | LinkRun;

export type Block =
  | { type: 'paragraph'; children: Inline[] }
  | { type: 'heading'; level: 2 | 3; children: Inline[] }
  | { type: 'quote'; children: Inline[] }
  | { type: 'list'; ordered: boolean; items: Inline[][] };

export interface RichText {
  blocks: Block[];
}

const runsOf = (inline: Inline): TextRun[] => (inline.type === 'link' ? inline.children : [inline]);

/** The text of inline content, without marks. */
export function inlineText(inlines: Inline[]): string {
  return inlines
    .flatMap(runsOf)
    .map((r) => r.text)
    .join('');
}

/** Every character of text in the document (for limits and search). */
export function richTextLength(rt: RichText): number {
  return rt.blocks.reduce(
    (n, b) =>
      n +
      (b.type === 'list'
        ? b.items.reduce((m, item) => m + inlineText(item).length, 0)
        : inlineText(b.children).length),
    0,
  );
}

/**
 * Plain text for emails and previews: one paragraph per block, list items on their own lines,
 * links followed by their address in brackets unless the text already is the address.
 */
export function richTextToPlain(rt: RichText): string {
  const inline = (xs: Inline[]) =>
    xs
      .map((x) => {
        if (x.type === 'text') return x.text;
        const text = inlineText(x.children);
        const shown = x.href.startsWith('mailto:') ? x.href.slice('mailto:'.length) : x.href;
        return text === shown || text === x.href ? text : `${text} (${shown})`;
      })
      .join('');
  return rt.blocks
    .map((b) => {
      if (b.type === 'list')
        return b.items
          .map((item, i) => `${b.ordered ? `${i + 1}.` : '-'} ${inline(item)}`)
          .join('\n');
      return inline(b.children);
    })
    .join('\n\n');
}

/** Escapes text for HTML element content and double-quoted attribute values. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Email HTML from blocks: fixed tags only (p, h2, h3, blockquote, ul, ol, li, strong, em, a),
 * every text escaped, links re-checked (an unsafe one is left as plain text) and given
 * rel="noopener noreferrer". In an email the blocks are the main content, so headings start at h2.
 */
export function richTextToHtml(rt: RichText): string {
  const runs = (xs: TextRun[]) =>
    xs
      .map((r) => {
        let html = escapeHtml(r.text);
        if (r.italic) html = `<em>${html}</em>`;
        if (r.bold) html = `<strong>${html}</strong>`;
        return html;
      })
      .join('');
  const inline = (xs: Inline[]) =>
    xs
      .map((x) =>
        x.type === 'text'
          ? runs([x])
          : isSafeHref(x.href)
            ? `<a href="${escapeHtml(x.href)}" rel="noopener noreferrer">${runs(x.children)}</a>`
            : runs(x.children),
      )
      .join('');
  return rt.blocks
    .map((b) => {
      switch (b.type) {
        case 'paragraph':
          return `<p>${inline(b.children)}</p>`;
        case 'heading':
          return b.level === 2
            ? `<h2>${inline(b.children)}</h2>`
            : `<h3>${inline(b.children)}</h3>`;
        case 'quote':
          return `<blockquote><p>${inline(b.children)}</p></blockquote>`;
        case 'list': {
          const tag = b.ordered ? 'ol' : 'ul';
          return `<${tag}>${b.items.map((item) => `<li>${inline(item)}</li>`).join('')}</${tag}>`;
        }
      }
    })
    .join('\n');
}
