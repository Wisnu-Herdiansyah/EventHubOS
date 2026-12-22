-- ADR-0083: organizers refund paid orders.
--
-- A refund returns the whole order: everything the buyer paid. It has three steps. Asking for it
-- stops the order's tickets at the door at once. The provider then says whether the money went
-- back: if it did, the seats go on sale again and the buyer stops being an attendee (unless they
-- were one before they bought); if it did not, the tickets work again and the organizer can ask
-- again. An order has at most one refund that is under way or done.

CREATE TABLE eventhub.ticket_refund (
  id                              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id                 uuid NOT NULL REFERENCES eventhub.organization (id),
  order_id                        uuid NOT NULL,
  -- Ours, sent to the provider and echoed by its webhooks: asking twice refunds once.
  reference                       text NOT NULL UNIQUE CHECK (reference ~ '^rfd-[0-9a-f]{32}$'),
  status                          text NOT NULL DEFAULT 'pending'
                                    CHECK (status IN ('pending', 'succeeded', 'failed')),
  amount_rupiah                   bigint NOT NULL CHECK (amount_rupiah >= 1),
  -- The part of the amount returned out of EventHub's platform fee; the organizer pays the rest.
  platform_fee_returned_rupiah    bigint NOT NULL
                                    CHECK (platform_fee_returned_rupiah >= 0
                                           AND platform_fee_returned_rupiah <= amount_rupiah),
  -- Null until the provider has taken the request.
  provider_refund_id              text CHECK (char_length(provider_refund_id) BETWEEN 1 AND 128),
  failure_reason                  text CHECK (failure_reason IN ('insufficient_balance', 'refused',
                                                                 'provider_failed')),
  requested_by                    uuid NOT NULL REFERENCES eventhub.app_user (id),
  requested_at                    timestamptz NOT NULL DEFAULT now(),
  settled_at                      timestamptz,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, order_id) REFERENCES eventhub.ticket_order (organization_id, id),
  CHECK ((status = 'pending') = (settled_at IS NULL)),
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL))
);
CREATE UNIQUE INDEX ticket_refund_one_live_idx
  ON eventhub.ticket_refund (order_id) WHERE status IN ('pending', 'succeeded');
CREATE INDEX ticket_refund_order_idx ON eventhub.ticket_refund (order_id, requested_at DESC);
CREATE TRIGGER ticket_refund_tenant_immutable BEFORE UPDATE ON eventhub.ticket_refund
  FOR EACH ROW EXECUTE FUNCTION eventhub.reject_tenant_move();
ALTER TABLE eventhub.ticket_refund ENABLE ROW LEVEL SECURITY;
ALTER TABLE eventhub.ticket_refund FORCE ROW LEVEL SECURITY;
CREATE POLICY ticket_refund_tenant ON eventhub.ticket_refund FOR ALL TO eventhub_app
  USING (organization_id = eventhub.current_organization_id())
  WITH CHECK (organization_id = eventhub.current_organization_id());
-- Staff read refunds under tenant RLS. They are made and changed only by the functions below.
GRANT SELECT ON eventhub.ticket_refund TO eventhub_app;

ALTER TABLE eventhub.ticket_order
  -- When the money went back. The order keeps its paid status: it was paid.
  ADD COLUMN refunded_at timestamptz,
  -- The buyer was already a confirmed attendee before paying, so a refund leaves them one.
  ADD COLUMN registration_kept boolean NOT NULL DEFAULT false;
-- Orders from before this migration: a registration made by an order carries that order's time as
-- its consent time (0045); any other was there first.
UPDATE eventhub.ticket_order o SET registration_kept = true
 WHERE o.registration_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM eventhub.registration r
                     JOIN eventhub.ticket_order m
                       ON m.registration_id = r.id AND m.created_at = r.consented_at
                    WHERE r.id = o.registration_id);

-- Set while the ticket's order is being refunded or has been: it admits nobody.
ALTER TABLE eventhub.admission_ticket ADD COLUMN voided_at timestamptz;

