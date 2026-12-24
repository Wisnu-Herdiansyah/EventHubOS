import { z } from 'zod';
import type { EmailSender } from '@eventhub/kernel';
import type { EventConsumer } from './consumer.ts';

/** Outbox: staff returned a second payment (ADR-0098). Queued by the database (0057). */
export const SECOND_PAYMENT_RETURNED = 'ticket_order.second_payment_returned';

const payloadSchema = z.object({ alertId: z.uuid() });

const rupiah = (amount: number) => `Rp ${new Intl.NumberFormat('id-ID').format(amount)}`;

/** Tells the buyer that their second payment went back (ADR-0098). Promises no arrival date. */
export function sendSecondPaymentReturnedConsumer(sender: EmailSender): EventConsumer {
  return {
    name: 'ticket_order.send_second_payment_returned_email',
    eventTypes: [SECOND_PAYMENT_RETURNED],
    async handle(event, client) {
      const { alertId } = payloadSchema.parse(event.payload);
      if (!event.organizationId) return;
      const { rows } = await client.query<{
        out_email: string;
        out_name: string;
        out_event_name: string;
        out_amount: string;
        out_reference: string;
        out_tickets_work: boolean;
      }>('SELECT * FROM eventhub.second_payment_returned_details($1, $2)', [
        alertId,
        event.organizationId,
      ]);
      const r = rows[0];
      if (!r) return;
      await sender.send({
        messageId: event.eventId,
        to: r.out_email,
        template: 'second_payment_returned',
        subject: `Your second payment was returned: ${r.out_event_name}`,
        text: [
          `Hello ${r.out_name},`,
          '',
          `EventHub’s team has returned your second payment of ${rupiah(Number(r.out_amount))} for your order for ${r.out_event_name}.`,
          'How soon it arrives depends on your bank or payment app. You do not need to do anything.',
          ...(r.out_tickets_work
            ? ['', 'Your first payment and your tickets are not affected.']
            : []),
          '',
          `Order reference: ${r.out_reference}`,
          'If you have a question, contact the organizer and mention this reference.',
        ].join('\n'),
      });
    },
  };
}
