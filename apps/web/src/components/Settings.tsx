/** The dashboard's Settings page. What may be set, and to what, comes from the server. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, explain, type ServerSettings, type Setting } from '../lib/api';
import { Head, SureButton } from './ui';

const GROUPS: [title: string, rows: [key: string, label: string, hint: string, unit?: string][]][] = [
  [
    'Picture',
    [
      ['STREAM_QUALITY', 'Picture quality', 'Lower it if the picture lags on slow Wi-Fi.', '%'],
      ['MAX_FPS', 'Smoothness', 'Pictures per second. More is smoother and uses more of this computer.', 'per second'],
      ['DEVICE_SCALE_FACTOR', 'Sharpness', '1 suits most screens. Up to 2 is crisper on phones and newer laptops, and uses much more data.', 'times'],
      ['PIN_VIEWPORT', 'Same page width for everyone', 'Off fits each page to the window of the person using it.'],
      ['VIEWPORT_WIDTH', 'Usual page width', 'The width a page opens at.', 'pixels'],
      ['VIEWPORT_HEIGHT', 'Usual page height', 'The height a page opens at.', 'pixels'],
      ['MAX_VIEWPORT_WIDTH', 'Largest page width', 'How wide zooming out can make a page.', 'pixels'],
      ['MAX_VIEWPORT_HEIGHT', 'Largest page height', 'How tall zooming out can make a page.', 'pixels'],
    ],
  ],
  [
    'Browsing',
    [
      ['HOME_URL', 'New tab page', 'The address a new tab opens. Use about:blank for an empty page.'],
      ['CHROMIUM_TIMEZONE', 'Time zone', 'The one websites see.'],
      ['PERSIST_SESSION_COOKIES', 'Stay signed in to websites', 'Keeps website logins over a restart, even for sites that ask to forget them.'],
    ],
  ],
  [
    'People and tabs',
    [
      ['TAB_OWNERSHIP', 'Tabs belong to whoever opens them', 'Others watch, and ask for control. Off lets everyone use every tab that is not private.'],
      ['MAX_TABS', 'Most tabs open at once', 'Each one uses memory.', 'tabs'],
      ['MAX_USERS', 'Most people at once', '', 'people'],
      ['SESSION_TTL_HOURS', 'Stay signed in to Orbit for', 'After this long away, people sign in again.', 'hours'],
    ],
  ],
  [
    'Features',
    [
      ['AUDIO_ENABLED', 'Sound', 'Each person still turns it on for themselves.'],
      ['CLIPBOARD_ENABLED', 'Copy and paste', 'Between the shared browser and people’s own devices.'],
      ['DOWNLOADS_ENABLED', 'Downloads', ''],
      ['UPLOADS_ENABLED', 'Uploads', ''],
      ['MAX_UPLOAD_MB', 'Largest upload', '', 'MB'],
      ['DEVTOOLS_ENABLED', 'Developer tools for admins', 'An admin who inspects a tab can read its website logins.'],
    ],
  ],
];

/** Server messages name the setting as .env does; people know it by its label. */
const LABELS = new Map(GROUPS.flatMap(([, rows]) => rows.map(([key, label]) => [key, label] as const)));
const named = (message: string) => message.replace(/^[A-Z_]+(?=:)/, (key) => LABELS.get(key) ?? key);

