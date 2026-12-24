import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from './paths.mts';

export function daemonDefaults() {
  const home = process.env.HOME || os.homedir(), runtime = process.env.XDG_RUNTIME_DIR;
  return {
    /* Where edwinclient looks after $EDWIN_SOCKET. */
    socket: runtime ? path.join(runtime, 'edwin/edit.sock') : undefined,
    stateDir: path.join(home, '.local/state/edwin/edwind'),
    configDir: path.join(home, '.config/edwin'),
  };
}

export function resolveLocalEndpoint<V extends string | undefined>(file: string, key: string, value: V): V {
  if (value === undefined) return value;
  if (!path.isAbsolute(expandHome(value))) throw new Error(`${file}: ${key} must be an absolute path`);
  return expandHome(value) as V;
}

/* Kept separate from resolution so length checks still follow the write/refuse path checks. */
export function checkLocalEndpointLength(file: string, key: string, value: string | undefined): void {
  if (value && Buffer.byteLength(value) >= 108) throw new Error(`${file}: ${key} is too long for a socket path (108 bytes)`);
}

export function prepareLocalEndpoint(sock: string): number {
  const dir = path.dirname(sock);
  const euid = process.geteuid!();
  let dst: fs.Stats;
  try { dst = fs.lstatSync(dir); } catch (e) { throw new Error(`${dir}: ${e.code}`); }
  if (!dst.isDirectory() || dst.isSymbolicLink()) throw new Error(`${dir} is not a directory`);
  if (dst.uid !== euid) throw new Error(`${dir} is owned by uid ${dst.uid}, not ${euid}`);
  if ((dst.mode & 0o777) !== 0o700) throw new Error(`${dir} has mode ${(dst.mode & 0o777).toString(8)}, not 700`);
  try { const st = fs.lstatSync(sock); if (st.isSymbolicLink() || !st.isSocket()) throw new Error(`${sock} exists and is not a socket`); fs.unlinkSync(sock); }
  catch (e) { if (e.code !== 'ENOENT') { if (e instanceof Error && !(e as NodeJS.ErrnoException).code) throw e; throw new Error(`${sock}: ${e.code}`); } }
  return euid;
}

export function verifyLocalEndpoint(sock: string, euid: number): void {
  fs.chmodSync(sock, 0o600);
  const st = fs.lstatSync(sock);
  if (st.isSymbolicLink() || !st.isSocket()) throw new Error(`${sock} is not the socket edwind created`);
  if (st.uid !== euid) throw new Error(`${sock} is owned by uid ${st.uid}, not ${euid}`);
  if ((st.mode & 0o777) !== 0o600) throw new Error(`${sock} has mode ${(st.mode & 0o777).toString(8)}, not 600`);
}

export function removeLocalEndpoint(sock: string): void {
  try { fs.unlinkSync(sock); } catch (e) { /* gone */ }
}

export function onProcessStop(stop: (reason: string) => void): void {
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
