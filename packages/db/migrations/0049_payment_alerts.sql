-- ADR-0089: payments and refunds that need a person at EventHub. Expand-only.
-- eventhub:allow-destructive ADR-0089 alerts dealt with more than 10 years ago are deleted by the worker's pass, inside the reviewed SECURITY DEFINER function only.
--
-- Until now these were only audit entries nobody was told about. Each becomes an alert that
-- platform staff see on the Platform page and hear about by email, until one of them says what
-- was done. An alert holds amounts and the provider's reference, never the buyer.

CREATE TABLE eventhub.payment_alert (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                    text NOT NULL
                            CHECK (kind IN ('payment_without_order', 'amount_mismatch',
                                            'checkout_mismatch', 'refund_without_order',
                                            'refund_mismatch', 'refund_conflict',
                                            'refund_unanswered')),
  -- Null when no order here matches, so no organization is known.
  organization_id         uuid REFERENCES eventhub.organization (id),
  -- Not foreign keys: an alert outlives an order deleted by retention (ADR-0086).
  order_id                uuid,
  refund_id               uuid,
  provider                text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{1,31}$'),
  reference               text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 128),
  expected_amount_rupiah  bigint,
  -- What the provider reported; null when it has said nothing.
  reported_amount_rupiah  bigint,
  raised_at               timestamptz NOT NULL DEFAULT now(),
  resolved_at             timestamptz,
  -- Null on a resolved alert: it settled itself.
  resolved_by             uuid REFERENCES eventhub.app_user (id),
  resolution_note         text CHECK (char_length(resolution_note) BETWEEN 1 AND 500),
  CHECK (kind IN ('payment_without_order', 'refund_without_order')
         OR (organization_id IS NOT NULL AND order_id IS NOT NULL)),
  CHECK (resolved_at IS NOT NULL OR (resolved_by IS NULL AND resolution_note IS NULL)),
  CHECK (resolved_by IS NULL OR resolution_note IS NOT NULL)
);
CREATE INDEX payment_alert_open_idx ON eventhub.payment_alert (raised_at)
  WHERE resolved_at IS NULL;
CREATE INDEX payment_alert_order_idx ON eventhub.payment_alert (order_id)
  WHERE resolved_at IS NULL;
-- One per refund, ever: once a person has dealt with it, the same silence is not news.
CREATE UNIQUE INDEX payment_alert_unanswered_idx ON eventhub.payment_alert (refund_id)
  WHERE kind = 'refund_unanswered';
ALTER TABLE eventhub.payment_alert ENABLE ROW LEVEL SECURITY;
ALTER TABLE eventhub.payment_alert FORCE ROW LEVEL SECURITY;
-- No policies or grants: the runtime roles reach it only through the functions below.

-- Internal: tells staff, in the caller's transaction. Never called by a role.
CREATE FUNCTION eventhub.enqueue_payment_alert(p_alert_id uuid, p_kind text, p_count integer,
                                               p_correlation_id text)
  RETURNS void
  LANGUAGE sql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    INSERT INTO eventhub.outbox_event
      (id, organization_id, event_type, schema_version, aggregate_type, aggregate_id, actor_type,
       correlation_id, payload, occurred_at)
    VALUES (gen_random_uuid(), NULL, 'platform.payment_alert_raised', 1, 'payment_alert',
            p_alert_id, 'system', p_correlation_id,
            jsonb_build_object('alertId', p_alert_id, 'kind', p_kind, 'count', p_count), now())
  $$;

