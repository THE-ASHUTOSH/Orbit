/** Your password, and where accounts are signed in. */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, explain, type Device, type Person, type SelfUser } from '../lib/api';
import { Avatar, Icon, Panel, SureButton, when } from './ui';

export function AccountPanel({
  self,
  color,
  role,
  onClose,
  onLogout,
}: {
  self: SelfUser;
  color: string;
  role: string;
  onClose: () => void;
  onLogout: () => void;
}) {
  return (
    <Panel title="Your account" onClose={onClose}>
      <div className="mb-6 mt-3 flex items-center gap-3">
        <Avatar name={self.displayName} color={color} size={44} />
        <div className="mr-auto min-w-0">
          <b className="block truncate text-base">{self.displayName}</b>
          <span className="block truncate text-sm text-ink-2 first-letter:uppercase">
            {role}, signs in as {self.username}
          </span>
        </div>
        <button className="btn btn-soft" onClick={onLogout}>
          Sign out
        </button>
      </div>
      <h3 className="mb-1 font-bold">Where you are signed in</h3>
      <Devices />
      <h3 className="mb-3 mt-6 font-bold">Change your password</h3>
      <ChangePassword />
      <h3 className="mb-1 mt-7 font-bold">What a private tab keeps to yourself</h3>
      <p className="text-sm text-ink-2">
        Its name, address, picture and sound. Admins see that it exists and can close it, nothing more. Website logins,
        downloads, uploads and bookmarks are still shared, because everyone uses the same browser.
      </p>
    </Panel>
  );
}

export function ChangePassword() {
  const [error, setError] = useState('');
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setError('');
    try {
      await api.changePassword(String(form.get('current')), String(form.get('password')));
      location.assign('/login');
    } catch (err) {
      setError(explain(err));
    }
  };
  return (
    <form onSubmit={submit} className="grid gap-3">
      <label className="text-sm font-semibold">
        Current password
        <input className="field mt-1" name="current" type="password" autoComplete="current-password" required />
      </label>
      <label className="text-sm font-semibold">
        New password, at least 8 characters
        <input
          className="field mt-1"
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={8}
          maxLength={256}
          required
        />
      </label>
      <p role="alert" className="text-sm font-semibold text-(--bad) empty:hidden">
        {error}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <button className="btn">Change password</button>
        <span className="text-sm text-ink-2">You will sign in again everywhere.</span>
      </div>
    </form>
  );
}

/** Your own devices, or everyone's when given the people they belong to. */
export function Devices({ people }: { people?: Person[] }) {
  const everyone = !!people;
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(
    () =>
      api
        .devices(everyone)
        .then((r) => setDevices(r.sessions))
        .catch((err) => setError(explain(err))),
    [everyone],
  );
  useEffect(() => void load(), [load]);

  const signOut = (d: Device) =>
    void api
      .signOutDevice(d.id, everyone)
      .then(() => (d.current ? location.assign('/login') : load()))
      .catch((err) => setError(explain(err)));

  return (
    <>
      <p role="alert" className="text-sm font-semibold text-(--bad) empty:hidden">
        {error}
      </p>
      <ul>
        {devices?.map((d) => {
          const person = people?.find((p) => p.userId === d.userId);
          return (
            <li key={d.id} className="flex items-center gap-3 border-t border-line py-2.5 first:border-0">
              {person ? (
                <Avatar name={person.displayName} color={person.color} />
              ) : (
                <Icon name={/mobile|android|iphone|ipad/i.test(d.userAgent ?? '') ? 'phone' : 'pc'} />
              )}
              <div className="min-w-0 flex-1">
                <b className="block truncate font-semibold">
                  {person && `${person.displayName}, `}
                  {deviceName(d.userAgent)}
                </b>
                <span className="block text-sm text-ink-2">
                  {d.current ? 'This one' : d.connected ? 'Open now' : `Signed in ${when(d.createdAt)}`}
                  {d.ip && `, from ${d.ip}`}
                </span>
              </div>
              <SureButton ask="Sign it out?" onSure={() => signOut(d)}>
                Sign out
              </SureButton>
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** "Chrome on Windows", as far as the browser's own description can be trusted. */
function deviceName(userAgent: string | null): string {
  const first = (names: [RegExp, string][]) => names.find(([re]) => re.test(userAgent ?? ''))?.[1];
  // Order matters: Edge and Opera also say Chrome, and Chrome also says Safari.
  const browser = first([
    [/Edg/, 'Edge'],
    [/OPR|Opera/, 'Opera'],
    [/Firefox|FxiOS/, 'Firefox'],
    [/Chrome|CriOS/, 'Chrome'],
    [/Safari/, 'Safari'],
  ]);
  const system = first([
    [/iPhone/, 'iPhone'],
    [/iPad/, 'iPad'],
    [/Android/, 'Android'],
    [/Windows/, 'Windows'],
    [/Mac OS X/, 'Mac'],
    [/CrOS/, 'Chromebook'],
    [/Linux/, 'Linux'],
  ]);
  return browser && system ? `${browser} on ${system}` : (browser ?? system ?? 'Unknown device');
}
