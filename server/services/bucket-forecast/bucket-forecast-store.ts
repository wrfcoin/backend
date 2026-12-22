/**
 * Storage for bucket forecasts (migration 0049_bucket_forecasts). The routes and the settle job use the
 * BucketStore interface; sqlBucketStore is the PostgreSQL one (tests also run it on a real database).
 */
import type { Query } from '../forecast-verification/observed-verification.js';

export type QuestionStatus = 'open' | 'settled' | 'void';

export interface Question {
  stationId: string; stationAlias: string; day: string; lonTenths: number;
  /** Unix seconds. */
  dayStart: number; closesAt: number;
  loFp: bigint; widthFp: bigint; count: number;
  status: QuestionStatus; highFp: bigint | null; outcome: number | null;
}

/** One read window [dayStart, dayStart + 1 day) and its result. Keyed by the window, never rewritten. */
export interface StationDay { stationId: string; dayStart: number; day: string; status: 'settled' | 'void'; highFp: bigint | null; coveredHours: number }

export interface StoredForecast {
  stationId: string; stationAlias: string; day: string; forecaster: string; walletScheme: string; probs: bigint[];
  submittedAt: number; points: number | null; loss: bigint | null; rps: bigint | null; brier: bigint | null;
  question: Pick<Question, 'status' | 'highFp' | 'outcome' | 'closesAt' | 'loFp' | 'widthFp' | 'count'>;
}

export interface ForecastScoreRow { forecaster: string; rps: bigint; loss: bigint; brier: bigint; points: number }

export interface OpenStation { stationId: string; stationAlias: string; lonTenths: number }

export interface BucketStore {
  /** Registered stations matching the ids or aliases, with their 0.1° longitude (null longitude = skipped). */
  stations(entries: string[]): Promise<OpenStation[]>;
  question(stationId: string, day: string): Promise<Question | null>;
  questionsOn(stationIds: string[], days: string[]): Promise<Question[]>;
  /** Open questions whose stored window started at or before `endedBy` (unix s), oldest first. */
  unsettled(stationId: string, endedBy: number, limit: number): Promise<Question[]>;
  insertQuestion(q: Omit<Question, 'status' | 'highFp' | 'outcome'>, nowSec: number): Promise<boolean>;
  /** Insert or replace the wallet's forecast while the question is open at nowSec; false when closed or missing. */
  upsertForecast(f: { stationId: string; day: string; forecaster: string; walletScheme: string; probs: bigint[] }, nowSec: number): Promise<boolean>;
  entries(stationId: string, day: string): Promise<number>;
  forecastsFor(stationId: string, day: string): Promise<Array<{ forecaster: string; probs: bigint[] }>>;
  /**
   * Move an open question to settled (with every score) or void, in one statement. Scores are written only by
   * the call that wins the open -> settled transition; any later or losing call changes nothing and returns false.
   */
  settle(stationId: string, day: string, result: { status: 'settled'; highFp: bigint; outcome: number; scores: ForecastScoreRow[] } | { status: 'void' }, nowSec: number): Promise<boolean>;
  stationDay(stationId: string, dayStart: number): Promise<StationDay | null>;
  /** First write wins; returns the persisted record (which may be another worker's). */
  saveStationDay(d: StationDay, nowSec: number): Promise<StationDay>;
  /** Newest settled high of a window starting in [sinceStart, beforeStart). */
  latestHigh(stationId: string, sinceStart: number, beforeStart: number): Promise<bigint | null>;
  mine(forecaster: string, limit: number): Promise<StoredForecast[]>;
  scoredSince(fromDay: string, toDay: string): Promise<Array<{ forecaster: string; loss: bigint; points: number; day: string }>>;
}

const big = (v: unknown): bigint | null => (v === null || v === undefined ? null : BigInt(String(v)));
const isoDay = (v: unknown): string => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

const QUESTION_COLS = `station_id, station_alias, day::text AS day, lon_tenths, extract(epoch FROM day_start)::bigint AS day_start,
  extract(epoch FROM closes_at)::bigint AS closes_at, lo_fp, width_fp, bucket_count, status, high_fp, outcome`;

function toQuestion(r: any): Question {
  return {
    stationId: String(r.station_id), stationAlias: String(r.station_alias), day: isoDay(r.day), lonTenths: Number(r.lon_tenths),
    dayStart: Number(r.day_start), closesAt: Number(r.closes_at), loFp: BigInt(String(r.lo_fp)), widthFp: BigInt(String(r.width_fp)),
    count: Number(r.bucket_count), status: r.status, highFp: big(r.high_fp), outcome: r.outcome === null || r.outcome === undefined ? null : Number(r.outcome),
  };
}

