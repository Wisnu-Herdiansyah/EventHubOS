import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  BulkDecideBar,
  CancelRegistrationForm,
  DecideRegistrationForm,
  PromoteRegistrationForm,
  RegistrationNoteForm,
} from '@/components/registration-forms';
import { Badge } from '@/components/ui/badge';
import { Button, ButtonLink, buttonClass } from '@/components/ui/button';
import { Card, Stat } from '@/components/ui/card';
import { DataTable } from '@/components/ui/data-table';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { PageHeader } from '@/components/ui/page-header';
import { Toast } from '@/components/ui/toast';
import { api, newIdempotencyKey, signInOn401, unwrap } from '@/lib/api';
import { ApiError } from '@/lib/errors';
import { can } from '@/lib/permissions';
import {
  bulkDecisionNotice,
  parseAttendeeSearch,
  parseListCursor,
  registrationStateLabel,
  registrationsHref,
  searchResultLabel,
  seatsLabel,
} from '@/lib/registrations';
import { SearchField } from '@/components/ui/search-field';
import { answerText } from '@/lib/registration-export';
import type { components } from '@/lib/api-types';

type Registration = components['schemas']['Registration'];
import { formatInZone } from '@/lib/time';

export const metadata: Metadata = { title: 'Registrations' };

const UUID = /^[0-9a-f-]{36}$/i;
/** Attendees per page: as many as one bulk decision takes (ADR-0066, ADR-0080). */
const PAGE_SIZE = 100;
const NOTICES: Record<string, string> = {
  registration_cancelled: 'Registration cancelled. The attendee has been emailed.',
  waitlist_removed: 'Removed from the waitlist. They have been emailed.',
  registration_promoted: 'They have a seat now and have been emailed their ticket.',
  request_approved: 'Request approved. They are registered and have been emailed their ticket.',
  request_declined: 'Request declined. They have been told by email.',
  export_denied: 'You don’t have permission to download attendee lists.',
  note_saved: 'Note saved. Only staff see it.',
  note_removed: 'Note removed.',
};
const FILTERS = [
  { value: undefined, label: 'All' },
  { value: 'confirmed', label: 'Registered' },
  { value: 'pending', label: 'Requests' },
  { value: 'waitlisted', label: 'Waitlist' },
  { value: 'declined', label: 'Declined' },
  { value: 'cancelled', label: 'Cancelled' },
] as const;

