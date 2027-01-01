/**
 * The extensions panel - the puzzle-piece list, in the place a browser puts it.
 *
 * Clicking an extension opens its page as a tab rather than a floating popup:
 * Chromium renders extension popups as native windows, outside any page's
 * compositor surface, so a popup can never appear in the stream. The page itself
 * is ordinary HTML and streams like anything else.
 */
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Panel } from './ui';

interface Installed {
  id: string;
  name: string;
  version: string;
  hasPopup: boolean;
  hasOptions: boolean;
}

export function ExtensionsPanel({
  canOpen,
  isAdmin,
  onClose,
  onError,
}: {
  canOpen: boolean;
  isAdmin: boolean;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const [extensions, setExtensions] = useState<Installed[] | null>(null);

  useEffect(() => {
    void api
      .installedExtensions()
      .then((r) => setExtensions(r.extensions))
      .catch(() => setExtensions([]));
  }, []);

  const open = (id: string, page: 'popup' | 'options') =>
    void api
      .openExtension(id, page)
      .then(onClose)
      .catch(() => onError('That extension has no page to open.'));

  return (
    <Panel
      title="Extensions"
      onClose={onClose}
      actions={
        isAdmin && (
          <a className="txt" href="/admin#browser">
            Add or remove
          </a>
        )
      }
    >
      {extensions?.length === 0 && (
        <p className="text-ink-2">None installed. An admin can add one from the dashboard.</p>
      )}
      <ul>
        {extensions?.map((e) => (
          <li key={e.id} className="panel-row">
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold">{e.name}</span>
              <span className="text-sm text-ink-2">
                {e.version}
                {!e.hasPopup && !e.hasOptions && ', works by itself'}
              </span>
            </span>
            {e.hasOptions && (
              <button className="txt" onClick={() => open(e.id, 'options')} disabled={!canOpen}>
                Options
              </button>
            )}
            {e.hasPopup && (
              <button className="btn btn-soft" onClick={() => open(e.id, 'popup')} disabled={!canOpen}>
                Open
              </button>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}
