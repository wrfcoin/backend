-- Station owners' signed answers about the permanent public archive (server/services/station-archive-consent.ts).
--
-- One row per answer. The latest counter of a station is its answer in force. Rows are only added: the trigger refuses
-- changes and deletions, so a stop cannot quietly disappear. No name, email or IP address is stored. Station ids and
-- owner addresses are private here: no route or log may list this table.
--
-- NOT applied at startup: the deployed backend does not run migrations. Apply by hand before setting
-- STATION_ARCHIVE_CONSENT_ENABLED=true. Rerunnable. Independent of every other migration.
--
-- station_archive_holds: stops placed by an operator (scripts/hold-station-archive.ts). A hold only takes days out; a yes
-- signed after it ends it.
--
-- Down (reversible): DROP TABLE station_archive_consents, station_archive_holds; DROP FUNCTION station_archive_consents_only_add();
CREATE TABLE IF NOT EXISTS "station_archive_consents" (
  "station_id"     text NOT NULL CHECK ("station_id" ~ '^(mob-[0-9a-f]{32}|pws-[0-9a-f]{16})$'),
  "counter"        bigint NOT NULL CHECK ("counter" > 0),
  "chain_id"       text NOT NULL,
  "network_id"     text NOT NULL,
  "owner_address"  text NOT NULL CHECK ("owner_address" ~ '^0x[0-9a-f]{40}$'),
  "owner_pubkey"   text NOT NULL CHECK ("owner_pubkey" ~ '^[0-9a-f]{64}$'),
  "answer"         text NOT NULL CHECK ("answer" IN ('yes', 'no')),
  "notice_kind"    text NOT NULL CHECK ("notice_kind" IN ('phone', 'website')),
  "notice_version" text NOT NULL,
  "notice_sha256"  text NOT NULL CHECK ("notice_sha256" ~ '^[0-9a-f]{64}$'),
  -- Unix seconds: the first is part of the signed message, the second is the server's clock.
  "expires_at"     bigint NOT NULL,
  "signature"      text NOT NULL CHECK ("signature" ~ '^[0-9a-f]{128}$'),
  "received_at"    bigint NOT NULL,
  -- The station's ownership counter on chain when a yes arrived. The yes ends when it moves.
  "owner_nonce"    bigint CHECK ("owner_nonce" >= 0 AND ("answer" = 'no') = ("owner_nonce" IS NULL)),
  PRIMARY KEY ("station_id", "counter")
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION station_archive_consents_only_add() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%: rows are only added', TG_TABLE_NAME;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "station_archive_consents_only_add" ON "station_archive_consents";
--> statement-breakpoint
CREATE TRIGGER "station_archive_consents_only_add" BEFORE UPDATE OR DELETE ON "station_archive_consents"
  FOR EACH ROW EXECUTE FUNCTION station_archive_consents_only_add();
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "station_archive_holds" (
  "station_id" text NOT NULL,
  "placed_at"  bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "station_archive_holds_station_idx" ON "station_archive_holds" ("station_id");
--> statement-breakpoint
DROP TRIGGER IF EXISTS "station_archive_holds_only_add" ON "station_archive_holds";
--> statement-breakpoint
CREATE TRIGGER "station_archive_holds_only_add" BEFORE UPDATE OR DELETE ON "station_archive_holds"
  FOR EACH ROW EXECUTE FUNCTION station_archive_consents_only_add();
