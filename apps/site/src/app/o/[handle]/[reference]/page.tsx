import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { TicketGuests } from '@/components/ticket-guests';
import { rupiah } from '@/lib/format';
import { ticketOrderStatus } from '@/lib/public-api';

type Params = Promise<{ handle: string; reference: string }>;

export const metadata: Metadata = {
  title: 'Your order',
  // Personal: never indexed, never followed.
  robots: { index: false, follow: false },
};

const HEADLINE = {
  paid: 'Payment received',
  awaiting_payment: 'Waiting for your payment',
  expired: 'This order has expired',
  failed: 'The payment did not go through',
  refunded: 'This order was refunded',
} as const;

/**
 * Where a ticket order stands (ADR-0081): the payment page sends buyers back here. The
 * reference in the address is the only key; the page shows the state and amount, never the
 * buyer's name or address, nor a guest's (ADR-0085).
 */
export default async function OrderStatusPage({ params }: { params: Params }) {
  const { reference } = await params;
  const order = await ticketOrderStatus(reference);
  if (!order) notFound();
  const tickets = `${order.ticketCount} ${order.ticketCount === 1 ? 'ticket' : 'tickets'}`;
  return (
    <main id="main" className="site site-missing">
      <p className="site-ticket__eyebrow">Your order</p>
      <h1>{HEADLINE[order.status]}</h1>
      <p>
        {order.eventName}: {tickets}, {rupiah(order.amountRupiah)}.
      </p>
      {order.status === 'paid' ? (
        <p className="site-notice site-notice--success" role="status">
          Your order is complete. The organizer has your name and email with it.
        </p>
      ) : order.status === 'refunded' ? (
        <p className="site-notice" role="status">
          The organizer gave back everything you paid. The tickets from this order no longer work.
          If the money has not reached you, the email about your refund says what to expect.
        </p>
      ) : order.status === 'awaiting_payment' && order.paymentUrl ? (
        <p className="site-order-actions">
          <a className="site-cta" href={order.paymentUrl}>
            Pay now
          </a>
          <span>If you have just paid, reload this page in a moment.</span>
        </p>
      ) : (
        <p className="site-notice" role="status">
          Your tickets are no longer held and nothing was charged for this order. You can order
          again from the event page.
        </p>
      )}
      {order.status === 'paid' && order.tickets.length > 0 ? (
        <TicketGuests reference={reference} tickets={order.tickets} />
      ) : null}
    </main>
  );
}
