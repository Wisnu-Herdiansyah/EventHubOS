'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { api, unwrap } from '@/lib/api';
import type { components } from '@/lib/api-types';
import { errorToFormState, type FormState } from '@/lib/errors';
import { formText, submittedValues } from '@/lib/form-data';
import { parseRupiah, refundFailureText } from '@/lib/tickets';

const UUID = /^[0-9a-f-]{36}$/i;
const SOMETHING_WRONG: FormState = {
  ok: false,
  message: 'Something went wrong. Please try again.',
};

const ticketsPage = (organizationId: string, eventId: string, notice: string) =>
  `/orgs/${organizationId}/events/${eventId}/tickets?notice=${notice}`;

function ids(form: FormData) {
  const organizationId = formText(form, 'organizationId');
  const eventId = formText(form, 'eventId');
  return UUID.test(organizationId) && UUID.test(eventId) ? { organizationId, eventId } : null;
}

/** A whole number from the form, or NaN (the API then names the field). */
function wholeNumber(raw: string): number {
  return /^\d{1,9}$/.test(raw) ? Number(raw) : Number.NaN;
}

/** Fields the browser shows next to their inputs when a price cannot be read. */
function priceError(form: FormData): FormState {
  return {
    ok: false,
    message: 'Check the highlighted fields.',
    fields: { priceRupiah: 'Enter a whole amount in rupiah, for example 150000 or 150.000.' },
    values: submittedValues(form),
  };
}

/** Turns on ticket sales: the organization's seller account (ADR-0081, billing.manage). */
export async function turnOnSellingAction(_prev: FormState, form: FormData): Promise<FormState> {
  const at = ids(form);
  if (!at) return SOMETHING_WRONG;
  try {
    const client = await api();
    unwrap(
      await client.POST('/v1/organizations/{organizationId}/payments/seller-account', {
        params: {
          path: { organizationId: at.organizationId },
          header: { 'Idempotency-Key': formText(form, 'idempotencyKey') },
        },
      }),
    );
  } catch (error) {
    return errorToFormState(error);
  }
  redirect(ticketsPage(at.organizationId, at.eventId, 'selling'));
}

/**
 * Adds a ticket type. The page refreshes in place with a message in the form, rather than
 * redirecting: organizers add several types in a row, and a repeat redirect to the same
 * address would leave the browser showing the old list.
 */
export async function createTicketTypeAction(_prev: FormState, form: FormData): Promise<FormState> {
  const at = ids(form);
  if (!at) return SOMETHING_WRONG;
  const price = parseRupiah(formText(form, 'priceRupiah'));
  if (price === null) return priceError(form);
  try {
    const client = await api();
    unwrap(
      await client.POST('/v1/organizations/{organizationId}/events/{eventId}/ticket-types', {
        params: {
          path: at,
          header: { 'Idempotency-Key': formText(form, 'idempotencyKey') },
        },
        body: {
          name: formText(form, 'name'),
          priceRupiah: price,
          quantity: wholeNumber(formText(form, 'quantity')),
        },
      }),
    );
  } catch (error) {
    return { ...errorToFormState(error), values: submittedValues(form) };
  }
  revalidatePath(`/orgs/${at.organizationId}/events/${at.eventId}/tickets`);
  return { ok: true, message: 'Ticket type added.' };
}

export async function updateTicketTypeAction(_prev: FormState, form: FormData): Promise<FormState> {
  const at = ids(form);
  const ticketTypeId = formText(form, 'ticketTypeId');
  if (!at || !UUID.test(ticketTypeId)) return SOMETHING_WRONG;
  const price = parseRupiah(formText(form, 'priceRupiah'));
  if (price === null) return priceError(form);
  try {
    const client = await api();
    unwrap(
      await client.PATCH(
        '/v1/organizations/{organizationId}/events/{eventId}/ticket-types/{ticketTypeId}',
        {
          params: {
            path: { ...at, ticketTypeId },
            header: { 'Idempotency-Key': formText(form, 'idempotencyKey') },
          },
          body: {
            expectedVersion: wholeNumber(formText(form, 'expectedVersion')),
            name: formText(form, 'name'),
            priceRupiah: price,
            quantity: wholeNumber(formText(form, 'quantity')),
          },
        },
      ),
    );
  } catch (error) {
    return { ...errorToFormState(error), values: submittedValues(form) };
  }
  redirect(ticketsPage(at.organizationId, at.eventId, 'saved'));
}

