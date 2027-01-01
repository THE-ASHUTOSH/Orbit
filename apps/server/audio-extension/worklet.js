// Turns the sound into 40 ms pieces of 16-bit stereo, and sends nothing for silence.
const FRAMES = 1920; // 40 ms at 48 kHz
const QUIET_PIECES = 13; // about 500 ms

class Tap extends AudioWorkletProcessor {
  pcm = new Int16Array(FRAMES * 2);
  at = 0;
  loud = false;
  quiet = QUIET_PIECES; // a tab that never made a sound is silent from the start

  process([[left, right]]) {
    for (let i = 0; i < 128; i++) {
      for (const channel of [left, right]) {
        const v = Math.max(-1, Math.min(1, channel?.[i] ?? 0)) * 32767;
        this.pcm[this.at++] = v;
        if (Math.abs(v) >= 1) this.loud = true;
      }
    }
    if (this.at === this.pcm.length) {
      this.quiet = this.loud ? 0 : this.quiet + 1;
      if (this.quiet < QUIET_PIECES) this.port.postMessage(this.pcm.slice().buffer);
      this.at = 0;
      this.loud = false;
    }
    return true;
  }
}
registerProcessor('tap', Tap);
