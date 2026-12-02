'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { api, unwrap } from '@/lib/api';
import { errorToFormState, type FormState } from '@/lib/errors';
import { formText } from '@/lib/form-data';
import { acceptedLegal, LEGAL_NOT_TICKED } from '@/lib/legal';

/** An Owner accepts a new version of the terms (ADR-0075), then carries on. */
export async function acceptLegalAction(_prev: FormState, form: FormData): Promise<FormState> {
  const accepted = acceptedLegal(form);
  if (accepted === 'not_ticked') return LEGAL_NOT_TICKED;
  if (!accepted) return { ok: false, message: 'Something went wrong. Please reload the page.' };
  try {
    const client = await api();
    unwrap(
      await client.POST('/v1/me/legal-acceptance', {
        params: { header: { 'Idempotency-Key': formText(form, 'idempotencyKey') } },
        body: accepted,
      }),
    );
  } catch (error) {
    return errorToFormState(error);
  }
  // The gate is drawn by the signed-in layout: refresh it everywhere, not only this page.
  revalidatePath('/', 'layout');
  redirect('/');
}
