/**
 * WebSocket hub: the only path from a browser client to the shared Chromium.
 *
 * Identity comes from the session cookie at upgrade time - a client's userId is
 * never read off the wire, so it cannot claim to be someone else. Every message
 * is validated with the shared zod schema and then authorized server-side before
 * it reaches a manager.
 */
import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import {
  ClientMessage,
  ERROR_MESSAGES,
  PROTOCOL_VERSION,
  colorForIndex,
  type BrowserState,
  type Cursor,
  type ErrorCode,
  type PresenceState,
  type ServerMessage,
  type TabInfo,
  type UserInfo,
} from '@orbit/protocol';
import { config } from '../config.js';
import { log } from '../log.js';
import { id } from '../ids.js';
import {
  audit,
  getUser,
  grantTab,
  isPrivateTab,
  lastClosedTab,
  recordVisit,
  setTabPrivate,
  touchUser,
  userColorIndex,
  type UserRow,
} from '../db.js';
import { sessionFromRequest } from '../auth/session.js';
import {
  canAdminTab,
  canCloseTab,
  canControlTab,
  canKnowTab,
  canRenameTab,
  canViewTab,
  effectivePermission,
  roleCan,
} from '../auth/permissions.js';
import { isOriginAllowed } from '../api/origin.js';
import { closeDevtoolsShutOut } from '../api/devtools.js';
import { isReopenChord } from '../browser/keymap.js';
import { viewportFor, type Tab } from '../browser/TabManager.js';
import type { Runtime } from '../runtime.js';
import type { FrameSink } from '../browser/StreamManager.js';

const HEARTBEAT_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 45_000;
const CURSOR_FLUSH_MS = 50; // 20Hz is plenty for a cursor overlay
const RECONNECT_GRACE_MS = 30_000;
const IDLE_AFTER_MS = 60_000;
/** How long a pending access request suppresses another prompt for the owner. */
const ACCESS_REQUEST_COOLDOWN_MS = 30_000;

class Connection implements FrameSink {
  readonly id = id('conn');
  readonly subscriptions = new Set<string>();
  closed = false;
  lastPongAt = Date.now();
  lastActivityAt = Date.now();
  clientSequence = -1;
  private tokens: number;
  private lastRefill = Date.now();
  private strikes = 0;

  constructor(
    readonly ws: WebSocket,
    /** Replaced by refreshUser when an admin changes the account mid-session. */
    public user: UserRow,
    readonly sessionId: string,
    readonly ip: string,
  ) {
    this.tokens = config.maxMessageRate;
  }

  get userId(): string {
    return this.user.id;
  }

  /** Token bucket. Returns false when the client is over its message budget. */
  allow(): boolean {
    const now = Date.now();
    this.tokens = Math.min(config.maxMessageRate, this.tokens + ((now - this.lastRefill) / 1000) * config.maxMessageRate);
    this.lastRefill = now;
    if (this.tokens < 1) {
      this.strikes++;
      return false;
    }
    this.tokens -= 1;
    return true;
  }
  get abusive(): boolean {
    return this.strikes > 50;
  }

  send(data: Uint8Array | ServerMessage): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    if (data instanceof Uint8Array) this.ws.send(data, { binary: true });
    else this.ws.send(JSON.stringify(data));
  }
  bufferedAmount(): number {
    return this.ws.bufferedAmount;
  }
  isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }
  fail(code: ErrorCode, tabId?: string): void {
    this.send({ type: 'error', code, message: ERROR_MESSAGES[code], ...(tabId ? { tabId } : {}) });
  }
}