/** Who registered for an event (ADR-0023). Attendee details need registration.manage. */
export default async function RegistrationsPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string; eventId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { orgId, eventId } = await params;
  const sp = await searchParams;
  if (!UUID.test(orgId) || !UUID.test(eventId)) notFound();
  const status =
    sp.status === 'confirmed' ||
    sp.status === 'cancelled' ||
    sp.status === 'waitlisted' ||
    sp.status === 'pending' ||
    sp.status === 'declined'
      ? sp.status
      : undefined;
  const count = (v: unknown) => (typeof v === 'string' && /^\d{1,3}$/.test(v) ? Number(v) : 0);
  const notice =
    sp.notice === 'requests_approved' || sp.notice === 'requests_declined'
      ? bulkDecisionNotice(
          sp.notice === 'requests_approved' ? 'approve' : 'decline',
          count(sp.decided),
          count(sp.skipped),
        )
      : typeof sp.notice === 'string'
        ? NOTICES[sp.notice]
        : undefined;
  // ADR-0069: part of a name, email or staff note; kept across the filters and in the download.
  const q = parseAttendeeSearch(sp.q);
  // ADR-0080: the list comes a page at a time; the cursor marks where this page starts.
  const cursor = parseListCursor(sp.cursor);
  const path = { organizationId: orgId, eventId };
  let org, evt, summary, list;
  let nextCursor: string | null = null;
  try {
    const client = await api();
    org = unwrap(
      await client.GET('/v1/organizations/{organizationId}', {
        params: { path: { organizationId: orgId } },
      }),
    );
    [evt, summary] = await Promise.all([
      client
        .GET('/v1/organizations/{organizationId}/events/{eventId}', { params: { path } })
        .then(unwrap),
      client
        .GET('/v1/organizations/{organizationId}/events/{eventId}/registrations/summary', {
          params: { path },
        })
        .then(unwrap),
    ]);
    if (can(org.role, 'registration.manage')) {
      const page = unwrap(
        await client.GET('/v1/organizations/{organizationId}/events/{eventId}/registrations', {
          params: {
            path,
            query: {
              limit: PAGE_SIZE,
              ...(status ? { status } : {}),
              ...(q ? { q } : {}),
              ...(cursor ? { cursor } : {}),
            },
          },
        }),
      );
      list = page.data;
      nextCursor = page.nextCursor;
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    signInOn401(error, `/orgs/${orgId}/events/${eventId}/registrations`);
  }
  const state = registrationStateLabel(summary.state, summary.waitlist);
  const questions = evt.settings.registration?.questions ?? [];
  const base = `/orgs/${orgId}/events/${eventId}/registrations`;
  // Attendees whose email bounces or was refused (ADR-0043).
  const undelivered = list?.filter((r) => r.emailUndeliverable).length ?? 0;
  // Bulk decisions on the Requests view, when there is more than one to decide (ADR-0066).
  const bulk =
    status === 'pending' && (list?.filter((r) => r.status === 'pending').length ?? 0) > 1;

  return (
    <div className="stack">
      <PageHeader
        breadcrumbs={[
          { label: 'Organizations', href: '/' },
          { label: org.displayName, href: `/orgs/${orgId}` },
          { label: evt.name, href: `/orgs/${orgId}/events/${eventId}` },
          { label: 'Registrations' },
        ]}
        eyebrow={evt.name}
        title="Registrations"
        actions={
          can(org.role, 'attendee.checkin') ? (
            <ButtonLink href={`/orgs/${orgId}/events/${eventId}/check-in`} icon="check">
              Open check-in
            </ButtonLink>
          ) : null
        }
        description={
          <span className="cluster">
            <Badge tone={state.tone} dot>
              Registration {state.label.toLowerCase()}
            </Badge>
            <span>Closes {formatInZone(summary.closesAt, evt.timezone)}</span>
          </span>
        }
      />
      <Toast message={notice} />

      <div className="grid">
        <Stat
          label="Registered"
          value={seatsLabel(summary.confirmed, summary.capacity)}
          hint={summary.capacity ? 'Seats taken' : 'No capacity limit set'}
        />
        {summary.approval || summary.pending > 0 ? (
          <Stat
            label="Requests"
            value={summary.pending}
            hint={summary.approval ? 'Waiting for your decision' : 'Approval is off'}
          />
        ) : null}
        {summary.waitlist || summary.waitlisted > 0 ? (
          <Stat
            label="Waitlist"
            value={summary.waitlisted}
            hint={summary.waitlist ? 'Freed seats go to them in order' : 'Waitlist is off'}
          />
        ) : null}
        <Stat label="Cancelled" value={summary.cancelled} />
        <Stat
          label="Checked in"
          value={summary.checkedIn}
          hint={summary.confirmed > 0 ? `of ${summary.confirmed} registered` : undefined}
        />
        <Stat
          label="Opens"
          value={summary.opensAt ? formatInZone(summary.opensAt, evt.timezone) : 'When published'}
        />
      </div>

      {summary.erased > 0 ? (
        // ADR-0074: the counts above still include them.
        <Notice>
          {summary.erased === 1
            ? 'One person’s details were deleted'
            : `${summary.erased.toLocaleString('en')} people’s details were deleted`}{' '}
          under your organization’s retention setting. They still count in the numbers above but no
          longer appear in the list or downloads.
        </Notice>
      ) : null}

      {!list ? (
        <Notice>
          Only Owners, Admins, Event managers and Registration managers can see attendee details.
        </Notice>
      ) : (
        <Card
          flush
          title="Attendees"
          titleId="attendees-heading"
          actions={
            can(org.role, 'registration.export_pii') && list.length > 0 ? (
              // A plain form POST: the browser downloads the file and stays on this page.
              <form method="post" action={`${base}/export`}>
                {status ? <input type="hidden" name="status" value={status} /> : null}
                {q ? <input type="hidden" name="q" value={q} /> : null}
                <Button type="submit" variant="secondary" size="sm" icon="download">
                  Download CSV
                </Button>
              </form>
            ) : null
          }
        >
          {can(org.role, 'registration.export_pii') ? null : (
            <p className="card__note text-secondary">
              Downloading attendee lists needs Owner, Admin or Registration manager.
            </p>
          )}
          {undelivered > 0 ? (
            <p className="card__note text-secondary">
              {`Email to ${undelivered === 1 ? '1 attendee' : `${undelivered} attendees`} is not being delivered (marked below). Announcements skip them; ask them for another address if you need to reach them.`}
            </p>
          ) : null}
          <form method="get" action={base} className="door-search attendee-search">
            {status ? <input type="hidden" name="status" value={status} /> : null}
            <SearchField
              label="Find an attendee"
              name="q"
              defaultValue={q}
              placeholder="Name, email or staff note"
              maxLength={100}
            />
            <Button type="submit" variant="secondary">
              Search
            </Button>
            {q ? (
              <Link href={registrationsHref(base, { status })} className="filter-link">
                Clear search
              </Link>
            ) : null}
          </form>
          <nav aria-label="Filter registrations" className="cluster filter-links">
            {FILTERS.map((f) => (
              <Link
                key={f.label}
                href={registrationsHref(base, { status: f.value, q })}
                aria-current={status === f.value ? 'page' : undefined}
                className="filter-link"
              >
                {f.label}
              </Link>
            ))}
          </nav>
          {list.length === 0 ? (
            <EmptyState
              icon="users"
              title={
                q
                  ? `No one matches “${q}”`
                  : status === 'waitlisted'
                    ? 'Nobody is waiting'
                    : status === 'pending'
                      ? 'No requests to decide'
                      : status
                        ? 'No registrations here'
                        : 'No registrations yet'
              }
              description={
                q
                  ? 'Search looks in names, email addresses and staff notes, here and in the filter you chose.'
                  : status === 'pending'
                    ? summary.approval
                      ? 'New sign-ups wait here until you approve or decline them.'
                      : 'Turn on approval in the event settings to review each sign-up first.'
                    : status === 'waitlisted'
                      ? summary.waitlist
                        ? 'When the event is full, new sign-ups wait here and get freed seats in order.'
                        : 'Turn on the waitlist in the event settings to let people wait for a seat.'
                      : 'People register on the event’s public page once it is published.'
              }
            />
          ) : (
            <>
              {q ? (
                <p className="card__note text-secondary" role="status">
                  {searchResultLabel(list.length, q, {
                    more: nextCursor !== null,
                    later: cursor !== undefined,
                  })}
                </p>
              ) : null}
              {/* ADR-0066: on the Requests view, several can be approved or declined at once. */}
              {bulk ? (
                <BulkDecideBar
                  organizationId={orgId}
                  eventId={eventId}
                  idempotencyKey={newIdempotencyKey()}
                  confirmed={summary.confirmed}
                  capacity={summary.capacity}
                />
              ) : null}
              <DataTable
                caption="Attendees"
                rows={list}
                rowKey={(r) => r.id}
                columns={[
                  ...(bulk
                    ? [
                        {
                          key: 'select',
                          header: 'Select',
                          hideHeader: true,
                          cell: (r: Registration) => (
                            <input
                              type="checkbox"
                              className="bulk-select"
                              value={r.id}
                              data-bulk-decide=""
                              aria-label={`Select ${r.name}`}
                            />
                          ),
                        },
                      ]
                    : []),
                  {
                    key: 'name',
                    header: 'Name',
                    lead: true,
                    cell: (r) => (
                      <span className="stack-sm">
                        <span className="table__primary wrap-anywhere">{r.name}</span>
                        {/* ADR-0065: the person corrected their own details with their link. */}
                        {/* ADR-0067: staff's private note; the attendee never sees it. */}
                        {r.staffNote ? (
                          <span className="staff-note wrap-anywhere">
                            <span className="visually-hidden">Staff note: </span>
                            {r.staffNote}
                          </span>
                        ) : null}
                        {r.detailsUpdatedAt ? (
                          <span className="text-secondary">
                            Details changed {formatInZone(r.detailsUpdatedAt, evt.timezone)}
                          </span>
                        ) : null}
                        {/* ADR-0082: a paid buyer, and how many of their tickets were used. */}
                        {r.tickets ? (
                          <span className="text-secondary">
                            {r.tickets.total === 0
                              ? 'Tickets refunded'
                              : `${r.tickets.total} paid ${r.tickets.total === 1 ? 'ticket' : 'tickets'}`}
                            {r.tickets.checkedIn > 0 ? `, ${r.tickets.checkedIn} used` : ''}
                          </span>
                        ) : null}
                      </span>
                    ),
                  },
                  {
                    key: 'email',
                    header: 'Email',
                    // ADR-0043: email to this address bounces or was refused. Why is not shown.
                    cell: (r) => (
                      <span className="stack-sm">
                        <span className="wrap-anywhere">{r.email}</span>
                        {r.emailUndeliverable ? (
                          <span>
                            <Badge tone="warning">Email not delivered</Badge>
                          </span>
                        ) : null}
                      </span>
                    ),
                  },
                  ...(questions.length > 0
                    ? [
                        {
                          key: 'answers',
                          header: 'Answers',
                          cell: (r: Registration) => {
                            const answered = questions.filter(
                              (q) => r.answers?.[q.id] !== undefined,
                            );
                            if (answered.length === 0) {
                              return <span className="text-secondary">None</span>;
                            }
                            return (
                              <details className="answers">
                                <summary>
                                  {answered.length} of {questions.length}
                                  <span className="visually-hidden"> answers from {r.name}</span>
                                </summary>
                                <dl>
                                  {answered.map((q) => (
                                    <div key={q.id}>
                                      <dt>{q.label}</dt>
                                      <dd className="wrap-anywhere">
                                        {answerText(q, r.answers?.[q.id])}
                                      </dd>
                                    </div>
                                  ))}
                                </dl>
                              </details>
                            );
                          },
                        },
                      ]
                    : []),
                  {
                    key: 'when',
                    header: 'Registered',
                    cell: (r) => formatInZone(r.createdAt, evt.timezone),
                  },
                  {
                    key: 'status',
                    header: 'Status',
                    cell: (r) =>
                      r.status === 'confirmed' ? (
                        <Badge tone="success" dot>
                          {r.promotedBy ? 'Registered from waitlist' : 'Registered'}
                        </Badge>
                      ) : r.status === 'waitlisted' ? (
                        r.waitlistClosedAt ? (
                          <Badge>Waitlist closed</Badge>
                        ) : (
                          <Badge tone="warning" dot>
                            Waiting
                          </Badge>
                        )
                      ) : r.status === 'pending' ? (
                        <Badge tone="warning" dot>
                          Waiting for approval
                        </Badge>
                      ) : r.status === 'declined' ? (
                        <Badge>Declined</Badge>
                      ) : (
                        <Badge>
                          {r.cancelledBy === 'organizer' ? 'Cancelled by you' : 'Cancelled'}
                        </Badge>
                      ),
                  },
                  {
                    key: 'actions',
                    header: 'Actions',
                    hideHeader: true,
                    align: 'end',
                    cell: (r) => (
                      <span className="cluster row-actions">
                        {r.status === 'confirmed' ? (
                          <CancelRegistrationForm
                            organizationId={orgId}
                            eventId={eventId}
                            registrationId={r.id}
                            name={r.name}
                            idempotencyKey={newIdempotencyKey()}
                          />
                        ) : r.status === 'pending' ? (
                          <span className="cluster row-actions">
                            {(['approve', 'decline'] as const).map((decision) => (
                              <DecideRegistrationForm
                                key={decision}
                                organizationId={orgId}
                                eventId={eventId}
                                registrationId={r.id}
                                name={r.name}
                                decision={decision}
                                idempotencyKey={newIdempotencyKey()}
                                confirmed={summary.confirmed}
                                capacity={summary.capacity}
                              />
                            ))}
                          </span>
                        ) : r.status === 'waitlisted' ? (
                          <span className="cluster row-actions">
                            <PromoteRegistrationForm
                              organizationId={orgId}
                              eventId={eventId}
                              registrationId={r.id}
                              name={r.name}
                              idempotencyKey={newIdempotencyKey()}
                              confirmed={summary.confirmed}
                              capacity={summary.capacity}
                            />
                            <CancelRegistrationForm
                              organizationId={orgId}
                              eventId={eventId}
                              registrationId={r.id}
                              name={r.name}
                              idempotencyKey={newIdempotencyKey()}
                              waitlisted
                            />
                          </span>
                        ) : null}
                        <RegistrationNoteForm
                          organizationId={orgId}
                          eventId={eventId}
                          registrationId={r.id}
                          name={r.name}
                          note={r.staffNote}
                          status={status}
                          idempotencyKey={newIdempotencyKey()}
                        />
                      </span>
                    ),
                  },
                ]}
              />
            </>
          )}
          {nextCursor || cursor ? (
            <nav aria-label="Attendee pages" className="cluster pager">
              {cursor ? (
                <a
                  className={buttonClass({ variant: 'plain' })}
                  href={registrationsHref(base, { status, q })}
                >
                  First page
                </a>
              ) : null}
              {nextCursor ? (
                <a
                  className={buttonClass({ variant: 'secondary' })}
                  href={registrationsHref(base, { status, q, cursor: nextCursor })}
                >
                  Next page
                </a>
              ) : null}
            </nav>
          ) : null}
        </Card>
      )}
    </div>
  );
}
