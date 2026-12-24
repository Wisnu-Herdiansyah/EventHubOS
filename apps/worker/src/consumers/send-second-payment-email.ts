import { z } from 'zod';
import type { EmailSender } from '@eventhub/kernel';
import type { EventConsumer } from './consumer.ts';

/** Outbox: a paid order was paid again (ADR-0094). Same name as the API's constant. */
export const SECOND_PAYMENT_RECEIVED = 'ticket_order.second_payment_received';

const payloadSchema = z.object({ alertId: z.uuid() });

const rupiah = (amount: number) => `Rp ${new Intl.NumberFormat('id-ID').format(amount)}`;

/**
 * Tells the buyer that their second payment was noticed and what became of their tickets
 * (ADR-0094). Promises no refund and no date: a person decides that at the payment provider.
 */
export function sendSecondPaymentConsumer(sender: EmailSender): EventConsumer {
  return {
    name: 'ticket_order.send_second_payment_email',
    eventTypes: [SECOND_PAYMENT_RECEIVED],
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
      }>('SELECT * FROM eventhub.second_payment_details($1, $2)', [alertId, event.organizationId]);
      const r = rows[0];
      if (!r) return;
      await sender.send({
        messageId: event.eventId,
        to: r.out_email,
        template: 'second_payment',
        subject: `We received a second payment: ${r.out_event_name}`,
        text: [
          `Hello ${r.out_name},`,
          '',
          `We received another payment of ${rupiah(Number(r.out_amount))} for your order for ${r.out_event_name}, which was already paid.`,
          'EventHub’s team has been told and is looking into it. Please do not pay again.',
          '',
          `This payment did not buy more tickets.${r.out_tickets_work ? ' The tickets you already have still work.' : ''}`,
          '',
          `Order reference: ${r.out_reference}`,
          'If you have a question, contact the organizer and mention this reference.',
        ].join('\n'),
      });
    },
  };
}