/** Every address Orbit answers on, and the port they share. */
function Addresses({ server, onChange }: { server: ServerSettings; onChange: (server: ServerSettings) => void }) {
  const { port, nextPort, lan, canChangePort } = server.addresses;
  const [typed, setTyped] = useState(String(nextPort));
  const [problem, setProblem] = useState('');
  useEffect(() => setTyped(String(nextPort)), [nextPort]);

  const rows = [
    ['On the computer that runs Orbit', `http://127.0.0.1:${port}`],
    ['On your network', lan && `http://${lan}:${port}`],
  ];
  // Through a name, a tunnel or a secure connection: only this page knows about those.
  if (location.hostname !== 'localhost' && !rows.some(([, address]) => address === location.origin))
    rows.push(['The address you are using now', location.origin]);

  const move = async (to: number) => {
    try {
      onChange(await api.changePort(to));
      setProblem('');
    } catch (err) {
      setProblem(explain(err));
    }
  };

  return (
    <section className="mb-9 max-w-[760px]">
      <h2 className="mb-1">Addresses</h2>
      <ul>
        {rows.map(([label, address]) => (
          <li key={label} className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-t border-line py-3 first:border-0">
            <span className="font-semibold">{label}</span>
            {address ? (
              <a href={address} target="_blank" rel="noreferrer" className="break-all underline">
                {address}
              </a>
            ) : (
              <span className="text-ink-2">Not known yet. Start Orbit again while connected to your network.</span>
            )}
          </li>
        ))}
        {canChangePort && (
          <li className="border-t border-line py-3">
            <form
              className="flex flex-wrap items-center gap-x-6 gap-y-2"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                void move(Number(typed));
              }}
            >
              <div className="min-w-0 flex-1 basis-72">
                <label htmlFor="set-port" className="font-semibold">
                  Port
                </label>
                <p className="text-sm text-ink-2" id="set-port-hint">
                  The number at the end of every address. Change it if another program needs {port}.
                </p>
              </div>
              <span className="flex items-center gap-2">
                <input
                  id="set-port"
                  className="field"
                  style={{ width: 104 }}
                  type="number"
                  min={1024}
                  max={65535}
                  aria-describedby="set-port-hint"
                  value={typed}
                  onChange={(e) => {
                    setTyped(e.target.value);
                    setProblem('');
                  }}
                />
                <button className="btn" disabled={typed === String(nextPort)}>
                  Change port
                </button>
              </span>
            </form>
            {problem && (
              <p className="mt-2 font-semibold text-(--warn)" role="alert">
                {problem}
              </p>
            )}
            {nextPort !== port && (
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1" role="status">
                <p className="min-w-0 flex-1 basis-72 font-semibold">
                  Orbit moves to port {nextPort} the next time it is started on its computer, with the Orbit icon or{' '}
                  <code>./orbit up</code>. Everyone then needs the new address.
                </p>
                <button type="button" className="txt" onClick={() => void move(port)}>
                  Keep {port}
                </button>
              </div>
            )}
          </li>
        )}
      </ul>
    </section>
  );
}

