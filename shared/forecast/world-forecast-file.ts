/**
 * The world forecast on disk: written by the world forecast job, read by the API.
 *
 *   current.json            names the run that is served; replaced in one step
 *   gfs-<YYYYMMDDHH>.bin    every value of that run
 *
 * The data file is a row of layers. Each layer is one value for every grid point, as a 16-bit number (little endian),
 * from 90 N, 0 E eastwards and then southwards. For each step the layers are temperature, wind to the east, wind to
 * the north and precipitation; the last layer of the file is land or water. A place is read with one small read per
 * layer, so the API never holds the file in memory.
 *
 * No imports from other project files: the job runs this file with plain `node`.
 */
import { constants } from 'node:fs';
import { open, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const READ_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

export const STEP_HOURS = 3;
export const OLD_AFTER_HOURS = 18;
export const TOO_OLD_AFTER_HOURS = 36;
export const POINTER_NAME = 'current.json';
export const DATA_NAME_RE = /^gfs-\d{10}\.bin$/;
/** The stored number that means "no value". */
export const MISSING = -32768;

export const LAYERS = ['temperature', 'wind_east', 'wind_north', 'precipitation'] as const;
export type Layer = (typeof LAYERS)[number] | 'land';
/** One stored unit: 0.01 degree Celsius, 0.01 m/s, 0.02 mm (so 655 mm in 3 hours still fits). */
const UNIT: Record<Layer, number> = { temperature: 0.01, wind_east: 0.01, wind_north: 0.01, precipitation: 0.02, land: 1 };

export interface WorldPointer {
  format: 1;
  file: string;
  runTime: string;
  degrees: number;
  /** Steps of 3 hours, the first at the start of the run. */
  steps: number;
  bytes: number;
  sha256: string;
}

export const gridOf = (degrees: number) => ({ columns: 360 / degrees, rows: 180 / degrees + 1 });
export const layerBytes = (degrees: number) => gridOf(degrees).columns * gridOf(degrees).rows * 2;
export const fileBytes = (degrees: number, steps: number) => layerBytes(degrees) * (steps * LAYERS.length + 1);
export const layerOffset = (degrees: number, steps: number, step: number, layer: Layer) =>
  layerBytes(degrees) * (layer === 'land' ? steps * LAYERS.length : step * LAYERS.length + LAYERS.indexOf(layer));

/** A value that does not fit is stored as missing, never cut to the limit. */
export function packLayer(layer: Layer, values: ArrayLike<number>): Buffer {
  const out = Buffer.allocUnsafe(values.length * 2);
  for (let i = 0; i < values.length; i++) {
    const n = Math.round(values[i] / UNIT[layer]);
    out.writeInt16LE(n > MISSING && n <= 32767 ? n : MISSING, i * 2);
  }
  return out;
}

function checkPointer(p: any): WorldPointer | null {
  const ok = p?.format === 1 && DATA_NAME_RE.test(p.file) && typeof p.runTime === 'string' && Number.isFinite(Date.parse(p.runTime))
    && typeof p.degrees === 'number' && p.degrees > 0 && Number.isInteger(360 / p.degrees) && Number.isInteger(180 / p.degrees)
    && Number.isInteger(p.steps) && p.steps > 0 && p.steps <= 200 && p.bytes === fileBytes(p.degrees, p.steps) && /^[0-9a-f]{64}$/.test(p.sha256);
  return ok ? p : null;
}

/** The served run, or null when there is none or its note cannot be read. */
export async function readPointer(dir: string): Promise<WorldPointer | null> {
  let file;
  try {
    file = await open(join(dir, POINTER_NAME), READ_NOFOLLOW);
    const text = await file.readFile('utf8');
    return checkPointer(JSON.parse(text));
  } catch { return null; } finally { await file?.close(); }
}

export async function writePointer(dir: string, pointer: WorldPointer): Promise<void> {
  if (!checkPointer(pointer)) throw new Error('The note about the new run is not valid.');
  const next = join(dir, `${POINTER_NAME}.new`);
  await writeFile(next, `${JSON.stringify(pointer)}\n`, { flush: true });
  await rename(next, join(dir, POINTER_NAME));
}

export interface GridPoint { index: number; latitude: number; longitude: number; distanceKm: number }

/** The nearest grid point. 180 W and 180 E are the same point; at a pole every longitude is the same place. */
export function nearestPoint(latitude: number, longitude: number, degrees: number): GridPoint {
  const { columns, rows } = gridOf(degrees);
  const row = Math.min(rows - 1, Math.max(0, Math.round((90 - latitude) / degrees)));
  const column = ((Math.round(longitude / degrees) % columns) + columns) % columns;
  const at = { latitude: 90 - row * degrees, longitude: column * degrees > 180 ? column * degrees - 360 : column * degrees };
  const rad = Math.PI / 180;
  const h = Math.sin(((at.latitude - latitude) * rad) / 2) ** 2
    + Math.cos(latitude * rad) * Math.cos(at.latitude * rad) * Math.sin(((at.longitude - longitude) * rad) / 2) ** 2;
  return { index: row * columns + column, ...at, distanceKm: 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h))) };
}

