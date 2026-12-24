-- ADR-0093: a second payment for an order that is already paid. The provider's payment ID tells it
-- from a repeated report of the first. Expand-only.

ALTER TABLE eventhub.ticket_order
  -- The payment that paid this order. Null when the provider did not name it.
  ADD COLUMN provider_payment_id text CHECK (char_length(provider_payment_id) BETWEEN 1 AND 128);

ALTER TABLE eventhub.payment_alert
  -- The payment to return, for a second payment: both share the order's reference.
  ADD COLUMN provider_payment_id text CHECK (char_length(provider_payment_id) BETWEEN 1 AND 128),
  DROP CONSTRAINT payment_alert_kind_check,
  ADD CONSTRAINT payment_alert_kind_check
    CHECK (kind IN ('payment_without_order', 'amount_mismatch', 'checkout_mismatch',
                    'second_payment', 'refund_without_order', 'refund_mismatch',
                    'refund_conflict', 'refund_unanswered')),
  ADD CONSTRAINT payment_alert_second_payment_shape
    CHECK ((kind = 'second_payment') = (provider_payment_id IS NOT NULL));
-- One per payment, ever, however many events report it.
CREATE UNIQUE INDEX payment_alert_second_payment_idx
  ON eventhub.payment_alert (provider, provider_payment_id) WHERE kind = 'second_payment';

