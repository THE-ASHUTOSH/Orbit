/**
 * Sound, end to end: a page plays a note in a REAL Chromium and a WebSocket
 * client hears that note.
 *
 * Its own file (and so its own server and browser) because it needs a Chromium
 * that accepts --load-extension. Google Chrome does not, so without CI=true the
 * tests are skipped there rather than failed; CI runs them with Chromium.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { AUDIO_MAGIC, decodeAudio, type ServerMessage } from '@orbit/protocol';

const dataDir = mkdtempSync(path.join(tmpdir(), 'orbit-audio-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: process.env.ITEST_LOG ?? 'error',
  DATA_DIR: dataDir,
  APP_PORT: '0',
  SERVER_HOST: '127.0.0.1',
  CDP_PORT: '0',
  CHROMIUM_HEADLESS: 'true',
  SESSION_SECRET: 'audio-test-secret',
  ADMIN_PASSWORD: 'audio-password',
  MDNS_ENABLED: 'false',
});
for (const name of ['DATABASE_URL', 'CHROMIUM_DATA_DIR', 'DOWNLOAD_DIR', 'UPLOAD_DIR', 'EXTENSIONS_DIR', 'AUDIO_ENABLED'])
  delete process.env[name];

const { startServer } = await import('../index.js');
const { listExtensions } = await import('../browser/extensions.js');

const pages = http.createServer((req, res) => {
  const query = new URL(req.url ?? '/', 'http://x').searchParams;
  const hz = Number(query.get('hz'));
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<title>${hz} Hz</title><script>
    const a = new AudioContext();
    if (${hz}) {
      const o = a.createOscillator(), g = a.createGain();
      o.frequency.value = ${hz}; g.gain.value = 0.5;
      o.connect(g).connect(a.destination); o.start();
    }
    if (${query.has('busy')}) {
      const c = document.body.appendChild(document.createElement('canvas')), x = c.getContext('2d');
      c.width = 1200; c.height = 700;
      setInterval(() => {
        for (let i = 0; i < 1500; i++) {
          x.fillStyle = 'hsl(' + Math.random() * 360 + ',90%,50%)';
          x.fillRect(Math.random() * 1200, Math.random() * 700, 30, 30);
        }
      }, 33);
    }</script><body>`.replace('<script>', '<body><script>'));
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(what: string, fn: () => T | undefined | null | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

let server: Awaited<ReturnType<typeof startServer>>;
let cookie = '';
let available = false;
const tone = (hz: number) => `http://127.0.0.1:${(pages.address() as AddressInfo).port}/?hz=${hz}`;

before(async () => {
  await new Promise<void>((r) => pages.listen(0, '127.0.0.1', r));
  server = await startServer();
  await waitFor('chromium', () => server.rt.browser.isReady, 45_000);
  available = await waitFor('the sound extension', () => server.rt.audio.available, 12_000).catch(() => false);
  const res = await fetch(`${server.url}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'audio-password' }),
  });
  cookie = res.headers.getSetCookie()[0]!.split(';')[0]!;
});
after(async () => {
  await server?.shutdown('test complete');
  pages.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Windows lets go of files late
});

class Listener {
  readonly messages: ServerMessage[] = [];
  readonly heard = new Map<string, number[]>();
  private ws!: WebSocket;

  async connect(): Promise<this> {
    this.ws = new WebSocket(`${server.url.replace('http', 'ws')}/ws`, { headers: { Cookie: cookie } });
    this.ws.on('message', (data: Buffer, binary: boolean) => {
      if (!binary) return void this.messages.push(JSON.parse(data.toString()) as ServerMessage);
      const packet = decodeAudio(new Uint8Array(data).buffer);
      if (!packet) return;
      const samples = new Int16Array(packet.pcm.slice().buffer);
      const list = this.heard.get(packet.header.tabId) ?? [];
      this.heard.set(packet.header.tabId, list);
      for (let i = 0; i < samples.length; i += 2) list.push(samples[i]! / 32768);
    });
    await new Promise((resolve, reject) => this.ws.once('open', resolve).once('error', reject));
    return this;
  }
  send(msg: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg));
  }
  close(): void {
    this.ws.close();
  }
  async open(url: string): Promise<string> {
    const { tabId } = await server.rt.tabs.createTab({ url, createdBy: null });
    this.send({ type: 'tab.subscribe', tabId });
    return tabId;
  }
  /**
   * Wait until a tab is heard playing this note: 400 ms of it, clearly audible.
   * Judged on the newest sound, over and over, because a recording opens with a
   * moment of silence and a busy machine can drop a piece. Another tab's note, or
   * two mixed together, never matches.
   */
  async hears(tabId: string, hz: number, timeoutMs = 15_000): Promise<void> {
    this.heard.delete(tabId);
    let last = 'nothing';
    await waitFor(`${hz} Hz`, () => {
      const s = this.heard.get(tabId)?.slice(-19_200) ?? [];
      if (s.length < 19_200) return false;
      let crossings = 0;
      for (let i = 1; i < s.length; i++) if (s[i - 1]! < 0 && s[i]! >= 0) crossings++;
      const peak = s.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      last = `${crossings / 0.4} Hz at ${peak.toFixed(2)}`;
      return Math.abs(crossings / 0.4 - hz) < hz * 0.02 && peak > 0.1;
    }, timeoutMs).catch((err: Error) => assert.fail(`${err.message}; last heard ${last}`));
  }
  async silentFor(tabId: string, ms: number): Promise<void> {
    this.heard.delete(tabId);
    await sleep(ms);
    assert.equal(this.heard.get(tabId)?.length ?? 0, 0, `nothing should arrive from ${tabId}`);
  }
}

