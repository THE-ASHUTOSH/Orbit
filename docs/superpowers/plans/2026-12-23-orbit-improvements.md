# Orbit Fixes and Improvements Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Orbit safe and solid first, then add the features it is missing: sound, better admin screens, private spaces and lighter video.

**Architecture:** One Node server runs one Chromium and streams each tab to people's browsers over a WebSocket. Phases 1-4 keep that design and add to it. Phase 5 (private spaces) lets the server run more than one Chromium.

**Tech Stack:** TypeScript, Node 22.5+, Express, `ws`, zod, SQLite (`node:sqlite`), React 18, Chromium controlled over CDP.

**Spec:** this file. There is no separate design document; "Why" and "How it will work" in each phase are the design.

## The plan at a glance

| Phase | What you get | Size | Needs your decision? |
|---|---|---|---|
| 0 | 8 bugs + line endings fixed | done | no |
| 1 | GitHub tests every change by itself | written, runs on first push | no |
| 2 | The smaller problems fixed | small | how long to keep old files |
| 3 | **Sound** from each tab | done | no |
| 4 | Admin screens for things the server can already do | small | no |
| 5 | **Private spaces** per person or team | large | yes - see the questions there |
| 6 | Lighter video for slow networks | large, uncertain | only if you need it |

Do them in this order. Each phase is useful alone, so you can stop after any of them.

## Global Constraints

- Node `>=22.5`; no new runtime dependency unless a task names it.
- The server decides every permission. Hiding a button is a courtesy, never the check.
- Orbit is normally opened over plain `http://` on a LAN. Browser features that need HTTPS (AudioWorklet, WebCodecs, clipboard read) cannot be relied on in `apps/web`.
- Chromium's debugging port must never be reachable from other machines or from pages.
- A Chromium switch may appear only once in the command line (`launchargs.test.ts` checks this).
- All text files use LF line endings.
- Every logic change starts with a failing test. Run everything with `npm run build && npm run typecheck && npm test`.
- In `integration.test.ts`, "login throttling" and "graceful shutdown" must stay the last two subtests.

## Review Focus

- Someone opens Orbit on a phone and never taps the page: sound must stay off without errors, and start on the first tap of the speaker button. (Task 3.3)
- A listener on a slow network: sound must skip forward, never fall further and further behind the picture. (Task 3.2)
- Chromium crashes while people are listening: sound must come back by itself. (Task 3.1)
- The only admin tries to become a `user`: refuse, or nobody can manage Orbit again. (Task 4.1)
- Cleanup runs while someone is uploading or downloading: never delete a file that is still being written. (Task 2.3)

---

## Phase 0 - Fixed

| # | What was wrong | What happens now |
|---|---|---|
| 1 | One broken cookie, sent by anyone, stopped the whole server | The cookie is ignored; they get "not signed in" |
| 2 | A user could open Chromium's control port as a web page and close other people's tabs | No page can connect to that port, by any name or address |
| 3 | Changing a role or password did not touch people already connected | A new role applies at once; a new password or sign-out disconnects them |
| 4 | Links that open new tabs ignored `MAX_TABS` | Extra popups are closed and the person is told the limit was reached |
| 5 | Changing one person's tab access told everyone it was theirs | Only that person is told |
| 6 | Viewers could delete bookmarks and downloads | Refused by the server; the buttons are hidden or disabled |
| 7 | Running from source on Windows did nothing | It starts, and finds Chrome or Edge by itself |
| 8 | A password with `$`, `&` or spaces broke `.env` and could run as a command | `.env` is read as plain text, never run |
| 9 | Windows line endings would stop the Docker container from starting | `.gitattributes` keeps them out, and a test checks |

One new rule from fix 8: the first admin password cannot contain a single quote (`'`). The setup says so.

## Phase 1 - Tests that run by themselves

**Why:** nothing checks a change today unless someone remembers to run the tests.

**Files:** `.github/workflows/ci.yml` (already written)

It runs on every push to `main` and every pull request: build, type check, all tests against real Chrome on Linux, then builds the Docker image and waits for it to report healthy.

