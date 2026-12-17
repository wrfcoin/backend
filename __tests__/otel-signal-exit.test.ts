import { spawnSync } from 'node:child_process';
import { describe, expect, it } from '@jest/globals';

// A long-lived server keeps an event loop active even after the SDK shuts down.
// Exercise genuine signal delivery in a disposable process with no network I/O.
const probe = `
  const mod = await import('./server/utils/otel-setup.ts');
  const setup = mod.default ?? mod;
  const [mode, signal] = process.argv.slice(1);
  class Fake {
    start() {}
    async shutdown() {
      console.log('attempted');
      if (mode === 'stall') await new Promise(() => {});
      if (mode === 'reject') throw Error('offline fixture');
      console.log('done');
    }
  }
  setup.__setOTelDependencyLoaderForTests(async () => ({
    NodeSDK: Fake, OTLPTraceExporter: Fake, OTLPMetricExporter: Fake,
    PeriodicExportingMetricReader: Fake, PrometheusExporter: Fake,
    BatchSpanProcessor: Fake, resourceFromAttributes: () => ({}),
    semanticAttributes: {}, getNodeAutoInstrumentations: () => [],
  }));
  const timer = setInterval(() => {}, 1000);
  const stop = () => { console.log('app'); clearInterval(timer); };
  if (mode === 'before') process.once(signal, stop);
  if (!await setup.initializeOTel()) throw Error('failed setup');
  if (mode === 'after') process.once(signal, stop);
  process.kill(process.pid, signal);
`;

describe('OpenTelemetry signal lifecycle', () => {
  const posix = process.platform === 'win32' ? it.skip : it;
  posix.each([
    ['before', 'SIGTERM'],
    ['after', 'SIGTERM'],
    ['alone', 'SIGTERM'],
    ['alone', 'SIGINT'],
    ['reject', 'SIGTERM'],
    ['stall', 'SIGTERM'],
  ])('%s handler, %s', (mode, signal) => {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', probe, mode, signal],
      {
        env: {
          ...process.env, NODE_ENV: 'test', OTEL_ENABLED: 'true', OTEL_DEBUG: 'false',
          SILENT_LOGS: 'true', DISABLE_FILE_LOG_TRANSPORTS: 'true',
        },
        timeout: 12000,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
      },
    );
    expect(result.stdout).toContain('attempted');
    expect(result.error).toBeUndefined();
    if (mode !== 'reject' && mode !== 'stall') expect(result.stdout).toContain('done');
    if (mode === 'before' || mode === 'after') {
      expect(result.stdout).toContain('app');
      expect(result.status).toBe(0);
    } else {
      expect(result.signal).toBe(signal);
    }
  }, 15000);
});
