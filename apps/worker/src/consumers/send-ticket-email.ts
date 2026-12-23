import { z } from 'zod';
import type { EmailSender } from '@eventhub/kernel';
import type { EventConsumer } from './consumer.ts';

/** Outbox: a paid order's tickets were issued (ADR-0082). Same name as the API's constant. */
export const TICKETS_ISSUED = 'ticket_order.tickets_issued';

const payloadSchema = z.object({ orderId: z.uuid(), registrationId: z.uuid() });

export interface TicketEmailOptions {
  /** {handle} template of public sites (ADR-0021), or null: no ticket links. */
  publicSiteUrl: string | null;
}

interface TicketRow {
  out_email: string;
  out_name: string;
  out_event_name: string;
  out_starts_at: Date;
  out_timezone: string;
  out_handle: string | null;
  out_event_slug: string;
  out_registration_status: string;
  out_ticket_id: string;
  out_number: number;
  out_ticket_type: string;
  out_total: number;
}

/** "1 Mar 2027, 09:00 GMT+7" in the event's time zone. */
export function when(startsAt: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset',
  }).format(startsAt);
}

/**
 * The buyer's tickets (ADR-0082): one link per ticket, each opening a page that draws that
 * ticket's QR code (ADR-0029), so the buyer can forward a ticket to each person they bought for.
 * The email holds no secret beyond the ticket IDs themselves, so a retry sends the same email.
 * Not sent if the buyer's registration was cancelled or erased before the worker ran.
 */
export function sendTicketsIssuedConsumer(
  sender: EmailSender,
  options: TicketEmailOptions,
): EventConsumer {
  return {
    name: 'ticket_order.send_tickets_email',
    eventTypes: [TICKETS_ISSUED],
    async handle(event, client) {
      const payload = payloadSchema.parse(event.payload);
      if (!event.organizationId) return;
      const { rows } = await client.query<TicketRow>(
        'SELECT * FROM eventhub.order_ticket_details($1, $2)',
        [payload.orderId, event.organizationId],
      );
      const first = rows[0];
      if (!first || first.out_registration_status !== 'confirmed') return;
      const site =
        options.publicSiteUrl && first.out_handle
          ? options.publicSiteUrl.replace('{handle}', first.out_handle)
          : null;
      const reference = await client.query<{ reference: string | null }>(
        'SELECT eventhub.order_reference($1, $2) AS reference',
        [payload.orderId, event.organizationId],
      );
      const orderPage =
        site && reference.rows[0]?.reference
          ? `${site}/orders/${reference.rows[0].reference}`
          : null;
      const count = rows.length;
      const lines = rows.map((t) => {
        const label = `Ticket ${t.out_number} of ${t.out_total} (${t.out_ticket_type})`;
        return site
          ? `${label}: ${site}/${t.out_event_slug}/ticket#id=${t.out_ticket_id}`
          : `${label}: ticket code ${t.out_ticket_id}`;
      });
      await sender.send({
        messageId: event.eventId,
        to: first.out_email,
        template: 'tickets_issued',
        subject:
          count === 1
            ? `Your ticket: ${first.out_event_name}`
            : `Your ${count} tickets: ${first.out_event_name}`,
        text: [
          `Hello ${first.out_name},`,
          '',
          `Thank you for your order. ${
            count === 1 ? 'Here is your ticket' : `Here are your ${count} tickets`
          } for ${first.out_event_name}.`,
          `When: ${when(first.out_starts_at, first.out_timezone)}`,
          ...(site ? [`Event page: ${site}/${first.out_event_slug}`] : []),
          '',
          count === 1
            ? 'Show its QR code at the door:'
            : 'Each ticket admits one person. Show its QR code at the door, or forward a link to each person coming with you:',
          ...lines,
          '',
          ...(site
            ? [`Add it to your calendar: ${site}/${first.out_event_slug}/calendar.ics`, '']
            : []),
          // ADR-0085. The address is the key to the order, so it goes to the buyer only.
          ...(orderPage
            ? [
                `Bringing someone? Put their name on a ticket and we email it to them: ${orderPage}`,
                'Keep that link to yourself: whoever has it can change who your tickets are for.',
                '',
              ]
            : []),
          'Tickets cannot be refunded online. If you have a question about your order, reply to the organizer.',
        ].join('\n'),
      });
    },
  };
}
