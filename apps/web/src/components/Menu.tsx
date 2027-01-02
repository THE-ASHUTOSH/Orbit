/**
 * The ⋮ menu, in the place and shape a browser puts it.
 *
 * Everything that is an *action* lives here - zoom, downloads, extensions,
 * DevTools, theme, session - which leaves the toolbar for navigation and the
 * bottom bar for status. Before this, both bars were competing for width with
 * buttons that are used occasionally.
 */
import { useEffect, useRef, useState } from 'react';
import type { ThemeChoice } from '../lib/theme';
import { ZoomControl } from './ZoomControl';
import { altChord } from '../lib/platform';
import { Icon, type IconName } from './ui';

interface Props {
  zoom: number;
  /** Streamed resolution, shown by the zoom control. */
  viewWidth: number;
  viewHeight: number;
  canControl: boolean;
  onZoom: (zoom: number) => void;
  downloadCount: number;
  onOpenDownloads: () => void;
  canInspect: boolean;
  onInspect: () => void;
  isAdmin: boolean;
  /** Whether the current tab is private, or null when it is not yours to hide. */
  isPrivate: boolean | null;
  onTogglePrivate: () => void;
  /** Where tabs go, or null on a phone, which only has room on top. */
  side: boolean | null;
  onSide: (side: boolean) => void;
  onOpenAccount: () => void;
  theme: ThemeChoice;
  onCycleTheme: () => void;
  showMetrics: boolean;
  onToggleMetrics: () => void;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  captured: boolean;
  captureMode: 'locked' | 'partial' | null;
  onToggleCapture: () => void;
  bookmarkCount: number;
  onOpenBookmarks: () => void;
  onOpenHistory: () => void;
  onOpenExtensions: () => void;
  onNewTab: (isPrivate: boolean) => void;
  onDuplicateTab: () => void;
  onLogout: () => void;
  /** Whether the shared browser is stopped, and how an admin changes that. */
  stopped: boolean;
  onStop: () => void;
  onStart: () => void;
}

export function Menu({
  zoom,
  viewWidth,
  viewHeight,
  canControl,
  onZoom,
  downloadCount,
  onOpenDownloads,
  canInspect,
  onInspect,
  isAdmin,
  isPrivate,
  onTogglePrivate,
  side,
  onSide,
  onOpenAccount,
  theme,
  onCycleTheme,
  showMetrics,
  onToggleMetrics,
  fullscreen,
  onToggleFullscreen,
  captured,
  captureMode,
  onToggleCapture,
  bookmarkCount,
  onOpenBookmarks,
  onOpenHistory,
  onOpenExtensions,
  onNewTab,
  onDuplicateTab,
  onLogout,
  stopped,
  onStop,
  onStart,
}: Props) {
  const [open, setOpen] = useState(false);
  const [sure, setSure] = useState(false);
  useEffect(() => setSure(false), [open]);
  const box = useRef<HTMLDivElement>(null);

  // Close on an outside click or Escape, the way every other menu behaves.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      // Bubble phase, and skip anything already handled: Escape inside the zoom
      // field should revert that field, not tear down the whole menu. Capture
      // phase here would fire first and always win.
      if (e.key === 'Escape' && !e.defaultPrevented) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const run = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };

  return (
    <div ref={box} className="shrink-0">
      <button
        className="ib"
        onClick={() => setOpen((v) => !v)}
        title="Menu"
        aria-label="Menu"
        aria-expanded={open}
        aria-haspopup="menu"
      >
        <Icon name="more" />
      </button>

      {open && (
        <div role="menu" className="menu">
          <Item icon="plus" onClick={run(() => onNewTab(false))}>
            New tab
          </Item>
          <Item icon="lock" onClick={run(() => onNewTab(true))}>
            New private tab
          </Item>
          <Item icon="copy" onClick={run(onDuplicateTab)} disabled={!canControl}>
            Duplicate tab
          </Item>
          <Item icon="eye" onClick={run(onTogglePrivate)} disabled={isPrivate === null} checked={!!isPrivate}>
            Only I can see this tab
          </Item>

          <Divider />
          <ZoomControl zoom={zoom} canControl={canControl} width={viewWidth} height={viewHeight} onZoom={onZoom} />
          {/* Fullscreen may only be asked for from inside the click itself. */}
          <Item icon="full" onClick={run(onToggleFullscreen)} checked={fullscreen} hint={altChord('F')}>
            Full screen
          </Item>
          <Item
            icon="keys"
            onClick={run(onToggleCapture)}
            checked={captured}
            hint={captureMode === 'partial' ? 'partly' : altChord('K')}
          >
            Capture keyboard
          </Item>

          <Divider />
          <Item icon="star" onClick={run(onOpenBookmarks)} hint={bookmarkCount ? String(bookmarkCount) : undefined}>
            Bookmarks
          </Item>
          <Item icon="clock" onClick={run(onOpenHistory)}>
            History
          </Item>
          <Item icon="down" onClick={run(onOpenDownloads)} hint={downloadCount ? String(downloadCount) : undefined}>
            Downloads
          </Item>
          <Item icon="puzzle" onClick={run(onOpenExtensions)}>
            Extensions
          </Item>

          <Divider />
          <Item icon="user" onClick={run(onOpenAccount)}>
            Your account
          </Item>
          {isAdmin && (
            <a role="menuitem" href="/admin" className="menu-item">
              <Icon name="home" />
              Dashboard
            </a>
          )}
          {isAdmin && (
            // Two clicks, because it stops the browser for everybody.
            <Item icon="power" onClick={stopped ? run(onStart) : sure ? run(onStop) : () => setSure(true)}>
              {stopped ? 'Start the browser' : sure ? 'Stop it for everyone?' : 'Stop the browser'}
            </Item>
          )}
          <Item icon="out" onClick={run(onLogout)}>
            Sign out
          </Item>

          <Divider />
          {side !== null && (
            <div className="menu-item hover:bg-transparent!">
              <Icon name="sidebar" />
              Tabs
              <div role="group" aria-label="Where tabs go" className="ml-auto flex rounded-lg bg-elev p-0.5 text-sm">
                {[true, false].map((left) => (
                  <button
                    key={String(left)}
                    aria-pressed={side === left}
                    onClick={() => onSide(left)}
                    className="rounded-md px-3 py-1 aria-pressed:bg-surface aria-pressed:shadow-sm"
                  >
                    {left ? 'Left' : 'Top'}
                  </button>
                ))}
              </div>
            </div>
          )}
          <Item icon="sun" onClick={onCycleTheme} hint={theme}>
            Appearance
          </Item>
          {canInspect && (
            <Item icon="code" onClick={run(onInspect)}>
              Inspect this page
            </Item>
          )}
          <Item icon="pulse" onClick={onToggleMetrics} checked={showMetrics}>
            Performance numbers
          </Item>
        </div>
      )}
    </div>
  );
}

function Item({
  icon,
  children,
  onClick,
  disabled,
  hint,
  checked,
}: {
  icon: IconName;
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  hint?: string;
  /** For things that are on or off. */
  checked?: boolean;
}) {
  return (
    <button
      role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={checked}
      onClick={onClick}
      disabled={disabled}
      className="menu-item"
    >
      <Icon name={icon} />
      {children}
      <span className="ml-auto flex shrink-0 items-center gap-2 text-[13px] font-medium text-ink-2 first-letter:uppercase">
        {hint}
        {checked && <Icon name="check" />}
      </span>
    </button>
  );
}

const Divider = () => <div role="separator" className="mx-2 my-1.5 h-px bg-line" />;
