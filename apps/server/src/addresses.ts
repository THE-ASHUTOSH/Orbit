/**
 * Where people open Orbit, and the port it should move to.
 *
 * Inside the container neither can be seen or changed: Docker publishes the port,
 * and the network is the computer's. So the starters (./orbit up and
 * scripts/start-windows.ps1) leave the network address here, and pick up the port
 * chosen in the dashboard the next time they run.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { lanAddress } from './mdns.js';

const file = (name: string) => path.join(config.dataRoot, name);
const read = (name: string, valid: RegExp): string | null => {
  try {
    return valid.exec(readFileSync(file(name), 'utf8').trim())?.[0] ?? null;
  } catch {
    return null; // Nobody wrote it yet.
  }
};

export function addresses() {
  const port = config.publishedPort || config.port;
  return {
    port,
    nextPort: Number(read('next-port', /^\d{4,5}$/)) || port,
    lan: config.publishedPort ? read('lan-address', /^\d{1,3}(\.\d{1,3}){3}$/) : lanAddress(),
    canChangePort: config.publishedPort > 0,
  };
}

/** Browsers refuse to open these, whatever is listening there. */
const BLOCKED = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** Null when it is saved, or why not. */
export function saveNextPort(port: number): string | null {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return 'Use a whole number from 1024 to 65535.';
  if (BLOCKED.has(port)) return `Browsers refuse to open port ${port}. Choose another one.`;
  if (port === addresses().port) rmSync(file('next-port'), { force: true });
  else writeFileSync(file('next-port'), `${port}\n`);
  return null;
}
