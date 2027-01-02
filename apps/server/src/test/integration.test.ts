/**
 * Integration test against a REAL Chromium.
 *
 * Boots the actual server (real CDP, real screencast, real input arbiter) on an
 * ephemeral port, serves test pages from a local http server so nothing here
 * needs the Internet, and drives it with several WebSocket clients at once.
 *
 * The subtests are named after the acceptance criteria in the README.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WebSocket } from 'ws';
import type { ServerMessage, TabInfo } from '@orbit/protocol';

const dataDir = mkdtempSync(path.join(tmpdir(), 'orbit-itest-'));
const ADMIN_PASSWORD = 'integration-password';

// Environment must be in place before config.ts is imported.
Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: process.env.ITEST_LOG ?? 'error',
  DATA_DIR: dataDir,
  DATABASE_URL: `file:${path.join(dataDir, 'app.db')}`,
  CHROMIUM_DATA_DIR: path.join(dataDir, 'profile'),
  DOWNLOAD_DIR: path.join(dataDir, 'downloads'),
  UPLOAD_DIR: path.join(dataDir, 'uploads'),
  APP_PORT: '0',
  SERVER_HOST: '127.0.0.1',
  // 0 = OS-assigned port, so a stray Chromium or a running dev server can
  // never make this suite talk to the wrong browser.
  CDP_PORT: '0',
  CHROMIUM_HEADLESS: 'true',
  SESSION_SECRET: 'integration-test-secret',
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD,
  MDNS_ENABLED: 'false',
  MAX_FPS: '30',
  MAX_TABS: '10',
  VIEWPORT_WIDTH: '900',
  VIEWPORT_HEIGHT: '600',
  PERSIST_SESSION_COOKIES: 'true',
  DEVTOOLS_ENABLED: 'true',
});

const { startServer } = await import('../index.js');
const { createUser } = await import('../db.js');

// ---------------------------------------------------------------------------
// Local pages under test (keeps the whole suite offline)
// ---------------------------------------------------------------------------

const typed = new Map<string, string>();
const clicks = new Map<string, number>();

const PAGE = (id: string) => `<!doctype html>
<html><head><title>Test page ${id}</title></head>
<body style="margin:0;font:16px sans-serif;background:#fff">
  <input id="field" style="position:absolute;left:40px;top:40px;width:320px;height:40px;font-size:18px">
  <a id="popup" href="/page?id=popup" target="_blank"
     style="position:absolute;left:40px;top:140px;display:block;width:200px;height:30px">open popup</a>
  <button id="btn" style="position:absolute;left:40px;top:220px;width:200px;height:40px">click me</button>
  <script>
    const id = ${JSON.stringify(id)};
    const field = document.getElementById('field');
    field.addEventListener('input', () => {
      fetch('/report?id=' + id + '&v=' + encodeURIComponent(field.value));
    });
    document.getElementById('btn').addEventListener('click', () => {
      fetch('/click?id=' + id);
      // Rewrite the title the way a single-page app would, long after load.
      document.title = 'clicked ' + id;
    });
  </script>
</body></html>`;

const pageServer = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const id = url.searchParams.get('id') ?? '0';
  if (url.pathname === '/report') {
    typed.set(id, url.searchParams.get('v') ?? '');
    res.writeHead(204).end();
    return;
  }
  if (url.pathname === '/click') {
    clicks.set(id, (clicks.get(id) ?? 0) + 1);
    res.writeHead(204).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE(id));
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(
  what: string,
  fn: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

class TestClient {
  readonly messages: ServerMessage[] = [];
  framesByTab = new Map<string, number>();
  private ws!: WebSocket;
  private seq = 0;
  private openPromise!: Promise<void>;

  constructor(
    readonly name: string,
    private readonly baseUrl: string,
    private readonly cookie: string,
  ) {}

  connect(): Promise<void> {
    this.ws = new WebSocket(`${this.baseUrl.replace('http', 'ws')}/ws`, { headers: { Cookie: this.cookie } });
    this.openPromise = new Promise<void>((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
      this.ws.once('unexpected-response', (_req, res) => reject(new Error(`upgrade rejected: ${res.statusCode}`)));
    });
    this.ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        const headerLen = data.readUInt16LE(2);
        const header = JSON.parse(data.subarray(4, 4 + headerLen).toString()) as { tabId: string };
        this.framesByTab.set(header.tabId, (this.framesByTab.get(header.tabId) ?? 0) + 1);
        return;
      }
      this.messages.push(JSON.parse(data.toString()) as ServerMessage);
    });
    return this.openPromise;
  }

  async ready(): Promise<Extract<ServerMessage, { type: 'hello' }>> {
    await this.openPromise;
    return this.waitForMessage('hello');
  }

  send(msg: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg));
  }

  sendInput(msg: Record<string, unknown>): void {
    this.send({ ...msg, eventId: `evt_${this.name}_${++this.seq}`, clientSequence: this.seq, clientSentAt: Date.now() });
  }

  /** Type a string as real key events, the way a keyboard would. */
  async type(tabId: string, text: string): Promise<void> {
    for (const ch of text) {
      const code = /[a-z]/i.test(ch) ? `Key${ch.toUpperCase()}` : ch === ' ' ? 'Space' : `Digit${ch}`;
      for (const event of ['keydown', 'keyup'] as const) {
        this.sendInput({ type: 'input.keyboard', event, tabId, key: ch, code, location: 0, repeat: false, modifiers: 0 });
      }
      await sleep(12);
    }
  }

  /** A Ctrl chord, the way the client sends one (Command is mapped to Ctrl there). */
  async chord(tabId: string, code: string, shift = false): Promise<void> {
    const key = code.replace(/^Key/, '').toLowerCase();
    const modifiers = 2 | (shift ? 8 : 0);
    for (const event of ['keydown', 'keyup'] as const) {
      this.sendInput({ type: 'input.keyboard', event, tabId, key, code, location: 0, repeat: false, modifiers });
    }
    await sleep(120);
  }

  async click(tabId: string, x: number, y: number): Promise<void> {
    this.sendInput({ type: 'input.mouse', event: 'mousemove', tabId, x, y, buttons: 0 });
    this.sendInput({ type: 'input.mouse', event: 'mousedown', tabId, x, y, button: 'left', buttons: 1, clickCount: 1 });
    this.sendInput({ type: 'input.mouse', event: 'mouseup', tabId, x, y, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(60);
  }

  async waitForMessage<T extends ServerMessage['type']>(
    type: T,
    predicate: (m: Extract<ServerMessage, { type: T }>) => boolean = () => true,
    timeoutMs = 15_000,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    return waitFor(
      `${this.name} message ${type}`,
      () => this.messages.filter((m) => m.type === type).find((m) => predicate(m as never)) as never,
      timeoutMs,
    );
  }

  seen<T extends ServerMessage['type']>(type: T): Extract<ServerMessage, { type: T }>[] {
    return this.messages.filter((m) => m.type === type) as never;
  }

  frames(tabId: string): number {
    return this.framesByTab.get(tabId) ?? 0;
  }

  close(): void {
    this.ws.close();
  }
  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }
}

/**
 * Click until the page reports it. A single synthesised click can land while
 * Chromium is still settling after a navigation or popup, and retrying is what a
 * human would do - it keeps the assertion about "clicks work" instead of about
 * "clicks work on the first try within 400ms".
 */
async function clickUntil(
  client: TestClient,
  tabId: string,
  x: number,
  y: number,
  seen: () => unknown,
  attempts = 8,
): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    await client.click(tabId, x, y);
    for (let j = 0; j < 8; j++) {
      if (seen()) return;
      await sleep(50);
    }
  }
  throw new Error('the page never reported the click');
}

