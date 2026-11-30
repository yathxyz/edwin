// For tests/terminal.rs and tests/gui.rs: an edwind on a fresh directory with one note, a.md. Prints {socket,
// notes}; on a line from stdin, prints a.md as edwind and the disk have it, the notes edwind opened and the
// directory commands it ran, stops edwind and exits.
import fs from 'node:fs';
import path from 'node:path';
import { makeDir, startEdwind, stopEdwind, EditClient } from '../../test/edit-client.mts';
import { FakeAgentHub } from '../../test/fake-agent-hub.mts';
const hub = process.argv[3] === '--agent-hub' ? await new FakeAgentHub().start() : null;
const dir = makeDir();
if (hub) {
  const tokenFile = path.join(dir.root, 'agent-hub-token');
  fs.writeFileSync(tokenFile, hub.token, { mode: 0o600 });
  dir.cfg.agentHub = { url: hub.url, tokenFile, steer: true };
  fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
}
fs.writeFileSync(path.join(dir.dirs.notes, 'a.md'), '# Shared page\n');
if (process.argv[2]) fs.writeFileSync(path.join(dir.dirs.config, 'init.scm'), process.argv[2]);
const child = await startEdwind(dir);
console.log(JSON.stringify({ socket: dir.cfg.socket, notes: dir.dirs.notes }));
process.stdin.once('data', async () => {
  const c = new EditClient(dir.cfg.socket);
  await c.connect(); await c.hello();
  const o = await c.open('a.md');
  c.close();
  const opened = [...new Set([...child.logs.matchAll(/\bopen \{"buf":"([^"]+)"/g)].map(m => m[1]))];
  /* The directory commands edwind ran (server/fs.mts logs each), named only by a test that used them. */
  const ran = [...child.logs.matchAll(/\bfs-(\w+) \{/g)].map(m => m[1]);
  console.log(JSON.stringify({ server: o.text, disk: fs.readFileSync(path.join(dir.dirs.notes, 'a.md'), 'utf8'), opened, ...(ran.length ? { fs: ran } : {}) }));
  await stopEdwind(child);
  await hub?.stop();
  fs.rmSync(dir.root, { recursive: true, force: true });
  process.exit(0);
});
