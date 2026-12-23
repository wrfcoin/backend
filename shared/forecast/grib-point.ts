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

interface GribVariableRule {
  shortName: string; typeOfLevel: string; level: number; fileUnits: string; units: string;
  convert: (v: number) => number;
  /** An amount that fell over some hours, not a value at one time. */
  total?: true;
  /** One part of the wind. It is only "from the west" or "from the south" when the file counts along the compass, not along its grid. */
  windPart?: true;
}

/** Each at one exact height: a file also holds the same quantity at other heights. */
export const GRIB_VARIABLES = {
  temperature: { shortName: '2t', typeOfLevel: 'heightAboveGround', level: 2, fileUnits: 'K', units: '°C', convert: (v: number) => v - 273.15 },
  relative_humidity: { shortName: '2r', typeOfLevel: 'heightAboveGround', level: 2, fileUnits: '%', units: '%', convert: (v: number) => v },
  pressure: { shortName: 'sp', typeOfLevel: 'surface', level: 0, fileUnits: 'Pa', units: 'hPa', convert: (v: number) => v / 100 },
  /** Positive: the air moves towards the east. */
  wind_east: { shortName: '10u', typeOfLevel: 'heightAboveGround', level: 10, fileUnits: 'm s**-1', units: 'm/s', convert: (v: number) => v, windPart: true },
  /** Positive: the air moves towards the north. */
  wind_north: { shortName: '10v', typeOfLevel: 'heightAboveGround', level: 10, fileUnits: 'm s**-1', units: 'm/s', convert: (v: number) => v, windPart: true },
  /** Rain and melted snow together. 1 kg on a square metre is 1 mm. */
  precipitation: { shortName: 'tp', typeOfLevel: 'surface', level: 0, fileUnits: 'kg m**-2', units: 'mm', convert: (v: number) => v, total: true },
} as const satisfies Record<string, GribVariableRule>;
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
  /** Only for precipitation: the hours in which this amount falls. `validTime` is their end. */
  period?: { fromHour: number; toHour: number; from: string; to: string };
  note?: string;
}

export interface GribPointQuery {
  file: string;
  variable: GribVariable;
  latitude: number;
  longitude: number;
  /** Needed only when the file holds more than one forecast hour. */
  forecastHour?: number;
  /** Only for precipitation, and needed only when the file has several amounts that end at the same hour. */
  fromHour?: number;
}
export interface GribPointOptions { program?: string; timeoutMs?: number; maxFileBytes?: number; maxOutputBytes?: number }

export class GribPointError extends Error {}

const KEYS = 'shortName,typeOfLevel,level,units,dataDate,dataTime,stepRange,stepUnits,centre,bitmapPresent,missingValue,uvRelativeToGrid';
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
      if (/not supported for grid/i.test(String(stderr))) return failed(new GribPointError('This file uses a grid this tool cannot read yet.'));
      if (/out of the grid area/i.test(String(stderr))) return failed(new GribPointError('This place is outside the area of the file.'));
      return failed(new GribPointError('grib_ls could not read this file. It may be damaged, cut off or not a GRIB2 file.'));
    });
  });
}

