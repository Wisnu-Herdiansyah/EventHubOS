import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { RefundEventDialog } from '@/components/refund-event';
import {
  AddTicketTypeForm,
  ArchiveTicketTypeForm,
  EditTicketTypeForm,
  MarkRepaidDialog,
  RefundOrderDialog,
  TurnOnSellingForm,
} from '@/components/ticket-forms';
import { Badge } from '@/components/ui/badge';
import { buttonClass } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { DataTable } from '@/components/ui/data-table';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { PageHeader } from '@/components/ui/page-header';
import { Toast } from '@/components/ui/toast';
import { api, newIdempotencyKey, signInOn401, unwrap } from '@/lib/api';
import type { components } from '@/lib/api-types';
import { ApiError } from '@/lib/errors';
import { can } from '@/lib/permissions';
import {
  ORDER_STATUS_LABELS,
  ORDER_STATUS_TONES,
  parseOrderCursor,
  refundFailureText,
  rupiah,
} from '@/lib/tickets';
import { formatInZone } from '@/lib/time';

export const metadata: Metadata = { title: 'Tickets' };

type TicketType = components['schemas']['TicketType'];
type Order = components['schemas']['TicketOrder'];
type EventRefunds = components['schemas']['EventRefunds'];

const UUID = /^[0-9a-f-]{36}$/i;
const PAGE_SIZE = 50;
const NOTICES: Record<string, string> = {
  selling: 'Ticket sales are on. Add ticket types, and buyers can order them on the event page.',
  saved: 'Ticket type saved.',
  archived: 'That ticket type is no longer sold. Orders already made are kept.',
  refund:
    'Refund sent to the payment provider. The tickets no longer work; the buyer gets an email when the provider confirms.',
  repaid:
    'Marked as repaid. The tickets no longer work, the seats are back on sale, and the buyer gets an email.',
};

