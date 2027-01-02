/**
 * Persistence.
 *
 * SQLite via node:sqlite (built into Node 22.5+): real tables and real SQL with
 * zero dependencies and no extra container. Only slow-changing state lives here
 * - users, sessions, tab metadata, permissions, audit. High-frequency data
 * (mouse moves, frames, presence) never touches the disk; see docs/architecture.md.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { log } from './log.js';
import { id } from './ids.js';
import { hashPassword, verifyPassword } from './auth/password.js';
import type { Role, TabPermission } from '@orbit/protocol';

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: Role;
  created_at: number;
  last_seen_at: number | null;
  last_tab_id: string | null;
  disabled: number;
}

export interface SessionRow {
  id: string;
  user_id: string;
  created_at: number;
  expires_at: number;
  user_agent: string | null;
  ip: string | null;
}

export interface TabRow {
  id: string;
  browser_id: string;
  target_id: string | null;
  label: string | null;
  url: string;
  title: string;
  created_at: number;
  closed_at: number | null;
  created_by: string | null;
  private: number;
}

let db!: DatabaseSync;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin','user','viewer')),
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER,
  last_tab_id   TEXT,
  disabled      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT,
  ip         TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS browser_instances (
  id         TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  stopped_at INTEGER,
  restarts   INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tabs (
  id         TEXT PRIMARY KEY,
  browser_id TEXT NOT NULL,
  target_id  TEXT,
  label      TEXT,
  url        TEXT NOT NULL DEFAULT '',
  title      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  closed_at  INTEGER,
  created_by TEXT,
  private    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tabs_open ON tabs(closed_at);

CREATE TABLE IF NOT EXISTS tab_users (
  tab_id     TEXT NOT NULL,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission TEXT NOT NULL CHECK (permission IN ('view','control','admin')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tab_id, user_id)
);

CREATE TABLE IF NOT EXISTS session_cookies (
  id    INTEGER PRIMARY KEY CHECK (id = 1),
  blob  TEXT NOT NULL,
  at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bookmarks (
  id         TEXT PRIMARY KEY,
  url        TEXT NOT NULL UNIQUE,
  title      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  created_by TEXT
);

-- One row per URL rather than per visit: a visit counter plus a last-seen time
-- is all the address bar needs to rank suggestions, and it keeps the table small
-- without a pruning job.
CREATE TABLE IF NOT EXISTS history (
  url    TEXT PRIMARY KEY,
  title  TEXT NOT NULL DEFAULT '',
  at     INTEGER NOT NULL,
  visits INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS history_at ON history(at);

CREATE TABLE IF NOT EXISTS audit_events (
  id         TEXT PRIMARY KEY,
  at         INTEGER NOT NULL,
  user_id    TEXT,
  tab_id     TEXT,
  action     TEXT NOT NULL,
  detail     TEXT
);
CREATE INDEX IF NOT EXISTS audit_at ON audit_events(at);
`;

export function openDatabase(): void {
  mkdirSync(path.dirname(config.dbPath), { recursive: true });
  db = new DatabaseSync(config.dbPath);
  db.exec(SCHEMA);
  migrate();
  // Whoever was online when the last run ended is not online now, and nothing
  // wrote that down. The timeline reads this as "everyone left".
  audit('server.start');

  // Bootstrap admin on an empty database only, so the env password cannot
  // silently reset a real deployment's credentials on restart.
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
  if (n === 0) {
    createUser(config.adminUsername, config.adminPassword, 'admin', config.adminUsername);
    log.warn('bootstrapped admin account from environment', { username: config.adminUsername });
  }
  const purged = db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()).changes;
  if (purged) log.info('purged expired sessions', { count: purged });
  log.info('database ready', { path: config.dbPath, users: n || 1 });
}

/** What CREATE TABLE IF NOT EXISTS cannot do to a database from an older version. */
function migrate(): void {
  const columns = db.prepare('PRAGMA table_info(tabs)').all() as unknown as { name: string }[];
  if (!columns.some((c) => c.name === 'private'))
    db.exec('ALTER TABLE tabs ADD COLUMN private INTEGER NOT NULL DEFAULT 0');
  privateTabs.clear();
  for (const t of listOpenTabs()) if (t.private && t.created_by) privateTabs.set(t.id, t.created_by);
}

