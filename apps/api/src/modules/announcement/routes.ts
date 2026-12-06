import { z } from 'zod';
import { AppError, notFound, richTextToPlain, type RichText } from '@eventhub/kernel';
import { type Pool } from '@eventhub/db';
import { runIdempotentCommand } from '../../http/idempotent-command.ts';
import { defineRoute, type AnyRoute } from '../../http/route.ts';
import { uuid } from '../../http/schemas.ts';
import { withOrganization } from '../tenancy/access.ts';
import { audienceStatuses, createAnnouncement } from './send.ts';
import { richTextSchema } from '../page/sections.ts';

/**
 * Event announcements (ADR-0037): one plain-text email from the organizer to the people
 * registered for an event, and optionally its waitlist. Recipients are captured when it is sent;
 * the worker emails them. No attendee details enter audit or outbox records.
 */
export { ANNOUNCEMENT_REQUESTED } from './send.ts';
/** Announcements per event in any 24 hours. */
export const ANNOUNCEMENT_DAILY_LIMIT = 3;
/** Recipients of one announcement; larger events need batched sending first. */
export const ANNOUNCEMENT_MAX_RECIPIENTS = 5_000;

// Control characters other than line breaks and tabs are refused in the message.
// eslint-disable-next-line no-control-regex
const BODY_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const ANY_CONTROL = /[\u0000-\u001f\u007f]/;

/** requests: only people waiting for an approval decision (ADR-0068). */
const AUDIENCES = ['registered', 'registered_and_waitlist', 'requests'] as const;

const sendBody = z
  .object({
    subject: z
      .string()
      .trim()
      .min(1, 'Enter a subject.')
      .max(150)
      .refine((s) => !ANY_CONTROL.test(s), 'Use one line of plain text.'),
    /** The message as plain text. Send this or `content`, not both. */
    body: z
      .string()
      .trim()
      .min(1, 'Write a message.')
      .max(5000)
      .refine((s) => !BODY_CONTROL.test(s), 'Use plain text.')
      .optional(),
    /**
     * The message as rich text (ADR-0077): structured blocks, never HTML. Its plain-text version
     * becomes `body` and must fit in 5,000 characters; the email's HTML is rendered from it.
     */
    content: richTextSchema.optional(),
    audience: z.enum(AUDIENCES),
  })
  .strict()
  .superRefine((b, ctx) => {
    if ((b.body === undefined) === (b.content === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: b.content === undefined ? ['body'] : ['content'],
        message:
          b.content === undefined
            ? 'Write a message.'
            : 'Send the message as text or as rich text, not both.',
      });
      return;
    }
    if (b.content) {
      const plain = richTextToPlain(b.content);
      if (plain.trim().length === 0) {
        ctx.addIssue({ code: 'custom', path: ['content'], message: 'Write a message.' });
      } else if (plain.length > 5000) {
        ctx.addIssue({
          code: 'custom',
          path: ['content'],
          message: 'Keep the message under 5,000 characters.',
        });
      }
    }
  })
  .meta({ id: 'SendAnnouncementRequest' });

const announcementSchema = z
  .object({
    id: uuid,
    subject: z.string(),
    /** The plain-text message (also the rich-text message's plain version). */
    body: z.string(),
    /** The rich-text message (ADR-0077), or null when it was sent as plain text. */
    content: richTextSchema.nullable(),
    audience: z.enum(AUDIENCES),
    createdAt: z.iso.datetime(),
    /** Who sent it, while they are still known to the organization. */
    sentBy: z.string().nullable(),
    recipients: z.number().int(),
    /** Emailed so far. */
    delivered: z.number().int(),
    /** Cancelled before the email went out, so not emailed. */
    skipped: z.number().int(),
  })
  .meta({ id: 'Announcement' });

const eventParams = z.object({ organizationId: uuid, eventId: uuid }).strict();

interface AnnouncementRow {
  id: string;
  subject: string;
  body: string;
  content: RichText | null;
  audience: (typeof AUDIENCES)[number];
  created_at: Date;
  sent_by: string | null;
  recipients: number;
  delivered: number;
  skipped: number;
}

const toDto = (r: AnnouncementRow) => ({
  id: r.id,
  subject: r.subject,
  body: r.body,
  content: r.content,
  audience: r.audience,
  createdAt: r.created_at.toISOString(),
  sentBy: r.sent_by,
  recipients: r.recipients,
  delivered: r.delivered,
  skipped: r.skipped,
});

const SELECT_ANNOUNCEMENTS = `
  SELECT a.id, a.subject, a.body, a.content, a.audience, a.created_at,
         (SELECT m.out_email FROM eventhub.organization_members($1) m
           WHERE m.out_user_id = a.created_by) AS sent_by,
         count(ar.registration_id)::int AS recipients,
         count(ar.delivered_at)::int AS delivered,
         count(ar.skipped_at)::int AS skipped
    FROM eventhub.announcement a
    LEFT JOIN eventhub.announcement_recipient ar
      ON ar.announcement_id = a.id AND ar.organization_id = a.organization_id
   WHERE a.organization_id = $1 AND a.event_id = $2`;

