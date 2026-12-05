'use client';

import { useEffect, useRef, useState, type FocusEvent } from 'react';
import type { RichText } from '@eventhub/microsite';
import {
  BLOCK_KINDS,
  fromRichText,
  insertLink,
  isList,
  sameContent,
  toRichText,
  wrapSelection,
  type EditorBlock,
  type EditorBlockKind,
} from '@/lib/rich-text-editor';
import { Button } from '../ui/button';

/** The stored blocks, or one empty paragraph to type in when there are none. */
function startingBlocks(value: RichText): EditorBlock[] {
  const blocks = fromRichText(value);
  return blocks.length ? blocks : [{ kind: 'paragraph', text: '' }];
}

/**
 * A small block editor for rich text (ADR-0077). Each block is a type and a text box; bold,
 * italic and links are written in a short shorthand the toolbar inserts. What is saved is
 * structured blocks only, and the preview beside the editor is EventHub's own renderer.
 */
export function RichTextEditor(props: {
  id: string;
  value: RichText;
  onChange: (next: RichText) => void;
  /** The builder's undo checkpoints; forms without history leave it out. */
  field?: { onFocus: () => void; onBlur: (e: FocusEvent) => void };
  /** An error for the whole text from the server, shown above the blocks. */
  error?: string | undefined;
}) {
  const [blocks, setBlocks] = useState<EditorBlock[]>(() => startingBlocks(props.value));
  const areas = useRef<Array<HTMLTextAreaElement | null>>([]);
  const derived = toRichText(blocks);

  // The text boxes are the source while typing; when the content changes from outside (undo,
  // redo, another section's edit replacing it), start again from the stored blocks.
  useEffect(() => {
    if (!sameContent(toRichText(blocks).content, props.value))
      setBlocks(startingBlocks(props.value));
  }, [props.value]);

  const change = (next: EditorBlock[]) => {
    setBlocks(next);
    props.onChange(toRichText(next).content);
  };
  const set = (i: number, patch: Partial<EditorBlock>) =>
    change(blocks.map((b, k) => (k === i ? { ...b, ...patch } : b)));

  /** Applies a toolbar action to block i's selection and keeps the selection in place. */
  const format = (i: number, action: 'bold' | 'italic' | 'link') => {
    const el = areas.current[i];
    if (!el) return;
    const { selectionStart: s, selectionEnd: e, value } = el;
    const r =
      action === 'link'
        ? insertLink(value, s, e)
        : wrapSelection(value, s, e, action === 'bold' ? '**' : '*');
    set(i, { text: r.text });
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(r.start, r.end);
    });
  };

  const hintId = `${props.id}-hint`;
  return (
    <fieldset className="fieldset rich-editor">
      <legend className="fieldset__legend">Text</legend>
      {props.error ? (
        <p className="field__error" id={`${props.id}-error`}>
          {props.error}
        </p>
      ) : null}
      <p className="field__hint" id={hintId}>
        Select words and use Bold, Italic or Link. Links must start with https:// or mailto:. In a
        list, put each item on its own line.
      </p>
      <ol className="item-list">
        {blocks.map((b, i) => {
          const n = i + 1;
          const issues = derived.issues.filter((x) => x.block === i);
          const errorId = `${props.id}-${i}-error`;
          return (
            <li key={i} className="session-editor">
              <div className="rich-editor__head">
                <div className="field">
                  <label className="field__label" htmlFor={`${props.id}-${i}-kind`}>
                    Block {n} type
                  </label>
                  <select
                    id={`${props.id}-${i}-kind`}
                    className="input select"
                    value={b.kind}
                    onChange={(e) => set(i, { kind: e.target.value as EditorBlockKind })}
                    {...props.field}
                  >
                    {BLOCK_KINDS.map((k) => (
                      <option key={k.kind} value={k.kind}>
                        {k.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="rich-editor__tools" role="group" aria-label={`Format block ${n}`}>
                  {(['bold', 'italic', 'link'] as const).map((action) => (
                    <Button
                      key={action}
                      size="sm"
                      variant="secondary"
                      onClick={() => format(i, action)}
                    >
                      {action === 'bold' ? 'Bold' : action === 'italic' ? 'Italic' : 'Link'}
                      <span className="visually-hidden">{` (block ${n})`}</span>
                    </Button>
                  ))}
                  <Button
                    size="sm"
                    variant="plain"
                    icon="trash"
                    onClick={() => change(blocks.filter((_, k) => k !== i))}
                  >
                    {`Remove block ${n}`}
                  </Button>
                </div>
              </div>
              <div className="field">
                <label className="field__label" htmlFor={`${props.id}-${i}-text`}>
                  {isList(b.kind) ? `Block ${n} items, one per line` : `Block ${n} text`}
                </label>
                <textarea
                  id={`${props.id}-${i}-text`}
                  ref={(el) => {
                    areas.current[i] = el;
                  }}
                  className="input textarea"
                  rows={isList(b.kind) ? 4 : 3}
                  maxLength={4000}
                  value={b.text}
                  onChange={(e) => set(i, { text: e.target.value })}
                  aria-describedby={issues.length ? `${errorId} ${hintId}` : hintId}
                  aria-invalid={issues.length ? true : undefined}
                  {...props.field}
                />
                {issues.length ? (
                  <span className="field__error" id={errorId}>
                    {issues[0]!.message}
                  </span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      <div>
        <Button
          size="sm"
          variant="secondary"
          icon="plus"
          disabled={blocks.length >= 100}
          onClick={() => change([...blocks, { kind: 'paragraph', text: '' }])}
        >
          Add block
        </Button>
      </div>
    </fieldset>
  );
}