export function closeDatabase(): void {
  try {
    db?.close();
  } catch {
    /* already closed */
  }
}

// --- users -----------------------------------------------------------------

export function createUser(username: string, password: string, role: Role, displayName?: string): UserRow {
  const row: UserRow = {
    id: id('user'),
    username: username.trim().toLowerCase(),
    display_name: displayName?.trim() || username.trim(),
    password_hash: hashPassword(password),
    role,
    created_at: Date.now(),
    last_seen_at: null,
    last_tab_id: null,
    disabled: 0,
  };
  db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, role, created_at, disabled)
     VALUES (?, ?, ?, ?, ?, ?, 0)`,
  ).run(row.id, row.username, row.display_name, row.password_hash, row.role, row.created_at);
  invalidateColorIndex();
  return row;
}

export const getUserByName = (username: string) =>
  db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim().toLowerCase()) as UserRow | undefined;

export const getUser = (userId: string) =>
  db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;

/**
 * Position of each user in creation order, so every user gets a distinct colour.
 * Cached because it is read on every presence broadcast; invalidated whenever
 * the user set changes.
 */
let colorIndexCache: Map<string, number> | null = null;

export function userColorIndex(userId: string): number {
  if (!colorIndexCache) {
    colorIndexCache = new Map();
    const rows = db.prepare('SELECT id FROM users ORDER BY created_at, id').all() as unknown as { id: string }[];
    rows.forEach((r, i) => colorIndexCache!.set(r.id, i));
  }
  return colorIndexCache.get(userId) ?? 0;
}

export const invalidateColorIndex = () => {
  colorIndexCache = null;
};

export const listUsers = () =>
  db.prepare('SELECT * FROM users ORDER BY created_at').all() as unknown as UserRow[];

export function authenticate(username: string, password: string): UserRow | null {
  const user = getUserByName(username);
  // Verify even when the user is missing: constant-ish work regardless of
  // whether the account exists, so timing does not leak valid usernames.
  const ok = verifyPassword(password, user?.password_hash ?? null);
  if (!user || !ok || user.disabled) return null;
  return user;
}

export function setUserPassword(userId: string, password: string): void {
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), userId);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId); // force re-login everywhere
}

export const setUserDisabled = (userId: string, disabled: boolean) =>
  void db.prepare('UPDATE users SET disabled = ? WHERE id = ?').run(disabled ? 1 : 0, userId);

/** Is this the only account left that can run the place? A paused admin cannot. */
export function isLastAdmin(userId: string): boolean {
  const admins = db.prepare("SELECT id FROM users WHERE role = 'admin' AND disabled = 0").all() as unknown as { id: string }[];
  return admins.length === 1 && admins[0]!.id === userId;
}

export const setUserRole = (userId: string, role: Role) =>
  void db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, userId);

export const touchUser = (userId: string, lastTabId: string | null) =>
  void db
    .prepare('UPDATE users SET last_seen_at = ?, last_tab_id = COALESCE(?, last_tab_id) WHERE id = ?')
    .run(Date.now(), lastTabId, userId);

export const deleteUser = (userId: string) => {
  db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  invalidateColorIndex();
};

// --- sessions --------------------------------------------------------------

export function createSession(userId: string, userAgent?: string, ip?: string): SessionRow {
  const row: SessionRow = {
    id: id('sess'),
    user_id: userId,
    created_at: Date.now(),
    expires_at: Date.now() + config.sessionTtlMs,
    user_agent: userAgent?.slice(0, 255) ?? null,
    ip: ip?.slice(0, 64) ?? null,
  };
  db.prepare(
    'INSERT INTO sessions (id, user_id, created_at, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(row.id, row.user_id, row.created_at, row.expires_at, row.user_agent, row.ip);
  return row;
}

export function getSession(sessionId: string): (SessionRow & { user: UserRow }) | null {
  const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as SessionRow | undefined;
  if (!s) return null;
  if (s.expires_at < Date.now()) {
    deleteSession(sessionId);
    return null;
  }
  const user = getUser(s.user_id);
  if (!user || user.disabled) return null;
  return { ...s, user };
}

export const deleteSession = (sessionId: string) =>
  void db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);

export const deleteUserSessions = (userId: string) =>
  void db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);

/** Live sessions, newest first: one person's, or everybody's. */
export const listSessions = (userId?: string) =>
  db
    .prepare('SELECT * FROM sessions WHERE expires_at > ? AND user_id = COALESCE(?, user_id) ORDER BY created_at DESC')
    .all(Date.now(), userId ?? null) as unknown as SessionRow[];

/** Sliding expiry so an active user is not logged out mid-session. */
export const extendSession = (sessionId: string) =>
  void db
    .prepare('UPDATE sessions SET expires_at = ? WHERE id = ?')
    .run(Date.now() + config.sessionTtlMs, sessionId);

// --- browser instances -----------------------------------------------------

export function recordBrowserStart(browserId: string): void {
  db.prepare(
    `INSERT INTO browser_instances (id, started_at, status, restarts) VALUES (?, ?, 'running', 0)
     ON CONFLICT(id) DO UPDATE SET started_at = excluded.started_at, status = 'running',
       restarts = browser_instances.restarts + 1, stopped_at = NULL`,
  ).run(browserId, Date.now());
}

export const recordBrowserStatus = (browserId: string, status: string) =>
  void db
    .prepare('UPDATE browser_instances SET status = ?, stopped_at = CASE WHEN ? IN (\'stopped\',\'crashed\') THEN ? ELSE NULL END WHERE id = ?')
    .run(status, status, Date.now(), browserId);

// --- tabs ------------------------------------------------------------------

export function insertTab(row: {
  id: string;
  browserId: string;
  targetId: string | null;
  label: string | null;
  url: string;
  title: string;
  createdBy: string | null;
  private?: boolean;
}): void {
  if (row.private && row.createdBy) reservePrivateTab(row.id, row.createdBy);
  db.prepare(
    `INSERT INTO tabs (id, browser_id, target_id, label, url, title, created_at, created_by, private)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.browserId, row.targetId, row.label, row.url, row.title, Date.now(), row.createdBy, row.private ? 1 : 0);
}

