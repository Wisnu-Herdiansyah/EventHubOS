import { describe, expect, it } from 'vitest';
import type { RichText } from '@eventhub/microsite';
import {
  fromRichText,
  insertLink,
  sameContent,
  toRichText,
  wrapSelection,
  type EditorBlock,
} from './rich-text-editor';

const run = (text: string, marks: { bold?: true; italic?: true } = {}) => ({
  type: 'text' as const,
  text,
  ...marks,
});

describe('rich-text editor model (ADR-0077)', () => {
  const content: RichText = {
    blocks: [
      { type: 'heading', level: 2, children: [run('Why come')] },
      { type: 'heading', level: 3, children: [run('Details')] },
      {
        type: 'paragraph',
        children: [
          run('See '),
          {
            type: 'link',
            href: 'https://example.com',
            children: [run('the site', { bold: true })],
          },
        ],
      },
      { type: 'list', ordered: false, items: [[run('Tea')], [run('Coffee', { italic: true })]] },
      { type: 'list', ordered: true, items: [[run('One')], [run('Two')]] },
      { type: 'quote', children: [run('Worth it.')] },
    ],
  };

  it('turns stored blocks into editor blocks and back unchanged', () => {
    const blocks = fromRichText(content);
    expect(blocks).toEqual([
      { kind: 'heading', text: 'Why come' },
      { kind: 'subheading', text: 'Details' },
      { kind: 'paragraph', text: 'See [**the site**](https://example.com)' },
      { kind: 'bulleted', text: 'Tea\n*Coffee*' },
      { kind: 'numbered', text: 'One\nTwo' },
      { kind: 'quote', text: 'Worth it.' },
    ]);
    const back = toRichText(blocks);
    expect(back.issues).toEqual([]);
    expect(sameContent(back.content, content)).toBe(true);
  });

  it('leaves out empty blocks and list lines, and joins lines in a paragraph', () => {
    const blocks: EditorBlock[] = [
      { kind: 'paragraph', text: '   ' },
      { kind: 'bulleted', text: 'A\n\n  \nB' },
      { kind: 'paragraph', text: 'line one\nline two' },
      { kind: 'heading', text: '' },
    ];
    expect(toRichText(blocks).content).toEqual({
      blocks: [
        { type: 'list', ordered: false, items: [[run('A')], [run('B')]] },
        { type: 'paragraph', children: [run('line one line two')] },
      ],
    });
  });

  it('reports links it cannot use, with the block they are in', () => {
    const { issues } = toRichText([
      { kind: 'paragraph', text: 'fine' },
      { kind: 'paragraph', text: '[x](javascript:alert(1\\))' },
    ]);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.block).toBe(1);
  });

  it('wraps a selection, or inserts an empty pair at the cursor', () => {
    expect(wrapSelection('make this bold', 5, 9, '**')).toEqual({
      text: 'make **this** bold',
      start: 7,
      end: 11,
    });
    expect(wrapSelection('ab', 1, 1, '*')).toEqual({ text: 'a**b', start: 2, end: 2 });
  });

  it('turns a selection into a link with the address selected to type over', () => {
    const r = insertLink('read the guide now', 9, 14);
    expect(r.text).toBe('read the [guide](https://) now');
    expect(r.text.slice(r.start, r.end)).toBe('https://');
    expect(insertLink('', 0, 0).text).toBe('[link text](https://)');
  });

  it('compares content regardless of key order', () => {
    const a: RichText = {
      blocks: [{ type: 'paragraph', children: [run('x', { bold: true, italic: true })] }],
    };
    const b: RichText = {
      blocks: [
        { children: [{ italic: true, bold: true, text: 'x', type: 'text' }], type: 'paragraph' },
      ],
    };
    expect(sameContent(a, b)).toBe(true);
    expect(sameContent(a, { blocks: [] })).toBe(false);
  });
});