- [ ] **Step 1:** Push it on a branch, open a pull request, and check that both jobs, `test` and `image`, are green.
- [ ] **Step 2:** In GitHub, Settings > Branches, require both before merging to `main`.

---

## Phase 2 - Smaller problems

These were found by reading the code. Each needs a failing test first, to prove it is real.

### Task 2.1: Chinese, Japanese and similar keyboards may type text twice

**Files:** Modify `apps/web/src/components/Viewport.tsx` (`onChange`); Test `e2e/browser.spec.ts`

While someone is still choosing a character, `onChange` sends the half-finished text; `onCompositionEnd` then sends the final text as well.

- [ ] **Step 1:** Add an e2e test, `composed text arrives once`: start composing with CDP `Input.imeSetComposition` ("に", then "にほ"), commit "日本" with `Input.insertText`, and assert the remote field is exactly `日本`.
- [ ] **Step 2:** Run `npx playwright test -g "composed text"`. Expected: FAIL with extra text. If it passes, the problem is not real: keep the test and skip step 3.
- [ ] **Step 3:** In `onChange`, return early while `composing.current` is true. Rerun: PASS.

### Task 2.2: Owners cannot take control back

**Files:** Modify `packages/protocol/src/index.ts`, `apps/server/src/ws/hub.ts`, `apps/web/src/components/TabBar.tsx`; Test `integration.test.ts`

**Interfaces:** Produces the client message `{ type: 'tab.access.revoke', tabId, userId }`. Uses the existing `revokeTab(tabId, userId)` and `hub.pushPermission(userId, tabId)`.

- [ ] **Step 1:** Test: Bob owns a tab and grants Carol control; Bob sends `tab.access.revoke`; Carol receives `tab.permissions` with `view`, and her next key press gets the error `forbidden`. A second case: Carol sending the message for Bob's tab gets `forbidden`.
- [ ] **Step 2:** Run it. Expected: FAIL with `invalid_message`.
- [ ] **Step 3:** Add the message. Allow it only for people who may answer requests on that tab today (the same check as `tab.access.respond`), and audit it as `tab.access.revoke`.
- [ ] **Step 4:** In the tab's menu, show the owner "Take back control" for each person they gave it to. Run all tests: PASS.

### Task 2.3: Old files and records are never removed

**Files:** Create `apps/server/src/cleanup.ts`, `apps/server/src/test/cleanup.test.ts`; Modify `config.ts`, `index.ts`, `.env.example`, `docs/deployment.md`

**Interfaces:** Produces `cleanup(now: number): { uploads: number; downloads: number; auditRows: number; tabRows: number }`

| Setting | Suggested default | Meaning |
|---|---|---|
| `UPLOAD_KEEP_DAYS` | `7` | uploads only exist to be handed to a page |
| `DOWNLOAD_KEEP_DAYS` | `0` (keep forever) | people expect their downloads to stay |
| `AUDIT_KEEP_DAYS` | `90` | who did what |

Records of closed tabs older than 30 days go too.

- [ ] **Step 1:** Tests: an 8-day-old upload is removed and a 6-day-old one stays; with `0` a 400-day-old download stays; a file modified in the last hour is never removed, whatever the setting; an open tab's record is never removed.
- [ ] **Step 2:** Run. Expected: FAIL, `cleanup.js` does not exist.
- [ ] **Step 3:** Implement it. Run it at startup and every 24 hours with an `unref`'d timer. Run all tests: PASS.

### Task 2.4: Signing in briefly freezes everyone, and the guessing limit can be dodged

**Files:** Modify `apps/server/src/auth/password.ts`, `apps/server/src/api/routes.ts`, `db.ts` callers; Test `password.test.ts`, `integration.test.ts`

Checking a password blocks the whole server while it runs. And with `TRUST_PROXY=true`, a visitor can invent a new address for each guess.

**Interfaces:** `verifyPassword(password, stored): Promise<boolean>` and `hashPassword(password): Promise<string>`, using async `scrypt`. `trust proxy` becomes `1`, so only the nearest proxy is believed.

