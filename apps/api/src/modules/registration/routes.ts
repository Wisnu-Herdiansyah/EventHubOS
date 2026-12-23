import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError, createDomainEvent, notFound, type Actor } from '@eventhub/kernel';
import {
  enqueueEvent,
  setTenantContext,
  withTransaction,
  writeAudit,
  type Pool,
  type PoolClient,
} from '@eventhub/db';
import { runIdempotentCommand } from '../../http/idempotent-command.ts';
import { definePublicRoute, defineRoute, type AnyRoute } from '../../http/route.ts';
import { uuid } from '../../http/schemas.ts';
import { decodeCursor, encodeCursor, slugSchema } from '../event/routes.ts';
import { emailSchema } from '../identity/password.ts';
import { withOrganization, type OrganizationAccess } from '../tenancy/access.ts';
import { answersInput, checkAnswers, questionSchema, storedQuestions } from './questions.ts';
import { enqueueDataDownload } from '../notifications/data-download.ts';

/**
 * Free event registration (ADR-0023). Visitors sign up on the public page and cancel with the
 * emailed link; staff with registration.manage see and cancel registrations. Attendee details are
 * personal data: they never enter audit records, outbox payloads or logs.
 */
export const REGISTRATION_CONFIRMATION_REQUESTED = 'registration.confirmation_requested';
export const REGISTRATION_CANCELLED = 'registration.cancelled';
export const REGISTRATION_DECLINED = 'registration.declined';

/** pending: waiting for an organizer's decision; declined: refused by one (ADR-0064). */
const STATUSES = ['confirmed', 'cancelled', 'waitlisted', 'pending', 'declined'] as const;
type Status = (typeof STATUSES)[number];

const PUBLIC_REGISTER_LIMIT = { max: 5, timeWindow: '1 minute' };
const PUBLIC_CANCEL_LIMIT = { max: 10, timeWindow: '1 minute' };
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const SYSTEM: Actor = { type: 'system', id: null };
const linkToken = z.string().regex(TOKEN_RE, 'Malformed link.');
const hashToken = (token: string) => createHash('sha256').update(token).digest();
/** Unknown, used, cancelled and closed links all answer the same (ADR-0065). */
const closedLink = () =>
  new AppError(
    'validation_failed',
    'This link can no longer be used to change your details. The event may have ended, or the registration was cancelled.',
    { details: { reason: 'invalid_or_closed_link' } },
  );
/** Rows in one export (ADR-0027). Larger events need a background export. */
export const EXPORT_LIMIT = 10_000;

const handle = z.string().regex(/^[a-z0-9]([a-z0-9-]{1,38}[a-z0-9])$/);

/** A person's name as they give it: one line of plain text. */
const personName = z
  .string()
  .trim()
  .min(1, 'Enter your name.')
  .max(120)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u001f\u007f]*$/, 'Use plain text.');

const registerBody = z
  .object({
    name: personName,
    email: emailSchema,
    privacyConsent: z.literal(true, 'Agree to the privacy policy to register.'),
    /** Honeypot: hidden from people, filled in by naive bots. Must be empty. */
    website: z.string().max(200).optional(),
    /** Answers to the event's questions, by question ID (ADR-0041). */
    answers: answersInput.optional(),
  })
  .strict()
  .meta({ id: 'PublicRegistrationRequest' });

const acceptedSchema = z
  .object({ status: z.literal('accepted'), message: z.string() })
  .meta({ id: 'RegistrationAccepted' });

const ACCEPTED = {
  status: 'accepted' as const,
  message: 'Thank you. Check your email for your confirmation.',
};

const ticketCountsSchema = z
  .object({ total: z.number().int(), checkedIn: z.number().int() })
  .meta({ id: 'TicketCounts' });

const registrationSchema = z
  .object({
    id: uuid,
    name: z.string(),
    email: z.string(),
    status: z.enum(STATUSES),
    createdAt: z.iso.datetime(),
    cancelledAt: z.iso.datetime().nullable(),
    cancelledBy: z.enum(['attendee', 'organizer']).nullable(),
    /** When the attendee was checked in at the event (ADR-0028), or null. */
    checkedInAt: z.iso.datetime().nullable(),
    /** When a waitlisted person got a seat (ADR-0035), or null. */
    promotedAt: z.iso.datetime().nullable(),
    promotedBy: z.enum(['waitlist', 'organizer']).nullable(),
    /** When a waiting person was told the waitlist closed (ADR-0038), or null. */
    waitlistClosedAt: z.iso.datetime().nullable(),
    /** When staff approved or declined the request (ADR-0064), or null. */
    decidedAt: z.iso.datetime().nullable(),
    /** When the person last changed their own name or answers (ADR-0065), or null. */
    detailsUpdatedAt: z.iso.datetime().nullable(),
    /**
     * Staff's private note (ADR-0067), or null. Shown to staff in the list, export and at the
     * door; never to the person or on the public site.
     */
    staffNote: z.string().nullable(),
    /** When the note was last changed, or null. */
    staffNoteUpdatedAt: z.iso.datetime().nullable(),
    /**
     * Answers to the registration questions (ADR-0041). Personal data: only in the attendee list
     * and export (registration.manage), never at the door.
     */
    answers: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
    /**
     * In the attendee list: true when email to this address bounces or was refused (ADR-0043),
     * so announcements and reminders do not reach them. Why is not shown.
     */
    emailUndeliverable: z.boolean().optional(),
    /**
     * Paid tickets this person holds (ADR-0082) and how many have been used at the door, or null
     * for a free registration. Refunded tickets do not count, so a buyer with none left has 0
     * (ADR-0083).
     */
    tickets: ticketCountsSchema.nullable(),
  })
  .meta({ id: 'Registration' });

const summarySchema = z
  .object({
    confirmed: z.number().int(),
    cancelled: z.number().int(),
    /** People waiting for a seat (ADR-0035); not those told the waitlist closed (ADR-0038). */
    waitlisted: z.number().int(),
    /** Requests waiting for an organizer's decision (ADR-0064). */
    pending: z.number().int(),
    /** Confirmed attendees who have been checked in (ADR-0028). */
    checkedIn: z.number().int(),
    /**
     * Registrations whose personal data was erased under the organization's retention setting
     * (ADR-0074). They count in the totals above but no longer appear in lists or exports.
     */
    erased: z.number().int(),
    capacity: z.number().int().nullable(),
    /** Whether sign-ups join a waitlist once the event is full. */
    waitlist: z.boolean(),
    /** Whether each sign-up waits for an organizer's approval (ADR-0064). */
    approval: z.boolean(),
    /** cancelled: the event was cancelled (ADR-0050); final. */
    state: z.enum(['open', 'not_open_yet', 'closed', 'full', 'cancelled']),
    opensAt: z.iso.datetime().nullable(),
    closesAt: z.iso.datetime(),
  })
  .meta({ id: 'RegistrationSummary' });

const eventParams = z.object({ organizationId: uuid, eventId: uuid }).strict();

/**
 * Text to find attendees by (ADR-0069): part of a name, an email address or a staff note,
 * ignoring case. One line of plain text, 1 to 100 characters after trimming.
 */
const searchText = z
  .string()
  .trim()
  .min(1, 'Type something to search for.')
  .max(100, 'Search for up to 100 characters.')
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u001f\u007f]*$/, 'Use one line of plain text.');
/** The LIKE pattern for a search: its own % and _ match themselves, not anything. */
const containsPattern = (q: string | undefined) => (q ? `%${likeEscape(q)}%` : null);
/** One page of the attendee list (ADR-0080): opaque, URL-safe, from `nextCursor`. */
const CURSOR_RE = /^[A-Za-z0-9_-]{1,200}$/;
const LIST_PAGE_DEFAULT = 100;
const LIST_PAGE_MAX = 200;
const SEARCH_CONDITION =
  '($4::text IS NULL OR name ILIKE $4 OR email ILIKE $4 OR staff_note ILIKE $4)';

/** What a person sees of their own entry (ADR-0065): not their email, not staff notes. */
const ownDetailsSchema = z
  .object({
    eventName: z.string(),
    organizationName: z.string(),
    status: z.enum(['confirmed', 'waitlisted', 'pending']),
    name: z.string(),
    answers: z.record(z.string(), z.union([z.string(), z.boolean()])),
    questions: z.array(questionSchema),
  })
  .meta({ id: 'OwnRegistrationDetails' });

interface RegistrationRow {
  id: string;
  name: string;
  email: string;
  status: Status;
  created_at: Date;
  cancelled_at: Date | null;
  cancelled_by: 'attendee' | 'organizer' | null;
  checked_in_at: Date | null;
  promoted_at: Date | null;
  promoted_by: 'waitlist' | 'organizer' | null;
  waitlist_closed_at: Date | null;
  decided_at: Date | null;
  details_updated_at: Date | null;
  staff_note: string | null;
  staff_note_updated_at: Date | null;
  answers: Record<string, string | boolean>;
  tickets: { total: number; checkedIn: number } | null;
}

