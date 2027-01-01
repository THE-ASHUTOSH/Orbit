import { forwardRef } from 'react';
import type { TabInfo, UserInfo } from '@orbit/protocol';
import { AddressBar } from './AddressBar';
import { Avatar, Icon, type IconName } from './ui';

interface Props {
  tab: TabInfo | null;
  canControl: boolean;
  /** The ⋮ menu, rendered at the end of the bar. */
  menu: React.ReactNode;
  onResetZoom: () => void;
  bookmarked: boolean;
  canBookmark: boolean;
  onToggleBookmark: () => void;
  /** Whether this person hears the tab, or null when the server has no sound. */
  sound: boolean | null;
  onToggleSound: () => void;
  /** Whose tab this is, when it is somebody else's and not under your control. */
  owner: Pick<UserInfo, 'displayName' | 'color'> | null;
  canAsk: boolean;
  requestPending: boolean;
  onRequestControl: () => void;
  side: boolean;
  onToggleSide: () => void;
  onNavigate: (url: string) => void;
  onAction: (action: 'reload' | 'back' | 'forward' | 'stop' | 'duplicate') => void;
}

export const Toolbar = forwardRef<HTMLInputElement, Props>(function Toolbar(
  {
    tab,
    canControl,
    menu,
    onResetZoom,
    bookmarked,
    canBookmark,
    onToggleBookmark,
    sound,
    onToggleSound,
    owner,
    canAsk,
    requestPending,
    onRequestControl,
    side,
    onToggleSide,
    onNavigate,
    onAction,
  },
  addressRef,
) {
  const disabled = !tab || !canControl;
  const zoom = Math.round((tab?.zoom ?? 1) * 100);

  return (
    <div className="bar">
      <IconButton icon="back" label="Back" disabled={disabled || !tab.canGoBack} onClick={() => onAction('back')} />
      <IconButton
        icon="fwd"
        label="Forward"
        className="wide-only"
        disabled={disabled || !tab.canGoForward}
        onClick={() => onAction('forward')}
      />
      <IconButton
        icon={tab?.loading ? 'x' : 'load'}
        label={tab?.loading ? 'Stop' : 'Reload'}
        disabled={disabled}
        onClick={() => onAction(tab?.loading ? 'stop' : 'reload')}
      />

      <AddressBar
        ref={addressRef}
        url={tab?.url ?? ''}
        isPrivate={!!tab?.private}
        disabled={disabled}
        onNavigate={onNavigate}
      />

      {/* Someone else's tab: say whose, and offer to ask them. */}
      {owner && (
        <div className="watching">
          <Avatar name={owner.displayName} color={owner.color} />
          <span>Watching {owner.displayName}'s tab</span>
          {canAsk && (
            <button
              onClick={onRequestControl}
              disabled={requestPending}
              // Stable name, changing text: the label is what this button *is*, and
              // "waiting for an answer" is a state of it, not a different control.
              aria-label={`Ask ${owner.displayName} for control`}
            >
              {requestPending ? `Asked ${owner.displayName}` : 'Ask for control'}
            </button>
          )}
        </div>
      )}

      {/* Only when zoom is not 100%, the way a browser shows it. */}
      {zoom !== 100 && (
        <button className="txt tabular-nums" onClick={onResetZoom} disabled={!canControl} title="Reset zoom to 100%">
          {zoom}%
        </button>
      )}

      <IconButton
        icon={side ? 'rowtabs' : 'sidebar'}
        label={side ? 'Put tabs on top' : 'Put tabs on the left'}
        className="wide-only"
        onClick={onToggleSide}
      />
      <IconButton
        icon="star"
        label={bookmarked ? 'Remove bookmark' : 'Bookmark this page'}
        className={bookmarked ? 'filled' : ''}
        disabled={!tab || !canBookmark}
        onClick={onToggleBookmark}
      />
      {sound !== null && (
        <IconButton
          icon={sound ? 'vol' : 'mute'}
          label={sound ? 'Turn sound off' : 'Turn sound on'}
          disabled={!tab}
          onClick={onToggleSound}
        />
      )}
      {menu}
    </div>
  );
});

const IconButton = ({
  icon,
  label,
  className = '',
  disabled,
  onClick,
}: {
  icon: IconName;
  label: string;
  className?: string;
  disabled?: boolean;
  onClick: () => void;
}) => (
  <button className={`ib ${className}`} onClick={onClick} disabled={disabled} title={label} aria-label={label}>
    <Icon name={icon} />
  </button>
);
