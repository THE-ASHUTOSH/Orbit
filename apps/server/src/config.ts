/** Environment -> typed config. Read once at startup; only settings.ts also reads env. */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { applySaved } from './settings.js';

const bool = (v: string | undefined, dflt: boolean) =>
  v === undefined || v === '' ? dflt : /^(1|true|yes|on)$/i.test(v);
const int = (v: string | undefined, dflt: number) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : dflt;
};

/** Chromium binary: env override, then the usual per-platform locations. */
function findChromium(): string {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const candidates = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ];
  return candidates.find((c) => existsSync(c)) ?? 'chromium';
}

const dataRoot = process.env.DATA_DIR || (existsSync('/data') ? '/data' : path.resolve('data'));
// First: what an admin saved in the dashboard wins over .env.
applySaved(dataRoot);

/**
 * A legal device scale factor, or 1.
 *
 * Clamped to 1..3: below 1 would mean sending fewer pixels than the page has,
 * and above 3 the virtual screen (MAX_VIEWPORT x this) grows past what the
 * container can hold. Anything unparseable is 1 rather than an error, because a
 * typo in this knob should not stop the browser from starting.
 *
 * docker-entrypoint.sh clamps identically when it sizes the X screen; the two
 * disagreeing means a window larger than its screen, which captures as black.
 */
export function scaleFactor(raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 1) return 1;
  return Math.min(3, n);
}

