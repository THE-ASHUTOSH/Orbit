/**
 * Per-tab sound. Screencast carries pictures only, so a small extension that
 * ships with Orbit (apps/server/audio-extension) records a tab and hands the
 * samples over through a CDP binding - no extra port, no sound card, and nothing
 * a page can reach.
 *
 * A tab is recorded from its first listener to its last. The listeners outlive
 * the browser: after a crash every tab that had some is recorded again.
 */
import { EventEmitter } from 'node:events';
import { encodeAudio } from '@orbit/protocol';
import { config } from '../config.js';
import { log } from '../log.js';
import type { CdpConnection, CdpEvent } from './cdp.js';
import { audioExtensionId } from './extensions.js';
import type { FrameSink } from './StreamManager.js';
import type { TabManager } from './TabManager.js';

const BINDING = '__orbitAudio';
const LOAD_TIMEOUT_MS = 10_000;

export class AudioManager extends EventEmitter {
  /** Tabs being recorded right now. */
  readonly capturing = new Set<string>();
  private sinks = new Map<string, Map<string, FrameSink>>();
  private cdp: CdpConnection | null = null;
  /** CDP sessions of the extension's service worker and of its recorder page. */
  private worker = '';
  private recorder = '';
  /** Starts and stops run one at a time, so a quick off-on cannot cross over. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly tabs: TabManager) {
    super();
  }

  /** False until the extension has answered - and for good on a browser that refuses it. */
  get available(): boolean {
    return !!this.worker && !!this.cdp?.connected;
  }

  /** Call once the tabs exist again on the new connection. */
  attach(cdp: CdpConnection): void {
    if (!config.audioEnabled) return;
    this.cdp = cdp;
    this.worker = '';
    this.recorder = '';
    this.capturing.clear();
    cdp.on('Runtime.bindingCalled', (e: CdpEvent) => {
      if (e.sessionId === this.recorder && e.params.name === BINDING) this.onSound(e.params.payload as string);
    });
    cdp.on('Target.detachedFromTarget', (e: CdpEvent) => {
      if (e.params.sessionId !== this.recorder || !this.recorder) return;
      log.warn('sound recorder went away - starting it again');
      this.recorder = '';
      this.capturing.clear();
      this.resume();
    });
    cdp.on('Inspector.targetCrashed', (e: CdpEvent) => {
      if (!this.worker || e.sessionId !== this.worker) return;
      // Chromium does not start a crashed extension again, so say so instead of
      // leaving everyone with a speaker that is on and silent.
      log.error('sound is off: the sound extension crashed - restart the browser from the Admin panel to get it back');
      this.worker = '';
      this.recorder = '';
      this.capturing.clear();
      this.emit('availability');
    });
    void this.connect(cdp).catch((err) => log.warn('sound is not available', { err: err as Error }));
  }

  /** Find the extension's worker. Staying attached is what keeps it from being put to sleep. */
  private async connect(cdp: CdpConnection): Promise<void> {
    const url = `chrome-extension://${audioExtensionId()}/sw.js`;
    const targetId = await this.findTarget(cdp, url);
    if (!targetId) {
      log.warn('sound is off: this browser did not load the sound extension (Google Chrome refuses it, Chromium works)');
      return;
    }
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    if (this.cdp !== cdp) return;
    this.worker = sessionId;
    this.emit('availability');
    this.resume();
  }

  private async findTarget(cdp: CdpConnection, url: string): Promise<string | null> {
    const deadline = Date.now() + LOAD_TIMEOUT_MS;
    while (cdp.connected && Date.now() < deadline) {
      const { targetInfos } = await cdp.send<{ targetInfos: { url: string; targetId: string }[] }>('Target.getTargets');
      const target = targetInfos.find((t) => t.url === url);
      if (target) return target.targetId;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  }

  /** Record again whatever people were listening to. */
  private resume(): void {
    for (const tabId of this.sinks.keys())
      this.sync(tabId).catch((err) => log.warn('sound could not be resumed', { tabId, err: err as Error }));
  }

  async subscribe(tabId: string, sink: FrameSink): Promise<void> {
    const sinks = this.sinks.get(tabId) ?? new Map<string, FrameSink>();
    this.sinks.set(tabId, sinks.set(sink.id, sink));
    await this.sync(tabId);
  }

  isListening(sinkId: string): boolean {
    for (const sinks of this.sinks.values()) if (sinks.has(sinkId)) return true;
    return false;
  }

  unsubscribe(tabId: string, sinkId: string): void {
    const sinks = this.sinks.get(tabId);
    if (!sinks?.delete(sinkId)) return;
    if (sinks.size === 0) this.drop(tabId);
  }

  unsubscribeAll(sinkId: string): void {
    for (const tabId of [...this.sinks.keys()]) this.unsubscribe(tabId, sinkId);
  }

  /** Nobody is listening any more, or the tab is gone. */
  drop(tabId: string): void {
    this.sinks.delete(tabId);
    this.sync(tabId).catch((err) => log.debug('sound capture did not stop cleanly', { tabId, err: err as Error }));
  }

  /** Make the recording match whether anybody is listening. */
  private sync(tabId: string): Promise<void> {
    const run = this.queue.then(async () => {
      const cdp = this.cdp;
      if (!this.available || !cdp) return; // connect() resumes once it can
      const wanted = this.sinks.has(tabId);
      if (wanted === this.capturing.has(tabId)) return;
      if (!wanted) {
        this.capturing.delete(tabId);
        await this.call(cdp, this.recorder, 'stopRecording', tabId);
        log.info('sound stopped', { tabId });
        return;
      }
      const tab = this.tabs.get(tabId);
      if (!tab) return;
      if (!this.recorder) await this.openRecorder(cdp);
      const streamId = await this.call(cdp, this.worker, 'streamIdFor', tab.targetId);
      await this.call(cdp, this.recorder, 'record', tabId, streamId);
      this.capturing.add(tabId);
      log.info('sound started', { tabId });
    });
    this.queue = run.catch(() => {});
    return run;
  }

  private async openRecorder(cdp: CdpConnection): Promise<void> {
    await this.call(cdp, this.worker, 'openRecorder');
    const targetId = await this.findTarget(cdp, `chrome-extension://${audioExtensionId()}/offscreen.html`);
    if (!targetId) throw new Error('sound recorder did not open');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Runtime.addBinding', { name: BINDING }, sessionId);
    this.recorder = sessionId;
  }

  /** Call one of the extension's functions and wait for its answer. */
  private async call(cdp: CdpConnection, sessionId: string, fn: string, ...args: unknown[]): Promise<unknown> {
    const res = await cdp.send(
      'Runtime.evaluate',
      { expression: `${fn}(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true },
      sessionId,
      LOAD_TIMEOUT_MS,
    );
    if (res.exceptionDetails) throw new Error(`${fn}: ${res.exceptionDetails.exception?.description ?? 'failed'}`);
    return res.result.value;
  }

  private onSound(payload: string): void {
    const colon = payload.indexOf(':');
    const tabId = payload.slice(0, colon);
    const sinks = this.sinks.get(tabId);
    if (!sinks) return;
    const packet = encodeAudio(
      { tabId, capturedAt: Date.now() },
      Buffer.from(payload.slice(colon + 1), 'base64'),
    );
    // Same rule as pictures: late sound is worse than missing sound.
    for (const sink of sinks.values()) if (sink.bufferedAmount() <= config.backpressureBytes) sink.send(packet);
  }
}