export const updateTabMeta = (tabId: string, url: string, title: string) =>
  void db.prepare('UPDATE tabs SET url = ?, title = ? WHERE id = ?').run(url, title, tabId);

export const updateTabTarget = (tabId: string, targetId: string | null) =>
  void db.prepare('UPDATE tabs SET target_id = ? WHERE id = ?').run(targetId, tabId);

export const renameTab = (tabId: string, label: string | null) =>
  void db.prepare('UPDATE tabs SET label = ? WHERE id = ?').run(label, tabId);

/**
 * A closed tab's address is kept for one thing, reopening it, and only the last
 * one can be reopened: of everybody's ordinary tabs, or of one person's private
 * ones. So the tab that was last until now forgets where it was. Otherwise this
 * table would be a list of who visited what.
 */
export const markTabClosed = (tabId: string) => {
  const tab = getTabRow(tabId);
  if (tab?.url)
    db.prepare(
      `UPDATE tabs SET url = '', title = '', label = NULL WHERE id =
         (SELECT id FROM tabs WHERE closed_at IS NOT NULL AND url != '' AND id != ? AND private = ?
            AND (private = 0 OR created_by = ?) ORDER BY closed_at DESC LIMIT 1)`,
    ).run(tabId, tab.private, tab.created_by);
  db.prepare('UPDATE tabs SET closed_at = ? WHERE id = ?').run(Date.now(), tabId);
  db.prepare('DELETE FROM tab_users WHERE tab_id = ?').run(tabId);
};

/** Open tabs, used to rebuild the session after a Chromium crash or restart. */
export const listOpenTabs = () =>
  db.prepare('SELECT * FROM tabs WHERE closed_at IS NULL ORDER BY created_at').all() as unknown as TabRow[];

