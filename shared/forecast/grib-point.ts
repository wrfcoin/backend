/**
 * One forecast value at one place, read from a GRIB2 file with ecCodes' `grib_ls`.
 *
 * Runs on the forecaster's own computer (scripts/wrfcoin-grib-extract.mjs). It only answers what the file says:
 * a value that is missing, ambiguous or too far away is an error, never a guess.
 *
 * The program is started without a shell and with fixed options. The file is passed as an absolute path, so a file
 * name can never be read as an option. File size, run time and output size are limited.
 *
 * This file has no imports from other project files on purpose: plain `node` must be able to load it.
 */
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';

/** A whole 0.25 degree GFS file is about 512 MB. */
export const GRIB_MAX_FILE_BYTES = 600 * 1024 * 1024;
export const GRIB_TIMEOUT_MS = 60_000;
export const GRIB_MAX_OUTPUT_BYTES = 1024 * 1024;
/** The nearest grid point must be this close. The coarsest common grid (1 degree) stays below 80 km. */
export const GRIB_MAX_DISTANCE_KM = 100;

/** What the forecast kit takes, each at one exact height: a file also holds the same quantity at other heights. */
export const GRIB_VARIABLES = {
  temperature: { shortName: '2t', typeOfLevel: 'heightAboveGround', level: 2, fileUnits: 'K', units: '°C', convert: (v: number) => v - 273.15 },
  relative_humidity: { shortName: '2r', typeOfLevel: 'heightAboveGround', level: 2, fileUnits: '%', units: '%', convert: (v: number) => v },
  pressure: { shortName: 'sp', typeOfLevel: 'surface', level: 0, fileUnits: 'Pa', units: 'hPa', convert: (v: number) => v / 100 },
} as const;
export type GribVariable = keyof typeof GRIB_VARIABLES;
export const isGribVariable = (v: unknown): v is GribVariable => typeof v === 'string' && Object.prototype.hasOwnProperty.call(GRIB_VARIABLES, v);

export const PRESSURE_NOTE = "This is the pressure at the model's ground. If your station stands higher or lower than the model's ground, its pressure differs.";

export interface GribPoint {
  variable: GribVariable;
  value: number;
  units: string;
  /** The value and units exactly as the file has them. */
  file: { value: number; units: string; shortName: string; level: number; typeOfLevel: string; centre: string };
  runTime: string;
  forecastHour: number;
  validTime: string;
  requested: { latitude: number; longitude: number };
  gridPoint: { latitude: number; longitude: number; distanceKm: number };
  note?: string;
}

export interface GribPointQuery {
  file: string;
  variable: GribVariable;
  latitude: number;
  longitude: number;
  /** Needed only when the file holds more than one forecast hour. */
  forecastHour?: number;
}
export interface GribPointOptions { program?: string; timeoutMs?: number; maxFileBytes?: number; maxOutputBytes?: number }

export class GribPointError extends Error {}

const KEYS = 'shortName,typeOfLevel,level,units,dataDate,dataTime,stepRange,stepUnits,centre,bitmapPresent,missingValue';
const round = (v: number, digits: number) => Number(v.toFixed(digits));

function run(program: string, args: string[], timeoutMs: number, maxBuffer: number): Promise<string> {
  return new Promise((done, failed) => {
    execFile(program, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer, windowsHide: true, encoding: 'utf8' }, (error: any, stdout, stderr) => {
      if (!error && /No messages found/i.test(String(stderr))) return failed(new GribPointError('This is not a GRIB2 file.'));
      if (!error) return done(stdout);
      if (error.code === 'ENOENT') {
        return failed(new GribPointError('The program grib_ls was not found. It is part of ecCodes: "sudo apt install libeccodes-tools" on Ubuntu, "brew install eccodes" on a Mac.'));
      }
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return failed(new GribPointError('grib_ls printed more than expected. The file holds too many matching fields.'));
      if (error.killed) return failed(new GribPointError(`Reading the file took longer than ${Math.round(timeoutMs / 1000)} seconds.`));
      if (/out of the grid area/i.test(String(stderr))) return failed(new GribPointError('This place is outside the area of the file.'));
      return failed(new GribPointError('grib_ls could not read this file. It may be damaged, cut off or not a GRIB2 file.'));
    });
  });
}