/** Paid tickets for one event (ADR-0081): turning sales on, ticket types, and orders. */
export default async function TicketsPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string; eventId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { orgId, eventId } = await params;
  if (!UUID.test(orgId) || !UUID.test(eventId)) notFound();
  const sp = await searchParams;
  const notice = typeof sp.notice === 'string' ? NOTICES[sp.notice] : undefined;
  const cursor = parseOrderCursor(sp.cursor);
  const path = { organizationId: orgId, eventId };
  let org, evt, seller, types: TicketType[];
  let orders: Order[] | null = null;
  let nextCursor: string | null = null;
  let refunds: EventRefunds | null = null;
  try {
    const client = await api();
    org = unwrap(
      await client.GET('/v1/organizations/{organizationId}', {
        params: { path: { organizationId: orgId } },
      }),
    );
    evt = unwrap(
      await client.GET('/v1/organizations/{organizationId}/events/{eventId}', { params: { path } }),
    );
    [seller, types] = await Promise.all([
      client
        .GET('/v1/organizations/{organizationId}/payments/seller-account', {
          params: { path: { organizationId: orgId } },
        })
        .then(unwrap),
      client
        .GET('/v1/organizations/{organizationId}/events/{eventId}/ticket-types', {
          params: { path },
        })
        .then(unwrap)
        .then((r) => r.data),
    ]);
    if (can(org.role, 'order.read')) {
      const page = unwrap(
        await client.GET('/v1/organizations/{organizationId}/events/{eventId}/orders', {
          params: { path, query: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) } },
        }),
      );
      orders = page.data;
      nextCursor = page.nextCursor;
    }
    // ADR-0084: a cancelled event's orders can be refunded all together.
    if (evt.cancellation && can(org.role, 'billing.manage') && seller.refundsAvailable) {
      refunds = unwrap(
        await client.GET('/v1/organizations/{organizationId}/events/{eventId}/refunds', {
          params: { path },
        }),
      );
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    if (error instanceof ApiError && error.status === 400 && cursor) notFound();
    signInOn401(error, `/orgs/${orgId}/events/${eventId}/tickets`);
  }
  const at = { organizationId: orgId, eventId };
  const canEdit = can(org.role, 'event.update') && evt.lifecycle !== 'archived';
  // ADR-0083: money going back out is for Owners and billing admins.
  const canBill = can(org.role, 'billing.manage');
  const canRefund = canBill && seller.refundsAvailable;
  const onSale = types.filter((t) => !t.archived);
  const base = `/orgs/${orgId}/events/${eventId}/tickets`;

  return (
    <div className="stack">
      <PageHeader
        breadcrumbs={[
          { label: 'Organizations', href: '/' },
          { label: org.displayName, href: `/orgs/${orgId}` },
          { label: evt.name, href: `/orgs/${orgId}/events/${eventId}` },
          { label: 'Tickets' },
        ]}
        eyebrow={evt.name}
        title="Tickets"
        description="Sell tickets on the event page. Buyers pay on the payment provider’s page; their tickets are held for 15 minutes while they do."
      />
      <Toast message={notice} />
      {sp.notice === 'repay' ? (
        <Notice tone="warning">
          The payment provider cannot refund that order, so no money was sent back. Repay the buyer
          directly, then mark the order as repaid below.
        </Notice>
      ) : null}

      {refunds &&
      refunds.toRefund.orders +
        refunds.underWay +
        refunds.refunded +
        refunds.repayDirectly.orders +
        refunds.elsewhere >
        0 ? (
        <Card
          title="Refund everyone"
          titleId="refund-everyone-heading"
          description="This event is cancelled. Buyers are not refunded until you do it here."
        >
          <dl className="details">
            <dt>To refund</dt>
            <dd>
              {refunds.toRefund.orders} ({rupiah(refunds.toRefund.amountRupiah)})
            </dd>
            <dt>Under way</dt>
            <dd>{refunds.underWay}</dd>
            <dt>Refunded</dt>
            <dd>{refunds.refunded}</dd>
            {refunds.failed > 0 ? (
              <>
                <dt>Did not go through</dt>
                <dd>{refunds.failed}, included in “To refund”</dd>
              </>
            ) : null}
            {refunds.repayDirectly.orders > 0 ? (
              <>
                <dt>Repay directly</dt>
                <dd>
                  {refunds.repayDirectly.orders} ({rupiah(refunds.repayDirectly.amountRupiah)}): the
                  payment provider cannot refund these. The Orders table marks them.
                </dd>
              </>
            ) : null}
            {refunds.elsewhere > 0 ? (
              <>
                <dt>Paid elsewhere</dt>
                <dd>{refunds.elsewhere}: refund these with the payment provider used then</dd>
              </>
            ) : null}
          </dl>
          <RefundEventDialog
            {...at}
            orders={refunds.toRefund.orders}
            amountRupiah={refunds.toRefund.amountRupiah}
          />
        </Card>
      ) : null}

      <Card title="Ticket sales" titleId="sales-heading">
        {!seller.paidCheckoutAvailable ? (
          <Notice>Ticket sales are not available on this EventHub yet.</Notice>
        ) : seller.account ? (
          <p>
            <Badge tone={seller.account.status === 'active' ? 'success' : 'warning'} dot>
              {seller.account.status === 'active' ? 'On' : 'Waiting for the payment provider'}
            </Badge>{' '}
            {seller.account.status === 'active'
              ? 'Buyers can order the tickets below on the event page while it is published.'
              : 'The payment provider still needs your details before tickets can be sold.'}
          </p>
        ) : can(org.role, 'billing.manage') ? (
          <div className="stack-sm">
            <p>
              Ticket sales are off for {org.displayName}. Turning them on opens an account for your
              organization with the payment provider; payments for your tickets go there.
            </p>
            <TurnOnSellingForm {...at} idempotencyKey={newIdempotencyKey()} />
          </div>
        ) : (
          <Notice>An Owner or billing admin turns on ticket sales for {org.displayName}.</Notice>
        )}
      </Card>

      <Card title="Ticket types" titleId="types-heading">
        {types.length === 0 ? (
          <EmptyState
            icon="layers"
            title="No ticket types yet"
            description="Add one with a name, a price and how many there are."
          />
        ) : (
          <DataTable
            caption="Ticket types"
            rows={types}
            rowKey={(t) => t.id}
            columns={[
              {
                key: 'name',
                header: 'Name',
                lead: true,
                cell: (t) => (
                  <span className="cluster">
                    <span className="wrap-anywhere">{t.name}</span>
                    {t.archived ? <Badge>Not sold</Badge> : null}
                  </span>
                ),
              },
              { key: 'price', header: 'Price', align: 'num', cell: (t) => rupiah(t.priceRupiah) },
              {
                key: 'taken',
                header: 'Paid or held',
                align: 'num',
                cell: (t) => `${t.taken} of ${t.quantity}`,
              },
              ...(canEdit
                ? [
                    {
                      key: 'actions',
                      header: 'Actions',
                      hideHeader: true,
                      cell: (t: TicketType) =>
                        t.archived ? null : (
                          <div className="ticket-actions">
                            <EditTicketTypeForm
                              {...at}
                              idempotencyKey={newIdempotencyKey()}
                              ticketTypeId={t.id}
                              version={t.version}
                              name={t.name}
                              priceRupiah={t.priceRupiah}
                              quantity={t.quantity}
                              taken={t.taken}
                            />
                            <ArchiveTicketTypeForm
                              {...at}
                              idempotencyKey={newIdempotencyKey()}
                              ticketTypeId={t.id}
                              name={t.name}
                            />
                          </div>
                        ),
                    },
                  ]
                : []),
            ]}
          />
        )}
        {canEdit && onSale.length < 20 ? (
          <AddTicketTypeForm {...at} idempotencyKey={newIdempotencyKey()} />
        ) : null}
      </Card>

      {orders ? (
        <Card title="Orders" titleId="orders-heading">
          {orders.length === 0 ? (
            <p className="text-secondary">No orders yet.</p>
          ) : (
            <DataTable
              caption="Orders"
              rows={orders}
              rowKey={(o) => o.id}
              columns={[
                {
                  key: 'buyer',
                  header: 'Buyer',
                  lead: true,
                  cell: (o) => (
                    <span className="stack-sm">
                      <span className="wrap-anywhere">{o.buyerName ?? 'Buyer removed'}</span>
                      <span className="text-secondary text-sm wrap-anywhere">
                        {o.buyerEmail ?? 'Details are deleted 5 years after payment.'}
                      </span>
                    </span>
                  ),
                },
                {
                  key: 'tickets',
                  header: 'Tickets',
                  cell: (o) => o.lines.map((l) => `${l.quantity} × ${l.name}`).join(', '),
                },
                {
                  key: 'amount',
                  header: 'Amount',
                  align: 'num',
                  cell: (o) => rupiah(o.amountRupiah),
                },
                {
                  key: 'status',
                  header: 'Status',
                  cell: (o) => (
                    <span className="stack-sm">
                      <Badge tone={ORDER_STATUS_TONES[o.status]} dot>
                        {ORDER_STATUS_LABELS[o.status]}
                      </Badge>
                      {o.status === 'needs_review' && o.paidAmountRupiah !== null ? (
                        <span className="text-secondary text-sm">
                          Paid {rupiah(o.paidAmountRupiah)}
                        </span>
                      ) : null}
                      {o.refund?.direct ? (
                        <span className="text-secondary text-sm wrap-anywhere">
                          Repaid directly, marked {formatInZone(o.refund.requestedAt, evt.timezone)}
                          {o.refund.note ? `: ${o.refund.note}` : ''}
                        </span>
                      ) : null}
                      {o.refund?.failureReason === 'not_refundable' ? (
                        <Badge tone="warning">Repay directly</Badge>
                      ) : null}
                      {o.refund?.status === 'failed' ? (
                        <span className="text-secondary text-sm">
                          {refundFailureText(o.refund.failureReason)}
                        </span>
                      ) : null}
                      {o.status === 'refund_pending' && o.refund && !o.refund.sent ? (
                        <span className="text-secondary text-sm">
                          The payment provider has not answered yet. Send it again.
                        </span>
                      ) : null}
                      {o.refund &&
                      o.refund.status !== 'failed' &&
                      o.refund.platformFeeReturnedRupiah > 0 ? (
                        <span className="text-secondary text-sm">
                          {rupiah(o.refund.platformFeeReturnedRupiah)} of it from EventHub’s fee
                        </span>
                      ) : null}
                      {o.paidLate ? (
                        <span className="text-secondary text-sm">
                          Paid after the hold ended: check the count.
                        </span>
                      ) : null}
                      {o.secondPayments.length > 0 ? (
                        <Badge
                          tone={o.secondPayments.every((p) => p.handled) ? 'neutral' : 'warning'}
                        >
                          {o.secondPayments.length === 1
                            ? 'Paid twice'
                            : `Paid ${o.secondPayments.length + 1} times`}
                        </Badge>
                      ) : null}
                      {o.secondPayments.map((p, i) => (
                        <span key={i} className="text-secondary text-sm">
                          Another {rupiah(p.amountRupiah)} arrived{' '}
                          {formatInZone(p.receivedAt, evt.timezone)}.{' '}
                          {p.returned
                            ? 'EventHub returned it to the buyer.'
                            : p.handled
                              ? 'EventHub has dealt with it.'
                              : 'EventHub is looking into it.'}
                        </span>
                      ))}
                      {o.secondPayments.some((p) => !p.handled) ? (
                        <span className="text-secondary text-sm">
                          Do not repay the buyer or refund the order because of it.
                        </span>
                      ) : null}
                    </span>
                  ),
                },
                {
                  key: 'when',
                  header: 'Ordered',
                  cell: (o) => formatInZone(o.createdAt, evt.timezone),
                },
                ...(canBill
                  ? [
                      {
                        key: 'actions',
                        header: 'Actions',
                        hideHeader: true,
                        cell: (o: Order) => {
                          const resume =
                            o.status === 'refund_pending' && o.refund !== null && !o.refund.sent;
                          // Nothing to try again: the organizer repays the buyer (ADR-0091) and
                          // says so (ADR-0092).
                          if (o.refund?.failureReason === 'not_refundable') {
                            return (
                              <MarkRepaidDialog
                                {...at}
                                idempotencyKey={newIdempotencyKey()}
                                orderId={o.id}
                                buyerName={o.buyerName ?? 'this buyer'}
                                amount={rupiah(o.paidAmountRupiah ?? o.amountRupiah)}
                                tickets={o.lines.reduce((n, l) => n + l.quantity, 0)}
                              />
                            );
                          }
                          if (!canRefund) return null;
                          return resume || o.status === 'paid' || o.status === 'needs_review' ? (
                            <RefundOrderDialog
                              {...at}
                              idempotencyKey={newIdempotencyKey()}
                              orderId={o.id}
                              buyerName={o.buyerName ?? 'this buyer'}
                              amount={rupiah(o.paidAmountRupiah ?? o.amountRupiah)}
                              tickets={o.lines.reduce((n, l) => n + l.quantity, 0)}
                              resume={resume}
                            />
                          ) : null;
                        },
                      },
                    ]
                  : []),
              ]}
            />
          )}
          {nextCursor || cursor ? (
            <nav aria-label="Order pages" className="cluster pager">
              {cursor ? (
                <a className={buttonClass({ variant: 'plain' })} href={base}>
                  First page
                </a>
              ) : null}
              {nextCursor ? (
                <a
                  className={buttonClass({ variant: 'secondary' })}
                  href={`${base}?cursor=${encodeURIComponent(nextCursor)}`}
                >
                  Next page
                </a>
              ) : null}
            </nav>
          ) : null}
        </Card>
      ) : null}
    </div>
  );
}