-- As in 0044, plus the payment's ID, and one more result: second_payment, when a paid order is paid
-- again by another payment. The order does not change. Unless both payments are named, a second one
-- cannot be told from a repeat, and is ignored as before.
CREATE FUNCTION eventhub.apply_payment_event(
  p_provider text, p_event_id text, p_outcome text, p_reference text, p_checkout_id text,
  p_amount bigint, p_occurred_at timestamptz, p_payment_id text)
  RETURNS TABLE (out_result text, out_order_id uuid, out_organization_id uuid,
                 out_event_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_order eventhub.ticket_order;
    v_result text;
  BEGIN
    IF p_outcome NOT IN ('paid', 'expired', 'failed') THEN
      RAISE EXCEPTION 'apply_payment_event: unknown outcome';
    END IF;
    INSERT INTO eventhub.payment_event (provider, event_id) VALUES (p_provider, p_event_id)
      ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'duplicate'::text, NULL::uuid, NULL::uuid, NULL::uuid;
      RETURN;
    END IF;
    SELECT * INTO v_order FROM eventhub.ticket_order WHERE reference = p_reference FOR UPDATE;
    IF v_order.id IS NULL THEN
      RETURN QUERY SELECT 'unknown_order'::text, NULL::uuid, NULL::uuid, NULL::uuid;
      RETURN;
    END IF;
    IF v_order.provider IS DISTINCT FROM p_provider
       OR v_order.provider_checkout_id IS DISTINCT FROM p_checkout_id THEN
      v_result := 'checkout_mismatch';
    ELSIF p_outcome = 'paid' AND v_order.status IN ('paid', 'needs_review')
          AND p_payment_id <> v_order.provider_payment_id THEN
      v_result := 'second_payment';
    ELSIF v_order.status NOT IN ('awaiting_payment', 'expired', 'failed')
          OR (v_order.status IN ('expired', 'failed') AND p_outcome <> 'paid') THEN
      v_result := 'ignored';
    ELSIF p_outcome = 'paid' AND p_amount <> v_order.amount_rupiah THEN
      UPDATE eventhub.ticket_order
         SET status = 'needs_review', paid_amount_rupiah = p_amount, paid_at = p_occurred_at,
             provider_payment_id = p_payment_id,
             closed_at = NULL, paid_late = now() >= hold_until, updated_at = now()
       WHERE id = v_order.id;
      v_result := 'amount_mismatch';
    ELSIF p_outcome = 'paid' THEN
      -- Money taken counts even after an expiry: the buyer paid, so the order is theirs.
      UPDATE eventhub.ticket_order
         SET status = 'paid', paid_amount_rupiah = p_amount, paid_at = p_occurred_at,
             provider_payment_id = p_payment_id,
             closed_at = NULL, paid_late = now() >= hold_until, updated_at = now()
       WHERE id = v_order.id;
      v_result := CASE WHEN now() >= v_order.hold_until OR v_order.status <> 'awaiting_payment'
                       THEN 'paid_late' ELSE 'paid' END;
    ELSE
      UPDATE eventhub.ticket_order
         SET status = p_outcome, closed_at = p_occurred_at, updated_at = now()
       WHERE id = v_order.id;
      v_result := p_outcome;
    END IF;
    RETURN QUERY SELECT v_result, v_order.id, v_order.organization_id, v_order.event_id;
  END $$;

-- For an API that is still the previous version during a deployment.
CREATE OR REPLACE FUNCTION eventhub.apply_payment_event(
  p_provider text, p_event_id text, p_outcome text, p_reference text, p_checkout_id text,
  p_amount bigint, p_occurred_at timestamptz)
  RETURNS TABLE (out_result text, out_order_id uuid, out_organization_id uuid,
                 out_event_id uuid)
  LANGUAGE sql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT * FROM eventhub.apply_payment_event(p_provider, p_event_id, p_outcome, p_reference,
                                               p_checkout_id, p_amount, p_occurred_at, NULL)
  $$;

-- Raises the alert, in the transaction of the webhook. The order is looked up here: a payment that
-- is the order's own, or an order that is not paid, raises nothing. Returns the alert, or null.
CREATE FUNCTION eventhub.raise_second_payment_alert(p_provider text, p_reference text,
                                                    p_payment_id text, p_amount bigint,
                                                    p_correlation_id text)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_id uuid;
  BEGIN
    INSERT INTO eventhub.payment_alert (kind, organization_id, order_id, provider, reference,
                                        provider_payment_id, expected_amount_rupiah,
                                        reported_amount_rupiah)
    SELECT 'second_payment', o.organization_id, o.id, o.provider, o.reference, p_payment_id,
           o.amount_rupiah, p_amount
      FROM eventhub.ticket_order o
     WHERE o.reference = p_reference AND o.provider = p_provider
       AND o.status IN ('paid', 'needs_review') AND o.provider_payment_id <> p_payment_id
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NOT NULL THEN
      PERFORM eventhub.enqueue_payment_alert(v_id, 'second_payment', 1, p_correlation_id);
    END IF;
    RETURN v_id;
  END $$;

-- The two readers below return one more column, last, which a function cannot gain in place.
-- Callers read columns by name, so the previous version keeps working.
DROP FUNCTION eventhub.payment_alert_details(uuid);
CREATE FUNCTION eventhub.payment_alert_details(p_alert_id uuid)
  RETURNS TABLE (out_kind text, out_organization text, out_provider text, out_reference text,
                 out_expected bigint, out_reported bigint, out_payment_id text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT a.kind, o.display_name, a.provider, a.reference, a.expected_amount_rupiah,
           a.reported_amount_rupiah, a.provider_payment_id
      FROM eventhub.payment_alert a
      LEFT JOIN eventhub.organization o ON o.id = a.organization_id
     WHERE a.id = p_alert_id AND a.resolved_at IS NULL
  $$;

DROP FUNCTION eventhub.platform_payment_alerts(uuid, boolean);
CREATE FUNCTION eventhub.platform_payment_alerts(p_user_id uuid, p_resolved boolean)
  RETURNS TABLE (out_id uuid, out_kind text, out_organization_id uuid, out_organization text,
                 out_event text, out_provider text, out_reference text, out_expected bigint,
                 out_reported bigint, out_raised_at timestamptz, out_resolved_at timestamptz,
                 out_resolved_by text, out_note text, out_payment_id text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  BEGIN
    IF NOT (eventhub.is_platform_staff(p_user_id) AND eventhub.auth_mfa_required(p_user_id)) THEN
      RAISE EXCEPTION 'not platform staff' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN QUERY
      SELECT a.id, a.kind, a.organization_id, o.display_name, e.name, a.provider, a.reference,
             a.expected_amount_rupiah, a.reported_amount_rupiah, a.raised_at, a.resolved_at,
             u.email, a.resolution_note, a.provider_payment_id
        FROM eventhub.payment_alert a
        LEFT JOIN eventhub.organization o ON o.id = a.organization_id
        LEFT JOIN eventhub.ticket_order t ON t.id = a.order_id
        LEFT JOIN eventhub.event e ON e.id = t.event_id
        LEFT JOIN eventhub.app_user u ON u.id = a.resolved_by
       WHERE (a.resolved_at IS NOT NULL) = p_resolved
       ORDER BY CASE WHEN p_resolved THEN NULL ELSE a.raised_at END,
                a.resolved_at DESC, a.id
       LIMIT CASE WHEN p_resolved THEN 50 ELSE 200 END;
  END $$;

REVOKE ALL ON FUNCTION eventhub.apply_payment_event(text, text, text, text, text, bigint,
                                                    timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.raise_second_payment_alert(text, text, text, bigint, text)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.payment_alert_details(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.platform_payment_alerts(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.apply_payment_event(text, text, text, text, text, bigint,
                                                       timestamptz, text) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.raise_second_payment_alert(text, text, text, bigint, text)
  TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.payment_alert_details(uuid) TO eventhub_worker;
GRANT EXECUTE ON FUNCTION eventhub.platform_payment_alerts(uuid, boolean) TO eventhub_app;