-- As in 0044; a refunded order's seats are free again.
CREATE OR REPLACE FUNCTION eventhub.ticket_type_taken(p_ticket_type_id uuid)
  RETURNS bigint
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT coalesce(sum(l.quantity), 0)::bigint
      FROM eventhub.ticket_order_line l
      JOIN eventhub.ticket_order o ON o.id = l.order_id AND o.organization_id = l.organization_id
     WHERE l.ticket_type_id = p_ticket_type_id
       AND ((o.status IN ('paid', 'needs_review') AND o.refunded_at IS NULL)
            OR (o.status = 'awaiting_payment' AND o.hold_until > now()))
  $$;

-- As in 0045, counting only tickets that still admit someone. A buyer whose tickets are all
-- refunded gets zero, not null: null means "free registration", which the door lets in. Someone
-- who was an attendee before buying goes back to being a free registration.
CREATE OR REPLACE FUNCTION eventhub.registration_ticket_counts(p_registration_id uuid)
  RETURNS jsonb
  LANGUAGE sql STABLE
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT CASE WHEN count(*) = 0
                  OR (count(*) FILTER (WHERE t.voided_at IS NULL) = 0
                      AND bool_and(o.registration_kept)) THEN NULL
                ELSE jsonb_build_object(
                  'total', count(*) FILTER (WHERE t.voided_at IS NULL),
                  'checkedIn', count(t.checked_in_at) FILTER (WHERE t.voided_at IS NULL))
           END
      FROM eventhub.admission_ticket t
      JOIN eventhub.ticket_order o ON o.id = t.order_id AND o.organization_id = t.organization_id
     WHERE t.registration_id = p_registration_id
  $$;

