-- ADR-0094: tells the buyer that EventHub noticed their second payment. Expand-only.

-- Worker: who to tell about a second payment, and whether the order's tickets still work. Nothing
-- once the buyer's name and email are removed (0048).
CREATE FUNCTION eventhub.second_payment_details(p_alert_id uuid, p_organization_id uuid)
  RETURNS TABLE (out_email text, out_name text, out_event_name text, out_amount bigint,
                 out_reference text, out_tickets_work boolean)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT o.buyer_email, o.buyer_name, e.name, a.reported_amount_rupiah, o.reference,
           o.status = 'paid' AND NOT EXISTS (
             SELECT 1 FROM eventhub.ticket_refund f
              WHERE f.order_id = o.id AND f.status IN ('pending', 'succeeded'))
      FROM eventhub.payment_alert a
      JOIN eventhub.ticket_order o ON o.id = a.order_id
      JOIN eventhub.event e ON e.id = o.event_id
     WHERE a.id = p_alert_id AND a.organization_id = p_organization_id
       AND a.kind = 'second_payment'
       AND o.personal_data_erased_at IS NULL
  $$;

REVOKE ALL ON FUNCTION eventhub.second_payment_details(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.second_payment_details(uuid, uuid) TO eventhub_worker;
