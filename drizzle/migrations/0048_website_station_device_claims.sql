-- Duplicate-device guard for automatic website station registration
-- (server/services/website-station-auto-registration.ts).
--
-- One row per device that was ever handed to the station registrar service. device_hash is a
-- salted HMAC of provider + canonical device id (a MAC becomes 12 hex), salt in
-- WEBSITE_STATION_DEVICE_HASH_SALT: the raw device id is never stored here. The primary key is what
-- stops the same device being registered automatically for a second station.
--
-- status: 'pending' while the registrar is being asked (released when it refuses or cannot be
-- reached; a pending row older than 1 hour may be taken over), 'accepted' once the registrar holds
-- the request. An accepted row may be taken over after 7 days only while its station still exists and
-- is not on chain. There is deliberately NO foreign key to weather_stations: deleting a station must
-- not free its device for a second automatic registration. An operator who has checked a case by hand
-- can delete a row.
--
-- NOT applied at startup: the deployed backend does not run migrations. Apply by hand before
-- setting WEBSITE_STATION_AUTO_REGISTRATION_ENABLED=true. Rerunnable (IF NOT EXISTS). Independent of
-- every other migration.
--
-- Down (reversible): DROP TABLE website_station_device_claims;
CREATE TABLE IF NOT EXISTS "website_station_device_claims" (
  "device_hash" text PRIMARY KEY CHECK ("device_hash" ~ '^[0-9a-f]{64}$'),
  "station_id"  text NOT NULL CHECK ("station_id" ~ '^pws-[0-9a-f]{16}$'),
  "provider"    text NOT NULL CHECK ("provider" ~ '^[a-z0-9_-]{1,32}$'),
  "status"      text NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'accepted')),
  "created_at"  timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at"  timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "website_station_device_claims_station_idx"
  ON "website_station_device_claims" ("station_id");
