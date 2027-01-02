/**
 * The admin dashboard, at /admin.
 *
 * Every action here is also checked by the server - this page is a convenience,
 * not the security boundary.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { BrowserState, ServerMetrics, TabInfo } from '@orbit/protocol';
import { api, explain, type Activity, type AuditEvent, type Person, type SelfUser } from '../lib/api';
import { BrowserSocket } from '../lib/socket';
import { reduce } from '../lib/state';
import { ChangePassword, Devices } from './Account';
import { Overview } from './Overview';
import { Settings } from './Settings';
import { Avatar, EASE, Head, Icon, Mark, SureButton, hiddenFrom, reducedMotion, tabName, when, type IconName } from './ui';

const PAGES: [id: string, title: string, icon: IconName][] = [
  ['overview', 'Overview', 'home'],
  ['people', 'People', 'users'],
  ['tabs', 'Tabs', 'tabs'],
  ['activity', 'Activity', 'pulse'],
  ['security', 'Security', 'shield'],
  ['browser', 'Browser', 'globe'],
  ['settings', 'Settings', 'gear'],
];
/** Two seconds apart, so a minute and a half. */
const SAMPLES = 45;

const pageFromHash = () => Math.max(0, PAGES.findIndex(([id]) => `#${id}` === location.hash));

/** What every page needs: who and what is there, and a way to act on it. */
interface Shared {
  self: SelfUser;
  state: BrowserState;
  people: Person[];
  activity: Activity | null;
  act: (work: Promise<unknown>, done: string) => Promise<boolean>;
  closeTab: (tabId: string) => void;
}