const toDto = (r: RegistrationRow) => ({
  id: r.id,
  name: r.name,
  email: r.email,
  status: r.status,
  createdAt: r.created_at.toISOString(),
  cancelledAt: r.cancelled_at?.toISOString() ?? null,
  cancelledBy: r.cancelled_by,
  checkedInAt: r.checked_in_at?.toISOString() ?? null,
  promotedAt: r.promoted_at?.toISOString() ?? null,
  promotedBy: r.promoted_by,
  waitlistClosedAt: r.waitlist_closed_at?.toISOString() ?? null,
  decidedAt: r.decided_at?.toISOString() ?? null,
  detailsUpdatedAt: r.details_updated_at?.toISOString() ?? null,
  staffNote: r.staff_note,
  staffNoteUpdatedAt: r.staff_note_updated_at?.toISOString() ?? null,
  answers: r.answers,
  tickets: r.tickets,
});

/** For the door: the same row without the answers (data minimization, ADR-0041). */
const toDoorDto = (r: RegistrationRow) => {
  const { answers: _answers, ...rest } = toDto(r);
  return rest;
};

const REGISTRATION_COLUMNS =
  'id, name, email, status, created_at, cancelled_at, cancelled_by, checked_in_at, promoted_at, promoted_by, waitlist_closed_at, decided_at, details_updated_at, staff_note, staff_note_updated_at, answers, eventhub.registration_ticket_counts(id) AS tickets';

/** For the door: no email confirmation, just who and when (ADR-0028). */
const checkInResultSchema = z
  .object({
    id: uuid,
    status: z.enum(STATUSES),
    checkedInAt: z.iso.datetime().nullable(),
    /** For a ticket holder (ADR-0082): their tickets after this action, or null. */
    tickets: ticketCountsSchema.nullable(),
    /** The ticket this action used or undid (ADR-0082), or null for a free registration. */
    ticket: z
      .object({ id: uuid, number: z.number().int(), of: z.number().int() })
      .nullable()
      .optional(),
  })
  .meta({ id: 'CheckInResult' });

/** A paid admission ticket at the door (ADR-0082): "ticket 2 of 3". */
const doorTicketSchema = z
  .object({
    id: uuid,
    number: z.number().int(),
    of: z.number().int(),
    checkedInAt: z.iso.datetime().nullable(),
    /** Its order was refunded, or is being refunded (ADR-0083): it admits nobody. */
    refunded: z.boolean(),
  })
  .meta({ id: 'DoorTicket' });

/** REGISTRATION_COLUMNS for a query that names the registration table `alias`. */
const prefixed = (alias: string) =>
  REGISTRATION_COLUMNS.split(', ')
    .map((c) =>
      c.startsWith('eventhub.registration_ticket_counts')
        ? `eventhub.registration_ticket_counts(${alias}.id) AS tickets`
        : `${alias}.${c}`,
    )
    .join(', ');

/**
 * Door counts (ADR-0028), with paid tickets (ADR-0082): a confirmed registration without
 * tickets is one person; one with tickets is as many people as it holds tickets. Null when the
 * event is not this organization's. Refunded tickets count for nobody, and so does someone who
 * is here only because of a ticket and has none left, as in registration_ticket_counts (ADR-0085).
 */
async function doorCounts(
  client: PoolClient,
  organizationId: string,
  eventId: string,
): Promise<{ confirmed: number; checked_in: number } | null> {
  const { rows } = await client.query<{ confirmed: number; checked_in: number }>(
    `SELECT coalesce(sum(CASE WHEN tk.total = 0 AND NOT r.ticket_only THEN 1 ELSE tk.total END)
                     FILTER (WHERE r.status = 'confirmed'), 0)::int AS confirmed,
            coalesce(sum(CASE WHEN tk.total = 0 AND NOT r.ticket_only
                              THEN (r.checked_in_at IS NOT NULL)::int
                              ELSE tk.used END)
                     FILTER (WHERE r.status = 'confirmed'), 0)::int AS checked_in
       FROM eventhub.event e
       LEFT JOIN eventhub.registration r
         ON r.organization_id = e.organization_id AND r.event_id = e.id
       LEFT JOIN LATERAL (SELECT count(*) AS total, count(t.checked_in_at) AS used
                            FROM eventhub.admission_ticket t
                           WHERE t.registration_id = r.id AND t.voided_at IS NULL) tk ON true
      WHERE e.organization_id = $1 AND e.id = $2
      GROUP BY e.id`,
    [organizationId, eventId],
  );
  return rows[0] ?? null;
}

/** At the door: only confirmed people get in; anyone else is told why (ADR-0028, ADR-0035, ADR-0064). */
function refuseUnadmittable(status: Status): void {
  if (status === 'waitlisted') {
    throw new AppError('conflict', 'This person is on the waitlist.', {
      details: { reason: 'registration_waitlisted' },
    });
  }
  if (status === 'pending') {
    throw new AppError('conflict', 'This person’s request has not been approved yet.', {
      details: { reason: 'registration_pending' },
    });
  }
  if (status === 'declined') {
    throw new AppError('conflict', 'This person’s request was declined.', {
      details: { reason: 'registration_declined' },
    });
  }
  if (status !== 'confirmed') {
    throw new AppError('conflict', 'This registration was cancelled.', {
      details: { reason: 'registration_cancelled' },
    });
  }
}

/** ADR-0083: a ticket admits nobody from the moment its order's refund is asked for. */
const ticketRefunded = () =>
  new AppError('conflict', 'This ticket was refunded.', { details: { reason: 'ticket_refunded' } });

/**
 * Checks one paid ticket in or out (ADR-0082). The holder's registration counts as checked in
 * from their first ticket until their last check-in is undone, so lists and reports still work.
 * Locks the registration, then the ticket, in the same order as the registration route.
 */
async function setTicketCheckIn(
  client: PoolClient,
  access: OrganizationAccess,
  eventId: string,
  ticketId: string,
  action: 'check-in' | 'undo-check-in',
  correlationId: string,
) {
  const found = await client.query<{ registration_id: string }>(
    `SELECT registration_id FROM eventhub.admission_ticket
      WHERE organization_id = $1 AND event_id = $2 AND id = $3`,
    [access.organizationId, eventId, ticketId],
  );
  const holder = found.rows[0];
  if (!holder) throw notFound('Ticket');
  const reg = await client.query<{ status: Status }>(
    `SELECT status FROM eventhub.registration
      WHERE organization_id = $1 AND id = $2 AND personal_data_erased_at IS NULL FOR UPDATE`,
    [access.organizationId, holder.registration_id],
  );
  if (!reg.rows[0]) throw notFound('Ticket');
  const t = await client.query<{
    number: number;
    of: number;
    checked_in_at: Date | null;
    voided_at: Date | null;
  }>(
    `SELECT t.number, o.ticket_count AS of, t.checked_in_at, t.voided_at
       FROM eventhub.admission_ticket t
       JOIN eventhub.ticket_order o ON o.id = t.order_id
      WHERE t.organization_id = $1 AND t.id = $2
        FOR UPDATE OF t`,
    [access.organizationId, ticketId],
  );
  const ticket = t.rows[0];
  // It went to another guest while we waited (ADR-0085): this code no longer works.
  if (!ticket) throw notFound('Ticket');
  if (ticket.voided_at) throw ticketRefunded();
  if (action === 'check-in') refuseUnadmittable(reg.rows[0].status);
  if (action === 'check-in' && ticket.checked_in_at) {
    throw new AppError('conflict', 'This ticket has already been used.', {
      details: { reason: 'already_checked_in' },
    });
  }
  if (action === 'undo-check-in' && !ticket.checked_in_at) {
    throw new AppError('conflict', 'This ticket has not been used.', {
      details: { reason: 'not_checked_in' },
    });
  }
  await client.query(
    action === 'check-in'
      ? `UPDATE eventhub.admission_ticket SET checked_in_at = now(), checked_in_by = $3
          WHERE organization_id = $1 AND id = $2`
      : `UPDATE eventhub.admission_ticket SET checked_in_at = NULL, checked_in_by = NULL
          WHERE organization_id = $1 AND id = $2 AND $3::uuid IS NOT NULL`,
    [access.organizationId, ticketId, access.userId],
  );
  const { rows } = await client.query<RegistrationRow>(
    `UPDATE eventhub.registration r
        SET checked_in_at = CASE WHEN u.used = 0 THEN NULL ELSE coalesce(r.checked_in_at, now()) END,
            checked_in_by = CASE WHEN u.used = 0 THEN NULL ELSE coalesce(r.checked_in_by, $3) END
       FROM (SELECT count(checked_in_at) AS used FROM eventhub.admission_ticket
              WHERE registration_id = $2 AND voided_at IS NULL) u
      WHERE r.organization_id = $1 AND r.id = $2
    RETURNING ${prefixed('r')}`,
    [access.organizationId, holder.registration_id, access.userId],
  );
  const row = rows[0]!;
  await record(
    client,
    access.organizationId,
    { type: 'user', id: access.userId },
    action === 'check-in'
      ? 'registration.ticket_checked_in'
      : 'registration.ticket_check_in_undone',
    row.id,
    correlationId,
    { eventId, ticketId, ticketNumber: ticket.number },
  );
  return {
    id: row.id,
    status: row.status,
    checkedInAt: row.checked_in_at?.toISOString() ?? null,
    tickets: row.tickets,
    ticket: { id: ticketId, number: ticket.number, of: ticket.of },
  };
}

