-- Apply before the new app. Existing checks keep their amounts and follow the ordinary QB-first flow.
-- Retain the origin flag after recording so a handwritten check can never be reprinted.
ALTER TABLE checks
  ADD COLUMN IF NOT EXISTS amount_deferred boolean NOT NULL DEFAULT false
    CONSTRAINT checks_deferred_amount_valid CHECK (
      (NOT amount_deferred AND amount_cents IS NOT NULL AND qb_status <> 'awaiting_amount')
      OR (amount_deferred AND realm_id IS NOT NULL AND payee_qbo_vendor_id IS NOT NULL AND (
        (qb_status = 'awaiting_amount' AND amount_cents IS NULL AND qbo_txn_id IS NULL)
        OR (qb_status IN ('pending','writing','failed','recorded')
            AND amount_cents IS NOT NULL AND amount_cents BETWEEN 1 AND 10000000
            AND print_status = 'printed')
      ))
    ),
  ALTER COLUMN amount_cents DROP NOT NULL;

-- Keep the original slot occupied even after confirmation releases the ordinary active-job index.
-- Failed, canceled and expired attempts can be retried on the same check.
CREATE UNIQUE INDEX IF NOT EXISTS print_jobs_deferred_original
  ON print_jobs (check_id)
  WHERE check_id IS NOT NULL AND payload->>'amountDeferred' = 'true'
    AND status IN ('queued','claimed','submitted','stuck','printed');

CREATE INDEX IF NOT EXISTS checks_unfinished_deferred ON checks (created_at)
  WHERE amount_deferred AND qb_status NOT IN ('recorded','voided');
