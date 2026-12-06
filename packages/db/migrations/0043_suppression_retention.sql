-- Retention of the email suppression list (ADR-0074, ADR-0043). Expand-only, apart from the
-- scheduled deletes the ADR decided.
-- eventhub:allow-destructive ADR-0074 suppression retention: scheduled deletes of email feedback event IDs (30 days), lifted or old bounces (30 days / 12 months) and spam complaints (24 months), inside the reviewed retention function only.
--
-- Decided with the product owner on 2026-12-06: bounced addresses are kept 12 months after the
-- last bounce (30 days once a later delivery lifted them), spam complaints 24 months after the
-- last complaint. After that, mail to the address is tried again. The provider's event IDs (no
-- addresses) go after 30 days. Replaces the platform purge function; privileges are kept.

CREATE OR REPLACE FUNCTION eventhub.retention_purge_platform_records(p_limit integer)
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
    v_feedback integer;
    v_bounces integer;
    v_complaints integer;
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

    -- The email provider's event IDs (no addresses): only needed to ignore retried webhooks.
    DELETE FROM eventhub.email_feedback_event WHERE (provider, event_id) IN (
      SELECT provider, event_id FROM eventhub.email_feedback_event
       WHERE received_at < now() - interval '30 days'
       LIMIT v_limit FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS v_feedback = ROW_COUNT;

    -- Suppressed addresses (personal data). A bounce goes 12 months after the last one, or 30
    -- days after a later delivery lifted it; a spam complaint is respected for 24 months.
    DELETE FROM eventhub.email_suppression WHERE address IN (
      SELECT address FROM eventhub.email_suppression
       WHERE reason = 'bounce'
         AND (lifted_at < now() - interval '30 days' OR last_event_at < now() - interval '12 months')
       LIMIT v_limit FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS v_bounces = ROW_COUNT;

    DELETE FROM eventhub.email_suppression WHERE address IN (
      SELECT address FROM eventhub.email_suppression
       WHERE reason = 'complaint' AND last_event_at < now() - interval '24 months'
       LIMIT v_limit FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS v_complaints = ROW_COUNT;

    PERFORM set_config('eventhub.retention_purge', 'on', true);
    DELETE FROM eventhub.audit_event WHERE id IN (
      SELECT id FROM eventhub.audit_event
       WHERE occurred_at < now() - interval '24 months'
       LIMIT v_limit FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS v_audit = ROW_COUNT;
    PERFORM set_config('eventhub.retention_purge', 'off', true);

    IF v_outbox + v_processed + v_idempotency + v_invitations + v_audit + v_feedback + v_bounces
       + v_complaints > 0 THEN
      INSERT INTO eventhub.audit_event (organization_id, actor_type, action, target_type,
                                        correlation_id, metadata)
      VALUES (NULL, 'system', 'retention.platform_records_purged', 'platform',
              'retention-' || gen_random_uuid(),
              jsonb_build_object('outboxEvents', v_outbox, 'processedEvents', v_processed,
                                 'idempotencyRecords', v_idempotency,
                                 'invitations', v_invitations, 'auditEntries', v_audit,
                                 'emailFeedbackEvents', v_feedback,
                                 'suppressedBounces', v_bounces,
                                 'suppressedComplaints', v_complaints));
    END IF;

    RETURN QUERY VALUES ('outbox_events', v_outbox), ('processed_events', v_processed),
                        ('idempotency_records', v_idempotency), ('invitations', v_invitations),
                        ('audit_entries', v_audit), ('email_feedback_events', v_feedback),
                        ('suppressed_bounces', v_bounces), ('suppressed_complaints', v_complaints);
  END $$;
