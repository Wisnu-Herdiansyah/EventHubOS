# Platform staff runbook (ADR-0045)

Who may run this: operators with the migrator database credentials.

## Add a staff member

1. The person signs up for an EventHub account (or uses their existing one) with their work
   email.
2. Run, with `EVENTHUB_ENV` and `DATABASE_MIGRATOR_URL` set (on staging, use `scripts/staging/operator.sh` instead; `staging-deploy.md`, step 7):

   ```bash
   pnpm platform:staff grant person@example.com --by "Your Name"
   ```

   It prints `granted`, or `unchanged` if they already are staff.

3. They turn on two-step verification in their account. Until then the Platform page shows only
   that instruction, and support access does not work for them.

## Remove a staff member

```bash
pnpm platform:staff revoke person@example.com --by "Your Name"
```

This takes effect on their next request, including any organization they were viewing under
support access.

## Check who changed staff

Platform-level audit entries `platform.staff_granted` and `platform.staff_revoked` (no
organization), with the operator's name in `metadata.operator`.

## Helping an organization

1. Ask an Owner or Admin to turn on **Settings → Support access** for the time you need (at most
   3 days).
2. Open **Platform**: the organization's name becomes a link while access lasts.
3. Everything you open is in the organization's audit log. You cannot change anything or see
   attendee details. If the work needs either, the organization does it themselves.
4. Ask them to turn access off when you are done; otherwise it ends on its own.

## Email not arriving for someone

**Platform → Email delivery**: look up the address.

- **Bounce:** lift it once the person confirms their mailbox works. The next email that is
  delivered also lifts it on its own.
- **Complaint:** the person marked an EventHub email as spam. Staff do not lift complaints.
  Emails the person asks for themselves (password reset, sign-up confirmation) still go.

## Payment alerts (ADR-0089)

**Platform → Payment alerts** lists payments and refunds that need a person. Each says what to do.

1. Find the payment or refund at the payment provider by its reference. For **Order paid twice**, use
   the payment ID instead: both payments have the same reference, and only the second goes back.
   The buyer already knows that EventHub is looking into it (ADR-0094), and the organizer sees it on
   the order, and later that you dealt with it, but not your note (ADR-0095).
   For **EventHub fee not received**, also use the payment ID: the buyer has paid, but the fee stayed
   in the organizer's account (ADR-0097). Look up why at the provider, then settle it with the
   organizer.
2. Sort the money out there, or ask the organizer to refund the order from its Tickets page.
3. Choose **Mark as handled** and write what was done. Leave out buyers' names and addresses.
   For **Order paid twice**, also say whether the payment was returned. Choose **Yes** only once the
   provider shows the refund: the buyer is emailed at once, and this cannot be undone (ADR-0098).

Marking an alert as handled moves no money. Wrong amounts and unanswered refunds close themselves
once the refund goes through. Every current staff member with two-step verification is emailed
about new alerts, so make sure at least one is set up before taking real payments.
