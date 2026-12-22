-- Paid tickets: ticket types, orders and payment outcomes (ADR-0081, building on ADR-0070).
-- Expand-only.
--
-- Each organization sells its own tickets through its own account with the payment provider
-- (the seller account). An organizer with event.update defines an event's ticket types: a name,
-- a price in whole rupiah and how many there are. A buyer picks tickets on the public page; that
-- creates an order awaiting payment, which holds the seats for 15 minutes while the buyer pays
-- on the provider's page. The provider's signed webhook then says paid, expired or failed.
--
-- Expiry is lazy: an unpaid order stops holding seats when its hold ends, without a sweep. The
-- hold lasts 5 minutes past the checkout's own expiry, so a payment made in the last moment is
-- not beaten by a new buyer while its webhook is on the way.
--
-- Buyer names and addresses are personal data: they stay on the order under tenant RLS and
-- never enter audit records, outbox payloads or logs. Platform-fee rates are configuration
-- (ADR-0081); the database stores only the fee charged on each order.

-- One seller account per organization, created when an Owner or billing admin turns on selling.
CREATE TABLE eventhub.seller_account (
  organization_id      uuid PRIMARY KEY REFERENCES eventhub.organization (id),
  provider             text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{1,31}$'),
  provider_account_id  text NOT NULL CHECK (char_length(provider_account_id) BETWEEN 1 AND 128),
  status               text NOT NULL CHECK (status IN ('pending', 'active')),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER seller_account_tenant_immutable BEFORE UPDATE ON eventhub.seller_account
  FOR EACH ROW EXECUTE FUNCTION eventhub.reject_tenant_move();
ALTER TABLE eventhub.seller_account ENABLE ROW LEVEL SECURITY;
ALTER TABLE eventhub.seller_account FORCE ROW LEVEL SECURITY;
CREATE POLICY seller_account_tenant ON eventhub.seller_account FOR ALL TO eventhub_app
  USING (organization_id = eventhub.current_organization_id())
  WITH CHECK (organization_id = eventhub.current_organization_id());
GRANT SELECT, INSERT ON eventhub.seller_account TO eventhub_app;
GRANT UPDATE (status, updated_at) ON eventhub.seller_account TO eventhub_app;

CREATE TABLE eventhub.ticket_type (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES eventhub.organization (id),
  event_id         uuid NOT NULL,
  name             text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80
                                        AND name = btrim(name)),
  price_rupiah     bigint NOT NULL CHECK (price_rupiah BETWEEN 1 AND 1000000000),
  quantity         integer NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  position         smallint NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 999),
  archived_at      timestamptz,
  version          integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, event_id) REFERENCES eventhub.event (organization_id, id)
);
CREATE INDEX ticket_type_event_idx
  ON eventhub.ticket_type (organization_id, event_id, position, created_at);
CREATE TRIGGER ticket_type_tenant_immutable BEFORE UPDATE ON eventhub.ticket_type
  FOR EACH ROW EXECUTE FUNCTION eventhub.reject_tenant_move();
ALTER TABLE eventhub.ticket_type ENABLE ROW LEVEL SECURITY;
ALTER TABLE eventhub.ticket_type FORCE ROW LEVEL SECURITY;
CREATE POLICY ticket_type_tenant ON eventhub.ticket_type FOR ALL TO eventhub_app
  USING (organization_id = eventhub.current_organization_id())
  WITH CHECK (organization_id = eventhub.current_organization_id());
GRANT SELECT, INSERT ON eventhub.ticket_type TO eventhub_app;
GRANT UPDATE (name, price_rupiah, quantity, position, archived_at, version, updated_at)
  ON eventhub.ticket_type TO eventhub_app;