export const getTabRow = (tabId: string) =>
  db.prepare('SELECT * FROM tabs WHERE id = ?').get(tabId) as TabRow | undefined;

// --- tab permissions -------------------------------------------------------

/**
 * Who owns a tab, cached.
 *
 * Asked on every input event through canControlTab, so it must not be a query
 * each time. Safe to cache without invalidation: a tab's owner is set when the
 * tab is created and never changes, and ids are never reused. Only non-null
 * answers are cached, so a tab asked about before its row exists is re-read.
 */
const ownerCache = new Map<string, string>();

export function tabOwner(tabId: string): string | null {
  const cached = ownerCache.get(tabId);
  if (cached) return cached;
  const row = db.prepare('SELECT created_by FROM tabs WHERE id = ?').get(tabId) as { created_by: string | null } | undefined;
  if (row?.created_by) ownerCache.set(tabId, row.created_by);
  return row?.created_by ?? null;
}

/**
 * Private tabs and who owns them, in memory because it is asked for every
 * message about a tab - and because a new tab is announced before its row is
 * written, which is exactly when getting this wrong would show it to everyone.
 */
const privateTabs = new Map<string, string>();

export const isPrivateTab = (tabId: string) => privateTabs.has(tabId);
export const privateTabOwner = (tabId: string) => privateTabs.get(tabId) ?? null;
/** Make a tab private before it exists. */
export const reservePrivateTab = (tabId: string, ownerId: string) => void privateTabs.set(tabId, ownerId);

export function setTabPrivate(tabId: string, ownerId: string, on: boolean): void {
  if (on) {
    privateTabs.set(tabId, ownerId);
    // Whoever was let in before starts again from "ask the owner".
    db.prepare('DELETE FROM tab_users WHERE tab_id = ?').run(tabId);
  } else privateTabs.delete(tabId);
  db.prepare('UPDATE tabs SET private = ? WHERE id = ?').run(on ? 1 : 0, tabId);
}

/**
 * Claim a tab Chromium opened for us. Used when a popup or a captured Ctrl+T
 * produced a tab that only the input arbiter can attribute - the row was already
 * written with no owner by then.
 */
export function setTabOwner(tabId: string, userId: string): void {
  db.prepare('UPDATE tabs SET created_by = ? WHERE id = ? AND created_by IS NULL').run(userId, tabId);
  ownerCache.set(tabId, userId);
}

export const grantTab = (tabId: string, userId: string, permission: TabPermission) =>
  void db
    .prepare(
      `INSERT INTO tab_users (tab_id, user_id, permission, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(tab_id, user_id) DO UPDATE SET permission = excluded.permission`,
    )
    .run(tabId, userId, permission, Date.now());

export const revokeTab = (tabId: string, userId: string) =>
  void db.prepare('DELETE FROM tab_users WHERE tab_id = ? AND user_id = ?').run(tabId, userId);

export const getTabGrant = (tabId: string, userId: string) =>
  (db.prepare('SELECT permission FROM tab_users WHERE tab_id = ? AND user_id = ?').get(tabId, userId) as
    | { permission: TabPermission }
    | undefined)?.permission ?? null;

export const listTabGrants = (tabId: string) =>
  db.prepare('SELECT user_id, permission FROM tab_users WHERE tab_id = ?').all(tabId) as unknown as {
    user_id: string;
    permission: TabPermission;
  }[];

/**
 * The encrypted session-cookie stash: one row, replaced each shutdown.
 *
 * A single blob rather than a table of cookies - it is written and read whole,
 * and never queried, so rows would buy nothing and would put cookie names and
 * domains in the clear.
 */
export function saveSessionCookies(blob: string | null): void {
  db.prepare('DELETE FROM session_cookies').run();
  if (blob) db.prepare('INSERT INTO session_cookies (id, blob, at) VALUES (1, ?, ?)').run(blob, Date.now());
}

