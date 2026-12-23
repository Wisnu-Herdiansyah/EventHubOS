'use client';

import { useRouter } from 'next/navigation';
import { useActionState, useEffect } from 'react';
import { useFormStatus } from 'react-dom';
import { nameGuestAction, type GuestState } from '@/app/actions';

export interface OrderTicket {
  number: number;
  ticketType: string;
  guest: boolean;
  used: boolean;
  canChangeGuest: boolean;
}

function Submit({ number }: { number: number }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className="site-cta" disabled={pending} aria-busy={pending}>
      {pending ? 'Sending…' : `Send ticket ${number}`}
    </button>
  );
}

function GuestTicket({ reference, ticket }: { reference: string; ticket: OrderTicket }) {
  const [state, action] = useActionState<GuestState, FormData>(
    nameGuestAction.bind(null, reference, ticket.number),
    { status: 'idle' },
  );
  const router = useRouter();
  // The list says who holds each ticket: read it again after a change.
  useEffect(() => {
    if (state.status === 'done') router.refresh();
  }, [state, router]);
  const err = state.fields ?? {};
  const id = (field: string) => `guest-${ticket.number}-${field}`;
  const describe = (field: string) => (err[field] ? `${id(field)}-error` : undefined);
  const problem = (field: string) =>
    err[field] ? (
      <span id={`${id(field)}-error`} className="site-error">
        {err[field]}
      </span>
    ) : null;
  return (
    <li className="site-guest">
      <p>
        <strong>
          Ticket {ticket.number}: {ticket.ticketType}
        </strong>{' '}
        {ticket.used ? 'Used' : ticket.guest ? 'Sent to a guest' : 'Yours'}
      </p>
      {state.status === 'done' ? (
        <p className="site-notice site-notice--success" role="status">
          {state.message}
        </p>
      ) : null}
      {ticket.canChangeGuest ? (
        <details open={state.status === 'error' || undefined}>
          <summary>
            {ticket.guest ? 'Change the guest' : 'Give to a guest'}
            <span className="site-sr-only"> on ticket {ticket.number}</span>
          </summary>
          <form
            action={action}
            className="site-form"
            aria-label={`Guest for ticket ${ticket.number}`}
            noValidate
          >
            {state.status === 'error' ? (
              <p className="site-error" role="alert">
                {state.message}
              </p>
            ) : null}
            <div className="site-field">
              <label htmlFor={id('name')}>Guest’s name</label>
              <input
                id={id('name')}
                name="name"
                className="site-input"
                autoComplete="off"
                maxLength={120}
                required
                defaultValue={state.values?.name}
                aria-invalid={err.name ? true : undefined}
                aria-describedby={describe('name')}
              />
              {problem('name')}
            </div>
            <div className="site-field">
              <label htmlFor={id('email')}>Guest’s email</label>
              <input
                id={id('email')}
                name="email"
                type="email"
                className="site-input"
                autoComplete="off"
                maxLength={254}
                required
                defaultValue={state.values?.email}
                aria-invalid={err.email ? true : undefined}
                aria-describedby={describe('email')}
              />
              {problem('email')}
            </div>
            {/* Honeypot: hidden from people and screen readers; bots tend to fill it in. */}
            <div className="site-trap" aria-hidden="true">
              <label htmlFor={id('website')}>Website</label>
              <input id={id('website')} name="website" tabIndex={-1} autoComplete="off" />
            </div>
            <label className="site-check">
              <input
                type="checkbox"
                name="guestConsent"
                value="yes"
                required
                aria-invalid={err.guestConsent ? true : undefined}
                aria-describedby={describe('guestConsent')}
              />
              <span>
                My guest agreed that I give the organizer their name and email, and that the
                organizer may write to them about this event.
              </span>
            </label>
            {problem('guestConsent')}
            <div>
              <Submit number={ticket.number} />
            </div>
          </form>
        </details>
      ) : null}
    </li>
  );
}

/**
 * Who each ticket of an order is for (ADR-0085). Shows only "yours" or "a guest": the page is
 * opened with the order's reference alone, so it never shows a guest's name or address.
 */
export function TicketGuests({
  reference,
  tickets,
}: {
  reference: string;
  tickets: OrderTicket[];
}) {
  return (
    <section aria-labelledby="guests-heading" className="site-guests">
      <h2 id="guests-heading">Who are your tickets for?</h2>
      <p>
        Put a guest’s name on a ticket and we email it to them with a new QR code. The code you had
        for that ticket stops working. To take a ticket back, enter the name and email you ordered
        with. You can change a guest until the ticket is used.
      </p>
      <ul className="site-guest-list">
        {tickets.map((t) => (
          <GuestTicket key={t.number} reference={reference} ticket={t} />
        ))}
      </ul>
    </section>
  );
}
