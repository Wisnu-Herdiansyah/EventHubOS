import { z } from 'zod';
import type { EmailSender } from '@eventhub/kernel';
import type { EventConsumer } from './consumer.ts';

/** Outbox: the provider confirmed an order's refund (ADR-0083). Same name as the API's constant. */
export const ORDER_REFUNDED = 'ticket_order.refunded';

const payloadSchema = z.object({ orderId: z.uuid(), refundId: z.uuid() });

const rupiah = (amount: number) => `Rp ${new Intl.NumberFormat('id-ID').format(amount)}`;

/**
 * Tells the buyer their money is on its way back and their tickets no longer work (ADR-0083).
 * Sent once the provider confirms, never when a refund is only asked for.
 */
export function sendOrderRefundedConsumer(sender: EmailSender): EventConsumer {
  return {
    name: 'ticket_order.send_refund_email',
    eventTypes: [ORDER_REFUNDED],
    async handle(event, client) {
      const payload = payloadSchema.parse(event.payload);
      if (!event.organizationId) return;
      const { rows } = await client.query<{
        out_email: string;
        out_name: string;
        out_event_name: string;
        out_amount: string;
        out_ticket_count: number;
        out_still_registered: boolean;
      }>('SELECT * FROM eventhub.order_refund_details($1, $2)', [
        payload.refundId,
        event.organizationId,
      ]);
      const r = rows[0];
      if (!r) return;
      const one = r.out_ticket_count === 1;
      await sender.send({
        messageId: event.eventId,
        to: r.out_email,
        template: 'order_refunded',
        subject: `Your refund: ${r.out_event_name}`,
        text: [
          `Hello ${r.out_name},`,
          '',
          `The organizer refunded your order for ${r.out_event_name}: ${rupiah(Number(r.out_amount))}, the full amount you paid.`,
          'The money goes back the way you paid. How long it takes depends on your bank or payment app.',
          '',
          `${one ? 'The ticket' : `The ${r.out_ticket_count} tickets`} from this order no longer ${one ? 'works' : 'work'} at the door. If you forwarded ${one ? 'it' : 'any'}, please tell the people you sent ${one ? 'it' : 'them'} to.`,
          ...(r.out_still_registered
            ? ['You are still registered for the event, apart from this order.']
            : []),
          '',
          'If you did not expect this, reply to the organizer.',
        ].join('\n'),
      });
    },
  };
}
