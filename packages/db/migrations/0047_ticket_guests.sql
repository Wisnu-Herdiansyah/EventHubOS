-- Naming the guest on a ticket (ADR-0085). Expand-only.
--
-- A buyer gives a ticket to a guest: the guest becomes (or already is) an attendee and holds that
-- ticket. Each time a ticket changes hands it gets a new ID, so a new QR code: the link its last
-- holder has stops working.

-- This person is an attendee only because of a ticket. Without a working ticket they are not let
-- in, and they stop being an attendee when they lose their last one. False: they registered for
-- free as well, and stay an attendee without tickets. Replaces reading
-- ticket_order.registration_kept, which only knew about buyers and is still written.
ALTER TABLE eventhub.registration ADD COLUMN ticket_only boolean NOT NULL DEFAULT false;
UPDATE eventhub.registration r SET ticket_only = true
 WHERE EXISTS (SELECT 1 FROM eventhub.ticket_order o
                WHERE o.registration_id = r.id AND NOT o.registration_kept)
   AND NOT EXISTS (SELECT 1 FROM eventhub.ticket_order o
                    WHERE o.registration_id = r.id AND o.registration_kept);

-- How often this ticket was given to someone: bounded, since each time sends an email.
ALTER TABLE eventhub.admission_ticket
  ADD COLUMN guest_changes smallint NOT NULL DEFAULT 0 CHECK (guest_changes BETWEEN 0 AND 5);

-- As in 0046, for any holder: working tickets; zero for someone here only because of a ticket
-- who has none left (refunded, or all given to guests); null for a free registration.
CREATE OR REPLACE FUNCTION eventhub.registration_ticket_counts(p_registration_id uuid)
  RETURNS jsonb
  LANGUAGE sql STABLE
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT CASE WHEN k.total = 0 AND NOT r.ticket_only THEN NULL
                ELSE jsonb_build_object('total', k.total, 'checkedIn', k.used) END
      FROM eventhub.registration r
      CROSS JOIN LATERAL (SELECT count(*) AS total, count(t.checked_in_at) AS used
                            FROM eventhub.admission_ticket t
                           WHERE t.registration_id = r.id AND t.voided_at IS NULL) k
     WHERE r.id = p_registration_id
  $$;

-- As in 0046, marking a registration that exists only because of the order.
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
    v_ticket_only boolean;
    v_created boolean := false;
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
    SELECT id, status, ticket_only INTO v_reg, v_status, v_ticket_only FROM eventhub.registration
     WHERE event_id = v_order.event_id AND email = v_order.buyer_email
       AND status IN ('confirmed', 'waitlisted', 'pending')
     ORDER BY (status = 'confirmed') DESC
     LIMIT 1
       FOR UPDATE;
    IF v_reg IS NULL THEN
      INSERT INTO eventhub.registration (organization_id, event_id, email, name,
                                         privacy_policy_url, consented_at, status, ticket_only)
      VALUES (v_order.organization_id, v_order.event_id, v_order.buyer_email, v_order.buyer_name,
              v_order.privacy_policy_url, v_order.created_at, 'confirmed', true)
      RETURNING id INTO v_reg;
      v_created := true;
      v_ticket_only := true;
    ELSIF v_status <> 'confirmed' THEN
      UPDATE eventhub.registration SET status = 'confirmed', ticket_only = true WHERE id = v_reg;
      v_ticket_only := true;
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
       SET registration_id = v_reg, registration_kept = NOT v_ticket_only, updated_at = now()
     WHERE id = v_order.id;
    RETURN QUERY SELECT 'issued'::text, v_reg, v_count, v_created;
  END $$;

-- As in 0046, only the tickets the buyer still holds: one given to a guest before this email went
-- out has a code that is the guest's alone.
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
      JOIN eventhub.admission_ticket t ON t.order_id = o.id AND t.registration_id = r.id
      JOIN eventhub.ticket_type tt ON tt.id = t.ticket_type_id
     WHERE o.id = p_order_id AND o.organization_id = p_organization_id
       AND r.personal_data_erased_at IS NULL
       AND t.voided_at IS NULL
     ORDER BY t.number
  $$;

