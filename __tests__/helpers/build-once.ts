/**
 * Build `dist` for the suites that test the compiled files. Suites run side by side: without a lock two builds write
 * the same folder at once, or a suite reads a half-written one. `isStale` is asked only while holding the lock.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../..');
const LOCK = path.join(os.tmpdir(), `wrfcoin-dist-${createHash('sha256').update(REPO_ROOT).digest('hex').slice(0, 16)}.lock`);
export const BUILD_ONCE_TIMEOUT_MS = 15 * 60 * 1000;

function holderIsGone(): boolean {
  try {
    process.kill(Number(readFileSync(LOCK, 'utf8')), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export function buildOnce(isStale: () => boolean, build = () => { execFileSync('npm', ['run', 'build'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: BUILD_ONCE_TIMEOUT_MS, stdio: 'pipe' }); }): void {
  const deadline = Date.now() + BUILD_ONCE_TIMEOUT_MS;
  for (;;) {
    try {
      writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() > deadline) throw new Error(`another suite has been building dist for too long (${LOCK})`);
      if (holderIsGone()) rmSync(LOCK, { force: true });
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
  try {
    if (isStale()) build();
  } finally {
    rmSync(LOCK, { force: true });
  }
}
