/** The dashboard's first page: who is here, on what, and how the server is doing. */
import { useEffect, useState, type PointerEvent } from 'react';
import type { BrowserState, ServerMetrics, TabInfo } from '@orbit/protocol';
import { api, type Activity, type Person, type SelfUser } from '../lib/api';
import { Avatar, Icon, clock, hiddenFrom, tabName, vars } from './ui';

const HOUR = 3_600_000;
const SAMPLES = 45;

interface Props {
  self: SelfUser;
  state: BrowserState;
  people: Person[];
  activity: Activity | null;
  samples: ServerMetrics[];
}

export function Overview({ self, state, people, activity, samples }: Props) {
  /** Whoever is being pointed at; everyone else fades. */
  const [hot, setHot] = useState<string[] | null>(null);
  const point = (e: PointerEvent) => {
    const at = (e.target as Element).closest<HTMLElement>('[data-who]')?.dataset.who;
    setHot(at ? at.split(' ') : null);
  };
  const who = (...ids: string[]) => ({
    'data-who': ids.join(' '),
    'data-dim': (hot && !ids.some((id) => hot.includes(id))) || undefined,
  });
  const count = state.users.length;

  return (
    <>
      <header className="mb-6 flex min-h-10 items-center">
        <h1>
          {count} {count === 1 ? 'person' : 'people'} here now
        </h1>
      </header>
      <div className="pair" onPointerOver={point} onPointerLeave={() => setHot(null)}>
        <Sky self={self} state={state} who={who} />
        <Timeline state={state} people={people} activity={activity} who={who} />
      </div>
      <p className="mt-3 text-sm text-ink-2">
        Bars show when someone was online, and dots show when they opened a tab. This view never shows what anyone
        looked at.
      </p>
      {samples.length > 0 && (
        <section className="stats" aria-label="Server load, last 90 seconds">
          <Stat name="Processor" unit="%" least={20} values={samples.map((m) => m.cpuPercent)} />
          <Stat name="Memory" unit=" GB" digits={2} least={1} values={samples.map((m) => m.rssBytes / 1e9)} />
          <Stat name="Picture" unit=" fps" least={10} values={samples.map((m) => m.framesPerSecond)} />
          <Stat name="Network" unit=" Mbps" digits={1} least={2} values={samples.map((m) => m.bytesPerSecond / 125_000)} />
        </section>
      )}
      <Needs state={state} activity={activity} />
    </>
  );
}

type Who = (...ids: string[]) => { 'data-who': string; 'data-dim': true | undefined };

