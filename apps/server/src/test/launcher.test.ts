/**
 * The ./orbit launcher's handling of .env and passwords, run through the real
 * script. Sourcing it with `help` runs nothing but defines every function.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('../../../../orbit', import.meta.url));

function inLauncher(script: string, envFile: string | null, vars: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'orbit-launcher-'));
  try {
    copyFileSync(launcher, path.join(dir, 'orbit'));
    if (envFile !== null) writeFileSync(path.join(dir, '.env'), envFile);
    const out = execFileSync('bash', ['-c', `. ./orbit help >/dev/null\n${script}`], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, ...vars },
    });
    return { out, ranCommand: existsSync(path.join(dir, 'pwned')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const AWKWARD = 'pa$$w0rd $HOME `id` & #1 "quoted" \\ end';

test('launcher: a password with shell characters survives being written to .env and read back', () => {
  const { out } = inLauncher(
    'env_template secret "$PW" > .env\nunset ADMIN_PASSWORD\nload_dotenv\nprintf %s "$ADMIN_PASSWORD"',
    null,
    { PW: AWKWARD },
  );
  assert.equal(out, AWKWARD);
});

test('launcher: reading .env never runs what is in it', () => {
  const { out, ranCommand } = inLauncher(
    'printf %s "$ADMIN_PASSWORD"',
    'ADMIN_PASSWORD=abc & touch pwned\nHOME_URL=$(touch pwned)\n',
  );
  assert.equal(ranCommand, false, 'a value in .env was executed');
  assert.equal(out, 'abc & touch pwned');
});

test('launcher: .env comments, quotes and Windows line endings', () => {
  const { out } = inLauncher(
    'printf "%s|%s|%s|%s" "$A_PLAIN" "$A_DOUBLE" "$A_COMMENT" "$A_EMPTY"',
    '# comment\r\n\r\nA_PLAIN=x=y\r\nA_DOUBLE="two words"\r\nA_COMMENT=30 # fps\r\nA_EMPTY=\r\n',
  );
  assert.equal(out, 'x=y|two words|30|');
});

test('launcher: credentials are valid JSON whatever is in them', () => {
  const { out } = inLauncher('json_credentials admin "$PW"', null, { PW: AWKWARD });
  assert.deepEqual(JSON.parse(out), { username: 'admin', password: AWKWARD });
});
