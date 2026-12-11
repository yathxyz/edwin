import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// Packages ship the Node-API binding. A source tree without it can still
// publish with a hard link on filesystems supporting that operation.
const binding = './build/Release/rename_noreplace.node';
export const exclusiveRename: { rename(from: string, to: string): string | undefined } | undefined =
  fs.existsSync(new URL(binding, import.meta.url)) ? createRequire(import.meta.url)(binding) : undefined;

export function tryExclusiveRename(from: string, to: string): boolean {
  if (!exclusiveRename) return false;
  const code = exclusiveRename.rename(path.toNamespacedPath(from), path.toNamespacedPath(to));
  if (!code) return true;
  if (code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EINVAL') return false;
  throw Object.assign(new Error(`${to}: exclusive rename failed (${code})`), { code });
}
