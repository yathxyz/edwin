// Stand-in for `ssh -W`: newline-delimited edwind messages on stdio.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const readline = require('node:readline');
const [mode, ...args] = process.argv.slice(2);
if (mode === 'keep-console') {
  process.stdout.write('Console ready\n');
  setInterval(() => {}, 1000);
  return;
}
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
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { t, rid, cmd, buf, since } = JSON.parse(line);
  if (t === 'ping') send({ t: 'error', rid, code: 'no_hello' });
  else if (t === 'hello') send({ t: 'welcome', proto: 1, build: 'test', boot: 'test', imageEpoch: 'test', gen: 0, caps: {} });
  else if (t === 'call' || t === 'image?') send({ t: 'result', rid, value: cmd === 'notes-info' ? { root: '/notes' } : null });
  else if (t === 'open') {
    assert.equal(buf, 'fixture.md');
    assert.equal(since, reconnected ? 0 : undefined);
    const text = reconnected ? 'After reconnect\n' : 'Remote first connection\n';
    const ver = reconnected ? 1 : 0;
    send({ t: 'snap', rid, buf, ver, text, meta: { mode: 'markdown-mode', file: '/notes/fixture.md' } });
    send({ t: 'opened', rid, buf, ver });
  }
});
// Keep running even on stdin EOF so the test checks the editor ends the shuttle.
setInterval(() => {
  if (!reconnected && fs.existsSync('drop-ssh')) process.exit(0);
}, 20);