- [ ] **Step 1:** Tests: a 1 ms timer fires while `verifyPassword` is running; with the proxy setting on, 15 wrong passwords that each carry a different made-up first `X-Forwarded-For` address, followed by the same real one, still end in `429`.
- [ ] **Step 2:** Run (both FAIL), implement, run all tests: PASS.

### Task 2.5: Three small server mistakes

**Files:** Modify `ws/hub.ts`, `browser/TabManager.ts`, `browser/BrowserManager.ts`; Test `integration.test.ts`

- [ ] **Step 1:** "Duplicate" gives the copy to the original owner. Test: Bob, with control of Alice's tab, duplicates it; `tab.created.openedBy` is Bob. Fix: pass the asking user into `action()`.
- [ ] **Step 2:** `input.ack` goes to everyone watching. Test: Carol, watching Bob's tab, receives no `input.ack` for Bob's keys. Fix: send it only to the connection that sent the event.
- [ ] **Step 3:** If only the control link drops, a second Chromium may start on the same profile. Test: close the CDP socket on purpose; the old process id has exited before a new one appears. Fix: `scheduleRestart` waits for `killProcess()` first.

---

## Phase 3 - Sound

**Status (2026-12-29): built and tested, also inside Docker.** Differences from the text below: no PulseAudio was needed; the sound tests live in `audio.test.ts` so they run in parallel; sound that falls more than 250 ms behind is skipped (not 400 ms), because a delay below the limit never goes away by itself. A review then added two things: pictures give way to sound on a slow link, and the speaker button disappears if the sound extension crashes. Still to do: listen by hand on a computer and a phone.

**Why:** videos and calls are silent today. This is the biggest thing missing.

**How it will work:** a small extension, built into Orbit, listens to one tab at a time and hands the sound to the server. The server sends it to people watching that tab who switched sound on. Nobody hears tabs they are not looking at.

**What was tested on 2026-12-23** (Chromium 147, Windows, headless):

- Two tabs playing different notes were captured separately, and a silent tab stayed silent.
- It works with no click only when Chromium starts with `--allowlisted-extension-id=<id>`. Without it, capture is refused.
- The picture stayed at 30 frames a second while sound was captured.
- `--mute-audio` makes the capture silent, so Orbit must never use that flag.
- **Not tested:** inside the Docker container, which has no sound card. That is the first step below.

**Why plain, uncompressed sound:** compressed sound needs browser features that only work over HTTPS, or extra network ports. Plain sound (48 kHz, stereo, 16-bit) works everywhere Orbit does and needs about 1.5 Mbps for each listener, next to about 9 Mbps for the picture. Silence is not sent.

### Task 3.1: Capture sound from a tab

**Files:**
- Create: `apps/server/audio-extension/` (`manifest.json`, `sw.js`, `offscreen.html`, `offscreen.js`, `worklet.js`)
- Create: `apps/server/src/browser/AudioManager.ts`
- Modify: `browser/extensions.ts`, `browser/BrowserManager.ts`, `runtime.ts`, `config.ts`, `Dockerfile`
- Test: `integration.test.ts`, `launchargs.test.ts`

**Interfaces:**
- Consumes: `extensionId(loadPath, manifestKey)` and `extensionArgs()` from `extensions.ts`
- Produces: `class AudioManager { attach(cdp): void; subscribe(tabId: string, sink: AudioSink): Promise<void>; unsubscribe(tabId: string, sinkId: string): void }` and `interface AudioSink { id: string; sendAudio(data: Uint8Array): void }`
- Produces: `config.audioEnabled` from `AUDIO_ENABLED`, default `true`

