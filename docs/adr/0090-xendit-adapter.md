# ADR-0090: Xendit adapter, built from its documentation, off until verified

- Status: accepted; built against a simulation, **not yet run against Xendit**
- Date: 2026-12-23
- Builds on: ADR-0070 (provider and port), ADR-0081 (orders), ADR-0083 (refunds), ADR-0089 (alerts)
- Threat model: T105

## Context

ADR-0070 chose Xendit xenPlatform and asked for the adapter to be built against its test mode. No
working test key was available, and the product owner chose to go on without that test. Xendit's
documentation (read 2026-12-23) describes the API in detail but leaves some behaviour open.

## Decision

`XenditPaymentGateway` (`apps/api/src/adapters/xendit-payment-gateway.ts`) follows the documentation
and is tested against a simulation of it. **Configuration refuses it in staging and production**, and
accepts only a test mode secret key (`xnd_development_…`), until it has passed the gateway contract
against Xendit itself.

| Port           | Xendit                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------ |
| Seller account | `POST /v3/accounts`; `LIVE` is active, anything else pending                               |
| Checkout       | `POST /sessions` (Payment Session, hosted page) with `for-user-id`                         |
| Platform fee   | a flat split rule to the platform account, one per distinct fee, sent as `with-split-rule` |
| Paid, expired  | `payment_session.completed`, `payment_session.expired`                                     |
| Failed         | never: `payment.failure` is one attempt, and the buyer may try again in the same session   |
| Refund         | session → payment ID → look for our reference → `POST /v3/refunds`                         |
| Refund outcome | `refund.succeeded`, `refund.failed`                                                        |

### Where Xendit differs from the port

- **Webhooks are not signed.** They carry a fixed token (`x-callback-token`), compared in constant
  time. There is no signed time, and retries go on for 24 hours, so the 5-minute age rule does not
  apply. The body holds no event ID, so one is made from the event name and the session or refund ID:
  a retry has the same one and is recorded once.
- **A reference may not be unique.** The documentation promises neither one session per reference nor
  one account per organization. EventHub now reuses the payment page and the account it has stored,
  and asks Xendit only when it has none. A session whose answer was lost is never shown to a buyer.
- **The fee is not returned on refund**, and Xendit's migration guide says transfers between accounts
  pause from 1 February 2027. `REFUND_PLATFORM_FEE=return` is therefore refused with Xendit; `keep`
  works. The organizer's account pays the whole refund.
- **An unclear refund stays unclear.** Only answers that mean "no" mark a refund failed. "Amount
  exceeded" or "in progress" may mean the money has moved, so the refund stays open, can be asked for
  again under the same reference, and raises an alert after a day.
- **Not every payment can be refunded.** Bank virtual accounts, Alfamart, Indomaret and AstraPay
  cannot; QRIS and DANA allow 30 days, OVO 14. Those orders are marked "Repay directly" (ADR-0091).

The buyer's name and address are not sent to Xendit; a one-time session does not require them.

### Configuration

`PAYMENT_GATEWAY=xendit` with `XENDIT_SECRET_KEY` and `XENDIT_WEBHOOK_TOKEN` (secrets) and
`XENDIT_PLATFORM_ACCOUNT_ID`.

## To verify in Xendit's test mode before allowing staging

1. The key's permissions; that a sub-account can take each payment method.
2. A second session under a used reference, and a refund under a used reference.
3. That `payment_id` is set on a completed session, and which webhooks a sub-account sends to the
   platform's address, with which token.
4. A payment close to the session's expiry, and whether a session can be paid twice. If so, how the
   second payment is reported: a completed session with another `payment_id` raises an alert, a
   `payment.capture` alone does not (ADR-0093).
5. The fee split, including when the payment method's own fee leaves too little for it; that
   `split.payment` is sent to the platform's address, and which `payment_id` and
   `payment_reference_id` it carries (ADR-0097).
6. The 1-day and 7-day limits for silent refunds against real refund times.

## Not decided

- Which payment methods to offer: all are offered now, including those that cannot be refunded.
- Live onboarding: the organizer's legal form is required and cannot be changed later. Test mode
  accepts only `CORPORATION`, which is what is sent.

## Tests

The shared contract runs against the simulation, with four named differences (`traits`). Adapter unit
tests cover headers, lost answers, refusals and unreadable webhooks. An integration test sells,
delivers a webhook twice, and refunds through the API and database. None of this shows that Xendit
behaves as documented.

## Sources

- [Create a session](https://docs.xendit.co/apidocs/create-session),
  [session webhook](https://docs.xendit.co/apidocs/webhook-notification-sent-defined-webhook-url-updates-payment-session)
- [Create a refund](https://docs.xendit.co/apidocs/create-a-refund),
  [refund webhook](https://docs.xendit.co/apidocs/refund-webhook-notification)
- [Split payments](https://docs.xendit.co/docs/split-payments),
  [webhook behavior](https://docs.xendit.co/apidocs/webhook-behavior)
- [XenPlatform V3 migration guide](https://docs.xendit.co/docs/xenplatform-v3-api-migration-guide),
  [available payment methods](https://docs.xendit.co/docs/available-payment-methods)
