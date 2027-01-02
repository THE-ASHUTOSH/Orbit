/** The small pieces every screen is made of. */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import type { TabInfo } from '@orbit/protocol';

/** Drawn on a 24 px grid as strokes, so they take the text colour. */
const ICONS = {
  back: 'M15 5l-7 7 7 7',
  fwd: 'M9 5l7 7-7 7',
  load: 'M20 12a8 8 0 1 1-2.6-5.9M20 3v5h-5',
  x: 'M6 6l12 12M18 6L6 18',
  check: 'M5 13l4 4L19 7',
  keys: 'M3 7h18v10H3zM7 10.5v0M11 10.5v0M15 10.5v0M8 14h8',
  plus: 'M12 5v14M5 12h14',
  star: 'M12 4l2.5 5.1 5.5.8-4 3.9 1 5.6-5-2.7-5 2.7 1-5.6-4-3.9 5.5-.8z',
  vol: 'M4 10v4h3l5 4V6L7 10zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11',
  mute: 'M4 10v4h3l5 4V6L7 10zM16 10l5 5M21 10l-5 5',
  more: 'M12 5.5v.01M12 12v.01M12 18.5v.01',
  lock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  globe: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16M4 12h16M12 4c3 3 3 13 0 16M12 4c-3 3-3 13 0 16',
  home: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6M3 14c-1.5-3 3-7 9-8s10 1 9 4-5 7-10 8-7-1-8-4',
  users: 'M9 5.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6M3.5 19c0-3 2.5-5 5.5-5s5.5 2 5.5 5M16 6a3 3 0 0 1 0 5.5M17 14.5c2 .5 3.5 2 3.5 4.5',
  tabs: 'M4 7h16v12H4zM4 7V5h7l1.5 2',
  pulse: 'M3 12h4l3-7 4 14 3-7h4',
  shield: 'M12 3.5l7 2.5v5.5c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z',
  gear: 'M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4',
  down: 'M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 20h14',
  clock: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16M12 8v4.5l3 2',
  warn: 'M12 4.5l8.5 15h-17zM12 10v4M12 16.8v.01',
  user: 'M12 5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7M5 20c0-3.5 3-6 7-6s7 2.5 7 6',
  phone: 'M8 3.5h8v17H8zM11.5 18h1',
  pc: 'M4 5h16v11H4zM9 20h6',
  rowtabs: 'M4 5h16v14H4zM4 9.5h16M10 5v4.5M15 5v4.5',
  sidebar: 'M4 5h16v14H4zM9.5 5v14',
  full: 'M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5',
  puzzle: 'M9 5a2 2 0 0 1 4 0v2h5v5h-1a2 2 0 0 0 0 4h1v4H6V7h3z',
  eye: 'M3 12c2.5-4.5 5.5-6 9-6s6.5 1.5 9 6c-2.5 4.5-5.5 6-9 6s-6.5-1.5-9-6M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5',
  key: 'M8 10a4 4 0 1 0 0 8 4 4 0 0 0 0-8M11 11l8-7M16 6.5l3 3',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.5 1.5M16.9 16.9l1.5 1.5M5.6 18.4l1.5-1.5M16.9 7.1l1.5-1.5',
  power: 'M12 4v8M7 6.8a7.5 7.5 0 1 0 10 0',
  out: 'M10 4H5v16h5M14 8l4 4-4 4M18 12H9',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  code: 'M8 7l-5 5 5 5M16 7l5 5-5 5',
};
export type IconName = keyof typeof ICONS;

export const Icon = ({ name }: { name: IconName }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" style={name === 'more' ? { strokeWidth: 3.4 } : undefined}>
    <path d={ICONS[name]} />
  </svg>
);

export const Mark = () => (
  <span className="mark flex shrink-0 items-center gap-2 text-base font-extrabold">
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <ellipse cx="12" cy="12" rx="10.5" ry="5" stroke="currentColor" strokeWidth="2" transform="rotate(-28 12 12)" />
      <circle cx="12" cy="12" r="3.6" fill="currentColor" />
    </svg>
    <span className="word">Orbit</span>
  </span>
);

export const Head = ({ title, children }: { title: string; children?: ReactNode }) => (
  <header className="mb-6 flex min-h-10 flex-wrap items-center justify-between gap-3">
    <h1>{title}</h1>
    {children}
  </header>
);

/** Custom properties, which React's own style type does not know about. */
export const vars = (v: Record<`--${string}`, string | number>) => v as CSSProperties;

