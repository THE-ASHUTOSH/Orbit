// Records tabs, and passes the sound on through __orbitAudio: a CDP binding the
// server puts on this page, so no port is opened for it.
const recordings = new Map();

globalThis.record = async (tabId, streamId) => {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
  });
  const context = new AudioContext({ sampleRate: 48000 });
  recordings.set(tabId, { stream, context });
  try {
    await context.audioWorklet.addModule('worklet.js');
    // Always two channels: a mono tab arrives on both sides, not only the left.
    const tap = new AudioWorkletNode(context, 'tap', { channelCount: 2, channelCountMode: 'explicit' });
    tap.port.onmessage = ({ data }) =>
      __orbitAudio(`${tabId}:${btoa(String.fromCharCode(...new Uint8Array(data)))}`);
    context.createMediaStreamSource(stream).connect(tap);
  } catch (err) {
    // A stream left open would make Chromium refuse to record this tab again.
    await stopRecording(tabId);
    throw err;
  }
};

globalThis.stopRecording = async (tabId) => {
  const recording = recordings.get(tabId);
  recordings.delete(tabId);
  recording?.stream.getTracks().forEach((track) => track.stop());
  await recording?.context.close();
};
