/**
 * The settings an admin may change from the dashboard.
 *
 * Saved as KEY=value lines in the data directory and laid over the environment
 * when Orbit starts, so a saved one wins over .env. Not written to .env itself:
 * that file is outside the container and holds the passwords. What is missing
 * here is missing on purpose - secrets, addresses, ports and paths, which could
 * lock everyone out, and the memory and CPU limits, which Docker sets from outside.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

type Kind =
  | { kind: 'number'; min: number; max: number; fraction?: boolean }
  | { kind: 'switch' }
  | { kind: 'address' }
  | { kind: 'timezone' };
export type Setting = Kind & { default: string };

/** The defaults repeat config.ts; settings.test.ts fails if they drift apart. */
export const SETTINGS: Record<string, Setting> = {
  STREAM_QUALITY: { kind: 'number', min: 1, max: 100, default: '70' },
  MAX_FPS: { kind: 'number', min: 1, max: 60, default: '30' },
  DEVICE_SCALE_FACTOR: { kind: 'number', min: 1, max: 3, fraction: true, default: '1' },
  PIN_VIEWPORT: { kind: 'switch', default: 'false' },
  VIEWPORT_WIDTH: { kind: 'number', min: 320, max: 3840, default: '1280' },
  VIEWPORT_HEIGHT: { kind: 'number', min: 240, max: 2160, default: '720' },
  MAX_VIEWPORT_WIDTH: { kind: 'number', min: 320, max: 3840, default: '1920' },
  MAX_VIEWPORT_HEIGHT: { kind: 'number', min: 240, max: 2160, default: '1080' },

  HOME_URL: { kind: 'address', default: 'about:blank' },
  CHROMIUM_TIMEZONE: { kind: 'timezone', default: 'UTC' },
  PERSIST_SESSION_COOKIES: { kind: 'switch', default: 'false' },

  MAX_TABS: { kind: 'number', min: 1, max: 200, default: '20' },
  MAX_USERS: { kind: 'number', min: 1, max: 500, default: '50' },
  TAB_OWNERSHIP: { kind: 'switch', default: 'true' },
  SESSION_TTL_HOURS: { kind: 'number', min: 1, max: 8760, default: '168' },

  AUDIO_ENABLED: { kind: 'switch', default: 'true' },
  CLIPBOARD_ENABLED: { kind: 'switch', default: 'true' },
  DOWNLOADS_ENABLED: { kind: 'switch', default: 'true' },
  UPLOADS_ENABLED: { kind: 'switch', default: 'true' },
  MAX_UPLOAD_MB: { kind: 'number', min: 1, max: 10_000, default: '50' },
  DEVTOOLS_ENABLED: { kind: 'switch', default: 'false' },
};

/** The value as it will be stored, always one line, or what is wrong with it. */
function check(setting: Setting, raw: string): { value: string } | { problem: string } {
  const value = raw.trim();
  switch (setting.kind) {
    case 'number': {
      const ok = (setting.fraction ? /^\d+(\.\d+)?$/ : /^\d+$/).test(value);
      if (!ok || Number(value) < setting.min || Number(value) > setting.max)
        return { problem: `use a ${setting.fraction ? '' : 'whole '}number from ${setting.min} to ${setting.max}.` };
      return { value: String(Number(value)) };
    }
    case 'switch':
      return value === 'true' || value === 'false' ? { value } : { problem: 'use true or false.' };
    case 'address':
      if (value === 'about:blank') return { value };
      try {
        const url = new URL(value);
        if (/^https?:$/.test(url.protocol)) return { value: url.toString() };
      } catch {
        /* said below */
      }
      return { problem: 'use a full address that starts with https:// or http://.' };
    case 'timezone':
      try {
        new Intl.DateTimeFormat('en', { timeZone: value });
        if (/^[\w+/-]+$/.test(value)) return { value };
      } catch {
        /* said below */
      }
      return { problem: 'use a time zone such as Europe/Paris.' };
  }
}

/** What .env and docker-compose.yml said, before anything saved was laid over it. */
const environment: Record<string, string | undefined> = {};
/** What this process started with. */
const running: Record<string, string> = {};
let file = '';

const shown = (key: string, raw: string | undefined): string => {
  const setting = SETTINGS[key]!;
  if (!raw) return setting.default;
  return setting.kind === 'switch' ? String(/^(1|true|yes|on)$/i.test(raw)) : raw;
};

/** Lines that are not a setting, or not a valid one, are left out. */
function readSaved(): Record<string, string> {
  const saved: Record<string, string> = {};
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return saved; // Nothing was ever saved.
  }
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    const key = line.slice(0, at);
    if (at < 1 || !Object.hasOwn(SETTINGS, key)) continue;
    const checked = check(SETTINGS[key]!, line.slice(at + 1));
    if ('value' in checked) saved[key] = checked.value;
  }
  return saved;
}

/** Called once by config.ts, before it reads the environment. */
export function applySaved(dataRoot: string): void {
  file = path.join(dataRoot, 'settings.env');
  const saved = readSaved();
  for (const key of Object.keys(SETTINGS)) {
    environment[key] = process.env[key];
    if (saved[key] !== undefined) process.env[key] = saved[key];
    running[key] = shown(key, process.env[key]);
  }
}

/** `value` is what the next start will use, `running` what this one does, `original` what .env says. */
export function listSettings() {
  const saved = readSaved();
  return Object.entries(SETTINGS).map(([key, setting]) => ({
    key,
    ...setting,
    value: saved[key] ?? shown(key, environment[key]),
    running: running[key]!,
    original: shown(key, environment[key]),
    saved: key in saved,
  }));
}

/** Saves all of the changes, or none and says why. null goes back to .env. */
export function saveSettings(changes: Record<string, string | null>): string | null {
  const saved = readSaved();
  for (const [key, raw] of Object.entries(changes)) {
    if (!Object.hasOwn(SETTINGS, key)) return `${key} cannot be changed here.`;
    if (raw === null) {
      delete saved[key];
      continue;
    }
    const checked = check(SETTINGS[key]!, raw);
    if ('problem' in checked) return `${key}: ${checked.problem}`;
    saved[key] = checked.value;
  }
  // A page larger than the screen it is on comes back black: see maxViewport().
  for (const side of ['WIDTH', 'HEIGHT']) {
    const next = (key: string) => Number(saved[key] ?? shown(key, environment[key]));
    if (next(`VIEWPORT_${side}`) > next(`MAX_VIEWPORT_${side}`))
      return `The usual ${side.toLowerCase()} cannot be more than the largest ${side.toLowerCase()}.`;
  }
  const text = Object.entries(saved)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('');
  // Renamed into place, so a crash halfway leaves the old file and not half a new one.
  writeFileSync(`${file}.new`, text, { mode: 0o600 });
  renameSync(`${file}.new`, file);
  return null;
}