CREATE TABLE eventhub.ticket_order (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id        uuid NOT NULL REFERENCES eventhub.organization (id),
  event_id               uuid NOT NULL,
  -- Ours, sent to the provider and echoed by its webhooks; derived from the buyer's checkout
  -- key, so a repeated request finds the same order.
  reference              text NOT NULL UNIQUE CHECK (reference ~ '^[a-z0-9][a-z0-9-]{7,63}$'),
  buyer_email            text NOT NULL CHECK (char_length(buyer_email) BETWEEN 3 AND 254),
  buyer_name             text NOT NULL CHECK (char_length(buyer_name) BETWEEN 1 AND 120),
  privacy_policy_url     text NOT NULL,
  -- awaiting_payment: seats held until hold_until; paid: the money was taken; expired: never
  -- paid in time; failed: refused by the provider; needs_review: the provider took a different
  -- amount than ordered (seats stay held until an organizer sorts it out).
  status                 text NOT NULL DEFAULT 'awaiting_payment'
                           CHECK (status IN ('awaiting_payment', 'paid', 'expired', 'failed',
                                             'needs_review')),
  amount_rupiah          bigint NOT NULL CHECK (amount_rupiah BETWEEN 1 AND 1000000000),
  platform_fee_rupiah    bigint NOT NULL CHECK (platform_fee_rupiah >= 0
                                                AND platform_fee_rupiah < amount_rupiah),
  ticket_count           integer NOT NULL CHECK (ticket_count BETWEEN 1 AND 10),
  -- When the provider's checkout stops taking payment, and when the seats stop being held.
  expires_at             timestamptz NOT NULL,
  hold_until             timestamptz NOT NULL,
  provider               text CHECK (provider ~ '^[a-z][a-z0-9_]{1,31}$'),
  provider_checkout_id   text CHECK (char_length(provider_checkout_id) BETWEEN 1 AND 128),
  payment_url            text CHECK (payment_url ~ '^https://[^[:space:]]+$'
                                     AND char_length(payment_url) <= 2000),
  paid_amount_rupiah     bigint,
  paid_at                timestamptz,
  -- Paid after the hold had ended: the seats may have gone to someone else meanwhile.
  paid_late              boolean NOT NULL DEFAULT false,
  closed_at              timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, event_id) REFERENCES eventhub.event (organization_id, id),
  CHECK (hold_until >= expires_at),
  CHECK ((provider_checkout_id IS NULL) = (payment_url IS NULL)),
  CHECK ((status IN ('paid', 'needs_review')) = (paid_at IS NOT NULL)),
  CHECK ((status IN ('paid', 'needs_review')) = (paid_amount_rupiah IS NOT NULL)),
  CHECK ((status IN ('expired', 'failed')) = (closed_at IS NOT NULL))
);
-- Organizer list, newest first (keyset on created_at, id, as ADR-0080).
CREATE INDEX ticket_order_event_idx
  ON eventhub.ticket_order (organization_id, event_id, created_at DESC, id DESC);
CREATE TRIGGER ticket_order_tenant_immutable BEFORE UPDATE ON eventhub.ticket_order
  FOR EACH ROW EXECUTE FUNCTION eventhub.reject_tenant_move();
ALTER TABLE eventhub.ticket_order ENABLE ROW LEVEL SECURITY;
ALTER TABLE eventhub.ticket_order FORCE ROW LEVEL SECURITY;
CREATE POLICY ticket_order_tenant ON eventhub.ticket_order FOR ALL TO eventhub_app
  USING (organization_id = eventhub.current_organization_id())
  WITH CHECK (organization_id = eventhub.current_organization_id());
-- Staff read orders under tenant RLS. Orders are created and changed only by the functions below.
GRANT SELECT ON eventhub.ticket_order TO eventhub_app;

CREATE TABLE eventhub.ticket_order_line (
  organization_id    uuid NOT NULL,
  order_id           uuid NOT NULL,
  ticket_type_id     uuid NOT NULL,
  quantity           integer NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  -- The price when ordered: a later price change does not touch existing orders.
  unit_price_rupiah  bigint NOT NULL CHECK (unit_price_rupiah BETWEEN 1 AND 1000000000),
  PRIMARY KEY (order_id, ticket_type_id),
  FOREIGN KEY (organization_id, order_id) REFERENCES eventhub.ticket_order (organization_id, id),
  FOREIGN KEY (organization_id, ticket_type_id)
    REFERENCES eventhub.ticket_type (organization_id, id)
);
CREATE INDEX ticket_order_line_type_idx ON eventhub.ticket_order_line (ticket_type_id);
CREATE TRIGGER ticket_order_line_tenant_immutable BEFORE UPDATE ON eventhub.ticket_order_line
  FOR EACH ROW EXECUTE FUNCTION eventhub.reject_tenant_move();
