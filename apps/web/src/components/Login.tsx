import { useState, type FormEvent } from 'react';
import { USER_COLORS } from '@orbit/protocol';
import { api, ApiError } from '../lib/api';
import { vars } from './ui';

export function Login() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [shown, setShown] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { user } = await api.login(username, password);
      const next = new URLSearchParams(location.search).get('next');
      // A fresh page, not a new screen in this one: the server decides who gets it.
      location.assign(user.role === 'admin' && next === '/admin' ? '/admin' : '/browser');
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      setError(
        status === 0
          ? 'Orbit could not be reached. Check your connection.'
          : status === 429
            ? 'Too many attempts. Wait a few minutes and try again.'
            : // Deliberately vague: never reveal whether the username exists.
              'Incorrect username or password.',
      );
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <div className="stripes" aria-hidden="true">
        {USER_COLORS.slice(0, 4).map((c, i) => (
          <i key={c} style={vars({ '--c': c, '--wait': `${i * 0.07}s` })} />
        ))}
      </div>
      <main className="frame">
        <header aria-hidden="true">
          <span>Sign in</span>
          {USER_COLORS.slice(0, 4).map((c) => (
            <span key={c} style={vars({ '--c': c })} />
          ))}
        </header>
        <div>
          <form onSubmit={submit}>
            <div>
              <h1 className="text-4xl font-extrabold tracking-tight">Orbit</h1>
              <p className="mt-1 text-ink-2">One browser, shared by everyone here.</p>
            </div>
            <label>
              Username
              <input
                className="field"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                autoFocus
                required
              />
            </label>
            <div>
              <label htmlFor="password">Password</label>
              <span className="relative block">
                <input
                  id="password"
                  type={shown ? 'text' : 'password'}
                  className="field pr-16"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  aria-describedby="sign-in-error"
                  required
                />
                <button type="button" className="txt absolute bottom-2 right-2 text-sm" onClick={() => setShown(!shown)}>
                  {shown ? 'Hide' : 'Show'}
                </button>
              </span>
            </div>
            <p id="sign-in-error" role="alert" className="min-h-5 text-sm font-semibold text-(--bad)">
              {error}
            </p>
            <button className="btn" disabled={busy}>
              {busy ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
          <Windows />
        </div>
      </main>
    </div>
  );
}

/** Three small windows, one per person: what Orbit is, without a sentence about it. */
const Windows = () => (
  <div className="windows" aria-hidden="true">
    <div style={vars({ '--c': USER_COLORS[1], '--x': '12%', '--y': '8%', '--wait': '.3s' })}>
      <p />
      <svg viewBox="0 0 300 150">
        <path
          fill="#3f7f6b"
          d="M20 96h34v40H20zM68 66h34v70H68zM116 82h34v54h-34zM164 42h34v94h-34zM212 26h34v110h-34z"
        />
      </svg>
    </div>
    <div style={vars({ '--c': USER_COLORS[0], '--x': '30%', '--y': '33%', '--wait': '.4s' })}>
      <p />
      <svg viewBox="0 0 300 150">
        <path fill="#f7c9a9" d="M0 0h300v150H0z" />
        <circle cx="220" cy="55" r="26" fill="#ef6f53" />
        <path d="M0 105Q60 60 130 95T300 80v70H0z" fill="#a7637a" />
        <path d="M0 128Q90 92 170 118T300 112v38H0z" fill="#5c3b63" />
      </svg>
    </div>
    <div style={vars({ '--c': USER_COLORS[3], '--x': '8%', '--y': '60%', '--wait': '.5s' })}>
      <p />
      <svg viewBox="0 0 300 150">
        <path fill="#dcebf7" d="M0 0h300v150H0z" />
        <path d="M0 60h300M90 0v150M0 112l300-40M210 0v150" stroke="#fff" strokeWidth="11" />
        <path d="M150 92c-16-20-24-28-24-41a24 24 0 0 1 48 0c0 13-8 21-24 41z" fill="#d6483f" />
        <circle cx="150" cy="51" r="8" fill="#fff" />
      </svg>
    </div>
  </div>
);