- [x] **Step 1: Check the container first.** Start the image with Docker, load the extension, play a tone and measure the peak level. If it is silent, add `pulseaudio` with a null output to the Dockerfile and measure again. Do not continue until the peak is above 0.
- [x] **Step 2:** Tests. `launchargs`: there is one `--load-extension` holding both the audio extension and the installed ones, and `--mute-audio` is absent. `integration`: with a page playing a 440 Hz tone, a subscriber gets samples with a peak above 0.1; a second, silent tab sends nothing; the extension appears in neither the tab list nor `listExtensions()`; after killing Chromium, samples arrive again.
- [x] **Step 3:** Run. Expected: FAIL, `AudioManager` does not exist.
- [x] **Step 4:** Build the extension. Permissions: `tabCapture`, `offscreen`, `debugger` (used only to match Chromium's tab number to Orbit's `targetId`). Give the manifest a fixed `key` so its id never changes, and no `externally_connectable`, so web pages cannot talk to it.
- [x] **Step 5:** Build `AudioManager`. Capture starts with the first listener and stops with the last. Sound reaches the server through a CDP binding named `__orbitAudio` on the offscreen page, in 40 ms pieces, so no new network door is opened. Stop sending after 500 ms of silence.
- [x] **Step 6:** Google Chrome itself may refuse `--load-extension`. If the extension does not load, log one warning and report `features.audio: false`. In CI, run the tests with Playwright's Chromium instead of Google Chrome, so this one is not skipped. Run all tests: PASS.

### Task 3.2: Send it to the right people

**Files:** Modify `packages/protocol/src/index.ts`, `apps/server/src/ws/hub.ts`; Test `protocol.test.ts`, `integration.test.ts`

**Interfaces:**
- Client message: `{ type: 'tab.audio', tabId, on: boolean }`
- `AUDIO_MAGIC = 0xca`; `encodeAudio(header: AudioHeader, pcm: Uint8Array): Uint8Array`; `decodeAudio(buf: ArrayBuffer)`; `AudioHeader = { tabId: string; seq: number; capturedAt: number }`
- `nextStart(now: number, playhead: number): number`, times in seconds
- `features.audio: boolean`

- [x] **Step 1:** Tests. Encode and decode give back the same bytes. `decodeFrame` returns `null` for a sound packet. `nextStart(10, 10.1) === 10.1` (on time); `nextStart(10, 9) === 10.12` (ran dry, so rebuild a 120 ms cushion); `nextStart(10, 10.6) === 10.12` (more than 400 ms behind, so skip forward). Someone who may not view a tab gets `forbidden`. Unsubscribing from the tab stops its sound.
- [x] **Step 2:** Run (FAIL), then implement. Drop sound for a connection whose `bufferedAmount` is over 256 KB. Run all tests: PASS.

### Task 3.3: The speaker button

**Files:** Create `apps/web/src/lib/audio.ts`; Modify `lib/socket.ts`, `components/Toolbar.tsx`, `App.tsx`; Test `e2e/browser.spec.ts`

**Interfaces:** `class TabAudio { start(tabId: string): void; stop(): void; push(header: AudioHeader, pcm: Uint8Array): void }`

- [x] **Step 1:** e2e test: the speaker button starts as "Turn sound on"; no `tab.audio` message is sent before a click; after a click its label is "Turn sound off"; switching tabs moves the sound to the new tab.
- [x] **Step 2:** Implement with `AudioContext` and `AudioBufferSourceNode`, timed by `nextStart`. Create the context inside the click, because browsers block sound until someone clicks. Sound is off by default, and each person controls only their own.
- [ ] **Step 3:** Listen by hand to a video for 10 minutes on a computer and a phone: no drift, no crackle. Then update "No audio" in `README.md`, `docs/decisions.md` and `docs/performance.md`.

---

## Phase 4 - Admin screens

**Why:** the server can already change roles, reset passwords and show the activity log, but there is no button for any of it.

### Task 4.1: Never lose the last admin

**Files:** Modify `apps/server/src/api/routes.ts`, `db.ts`; Test `integration.test.ts`

- [ ] **Step 1:** Test: with one admin, `PATCH /api/admin/users/<self>` with `{ role: 'user' }` returns `400 { error: 'last_admin' }` and the role stays `admin`; with two admins it succeeds.
- [ ] **Step 2:** Run (FAIL: 200), implement, run all tests: PASS.

### Task 4.2: Manage people

