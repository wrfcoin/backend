/**
 * Sends official warnings to the people who asked for a square. Each pass reads every subscribed square once
 * (at most MAX_SQUARES, one a second), then sends each warning once per subscription.
 *
 * A warning is recorded before it is sent, so two processes cannot both send it; when the push service is
 * only temporarily unavailable the record is taken back and the next pass tries again while it is in force.
 * A square that could not be read is skipped and counted: silence is never sent as an all-clear.
 *
 * Browser push needs AREA_WARNINGS_WEB_PUSH_ENABLED=true in addition to the shared VAPID settings.
 * The optional ntfy channel needs its own switch and a dedicated server.
 *
 * OFF unless AREA_WARNINGS_ENABLED=true. Needs migration 0056. Never logs a square, endpoint or topic.
 */
import type { Client, Pool } from '../chain-rewards/store.js';
import { channelConfig, createDeliverer, parseNtfyServer, type ChannelConfig, type Deliverer, type DeliveryTarget, type NotificationMessage } from '../payout-notify/channels.js';
import { isPublicNtfy } from '../payout-notify/ntfy-limit.js';
import { createWarningReader, officialUrl, type Hazard, type OfficialWarning, type ReadWarnings } from './nws-warnings.js';
import { squareName, type Square } from './square.js';

export const areaWarningsEnabled = () => process.env.AREA_WARNINGS_ENABLED === 'true';
export const MAX_SQUARES = 100;
export const PASS_INTERVAL_MS = 10 * 60_000;
export const PACE_MS = 1000;
export const MAX_CONSECUTIVE_FAILURES = 10;
const SENT_RETENTION_DAYS = 90;
/** The longest a push service has to keep a message (RFC 8030 leaves it to the service; they stop at 4 weeks). */
const MAX_PUSH_TTL_SEC = 28 * 24 * 3600;

/** Both warning channels require separate opt-in, independent of payout settings. */
export function areaWarningChannels(env: Record<string, string | undefined> = process.env): ChannelConfig {
  const server = env.AREA_WARNINGS_NTFY_ENABLED === 'true' ? parseNtfyServer(env.AREA_WARNINGS_NTFY_SERVER?.trim() ?? '') : null;
  const publicServer = server !== null && isPublicNtfy(server);
  const webPush = env.AREA_WARNINGS_WEB_PUSH_ENABLED === 'true' ? channelConfig(env).webPush : null;
  return { webPush, ntfyServer: publicServer ? null : server };
}

interface Sub extends DeliveryTarget { id: string; hazards: Hazard[] }

const utc = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

export function warningMessage(square: Square, w: OfficialWarning, nowMs: number): NotificationMessage {
  const url = officialUrl(square);
  return {
    // ntfy takes the title as an HTTP header: printable ASCII only.
    title: w.event.replace(/[^\x20-\x7e]/g, ''),
    body: `Official: ${url}\n${w.headline}\nFrom ${w.office || 'the National Weather Service'}. In force until ${utc(w.endsAt)}. Area ${squareName(square)}. ` +
      'This copy can arrive late; follow the official page.',
    url, tag: w.key.replace(/[^A-Za-z0-9]/g, '').slice(-32), ntfyTag: 'warning',
    // Phones hold back 'normal' messages while asleep; an ended warning must not arrive at all.
    push: { urgency: 'high', ttlSeconds: Math.min(MAX_PUSH_TTL_SEC, Math.max(0, Math.floor((Date.parse(w.endsAt) - nowMs) / 1000))) },
  };
}

async function withClient<T>(pool: Pool, fn: (c: Client) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try { return await fn(client); } finally { client.release(); }
}