export async function archiveTicketTypeAction(
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const at = ids(form);
  const ticketTypeId = formText(form, 'ticketTypeId');
  if (!at || !UUID.test(ticketTypeId)) return SOMETHING_WRONG;
  try {
    const client = await api();
    unwrap(
      await client.POST(
        '/v1/organizations/{organizationId}/events/{eventId}/ticket-types/{ticketTypeId}/archive',
        {
          params: {
            path: { ...at, ticketTypeId },
            header: { 'Idempotency-Key': formText(form, 'idempotencyKey') },
          },
        },
      ),
    );
  } catch (error) {
    return errorToFormState(error);
  }
  redirect(ticketsPage(at.organizationId, at.eventId, 'archived'));
}

/**
 * Refunds a whole order (ADR-0083, billing.manage). The order's own ID in the address makes each
 * redirect a new one, so refunding several orders in a row always shows the current list.
 */
export async function refundOrderAction(_prev: FormState, form: FormData): Promise<FormState> {
  const at = ids(form);
  const orderId = formText(form, 'orderId');
  if (!at || !UUID.test(orderId)) return SOMETHING_WRONG;
  let refund;
  try {
    const client = await api();
    refund = unwrap(
      await client.POST(
        '/v1/organizations/{organizationId}/events/{eventId}/orders/{orderId}/refund',
        {
          params: {
            path: { ...at, orderId },
            header: { 'Idempotency-Key': formText(form, 'idempotencyKey') },
          },
        },
      ),
    );
  } catch (error) {
    // The same key next time: if the provider did not answer, that asks about the same refund.
    return errorToFormState(error);
  }
  if (refund.failureReason === 'not_refundable') {
    // The order's button goes, and its dialog with it, so the page says what happened.
    redirect(`${ticketsPage(at.organizationId, at.eventId, 'repay')}&order=${orderId}`);
  }
  if (refund.status === 'failed') {
    // Refreshing gives the form a new key, so trying again is a new refund.
    revalidatePath(`/orgs/${at.organizationId}/events/${at.eventId}/tickets`);
    return { ok: false, message: refundFailureText(refund.failureReason) };
  }
  redirect(`${ticketsPage(at.organizationId, at.eventId, 'refund')}&order=${orderId}`);
}

/**
 * Records that the organizer repaid the buyer themselves (ADR-0092, billing.manage): for an order
 * the payment provider can never refund. Moves no money.
 */
export async function markRepaidAction(_prev: FormState, form: FormData): Promise<FormState> {
  const at = ids(form);
  const orderId = formText(form, 'orderId');
  if (!at || !UUID.test(orderId)) return SOMETHING_WRONG;
  try {
    const client = await api();
    unwrap(
      await client.POST(
        '/v1/organizations/{organizationId}/events/{eventId}/orders/{orderId}/repaid',
        {
          params: {
            path: { ...at, orderId },
            header: { 'Idempotency-Key': formText(form, 'idempotencyKey') },
          },
          body: { note: formText(form, 'note') },
        },
      ),
    );
  } catch (error) {
    return { ...errorToFormState(error), values: submittedValues(form) };
  }
  redirect(`${ticketsPage(at.organizationId, at.eventId, 'repaid')}&order=${orderId}`);
}

export type RefundRun = components['schemas']['EventRefundRun'];

/**
 * One step of refunding a cancelled event's orders (ADR-0084, billing.manage): a few orders, then
 * how far it is. The form calls it again until nothing is left or the run stopped.
 */
export async function refundEventAction(
  organizationId: string,
  eventId: string,
  runStartedAt: string | null,
): Promise<{ ok: true; run: RefundRun } | { ok: false; message: string }> {
  const failed = { ok: false, message: 'Something went wrong. Please try again.' } as const;
  if (!UUID.test(organizationId) || !UUID.test(eventId)) return failed;
  try {
    const client = await api();
    const run = unwrap(
      await client.POST('/v1/organizations/{organizationId}/events/{eventId}/refunds', {
        params: { path: { organizationId, eventId } },
        body: runStartedAt ? { runStartedAt } : {},
      }),
    );
    return { ok: true, run };
  } catch (error) {
    return { ok: false, message: errorToFormState(error).message ?? failed.message };
  }
}