-- Raises an alert for a verified webhook, in the transaction that applies it. The order, the
-- organization and the expected amount are looked up here, never taken from the caller, and a
-- report that does not fit the kind raises nothing. Returns the alert, or null.
CREATE FUNCTION eventhub.raise_payment_alert(p_kind text, p_provider text, p_reference text,
                                             p_amount bigint, p_correlation_id text)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_order eventhub.ticket_order;
    v_refund eventhub.ticket_refund;
    v_id uuid;
  BEGIN
    IF p_kind IN ('refund_without_order', 'refund_mismatch', 'refund_conflict') THEN
      SELECT * INTO v_refund FROM eventhub.ticket_refund WHERE reference = p_reference;
      SELECT * INTO v_order FROM eventhub.ticket_order WHERE id = v_refund.order_id;
    ELSIF p_kind IN ('payment_without_order', 'amount_mismatch', 'checkout_mismatch') THEN
      SELECT * INTO v_order FROM eventhub.ticket_order WHERE reference = p_reference;
    ELSE
      RAISE EXCEPTION 'raise_payment_alert: unknown kind';
    END IF;
    IF (p_kind IN ('payment_without_order', 'refund_without_order')) <> (v_order.id IS NULL) THEN
      RETURN NULL;
    END IF;
    INSERT INTO eventhub.payment_alert (kind, organization_id, order_id, refund_id, provider,
                                        reference, expected_amount_rupiah, reported_amount_rupiah)
    VALUES (p_kind, v_order.organization_id, v_order.id, v_refund.id, p_provider, p_reference,
            coalesce(v_refund.amount_rupiah, v_order.amount_rupiah), p_amount)
    RETURNING id INTO v_id;
    PERFORM eventhub.enqueue_payment_alert(v_id, p_kind, 1, p_correlation_id);
    RETURN v_id;
  END $$;

-- Worker: raises an alert for each refund the provider has been silent about: a day when it never
-- took the request, a week when it did and has not said how it ended. Staff get one email for the
-- whole pass. Also forgets alerts dealt with 10 years ago, as long as the amounts themselves are
-- kept (ADR-0086). Returns how many were raised.
CREATE FUNCTION eventhub.payment_alert_pass(p_limit integer)
  RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_ids uuid[];
  BEGIN
    DELETE FROM eventhub.payment_alert WHERE resolved_at < now() - interval '10 years';
    WITH due AS (
      -- Locked, so a refund settling now waits, then closes the alert raised here.
      SELECT f.id, f.organization_id, f.order_id, f.reference, f.amount_rupiah, o.provider
        FROM eventhub.ticket_refund f
        JOIN eventhub.ticket_order o ON o.id = f.order_id
       WHERE f.status = 'pending'
         AND f.requested_at < now() - CASE WHEN f.provider_refund_id IS NULL
                                           THEN interval '1 day' ELSE interval '7 days' END
         AND NOT EXISTS (SELECT 1 FROM eventhub.payment_alert a
                          WHERE a.refund_id = f.id AND a.kind = 'refund_unanswered')
       ORDER BY f.requested_at
       LIMIT least(greatest(p_limit, 1), 1000)
         FOR UPDATE OF f SKIP LOCKED
    ), raised AS (
      INSERT INTO eventhub.payment_alert (kind, organization_id, order_id, refund_id, provider,
                                          reference, expected_amount_rupiah)
      SELECT 'refund_unanswered', organization_id, order_id, id, provider, reference,
             amount_rupiah
        FROM due
      ON CONFLICT DO NOTHING
      RETURNING id
    )
    SELECT array_agg(id) INTO v_ids FROM raised;
    IF v_ids IS NULL THEN
      RETURN 0;
    END IF;
    PERFORM eventhub.enqueue_payment_alert(v_ids[1], 'refund_unanswered', cardinality(v_ids),
                                           'payment-alert-pass');
    RETURN cardinality(v_ids);
  END $$;

-- An alert closes itself once the refund it waits for is settled. A wrong amount is dealt with
-- when the whole order has been refunded.
CREATE FUNCTION eventhub.close_payment_alerts()
  RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  BEGIN
    UPDATE eventhub.payment_alert SET resolved_at = now()
     WHERE order_id = NEW.order_id AND resolved_at IS NULL
       AND ((kind = 'refund_unanswered' AND refund_id = NEW.id)
            OR (kind = 'amount_mismatch' AND NEW.status = 'succeeded'));
    RETURN NULL;
  END $$;
CREATE TRIGGER ticket_refund_close_alerts AFTER UPDATE OF status ON eventhub.ticket_refund
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status <> 'pending')
  EXECUTE FUNCTION eventhub.close_payment_alerts();