export function Dashboard({ self }: { self: SelfUser }) {
  const socket = useMemo(() => new BrowserSocket(), []);
  const [state, setState] = useState<BrowserState | null>(null);
  const [samples, setSamples] = useState<ServerMetrics[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  const [activity, setActivity] = useState<Activity | null>(null);
  const [toast, setToast] = useState('');
  const [page, setPage] = useState(pageFromHash);
  const [online, setOnline] = useState(true);
  /** Tabs this window asked to close, until the server says they are. */
  const closing = useRef(new Set<string>());

  useEffect(() => {
    const offStatus = socket.onStatus((s) => {
      if (s === 'unauthorized') location.assign('/login?next=/admin');
      setOnline(s !== 'reconnecting' && s !== 'closed');
    });
    const offMessage = socket.onMessage((msg) => {
      setState((s) => reduce(s, msg));
      if (msg.type === 'metrics') setSamples((s) => [...s, msg.metrics].slice(-SAMPLES));
      if (msg.type === 'tab.closed' && closing.current.delete(msg.tabId)) setToast('Tab closed');
      if (msg.type === 'error') setToast(msg.message);
    });
    socket.connect();
    return () => {
      offStatus();
      offMessage();
      socket.close();
    };
  }, [socket]);

  const load = useCallback(() => {
    void api.users().then((r) => setPeople(r.users)).catch((err) => setToast(explain(err)));
    void api.activity().then(setActivity).catch(() => {});
  }, []);
  // Whenever someone comes or goes, and once a minute so the timeline moves on.
  const here = state?.users.map((u) => u.userId + u.role).join();
  useEffect(() => {
    load();
    const t = window.setInterval(load, 60_000);
    return () => window.clearInterval(t);
  }, [load, here]);

  useEffect(() => {
    const role = state?.users.find((u) => u.userId === self.userId)?.role;
    if (role && role !== 'admin') location.assign('/browser');
  }, [state?.users, self.userId]);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(''), 5000);
    return () => window.clearTimeout(t);
  }, [toast]);

  // The page is in the address, so Back, refresh and links to a page all work.
  useEffect(() => {
    const on = () => setPage(pageFromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  const main = useRef<HTMLElement>(null);
  const pill = useRef<HTMLSpanElement>(null);
  const last = useRef(page);
  useLayoutEffect(() => {
    const link = pill.current!.parentElement!.querySelector<HTMLElement>('[aria-current]')!;
    pill.current!.style.transform = `translateY(${link.offsetTop}px)`;
    link.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    document.title = `${PAGES[page]![1]}, Orbit`;
    if (last.current === page) return;
    const from = page > last.current ? 22 : -22;
    last.current = page;
    main.current!.scrollTop = 0;
    if (!reducedMotion())
      main.current!.firstElementChild?.animate([{ transform: `translateY(${from}px)`, opacity: 0 }, {}], {
        duration: 240,
        easing: EASE,
      });
  }, [page]);

  const act = async (work: Promise<unknown>, done: string) => {
    try {
      await work;
      setToast(done);
      load();
      return true;
    } catch (err) {
      setToast(explain(err));
      return false;
    }
  };

  const shared: Shared | null = state && {
    self,
    state,
    people,
    activity,
    act,
    closeTab: (tabId) => {
      closing.current.add(tabId);
      socket.send({ type: 'tab.close', tabId });
    },
  };
  const id = PAGES[page]![0];

  return (
    <div className="dash">
      <nav className="rail" aria-label="Dashboard">
        <span className="rail-pill" ref={pill} aria-hidden="true" />
        <div className="mb-4 pl-3 max-md:hidden">
          <Mark />
        </div>
        {PAGES.map(([to, title, icon], i) => (
          <a key={to} href={`#${to}`} aria-current={i === page ? 'page' : undefined}>
            <Icon name={icon} />
            {title}
          </a>
        ))}
        <a href="/browser" className="md:mt-auto">
          <Icon name="back" />
          Back to browser
        </a>
      </nav>
      <main className="dash-main" ref={main}>
        <div key={id}>
          {!shared ? (
            <p className="text-ink-2">Connecting…</p>
          ) : id === 'overview' ? (
            <Overview {...shared} samples={samples} />
          ) : id === 'people' ? (
            <People {...shared} />
          ) : id === 'tabs' ? (
            <Tabs {...shared} />
          ) : id === 'activity' ? (
            <ActivityLog {...shared} />
          ) : id === 'security' ? (
            <Security {...shared} />
          ) : id === 'browser' ? (
            <Browser {...shared} />
          ) : (
            <Settings online={online} act={act} />
          )}
        </div>
      </main>
      {(toast || !online) && (
        <div className="toast" role="status" key={online ? toast : 'offline'}>
          {online ? toast : 'Connection lost, so this page is out of date. Trying again…'}
        </div>
      )}
    </div>
  );
}

const cols = (template: string) => ({ '--cols': template }) as React.CSSProperties;

function People({ self, state, people, act }: Shared) {
  const [adding, setAdding] = useState(false);
  /** Whose password is being set. */
  const [resetting, setResetting] = useState<string | null>(null);
  const admins = people.filter((p) => p.role === 'admin' && !p.disabled);
  const firstName = (p: Person) => p.displayName;

  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const body = {
      username: String(form.get('username')),
      password: String(form.get('password')),
      role: String(form.get('role')),
    };
    if (await act(api.createUser(body), `${body.username} can sign in now`)) setAdding(false);
  };

  return (
    <>
      <Head title="People">
        <button className="btn" onClick={() => setAdding(!adding)} aria-expanded={adding}>
          {adding ? 'Cancel' : 'Add person'}
        </button>
      </Head>
      {adding && (
        <form onSubmit={add} className="mb-6 grid items-end gap-3 rounded-(--r) bg-elev p-4 md:grid-cols-[1fr_1fr_130px_auto]">
          <label className="text-sm font-semibold">
            Username
            <input
              className="field mt-1"
              name="username"
              autoComplete="off"
              autoCapitalize="none"
              minLength={2}
              maxLength={64}
              pattern="[a-zA-Z0-9_.\-]+"
              title="Letters, numbers, dots, dashes and underscores"
              autoFocus
              required
            />
          </label>
          <PasswordField label="First password, at least 8 characters" />
          <label className="text-sm font-semibold">
            Role
            <RoleSelect name="role" defaultValue="user" />
          </label>
          <button className="btn h-10">Add</button>
        </form>
      )}
      <ul className="rows">
        {people.map((p) => {
          const onlyAdmin = admins.length === 1 && admins[0]!.userId === p.userId;
          const online = state.users.some((u) => u.userId === p.userId);
          return (
            <li key={p.userId} style={cols('minmax(0,1.4fr) 130px minmax(0,1fr) 310px')}>
              <div className="flex min-w-0 items-center gap-3">
                <Avatar name={p.displayName} color={p.color} size={36} online={online} />
                <div className="min-w-0">
                  <b className="block truncate font-semibold">
                    {p.displayName}
                    {p.userId === self.userId && ' (you)'}
                  </b>
                  <span className="block truncate text-sm text-ink-2">
                    {p.disabled
                      ? 'Paused, cannot sign in'
                      : online
                        ? 'Here now'
                        : p.lastSeenAt
                          ? `Last here ${when(p.lastSeenAt)}`
                          : 'Never signed in'}
                  </span>
                </div>
              </div>
              <RoleSelect
                aria-label={`Role of ${firstName(p)}`}
                value={p.role}
                disabled={onlyAdmin}
                onChange={(e) => {
                  const role = e.target.value as SelfUser['role'];
                  void act(api.updateUser(p.userId, { role }), `${firstName(p)} is now ${ROLES[role].toLowerCase()}`);
                }}
              />
              <span className="text-sm text-ink-2 max-md:hidden">
                {onlyAdmin ? 'The only admin, so this is locked' : ROLE_MEANS[p.role]}
              </span>
              <div className="actions">
                {p.userId === self.userId ? (
                  <a className="txt" href="#security">
                    Change password
                  </a>
                ) : (
                  <>
                    <button className="txt" onClick={() => setResetting(resetting === p.userId ? null : p.userId)}>
                      Reset password
                    </button>
                    {p.disabled ? (
                      <button
                        className="txt"
                        onClick={() => void act(api.updateUser(p.userId, { disabled: false }), `${firstName(p)} can sign in again`)}
                      >
                        Unpause
                      </button>
                    ) : (
                      <SureButton
                        ask="Pause them?"
                        onSure={() => void act(api.updateUser(p.userId, { disabled: true }), `${firstName(p)} is paused`)}
                      >
                        Pause
                      </SureButton>
                    )}
                    <SureButton ask="Remove?" onSure={() => void act(api.deleteUser(p.userId), `${firstName(p)} was removed`)}>
                      Remove
                    </SureButton>
                  </>
                )}
              </div>
              {resetting === p.userId && (
                <form
                  className="col-span-full flex flex-wrap items-end gap-3 rounded-(--r) bg-elev p-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const password = String(new FormData(e.currentTarget).get('password'));
                    void act(
                      api.updateUser(p.userId, { password }),
                      `Password changed. ${firstName(p)} was signed out everywhere`,
                    ).then((ok) => ok && setResetting(null));
                  }}
                >
                  <PasswordField label={`New password for ${firstName(p)}, at least 8 characters`} />
                  <button className="btn h-10">Set password</button>
                </form>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

const ROLES = { admin: 'Admin', user: 'User', viewer: 'Viewer' } as const;
const ROLE_MEANS = {
  admin: 'Can do everything here',
  user: 'Opens and controls their own tabs',
  viewer: 'Can only watch',
} as const;

const RoleSelect = (props: React.ComponentProps<'select'>) => (
  <select {...props} className="field">
    {Object.entries(ROLES).map(([value, name]) => (
      <option key={value} value={value}>
        {name}
      </option>
    ))}
  </select>
);

/** Shown as typed: it is for somebody else, and has to be passed on. */
const PasswordField = ({ label }: { label: string }) => (
  <label className="flex-1 text-sm font-semibold">
    {label}
    <input
      className="field mt-1"
      name="password"
      autoComplete="off"
      spellCheck={false}
      minLength={8}
      maxLength={256}
      required
    />
  </label>
);

function Tabs({ self, state, closeTab }: Shared) {
  const personOf = (id: string | null) => state.users.find((u) => u.userId === id);
  return (
    <>
      <Head title="Tabs">
        <span className="text-ink-2">
          {state.tabs.length} of {state.limits.maxTabs} open
        </span>
      </Head>
      <ul className="rows">
        {state.tabs.map((t: TabInfo) => {
          const hidden = hiddenFrom(t, self.userId);
          const viewers = t.viewers.map(personOf).filter((u) => !!u);
          return (
            <li key={t.tabId} style={cols('minmax(0,2fr) minmax(0,1fr) 110px 110px')}>
              <div className="flex min-w-0 items-center gap-3">
                <Icon name={t.private ? 'lock' : 'globe'} />
                <div className="min-w-0">
                  <b className="block truncate font-semibold">{tabName(t, self.userId)}</b>
                  <span className="block truncate text-sm text-ink-2">
                    {hidden ? 'Only its owner can see what is in it' : t.url === 'about:blank' ? 'Empty' : t.url}
                  </span>
                </div>
              </div>
              <OwnerName state={state} id={t.ownerId} self={self} />
              <span className="flex max-md:hidden">
                {viewers.map((u) => (
                  <Avatar key={u.userId} name={u.displayName} color={u.color} title={`${u.displayName} is here`} />
                ))}
              </span>
              <div className="actions">
                <SureButton ask="Close it?" onSure={() => closeTab(t.tabId)}>
                  Close
                </SureButton>
              </div>
            </li>
          );
        })}
      </ul>
      {state.tabs.length === 0 && <p className="text-ink-2">No tabs are open.</p>}
    </>
  );
}

function OwnerName({ state, id, self }: { state: BrowserState; id: string | null; self: SelfUser }) {
  const owner = state.users.find((u) => u.userId === id);
  return (
    <span className="truncate text-ink-2 max-md:hidden">
      {id === self.userId ? 'Yours' : owner ? owner.displayName : id ? 'Someone who is away' : 'Nobody'}
    </span>
  );
}

const KINDS = [
  ['', 'All'],
  ['signins', 'Sign-ins'],
  ['tabs', 'Tabs'],
  ['admin', 'Admin'],
] as const;

function ActivityLog({ people, state }: Shared) {
  const [kind, setKind] = useState('');
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    const load = () =>
      void api
        .audit(kind)
        .then((r) => current && (setEvents(r.events), setError('')))
        .catch((err) => current && setError(explain(err)));
    load();
    const t = window.setInterval(load, 10_000);
    return () => {
      current = false;
      window.clearInterval(t);
    };
  }, [kind, state.tabs.length, state.users.length]);

  const nameOf = (id: unknown) => people.find((p) => p.userId === id)?.displayName ?? 'a removed account';
  return (
    <>
      <Head title="Activity">
        <div className="chips flex flex-wrap gap-1.5" role="group" aria-label="Show">
          {KINDS.map(([value, name]) => (
            <button key={value} aria-pressed={kind === value} onClick={() => setKind(value)}>
              {name}
            </button>
          ))}
        </div>
      </Head>
      <p role="alert" className="font-semibold text-(--bad) empty:hidden">
        {error}
      </p>
      <ul className="rows">
        {events?.map((e) => {
          const person = people.find((p) => p.userId === e.user_id);
          return (
            <li key={e.id} style={cols('92px minmax(0,1fr)')}>
              <time className="text-sm text-ink-2" dateTime={new Date(e.at).toISOString()}>
                {when(e.at)}
              </time>
              <div className="flex min-w-0 items-center gap-3">
                {person ? (
                  <Avatar name={person.displayName} color={person.color} />
                ) : (
                  <span className={`grid w-[26px] place-items-center ${e.user_id ? 'text-ink-2' : 'text-(--warn)'}`}>
                    <Icon name={e.user_id ? 'user' : 'warn'} />
                  </span>
                )}
                <span className="min-w-0 break-words">
                  {e.user_id && <b className="font-semibold">{person?.displayName ?? 'A removed account'} </b>}
                  {describe(e, nameOf)}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      {events?.length === 0 && <p className="text-ink-2">Nothing here yet.</p>}
    </>
  );
}

/** One line of the log in plain words. Never which page: that is not an admin's business. */
function describe(e: AuditEvent, nameOf: (id: unknown) => string): string {
  let d: Record<string, unknown> = {};
  try {
    d = JSON.parse(e.detail ?? '{}') as typeof d;
  } catch {
    // Older versions cut long entries short. What happened is still known.
  }
  switch (e.action) {
    case 'auth.login':
      return `signed in${d.ip ? ` from ${d.ip}` : ''}`;
    case 'auth.login.failed':
      return `Wrong password for “${d.username}”${d.ip ? ` from ${d.ip}` : ''}`;
    case 'auth.logout':
      return 'signed out';
    case 'auth.password.change':
      return 'changed their password';
    case 'auth.session.end':
      return d.target === e.user_id ? 'signed out one of their devices' : `signed out a device of ${nameOf(d.target)}`;
    case 'tab.create':
      return d.private ? 'opened a private tab' : 'opened a tab';
    case 'tab.close':
      return 'closed a tab';
    case 'tab.private':
      return d.on ? 'made a tab private' : 'showed a private tab to everyone again';
    case 'tab.access.request':
      return `asked ${nameOf(d.owner)} for control of a tab`;
    case 'tab.access.granted':
      return `gave ${nameOf(d.to)} control of a tab`;
    case 'tab.access.denied':
      return `kept control of a tab from ${nameOf(d.to)}`;
    case 'tab.grant':
      return `let ${nameOf(d.target)} ${d.permission === 'view' ? 'watch' : 'control'} a tab`;
    case 'tab.revoke':
      return `took back control of a tab from ${nameOf(d.target)}`;
    case 'devtools.open':
      return 'inspected a tab';
    case 'bookmark.add':
      return 'added a bookmark';
    case 'history.clear':
      return 'cleared the history';
    case 'file.upload':
      return 'uploaded a file';
    case 'admin.user.create':
      return `added ${nameOf(d.created)}`;
    case 'admin.user.delete':
      return 'removed an account';
    case 'admin.user.disconnect':
      return `signed ${nameOf(d.target)} out everywhere`;
    case 'admin.user.update': {
      const changes = [
        d.role && `made ${nameOf(d.target)} ${String(d.role)}`,
        d.disabled === true && `paused ${nameOf(d.target)}`,
        d.disabled === false && `unpaused ${nameOf(d.target)}`,
        d.password && `set a new password for ${nameOf(d.target)}`,
      ].filter(Boolean);
      return changes.join(' and ') || `changed ${nameOf(d.target)}`;
    }
    case 'admin.cookies.clear':
      return d.domain ? `cleared the website logins of ${d.domain}` : 'cleared every website login';
    case 'admin.extension.install':
      return `installed ${d.name ?? 'an extension'}`;
    case 'admin.extension.remove':
      return 'removed an extension';
    case 'admin.browser.restart':
      return 'restarted the browser';
    case 'admin.browser.stop':
      return 'stopped the browser';
    case 'admin.browser.start':
      return 'started the browser';
    case 'admin.settings.change':
      return 'changed settings';
    case 'admin.port.change':
      return `chose port ${d.port} for the next start`;
    case 'admin.restart':
      return 'restarted Orbit';
    default:
      return e.action;
  }
}

function Security({ people, activity }: Shared) {
  const failed = activity?.failedSignIns ?? [];
  return (
    <>
      <Head title="Security" />
      <div className="two">
        <section>
          <h2 className="mb-2">Signed-in devices</h2>
          <Devices people={people} />
        </section>
        <div className="grid content-start gap-8">
          <section>
            <h2 className="mb-2">Wrong passwords, last 24 hours</h2>
            {failed.length === 0 ? (
              <p className="text-ink-2">None.</p>
            ) : (
              <ul>
                {failed.map((f) => (
                  <li key={`${f.username} ${f.ip}`} className="flex gap-3 border-t border-line py-2.5 first:border-0">
                    <b className="w-8 shrink-0 text-right tabular-nums">{f.count}</b>
                    <span className="min-w-0 break-words">
                      for “{f.username}”
                      <span className="block text-sm text-ink-2">
                        {f.ip ? `From ${f.ip}, last` : 'Last'} {when(f.lastAt)}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section>
            <h2 className="mb-3">Change your password</h2>
            <ChangePassword />
          </section>
        </div>
      </div>
    </>
  );
}

function Browser({ state, act }: Shared) {
  const [extensions, setExtensions] = useState<Awaited<ReturnType<typeof api.extensions>> | null>(null);
  const [logins, setLogins] = useState<{ domain: string; count: number }[]>([]);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    void api.extensions().then(setExtensions).catch(() => setExtensions(null));
    void api.cookies().then((r) => setLogins(r.domains)).catch(() => setLogins([]));
  }, []);
  // Again when the browser comes back: a restart is what loads an extension.
  useEffect(load, [load, state.status]);
  const change = async (work: Promise<unknown>, done: string) => {
    setBusy(true);
    const ok = await act(work, done);
    setBusy(false);
    load();
    return ok;
  };

  return (
    <>
      <Head title="Browser">
        <div className="flex items-center gap-2">
          <span className="text-ink-2">
            {state.status === 'running' && state.startedAt ? `Running since ${when(state.startedAt)}` : `Browser ${state.status}`}
          </span>
          {state.status === 'stopped' || state.status === 'crashed' ? (
            <button className="btn" onClick={() => void act(api.startBrowser(), 'Starting the browser. Tabs come back by themselves')}>
              Start
            </button>
          ) : (
            <>
              <SureButton
                className="bg-elev"
                ask="Restart for everyone?"
                onSure={() => void act(api.restartBrowser(), 'Restarting the browser. Tabs come back by themselves')}
              >
                Restart
              </SureButton>
              <SureButton
                className="bg-elev"
                ask="Stop for everyone?"
                onSure={() => void act(api.stopBrowser(), 'The browser is stopped. Start it here or from the menu')}
              >
                Stop
              </SureButton>
            </>
          )}
        </div>
      </Head>
      <div className="two">
        <section>
          <h2 className="mb-1">Extensions</h2>
          {!extensions ? (
            <p className="text-ink-2">Extensions are turned off on this server.</p>
          ) : (
            <>
              {extensions.restartNeeded && (
                <p className="my-3 flex items-center gap-2 font-semibold text-(--warn)">
                  <Icon name="warn" />
                  Restart the browser to finish a change here.
                </p>
              )}
              <ul>
                {extensions.extensions.map((x) => (
                  <li key={x.id} className="flex items-center gap-3 border-t border-line py-2.5 first:border-0">
                    <Icon name="puzzle" />
                    <div className="min-w-0 flex-1">
                      <b className="block truncate font-semibold">{x.name}</b>
                      <span className="block truncate text-sm text-ink-2" title={x.permissions.join(', ')}>
                        {x.version}
                        {!x.loaded && ', waiting for a restart'}
                        {x.permissions.length > 0 && `, can use ${x.permissions.join(', ')}`}
                      </span>
                    </div>
                    <SureButton ask="Remove it?" onSure={() => void change(api.removeExtension(x.id), `${x.name} was removed`)}>
                      Remove
                    </SureButton>
                  </li>
                ))}
              </ul>
              {extensions.extensions.length === 0 && <p className="text-ink-2">None installed.</p>}
              <form
                className="mt-4 grid gap-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const id = String(new FormData(form).get('store'));
                  void change(api.installFromStore(id), 'Installed').then((ok) => ok && form.reset());
                }}
              >
                <label className="text-sm font-semibold">
                  Add from the Chrome Web Store
                  <input className="field mt-1" name="store" placeholder="Link or extension ID" autoComplete="off" required />
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <button className="btn" disabled={busy}>
                    {busy ? 'Installing…' : 'Install'}
                  </button>
                  <label className="txt cursor-pointer focus-within:outline-2">
                    Install a .zip file
                    <input
                      type="file"
                      accept=".zip,application/zip"
                      className="sr-only"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (file) void change(api.installExtension(file), 'Installed');
                      }}
                    />
                  </label>
                </div>
                <p className="text-sm text-ink-2">
                  Orbit does not check extensions. One can see and change every page in the shared browser.
                </p>
              </form>
            </>
          )}
        </section>
        <section>
          <div className="flex items-center justify-between">
            <h2>Website logins</h2>
            {logins.length > 0 && (
              <SureButton
                ask="Sign out of every website?"
                onSure={() => void change(api.clearCookies(), 'The browser is signed out of every website')}
              >
                Clear all
              </SureButton>
            )}
          </div>
          <p className="mb-2 mt-1 text-sm text-ink-2">
            Websites that remember this browser. Clearing one signs everyone here out of it.
          </p>
          <ul className="max-h-[420px] overflow-auto">
            {logins.map((c) => (
              <li key={c.domain} className="flex items-center gap-3 border-t border-line py-1.5 first:border-0">
                <span className="min-w-0 flex-1 truncate">{c.domain}</span>
                <SureButton
                  ask="Clear it?"
                  onSure={() => void change(api.clearCookies(c.domain), `Signed out of ${c.domain}`)}
                >
                  Clear
                </SureButton>
              </li>
            ))}
          </ul>
          {logins.length === 0 && <p className="text-ink-2">None yet.</p>}
        </section>
      </div>
    </>
  );
}
