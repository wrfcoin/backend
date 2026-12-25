/**
 * Fetches NOAA's world model (GFS, 0.25 degree) and writes it for the API (see world-forecast-file.ts).
 *
 * Two runs a day, 5 days in steps of 3 hours, only the few fields the page needs. Everything is written next to the
 * served run and checked; only then is the served run replaced. Any problem leaves the served run as it is.
 *
 * Runs in its own container (Dockerfile.world-forecast) with plain `node`, without packages, secrets or database.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readGribWorld, type GribVariable, type GribWorldField } from './grib-point.ts';
import { DATA_NAME_RE, STEP_HOURS, fileBytes, gridOf, layerOffset, packLayer, readPointer, writePointer, type Layer } from './world-forecast-file.ts';

export const SOURCE = 'https://noaa-gfs-bdp-pds.s3.amazonaws.com';
export const CLIENT_NAME = 'world-forecast-job/1';
const HOUR_MS = 3_600_000;
const RUN_EVERY_HOURS = 12;
/** NOAA finishes the first five days about 4 hours after the run starts. */
const EARLIEST_HOURS = 3.5;
/** A run older than this is not worth fetching: the page would soon hide it. */
const LATEST_HOURS = 30;
const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_FIELD_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const TRIES = 3;
/** A whole run normally takes a few minutes. */
const RUN_LIMIT_MS = 90 * 60_000;
/** Fields of one step before they are read, and some air. */
const WORKING_BYTES = 64 * 1024 * 1024;
/**
 * NOAA rounds each rain amount to 1/16 mm, so the difference of two can be up to 1/16 mm below zero: that is no rain.
 * Further below, the two amounts contradict each other and there is no value.
 */
const RAIN_ROUNDING_MM = 0.0626;

export interface JobOptions {
  dir: string;
  /** Free space that must be left when both runs are on the disk. */
  keepFreeBytes?: number;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
  readField?: (query: { file: string; variable: GribVariable; forecastHour: number; fromHour?: number }) => Promise<GribWorldField>;
  freeBytes?: (dir: string) => Promise<number>;
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  /** Smaller in tests. */
  degrees?: number;
  steps?: number;
}
export type JobResult = { state: 'updated' | 'up_to_date' | 'not_ready' | 'no_space'; runTime: string | null };

class NotThere extends Error {}

const stamp = (runMs: number) => new Date(runMs).toISOString().slice(0, 13).replace(/[-T]/g, '');
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

export function fileUrl(runMs: number, hour: number): string {
  const s = stamp(runMs);
  return `${SOURCE}/gfs.${s.slice(0, 8)}/${s.slice(8)}/atmos/gfs.t${s.slice(8)}z.pgrb2.0p25.f${String(hour).padStart(3, '0')}`;
}

/** The first hour of the amount NOAA gives for a step: amounts start again every 6 hours. */
export const rainStart = (hour: number) => Math.floor((hour - 1) / 6) * 6;

interface Wanted { variable: GribVariable; name: string }
function wantedFields(hour: number): Wanted[] {
  const when = hour === 0 ? 'anl' : `${hour} hour fcst`;
  return [
    { variable: 'temperature', name: `TMP:2 m above ground:${when}` },
    { variable: 'wind_east', name: `UGRD:10 m above ground:${when}` },
    { variable: 'wind_north', name: `VGRD:10 m above ground:${when}` },
    hour === 0 ? { variable: 'land', name: `LAND:surface:${when}` } : { variable: 'precipitation', name: `APCP:surface:${rainStart(hour)}-${hour} hour acc fcst` },
  ];
}

/** Where each wanted field lies in the big file, from NOAA's index of it. A field that is not listed is an error. */
export function findFields(index: string, runMs: number, hour: number): { variable: GribVariable; from: number; to: number }[] {
  const lines = index.split('\n').filter((l) => l !== '').map((l) => {
    const m = /^\d+:(\d+):d=(\d{10}):(.+):$/.exec(l.trim());
    // "1.2:" would be two fields in one message, which GFS does not use for these.
    if (!m) throw new Error(`The index of hour ${hour} has a line that is not understood.`);
    return { at: Number(m[1]), run: m[2], name: m[3] };
  });
  return wantedFields(hour).map(({ variable, name }) => {
    // The first six hours of rain are listed twice with the same amount: the first one is enough.
    const i = lines.findIndex((l) => l.name === name);
    if (i === -1) throw new Error(`The index of hour ${hour} has no "${name}".`);
    if (lines[i].run !== stamp(runMs)) throw new Error(`The index of hour ${hour} belongs to another run.`);
    const from = lines[i].at;
    const to = (lines[i + 1]?.at ?? NaN) - 1;
    if (!(to > from) || to - from >= MAX_FIELD_BYTES) throw new Error(`The index of hour ${hour} gives no usable size for "${name}".`);
    return { variable, from, to };
  });
}