export const Avatar = ({
  name,
  color,
  size,
  online,
  title = name,
}: {
  name: string;
  color: string;
  size?: number;
  online?: boolean;
  title?: string;
}) => (
  <span
    className="avatar"
    title={title}
    data-online={online || undefined}
    style={vars({ '--c': color, ...(size ? { '--size': `${size}px` } : {}) })}
  >
    {[...name][0]?.toUpperCase()}
  </span>
);

/** A button for things that cannot be undone: the first click asks, the second does it. */
export function SureButton({
  children,
  ask,
  onSure,
  className = '',
}: {
  children: ReactNode;
  ask: string;
  onSure: () => void;
  className?: string;
}) {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const t = window.setTimeout(() => setAsking(false), 3500);
    return () => window.clearTimeout(t);
  }, [asking]);
  return (
    <button
      type="button"
      className={`txt txt-bad ${asking ? 'sure' : ''} ${className}`}
      onClick={() => {
        setAsking(!asking);
        if (asking) onSure();
      }}
      onBlur={() => setAsking(false)}
    >
      {asking ? ask : children}
    </button>
  );
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** Somebody else's private tab: an admin is told it is there, and nothing more. */
export const hiddenFrom = (tab: TabInfo, userId: string) => tab.private && tab.ownerId !== userId;

export const tabName = (tab: TabInfo, userId: string) =>
  hiddenFrom(tab, userId) ? 'Private tab' : tab.label || tab.title || hostOf(tab.url) || 'New tab';

export const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** "14:05" today, "Mon 14:05" this week, a date before that. */
export function when(ms: number): string {
  const days = (Date.now() - ms) / 86_400_000;
  if (new Date(ms).toDateString() === new Date().toDateString()) return clock(ms);
  if (days < 6) return `${new Date(ms).toLocaleDateString([], { weekday: 'short' })} ${clock(ms)}`;
  return new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' });
}

export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
export const EASE = 'cubic-bezier(.25,.8,.2,1)';

/**
 * Slides [data-flip] children from where they were to where they now are, and
 * pops new ones in. Runs only when `when` changes, because reading positions makes
 * the browser lay the page out.
 */
export function useFlip(ref: RefObject<HTMLElement | null>, when: string) {
  const last = useRef(new Map<string, [number, number]>());
  useLayoutEffect(() => {
    const before = last.current;
    last.current = new Map();
    for (const el of ref.current?.querySelectorAll<HTMLElement>('[data-flip]') ?? []) {
      // Offsets, not getBoundingClientRect: scrolling the list is not moving a tab.
      const to: [number, number] = [el.offsetLeft, el.offsetTop];
      const from = before.get(el.dataset.flip!);
      last.current.set(el.dataset.flip!, to);
      if (!before.size || reducedMotion()) continue;
      if (!from) el.animate([{ transform: 'scale(.7)', opacity: 0 }, {}], { duration: 260, easing: EASE });
      else if (from[0] !== to[0] || from[1] !== to[1])
        el.animate([{ transform: `translate(${from[0] - to[0]}px, ${from[1] - to[1]}px)` }, { transform: 'none' }], {
          duration: 280,
          easing: EASE,
        });
    }
  }, [ref, when]);
}

/** A phone has no room beside the page, whatever was chosen on a bigger screen. */
export function useNarrow(): boolean {
  const query = '(max-width: 759px)';
  const [narrow, setNarrow] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const on = () => setNarrow(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return narrow;
}

/** The sheet that slides in over the page: bookmarks, history, downloads, account. */
export function Panel({
  title,
  onClose,
  actions,
  children,
}: {
  title: string;
  onClose: () => void;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const box = useRef<HTMLElement>(null);
  const close = () => {
    if (reducedMotion() || !box.current) return onClose();
    void box.current
      .animate([{}, { transform: 'translateX(36px)', opacity: 0 }], { duration: 160, easing: 'ease-in', fill: 'forwards' })
      .finished.then(onClose, onClose);
  };
  return (
    <aside
      ref={box}
      className="panel"
      aria-label={title}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented) close();
      }}
    >
      <header className="mb-2 flex items-center gap-1">
        <h2 className="mr-auto text-xl font-bold">{title}</h2>
        {actions}
        {/* Focused on opening, so Escape works and a keyboard lands here. */}
        <button className="ib" onClick={close} aria-label="Close panel" autoFocus>
          <Icon name="x" />
        </button>
      </header>
      {children}
    </aside>
  );
}
