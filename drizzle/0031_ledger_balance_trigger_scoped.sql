-- Scope journal balance verification to the mutated journal_id instead of scanning all ledger_entries.
CREATE OR REPLACE FUNCTION laundry_assert_balanced_journal() RETURNS trigger AS $$
DECLARE
  bad uuid;
BEGIN
  SELECT journal_id INTO bad
  FROM ledger_entries
  WHERE journal_id = COALESCE(NEW.journal_id, OLD.journal_id)
  GROUP BY journal_id
  HAVING COALESCE(SUM(debit_kopeks), 0) <> COALESCE(SUM(credit_kopeks), 0);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'UNBALANCED_JOURNAL: %', bad USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DO $$
DECLARE
  rec RECORD;
  v_journal_id uuid;
BEGIN
  FOR rec IN
    SELECT
      o.id AS order_id,
      o.organization_id,
      adv.id AS advances_account_id,
      rev.id AS revenue_account_id,
      SUM(pi.amount_kopeks)::bigint AS gross_captured
    FROM orders o
    JOIN ledger_accounts adv
      ON adv.organization_id = o.organization_id
     AND adv.code = 'advances'
    JOIN ledger_accounts rev
      ON rev.organization_id = o.organization_id
     AND rev.code = 'revenue'
    JOIN payment_intents pi
      ON pi.organization_id = o.organization_id
     AND pi.order_id = o.id
     AND pi.state IN ('captured', 'partially_refunded', 'refunded', 'disputed', 'chargeback_lost')
     AND EXISTS (
       SELECT 1
       FROM ledger_journals cap
       WHERE cap.organization_id = pi.organization_id
         AND cap.source_type = 'payment_capture'
         AND cap.source_id = pi.id::text
     )
    WHERE o.lifecycle_state IN ('closed', 'cancelled')
      AND NOT EXISTS (
        SELECT 1
        FROM ledger_journals lj
        WHERE lj.organization_id = o.organization_id
          AND lj.source_type = 'revenue_recognition'
          AND lj.source_id = o.id::text
      )
    GROUP BY o.id, o.organization_id, adv.id, rev.id
    HAVING COALESCE(SUM(pi.amount_kopeks), 0) > 0
  LOOP
    v_journal_id := NULL;
    INSERT INTO ledger_journals (organization_id, source_type, source_id, description)
    VALUES (
      rec.organization_id,
      'revenue_recognition',
      rec.order_id::text,
      'Признание выручки по заказу ' || rec.order_id::text
    )
    ON CONFLICT (organization_id, source_type, source_id) DO NOTHING
    RETURNING id INTO v_journal_id;

    IF v_journal_id IS NOT NULL THEN
      INSERT INTO ledger_entries (journal_id, account_id, debit_kopeks, credit_kopeks)
      VALUES
        (v_journal_id, rec.advances_account_id, rec.gross_captured, 0),
        (v_journal_id, rec.revenue_account_id, 0, rec.gross_captured);
    END IF;
  END LOOP;
END;
$$;
--> statement-breakpoint
DO $$
DECLARE
  rec RECORD;
  v_chargebacks_account_id uuid;
  v_journal_id uuid;
BEGIN
  -- Ensure the `chargebacks` account exists for every organization that already has a `clearing` account.
  INSERT INTO ledger_accounts (organization_id, code, name)
  SELECT DISTINCT la.organization_id, 'chargebacks', 'Чарджбэки'
  FROM ledger_accounts la
  WHERE la.code = 'clearing'
  ON CONFLICT (organization_id, code) DO NOTHING;

  -- Backfill chargeback journals for pre-existing disputed / chargeback_lost intents.
  FOR rec IN
    SELECT
      pi.id AS payment_intent_id,
      pi.organization_id,
      clr.id AS clearing_account_id,
      cb.id AS chargebacks_account_id,
      GREATEST(
        0,
        pi.amount_kopeks - COALESCE((
          SELECT SUM(r.amount_kopeks)
          FROM refunds r
          WHERE r.organization_id = pi.organization_id
            AND r.payment_intent_id = pi.id
            AND r.state = 'completed'
        ), 0)
      )::bigint AS disputed_kopeks
    FROM payment_intents pi
    JOIN ledger_accounts clr
      ON clr.organization_id = pi.organization_id
     AND clr.code = 'clearing'
    JOIN ledger_accounts cb
      ON cb.organization_id = pi.organization_id
     AND cb.code = 'chargebacks'
    WHERE pi.state IN ('disputed', 'chargeback_lost')
      AND EXISTS (
        SELECT 1
        FROM ledger_journals cap
        WHERE cap.organization_id = pi.organization_id
          AND cap.source_type = 'payment_capture'
          AND cap.source_id = pi.id::text
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ledger_journals lj
        WHERE lj.organization_id = pi.organization_id
          AND lj.source_type = 'chargeback'
          AND lj.source_id = pi.id::text
      )
  LOOP
    IF rec.disputed_kopeks > 0 THEN
      v_journal_id := NULL;
      INSERT INTO ledger_journals (organization_id, source_type, source_id, description)
      VALUES (
        rec.organization_id,
        'chargeback',
        rec.payment_intent_id::text,
        'Чарджбэк по платежу ' || rec.payment_intent_id::text
      )
      ON CONFLICT (organization_id, source_type, source_id) DO NOTHING
      RETURNING id INTO v_journal_id;

      IF v_journal_id IS NOT NULL THEN
        INSERT INTO ledger_entries (journal_id, account_id, debit_kopeks, credit_kopeks)
        VALUES
          (v_journal_id, rec.chargebacks_account_id, rec.disputed_kopeks, 0),
          (v_journal_id, rec.clearing_account_id, 0, rec.disputed_kopeks);
      END IF;
    END IF;
  END LOOP;
END;
$$;