export function announcementRoutes(pool: Pool): AnyRoute[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/organizations/:organizationId/events/:eventId/announcements',
      operationId: 'sendAnnouncement',
      summary: `Email everyone registered for an event (optionally the waitlist too), or only the requests waiting for approval (ADR-0068). Plain text; at most ${ANNOUNCEMENT_DAILY_LIMIT} per event per 24 hours. communication.send.`,
      tags: ['announcements'],
      requires: 'communication.send',
      idempotent: true,
      schemas: {
        params: eventParams,
        body: sendBody,
        response: { status: 201, schema: announcementSchema },
      },
      async handler({ principal, params, body, correlationId, idempotencyKey, idempotencyScope }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'communication.send',
          (client, access) =>
            runIdempotentCommand(
              client,
              { actorId: principal.userId, scope: idempotencyScope, key: idempotencyKey!, body },
              async () => {
                // The event lock serialises sends, so the daily limit cannot be raced.
                const ev = await client.query<{ lifecycle: string }>(
                  `SELECT lifecycle FROM eventhub.event
                    WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
                  [access.organizationId, params.eventId],
                );
                const event = ev.rows[0];
                if (!event) throw notFound('Event');
                if (event.lifecycle === 'archived') {
                  throw new AppError('conflict', 'Archived events are read-only.', {
                    details: { reason: 'event_archived' },
                  });
                }
                const recent = await client.query<{ n: number }>(
                  `SELECT count(*)::int AS n FROM eventhub.announcement
                    WHERE organization_id = $1 AND event_id = $2
                      AND created_at > now() - interval '24 hours'`,
                  [access.organizationId, params.eventId],
                );
                if (recent.rows[0]!.n >= ANNOUNCEMENT_DAILY_LIMIT) {
                  throw new AppError(
                    'conflict',
                    `An event can send at most ${ANNOUNCEMENT_DAILY_LIMIT} announcements in 24 hours.`,
                    { details: { reason: 'announcement_limit' } },
                  );
                }
                const statuses = audienceStatuses(body.audience);
                const count = await client.query<{ n: number }>(
                  `SELECT count(*)::int AS n FROM eventhub.registration
                    WHERE organization_id = $1 AND event_id = $2 AND status = ANY($3)
                      AND personal_data_erased_at IS NULL`,
                  [access.organizationId, params.eventId, statuses],
                );
                const n = count.rows[0]!.n;
                if (n === 0) {
                  throw new AppError(
                    'conflict',
                    body.audience === 'requests'
                      ? 'Nobody is waiting for approval.'
                      : 'Nobody is registered yet.',
                    {
                      details: { reason: 'no_recipients' },
                    },
                  );
                }
                if (n > ANNOUNCEMENT_MAX_RECIPIENTS) {
                  throw new AppError(
                    'conflict',
                    `Announcements can reach at most ${ANNOUNCEMENT_MAX_RECIPIENTS.toLocaleString('en')} people for now.`,
                    { details: { reason: 'too_many_recipients' } },
                  );
                }
                const { id } = await createAnnouncement(client, {
                  organizationId: access.organizationId,
                  eventId: params.eventId,
                  userId: principal.userId,
                  correlationId,
                  subject: body.subject,
                  // ADR-0077: rich text is stored as blocks, with its plain version as `body`.
                  body: body.content ? richTextToPlain(body.content) : body.body!,
                  content: body.content ?? null,
                  audience: body.audience,
                });
                const { rows } = await client.query<AnnouncementRow>(
                  `${SELECT_ANNOUNCEMENTS} AND a.id = $3 GROUP BY a.id`,
                  [access.organizationId, params.eventId, id],
                );
                return { status: 201, body: toDto(rows[0]!) };
              },
            ),
        );
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/organizations/:organizationId/events/:eventId/announcements',
      operationId: 'listAnnouncements',
      summary: 'Announcements sent for an event, newest first (up to 50), with delivery counts.',
      tags: ['announcements'],
      requires: 'communication.send',
      idempotent: false,
      schemas: {
        params: eventParams,
        response: {
          status: 200,
          schema: z.object({ data: z.array(announcementSchema) }).meta({ id: 'AnnouncementList' }),
        },
      },
      async handler({ principal, params }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'communication.send',
          async (client, access) => {
            const ev = await client.query(
              'SELECT 1 FROM eventhub.event WHERE organization_id = $1 AND id = $2',
              [access.organizationId, params.eventId],
            );
            if (ev.rowCount === 0) throw notFound('Event');
            const { rows } = await client.query<AnnouncementRow>(
              `${SELECT_ANNOUNCEMENTS} GROUP BY a.id ORDER BY a.created_at DESC, a.id DESC LIMIT 50`,
              [access.organizationId, params.eventId],
            );
            return { status: 200, body: { data: rows.map(toDto) } };
          },
        );
      },
    }),
  ];
}
