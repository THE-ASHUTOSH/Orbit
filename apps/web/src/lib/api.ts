/** Thin REST helpers. Cookies do the authentication; nothing is stored in JS. */
export interface SelfUser {
  userId: string;
  username: string;
  displayName: string;
  role: 'admin' | 'user' | 'viewer';
  lastTabId: string | null;
}

/** An account as an admin sees it. */
export interface Person extends SelfUser {
  createdAt: number;
  lastSeenAt: number | null;
  disabled: boolean;
  color: string;
}

/** One place an account is signed in. */
export interface Device {
  id: string;
  userId: string;
  createdAt: number;
  ip: string | null;
  userAgent: string | null;
  connected: boolean;
  current: boolean;
}

export interface Activity {
  since: number;
  now: number;
  online: { userId: string; from: number; to: number }[];
  tabsOpened: { userId: string; at: number }[];
  /** The last 24 hours, one row per name and address. */
  failedSignIns: { username: string; ip: string | null; count: number; lastAt: number }[];
}

export interface AuditEvent {
  id: string;
  at: number;
  user_id: string | null;
  action: string;
  detail: string | null;
}

export interface Extension {
  id: string;
  name: string;
  version: string;
  permissions: string[];
  /** Whether the running browser started with it. */
  loaded: boolean;
}

/** One setting. `value` is what the next start will use, `running` what this one does. */
export interface Setting {
  key: string;
  kind: 'number' | 'switch' | 'address' | 'timezone';
  min?: number;
  max?: number;
  fraction?: boolean;
  value: string;
  running: string;
  /** What it goes back to without the dashboard's change. */
  original: string;
  /** Changed in the dashboard, rather than left as the server was set up. */
  saved: boolean;
}
export interface ServerSettings {
  settings: Setting[];
  canRestart: boolean;
  addresses: {
    port: number;
    /** The one Orbit moves to the next time it is started on its computer. */
    nextPort: number;
    /** Of the computer Orbit runs on, as other devices see it. */
    lan: string | null;
    canChangePort: boolean;
  };
}

export interface Bookmark {
  id: string;
  url: string;
  title: string;
  created_at: number;
  created_by: string | null;
}

export interface Suggestion {
  kind: 'bookmark' | 'history';
  url: string;
  title: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
    ...init,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

/** What to tell someone when a request was refused. */
const REASONS: Record<string, string> = {
  last_admin: 'This is the only admin. Make someone else an admin first.',
  username_taken: 'That username is already in use.',
  wrong_password: 'The current password is wrong.',
  password_too_short: 'Use at least 8 characters.',
  too_many_attempts: 'Too many wrong passwords. Wait a few minutes and try again.',
  browser_unavailable: 'The browser is not running right now. Try again in a moment.',
  browser_is_stopped: 'The browser is already stopped.',
  browser_is_running: 'The browser is already running.',
  invalid_request: 'Check what you typed and try again.',
  not_found: 'That is already gone.',
};
export const explain = (err: unknown): string =>
  err instanceof ApiError
    ? (REASONS[err.message] ?? (/\s/.test(err.message) ? err.message : 'That did not work. Try again.'))
    : 'Orbit could not be reached. Check your connection.';

const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });

