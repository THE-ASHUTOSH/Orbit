/** What the server says is true, mirrored. The same for the browser and the dashboard. */
import type { BrowserState, ServerMessage } from '@orbit/protocol';

export function reduce(state: BrowserState | null, msg: ServerMessage): BrowserState | null {
  if (msg.type === 'hello' || msg.type === 'state') return msg.state;
  if (!state) return state;
  switch (msg.type) {
    case 'presence':
      return { ...state, users: msg.users };
    case 'tab.created':
      return { ...state, tabs: [...state.tabs.filter((t) => t.tabId !== msg.tab.tabId), msg.tab] };
    case 'tab.closed':
      return { ...state, tabs: state.tabs.filter((t) => t.tabId !== msg.tabId) };
    case 'tab.updated':
      return { ...state, tabs: state.tabs.map((t) => (t.tabId === msg.tab.tabId ? msg.tab : t)) };
    case 'tab.navigation': {
      const { url, title, loading } = msg;
      return { ...state, tabs: state.tabs.map((t) => (t.tabId === msg.tabId ? { ...t, url, title, loading } : t)) };
    }
    case 'browser.status':
      return { ...state, status: msg.status, restarts: msg.restarts };
    default:
      return state;
  }
}
