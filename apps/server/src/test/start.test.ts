/**
 * `node dist/index.js` has to actually start something.
 *
 * The "am I the entry point?" check compared import.meta.url with a hand-built
 * file:// string, which never matches on Windows or in a path with a space - so
 * the process exited 0 and printed nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('start: running the entry file starts the server', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'orbit-start-'));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../index.js', import.meta.url))], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'info',
      DATA_DIR: dataDir,
      APP_PORT: '0',
      SERVER_HOST: '127.0.0.1',
      MDNS_ENABLED: 'false',
      // No browser needed: the listener comes up in parallel with it.
      CHROMIUM_PATH: path.join(dataDir, 'no-such-browser'),
    },
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  try {
    let out = '';
    const listening = new Promise<boolean>((resolve) => {
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString();
        if (out.includes('listening')) resolve(true);
      });
      void exited.then(() => resolve(false));
      setTimeout(() => resolve(false), 15_000).unref();
    });
    assert.ok(await listening, `expected a "listening" line, got: ${out || '(nothing)'}`);
  } finally {
    child.kill();
    await exited;
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});
