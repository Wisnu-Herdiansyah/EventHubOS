'use server';

import { redirect } from 'next/navigation';
import { api, unwrap } from '@/lib/api';
import type { components } from '@/lib/api-types';
import { ApiError, errorToFormState, type FormState } from '@/lib/errors';
import { formText, submittedValues } from '@/lib/form-data';

const UUID = /^[0-9a-f-]{36}$/i;

type RichText = components['schemas']['RichText'];

/** The editor's blocks from the form; anything unreadable becomes empty (the API then asks for a message). */
function parseContent(raw: string): RichText {
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && Array.isArray((value as RichText).blocks)) {
      return value as RichText;
    }
  } catch {
    // fall through
  }
  return { blocks: [] };
}

/** Sends an announcement to the people signed up for an event (ADR-0037). */
export async function sendAnnouncementAction(_prev: FormState, form: FormData): Promise<FormState> {
  const organizationId = formText(form, 'organizationId');
  const eventId = formText(form, 'eventId');
  if (![organizationId, eventId].every((id) => UUID.test(id))) {
    return { ok: false, message: 'Something went wrong. Please try again.' };
  }
  const chosen = formText(form, 'audience');
  const audience =
    chosen === 'registered_and_waitlist' || chosen === 'requests' ? chosen : 'registered';
  try {
    const client = await api();
    unwrap(
      await client.POST('/v1/organizations/{organizationId}/events/{eventId}/announcements', {
        params: {
          path: { organizationId, eventId },
          header: { 'Idempotency-Key': formText(form, 'idempotencyKey') },
        },
        // ADR-0077: the message is rich text, as blocks; the API validates them again.
        body: {
          subject: formText(form, 'subject'),
          content: parseContent(formText(form, 'content')),
          audience,
        },
      }),
    );
  } catch (error) {
    const state = { ...errorToFormState(error), values: submittedValues(form) };
    // Errors deep inside the blocks (e.g. a link) are shown on the message as a whole.
    if (error instanceof ApiError) {
      const inContent = error.fields.find((f) => f.path.startsWith('body.content'));
      if (inContent) state.fields = { ...state.fields, content: inContent.message };
    }
    return state;
  }
  redirect(`/orgs/${organizationId}/events/${eventId}/announcements?notice=sent`);
}
