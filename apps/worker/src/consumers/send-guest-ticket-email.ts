import { z } from 'zod';
import type { EmailSender } from '@eventhub/kernel';
import type { EventConsumer } from './consumer.ts';
import { when, type TicketEmailOptions } from './send-ticket-email.ts';

/** Outbox events of ADR-0085. Same names as the API's constants. */
export const TICKET_GUEST_NAMED = 'ticket_order.guest_named';
export const TICKET_GUEST_WITHDRAWN = 'ticket_order.guest_withdrawn';

/**
 * Emails a ticket to the guest the buyer named, or back to the buyer (ADR-0085). Not sent once
 * the ticket has changed hands again or was stopped: its code would not work.
 */
export function sendGuestTicketConsumer(
  sender: EmailSender,
  options: TicketEmailOptions,
): EventConsumer {
  return {
    name: 'ticket_order.send_guest_ticket_email',
    eventTypes: [TICKET_GUEST_NAMED],
    async handle(event, client) {
      const { ticketId } = z.object({ ticketId: z.uuid() }).parse(event.payload);
      if (!event.organizationId) return;
      const { rows } = await client.query<{
        out_email: string;
        out_name: string;
        out_buyer_name: string;
        out_is_buyer: boolean;
        out_event_name: string;
        out_starts_at: Date;
        out_timezone: string;
        out_handle: string | null;
        out_event_slug: string;
        out_ticket_type: string;
        out_privacy_policy_url: string;
      }>('SELECT * FROM eventhub.guest_ticket_details($1, $2)', [ticketId, event.organizationId]);
      const t = rows[0];
      if (!t) return;
      const page =
        options.publicSiteUrl && t.out_handle
          ? `${options.publicSiteUrl.replace('{handle}', t.out_handle)}/${t.out_event_slug}`
          : null;
      await sender.send({
        messageId: event.eventId,
        to: t.out_email,
        template: 'guest_ticket',
        subject: `Your ticket: ${t.out_event_name}`,
        text: [
          `Hello ${t.out_name},`,
          '',
          t.out_is_buyer
            ? `This ticket for ${t.out_event_name} is yours again.`
            : `${t.out_buyer_name} got you a ticket for ${t.out_event_name}.`,
          `When: ${when(t.out_starts_at, t.out_timezone)}`,
          ...(page ? [`Event page: ${page}`] : []),
          '',
          'It admits one person. Show its QR code at the door:',
          page
            ? `${t.out_ticket_type}: ${page}/ticket#id=${ticketId}`
            : `${t.out_ticket_type}: ticket code ${ticketId}`,
          '',
          ...(page ? [`Add it to your calendar: ${page}/calendar.ics`, ''] : []),
          ...(t.out_is_buyer
            ? []
            : [
                `The organizer has your name and email from ${t.out_buyer_name} and may write to you about the event. How they are used: ${t.out_privacy_policy_url}`,
                'If you did not expect this, reply to the organizer.',
              ]),
        ].join('\n'),
      });
    },
  };
}

/** Tells a guest that a ticket they were given no longer works (ADR-0085). */
export function sendGuestWithdrawnConsumer(sender: EmailSender): EventConsumer {
  return {
    name: 'ticket_order.send_guest_withdrawn_email',
    eventTypes: [TICKET_GUEST_WITHDRAWN],
    async handle(event, client) {
      const { registrationId } = z.object({ registrationId: z.uuid() }).parse(event.payload);
      if (!event.organizationId) return;
      const { rows } = await client.query<{
        out_email: string;
        out_name: string;
        out_event_name: string;
        out_still_coming: boolean;
      }>('SELECT * FROM eventhub.withdrawn_guest_details($1, $2)', [
        registrationId,
        event.organizationId,
      ]);
      const r = rows[0];
      if (!r) return;
      await sender.send({
        messageId: event.eventId,
        to: r.out_email,
        template: 'guest_ticket_withdrawn',
        subject: `A ticket no longer works: ${r.out_event_name}`,
        text: [
          `Hello ${r.out_name},`,
          '',
          `A ticket you were given for ${r.out_event_name} no longer works at the door: it was refunded, or the person who bought it gave it to someone else.`,
          r.out_still_coming
            ? 'You can still come: your other place at this event is not affected.'
            : 'You no longer have a place at this event.',
          '',
          'If you have a question, ask the person who bought the ticket.',
        ].join('\n'),
      });
    },
  };
}
