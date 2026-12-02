-- Data retention (ADR-0074). Expand-only, apart from the scheduled deletes the ADR decided.
-- eventhub:allow-destructive ADR-0074 retention: scheduled deletes of processed outbox events, idempotency records, closed invitations (30 days) and audit entries (24 months), inside reviewed SECURITY DEFINER functions only.
--
-- Attendee personal data: each organization chooses how long it is kept after an event ends
-- (3, 6, 12 or 24 months; 12 until chosen). Past that, a worker sweep erases names, email
-- addresses, answers, staff notes, personal-link tokens and feedback comments. Status, times,
-- check-in and ratings stay, so reports and counts are unchanged.
--
-- Platform records: fixed periods, deleted by a second sweep. Every sweep writes audit entries
-- with counts only.

-- ---------------------------------------------------------------------------------------------
-- Organization setting
-- ---------------------------------------------------------------------------------------------
ALTER TABLE eventhub.organization
  ADD COLUMN attendee_retention_months smallint NOT NULL DEFAULT 12
    CHECK (attendee_retention_months IN (3, 6, 12, 24));
GRANT UPDATE (attendee_retention_months) ON eventhub.organization TO eventhub_app;

-- ---------------------------------------------------------------------------------------------
-- Erased registrations
-- ---------------------------------------------------------------------------------------------
-- An erased registration has no name or email address. Relaxing NOT NULL is compatible with
-- existing rows and code; the shape check below keeps both set on every row not erased.
ALTER TABLE eventhub.registration
  ADD COLUMN personal_data_erased_at timestamptz,
  ALTER COLUMN email DROP NOT NULL,
  ALTER COLUMN name DROP NOT NULL,
  ADD CONSTRAINT registration_erasure_shape CHECK (
    CASE WHEN personal_data_erased_at IS NULL
      THEN email IS NOT NULL AND name IS NOT NULL
      ELSE email IS NULL AND name IS NULL AND answers = '{}'::jsonb AND staff_note IS NULL
           AND cancel_token_hash IS NULL AND feedback_token_hash IS NULL
    END);

-- A feedback request keeps its time after erasure, without the link's token.
ALTER TABLE eventhub.registration
  ADD CONSTRAINT registration_feedback_request_pair_v2
    CHECK ((feedback_requested_at IS NULL) = (feedback_token_hash IS NULL)
           OR personal_data_erased_at IS NOT NULL);
ALTER TABLE eventhub.registration DROP CONSTRAINT registration_feedback_request_pair;

-- The sweep looks for events past their period with registrations not yet erased.
CREATE INDEX registration_not_erased_idx
  ON eventhub.registration (organization_id, event_id)
  WHERE personal_data_erased_at IS NULL;

-- Erases attendee personal data of events whose retention period has passed, up to p_limit
-- registrations per call, and writes one audit entry per event (counts only). Returns what was
-- erased, per event. Locked rows are skipped, so several workers can run it.
CREATE FUNCTION eventhub.retention_erase_attendee_data(p_limit integer)
  RETURNS TABLE (out_organization_id uuid, out_event_id uuid, out_erased integer)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  BEGIN
    RETURN QUERY
    WITH due AS (
      SELECT r.id, r.organization_id, r.event_id, o.attendee_retention_months AS months
        FROM eventhub.registration r
        JOIN eventhub.event e ON e.id = r.event_id AND e.organization_id = r.organization_id
        JOIN eventhub.organization o ON o.id = r.organization_id
       WHERE r.personal_data_erased_at IS NULL
         AND e.ends_at + make_interval(months => o.attendee_retention_months) <= now()
       ORDER BY e.ends_at, r.id
       LIMIT least(greatest(p_limit, 1), 5000)
         FOR UPDATE OF r SKIP LOCKED
    ), erased AS (
      UPDATE eventhub.registration r
         SET email = NULL, name = NULL, answers = '{}'::jsonb, staff_note = NULL,
             cancel_token_hash = NULL, feedback_token_hash = NULL,
             personal_data_erased_at = now()
        FROM due
       WHERE r.id = due.id AND r.organization_id = due.organization_id
      RETURNING r.organization_id, r.event_id, due.months
    ), comments AS (
      UPDATE eventhub.event_feedback f SET comment = NULL
        FROM due
       WHERE f.organization_id = due.organization_id AND f.registration_id = due.id
         AND f.comment IS NOT NULL
      RETURNING 1
    ), counted AS (
      SELECT x.organization_id, x.event_id, max(x.months)::int AS months, count(*)::int AS n
        FROM erased x
       GROUP BY x.organization_id, x.event_id
    ), audited AS (
      INSERT INTO eventhub.audit_event (organization_id, actor_type, action, target_type,
                                        target_id, correlation_id, metadata)
      SELECT c.organization_id, 'system', 'retention.attendee_data_erased', 'event', c.event_id,
             'retention-' || gen_random_uuid(),
             jsonb_build_object('registrations', c.n, 'retentionMonths', c.months)
        FROM counted c
      RETURNING 1
    )
    SELECT c.organization_id, c.event_id, c.n FROM counted c;
  END $$;