export interface WorldStep {
  validTime: string;
  temperatureC: number | null;
  windKmh: number | null;
  /** Where the wind comes from. Null in calm air and at the poles. */
  windFromDegrees: number | null;
  /** Rain and melted snow in the 3 hours that end at `validTime`. */
  rainMm: number | null;
}
export type WorldAnswer =
  | { state: 'none' | 'too_old' }
  | { state: 'ok'; runTime: string; ageHours: number; old: boolean; point: { distanceKm: number; overWater: boolean | null }; steps: WorldStep[] };

const tenth = (v: number) => Math.round(v * 10) / 10 + 0;

/** The forecast at the grid point nearest to a place. Reads only the local files; never starts a download. */
export async function readWorldPoint(dir: string, latitude: number, longitude: number, nowMs: number): Promise<WorldAnswer> {
  if (!(Number.isFinite(latitude) && Math.abs(latitude) <= 90 && Number.isFinite(longitude) && Math.abs(longitude) <= 180)) {
    return { state: 'none' };
  }
  for (let attempt = 0; ; attempt++) {
    const pointer = await readPointer(dir);
    if (!pointer) return { state: 'none' };
    const runMs = Date.parse(pointer.runTime);
    const ageHours = (nowMs - runMs) / 3_600_000;
    if (!Number.isFinite(ageHours) || ageHours < -1) return { state: 'none' };
    if (ageHours > TOO_OLD_AFTER_HOURS) return { state: 'too_old' };
    let file;
    try { file = await open(join(dir, pointer.file), READ_NOFOLLOW); } catch (error: any) {
      // The job replaced the run between the two reads: the new note names the new file.
      if (error?.code === 'ENOENT' && attempt === 0) continue;
      return { state: 'none' };
    }
    try {
      if ((await file.stat()).size !== pointer.bytes) return { state: 'none' };
      const point = nearestPoint(latitude, longitude, pointer.degrees);
      const value = async (step: number, layer: Layer): Promise<number | null> => {
        const two = Buffer.alloc(2);
        const { bytesRead } = await file.read(two, 0, 2, layerOffset(pointer.degrees, pointer.steps, step, layer) + point.index * 2);
        const n = two.readInt16LE(0);
        return bytesRead !== 2 || n === MISSING ? null : n * UNIT[layer];
      };
      const steps = await Promise.all(Array.from({ length: pointer.steps }, async (_, step): Promise<WorldStep> => {
        const [temperature, east, north, rain] = await Promise.all(LAYERS.map((layer) => value(step, layer)));
        const speed = east === null || north === null ? null : Math.hypot(east, north) * 3.6;
        const hasDirection = speed !== null && speed >= 1 && Math.abs(point.latitude) < 90;
        return {
          validTime: new Date(runMs + step * STEP_HOURS * 3_600_000).toISOString(),
          temperatureC: temperature === null ? null : tenth(temperature),
          windKmh: speed === null ? null : tenth(speed),
          windFromDegrees: hasDirection ? Math.round((Math.atan2(-(east as number), -(north as number)) * 180) / Math.PI + 360) % 360 : null,
          // Two decimals: the smallest amount NOAA gives is 1/16 mm.
          rainMm: rain === null ? null : Math.round(rain * 100) / 100,
        };
      }));
      const land = await value(0, 'land');
      return {
        state: 'ok', runTime: pointer.runTime, ageHours: tenth(Math.max(0, ageHours)), old: ageHours > OLD_AFTER_HOURS,
        point: { distanceKm: tenth(point.distanceKm), overWater: land === null ? null : land === 0 }, steps,
      };
    } finally { await file.close(); }
  }
}
