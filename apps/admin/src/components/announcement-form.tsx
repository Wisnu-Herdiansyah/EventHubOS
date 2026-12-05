'use client';

import { useActionState, useState } from 'react';
import { RichTextView, type RichText } from '@eventhub/microsite';
import { sendAnnouncementAction } from '@/app/actions/announcements';
import { initialFormState } from '@/lib/errors';
import { Field, FormMessage } from './form';
import { RichTextEditor } from './patterns/rich-text-editor';
import { buttonClass } from './ui/button';
import { Dialog, DialogCancel } from './ui/dialog';

const FORM_ID = 'announcement-form';

/**
 * Write and send an announcement (ADR-0037). Sending is confirmed in a dialog, because an email
 * cannot be taken back; the dialog's button submits the form on the page.
 */
export function AnnouncementForm(props: {
  organizationId: string;
  eventId: string;
  eventName: string;
  idempotencyKey: string;
  registered: number;
  waitlisted: number;
  /** Requests waiting for an approval decision (ADR-0068). */
  pending: number;
}) {
  const [state, action] = useActionState(sendAnnouncementAction, initialFormState);
  // ADR-0077: the message is rich text; it travels to the server action as JSON blocks.
  const [content, setContent] = useState<RichText>(() => {
    try {
      const kept = state.values?.content;
      return kept ? (JSON.parse(kept) as RichText) : { blocks: [] };
    } catch {
      return { blocks: [] };
    }
  });
  // The first group that has anyone in it, unless the person already chose.
  const chosen =
    state.values?.audience ??
    (props.registered > 0
      ? 'registered'
      : props.waitlisted > 0
        ? 'registered_and_waitlist'
        : 'requests');
  const people = (n: number) => (n === 1 ? '1 person' : `${n.toLocaleString('en')} people`);
  return (
    <form id={FORM_ID} action={action} className="form" noValidate>
      <FormMessage state={state} />
      <input type="hidden" name="organizationId" value={props.organizationId} />
      <input type="hidden" name="eventId" value={props.eventId} />
      <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
      <fieldset className="fieldset">
        <legend className="fieldset__legend">Send to</legend>
        <label className="checkbox">
          <input
            type="radio"
            name="audience"
            value="registered"
            defaultChecked={chosen === 'registered'}
          />
          <span>Everyone registered ({people(props.registered)})</span>
        </label>
        {props.waitlisted > 0 ? (
          <label className="checkbox">
            <input
              type="radio"
              name="audience"
              value="registered_and_waitlist"
              defaultChecked={chosen === 'registered_and_waitlist'}
            />
            <span>
              Everyone registered and on the waitlist ({people(props.registered + props.waitlisted)}
              )
            </span>
          </label>
        ) : null}
        {props.pending > 0 ? (
          <label className="checkbox">
            <input
              type="radio"
              name="audience"
              value="requests"
              defaultChecked={chosen === 'requests'}
            />
            <span>Only people waiting for your approval ({people(props.pending)})</span>
          </label>
        ) : null}
      </fieldset>
      <Field
        name="subject"
        label="Subject"
        state={state}
        maxLength={150}
        required
        hint={`Shown after the event name: “${props.eventName}: …”`}
      />
      <input type="hidden" name="content" value={JSON.stringify(content)} />
      <RichTextEditor
        id="announcement-message"
        value={content}
        onChange={setContent}
        error={state.fields?.content}
      />
      <p className="field__hint">
        Each email starts with “Hello” and the person’s name, and ends with who sent it and a link
        to the event page. People whose email shows only plain text get the same words.
      </p>
      {content.blocks.length ? (
        <section className="announcement-preview" aria-label="Message preview">
          <h3 className="text-secondary text-sm">Preview</h3>
          <RichTextView content={content} />
        </section>
      ) : null}
      <div className="form__actions">
        <Dialog
          trigger={{ label: 'Send…', icon: 'mail' }}
          title="Send this announcement now?"
          description="Everyone in the group you chose is emailed straight away. An email can’t be taken back."
        >
          <div className="form__actions form__actions--end">
            <DialogCancel>Keep editing</DialogCancel>
            <button
              type="submit"
              form={FORM_ID}
              className={buttonClass({})}
              onClick={(e) => e.currentTarget.closest('dialog')?.close()}
            >
              Send now
            </button>
          </div>
        </Dialog>
      </div>
    </form>
  );
}
