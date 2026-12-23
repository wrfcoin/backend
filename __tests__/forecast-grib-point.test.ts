/**
 * One forecast value at one place from a GRIB2 file.
 *
 * The "real program" block runs ecCodes' grib_ls on a real, tiny NOAA file. CI sets GRIB_TESTS_REQUIRE=1 and installs the
 * program, so there a missing program fails the job. On a computer without grib_ls that block is skipped.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { PRESSURE_NOTE, parseGribPoint, readGribPoint, type GribPointQuery } from '../shared/forecast/grib-point.js';

const ROOT = path.resolve(__dirname, '..');
const SAMPLE = path.join(ROOT, '__tests__/fixtures/forecast/gfs_2026122212_f006_small.grib2');
const rainy = (step: string) => path.join(ROOT, `__tests__/fixtures/forecast/gfs_2026122312_${step}_small.grib2`);
/** Started the way npm starts it: the file package.json names, run as a program through its own first line. */
const CLI = path.join(ROOT, JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).bin['wrfcoin-grib-extract']);
const at: GribPointQuery = { file: SAMPLE, variable: 'temperature', latitude: 38.3, longitude: -97.4 };
let dir: string;
beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'grib-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** One field as grib_ls 2.45 and 2.50 print it. */
const field = (keys: object = {}, near: object = {}) => ({
  keys: { shortName: '2t', typeOfLevel: 'heightAboveGround', level: 2, units: 'K', dataDate: 20261222, dataTime: 1200, stepRange: '6', stepUnits: 1, centre: 'kwbc', bitmapPresent: 0, missingValue: 9999, ...keys },
  method: 'nearest',
  neighbours: [{ index: 8, latitude: 38, longitude: 263, distance: 48.3359, distance_unit: 'km', value: 288.242, unit: 'K', ...near }],
});
const parse = (fields: unknown, query: Partial<GribPointQuery> = {}) => parseGribPoint(JSON.stringify(fields), { ...at, ...query });

describe('the answer', () => {
  it('has the value, the units, the times and the grid point', () => {
    expect(parse([field()])).toEqual({
      variable: 'temperature', value: 15.09, units: '°C',
      file: { value: 288.242, units: 'K', shortName: '2t', level: 2, typeOfLevel: 'heightAboveGround', centre: 'kwbc' },
      runTime: '2026-12-22T12:00:00Z', forecastHour: 6, validTime: '2026-12-22T18:00:00Z',
      requested: { latitude: 38.3, longitude: -97.4 }, gridPoint: { latitude: 38, longitude: -97, distanceKm: 48.3 },
    });
  });

  it('reads a run at midnight', () => {
    expect(parse([field({ dataTime: 0, stepRange: '30' })])).toMatchObject({ runTime: '2026-12-22T00:00:00Z', validTime: '2026-12-23T06:00:00Z' });
  });

  it('gives a value of exactly 9999 only when the file has no gaps', () => {
    const pressure = { shortName: 'sp', typeOfLevel: 'surface', level: 0, units: 'Pa' };
    expect(parse([field(pressure, { value: 9999 })], { variable: 'pressure' })).toMatchObject({ value: 99.99, units: 'hPa', note: PRESSURE_NOTE });
    expect(() => parse([field({ ...pressure, bitmapPresent: 1 }, { value: 9999 })], { variable: 'pressure' })).toThrow('no value at this place');
  });

  it.each([
    ['nothing in the file', [], 'has no temperature'],
    ['only the ground temperature', [field({ shortName: 't', typeOfLevel: 'surface', level: 0 })], 'has no temperature'],
    ['another height', [field({ level: 80 })], 'has no temperature'],
    ['other units', [field({ units: 'C' })], 'expected "K"'],
    ['a mean over time', [field({ stepRange: '0-6' })], 'time span'],
    ['steps in minutes', [field({ stepUnits: 0 })], 'time span'],
    ['no value', [field({}, { value: null })], 'no value at this place'],
    ['no grid point', [{ ...field(), neighbours: [] }], 'no value at this place'],
    ['a far grid point', [field({}, { distance: 100.4 })], '100 km away'],
    ['two forecast hours', [field(), field({ stepRange: '12' })], 'several forecast hours (6, 12)'],
    ['two model runs', [field(), field({ dataTime: 1800 })], 'several model runs'],
    ['ensemble members', [field(), field()], 'more than once'],
    ['no run time', [field({ dataDate: 'x' })], 'when the model run started'],
    ['not a list', {}, 'could not be read'],
  ])('refuses: %s', (_name, fields, message) => {
    expect(() => parse(fields)).toThrow(message as string);
  });

  it('picks the hour that was asked for', () => {
    const two = [field(), field({ stepRange: '12' }, { value: 280 })];
    expect(parse(two, { forecastHour: 12 })).toMatchObject({ forecastHour: 12, value: 6.85 });
    expect(() => parse(two, { forecastHour: 9 })).toThrow('no forecast for hour 9. It has: 6, 12.');
  });
});