ALTER TABLE eventhub.ticket_order_line ENABLE ROW LEVEL SECURITY;
ALTER TABLE eventhub.ticket_order_line FORCE ROW LEVEL SECURITY;
CREATE POLICY ticket_order_line_tenant ON eventhub.ticket_order_line FOR ALL TO eventhub_app
  USING (organization_id = eventhub.current_organization_id())
  WITH CHECK (organization_id = eventhub.current_organization_id());
GRANT SELECT ON eventhub.ticket_order_line TO eventhub_app;

-- Provider event IDs already applied, so a retried webhook changes nothing. Platform-level; no
-- policies or grants: reached only through apply_payment_event.
CREATE TABLE eventhub.payment_event (
  provider     text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{1,31}$'),
  event_id     text NOT NULL CHECK (char_length(event_id) BETWEEN 1 AND 200),
  received_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, event_id)
);
ALTER TABLE eventhub.payment_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE eventhub.payment_event FORCE ROW LEVEL SECURITY;

-- Seats of one ticket type that are sold or held right now. Used inside the functions below
-- only; staff count the same under tenant RLS.
CREATE FUNCTION eventhub.ticket_type_taken(p_ticket_type_id uuid)
  RETURNS bigint
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT coalesce(sum(l.quantity), 0)::bigint
      FROM eventhub.ticket_order_line l
      JOIN eventhub.ticket_order o ON o.id = l.order_id AND o.organization_id = l.organization_id
     WHERE l.ticket_type_id = p_ticket_type_id
       AND (o.status IN ('paid', 'needs_review')
            OR (o.status = 'awaiting_payment' AND o.hold_until > now()))
  $$;

-- The public event a buyer may order for, by handle and slug, with the same visibility rules as
-- its page. Ticket sales need a published or live event that is not cancelled or over.
CREATE FUNCTION eventhub.public_ticket_event(p_handle text, p_event_slug text)
  RETURNS eventhub.event
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT e.*
      FROM eventhub.organization o
      JOIN eventhub.event e ON e.organization_id = o.id AND e.slug = p_event_slug
     WHERE o.public_handle = p_handle
       AND o.status = 'active'
       AND e.lifecycle IN ('published', 'live', 'ended')
       AND coalesce(e.settings->>'visibility', 'public') IN ('public', 'unlisted')
  $$;

