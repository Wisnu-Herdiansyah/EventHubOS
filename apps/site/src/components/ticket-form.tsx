'use client';

import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import { orderTicketsAction, type OrderState } from '@/app/actions';
import { rupiah } from '@/lib/format';

export interface OfferedTicket {
  id: string;
  name: string;
  priceRupiah: number;
  available: number;
}

/** At most this many tickets in one order (the API's limit, ADR-0081). */
const MAX_PER_ORDER = 10;

function Submit() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className="site-cta" disabled={pending} aria-busy={pending}>
      {pending ? 'Holding your tickets…' : 'Continue to payment'}
    </button>
  );
}

/**
 * Paid tickets (ADR-0081): choose how many of each, give a name and email, and the tickets are
 * held for 15 minutes while the buyer pays on the payment provider's page. Works without
 * JavaScript too (server action). The payment page opens from a plain link.
 */
export function TicketForm({
  handle,
  eventSlug,
  checkoutKey,
  tickets,
  privacyPolicyUrl,
  timeZone,
}: {
  handle: string;
  eventSlug: string;
  /** Made with the page: submitting twice finds the same order. */
  checkoutKey: string;
  tickets: OfferedTicket[];
  privacyPolicyUrl: string | null;
  timeZone: string;
}) {
  const [state, action] = useActionState<OrderState, FormData>(
    orderTicketsAction.bind(
      null,
      handle,
      eventSlug,
      checkoutKey,
      tickets.map((t) => t.id),
    ),
    { status: 'idle' },
  );
  if (state.status === 'held' && state.paymentUrl) {
    const until = state.expiresAt
      ? new Intl.DateTimeFormat('en-GB', {
          timeZone,
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
          timeZoneName: 'short',
        }).format(new Date(state.expiresAt))
      : null;
    return (
      <div className="site-notice site-notice--success" role="status">
        <p>
          <strong>Your tickets are held{until ? ` until ${until}` : ''}.</strong> Pay{' '}
          {state.amountRupiah ? rupiah(state.amountRupiah) : ''} on the payment page to complete
          your order.
        </p>
        <p className="site-order-actions">
          <a className="site-cta" href={state.paymentUrl}>
            Pay now
          </a>{' '}
          {state.statusPath ? <a href={state.statusPath}>Check your order</a> : null}
        </p>
      </div>
    );
  }
  const err = state.fields ?? {};
  const describe = (id: string, has?: string) => (has ? `${id}-error` : undefined);
  return (
    <form action={action} className="site-form" noValidate>
      {state.status === 'error' && state.message ? (
        <p className="site-error" role="alert">
          {state.message}
        </p>
      ) : null}
      <fieldset
        className="site-field site-choice"
        aria-describedby={describe('tix-lines', err.lines)}
        aria-invalid={err.lines ? true : undefined}
      >
        <legend>Tickets</legend>
        <ul className="site-tix-list">
          {tickets.map((t) => {
            const id = `tix-${t.id}`;
            const most = Math.min(MAX_PER_ORDER, t.available);
            return (
              <li key={t.id} className="site-tix">
                {most > 0 ? (
                  <label htmlFor={id} className="site-tix__name">
                    {t.name}
                    <span className="site-tix__price">{rupiah(t.priceRupiah)}</span>
                  </label>
                ) : (
                  <span className="site-tix__name">
                    {t.name}
                    <span className="site-tix__price">{rupiah(t.priceRupiah)}</span>
                  </span>
                )}
                {most > 0 ? (
                  <select
                    id={id}
                    name={`qty-${t.id}`}
                    className="site-input site-tix__qty"
                    defaultValue={state.values?.[`qty-${t.id}`] ?? '0'}
                  >
                    {Array.from({ length: most + 1 }, (_, n) => (
                      <option key={n} value={String(n)}>
                        {n}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="site-tix__soldout">Sold out</span>
                )}
              </li>
            );
          })}
        </ul>
        {err.lines ? (
          <span id="tix-lines-error" className="site-error">
            {err.lines}
          </span>
        ) : null}
      </fieldset>
      <div className="site-field">
        <label htmlFor="tix-name">Name</label>
        <input
          id="tix-name"
          name="name"
          className="site-input"
          autoComplete="name"
          maxLength={120}
          required
          defaultValue={state.values?.name}
          aria-invalid={err.name ? true : undefined}
          aria-describedby={describe('tix-name', err.name)}
        />
        {err.name ? (
          <span id="tix-name-error" className="site-error">
            {err.name}
          </span>
        ) : null}
      </div>
      <div className="site-field">
        <label htmlFor="tix-email">Email</label>
        <input
          id="tix-email"
          name="email"
          type="email"
          className="site-input"
          autoComplete="email"
          maxLength={254}
          required
          defaultValue={state.values?.email}
          aria-invalid={err.email ? true : undefined}
          aria-describedby={describe('tix-email', err.email)}
        />
        {err.email ? (
          <span id="tix-email-error" className="site-error">
            {err.email}
          </span>
        ) : null}
      </div>
      {/* Honeypot: hidden from people and screen readers; bots tend to fill it in. */}
      <div className="site-trap" aria-hidden="true">
        <label htmlFor="tix-website">Website</label>
        <input id="tix-website" name="website" tabIndex={-1} autoComplete="off" />
      </div>
      <label className="site-check">
        <input
          type="checkbox"
          name="privacyConsent"
          value="yes"
          required
          aria-invalid={err.privacyConsent ? true : undefined}
          aria-describedby={describe('tix-consent', err.privacyConsent)}
        />
        <span>
          I agree that the organizer stores my name and email for this order, as described in the{' '}
          {privacyPolicyUrl ? (
            <a href={privacyPolicyUrl} target="_blank" rel="noopener noreferrer">
              privacy policy
            </a>
          ) : (
            'privacy policy'
          )}
          .
        </span>
      </label>
      {err.privacyConsent ? (
        <span id="tix-consent-error" className="site-error">
          {err.privacyConsent}
        </span>
      ) : null}
      <p className="site-help">
        Your tickets are held for 15 minutes while you pay. Refunds cannot be requested online yet.
        Your name and email are kept with a paid order for 5 years, and an order you do not pay is
        deleted after 30 days.
      </p>
      <div>
        <Submit />
      </div>
    </form>
  );
}
