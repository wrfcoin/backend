import { spawnSync } from 'child_process';
import path from 'path';
import { maskSecretText } from '../../utils/mask-secret-text.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhYmMifQ.c2lnbmF0dXJl';

describe('maskSecretText', () => {
  it.each([
    [`bad token ${JWT} here`, 'bad token [REDACTED] here'],
    ['connect postgres://app:hunter2@db:5432/x failed', 'connect postgres://[REDACTED]@db:5432/x failed'],
    ['Authorization: Bearer abc.def-123, next', 'Authorization: Bearer [REDACTED], next'],
    ['login password=hunter2 failed', 'login password=[REDACTED] failed'],
    ['using api_key: k-123', 'using api_key: [REDACTED]'],
    ['GET https://x.example/v1?application_key=k1&api_key=k2 401', 'GET https://x.example/v1?application_key=[REDACTED]&api_key=[REDACTED] 401'],
    ['GET https://x.example/v1?applicationKey=k1&limit=1', 'GET https://x.example/v1?applicationKey=[REDACTED]&limit=1'],
    ['GET /read?token=t-1&day=2', 'GET /read?token=[REDACTED]&day=2'],
    ['refresh access_token=t-1 failed', 'refresh access_token=[REDACTED] failed'],
    ['mail user.name+wx@mail.example.com about station WX-1', 'mail [REDACTED] about station WX-1'],
  ])('hides the secret in %p', (line, expected) => {
    expect(maskSecretText(line)).toBe(expected);
  });

  it.each([
    'block 69500 at 1797978680716, amount 21000000.00000000 WRF',
    'GET https://api.weather.gov/points/40.1,-105.2 200',
    'WRFCOIN_OPERATOR_TOKEN is not set',
    `sent 5 WRF from 0x${'1a'.repeat(20)}`,
    `tx ${'9f04c7e2b85d1a63'.repeat(4)} in block 69500`,
    'station WX-9F04 reading 1797978680716-3 refused: token: expired',
    'loaded @types/node and bcrypt@5.0.0',
    'Password reset requested',
  ])('leaves %p alone', line => {
    expect(maskSecretText(line)).toBe(line);
  });

  it('keeps a JSON line valid when the secret ends at an escaped quote', () => {
    const line = JSON.stringify({ message: 'sent {"q":"password=hunter2"}', n: 1 });
    expect(JSON.parse(maskSecretText(line))).toEqual({
      message: 'sent {"q":"password=[REDACTED]"}',
      n: 1,
    });
  });

  it('stays fast on long hostile text', () => {
    const inputs = ['eyJ', 'eyJ-', 'a://', 'Bearer ', 'password=', '://a', 'token', 'token=', 'a', 'a@', 'a@1.', '@a.'].map(part =>
      part.repeat(200_000)
    );
    const started = Date.now();
    inputs.forEach(maskSecretText);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('both loggers print masked lines', () => {
  const dir = path.resolve(__dirname, '../../utils');
  const cases: Array<[string, string[], string]> = [
    // tsx resolves this to logger.ts, as the running server does.
    ['logger.ts', ['--import', 'tsx', '--input-type=module'], `const m = await import('file://${dir}/logger.ts');`],
    // Plain node loads the older CommonJS file.
    ['logger.js', ['--input-type=commonjs'], `const m = require('${dir}/logger.js');`],
  ];

  it.each(cases)('%s', (_file, flags, load) => {
    const script = `
      ${load}
      m.appLogger.error('query failed for ${JWT}', { error: 'postgres://app:hunter2@db:5432/x', note: 'Bearer abc123' });
      setTimeout(() => process.exit(0), 200);
    `;
    const run = spawnSync(process.execPath, [...flags, '-e', script], {
      cwd: path.resolve(__dirname, '../../..'),
      env: { ...process.env, DISABLE_FILE_LOG_TRANSPORTS: 'true', SILENT_LOGS: '', OTEL_ENABLED: 'false' },
      encoding: 'utf8',
      timeout: 30_000,
    });

    expect(run.stdout).toContain('query failed for [REDACTED]');
    expect(run.stdout).toContain('postgres://[REDACTED]@db:5432/x');
    expect(run.stdout).not.toMatch(/hunter2|abc123|eyJ/);
  }, 45_000);
});
