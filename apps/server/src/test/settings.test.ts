/** Settings changed from the dashboard: what is accepted, kept, and used after a restart. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'orbit-settings-'));
const file = path.join(dir, 'settings.env');
const { SETTINGS, applySaved, listSettings, saveSettings } = await import('../settings.js');
for (const key of Object.keys(SETTINGS)) delete process.env[key];
Object.assign(process.env, { LOG_LEVEL: 'error', DATA_DIR: dir, MAX_FPS: '45', DEVTOOLS_ENABLED: 'true' });
// As left by an earlier run, by hand, or by a newer version.
writeFileSync(file, 'STREAM_QUALITY=80\nMAX_FPS=9999\nADMIN_PASSWORD=stolen\nnonsense\nDEVTOOLS_ENABLED=false\n');
const { config } = await import('../config.js');
after(() => rmSync(dir, { recursive: true, force: true }));

const find = (key: string) => listSettings().find((s) => s.key === key)!;

test('a saved setting wins over the environment, and a bad line changes nothing', () => {
  assert.equal(config.streamQuality, 80);
  assert.equal(config.devtoolsEnabled, false);
  assert.equal(config.maxFps, 45, 'out of range, so the environment stays');
  assert.equal(config.adminPassword, 'changeme', 'only the listed settings can be set this way');
});

test('the defaults shown are the ones Orbit uses', () => {
  const used: Record<string, unknown> = {
    DEVICE_SCALE_FACTOR: config.deviceScaleFactor,
    PIN_VIEWPORT: config.pinViewport,
    VIEWPORT_WIDTH: config.viewport.width,
    VIEWPORT_HEIGHT: config.viewport.height,
    MAX_VIEWPORT_WIDTH: config.viewport.maxWidth,
    MAX_VIEWPORT_HEIGHT: config.viewport.maxHeight,
    HOME_URL: config.homeUrl,
    CHROMIUM_TIMEZONE: config.timezone,
    PERSIST_SESSION_COOKIES: config.persistSessionCookies,
    MAX_TABS: config.maxTabs,
    MAX_USERS: config.maxUsers,
    TAB_OWNERSHIP: config.tabOwnership,
    SESSION_TTL_HOURS: config.sessionTtlMs / 3600_000,
    AUDIO_ENABLED: config.audioEnabled,
    CLIPBOARD_ENABLED: config.clipboardEnabled,
    DOWNLOADS_ENABLED: config.downloadsEnabled,
    UPLOADS_ENABLED: config.uploadsEnabled,
    MAX_UPLOAD_MB: config.maxUploadBytes / 1024 / 1024,
  };
  for (const [key, value] of Object.entries(used)) assert.equal(find(key).running, String(value), key);
  const other = ['STREAM_QUALITY', 'MAX_FPS', 'DEVTOOLS_ENABLED'];
  assert.deepEqual(Object.keys(SETTINGS).sort(), [...Object.keys(used), ...other].sort(), 'every setting is checked');
});

test('a change waits for the restart, and can be taken back', () => {
  assert.equal(saveSettings({ MAX_FPS: '30', HOME_URL: 'https://example.com', AUDIO_ENABLED: 'false' }), null);
  assert.deepEqual(
    [find('MAX_FPS').value, find('MAX_FPS').running, find('MAX_FPS').saved],
    ['30', '45', true],
  );
  assert.match(readFileSync(file, 'utf8'), /^HOME_URL=https:\/\/example\.com\/$/m);
  assert.equal(find('STREAM_QUALITY').value, '80', 'the others are kept');
  assert.equal(find('MAX_FPS').original, '45');

  assert.equal(saveSettings({ MAX_FPS: null, STREAM_QUALITY: null }), null);
  assert.deepEqual([find('MAX_FPS').value, find('MAX_FPS').saved], ['45', false], 'back to the environment');
  assert.equal(find('STREAM_QUALITY').value, '70', 'back to the default, though 80 is still running');
  assert.equal(find('STREAM_QUALITY').running, '80');
});

test('nothing is saved when one value is wrong, and it says why', () => {
  const before = readFileSync(file, 'utf8');
  for (const [key, value] of [
    ['MAX_FPS', '0'],
    ['MAX_FPS', '30fps'],
    ['MAX_TABS', '2.5'],
    ['DEVICE_SCALE_FACTOR', '4'],
    ['AUDIO_ENABLED', 'maybe'],
    ['HOME_URL', 'file:///etc/passwd'],
    ['HOME_URL', 'javascript:alert(1)'],
    ['CHROMIUM_TIMEZONE', 'Mars/Base'],
    ['CHROMIUM_TIMEZONE', 'UTC\nADMIN_PASSWORD=x'],
    ['ADMIN_PASSWORD', 'hello'],
    ['constructor', 'x'],
    // A picture larger than the largest one allowed would come out black.
    ['VIEWPORT_WIDTH', '2500'],
  ] as const)
    assert.match(saveSettings({ MAX_USERS: '9', [key]: value }) ?? '', /\s/, `${key}=${value}`);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(saveSettings({ VIEWPORT_WIDTH: '2500', MAX_VIEWPORT_WIDTH: '2560' }), null, 'fine together');
});

test('the next start uses what was saved', () => {
  applySaved(dir);
  assert.equal(process.env.VIEWPORT_WIDTH, '2500');
  assert.equal(process.env.AUDIO_ENABLED, 'false');
});