/** `%`, `_` and `\\` are literal in a search, not patterns. */
const likeEscape = (q: string) => q.replace(/[\\%_]/g, (c) => `\\${c}`);

async function record(
  client: PoolClient,
  organizationId: string,
  actor: Actor,
  action: string,
  registrationId: string,
  correlationId: string,
  metadata: Record<string, unknown>,
  outbox?: { eventType: string; payload: Record<string, unknown> },
): Promise<void> {
  await writeAudit(client, {
    organizationId,
    actor,
    action,
    targetType: 'registration',
    targetId: registrationId,
    correlationId,
    metadata,
  });
  if (outbox) {
    await enqueueEvent(
      client,
      createDomainEvent({
        eventType: outbox.eventType,
        schemaVersion: 1,
        actor,
        organizationId,
        aggregateType: 'registration',
        aggregateId: registrationId,
        correlationId,
        payload: { registrationId, ...outbox.payload },
      }),
    );
  }
}

type Decision = 'approve' | 'decline';
type DecideResult = 'decided' | 'not_pending' | 'not_found';
interface DecisionEvent {
  capacity: number | null;
  cancelled: boolean;
}

/**
 * Locks the event a decision is about. Event first, then the entries: the lock order of every
 * path that changes seats. Refuses a cancelled event: everyone who asked was told by the
 * cancellation email (ADR-0050). Returns undefined when the event is not this organization's.
 */
async function lockEventForDecision(
  client: PoolClient,
  organizationId: string,
  eventId: string,
): Promise<DecisionEvent | undefined> {
  const ev = await client.query<DecisionEvent>(
    `SELECT (settings->'registration'->>'capacity')::int AS capacity,
            cancelled_at IS NOT NULL AS cancelled
       FROM eventhub.event WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
    [organizationId, eventId],
  );
  const event = ev.rows[0];
  if (event?.cancelled) {
    throw new AppError('conflict', 'This event is cancelled.', {
      details: { reason: 'event_cancelled' },
    });
  }
  return event;
}

/**
 * Approves or declines one request (ADR-0064), with its audit entry and email. The caller holds
 * the event lock from lockEventForDecision. Approving beyond capacity is allowed and recorded.
 */
async function decideRequest(
  client: PoolClient,
  access: OrganizationAccess,
  eventId: string,
  event: DecisionEvent,
  registrationId: string,
  decision: Decision,
  correlationId: string,
): Promise<{ result: 'decided'; row: RegistrationRow } | { result: 'not_pending' | 'not_found' }> {
  const current = await client.query<{ status: Status }>(
    `SELECT status FROM eventhub.registration
      WHERE organization_id = $1 AND event_id = $2 AND personal_data_erased_at IS NULL AND id = $3 FOR UPDATE`,
    [access.organizationId, eventId, registrationId],
  );
  const previous = current.rows[0]?.status;
  if (!previous) return { result: 'not_found' };
  if (previous !== 'pending') return { result: 'not_pending' };
  const { rows } = await client.query<RegistrationRow>(
    `UPDATE eventhub.registration
        SET status = $4, decided_at = now(), decided_by = $5
      WHERE organization_id = $1 AND event_id = $2 AND id = $3
  RETURNING ${REGISTRATION_COLUMNS}`,
    [
      access.organizationId,
      eventId,
      registrationId,
      decision === 'approve' ? 'confirmed' : 'declined',
      access.userId,
    ],
  );
  const row = rows[0]!;
  const actor = { type: 'user' as const, id: access.userId };
  if (decision === 'approve') {
    const confirmed = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM eventhub.registration
        WHERE organization_id = $1 AND event_id = $2 AND status = 'confirmed'`,
      [access.organizationId, eventId],
    );
    const overCapacity = event.capacity !== null && confirmed.rows[0]!.n > event.capacity;
    await record(
      client,
      access.organizationId,
      actor,
      'registration.approved',
      row.id,
      correlationId,
      { eventId, overCapacity },
      {
        eventType: REGISTRATION_CONFIRMATION_REQUESTED,
        payload: { eventId, kind: 'approved' },
      },
    );
  } else {
    await record(
      client,
      access.organizationId,
      actor,
      'registration.declined',
      row.id,
      correlationId,
      { eventId },
      { eventType: REGISTRATION_DECLINED, payload: { eventId } },
    );
  }
  return { result: 'decided', row };
}

export const STAFF_NOTE_MAX = 500;
/** A staff note (ADR-0067): trimmed, line breaks allowed, no other control characters. Empty clears it. */
const staffNoteBody = z
  .object({
    note: z
      .string()
      // Browsers send a textarea's line breaks as CRLF: keep them as plain line breaks.
      .overwrite((v) => v.replace(/\r\n?/g, '\n'))
      .trim()
      .max(STAFF_NOTE_MAX, `A note can be up to ${STAFF_NOTE_MAX} characters.`)
      // eslint-disable-next-line no-control-regex
      .refine((v) => !/[\u0000-\u0009\u000b-\u001f\u007f]/.test(v), 'Use plain text.'),
  })
  .strict();

export const BULK_DECIDE_MAX = 100;
const bulkDecideBody = z
  .object({
    decision: z.enum(['approve', 'decline']),
    registrationIds: z
      .array(uuid)
      .min(1)
      .max(BULK_DECIDE_MAX)
      .refine((ids) => new Set(ids).size === ids.length, 'Each request can be listed once.'),
  })
  .strict();
const bulkDecideResultSchema = z
  .object({
    decision: z.enum(['approve', 'decline']),
    decided: z.number().int(),
    results: z.array(
      z
        .object({
          registrationId: uuid,
          result: z.enum(['decided', 'not_pending', 'not_found']),
        })
        .strict(),
    ),
  })
  .strict();

/**
 * Gives freed seats to the waitlist in joining order (ADR-0035), recording each promotion with an
 * audit entry and a confirmation email. Call it in the same transaction as whatever freed seats
 * (a cancellation, a larger capacity), with the tenant context set.
 */
export async function fillWaitlist(
  client: PoolClient,
  organizationId: string,
  eventId: string,
  correlationId: string,
): Promise<string[]> {
  const { rows } = await client.query<{ out_registration_id: string }>(
    'SELECT out_registration_id FROM eventhub.fill_waitlist($1, $2)',
    [organizationId, eventId],
  );
  for (const r of rows) {
    await record(
      client,
      organizationId,
      SYSTEM,
      'registration.promoted',
      r.out_registration_id,
      correlationId,
      { eventId, by: 'waitlist' },
      { eventType: REGISTRATION_CONFIRMATION_REQUESTED, payload: { eventId, kind: 'promoted' } },
    );
  }
  return rows.map((r) => r.out_registration_id);
}

