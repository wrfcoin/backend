-- Public station uptime (Epic 21): one row per station per hour the compare-history sampler looked at it,
-- saying whether the station had a chain reading in the hour before the look
-- (server/services/station-uptime.ts). GET /api/stations/:alias/uptime returns counts only.
-- No coordinates, no owner, no wallet, no reading values. Rows older than 90 days are deleted by the
-- sampler. Nothing here is paid or feeds rewards.
--
-- NOT applied at startup: the deployed backend does not run migrations. Apply by hand before setting
-- STATION_UPTIME_ENABLED=true (which also needs STATION_COMPARE_HISTORY_ENABLED=true and 0046). Rerunnable.
-- Apply after 0049.
--
-- Down (reversible): DROP TABLE station_hourly_presence;
CREATE TABLE IF NOT EXISTS station_hourly_presence (
  station_id text NOT NULL CHECK (length(station_id) BETWEEN 1 AND 128),
  -- Start of the hour (UTC). The hour is the finest time this table holds. Checked on the epoch,
  -- which does not depend on the session time zone (date_trunc on a timestamptz would, and a
  -- half-hour zone would then refuse every UTC hour).
  sampled_hour timestamptz NOT NULL
    CHECK (extract(epoch FROM sampled_hour) / 3600 = floor(extract(epoch FROM sampled_hour) / 3600)),
  reading_seen boolean NOT NULL,
  PRIMARY KEY (station_id, sampled_hour)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS station_hourly_presence_hour_idx ON station_hourly_presence (sampled_hour);
