#!/usr/bin/env node
// One forecast value at one place from a GRIB2 file. See shared/forecast/grib-point.ts.
import { GRIB_VARIABLES, GribPointError, readGribPoint } from '../shared/forecast/grib-point.ts';

const USAGE = `Usage: wrfcoin-grib-extract <file> <${Object.keys(GRIB_VARIABLES).join('|')}> --at <latitude>,<longitude> [--hour <forecast hour>] [--from <first hour, for precipitation>]
Example: wrfcoin-grib-extract gfs.t12z.pgrb2.0p25.f006 temperature --at 38.3,-97.4
Needs grib_ls from ecCodes ("sudo apt install libeccodes-tools" or "brew install eccodes").`;

function parse(args) {
  const plain = [];
  const named = {};
  for (let i = 0; i < args.length; i++) {
    if (['--at', '--hour', '--from'].includes(args[i])) {
      if (args[i] in named || args[i + 1] === undefined) return null;
      named[args[i]] = args[++i];
    } else if (args[i].startsWith('--')) return null;
    else plain.push(args[i]);
  }
  const at = /^(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)$/.exec(named['--at'] ?? '');
  const [hour, from] = [named['--hour'], named['--from']];
  const badHour = (v) => v !== undefined && !/^\d{1,4}$/.test(v);
  if (plain.length !== 2 || !at || badHour(hour) || badHour(from)) return null;
  return { file: plain[0], variable: plain[1], latitude: Number(at[1]), longitude: Number(at[2]), ...(hour === undefined ? {} : { forecastHour: Number(hour) }), ...(from === undefined ? {} : { fromHour: Number(from) }) };
}

const query = parse(process.argv.slice(2));
if (!query) {
  console.error(USAGE);
  process.exit(1);
}
try {
  console.log(JSON.stringify(await readGribPoint(query), null, 2));
} catch (error) {
  console.error(error instanceof GribPointError ? error.message : 'The file could not be read.');
  process.exit(1);
}