export function registrationRoutes(pool: Pool): AnyRoute[] {
  return [
    definePublicRoute({
      method: 'POST',
      path: '/v1/public/sites/:handle/events/:eventSlug/registrations',
      operationId: 'registerForEvent',
      summary:
        'Register for a published event, join its waitlist when it is full and takes one (ADR-0035), or ask for a place when the organizer approves each one (ADR-0064). Answers the same whether or not the address was already registered or waiting (no enumeration); 409 when registration is not open or the event is full without a waitlist.',
      tags: ['public'],
      idempotent: false,
      idempotencyExempt:
        'Keyed by event and email: repeating it cannot create a second registration.',
      rateLimit: PUBLIC_REGISTER_LIMIT,
      schemas: {
        params: z.object({ handle, eventSlug: slugSchema }).strict(),
        body: registerBody,
        response: { status: 202, schema: acceptedSchema },
      },
      async handler({ params, body, correlationId }) {
        // A filled honeypot looks like success and does nothing.
        if (body.website) return { status: 202, body: ACCEPTED };
        const outcome = await withTransaction(pool, {}, async (client) => {
          // The event's current questions decide which answers are valid (ADR-0041).
          const q = await client.query<{ questions: unknown }>(
            'SELECT eventhub.public_registration_questions($1, $2) AS questions',
            [params.handle, params.eventSlug],
          );
          const { answers, issues } = checkAnswers(
            storedQuestions(q.rows[0]?.questions),
            body.answers ?? {},
          );
          if (issues.length > 0) {
            throw new AppError('validation_failed', 'Check your answers.', {
              details: { fields: issues },
            });
          }
          const { rows } = await client.query<{
            out_outcome: string;
            out_registration_id: string | null;
            out_organization_id: string | null;
            out_event_id: string | null;
          }>('SELECT * FROM eventhub.public_register_with_answers($1, $2, $3, $4, $5)', [
            params.handle,
            params.eventSlug,
            body.email,
            body.name,
            JSON.stringify(answers),
          ]);
          const r = rows[0]!;
          if (r.out_registration_id && r.out_organization_id) {
            await setTenantContext(client, r.out_organization_id);
            if (r.out_outcome === 'registered') {
              await record(
                client,
                r.out_organization_id,
                SYSTEM,
                'registration.created',
                r.out_registration_id,
                correlationId,
                { eventId: r.out_event_id, source: 'public_site' },
                {
                  eventType: REGISTRATION_CONFIRMATION_REQUESTED,
                  payload: { eventId: r.out_event_id, kind: 'new' },
                },
              );
            } else if (r.out_outcome === 'waitlisted') {
              await record(
                client,
                r.out_organization_id,
                SYSTEM,
                'registration.waitlisted',
                r.out_registration_id,
                correlationId,
                { eventId: r.out_event_id, source: 'public_site' },
                {
                  eventType: REGISTRATION_CONFIRMATION_REQUESTED,
                  payload: { eventId: r.out_event_id, kind: 'waitlisted' },
                },
              );
            } else if (r.out_outcome === 'requested') {
              await record(
                client,
                r.out_organization_id,
                SYSTEM,
                'registration.requested',
                r.out_registration_id,
                correlationId,
                { eventId: r.out_event_id, source: 'public_site' },
                {
                  eventType: REGISTRATION_CONFIRMATION_REQUESTED,
                  payload: { eventId: r.out_event_id, kind: 'requested' },
                },
              );
            } else if (r.out_outcome === 'already_registered') {
              // Re-send the confirmation (with a fresh cancel link) to the address itself.
              await enqueueEvent(
                client,
                createDomainEvent({
                  eventType: REGISTRATION_CONFIRMATION_REQUESTED,
                  schemaVersion: 1,
                  actor: SYSTEM,
                  organizationId: r.out_organization_id,
                  aggregateType: 'registration',
                  aggregateId: r.out_registration_id,
                  correlationId,
                  payload: {
                    registrationId: r.out_registration_id,
                    eventId: r.out_event_id,
                    kind: 'repeat',
                  },
                }),
              );
            }
          }
          return r.out_outcome;
        });
        switch (outcome) {
          case 'registered':
          case 'waitlisted':
          case 'requested':
          case 'already_registered':
          case 'already_registered_quiet':
            return { status: 202, body: ACCEPTED };
          case 'not_open_yet':
            throw new AppError('conflict', 'Registration has not opened yet.', {
              details: { reason: 'registration_not_open' },
            });
          case 'full':
            throw new AppError('conflict', 'This event is full.', {
              details: { reason: 'event_full' },
            });
          case 'closed':
            throw new AppError('conflict', 'Registration is closed.', {
              details: { reason: 'registration_closed' },
            });
          case 'cancelled':
            throw new AppError('conflict', 'This event is cancelled.', {
              details: { reason: 'event_cancelled' },
            });
          case 'tickets_only':
            // ADR-0082: once an event sells tickets, its free sign-up is closed.
            throw new AppError('conflict', 'This event takes tickets, not free registration.', {
              details: { reason: 'tickets_only' },
            });
          default:
            throw notFound('Page');
        }
      },
    }),

    definePublicRoute({
      method: 'POST',
      path: '/v1/public/registrations/cancel',
      operationId: 'cancelRegistrationByLink',
      summary:
        'Cancel a registration, leave the waitlist or withdraw a request, with the link from its email. Invalid, used and stale links all answer the same. A freed seat goes to the waitlist.',
      tags: ['public'],
      idempotent: false,
      idempotencyExempt: 'Single-use link: a repeat finds nothing to cancel.',
      rateLimit: PUBLIC_CANCEL_LIMIT,
      schemas: {
        body: z
          .object({ token: z.string().regex(TOKEN_RE, 'Malformed link.') })
          .strict()
          .meta({ id: 'CancelRegistrationRequest' }),
        response: {
          status: 200,
          schema: z
            .object({
              status: z.literal('cancelled'),
              eventName: z.string(),
              /** The link was for a place on the waitlist, not a seat. */
              wasWaitlisted: z.boolean(),
              /** The link was for a request still waiting for approval (ADR-0064). */
              wasPending: z.boolean(),
            })
            .meta({ id: 'RegistrationCancelled' }),
        },
      },
      async handler({ body, correlationId }) {
        const hash = createHash('sha256').update(body.token).digest();
        const result = await withTransaction(pool, {}, async (client) => {
          const { rows } = await client.query<{
            out_registration_id: string;
            out_organization_id: string;
            out_event_id: string;
            out_event_name: string;
            out_previous_status: 'confirmed' | 'waitlisted' | 'pending';
          }>('SELECT * FROM eventhub.public_leave_registration($1)', [hash]);
          const r = rows[0];
          if (!r) return null;
          await setTenantContext(client, r.out_organization_id);
          await record(
            client,
            r.out_organization_id,
            SYSTEM,
            'registration.cancelled',
            r.out_registration_id,
            correlationId,
            { eventId: r.out_event_id, by: 'attendee', from: r.out_previous_status },
            {
              eventType: REGISTRATION_CANCELLED,
              payload: { by: 'attendee', from: r.out_previous_status },
            },
          );
          if (r.out_previous_status === 'confirmed') {
            await fillWaitlist(client, r.out_organization_id, r.out_event_id, correlationId);
          }
          return {
            eventName: r.out_event_name,
            wasWaitlisted: r.out_previous_status === 'waitlisted',
            wasPending: r.out_previous_status === 'pending',
          };
        });
        if (result === null) {
          throw new AppError(
            'validation_failed',
            'This link is no longer valid. The registration may already be cancelled.',
            { details: { reason: 'invalid_or_used_link' } },
          );
        }
        return { status: 200, body: { status: 'cancelled', ...result } };
      },
    }),

    definePublicRoute({
      method: 'POST',
      path: '/v1/public/registrations/details',
      operationId: 'getRegistrationDetailsByLink',
      summary:
        "A person's own name and answers, with the link from their email (ADR-0065), so they can correct them. Invalid, used and closed links all answer the same. The email address is not returned.",
      tags: ['public'],
      idempotent: false,
      idempotencyExempt: 'Reads only: it is a POST so the token stays out of URLs and logs.',
      rateLimit: PUBLIC_CANCEL_LIMIT,
      schemas: {
        body: z.object({ token: linkToken }).strict().meta({ id: 'RegistrationLinkRequest' }),
        response: { status: 200, schema: ownDetailsSchema },
      },
      async handler({ body }) {
        const { rows } = await pool.query<{
          out_event_name: string;
          out_org_name: string;
          out_status: 'confirmed' | 'waitlisted' | 'pending';
          out_name: string;
          out_answers: Record<string, string | boolean>;
          out_questions: unknown;
        }>('SELECT * FROM eventhub.public_registration_details($1)', [hashToken(body.token)]);
        const r = rows[0];
        if (!r) throw closedLink();
        return {
          status: 200,
          body: {
            eventName: r.out_event_name,
            organizationName: r.out_org_name,
            status: r.out_status,
            name: r.out_name,
            answers: r.out_answers,
            questions: storedQuestions(r.out_questions),
          },
        };
      },
    }),

    definePublicRoute({
      method: 'POST',
      path: '/v1/public/registrations/details/update',
      operationId: 'updateRegistrationDetailsByLink',
      summary:
        "Correct your own name and answers with the link from your email (ADR-0065). Sent answers are checked against the event's current questions and replace the earlier ones; without answers, only the name changes. Until the event ends.",
      tags: ['public'],
      idempotent: false,
      idempotencyExempt: 'Sets the details to the values sent: repeating it changes nothing.',
      rateLimit: PUBLIC_CANCEL_LIMIT,
      schemas: {
        body: z
          .object({ token: linkToken, name: personName, answers: answersInput.optional() })
          .strict()
          .meta({ id: 'UpdateRegistrationDetailsRequest' }),
        response: {
          status: 200,
          schema: z
            .object({ status: z.literal('saved'), eventName: z.string(), changed: z.boolean() })
            .meta({ id: 'RegistrationDetailsSaved' }),
        },
      },
      async handler({ body, correlationId }) {
        const hash = hashToken(body.token);
        const result = await withTransaction(pool, {}, async (client) => {
          const current = await client.query<{
            out_questions: unknown;
            out_answers: Record<string, string | boolean>;
          }>('SELECT out_questions, out_answers FROM eventhub.public_registration_details($1)', [
            hash,
          ]);
          if (!current.rows[0]) return null;
          // No answers sent: keep the stored ones and change only the name. Sent answers replace
          // them, checked against the event's current questions (ADR-0041).
          let answers = current.rows[0].out_answers;
          if (body.answers !== undefined) {
            const checked = checkAnswers(
              storedQuestions(current.rows[0].out_questions),
              body.answers,
            );
            if (checked.issues.length > 0) {
              throw new AppError('validation_failed', 'Check your answers.', {
                details: { fields: checked.issues },
              });
            }
            answers = checked.answers;
          }
          const { rows } = await client.query<{
            out_registration_id: string;
            out_organization_id: string;
            out_event_id: string;
            out_event_name: string;
            out_name_changed: boolean;
            out_answers_changed: boolean;
          }>('SELECT * FROM eventhub.public_update_registration($1, $2, $3)', [
            hash,
            body.name,
            JSON.stringify(answers),
          ]);
          const r = rows[0];
          if (!r) return null;
          const changed = [
            ...(r.out_name_changed ? ['name'] : []),
            ...(r.out_answers_changed ? ['answers'] : []),
          ];
          if (changed.length > 0) {
            await setTenantContext(client, r.out_organization_id);
            // Which fields, never their values: attendee details stay out of audit records.
            await record(
              client,
              r.out_organization_id,
              SYSTEM,
              'registration.details_changed',
              r.out_registration_id,
              correlationId,
              { eventId: r.out_event_id, by: 'attendee', fields: changed },
            );
          }
          return { eventName: r.out_event_name, changed: changed.length > 0 };
        });
        if (result === null) throw closedLink();
        return { status: 200, body: { status: 'saved', ...result } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/organizations/:organizationId/events/:eventId/registrations/summary',
      operationId: 'getRegistrationSummary',
      summary: 'Counts, capacity and whether registration is open now. No personal data.',
      tags: ['registrations'],
      requires: 'event.read',
      idempotent: false,
      schemas: { params: eventParams, response: { status: 200, schema: summarySchema } },
      async handler({ principal, params }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'event.read',
          async (client, access) => {
            const { rows } = await client.query<{
              confirmed: number;
              cancelled: number;
              waitlisted: number;
              pending: number;
              checked_in: number;
              erased: number;
              capacity: number | null;
              waitlist: boolean;
              approval: boolean;
              state: 'open' | 'not_open_yet' | 'closed' | 'full' | 'cancelled';
              opens_at: Date | null;
              closes_at: Date;
            }>(
              `SELECT c.confirmed, c.cancelled, c.waitlisted, c.pending, c.checked_in, c.erased,
                      (e.settings->'registration'->>'capacity')::int AS capacity,
                      coalesce((e.settings->'registration'->>'waitlist')::boolean, false)
                        AS waitlist,
                      coalesce((e.settings->'registration'->>'approval')::boolean, false)
                        AS approval,
                      eventhub.registration_state(e, c.confirmed, now()) AS state,
                      (e.settings->'registration'->>'opensAt')::timestamptz AS opens_at,
                      coalesce((e.settings->'registration'->>'closesAt')::timestamptz, e.ends_at)
                        AS closes_at
                 FROM eventhub.event e
                 CROSS JOIN LATERAL (
                   SELECT count(*) FILTER (WHERE r.status = 'confirmed')::int AS confirmed,
                          count(*) FILTER (WHERE r.status = 'cancelled')::int AS cancelled,
                          count(*) FILTER (WHERE r.status = 'waitlisted'
                                             AND r.waitlist_closed_at IS NULL)::int AS waitlisted,
                          count(*) FILTER (WHERE r.status = 'pending')::int AS pending,
                          count(*) FILTER (WHERE r.status = 'confirmed'
                                             AND r.checked_in_at IS NOT NULL)::int AS checked_in,
                          count(*) FILTER (WHERE r.personal_data_erased_at IS NOT NULL)::int
                            AS erased
                     FROM eventhub.registration r WHERE r.event_id = e.id
                 ) c
                WHERE e.organization_id = $1 AND e.id = $2`,
              [access.organizationId, params.eventId],
            );
            const r = rows[0];
            if (!r) throw notFound('Event');
            return {
              status: 200,
              body: {
                confirmed: r.confirmed,
                cancelled: r.cancelled,
                waitlisted: r.waitlisted,
                pending: r.pending,
                checkedIn: r.checked_in,
                erased: r.erased,
                capacity: r.capacity,
                waitlist: r.waitlist,
                approval: r.approval,
                state: r.state,
                opensAt: r.opens_at?.toISOString() ?? null,
                closesAt: r.closes_at.toISOString(),
              },
            };
          },
        );
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/organizations/:organizationId/events/:eventId/registrations',
      operationId: 'listRegistrations',
      summary:
        'Attendees of an event, one page at a time (ADR-0080): newest first; the waitlist and requests awaiting approval in joining order. Pass nextCursor back as cursor, with the same status and q, for the next page; it is null on the last. q finds part of a name, email or staff note, ignoring case (ADR-0069). Personal data: registration.manage.',
      tags: ['registrations'],
      requires: 'registration.manage',
      idempotent: false,
      schemas: {
        params: eventParams,
        query: z
          .object({
            status: z.enum(STATUSES).optional(),
            q: searchText.optional(),
            limit: z.coerce.number().int().min(1).max(LIST_PAGE_MAX).default(LIST_PAGE_DEFAULT),
            cursor: z.string().regex(CURSOR_RE).optional(),
          })
          .strict(),
        response: {
          status: 200,
          schema: z
            .object({ data: z.array(registrationSchema), nextCursor: z.string().nullable() })
            .meta({ id: 'RegistrationList' }),
        },
      },
      async handler({ principal, params, query }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'registration.manage',
          async (client, access) => {
            const ev = await client.query(
              'SELECT 1 FROM eventhub.event WHERE organization_id = $1 AND id = $2',
              [access.organizationId, params.eventId],
            );
            if (ev.rowCount === 0) throw notFound('Event');
            const cursor = query.cursor ? decodeCursor(query.cursor) : null;
            // The waitlist and requests read in joining order (who is next), everything else
            // newest first. Keyset paging on (created_at, id) in that order; each order has its
            // index (migrations 0014, 0021, 0035). The fragments are constants, never input.
            const joiningOrder = query.status === 'waitlisted' || query.status === 'pending';
            const after = joiningOrder ? '>' : '<';
            const direction = joiningOrder ? 'ASC' : 'DESC';
            const { rows: found } = await client.query<RegistrationRow & { created_us: string }>(
              `SELECT ${REGISTRATION_COLUMNS},
                      (extract(epoch from created_at) * 1000000)::bigint::text AS created_us
                 FROM eventhub.registration
                WHERE organization_id = $1 AND event_id = $2 AND personal_data_erased_at IS NULL
                  AND ($3::text IS NULL OR status = $3)
                  AND ${SEARCH_CONDITION}
                  AND ($5::bigint IS NULL
                       OR (created_at, id) ${after}
                          (timestamptz 'epoch' + $5::bigint * interval '1 microsecond', $6::uuid))
                ORDER BY created_at ${direction}, id ${direction}
                LIMIT $7`,
              [
                access.organizationId,
                params.eventId,
                query.status ?? null,
                containsPattern(query.q),
                cursor?.createdUs ?? null,
                cursor?.id ?? null,
                query.limit + 1,
              ],
            );
            const rows = found.slice(0, query.limit);
            const last = rows.at(-1);
            const nextCursor =
              found.length > query.limit && last ? encodeCursor(last.created_us, last.id) : null;
            // Only this event's own addresses are looked up (ADR-0043).
            const undeliverable = new Set(
              rows.length === 0
                ? []
                : (
                    await client.query<{ address: string }>(
                      'SELECT eventhub.email_undeliverable($1) AS address',
                      [rows.map((r) => r.email)],
                    )
                  ).rows.map((r) => r.address),
            );
            return {
              status: 200,
              body: {
                data: rows.map((r) => ({
                  ...toDto(r),
                  emailUndeliverable: undeliverable.has(r.email.toLowerCase()),
                })),
                nextCursor,
              },
            };
          },
        );
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/organizations/:organizationId/events/:eventId/registrations/export',
      operationId: 'exportRegistrations',
      summary:
        'All registrations of an event for download (up to 10,000), oldest first. Personal data: registration.export_pii; every export is audited.',
      tags: ['registrations'],
      requires: 'registration.export_pii',
      idempotent: false,
      idempotencyExempt:
        'The response is personal data and must not be stored in the idempotency table; a retry is another audited export.',
      schemas: {
        params: eventParams,
        body: z
          .object({ status: z.enum(STATUSES).optional(), q: searchText.optional() })
          .strict()
          .meta({ id: 'RegistrationExportRequest' }),
        response: {
          status: 200,
          schema: z
            .object({
              eventName: z.string(),
              eventSlug: z.string(),
              timezone: z.string(),
              generatedAt: z.iso.datetime(),
              /** More registrations exist than one export holds. */
              truncated: z.boolean(),
              /** The event's current questions, for the answer columns (ADR-0041). */
              questions: z.array(questionSchema),
              data: z.array(registrationSchema),
            })
            .meta({ id: 'RegistrationExport' }),
        },
      },
      async handler({ principal, params, body, correlationId }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'registration.export_pii',
          async (client, access) => {
            const ev = await client.query<{
              name: string;
              slug: string;
              timezone: string;
              questions: unknown;
            }>(
              `SELECT name, slug, timezone, settings->'registration'->'questions' AS questions
                 FROM eventhub.event WHERE organization_id = $1 AND id = $2`,
              [access.organizationId, params.eventId],
            );
            const event = ev.rows[0];
            if (!event) throw notFound('Event');
            const { rows } = await client.query<RegistrationRow>(
              `SELECT ${REGISTRATION_COLUMNS}
                 FROM eventhub.registration
                WHERE organization_id = $1 AND event_id = $2 AND personal_data_erased_at IS NULL
                  AND ($3::text IS NULL OR status = $3)
                  AND ${SEARCH_CONDITION}
                ORDER BY created_at, id
                LIMIT ${EXPORT_LIMIT + 1}`,
              [access.organizationId, params.eventId, body.status ?? null, containsPattern(body.q)],
            );
            const truncated = rows.length > EXPORT_LIMIT;
            const data = rows.slice(0, EXPORT_LIMIT).map(toDto);
            // Who exported what, and how much: never the attendees themselves.
            await writeAudit(client, {
              organizationId: access.organizationId,
              actor: { type: 'user', id: principal.userId },
              action: 'registration.exported',
              targetType: 'event',
              targetId: params.eventId,
              correlationId,
              // Whether the list was narrowed by a search, never what was searched for (ADR-0069).
              metadata: {
                count: data.length,
                status: body.status ?? 'all',
                truncated,
                searched: body.q !== undefined,
              },
            });
            // ADR-0049: the other Owners and Admins are told, unless they turned it off.
            await enqueueDataDownload(client, {
              organizationId: access.organizationId,
              userId: principal.userId,
              correlationId,
              what: 'attendee_list',
              count: data.length,
              truncated,
              event: { id: params.eventId, name: event.name },
            });
            return {
              status: 200,
              body: {
                eventName: event.name,
                eventSlug: event.slug,
                timezone: event.timezone,
                generatedAt: new Date().toISOString(),
                truncated,
                questions: storedQuestions(event.questions),
                data,
              },
            };
          },
        );
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/organizations/:organizationId/events/:eventId/registrations/:registrationId/cancel',
      operationId: 'cancelRegistration',
      summary:
        'Cancel an attendee’s registration or remove someone from the waitlist. They are told by email; a freed seat goes to the waitlist.',
      tags: ['registrations'],
      requires: 'registration.manage',
      idempotent: true,
      schemas: {
        params: z.object({ organizationId: uuid, eventId: uuid, registrationId: uuid }).strict(),
        response: { status: 200, schema: registrationSchema },
      },
      async handler({ principal, params, correlationId, idempotencyKey, idempotencyScope }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'registration.manage',
          (client, access: OrganizationAccess) =>
            runIdempotentCommand(
              client,
              {
                actorId: principal.userId,
                scope: idempotencyScope,
                key: idempotencyKey!,
                body: {},
              },
              async () => {
                // Event first, then the entry: the lock order of every path that changes seats.
                await client.query(
                  'SELECT 1 FROM eventhub.event WHERE organization_id = $1 AND id = $2 FOR UPDATE',
                  [access.organizationId, params.eventId],
                );
                const current = await client.query<{ status: Status }>(
                  `SELECT status FROM eventhub.registration
                    WHERE organization_id = $1 AND event_id = $2 AND personal_data_erased_at IS NULL AND id = $3 FOR UPDATE`,
                  [access.organizationId, params.eventId, params.registrationId],
                );
                const previous = current.rows[0]?.status;
                if (!previous) throw notFound('Registration');
                if (previous === 'cancelled') {
                  throw new AppError('conflict', 'This registration is already cancelled.', {
                    details: { reason: 'already_cancelled' },
                  });
                }
                // A request is decided, not cancelled (ADR-0064).
                if (previous === 'pending') {
                  throw new AppError('conflict', 'Approve or decline this request instead.', {
                    details: { reason: 'registration_pending' },
                  });
                }
                if (previous === 'declined') {
                  throw new AppError('conflict', 'This request was declined.', {
                    details: { reason: 'registration_declined' },
                  });
                }
                const { rows } = await client.query<RegistrationRow>(
                  `UPDATE eventhub.registration
                      SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'organizer'
                    WHERE organization_id = $1 AND event_id = $2 AND id = $3
                RETURNING ${REGISTRATION_COLUMNS}`,
                  [access.organizationId, params.eventId, params.registrationId],
                );
                const row = rows[0]!;
                await record(
                  client,
                  access.organizationId,
                  { type: 'user', id: access.userId },
                  'registration.cancelled',
                  row.id,
                  correlationId,
                  { eventId: params.eventId, by: 'organizer', from: previous },
                  {
                    eventType: REGISTRATION_CANCELLED,
                    payload: { by: 'organizer', from: previous },
                  },
                );
                if (previous === 'confirmed') {
                  await fillWaitlist(client, access.organizationId, params.eventId, correlationId);
                }
                return { status: 200, body: toDto(row) };
              },
            ),
        );
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/organizations/:organizationId/events/:eventId/registrations/:registrationId/promote',
      operationId: 'promoteRegistration',
      summary:
        'Give a seat to someone on the waitlist, out of turn and even beyond capacity (ADR-0035). They are emailed their confirmation.',
      tags: ['registrations'],
      requires: 'registration.manage',
      idempotent: true,
      schemas: {
        params: z.object({ organizationId: uuid, eventId: uuid, registrationId: uuid }).strict(),
        response: { status: 200, schema: registrationSchema },
      },
      async handler({ principal, params, correlationId, idempotencyKey, idempotencyScope }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'registration.manage',
          (client, access: OrganizationAccess) =>
            runIdempotentCommand(
              client,
              {
                actorId: principal.userId,
                scope: idempotencyScope,
                key: idempotencyKey!,
                body: {},
              },
              async () => {
                // The event lock orders this with sign-ups and automatic promotions.
                const ev = await client.query<{ capacity: number | null }>(
                  `SELECT (settings->'registration'->>'capacity')::int AS capacity
                     FROM eventhub.event WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
                  [access.organizationId, params.eventId],
                );
                const event = ev.rows[0];
                if (!event) throw notFound('Registration');
                const { rows } = await client.query<RegistrationRow>(
                  `UPDATE eventhub.registration
                      SET status = 'confirmed', promoted_at = now(), promoted_by = 'organizer'
                    WHERE organization_id = $1 AND event_id = $2 AND id = $3
                      AND status = 'waitlisted' AND personal_data_erased_at IS NULL
                RETURNING ${REGISTRATION_COLUMNS}`,
                  [access.organizationId, params.eventId, params.registrationId],
                );
                const row = rows[0];
                if (!row) {
                  const exists = await client.query(
                    `SELECT 1 FROM eventhub.registration
                      WHERE organization_id = $1 AND event_id = $2 AND personal_data_erased_at IS NULL AND id = $3`,
                    [access.organizationId, params.eventId, params.registrationId],
                  );
                  if (exists.rowCount === 0) throw notFound('Registration');
                  throw new AppError('conflict', 'This person is not on the waitlist.', {
                    details: { reason: 'not_waitlisted' },
                  });
                }
                const confirmed = await client.query<{ n: number }>(
                  `SELECT count(*)::int AS n FROM eventhub.registration
                    WHERE organization_id = $1 AND event_id = $2 AND status = 'confirmed'`,
                  [access.organizationId, params.eventId],
                );
                const overCapacity =
                  event.capacity !== null && confirmed.rows[0]!.n > event.capacity;
                await record(
                  client,
                  access.organizationId,
                  { type: 'user', id: access.userId },
                  'registration.promoted',
                  row.id,
                  correlationId,
                  { eventId: params.eventId, by: 'organizer', overCapacity },
                  {
                    eventType: REGISTRATION_CONFIRMATION_REQUESTED,
                    payload: { eventId: params.eventId, kind: 'promoted' },
                  },
                );
                return { status: 200, body: toDto(row) };
              },
            ),
        );
      },
    }),

    ...(['approve', 'decline'] as const).map((action) =>
      defineRoute({
        method: 'POST',
        path: `/v1/organizations/:organizationId/events/:eventId/registrations/:registrationId/${action}`,
        operationId: action === 'approve' ? 'approveRegistration' : 'declineRegistration',
        summary:
          action === 'approve'
            ? 'Approve a request (ADR-0064): it becomes a registration and the person is emailed their confirmation and ticket. Allowed beyond capacity, as a choice the organizer makes.'
            : 'Decline a request (ADR-0064). The person is told by email; the same address cannot ask again for this event.',
        tags: ['registrations'],
        requires: 'registration.manage',
        idempotent: true,
        schemas: {
          params: z.object({ organizationId: uuid, eventId: uuid, registrationId: uuid }).strict(),
          response: { status: 200, schema: registrationSchema },
        },
        async handler({ principal, params, correlationId, idempotencyKey, idempotencyScope }) {
          return withOrganization(
            pool,
            principal,
            params.organizationId,
            'registration.manage',
            (client, access: OrganizationAccess) =>
              runIdempotentCommand(
                client,
                {
                  actorId: principal.userId,
                  scope: idempotencyScope,
                  key: idempotencyKey!,
                  body: {},
                },
                async () => {
                  const event = await lockEventForDecision(
                    client,
                    access.organizationId,
                    params.eventId,
                  );
                  if (!event) throw notFound('Registration');
                  const outcome = await decideRequest(
                    client,
                    access,
                    params.eventId,
                    event,
                    params.registrationId,
                    action,
                    correlationId,
                  );
                  if (outcome.result !== 'decided') {
                    if (outcome.result === 'not_found') throw notFound('Registration');
                    throw new AppError('conflict', 'This request has already been dealt with.', {
                      details: { reason: 'not_pending' },
                    });
                  }
                  return { status: 200, body: toDto(outcome.row) };
                },
              ),
          );
        },
      }),
    ),

    defineRoute({
      method: 'POST',
      path: '/v1/organizations/:organizationId/events/:eventId/registrations/decide',
      operationId: 'decideRegistrations',
      summary:
        'Approve or decline up to 100 requests at once (ADR-0066). Each is handled as the single approve or decline would be, with its own audit entry and email; requests already dealt with or not found are reported, not failed. Refused as a whole for a cancelled event.',
      tags: ['registrations'],
      requires: 'registration.manage',
      idempotent: true,
      schemas: {
        params: eventParams,
        body: bulkDecideBody,
        response: { status: 200, schema: bulkDecideResultSchema },
      },
      async handler({ principal, params, body, correlationId, idempotencyKey, idempotencyScope }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'registration.manage',
          (client, access: OrganizationAccess) =>
            runIdempotentCommand(
              client,
              { actorId: principal.userId, scope: idempotencyScope, key: idempotencyKey!, body },
              async () => {
                const event = await lockEventForDecision(
                  client,
                  access.organizationId,
                  params.eventId,
                );
                if (!event) throw notFound('Event');
                const results: { registrationId: string; result: DecideResult }[] = [];
                // Ids are unique (schema), handled in the order given, so seats count up in that order.
                for (const registrationId of body.registrationIds) {
                  const outcome = await decideRequest(
                    client,
                    access,
                    params.eventId,
                    event,
                    registrationId,
                    body.decision,
                    correlationId,
                  );
                  results.push({ registrationId, result: outcome.result });
                }
                return {
                  status: 200,
                  body: {
                    decision: body.decision,
                    decided: results.filter((r) => r.result === 'decided').length,
                    results,
                  },
                };
              },
            ),
        );
      },
    }),

    defineRoute({
      method: 'PATCH',
      path: '/v1/organizations/:organizationId/events/:eventId/registrations/:registrationId/note',
      operationId: 'setRegistrationNote',
      summary:
        "Set or clear staff's private note on a registration (ADR-0067). Up to 500 characters; an empty note clears it. Never shown to the person. registration.manage.",
      tags: ['registrations'],
      requires: 'registration.manage',
      idempotent: true,
      schemas: {
        params: z.object({ organizationId: uuid, eventId: uuid, registrationId: uuid }).strict(),
        body: staffNoteBody,
        response: { status: 200, schema: registrationSchema },
      },
      async handler({ principal, params, body, correlationId, idempotencyKey, idempotencyScope }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'registration.manage',
          (client, access: OrganizationAccess) =>
            runIdempotentCommand(
              client,
              { actorId: principal.userId, scope: idempotencyScope, key: idempotencyKey!, body },
              async () => {
                const note = body.note === '' ? null : body.note;
                const current = await client.query<RegistrationRow>(
                  `SELECT ${REGISTRATION_COLUMNS} FROM eventhub.registration
                    WHERE organization_id = $1 AND event_id = $2 AND personal_data_erased_at IS NULL AND id = $3 FOR UPDATE`,
                  [access.organizationId, params.eventId, params.registrationId],
                );
                const before = current.rows[0];
                if (!before) throw notFound('Registration');
                // The same note again changes nothing and records nothing.
                if (before.staff_note === note) return { status: 200, body: toDto(before) };
                const { rows } = await client.query<RegistrationRow>(
                  `UPDATE eventhub.registration
                      SET staff_note = $4, staff_note_updated_at = now(), staff_note_updated_by = $5
                    WHERE organization_id = $1 AND event_id = $2 AND id = $3
                RETURNING ${REGISTRATION_COLUMNS}`,
                  [
                    access.organizationId,
                    params.eventId,
                    params.registrationId,
                    note,
                    access.userId,
                  ],
                );
                // The audit records that the note changed, never what it says.
                await record(
                  client,
                  access.organizationId,
                  { type: 'user', id: access.userId },
                  'registration.note_changed',
                  params.registrationId,
                  correlationId,
                  { eventId: params.eventId, cleared: note === null },
                );
                return { status: 200, body: toDto(rows[0]!) };
              },
            ),
        );
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/organizations/:organizationId/events/:eventId/check-in',
      operationId: 'searchCheckIn',
      summary:
        'Door list: confirmed attendees matching a name or email (up to 25), or the one registration a scanned ticket names (any status), with check-in counts. attendee.checkin.',
      tags: ['registrations'],
      requires: 'attendee.checkin',
      idempotent: false,
      schemas: {
        params: eventParams,
        query: z
          .object({
            q: z
              .string()
              .trim()
              .max(120)
              // eslint-disable-next-line no-control-regex
              .regex(/^[^\u0000-\u001f\u007f]*$/)
              .optional(),
            /**
             * A scanned ticket: the ID in its QR code, either a registration (ADR-0029) or a paid
             * admission ticket (ADR-0082).
             */
            ticket: uuid.optional(),
          })
          .strict()
          .refine((v) => !(v.q && v.ticket), { message: 'Search by name or by ticket, not both.' }),
        response: {
          status: 200,
          schema: z
            .object({
              /** People expected at the door: each paid ticket counts as one (ADR-0082). */
              confirmed: z.number().int(),
              checkedIn: z.number().int(),
              data: z.array(registrationSchema),
              /** The paid ticket a scan named (ADR-0082), when it named one. */
              ticket: doorTicketSchema.optional(),
            })
            .meta({ id: 'CheckInList' }),
        },
      },
      async handler({ principal, params, query }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'attendee.checkin',
          async (client, access) => {
            const c = await doorCounts(client, access.organizationId, params.eventId);
            if (!c) throw notFound('Event');
            if (query.ticket) {
              // Any status, so the door can say "cancelled"; only this organization's event.
              const t = await client.query<RegistrationRow>(
                `SELECT ${REGISTRATION_COLUMNS} FROM eventhub.registration
                  WHERE organization_id = $1 AND event_id = $2 AND personal_data_erased_at IS NULL AND id = $3`,
                [access.organizationId, params.eventId, query.ticket],
              );
              if (t.rows.length > 0) {
                return {
                  status: 200,
                  body: {
                    confirmed: c.confirmed,
                    checkedIn: c.checked_in,
                    data: t.rows.map(toDoorDto),
                  },
                };
              }
              // Not a registration: a paid admission ticket (ADR-0082) names its holder.
              const a = await client.query<
                RegistrationRow & {
                  ticket_id: string;
                  ticket_number: number;
                  ticket_of: number;
                  ticket_checked_in_at: Date | null;
                  ticket_refunded: boolean;
                }
              >(
                `SELECT ${prefixed('r')}, t.id AS ticket_id, t.number AS ticket_number,
                        o.ticket_count AS ticket_of, t.checked_in_at AS ticket_checked_in_at,
                        t.voided_at IS NOT NULL AS ticket_refunded
                   FROM eventhub.admission_ticket t
                   JOIN eventhub.registration r ON r.id = t.registration_id
                   JOIN eventhub.ticket_order o ON o.id = t.order_id
                  WHERE t.organization_id = $1 AND t.event_id = $2 AND t.id = $3
                    AND r.personal_data_erased_at IS NULL`,
                [access.organizationId, params.eventId, query.ticket],
              );
              const row = a.rows[0];
              return {
                status: 200,
                body: {
                  confirmed: c.confirmed,
                  checkedIn: c.checked_in,
                  data: row ? [toDoorDto(row)] : [],
                  ...(row
                    ? {
                        ticket: {
                          id: row.ticket_id,
                          number: row.ticket_number,
                          of: row.ticket_of,
                          checkedInAt: row.ticket_checked_in_at?.toISOString() ?? null,
                          refunded: row.ticket_refunded,
                        },
                      }
                    : {}),
                },
              };
            }
            const q = query.q ?? '';
            const { rows } = await client.query<RegistrationRow>(
              `SELECT ${REGISTRATION_COLUMNS}
                 FROM eventhub.registration
                WHERE organization_id = $1 AND event_id = $2 AND personal_data_erased_at IS NULL AND status = 'confirmed'
                  AND ($3 = '' OR lower(name) LIKE '%' || $4 || '%' OR email LIKE $4 || '%')
                ORDER BY lower(name), id
                LIMIT 25`,
              [access.organizationId, params.eventId, q, likeEscape(q.toLowerCase())],
            );
            return {
              status: 200,
              body: {
                confirmed: c.confirmed,
                checkedIn: c.checked_in,
                data: rows.map(toDoorDto),
              },
            };
          },
        );
      },
    }),

    ...(['check-in', 'undo-check-in'] as const).map((action) =>
      defineRoute({
        method: 'POST',
        path: `/v1/organizations/:organizationId/events/:eventId/registrations/:registrationId/${action}`,
        operationId: action === 'check-in' ? 'checkInRegistration' : 'undoCheckInRegistration',
        summary:
          action === 'check-in'
            ? 'Check a confirmed attendee in at the door. A second check-in is refused (409).'
            : 'Undo a check-in made by mistake.',
        tags: ['registrations'],
        requires: 'attendee.checkin',
        idempotent: true,
        schemas: {
          params: z.object({ organizationId: uuid, eventId: uuid, registrationId: uuid }).strict(),
          response: { status: 200, schema: checkInResultSchema },
        },
        async handler({ principal, params, correlationId, idempotencyKey, idempotencyScope }) {
          return withOrganization(
            pool,
            principal,
            params.organizationId,
            'attendee.checkin',
            (client, access: OrganizationAccess) =>
              runIdempotentCommand(
                client,
                {
                  actorId: principal.userId,
                  scope: idempotencyScope,
                  key: idempotencyKey!,
                  body: {},
                },
                async () => {
                  // Row lock: two doors scanning the same person at once check them in once.
                  const current = await client.query<{
                    status: Status;
                    checked_in_at: Date | null;
                    tickets: { total: number } | null;
                  }>(
                    `SELECT status, checked_in_at, eventhub.registration_ticket_counts(id) AS tickets FROM eventhub.registration
                      WHERE organization_id = $1 AND event_id = $2 AND personal_data_erased_at IS NULL AND id = $3 FOR UPDATE`,
                    [access.organizationId, params.eventId, params.registrationId],
                  );
                  const reg = current.rows[0];
                  if (!reg) throw notFound('Registration');
                  if (action === 'check-in') refuseUnadmittable(reg.status);
                  if (reg.tickets?.total === 0) {
                    throw new AppError(
                      'conflict',
                      'This person has no ticket left: theirs were refunded or given to guests.',
                      { details: { reason: 'no_ticket' } },
                    );
                  }
                  // A ticket holder (ADR-0082) is checked in one ticket at a time: the next
                  // unused one, or undo the last one used.
                  const ticket = await client.query<{ id: string }>(
                    action === 'check-in'
                      ? `SELECT id FROM eventhub.admission_ticket
                          WHERE organization_id = $1 AND registration_id = $2 AND voided_at IS NULL
                          ORDER BY (checked_in_at IS NULL) DESC, number
                          LIMIT 1`
                      : `SELECT id FROM eventhub.admission_ticket
                          WHERE organization_id = $1 AND registration_id = $2 AND voided_at IS NULL
                          ORDER BY checked_in_at DESC NULLS LAST, number DESC
                          LIMIT 1`,
                    [access.organizationId, params.registrationId],
                  );
                  if (ticket.rows[0]) {
                    return {
                      status: 200,
                      body: await setTicketCheckIn(
                        client,
                        access,
                        params.eventId,
                        ticket.rows[0].id,
                        action,
                        correlationId,
                      ),
                    };
                  }
                  if (action === 'check-in') {
                    if (reg.checked_in_at) {
                      throw new AppError('conflict', 'This attendee is already checked in.', {
                        details: { reason: 'already_checked_in' },
                      });
                    }
                  } else if (!reg.checked_in_at) {
                    throw new AppError('conflict', 'This attendee is not checked in.', {
                      details: { reason: 'not_checked_in' },
                    });
                  }
                  const { rows } = await client.query<RegistrationRow>(
                    action === 'check-in'
                      ? `UPDATE eventhub.registration SET checked_in_at = now(), checked_in_by = $4
                          WHERE organization_id = $1 AND event_id = $2 AND id = $3
                        RETURNING ${REGISTRATION_COLUMNS}`
                      : `UPDATE eventhub.registration SET checked_in_at = NULL, checked_in_by = NULL
                          WHERE organization_id = $1 AND event_id = $2 AND id = $3 AND $4::uuid IS NOT NULL
                        RETURNING ${REGISTRATION_COLUMNS}`,
                    [access.organizationId, params.eventId, params.registrationId, access.userId],
                  );
                  const row = rows[0]!;
                  await record(
                    client,
                    access.organizationId,
                    { type: 'user', id: access.userId },
                    action === 'check-in'
                      ? 'registration.checked_in'
                      : 'registration.check_in_undone',
                    row.id,
                    correlationId,
                    { eventId: params.eventId },
                  );
                  return {
                    status: 200,
                    body: {
                      id: row.id,
                      status: row.status,
                      checkedInAt: row.checked_in_at?.toISOString() ?? null,
                      tickets: null,
                      ticket: null,
                    },
                  };
                },
              ),
          );
        },
      }),
    ),

    // ADR-0082: a scanned paid ticket admits one person.
    ...(['check-in', 'undo-check-in'] as const).map((action) =>
      defineRoute({
        method: 'POST',
        path: `/v1/organizations/:organizationId/events/:eventId/tickets/:ticketId/${action}`,
        operationId: action === 'check-in' ? 'checkInTicket' : 'undoCheckInTicket',
        summary:
          action === 'check-in'
            ? 'Admit one person with a paid ticket. A second use of the same ticket is refused (409).'
            : 'Undo a ticket check-in made by mistake.',
        tags: ['registrations'],
        requires: 'attendee.checkin',
        idempotent: true,
        schemas: {
          params: z.object({ organizationId: uuid, eventId: uuid, ticketId: uuid }).strict(),
          response: { status: 200, schema: checkInResultSchema },
        },
        async handler({ principal, params, correlationId, idempotencyKey, idempotencyScope }) {
          return withOrganization(
            pool,
            principal,
            params.organizationId,
            'attendee.checkin',
            (client, access: OrganizationAccess) =>
              runIdempotentCommand(
                client,
                {
                  actorId: principal.userId,
                  scope: idempotencyScope,
                  key: idempotencyKey!,
                  body: {},
                },
                async () => ({
                  status: 200,
                  body: await setTicketCheckIn(
                    client,
                    access,
                    params.eventId,
                    params.ticketId,
                    action,
                    correlationId,
                  ),
                }),
              ),
          );
        },
      }),
    ),
  ];
}