export const config = {
  env: process.env.NODE_ENV ?? 'development',
  isProd: process.env.NODE_ENV === 'production',
  port: int(process.env.APP_PORT, 3030),
  host: process.env.SERVER_HOST || '0.0.0.0',
  logLevel: (process.env.LOG_LEVEL ?? 'info') as 'debug' | 'info' | 'warn' | 'error',

  sessionSecret: process.env.SESSION_SECRET || 'dev-insecure-secret-change-me',
  sessionTtlMs: int(process.env.SESSION_TTL_HOURS, 168) * 3600_000,
  secureCookies: bool(process.env.SECURE_COOKIES, false),
  trustProxy: bool(process.env.TRUST_PROXY, false),
  trustedOrigins: (process.env.TRUSTED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  adminUsername: process.env.ADMIN_USERNAME || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || 'changeme',

  dataRoot,
  dbPath: (process.env.DATABASE_URL || `file:${path.join(dataRoot, 'app.db')}`).replace(/^file:/, ''),
  profileDir: process.env.CHROMIUM_DATA_DIR || path.join(dataRoot, 'profile'),
  downloadDir: process.env.DOWNLOAD_DIR || path.join(dataRoot, 'downloads'),
  uploadDir: process.env.UPLOAD_DIR || path.join(dataRoot, 'uploads'),
  /** Unpacked Chromium extensions live here, one directory each. */
  extensionsDir: process.env.EXTENSIONS_DIR || path.join(dataRoot, 'extensions'),
  extensionsEnabled: bool(process.env.EXTENSIONS_ENABLED, true),

  /**
   * Page a new tab opens, and what the browser starts on. Kept as about:blank by
   * default so a fresh deployment needs no Internet access at all; set it to a
   * real URL (a search engine, an intranet dashboard) to get a home page.
   */
  homeUrl: process.env.HOME_URL || 'about:blank',

  chromiumPath: findChromium(),
  headless: bool(process.env.CHROMIUM_HEADLESS, true),
  cdpPort: int(process.env.CDP_PORT, 9222),
  chromiumSandbox: bool(process.env.CHROMIUM_SANDBOX, false),
  locale: process.env.CHROMIUM_LOCALE || 'en-US',
  timezone: process.env.CHROMIUM_TIMEZONE || 'UTC',

  viewport: {
    width: int(process.env.VIEWPORT_WIDTH, 1280),
    height: int(process.env.VIEWPORT_HEIGHT, 720),
    maxWidth: int(process.env.MAX_VIEWPORT_WIDTH, 1920),
    maxHeight: int(process.env.MAX_VIEWPORT_HEIGHT, 1080),
  },
  /**
   * The virtual screen a headed Chromium's windows live on, from XVFB_GEOMETRY.
   *
   * Load-bearing: a window cannot be larger than its screen, and a screencast of
   * a viewport larger than its window is returned black. Zooming out grows the
   * viewport, so without this the picture went black at 50% - measured. The
   * entrypoint derives the geometry from MAX_VIEWPORT_*, and this parses whatever
   * it ended up being so the clamp is honest rather than assumed.
   */
  display: (() => {
    const [w, h] = (process.env.XVFB_GEOMETRY ?? '').split('x');
    return {
      width: int(w, int(process.env.MAX_VIEWPORT_WIDTH, 1920)),
      height: int(h, int(process.env.MAX_VIEWPORT_HEIGHT, 1080)),
    };
  })(),
  /**
   * Ignore the size each client asks for and always stream VIEWPORT_WIDTH x
   * VIEWPORT_HEIGHT. Useful when the biggest client window is smaller than the
   * resolution you want to browse at: the frame is then scaled down to fit,
   * which shows more of the page and looks sharper on a HiDPI screen. The cost
   * is that small clients still receive full-size frames.
   */
  pinViewport: bool(process.env.PIN_VIEWPORT, false),
  /**
   * Keep session cookies (the ones with no expiry) across a browser restart.
   *
   * Off by default: a site that sets one is asking for it to be forgotten when
   * the browser closes, and overriding that is an operator's decision. On, it is
   * what stops `./orbit restart` from signing everyone out of sites where they
   * did not tick "keep me signed in". See browser/sessionCookies.ts.
   */
  persistSessionCookies: bool(process.env.PERSIST_SESSION_COOKIES, false),
  /**
   * Device pixels per CSS pixel: how finely the page is drawn, not how big it
   * looks. The layout is identical at every value - only the sample count
   * changes, so 2 sends a 3840-wide frame of the same 1920-wide page.
   *
   * Fractional values are supported and are often the right answer: the useful
   * setting is (client CSS box x that client's devicePixelRatio) / viewport
   * width, which for a windowed retina client lands nearer 1.3 than 2.
   *
   * Browser-wide and launch-time, because Chromium takes it as a window
   * property (--force-device-scale-factor), not per tab: changing it restarts
   * the browser. Default 1 - above 1 only pays off for retina clients, and
   * costs bandwidth for everyone. See docs/performance.md#sharpness.
   */
  deviceScaleFactor: scaleFactor(process.env.DEVICE_SCALE_FACTOR),

  maxFps: int(process.env.MAX_FPS, 30),
  streamQuality: Math.min(100, Math.max(1, int(process.env.STREAM_QUALITY, 70))),
  backpressureBytes: int(process.env.BACKPRESSURE_BYTES, 256 * 1024),

  maxTabs: int(process.env.MAX_TABS, 20),
  maxUsers: int(process.env.MAX_USERS, 50),
  maxMessageRate: int(process.env.MAX_MESSAGE_RATE, 200),
  maxUploadBytes: int(process.env.MAX_UPLOAD_MB, 50) * 1024 * 1024,

  /**
   * Permission a plain `user` gets on a tab with no explicit grant. 'control'
   * makes the browser shared-by-default (the LAN use case); set 'view' for a
   * deployment where an admin must hand out control per tab.
   */
  defaultTabPermission: (process.env.DEFAULT_TAB_PERMISSION === 'view' ? 'view' : 'control') as 'view' | 'control',
  /**
   * A tab belongs to whoever opened it: they control it, everyone else watches
   * until granted otherwise (and can ask for it in the UI).
   *
   * Off restores the older behaviour, where any tab is everybody's to drive -
   * which is the right default for a small trusted group sharing one screen, and
   * the wrong one the moment somebody is doing something they would rather not
   * have typed into.
   */
  tabOwnership: process.env.TAB_OWNERSHIP !== 'false' && process.env.TAB_OWNERSHIP !== '0',

  /** Sound from tabs, for people who switch it on. See browser/AudioManager.ts. */
  audioEnabled: bool(process.env.AUDIO_ENABLED, true),
  clipboardEnabled: bool(process.env.CLIPBOARD_ENABLED, true),
  downloadsEnabled: bool(process.env.DOWNLOADS_ENABLED, true),
  uploadsEnabled: bool(process.env.UPLOADS_ENABLED, true),
  metricsEnabled: bool(process.env.METRICS_ENABLED, true),
  /**
   * Chrome DevTools for admins, proxied through this server. Off by default:
   * it is a raw CDP channel to a page, which can run arbitrary JavaScript and
   * read that page's cookies. See api/devtools.ts and docs/security.md.
   */
  devtoolsEnabled: bool(process.env.DEVTOOLS_ENABLED, false),

  mdnsEnabled: bool(process.env.MDNS_ENABLED, true),
  mdnsHostname: (process.env.MDNS_HOSTNAME || 'shared-browser').replace(/\.local$/, ''),

  webrtcEnabled: bool(process.env.WEBRTC_ENABLED, false),
  stunServer: process.env.STUN_SERVER || '',
  turnServer: process.env.TURN_SERVER || '',

  webRoot: process.env.WEB_ROOT || '',
  /** The port Docker publishes on the computer, which cannot be seen from in here. 0 outside Docker. */
  publishedPort: int(process.env.ORBIT_PUBLISHED_PORT, 0),
  /**
   * Whether something starts Orbit again when it stops, as `restart:` in
   * docker-compose.yml does. Without that, a restart button would be an off button.
   */
  restartsItself: bool(process.env.ORBIT_RESTARTS_ITSELF, false),
} as const;

export type Config = typeof config;

/** Loud, non-fatal warnings for footguns that only matter in production. */
export function configWarnings(): string[] {
  const w: string[] = [];
  if (config.isProd && config.sessionSecret.startsWith('dev-insecure'))
    w.push('SESSION_SECRET is unset - sessions are signed with a well-known key.');
  if (config.isProd && config.adminPassword === 'changeme')
    w.push('ADMIN_PASSWORD is still "changeme".');
  if (config.trustedOrigins.length === 0 && config.isProd)
    w.push('TRUSTED_ORIGINS empty - only same-origin and private-range Origins are accepted.');
  return w;
}
