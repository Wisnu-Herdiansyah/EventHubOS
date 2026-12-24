-- ADR-0095: organizers see an order's second payments. Expand-only.

CREATE INDEX payment_alert_second_payment_order_idx ON eventhub.payment_alert (order_id)
  WHERE kind = 'second_payment';

-- One order's second payments, oldest first, for the caller's organization only: it comes from the
-- tenant context, as in RLS, never from an argument. Only what an organizer needs: staff's note,
-- who dealt with it and the provider's payment ID stay with EventHub staff (0052).
CREATE FUNCTION eventhub.order_second_payments(p_order_id uuid)
  RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'amountRupiah', a.reported_amount_rupiah,
             'receivedAt', to_char(a.raised_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'handled', a.resolved_at IS NOT NULL) ORDER BY a.raised_at, a.id), '[]'::jsonb)
      FROM eventhub.payment_alert a
     WHERE a.order_id = p_order_id AND a.kind = 'second_payment'
       AND a.organization_id = eventhub.current_organization_id()
  $$;

REVOKE ALL ON FUNCTION eventhub.order_second_payments(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.order_second_payments(uuid) TO eventhub_app;