describe('wind', () => {
  const part = (keys: object = {}, value = -3.456) => field({ shortName: '10u', level: 10, units: 'm s**-1', uvRelativeToGrid: 0, ...keys }, { value, unit: 'm s**-1' });

  it('keeps the sign and does not mix up the two parts', () => {
    const both = [part(), part({ shortName: '10v' }, 7)];
    expect(parse(both, { variable: 'wind_east' })).toMatchObject({ value: -3.46, units: 'm/s', forecastHour: 6 });
    expect(parse(both, { variable: 'wind_north' })).toMatchObject({ value: 7, units: 'm/s' });
  });

  it.each([1, undefined, 'not_found'])('refuses wind that may follow the grid of the file (%s)', (uvRelativeToGrid) => {
    expect(() => parse([part({ uvRelativeToGrid })], { variable: 'wind_east' })).toThrow('not along the compass');
  });
});

describe('precipitation', () => {
  const amount = (stepRange: unknown, value = 2.5, keys: object = {}) =>
    field({ shortName: 'tp', typeOfLevel: 'surface', level: 0, units: 'kg m**-2', stepRange, ...keys }, { value, unit: 'kg m**-2' });
  const rain = (fields: unknown, query: Partial<GribPointQuery> = {}) => parse(fields, { variable: 'precipitation', ...query });

  it('comes with the hours it covers', () => {
    expect(rain([amount('6-9')])).toMatchObject({
      value: 2.5, units: 'mm', forecastHour: 9, validTime: '2026-12-22T21:00:00Z',
      period: { fromHour: 6, toHour: 9, from: '2026-12-22T18:00:00Z', to: '2026-12-22T21:00:00Z' },
    });
    expect(parse([field()])).not.toHaveProperty('period');
  });

  it('never chooses between two periods by itself', () => {
    const two = [amount('6-12', 1), amount('0-12', 4)];
    expect(() => rain(two)).toThrow('several periods (hours 6-12, 0-12)');
    expect(rain(two, { fromHour: 6 })).toMatchObject({ value: 1, period: { fromHour: 6, toHour: 12 } });
    expect(rain(two, { fromHour: 0 })).toMatchObject({ value: 4, period: { fromHour: 0, toHour: 12 } });
    expect(() => rain(two, { fromHour: 3 })).toThrow('no amount that starts at hour 3. It has these hours: 6-12, 0-12.');
  });

  it('takes the same amount written twice as one, and refuses two different ones', () => {
    expect(rain([amount('0-6'), amount('0-6')])).toMatchObject({ value: 2.5 });
    expect(() => rain([amount('0-6'), amount('0-6', 2.6)])).toThrow('more than once');
  });

  it.each([
    ['one hour, not a period', [amount('6')], 'over which hours'],
    ['an empty period', [amount('6-6')], 'over which hours'],
    ['a period that ends before it starts', [amount('9-6')], 'over which hours'],
    ['no period', [amount(undefined)], 'over which hours'],
    ['a period in minutes', [amount('0-360', 1, { stepUnits: 0 })], 'over which hours'],
    ['metres of water', [amount('0-6', 1, { units: 'm' })], 'expected "kg m**-2"'],
    ['less than nothing', [amount('0-6', -0.1)], 'below zero'],
    ['two last hours', [amount('0-6'), amount('6-12')], 'several forecast hours (6, 12)'],
    ['two model runs', [amount('0-6'), amount('0-6', 2.5, { dataTime: 1800 })], 'several model runs'],
  ])('refuses: %s', (_name, fields, message) => {
    expect(() => rain(fields)).toThrow(message as string);
  });
});

