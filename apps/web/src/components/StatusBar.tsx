import type { ServerMetrics, TabInfo, UserInfo } from '@orbit/protocol';
import type { ConnectionStatus, LatencySample } from '../lib/socket';
import { Avatar, Mark, tabName } from './ui';

interface Props {
  users: UserInfo[];
  tabs: TabInfo[];
  activeTabId: string | null;
  side: boolean;
  browserStatus: string;
  selfUserId: string;
  status: ConnectionStatus;
  latency: LatencySample;
  metrics: ServerMetrics | null;
  showMetrics: boolean;
  onSelectTab: (tabId: string) => void;
}

/** Who is here and what they are on. Clicking someone goes to their tab. */
export function StatusBar({
  users,
  tabs,
  activeTabId,
  side,
  browserStatus,
  selfUserId,
  status,
  latency,
  metrics,
  showMetrics,
  onSelectTab,
}: Props) {
  const trouble =
    status !== 'open' ? 'Reconnecting…' : browserStatus !== 'running' ? `Browser ${browserStatus}…` : null;
  return (
    <footer className="crew">
      {!side && <Mark />}
      {trouble && (
        <span role="status" className="flex shrink-0 items-center gap-2 px-2 font-semibold text-(--warn)">
          <span className="size-2 animate-pulse rounded-full bg-current" />
          <span className="crew-text">{trouble}</span>
        </span>
      )}
      <ul aria-label="People here">
        {users.map((u) => {
          const self = u.userId === selfUserId;
          const tab = tabs.find((t) => t.viewers.includes(u.userId));
          const here = tab?.tabId === activeTabId;
          return (
            <li key={u.userId} style={{ opacity: u.state === 'online' ? 1 : 0.6 }}>
              <button
                className="crew-person"
                disabled={self || !tab || here}
                onClick={() => tab && onSelectTab(tab.tabId)}
                aria-label={self || !tab || here ? undefined : `Go to ${u.displayName}'s tab`}
                title={`${u.displayName}, ${u.role}, ${u.state}${tab ? `, on ${tabName(tab, selfUserId)}` : ''}`}
              >
                <Avatar name={u.displayName} color={u.color} />
                <span className="crew-text min-w-0 truncate">
                  <b className="font-semibold">{u.displayName}</b>{' '}
                  <span className="text-ink-2">
                    {self ? '(you)' : !tab ? 'not on a tab' : here ? 'with you' : `on ${tabName(tab, selfUserId)}`}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {showMetrics && (
        <span
          className={`crew-text flex shrink-0 gap-x-3 px-2 text-xs tabular-nums text-ink-2 ${side ? 'flex-wrap' : 'ml-auto'}`}
        >
          <span title="From your click to the picture that shows it" className="text-ink">
            total {latency.totalMs} ms
          </span>
          <span title="To the server and back">network {latency.rttMs} ms</span>
          <span title="From you sending to the server receiving">in {latency.inputMs} ms</span>
          <span title="Waiting on the server">queue {latency.queueMs} ms</span>
          {metrics && (
            <>
              <span title="Pictures per second, all tabs together">{metrics.framesPerSecond} fps</span>
              <span title="Sent to everyone together">{(metrics.bytesPerSecond / 125_000).toFixed(1)} Mbps</span>
              <span>processor {metrics.cpuPercent}%</span>
              <span>memory {(metrics.rssBytes / 1e9).toFixed(2)} GB</span>
            </>
          )}
        </span>
      )}
    </footer>
  );
}
