-- How long ticket orders are kept (ADR-0086, closes D15). Expand-only.
-- eventhub:allow-destructive ADR-0086 order retention: scheduled deletes of unpaid orders (30 days) and of paid orders with their lines, tickets and refunds (10 years), inside the reviewed SECURITY DEFINER function only.
--
-- Orders have their own periods, apart from the attendee data of ADR-0074, because sales records
-- must be kept longer: the buyer's name and email 5 years, the rest of a paid order 10 years, and
-- an order that was never paid 30 days.

ALTER TABLE eventhub.ticket_order
  -- When the buyer's name and email were removed.
  ADD COLUMN personal_data_erased_at timestamptz,
  ALTER COLUMN buyer_email DROP NOT NULL,
  ALTER COLUMN buyer_name DROP NOT NULL,
  ADD CONSTRAINT ticket_order_erasure_shape CHECK (
    CASE WHEN personal_data_erased_at IS NULL
      THEN buyer_email IS NOT NULL AND buyer_name IS NOT NULL
      ELSE buyer_email IS NULL AND buyer_name IS NULL
    END);

CREATE INDEX ticket_order_paid_retention_idx ON eventhub.ticket_order (paid_at)
  WHERE paid_at IS NOT NULL;
CREATE INDEX ticket_order_unpaid_retention_idx
  ON eventhub.ticket_order ((coalesce(closed_at, hold_until))) WHERE paid_at IS NULL;

-- One pass over orders past their period, at most p_limit of each kind. Nothing is touched while
-- a refund is under way or before the event is over. Candidates are locked first and checked for
-- refunds afterwards, so a refund asked for at the same moment is always seen.
CREATE FUNCTION eventhub.retention_ticket_orders(p_limit integer)
  RETURNS TABLE (out_kind text, out_orders integer)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_limit integer := least(greatest(p_limit, 1), 5000);
    v_ids uuid[];
    v_unpaid integer;
    v_deleted integer;
    v_erased integer;
  BEGIN
    -- Never paid: closed by the provider, or left waiting when its hold ran out.
    WITH due AS (
      SELECT id FROM eventhub.ticket_order
       WHERE paid_at IS NULL AND coalesce(closed_at, hold_until) <= now() - interval '30 days'
       ORDER BY coalesce(closed_at, hold_until)
       LIMIT v_limit FOR UPDATE SKIP LOCKED)
    SELECT coalesce(array_agg(id), '{}') INTO v_ids FROM due;
    INSERT INTO eventhub.audit_event (organization_id, actor_type, action, target_type,
                                      target_id, correlation_id, metadata)
    SELECT organization_id, 'system', 'retention.unpaid_orders_deleted', 'event', event_id,
           'retention-' || gen_random_uuid(), jsonb_build_object('orders', count(*))
      FROM eventhub.ticket_order WHERE id = ANY (v_ids) GROUP BY organization_id, event_id;
    DELETE FROM eventhub.ticket_order_line WHERE order_id = ANY (v_ids);
    DELETE FROM eventhub.ticket_order WHERE id = ANY (v_ids);
    GET DIAGNOSTICS v_unpaid = ROW_COUNT;

    -- Money was taken: ten years after the payment, or after its refund.
    WITH due AS (
      SELECT o.id FROM eventhub.ticket_order o
        JOIN eventhub.event e ON e.id = o.event_id
       WHERE o.paid_at <= now() - interval '10 years'
         AND coalesce(o.refunded_at, o.paid_at) <= now() - interval '10 years'
         AND e.ends_at <= now()
       ORDER BY o.paid_at
       LIMIT v_limit FOR UPDATE OF o SKIP LOCKED)
    SELECT coalesce(array_agg(id), '{}') INTO v_ids FROM due;
    SELECT coalesce(array_agg(x), '{}') INTO v_ids FROM unnest(v_ids) AS x
     WHERE NOT EXISTS (SELECT 1 FROM eventhub.ticket_refund f
                        WHERE f.order_id = x AND f.status = 'pending');
    INSERT INTO eventhub.audit_event (organization_id, actor_type, action, target_type,
                                      target_id, correlation_id, metadata)
    SELECT organization_id, 'system', 'retention.paid_orders_deleted', 'event', event_id,
           'retention-' || gen_random_uuid(), jsonb_build_object('orders', count(*))
      FROM eventhub.ticket_order WHERE id = ANY (v_ids) GROUP BY organization_id, event_id;
    DELETE FROM eventhub.ticket_refund WHERE order_id = ANY (v_ids);
    DELETE FROM eventhub.admission_ticket WHERE order_id = ANY (v_ids);
    DELETE FROM eventhub.ticket_order_line WHERE order_id = ANY (v_ids);
    DELETE FROM eventhub.ticket_order WHERE id = ANY (v_ids);
    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    -- The buyer's name and email: five years after the payment.
    WITH due AS (
      SELECT o.id FROM eventhub.ticket_order o
        JOIN eventhub.event e ON e.id = o.event_id
       WHERE o.paid_at <= now() - interval '5 years' AND o.personal_data_erased_at IS NULL
         AND e.ends_at <= now()
       ORDER BY o.paid_at
       LIMIT v_limit FOR UPDATE OF o SKIP LOCKED)
    SELECT coalesce(array_agg(id), '{}') INTO v_ids FROM due;
    SELECT coalesce(array_agg(x), '{}') INTO v_ids FROM unnest(v_ids) AS x
     WHERE NOT EXISTS (SELECT 1 FROM eventhub.ticket_refund f
                        WHERE f.order_id = x AND f.status = 'pending');
    UPDATE eventhub.ticket_order
       SET buyer_email = NULL, buyer_name = NULL, personal_data_erased_at = now()
     WHERE id = ANY (v_ids);
    GET DIAGNOSTICS v_erased = ROW_COUNT;
    INSERT INTO eventhub.audit_event (organization_id, actor_type, action, target_type,
                                      target_id, correlation_id, metadata)
    SELECT organization_id, 'system', 'retention.order_buyers_erased', 'event', event_id,
           'retention-' || gen_random_uuid(), jsonb_build_object('orders', count(*))
      FROM eventhub.ticket_order WHERE id = ANY (v_ids) GROUP BY organization_id, event_id;

    RETURN QUERY VALUES ('unpaid_orders_deleted', v_unpaid), ('paid_orders_deleted', v_deleted),
                        ('order_buyers_erased', v_erased);
  END $$;

