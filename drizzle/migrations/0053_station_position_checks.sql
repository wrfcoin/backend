-- Whether each station's position on the chain is on the 0.1 degree grid (server/services/station-public-position.ts).
-- One true or false per station, written by the chain station sync. It holds no position.
--
-- NOT applied at startup: apply by hand before setting STATION_ARCHIVE_CONSENT_ENABLED=true. Rerunnable. Independent of
-- every other migration. Without it, and without the sync, no owner can say yes to the archive.
--
-- Down (reversible): DROP TABLE station_position_checks;
CREATE TABLE IF NOT EXISTS "station_position_checks" (
  "station_id" text PRIMARY KEY,
  "on_grid"    boolean NOT NULL,
  -- Unix seconds.
  "checked_at" bigint NOT NULL
);