test('sound: end to end', async (t) => {
  if (!available && !process.env.CI) return t.skip('this browser does not accept --load-extension');
  assert.ok(available, 'the sound extension did not load');

  const ann = await new Listener().connect();
  const ben = await new Listener().connect();
  const low = await ann.open(tone(440));
  const high = await ann.open(tone(880));
  const quiet = await ann.open(tone(0));

  await t.test('clients are told sound is available', () => {
    assert.equal(server.hub.state().features.audio, true);
  });

  await t.test('nothing is captured or sent until someone asks', async () => {
    await ann.silentFor(low, 500);
    assert.equal(server.rt.audio.capturing.size, 0);
  });

  await t.test('each listener hears their own tab, and a silent tab sends nothing', async () => {
    ann.send({ type: 'tab.audio', tabId: low, on: true });
    ann.send({ type: 'tab.audio', tabId: quiet, on: true });
    ben.send({ type: 'tab.audio', tabId: high, on: true });
    await Promise.all([ann.hears(low, 440), ben.hears(high, 880)]);
    assert.equal(ann.heard.has(quiet), false);
    assert.equal(ann.heard.has(high), false, 'ann never asked for this tab');
    assert.equal(ben.heard.has(low), false);
  });

  await t.test("Orbit's own extension shows up nowhere", () => {
    assert.ok(server.rt.tabs.list().every((tab) => !tab.url.startsWith('chrome-extension:')));
    assert.deepEqual(listExtensions(), []);
  });

  await t.test('sound follows the tab to another page', async () => {
    await server.rt.tabs.navigate(low, tone(660).replace('127.0.0.1', 'localhost'));
    await waitFor('the new page', () => server.rt.tabs.get(low)?.title === '660 Hz');
    await ann.hears(low, 660);
  });

  await t.test('a listener who cannot keep up is skipped, the others are not', async () => {
    let got = 0;
    const slow = { id: 'slow', userId: 'x', send: () => void got++, bufferedAmount: () => 10_000_000, isOpen: () => true };
    await server.rt.audio.subscribe(low, slow);
    await ann.hears(low, 660);
    server.rt.audio.unsubscribe(low, 'slow');
    assert.equal(got, 0);
  });

  await t.test('on a link slower than the picture, the picture gives way to the sound', async () => {
    const { tabId } = await server.rt.tabs.createTab({ url: `${tone(440)}&busy`, createdBy: null });
    // A 6 Mbps link: what is sent queues up, and drains at that speed.
    let queued = 0;
    let drainedAt = performance.now();
    let sound = 0;
    let pictures = 0;
    let wanted = 0;
    const bufferedAmount = () => {
      const now = performance.now();
      queued = Math.max(0, queued - (now - drainedAt) * 750);
      drainedAt = now;
      return queued;
    };
    const link = {
      id: 'thin',
      userId: 'x',
      bufferedAmount,
      isOpen: () => true,
      send: (data: Uint8Array) => {
        queued = bufferedAmount() + data.byteLength;
        if (data[0] === AUDIO_MAGIC) sound++;
        else pictures += data.byteLength;
      },
    };
    const wide = { ...link, id: 'wide', bufferedAmount: () => 0, send: (d: Uint8Array) => void (d[0] === AUDIO_MAGIC ? 0 : (wanted += d.byteLength)) };
    await server.rt.streams.subscribe(tabId, link);
    await server.rt.streams.subscribe(tabId, wide);
    await server.rt.audio.subscribe(tabId, link);
    await waitFor('sound', () => sound > 0);
    await sleep(1000);
    sound = pictures = wanted = 0;
    await sleep(3000);
    assert.ok(wanted > 3 * 750_000 * 1.2, `the picture must need more than the link has, it needs ${wanted} bytes`);
    assert.ok(sound >= 68, `about 75 pieces of sound in 3 s, got ${sound}`);
    assert.ok(pictures > 0, 'the picture still moves');
    await server.rt.tabs.close(tabId);
  });

  await t.test('a start that fails halfway can be tried again', async () => {
    const cdp = server.rt.browser.cdp;
    const { targetInfos } = await cdp.send<{ targetInfos: { url: string; targetId: string }[] }>('Target.getTargets');
    const { targetId } = targetInfos.find((x) => x.url.endsWith('/offscreen.html'))!;
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const expression = `{ const real = AudioContext.prototype.createMediaStreamSource;
      AudioContext.prototype.createMediaStreamSource = function () {
        AudioContext.prototype.createMediaStreamSource = real;
        throw new Error('injected');
      }; }`;
    await cdp.send('Runtime.evaluate', { expression }, sessionId);
    ben.send({ type: 'tab.audio', tabId: high, on: false });
    await waitFor('high released', () => !server.rt.audio.capturing.has(high));
    ben.send({ type: 'tab.audio', tabId: high, on: true });
    await waitFor('the failure', () => ben.messages.some((m) => m.type === 'error' && m.code === 'internal'));
    ben.send({ type: 'tab.audio', tabId: high, on: true });
    await ben.hears(high, 880);
  });

  await t.test('a tab that is not open is refused', async () => {
    ben.send({ type: 'tab.audio', tabId: 'tab_doesnotexist', on: true });
    await waitFor('the refusal', () => ben.messages.some((m) => m.type === 'error' && m.code === 'tab_not_found'));
  });

  await t.test('switching off, leaving the tab, or disconnecting ends the capture', async () => {
    ben.send({ type: 'tab.audio', tabId: low, on: true });
    await ben.hears(low, 660);
    ann.send({ type: 'tab.audio', tabId: low, on: false });
    await sleep(200);
    await ann.silentFor(low, 300);
    assert.ok(server.rt.audio.capturing.has(low), 'ben is still listening');

    ann.send({ type: 'tab.unsubscribe', tabId: quiet });
    await waitFor('quiet released', () => !server.rt.audio.capturing.has(quiet));
    ben.close();
    await waitFor('everything released', () => server.rt.audio.capturing.size === 0);
  });

  await t.test('a tab can be listened to again, and closing it releases it', async () => {
    ann.send({ type: 'tab.audio', tabId: high, on: true });
    await ann.hears(high, 880);
    await server.rt.tabs.close(high);
    await waitFor('closed tab released', () => server.rt.audio.capturing.size === 0);
  });

  await t.test('sound comes back by itself when the recorder or the browser dies', async () => {
    ann.send({ type: 'tab.audio', tabId: low, on: true });
    await ann.hears(low, 660);
    const cdp = server.rt.browser.cdp;
    const { targetInfos } = await cdp.send<{ targetInfos: { url: string; targetId: string }[] }>('Target.getTargets');
    const recorder = targetInfos.find((x) => x.url.endsWith('/offscreen.html'))!;
    await cdp.send('Target.closeTarget', { targetId: recorder.targetId });
    await sleep(300);
    await ann.hears(low, 660);

    // Worker and recorder share a process. Chromium will not start it again, so
    // the least people are owed is that the button goes away.
    const again = (
      await cdp.send<{ targetInfos: { url: string; targetId: string }[] }>('Target.getTargets')
    ).targetInfos.find((x) => x.url.endsWith('/offscreen.html'))!;
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: again.targetId, flatten: true });
    cdp.post('Page.crash', {}, sessionId);
    await waitFor('clients to be told', () => {
      const last = ann.messages.filter((m) => m.type === 'state').at(-1);
      return last?.type === 'state' && !last.state.features.audio;
    });

    process.kill(server.rt.browser.pid!, 'SIGKILL');
    await waitFor('the crash to be noticed', () => !server.rt.browser.isReady);
    await ann.hears(low, 660, 45_000);
  });

  ann.close();
});