-- Worker: what the email says about one alert. Nothing once it is dealt with.
CREATE FUNCTION eventhub.payment_alert_details(p_alert_id uuid)
  RETURNS TABLE (out_kind text, out_organization text, out_provider text, out_reference text,
                 out_expected bigint, out_reported bigint)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT a.kind, o.display_name, a.provider, a.reference, a.expected_amount_rupiah,
           a.reported_amount_rupiah
      FROM eventhub.payment_alert a
      LEFT JOIN eventhub.organization o ON o.id = a.organization_id
     WHERE a.id = p_alert_id AND a.resolved_at IS NULL
  $$;

-- Worker: staff who can open the Platform page.
CREATE FUNCTION eventhub.payment_alert_recipients()
  RETURNS TABLE (out_user_id uuid, out_email text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT u.id, u.email
      FROM eventhub.platform_staff s
      JOIN eventhub.app_user u ON u.id = s.user_id
     WHERE s.revoked_at IS NULL AND u.email_verified_at IS NOT NULL
       AND eventhub.auth_mfa_required(u.id)
     ORDER BY u.id
  $$;

-- Staff: open alerts, oldest first, or the latest ones dealt with. No buyer details. Raises for
-- anyone who is not staff with two-step verification.
CREATE FUNCTION eventhub.platform_payment_alerts(p_user_id uuid, p_resolved boolean)
  RETURNS TABLE (out_id uuid, out_kind text, out_organization_id uuid, out_organization text,
                 out_event text, out_provider text, out_reference text, out_expected bigint,
                 out_reported bigint, out_raised_at timestamptz, out_resolved_at timestamptz,
                 out_resolved_by text, out_note text)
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
             u.email, a.resolution_note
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

-- Staff: marks one alert dealt with, saying what was done. Audited at platform level, without the
-- note. Changes no order and moves no money. Outcomes: resolved, already_resolved, not_found.
CREATE FUNCTION eventhub.platform_resolve_payment_alert(p_user_id uuid, p_alert_id uuid,
                                                        p_note text, p_correlation_id text)
  RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_alert eventhub.payment_alert;
  BEGIN
    IF NOT (eventhub.is_platform_staff(p_user_id) AND eventhub.auth_mfa_required(p_user_id)) THEN
      RAISE EXCEPTION 'not platform staff' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT * INTO v_alert FROM eventhub.payment_alert WHERE id = p_alert_id FOR UPDATE;
    IF v_alert.id IS NULL THEN
      RETURN 'not_found';
    END IF;
    IF v_alert.resolved_at IS NOT NULL THEN
      RETURN 'already_resolved';
    END IF;
    UPDATE eventhub.payment_alert
       SET resolved_at = now(), resolved_by = p_user_id, resolution_note = p_note
     WHERE id = p_alert_id;
    INSERT INTO eventhub.audit_event
      (organization_id, actor_type, actor_id, action, target_type, target_id, correlation_id,
       metadata)
    VALUES (NULL, 'platform_support', p_user_id, 'platform.payment_alert_resolved',
            'payment_alert', p_alert_id, p_correlation_id,
            jsonb_build_object('kind', v_alert.kind, 'provider', v_alert.provider,
                               'reference', v_alert.reference));
    RETURN 'resolved';
  END $$;

REVOKE ALL ON FUNCTION eventhub.enqueue_payment_alert(uuid, text, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.raise_payment_alert(text, text, text, bigint, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.payment_alert_pass(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.close_payment_alerts() FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.payment_alert_details(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.payment_alert_recipients() FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.platform_payment_alerts(uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.platform_resolve_payment_alert(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.raise_payment_alert(text, text, text, bigint, text)
  TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.platform_payment_alerts(uuid, boolean) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.platform_resolve_payment_alert(uuid, uuid, text, text)
  TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.payment_alert_pass(integer) TO eventhub_worker;
GRANT EXECUTE ON FUNCTION eventhub.payment_alert_details(uuid) TO eventhub_worker;
GRANT EXECUTE ON FUNCTION eventhub.payment_alert_recipients() TO eventhub_worker;