async function login(baseUrl: string, username: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `login for ${username} should succeed`);
  const cookie = (res.headers.getSetCookie?.()[0] ?? res.headers.get('set-cookie'))!;
  return cookie.split(';')[0]!;
}

// ---------------------------------------------------------------------------

test('orbit: end to end', async (t) => {
  const pagePort = await new Promise<number>((resolve) => {
    pageServer.listen(0, '127.0.0.1', () => resolve((pageServer.address() as { port: number }).port));
  });
  const pageUrl = (id: string) => `http://127.0.0.1:${pagePort}/page?id=${id}`;

  const server = await startServer();
  const base = server.url;

  t.after(async () => {
    await server.shutdown('test complete');
    pageServer.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Windows lets go of files late
  });

  await waitFor('chromium running', () => server.rt.browser.isReady, 45_000);

  // --- authentication ------------------------------------------------------

  await t.test('rejects bad credentials and unauthenticated sockets', async () => {
    const bad = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong' }),
    });
    assert.equal(bad.status, 401);

    const anon = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    const failure = await new Promise<string>((resolve) => {
      anon.once('unexpected-response', (_r, res) => resolve(`status:${res.statusCode}`));
      anon.once('error', (err) => resolve(err.message));
      anon.once('open', () => resolve('opened'));
    });
    assert.match(failure, /401|Unauthorized/, 'an unauthenticated upgrade must be refused');
    anon.close();
  });

  const adminCookie = await login(base, 'admin', ADMIN_PASSWORD);
  createUser('bob', 'bob-password', 'user');
  createUser('carol', 'carol-password', 'user');
  createUser('vera', 'vera-password', 'viewer');
  const bobCookie = await login(base, 'bob', 'bob-password');
  const carolCookie = await login(base, 'carol', 'carol-password');
  const veraCookie = await login(base, 'vera', 'vera-password');

  // --- Tests 2-4: multiple clients, multiple tabs ---------------------------

  const alice = new TestClient('alice', base, adminCookie);
  const bob = new TestClient('bob', base, bobCookie);
  await Promise.all([alice.connect(), bob.connect()]);
  const aliceHello = await alice.ready();
  await bob.ready();

  assert.equal(aliceHello.state.status, 'running');
  assert.ok(aliceHello.state.tabs.length >= 1, 'a fresh browser starts with a tab');

  let tab1: TabInfo;
  let tab2: TabInfo;

  await t.test('Test 4: two tabs are created with distinct stable ids', async () => {
    alice.send({ type: 'tab.create', url: pageUrl('one'), label: 'tab-one' });
    const created1 = await alice.waitForMessage('tab.created', (m) => m.tab.label === 'tab-one');
    // Opened by bob, so the suite has a tab owned by someone who is not an admin.
    bob.send({ type: 'tab.create', url: pageUrl('two'), label: 'tab-two' });
    const created2 = await alice.waitForMessage('tab.created', (m) => m.tab.label === 'tab-two');

    tab1 = created1.tab;
    tab2 = created2.tab;
    assert.notEqual(tab1.tabId, tab2.tabId);
    assert.match(tab1.tabId, /^tab_[0-9A-Z]{22}$/, 'ids are prefixed ULIDs, not indexes');
    assert.equal(tab2.ownerId, await bobUserId(base, adminCookie), 'a tab belongs to whoever opened it');
    // Both clients learn about both tabs.
    await bob.waitForMessage('tab.created', (m) => m.tab.tabId === tab2.tabId);
  });

  // --- Test 5: one user per tab, both streaming ----------------------------

  await t.test('Test 5: two users subscribe to different tabs and both get frames', async () => {
    alice.send({ type: 'tab.subscribe', tabId: tab1.tabId, width: 900, height: 600 });
    bob.send({ type: 'tab.subscribe', tabId: tab2.tabId, width: 900, height: 600 });

    await alice.waitForMessage('stream.started', (m) => m.tabId === tab1.tabId);
    await bob.waitForMessage('stream.started', (m) => m.tabId === tab2.tabId);

    // Screencast is repaint-driven, so a loaded static page yields a frame on
    // start; continuous frames are asserted below once the page changes.
    await waitFor('alice frames', () => alice.frames(tab1.tabId) >= 1, 20_000);
    await waitFor('bob frames', () => bob.frames(tab2.tabId) >= 1, 20_000);

    // Clicking the page's button repaints it (and reports back), which proves
    // both that real mouse input arrives and that frames keep flowing.
    const aliceBefore = alice.frames(tab1.tabId);
    clicks.clear();
    await clickUntil(alice, tab1.tabId, 140, 240, () => clicks.get('one'));
    await waitFor('frames keep coming while the page changes', () => alice.frames(tab1.tabId) > aliceBefore, 15_000);

    // Streams are per tab: a subscriber to tab 1 must not receive tab 2 pixels.
    assert.equal(alice.frames(tab2.tabId), 0, 'no cross-tab frame delivery');
    assert.equal(bob.frames(tab1.tabId), 0);
  });

  // --- Tests 6 & 7: simultaneous work on different tabs --------------------

  await t.test('Tests 6+7: both users navigate and type simultaneously without crossing tabs', async () => {
    typed.clear();
    await Promise.all([alice.click(tab1.tabId, 120, 60), bob.click(tab2.tabId, 120, 60)]);
    await Promise.all([alice.type(tab1.tabId, 'alice'), bob.type(tab2.tabId, 'bob')]);

    const one = await waitFor('page one text', () => typed.get('one'));
    const two = await waitFor('page two text', () => typed.get('two'));
    assert.equal(one, 'alice', 'keystrokes landed in the real page in tab 1');
    assert.equal(two, 'bob', 'and independently in tab 2');

    // Simultaneous navigation, each tab going somewhere different.
    alice.send({ type: 'tab.navigate', tabId: tab1.tabId, url: pageUrl('one-b') });
    bob.send({ type: 'tab.navigate', tabId: tab2.tabId, url: pageUrl('two-b') });
    const nav1 = await alice.waitForMessage('tab.navigation', (m) => m.tabId === tab1.tabId && m.url.includes('one-b'));
    const nav2 = await bob.waitForMessage('tab.navigation', (m) => m.tabId === tab2.tabId && m.url.includes('two-b'));
    assert.ok(nav1.url.includes('id=one-b'));
    assert.ok(nav2.url.includes('id=two-b'));
    await waitFor('titles settle', () =>
      alice.seen('tab.navigation').some((m) => m.tabId === tab1.tabId && m.title.includes('one-b')),
    );
  });

  // --- Test 8: two users on the SAME tab ----------------------------------

  const carol = new TestClient('carol', base, carolCookie);

  await t.test('a tab belongs to whoever opened it; anyone else has to ask', async () => {
    await carol.connect();
    await carol.ready();
    carol.send({ type: 'tab.subscribe', tabId: tab2.tabId, width: 900, height: 600 });
    await carol.waitForMessage('stream.started', (m) => m.tabId === tab2.tabId);

    // tab2 is bob's. Carol can watch it...
    const asView = await carol.waitForMessage('tab.permissions', (m) => m.tabId === tab2.tabId);
    assert.equal(asView.permission, 'view', "someone else's tab is view-only");

    // ...but not type in it.
    typed.clear();
    await carol.type(tab2.tabId, 'nope');
    await carol.waitForMessage('error', (m) => m.code === 'forbidden');
    await sleep(300);
    assert.equal(typed.get('two-b'), undefined, 'view-only means view-only');

    // So she asks, and the owner - a plain user, not an admin - is the one asked.
    carol.send({ type: 'tab.access.request', tabId: tab2.tabId });
    const asked = await bob.waitForMessage('tab.access.requested', (m) => m.tabId === tab2.tabId);
    assert.equal(asked.userId, await carolUserId(base, adminCookie));
    assert.ok(asked.displayName.length > 0, 'the owner is told who is asking');

    // Refusing leaves things exactly as they were.
    bob.send({ type: 'tab.access.respond', tabId: tab2.tabId, userId: asked.userId, grant: false });
    const refused = await carol.waitForMessage('tab.access.decided', (m) => m.tabId === tab2.tabId);
    assert.equal(refused.granted, false);
    typed.clear();
    await carol.type(tab2.tabId, 'still-nope');
    await carol.waitForMessage('error', (m) => m.code === 'forbidden');
    assert.equal(typed.get('two-b'), undefined);

    // Granting takes effect immediately - no reconnect, no re-subscribe.
    carol.send({ type: 'tab.access.request', tabId: tab2.tabId });
    const again = await bob.waitForMessage('tab.access.requested', (m) => m.tabId === tab2.tabId && m.at > asked.at);
    bob.send({ type: 'tab.access.respond', tabId: tab2.tabId, userId: again.userId, grant: true });
    const granted = await carol.waitForMessage('tab.access.decided', (m) => m.tabId === tab2.tabId && m.granted);
    assert.ok(granted.granted);
    const nowControl = await carol.waitForMessage(
      'tab.permissions',
      (m) => m.tabId === tab2.tabId && m.permission === 'control',
    );
    assert.equal(nowControl.permission, 'control');

    typed.clear();
    await carol.click(tab2.tabId, 120, 60); // focus the field first, as a person would
    await carol.type(tab2.tabId, 'hello');
    const text = await waitFor('carol can type once granted', () => typed.get('two-b'));
    assert.match(text, /hello$/, `granted control really reaches the page: ${text}`);

    // Control is not ownership: she can drive the tab, not dispose of it.
    carol.send({ type: 'tab.close', tabId: tab2.tabId });
    await carol.waitForMessage('error', (m) => m.code === 'forbidden');
    assert.ok(
      (await stateOf(base, adminCookie)).tabs.some((t) => t.tabId === tab2.tabId),
      "someone else's tab cannot be closed out from under them",
    );

    carol.send({ type: 'tab.unsubscribe', tabId: tab2.tabId });
  });

  await t.test('a tab nobody owns is closable by an ordinary user', async () => {
    /**
     * The reported edge case: an extension or a redirect opens a tab that nobody
     * asked for, so it has no owner - and "only the owner may close it" then
     * locked it to role admins. The browser's own first tab is exactly such a
     * tab, so it is what this uses.
     */
    const unowned = (await stateOf(base, adminCookie)).tabs.find((t) => t.ownerId === null);
    assert.ok(unowned, 'the browser starts with a tab nobody claimed');

    carol.send({ type: 'tab.close', tabId: unowned.tabId });
    await waitFor(
      'the unowned tab closes',
      async () => !(await stateOf(base, adminCookie)).tabs.some((t) => t.tabId === unowned.tabId),
      10_000,
    );
    // And it really was carol's doing, not a refusal she ignored.
    assert.equal(
      carol.seen('error').filter((e) => e.tabId === unowned.tabId).length,
      0,
      'closing an unowned tab is not refused',
    );
  });

  await t.test('Test 8: two users control the same tab, server orders their input', async () => {
    // tab1 is alice's, so carol asks for it the same way - this time the owner
    // happens to be an admin.
    carol.send({ type: 'tab.access.request', tabId: tab1.tabId });
    const req = await alice.waitForMessage('tab.access.requested', (m) => m.tabId === tab1.tabId);
    alice.send({ type: 'tab.access.respond', tabId: tab1.tabId, userId: req.userId, grant: true });
    await carol.waitForMessage('tab.permissions', (m) => m.tabId === tab1.tabId && m.permission === 'control');

    carol.send({ type: 'tab.subscribe', tabId: tab1.tabId, width: 900, height: 600 });
    await carol.waitForMessage('stream.started', (m) => m.tabId === tab1.tabId);
    // Carol is the second subscriber to an already-running stream: she must get
    // an immediate keyframe rather than waiting for the page to repaint.
    await waitFor('carol keyframe', () => carol.frames(tab1.tabId) >= 1, 20_000);

    // Both users are told who is watching.
    await waitFor(
      'viewer list includes both',
      () =>
        alice
          .seen('tab.updated')
          .some((m) => m.tab.tabId === tab1.tabId && m.tab.viewers.length >= 2),
    );

    typed.clear();
    await alice.click(tab1.tabId, 120, 60);
    // Interleave keystrokes from two users into one tab.
    await Promise.all([alice.type(tab1.tabId, 'abc'), carol.type(tab1.tabId, 'xyz')]);

    const text = await waitFor('interleaved text', () => {
      const v = typed.get('one-b');
      return v && v.length >= 6 ? v : null;
    });
    assert.equal(text.length, 6, `both users' keystrokes reached the page: ${text}`);
    assert.deepEqual([...text].sort().join(''), 'abcxyz', 'no keystrokes were lost or duplicated');

    // Cursor presence is shared with the other viewer of the same tab.
    alice.send({ type: 'cursor', tabId: tab1.tabId, x: 300, y: 200, active: true });
    const cursors = await carol.waitForMessage('cursors', (m) => m.tabId === tab1.tabId && m.cursors.length > 0);
    assert.ok(cursors.cursors.some((c) => c.displayName === 'admin'));
  });

  await t.test('Ctrl+A, Ctrl+C and Ctrl+V really select, copy and paste in the page', async () => {
    /**
     * The regression this pins: Chromium resolves these accelerators in the
     * browser process from real OS input, so an injected key event needs the
     * CDP `commands` field. Without it - measured - Ctrl+C did nothing at all,
     * which is exactly how a user experiences "copy does not work".
     */
    typed.clear();
    await alice.click(tab1.tabId, 120, 60);
    await alice.type(tab1.tabId, 'copy me');
    await waitFor('typed text', () => typed.get('one-b'));

    await alice.chord(tab1.tabId, 'KeyA'); // select all
    await alice.chord(tab1.tabId, 'KeyC'); // copy

    // The page's own copy event fired, and the text came back to the client -
    // which is what puts it on the user's clipboard.
    const copied = await alice.waitForMessage('clipboard.data', (m) => m.tabId === tab1.tabId);
    assert.match(copied.text, /copy me$/, `the selection was copied: ${JSON.stringify(copied.text)}`);

    // And paste puts it back: select all, then paste over the selection.
    await alice.chord(tab1.tabId, 'KeyA');
    await alice.chord(tab1.tabId, 'KeyV');
    const pasted = await waitFor('pasted text', () => {
      const v = typed.get('one-b');
      return v && v.includes('copy me') ? v : null;
    });
    assert.ok(pasted.includes('copy me'), `paste restored the text: ${pasted}`);

    // Ctrl+X, which also leaves the field empty for the tests that follow -
    // they click into it and assume the caret lands at the end.
    await alice.chord(tab1.tabId, 'KeyA');
    await alice.chord(tab1.tabId, 'KeyX');
    const emptied = await waitFor('field emptied by cut', () => (typed.get('one-b') === '' ? 'empty' : null));
    assert.equal(emptied, 'empty', 'cut removed the selection');
  });

  await t.test('a right-click probe reports what is under the pointer, and paste reaches the page', async () => {
    // The context menu is built from this: Chromium's own menu is a native
    // popup and can never appear in a screencast.
    alice.send({ type: 'context.probe', tabId: tab1.tabId, x: 100, y: 150 });
    const onLink = await alice.waitForMessage('context.info', (m) => m.tabId === tab1.tabId);
    assert.match(onLink.link ?? '', /id=popup/, 'the anchor under the pointer was found');

    alice.send({ type: 'context.probe', tabId: tab1.tabId, x: 700, y: 500 });
    const onNothing = await alice.waitForMessage('context.info', (m) => m.tabId === tab1.tabId && m.link === null);
    assert.equal(onNothing.image, null, 'empty space reports no link and no image');

    // Paste: the client reads its own clipboard and sends the text, which is
    // inserted into the focused field of the real page.
    // On tab 2, so the caret this leaves behind cannot affect the later tests
    // that assert on tab 1's field.
    typed.clear();
    await bob.click(tab2.tabId, 120, 60);
    bob.send({ type: 'clipboard.write', tabId: tab2.tabId, text: 'pasted-from-a-viewer' });
    const value = await waitFor('pasted text', () => typed.get('two-b')?.includes('pasted') && typed.get('two-b'));
    assert.ok(value.includes('pasted-from-a-viewer'), `pasted text arrived intact: ${value}`);
  });

  // --- authorization -------------------------------------------------------

  await t.test('a viewer can watch but its input is refused server-side', async () => {
    const vera = new TestClient('vera', base, veraCookie);
    await vera.connect();
    await vera.ready();
    vera.send({ type: 'tab.subscribe', tabId: tab1.tabId, width: 900, height: 600 });
    const started = await vera.waitForMessage('stream.started', (m) => m.tabId === tab1.tabId);
    assert.ok(started.width > 0, 'viewers do get pixels');
    const perm = await vera.waitForMessage('tab.permissions', (m) => m.tabId === tab1.tabId);
    assert.equal(perm.permission, 'view');

    typed.clear();
    await vera.type(tab1.tabId, 'nope');
    const denial = await vera.waitForMessage('error', (m) => m.code === 'forbidden');
    assert.equal(denial.code, 'forbidden');
    await sleep(300);
    assert.equal(typed.get('one-b'), undefined, 'nothing a viewer typed reached the page');

    vera.send({ type: 'tab.create' });
    await vera.waitForMessage('error', (m) => m.code === 'forbidden');
    vera.close();
  });

  await t.test('per-tab grants are enforced (control downgraded to view)', async () => {
    const res = await fetch(`${base}/api/tabs/${tab2.tabId}/grants/${(await bobUserId(base, adminCookie))}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ permission: 'view' }),
    });
    assert.equal(res.status, 200);

    typed.clear();
    await bob.type(tab2.tabId, 'blocked');
    await bob.waitForMessage('error', (m) => m.code === 'forbidden');
    await sleep(300);
    assert.equal(typed.get('two-b'), undefined, 'a view-only grant blocks input');

    await fetch(`${base}/api/tabs/${tab2.tabId}/grants/${await bobUserId(base, adminCookie)}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
  });

  // --- popups --------------------------------------------------------------

  await t.test('Chromium opening a new target becomes an application tab', async () => {
    const before = alice.seen('tab.created').length;
    await alice.click(tab1.tabId, 100, 152); // the target=_blank link
    const created = await waitFor(
      'popup adopted',
      () => alice.seen('tab.created').slice(before).find((m) => m.tab.url.includes('id=popup')),
      20_000,
    );
    assert.match(created.tab.tabId, /^tab_/);
    // A popup belongs to whoever clicked the link that opened it.
    assert.equal(created.openedBy, await userIdOf(base, adminCookie, 'admin'));
    assert.equal(created.tab.ownerId, created.openedBy, 'attribution and ownership are the same thing');
    // Everyone sees it, not just the user who clicked.
    await bob.waitForMessage('tab.created', (m) => m.tab.tabId === created.tab.tabId);
  });

  await t.test('a title rewritten by the page is reported (SPA titles)', async () => {
    // Chromium only announces titles on navigation, so this exercises the
    // injected observer - the path that silently reported an empty title until
    // it was fixed to re-report after the document is parsed.
    const seen = () =>
      alice.seen('tab.navigation').some((m) => m.tabId === tab1.tabId && m.title === 'clicked one-b');
    await clickUntil(alice, tab1.tabId, 140, 240, seen);
    assert.ok(seen(), 'the tab title followed document.title');
    const live = server.rt.tabs.get(tab1.tabId);
    assert.equal(live?.title, 'clicked one-b', 'and the authoritative state agrees');
  });

  // --- shared browser state -----------------------------------------------

  await t.test('cookies set in one tab are visible to the whole browser', async () => {
    const cookieName = `cbtest${Date.now()}`;
    await server.rt.browser.cdp.send(
      'Runtime.evaluate',
      { expression: `document.cookie = '${cookieName}=1; path=/'`, awaitPromise: false },
      server.rt.tabs.require(tab1.tabId).sessionId,
    );
    const summary = await server.rt.cookies.summarize();
    assert.ok(summary.some((d) => d.domain.includes('127.0.0.1')), 'the shared profile holds the cookie');
    // Values are never exposed, only counts.
    assert.equal(Object.keys(summary[0] ?? {}).includes('value'), false);
  });

  // --- Tests 9-10: disconnect and reconnect --------------------------------

  await t.test('Test 9: one user leaving does not disturb the browser or the others', async () => {
    const carolFramesBefore = carol.frames(tab1.tabId);
    alice.close();
    await sleep(600);

    assert.equal(server.rt.browser.status, 'running', 'the browser survives a client leaving');
    // Clicking repaints the page, proving carol's stream is still live.
    clicks.clear();
    await clickUntil(carol, tab1.tabId, 140, 240, () => clicks.get('one-b'));
    await waitFor('carol still streaming', () => carol.frames(tab1.tabId) > carolFramesBefore, 15_000);

    typed.clear();
    await carol.click(tab1.tabId, 120, 60);
    await carol.type(tab1.tabId, 'still-here');
    // The field already holds text from the same-tab test above, so assert the
    // suffix: what matters is that carol's keystrokes still arrive.
    const text = await waitFor('carol can still type', () => typed.get('one-b'));
    assert.ok(text.endsWith('still-here'), `expected carol's keystrokes at the end, got "${text}"`);

    const presence = await carol.waitForMessage(
      'presence',
      (m) => m.users.some((u) => u.username === 'admin' && u.state === 'reconnecting'),
      20_000,
    );
    assert.ok(presence.users.length >= 1, 'a dropped user shows as reconnecting, not vanished');
  });

  await t.test('Test 10: reconnecting restores the session and the previous tab', async () => {
    const again = new TestClient('alice2', base, adminCookie);
    await again.connect();
    const hello = await again.ready();
    assert.equal(hello.self.username, 'admin', 'the same session cookie is still valid');
    assert.equal(hello.self.currentTabId, tab1.tabId, 'the server remembers which tab this user was on');
    assert.ok(hello.state.tabs.some((t) => t.tabId === tab1.tabId));

    again.send({ type: 'tab.subscribe', tabId: hello.self.currentTabId!, width: 900, height: 600 });
    await waitFor('stream resumes after reconnect', () => again.frames(tab1.tabId) >= 1, 20_000);
    again.close();
  });

  // --- backpressure / limits ----------------------------------------------

  // --- access changes take effect at once, and shared limits really hold ----

  await t.test('a malformed cookie is a 401, not a crash', async () => {
    const socket = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { Cookie: 'a=%' } });
    const status = await new Promise((resolve) => {
      socket.once('unexpected-response', (_r, res) => resolve(res.statusCode));
      socket.once('error', (err) => resolve(err.message));
      setTimeout(() => resolve('no answer'), 3000).unref();
    });
    assert.equal(status, 401);
  });

  createUser('dave', 'dave-password', 'user');
  const daveId = await userIdOf(base, adminCookie, 'dave');
  const asAdmin = (method: string, url: string, body?: unknown) =>
    fetch(`${base}${url}`, {
      method,
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const openTab = async (client: TestClient, userId: string, url: string): Promise<TabInfo> => {
    const seen = client.seen('tab.created').length;
    client.send({ type: 'tab.create', url });
    return (
      await waitFor(`${client.name}'s new tab`, () =>
        client.seen('tab.created').slice(seen).find((m) => m.openedBy === userId),
      )
    ).tab;
  };

  await t.test("the shared browser cannot reach its own debugging port", async () => {
    const dave = new TestClient('dave', base, await login(base, 'dave', 'dave-password'));
    await dave.connect();
    await dave.ready();
    const victim = server.rt.tabs.get(tab1.tabId)!;
    const tab = await openTab(dave, daveId, `${server.rt.browser.cdpHttpBase}/json/close/${victim.targetId}`);
    await sleep(1500);
    assert.ok(server.rt.tabs.get(tab1.tabId), "one user closed another user's tab through the debugging port");
    dave.send({ type: 'tab.close', tabId: tab.tabId });
    await dave.waitForMessage('tab.closed', (m) => m.tabId === tab.tabId);
    dave.close();
  });

  await t.test('changing a role applies to the session already open', async () => {
    const dave = new TestClient('dave-role', base, await login(base, 'dave', 'dave-password'));
    await dave.connect();
    await dave.ready();
    const tab = await openTab(dave, daveId, pageUrl('dave-role'));
    dave.send({ type: 'tab.subscribe', tabId: tab.tabId, width: 900, height: 600 });
    await dave.waitForMessage('tab.permissions', (m) => m.permission === 'admin');

    assert.equal((await asAdmin('PATCH', `/api/admin/users/${daveId}`, { role: 'viewer' })).status, 200);
    await dave.waitForMessage('tab.permissions', (m) => m.permission === 'view', 3000);
    await dave.type(tab.tabId, 'x');
    await dave.waitForMessage('error', (m) => m.code === 'forbidden', 3000);

    await asAdmin('PATCH', `/api/admin/users/${daveId}`, { role: 'user' });
    dave.send({ type: 'tab.close', tabId: tab.tabId });
    await dave.waitForMessage('tab.closed', (m) => m.tabId === tab.tabId);
    dave.close();
  });

  await t.test('resetting a password or signing out closes the sockets it signed in', async () => {
    const reset = new TestClient('dave-reset', base, await login(base, 'dave', 'dave-password'));
    await reset.connect();
    await reset.ready();
    await asAdmin('PATCH', `/api/admin/users/${daveId}`, { password: 'dave-password-2' });
    await waitFor('socket closed by the password reset', () => !reset.isOpen, 3000);

    const cookie = await login(base, 'dave', 'dave-password-2');
    const [laptop, phone] = [
      new TestClient('dave-laptop', base, cookie),
      new TestClient('dave-phone', base, await login(base, 'dave', 'dave-password-2')),
    ];
    await Promise.all([laptop.connect(), phone.connect()]);
    await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie } });
    await waitFor('socket closed by signing out', () => !laptop.isOpen, 3000);
    assert.ok(phone.isOpen, 'signing out on one device leaves the other alone');
    phone.close();
  });

  await t.test("a grant is announced to the person it is about, and nobody else", async () => {
    const bobId = await bobUserId(base, adminCookie);
    const dave = new TestClient('dave-grant', base, await login(base, 'dave', 'dave-password-2'));
    await dave.connect();
    await dave.ready();
    const tab = await openTab(dave, daveId, pageUrl('dave-grant'));
    const about = (c: TestClient) => c.seen('tab.permissions').filter((m) => m.tabId === tab.tabId);

    await asAdmin('PUT', `/api/tabs/${tab.tabId}/grants/${bobId}`, { permission: 'control' });
    await bob.waitForMessage('tab.permissions', (m) => m.tabId === tab.tabId && m.permission === 'control', 3000);
    await asAdmin('DELETE', `/api/tabs/${tab.tabId}/grants/${bobId}`);
    await bob.waitForMessage('tab.permissions', (m) => m.tabId === tab.tabId && m.permission === 'view', 3000);
    assert.deepEqual(about(dave), [], "the owner was told their own access had changed");

    dave.send({ type: 'tab.close', tabId: tab.tabId });
    await dave.waitForMessage('tab.closed', (m) => m.tabId === tab.tabId);
    dave.close();
  });

  await t.test('a private tab is its owner’s alone, and an admin only knows it is there', async () => {
    const [dave, boss] = [
      new TestClient('dave-private', base, await login(base, 'dave', 'dave-password-2')),
      new TestClient('boss-private', base, adminCookie),
    ];
    await Promise.all([dave.connect(), boss.connect()]);
    await Promise.all([dave.ready(), boss.ready()]);
    const secret = pageUrl('dave-secret');
    const everythingSentTo = (c: TestClient) => JSON.stringify(c.messages);
    const frames = (c: TestClient, tabId: string) => c.frames(tabId);

    // Born private: the address is never sent to anyone else, not even once.
    dave.send({ type: 'tab.create', url: secret, private: true });
    const { tab } = await dave.waitForMessage('tab.created', (m) => m.tab.private && m.openedBy === daveId);
    dave.send({ type: 'tab.subscribe', tabId: tab.tabId, width: 900, height: 600 });
    await waitFor('the owner sees it', () => frames(dave, tab.tabId) > 0);
    await dave.waitForMessage('tab.navigation', (m) => m.tabId === tab.tabId && /dave-secret/.test(m.title));

    const known = await boss.waitForMessage('tab.created', (m) => m.tab.tabId === tab.tabId);
    assert.deepEqual(
      [known.tab.private, known.tab.ownerId, known.tab.url, known.tab.title, known.tab.targetId, known.tab.viewers],
      [true, daveId, '', '', '', []],
    );
    for (const c of [bob, boss]) {
      c.send({ type: 'tab.subscribe', tabId: tab.tabId, width: 900, height: 600 });
      c.send({ type: 'tab.audio', tabId: tab.tabId, on: true });
      c.send({ type: 'context.probe', tabId: tab.tabId, x: 100, y: 150 });
      c.send({ type: 'tab.private', tabId: tab.tabId, on: false });
      await waitFor(
        `${c.name} refused each time`,
        () => c.seen('error').filter((m) => m.tabId === tab.tabId && m.code === 'forbidden').length === 4,
      );
      assert.equal(frames(c, tab.tabId), 0);
    }

    // What it opens, by a link or a Ctrl+click, and what duplicates it.
    const isDaves = (from: number) => (m: { tab: TabInfo }) =>
      m.tab.private && m.tab.ownerId === daveId && m.tab.tabId !== tab.tabId && dave.seen('tab.created').indexOf(m as never) >= from;
    for (const open of [
      () => dave.click(tab.tabId, 100, 150),
      async () => {
        for (const event of ['mousedown', 'mouseup'] as const)
          dave.sendInput({ type: 'input.mouse', event, tabId: tab.tabId, x: 100, y: 150, button: 'left', buttons: 1, clickCount: 1, modifiers: 2 });
      },
      async () => dave.send({ type: 'tab.action', tabId: tab.tabId, action: 'duplicate' }),
    ]) {
      const from = dave.seen('tab.created').length;
      await open();
      const child = await dave.waitForMessage('tab.created', isDaves(from));
      dave.send({ type: 'tab.close', tabId: child.tab.tabId });
      await dave.waitForMessage('tab.closed', (m) => m.tabId === child.tab.tabId);
    }
    await sleep(300);
    for (const c of [bob, boss]) {
      assert.doesNotMatch(everythingSentTo(c), /dave-secret/);
      assert.ok(c.seen('presence').every((m) => m.users.every((u) => u.currentTabId !== tab.tabId)));
    }
    assert.ok(!everythingSentTo(bob).includes(`"tabId":"${tab.tabId}","targetId"`), 'someone else never hears of it');

    const read = async (url: string, cookie: string) => (await fetch(base + url, { headers: { Cookie: cookie } })).text();
    assert.doesNotMatch(await read('/api/history', adminCookie), /dave-secret/);
    assert.doesNotMatch(await read('/api/admin/audit?limit=500', adminCookie), /dave-secret/);
    assert.doesNotMatch(await read('/api/state', adminCookie), /dave-secret/);
    assert.ok(!(await read('/api/state', bobCookie)).includes(tab.tabId));

    // Shown again, watched, and hidden while somebody is watching.
    dave.send({ type: 'tab.private', tabId: tab.tabId, on: false });
    await bob.waitForMessage('tab.created', (m) => m.tab.tabId === tab.tabId && m.tab.url === secret);
    bob.send({ type: 'tab.subscribe', tabId: tab.tabId, width: 900, height: 600 });
    await waitFor('bob watches', () => frames(bob, tab.tabId) > 0);
    dave.send({ type: 'tab.private', tabId: tab.tabId, on: true });
    await bob.waitForMessage('tab.closed', (m) => m.tabId === tab.tabId);
    const before = frames(bob, tab.tabId);
    await dave.type(tab.tabId, 'abc');
    await dave.click(tab.tabId, 100, 240); // changes the page
    await sleep(600);
    assert.equal(frames(bob, tab.tabId), before, 'the picture stopped');

    // Reopening somebody else's closed private tab is not a way in; closing it is the admin's right.
    boss.send({ type: 'tab.close', tabId: tab.tabId });
    await dave.waitForMessage('tab.closed', (m) => m.tabId === tab.tabId);
    bob.send({ type: 'tab.reopen' });
    const reopened = await bob.waitForMessage('tab.created', (m) => m.openedBy !== null && m.tab.ownerId !== daveId && m.tab.createdAt > tab.createdAt);
    assert.doesNotMatch(reopened.tab.url, /dave-secret/);
    bob.send({ type: 'tab.close', tabId: reopened.tab.tabId });
    await bob.waitForMessage('tab.closed', (m) => m.tabId === reopened.tab.tabId);
    dave.close();
    boss.close();
  });

  await t.test('Chromium’s own shortcuts and Ctrl+click never hand over a private tab', async () => {
    const dave = new TestClient('dave-shortcuts', base, await login(base, 'dave', 'dave-password-2'));
    await dave.connect();
    await dave.ready();
    const open = async (c: TestClient, id: string, isPrivate: boolean) => {
      c.send({ type: 'tab.create', url: pageUrl(id), private: isPrivate });
      const { tab } = await c.waitForMessage('tab.created', (m) => m.openedBy !== null && m.tab.private === isPrivate && m.tab.url.includes(id));
      c.send({ type: 'tab.subscribe', tabId: tab.tabId, width: 900, height: 600 });
      await waitFor(`${id} is showing`, () => c.frames(tab.tabId) > 0);
      return tab;
    };
    const ctrlClick = (c: TestClient, tabId: string) => {
      for (const event of ['mousedown', 'mouseup'] as const)
        c.sendInput({ type: 'input.mouse', event, tabId, x: 100, y: 150, button: 'left', buttons: 1, clickCount: 1, modifiers: 2 });
    };
    const hidden = await open(dave, 'dave-hidden', true);
    const shown = await open(bob, 'bob-shown', false);
    await sleep(500);

    // Dave is busy in his private tab at the very moment bob opens a link in a public one.
    let from = bob.messages.length;
    ctrlClick(bob, shown.tabId);
    await dave.type(hidden.tabId, 'busy');
    const opened = (await waitFor('bob gets the tab he opened', () =>
      bob.messages.slice(from).find((m) => m.type === 'tab.created' && !m.tab.private),
    )) as Extract<ServerMessage, { type: 'tab.created' }>;
    assert.equal(opened.tab.ownerId, (await bob.ready()).self.userId);
    // And the other way round: what dave opens is his, although bob was the last to type.
    from = dave.messages.length;
    ctrlClick(dave, hidden.tabId);
    await bob.type(shown.tabId, 'busy');
    const child = (await waitFor('dave gets the tab he opened', () =>
      dave.messages.slice(from).find((m) => m.type === 'tab.created'),
    )) as Extract<ServerMessage, { type: 'tab.created' }>;
    assert.deepEqual([child.tab.private, child.tab.ownerId], [true, daveId]);

    for (const tabId of [child.tab.tabId, hidden.tabId]) {
      dave.send({ type: 'tab.close', tabId });
      await dave.waitForMessage('tab.closed', (m) => m.tabId === tabId);
    }
    await sleep(300);
    from = bob.messages.length;
    await bob.chord(shown.tabId, 'KeyT', true); // Chromium's "reopen closed tab" knows no owners
    await bob.chord(shown.tabId, 'KeyH'); // the browser's history has every page in it
    await bob.chord(shown.tabId, 'KeyJ');
    await sleep(1500);
    const since = JSON.stringify(bob.messages.slice(from));
    assert.doesNotMatch(since, /dave-hidden/);
    const gone = new Set(bob.messages.flatMap((m, i) => (m.type === 'tab.closed' && i >= from ? [m.tabId] : [])));
    const lastWord = (id: string) => bob.messages.filter((m) => (m.type === 'tab.created' ? m.tab.tabId : m.type === 'tab.closed' ? m.tabId : '') === id).at(-1)?.type;
    assert.deepEqual([...gone].filter((id) => lastWord(id) !== 'tab.closed'), [], 'a closed tab is not announced afterwards');
    const now = ((await (await fetch(`${base}/api/state`, { headers: { Cookie: bobCookie } })).json()) as { state: { tabs: TabInfo[] } }).state;
    assert.deepEqual(now.tabs.filter((x) => x.url.startsWith('chrome')).map((x) => x.url), []);

    // The shortcut still reopens something: the last tab this person may have back.
    const reopened = bob.messages.slice(from).filter((m) => m.type === 'tab.created');
    assert.equal(reopened.length >= 1, true, 'Ctrl+Shift+T reopened a tab');
    for (const m of [...reopened, opened]) bob.send({ type: 'tab.close', tabId: (m as typeof opened).tab.tabId });
    bob.send({ type: 'tab.close', tabId: shown.tabId });
    await bob.waitForMessage('tab.closed', (m) => m.tabId === shown.tabId);
    dave.close();
  });

  await t.test('a window that closes is no longer shown on the tab it was on', async () => {
    const boss = new TestClient('boss-leaves', base, adminCookie);
    await boss.connect();
    const bossId = (await boss.ready()).self.userId;
    const { state } = await bob.ready();
    bob.send({ type: 'tab.create', url: pageUrl('left-behind') });
    const { tab } = await bob.waitForMessage('tab.created', (m) => m.tab.url.includes('left-behind'));
    assert.ok(state);
    boss.send({ type: 'tab.subscribe', tabId: tab.tabId, width: 900, height: 600 });
    const updates = () => bob.seen('tab.updated').filter((m) => m.tab.tabId === tab.tabId);
    await waitFor('the admin is shown there', () => updates().at(-1)?.tab.viewers.includes(bossId));
    boss.close();
    await waitFor('and then not', () => !updates().at(-1)!.tab.viewers.includes(bossId), 4000);
    bob.send({ type: 'tab.close', tabId: tab.tabId });
    await bob.waitForMessage('tab.closed', (m) => m.tabId === tab.tabId);
  });

  await t.test('DevTools reaches one page, and only while its admin is one', async () => {
    const chief = createUser('chief', 'chief-password', 'admin');
    const cookie = await login(base, 'chief', 'chief-password');
    const dave = new TestClient('dave-devtools', base, await login(base, 'dave', 'dave-password-2'));
    await dave.connect();
    await dave.ready();
    dave.send({ type: 'tab.create', url: pageUrl('dave-devtools-secret'), private: true });
    const { tab: secret } = await dave.waitForMessage('tab.created', (m) => m.tab.url.includes('dave-devtools-secret'));
    bob.send({ type: 'tab.create', url: pageUrl('inspected') });
    const { tab } = await bob.waitForMessage('tab.created', (m) => m.tab.url.includes('inspected'));

    // fetch() tidies "..", so ask the way an attacker would.
    const raw = (p: string) =>
      new Promise<string>((resolve, reject) =>
        http
          .get({ host: '127.0.0.1', port: new URL(base).port, path: p, headers: { Cookie: cookie } }, (res) => {
            let body = '';
            res.on('data', (d) => (body += d)).on('end', () => resolve(`${res.statusCode} ${body}`));
          })
          .on('error', reject),
      );
    for (const p of ['/devtools/../json/list', '/devtools/%2e%2e/json/list', '/devtools/..%2fjson/list', '/devtools/x/../../json'])
      assert.doesNotMatch(await raw(p), /dave-devtools-secret|webSocketDebuggerUrl/, p);
    assert.match(await raw('/devtools/inspector.html'), /^200 /);

    const { targetId } = JSON.parse((await raw(`/api/tabs/${tab.tabId}/devtools`)).slice(4)) as { targetId: string };
    const ws = new WebSocket(`${base.replace('http', 'ws')}/devtools-ws/${targetId}`, { headers: { Cookie: cookie } });
    const answers = new Map<number, string>();
    ws.on('message', (d) => {
      const m = JSON.parse(String(d)) as { id?: number };
      if (m.id) answers.set(m.id, String(d));
    });
    await new Promise((r) => ws.once('open', r));
    let n = 0;
    const ask = async (method: string, params: object = {}) => {
      const id = ++n;
      ws.send(JSON.stringify({ id, method, params }));
      return waitFor(`${method} answered`, () => answers.get(id), 5000);
    };
    assert.match(await ask('Runtime.evaluate', { expression: '6*7' }), /42/);
    assert.match(await ask('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }), /"result"/);
    const secretTarget = (await dave.waitForMessage('tab.updated', (m) => m.tab.tabId === secret.tabId).catch(() => null))?.tab.targetId ?? secret.targetId;
    for (const [method, params] of [
      ['Target.getTargets', {}],
      ['Target.getTargetInfo', { targetId: secretTarget }],
      ['Target.attachToTarget', { targetId: secretTarget, flatten: true }],
      ['Page.navigate', { url: 'chrome://history' }],
    ] as const) {
      const answer = await ask(method, params);
      assert.match(answer, /"error"/, method);
      assert.doesNotMatch(answer, /dave-devtools-secret/);
    }

    const paused = await fetch(`${base}/api/admin/users/${chief.id}`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'user' }),
    });
    assert.equal(paused.status, 200);
    await waitFor('demoting an admin ends their DevTools', () => ws.readyState === WebSocket.CLOSED, 4000);
    dave.send({ type: 'tab.close', tabId: secret.tabId });
    bob.send({ type: 'tab.close', tabId: tab.tabId });
    await bob.waitForMessage('tab.closed', (m) => m.tabId === tab.tabId);
    dave.close();
  });

  await t.test('a viewer cannot change shared bookmarks or downloads', async () => {
    const asVera = (method: string, url: string, body?: unknown) =>
      fetch(`${base}${url}`, {
        method,
        headers: { Cookie: veraCookie, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const added = await asAdmin('POST', '/api/bookmarks', { url: 'https://example.com/keep' });
    const { bookmark } = (await added.json()) as { bookmark: { id: string } };
    const file = path.join(dataDir, 'downloads', 'keep.txt');
    writeFileSync(file, 'keep');

    assert.equal((await asVera('POST', '/api/bookmarks', { url: 'https://example.com/new' })).status, 403);
    assert.equal((await asVera('DELETE', `/api/bookmarks/${bookmark.id}`)).status, 403);
    assert.equal((await asVera('DELETE', '/api/downloads/keep.txt')).status, 403);
    assert.ok(existsSync(file));
    // Reading and saving are still theirs to do.
    assert.equal((await asVera('GET', '/api/bookmarks')).status, 200);
    assert.equal((await asVera('GET', '/api/downloads/keep.txt')).status, 200);

    assert.equal((await asAdmin('DELETE', '/api/downloads/keep.txt')).status, 200);
    assert.equal((await asAdmin('DELETE', `/api/bookmarks/${bookmark.id}`)).status, 200);
  });

  await t.test('popups count towards MAX_TABS, and the person who clicked is told', async () => {
    const dave = new TestClient('dave-popups', base, await login(base, 'dave', 'dave-password-2'));
    await dave.connect();
    await dave.ready();
    const mine = [await openTab(dave, daveId, pageUrl('dave-popups'))];
    dave.send({ type: 'tab.subscribe', tabId: mine[0]!.tabId, width: 900, height: 600 });
    await waitFor('the page to stream', () => dave.frames(mine[0]!.tabId) > 0);
    while (server.rt.tabs.count < 10) mine.push(await openTab(dave, daveId, 'about:blank'));

    for (let i = 0; i < 3; i++) {
      await dave.click(mine[0]!.tabId, 100, 152); // the target=_blank link
      await sleep(500);
    }
    assert.equal(server.rt.tabs.count, 10, 'popups went past MAX_TABS');
    await dave.waitForMessage('error', (m) => m.code === 'tab_limit', 3000);
    const { targetInfos } = await server.rt.browser.cdp.send<{ targetInfos: { type: string }[] }>('Target.getTargets');
    assert.equal(targetInfos.filter((x) => x.type === 'page').length, 10, 'a refused popup is closed, not left running');

    for (const tab of mine) {
      dave.send({ type: 'tab.close', tabId: tab.tabId });
      await dave.waitForMessage('tab.closed', (m) => m.tabId === tab.tabId);
    }
    dave.close();
  });

  await t.test('malformed and over-rate messages are rejected, not crashed on', async () => {
    const client = new TestClient('rude', base, carolCookie);
    await client.connect();
    await client.ready();
    client.send({ type: 'input.mouse', tabId: 'nope' });
    await client.waitForMessage('error', (m) => m.code === 'invalid_message');

    for (let i = 0; i < 500; i++) client.send({ type: 'ping', t: i });
    const limited = await client.waitForMessage('error', (m) => m.code === 'rate_limited');
    assert.equal(limited.code, 'rate_limited');
    assert.ok(server.rt.browser.isReady, 'the browser is unaffected by a misbehaving client');
    client.close();
  });

  // --- Test 11: crash recovery --------------------------------------------

  await t.test('Test 11: killing Chromium is detected and recovered, tab ids preserved', async () => {
    const tabsBefore = server.rt.tabs.list().map((tb) => tb.tabId);
    const pid = server.rt.browser.pid!;
    assert.ok(pid, 'we know the chromium pid');

    process.kill(pid, 'SIGKILL');

    await carol.waitForMessage('browser.status', (m) => m.status !== 'running', 20_000);
    await waitFor('browser back up', () => server.rt.browser.isReady, 60_000);
    assert.ok(server.rt.browser.restarts >= 1);

    const tabsAfter = await waitFor(
      'tabs restored',
      () => {
        const ids = server.rt.tabs.list().map((tb) => tb.tabId);
        return ids.length >= tabsBefore.length ? ids : null;
      },
      30_000,
    );
    for (const id of tabsBefore) assert.ok(tabsAfter.includes(id), `tab ${id} survived the crash`);

    // And the recovered browser really works: type into a restored tab.
    const resumed = new TestClient('after-crash', base, adminCookie);
    await resumed.connect();
    await resumed.ready();
    resumed.send({ type: 'tab.subscribe', tabId: tab1.tabId, width: 900, height: 600 });
    await waitFor('frames after recovery', () => resumed.frames(tab1.tabId) >= 1, 30_000);
    typed.clear();
    await resumed.click(tab1.tabId, 120, 60);
    await resumed.type(tab1.tabId, 'recovered');
    const text = await waitFor('input works after recovery', () => typed.get('one-b'), 20_000);
    assert.equal(text, 'recovered');
    resumed.close();
  });

  await t.test('a session cookie survives a browser restart', async () => {
    /**
     * A cookie with no expiry is the site saying "forget this when the browser
     * closes" - which is why restarting signed people out of anything where they
     * had not ticked "keep me signed in". With PERSIST_SESSION_COOKIES the server
     * takes them on the way down and puts them back on the way up.
     */
    const cdp = server.rt.browser.cdp;
    await cdp.send('Storage.setCookies', {
      cookies: [
        {
          name: 'orbit_session_probe',
          value: 'still-signed-in',
          domain: '127.0.0.1',
          path: '/',
          secure: false,
          httpOnly: false,
          session: true,
        },
      ],
    });

    const probeCount = async () => {
      const { cookies } = await server.rt.browser.cdp.send<{ cookies: { name: string; value: string }[] }>(
        'Storage.getCookies',
        {},
      );
      return cookies.filter((c) => c.name === 'orbit_session_probe' && c.value === 'still-signed-in').length;
    };
    assert.equal(await probeCount(), 1, 'the probe cookie is there to begin with');

    await server.rt.browser.restart();
    await waitFor('browser back up', () => server.rt.browser.status === 'running', 60_000);
    assert.equal(await probeCount(), 1, 'and it is still there after the restart');

    // Stopped is different: it has to stay down until somebody starts it.
    const press = (what: string) =>
      fetch(`${base}/api/admin/browser/${what}`, { method: 'POST', headers: { Cookie: adminCookie } });
    const tabsBefore = server.rt.tabs.list().map((tb) => tb.tabId).sort();
    assert.ok(tabsBefore.length > 0);
    assert.equal((await press('start')).status, 409, 'it is already running');
    assert.equal((await press('stop')).status, 200);
    assert.equal(server.rt.browser.status, 'stopped');
    assert.equal(server.rt.browser.pid, undefined, 'Chromium is gone, not hidden');
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(server.rt.browser.status, 'stopped', 'and nothing brought it back');
    assert.equal((await press('stop')).status, 409);
    assert.equal((await press('restart')).status, 409);

    assert.equal((await press('start')).status, 202);
    await waitFor('browser started again', () => server.rt.browser.status === 'running', 60_000);
    assert.equal(await probeCount(), 1, 'still signed in');
    assert.deepEqual(server.rt.tabs.list().map((tb) => tb.tabId).sort(), tabsBefore, 'with the same tabs');
  });

  await t.test('health and metrics report real numbers', async () => {
    const health = (await (await fetch(`${base}/api/health`)).json()) as { status: string };
    assert.equal(health.status, 'running');

    const metrics = (await (
      await fetch(`${base}/api/metrics`, { headers: { Cookie: adminCookie } })
    ).json()) as { tabs: number; uptimeSeconds: number; p95InputDispatchMs: number };
    assert.ok(metrics.uptimeSeconds >= 0);
    assert.ok(metrics.tabs >= 1);
    assert.ok(metrics.p95InputDispatchMs >= 0);
  });

  await t.test('profile and database live on the data volume', () => {
    assert.ok(existsSync(path.join(dataDir, 'profile')), 'chromium profile persisted outside the container fs');
    assert.ok(existsSync(path.join(dataDir, 'app.db')));
  });

  await t.test('login throttling counts failures, not the people signing in', async () => {
    /**
     * Everyone in one room shares the router's address, so throttling successful
     * logins would have them locking each other out. Guessing is throttled;
     * signing in is not.
     *
     * Last of the tests that log in, on purpose: it deliberately trips the
     * limiter, and the window is a minute long.
     */
    const login = (username: string, password: string) =>
      fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });

    // Well past the limit, all of them correct.
    for (let i = 0; i < 14; i++) {
      const res = await login('admin', ADMIN_PASSWORD);
      assert.equal(res.status, 200, `successful login ${i + 1} must not be throttled`);
    }

    // Wrong ones still add up, and then the door closes - even for a good
    // password. Counted with a loop rather than an exact number: earlier tests
    // in this suite have already got some passwords wrong.
    let throttled = false;
    for (let i = 0; i < 15 && !throttled; i++) {
      const res = await login('admin', 'not-the-password');
      if (res.status === 429) throttled = true;
      else assert.equal(res.status, 401, 'a wrong password is 401 until the limit');
    }
    assert.ok(throttled, 'guessing is throttled');
    assert.equal((await login('admin', ADMIN_PASSWORD)).status, 429, 'and the window applies to the whole IP');
  });

  await t.test('graceful shutdown notifies clients and closes the browser', async () => {
    const watcher = new TestClient('watcher', base, adminCookie);
    await watcher.connect();
    await watcher.ready();
    const shutdownPromise = server.shutdown('SIGTERM');
    await watcher.waitForMessage('server.shutdown');
    await shutdownPromise;
    assert.equal(server.rt.browser.status, 'stopped');

    // Everything above opened, typed, clicked and closed its way through a lot of pages.
    const log = new DatabaseSync(path.join(dataDir, 'app.db'), { readOnly: true });
    const rows = log.prepare('SELECT action, detail FROM audit_events').all() as { action: string; detail: string | null }[];
    log.close();
    assert.ok(rows.some((r) => r.action === 'tab.create'));
    assert.deepEqual(rows.filter((r) => /https?:|page\?id/.test(r.detail ?? '') || r.action === 'tab.navigate'), []);
    carol.close();
    bob.close();
  });
});

async function stateOf(base: string, cookie: string): Promise<{ tabs: TabInfo[] }> {
  const res = await fetch(`${base}/api/state`, { headers: { Cookie: cookie } });
  return ((await res.json()) as { state: { tabs: TabInfo[] } }).state;
}

/** The admin API is the only place that maps usernames to ids. */
async function userIdOf(base: string, cookie: string, username: string): Promise<string> {
  const res = await fetch(`${base}/api/admin/users`, { headers: { Cookie: cookie } });
  const body = (await res.json()) as { users: { userId: string; username: string }[] };
  return body.users.find((u) => u.username === username)!.userId;
}

const bobUserId = (base: string, cookie: string) => userIdOf(base, cookie, 'bob');
const carolUserId = (base: string, cookie: string) => userIdOf(base, cookie, 'carol');