-- Public: an event's ticket types on sale and how many are left, and whether it sells at all
-- (an active seller account). Archived types are left out.
CREATE FUNCTION eventhub.public_ticket_offer(p_handle text, p_event_slug text)
  RETURNS TABLE (out_selling boolean, out_ticket_type_id uuid, out_name text,
                 out_price_rupiah bigint, out_available bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_event eventhub.event;
    v_selling boolean;
  BEGIN
    v_event := eventhub.public_ticket_event(p_handle, p_event_slug);
    IF v_event.id IS NULL THEN
      RETURN;
    END IF;
    v_selling := v_event.lifecycle IN ('published', 'live')
                 AND v_event.cancelled_at IS NULL
                 AND (v_event.ends_at IS NULL OR v_event.ends_at > now())
                 AND EXISTS (SELECT 1 FROM eventhub.seller_account s
                              WHERE s.organization_id = v_event.organization_id
                                AND s.status = 'active');
    RETURN QUERY
      SELECT v_selling, t.id, t.name, t.price_rupiah,
             greatest(t.quantity - eventhub.ticket_type_taken(t.id), 0)
        FROM eventhub.ticket_type t
       WHERE t.organization_id = v_event.organization_id AND t.event_id = v_event.id
         AND t.archived_at IS NULL
       ORDER BY t.position, t.created_at, t.id;
    IF NOT FOUND THEN
      RETURN QUERY SELECT v_selling, NULL::uuid, NULL::text, NULL::bigint, NULL::bigint;
    END IF;
  END $$;

-- Public: creates an order awaiting payment and holds its seats, all under a lock on the event
-- and then on its ticket types (in id order), so two buyers can never take the same last seat.
--
-- p_lines is [{"ticketTypeId": uuid, "quantity": 1-10}, ...], at most 10 tickets in all.
-- The platform fee comes from configuration: p_fee_bps (basis points of the amount) plus
-- p_fee_flat per ticket. The same p_reference again (a repeated request) returns the order it
-- created, provided it is for the same event and buyer.
--
-- Outcomes: created, existing, not_found, not_selling, cancelled, closed, invalid_lines,
-- sold_out, fee_exceeds_price, reference_taken.
CREATE FUNCTION eventhub.public_create_ticket_order(
  p_handle text, p_event_slug text, p_email text, p_name text, p_lines jsonb,
  p_reference text, p_fee_bps integer, p_fee_flat bigint, p_hold_minutes integer,
  p_grace_minutes integer)
  RETURNS TABLE (out_outcome text, out_order_id uuid, out_organization_id uuid,
                 out_event_id uuid, out_amount bigint, out_fee bigint,
                 out_expires_at timestamptz, out_seller_account_id text)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_event eventhub.event;
    v_seller eventhub.seller_account;
    v_existing eventhub.ticket_order;
    v_line record;
    v_type eventhub.ticket_type;
    v_amount bigint := 0;
    v_count integer := 0;
    v_fee bigint;
    v_privacy text;
    v_expires timestamptz;
    v_id uuid;
  BEGIN
    IF p_fee_bps NOT BETWEEN 0 AND 10000 OR p_fee_flat < 0
       OR p_hold_minutes NOT BETWEEN 1 AND 60 OR p_grace_minutes NOT BETWEEN 0 AND 30 THEN
      RAISE EXCEPTION 'public_create_ticket_order: settings out of range';
    END IF;
    SELECT e.* INTO v_event
      FROM eventhub.organization o
      JOIN eventhub.event e ON e.organization_id = o.id AND e.slug = p_event_slug
     WHERE o.public_handle = p_handle
       AND o.status = 'active'
       AND e.lifecycle IN ('published', 'live', 'ended')
       AND coalesce(e.settings->>'visibility', 'public') IN ('public', 'unlisted')
       FOR UPDATE OF e;
    IF v_event.id IS NULL THEN
      RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::bigint,
                          NULL::bigint, NULL::timestamptz, NULL::text;
      RETURN;
    END IF;

    SELECT * INTO v_existing FROM eventhub.ticket_order WHERE reference = p_reference;
    IF v_existing.id IS NOT NULL THEN
      IF v_existing.event_id = v_event.id AND v_existing.buyer_email = p_email THEN
        RETURN QUERY SELECT 'existing'::text, v_existing.id, v_existing.organization_id,
                            v_existing.event_id, v_existing.amount_rupiah,
                            v_existing.platform_fee_rupiah, v_existing.expires_at,
                            (SELECT s.provider_account_id FROM eventhub.seller_account s
                              WHERE s.organization_id = v_existing.organization_id);
      ELSE
        RETURN QUERY SELECT 'reference_taken'::text, NULL::uuid, NULL::uuid, NULL::uuid,
                            NULL::bigint, NULL::bigint, NULL::timestamptz, NULL::text;
      END IF;
      RETURN;
    END IF;

    IF v_event.cancelled_at IS NOT NULL THEN
      RETURN QUERY SELECT 'cancelled'::text, NULL::uuid, v_event.organization_id, v_event.id,
                          NULL::bigint, NULL::bigint, NULL::timestamptz, NULL::text;
      RETURN;
    END IF;
    v_privacy := v_event.settings->'legal'->>'privacyPolicyUrl';
    IF v_event.lifecycle = 'ended' OR (v_event.ends_at IS NOT NULL AND v_event.ends_at <= now())
       OR v_privacy IS NULL THEN
      RETURN QUERY SELECT 'closed'::text, NULL::uuid, v_event.organization_id, v_event.id,
                          NULL::bigint, NULL::bigint, NULL::timestamptz, NULL::text;
      RETURN;
    END IF;
    SELECT * INTO v_seller FROM eventhub.seller_account
     WHERE organization_id = v_event.organization_id AND status = 'active';
    IF v_seller.organization_id IS NULL THEN
      RETURN QUERY SELECT 'not_selling'::text, NULL::uuid, v_event.organization_id, v_event.id,
                          NULL::bigint, NULL::bigint, NULL::timestamptz, NULL::text;
      RETURN;
    END IF;

    -- The lines: well formed, each type once, 1 to 10 tickets in all.
    IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_lines) NOT BETWEEN 1 AND 10
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_lines) x
                   WHERE jsonb_typeof(x) <> 'object'
                      OR (x->>'ticketTypeId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      OR jsonb_typeof(x->'quantity') <> 'number'
                      OR (x->>'quantity') !~ '^[0-9]{1,2}$')
       OR (SELECT count(DISTINCT x->>'ticketTypeId') FROM jsonb_array_elements(p_lines) x)
          <> jsonb_array_length(p_lines)
       OR (SELECT sum((x->>'quantity')::int) FROM jsonb_array_elements(p_lines) x)
          NOT BETWEEN 1 AND 10
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_lines) x
                   WHERE (x->>'quantity')::int < 1) THEN
      RETURN QUERY SELECT 'invalid_lines'::text, NULL::uuid, v_event.organization_id, v_event.id,
                          NULL::bigint, NULL::bigint, NULL::timestamptz, NULL::text;
      RETURN;
    END IF;

    -- Lock the ticket types in id order (the same order on every path), then check each.
    FOR v_line IN
      SELECT (x->>'ticketTypeId')::uuid AS type_id, (x->>'quantity')::int AS qty
        FROM jsonb_array_elements(p_lines) x
       ORDER BY 1
    LOOP
      SELECT * INTO v_type FROM eventhub.ticket_type
       WHERE id = v_line.type_id AND organization_id = v_event.organization_id
         AND event_id = v_event.id AND archived_at IS NULL
         FOR UPDATE;
      IF v_type.id IS NULL THEN
        RETURN QUERY SELECT 'invalid_lines'::text, NULL::uuid, v_event.organization_id,
                            v_event.id, NULL::bigint, NULL::bigint, NULL::timestamptz,
                            NULL::text;
        RETURN;
      END IF;
      IF v_type.quantity - eventhub.ticket_type_taken(v_type.id) < v_line.qty THEN
        RETURN QUERY SELECT 'sold_out'::text, NULL::uuid, v_event.organization_id, v_event.id,
                            NULL::bigint, NULL::bigint, NULL::timestamptz, NULL::text;
        RETURN;
      END IF;
      v_amount := v_amount + v_type.price_rupiah * v_line.qty;
      v_count := v_count + v_line.qty;
    END LOOP;

    IF v_amount > 1000000000 THEN
      RETURN QUERY SELECT 'invalid_lines'::text, NULL::uuid, v_event.organization_id, v_event.id,
                          NULL::bigint, NULL::bigint, NULL::timestamptz, NULL::text;
      RETURN;
    END IF;
    -- Rounded down: never more than the configured rate.
    v_fee := (v_amount * p_fee_bps) / 10000 + p_fee_flat * v_count;
    IF v_fee >= v_amount THEN
      RETURN QUERY SELECT 'fee_exceeds_price'::text, NULL::uuid, v_event.organization_id,
                          v_event.id, NULL::bigint, NULL::bigint, NULL::timestamptz, NULL::text;
      RETURN;
    END IF;

    v_expires := now() + make_interval(mins => p_hold_minutes);
    INSERT INTO eventhub.ticket_order (organization_id, event_id, reference, buyer_email,
                                       buyer_name, privacy_policy_url, amount_rupiah,
                                       platform_fee_rupiah, ticket_count, expires_at, hold_until)
    VALUES (v_event.organization_id, v_event.id, p_reference, p_email, p_name, v_privacy,
            v_amount, v_fee, v_count, v_expires,
            v_expires + make_interval(mins => p_grace_minutes))
    RETURNING id INTO v_id;
    INSERT INTO eventhub.ticket_order_line (organization_id, order_id, ticket_type_id, quantity,
                                            unit_price_rupiah)
    SELECT v_event.organization_id, v_id, t.id, (x->>'quantity')::int, t.price_rupiah
      FROM jsonb_array_elements(p_lines) x
      JOIN eventhub.ticket_type t ON t.id = (x->>'ticketTypeId')::uuid;
    RETURN QUERY SELECT 'created'::text, v_id, v_event.organization_id, v_event.id, v_amount,
                        v_fee, v_expires, v_seller.provider_account_id;
  END $$;