export class Hub {
  private wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 });
  private connections = new Map<string, Connection>();
  /** userId -> when their last connection dropped, for the "reconnecting" state. */
  private recentlyGone = new Map<string, number>();
  private cursors = new Map<string, Map<string, Cursor>>();
  /** Last URL recorded in history per tab, to avoid counting one load twice. */
  private lastRecordedUrl = new Map<string, string>();
  /** "<tabId>:<userId>" -> when they last asked the owner for control. */
  private accessRequests = new Map<string, number>();
  private cursorDirty = new Set<string>();
  private timers: NodeJS.Timeout[] = [];
  private shuttingDown = false;

  constructor(private readonly rt: Runtime) {
    this.rt.tabs.on('tab.created', (tab) => {
      // Explicit creates carry their requester; anything else has to be worked out.
      const openedBy = tab.createdBy ?? this.whoOpened(tab.openerTabId);
      // Attribution is also ownership: a tab a link opened belongs to the person
      // who clicked the link, not to nobody.
      if (openedBy && !tab.createdBy) this.rt.tabs.claim(tab.tabId, openedBy);
      this.announceTab(tab, openedBy);
    });
    this.rt.tabs.on('popup.refused', (openerTabId: string | null) => {
      const who = this.whoOpened(openerTabId);
      for (const c of this.connections.values()) if (c.userId === who) c.fail('tab_limit');
    });
    this.rt.tabs.on('tab.closed', (tabId: string) => {
      this.rt.input.dropTab(tabId);
      void this.rt.streams.stop(tabId, 'tab closed');
      this.rt.audio.drop(tabId);
      this.cursors.delete(tabId);
      this.lastRecordedUrl.delete(tabId);
      for (const key of this.accessRequests.keys()) if (key.startsWith(`${tabId}:`)) this.accessRequests.delete(key);
      for (const c of this.connections.values()) c.subscriptions.delete(tabId);
      this.broadcast({ type: 'tab.closed', tabId }, (c) => canKnowTab(c.user, tabId));
    });
    this.rt.tabs.on('tab.updated', (tab) =>
      this.broadcast({ type: 'tab.updated', tab: this.rt.tabInfo(tab) }, (c) => canViewTab(c.user, tab.tabId)),
    );
    this.rt.tabs.on('tab.navigation', (tab) => {
      // History: one entry per URL, recorded when a tab actually lands somewhere
      // new. Guarded per tab so the several navigation events a single page load
      // produces do not each count as a visit.
      if (tab.url && this.lastRecordedUrl.get(tab.tabId) !== tab.url && !tab.loading) {
        this.lastRecordedUrl.set(tab.tabId, tab.url);
        // Everyone shares the history, so a private tab leaves nothing in it.
        if (!isPrivateTab(tab.tabId)) recordVisit(tab.url, tab.title);
      }
      this.broadcast(
        { type: 'tab.navigation', tabId: tab.tabId, url: tab.url, title: tab.title, loading: tab.loading },
        (c) => canViewTab(c.user, tab.tabId),
      );
    });
    this.rt.tabs.on('tab.resized', (tab) => {
      void this.rt.streams.restart(tab.tabId);
      // Without this the zoom readout only refreshes on the next unrelated tab
      // event, so the number and the picture change at different moments.
      this.broadcast({ type: 'tab.updated', tab: this.rt.tabInfo(tab) }, (c) => canViewTab(c.user, tab.tabId));
    });
    this.rt.tabs.on('tab.crashed', (tab) => {
      // The renderer is new after a reload, so the old screencast is gone.
      setTimeout(() => void this.rt.streams.restart(tab.tabId), 1500);
      this.broadcast({ type: 'error', code: 'page_crashed', message: ERROR_MESSAGES.page_crashed, tabId: tab.tabId }, (c) =>
        c.subscriptions.has(tab.tabId),
      );
    });
    this.rt.tabs.on('page.attached', (tab) => void this.rt.installPageHooks(tab));

    this.rt.browser.on('status', (status, message) => {
      this.broadcast({ type: 'browser.status', status, ...(message ? { message } : {}), restarts: this.rt.browser.restarts });
      if (status === 'running') this.broadcastState();
    });

    // Sound comes up a moment after the browser does, may not come up at all, and can break.
    this.rt.audio.on('availability', () => this.broadcastState());

    // Browser-originated notifications that need to reach humans.
    this.rt.on('file.chooser', (p) =>
      this.broadcast({ type: 'file.chooser', tabId: p.tabId, multiple: p.multiple, accept: p.accept }, (c) =>
        c.subscriptions.has(p.tabId) && canControlTab(c.user, p.tabId),
      ),
    );
    this.rt.on('download', (p) => this.broadcast({ type: 'download', ...p }));
    this.rt.on('clipboard', (p) =>
      this.broadcast({ type: 'clipboard.data', tabId: p.tabId, text: p.text }, (c) =>
        c.subscriptions.has(p.tabId) && canControlTab(c.user, p.tabId),
      ),
    );

    this.timers.push(setInterval(() => this.heartbeat(), HEARTBEAT_MS));
    this.timers.push(setInterval(() => this.flushCursors(), CURSOR_FLUSH_MS));
    if (config.metricsEnabled) this.timers.push(setInterval(() => this.pushMetrics(), 2000));
    for (const t of this.timers) t.unref();
  }

  /**
   * Who is behind a tab Chromium opened by itself, in order of how much we know:
   *
   * 1. whoever was just driving the tab that opened it;
   * 2. whoever owns the tab that opened it - a popup from your tab is yours even
   *    if you had not touched it for a while;
   * 3. failing that, the only person who has been active at all.
   *
   * Step 3 is what rescues a tab an extension opened for itself: there is no
   * opener and no requester, so without it the tab belongs to nobody and nobody's
   * view follows it. It is used only when exactly one person has been active, so
   * it never guesses between two people.
   */
  private whoOpened(openerTabId: string | null): string | null {
    const active = this.rt.input.recentActors();
    return (
      (openerTabId ? this.rt.input.lastActor(openerTabId) ?? this.rt.tabs.get(openerTabId)?.createdBy : null) ??
      (active.length === 1 ? active[0]! : null)
    );
  }

  // --- lifecycle -----------------------------------------------------------

  /**
   * Claim a websocket upgrade. Returns false, without touching the socket, when
   * the path belongs to someone else - the DevTools proxy also handles upgrades,
   * so exactly one handler must own each path.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (!req.url?.startsWith('/ws')) return false;
    this.onUpgrade(req, socket, head);
    return true;
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const deny = (code: number, why: string) => {
      log.warn('ws upgrade rejected', { why, url: req.url, ip: clientIp(req) });
      socket.write(`HTTP/1.1 ${code} ${code === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    // Browsers do not enforce same-origin on WebSockets, so the server must.
    if (!isOriginAllowed(req.headers.origin, req.headers.host)) return deny(403, 'origin not allowed');
    if (this.shuttingDown) return deny(503 as 403, 'shutting down');

    const session = sessionFromRequest(req);
    if (!session) return deny(401, 'no valid session');

    const distinctUsers = new Set([...this.connections.values()].map((c) => c.userId));
    if (!distinctUsers.has(session.user.id) && distinctUsers.size >= config.maxUsers) return deny(403, 'user limit');

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.onConnection(ws, session.user, session.sessionId, clientIp(req));
    });
  }

  private onConnection(ws: WebSocket, user: UserRow, sessionId: string, ip: string): void {
    const conn = new Connection(ws, user, sessionId, ip);
    this.connections.set(conn.id, conn);
    this.recentlyGone.delete(user.id);
    const clog = log.child({ userId: user.id, username: user.username, sessionId });
    clog.info('user connected', { connId: conn.id, ip });
    audit('user.connect', { userId: user.id, detail: { ip } });

    ws.on('pong', () => {
      conn.lastPongAt = Date.now();
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return conn.fail('invalid_message'); // clients never send binary
      this.onMessage(conn, data.toString('utf8'));
    });
    ws.on('close', () => this.onClose(conn));
    ws.on('error', (err) => clog.warn('ws error', { err }));

    conn.send({
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      self: this.userInfo(user, 'online'),
      serverTime: Date.now(),
      state: this.state(user),
    });
    this.broadcastPresence();
  }

  private onClose(conn: Connection): void {
    // A lost connection is dropped by the heartbeat, and closes once more after that.
    if (conn.closed) return;
    conn.closed = true;
    this.connections.delete(conn.id);
    this.rt.streams.unsubscribeAll(conn.id);
    this.rt.audio.unsubscribeAll(conn.id);
    for (const tabId of conn.subscriptions) {
      this.dropCursor(tabId, conn.userId);
      this.broadcastTabViewers(tabId);
    }
    const stillHere = [...this.connections.values()].some((c) => c.userId === conn.userId);
    if (!stillHere) {
      this.recentlyGone.set(conn.userId, Date.now());
      touchUser(conn.userId, null);
    }
    log.info('user disconnected', { userId: conn.userId, connId: conn.id, stillConnected: stillHere });
    audit('user.disconnect', { userId: conn.userId });
    this.broadcastPresence();
  }

  // --- messages ------------------------------------------------------------

  private onMessage(conn: Connection, raw: string): void {
    if (!conn.allow()) {
      conn.fail('rate_limited');
      if (conn.abusive && conn.ws.readyState === WebSocket.OPEN) {
        log.warn('closing abusive connection', { userId: conn.userId, connId: conn.id });
        conn.ws.close(1008, 'rate limit');
      }
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return conn.fail('invalid_message');
    }
    const result = ClientMessage.safeParse(parsed);
    if (!result.success) {
      log.debug('rejected malformed message', { userId: conn.userId, issue: result.error.issues[0]?.message });
      return conn.fail('invalid_message');
    }
    const msg = result.data;
    conn.lastActivityAt = Date.now();

    try {
      this.route(conn, msg);
    } catch (err) {
      const code = errorCode(err);
      if (code === 'internal') log.error('message handler failed', { userId: conn.userId, type: msg.type, err: err as Error });
      conn.fail(code, 'tabId' in msg ? msg.tabId : undefined);
    }
  }

  /**
   * Failure path for async handlers. An unmapped error is a server bug, so it is
   * logged in full server-side while the client only ever sees a stable code.
   */
  private failAsync(conn: Connection, err: unknown, type: string, tabId?: string): void {
    const code = errorCode(err);
    if (code === 'internal') log.error('handler failed', { userId: conn.userId, type, tabId, err: err as Error });
    else log.debug('handler rejected', { userId: conn.userId, type, tabId, code });
    conn.fail(code, tabId);
  }

  /**
   * Attach a connection to a tab's stream.
   *
   * Retries once through a browser restart: the tab still exists but its CDP
   * session is rebuilt asynchronously, so a subscribe landing in that window
   * would otherwise fail permanently and leave the user staring at a dead
   * viewport until they clicked another tab.
   */
  private async subscribe(conn: Connection, msg: Extract<ClientMessage, { type: 'tab.subscribe' }>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        this.rt.tabs.require(msg.tabId);
        conn.subscriptions.add(msg.tabId);
        touchUser(conn.userId, msg.tabId);
        /**
         * Only the first subscriber shapes the tab. Later joiners scale the frame
         * locally instead: reshaping a tab under someone who is working in it
         * would move the page around for no reason of their own.
         *
         * viewportFor is the single rule - PIN_VIEWPORT, the limits, the screen
         * size and the 16px grid all live there, so subscribe and resize cannot
         * come to different answers about the same window.
         */
        if (this.rt.streams.subscriberCount(msg.tabId) === 0) {
          const size = viewportFor({ width: msg.width, height: msg.height });
          await this.rt.tabs.resize(msg.tabId, size.width, size.height);
        }
        // Asked again, because the owner can turn the tab private during any of
        // the waits above, and nothing after this line would stop the picture.
        if (!canViewTab(conn.user, msg.tabId)) throw new Error('forbidden');
        const { width, height } = await this.rt.streams.subscribe(msg.tabId, conn);
        conn.send({ type: 'stream.started', tabId: msg.tabId, width, height });
        conn.send({
          type: 'tab.permissions',
          tabId: msg.tabId,
          permission: effectivePermission(conn.user, msg.tabId),
        });
        this.broadcastTabViewers(msg.tabId);
        this.broadcastPresence();
        return;
      } catch (err) {
        if (!canViewTab(conn.user, msg.tabId)) conn.subscriptions.delete(msg.tabId);
        if (attempt >= 1 || errorCode(err) !== 'browser_unavailable') throw err;
        log.info('subscribe arrived during browser recovery - waiting', { tabId: msg.tabId, userId: conn.userId });
        await this.rt.browser.waitUntilReady(20_000);
      }
    }
  }

  private route(conn: Connection, msg: ClientMessage): void {
    switch (msg.type) {
      case 'ping':
        return conn.send({ type: 'pong', ...(msg.t !== undefined ? { t: msg.t } : {}), serverTime: Date.now() });

      case 'input.mouse':
      case 'input.keyboard':
      case 'input.text':
      case 'input.touch': {
        if (!canControlTab(conn.user, msg.tabId)) {
          // Logged because "my clicks do nothing" is otherwise invisible: the
          // client only sees a generic refusal.
          log.debug('input denied', {
            userId: conn.userId,
            role: conn.user.role,
            tabId: msg.tabId,
            type: msg.type,
            effective: effectivePermission(conn.user, msg.tabId),
          });
          return conn.fail('forbidden', msg.tabId);
        }
        this.rt.tabs.require(msg.tabId);
        if (msg.type === 'input.keyboard' && isReopenChord(msg)) {
          if (msg.event === 'keydown' && !msg.repeat) this.reopen(conn);
          return;
        }
        const accepted = this.rt.input.submit(msg, conn.userId, conn.id);
        if (!accepted) log.debug('duplicate input dropped', { userId: conn.userId, eventId: msg.eventId });
        return;
      }

      case 'cursor': {
        if (!canViewTab(conn.user, msg.tabId)) return conn.fail('forbidden', msg.tabId);
        const perTab = this.cursors.get(msg.tabId) ?? new Map<string, Cursor>();
        this.cursors.set(msg.tabId, perTab);
        perTab.set(conn.userId, {
          userId: conn.userId,
          displayName: conn.user.display_name,
          color: colorForIndex(userColorIndex(conn.userId)),
          x: msg.x,
          y: msg.y,
          active: msg.active,
          at: Date.now(),
        });
        this.cursorDirty.add(msg.tabId);
        return;
      }

      case 'tab.subscribe': {
        if (!canViewTab(conn.user, msg.tabId)) return conn.fail('forbidden', msg.tabId);
        void this.subscribe(conn, msg).catch((err) => this.failAsync(conn, err, msg.type, msg.tabId));
        return;
      }

      case 'tab.unsubscribe': {
        conn.subscriptions.delete(msg.tabId);
        this.rt.streams.unsubscribe(msg.tabId, conn.id);
        this.rt.audio.unsubscribe(msg.tabId, conn.id);
        this.dropCursor(msg.tabId, conn.userId);
        conn.send({ type: 'stream.stopped', tabId: msg.tabId, reason: 'unsubscribed' });
        this.broadcastTabViewers(msg.tabId);
        return;
      }

      case 'tab.audio': {
        if (!msg.on) return this.rt.audio.unsubscribe(msg.tabId, conn.id);
        if (!config.audioEnabled) return conn.fail('feature_disabled', msg.tabId);
        if (!canViewTab(conn.user, msg.tabId)) return conn.fail('forbidden', msg.tabId);
        // While the browser restarts no tab exists; the request is kept until they do.
        if (this.rt.browser.isReady && !this.rt.tabs.get(msg.tabId)) return conn.fail('tab_not_found', msg.tabId);
        void this.rt.audio
          .subscribe(msg.tabId, conn)
          .catch((err) => this.failAsync(conn, err, msg.type, msg.tabId));
        return;
      }

      case 'tab.create': {
        if (!roleCan(conn.user.role, 'tab.create')) return conn.fail('forbidden');
        void this.rt.tabs
          .createTab({ url: msg.url ?? null, label: msg.label ?? null, createdBy: conn.userId, private: msg.private })
          .catch((err) => this.failAsync(conn, err, msg.type));
        return;
      }

      /** The owner's alone: an admin can close a private tab, not open it up. */
      case 'tab.private': {
        const tab = this.rt.tabs.get(msg.tabId);
        if (!tab) return conn.fail('tab_not_found', msg.tabId);
        if (tab.createdBy !== conn.userId) return conn.fail('forbidden', msg.tabId);
        return this.setPrivate(tab, conn.userId, msg.on);
      }

      case 'tab.close': {
        // Closing someone's tab is not a lesser act than typing in it - but a
        // tab nobody owns belongs to whoever is looking at it. See canCloseTab.
        if (!canCloseTab(conn.user, msg.tabId, this.rt.tabs.get(msg.tabId)?.createdBy ?? null))
          return conn.fail('forbidden', msg.tabId);
        audit('tab.close', { userId: conn.userId, tabId: msg.tabId });
        void this.rt.tabs.close(msg.tabId).catch((err) => this.failAsync(conn, err, msg.type, msg.tabId));
        return;
      }

      case 'tab.navigate': {
        if (!canControlTab(conn.user, msg.tabId)) return conn.fail('forbidden', msg.tabId);
        audit('tab.navigate', { userId: conn.userId, tabId: msg.tabId, detail: isPrivateTab(msg.tabId) ? { private: true } : { url: msg.url.slice(0, 200) } });
        void this.rt.tabs.navigate(msg.tabId, msg.url).catch((err) => this.failAsync(conn, err, msg.type, msg.tabId));
        return;
      }

      case 'tab.action': {
        if (!canControlTab(conn.user, msg.tabId)) return conn.fail('forbidden', msg.tabId);
        void this.rt.tabs.action(msg.tabId, msg.action).catch((err) => this.failAsync(conn, err, msg.type, msg.tabId));
        return;
      }

      case 'tab.rename': {
        // The label is part of how the owner organises their own tabs.
        if (!canRenameTab(conn.user, msg.tabId, this.rt.tabs.get(msg.tabId)?.createdBy ?? null))
          return conn.fail('forbidden', msg.tabId);
        this.rt.tabs.rename(msg.tabId, msg.label);
        return;
      }

      case 'tab.reopen': {
        this.reopen(conn);
        return;
      }

      /**
       * "Let me drive this tab." Delivered to the tab's owner - on whatever tab
       * they happen to be looking at, so a request is never missed - and to
       * admins when the owner is not connected, so it is always answerable.
       */
      case 'tab.access.request': {
        if (!canViewTab(conn.user, msg.tabId)) return conn.fail('forbidden', msg.tabId);
        if (!roleCan(conn.user.role, 'input.send')) return conn.fail('forbidden', msg.tabId);
        const tab = this.rt.tabs.get(msg.tabId);
        if (!tab) return conn.fail('tab_not_found', msg.tabId);
        if (canControlTab(conn.user, msg.tabId)) return; // already has it
        if (!tab.createdBy) return conn.fail('forbidden', msg.tabId); // nobody to ask

        // One live request per person per tab: asking again inside the window is
        // a no-op rather than another prompt in the owner's face.
        const key = `${msg.tabId}:${conn.userId}`;
        const previous = this.accessRequests.get(key);
        if (previous && Date.now() - previous < ACCESS_REQUEST_COOLDOWN_MS) return;
        this.accessRequests.set(key, Date.now());

        const request: ServerMessage = {
          type: 'tab.access.requested',
          tabId: msg.tabId,
          userId: conn.userId,
          displayName: conn.user.display_name || conn.user.username,
          at: Date.now(),
        };
        const owner = tab.createdBy;
        const reached = this.broadcast(request, (c) => c.userId === owner);
        if (reached === 0) this.broadcast(request, (c) => c.user.role === 'admin');
        audit('tab.access.request', { userId: conn.userId, tabId: msg.tabId, detail: { owner } });
        return;
      }

      /** The owner's answer. Granting writes a real per-tab grant. */
      case 'tab.access.respond': {
        if (!canAdminTab(conn.user, msg.tabId)) return conn.fail('forbidden', msg.tabId);
        this.accessRequests.delete(`${msg.tabId}:${msg.userId}`);
        if (msg.grant) grantTab(msg.tabId, msg.userId, 'control');
        audit(msg.grant ? 'tab.access.granted' : 'tab.access.denied', {
          userId: conn.userId,
          tabId: msg.tabId,
          detail: { to: msg.userId },
        });
        const byDisplayName = conn.user.display_name || conn.user.username;
        this.broadcast(
          { type: 'tab.access.decided', tabId: msg.tabId, granted: msg.grant, byDisplayName },
          (c) => c.userId === msg.userId,
        );
        this.pushPermission(msg.userId, msg.tabId);
        return;
      }

      case 'context.probe': {
        if (!canViewTab(conn.user, msg.tabId)) return conn.fail('forbidden', msg.tabId);
        void this.rt
          .probeContext(msg.tabId, msg.x, msg.y)
          .then((info) => conn.send({ type: 'context.info', tabId: msg.tabId, ...info }))
          .catch(() => conn.send({ type: 'context.info', tabId: msg.tabId, link: null, image: null, selection: '' }));
        return;
      }

      case 'tab.zoom': {
        if (!canControlTab(conn.user, msg.tabId)) return conn.fail('forbidden', msg.tabId);
        // The viewport is shared, so this changes the view for everyone on the tab.
        void this.rt.tabs.setZoom(msg.tabId, msg.zoom).catch((err) => this.failAsync(conn, err, msg.type, msg.tabId));
        return;
      }

      case 'tab.resize': {
        if (!canControlTab(conn.user, msg.tabId)) return conn.fail('forbidden', msg.tabId);
        // Through the same rule as subscribe. This used to pass the client's raw
        // window size straight through, which silently overrode PIN_VIEWPORT and
        // made the resolution depend on which message arrived last.
        const size = viewportFor({ width: msg.width, height: msg.height });
        void this.rt.tabs
          .resize(msg.tabId, size.width, size.height)
          .catch((err) => this.failAsync(conn, err, msg.type, msg.tabId));
        return;
      }

      case 'clipboard.write': {
        if (!config.clipboardEnabled) return conn.fail('feature_disabled', msg.tabId);
        if (!canControlTab(conn.user, msg.tabId)) return conn.fail('forbidden', msg.tabId);
        const tab = this.rt.tabs.require(msg.tabId);
        this.rt.input.insertText(tab, msg.text);
        return;
      }

      case 'file.chooser.respond': {
        if (!config.uploadsEnabled) return conn.fail('feature_disabled', msg.tabId);
        if (!canControlTab(conn.user, msg.tabId)) return conn.fail('forbidden', msg.tabId);
        void this.rt.respondToFileChooser(msg.tabId, msg.files).catch((err) => this.failAsync(conn, err, msg.type, msg.tabId));
        return;
      }
    }
  }

  // --- private tabs ---------------------------------------------------------

  /**
   * What one person may be told about a tab: everything, nothing, or - for an
   * admin and somebody else's private tab - only that it is there and whose.
   */
  private tabInfoFor(user: UserRow, tab: Tab): TabInfo | null {
    const info = this.rt.tabInfo(tab);
    if (canViewTab(user, tab.tabId)) return info;
    if (!canKnowTab(user, tab.tabId)) return null;
    return {
      ...info,
      targetId: '',
      label: null,
      url: '',
      title: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      viewers: [],
    };
  }

  private announceTab(tab: Tab, openedBy: string | null, to: (c: Connection) => boolean = () => true): void {
    for (const c of this.connections.values()) {
      const info = to(c) && this.tabInfoFor(c.user, tab);
      if (info) c.send({ type: 'tab.created', tab: info, openedBy });
    }
  }

  /** The last closed tab this person may have back. */
  private reopen(conn: Connection): void {
    if (!roleCan(conn.user.role, 'tab.create')) return conn.fail('forbidden');
    const closed = lastClosedTab(conn.userId);
    if (!closed) return;
    void this.rt.tabs
      .createTab({ url: closed.url, label: closed.label, createdBy: conn.userId, private: !!closed.private })
      .catch((err) => this.failAsync(conn, err, 'tab.reopen'));
  }

  private setPrivate(tab: Tab, ownerId: string, on: boolean): void {
    const { tabId } = tab;
    if (isPrivateTab(tabId) === on) return;
    setTabPrivate(tabId, ownerId, on);
    audit('tab.private', { userId: ownerId, tabId, detail: { on } });
    if (on) {
      for (const c of this.connections.values()) {
        if (canViewTab(c.user, tabId)) continue;
        c.subscriptions.delete(tabId);
        this.rt.streams.unsubscribe(tabId, c.id);
        this.rt.audio.unsubscribe(tabId, c.id);
        this.dropCursor(tabId, c.userId);
        // To everyone else it is as if the tab closed, so their view moves on.
        c.send({ type: 'tab.closed', tabId });
      }
      closeDevtoolsShutOut();
      for (const key of this.accessRequests.keys()) if (key.startsWith(`${tabId}:`)) this.accessRequests.delete(key);
    }
    this.announceTab(tab, null, (c) => c.userId !== ownerId);
    this.broadcastTabViewers(tabId);
    this.broadcastPresence();
  }

  // --- presence & broadcast ------------------------------------------------

  private userInfo(user: UserRow, state: PresenceState): UserInfo {
    const conns = [...this.connections.values()].filter((c) => c.userId === user.id);
    const lastActivity = Math.max(0, ...conns.map((c) => c.lastActivityAt));
    const currentTabId = conns.flatMap((c) => [...c.subscriptions])[0] ?? user.last_tab_id ?? null;
    return {
      userId: user.id,
      username: user.username,
      displayName: user.display_name,
      role: user.role,
      color: colorForIndex(userColorIndex(user.id)),
      state,
      currentTabId,
      lastActivityAt: lastActivity || Date.now(),
    };
  }

  presence(): UserInfo[] {
    const out = new Map<string, UserInfo>();
    for (const conn of this.connections.values()) {
      const idle = Date.now() - conn.lastActivityAt > IDLE_AFTER_MS;
      out.set(conn.userId, this.userInfo(conn.user, idle ? 'idle' : 'online'));
    }
    // Users whose socket dropped seconds ago are "reconnecting", not gone: this
    // is what stops a wifi blip from flashing everyone out of the user list.
    for (const [userId, at] of this.recentlyGone) {
      if (Date.now() - at > RECONNECT_GRACE_MS) {
        this.recentlyGone.delete(userId);
        continue;
      }
      if (out.has(userId)) continue;
      const user = getUser(userId);
      if (user) out.set(userId, this.userInfo(user, 'reconnecting'));
    }
    return [...out.values()];
  }

  /** The browser as one person may see it. With nobody named, only what anyone may. */
  state(user?: UserRow): BrowserState {
    return {
      browserId: this.rt.browser.browserId,
      status: this.rt.browser.status,
      startedAt: this.rt.browser.startTime,
      restarts: this.rt.browser.restarts,
      tabs: this.rt.tabs.list().flatMap((t) => {
        if (user) return this.tabInfoFor(user, t) ?? [];
        return isPrivateTab(t.tabId) ? [] : this.rt.tabInfo(t);
      }),
      users: this.presenceFor(user),
      limits: { maxTabs: config.maxTabs, maxUsers: config.maxUsers, maxFps: config.maxFps },
      features: {
        audio: this.rt.audio.available,
        clipboard: config.clipboardEnabled,
        downloads: config.downloadsEnabled,
        uploads: config.uploadsEnabled,
        webrtc: config.webrtcEnabled,
        devtools: config.devtoolsEnabled,
      },
    };
  }

  /** Returns the number of connections the message actually went to. */
  broadcast(msg: ServerMessage, filter?: (c: Connection) => boolean): number {
    let sent = 0;
    for (const conn of this.connections.values()) {
      if (filter && !filter(conn)) continue;
      conn.send(msg);
      sent++;
    }
    return sent;
  }

  private broadcastState(): void {
    for (const c of this.connections.values()) c.send({ type: 'state', state: this.state(c.user) });
  }

  /** Who is here, without saying who is on a tab this person may not see. */
  private presenceFor(user: UserRow | undefined, all = this.presence()): UserInfo[] {
    return all.map((u) =>
      u.currentTabId && (user ? !canViewTab(user, u.currentTabId) : isPrivateTab(u.currentTabId))
        ? { ...u, currentTabId: null }
        : u,
    );
  }

  broadcastPresence(): void {
    const all = this.presence();
    for (const c of this.connections.values()) c.send({ type: 'presence', users: this.presenceFor(c.user, all) });
  }

  private broadcastTabViewers(tabId: string): void {
    const tab = this.rt.tabs.get(tabId);
    if (!tab) return;
    this.broadcast({ type: 'tab.updated', tab: this.rt.tabInfo(tab) }, (c) => canViewTab(c.user, tabId));
  }

  /** Cursors are batched: one message per tab per tick, not one per mousemove. */
  private flushCursors(): void {
    for (const tabId of this.cursorDirty) {
      const perTab = this.cursors.get(tabId);
      if (!perTab) continue;
      for (const [userId, cur] of perTab) if (Date.now() - cur.at > 10_000) perTab.delete(userId);
      const cursors = [...perTab.values()];
      this.broadcast({ type: 'cursors', tabId, cursors }, (c) => c.subscriptions.has(tabId));
    }
    this.cursorDirty.clear();
  }

  private dropCursor(tabId: string, userId: string): void {
    const perTab = this.cursors.get(tabId);
    if (perTab?.delete(userId)) this.cursorDirty.add(tabId);
  }

  /** Ack for latency measurement; see docs/performance.md. */
  onInputDispatched(r: { eventId: string; tabId: string; serverReceiveTime: number; dispatchedAt: number; queueDepth: number }): void {
    this.broadcast({ type: 'input.ack', ...r }, (c) => c.subscriptions.has(r.tabId));
  }

  private pushMetrics(): void {
    const metrics = this.rt.metrics.snapshot(this.connections.size);
    this.broadcast({ type: 'metrics', metrics }, (c) => c.user.role === 'admin');
  }

  private heartbeat(): void {
    for (const conn of this.connections.values()) {
      if (Date.now() - conn.lastPongAt > HEARTBEAT_TIMEOUT_MS) {
        log.warn('heartbeat timeout - terminating ghost connection', { userId: conn.userId, connId: conn.id });
        conn.ws.terminate();
        this.onClose(conn);
        continue;
      }
      if (conn.ws.readyState === WebSocket.OPEN) conn.ws.ping();
    }
    this.broadcastPresence();
  }

  connectionCount(): number {
    return this.connections.size;
  }

  /**
   * Tell one user what they may now do on a tab, so their client changes without
   * a reconnect or a re-subscribe. Worked out per person rather than passed in:
   * the grant that was written is not always the permission that results.
   */
  pushPermission(userId: string, tabId: string): void {
    for (const c of this.connections.values())
      if (c.userId === userId)
        c.send({ type: 'tab.permissions', tabId, permission: effectivePermission(c.user, tabId) });
  }

  /**
   * An account changed under a live session. Connections hold the user they
   * signed in as, and every permission check reads it from there - so without
   * this a demoted admin stays an admin until they happen to reconnect.
   */
  refreshUser(userId: string): void {
    const user = getUser(userId);
    if (!user) return;
    for (const c of this.connections.values()) {
      if (c.userId !== userId) continue;
      c.user = user;
      for (const tabId of c.subscriptions)
        c.send({ type: 'tab.permissions', tabId, permission: effectivePermission(user, tabId) });
      // Becoming an admin, or stopping being one, changes which tabs they hear of.
      c.send({ type: 'state', state: this.state(user) });
    }
    closeDevtoolsShutOut();
    this.broadcastPresence();
  }

  /** Sign-ins with a window open right now. */
  connectedSessions(): Set<string> {
    return new Set([...this.connections.values()].map((c) => c.sessionId));
  }

  /** Cut every socket of a user whose sessions are gone. */
  disconnectUser(userId: string, reason = 'disconnected by administrator'): number {
    return this.disconnect((c) => c.userId === userId, reason);
  }

  /** Cut the sockets one sign-in opened, leaving the user's other devices alone. */
  disconnectSession(sessionId: string): number {
    return this.disconnect((c) => c.sessionId === sessionId, 'signed out');
  }

  private disconnect(match: (c: Connection) => boolean, reason: string): number {
    closeDevtoolsShutOut();
    let n = 0;
    for (const conn of [...this.connections.values()]) {
      if (!match(conn)) continue;
      conn.send({ type: 'error', code: 'forbidden', message: reason });
      conn.ws.close(1000, 'administrator');
      n++;
    }
    return n;
  }

  async shutdown(reason: string): Promise<void> {
    this.shuttingDown = true;
    for (const t of this.timers) clearInterval(t);
    this.broadcast({ type: 'server.shutdown', reason });
    await new Promise((r) => setTimeout(r, 150)); // let the notice flush
    for (const conn of this.connections.values()) conn.ws.close(1001, 'server shutting down');
    this.connections.clear();
  }
}

function clientIp(req: IncomingMessage): string {
  if (config.trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/** Managers throw bare Error(code) strings; map them to protocol error codes. */
export function errorCode(err: unknown): ErrorCode {
  const m = err instanceof Error ? err.message : String(err);
  const known = ['unauthorized', 'forbidden', 'tab_not_found', 'tab_limit', 'user_limit', 'browser_unavailable', 'navigation_blocked', 'feature_disabled', 'rate_limited', 'invalid_message'] as const;
  if ((known as readonly string[]).includes(m)) return m as ErrorCode;
  /**
   * Chromium's way of saying the page is gone.
   *
   * Losing a race with a close is not an internal failure - it is the tab not
   * being there any more, which is a thing the user can understand. Found by the
   * stress harness: subscribing to a tab as it closed logged an error and told
   * the client "something went wrong on the server".
   */
  if (/Session with given id not found|No target with given id|Target closed/i.test(m)) return 'tab_not_found';
  return 'internal';
}
