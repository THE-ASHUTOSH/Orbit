/**
 * Bookmarks. Shared, like everything else about this browser: a link one person
 * saves is a link everyone has.
 */
import type { Bookmark } from '../lib/api';
import { Icon, Panel, SureButton, hostOf } from './ui';

export function BookmarksPanel({
  bookmarks,
  canRemove,
  onClose,
  onOpen,
  onRemove,
}: {
  bookmarks: Bookmark[];
  canRemove: boolean;
  onClose: () => void;
  onOpen: (url: string) => void;
  onRemove: (id: string) => void;
}) {
  return (
    <Panel title="Bookmarks" onClose={onClose}>
      <p className="mb-2 text-sm text-ink-2">
        {bookmarks.length ? 'Everyone here shares these.' : 'Nothing saved yet. The star in the toolbar saves the page you are on, for everyone.'}
      </p>
      <ul>
        {bookmarks.map((b) => (
          <PageRow key={b.id} url={b.url} title={b.title} onOpen={onOpen}>
            {canRemove && (
              <button className="ib" onClick={() => onRemove(b.id)} aria-label={`Remove bookmark ${b.title || b.url}`}>
                <Icon name="x" />
              </button>
            )}
          </PageRow>
        ))}
      </ul>
    </Panel>
  );
}

/**
 * Browsing history. The address bar is where history is normally *used* (it
 * feeds suggestions); this is for finding something you cannot quite name.
 */
export function HistoryPanel({
  entries,
  onClose,
  onOpen,
  onSearch,
  canClear,
  onClear,
}: {
  entries: { url: string; title: string; at: number; visits: number }[];
  onClose: () => void;
  onOpen: (url: string) => void;
  onSearch: (q: string) => void;
  canClear: boolean;
  onClear: () => void;
}) {
  return (
    <Panel
      title="History"
      onClose={onClose}
      actions={
        canClear &&
        entries.length > 0 && (
          <SureButton ask="Clear for everyone?" onSure={onClear}>
            Clear
          </SureButton>
        )
      }
    >
      <p className="mb-3 text-sm text-ink-2">Everyone here shares this. Private tabs are left out.</p>
      <input
        className="field mb-2"
        placeholder="Search history"
        aria-label="Search history"
        onChange={(e) => onSearch(e.target.value)}
      />
      <ul>
        {entries.map((h) => (
          <PageRow
            key={h.url}
            url={h.url}
            title={h.title}
            note={h.visits > 1 ? `, ${h.visits} visits` : ''}
            onOpen={onOpen}
          />
        ))}
      </ul>
      {entries.length === 0 && <p className="px-2 py-3 text-ink-2">No pages found.</p>}
    </Panel>
  );
}

const PageRow = ({
  url,
  title,
  note = '',
  onOpen,
  children,
}: {
  url: string;
  title: string;
  note?: string;
  onOpen: (url: string) => void;
  children?: React.ReactNode;
}) => (
  <li className="panel-row">
    <Icon name="globe" />
    <button className="min-w-0 flex-1 text-left" onClick={() => onOpen(url)} title={url}>
      <span className="block truncate font-semibold">{title || hostOf(url) || url}</span>
      <span className="block truncate text-sm text-ink-2">
        {url}
        {note}
      </span>
    </button>
    {children}
  </li>
);
