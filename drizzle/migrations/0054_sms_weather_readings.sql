-- Weather readings sent by text message (server/routes/sms-ingest-routes.ts).
--
-- One row per message id, so a message delivered twice is saved once. The sender's phone number and the text itself are
-- never stored: only the values read from it, the provider's message id and the time.
--
-- NOT applied at startup: the deployed backend does not run migrations. Apply by hand before setting TWILIO_AUTH_TOKEN.
-- Until then the route answers that the reading was not saved. Rerunnable. Independent of every other migration.
--
-- Down (reversible): DROP TABLE sms_weather_readings;
CREATE TABLE IF NOT EXISTS "sms_weather_readings" (
  "message_id"       text PRIMARY KEY CHECK ("message_id" ~ '^(SM|MM)[0-9a-f]{32}$'),
  "temperature_c"    double precision CHECK ("temperature_c" BETWEEN -60 AND 60),
  "humidity_percent" double precision CHECK ("humidity_percent" BETWEEN 0 AND 100),
  "pressure_hpa"     double precision CHECK ("pressure_hpa" BETWEEN 870 AND 1085),
  "wind_speed_ms"    double precision CHECK ("wind_speed_ms" BETWEEN 0 AND 100),
  "received_at"      timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls("temperature_c", "humidity_percent", "pressure_hpa", "wind_speed_ms") > 0)
);
