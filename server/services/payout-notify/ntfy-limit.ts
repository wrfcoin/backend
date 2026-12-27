/**
 * A daily limit for ntfy messages sent through the public server (ntfy.sh): at most NTFY_DAILY_MAX in any
 * 24 hours from this backend, of which test messages NTFY_DAILY_TESTS, and NTFY_DAILY_PER_WALLET per wallet.
 * An operator's own ntfy server is not limited here. Browser push never comes this way.
 *
 * The record is one Redis value, so a restart or a second process does not start a new count. It has no
 * expiry on purpose: Redis may evict keys that have one. A message is counted before it is sent and stays
 * counted when sending fails. When the count cannot be read or saved, nothing is sent.
 */
import { createHash } from 'node:crypto';

export const NTFY_DAILY_MAX = 50;
export const NTFY_DAILY_TESTS = 10;
export const NTFY_DAILY_PER_WALLET = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const KEY = 'payout-notify:ntfy-sent:v1';
const MAX_TRIES = 10;

export type NtfyKind = 'payout' | 'test';
/** 'limited': the limit is reached. 'unavailable': the count could not be read or saved. */
export type NtfyPermit = 'ok' | 'limited' | 'unavailable';
export interface NtfyLimiter { take(address: string, kind: NtfyKind): Promise<NtfyPermit> }

/** ntfy.sh itself, however the operator spelled it (the URL parser already lowercases the host). */
export function isPublicNtfy(server: string): boolean {
  return /(^|\.)ntfy\.sh\.*$/.test(new URL(server).hostname);
}

/** [sent at (ms), hashed wallet, is a test] */
type Sent = [number, string, boolean];

function parseSent(raw: string | null): Sent[] {
  if (raw === null) return [];
  const list = JSON.parse(raw);
  if (!Array.isArray(list) || !list.every(e => Array.isArray(e) && Number.isFinite(e[0]) && typeof e[1] === 'string' && typeof e[2] === 'boolean')) throw new Error('unreadable count');
  return list;
}

/** The record with this message added, or null when a limit is reached. */
export function addSent(raw: string | null, address: string, kind: NtfyKind, nowMs: number): string | null {
  const who = createHash('sha256').update(address.toLowerCase()).digest('hex').slice(0, 16);
  // Within a day either way: after a clock that jumped ahead is set back, its entries cannot hold the count for long.
  const sent = parseSent(raw).filter(([at]) => Math.abs(nowMs - at) < DAY_MS);
  if (sent.length >= NTFY_DAILY_MAX) return null;
  if (sent.filter(([, w]) => w === who).length >= NTFY_DAILY_PER_WALLET) return null;
  if (kind === 'test' && sent.filter(([, , t]) => t).length >= NTFY_DAILY_TESTS) return null;
  return JSON.stringify([...sent, [nowMs, who, kind === 'test']]);
}

export interface LimitRedis {
  get(key: string): Promise<string | null>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}
/** Save only if nobody else saved in between ('' = there was no record). */
const SWAP = `if (redis.call('GET', KEYS[1]) or '') == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2]) return 1 end return 0`;

export function createNtfyLimiter(getRedis: () => LimitRedis | Promise<LimitRedis>, now: () => number = Date.now): NtfyLimiter {
  return {
    async take(address, kind) {
      try {
        const redis = await getRedis();
        for (let i = 0; i < MAX_TRIES; i++) {
          const raw = await redis.get(KEY);
          const next = addSent(raw, address, kind, now());
          if (next === null) return 'limited';
          if (Number(await redis.eval(SWAP, 1, KEY, raw ?? '', next)) === 1) return 'ok';
        }
        return 'unavailable';
      } catch { return 'unavailable'; }
    },
  };
}

let shared: NtfyLimiter | null = null;
/** The one limiter of this process: every sender shares the same record. */
export function defaultNtfyLimiter(): NtfyLimiter {
  let redis: Promise<any> | null = null;
  shared ??= createNtfyLimiter(() => {
    redis ??= import('ioredis').then(m => {
      const client = new m.default(process.env.REDIS_URL || 'redis://localhost:6379', { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 3000, commandTimeout: 3000 });
      client.on('error', () => { /* the command fails and the message waits; nothing to log per retry */ });
      return client;
    });
    return redis;
  });
  return shared;
}
