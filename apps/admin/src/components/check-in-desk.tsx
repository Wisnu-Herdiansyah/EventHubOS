'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState, useTransition, type FormEvent } from 'react';
import {
  lookupTicketAction,
  searchCheckInAction,
  setCheckInAction,
  setTicketCheckInAction,
  type CheckInResult,
  type CheckInSearchResult,
} from '@/app/actions/check-in';
import type { components } from '@/lib/api-types';
import { ticketIdFromScan } from '@/lib/ticket-scan';
import { timeInZone } from '@/lib/time';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, Stat } from './ui/card';
import { EmptyState } from './ui/empty-state';
import { Notice } from './ui/notice';
import { SearchField } from './ui/search-field';
import { TicketScanner } from './ticket-scanner';

type Attendee = components['schemas']['Registration'];

/** "2 of 3 tickets used" for a ticket holder (ADR-0082), or null for a free registration. */
function ticketsLine(a: Attendee): string | null {
  if (!a.tickets || a.tickets.total === 0) return null;
  return `${a.tickets.checkedIn} of ${a.tickets.total} ${a.tickets.total === 1 ? 'ticket' : 'tickets'} used`;
}

/**
 * The door desk (ADR-0028): search, check in, undo. One request per action; the row updates
 * in place and a polite live region says what happened, so staff can keep their eyes on people.
 */