/** Turns what `grib_ls -j -l` prints into one answer, or says why there is none. */
export function parseGribPoint(stdout: string, query: GribPointQuery): GribPoint {
  const want: GribVariableRule = GRIB_VARIABLES[query.variable];
  let fields: any;
  try { fields = JSON.parse(stdout); } catch { throw new GribPointError('grib_ls gave an answer that could not be read.'); }
  if (!Array.isArray(fields)) throw new GribPointError('grib_ls gave an answer that could not be read.');
  const matching = fields.filter((f) => f?.keys?.shortName === want.shortName && f.keys.typeOfLevel === want.typeOfLevel && f.keys.level === want.level);
  if (matching.length === 0) throw new GribPointError(`The file has no ${query.variable} at the needed height (${want.shortName}, ${want.typeOfLevel} ${want.level}).`);

  /** The hours a field covers. For a value at one time both are the same. */
  const spanOf = (f: any): { from: number; to: number } => {
    // stepUnits 1 = hours. A range like "0-6" is a mean or a total over time, not a value at one time.
    const range = f.keys.stepUnits === 1 ? /^(\d{1,4})(?:-(\d{1,4}))?$/.exec(String(f.keys.stepRange)) : null;
    if (want.total) {
      if (!range?.[2] || Number(range[1]) >= Number(range[2])) throw new GribPointError('The file does not say clearly over which hours this amount falls.');
      return { from: Number(range[1]), to: Number(range[2]) };
    }
    if (!range || range[2]) throw new GribPointError('The file gives this value for a time span or in other steps than whole hours.');
    return { from: Number(range[1]), to: Number(range[1]) };
  };
  const hourOf = (f: any): number => spanOf(f).to;
  const runOf = (f: any) => `${f.keys.dataDate}/${f.keys.dataTime}`;
  const list = (values: unknown[]) => [...new Set(values)].join(', ');
  const spanText = (f: any) => `${spanOf(f).from}-${spanOf(f).to}`;
  let chosen = query.forecastHour === undefined ? matching : matching.filter((f) => hourOf(f) === query.forecastHour);
  if (chosen.length === 0) throw new GribPointError(`The file has no forecast for hour ${query.forecastHour}. It has: ${list(matching.map(hourOf))}.`);
  if (want.total && query.fromHour !== undefined) {
    const spans = list(chosen.map(spanText));
    chosen = chosen.filter((f) => spanOf(f).from === query.fromHour);
    if (chosen.length === 0) throw new GribPointError(`The file has no amount that starts at hour ${query.fromHour}. It has these hours: ${spans}.`);
  }
  if (chosen.length > 1) {
    const hours = list(chosen.map(hourOf));
    if (hours.includes(',')) throw new GribPointError(`The file has several forecast hours (${hours}). Choose one with --hour.`);
    if (new Set(chosen.map(runOf)).size > 1) throw new GribPointError('The file has several model runs. Use a file with one run.');
    if (want.total) {
      const spans = list(chosen.map(spanText));
      if (spans.includes(',')) throw new GribPointError(`The file has amounts for several periods (hours ${spans}). Choose the first hour with --from.`);
    }
    // NOAA writes the first six hours of precipitation twice. The same amount twice is one answer, two different ones are none.
    if (!want.total || new Set(chosen.map((f) => JSON.stringify([f.keys, f.neighbours]))).size > 1) {
      throw new GribPointError('The file has this value more than once, for example from several ensemble members.');
    }
  }

  const [field] = chosen;
  const { keys } = field;
  if (keys.units !== want.fileUnits) throw new GribPointError(`The file gives ${query.variable} in "${keys.units}", expected "${want.fileUnits}".`);
  if (want.windPart && keys.uvRelativeToGrid !== 0) throw new GribPointError('The file gives the wind along its own grid, not along the compass. This tool cannot turn it yet.');
  const near = Array.isArray(field.neighbours) && field.neighbours.length === 1 ? field.neighbours[0] : null;
  const numbers = near && [near.value, near.latitude, near.longitude, near.distance];
  if (!numbers || !numbers.every((n: unknown) => typeof n === 'number' && Number.isFinite(n))) throw new GribPointError('The file has no value at this place.');
  if (keys.bitmapPresent === 1 && near.value === keys.missingValue) throw new GribPointError('The file has no value at this place.');
  if (near.distance > GRIB_MAX_DISTANCE_KM) throw new GribPointError(`The nearest grid point is ${Math.round(near.distance)} km away. The limit is ${GRIB_MAX_DISTANCE_KM} km.`);

  if (want.total && near.value < 0) throw new GribPointError('The file gives an amount below zero.');

  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(String(keys.dataDate));
  const time = /^(\d{2})(\d{2})$/.exec(String(keys.dataTime).padStart(4, '0'));
  const runMs = date && time ? Date.UTC(+date[1], +date[2] - 1, +date[3], +time[1], +time[2]) : NaN;
  if (!Number.isFinite(runMs)) throw new GribPointError('The file does not say when the model run started.');
  const { from: fromHour, to: forecastHour } = spanOf(field);
  const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
  return {
    variable: query.variable, value: round(want.convert(near.value), 2), units: want.units,
    file: { value: near.value, units: keys.units, shortName: keys.shortName, level: keys.level, typeOfLevel: keys.typeOfLevel, centre: String(keys.centre) },
    runTime: iso(runMs), forecastHour, validTime: iso(runMs + forecastHour * 3_600_000),
    requested: { latitude: query.latitude, longitude: query.longitude },
    gridPoint: { latitude: near.latitude, longitude: near.longitude > 180 ? round(near.longitude - 360, 6) : near.longitude, distanceKm: round(near.distance, 1) },
    ...(want.total ? { period: { fromHour, toHour: forecastHour, from: iso(runMs + fromHour * 3_600_000), to: iso(runMs + forecastHour * 3_600_000) } } : {}),
    ...(query.variable === 'pressure' ? { note: PRESSURE_NOTE } : {}),
  };
}

export async function readGribPoint(query: GribPointQuery, options: GribPointOptions = {}): Promise<GribPoint> {
  const { program = 'grib_ls', timeoutMs = GRIB_TIMEOUT_MS, maxFileBytes = GRIB_MAX_FILE_BYTES, maxOutputBytes = GRIB_MAX_OUTPUT_BYTES } = options;
  if (!isGribVariable(query.variable)) throw new GribPointError(`Choose one of: ${Object.keys(GRIB_VARIABLES).join(', ')}.`);
  const within = (v: number, limit: number) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= limit;
  if (!within(query.latitude, 90) || !within(query.longitude, 180)) throw new GribPointError('Latitude goes from -90 to 90 and longitude from -180 to 180.');
  if (query.forecastHour !== undefined && !(Number.isInteger(query.forecastHour) && query.forecastHour >= 0)) throw new GribPointError('The forecast hour is a whole number, 0 or more.');
  if (query.fromHour !== undefined && !(GRIB_VARIABLES[query.variable] as GribVariableRule).total) throw new GribPointError('A first hour is only for precipitation.');
  if (query.fromHour !== undefined && !(Number.isInteger(query.fromHour) && query.fromHour >= 0)) throw new GribPointError('The first hour is a whole number, 0 or more.');
  const file = resolve(query.file);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw new GribPointError('There is no such file.');
  if (info.size > maxFileBytes) throw new GribPointError(`The file is larger than ${Math.round(maxFileBytes / 1024 / 1024)} MB. Cut it to the fields you need.`);
  const want = GRIB_VARIABLES[query.variable];
  const args = ['-j', '-p', KEYS, '-w', `shortName=${want.shortName},typeOfLevel=${want.typeOfLevel},level=${want.level}`,
    '-l', `${query.latitude.toFixed(5)},${query.longitude.toFixed(5)},1`, file];
  return parseGribPoint(await run(program, args, timeoutMs, maxOutputBytes), query);
}
