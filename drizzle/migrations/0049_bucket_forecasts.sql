-- Bucket forecasts (epic 14, Tony approved 2026-12-10): "what will the highest temperature at this station be
-- on day D?", answered as a chance for each of K ordered 1 °C buckets and scored with the ranked probability
-- score (server/services/forecast-score/bucket-score.ts). Settled from the station's own chain readings.
-- Points only: nothing here is paid, staked or sent to the chain. No IP, email or other personal data.
--
-- NOT applied at startup: the deployed backend does not run migrations. Apply by hand before setting
-- BUCKET_FORECASTS_ENABLED=true. Rerunnable (IF NOT EXISTS).
--
-- Down (reversible): DROP TABLE bucket_forecasts; DROP TABLE bucket_questions; DROP TABLE bucket_station_days;
CREATE TABLE IF NOT EXISTS bucket_station_days (
  -- Raw chain station id: internal only. Public output uses the station alias.
  station_id text NOT NULL CHECK (length(station_id) BETWEEN 1 AND 128),
  -- The window read: [day_start, day_start + 1 day). A question settles on the window it advertised (its own
  -- day_start), so the key is the window, not the day: a station that moves gets a new window, not a rewrite.
  day_start timestamptz NOT NULL,
  -- The station's local standard day (bucket-score.ts rule 3), as the UTC calendar date of the same number.
  day date NOT NULL,
  status text NOT NULL CHECK (status IN ('settled', 'void')),
  -- Highest counted reading of the day in 0.01 °C (null when void), as text: it is a BigInt in the rule.
  high_fp text CHECK (high_fp ~ '^-?[0-9]{1,6}$'),
  covered_hours integer NOT NULL CHECK (covered_hours BETWEEN 0 AND 24),
  read_at timestamptz NOT NULL,
  PRIMARY KEY (station_id, day_start),
  CHECK ((status = 'settled') = (high_fp IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS bucket_questions (
  station_id text NOT NULL CHECK (length(station_id) BETWEEN 1 AND 128),
  station_alias text NOT NULL CHECK (station_alias ~ '^st_[0-9a-f]{12}$'),
  day date NOT NULL,
  -- Longitude in tenths of a degree (the 0.1° coarse position): sets the local day. Never shown.
  lon_tenths integer NOT NULL CHECK (lon_tenths BETWEEN -1800 AND 1800),
  day_start timestamptz NOT NULL,
  closes_at timestamptz NOT NULL,
  lo_fp text NOT NULL CHECK (lo_fp ~ '^-?[0-9]{1,6}$'),
  width_fp integer NOT NULL CHECK (width_fp BETWEEN 1 AND 10000),
  bucket_count integer NOT NULL CHECK (bucket_count BETWEEN 2 AND 16),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'settled', 'void')),
  high_fp text CHECK (high_fp ~ '^-?[0-9]{1,6}$'),
  outcome integer CHECK (outcome BETWEEN 0 AND 15),
  settled_at timestamptz,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (station_id, day),
  CHECK ((status = 'settled') = (outcome IS NOT NULL AND high_fp IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS bucket_questions_status_day_idx ON bucket_questions (status, day);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS bucket_forecasts (
  station_id text NOT NULL,
  day date NOT NULL,
  forecaster text NOT NULL CHECK (forecaster ~ '^0x[0-9a-f]{40}$'),
  -- Which wallet kind signed in (JWT wallet_scheme): ed25519 = 12-word, passkey.
  wallet_scheme text NOT NULL CHECK (wallet_scheme IN ('ed25519', 'session_key', 'passkey')),
  -- Chance per bucket in basis points (sum 10000; checked by the server before insert).
  probs integer[] NOT NULL CHECK (array_length(probs, 1) BETWEEN 2 AND 16),
  submitted_at timestamptz NOT NULL,
  -- Filled when the question settles. loss is the exact ranked score (lower is better), points display only.
  rps text CHECK (rps ~ '^[0-9]{1,20}$'),
  loss text CHECK (loss ~ '^[0-9]{1,20}$'),
  brier text CHECK (brier ~ '^[0-9]{1,20}$'),
  points integer CHECK (points BETWEEN 0 AND 1000000),
  scored_at timestamptz,
  PRIMARY KEY (station_id, day, forecaster),
  FOREIGN KEY (station_id, day) REFERENCES bucket_questions (station_id, day)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS bucket_forecasts_forecaster_idx ON bucket_forecasts (forecaster, day DESC);
