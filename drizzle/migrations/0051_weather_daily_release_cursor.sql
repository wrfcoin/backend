-- Single-row scan cursor for the opt-in on-chain daily temperature release
-- materializer (server/services/weather-daily-release-materializer.ts).
-- Stores ONLY the last scanned finalized height and last materialized UTC day;
-- zero raw observations, fine coordinates, station ids or owner addresses.
--
-- NOT applied at startup: the deployed backend does not run migrations. Apply
-- by hand before setting WRFCOIN_WEATHER_DAILY_RELEASE_ENABLED=true. Rerunnable.
-- Apply after 0050.
--
-- Down (reversible): DROP TABLE weather_daily_release_cursor;
CREATE TABLE IF NOT EXISTS weather_daily_release_cursor (
  id integer PRIMARY KEY CHECK (id = 1),
  last_settled_height bigint NOT NULL DEFAULT 0 CHECK (last_settled_height >= 0),
  last_materialized_day date,
  updated_at timestamptz NOT NULL DEFAULT now()
);
