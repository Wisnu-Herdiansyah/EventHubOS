-- ADR-0096: the migrator role reaches every row through a policy of its own, not BYPASSRLS, which a
-- managed database's administrator cannot grant. Expand-only; runtime roles are not affected.
--
-- Row-level security is forced, so it also holds for the tables' owner. The reviewed SECURITY
-- DEFINER functions run as that owner. A table added later needs the same policy: a test checks
-- every table.
DO $$
DECLARE
  v_table regclass;
BEGIN
  FOR v_table IN
    SELECT c.oid::regclass FROM pg_class c
     WHERE c.relnamespace = 'eventhub'::regnamespace AND c.relkind IN ('r', 'p')
       AND c.relrowsecurity
     ORDER BY c.relname
  LOOP
    EXECUTE format('CREATE POLICY migrator_all ON %s TO eventhub_migrator USING (true) WITH CHECK (true)',
                   v_table);
  END LOOP;
END $$;
