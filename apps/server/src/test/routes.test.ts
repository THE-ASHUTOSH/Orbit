/**
 * Who may reach what, over HTTP. No Chromium: these are decisions the server
 * makes before the browser is involved.
 *
 * The first test walks the route table instead of listing addresses by hand, so
 * a route added without protection fails here rather than being found by someone.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataDir = mkdtempSync(path.join(tmpdir(), 'orbit-routes-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  DATA_DIR: dataDir,
  SESSION_SECRET: 'routes-test-secret',
  // Lets one test client pretend to be several addresses.
  TRUST_PROXY: 'true',
  // As docker-compose.yml says it; the server itself listens on another one.
  ORBIT_PUBLISHED_PORT: '4040',
});

const { openInMemoryForTests, audit, createUser, createSession, recentAudit } = await import('../db.js');
const { buildApp } = await import('../api/routes.js');
const { mountPages } = await import('../api/pages.js');
const { Runtime } = await import('../runtime.js');
const { Hub } = await import('../ws/hub.js');
const { serializeCookie } = await import('../auth/session.js');

let server: http.Server;
let base = '';
let app: ReturnType<typeof buildApp>;
let hub: InstanceType<typeof Hub>;
let admin: ReturnType<typeof createUser>;
let user: ReturnType<typeof createUser>;
const cookieFor = (userId: string, ip = '10.0.0.1') =>
  serializeCookie(createSession(userId, 'test agent', ip).id).split(';')[0]!;

const call = (method: string, url: string, opts: { cookie?: string; body?: unknown; ip?: string } = {}) =>
  fetch(base + url, {
    method,
    redirect: 'manual',
    headers: {
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(opts.ip ? { 'X-Forwarded-For': opts.ip } : {}),
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });

before(async () => {
  openInMemoryForTests();
  admin = createUser('boss', 'boss-password', 'admin');
  user = createUser('una', 'una-password', 'user');
  writeFileSync(path.join(dataDir, 'index.html'), '<title>Orbit</title>');
  const rt = new Runtime();
  hub = new Hub(rt);
  app = buildApp(rt, () => hub);
  mountPages(app, dataDir);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await hub.shutdown('test over');
  server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

interface Layer {
  route?: { path: string | RegExp; methods: Record<string, boolean> };
}
const allRoutes = () =>
  ((app as unknown as { _router: { stack: Layer[] } })._router.stack as Layer[])
    .filter((l) => l.route)
    .flatMap((l) =>
      Object.keys(l.route!.methods).map((m) => ({
        method: m.toUpperCase(),
        // The one pattern route in the API is DevTools' own files.
        url: l.route!.path instanceof RegExp ? '/devtools/inspector.html' : l.route!.path.replace(/:\w+/g, 'tab_x'),
        pattern: l.route!.path,
      })),
    );

const PUBLIC = new Set(['POST /api/auth/login', 'GET /api/health', 'GET /selftest']);
const PAGES = new Set(['GET /login', 'GET /browser', 'GET /admin', 'GET /index.html', 'GET *']);

test('every route refuses someone who is not signed in', async () => {
  const routes = allRoutes().filter((r) => !PAGES.has(`${r.method} ${String(r.pattern)}`));
  assert.ok(routes.length > 30, `the walk found the routes (${routes.length})`);
  for (const r of routes) {
    if (PUBLIC.has(`${r.method} ${r.url}`)) continue;
    const res = await call(r.method, r.url);
    assert.equal(res.status, 401, `${r.method} ${r.url} answered ${res.status} without a session`);
  }
});

test('every admin route refuses an ordinary user', async () => {
  const cookie = cookieFor(user.id);
  const routes = allRoutes().filter((r) => r.url.startsWith('/api/admin/'));
  assert.ok(routes.length >= 12);
  for (const r of routes) assert.equal((await call(r.method, r.url, { cookie })).status, 403, `${r.method} ${r.url}`);
});

test('page addresses send each person where they are allowed to be', async () => {
  const go = async (url: string, cookie?: string) => {
    const res = await call('GET', url, { cookie });
    return res.status === 302 ? res.headers.get('location') : res.status;
  };
  assert.equal(await go('/'), '/login');
  assert.equal(await go('/browser'), '/login');
  assert.equal(await go('/index.html'), '/', 'the page has no address of its own');
  assert.equal(await go('/admin'), '/login?next=/admin');
  assert.equal(await go('/admin/people'), '/login', 'an unknown address is not a way in');
  assert.equal(await go('/login'), 200);

  const asUser = cookieFor(user.id);
  assert.equal(await go('/', asUser), '/browser');
  assert.equal(await go('/login', asUser), '/browser');
  assert.equal(await go('/browser', asUser), 200);
  assert.equal(await go('/admin', asUser), '/browser');

  const asAdmin = cookieFor(admin.id);
  assert.equal(await go('/admin', asAdmin), 200);
  assert.equal(await go('/login?next=/admin', asAdmin), '/admin');
  assert.equal(await go('/login?next=//evil.example', asAdmin), '/browser', 'next only ever names our own page');
});

test('the public health check says only whether the browser is up', async () => {
  const body = (await (await call('GET', '/api/health')).json()) as object;
  assert.deepEqual(Object.keys(body), ['status']);
});

test('the self-test page is for this machine or someone signed in', async () => {
  assert.equal((await call('GET', '/selftest')).status, 200, 'the shared browser itself has no cookie');
  assert.equal((await call('GET', '/selftest', { ip: '192.168.1.50' })).status, 401);
  assert.equal((await call('GET', '/selftest', { ip: '192.168.1.50', cookie: cookieFor(user.id) })).status, 200);
});

test('the last admin cannot be demoted or paused', async () => {
  const cookie = cookieFor(admin.id);
  const patch = (id: string, body: object) => call('PATCH', `/api/admin/users/${id}`, { cookie, body });
  for (const body of [{ role: 'user' }, { disabled: true }]) {
    const res = await patch(admin.id, body);
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { error: string }).error, 'last_admin');
  }
  // A paused admin cannot sign in, so they do not count as somebody in charge.
  const second = createUser('second', 'second-password', 'admin');
  assert.equal((await patch(second.id, { disabled: true })).status, 200);
  assert.equal((await patch(admin.id, { role: 'user' })).status, 409);
  assert.equal((await patch(second.id, { disabled: false })).status, 200);
  assert.equal((await patch(second.id, { role: 'user' })).status, 200, 'with two, either can go');
  assert.equal((await patch('user_nobody', { role: 'user' })).status, 404);
});

test('a paused account is signed out and stays out until it is resumed', async () => {
  const pat = createUser('pat', 'pat-password', 'user');
  const theirs = cookieFor(pat.id);
  const cookie = cookieFor(admin.id);
  const signIn = () =>
    call('POST', '/api/auth/login', { ip: '10.0.0.7', body: { username: 'pat', password: 'pat-password' } });

  await call('PATCH', `/api/admin/users/${pat.id}`, { cookie, body: { disabled: true } });
  assert.equal((await call('GET', '/api/auth/me', { cookie: theirs })).status, 401);
  assert.equal((await signIn()).status, 401);
  await call('PATCH', `/api/admin/users/${pat.id}`, { cookie, body: { disabled: false } });
  assert.equal((await call('GET', '/api/auth/me', { cookie: theirs })).status, 401, 'the old session is gone for good');
  assert.equal((await signIn()).status, 200);
});

test('changing a password asks for the current one', async () => {
  const kim = createUser('kim', 'kim-password', 'user');
  const cookie = cookieFor(kim.id);
  const change = (body: object) => call('POST', '/api/auth/password', { cookie, body, ip: '10.0.0.8' });
  assert.equal((await change({ password: 'a-new-password' })).status, 400);
  assert.equal((await change({ current: 'wrong', password: 'a-new-password' })).status, 403);
  assert.equal((await change({ current: 'kim-password', password: 'short' })).status, 400);
  assert.equal((await change({ current: 'kim-password', password: 'a-new-password' })).status, 200);
});

test('people see and end their own sessions, admins anyone’s', async () => {
  const lee = createUser('lee', 'lee-password', 'user');
  const [here, there] = [cookieFor(lee.id, '10.1.1.1'), cookieFor(lee.id, '10.1.1.2')];
  type Row = { id: string; userId: string; ip: string; current: boolean };
  const list = async (url: string, cookie: string) =>
    ((await (await call('GET', url, { cookie })).json()) as { sessions: Row[] }).sessions;

  const mine = await list('/api/auth/sessions', here);
  assert.equal(mine.length, 2);
  assert.ok(mine.every((s) => s.userId === lee.id));
  assert.deepEqual(mine.filter((s) => s.current).map((s) => s.ip), ['10.1.1.1']);
  assert.ok(mine.every((s) => !decodeURIComponent(here + there).includes(s.id)), 'the real session id never leaves');

  const other = mine.find((s) => !s.current)!;
  const stranger = cookieFor(user.id);
  assert.equal((await call('DELETE', `/api/auth/sessions/${other.id}`, { cookie: stranger })).status, 404);
  assert.equal((await call('GET', '/api/auth/me', { cookie: there })).status, 200);
  assert.equal((await call('DELETE', `/api/auth/sessions/${other.id}`, { cookie: here })).status, 200);
  assert.equal((await call('GET', '/api/auth/me', { cookie: there })).status, 401);

  const cookie = cookieFor(admin.id);
  const left = (await list('/api/admin/sessions', cookie)).find((s) => s.userId === lee.id)!;
  assert.equal((await call('DELETE', `/api/admin/sessions/${left.id}`, { cookie })).status, 200);
  assert.equal((await call('GET', '/api/auth/me', { cookie: here })).status, 401);
});

test('guessing one account from many addresses is slowed, without locking its owner out', async () => {
  const mo = createUser('mo', 'mo-password', 'user');
  const signIn = (ip: string, password: string) =>
    call('POST', '/api/auth/login', { ip, body: { username: 'Mo', password } });
  // Signed in from there once, and signed out again since.
  const once = await signIn('10.2.2.2', 'mo-password');
  await call('POST', '/api/auth/logout', { cookie: once.headers.get('set-cookie')!.split(';')[0]! });
  for (let i = 0; i < 10; i++) assert.equal((await signIn(`10.9.0.${i}`, 'guess')).status, 401);
  assert.equal((await signIn('10.9.1.1', 'mo-password')).status, 429, 'a new address has to wait');
  assert.equal((await signIn('10.2.2.2', 'mo-password')).status, 200, 'an address they have used does not');
  assert.equal(
    (await call('POST', '/api/auth/login', { ip: '10.9.1.1', body: { username: 'una', password: 'una-password' } })).status,
    200,
    'other accounts are not affected',
  );
});

test('settings: an admin can change them, and the log says which, not to what', async () => {
  const cookie = cookieFor(admin.id);
  const bad = await call('PUT', '/api/admin/settings', { cookie, body: { MAX_TABS: '0' } });
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /1 to/);
  assert.equal((await call('PUT', '/api/admin/settings', { cookie, body: { MAX_TABS: 5 } })).status, 400);
  const ok = await call('PUT', '/api/admin/settings', { cookie, body: { HOME_URL: 'https://example.com/diary' } });
  assert.equal(ok.status, 200);
  const { settings, canRestart } = (await ok.json()) as { settings: { key: string; value: string }[]; canRestart: boolean };
  assert.equal(settings.find((s) => s.key === 'HOME_URL')!.value, 'https://example.com/diary');
  const logged = recentAudit().find((e) => e.action === 'admin.settings.change')!;
  assert.match(logged.detail!, /HOME_URL/);
  assert.doesNotMatch(logged.detail!, /example/);
  // Nothing starts this process again, so it must not stop itself.
  assert.equal(canRestart, false);
  assert.equal((await call('POST', '/api/admin/restart', { cookie })).status, 409);
});

test('addresses: the network one comes from the starter, and a new port waits for it', async () => {
  const cookie = cookieFor(admin.id);
  const get = async () => {
    const body = (await (await call('GET', '/api/admin/settings', { cookie })).json()) as { addresses: Record<string, unknown> };
    return body.addresses;
  };
  const move = (port: unknown) => call('PUT', '/api/admin/port', { cookie, body: { port } });
  assert.deepEqual(await get(), { port: 4040, nextPort: 4040, lan: null, canChangePort: true });
  writeFileSync(path.join(dataDir, 'lan-address'), '192.168.1.42\n');
  for (const bad of [80, 70000, 5050.5, 'abc', null, 6000]) {
    const res = await move(bad);
    assert.equal(res.status, 400, String(bad));
    assert.match(((await res.json()) as { error: string }).error, /\s/);
  }
  assert.equal((await move(5050)).status, 200);
  assert.equal(readFileSync(path.join(dataDir, 'next-port'), 'utf8'), '5050\n');
  assert.deepEqual(await get(), { port: 4040, nextPort: 5050, lan: '192.168.1.42', canChangePort: true });
  assert.equal((await move(4040)).status, 200);
  assert.equal((await get()).nextPort, 4040, 'choosing the current one takes it back');
});

test('the log says that a page was bookmarked, not which', async () => {
  const res = await call('POST', '/api/bookmarks', { cookie: cookieFor(user.id), body: { url: 'https://example.com/diary', title: 'Diary' } });
  assert.ok(res.ok);
  const added = recentAudit().find((e) => e.action === 'bookmark.add')!;
  assert.equal(added.user_id, user.id);
  assert.doesNotMatch(added.detail ?? '', /example/);
});

test('a very long address leaves a log entry that can still be read', () => {
  audit('tab.create', { userId: user.id, detail: { url: `https://example.com/${'x'.repeat(5000)}`, private: false } });
  const { detail } = recentAudit(1, 'tabs')[0]!;
  assert.ok(detail!.length < 2000);
  assert.equal((JSON.parse(detail!) as { private: boolean }).private, false);
});

test('failed sign-ins record the address, and the log can be filtered', async () => {
  await call('POST', '/api/auth/login', { ip: '10.3.3.3', body: { username: 'una', password: 'nope' } });
  const failed = recentAudit().find((e) => e.action === 'auth.login.failed')!;
  assert.equal(JSON.parse(failed.detail!).ip, '10.3.3.3');

  const cookie = cookieFor(admin.id);
  const events = async (query: string) =>
    ((await (await call('GET', `/api/admin/audit${query}`, { cookie })).json()) as { events: { action: string; at: number }[] })
      .events;
  const signIns = await events('?kind=signins');
  assert.ok(signIns.length > 0 && signIns.every((e) => /^auth\./.test(e.action)));
  assert.ok((await events('?kind=admin')).every((e) => e.action.startsWith('admin.')));
  assert.ok((await events('')).every((e) => e.action !== 'server.start'));
  assert.equal((await events('?limit=3')).length, 3);

  const activity = (await (await call('GET', '/api/admin/activity', { cookie })).json()) as {
    failedSignIns: { username: string; ip: string; count: number }[];
  };
  assert.deepEqual(
    activity.failedSignIns.filter((f) => f.ip === '10.3.3.3').map((f) => [f.username, f.count]),
    [['una', 1]],
  );
});