describe('starting the program', () => {
  const program = (name: string, body: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755);
    return file;
  };

  it('passes fixed options and an absolute path, also for a file name that looks like an option or a command', async () => {
    const log = path.join(dir, 'args');
    const odd = path.join(dir, '-w $(touch hacked);.grib2');
    copyFileSync(SAMPLE, odd);
    const fake = program('args.sh', `for a in "$@"; do echo "$a" >> "${log}"; done; echo '${JSON.stringify([field()])}'`);
    const cwd = process.cwd();
    process.chdir(dir);
    try { await readGribPoint({ ...at, file: path.basename(odd) }, { program: fake }); } finally { process.chdir(cwd); }
    const args = readFileSync(log, 'utf8').trim().split('\n');
    expect(args).toHaveLength(8);
    expect([args[0], args[1], args[3], args[4], args[5], args[6]]).toEqual(['-j', '-p', '-w', 'shortName=2t,typeOfLevel=heightAboveGround,level=2', '-l', '38.30000,-97.40000,1']);
    expect(path.isAbsolute(args[7])).toBe(true);
    expect(path.basename(args[7])).toBe(path.basename(odd));
  });

  it('says how to install a missing program', async () => {
    await expect(readGribPoint(at, { program: path.join(dir, 'none') })).rejects.toThrow('sudo apt install libeccodes-tools');
  });

  it('stops after the time limit', async () => {
    const started = Date.now();
    await expect(readGribPoint(at, { program: program('slow.sh', 'exec sleep 30'), timeoutMs: 300 })).rejects.toThrow('took longer');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('stops when the output is too large', async () => {
    await expect(readGribPoint(at, { program: program('loud.sh', 'exec yes'), maxOutputBytes: 1000 })).rejects.toThrow('printed more than expected');
  });

  it.each([
    ['a file over the size limit', { maxFileBytes: 806 }, {}, 'larger than'],
    ['no file', {}, { file: 'no-such-file.grib2' }, 'no such file'],
    ['a folder', {}, { file: ROOT }, 'no such file'],
    ['a latitude over 90', {}, { latitude: 90.1 }, 'Latitude'],
    ['a longitude that is not a number', {}, { longitude: NaN }, 'Latitude'],
    ['half an hour', {}, { forecastHour: 1.5 }, 'whole number'],
    ['a first hour without precipitation', {}, { fromHour: 0 }, 'only for precipitation'],
    ['a first hour below zero', {}, { variable: 'precipitation' as const, fromHour: -1 }, 'first hour is a whole number'],
    ['an unknown variable', {}, { variable: 'constructor' as any }, 'Choose one of'],
  ])('does not start the program for %s', async (_name, options, change, message) => {
    const mark = path.join(dir, 'started');
    const fake = program('mark.sh', `touch "${mark}"`);
    await expect(readGribPoint({ ...at, ...change }, { program: fake, ...options })).rejects.toThrow(message);
    expect(() => readFileSync(mark)).toThrow();
  });
});

const hasProgram = spawnSync('grib_ls', ['-V']).error === undefined;
const required = process.env.GRIB_TESTS_REQUIRE === '1';
const real = hasProgram || required ? describe : describe.skip;
real('real program, real file', () => {
  it('is installed', () => expect(hasProgram).toBe(true));

  it.each([
    ['temperature', 15.09, '°C'],
    ['relative_humidity', 59.3, '%'],
    ['pressure', 948.64, 'hPa'],
  ] as const)('reads %s, started the way package.json declares it', (variable, value, units) => {
    const out = JSON.parse(execFileSync(CLI, [SAMPLE, variable, '--at', '38.3,-97.4'], { encoding: 'utf8' }));
    expect(out).toMatchObject({ variable, value, units, runTime: '2026-12-22T12:00:00Z', forecastHour: 6, validTime: '2026-12-22T18:00:00Z', gridPoint: { latitude: 38, longitude: -97, distanceKm: 48.3 } });
  });

  it.each([
    ['f012', ['wind_east'], -1.42, 'm/s', undefined],
    ['f012', ['wind_north'], 3.06, 'm/s', undefined],
    ['f012', ['precipitation', '--from', '6'], 7.06, 'mm', [6, 12]],
    ['f012', ['precipitation', '--from', '0'], 14.31, 'mm', [0, 12]],
    ['f006', ['precipitation'], 7.31, 'mm', [0, 6]],
  ] as const)('reads %s %j from the run of 23 December', (step, args, value, units, hours) => {
    const out = JSON.parse(execFileSync(CLI, [rainy(step), ...args, '--at', '59.1,6.1'], { encoding: 'utf8' }));
    expect(out).toMatchObject({ value, units, runTime: '2026-12-23T12:00:00Z', gridPoint: { latitude: 59, longitude: 6, distanceKm: 12.5 } });
    expect(out.period && [out.period.fromHour, out.period.toHour]).toEqual(hours);
  });

  it('does not choose between the two amounts NOAA writes for hour 12', async () => {
    await expect(readGribPoint({ file: rainy('f012'), variable: 'precipitation', latitude: 59.1, longitude: 6.1 })).rejects.toThrow('hours 6-12, 0-12');
  });

  it('says plainly that it cannot read a triangular grid', async () => {
    const triangles = path.join(dir, 'triangles.grib2');
    execFileSync('grib_set', ['-s', 'gridType=unstructured_grid', SAMPLE, triangles]);
    await expect(readGribPoint({ ...at, file: triangles })).rejects.toThrow('a grid this tool cannot read yet');
  });

  it('refuses a place outside the file, a missing hour, a cut file and another kind of file', async () => {
    await expect(readGribPoint({ ...at, latitude: 10, longitude: 10 })).rejects.toThrow('outside the area');
    await expect(readGribPoint({ ...at, forecastHour: 12 })).rejects.toThrow('It has: 6.');
    const cut = path.join(dir, 'cut.grib2'); copyFileSync(SAMPLE, cut); truncateSync(cut, 500);
    await expect(readGribPoint({ ...at, file: cut })).rejects.toThrow('damaged, cut off');
    const text = path.join(dir, 'text.grib2'); writeFileSync(text, 'not a grib file');
    await expect(readGribPoint({ ...at, file: text })).rejects.toThrow('not a GRIB2 file');
  });
});

it('the command package.json declares starts, and shows how to use it when something is missing', () => {
  const r = spawnSync(CLI, [SAMPLE, 'temperature'], { encoding: 'utf8' });
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/^Usage: wrfcoin-grib-extract <file>/);
});
