-- Data retention (ADR-0074): a sweep and a change to an organization's retention period no
-- longer race. Before, a sweep that started while an Owner lengthened the period could still
-- erase with the old, shorter one. Replaces the function only; privileges are kept.

CREATE OR REPLACE FUNCTION eventhub.retention_erase_attendee_data(p_limit integer)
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
         -- Each organization row is share-locked, without skipping: a change to its period that
         -- is in progress makes the sweep wait, and the period is then checked again against the
         -- committed value. A change started after the sweep waits for the sweep instead.
         FOR UPDATE OF r SKIP LOCKED
         FOR SHARE OF o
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
