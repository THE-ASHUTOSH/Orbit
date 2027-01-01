/**
 * Files the shared browser downloaded, and a way to get them onto your own
 * machine.
 *
 * Downloads land in the container (the remote browser has no access to your
 * filesystem, by design), so each row links to the authenticated endpoint that
 * streams the file back with Content-Disposition: attachment - which is what
 * makes your own browser save it locally.
 */
import { Icon, Panel, SureButton, when } from './ui';

interface DownloadFile {
  name: string;
  size: number;
  modified: number;
}

const size = (bytes: number) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

export function Downloads({
  files,
  canDelete,
  onClose,
  onDelete,
  onRefresh,
}: {
  files: DownloadFile[];
  canDelete: boolean;
  onClose: () => void;
  onDelete: (name: string) => void;
  onRefresh: () => void;
}) {
  return (
    <Panel
      title="Downloads"
      onClose={onClose}
      actions={
        <button className="ib" onClick={onRefresh} aria-label="Refresh the list" title="Refresh">
          <Icon name="load" />
        </button>
      }
    >
      <p className="mb-2 text-sm text-ink-2">
        {files.length
          ? 'Everyone here shares these, private tabs included. Save copies one to your device.'
          : 'Nothing downloaded yet. Files the shared browser downloads show up here, ready to save to your device.'}
      </p>
      <ul>
        {files.map((f) => (
          <li key={f.name} className="panel-row">
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold" title={f.name}>
                {f.name}
              </span>
              <span className="text-sm text-ink-2">
                {size(f.size)}, {when(f.modified)}
              </span>
            </span>
            {/* A normal link to an authenticated endpoint: the cookie goes with
                it and the browser saves the file where you keep your files. */}
            <a href={`/api/downloads/${encodeURIComponent(f.name)}`} download={f.name} className="btn">
              Save
            </a>
            {canDelete && (
              <SureButton ask="Delete it?" onSure={() => onDelete(f.name)}>
                Delete
              </SureButton>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}
