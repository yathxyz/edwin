// Import only the finished conversation from a saved pi log.

export const MAX_PI_IMPORT = 4 * 1024 * 1024;
export const PI_SESSION_DIR = 'pi';
export const PI_SESSION_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const REFUSED = 'Cannot import that saved pi log (missing, invalid, too large or refused)';

export type LegacyChat = { label: string; messages: { role: 'user' | 'assistant'; content: string }[] };

function textContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n');
}

export function readPiChat(name: string, read: (name: string) => string | null): LegacyChat {
  if (!PI_SESSION_NAME.test(name)) throw new Error('Enter a saved pi session name (1–64 letters, digits, dots, underscores or hyphens)');
  let saved: { messages?: unknown } | null;
  try {
    const text = read(name);
    if (text === null) throw new Error(REFUSED);
    saved = JSON.parse(text);
  } catch { throw new Error(REFUSED); }
  if (!Array.isArray(saved?.messages)) throw new Error('Legacy pi log has no message list');
  return { label: `pi: ${name}`, messages: piTextMessages(saved.messages) };
}

export function piTextMessages(input: readonly unknown[]): LegacyChat['messages'] {
  const messages: LegacyChat['messages'] = [];
  for (const raw of input) {
    const message = raw as { role?: string; content?: unknown; stopReason?: string } | null;
    if (message?.role !== 'user' && message?.role !== 'assistant') continue;
    // A tool round can carry finished assistant text; raw calls and results are not replayed by plain chat.
    if (message.role === 'assistant' && !['stop', 'toolUse'].includes(message.stopReason ?? 'stop')) continue;
    const content = textContent(message.content);
    if (content) messages.push({ role: message.role, content });
  }
  return messages;
}