-- Public: records the provider's checkout on an order (once; the same checkout again is a no-op).
-- Returns false when the order is unknown or already has a different checkout.
CREATE FUNCTION eventhub.public_attach_checkout(p_reference text, p_provider text,
                                                p_checkout_id text, p_payment_url text)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  BEGIN
    UPDATE eventhub.ticket_order
       SET provider = p_provider, provider_checkout_id = p_checkout_id,
           payment_url = p_payment_url, updated_at = now()
     WHERE reference = p_reference
       AND (provider_checkout_id IS NULL
            OR (provider = p_provider AND provider_checkout_id = p_checkout_id
                AND payment_url = p_payment_url));
    RETURN FOUND;
  END $$;

-- Public: what a buyer may see of their own order by its reference (unguessable, 128 bits): the
-- state and amount, the event's name. No name or address.
CREATE FUNCTION eventhub.public_ticket_order_status(p_reference text)
  RETURNS TABLE (out_status text, out_amount bigint, out_ticket_count integer,
                 out_event_name text, out_payment_url text, out_expires_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT CASE WHEN o.status = 'awaiting_payment' AND o.expires_at <= now() THEN 'expired'
                WHEN o.status = 'needs_review' THEN 'paid'
                ELSE o.status END,
           o.amount_rupiah, o.ticket_count, e.name,
           CASE WHEN o.status = 'awaiting_payment' AND o.expires_at > now() THEN o.payment_url END,
           o.expires_at
      FROM eventhub.ticket_order o
      JOIN eventhub.event e ON e.id = o.event_id AND e.organization_id = o.organization_id
     WHERE o.reference = p_reference
  $$;

-- Webhook: applies one payment outcome from the provider, once per provider event ID.
--
-- Results: duplicate (event already applied), unknown_order, checkout_mismatch (the event names
-- another checkout than the order's), ignored (the order is already settled), paid, paid_late
-- (after the hold ended), amount_mismatch (paid a different amount: needs_review), expired,
-- failed.
CREATE FUNCTION eventhub.apply_payment_event(
  p_provider text, p_event_id text, p_outcome text, p_reference text, p_checkout_id text,
  p_amount bigint, p_occurred_at timestamptz)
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
    ELSIF v_order.status NOT IN ('awaiting_payment', 'expired', 'failed')
          OR (v_order.status IN ('expired', 'failed') AND p_outcome <> 'paid') THEN
      v_result := 'ignored';
    ELSIF p_outcome = 'paid' AND p_amount <> v_order.amount_rupiah THEN
      UPDATE eventhub.ticket_order
         SET status = 'needs_review', paid_amount_rupiah = p_amount, paid_at = p_occurred_at,
             closed_at = NULL, paid_late = now() >= hold_until, updated_at = now()
       WHERE id = v_order.id;
      v_result := 'amount_mismatch';
    ELSIF p_outcome = 'paid' THEN
      -- Money taken counts even after an expiry: the buyer paid, so the order is theirs.
      UPDATE eventhub.ticket_order
         SET status = 'paid', paid_amount_rupiah = p_amount, paid_at = p_occurred_at,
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

REVOKE ALL ON FUNCTION eventhub.ticket_type_taken(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.public_ticket_event(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.public_ticket_offer(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.public_create_ticket_order(text, text, text, text, jsonb, text,
                                                          integer, bigint, integer, integer)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.public_attach_checkout(text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.public_ticket_order_status(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.apply_payment_event(text, text, text, text, text, bigint,
                                                   timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.public_ticket_offer(text, text) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.public_create_ticket_order(text, text, text, text, jsonb, text,
                                                             integer, bigint, integer, integer)
  TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.public_attach_checkout(text, text, text, text) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.public_ticket_order_status(text) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.apply_payment_event(text, text, text, text, text, bigint,
                                                      timestamptz) TO eventhub_app;
