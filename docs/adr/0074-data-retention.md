# ADR-0074: Data retention: organizers choose how long attendee data is kept

- Status: accepted; built (periods to be confirmed by a lawyer before general availability)
- Date: 2026-11-26
- Closes: D9 (retention schedules)

## Context

EventHub keeps attendee personal data (names, email addresses, answers, staff notes), records
needed to run the system (outbox, idempotency), invitations, and an audit log. Nothing is
deleted on a schedule today. Indonesia's PDP law is in force, and its implementing regulation
(GR 33/2026) takes effect on 16 January 2027. Among other things, it asks for a written
retention policy and for personal data to be kept only as long as needed
([RSM](https://www.rsm.global/indonesia/en/node/439),
[DFDL](https://www.dfdl.com/insights/content-hub/articles/indonesia-personal-data-protection-law-gr-33-2026/)).
This ADR is a product decision, **not legal advice**. A lawyer confirms the periods before
general availability. Decided with the product owner on 2026-11-26.

## Decision

### Attendee personal data: the organizer chooses

Each organization chooses how long attendee personal data is kept after an event ends: **3, 6,
12 or 24 months**. The default for an organization that has not chosen is **12 months**.

- When the period passes, a sweep removes names, email addresses, answers, staff notes and
  link tokens from that event's registrations. It keeps only what reports need: status, the
  times, and checked in or not. Anonymous counts stay.
- Changing the setting applies to every event from then on, including past ones.
- Cancelled events and archived events follow the same rule, counted from the event's end.

### Platform records: fixed periods

| Record                                | Kept                                                 |
| ------------------------------------- | ---------------------------------------------------- |
| Audit log                             | 24 months, then deleted                              |
| Outbox events, once processed         | 30 days                                              |
| Idempotency records                   | 30 days                                              |
| Invitations, once expired or accepted | 30 days                                              |
| Suppressed address, bounce            | 12 months after the last bounce; 30 days once lifted |
| Suppressed address, spam complaint    | 24 months after the last complaint                   |
| Email provider event IDs (no address) | 30 days                                              |

The suppression periods were decided with the product owner on 2026-12-06 (migration `0043`).
After them, mail to the address is tried again: a bounce that still bounces is suppressed anew,
and a person who still does not want the mail can complain again. A spam complaint is respected
twice as long as a bounce because it is an explicit request.

The audit log has no tenant foreign key (ADR-0004), so it can outlive an organization's purge
within these 24 months. Audit entries already hold no attendee details (ADR-0067, ADR-0069).

## Built

- **Migration `0040`.**
  - `organization.attendee_retention_months` is 3, 6, 12 or 24, with 12 as the default.
  - `registration.personal_data_erased_at` marks an erased registration. A check keeps erased rows
    free of name, email address, answers, staff note and link tokens, and keeps every other row's
    name and address set.
  - Relaxing `NOT NULL` on name and email is expand-only.
- **The setting.** `PATCH /v1/organizations/{id}` takes `attendeeRetentionMonths` and needs
  `organization.manage` (Owners and Admins). The audit entry records the old and new period,
  because a shorter period erases data sooner. The admin shows it as "Attendee data" in
  organization settings; Billing admins see it read-only.
- **Erasing attendee data.** The worker calls `retention_erase_attendee_data` every sweep
  interval.
  - **When:** an event whose `ends_at` plus the organization's period has passed. Cancelled and
    archived events follow the same rule, counted from the end.
  - **Erased:** names, email addresses, answers, staff notes, cancel and feedback link tokens, and
    feedback comments.
  - **Kept:** status, times, check-in and ratings, so reports and counts are unchanged.
  - **Audit:** one `retention.attendee_data_erased` entry per event (actor `system`, counts and
    period only).
  - **Changing the setting** applies to past events on the next pass.
  - **No race with a change** (migration `0041`): the sweep share-locks each organization row
    it reads. If an Owner's change to the period is in progress, the sweep waits and checks the
    period again once the change is committed. A change started after the sweep waits for the
    sweep instead. Found by automated review after merge, and tested.
- **Erased registrations stay out of everything that names people.**
  - Attendee list, CSV export, check-in list and ticket lookup, notes, cancelling, approving,
    declining and promoting all answer 404 for them.
  - They count in the registration summary, which reports how many were erased (`erased`); the
    admin explains it on the attendees page.
  - New announcements and event-cancellation notices leave them out, and an announcement already
    being delivered skips them.
  - The waitlist-closing and feedback-request sweeps never pick them.
- **Platform records.** The same pass calls `retention_purge_platform_records`, which writes a
  `retention.platform_records_purged` audit entry with counts.
  - Published outbox events and the consumers' dedupe ledger go after 30 days. Dead outbox events
    are kept for an operator.
  - Idempotency records go 30 days after creation, once expired.
  - Accepted, revoked or lapsed invitations go 30 days after they closed.
  - Audit entries go after 24 months.
  - Suppressed addresses (migration `0043`): a bounce 12 months after the last bounce, or 30 days
    after a later delivery lifted it, whichever comes first; a spam complaint 24 months after the
    last complaint. The provider's event IDs, kept only to ignore retried webhooks, go after 30
    days. The audit entry gives counts (`suppressedBounces`, `suppressedComplaints`,
    `emailFeedbackEvents`), never an address.
- **The audit log stays append-only.** A new trigger allows a delete only inside the retention
  function's own transaction, and only for entries older than 24 months. No runtime role holds
  DELETE on the table. The migrator itself is refused outside the function.
- **Tests.** `tests/e2e/data-retention.int.test.ts` covers:
  - the setting: default, values, permission, another organization, audit;
  - erasure and what is kept;
  - each organization's own period, and changes applying to past events;
  - lists, exports, check-in, notes, cancel, approve, decline, promote and announcements;
  - the erased-row shape;
  - every platform purge and what it keeps, including each suppression boundary (11 and 13
    months, lifted 20 and 40 days ago, complaints at 13, 23 and 25 months);
  - a forgotten address is emailed again while a remembered complaint is still skipped;
  - the audit guard;
  - runtime roles refused.

  All 32 mutations of the SQL and API rules were caught. One test found that promoting an erased
  waitlist place was not refused; that is fixed. The browser test (`org-settings.spec.ts`)
  covers the setting, the read-only view and the attendees-page notice.

  For migration `0043`, 15 mutations of the suppression rules were tried and 13 were caught. One
  survivor showed a redundant condition, which was removed. The other (dropping
  `reason = 'complaint'` from the complaint delete) changes nothing: any bounce older than 24
  months is already past the 12-month rule.

## Still open

- The lawyer's confirmation of the periods, and the written retention policy page for organizers
  and attendees.
- The suppression periods (above) are part of the lawyer's review too.
- Backups keep erased data for up to 7 days (ADR-0073).

- Ticket orders have their own periods (ADR-0086).

## Consequences

- Organizers who run a yearly event and want last year's list choose 24 months.
- Deleted personal data cannot be restored from EventHub, apart from backups within 7 days
  (ADR-0073).
