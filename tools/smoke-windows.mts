import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { EditClient, edwindEnv, makeDir } from '../test/edit-client.mts';

const [unpacked, version] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.ok(unpacked && version, 'usage: node tools/smoke-windows.mts UNPACKED VERSION');
const archive = path.resolve(unpacked);
assert.equal(readFileSync(path.join(archive, 'VERSION'), 'utf8').trim(), version);
assert.ok(readFileSync(path.join(archive, 'modules/notmuch/1.0.0/LICENSE')).length);

const dir = makeDir(); // The suites' isolated profile, config and unique named pipe.
try {
  const env = edwindEnv(dir, { HOME: dir.dirs.home, NOTMUCH_CONFIG: path.join(dir.root, 'notmuch-config'),
    EDWIND_SMOKE_SHIM: path.join(archive, 'edwind.cmd'), EDWIND_SMOKE_CONFIG: dir.file });
  writeFileSync(path.join(dir.dirs.config, 'init.scm'), "(require 'notmuch)\n");
  const cwd = dir.root; // Neither the source tree nor the unpacked archive.
  const output = execFileSync(path.join(archive, 'edwin.exe'), ['--version'], { cwd, env, encoding: 'utf8', timeout: 15000 });
  assert.equal(output.trim(), `edwin ${version}`);
  console.log(output.trim());

  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/v:off', '/c', '""%EDWIND_SMOKE_SHIM%" --config "%EDWIND_SMOKE_CONFIG%""'], {
    cwd, env, windowsVerbatimArguments: true, stdio: 'inherit',
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  try {
    await once(child, 'spawn');
    const deadline = Date.now() + 15000;
    for (;;) {
      const client = new EditClient(dir.cfg.socket);
      try {
        try { await client.connect(); }
        catch (err) {
          if (Date.now() >= deadline || child.exitCode !== null || child.signalCode) throw err;
          await delay(50);
          continue;
        }
        const welcome = await client.hello();
        assert.equal(welcome.t, 'welcome');
        assert.equal(welcome.build, version);
        assert.equal((await client.form("(featurep 'notmuch)")).value, '#t');
        const rid = client.newRid();
        client.send({ t: 'ping', rid });
        await client.next(msg => msg.t === 'pong' && msg.rid === rid);
        console.log('edwind answered over its named pipe');
        break;
      } finally { client.close(); }
    }
  } finally {
    // Unlike startEdwind in the suites, cmd.exe does not give Node a supervisor IPC channel.
    if (child.pid && child.exitCode === null && !child.signalCode) {
      execFileSync('taskkill.exe', ['/f', '/t', '/pid', String(child.pid)], { timeout: 15000, stdio: 'inherit' });
    }
    await closed;
  }
} finally {
  rmSync(dir.root, { recursive: true, force: true });
}
