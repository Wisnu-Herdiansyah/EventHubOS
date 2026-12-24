-- ADR-0092: an organizer records that they repaid a buyer directly, for an order the payment
-- provider can never refund (0050). It is a refund of its own kind: made and settled in one step,
-- with no provider. Everything a confirmed refund does follows: tickets stop, seats go back on
-- sale, attendees are released. Expand-only.

ALTER TABLE eventhub.ticket_refund
  -- Repaid by the organizer outside EventHub, on their word; no provider was asked.
  ADD COLUMN direct boolean NOT NULL DEFAULT false,
  -- What the organizer wrote about it. Removed together with the buyer's name and email.
  ADD COLUMN note text CHECK (char_length(note) BETWEEN 1 AND 500),
  ADD CONSTRAINT ticket_refund_direct_shape CHECK (
    CASE WHEN direct THEN provider_refund_id IS NULL AND platform_fee_returned_rupiah = 0
         ELSE note IS NULL END);

-- Records the repayment, for the current organization only. Only when the latest refund failed
-- because the provider can never make it. Outcomes: repaid, not_found, already_refunded (or one is
-- under way), not_repayable.
CREATE FUNCTION eventhub.mark_order_repaid(p_event_id uuid, p_order_id uuid, p_user_id uuid,
                                           p_note text)
  RETURNS TABLE (out_outcome text, out_refund_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_order eventhub.ticket_order;
    v_last eventhub.ticket_refund;
    v_refund uuid;
  BEGIN
    IF p_note IS NULL THEN
      RAISE EXCEPTION 'mark_order_repaid: a note is required';
    END IF;
    SELECT * INTO v_order FROM eventhub.ticket_order
     WHERE id = p_order_id AND event_id = p_event_id
       AND organization_id = eventhub.current_organization_id()
       FOR UPDATE;
    IF v_order.id IS NULL THEN
      RETURN QUERY SELECT 'not_found'::text, NULL::uuid;
      RETURN;
    END IF;
    IF EXISTS (SELECT 1 FROM eventhub.ticket_refund
                WHERE order_id = v_order.id AND status IN ('pending', 'succeeded')) THEN
      RETURN QUERY SELECT 'already_refunded'::text, NULL::uuid;
      RETURN;
    END IF;
    SELECT * INTO v_last FROM eventhub.ticket_refund WHERE order_id = v_order.id
     ORDER BY requested_at DESC, id LIMIT 1;
    IF v_last.failure_reason IS DISTINCT FROM 'not_refundable' THEN
      RETURN QUERY SELECT 'not_repayable'::text, NULL::uuid;
      RETURN;
    END IF;
    INSERT INTO eventhub.ticket_refund (organization_id, order_id, reference, amount_rupiah,
                                        platform_fee_returned_rupiah, requested_by, direct, note)
    VALUES (v_order.organization_id, v_order.id,
            'rfd-' || replace(gen_random_uuid()::text, '-', ''), v_order.paid_amount_rupiah, 0,
            p_user_id, true, p_note)
    RETURNING id INTO v_refund;
    PERFORM eventhub.settle_order_refund(v_refund, NULL, now());
    RETURN QUERY SELECT 'repaid'::text, v_refund;
  END $$;

-- The note is free text about a buyer, so it goes when their name and email do (0048).
CREATE FUNCTION eventhub.erase_refund_notes()
  RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  BEGIN
    UPDATE eventhub.ticket_refund SET note = NULL WHERE order_id = NEW.id AND note IS NOT NULL;
    RETURN NULL;
  END $$;
CREATE TRIGGER ticket_order_erase_refund_notes
  AFTER UPDATE OF personal_data_erased_at ON eventhub.ticket_order
  FOR EACH ROW WHEN (OLD.personal_data_erased_at IS NULL AND NEW.personal_data_erased_at IS NOT NULL)
  EXECUTE FUNCTION eventhub.erase_refund_notes();

REVOKE ALL ON FUNCTION eventhub.mark_order_repaid(uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.erase_refund_notes() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.mark_order_repaid(uuid, uuid, uuid, text) TO eventhub_app;
