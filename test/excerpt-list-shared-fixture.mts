import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { EditClient, makeDir, startEdwind, stopEdwind, transport, type FakeSocket, type Msg } from './edit-client.mts';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

export const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
export const prefix = 'Prologue 😀\n\n~~~~scheme {#sample}\n';
export const suffix = '\n~~~~~\n\nEpilogue 🌱\n';
export const body = 'abcdef';
export const alpha = 'projects/alpha.md';
export const bravo = 'references/bravo.md';
export const bravos = (text: string) => `Unrelated before\n\n[${text}]\n\nUnrelated after\n`;

const sshConfig = process.env.EDWIN_TEST_SSH_CONFIG;
export const sshRoute = sshConfig ? 'openssh' : 'simulated-openssh';

// Without a configured endpoint, use the native terminal suite's subprocess to simulate only stdio forwarding.
// Both the daemon and the VM's editor, boot and protocol client are real.
function sshTransport(socket: string): FakeSocket {
  const command = sshConfig ? (process.platform === 'win32' ? 'ssh.exe' : 'ssh') : process.execPath;
  const args = ['-o', 'BatchMode=yes'];
  if (sshConfig) args.push('-F', sshConfig);
  else args.unshift(fileURLToPath(new URL('../native/tests/fake-ssh.mts', import.meta.url)));
  args.push('-o', 'ConnectTimeout=10', '-W', socket, '--', 'ssh://fixture');
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const ws: FakeSocket = { onopen: null, onmessage: null, onclose: null, onerror: null,
    send: text => child.stdin.write(text + '\n'), close: () => { child.kill(); } };
  child.stdin.on('error', e => ws.onerror?.(e));
  child.on('spawn', () => ws.onopen?.());
  child.on('close', () => ws.onclose?.());
  child.on('error', e => ws.onerror?.(e));
  let rest = '';
  child.stdout.setEncoding('utf8').on('data', data => {
    rest += data;
    for (let i; (i = rest.indexOf('\n')) >= 0;) {
      const line = rest.slice(0, i); rest = rest.slice(i + 1);
      if (line) ws.onmessage?.({ data: line });
    }
  });
  return ws;
}

export async function until(pred: () => unknown, what: string, ms = 5000) {
  const end = performance.now() + ms;
  while (!pred()) {
    if (performance.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(5);
  }
}

function frame(device: string, dial: () => FakeSocket) {
  const { Ed, L } = freshFrame(mode);
  const sync = Ed.sync;
  const wire: {
    outgoing?: (msg: Msg, send: () => void) => void;
    incoming?: (msg: Msg, deliver: () => void, socket: FakeSocket) => void;
  } = {};
  const attach = async () => {
    await Ed.bootServed({ device, transport: () => {
      const socket = dial(), send = socket.send;
      socket.send = (text: string) => {
        if (wire.outgoing) wire.outgoing(JSON.parse(text), () => send(text));
        else send(text);
      };
      // sync.ts installs onmessage after dialing. Wrap each new socket, including reconnects.
      queueMicrotask(() => {
        const receive = socket.onmessage!;
        socket.onmessage = event => {
          if (wire.incoming) wire.incoming(JSON.parse(event.data), () => receive(event), socket);
          else receive(event);
        };
      });
      return socket;
    } });
    await Ed.whenIdle();
    assert.equal(L.S.mode, mode);
    L.evalText('(set! corfu-auto #f)');
  };
  function show(b: Edwin, point = 0) {
    Ed.setWindowBuffer(b);
    L.evalText('(evil-emacs-state)');
    b.pt = point;
  }
  function list(name: string, ...pieces: (string | [Edwin, number, number])[]) {
    const view = L.call('compose-excerpts', [name, L.list(...pieces.map(p => typeof p === 'string' ? p : [p[0], p[1] + 1, p[2] + 1]))]);
    show(view);
    L.evalText('(excerpt-list-mode) (evil-emacs-state)');
    return view as Edwin;
  }
  return { Ed, L, sync, wire, attach, show, list,
    async key(key: string) { Ed.feedKey(key, true); await Ed.whenIdle(); },
    async command(name: string) { Ed.feedKey(`<cmd:${name}>`); await Ed.whenIdle(); } };
}

export type SharedFrame = ReturnType<typeof frame>;

// A test that runs out of time during the setup never gets STOP; its frames would dial for ever.
const frames = new Set<SharedFrame>();
after(() => { for (const f of frames) f.sync.shutdown(); });

export async function sharedFrames({ ssh = false, fault }: { ssh?: boolean; fault?: string } = {}) {
  const dir = makeDir();
  const direct = transport(dir.cfg.socket);
  const author = frame('excerpts-author', ssh ? () => sshTransport(dir.cfg.socket) : direct);
  const peer = frame('excerpts-peer', direct);
  frames.add(author).add(peer);
  const oracle = new EditClient(dir.cfg.socket);
  let child: Awaited<ReturnType<typeof startEdwind>> | undefined;
  const stop = async () => {
    author.sync.shutdown(); peer.sync.shutdown();
    if (oracle.sock) oracle.close();
    if (child) await stopEdwind(child);
    rmSync(dir.root, { recursive: true, force: true });
  };
  try {
    child = await startEdwind(dir, { env: { CREDENTIALS_DIRECTORY: undefined, EDWIND_FAULT: fault } });
    await author.attach(); await peer.attach();
    await oracle.connect();
    assert.equal((await oracle.hello({ caps: { tangleReview: true } })).t, 'welcome');
  } catch (e) { await stop(); throw e; }
  return { author, peer, oracle, dir, stop,
    note(id: string, text: string) {
      const file = join(dir.dirs.notes, id);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    } };
}

export function pair(frame: SharedFrame, a: Edwin, b: Edwin, reordered = false) {
  const aStart = a.text.indexOf(body), bStart = b.text.indexOf('bravo');
  assert.ok(aStart >= 0 && bStart >= 0);
  const left: [Edwin, number, number] = [a, aStart, aStart + body.length];
  const right: [Edwin, number, number] = [b, bStart, bStart + 'bravo'.length];
  return reordered ? frame.list('Peer reading order', 'B: ', right, ' then ', left)
    : frame.list('Author reading order', 'A: ', left, ' / ', right, ' / duplicate ', left);
}
