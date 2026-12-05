import {
  formatInline,
  parseInline,
  type Block,
  type Inline,
  type RichText,
  type ShorthandIssue,
} from '@eventhub/microsite';

/**
 * The rich-text editor's model (ADR-0077; pure, unit-tested). Each block is edited as one text
 * box in the editor's shorthand (**bold**, *italic*, [text](https://…)); list items are one per
 * line. What is saved is always structured blocks, validated again by the API.
 */
export type EditorBlockKind =
  'paragraph' | 'heading' | 'subheading' | 'quote' | 'bulleted' | 'numbered';

export interface EditorBlock {
  kind: EditorBlockKind;
  text: string;
}

export const BLOCK_KINDS: Array<{ kind: EditorBlockKind; label: string }> = [
  { kind: 'paragraph', label: 'Paragraph' },
  { kind: 'heading', label: 'Heading' },
  { kind: 'subheading', label: 'Small heading' },
  { kind: 'bulleted', label: 'Bulleted list' },
  { kind: 'numbered', label: 'Numbered list' },
  { kind: 'quote', label: 'Quote' },
];

export const isList = (kind: EditorBlockKind) => kind === 'bulleted' || kind === 'numbered';

/** Stored blocks as editor blocks. */
export function fromRichText(rt: RichText): EditorBlock[] {
  return rt.blocks.map((b): EditorBlock => {
    switch (b.type) {
      case 'paragraph':
        return { kind: 'paragraph', text: formatInline(b.children) };
      case 'heading':
        return { kind: b.level === 2 ? 'heading' : 'subheading', text: formatInline(b.children) };
      case 'quote':
        return { kind: 'quote', text: formatInline(b.children) };
      case 'list':
        return {
          kind: b.ordered ? 'numbered' : 'bulleted',
          text: b.items.map(formatInline).join('\n'),
        };
    }
  });
}

export interface BlockIssue extends ShorthandIssue {
  /** Index of the editor block the issue is in. */
  block: number;
}

/**
 * Editor blocks as stored blocks. Empty blocks and empty list lines are left out (the API
 * refuses empty content), so a block being typed never blocks saving the rest. Line breaks in a
 * paragraph, heading or quote become spaces: each block is one paragraph.
 */
export function toRichText(blocks: EditorBlock[]): { content: RichText; issues: BlockIssue[] } {
  const issues: BlockIssue[] = [];
  const parse = (src: string, block: number): Inline[] => {
    const { inlines, issues: found } = parseInline(src);
    issues.push(...found.map((i) => ({ ...i, block })));
    return inlines;
  };
  const out: Block[] = [];
  blocks.forEach((b, i) => {
    if (isList(b.kind)) {
      const items = b.text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => parse(line, i))
        .filter((xs) => xs.length > 0);
      if (items.length) out.push({ type: 'list', ordered: b.kind === 'numbered', items });
      return;
    }
    const children = parse(b.text.replace(/\s*\n\s*/g, ' ').trim(), i);
    if (!children.length) return;
    if (b.kind === 'paragraph') out.push({ type: 'paragraph', children });
    else if (b.kind === 'quote') out.push({ type: 'quote', children });
    else out.push({ type: 'heading', level: b.kind === 'heading' ? 2 : 3, children });
  });
  return { content: { blocks: out }, issues };
}

/** Whether two rich-text values are the same content (key order does not matter). */
export function sameContent(a: RichText, b: RichText): boolean {
  const norm = (rt: RichText) =>
    JSON.stringify(rt, (_k, v: unknown) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => x.localeCompare(y)))
        : v,
    );
  return norm(a) === norm(b);
}

/**
 * Wraps the selected text in a mark (`**` or `*`), or inserts the mark pair at the cursor.
 * Returns the new text and where the selection should be.
 */
export function wrapSelection(
  text: string,
  start: number,
  end: number,
  mark: '**' | '*',
): { text: string; start: number; end: number } {
  const selected = text.slice(start, end);
  return {
    text: text.slice(0, start) + mark + selected + mark + text.slice(end),
    start: start + mark.length,
    end: end + mark.length,
  };
}

/** Turns the selected text into a link to fill in; the address part is selected. */
export function insertLink(
  text: string,
  start: number,
  end: number,
): { text: string; start: number; end: number } {
  const label = text.slice(start, end) || 'link text';
  const before = `${text.slice(0, start)}[${label}](`;
  const address = 'https://';
  return {
    text: `${before}${address})${text.slice(end)}`,
    start: before.length,
    end: before.length + address.length,
  };
}