-- Cancels a registration that existed only because of tickets once it has none in an order that
-- is not refunded, as holder or as buyer. Internal: never called by a role.
CREATE FUNCTION eventhub.release_ticket_registration(p_registration_id uuid, p_by text)
  RETURNS void
  LANGUAGE sql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    UPDATE eventhub.registration r
       SET status = 'cancelled', cancelled_at = now(), cancelled_by = p_by
     WHERE r.id = p_registration_id AND r.status = 'confirmed' AND r.ticket_only
       AND NOT EXISTS (SELECT 1 FROM eventhub.ticket_order o
                        WHERE o.registration_id = r.id AND o.refunded_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM eventhub.admission_ticket t
                         JOIN eventhub.ticket_order o ON o.id = t.order_id
                        WHERE t.registration_id = r.id AND o.refunded_at IS NULL)
  $$;

-- As in 0046, for everyone holding a ticket of the order, not only the buyer.
CREATE OR REPLACE FUNCTION eventhub.settle_order_refund(p_refund_id uuid, p_failure_reason text,
                                                        p_occurred_at timestamptz)
  RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_order eventhub.ticket_order;
    v_refund eventhub.ticket_refund;
    v_holders uuid[];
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
    -- The order's lock keeps its tickets from changing hands meanwhile.
    SELECT array_agg(DISTINCT h.id) INTO v_holders
      FROM (SELECT v_order.registration_id AS id
             UNION SELECT registration_id FROM eventhub.admission_ticket
                    WHERE order_id = v_order.id) h
     WHERE h.id IS NOT NULL;
    PERFORM 1 FROM eventhub.registration WHERE id = ANY (v_holders) ORDER BY id FOR UPDATE;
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
    PERFORM eventhub.release_ticket_registration(h, 'organizer') FROM unnest(v_holders) AS h;
    RETURN 'refund_succeeded';
  END $$;

-- An order's tickets for its public page: who holds each only as buyer or guest, never a name.
-- Empty until tickets are issued and once a refund is asked for.
CREATE FUNCTION eventhub.public_order_tickets(p_reference text)
  RETURNS TABLE (out_number integer, out_ticket_type text, out_guest boolean, out_used boolean,
                 out_can_change boolean)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT t.number, tt.name, t.registration_id <> o.registration_id,
           t.checked_in_at IS NOT NULL,
           t.checked_in_at IS NULL AND t.guest_changes < 5
             AND e.lifecycle IN ('published', 'live') AND e.cancelled_at IS NULL
             AND e.ends_at > now()
             AND b.status = 'confirmed' AND b.personal_data_erased_at IS NULL
             AND (h.status = 'confirmed' OR h.cancelled_by = 'attendee')
      FROM eventhub.ticket_order o
      JOIN eventhub.event e ON e.id = o.event_id
      JOIN eventhub.registration b ON b.id = o.registration_id
      JOIN eventhub.admission_ticket t ON t.order_id = o.id
      JOIN eventhub.registration h ON h.id = t.registration_id
      JOIN eventhub.ticket_type tt ON tt.id = t.ticket_type_id
     WHERE o.reference = p_reference AND t.voided_at IS NULL
     ORDER BY t.number
  $$;

