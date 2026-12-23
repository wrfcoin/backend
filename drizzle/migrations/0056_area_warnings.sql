-- Official weather warnings for an area. No account, wallet, name, email or IP address: a subscription is
-- one 0.1 degree square (tenths of a degree) plus EITHER a browser push subscription OR an ntfy topic.
--
-- Down (reversible): DROP TABLE area_warning_sent; DROP TABLE area_warning_subscriptions;
CREATE TABLE area_warning_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lat_e1 integer NOT NULL CHECK (lat_e1 BETWEEN -900 AND 900),
  lon_e1 integer NOT NULL CHECK (lon_e1 BETWEEN -1800 AND 1800),
  hazards text[] NOT NULL CHECK (cardinality(hazards) BETWEEN 1 AND 3 AND hazards <@ ARRAY['rain','heat','wind']),
  channel text NOT NULL CHECK (channel IN ('webpush','ntfy')),
  target text NOT NULL CHECK (length(target) BETWEEN 1 AND 1024),
  target_hash text NOT NULL CHECK (target_hash ~ '^[0-9a-f]{64}$'),
  p256dh text,
  auth text,
  created_at timestamptz NOT NULL DEFAULT now(),
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  CHECK ((channel = 'webpush' AND p256dh IS NOT NULL AND auth IS NOT NULL) OR (channel = 'ntfy' AND p256dh IS NULL AND auth IS NULL)),
  UNIQUE (channel, target_hash, lat_e1, lon_e1)
);
--> statement-breakpoint
CREATE INDEX area_warning_subscriptions_square ON area_warning_subscriptions(lat_e1, lon_e1);
--> statement-breakpoint
-- One row per warning sent to a subscription, so a restart or a second process cannot send it twice.
CREATE TABLE area_warning_sent (
  subscription_id uuid NOT NULL REFERENCES area_warning_subscriptions(id) ON DELETE CASCADE,
  warning_key text NOT NULL CHECK (length(warning_key) BETWEEN 1 AND 256),
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (subscription_id, warning_key)
);