-- ---------------------------------------------------------------------------------------------
-- Platform records
-- ---------------------------------------------------------------------------------------------
-- The audit log stays append-only, except for one case: inside the retention function, which
-- sets eventhub.retention_purge for its own transaction, entries older than 24 months may be
-- deleted. No runtime role holds DELETE on the table, so only that function can reach this.
CREATE FUNCTION eventhub.audit_event_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    IF TG_OP = 'DELETE'
       AND current_setting('eventhub.retention_purge', true) = 'on'
       AND OLD.occurred_at < now() - interval '24 months' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END $$;
CREATE TRIGGER audit_event_retention_guard BEFORE UPDATE OR DELETE ON eventhub.audit_event
  FOR EACH ROW EXECUTE FUNCTION eventhub.audit_event_guard();
DROP TRIGGER audit_event_append_only ON eventhub.audit_event;

-- Deletes platform records past their period, up to p_limit of each kind per call, and writes
-- one platform audit entry with the counts when anything was deleted. Returns the counts.
--   processed (published) outbox events, and the consumers' dedupe ledger: 30 days
--   idempotency records: 30 days after they were created, once expired
--   invitations accepted, revoked or expired: 30 days after that
--   audit entries: 24 months
-- Dead outbox events are kept until an operator replays or reviews them.
CREATE FUNCTION eventhub.retention_purge_platform_records(p_limit integer)
  RETURNS TABLE (out_kind text, out_deleted integer)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_limit integer := least(greatest(p_limit, 1), 10000);
    v_outbox integer;
    v_processed integer;
    v_idempotency integer;
    v_invitations integer;
    v_audit integer;
  BEGIN
    DELETE FROM eventhub.outbox_event WHERE id IN (
      SELECT id FROM eventhub.outbox_event
       WHERE status = 'published' AND published_at < now() - interval '30 days'
       LIMIT v_limit FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS v_outbox = ROW_COUNT;

    DELETE FROM eventhub.processed_event WHERE (consumer, event_id) IN (
      SELECT consumer, event_id FROM eventhub.processed_event
       WHERE processed_at < now() - interval '30 days'
       LIMIT v_limit FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS v_processed = ROW_COUNT;

    DELETE FROM eventhub.idempotency_key WHERE (actor_id, scope, key) IN (
      SELECT actor_id, scope, key FROM eventhub.idempotency_key
       WHERE created_at < now() - interval '30 days' AND expires_at < now()
       LIMIT v_limit FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS v_idempotency = ROW_COUNT;

    DELETE FROM eventhub.invitation WHERE id IN (
      SELECT id FROM eventhub.invitation
       -- When it closed: accepted, revoked, or (pending or expired) when it lapsed.
       WHERE coalesce(accepted_at, revoked_at, expires_at) < now() - interval '30 days'
       LIMIT v_limit FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS v_invitations = ROW_COUNT;

    PERFORM set_config('eventhub.retention_purge', 'on', true);
    DELETE FROM eventhub.audit_event WHERE id IN (
      SELECT id FROM eventhub.audit_event
       WHERE occurred_at < now() - interval '24 months'
       LIMIT v_limit FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS v_audit = ROW_COUNT;
    PERFORM set_config('eventhub.retention_purge', 'off', true);

    IF v_outbox + v_processed + v_idempotency + v_invitations + v_audit > 0 THEN
      INSERT INTO eventhub.audit_event (organization_id, actor_type, action, target_type,
                                        correlation_id, metadata)
      VALUES (NULL, 'system', 'retention.platform_records_purged', 'platform',
              'retention-' || gen_random_uuid(),
              jsonb_build_object('outboxEvents', v_outbox, 'processedEvents', v_processed,
                                 'idempotencyRecords', v_idempotency,
                                 'invitations', v_invitations, 'auditEntries', v_audit));
    END IF;

    RETURN QUERY VALUES ('outbox_events', v_outbox), ('processed_events', v_processed),
                        ('idempotency_records', v_idempotency), ('invitations', v_invitations),
                        ('audit_entries', v_audit);
  END $$;

-- ---------------------------------------------------------------------------------------------
-- Existing sweeps never pick an erased registration (they have no address to write to).
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION eventhub.waitlist_closing(p_limit integer)
  RETURNS TABLE (out_registration_id uuid, out_organization_id uuid, out_email text,
                 out_name text, out_event_name text, out_org_name text, out_handle text,
                 out_event_slug text)
  LANGUAGE sql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT r.id, r.organization_id, r.email, r.name, e.name, o.display_name, o.public_handle,
           e.slug
      FROM eventhub.registration r
      JOIN eventhub.event e ON e.id = r.event_id AND e.organization_id = r.organization_id
      JOIN eventhub.organization o ON o.id = r.organization_id
     WHERE r.status = 'waitlisted' AND r.waitlist_closed_at IS NULL
       AND r.personal_data_erased_at IS NULL
       AND (e.lifecycle IN ('ended', 'archived')
            OR now() >= coalesce((e.settings->'registration'->>'closesAt')::timestamptz, e.ends_at))
     ORDER BY r.created_at, r.id
     LIMIT least(greatest(p_limit, 1), 500)
       FOR UPDATE OF r SKIP LOCKED
  $$;

CREATE OR REPLACE FUNCTION eventhub.event_feedback_due(p_limit integer)
  RETURNS TABLE (out_registration_id uuid, out_organization_id uuid, out_email text,
                 out_name text, out_event_name text, out_org_name text, out_handle text)
  LANGUAGE sql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT r.id, r.organization_id, r.email, r.name, e.name, o.display_name, o.public_handle
      FROM eventhub.registration r
      JOIN eventhub.event e ON e.id = r.event_id AND e.organization_id = r.organization_id
      JOIN eventhub.organization o ON o.id = r.organization_id
     WHERE r.status = 'confirmed' AND r.feedback_requested_at IS NULL
       AND r.personal_data_erased_at IS NULL
       AND e.settings->'feedback'->>'enabled' = 'true'
       AND e.lifecycle IN ('published', 'live', 'ended')
       AND e.cancelled_at IS NULL
       AND e.ends_at <= now()
       AND e.ends_at > now() - interval '7 days'
       AND o.public_handle IS NOT NULL
       AND (r.checked_in_at IS NOT NULL
            OR NOT EXISTS (SELECT 1 FROM eventhub.registration x
                            WHERE x.organization_id = e.organization_id AND x.event_id = e.id
                              AND x.checked_in_at IS NOT NULL))
     ORDER BY e.ends_at, r.created_at, r.id
     LIMIT least(greatest(p_limit, 1), 500)
       FOR UPDATE OF r SKIP LOCKED
  $$;

-- An announcement still being delivered skips anyone erased in the meantime.
CREATE OR REPLACE FUNCTION eventhub.announcement_pending(p_announcement_id uuid, p_organization_id uuid)
  RETURNS TABLE (out_registration_id uuid, out_email text, out_name text, out_active boolean,
                 out_subject text, out_body text, out_event_name text, out_org_name text,
                 out_handle text, out_event_slug text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT r.id, r.email, r.name,
           CASE WHEN a.audience = 'requests' THEN r.status = 'pending'
                ELSE r.status = 'confirmed'
                  OR (r.status IN ('waitlisted', 'pending')
                      AND a.audience = 'registered_and_waitlist')
           END
             AND r.personal_data_erased_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM eventhub.email_suppression s
                              WHERE s.address = lower(r.email) AND s.lifted_at IS NULL),
           a.subject, a.body, e.name, o.display_name, o.public_handle, e.slug
      FROM eventhub.announcement a
      JOIN eventhub.announcement_recipient ar
        ON ar.announcement_id = a.id AND ar.organization_id = a.organization_id
      JOIN eventhub.registration r
        ON r.id = ar.registration_id AND r.organization_id = a.organization_id
      JOIN eventhub.event e ON e.id = a.event_id AND e.organization_id = a.organization_id
      JOIN eventhub.organization o ON o.id = a.organization_id
     WHERE a.id = p_announcement_id AND a.organization_id = p_organization_id
       AND ar.delivered_at IS NULL AND ar.skipped_at IS NULL
     ORDER BY r.id
  $$;

REVOKE ALL ON FUNCTION eventhub.retention_erase_attendee_data(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.retention_purge_platform_records(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.audit_event_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.retention_erase_attendee_data(integer) TO eventhub_worker;
GRANT EXECUTE ON FUNCTION eventhub.retention_purge_platform_records(integer) TO eventhub_worker;
