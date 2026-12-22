-- ADR-0082: paid buyers become attendees.
--
-- A paid order makes its buyer an attendee (one registration per address and event, as for free
-- sign-up) and issues one admission ticket per seat. Each ticket has its own random ID, which is
-- what its QR code holds (as ADR-0029 for registrations), so the buyer can forward tickets to the
-- people they bought for, and each scan admits one person. Once an event has ticket types, its
-- free sign-up is refused: tickets replace it.

-- The registration a paid order made or joined.
ALTER TABLE eventhub.ticket_order ADD COLUMN registration_id uuid;
ALTER TABLE eventhub.ticket_order
  ADD CONSTRAINT ticket_order_registration_fk FOREIGN KEY (organization_id, registration_id)
    REFERENCES eventhub.registration (organization_id, id);

CREATE TABLE eventhub.admission_ticket (
  -- Random (v4): the QR code holds it, so it must not be guessable.
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES eventhub.organization (id),
  event_id         uuid NOT NULL,
  order_id         uuid NOT NULL,
  registration_id  uuid NOT NULL,
  ticket_type_id   uuid NOT NULL,
  -- "Ticket 2 of 3" within its order.
  number           integer NOT NULL CHECK (number BETWEEN 1 AND 10),
  created_at       timestamptz NOT NULL DEFAULT now(),
  checked_in_at    timestamptz,
  checked_in_by    uuid REFERENCES eventhub.app_user (id),
  UNIQUE (order_id, number),
  FOREIGN KEY (organization_id, event_id) REFERENCES eventhub.event (organization_id, id),
  FOREIGN KEY (organization_id, order_id) REFERENCES eventhub.ticket_order (organization_id, id),
  FOREIGN KEY (organization_id, registration_id)
    REFERENCES eventhub.registration (organization_id, id),
  FOREIGN KEY (organization_id, ticket_type_id)
    REFERENCES eventhub.ticket_type (organization_id, id),
  CHECK ((checked_in_at IS NULL) = (checked_in_by IS NULL))
);
CREATE INDEX admission_ticket_registration_idx
  ON eventhub.admission_ticket (registration_id, order_id, number);
CREATE INDEX admission_ticket_event_idx ON eventhub.admission_ticket (organization_id, event_id);
CREATE TRIGGER admission_ticket_tenant_immutable BEFORE UPDATE ON eventhub.admission_ticket
  FOR EACH ROW EXECUTE FUNCTION eventhub.reject_tenant_move();
ALTER TABLE eventhub.admission_ticket ENABLE ROW LEVEL SECURITY;
ALTER TABLE eventhub.admission_ticket FORCE ROW LEVEL SECURITY;
CREATE POLICY admission_ticket_tenant ON eventhub.admission_ticket FOR ALL TO eventhub_app
  USING (organization_id = eventhub.current_organization_id())
  WITH CHECK (organization_id = eventhub.current_organization_id());
-- Staff read tickets and check them in under tenant RLS; tickets are issued only by the function
-- below.
GRANT SELECT ON eventhub.admission_ticket TO eventhub_app;
GRANT UPDATE (checked_in_at, checked_in_by) ON eventhub.admission_ticket TO eventhub_app;

-- Ticket counts for one registration, or null when it holds no tickets (a free registration).
-- Invoker rights: callers see only their own organization's tickets.
CREATE FUNCTION eventhub.registration_ticket_counts(p_registration_id uuid)
  RETURNS jsonb
  LANGUAGE sql STABLE
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT CASE WHEN count(*) = 0 THEN NULL
                ELSE jsonb_build_object('total', count(*), 'checkedIn', count(t.checked_in_at))
           END
      FROM eventhub.admission_ticket t
     WHERE t.registration_id = p_registration_id
  $$;

-- True once an event has ticket types (not stopped): its free sign-up is then refused.
CREATE FUNCTION eventhub.event_sells_tickets(p_event_id uuid)
  RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT EXISTS (SELECT 1 FROM eventhub.ticket_type t
                    WHERE t.event_id = p_event_id AND t.archived_at IS NULL)
  $$;

-- Issues a paid order's tickets, once. The buyer's live registration for the event is joined
-- (a waiting or requested one is confirmed: they paid for a seat); otherwise one is made with
-- the consent they gave when ordering. Event capacity and approval do not apply: the seats were
-- decided by the ticket quantities when the order was made.
--
-- Outcomes: issued, already_issued, not_paid.
CREATE FUNCTION eventhub.issue_order_tickets(p_order_id uuid)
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
    UPDATE eventhub.ticket_order SET registration_id = v_reg, updated_at = now()
     WHERE id = v_order.id;
    RETURN QUERY SELECT 'issued'::text, v_reg, v_count, v_created;
  END $$;

