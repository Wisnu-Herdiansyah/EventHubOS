import { describe, expect, it } from 'vitest';
import {
  formatInline,
  isSafeHref,
  normalizeInline,
  parseInline,
  richTextFromPlain,
  richTextLength,
  richTextToPlain,
  type Inline,
  type RichText,
  type TextRun,
} from './rich-text.ts';

const t = (text: string, marks: { bold?: true; italic?: true } = {}): TextRun => ({
  type: 'text',
  text,
  ...marks,
});

describe('rich text (ADR-0077)', () => {
  it('accepts only https: and mailto: addresses', () => {
    for (const ok of [
      'https://example.com',
      'https://example.com/a?b=c#d',
      'mailto:hello@example.com',
    ]) {
      expect(isSafeHref(ok), ok).toBe(true);
    }
    for (const bad of [
      '',
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,<script>x</script>',
      'http://example.com',
      '//example.com',
      '/relative',
      'example.com',
      'https://',
      'https://exa mple.com',
      'https://example.com/\n',
      'mailto:nobody',
      'vbscript:x',
      `https://example.com/${'a'.repeat(2000)}`,
    ]) {
      expect(isSafeHref(bad), bad).toBe(false);
    }
  });

  it('parses bold, italic, both, and links', () => {
    expect(parseInline('Plain **bold** and *italic* and ***both***.').inlines).toEqual([
      t('Plain '),
      t('bold', { bold: true }),
      t(' and '),
      t('italic', { italic: true }),
      t(' and '),
      t('both', { bold: true, italic: true }),
      t('.'),
    ]);
    expect(parseInline('Read [the **guide**](https://example.com/g) now').inlines).toEqual([
      t('Read '),
      {
        type: 'link',
        href: 'https://example.com/g',
        children: [t('the '), t('guide', { bold: true })],
      },
      t(' now'),
    ]);
  });

  it('keeps unmatched marks and escaped characters as text', () => {
    expect(parseInline('2 * 3 = 6').inlines).toEqual([t('2 * 3 = 6')]);
    expect(parseInline('a \\*not italic\\* b').inlines).toEqual([t('a *not italic* b')]);
    expect(parseInline('[not a link] (really)').inlines).toEqual([t('[not a link] (really)')]);
  });

  it('reports a link it cannot show, without losing the text', () => {
    const { inlines, issues } = parseInline('[click](javascript:alert(1\\))');
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toMatch(/https:\/\/ or mailto:/);
    expect(inlines[0]).toMatchObject({ type: 'link', href: 'javascript:alert(1)' });
  });

  it('round-trips: formatting then parsing gives the same content', () => {
    const samples: Inline[][] = [
      [t('Hello')],
      [t('a*b [c] (d) \\ e')],
      [t('x', { bold: true }), t(' y '), t('z', { italic: true })],
      [t('both', { bold: true, italic: true })],
      [
        t('See '),
        {
          type: 'link',
          href: 'https://example.com/a(b)',
          children: [t('the '), t('site', { italic: true })],
        },
        t('.'),
      ],
      [{ type: 'link', href: 'mailto:hi@example.com', children: [t('Email us', { bold: true })] }],
    ];
    for (const s of samples) {
      const parsed = parseInline(formatInline(s));
      expect(parsed.issues).toEqual([]);
      expect(parsed.inlines).toEqual(normalizeInline(s));
    }
  });

  it('normalises: joins equal neighbours and drops empty runs', () => {
    expect(
      normalizeInline([t('a'), t(''), t('b'), t('c', { bold: true }), t('d', { bold: true })]),
    ).toEqual([t('ab'), t('cd', { bold: true })]);
  });

  it('turns old plain text into paragraphs, and blocks into plain text', () => {
    expect(richTextFromPlain('First line\ncontinues\n\n\nSecond')).toEqual({
      blocks: [
        { type: 'paragraph', children: [t('First line continues')] },
        { type: 'paragraph', children: [t('Second')] },
      ],
    });
    const rt: RichText = {
      blocks: [
        { type: 'heading', level: 2, children: [t('Why come')] },
        {
          type: 'paragraph',
          children: [
            t('Read '),
            { type: 'link', href: 'https://example.com', children: [t('the guide')] },
            t(' or '),
            { type: 'link', href: 'mailto:hi@example.com', children: [t('hi@example.com')] },
          ],
        },
        { type: 'list', ordered: true, items: [[t('One')], [t('Two', { bold: true })]] },
        { type: 'list', ordered: false, items: [[t('Tea')]] },
      ],
    };
    expect(richTextToPlain(rt)).toBe(
      'Why come\n\nRead the guide (https://example.com) or hi@example.com\n\n1. One\n2. Two\n\n- Tea',
    );
    expect(richTextLength(rt)).toBe(
      'Why come'.length + 'Read the guide or hi@example.com'.length + 'OneTwoTea'.length,
    );
  });
});