function Sky({ self, state, who }: { self: SelfUser; state: BrowserState; who: Who }) {
  const person = (id: string) => state.users.find((u) => u.userId === id);
  const watched = state.tabs.filter((t) => t.viewers.some(person));
  const idle = state.tabs.filter((t) => !watched.includes(t));
  // Names would run into each other; they are still there on hover and to a screen reader.
  const crowded = watched.length > 5;
  const place = (radius: number, angle: number) => vars({ '--q': `${radius}px`, '--a': `${angle}deg` });
  const away = (t: TabInfo) =>
    hiddenFrom(t, self.userId)
      ? `Private tab${person(t.ownerId ?? '') ? ` of ${person(t.ownerId!)!.displayName}` : ''}`
      : `${tabName(t, self.userId)}, nobody here`;

  return (
    <section className="sky" aria-label="Open tabs">
      <div className="sky-centre">
        <span className="path-ring" style={vars({ '--q': '110px' })} />
        <span className="path-ring" style={vars({ '--q': '172px' })} />
        <div className="sun" title={`Browser ${state.status}`}>
          <Icon name={state.status === 'running' ? 'globe' : 'warn'} />
        </div>
        <div className="turning">
          {idle.map((t, i) => (
            <div key={t.tabId} className="orbiting" style={place(172, 50 + (i * 360) / idle.length)}>
              <div className="upright planet">
                <a
                  href="#tabs"
                  className="ball"
                  style={vars({ '--d': idle.length > 20 ? '20px' : '30px' })}
                  title={away(t)}
                  aria-label={away(t)}
                >
                  <Icon name={t.private ? 'lock' : 'globe'} />
                </a>
              </div>
            </div>
          ))}
          {watched.map((t, i) => {
            const viewers = t.viewers.map(person).filter((u) => !!u);
            const names = viewers.map((u) => u.displayName).join(' and ');
            const ids = viewers.map((u) => u.userId);
            return (
              <div key={t.tabId} className="orbiting" style={place(110, 20 + (i * 360) / watched.length)}>
                <div className="upright planet">
                  <a
                    href="#tabs"
                    className="ball"
                    style={vars({ '--d': crowded ? '40px' : '54px' })}
                    title={`${tabName(t, self.userId)}, ${names} here`}
                    aria-label={`${tabName(t, self.userId)}, ${names} here`}
                    {...who(...ids)}
                  >
                    <Icon name={t.private ? 'lock' : 'globe'} />
                  </a>
                  <div className="moons" aria-hidden="true">
                    {viewers.map((u, m) => (
                      <i
                        key={u.userId}
                        style={vars({ '--c': u.color, '--m': `${(m * 360) / Math.max(5, viewers.length)}deg` })}
                        title={u.displayName}
                        {...who(u.userId)}
                      />
                    ))}
                  </div>
                  {!crowded && (
                    <div className="planet-name truncate" aria-hidden="true" {...who(...ids)}>
                      {tabName(t, self.userId)}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function Timeline({
  state,
  people,
  activity,
  who,
}: {
  state: BrowserState;
  people: Person[];
  activity: Activity | null;
  who: Who;
}) {
  if (!activity) return <div className="min-h-[380px]" />;
  const { online, tabsOpened, now } = activity;
  // From the first thing that happened, not always twelve hours: an early
  // morning would otherwise be an empty chart with everything at its edge.
  const first = Math.min(now - 2 * HOUR, ...online.map((s) => s.from));
  const start = Math.max(activity.since, new Date(first).setMinutes(0, 0, 0));
  const x = (at: number) => `${((Math.max(at, start) - start) / (now - start)) * 100}%`;
  const step = now - start > 6 * HOUR ? 3 * HOUR : HOUR;
  const ticks: number[] = [];
  // Whole hours, and none so close to the end that it runs into "Now".
  for (let t = new Date(start).setMinutes(0, 0, 0) + step; t < now - (now - start) * 0.2; t += step) ticks.push(t);

  const isHere = (id: string) => state.users.some((u) => u.userId === id);
  const shown = people
    .filter((p) => online.some((s) => s.userId === p.userId))
    .sort((a, b) => Number(isHere(b.userId)) - Number(isHere(a.userId)));

  return (
    <section className="timeline" aria-label="When people were online today">
      <span />
      <div className="hours" aria-hidden="true">
        {ticks.map((t) => (
          <span key={t} style={vars({ '--x': x(t) })}>
            {new Date(t).toLocaleTimeString([], { hour: 'numeric' })}
          </span>
        ))}
        <span>Now</span>
      </div>
      {shown.map((p, row) => {
        const spans = online.filter((s) => s.userId === p.userId);
        const label = (s: (typeof spans)[number]) =>
          s.to === now ? `since ${clock(s.from)}` : `${clock(s.from)} to ${clock(s.to)}`;
        return (
          <div key={p.userId} className="contents">
            <div className="timeline-person" {...who(p.userId)}>
              <Avatar name={p.displayName} color={p.color} />
              <span className="truncate">{p.displayName}</span>
            </div>
            <div
              className="lane"
              role="img"
              aria-label={`${p.displayName} was online ${spans.map(label).join(', ')}`}
              {...who(p.userId)}
            >
              {spans.map((s, i) => {
                const share = (s.to - Math.max(s.from, start)) / (now - start);
                return (
                  <b
                    key={s.from}
                    data-live={s.to === now || undefined}
                    title={`${p.displayName}, ${label(s)}`}
                    style={vars({
                      '--x': x(s.from),
                      '--w': `${share * 100}%`,
                      '--c': p.color,
                      '--wait': `${Math.min(row, 8) * 0.05 + Math.min(i, 5) * 0.1}s`,
                    })}
                  >
                    {/* Only where it fits. */}
                    {share > 0.28 && label(s).replace(/^s/, 'S')}
                  </b>
                );
              })}
              {tabsOpened
                .filter((t) => t.userId === p.userId && t.at >= start)
                .map((t, i) => (
                  <i key={i} style={vars({ '--x': x(t.at) })} title={`Opened a tab at ${clock(t.at)}`} />
                ))}
            </div>
          </div>
        );
      })}
    </section>
  );
}

/** A number, and how it got there. Point at the line to read any moment on it. */
function Stat({
  name,
  unit,
  values,
  least,
  digits = 0,
}: {
  name: string;
  unit: string;
  values: number[];
  /** The top of the scale is never below this, so noise near zero stays small. */
  least: number;
  digits?: number;
}) {
  const [at, setAt] = useState<number | null>(null);
  const top = Math.max(least, ...values) * 1.1;
  // Newest on the right, wherever the line has got to.
  const from = SAMPLES - values.length;
  const i = at === null ? values.length - 1 : Math.min(at, values.length - 1);
  const ago = (values.length - 1 - i) * 2;
  return (
    <div>
      <div className="text-sm text-ink-2">
        {name}
        {at !== null && ago > 0 && `, ${ago} s ago`}
      </div>
      <b>
        {values[i]!.toFixed(digits)}
        {unit}
      </b>
      <svg
        className="spark"
        viewBox="0 0 44 44"
        preserveAspectRatio="none"
        aria-hidden="true"
        onPointerMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          setAt(Math.max(0, Math.round(((e.clientX - box.left) / box.width) * 44) - from));
        }}
        onPointerLeave={() => setAt(null)}
      >
        <path d={values.map((v, k) => `${k ? 'L' : 'M'}${from + k} ${(42 - (v / top) * 40).toFixed(1)}`).join('')} />
        {at !== null && <path d={`M${from + i} 0V44`} strokeOpacity={0.4} />}
      </svg>
    </div>
  );
}

function Needs({ state, activity }: { state: BrowserState; activity: Activity | null }) {
  const [restart, setRestart] = useState(false);
  useEffect(() => {
    void api
      .extensions()
      .then((r) => setRestart(r.restartNeeded))
      .catch(() => {});
  }, [state.status]);

  const items: { title: string; note: string; href: string; link: string }[] = [];
  if (state.status !== 'running')
    items.push({
      title: `The browser is ${state.status}`,
      note: /stopped|crashed/.test(state.status) ? 'It stays that way until an admin starts it' : 'It normally comes back by itself',
      href: '#browser',
      link: 'Open Browser',
    });
  // A few are just typing mistakes.
  for (const f of activity?.failedSignIns.filter((f) => f.count >= 5) ?? [])
    items.push({
      title: `${f.count} wrong passwords for “${f.username}”`,
      note: f.ip ? `From ${f.ip}, in the last 24 hours` : 'In the last 24 hours',
      href: '#security',
      link: 'Open Security',
    });
  if (restart)
    items.push({
      title: 'An extension change is waiting for a restart',
      note: 'It takes effect the next time the browser starts',
      href: '#browser',
      link: 'Open Browser',
    });
  if (state.tabs.length >= state.limits.maxTabs)
    items.push({
      title: `All ${state.limits.maxTabs} tabs are in use`,
      note: 'Nobody can open another one until some are closed',
      href: '#tabs',
      link: 'Open Tabs',
    });

  return (
    <section>
      <h2>Needs attention</h2>
      {items.length === 0 && <p className="mt-2 text-ink-2">Nothing right now.</p>}
      <ul className="mt-2">
        {items.map((n) => (
          <li key={n.title} className="flex items-center gap-3 border-t border-line py-3 first:border-0">
            <span className="text-(--warn)">
              <Icon name="warn" />
            </span>
            <div className="min-w-0 flex-1">
              <b className="block break-words font-semibold">{n.title}</b>
              <span className="text-sm text-ink-2">{n.note}</span>
            </div>
            <a className="txt" href={n.href}>
              {n.link}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