export function CheckInDesk(props: {
  organizationId: string;
  eventId: string;
  timezone: string;
  initial: components['schemas']['CheckInList'];
}) {
  const router = useRouter();
  const [list, setList] = useState(props.initial);
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const [error, setError] = useState<string | null>(null);
  /** The outcome of the last scanned ticket, shown large for the person at the door. */
  const [scan, setScan] = useState<{ tone: 'success' | 'warning' | 'danger'; text: string } | null>(
    null,
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [searching, startSearch] = useTransition();
  const keys = useRef(new Map<string, string>());
  const input = useRef<HTMLInputElement>(null);

  function handleFailure(r: Extract<CheckInSearchResult, { ok: false }>) {
    if (r.redirectTo) router.push(r.redirectTo);
    setError(r.message);
  }

  /** `keepError`: a refresh after a conflict keeps its explanation on screen. */
  function search(q: string, keepError = false) {
    startSearch(async () => {
      const r = await searchCheckInAction(props.organizationId, props.eventId, q);
      if (!r.ok) return handleFailure(r);
      if (!keepError) setError(null);
      setList(r);
      setSearched(q.trim());
      setAnnouncement(
        r.data.length === 0
          ? 'No one found.'
          : `${r.data.length} ${r.data.length === 1 ? 'person' : 'people'} found.`,
      );
    });
  }

  /**
   * A scanned ticket (camera, or a handheld scanner typing into the search box) checks the
   * person in straight away: one action per arrival. Problems are said plainly (ADR-0029).
   */
  function admitTicket(id: string) {
    startSearch(async () => {
      setScan(null);
      const r = await lookupTicketAction(props.organizationId, props.eventId, id);
      if (!r.ok) return handleFailure(r);
      setError(null);
      setList(r);
      setSearched('');
      const a = r.data[0];
      if (!a) {
        setScan({ tone: 'danger', text: 'This ticket is not for this event.' });
        return;
      }
      if (r.ticket?.refunded) {
        // ADR-0083: said before anything else, so staff can explain it.
        setScan({
          tone: 'danger',
          text: `${a.name}’s ticket ${r.ticket.number} of ${r.ticket.of} was refunded. It does not admit anyone.`,
        });
        return;
      }
      if (a.status === 'cancelled') {
        setScan({ tone: 'danger', text: `${a.name}’s registration was cancelled.` });
        return;
      }
      if (a.status === 'waitlisted') {
        // ADR-0035: waiting people get no ticket, but say it plainly if one turns up.
        setScan({ tone: 'danger', text: `${a.name} is on the waitlist and has no seat.` });
        return;
      }
      const t = r.ticket;
      if (t) {
        // ADR-0082: a paid ticket admits one person, once.
        const label = `ticket ${t.number} of ${t.of}`;
        if (t.checkedInAt) {
          setScan({
            tone: 'warning',
            text: `${a.name}’s ${label} was already used at ${timeInZone(t.checkedInAt, props.timezone)}.`,
          });
          return;
        }
        await admit(a, t.id, () =>
          setScan({ tone: 'success', text: `${a.name}: ${label} checked in.` }),
        );
        return;
      }
      if (a.checkedInAt) {
        setScan({
          tone: 'warning',
          text: `${a.name} was already checked in at ${timeInZone(a.checkedInAt, props.timezone)}.`,
        });
        return;
      }
      await toggle(a, (name) => setScan({ tone: 'success', text: `${name} checked in.` }));
    });
  }

  /** Checks in one scanned paid ticket (ADR-0082). */
  async function admit(a: Attendee, ticketId: string, onDone: () => void) {
    const slot = `${ticketId}:in`;
    const key = keys.current.get(slot) ?? `admin-${crypto.randomUUID()}`;
    keys.current.set(slot, key);
    setBusyId(a.id);
    const r = await setTicketCheckInAction(
      props.organizationId,
      props.eventId,
      ticketId,
      true,
      key,
    );
    setBusyId(null);
    if (!r.ok) return handleFailure(r);
    keys.current.delete(slot);
    applyResult(a, r, true);
    setAnnouncement(`${a.name} checked in.`);
    onDone();
    input.current?.select();
  }

  /** Puts an action's result into the list and the counts. */
  function applyResult(a: Attendee, r: Extract<CheckInResult, { ok: true }>, checkIn: boolean) {
    setList((l) => ({
      ...l,
      checkedIn: l.checkedIn + (checkIn ? 1 : -1),
      data: l.data.map((x) =>
        x.id === a.id ? { ...x, checkedInAt: r.checkedInAt, tickets: r.tickets } : x,
      ),
    }));
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const ticket = ticketIdFromScan(query);
    if (ticket) {
      setQuery('');
      admitTicket(ticket);
      return;
    }
    setScan(null);
    search(query);
  }

  /**
   * Checks a person in or undoes it. A ticket holder (ADR-0082) is checked in one ticket at a
   * time: `checkIn` says which way.
   */
  async function toggle(a: Attendee, onDone?: (name: string) => void, direction?: 'in' | 'out') {
    const checkIn = direction ? direction === 'in' : a.checkedInAt === null;
    const slot = `${a.id}:${checkIn ? 'in' : 'out'}`;
    const key = keys.current.get(slot) ?? `admin-${crypto.randomUUID()}`;
    keys.current.set(slot, key);
    setBusyId(a.id);
    const r = await setCheckInAction(props.organizationId, props.eventId, a.id, checkIn, key);
    setBusyId(null);
    if (!r.ok) {
      handleFailure(r);
      // Someone else may have changed it at another door: show the current state.
      if (r.reason === 'already_checked_in' || r.reason === 'not_checked_in')
        search(searched, true);
      return;
    }
    keys.current.delete(slot);
    setError(null);
    applyResult(a, r, checkIn);
    setAnnouncement(
      r.ticket
        ? checkIn
          ? `${a.name}: ticket ${r.ticket.number} of ${r.ticket.of} checked in.`
          : `${a.name}: check-in of ticket ${r.ticket.number} undone.`
        : checkIn
          ? `${a.name} checked in.`
          : `Check-in of ${a.name} undone.`,
    );
    onDone?.(a.name);
    input.current?.select();
  }

  return (
    <div className="stack">
      <div className="grid">
        <Stat
          label="Checked in"
          value={`${list.checkedIn} of ${list.confirmed}`}
          hint={
            list.confirmed > 0
              ? `${Math.round((list.checkedIn / list.confirmed) * 100)}% arrived`
              : 'No registrations yet'
          }
        />
      </div>
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>
      {scan ? (
        <Notice tone={scan.tone} role={scan.tone === 'success' ? 'status' : 'alert'}>
          <span className="ticket-result">{scan.text}</span>
        </Notice>
      ) : null}
      {error ? (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      ) : null}
      <Card flush title="Attendees" titleId="door-heading">
        <form className="door-search" onSubmit={onSubmit}>
          <SearchField
            ref={input}
            label="Find an attendee"
            placeholder="Name, email or ticket code"
            value={query}
            maxLength={120}
            autoFocus
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button type="submit" variant="secondary" disabled={searching} aria-busy={searching}>
            Find
          </Button>
        </form>
        <div className="door-scan">
          <TicketScanner onTicket={admitTicket} />
        </div>
        {list.data.length === 0 ? (
          <EmptyState
            icon="search"
            title={searched ? 'No one found' : 'No registrations yet'}
            description={
              searched
                ? 'Check the spelling, or search by the start of their email address.'
                : 'Confirmed registrations appear here.'
            }
          />
        ) : (
          <ul className="door-list" aria-label="Search results">
            {list.data.map((a) => (
              <li key={a.id} className="door-list__item">
                <span className="door-list__who">
                  <span className="table__primary wrap-anywhere">{a.name}</span>
                  <span className="table__secondary wrap-anywhere">{a.email}</span>
                  {/* ADR-0067: staff's note, for the door (e.g. access needs). */}
                  {a.staffNote ? (
                    <span className="staff-note wrap-anywhere">
                      <span className="visually-hidden">Staff note: </span>
                      {a.staffNote}
                    </span>
                  ) : null}
                  {a.tickets ? <span className="table__secondary">{ticketsLine(a)}</span> : null}
                </span>
                {a.tickets?.total === 0 ? (
                  <Badge tone="danger" dot>
                    Tickets refunded
                  </Badge>
                ) : a.tickets ? (
                  <>
                    {a.tickets.checkedIn > 0 ? (
                      <Button
                        variant="plain"
                        size="sm"
                        disabled={busyId === a.id}
                        onClick={() => void toggle(a, undefined, 'out')}
                      >
                        Undo<span className="visually-hidden"> one ticket of {a.name}</span>
                      </Button>
                    ) : null}
                    {a.tickets.checkedIn < a.tickets.total ? (
                      <Button
                        size="sm"
                        icon="check"
                        disabled={busyId === a.id}
                        aria-busy={busyId === a.id}
                        onClick={() => void toggle(a, undefined, 'in')}
                      >
                        Check in one<span className="visually-hidden"> ticket of {a.name}</span>
                      </Button>
                    ) : (
                      <Badge tone="success" dot>
                        All tickets used
                      </Badge>
                    )}
                  </>
                ) : a.checkedInAt ? (
                  <>
                    <Badge tone="success" dot>
                      Checked in {timeInZone(a.checkedInAt, props.timezone)}
                    </Badge>
                    <Button
                      variant="plain"
                      size="sm"
                      disabled={busyId === a.id}
                      onClick={() => void toggle(a)}
                    >
                      Undo<span className="visually-hidden"> check-in of {a.name}</span>
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    icon="check"
                    disabled={busyId === a.id}
                    aria-busy={busyId === a.id}
                    onClick={() => void toggle(a)}
                  >
                    Check in<span className="visually-hidden"> {a.name}</span>
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {list.data.length === 25 ? (
          <p className="card__note text-secondary door-more">
            Showing the first 25. Type more of the name to narrow it down.
          </p>
        ) : null}
      </Card>
    </div>
  );
}
