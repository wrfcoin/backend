-- Duplicate-device guard for automatic website station registration
-- (server/services/website-station-auto-registration.ts).
--
-- One row per device that was ever handed to the station registrar service, and at most one per station. device_hash is a
-- salted HMAC of provider + canonical device id (a MAC becomes 12 hex), salt in
-- WEBSITE_STATION_DEVICE_HASH_SALT: the raw device id is never stored here. The primary key is what
-- stops the same device being registered automatically for a second station.
--
-- status: 'pending' while one attempt asks the registrar (a second attempt for the device is refused
-- meanwhile); released by that attempt on a definitive refusal, kept on an unknown outcome. 'accepted'
-- once the registrar holds the request. A pending row older than 10 minutes, or an accepted row older
-- than 7 days whose station still exists and is not on chain, may be taken over, but only after the
-- registrar confirms it holds no live request for the holder. There is deliberately NO foreign key to
-- weather_stations: deleting a station must not free its device for a second automatic registration. An
-- operator who has checked a case by hand can delete a row.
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
  -- The attempt that holds the claim (16 random bytes, hex): only it may accept or release it.
  "attempt"     text NOT NULL CHECK ("attempt" ~ '^[0-9a-f]{32}$'),
  "created_at"  timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at"  timestamp with time zone NOT NULL DEFAULT now()
);

-- One claim per station: the registrar's status for a station is then about the one request sent under
-- that claim. A station whose device changed waits until its earlier claim is resolved (accepted, or
-- expired and confirmed unknown to the registrar).
CREATE UNIQUE INDEX IF NOT EXISTS "website_station_device_claims_station_key"
  ON "website_station_device_claims" ("station_id");