export async function runAreaWarningsOnce(o: { channels?: ChannelConfig; pool: Pool; read: ReadWarnings; deliverer: Deliverer; sleep?: (ms: number) => Promise<void>; now?: () => number }) {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const q = (sql: string, params: unknown[] = []) => withClient(o.pool, async c => (await c.query(sql, params as any[])).rows);
  const summary = { squares: 0, readFailures: 0, sent: 0, deferred: 0, failed: 0 };
  const squares = await q(`SELECT DISTINCT lat_e1, lon_e1 FROM area_warning_subscriptions WHERE consecutive_failures<$1
    ORDER BY lat_e1, lon_e1 LIMIT $2`, [MAX_CONSECUTIVE_FAILURES, MAX_SQUARES]);
  for (const row of squares) {
    if (summary.squares > 0) await sleep(PACE_MS);
    summary.squares++;
    const square = { lat: row.lat_e1 / 10, lon: row.lon_e1 / 10 };
    let warnings: OfficialWarning[];
    try {
      const r = await o.read(square);
      warnings = r.covered ? r.warnings : [];
    } catch { summary.readFailures++; continue; }
    if (warnings.length === 0) continue;
    const subs: Sub[] = await q(`SELECT id::text AS id, hazards, channel, target, p256dh, auth FROM area_warning_subscriptions
      WHERE lat_e1=$1 AND lon_e1=$2 AND consecutive_failures<$3 ORDER BY created_at`, [row.lat_e1, row.lon_e1, MAX_CONSECUTIVE_FAILURES]);
    for (const sub of subs) {
      // Pausing one channel must not count as a delivery failure or evict its subscribers.
      if (o.channels && !(sub.channel === 'webpush' ? o.channels.webPush : o.channels.ntfyServer)) continue;
      for (const w of warnings.filter(x => sub.hazards.includes(x.hazard))) {
        // An update may carry a new key: it is not news if a message it replaces was already sent.
        const claimed = await q(`INSERT INTO area_warning_sent (subscription_id, warning_key)
          SELECT s.id, $2 FROM area_warning_subscriptions s WHERE s.id=$1::uuid
            AND NOT EXISTS (SELECT 1 FROM area_warning_sent x WHERE x.subscription_id=s.id AND x.warning_key = ANY($3::text[]))
          ON CONFLICT DO NOTHING RETURNING warning_key`, [sub.id, w.key, [w.id, ...w.replaces]]);
        if (claimed.length === 0) continue;
        const outcome = await o.deliverer.deliver(sub, warningMessage(square, w, now()));
        if (outcome === 'gone') { await q('DELETE FROM area_warning_subscriptions WHERE id=$1::uuid', [sub.id]); break; }
        if (outcome === 'delivered') {
          summary.sent++;
          await q('UPDATE area_warning_subscriptions SET consecutive_failures=0 WHERE id=$1::uuid AND consecutive_failures>0', [sub.id]);
          continue;
        }
        await q('DELETE FROM area_warning_sent WHERE subscription_id=$1::uuid AND warning_key=$2', [sub.id, w.key]);
        if (outcome === 'deferred' || outcome === 'limited') { summary.deferred++; continue; }
        summary.failed++;
        await q('UPDATE area_warning_subscriptions SET consecutive_failures=consecutive_failures+1 WHERE id=$1::uuid', [sub.id]);
        // One that keeps failing must not hold a place another person could have.
        await q('DELETE FROM area_warning_subscriptions WHERE id=$1::uuid AND consecutive_failures>=$2', [sub.id, MAX_CONSECUTIVE_FAILURES]);
        break;
      }
    }
  }
  await q('DELETE FROM area_warning_sent WHERE sent_at < now() - make_interval(days => $1)', [SENT_RETENTION_DAYS]);
  return summary;
}

let active = false;
export async function startAreaWarningNotifier(options: { logger?: { info(m: string, meta?: any): void; warn(m: string, meta?: any): void } } = {}): Promise<boolean> {
  if (!areaWarningsEnabled() || active) return active;
  const initial = areaWarningChannels();
  if (!initial.webPush && !initial.ntfyServer) return false;
  const { pool } = await import('../../../database/db.js');
  const read = createWarningReader();
  const deliverer = createDeliverer({ config: () => areaWarningChannels() });
  const tick = async () => {
    const channels = areaWarningChannels();
    // With nowhere to send, a pass would only count failures against people.
    if (!channels.webPush && !channels.ntfyServer) options.logger?.warn('Area warning pass skipped: no channel is set up');
    else try { options.logger?.info('Area warning pass', await runAreaWarningsOnce({ channels, pool: pool as unknown as Pool, read, deliverer })); }
    catch { options.logger?.warn('Area warning pass failed'); }
    setTimeout(() => { void tick(); }, PASS_INTERVAL_MS).unref?.();
  };
  active = true;
  setTimeout(() => { void tick(); }, 45_000).unref?.();
  return true;
}