-- As in 0044; a refunded order says so.
CREATE OR REPLACE FUNCTION eventhub.public_ticket_order_status(p_reference text)
  RETURNS TABLE (out_status text, out_amount bigint, out_ticket_count integer,
                 out_event_name text, out_payment_url text, out_expires_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT CASE WHEN o.refunded_at IS NOT NULL THEN 'refunded'
                WHEN o.status = 'awaiting_payment' AND o.expires_at <= now() THEN 'expired'
                WHEN o.status = 'needs_review' THEN 'paid'
                ELSE o.status END,
           o.amount_rupiah, o.ticket_count, e.name,
           CASE WHEN o.status = 'awaiting_payment' AND o.expires_at > now() THEN o.payment_url END,
           o.expires_at
      FROM eventhub.ticket_order o
      JOIN eventhub.event e ON e.id = o.event_id AND e.organization_id = o.organization_id
     WHERE o.reference = p_reference
  $$;

-- As in 0045, also recording whether the buyer was an attendee before their first order here.
CREATE OR REPLACE FUNCTION eventhub.issue_order_tickets(p_order_id uuid)
  RETURNS TABLE (out_outcome text, out_registration_id uuid, out_tickets integer,
                 out_registration_created boolean)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_order eventhub.ticket_order;
    v_reg uuid;
    v_status text;
    v_created boolean := false;
    v_kept boolean := false;
    v_count integer;
  BEGIN
    SELECT * INTO v_order FROM eventhub.ticket_order WHERE id = p_order_id FOR UPDATE;
    IF v_order.id IS NULL OR v_order.status <> 'paid' THEN
      RETURN QUERY SELECT 'not_paid'::text, NULL::uuid, 0, false;
      RETURN;
    END IF;
    IF v_order.registration_id IS NOT NULL THEN
      SELECT count(*)::integer INTO v_count FROM eventhub.admission_ticket
       WHERE order_id = v_order.id;
      RETURN QUERY SELECT 'already_issued'::text, v_order.registration_id, v_count, false;
      RETURN;
    END IF;
    -- One live registration per address and event: serialize with sign-up and other orders.
    PERFORM 1 FROM eventhub.event WHERE id = v_order.event_id FOR UPDATE;
    SELECT id, status INTO v_reg, v_status FROM eventhub.registration
     WHERE event_id = v_order.event_id AND email = v_order.buyer_email
       AND status IN ('confirmed', 'waitlisted', 'pending')
     ORDER BY (status = 'confirmed') DESC
     LIMIT 1
       FOR UPDATE;
    IF v_reg IS NULL THEN
      INSERT INTO eventhub.registration (organization_id, event_id, email, name,
                                         privacy_policy_url, consented_at, status)
      VALUES (v_order.organization_id, v_order.event_id, v_order.buyer_email, v_order.buyer_name,
              v_order.privacy_policy_url, v_order.created_at, 'confirmed')
      RETURNING id INTO v_reg;
      v_created := true;
    ELSIF v_status <> 'confirmed' THEN
      UPDATE eventhub.registration SET status = 'confirmed' WHERE id = v_reg;
    ELSE
      -- Confirmed by an earlier order is not confirmed before buying.
      v_kept := NOT EXISTS (SELECT 1 FROM eventhub.ticket_order o
                             WHERE o.registration_id = v_reg AND NOT o.registration_kept);
    END IF;
    INSERT INTO eventhub.admission_ticket (organization_id, event_id, order_id, registration_id,
                                           ticket_type_id, number)
    SELECT v_order.organization_id, v_order.event_id, v_order.id, v_reg, s.ticket_type_id,
           row_number() OVER (ORDER BY s.position, s.created_at, s.ticket_type_id, s.n)
      FROM (SELECT l.ticket_type_id, t.position, t.created_at, n
              FROM eventhub.ticket_order_line l
              JOIN eventhub.ticket_type t ON t.id = l.ticket_type_id
              CROSS JOIN LATERAL generate_series(1, l.quantity) AS n
             WHERE l.order_id = v_order.id) s;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    UPDATE eventhub.ticket_order
       SET registration_id = v_reg, registration_kept = v_kept, updated_at = now()
     WHERE id = v_order.id;
    RETURN QUERY SELECT 'issued'::text, v_reg, v_count, v_created;
  END $$;

-- As in 0045; tickets of an order being refunded are not emailed.
CREATE OR REPLACE FUNCTION eventhub.order_ticket_details(p_order_id uuid, p_organization_id uuid)
  RETURNS TABLE (out_email text, out_name text, out_event_name text, out_starts_at timestamptz,
                 out_timezone text, out_handle text, out_event_slug text,
                 out_registration_status text, out_ticket_id uuid, out_number integer,
                 out_ticket_type text, out_total integer)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT o.buyer_email, o.buyer_name, e.name, e.starts_at, e.timezone, org.public_handle,
           e.slug, r.status, t.id, t.number, tt.name, o.ticket_count
      FROM eventhub.ticket_order o
      JOIN eventhub.event e ON e.id = o.event_id
      JOIN eventhub.organization org ON org.id = o.organization_id
      JOIN eventhub.registration r ON r.id = o.registration_id
      JOIN eventhub.admission_ticket t ON t.order_id = o.id
      JOIN eventhub.ticket_type tt ON tt.id = t.ticket_type_id
     WHERE o.id = p_order_id AND o.organization_id = p_organization_id
       AND r.personal_data_erased_at IS NULL
       AND t.voided_at IS NULL
     ORDER BY t.number
  $$;

-- Starts a refund of a whole order, for the current organization only, and stops its tickets.
-- Asking again while one is under way or done returns that one. Lock order: order, registration,
-- tickets.
--
-- Outcomes: requested, existing, not_found, not_paid, other_provider.
CREATE FUNCTION eventhub.request_order_refund(p_event_id uuid, p_order_id uuid,
                                              p_requested_by uuid, p_provider text,
                                              p_return_platform_fee boolean)
  RETURNS TABLE (out_outcome text, out_refund_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_order eventhub.ticket_order;
    v_refund uuid;
  BEGIN
    SELECT * INTO v_order FROM eventhub.ticket_order
     WHERE id = p_order_id AND event_id = p_event_id
       AND organization_id = eventhub.current_organization_id()
       FOR UPDATE;
    IF v_order.id IS NULL THEN
      RETURN QUERY SELECT 'not_found'::text, NULL::uuid;
      RETURN;
    END IF;
    IF v_order.status NOT IN ('paid', 'needs_review') THEN
      RETURN QUERY SELECT 'not_paid'::text, NULL::uuid;
      RETURN;
    END IF;
    SELECT id INTO v_refund FROM eventhub.ticket_refund
     WHERE order_id = v_order.id AND status IN ('pending', 'succeeded');
    IF v_refund IS NOT NULL THEN
      RETURN QUERY SELECT 'existing'::text, v_refund;
      RETURN;
    END IF;
    IF v_order.provider IS DISTINCT FROM p_provider THEN
      RETURN QUERY SELECT 'other_provider'::text, NULL::uuid;
      RETURN;
    END IF;
    INSERT INTO eventhub.ticket_refund (organization_id, order_id, reference, amount_rupiah,
                                        platform_fee_returned_rupiah, requested_by)
    VALUES (v_order.organization_id, v_order.id,
            'rfd-' || replace(gen_random_uuid()::text, '-', ''), v_order.paid_amount_rupiah,
            CASE WHEN p_return_platform_fee
                 THEN least(v_order.platform_fee_rupiah, v_order.paid_amount_rupiah) ELSE 0 END,
            p_requested_by)
    RETURNING id INTO v_refund;
    PERFORM 1 FROM eventhub.registration WHERE id = v_order.registration_id FOR UPDATE;
    UPDATE eventhub.admission_ticket SET voided_at = now() WHERE order_id = v_order.id;
    RETURN QUERY SELECT 'requested'::text, v_refund;
  END $$;

-- The provider took the refund request: keep its ID, for the current organization only.
CREATE FUNCTION eventhub.record_refund_sent(p_refund_id uuid, p_provider_refund_id text)
  RETURNS void
  LANGUAGE sql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    UPDATE eventhub.ticket_refund SET provider_refund_id = p_provider_refund_id
     WHERE id = p_refund_id AND organization_id = eventhub.current_organization_id()
       AND provider_refund_id IS NULL
  $$;

-- Applies a refund's outcome. Internal: called by the two functions after it, never by a role.
-- Results: refund_succeeded, refund_failed, refund_conflict (money went back for an attempt
-- reported failed, while another is under way or done: a person must look), ignored.
CREATE FUNCTION eventhub.settle_order_refund(p_refund_id uuid, p_failure_reason text,
                                             p_occurred_at timestamptz)
  RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_order eventhub.ticket_order;
    v_refund eventhub.ticket_refund;
  BEGIN
    SELECT o.* INTO v_order FROM eventhub.ticket_order o
      JOIN eventhub.ticket_refund f ON f.order_id = o.id
     WHERE f.id = p_refund_id FOR UPDATE OF o;
    SELECT * INTO v_refund FROM eventhub.ticket_refund WHERE id = p_refund_id FOR UPDATE;
    IF v_refund.status = 'succeeded'
       OR (v_refund.status = 'failed' AND p_failure_reason IS NOT NULL) THEN
      RETURN 'ignored';
    END IF;
    IF v_refund.status = 'failed'
       AND EXISTS (SELECT 1 FROM eventhub.ticket_refund
                    WHERE order_id = v_order.id AND status IN ('pending', 'succeeded')) THEN
      RETURN 'refund_conflict';
    END IF;
    PERFORM 1 FROM eventhub.registration WHERE id = v_order.registration_id FOR UPDATE;
    IF p_failure_reason IS NOT NULL THEN
      UPDATE eventhub.ticket_refund
         SET status = 'failed', failure_reason = p_failure_reason, settled_at = p_occurred_at
       WHERE id = v_refund.id;
      UPDATE eventhub.admission_ticket SET voided_at = NULL WHERE order_id = v_order.id;
      RETURN 'refund_failed';
    END IF;
    UPDATE eventhub.ticket_refund
       SET status = 'succeeded', failure_reason = NULL, settled_at = p_occurred_at
     WHERE id = v_refund.id;
    UPDATE eventhub.admission_ticket SET voided_at = coalesce(voided_at, now())
     WHERE order_id = v_order.id;
    UPDATE eventhub.ticket_order SET refunded_at = p_occurred_at, updated_at = now()
     WHERE id = v_order.id;
    -- The buyer stops being an attendee with their last order, unless they were one before.
    UPDATE eventhub.registration r
       SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'organizer'
     WHERE r.id = v_order.registration_id AND r.status = 'confirmed'
       AND NOT v_order.registration_kept
       AND NOT EXISTS (SELECT 1 FROM eventhub.ticket_order o
                        WHERE o.registration_id = r.id AND o.refunded_at IS NULL);
    RETURN 'refund_succeeded';
  END $$;

-- The provider answered at once that it will not refund, for the current organization only.
CREATE FUNCTION eventhub.refuse_order_refund(p_refund_id uuid, p_reason text)
  RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  BEGIN
    IF p_reason IS NULL
       OR NOT EXISTS (SELECT 1 FROM eventhub.ticket_refund
                       WHERE id = p_refund_id AND status = 'pending'
                         AND organization_id = eventhub.current_organization_id()) THEN
      RETURN 'ignored';
    END IF;
    RETURN eventhub.settle_order_refund(p_refund_id, p_reason, now());
  END $$;

-- Applies one verified refund webhook, once per provider event ID, as apply_payment_event does
-- for payments. The provider's refund ID may arrive here before our own record of it.
-- Results: settle_order_refund's, or duplicate, unknown_refund, refund_mismatch (a different
-- refund ID or amount: nothing changes and a person must look).
CREATE FUNCTION eventhub.apply_refund_event(
  p_provider text, p_event_id text, p_outcome text, p_reference text, p_provider_refund_id text,
  p_amount bigint, p_occurred_at timestamptz)
  RETURNS TABLE (out_result text, out_refund_id uuid, out_order_id uuid,
                 out_organization_id uuid, out_event_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_order eventhub.ticket_order;
    v_refund eventhub.ticket_refund;
    v_result text;
  BEGIN
    IF p_outcome NOT IN ('refund_succeeded', 'refund_failed') THEN
      RAISE EXCEPTION 'apply_refund_event: unknown outcome';
    END IF;
    INSERT INTO eventhub.payment_event (provider, event_id) VALUES (p_provider, p_event_id)
      ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'duplicate'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid;
      RETURN;
    END IF;
    SELECT o.* INTO v_order FROM eventhub.ticket_order o
      JOIN eventhub.ticket_refund f ON f.order_id = o.id
     WHERE f.reference = p_reference FOR UPDATE OF o;
    IF v_order.id IS NULL THEN
      RETURN QUERY SELECT 'unknown_refund'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid;
      RETURN;
    END IF;
    SELECT * INTO v_refund FROM eventhub.ticket_refund WHERE reference = p_reference FOR UPDATE;
    IF v_order.provider IS DISTINCT FROM p_provider
       OR (v_refund.provider_refund_id IS NOT NULL
           AND v_refund.provider_refund_id <> p_provider_refund_id)
       OR p_amount <> v_refund.amount_rupiah THEN
      v_result := 'refund_mismatch';
    ELSE
      UPDATE eventhub.ticket_refund SET provider_refund_id = p_provider_refund_id
       WHERE id = v_refund.id AND provider_refund_id IS NULL;
      v_result := eventhub.settle_order_refund(
        v_refund.id, CASE WHEN p_outcome = 'refund_failed' THEN 'provider_failed' END,
        p_occurred_at);
    END IF;
    RETURN QUERY SELECT v_result, v_refund.id, v_order.id, v_order.organization_id,
                        v_order.event_id;
  END $$;

-- Worker: what the refund email needs. Nothing once the buyer's data has been erased.
CREATE FUNCTION eventhub.order_refund_details(p_refund_id uuid, p_organization_id uuid)
  RETURNS TABLE (out_email text, out_name text, out_event_name text, out_amount bigint,
                 out_ticket_count integer, out_still_registered boolean)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT o.buyer_email, o.buyer_name, e.name, f.amount_rupiah, o.ticket_count,
           coalesce(r.status = 'confirmed', false)
      FROM eventhub.ticket_refund f
      JOIN eventhub.ticket_order o ON o.id = f.order_id
      JOIN eventhub.event e ON e.id = o.event_id
      LEFT JOIN eventhub.registration r ON r.id = o.registration_id
     WHERE f.id = p_refund_id AND f.organization_id = p_organization_id
       AND f.status = 'succeeded'
       AND r.personal_data_erased_at IS NULL
  $$;

REVOKE ALL ON FUNCTION eventhub.request_order_refund(uuid, uuid, uuid, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.record_refund_sent(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.settle_order_refund(uuid, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.refuse_order_refund(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.apply_refund_event(text, text, text, text, text, bigint,
                                                  timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.order_refund_details(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.request_order_refund(uuid, uuid, uuid, text, boolean)
  TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.record_refund_sent(uuid, text) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.refuse_order_refund(uuid, text) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.apply_refund_event(text, text, text, text, text, bigint,
                                                     timestamptz) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.order_refund_details(uuid, uuid) TO eventhub_worker;