export const api = {
  me: () => request<{ user: SelfUser }>('/api/auth/me'),
  login: (username: string, password: string) =>
    request<{ user: SelfUser }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  restartBrowser: () => request<{ ok: boolean }>('/api/admin/browser/restart', { method: 'POST' }),
  /** Stays down until startBrowser. Orbit itself keeps answering. */
  stopBrowser: () => request<{ ok: boolean }>('/api/admin/browser/stop', { method: 'POST' }),
  startBrowser: () => request<{ ok: boolean }>('/api/admin/browser/start', { method: 'POST' }),
  settings: () => request<ServerSettings>('/api/admin/settings'),
  saveSettings: (changes: Record<string, string | null>) =>
    request<ServerSettings>('/api/admin/settings', json('PUT', changes)),
  changePort: (port: number) => request<ServerSettings>('/api/admin/port', json('PUT', { port })),
  /** Everything, not just the browser: this is what makes saved settings count. */
  restartOrbit: () => request<{ ok: boolean }>('/api/admin/restart', { method: 'POST' }),
  users: () => request<{ users: Person[] }>('/api/admin/users'),
  createUser: (body: { username: string; password: string; role: string; displayName?: string }) =>
    request<{ user: SelfUser }>('/api/admin/users', { method: 'POST', body: JSON.stringify(body) }),
  deleteUser: (userId: string) => request<{ ok: boolean }>(`/api/admin/users/${userId}`, { method: 'DELETE' }),
  updateUser: (userId: string, change: { role?: SelfUser['role']; password?: string; disabled?: boolean }) =>
    request<{ ok: boolean }>(`/api/admin/users/${userId}`, json('PATCH', change)),
  /** Signs the account out everywhere, this window included. */
  changePassword: (current: string, password: string) =>
    request<{ ok: boolean }>('/api/auth/password', json('POST', { current, password })),
  /** Your own devices, or everyone's for an admin. */
  devices: (everyone: boolean) =>
    request<{ sessions: Device[] }>(everyone ? '/api/admin/sessions' : '/api/auth/sessions'),
  signOutDevice: (id: string, everyone: boolean) =>
    request<{ ok: boolean }>(`${everyone ? '/api/admin/sessions' : '/api/auth/sessions'}/${id}`, { method: 'DELETE' }),
  activity: () => request<Activity>('/api/admin/activity'),
  cookies: () => request<{ domains: { domain: string; count: number; sessionCookies: number }[] }>('/api/admin/cookies'),
  /** Signs the shared browser out of one website, or of all of them. */
  clearCookies: (domain?: string) =>
    request<{ ok: boolean }>(`/api/admin/cookies${domain ? `?domain=${encodeURIComponent(domain)}` : ''}`, {
      method: 'DELETE',
    }),
  audit: (kind: string) => request<{ events: AuditEvent[] }>(`/api/admin/audit?limit=200&kind=${kind}`),
  downloads: () => request<{ files: { name: string; size: number; modified: number }[] }>('/api/downloads'),
  uploads: () => request<{ files: { name: string; size: number }[] }>('/api/uploads'),
  upload: async (file: File) => {
    const res = await fetch(`/api/uploads/${encodeURIComponent(file.name)}`, {
      method: 'POST',
      credentials: 'same-origin',
      body: file,
    });
    if (!res.ok) throw new ApiError(res.status, 'upload_failed');
    return (await res.json()) as { name: string; size: number };
  },
  bookmarks: () => request<{ bookmarks: Bookmark[] }>('/api/bookmarks'),
  addBookmark: (url: string, title: string) =>
    request<{ bookmark: Bookmark }>('/api/bookmarks', { method: 'POST', body: JSON.stringify({ url, title }) }),
  removeBookmark: (id: string) => request<{ ok: boolean }>(`/api/bookmarks/${id}`, { method: 'DELETE' }),
  history: (q = '') =>
    request<{ history: { url: string; title: string; at: number; visits: number }[] }>(
      `/api/history${q ? `?q=${encodeURIComponent(q)}` : ''}`,
    ),
  clearHistory: () => request<{ ok: boolean }>('/api/history', { method: 'DELETE' }),
  suggest: (q: string) =>
    request<{ suggestions: Suggestion[] }>(`/api/suggest?q=${encodeURIComponent(q)}`),
  devtoolsUrl: (tabId: string) => request<{ url: string; targetId: string }>(`/api/tabs/${tabId}/devtools`),
  deleteDownload: (name: string) =>
    request<{ ok: boolean }>(`/api/downloads/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  /** The installed extensions, as anyone signed in may see them. */
  installedExtensions: () =>
    request<{ extensions: { id: string; name: string; version: string; hasPopup: boolean; hasOptions: boolean }[] }>(
      '/api/extensions',
    ),
  openExtension: (id: string, page: 'popup' | 'options') =>
    request<{ ok: boolean }>(
      `/api/extensions/${encodeURIComponent(id)}/open${page === 'options' ? '?page=options' : ''}`,
      { method: 'POST' },
    ),
  /** Install from the Chrome Web Store, by store URL or bare extension id. */
  installFromStore: (id: string) =>
    request<{ extension: { id: string; name: string; version: string }; restartRequiredToApply: boolean }>(
      '/api/admin/extensions/store',
      { method: 'POST', body: JSON.stringify({ id }) },
    ),
  extensions: () => request<{ extensions: Extension[]; restartNeeded: boolean }>('/api/admin/extensions'),
  installExtension: async (file: File) => {
    const res = await fetch(`/api/admin/extensions/${encodeURIComponent(file.name)}`, {
      method: 'POST',
      credentials: 'same-origin',
      body: file,
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string; detail?: string };
    if (!res.ok) throw new ApiError(res.status, body.detail || body.error || 'install_failed');
    return body;
  },
  removeExtension: (id: string) =>
    request<{ ok: boolean }>(`/api/admin/extensions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  grant: (tabId: string, userId: string, permission: string) =>
    request<{ ok: boolean }>(`/api/tabs/${tabId}/grants/${userId}`, {
      method: 'PUT',
      body: JSON.stringify({ permission }),
    }),
  revoke: (tabId: string, userId: string) =>
    request<{ ok: boolean }>(`/api/tabs/${tabId}/grants/${userId}`, { method: 'DELETE' }),
};
