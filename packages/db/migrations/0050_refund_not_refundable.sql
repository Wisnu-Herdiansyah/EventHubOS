-- ADR-0091: a refund the provider can never make, because of how the buyer paid or because its
-- time limit has passed, is told apart from one it refused this time. The organizer repays the
-- buyer directly. Expand-only: every reason stored so far stays valid.
ALTER TABLE eventhub.ticket_refund DROP CONSTRAINT ticket_refund_failure_reason_check;
ALTER TABLE eventhub.ticket_refund ADD CONSTRAINT ticket_refund_failure_reason_check
  CHECK (failure_reason IN ('insufficient_balance', 'refused', 'provider_failed',
                            'not_refundable'));
