// Both functions are called by the server (AudioManager.ts) over CDP. There is
// deliberately no message listener: neither pages nor other extensions can ask.

// Having listeners is what makes Chromium start this worker with the browser.
chrome.runtime.onStartup.addListener(() => {});
chrome.runtime.onInstalled.addListener(() => {});

globalThis.openRecorder = async () => {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Records the sound of the tabs people are listening to',
  });
};

// The debugger permission is only for this: matching the server's targetId to a tab number.
globalThis.streamIdFor = async (targetId) => {
  const target = (await chrome.debugger.getTargets()).find((t) => t.id === targetId);
  return chrome.tabCapture.getMediaStreamId({ targetTabId: target.tabId });
};
