import { z } from 'zod';
import { PAYMENT_ALERT_KINDS, PAYMENT_ALERT_TITLES, type EmailSender } from '@eventhub/kernel';
import type { EventConsumer } from './consumer.ts';

export const PAYMENT_ALERT_RAISED = 'platform.payment_alert_raised';

const payload = z.object({
  alertId: z.uuid(),
  kind: z.enum(PAYMENT_ALERT_KINDS),
  count: z.number().int().min(1),
});

const rupiah = (amount: string) => `Rp ${Number(amount).toLocaleString('id-ID')}`;

/**
 * Tells EventHub staff that a payment or refund needs a person (ADR-0089). Not sent when the only
 * alert it is about has been dealt with. Amounts and references only, never the buyer.
 */
export function sendPaymentAlertConsumer(
  sender: EmailSender,
  options: { appBaseUrl: string },
): EventConsumer {
  return {
    name: 'platform.send_payment_alert_email',
    eventTypes: [PAYMENT_ALERT_RAISED],
    async handle(event, client) {
      const p = payload.parse(event.payload);
      let subject = `${p.count} refunds have had no answer from the payment provider`;
      let lines = [
        `The payment provider has not said what became of ${p.count} refunds.`,
        'Their tickets are on hold and the buyers may still be waiting for their money.',
      ];
      if (p.count === 1) {
        const { rows } = await client.query<{
          out_organization: string | null;
          out_provider: string;
          out_reference: string;
          out_expected: string | null;
          out_reported: string | null;
          out_payment_id: string | null;
        }>('SELECT * FROM eventhub.payment_alert_details($1)', [p.alertId]);
        const a = rows[0];
        if (!a) return;
        subject = `Payment alert: ${PAYMENT_ALERT_TITLES[p.kind]}`;
        lines = [
          `${PAYMENT_ALERT_TITLES[p.kind]}.`,
          '',
          `Organization: ${a.out_organization ?? 'unknown'}`,
          `Provider: ${a.out_provider}`,
          `Reference: ${a.out_reference}`,
          ...(a.out_payment_id
            ? [
                `${p.kind === 'second_payment' ? 'Payment ID to return' : 'Payment ID'}: ${a.out_payment_id}`,
              ]
            : []),
          ...(a.out_expected ? [`Expected: ${rupiah(a.out_expected)}`] : []),
          ...(a.out_reported ? [`Reported by the provider: ${rupiah(a.out_reported)}`] : []),
        ];
      }
      const staff = await client.query<{ out_user_id: string; out_email: string }>(
        'SELECT * FROM eventhub.payment_alert_recipients()',
      );
      for (const r of staff.rows) {
        await sender.send({
          messageId: `${event.eventId}-${r.out_user_id}`,
          to: r.out_email,
          template: 'payment_alert',
          subject,
          text: [
            ...lines,
            '',
            `See what to do, and mark it as handled: ${options.appBaseUrl}/platform#payment-alerts-heading`,
            '',
            'You receive this because you are EventHub staff.',
          ].join('\n'),
        });
      }
    },
  };
}
