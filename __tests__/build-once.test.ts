/** Two suites that need `dist` at the same moment: one builds, the other waits and finds it ready. */
import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from '@jest/globals';
import { buildOnce } from './helpers/build-once';

it('waits for a build that another process is doing, then does not build again', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'build-once-'));
  const log = path.join(dir, 'log'); const ready = path.join(dir, 'ready'); const child = path.join(dir, 'child.ts');
  writeFileSync(log, '');
  writeFileSync(child, `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { buildOnce } from ${JSON.stringify(path.resolve(__dirname, 'helpers/build-once.ts'))};
    buildOnce(() => true, () => {
      appendFileSync(${JSON.stringify(log)}, 'child starts;');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
      writeFileSync(${JSON.stringify(ready)}, '');
      appendFileSync(${JSON.stringify(log)}, 'child done;');
    });`);
  const run = spawn(process.execPath, ['--import', 'tsx', child], { cwd: path.resolve(__dirname, '..'), stdio: 'inherit' });
  const ended = new Promise(resolve => run.on('exit', resolve));
  try {
    for (let i = 0; i < 200 && !readFileSync(log, 'utf8'); i++) await new Promise(r => setTimeout(r, 50));
    let asked = 0;
    buildOnce(() => { asked++; try { readFileSync(ready); return false; } catch { return true; } }, () => appendFileSync(log, 'we built too;'));
    expect(asked).toBe(1);
    expect(readFileSync(log, 'utf8')).toBe('child starts;child done;');
    expect(await ended).toBe(0);
    expect(() => buildOnce(() => true, () => { throw new Error('build failed'); })).toThrow('build failed');
    buildOnce(() => false); // the lock was given back
  } finally {
    run.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