-- As in 0046, but the order's own period decides whether the buyer can still be told: their
-- attendee record may have been erased long before.
CREATE OR REPLACE FUNCTION eventhub.order_refund_details(p_refund_id uuid, p_organization_id uuid)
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
       AND o.personal_data_erased_at IS NULL
  $$;

-- The provider took money for an order that is not here, such as one deleted unpaid: leave a trace
-- for a person. Platform-level, because no organization is known; the API role may not write such
-- audit rows itself.
CREATE FUNCTION eventhub.record_payment_without_order(p_provider text, p_reference text,
                                                      p_amount bigint, p_correlation_id text)
  RETURNS void
  LANGUAGE sql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    INSERT INTO eventhub.audit_event (organization_id, actor_type, action, target_type,
                                      correlation_id, metadata)
    SELECT NULL, 'system', 'ticket_order.payment_without_order', 'platform', p_correlation_id,
           jsonb_build_object('provider', p_provider, 'reference', p_reference,
                              'paidAmountRupiah', p_amount)
     WHERE NOT EXISTS (SELECT 1 FROM eventhub.ticket_order WHERE reference = p_reference)
  $$;

REVOKE ALL ON FUNCTION eventhub.record_payment_without_order(text, text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.record_payment_without_order(text, text, bigint, text)
  TO eventhub_app;
REVOKE ALL ON FUNCTION eventhub.retention_ticket_orders(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.retention_ticket_orders(integer) TO eventhub_worker;