/** 3-hour amounts from the amounts NOAA gives: for hours 0-3 directly, for hours 3-6 as "0-6" minus "0-3". */
export function rainOfStep(amount: ArrayLike<number>, before: ArrayLike<number> | null): Float64Array {
  return Float64Array.from({ length: amount.length }, (_, i) => {
    const mm = before ? amount[i] - before[i] : amount[i];
    if (!Number.isFinite(mm)) return NaN;
    return mm >= 0 ? mm : mm >= -RAIN_ROUNDING_MM ? 0 : NaN;
  });
}

async function readLimited(response: Response, limit: number): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop early closes the connection.
  for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > limit) throw new Error('The answer is larger than allowed.');
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** One GRIB2 message must be whole: it names its own length and ends with "7777". */
export function isWholeMessage(b: Buffer): boolean {
  return b.length > 20 && b.toString('latin1', 0, 4) === 'GRIB' && b[7] === 2 && b.readBigUInt64BE(8) === BigInt(b.length) && b.toString('latin1', b.length - 4) === '7777';
}

export async function updateWorldForecast(options: JobOptions): Promise<JobResult> {
  const { dir, keepFreeBytes = 5 * 1024 ** 3, degrees = 0.25, steps = 41 } = options;
  const now = options.now ?? Date.now;
  const doFetch = options.fetch ?? globalThis.fetch;
  const readField = options.readField ?? ((q) => readGribWorld(q));
  const freeBytes = options.freeBytes ?? (async (d: string) => { const s = await statfs(d); return s.bavail * s.bsize; });
  const wait = options.wait ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const log = options.log ?? (() => {});

  const startedMs = now();
  const get = async <T>(url: string, range: { from: number; to: number } | null, take: (r: Response) => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      if (now() - startedMs > RUN_LIMIT_MS) throw new Error('Fetching the run took too long.');
      try {
        const response = await doFetch(url, {
          redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: { 'user-agent': CLIENT_NAME, ...(range ? { range: `bytes=${range.from}-${range.to}` } : {}) },
        });
        if (response.status === 404) { await response.body?.cancel(); throw new NotThere('NOAA does not have this file.'); }
        if (response.status !== (range ? 206 : 200)) { await response.body?.cancel(); throw new Error(`NOAA answered ${response.status}.`); }
        return await take(response);
      } catch (error) {
        if (error instanceof NotThere || attempt === TRIES) throw error;
        await wait(attempt * 5000);
      }
    }
  };
  const indexOf = async (runMs: number, hour: number) =>
    findFields(await get(`${fileUrl(runMs, hour)}.idx`, null, async (r) => (await readLimited(r, MAX_INDEX_BYTES)).toString('latin1')), runMs, hour);

  const served = await readPointer(dir);
  const servedMs = served ? Date.parse(served.runTime) : -Infinity;
  const lastHour = (steps - 1) * STEP_HOURS;

  // The newest run whose last step is there. A run is only started when it can be finished.
  const newest = Math.floor(now() / (RUN_EVERY_HOURS * HOUR_MS)) * RUN_EVERY_HOURS * HOUR_MS;
  const candidates = [newest, newest - RUN_EVERY_HOURS * HOUR_MS, newest - 2 * RUN_EVERY_HOURS * HOUR_MS]
    .filter((ms) => now() - ms >= EARLIEST_HOURS * HOUR_MS && now() - ms <= LATEST_HOURS * HOUR_MS);
  let runMs: number | null = null;
  for (const ms of candidates) {
    if (ms <= servedMs) return { state: 'up_to_date', runTime: served!.runTime };
    try { await indexOf(ms, lastHour); runMs = ms; break; } catch (error) { if (!(error instanceof NotThere)) throw error; }
  }
  if (runMs === null) return { state: 'not_ready', runTime: served?.runTime ?? null };
  const runTime = isoSeconds(runMs);

  const work = join(dir, 'incoming');
  await rm(work, { recursive: true, force: true });
  // Left over from a run that was stopped between writing its file and serving it, or before the old one was removed.
  for (const name of await readdir(dir)) if (DATA_NAME_RE.test(name) && name !== served?.file) await rm(join(dir, name));

  const bytes = fileBytes(degrees, steps);
  const free = await freeBytes(dir);
  if (free < bytes + WORKING_BYTES + keepFreeBytes) {
    log(`Too little free space for the run of ${runTime}: ${Math.round(free / 1e6)} MB free, ${Math.round((bytes + WORKING_BYTES + keepFreeBytes) / 1e6)} MB needed. The served run stays.`);
    return { state: 'no_space', runTime: served?.runTime ?? null };
  }

  await mkdir(work);
  try {
    const name = `gfs-${stamp(runMs)}.bin`;
    const draft = join(work, name);
    const { columns, rows } = gridOf(degrees);
    const written = createHash('sha256');
    const out = await open(draft, 'w');
    let fetched = 0;
    try {
      let offset = 0;
      const put = async (layer: Layer, step: number, values: ArrayLike<number>) => {
        const data = packLayer(layer, values);
        if (data.length !== columns * rows * 2 || offset !== layerOffset(degrees, steps, step, layer)) throw new Error('The layers do not fit the file.');
        written.update(data);
        await out.writeFile(data);
        offset += data.length;
      };
      let land: Float64Array | null = null;
      let before: Float64Array | null = null;
      for (let step = 0; step < steps; step++) {
        const hour = step * STEP_HOURS;
        const values = {} as Record<GribVariable, Float64Array>;
        for (const { variable, from, to } of await indexOf(runMs, hour)) {
          const message = await get(fileUrl(runMs, hour), { from, to }, async (r) => {
            if (!(r.headers.get('content-range') ?? '').startsWith(`bytes ${from}-${to}/`)) throw new Error('NOAA sent another part of the file.');
            const body = await readLimited(r, to - from + 1);
            if (body.length !== to - from + 1 || !isWholeMessage(body)) throw new Error(`The ${variable} of hour ${hour} is cut off or damaged.`);
            return body;
          });
          fetched += message.length;
          const file = join(work, 'field.grib2');
          await writeFile(file, message);
          const isRain = variable === 'precipitation';
          const field = await readField({ file, variable, forecastHour: hour, ...(isRain ? { fromHour: rainStart(hour) } : {}) });
          if (field.runTime !== runTime || field.columns !== columns || field.rows !== rows) throw new Error(`The ${variable} of hour ${hour} belongs to another run or grid.`);
          values[variable] = field.values;
        }
        await put('temperature', step, values.temperature);
        await put('wind_east', step, values.wind_east);
        await put('wind_north', step, values.wind_north);
        if (hour === 0) {
          land = values.land;
          await put('precipitation', step, new Float64Array(columns * rows).fill(NaN));
        } else {
          await put('precipitation', step, rainOfStep(values.precipitation, hour - rainStart(hour) > STEP_HOURS ? before : null));
          before = values.precipitation;
        }
      }
      await put('land', 0, land as Float64Array);
      if (offset !== bytes) throw new Error('The new file has the wrong size.');
      await out.sync();
    } finally { await out.close(); }

    // Read back what is on the disk before it replaces anything.
    const sha256 = written.digest('hex');
    const onDisk = createHash('sha256');
    for await (const part of createReadStream(draft)) onDisk.update(part as Buffer);
    if (onDisk.digest('hex') !== sha256) throw new Error('The new file was not written correctly.');
    await rename(draft, join(dir, name));
    await writePointer(dir, { format: 1, file: name, runTime, degrees, steps, bytes, sha256 });
    if (served && served.file !== name) await rm(join(dir, served.file), { force: true });
    log(`Serving the run of ${runTime}: ${Math.round(fetched / 1e6)} MB fetched, ${Math.round(bytes / 1e6)} MB on disk.`);
    return { state: 'updated', runTime };
  } finally { await rm(work, { recursive: true, force: true }); }
}

const CHECK_EVERY_MS = 20 * 60_000;
/** After a failure: 1, 2, 4 and then every 6 hours, so a broken run is not fetched again and again. */
export const pauseAfter = (failures: number) => (failures === 0 ? CHECK_EVERY_MS : Math.min(6, 2 ** (failures - 1)) * HOUR_MS);

/** Runs until the signal stops it. A failure is logged and tried again later. */
export async function keepWorldForecast(options: JobOptions, signal: AbortSignal): Promise<void> {
  const log = options.log ?? (() => {});
  let failures = 0;
  while (!signal.aborted) {
    try {
      const result = await updateWorldForecast(options);
      failures = result.state === 'no_space' ? failures + 1 : 0;
    } catch (error) {
      failures++;
      log(`The world forecast was not updated: ${error instanceof Error ? error.message : 'unknown problem'} The served run stays.`);
    }
    await new Promise<void>((done) => {
      const timer = setTimeout(done, pauseAfter(failures));
      signal.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true });
    });
  }
}
