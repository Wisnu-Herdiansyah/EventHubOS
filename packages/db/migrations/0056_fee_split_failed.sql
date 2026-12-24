-- ADR-0097: the buyer paid, but the provider could not move EventHub's fee out of the organizer's
-- account. Staff get an alert (0049). Expand-only.

ALTER TABLE eventhub.payment_alert
  DROP CONSTRAINT payment_alert_kind_check,
  ADD CONSTRAINT payment_alert_kind_check
    CHECK (kind IN ('payment_without_order', 'amount_mismatch', 'checkout_mismatch',
                    'second_payment', 'fee_split_failed', 'refund_without_order',
                    'refund_mismatch', 'refund_conflict', 'refund_unanswered')),
  -- The payment's ID: always for a second payment, when known for a failed fee split.
  DROP CONSTRAINT payment_alert_second_payment_shape,
  ADD CONSTRAINT payment_alert_payment_id_shape
    CHECK (CASE kind WHEN 'second_payment' THEN provider_payment_id IS NOT NULL
                     WHEN 'fee_split_failed' THEN true
                     ELSE provider_payment_id IS NULL END),
  -- A split may be of a payment whose order is not here.
  DROP CONSTRAINT payment_alert_check,
  ADD CONSTRAINT payment_alert_order_shape
    CHECK (kind IN ('payment_without_order', 'refund_without_order', 'fee_split_failed')
           OR (organization_id IS NOT NULL AND order_id IS NOT NULL));

CREATE INDEX ticket_order_provider_payment_idx
  ON eventhub.ticket_order (provider, provider_payment_id)
  WHERE provider_payment_id IS NOT NULL;

-- Records the report once and raises the alert, in the transaction of the webhook. The order is
-- found by our reference, or else by the payment that paid it; the expected amount is the order's
-- own fee. Without an order the alert is still raised. No row for a repeated report.
CREATE FUNCTION eventhub.raise_fee_split_alert(p_provider text, p_event_id text, p_reference text,
                                               p_payment_id text, p_amount bigint,
                                               p_correlation_id text)
  RETURNS TABLE (out_alert_id uuid, out_order_id uuid, out_organization_id uuid, out_event_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_order eventhub.ticket_order;
    v_id uuid;
  BEGIN
    INSERT INTO eventhub.payment_event (provider, event_id) VALUES (p_provider, p_event_id)
      ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
      RETURN;
    END IF;
    SELECT * INTO v_order FROM eventhub.ticket_order
     WHERE provider = p_provider AND reference = p_reference;
    IF v_order.id IS NULL THEN
      SELECT * INTO v_order FROM eventhub.ticket_order
       WHERE provider = p_provider AND provider_payment_id = p_payment_id
       ORDER BY created_at LIMIT 1;
    END IF;
    INSERT INTO eventhub.payment_alert (kind, organization_id, order_id, provider, reference,
                                        provider_payment_id, expected_amount_rupiah,
                                        reported_amount_rupiah)
    VALUES ('fee_split_failed', v_order.organization_id, v_order.id, p_provider,
            coalesce(v_order.reference, p_reference, p_payment_id), p_payment_id,
            v_order.platform_fee_rupiah, p_amount)
    RETURNING id INTO v_id;
    PERFORM eventhub.enqueue_payment_alert(v_id, 'fee_split_failed', 1, p_correlation_id);
    RETURN QUERY SELECT v_id, v_order.id, v_order.organization_id, v_order.event_id;
  END $$;

REVOKE ALL ON FUNCTION eventhub.raise_fee_split_alert(text, text, text, text, bigint, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.raise_fee_split_alert(text, text, text, text, bigint, text)
  TO eventhub_app;