-- Worker: what the tickets email needs, one row per ticket in order.
CREATE FUNCTION eventhub.order_ticket_details(p_order_id uuid, p_organization_id uuid)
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
     ORDER BY t.number
  $$;

-- As in 0035, and refused once the event sells tickets (ADR-0082).
CREATE OR REPLACE FUNCTION eventhub.public_register_with_answers(p_handle text, p_event_slug text,
                                                                p_email text, p_name text,
                                                                p_answers jsonb)
  RETURNS TABLE (out_outcome text, out_registration_id uuid, out_organization_id uuid,
                 out_event_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_event eventhub.event;
    v_existing uuid;
    v_confirmed bigint;
    v_state text;
    v_status text := 'confirmed';
    v_privacy text;
    v_id uuid;
  BEGIN
    SELECT e.* INTO v_event
      FROM eventhub.organization o
      JOIN eventhub.event e ON e.organization_id = o.id AND e.slug = p_event_slug
     WHERE o.public_handle = p_handle
       AND o.status = 'active'
       AND e.lifecycle IN ('published', 'live', 'ended')
       AND coalesce(e.settings->>'visibility', 'public') IN ('public', 'unlisted')
       FOR UPDATE OF e;
    IF v_event.id IS NULL THEN
      RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::uuid, NULL::uuid;
      RETURN;
    END IF;
    IF eventhub.event_sells_tickets(v_event.id) THEN
      RETURN QUERY SELECT 'tickets_only'::text, NULL::uuid, v_event.organization_id, v_event.id;
      RETURN;
    END IF;
    SELECT id INTO v_existing FROM eventhub.registration
     WHERE event_id = v_event.id AND email = p_email
       AND status IN ('confirmed', 'waitlisted', 'pending');
    IF v_existing IS NOT NULL THEN
      UPDATE eventhub.registration SET repeat_notice_at = now()
       WHERE id = v_existing
         AND (repeat_notice_at IS NULL OR repeat_notice_at < now() - interval '10 minutes');
      RETURN QUERY SELECT CASE WHEN FOUND THEN 'already_registered' ELSE 'already_registered_quiet' END,
                          v_existing, v_event.organization_id, v_event.id;
      RETURN;
    END IF;
    -- A declined request is final for this address: no new request and no email.
    IF EXISTS (SELECT 1 FROM eventhub.registration
                WHERE event_id = v_event.id AND email = p_email AND status = 'declined') THEN
      RETURN QUERY SELECT 'already_registered_quiet'::text, NULL::uuid, v_event.organization_id,
                          v_event.id;
      RETURN;
    END IF;
    SELECT count(*) INTO v_confirmed FROM eventhub.registration
     WHERE event_id = v_event.id AND status = 'confirmed';
    v_state := eventhub.registration_state(v_event, v_confirmed, now());
    IF v_state = 'full' AND eventhub.waitlist_has_room(v_event) THEN
      v_status := 'waitlisted';
    ELSIF v_state <> 'open' THEN
      RETURN QUERY SELECT v_state, NULL::uuid, v_event.organization_id, v_event.id;
      RETURN;
    ELSIF coalesce((v_event.settings->'registration'->>'approval')::boolean, false) THEN
      v_status := 'pending';
    END IF;
    v_privacy := v_event.settings->'legal'->>'privacyPolicyUrl';
    IF v_privacy IS NULL THEN
      RETURN QUERY SELECT 'closed'::text, NULL::uuid, v_event.organization_id, v_event.id;
      RETURN;
    END IF;
    INSERT INTO eventhub.registration (organization_id, event_id, email, name, privacy_policy_url,
                                       status, answers)
    VALUES (v_event.organization_id, v_event.id, p_email, p_name, v_privacy, v_status,
            coalesce(p_answers, '{}'::jsonb))
    RETURNING id INTO v_id;
    RETURN QUERY SELECT CASE v_status WHEN 'waitlisted' THEN 'waitlisted'
                                      WHEN 'pending' THEN 'requested'
                                      ELSE 'registered' END,
                        v_id, v_event.organization_id, v_event.id;
  END $$;

REVOKE ALL ON FUNCTION eventhub.registration_ticket_counts(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.event_sells_tickets(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.issue_order_tickets(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.order_ticket_details(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.registration_ticket_counts(uuid) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.issue_order_tickets(uuid) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.order_ticket_details(uuid, uuid) TO eventhub_worker;
