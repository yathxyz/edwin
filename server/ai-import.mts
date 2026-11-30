// Import only the finished conversation from a saved pi log.
import fs from 'node:fs';
import path from 'node:path';
import { SESSION_DIR } from './agent.mts';
import { readText } from './files.mts';
import type { Server } from './main.mts';
import { canonicalFilePath } from './paths.mts';

const MAX_IMPORT = 4 * 1024 * 1024;

export type LegacyChat = { label: string; messages: { role: 'user' | 'assistant'; content: string }[] };

function textContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n');
}

export function readPiChat(server: Server, name: string): LegacyChat {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw new Error('Enter a saved pi session name (1–64 letters, digits, dots, underscores or hyphens)');
  let saved: { messages?: unknown } | null;
  try {
    const dir = path.join(canonicalFilePath(server.cfg.stateDir), SESSION_DIR);
    const file = path.join(dir, name + '.json');
    const checkPath = () => {
      if (canonicalFilePath(file) !== file) throw new Error('Legacy pi log must not be a symlink');
      server.auth.checkRead(file);
      server.auth.agent?.checkNamed(file);
    };
    checkPath();
    const disk = readText(file, { limit: MAX_IMPORT, check: fd => {
      checkPath();
      const named = fs.statSync(file), opened = fs.fstatSync(fd);
      if (named.dev !== opened.dev || named.ino !== opened.ino) throw new Error('Legacy pi log changed during open');
    } });
    if (disk.disk.format.binary) throw new Error('Legacy pi log is not text');
    saved = JSON.parse(disk.text);
  } catch { throw new Error('Cannot import that saved pi log (missing, invalid, too large or refused)'); }
  if (!Array.isArray(saved?.messages)) throw new Error('Legacy pi log has no message list');
  const messages: LegacyChat['messages'] = [];
  for (const message of saved.messages) {
    if (message?.role !== 'user' && message?.role !== 'assistant') continue;
    // A tool round can carry finished assistant text; raw calls and results are not replayed by plain chat.
    if (message.role === 'assistant' && !['stop', 'toolUse'].includes(message.stopReason ?? 'stop')) continue;
    const content = textContent(message.content);
    if (content) messages.push({ role: message.role, content });
  }
  return { label: `pi: ${name}`, messages };
}
