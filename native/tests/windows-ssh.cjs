// Stand-in for `ssh -W`: newline-delimited edwind messages on stdio.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const readline = require('node:readline');
const [mode, ...args] = process.argv.slice(2);
if (mode === 'echo') {
  readline.createInterface({ input: process.stdin }).on('line', line => {
    if (line === '{"t":"close"}') process.stdout.write('{"t":"last"}\n', () => process.exit(0));
    else process.stdout.write(line + '\n');
  });
  return;
}
assert.deepEqual(args, ['-o', 'BatchMode=yes', '-oBatchMode=no', '-o', 'ConnectTimeout=10', '-W', '/run/edwind.sock', '--', 'ssh://box']);
if (mode === 'fail') {
  fs.writeSync(2, 'ssh: fixture refused the connection\n');
  process.exit(255);
}

const reconnected = fs.existsSync('drop-ssh');
fs.writeFileSync('ssh.pid', String(process.pid));
const note = 'fixture.md', file = '/notes/' + note;
const text = reconnected ? 'After reconnect\n' : 'Remote first connection\n';
const ver = reconnected ? 1 : 0;
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { t, rid, cmd, args: callArgs, buf, since, kind, caps } = JSON.parse(line);
  if (t === 'ping') send({ t: 'error', rid, code: 'no_hello' });
  else if (t === 'hello') {
    assert.equal(kind, 'frame');
    assert.deepEqual(caps?.bootstrap, reconnected ? undefined : { epoch: null, gen: 0 });
    send({ t: 'welcome', proto: 1, writer: 'ssh-writer', resume: 'private', build: 'test', boot: 'test', imageEpoch: 'test', gen: 0, caps: { bootstrap: true } });
    if (!reconnected) {
      send({ t: 'bootstrap-init', userInit: null });
      send({ t: 'bootstrap-ready', stubs: [], candidates: [], notesRoot: '/notes' });
    }
  } else if (t === 'call' && cmd === 'fs-stat') {
    assert.deepEqual(callArgs, [{ path: file }]);
    send({ t: 'result', rid, value: { path: file, id: note, entry: { name: note, kind: 'file' } } });
  } else if (t === 'call' || t === 'image?') send({ t: 'result', rid, value: null });
  else if (t === 'open') {
    assert.equal(buf, note);
    assert.equal(since, reconnected ? 0 : undefined);
    send({ t: 'snap', rid, buf, ver, text, meta: { mode: 'markdown-mode', file, modified: false, saved: ver } });
    send({ t: 'opened', rid, buf, ver });
  }
});
// Keep running even on stdin EOF so the test checks the editor ends the shuttle.
setInterval(() => {
  if (!reconnected && fs.existsSync('drop-ssh')) process.exit(0);
}, 20);
