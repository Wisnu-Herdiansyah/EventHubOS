# ADR-0091: Say when a payment can never be refunded through the provider

- Status: accepted; built
- Date: 2026-12-24
- Builds on: ADR-0083 (refunds), ADR-0084 (cancelled events), ADR-0090 (Xendit)

## Context

With Xendit, payments by bank virtual account, Alfamart, Indomaret or AstraPay cannot be refunded,
and other methods have a time limit. The organizer saw only "the payment provider refused it", next
to a Refund button that could never work. "Refund everyone" asked again in every run and never
finished.

## Decision

- **A reason of its own.** `RefundRefused('not_refundable')`: the provider can never refund this
  payment. The Xendit adapter uses it for `REFUND_NOT_SUPPORTED` and `INELIGIBLE_TRANSACTION`. Other
  refusals stay `refused`, and unclear answers stay open (ADR-0090). Migration `0050` allows the new
  value.
- **The order says what to do.** It is marked "Repay directly", explains why, and says no money was
  sent back. It no longer offers a refund: a second try cannot work, and one that did after the
  organizer had repaid the buyer would pay them twice.
- **"Refund everyone" sets these orders aside.** They are counted under "Repay directly" with their
  total, not under "To refund", and later runs do not ask again.

EventHub learns this only by asking for the refund. The payment webhook it uses is not documented to
say how the buyer paid, so there is no warning beforehand.

## Limits

- **EventHub does not record a direct repayment** (changed by ADR-0092). The order stays paid, its tickets still work and
  its seats stay sold. The notice says so. Recording it would stop the tickets on the organizer's word
  that the buyer was repaid, which is a decision of its own.
- `INELIGIBLE_TRANSACTION` is documented only as "not eligible for a refund". Whether Xendit also
  sends it for a passing cause is to be verified with the rest of ADR-0090.
- The buyer is not emailed about a refund that did not go through, as before.

## Tests

Adapter codes, the text, counts and repeated runs (integration), and the organizer's screens in a
browser. The in-memory gateway answers `not_refundable` for a payment of exactly Rp 13.000.