/** Turns what `grib_ls -j -l` prints into one answer, or says why there is none. */
export function parseGribPoint(stdout: string, query: GribPointQuery): GribPoint {
  const want = GRIB_VARIABLES[query.variable];
  let fields: any;
  try { fields = JSON.parse(stdout); } catch { throw new GribPointError('grib_ls gave an answer that could not be read.'); }
  if (!Array.isArray(fields)) throw new GribPointError('grib_ls gave an answer that could not be read.');
  const matching = fields.filter((f) => f?.keys?.shortName === want.shortName && f.keys.typeOfLevel === want.typeOfLevel && f.keys.level === want.level);
  if (matching.length === 0) throw new GribPointError(`The file has no ${query.variable} at the needed height (${want.shortName}, ${want.typeOfLevel} ${want.level}).`);

  const hourOf = (f: any): number => {
    // stepUnits 1 = hours. A range like "0-6" is a mean or a total over time, not a value at one time.
    if (f.keys.stepUnits !== 1 || !/^\d{1,4}$/.test(String(f.keys.stepRange))) throw new GribPointError('The file gives this value for a time span or in other steps than whole hours.');
    return Number(f.keys.stepRange);
  };
  const runOf = (f: any) => `${f.keys.dataDate}/${f.keys.dataTime}`;
  const chosen = query.forecastHour === undefined ? matching : matching.filter((f) => hourOf(f) === query.forecastHour);
  if (chosen.length === 0) throw new GribPointError(`The file has no forecast for hour ${query.forecastHour}. It has: ${[...new Set(matching.map(hourOf))].join(', ')}.`);
  if (chosen.length > 1) {
    const hours = [...new Set(chosen.map(hourOf))];
    if (hours.length > 1) throw new GribPointError(`The file has several forecast hours (${hours.join(', ')}). Choose one with --hour.`);
    throw new GribPointError(new Set(chosen.map(runOf)).size > 1 ? 'The file has several model runs. Use a file with one run.' : 'The file has this value more than once, for example from several ensemble members.');
  }

  const [field] = chosen;
  const { keys } = field;
  if (keys.units !== want.fileUnits) throw new GribPointError(`The file gives ${query.variable} in "${keys.units}", expected "${want.fileUnits}".`);
  const near = Array.isArray(field.neighbours) && field.neighbours.length === 1 ? field.neighbours[0] : null;
  const numbers = near && [near.value, near.latitude, near.longitude, near.distance];
  if (!numbers || !numbers.every((n: unknown) => typeof n === 'number' && Number.isFinite(n))) throw new GribPointError('The file has no value at this place.');
  if (keys.bitmapPresent === 1 && near.value === keys.missingValue) throw new GribPointError('The file has no value at this place.');
  if (near.distance > GRIB_MAX_DISTANCE_KM) throw new GribPointError(`The nearest grid point is ${Math.round(near.distance)} km away. The limit is ${GRIB_MAX_DISTANCE_KM} km.`);

  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(String(keys.dataDate));
  const time = /^(\d{2})(\d{2})$/.exec(String(keys.dataTime).padStart(4, '0'));
  const runMs = date && time ? Date.UTC(+date[1], +date[2] - 1, +date[3], +time[1], +time[2]) : NaN;
  if (!Number.isFinite(runMs)) throw new GribPointError('The file does not say when the model run started.');
  const forecastHour = hourOf(field);
  const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
  return {
    variable: query.variable, value: round(want.convert(near.value), 2), units: want.units,
    file: { value: near.value, units: keys.units, shortName: keys.shortName, level: keys.level, typeOfLevel: keys.typeOfLevel, centre: String(keys.centre) },
    runTime: iso(runMs), forecastHour, validTime: iso(runMs + forecastHour * 3_600_000),
    requested: { latitude: query.latitude, longitude: query.longitude },
    gridPoint: { latitude: near.latitude, longitude: near.longitude > 180 ? round(near.longitude - 360, 6) : near.longitude, distanceKm: round(near.distance, 1) },
    ...(query.variable === 'pressure' ? { note: PRESSURE_NOTE } : {}),
  };
}

export async function readGribPoint(query: GribPointQuery, options: GribPointOptions = {}): Promise<GribPoint> {
  const { program = 'grib_ls', timeoutMs = GRIB_TIMEOUT_MS, maxFileBytes = GRIB_MAX_FILE_BYTES, maxOutputBytes = GRIB_MAX_OUTPUT_BYTES } = options;
  if (!isGribVariable(query.variable)) throw new GribPointError(`Choose one of: ${Object.keys(GRIB_VARIABLES).join(', ')}.`);
  const within = (v: number, limit: number) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= limit;
  if (!within(query.latitude, 90) || !within(query.longitude, 180)) throw new GribPointError('Latitude goes from -90 to 90 and longitude from -180 to 180.');
  if (query.forecastHour !== undefined && !(Number.isInteger(query.forecastHour) && query.forecastHour >= 0)) throw new GribPointError('The forecast hour is a whole number, 0 or more.');
  const file = resolve(query.file);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw new GribPointError('There is no such file.');
  if (info.size > maxFileBytes) throw new GribPointError(`The file is larger than ${Math.round(maxFileBytes / 1024 / 1024)} MB. Cut it to the fields you need.`);
  const want = GRIB_VARIABLES[query.variable];
  const args = ['-j', '-p', KEYS, '-w', `shortName=${want.shortName},typeOfLevel=${want.typeOfLevel},level=${want.level}`,
    '-l', `${query.latitude.toFixed(5)},${query.longitude.toFixed(5)},1`, file];
  return parseGribPoint(await run(program, args, timeoutMs, maxOutputBytes), query);
}