**Files:** Create `apps/web/src/components/AdminUsers.tsx` (moved out of `Admin.tsx`); Modify `lib/api.ts`, `Admin.tsx`; Test `e2e/browser.spec.ts`

**Interfaces:** `api.updateUser(userId, { role?, password? })`

- [ ] **Step 1:** e2e test: an admin changes a user to `viewer` from a dropdown, and that user's open page stops accepting typing without a reload; an admin sets a new password, and that user sees the sign-in page.
- [ ] **Step 2:** Add a role dropdown and a "Reset password" action to each person. Show the server's error text, including `last_admin`.

### Task 4.3: Change your own password, and see the activity log

**Files:** Create `components/AuditLog.tsx`, `components/ChangePassword.tsx`; Modify `Menu.tsx`, `Admin.tsx`, `lib/api.ts`, `api/routes.ts`; Test `integration.test.ts`

- [ ] **Step 1:** Test: `POST /api/auth/password` without the correct `currentPassword` returns `403` and changes nothing. Today it does not ask for it.
- [ ] **Step 2:** Implement that check, then add "Change password" to the menu for everyone and an "Activity" section to the Admin panel, newest first: time, person, action, tab.

---

## Phase 5 - Private spaces

**Why:** everyone shares one browser, so everyone shares its logins. If one person signs in to their email, everyone can open it. Spaces give a person or team their own logins, tabs, bookmarks and downloads.

**How it will work:** each space runs its own Chromium with its own profile folder.

Chromium has a lighter built-in option ("browser contexts") that uses less memory. It was tested and is not good enough: extensions and Orbit's sound cannot see into it. It also works like an incognito window, so its logins would be lost at every restart.

**The cost:** each running space needs its own memory, so a space should sleep when nobody is in it. Measure this first; it decides how many spaces a machine can hold.

**What changes in the code, in this order:**

1. **Measure.** Memory and CPU of 1, 2 and 4 Chromiums, each with 3 ordinary tabs, inside Docker.
2. **Settings per browser.** `BrowserManager`, `TabManager`, `Runtime` and `sessionCookies` read `config.profileDir`, `config.downloadDir`, `config.uploadDir` and `config.cdpPort` directly. Pass those in instead. Nothing changes for users.
3. **Database.** Add `spaces` and `space_members`, and a `space_id` on `tabs`, `bookmarks`, `history` and `session_cookies`. Existing data moves into a space called "Shared", so nobody loses anything.
4. **Many runtimes.** A `SpaceManager` starts, sleeps and stops one `Runtime` per space.
5. **Permissions.** Every message and route checks membership first. Tests must prove that a non-member cannot list, view, type in, download from or even learn the name of a space.
6. **Screen.** A space switcher above the tabs. `App.tsx` (1,100 lines) is split here, because its state becomes per-space.

**Questions for you before this gets its own detailed plan:**

- Are spaces for **each person**, for **teams**, or both?
- Can an **admin look inside** someone's private space? Suggested: they can delete it but not look, and people are told so.
- How many spaces should run at once on your machine, and how much memory does it have?

---

## Phase 6 - Lighter video

**Why:** the picture is sent as separate photos, about 9 Mbps per viewer at 1080p. That is fine at home or in an office, and heavy on mobile data. Real video needs much less, because it sends only what changed.

**How it could work:** the Phase 3 extension can capture a tab's picture as well as its sound, and send both by WebRTC, the technology video calls use.

**Why last:** it needs extra network ports opened in Docker, squeezing video costs the server CPU, and text can look softer. It may not be worth it on a LAN, where Orbit is mostly used.

**Do an experiment first, about one tab only.** Compare with today's stream on bandwidth, delay from click to picture, server CPU and text sharpness. Continue only if bandwidth falls by at least half and delay does not grow by more than 30 ms. Otherwise remove the unused `WEBRTC_ENABLED`, `STUN_SERVER` and `TURN_*` settings, which do nothing today.

---

## Also needs you

- **Licence:** the Docker image says MIT, but there is no `LICENSE` file. Add one if MIT is what you want.