export function Settings({ online, act }: { online: boolean; act: (work: Promise<unknown>, done: string) => Promise<boolean> }) {
  const [server, setServer] = useState<ServerSettings | null>(null);
  /** Only what was changed here. null is "back to the original". */
  const [edits, setEdits] = useState<Record<string, string | null>>({});
  const [problem, setProblem] = useState('');
  const [restarting, setRestarting] = useState(false);

  const load = useCallback(() => {
    api.settings().then(setServer, (err) => setProblem(explain(err)));
  }, []);
  useEffect(load, [load]);
  // Gone and back again is what a restart looks like from here.
  const was = useRef(online);
  useEffect(() => {
    if (online && !was.current) {
      setRestarting(false);
      load();
    }
    was.current = online;
  }, [online, load]);

  if (!server)
    return (
      <>
        <Head title="Settings" />
        <p className="text-ink-2">{problem || 'Loading…'}</p>
      </>
    );

  const byKey = new Map(server.settings.map((s) => [s.key, s]));
  const waiting = server.settings.filter((s) => s.value !== s.running).length;
  const count = Object.keys(edits).length;

  const set = (s: Setting, value: string | null) => {
    setProblem('');
    const unchanged = value === null ? !s.saved : value === s.value;
    setEdits(({ [s.key]: _, ...rest }) => (unchanged ? rest : { ...rest, [s.key]: value }));
  };
  const save = async () => {
    try {
      setServer(await api.saveSettings(edits));
      setEdits({});
      setProblem('');
    } catch (err) {
      setProblem(named(explain(err)));
    }
  };

  return (
    <>
      <Head title="Settings" />
      <Addresses server={server} onChange={setServer} />
      <form
        className="max-w-[760px]"
        // The server says what is wrong, in the same words for every browser.
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {GROUPS.map(([title, rows]) => (
          <section key={title} className="mb-9">
            <h2 className="mb-1">{title}</h2>
            <ul>
              {rows.map(([key, label, hint, unit]) => {
                const s = byKey.get(key);
                if (!s) return null;
                const edit = edits[key];
                const value = edit === null ? s.original : (edit ?? s.value);
                const id = `set-${key}`;
                return (
                  <li key={key} className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-line py-3 first:border-0">
                    <div className="min-w-0 flex-1 basis-72">
                      <label htmlFor={id} className="font-semibold">
                        {label}
                      </label>
                      {hint && (
                        <p className="text-sm text-ink-2" id={`${id}-hint`}>
                          {hint}
                        </p>
                      )}
                      {edit === null ? (
                        <p className="text-sm text-ink-2">Goes back to the original when you save.</p>
                      ) : (
                        s.saved && (
                          <button type="button" className="text-sm text-ink-2 underline" onClick={() => set(s, null)}>
                            Use the original<span className="sr-only"> for {label}</span>
                          </button>
                        )
                      )}
                    </div>
                    <span className={`flex items-center gap-2 ${s.kind === 'address' || s.kind === 'timezone' ? 'w-full sm:w-72' : ''}`}>
                      {s.kind === 'switch' ? (
                        <input
                          id={id}
                          type="checkbox"
                          role="switch"
                          className="switch"
                          aria-describedby={hint ? `${id}-hint` : undefined}
                          checked={value === 'true'}
                          onChange={(e) => set(s, String(e.target.checked))}
                        />
                      ) : (
                        <input
                          id={id}
                          className="field"
                          style={s.kind === 'number' ? { width: 104 } : undefined}
                          type={s.kind === 'number' ? 'number' : 'text'}
                          min={s.min}
                          max={s.max}
                          step={s.fraction ? 0.1 : 1}
                          list={s.kind === 'timezone' ? 'timezones' : undefined}
                          aria-describedby={hint ? `${id}-hint` : undefined}
                          autoComplete="off"
                          spellCheck={false}
                          value={value}
                          onChange={(e) => set(s, e.target.value)}
                        />
                      )}
                      {unit && <span className="w-20 text-sm text-ink-2">{unit}</span>}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
        <datalist id="timezones">
          {Intl.supportedValuesOf('timeZone').map((zone) => (
            <option key={zone} value={zone} />
          ))}
        </datalist>
        <p className="text-sm text-ink-2">
          Passwords are changed under People and Security. The secure-connection settings and the memory and processor
          limits stay in the <b>.env</b> file on the computer that runs Orbit, because a mistake there could lock
          everyone out.
        </p>
        {restarting ? (
          <div className="save-bar" role="status">
            Orbit is restarting. This page catches up by itself, usually within half a minute.
          </div>
        ) : count > 0 || problem ? (
          <div className="save-bar">
            <p className="min-w-0 flex-1" role={problem ? 'alert' : undefined}>
              {problem || (count === 1 ? '1 change not saved' : `${count} changes not saved`)}
            </p>
            <button
              type="button"
              className="txt"
              onClick={() => {
                setEdits({});
                setProblem('');
              }}
            >
              Undo
            </button>
            <button className="btn" disabled={count === 0}>
              Save
            </button>
          </div>
        ) : (
          waiting > 0 && (
            <div className="save-bar" role="status">
              <p className="min-w-0 flex-1">
                Saved. {waiting === 1 ? '1 change starts' : `${waiting} changes start`} working after a restart.
                {!server.canRestart && ' Stop Orbit and start it again.'}
              </p>
              {server.canRestart && (
                <SureButton
                  className="bg-elev"
                  ask="Restart for everyone?"
                  onSure={() => void act(api.restartOrbit(), 'Restarting Orbit').then(setRestarting)}
                >
                  Restart Orbit
                </SureButton>
              )}
            </div>
          )
        )}
      </form>
    </>
  );
}