export function sqlBucketStore(query: Query): BucketStore {
  const store: BucketStore = {
    async stations(entries) {
      if (entries.length === 0) return [];
      const mod: any = await import('../../utils/station-alias.js');
      const aliasSql = (mod.STATION_ALIAS_SQL ?? mod.default?.STATION_ALIAS_SQL) as string;
      const rows = (await query(`SELECT station_id, ${aliasSql} AS alias, longitude FROM weather_stations
        WHERE station_id = ANY($1::text[]) OR ${aliasSql} = ANY($1::text[]) ORDER BY station_id`, [entries])).rows;
      const out: OpenStation[] = [];
      for (const r of rows) {
        const lon = Number(r.longitude);
        if (r.longitude === null || !Number.isFinite(lon) || lon < -180 || lon > 180) continue;
        out.push({ stationId: String(r.station_id), stationAlias: String(r.alias), lonTenths: Math.round(lon * 10) });
      }
      return out;
    },
    async question(stationId, day) {
      const r = (await query(`SELECT ${QUESTION_COLS} FROM bucket_questions WHERE station_id = $1 AND day = $2::date`, [stationId, day])).rows[0];
      return r ? toQuestion(r) : null;
    },
    async questionsOn(stationIds, days) {
      if (stationIds.length === 0 || days.length === 0) return [];
      return (await query(`SELECT ${QUESTION_COLS} FROM bucket_questions WHERE station_id = ANY($1::text[]) AND day = ANY($2::date[])
        ORDER BY day, station_alias`, [stationIds, days])).rows.map(toQuestion);
    },
    async unsettled(stationId, endedBy, limit) {
      return (await query(`SELECT ${QUESTION_COLS} FROM bucket_questions WHERE station_id = $1 AND status = 'open' AND day_start <= to_timestamp($2)
        ORDER BY day_start ASC LIMIT $3`, [stationId, endedBy, limit])).rows.map(toQuestion);
    },
    async insertQuestion(q, nowSec) {
      const rows = (await query(`INSERT INTO bucket_questions (station_id, station_alias, day, lon_tenths, day_start, closes_at, lo_fp, width_fp,
          bucket_count, status, created_at)
        VALUES ($1, $2, $3::date, $4, to_timestamp($5), to_timestamp($6), $7, $8, $9, 'open', to_timestamp($10))
        ON CONFLICT DO NOTHING RETURNING station_id`,
      [q.stationId, q.stationAlias, q.day, q.lonTenths, q.dayStart, q.closesAt, q.loFp.toString(), Number(q.widthFp), q.count, nowSec])).rows;
      return rows.length === 1;
    },
    async upsertForecast(f, nowSec) {
      // The question row decides: no row comes out of the SELECT once it has closed, so neither path writes.
      const rows = (await query(`INSERT INTO bucket_forecasts (station_id, day, forecaster, wallet_scheme, probs, submitted_at)
        SELECT q.station_id, q.day, $3, $4, $5::integer[], to_timestamp($6) FROM bucket_questions q
        WHERE q.station_id = $1 AND q.day = $2::date AND q.status = 'open' AND q.closes_at > to_timestamp($6)
          AND array_length($5::integer[], 1) = q.bucket_count
        ON CONFLICT (station_id, day, forecaster) DO UPDATE SET probs = EXCLUDED.probs, wallet_scheme = EXCLUDED.wallet_scheme,
          submitted_at = EXCLUDED.submitted_at
        RETURNING forecaster`,
      [f.stationId, f.day, f.forecaster, f.walletScheme, f.probs.map((p) => Number(p)), nowSec])).rows;
      return rows.length === 1;
    },
    async entries(stationId, day) {
      const r = (await query('SELECT count(*)::int AS n FROM bucket_forecasts WHERE station_id = $1 AND day = $2::date', [stationId, day])).rows[0];
      return Number(r?.n ?? 0);
    },
    async forecastsFor(stationId, day) {
      return (await query('SELECT forecaster, probs FROM bucket_forecasts WHERE station_id = $1 AND day = $2::date ORDER BY forecaster', [stationId, day]))
        .rows.map((r) => ({ forecaster: String(r.forecaster), probs: (r.probs as unknown[]).map((p) => BigInt(String(p))) }));
    },
    async settle(stationId, day, result, nowSec) {
      if (result.status === 'void') {
        const rows = (await query(`UPDATE bucket_questions SET status = 'void', settled_at = to_timestamp($3)
          WHERE station_id = $1 AND day = $2::date AND status = 'open' RETURNING station_id`, [stationId, day, nowSec])).rows;
        return rows.length === 1;
      }
      // One statement. The scores join the question row this statement moved out of 'open': a call that does not
      // win that transition (already settled or void, or a racing worker that committed first) writes nothing.
      const rows = (await query(`WITH q AS (
          UPDATE bucket_questions SET status = 'settled', high_fp = $3, outcome = $4, settled_at = to_timestamp($6)
          WHERE station_id = $1 AND day = $2::date AND status = 'open'
          RETURNING station_id, day
        ), s AS (
          SELECT * FROM jsonb_to_recordset($5::text::jsonb) AS x(forecaster text, rps text, loss text, brier text, points integer)
        ), f AS (
          UPDATE bucket_forecasts f SET rps = s.rps, loss = s.loss, brier = s.brier, points = s.points, scored_at = to_timestamp($6)
          FROM s, q WHERE f.station_id = q.station_id AND f.day = q.day AND f.forecaster = s.forecaster
          RETURNING f.forecaster
        )
        SELECT station_id FROM q`,
      [stationId, day, result.highFp.toString(), result.outcome,
        JSON.stringify(result.scores.map((x) => ({ forecaster: x.forecaster, rps: x.rps.toString(), loss: x.loss.toString(), brier: x.brier.toString(), points: x.points }))),
        nowSec])).rows;
      return rows.length === 1;
    },
    async stationDay(stationId, dayStart) {
      const r = (await query(`SELECT station_id, extract(epoch FROM day_start)::bigint AS day_start, day::text AS day, status, high_fp, covered_hours
        FROM bucket_station_days WHERE station_id = $1 AND day_start = to_timestamp($2)`, [stationId, dayStart])).rows[0];
      return r ? { stationId: String(r.station_id), dayStart: Number(r.day_start), day: isoDay(r.day), status: r.status, highFp: big(r.high_fp), coveredHours: Number(r.covered_hours) } : null;
    },
    async saveStationDay(d, nowSec) {
      await query(`INSERT INTO bucket_station_days (station_id, day_start, day, status, high_fp, covered_hours, read_at)
        VALUES ($1, to_timestamp($2), $3::date, $4, $5, $6, to_timestamp($7)) ON CONFLICT (station_id, day_start) DO NOTHING`,
      [d.stationId, d.dayStart, d.day, d.status, d.highFp === null ? null : d.highFp.toString(), d.coveredHours, nowSec]);
      // A separate statement, so it sees a row another worker committed while this insert waited on it.
      const kept = await store.stationDay(d.stationId, d.dayStart);
      if (!kept) throw new Error('station day not persisted');
      return kept;
    },
    async latestHigh(stationId, sinceStart, beforeStart) {
      const r = (await query(`SELECT high_fp FROM bucket_station_days WHERE station_id = $1 AND status = 'settled'
        AND day_start >= to_timestamp($2) AND day_start < to_timestamp($3) ORDER BY day_start DESC LIMIT 1`, [stationId, sinceStart, beforeStart])).rows[0];
      return r ? BigInt(String(r.high_fp)) : null;
    },
    async mine(forecaster, limit) {
      const rows = (await query(`SELECT f.station_id, q.station_alias, f.day::text AS day, f.forecaster, f.wallet_scheme, f.probs,
          extract(epoch FROM f.submitted_at)::bigint AS submitted_at, f.points, f.loss, f.rps, f.brier,
          q.status, q.high_fp, q.outcome, extract(epoch FROM q.closes_at)::bigint AS closes_at, q.lo_fp, q.width_fp, q.bucket_count
        FROM bucket_forecasts f JOIN bucket_questions q ON q.station_id = f.station_id AND q.day = f.day
        WHERE f.forecaster = $1 ORDER BY f.day DESC, q.station_alias LIMIT $2`, [forecaster, limit])).rows;
      return rows.map((r) => ({
        stationId: String(r.station_id), stationAlias: String(r.station_alias), day: isoDay(r.day), forecaster: String(r.forecaster),
        walletScheme: String(r.wallet_scheme), probs: (r.probs as unknown[]).map((p) => BigInt(String(p))), submittedAt: Number(r.submitted_at),
        points: r.points === null ? null : Number(r.points), loss: big(r.loss), rps: big(r.rps), brier: big(r.brier),
        question: { status: r.status, highFp: big(r.high_fp), outcome: r.outcome === null ? null : Number(r.outcome), closesAt: Number(r.closes_at),
          loFp: BigInt(String(r.lo_fp)), widthFp: BigInt(String(r.width_fp)), count: Number(r.bucket_count) },
      }));
    },
    async scoredSince(fromDay, toDay) {
      return (await query(`SELECT f.forecaster, f.loss, f.points, f.day::text AS day FROM bucket_forecasts f
        JOIN bucket_questions q ON q.station_id = f.station_id AND q.day = f.day
        WHERE q.status = 'settled' AND f.loss IS NOT NULL AND f.day >= $1::date AND f.day <= $2::date`, [fromDay, toDay])).rows
        .map((r) => ({ forecaster: String(r.forecaster), loss: BigInt(String(r.loss)), points: Number(r.points), day: isoDay(r.day) }));
    },
  };
  return store;
}
