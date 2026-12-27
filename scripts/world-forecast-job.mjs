#!/usr/bin/env node
// The world forecast job (see shared/forecast/world-forecast-job.ts). Does nothing unless WORLD_FORECAST_JOB_ENABLED=true.
//   node scripts/world-forecast-job.mjs           keeps the forecast up to date
//   node scripts/world-forecast-job.mjs --once    one update, then stops
//   node scripts/world-forecast-job.mjs --check   health check: fails when there is no run or it is older than 18 hours
import { OLD_AFTER_HOURS, readPointer } from '../shared/forecast/world-forecast-file.ts';
import { keepWorldForecast, updateWorldForecast } from '../shared/forecast/world-forecast-job.ts';

const dir = process.env.WORLD_FORECAST_DIR;
const keepFreeGb = Number(process.env.WORLD_FORECAST_KEEP_FREE_GB || 5);
const mode = process.argv[2] ?? '';
const log = (line) => console.log(`${new Date().toISOString()} ${line}`);

if (process.env.WORLD_FORECAST_JOB_ENABLED !== 'true') {
  log('The world forecast job is switched off (WORLD_FORECAST_JOB_ENABLED).');
} else if (!dir || !Number.isFinite(keepFreeGb) || keepFreeGb < 0 || !['', '--once', '--check'].includes(mode)) {
  console.error('Set WORLD_FORECAST_DIR to an existing folder and WORLD_FORECAST_KEEP_FREE_GB to a number. Options: --once, --check.');
  process.exitCode = 2;
} else if (mode === '--check') {
  const run = await readPointer(dir);
  const ageMs = run ? Date.now() - Date.parse(run.runTime) : NaN;
  if (!Number.isFinite(ageMs) || ageMs < -3_600_000 || ageMs > OLD_AFTER_HOURS * 3_600_000) process.exitCode = 1;
} else {
  const options = { dir, keepFreeBytes: keepFreeGb * 1024 ** 3, log };
  if (mode === '--once') {
    try {
      const { state, runTime } = await updateWorldForecast(options);
      log(`${state} ${runTime ?? ''}`.trim());
      if (state === 'no_space') process.exitCode = 1;
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'unknown problem');
      process.exitCode = 1;
    }
  } else {
    // Stops at once: a half-finished run is only in the "incoming" folder, which the next start removes.
    for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => process.exit(0));
    await keepWorldForecast(options, new AbortController().signal);
  }
}