-- Gives one ticket of an order to a guest, or back to the buyer (their own address). The order's
-- reference is the key: only the buyer has it. Outcomes: named, renamed (same guest, spelling
-- fixed), unchanged, not_found, refunded, closed (event over, cancelled or not public), used,
-- blocked (the organizer cancelled the buyer or the holder), too_many.
-- Lock order: order, event, registrations by ID, ticket.
CREATE FUNCTION eventhub.name_ticket_guest(p_reference text, p_number integer, p_name text,
                                           p_email text)
  RETURNS TABLE (out_outcome text, out_organization_id uuid, out_event_id uuid,
                 out_order_id uuid, out_registration_id uuid, out_ticket_id uuid,
                 out_withdrawn_registration_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_order eventhub.ticket_order;
    v_event eventhub.event;
    v_buyer eventhub.registration;
    v_holder eventhub.registration;
    v_guest eventhub.registration;
    v_ticket eventhub.admission_ticket;
    v_new_id uuid;
    v_outcome text;
  BEGIN
    SELECT * INTO v_order FROM eventhub.ticket_order WHERE reference = p_reference FOR UPDATE;
    -- The order's lock is enough to read the ticket's holder: only this function changes it.
    SELECT * INTO v_ticket FROM eventhub.admission_ticket
     WHERE order_id = v_order.id AND number = p_number;
    IF v_order.id IS NULL OR v_ticket.id IS NULL THEN
      RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid,
                          NULL::uuid, NULL::uuid;
      RETURN;
    END IF;
    SELECT * INTO v_event FROM eventhub.event WHERE id = v_order.event_id FOR UPDATE;
    PERFORM 1 FROM eventhub.registration
     WHERE id IN (v_order.registration_id, v_ticket.registration_id)
        OR (event_id = v_order.event_id AND email = p_email
            AND status IN ('confirmed', 'waitlisted', 'pending'))
     ORDER BY id FOR UPDATE;
    SELECT * INTO v_buyer FROM eventhub.registration WHERE id = v_order.registration_id;
    SELECT * INTO v_holder FROM eventhub.registration WHERE id = v_ticket.registration_id;
    SELECT * INTO v_ticket FROM eventhub.admission_ticket WHERE id = v_ticket.id FOR UPDATE;

    v_outcome := CASE
      WHEN v_ticket.voided_at IS NOT NULL THEN 'refunded'
      WHEN v_event.lifecycle NOT IN ('published', 'live') OR v_event.cancelled_at IS NOT NULL
           OR v_event.ends_at <= now() THEN 'closed'
      WHEN v_ticket.checked_in_at IS NOT NULL THEN 'used'
      WHEN v_buyer.status <> 'confirmed' OR v_buyer.personal_data_erased_at IS NOT NULL
           OR (v_holder.status <> 'confirmed'
               AND v_holder.cancelled_by IS DISTINCT FROM 'attendee') THEN 'blocked'
    END;
    IF v_outcome IS NULL AND v_holder.status = 'confirmed' AND v_holder.email = p_email THEN
      -- The same person. Their name is the buyer's to fix only while this order is the one
      -- reason they are here.
      IF v_holder.name <> p_name AND v_holder.ticket_only AND v_holder.id <> v_buyer.id
         AND NOT EXISTS (SELECT 1 FROM eventhub.ticket_order WHERE registration_id = v_holder.id)
         AND NOT EXISTS (SELECT 1 FROM eventhub.admission_ticket
                          WHERE registration_id = v_holder.id AND order_id <> v_order.id) THEN
        UPDATE eventhub.registration SET name = p_name WHERE id = v_holder.id;
        v_outcome := 'renamed';
      ELSE
        v_outcome := 'unchanged';
      END IF;
    ELSIF v_outcome IS NULL AND v_ticket.guest_changes >= 5 THEN
      v_outcome := 'too_many';
    END IF;
    IF v_outcome IS NOT NULL THEN
      RETURN QUERY SELECT v_outcome, v_order.organization_id, v_order.event_id, v_order.id,
                          v_holder.id, v_ticket.id, NULL::uuid;
      RETURN;
    END IF;

    -- As for a buyer: someone already registered is joined, and confirmed if they were waiting.
    SELECT * INTO v_guest FROM eventhub.registration
     WHERE event_id = v_order.event_id AND email = p_email
       AND status IN ('confirmed', 'waitlisted', 'pending')
     ORDER BY (status = 'confirmed') DESC
     LIMIT 1;
    IF v_guest.id IS NULL THEN
      INSERT INTO eventhub.registration (organization_id, event_id, email, name,
                                         privacy_policy_url, status, ticket_only)
      VALUES (v_order.organization_id, v_order.event_id, p_email, p_name,
              v_order.privacy_policy_url, 'confirmed', true)
      RETURNING * INTO v_guest;
    ELSIF v_guest.status <> 'confirmed' THEN
      UPDATE eventhub.registration SET status = 'confirmed', ticket_only = true
       WHERE id = v_guest.id;
    END IF;
    v_new_id := gen_random_uuid();
    UPDATE eventhub.admission_ticket
       SET id = v_new_id, registration_id = v_guest.id, guest_changes = guest_changes + 1
     WHERE id = v_ticket.id;
    IF v_holder.id <> v_buyer.id THEN
      PERFORM eventhub.release_ticket_registration(v_holder.id, 'attendee');
    END IF;
    RETURN QUERY SELECT 'named'::text, v_order.organization_id, v_order.event_id, v_order.id,
                        v_guest.id, v_new_id,
                        CASE WHEN v_holder.id <> v_buyer.id AND v_holder.status = 'confirmed'
                             THEN v_holder.id END;
  END $$;

-- The guests holding tickets of an order, to tell them when it is refunded.
CREATE FUNCTION eventhub.order_guests(p_order_id uuid, p_organization_id uuid)
  RETURNS TABLE (out_registration_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT DISTINCT t.registration_id
      FROM eventhub.admission_ticket t
      JOIN eventhub.ticket_order o ON o.id = t.order_id
     WHERE o.id = p_order_id AND o.organization_id = p_organization_id
       AND t.registration_id <> o.registration_id
  $$;

-- For the worker: what the email to a ticket's new holder says. No row once it changed hands
-- again (its ID is new), was stopped, or the holder is no longer an attendee.
CREATE FUNCTION eventhub.guest_ticket_details(p_ticket_id uuid, p_organization_id uuid)
  RETURNS TABLE (out_email text, out_name text, out_buyer_name text, out_is_buyer boolean,
                 out_event_name text, out_starts_at timestamptz, out_timezone text,
                 out_handle text, out_event_slug text, out_ticket_type text,
                 out_privacy_policy_url text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT r.email, r.name, o.buyer_name, r.id = o.registration_id, e.name, e.starts_at,
           e.timezone, org.public_handle, e.slug, tt.name, o.privacy_policy_url
      FROM eventhub.admission_ticket t
      JOIN eventhub.ticket_order o ON o.id = t.order_id
      JOIN eventhub.registration r ON r.id = t.registration_id
      JOIN eventhub.event e ON e.id = t.event_id
      JOIN eventhub.organization org ON org.id = t.organization_id
      JOIN eventhub.ticket_type tt ON tt.id = t.ticket_type_id
     WHERE t.id = p_ticket_id AND t.organization_id = p_organization_id
       AND t.voided_at IS NULL AND r.status = 'confirmed'
       AND r.personal_data_erased_at IS NULL
  $$;

-- For the worker: what the email to a guest who lost a ticket says.
CREATE FUNCTION eventhub.withdrawn_guest_details(p_registration_id uuid, p_organization_id uuid)
  RETURNS TABLE (out_email text, out_name text, out_event_name text, out_still_coming boolean)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT r.email, r.name, e.name,
           r.status = 'confirmed'
             AND (NOT r.ticket_only
                  OR EXISTS (SELECT 1 FROM eventhub.admission_ticket t
                              WHERE t.registration_id = r.id AND t.voided_at IS NULL))
      FROM eventhub.registration r
      JOIN eventhub.event e ON e.id = r.event_id
     WHERE r.id = p_registration_id AND r.organization_id = p_organization_id
       AND r.personal_data_erased_at IS NULL
  $$;

-- For the worker: the order page a buyer names guests on.
CREATE FUNCTION eventhub.order_reference(p_order_id uuid, p_organization_id uuid)
  RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT reference FROM eventhub.ticket_order
     WHERE id = p_order_id AND organization_id = p_organization_id
  $$;

REVOKE ALL ON FUNCTION eventhub.release_ticket_registration(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.public_order_tickets(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.name_ticket_guest(text, integer, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.order_guests(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.guest_ticket_details(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.withdrawn_guest_details(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.order_reference(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.public_order_tickets(text) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.name_ticket_guest(text, integer, text, text) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.order_guests(uuid, uuid) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.guest_ticket_details(uuid, uuid) TO eventhub_worker;
GRANT EXECUTE ON FUNCTION eventhub.withdrawn_guest_details(uuid, uuid) TO eventhub_worker;
GRANT EXECUTE ON FUNCTION eventhub.order_reference(uuid, uuid) TO eventhub_worker;
