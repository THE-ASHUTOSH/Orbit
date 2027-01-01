import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { TabInfo, UserInfo } from '@orbit/protocol';
import { Avatar, Icon, Mark, tabName, useFlip } from './ui';

interface Props {
  mine: TabInfo[];
  others: TabInfo[];
  activeTabId: string | null;
  users: UserInfo[];
  selfUserId: string;
  canCreate: boolean;
  /** On the left, rather than along the top. */
  side: boolean;
  /** On the left, and shrunk to icons. */
  mini: boolean;
  onToggleMini: () => void;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onCreate: () => void;
  onRename: (tabId: string, label: string) => void;
}

/** Tabs are keyed by their server id - never by position in this array. */
export function TabBar(props: Props) {
  const { mine, others, activeTabId, canCreate, side, mini, onToggleMini, onCreate } = props;
  const list = useRef<HTMLDivElement>(null);

  // The tab you are on is always in sight, however many there are. Before the
  // slide below, which measures where things ended up.
  useLayoutEffect(() => {
    list.current?.querySelector('[data-on]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId, side, mini, mine.length, others.length]);
  useFlip(list, [side, mini, ...mine.map((t) => t.tabId), '|', ...others.map((t) => t.tabId)].join());

  return (
    <nav className="tabs" aria-label="Tabs">
      {side && (
        <div className={`mb-2 flex items-center ${mini ? 'flex-col gap-1' : 'justify-between pl-2'}`}>
          <Mark />
          <button
            className="ib"
            onClick={onToggleMini}
            aria-label={mini ? 'Widen the tab list' : 'Shrink the tab list to icons'}
            title={mini ? 'Widen' : 'Shrink to icons'}
          >
            <Icon name="sidebar" />
          </button>
        </div>
      )}
      <div
        ref={list}
        className="tablist"
        onWheel={(e) => {
          // A mouse wheel only goes up and down; along the top that means along.
          if (!side && !e.deltaX) list.current!.scrollLeft += e.deltaY;
        }}
      >
        <Group title="Your tabs" tabs={mine} {...props} />
        <Group title="Other people's tabs" tabs={others} {...props} />
        {canCreate && (
          <button className="ib tab-new" onClick={onCreate} aria-label="New tab" title="New tab">
            <Icon name="plus" />
          </button>
        )}
      </div>
    </nav>
  );
}

function Group({ title, tabs, ...props }: Props & { title: string; tabs: TabInfo[] }) {
  const id = useId();
  if (!tabs.length) return null;
  return (
    <>
      <h2 className="tab-group" id={id}>
        {title}
      </h2>
      <div role="tablist" aria-labelledby={id} className="contents">
        {tabs.map((tab) => (
          <Tab key={tab.tabId} tab={tab} {...props} />
        ))}
      </div>
    </>
  );
}

function Tab({ tab, activeTabId, users, selfUserId, onSelect, onClose, onRename }: Props & { tab: TabInfo }) {
  const [renaming, setRenaming] = useState(false);
  const name = tabName(tab, selfUserId);
  const viewers = users.filter((u) => u.userId !== selfUserId && tab.viewers.includes(u.userId));
  const owner = users.find((u) => u.userId === tab.ownerId);
  const on = tab.tabId === activeTabId;
  const rename = (label: string | null) => {
    setRenaming(false);
    if (label !== null && label !== (tab.label ?? '')) onRename(tab.tabId, label);
  };

  return (
    <div
      className="tab"
      data-flip={tab.tabId}
      data-on={on || undefined}
      onClick={() => onSelect(tab.tabId)}
      onDoubleClick={(e) => !e.currentTarget.closest('[data-mini]') && setRenaming(true)}
      title={`${name}\n${tab.url}\n${owner ? `Opened by ${owner.displayName}\n` : ''}${tab.tabId}`}
    >
      {tab.loading ? (
        <span
          role="status"
          aria-label="Loading"
          className="size-[15px] shrink-0 animate-spin rounded-full border-2 border-line border-t-ink"
        />
      ) : (
        <Icon name={tab.private ? 'lock' : 'globe'} />
      )}
      {renaming ? (
        <input
          className="tab-name rounded bg-elev px-1.5 outline-none"
          aria-label="Tab name"
          defaultValue={tab.label ?? tab.title}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onClick={(e) => e.stopPropagation()}
          onBlur={(e) => rename(e.currentTarget.value.trim())}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') rename(null);
          }}
        />
      ) : (
        <button role="tab" aria-selected={on} className="tab-name truncate text-left">
          {name}
        </button>
      )}
      {viewers.length > 0 && (
        <span className="tab-people flex shrink-0 items-center">
          {viewers.slice(0, 3).map((u) => (
            <Avatar key={u.userId} name={u.displayName} color={u.color} size={20} title={`${u.displayName} is here`} />
          ))}
          {viewers.length > 3 && (
            <span className="pl-1 text-xs" title={viewers.map((u) => u.displayName).join(', ')}>
              +{viewers.length - 3}
            </span>
          )}
        </span>
      )}
      <button
        className="tab-close"
        aria-label="Close tab"
        onClick={(e) => {
          e.stopPropagation();
          onClose(tab.tabId);
        }}
      >
        <Icon name="x" />
      </button>
    </div>
  );
}
