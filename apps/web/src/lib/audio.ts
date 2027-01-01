/**
 * Plays the sound of one tab: the one this person is looking at.
 *
 * Plain samples on plain AudioBufferSourceNodes, because everything smarter
 * (AudioWorklet, WebCodecs) needs HTTPS and Orbit is mostly opened over http://
 * on a LAN. nextStart() in the protocol package decides when each piece plays.
 */
import { AUDIO_SAMPLE_RATE, nextStart, type AudioHeader } from '@orbit/protocol';

export class TabAudio {
  private context: AudioContext | null = null;
  private tabId: string | null = null;
  /** When the last scheduled piece ends, on the context's clock. */
  private playhead = 0;
  private scheduled = new Set<AudioBufferSourceNode>();

  /** Must first be called from a click: browsers keep a page silent until then. */
  start(tabId: string): void {
    this.context ??= new AudioContext({ sampleRate: AUDIO_SAMPLE_RATE });
    void this.context.resume();
    if (tabId !== this.tabId) this.flush();
    this.tabId = tabId;
  }

  stop(): void {
    this.flush();
    this.tabId = null;
    void this.context?.close();
    this.context = null;
  }

  push(header: AudioHeader, pcm: Uint8Array): void {
    const context = this.context;
    if (!context || header.tabId !== this.tabId) return;
    // Still opening the speakers, or a phone that was locked. The clock stands still
    // meanwhile, so anything queued now would only make all later sound late.
    if (context.state !== 'running') return void context.resume();

    const samples = new Int16Array(pcm.slice().buffer); // slice: 16-bit access needs an even offset
    const frames = samples.length / 2;
    const buffer = context.createBuffer(2, frames, AUDIO_SAMPLE_RATE);
    for (let side = 0; side < 2; side++) {
      const channel = buffer.getChannelData(side);
      for (let i = 0; i < frames; i++) channel[i] = samples[i * 2 + side]! / 32768;
    }

    const at = nextStart(context.currentTime, this.playhead);
    // Starting over: drop the backlog, or it would play on top of the new sound.
    if (at !== this.playhead) this.flush();
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(context.destination);
    node.onended = () => this.scheduled.delete(node);
    node.start(at);
    this.scheduled.add(node);
    this.playhead = at + buffer.duration;
  }

  private flush(): void {
    for (const node of this.scheduled) node.stop();
    this.scheduled.clear();
    this.playhead = 0;
  }
}
