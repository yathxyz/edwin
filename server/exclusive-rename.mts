import fs from 'node:fs';
import { createRequire } from 'node:module';

// Packages ship the Node-API binding. A source tree without it can still
// publish with a hard link on filesystems supporting that operation.
const binding = './build/Release/rename_noreplace.node';
export const exclusiveRename: { rename(from: string, to: string): string | undefined; access(from: string, fd: number): string | undefined } | undefined =
  fs.existsSync(new URL(binding, import.meta.url)) ? createRequire(import.meta.url)(binding) : undefined;

export function tryExclusiveRename(from: string, to: string): boolean {
  if (!exclusiveRename) return false;
  const code = exclusiveRename.rename(from, to);
  if (!code) return true;
  if (code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EINVAL') return false;
  throw Object.assign(new Error(`${to}: exclusive rename failed (${code})`), { code });
}

/** Give the open file FD the access list of FROM, or none when FROM has none. */
export function keepAccessList(from: string, fd: number): void {
  const code = exclusiveRename?.access(from, fd);
  if (code) throw Object.assign(new Error(`${from}: its access list could not be kept (${code})`), { code });
}
