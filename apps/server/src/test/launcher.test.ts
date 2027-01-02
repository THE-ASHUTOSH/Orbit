/**
 * The ./orbit launcher's handling of .env and passwords, run through the real
 * script. Sourcing it with `help` runs nothing but defines every function.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
    'env_template secret "$PW" 6 admin > .env\nunset ADMIN_PASSWORD\nload_dotenv\nprintf %s "$ADMIN_PASSWORD"',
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

// --- the address to give other people ---------------------------------------

test('launcher: on Windows the LAN address is the one the active connection uses', () => {
  // A VirtualBox adapter and a VPN that is not in use are there too; the lowest metric wins.
  const { out } = inLauncher(
    `uname() { echo MINGW64_NT-10.0; }
     route.exe() { printf '%s\\r\\n' 'Active Routes:' 'Network Destination  Netmask  Gateway  Interface  Metric' \
       '0.0.0.0  0.0.0.0  On-link  10.8.0.2  500' '0.0.0.0  0.0.0.0  192.168.1.1  192.168.1.42  35' \
       'Persistent Routes:' '0.0.0.0  0.0.0.0  10.1.1.1  Default'; }
     lan_ip`,
    null,
  );
  assert.equal(out, '192.168.1.42');
});

const MAC = (defaultInterface: string) => `uname() { echo Darwin; }
  route() { printf '   route to: default\\n  interface: ${defaultInterface}\\n'; }
  ipconfig() { case "$2" in en7) echo 192.168.1.50 ;; en1) echo 192.168.1.51 ;; *) return 1 ;; esac; }
  lan_ip`;

test('launcher: on a Mac it follows the active connection, whatever it is called', () => {
  assert.equal(inLauncher(MAC('en7'), null).out, '192.168.1.50', 'a USB or Thunderbolt adapter');
  assert.equal(inLauncher(MAC('utun3'), null).out, '192.168.1.51', 'a VPN has no LAN address, so use Wi-Fi');
});

test('launcher: with no network it says so instead of giving out an address nobody can reach', () => {
  const { out } = inLauncher('lan_ip() { :; }\ncmd_url', null);
  assert.match(out, /this machine:\s+http:\/\/127\.0\.0\.1:/);
  assert.doesNotMatch(out, /LAN:\s+http/);
});

test('launcher: a folder is packaged with whatever this computer has', () => {
  const { out } = inLauncher(
    `mkdir -p "my ext/icons" && echo '{}' > "my ext/manifest.json" && echo x > "my ext/icons/a.png"
     make_zip "my ext" out.zip && head -c 2 out.zip && grep -ac 'icons/a.png' out.zip`,
    null,
  );
  assert.match(out, /^PK[1-9]/);
});

// --- the first start ---------------------------------------------------------

test('launcher: a computer with few processors is not asked for more than it has', () => {
  for (const [has, asks] of [['4', '4'], ['24', '6'], ['', '6']]) {
    const { out } = inLauncher(
      `docker() { [ "$1" != volume ] && echo '${has}'; }; info() { :; }
       ensure_env <<< $'boss\na-password\na-password' >/dev/null 2>&1; load_dotenv; printf %s "$CPU_LIMIT"`,
      null,
    );
    assert.equal(out, asks, `${has} processors`);
  }
});

test('the Windows starter writes the same settings as ./orbit up', { skip: process.platform !== 'win32' }, () => {
  const starter = fileURLToPath(new URL('../../../../scripts/start-windows.ps1', import.meta.url));
  const env = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `. '${starter}'; [Console]::Out.Write((New-EnvText $env:PW 4 boss))`],
    { encoding: 'utf8', env: { ...process.env, PW: `${AWKWARD} \${3}` } },
  );
  const secret = /^SESSION_SECRET=([0-9a-f]{64})$/m.exec(env)?.[1];
  assert.ok(secret, 'a random secret');
  const { out } = inLauncher('env_template "$SECRET" "$PW" 4 boss', null, { PW: `${AWKWARD} \${3}`, SECRET: secret });
  assert.equal(env, out);
});

/** Runs `ensure_env` as if someone typed these lines, and says what the next start would use. */
const firstStart = (typed: string[], envFile: string | null, volumes: string[]) =>
  inLauncher(
    `docker() { case "$1" in volume) case " ${volumes.join(' ')} " in *" $3 "*) ;; *) return 1 ;; esac ;; *) echo 8 ;; esac; }
     interactive() { true; }
     ensure_env <<< "$TYPED" >/dev/null 2>&1 || exit 0
     printf '%s|%s|%s|%s|' "$ADMIN_USERNAME" "$ADMIN_PASSWORD" "$DATA_VOLUME" "\${APP_PORT:-}"
     cat .env.old-* 2>/dev/null || true`,
    envFile,
    { TYPED: typed.join('\n') },
  ).out.split('|');
const OLD = "SESSION_SECRET=old\nADMIN_USERNAME=first\nADMIN_PASSWORD='old-password'\nAPP_PORT=4040\n";

test('launcher: the first start asks for a username and a password until they can be used', () => {
  const typed = ['no spaces', 'boss', 'short', 'short', 'a-password', 'different', 'a-password', 'a-password'];
  assert.deepEqual(firstStart(typed, null, []), ['boss', 'a-password', 'orbit-data', '', '']);
  assert.equal(firstStart(['', 'a-password', 'a-password'], null, [])[0], 'admin', 'Enter keeps the suggestion');
});

