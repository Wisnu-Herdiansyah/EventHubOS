-- ADR-0098: staff say whether a second payment went back, and the buyer hears when it did.
-- Expand-only.

ALTER TABLE eventhub.payment_alert
  -- What staff answered for a second payment; null for other kinds, and for those handled before.
  ADD COLUMN money_returned boolean,
  ADD CONSTRAINT payment_alert_money_returned_shape
    CHECK (money_returned IS NULL
           OR (kind = 'second_payment' AND resolved_by IS NOT NULL));

-- Staff: as platform_resolve_payment_alert with four arguments (0049), which the previous API
-- version still calls, plus the answer a second payment needs. When the money went back, the
-- organization's audit log says so and the buyer's email is queued, in the same transaction.
-- Further outcomes: answer_missing, answer_not_expected; both change nothing.
CREATE FUNCTION eventhub.platform_resolve_payment_alert(p_user_id uuid, p_alert_id uuid,
                                                        p_note text, p_money_returned boolean,
                                                        p_correlation_id text)
  RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_alert eventhub.payment_alert;
    v_outcome text;
  BEGIN
    IF NOT (eventhub.is_platform_staff(p_user_id) AND eventhub.auth_mfa_required(p_user_id)) THEN
      RAISE EXCEPTION 'not platform staff' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT * INTO v_alert FROM eventhub.payment_alert WHERE id = p_alert_id FOR UPDATE;
    IF v_alert.resolved_at IS NULL THEN
      IF v_alert.kind = 'second_payment' AND p_money_returned IS NULL THEN
        RETURN 'answer_missing';
      END IF;
      IF v_alert.kind <> 'second_payment' AND p_money_returned IS NOT NULL THEN
        RETURN 'answer_not_expected';
      END IF;
    END IF;
    v_outcome := eventhub.platform_resolve_payment_alert(p_user_id, p_alert_id, p_note,
                                                         p_correlation_id);
    IF v_outcome <> 'resolved' OR p_money_returned IS NULL THEN
      RETURN v_outcome;
    END IF;
    UPDATE eventhub.payment_alert SET money_returned = p_money_returned WHERE id = p_alert_id;
    IF p_money_returned THEN
      INSERT INTO eventhub.audit_event
        (organization_id, actor_type, actor_id, action, target_type, target_id, correlation_id,
         metadata)
      VALUES (v_alert.organization_id, 'platform_support', p_user_id,
              'ticket_order.second_payment_returned', 'ticket_order', v_alert.order_id,
              p_correlation_id, jsonb_build_object('amountRupiah', v_alert.reported_amount_rupiah));
      INSERT INTO eventhub.outbox_event
        (id, organization_id, event_type, schema_version, aggregate_type, aggregate_id, actor_type,
         correlation_id, payload, occurred_at)
      VALUES (gen_random_uuid(), v_alert.organization_id, 'ticket_order.second_payment_returned', 1,
              'ticket_order', v_alert.order_id, 'system', p_correlation_id,
              jsonb_build_object('alertId', p_alert_id), now());
    END IF;
    RETURN 'resolved';
  END $$;

-- Worker: who to tell that a second payment went back. Nothing unless staff said so, or once the
-- buyer's name and email are removed (0053).
CREATE FUNCTION eventhub.second_payment_returned_details(p_alert_id uuid, p_organization_id uuid)
  RETURNS TABLE (out_email text, out_name text, out_event_name text, out_amount bigint,
                 out_reference text, out_tickets_work boolean)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT d.* FROM eventhub.payment_alert a
     CROSS JOIN LATERAL eventhub.second_payment_details(a.id, p_organization_id) d
     WHERE a.id = p_alert_id AND a.money_returned
  $$;

-- As order_second_payments (0054), which the previous API version still calls, plus whether the
-- money went back: null while open, and for those handled before.
CREATE FUNCTION eventhub.order_second_payments_v2(p_order_id uuid)
  RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'amountRupiah', a.reported_amount_rupiah,
             'receivedAt', to_char(a.raised_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'handled', a.resolved_at IS NOT NULL,
             'returned', a.money_returned) ORDER BY a.raised_at, a.id), '[]'::jsonb)
      FROM eventhub.payment_alert a
     WHERE a.order_id = p_order_id AND a.kind = 'second_payment'
       AND a.organization_id = eventhub.current_organization_id()
  $$;

-- As 0052, plus staff's answer. Its return type changes, so it is replaced.
DROP FUNCTION eventhub.platform_payment_alerts(uuid, boolean);
CREATE FUNCTION eventhub.platform_payment_alerts(p_user_id uuid, p_resolved boolean)
  RETURNS TABLE (out_id uuid, out_kind text, out_organization_id uuid, out_organization text,
                 out_event text, out_provider text, out_reference text, out_expected bigint,
                 out_reported bigint, out_raised_at timestamptz, out_resolved_at timestamptz,
                 out_resolved_by text, out_note text, out_payment_id text,
                 out_money_returned boolean)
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
             u.email, a.resolution_note, a.provider_payment_id, a.money_returned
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

REVOKE ALL ON FUNCTION eventhub.platform_resolve_payment_alert(uuid, uuid, text, boolean, text)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.second_payment_returned_details(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.order_second_payments_v2(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.platform_payment_alerts(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.platform_resolve_payment_alert(uuid, uuid, text, boolean, text)
  TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.second_payment_returned_details(uuid, uuid) TO eventhub_worker;
GRANT EXECUTE ON FUNCTION eventhub.order_second_payments_v2(uuid) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.platform_payment_alerts(uuid, boolean) TO eventhub_app;