export const loadSessionCookies = (): string | null =>
  (db.prepare('SELECT blob FROM session_cookies WHERE id = 1').get() as { blob: string } | undefined)?.blob ?? null;

// --- bookmarks -------------------------------------------------------------

export interface BookmarkRow {
  id: string;
  url: string;
  title: string;
  created_at: number;
  created_by: string | null;
}

export function addBookmark(url: string, title: string, userId: string | null): BookmarkRow {
  const row: BookmarkRow = { id: id('bmk'), url, title: title.slice(0, 300), created_at: Date.now(), created_by: userId };
  db.prepare(
    `INSERT INTO bookmarks (id, url, title, created_at, created_by) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET title = excluded.title`,
  ).run(row.id, row.url, row.title, row.created_at, row.created_by);
  return (db.prepare('SELECT * FROM bookmarks WHERE url = ?').get(url) as unknown as BookmarkRow) ?? row;
}

export const listBookmarks = () =>
  db.prepare('SELECT * FROM bookmarks ORDER BY created_at DESC').all() as unknown as BookmarkRow[];

export const getBookmarkByUrl = (url: string) =>
  db.prepare('SELECT * FROM bookmarks WHERE url = ?').get(url) as BookmarkRow | undefined;

export const removeBookmark = (bookmarkId: string) =>
  void db.prepare('DELETE FROM bookmarks WHERE id = ?').run(bookmarkId);

// --- history ---------------------------------------------------------------

/** Upsert a visit. Called on navigation, so it must stay cheap. */
export function recordVisit(url: string, title: string): void {
  if (!url || url === 'about:blank' || url.startsWith('chrome')) return;
  db.prepare(
    `INSERT INTO history (url, title, at, visits) VALUES (?, ?, ?, 1)
     ON CONFLICT(url) DO UPDATE SET
       at = excluded.at,
       visits = history.visits + 1,
       -- Keep the better title: pages often report an empty one mid-load.
       title = CASE WHEN length(excluded.title) > 0 THEN excluded.title ELSE history.title END`,
  ).run(url, title.slice(0, 300), Date.now());
}

export interface HistoryRow {
  url: string;
  title: string;
  at: number;
  visits: number;
}

export const recentHistory = (limit = 100) =>
  db.prepare('SELECT * FROM history ORDER BY at DESC LIMIT ?').all(Math.min(limit, 500)) as unknown as HistoryRow[];

/**
 * Suggestions for the address bar, ranked by visit count then recency - the
 * cheap half of what browsers call frecency, which is enough to put the site you
 * always visit at the top.
 */
/**
 * Escape, rather than strip, LIKE wildcards: stripping turns a query of "%" into
 * an empty pattern that matches every row.
 */
const likePattern = (query: string) => `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export const searchHistory = (query: string, limit = 8) => {
  const like = likePattern(query);
  return db
    .prepare(
      `SELECT * FROM history WHERE url LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\'
       ORDER BY visits DESC, at DESC LIMIT ?`,
    )
    .all(like, like, Math.min(limit, 25)) as unknown as HistoryRow[];
};

export const searchBookmarks = (query: string, limit = 5) => {
  const like = likePattern(query);
  return db
    .prepare(
      `SELECT * FROM bookmarks WHERE url LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\'
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(like, like, Math.min(limit, 25)) as unknown as BookmarkRow[];
};

export const clearHistory = () => void db.prepare('DELETE FROM history').run();

/** Most recently closed tab, for "reopen closed tab". A private one is only its owner's to reopen. */
export const lastClosedTab = (userId: string) =>
  db
    .prepare(
      `SELECT * FROM tabs WHERE closed_at IS NOT NULL AND url != '' AND (private = 0 OR created_by = ?)
       ORDER BY closed_at DESC LIMIT 1`,
    )
    .get(userId) as TabRow | undefined;

// --- audit -----------------------------------------------------------------

/**
 * Deliberately coarse: logins, tab lifecycle, admin actions and permission
 * changes. Input events are never audited to the database - that would be
 * thousands of writes a second for no forensic value. Nor is any address of a page:
 * this says who did what, not where they went.
 */
