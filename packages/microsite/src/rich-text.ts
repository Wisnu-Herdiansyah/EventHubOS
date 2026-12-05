/**
 * Rich text as structured blocks (ADR-0077). Stored as typed JSON, validated by the API's schema
 * and drawn by EventHub's own renderer: no HTML is ever stored, accepted or produced from it.
 */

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

export { RICH_TEXT_LIMITS, isSafeHref } from '@eventhub/kernel';
import { isSafeHref } from '@eventhub/kernel';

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

/** Plain text (a v1 text section's body) as paragraphs: one per blank-line-separated part. */
export function richTextFromPlain(text: string): RichText {
  return {
    blocks: text
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => ({
        type: 'paragraph' as const,
        children: [{ type: 'text' as const, text: p.replace(/\s*\n\s*/g, ' ') }],
      })),
  };
}

// ---------------------------------------------------------------------------------------------
// The editor's shorthand: **bold**, *italic*, [text](https://address). It exists only in the
// admin's text boxes; what is saved is always blocks. Literal * [ ] ( ) \ are escaped with \.
// ---------------------------------------------------------------------------------------------

const SPECIAL = /[\\*[\]()]/g;
const escape = (s: string) => s.replace(SPECIAL, (c) => `\\${c}`);

function formatRuns(runs: TextRun[]): string {
  return runs
    .map((r) => {
      if (!r.text) return '';
      const mark = r.bold && r.italic ? '***' : r.bold ? '**' : r.italic ? '*' : '';
      return `${mark}${escape(r.text)}${mark}`;
    })
    .join('');
}

/** Inline content as the editor's shorthand. `parseInline(formatInline(x))` gives `x` back. */
export function formatInline(inlines: Inline[]): string {
  return normalizeInline(inlines)
    .map((x) =>
      x.type === 'text' ? formatRuns([x]) : `[${formatRuns(x.children)}](${escape(x.href)})`,
    )
    .join('');
}

/** Joins neighbouring runs with the same marks and drops empty ones. */
export function normalizeInline(inlines: Inline[]): Inline[] {
  const same = (a: TextRun, b: TextRun) => !!a.bold === !!b.bold && !!a.italic === !!b.italic;
  const merge = (runs: TextRun[]): TextRun[] => {
    const out: TextRun[] = [];
    for (const r of runs) {
      if (!r.text) continue;
      const clean: TextRun = {
        type: 'text',
        text: r.text,
        ...(r.bold ? { bold: true as const } : {}),
        ...(r.italic ? { italic: true as const } : {}),
      };
      const last = out.at(-1);
      if (last && same(last, clean)) last.text += clean.text;
      else out.push(clean);
    }
    return out;
  };
  const out: Inline[] = [];
  for (const x of inlines) {
    if (x.type === 'link') {
      const children = merge(x.children);
      if (children.length) out.push({ type: 'link', href: x.href, children });
      continue;
    }
    const [run] = merge([x]);
    if (!run) continue;
    const last = out.at(-1);
    if (last?.type === 'text' && same(last, run)) last.text += run.text;
    else out.push(run);
  }
  return out;
}

export interface ShorthandIssue {
  message: string;
}

/**
 * Parses the editor's shorthand into inline content. Unmatched marks stay as literal text, so
 * typing is never lost; a link whose address is not `https:` or `mailto:` is an issue.
 */
export function parseInline(src: string): { inlines: Inline[]; issues: ShorthandIssue[] } {
  const issues: ShorthandIssue[] = [];
  const out: Inline[] = [];

  /** Runs from text without links, honouring escapes and * / ** / *** marks. */
  function runs(text: string): TextRun[] {
    const result: TextRun[] = [];
    let bold = false;
    let italic = false;
    let buf = '';
    const flush = () => {
      if (buf)
        result.push({
          type: 'text',
          text: buf,
          ...(bold ? { bold: true as const } : {}),
          ...(italic ? { italic: true as const } : {}),
        });
      buf = '';
    };
    // Whether a closing marker exists later, so a lone * stays literal.
    const closes = (from: number, marker: string) => {
      for (let j = from; j < text.length; j++) {
        if (text[j] === '\\') {
          j++;
          continue;
        }
        if (text.startsWith(marker, j) && (marker !== '*' || text[j + 1] !== '*')) return true;
      }
      return false;
    };
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (c === '\\' && i + 1 < text.length) {
        buf += text[++i];
        continue;
      }
      if (c === '*') {
        let n = 1;
        while (text[i + n] === '*' && n < 3) n++;
        const wantBold = n >= 2;
        const wantItalic = n === 1 || n === 3;
        const marker = '*'.repeat(n);
        const opening = (wantBold && !bold) || (wantItalic && !italic);
        if (opening && !closes(i + n, marker)) {
          buf += marker;
          i += n - 1;
          continue;
        }
        flush();
        if (wantBold) bold = !bold;
        if (wantItalic) italic = !italic;
        i += n - 1;
        continue;
      }
      buf += c;
    }
    flush();
    return result;
  }

  // Split out [text](address) links first; escapes are respected while scanning.
  let i = 0;
  let plain = '';
  const flushPlain = () => {
    out.push(...runs(plain));
    plain = '';
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === '\\' && i + 1 < src.length) {
      plain += c + src[i + 1];
      i += 2;
      continue;
    }
    if (c === '[') {
      const end = findClosing(src, i + 1, ']');
      if (end !== -1 && src[end + 1] === '(') {
        const close = findClosing(src, end + 2, ')');
        if (close !== -1) {
          const label = src.slice(i + 1, end);
          const href = unescape(src.slice(end + 2, close)).trim();
          flushPlain();
          const children = runs(label);
          if (!isSafeHref(href)) {
            issues.push({
              message: `“${href || '(empty)'}” is not a link EventHub can show. Use an address starting with https:// or mailto:.`,
            });
          }
          out.push({
            type: 'link',
            href,
            children: children.length ? children : [{ type: 'text', text: href }],
          });
          i = close + 1;
          continue;
        }
      }
    }
    plain += c;
    i++;
  }
  flushPlain();
  return { inlines: normalizeInline(out), issues };
}

function findClosing(src: string, from: number, ch: string): number {
  for (let j = from; j < src.length; j++) {
    if (src[j] === '\\') {
      j++;
      continue;
    }
    if (src[j] === ch) return j;
  }
  return -1;
}

const unescape = (s: string) => s.replace(/\\([\\*[\]()])/g, '$1');
