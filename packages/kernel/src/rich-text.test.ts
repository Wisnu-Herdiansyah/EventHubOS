import { describe, expect, it } from 'vitest';
import { escapeHtml, richTextToHtml, richTextToPlain, type RichText } from './rich-text.ts';

const run = (text: string, marks: { bold?: true; italic?: true } = {}) => ({
  type: 'text' as const,
  text,
  ...marks,
});

describe('rich text email rendering (ADR-0077)', () => {
  it('maps each block to fixed tags', () => {
    const rt: RichText = {
      blocks: [
        { type: 'heading', level: 2, children: [run('Agenda')] },
        { type: 'heading', level: 3, children: [run('Day one')] },
        {
          type: 'paragraph',
          children: [
            run('Bring '),
            run('your badge', { bold: true }),
            run(' and '),
            run('a smile', { bold: true, italic: true }),
            run('. '),
            { type: 'link', href: 'https://example.com/map?a=1&b=2', children: [run('Map')] },
          ],
        },
        { type: 'list', ordered: true, items: [[run('One')], [run('Two', { italic: true })]] },
        { type: 'list', ordered: false, items: [[run('Tea')]] },
        { type: 'quote', children: [run('See you there.')] },
      ],
    };
    expect(richTextToHtml(rt)).toBe(
      [
        '<h2>Agenda</h2>',
        '<h3>Day one</h3>',
        '<p>Bring <strong>your badge</strong> and <strong><em>a smile</em></strong>. <a href="https://example.com/map?a=1&amp;b=2" rel="noopener noreferrer">Map</a></p>',
        '<ol><li>One</li><li><em>Two</em></li></ol>',
        '<ul><li>Tea</li></ul>',
        '<blockquote><p>See you there.</p></blockquote>',
      ].join('\n'),
    );
  });

  it('escapes every text and attribute, so content never becomes markup', () => {
    const rt: RichText = {
      blocks: [
        { type: 'paragraph', children: [run('<script>alert("x")</script> & \'quotes\'')] },
        {
          type: 'paragraph',
          children: [
            {
              type: 'link',
              href: 'https://example.com/a"onmouseover="alert(1)',
              children: [run('<b>x</b>')],
            },
          ],
        },
      ],
    };
    const html = richTextToHtml(rt);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>');
    expect(html).toContain(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quotes&#39;',
    );
    expect(html).toContain('href="https://example.com/a&quot;onmouseover=&quot;alert(1)"');
    expect(html).not.toMatch(/href="[^"]*"onmouseover=/);
  });

  it('shows an unsafe stored link as plain text, never as a link', () => {
    for (const href of ['javascript:alert(1)', 'http://example.com', 'data:text/html,x']) {
      const html = richTextToHtml({
        blocks: [
          { type: 'paragraph', children: [{ type: 'link', href, children: [run('Click')] }] },
        ],
      });
      expect(html, href).toBe('<p>Click</p>');
    }
  });

  it('escapes the five HTML-special characters', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
  });

  it('gives the same words as the plain-text version', () => {
    const rt: RichText = {
      blocks: [
        { type: 'paragraph', children: [run('Hi '), run('all', { bold: true })] },
        { type: 'list', ordered: false, items: [[run('A')], [run('B')]] },
      ],
    };
    expect(richTextToPlain(rt)).toBe('Hi all\n\n- A\n- B');
  });
});
