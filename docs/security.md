# Security

Threat model: **users may be untrusted, the LAN may be untrusted, and the pages
they browse are definitely untrusted.** The container is the isolation boundary
for the browser; authentication and authorization are the boundary for the API.

## The one that matters most: CDP is never exposed

Chromium's DevTools Protocol can read any cookie, execute arbitrary JavaScript in
any page, and read local files. Exposing it is equivalent to handing out a root
shell for the browser session.

```
client ──► authenticated REST/WebSocket ──► browser controller ──► CDP ──► Chromium
                                                            (127.0.0.1 only)
```

Structural, not merely configured:

- Chromium is launched with `--remote-debugging-address=127.0.0.1`.
- Chromium is a **child of the server process, in the same container**, so
  nothing outside that container can reach loopback.
- **The browser's own pages can**, and the port answers plain GETs, so Chromium is
  also launched with `--host-resolver-rules=MAP *:<port> ^NOTFOUND`: no page,
  redirect or script in it can connect to that port under any name or address.
  Verified in `integration.test.ts` ("the shared browser cannot reach its own
  debugging port").
- Port 9222 is not published, not in `EXPOSE`, and not on any Docker network.
- No route or message type forwards a raw CDP command **except** the DevTools
  proxy described below, which is disabled by default.
- `CDP_PORT=0` is supported (a free port is picked at each launch) so a fixed port
  cannot be squatted or guessed.

## DevTools (`DEVTOOLS_ENABLED`, off by default)

Chrome DevTools needs a real CDP channel, so this is the one feature that hands
one to a client. Be clear-eyed about what it grants: whoever opens it can run
arbitrary JavaScript in that page, read the page's cookies and storage, and see
every request it makes. In a *shared* browser that means access to whatever
accounts that page is signed into.

It is therefore constrained on four axes:

| | |
|---|---|
| **Disabled by default** | `DEVTOOLS_ENABLED=false`. With it off, both the frontend route and the socket return 403/404 - there is no path to reach it. |
| **Admins only** | Checked on the HTTP route *and* again on the WebSocket upgrade, before a byte reaches Chromium. A `user` with control of a tab gets 403. |
| **Page-scoped** | The proxy attaches to `/devtools/page/<targetId>`, never the browser endpoint. No `Target.*`, no `Browser.close`, no `Storage.getCookies` across every origin - one page only. The target id must belong to a tab this server tracks, so the parameter cannot be pointed elsewhere. |
| **Audited** | Every open writes `devtools.open` to `audit_events` with the user and tab, and logs at warn level. |

Chromium's debugging port still never leaves loopback: this server remains the
only thing that talks to it. What changed is that an authenticated admin can
borrow that channel for a single page, through an origin-checked, session-
authenticated socket.

The DevTools frontend is proxied from Chromium itself rather than vendored, so
it always matches the browser version. It is served with its own CSP (it needs
inline scripts and `eval`, which the application's own policy forbids) scoped to
this origin only - the app's CSP is not loosened.

**Recommendation:** leave it off unless you are debugging, and turn it off again
afterwards. It is a debugging tool, not an operating mode.

## Authentication

- **Passwords**: `scrypt` (N=32768, r=8, p=1, 64-byte key, 16-byte random salt),
  from Node's standard library. Format `scrypt$N$r$p$salt$hash`. Plaintext is
  never stored or logged.
- **Timing**: a login for a non-existent user still runs a full scrypt, so
  response time does not reveal whether an account exists. Comparison is
  `timingSafeEqual`.
- **Sessions**: server-side rows in SQLite. The cookie holds the session id plus
  an HMAC-SHA256 signature, so a forged or tampered cookie is rejected before any
  database lookup. `HttpOnly`, `SameSite=Lax`, `Secure` when `SECURE_COOKIES=1`.
  Sliding expiry refreshes at half the TTL; `SESSION_TTL_HOURS` bounds it.
- **Revocation**: deleting session rows. "Disconnect user" closes live sockets
  *and* deletes their sessions, so a reconnect cannot resume.
- **WebSocket**: authenticated at upgrade from the same cookie. No token in the
  URL - URLs end up in logs and proxy history.
- **Changing a password** asks for the current one and signs out every device.
  Everyone can see and end their own sessions; admins can end anyone's.
- **Login throttling**: 10 *failed* attempts per IP per minute → HTTP 429, for
  correct passwords too until the window passes. Failures are counted per account
  as well, (10 in 15 minutes), so guessing from many addresses is slowed too. An address
  the account has signed in from before is exempt, so strangers cannot lock its owner
  out there. (Docker Desktop shows every device as the same address, so there these
  limits and the device list cannot tell devices apart.) Only failures count: on a LAN
  everyone shares the router's address, so throttling successful logins would
  have colleagues locking each other out while doing nothing extra against
  guessing.

Bootstrap: the admin account is created from `ADMIN_USERNAME` / `ADMIN_PASSWORD`
**only when the user table is empty**, so an env var left in a shell history
cannot silently reset a live deployment's credentials.

## Authorization

Server-authoritative on every message and every route. The frontend hides
controls as a courtesy; it is never the check.

| Role | Can |
|---|---|
| `admin` | everything: tabs, users, grants, browser restart, cookie inspection, audit |
| `user` | view and control permitted tabs, create/close/rename tabs, see presence |
| `viewer` | view only - **input is refused server-side even if granted control**, and so is adding or removing shared bookmarks, downloads and uploads |

Changes to an account apply to sessions already open: a new role takes effect on
the next message, and a password change or sign-out closes the sockets it covers.

The last working admin cannot be demoted, paused or removed.

Every `/api` route and both WebSockets check the session themselves; a test walks
the route table so a new one cannot be added open. `/login`, `/browser` and `/admin`
redirect people to the page they may use, but that is a courtesy, not the check.
Open without a session: signing in, `/api/health` (status only), `/selftest` from the
server's own machine, and the built JS, CSS and font files.

Per-tab grants (`view` / `control` / `admin`) override the default for a `user`;
a `viewer` is capped at `view` regardless, so a mistaken grant cannot turn one
into a controller. Verified in `permissions.test.ts` and end to end in
`integration.test.ts` ("a viewer can watch but its input is refused
server-side").

### Tab ownership (`TAB_OWNERSHIP`, on by default)

A tab belongs to whoever opened it - the `+` button, or the click that opened the
popup, attributed by the input arbiter. The owner gets `admin` on that tab, so
they can hand control out; everyone else gets `view` until an explicit grant says
otherwise, and that includes closing and renaming it.

Requests for control are just messages: the asker sends `tab.access.request`, the
server delivers it to the owner's connections (or to admins when the owner is not
connected, so a request is always answerable), and only a tab admin's
`tab.access.respond` writes the grant. A pending request is suppressed for 30s so
nobody can spam the owner's screen. Both the request and the decision are audited.

Ownership restricts a tab that *has* an owner. A tab nobody claimed - one an
extension opened for itself, or a redirect that arrived with no attribution -
stays everybody's, so the person looking at it can close and rename it. The
attribution chain tries the requester, then whoever was last driving the tab that
opened it, then that tab's owner, and finally the only person who has been active
at all - that last step is skipped when two people have been, so it never guesses
between them.

Role admins keep `admin` on every tab: somebody has to be able to close a tab
whose owner has gone home.

### Private tabs

The owner of a tab, and only the owner, can make it private. Everyone else then gets
nothing about it: no name, address, picture, sound, cursor or presence. Admins are
told that it exists and whose it is, and can close it. Tabs opened from it, copies of
it and reopening it stay private, it survives a restart, and its addresses are kept
out of the shared history and the audit log.

Chromium's own history, downloads and settings pages never open in a tab, and
Ctrl+Shift+T goes through Orbit, because Chromium does not know whose tab it was.

It does not separate anything else: website logins, downloads, uploads and bookmarks
are shared by everyone, and an admin with server access or an installed extension can
still see inside the browser.

### Session cookies at rest (`PERSIST_SESSION_COOKIES`, off by default)

With it on, cookies that have no expiry are read over CDP just before the browser
is closed, encrypted with AES-256-GCM under a key derived from `SESSION_SECRET`
(scrypt), and written as one blob in the application database - then set back on
the next start. Only the count is ever logged, never a name, domain or value.

Two things to be clear about before turning it on:

- It **overrides what the site asked for.** A session cookie means "forget this
  when the browser closes"; this remembers it. That is the point - Orbit's browser
  is a shared machine people leave logged in, and a container restart is an
  operator action, not a user closing their browser - but it is a policy choice,
  which is why it is not the default.
- It puts credentials **at rest in a second place**. They are already on that
  volume inside Chromium's own encrypted store; this adds an encrypted copy next
  to it, under a key that lives in the same `.env`. Anyone who can read the volume
  and the environment can read either. Changing `SESSION_SECRET` makes the stash
  undecryptable, and it is then discarded rather than retried.

## Input validation

Every inbound message is parsed with the shared zod schema before anything else
looks at it: unknown types, bad tab-id shapes, out-of-range modifier bitmasks and
oversized payloads are rejected with `invalid_message`. Coordinates are clamped
to the tab viewport. `userId` is not a wire field - identity comes from the
session.

Navigation is restricted to `http(s)` plus `about:blank`. `file:`, `chrome:`,
`chrome-extension:`, `devtools:`, `view-source:` and `filesystem:` are refused
(`tabs.test.ts`), which keeps a remote user from pointing the shared browser at
the container filesystem or at Chromium's own settings.

The one `chrome-extension://` exception goes the other way round: the client
sends an **extension id** to `POST /api/extensions/:id/open` and the server
builds the URL from its own list of installed extensions. No client message can
carry that scheme, and an id that is not installed is a 404.

### Extensions

An extension runs inside the shared browser with the permissions its manifest
asks for, which means it can see every user's session. So:

- installing (zip upload or Web Store id) is **admin-only** and audited;
- nothing is signature-verified - a Web Store `.crx` is fetched, unwrapped and
  unpacked, and the trust boundary is the admin who asked for it;
- the extensions panel lists the permissions each one requests, and the whole
  feature is off unless `EXTENSIONS_ENABLED` is set;
- Chromium is launched with `--disable-extensions-except` pinned to exactly the
  installed set, so nothing left in the profile from an earlier run loads
  unnoticed.

Orbit also loads one extension of its own, `apps/server/audio-extension`, which
records tab sound. It is the only one allowed to record without a click
(`--allowlisted-extension-id`), it accepts no messages from pages or other
extensions, and it exposes no files to pages. Whoever may watch a tab may hear it.
`AUDIO_ENABLED=false` keeps it from loading at all.

## CSRF and origin

Browsers do not apply same-origin to WebSockets and do send cookies on
cross-site requests, so the server checks `Origin` itself:

- every state-changing REST request, and every WebSocket upgrade;
- allowed: same host, private-range/localhost/`.local` origins (this is a LAN
  product), plus anything in `TRUSTED_ORIGINS`;
- a missing `Origin` is allowed, because that means a non-browser client (curl,
  the benchmark) and CSRF requires a browser.

`SameSite=Lax` is the second layer.

## Response headers

`Content-Security-Policy` (`default-src 'self'`, no inline scripts, no external
origins), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer`, and HSTS when `SECURE_COOKIES=1`. The one CSP
exception is `/selftest`, which is served with `default-src 'none'` plus its own
inline script - it needs an animation loop and is allowed no network access
whatsoever.

## Files

- Uploads land only in `UPLOAD_DIR`; names are `basename`d and sanitised to
  `[A-Za-z0-9._-]`. `MAX_UPLOAD_MB` is enforced while streaming, not just from
  `Content-Length`.
- A page's file dialog can only be answered with files already in `UPLOAD_DIR` -
  it can never name an arbitrary container path.
- Downloads are confined to `DOWNLOAD_DIR` and served only to authenticated users,
  again via `basename` so `../` is inert.
- No host directory is mounted into the container. The only writable paths are
  the `browser-data` volume and two tmpfs mounts.

## Clipboard

Off unless `CLIPBOARD_ENABLED=1`. Page → client copies are delivered only to
users with **control** on that tab, never to viewers, and clipboard text is never
logged (the logger redacts `clipboard`, `text`, `token`, `password`, `cookie` and
friends by key name).

Paste is client-initiated: the viewer's own browser must grant clipboard read,
and the text is then inserted into the focused element of the page. Orbit never
reads a viewer's clipboard on its own, and the remote page cannot ask for it.

## Container hardening

From `docker-compose.yml`:

```yaml
security_opt: [no-new-privileges:true]
cap_drop: [ALL]
read_only: true
tmpfs: [/tmp, /home/browser]
init: true
deploy.resources.limits: { cpus: '4.0', memory: 4g }
```

Runs as uid 10001 (`browser`), never root. Root filesystem immutable; only the
data volume and two tmpfs mounts are writable. No Docker socket. Only port 3030
published.

**Chromium's own sandbox is disabled** (`--no-sandbox`), because the user
namespace it needs requires `SYS_ADMIN`, which would undo the capability
dropping above. The trade is deliberate: the *container* is the sandbox, and it
has no capabilities, an immutable filesystem, no host mounts and CPU/memory
caps. To run with Chromium's sandbox instead, set `CHROMIUM_SANDBOX=true` and
add `cap_add: [SYS_ADMIN]` - stronger in-browser isolation, weaker container
isolation. Note that a shared browser is a shared trust domain either way: one
user's tab can see another's cookies, exactly as tabs in a desktop browser do.

## Resource limits

`MAX_TABS` (20), `MAX_USERS` (50), `MAX_FPS` (30), `MAX_MESSAGE_RATE` (200/s per
connection), `MAX_UPLOAD_MB` (50), `BACKPRESSURE_BYTES` (256KB), plus the
container CPU/memory caps. Browser restarts are backed off exponentially and
abandoned after 8 failures, so a broken profile cannot become a restart loop.

## Logging

Structured JSON with `requestId`, `userId`, `tabId`, `browserId`, `sessionId`
where relevant. Passwords, hashes, tokens, cookies and clipboard/page content are
redacted by key name. Cookie *values* are never returned by any endpoint - the
admin view shows per-domain counts only. Failed logins log the attempted username
and IP; successful ones log the user id.

Audit table: logins (including failures), logouts, tab create/close,
permission grants and revocations, user management, browser restarts, cookie
clears, uploads. Input events are deliberately not audited - thousands of rows a
second with no forensic value. No page address is stored with
a person's name, except a bookmark they chose to share, the tabs that are open now,
and the last closed tab, so that it can be reopened. The shared history stores
addresses without saying who went there. Versions before 2027 also logged typed
addresses (`tab.navigate`); those entries stay in the database, but are never shown.

## Settings changed from the dashboard

Admins can change the settings listed in `apps/server/src/settings.ts`, and nothing
else: each value is checked, and passwords, secrets, trusted origins and paths are not
on the list. The port can be chosen there too, but only the person who starts Orbit on
its computer applies it, and only as a number from 1024 to 65535. They are saved in `/data/settings.env` and win over `.env`, which
the container cannot see or write. That includes `DEVTOOLS_ENABLED`, so it is a default
and not a lock: whoever has an admin account can turn DevTools on. The activity log
records which settings were changed and by whom, not their values.

## Before exposing this to the Internet

LAN-first is the default and the safe configuration. For Internet mode:

1. `SESSION_SECRET` from `openssl rand -hex 32`; strong admin password.
2. Terminate TLS at a reverse proxy; set `SECURE_COOKIES=1` and `TRUST_PROXY=1`.
3. Set `TRUSTED_ORIGINS` to your exact public origin - do not rely on the
   private-range default.
4. Put the proxy's own rate limiting in front of `/api/auth/login`.
5. Consider `DEFAULT_TAB_PERMISSION=view` so control is granted deliberately.
6. Remember what a shared browser is: everyone with control shares one cookie
   jar and can act as whoever is logged in inside it. Treat access to this
   service as access to every account that browser is signed into.

## Known limitations

- No MFA, no SSO, no password-reset flow (admins reset passwords).
- No end-to-end encryption inside the LAN: plain HTTP unless you add TLS.
- One shared Chromium means one shared cookie jar by design. Per-user isolation
  is a `Target.createBrowserContext` seam, documented but not implemented.
- mDNS answers A queries without full conflict resolution; another host claiming
  the same `.local` name would be a nuisance. It is optional and off by default
  in Compose.
- `--no-sandbox` as discussed above.
