/**
 * The address bar, with suggestions drawn from bookmarks and history.
 *
 * Extracted from the toolbar once it needed a dropdown, keyboard selection and
 * debounced lookups - three concerns that do not belong in a row of buttons.
 */
import { forwardRef, useEffect, useRef, useState } from 'react';
import { api, type Suggestion } from '../lib/api';
import { Icon, hostOf } from './ui';

interface Props {
  url: string;
  isPrivate: boolean;
  disabled: boolean;
  onNavigate: (url: string) => void;
}

export const AddressBar = forwardRef<HTMLInputElement, Props>(function AddressBar(
  { url, isPrivate, disabled, onNavigate },
  ref,
) {
  const [value, setValue] = useState('');
  const [editing, setEditing] = useState(false);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [highlight, setHighlight] = useState(-1);
  const timer = useRef(0);

  // Follow the tab unless the user is typing: the server is the authority on
  // where the tab actually is.
  useEffect(() => {
    if (!editing) setValue(url === 'about:blank' ? '' : url);
  }, [url, editing]);

  useEffect(() => {
    if (!editing || value.trim().length < 2) {
      setSuggestions([]);
      return;
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      void api
        .suggest(value.trim())
        .then((r) => setSuggestions(r.suggestions))
        .catch(() => setSuggestions([]));
    }, 120);
    return () => window.clearTimeout(timer.current);
  }, [value, editing]);

  const go = (target: string) => {
    setEditing(false);
    setSuggestions([]);
    setHighlight(-1);
    if (target.trim()) onNavigate(target.trim());
  };

  return (
    <div className="relative min-w-0 flex-1">
      <form
        className="url"
        onSubmit={(e) => {
          e.preventDefault();
          go(highlight >= 0 && suggestions[highlight] ? suggestions[highlight]!.url : value);
        }}
      >
        <Icon name={isPrivate ? 'lock' : 'globe'} />
        <input
          ref={ref}
          value={value}
          disabled={disabled}
          placeholder={disabled ? 'View only' : 'Search or enter address'}
          onChange={(e) => {
            // Typing means editing. Focus alone is not enough to rely on: after
            // Enter the input keeps focus, so onFocus never fires again and a
            // second query would silently get no suggestions.
            setEditing(true);
            setValue(e.target.value);
            setHighlight(-1);
          }}
          onFocus={(e) => {
            setEditing(true);
            e.currentTarget.select();
          }}
          onBlur={() => {
            // Deferred: a click on a suggestion must land before the list closes.
            window.setTimeout(() => {
              setEditing(false);
              setSuggestions([]);
              setHighlight(-1);
            }, 120);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' && suggestions.length) {
              e.preventDefault();
              setHighlight((h) => (h + 1) % suggestions.length);
            } else if (e.key === 'ArrowUp' && suggestions.length) {
              e.preventDefault();
              setHighlight((h) => (h <= 0 ? suggestions.length - 1 : h - 1));
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setSuggestions([]);
              setHighlight(-1);
              e.currentTarget.blur();
            }
          }}
          spellCheck={false}
          aria-label="Address and search"
          autoComplete="off"
        />
      </form>

      {editing && suggestions.length > 0 && (
        <ul className="menu inset-x-1.5! w-auto! origin-top!">
          {suggestions.map((s, i) => (
            <li key={s.url}>
              <button
                // pointerDown, not click: blur fires first on click and the list
                // would already be gone.
                onPointerDown={(e) => {
                  e.preventDefault();
                  go(s.url);
                }}
                onMouseEnter={() => setHighlight(i)}
                className={`menu-item ${i === highlight ? 'bg-elev' : ''}`}
              >
                <Icon name={s.kind === 'bookmark' ? 'star' : 'clock'} />
                <span className="min-w-0 flex-1 truncate">{s.title || s.url}</span>
                <span className="max-w-[40%] shrink-0 truncate text-[13px] font-normal text-ink-2">{hostOf(s.url)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