export function audit(action: string, ctx: { userId?: string | null; tabId?: string | null; detail?: unknown } = {}): void {
  try {
    db.prepare('INSERT INTO audit_events (id, at, user_id, tab_id, action, detail) VALUES (?, ?, ?, ?, ?, ?)').run(
      id('aud'),
      Date.now(),
      ctx.userId ?? null,
      ctx.tabId ?? null,
      action,
      // Shortened before it is JSON, not after: half a JSON text cannot be read back.
      ctx.detail === undefined
        ? null
        : JSON.stringify(ctx.detail, (_key, v: unknown) => (typeof v === 'string' ? v.slice(0, 500) : v)),
    );
  } catch (err) {
    log.warn('audit write failed', { action, err: err as Error });
  }
}

/** Has this account ever signed in from this address? */
export const hasSignedInFrom = (userId: string, ip: string): boolean =>
  !!db
    .prepare("SELECT 1 FROM audit_events WHERE action = 'auth.login' AND user_id = ? AND detail = ? LIMIT 1")
    .get(userId, JSON.stringify({ ip }));

export interface AuditRow {
  id: string;
  at: number;
  user_id: string | null;
  tab_id: string | null;
  action: string;
  detail: string | null;
}

/** The activity log's filters: which actions each one means. */
export const AUDIT_KINDS = {
  signins: ['auth.%'],
  tabs: ['tab.%', 'devtools.%'],
  admin: ['admin.%'],
} as const;
export type AuditKind = keyof typeof AUDIT_KINDS;

/**
 * Newest first, without the two things that would bury the rest: opening and
 * closing a window, which every refresh does and the timeline already shows, and
 * the addresses people typed, which older versions saved here.
 */
export function recentAudit(limit = 100, kind?: AuditKind): AuditRow[] {
  const patterns = kind ? AUDIT_KINDS[kind] : ['%'];
  return db
    .prepare(
      `SELECT * FROM audit_events
       WHERE (${patterns.map(() => 'action LIKE ?').join(' OR ')})
         AND action NOT IN ('user.connect', 'user.disconnect', 'server.start', 'tab.navigate')
       ORDER BY at DESC, id DESC LIMIT ?`,
    )
    .all(...patterns, Math.min(Math.max(1, limit), 500)) as unknown as AuditRow[];
}

/**
 * What the timeline is drawn from, oldest first. Starts at the last server start
 * before `since` rather than at `since` itself: someone who arrived earlier is
 * only known to be here from their connect event.
 *
 * ponytail: looks back a week at most, or a server that never restarts would read
 * its whole life each time. A window left open for longer has no bar until it
 * reconnects; keep the arrival time in memory if that ever matters.
 */
export function presenceEvents(since: number): Pick<AuditRow, 'at' | 'action' | 'user_id'>[] {
  const start = db.prepare("SELECT MAX(at) AS at FROM audit_events WHERE action = 'server.start' AND at <= ?").get(since) as {
    at: number | null;
  };
  return db
    .prepare(
      `SELECT at, action, user_id FROM audit_events
       WHERE at >= ? AND action IN ('server.start', 'user.connect', 'user.disconnect', 'tab.create') ORDER BY at, id`,
    )
    .all(Math.max(start.at ?? since, since - 7 * 24 * 3_600_000)) as unknown as Pick<AuditRow, 'at' | 'action' | 'user_id'>[];
}

/** Wrong passwords since `since`, one row per name and address. */
export const failedSignIns = (since: number) =>
  db
    .prepare(
      `SELECT json_extract(detail, '$.username') AS username, json_extract(detail, '$.ip') AS ip,
              COUNT(*) AS count, MAX(at) AS lastAt
       FROM audit_events WHERE action = 'auth.login.failed' AND at >= ?
       GROUP BY username, ip ORDER BY lastAt DESC LIMIT 20`,
    )
    .all(since) as unknown as { username: string; ip: string | null; count: number; lastAt: number }[];

/** Test hook: run against an in-memory database. */
export function openInMemoryForTests(): void {
  db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  migrate();
}