test('launcher: with an Orbit already there, Enter carries on with it', () => {
  assert.deepEqual(firstStart([''], OLD, ['orbit-data']), ['first', 'old-password', 'orbit-data', '4040', '']);
});

test('launcher: starting new asks for an account and leaves the old one as it was', () => {
  const [user, password, volume, port, kept] = firstStart(['2', 'second', 'new-password', 'new-password'], OLD, ['orbit-data']);
  assert.deepEqual([user, password, port], ['second', 'new-password', '4040']);
  assert.match(volume!, /^orbit-data-\d{8}-\d{6}$/, 'its own, empty storage');
  assert.equal(kept, OLD);
});

test('launcher: storage named in .env stays named there, even when it was deleted', () => {
  const typed = ['2', 'second', 'new-password', 'new-password'];
  const { out } = inLauncher(
    `docker() { return 1; }; interactive() { true; }; ensure_env <<< "$TYPED" >/dev/null 2>&1; grep ^DATA_VOLUME .env`,
    `${OLD}DATA_VOLUME=orbit-data-x\n`,
    { TYPED: typed.join('\n') },
  );
  assert.equal(out, 'DATA_VOLUME=orbit-data-x\n');
});

/** `up` with a port waiting. `broken` is one Docker cannot use. Says what .env and the last address are. */
const moveTo = (port: string, broken = '') =>
  inLauncher(
    `docker() {
       case "$*" in
         *next-port*lan-address*|*lan-address*next-port*) echo "told" >> told ;;
         "run "*) echo '${port}' ;;
         "compose up"*) [ "$APP_PORT" != '${broken}' ] ;;
       esac
     }
     curl() { :; }; sync_default_extensions() { :; }; lan_ip() { echo 192.168.1.42; }; in_use() { [ "$1" = 5555 ]; }
     cmd_up 2>/dev/null </dev/null | tail -n 3; grep -c APP_PORT .env; grep APP_PORT .env; cat told`,
    OLD,
  ).out;

test('launcher: a port chosen in the dashboard is used from the next start', () => {
  assert.match(moveTo('5050'), /192\.168\.1\.42:5050[\s\S]*\n1\nAPP_PORT=5050\ntold\n$/);
  assert.match(moveTo(''), /:4040[\s\S]*\nAPP_PORT=4040\n/, 'none was chosen');
  assert.match(moveTo('5555'), /:4040[\s\S]*\nAPP_PORT=4040\n/, 'another program has it');
  assert.match(moveTo('5050', '5050'), /:4040[\s\S]*\n1\nAPP_PORT=4040\ntold\n$/, 'Docker could not use it');
});

test('launcher: a running Orbit can be stopped from the same question, one that is not cannot', () => {
  const ask = (running: string) =>
    inLauncher(
      `docker() { case "$1" in ps) echo "${running}" ;; compose) echo "compose $2" ;; esac; }; interactive() { true; }
       ensure_env <<< $'3\n1' 2>/dev/null; echo carried on`,
      OLD,
    ).out;
  assert.match(ask('abc123'), /3  Stop it[\s\S]*compose down\n[^\n]*stopped[^\n]*\n$/);
  assert.match(ask(''), /^(?![\s\S]*(Stop it|compose))[\s\S]*carried on\n$/);
});

test('launcher: an Orbit whose .env is gone is asked about too', () => {
  const same = firstStart(['1', 'first', 'old-password'], null, ['orbit-data']);
  assert.deepEqual(same.slice(0, 3), ['first', 'old-password', 'orbit-data']);
  const fresh = firstStart(['2', 'second', 'new-password', 'new-password'], null, ['orbit-data']);
  assert.match(fresh[2]!, /^orbit-data-\d/);
});

test('launcher: with nobody there to answer, it carries on', () => {
  const { out } = inLauncher('docker() { :; }; ensure_env </dev/null; printf %s "$ADMIN_USERNAME"', OLD);
  assert.equal(out, 'first');
});

test('the Windows starter starts new without touching the old one', { skip: process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orbit-starter-'));
  try {
    mkdirSync(path.join(dir, 'scripts'));
    copyFileSync(launcher, path.join(dir, 'orbit'));
    copyFileSync(fileURLToPath(new URL('../../../../scripts/start-windows.ps1', import.meta.url)), path.join(dir, 'scripts/s.ps1'));
    writeFileSync(path.join(dir, '.env'), OLD);
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `. '${path.join(dir, 'scripts/s.ps1')}'; function Test-Volume { $true }; function Read-Host { '2' }
       function Read-Account { @{ User = 'second'; Password = 'new $pass' } }; Initialize-Env`]);
    const now = readFileSync(path.join(dir, '.env'), 'utf8');
    assert.match(now, /^APP_PORT=4040\nSESSION_SECRET=[0-9a-f]{64}\nADMIN_USERNAME=second\nADMIN_PASSWORD='new \$pass'\nDATA_VOLUME=orbit-data-\d{8}-\d{6}\n$/);
    const kept = readdirSync(dir).find((f) => f.startsWith('.env.old-'))!;
    assert.equal(readFileSync(path.join(dir, kept), 'utf8'), OLD);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
