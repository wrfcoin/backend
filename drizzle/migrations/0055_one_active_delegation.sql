-- At most one active delegation per delegator (server/routes/governance-routes.ts POST /delegate).
--
-- Stops with an error, and changes nothing, while any delegator has more than one active row: which one is the
-- person's choice is a decision, not a cleanup. To list them (addresses are private, do not log them):
--   SELECT "delegator", array_agg("id" ORDER BY "created_at" DESC, "id" DESC) FROM "governance_delegations"
--   WHERE "active" GROUP BY "delegator" HAVING count(*) > 1;
--
-- NOT applied at startup: the deployed backend does not run migrations. Rerunnable. The route is correct without this
-- index; the index also guards against any other writer.
--
-- Down (reversible): DROP INDEX governance_delegations_one_active;
DO $$
DECLARE
  duplicated integer;
BEGIN
  IF to_regclass('governance_delegations') IS NULL THEN
    RAISE NOTICE 'governance_delegations is not visible on the search_path; nothing to index';
    RETURN;
  END IF;
  SELECT count(*) INTO duplicated FROM (
    SELECT 1 FROM "governance_delegations" WHERE "active" GROUP BY "delegator" HAVING count(*) > 1
  ) AS d;
  IF duplicated > 0 THEN
    RAISE EXCEPTION '% delegator(s) have more than one active delegation; settle them first (see this file)', duplicated;
  END IF;
  CREATE UNIQUE INDEX IF NOT EXISTS "governance_delegations_one_active" ON "governance_delegations" ("delegator") WHERE "active";
END $$;
