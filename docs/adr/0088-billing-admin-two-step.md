# ADR-0088: The two-step requirement covers Billing admins

- Status: accepted; built
- Date: 2026-12-23
- Amends: ADR-0024 (required for Owners and Admins only)

## Context

An organization can require two-step verification for its Owners and Admins (ADR-0024). Since
ADR-0087 Billing admins can open events, see buyers' names and email addresses, and send money
back from the admin app. A stolen Billing admin password was therefore worth more than the
requirement assumed, and an organization could not ask for more.

## Decision

The existing setting now covers **Owners, Admins and Billing admins**. There is still one switch,
off by default, and its API name stays `requireMfaForAdmins`.

- The rule is one list, `MFA_ENFORCED_ROLES` in the kernel. The shared tenant guard reads it on
  every request, so events, orders, refunds and billing details are all closed to a Billing admin
  without two-step verification, and open again as soon as it is on.
- They are held at the same explanation page, counted on the Team and Settings pages, and the
  reminder email tells them what is blocked.
- Audit entries read "Required two-step verification for administrator roles", which is true for
  entries written before and after this change.

## Alternatives

- **A separate switch for Billing admins.** More choice, but one more setting to understand, and
  no good reason to require it from Admins, who cannot refund, and not from those who can.
- **Require it from every Billing admin, always.** Stronger, but Owners are not held to that either.

## Consequences

- **Organizations that already require it:** their Billing admins without two-step verification are
  held out from the moment this is released, until they set it up (about a minute). The Team page
  lists them. Nobody is emailed automatically: an Owner or Admin can send the reminder first.
- Event and Registration managers can also see buyers, but cannot move money. They stay outside.

## Tests

- Unit: the exact roles; the admin app's copy of the list matches the kernel's rule for every role.
- Integration: a Billing admin refused events, orders, the seller account, billing changes and
  refunds; a started but unconfirmed setup does not count; access returns when it is on; the
  reminder says what is blocked.
- Browser: a Billing admin is held at the explanation page.
