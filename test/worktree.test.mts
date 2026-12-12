import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

// A deterministic slow backend to separate the authority and frame boundary from the
// real Git/JJ process tests. In particular two identical reads are different requests.
for (const mode of ['direct', 'gen'] as const) test(`worktree request, stream and issuing window stay paired (${mode})`, async () => {
  const { Ed, EdHost, L } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  EdHost.proc = {}; EdHost.files = { resolve: (p: string) => p, truename: (p: string) => p, cwd: '/tree' };
  const origin = Ed.getBufferCreate('worktree file'); origin.file = '/tree/a';
  const other = Ed.getBufferCreate('other worktree file'); other.file = '/other/b';
  const make = (buffer: Edwin) => Ed.makeFrame(null, { buffer, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  const a = make(origin), b = make(other); Ed.selectFrame(a);
  let releases = 0, publications = 0;
  const ready = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  Ed.openWorktreeRepo = async (dir: string, backend: string, onClose: (stop: () => void) => void) => {
    assert.equal(dir, '/tree'); assert.equal(backend, 'git');
    onClose(() => { ++releases; }); return { root: dir, vcs: 'git' };
  };
  Ed.checkWorktreeRepo = () => {};
  Ed.worktreeProviders['git:status'] = (ctx: Edwin) => ({ requireExhausted: true,
    async read() { ready.resolve(); await finish.promise; ctx.check(); return { rows: [['a', 1, 'issued']], done: true }; },
    publish() { ++publications; assert.equal(Ed.E.frame, a); assert.equal(Ed.E.current, origin);
      const view = Ed.freshBuffer('worktree report'); Ed.registerBuffer(view); view.readOnly = true;
      Ed.setWindowBuffer(view); return view; }, close() {},
  });
  const git = L.intern('git'), status = L.intern('status');
  const open = async () => {
    const o = L.call('%worktree-origin', [git, status, false]);
    const r = await Ed.callWithEditorIO(L.intern('worktree-open'), [o, git]);
    assert.throws(() => L.call('worktree-snapshot', [r, L.intern('log'), false]));
    const s = L.call('worktree-snapshot', [r, status, false]); return { o, r, s };
  };
  try {
    const x = await open(), y = await open(), publish = (...args: Edwin[]) => L.call('%worktree-publish!', args);
    assert.throws(() => publish(x.o, y.r, y.s)); assert.throws(() => publish(x.o, x.r, y.s));
    for (const args of [[x.o, y.r], [x.o, y.r, y.s], [x.o, x.r, y.s]]) assert.throws(() => L.call('%worktree-receipt', args));
    assert.equal(L.call('%worktree-receipt', [x.o, x.r, x.s]), x.s);
    assert.throws(() => publish(x.o, x.r, x.s), 'no rows have been delivered');
    assert.equal(publications, 0); assert.equal(Ed.E.current, origin);
    L.call('view-stream-close!', [y.s]); assert.equal(releases, 1);
    L.evalText('(define (read-and-publish o r s) (view-stream-next s 1 4) (%worktree-publish! o r s))');
    const reading = Ed.callWithEditorIO(L.intern('read-and-publish'), [x.o, x.r, x.s]);
    await ready.promise; Ed.selectFrame(b);
    assert.throws(() => publish(x.o, x.r, x.s)); finish.resolve();
    const shown = await reading; assert.equal(publications, 1); assert.equal(a.sel.buffer, shown);
    assert.equal(Ed.E.frame, b); assert.equal(Ed.E.current, other);
    Ed.selectFrame(a); L.call('view-stream-close!', [x.s]);
    assert.equal(releases, 1, 'published view keeps its repository identity');
    L.call('kill-buffer', [shown]); assert.equal(releases, 2);
    Ed.setWindowBuffer(origin);
    const z = await open(); origin.file = '/tree/reopened';
    await assert.rejects(Ed.callWithEditorIO(L.intern('view-stream-next'), [z.s, 1, 4]));
    assert.equal(publications, 1); assert.equal(releases, 3);
    let closed = 0;
    Ed.forkWorktreeRepo = (r: Edwin, onClose: (stop: () => void) => void) => { onClose(() => { ++closed; }); return { ...r }; };
    const handle = await Ed.callWithEditorIO(L.intern('worktree-open'), ['/tree', git]);
    const one = L.call('worktree-snapshot', [handle, status, false]), two = L.call('worktree-snapshot', [handle, status, false]);
    L.call('view-stream-close!', [one]); assert.equal(closed, 1); assert.equal(releases, 3);
    assert.equal((await Ed.callWithEditorIO(L.intern('view-stream-next'), [two, 1, 4]))[0][0][2], 'issued');
    L.call('worktree-close!', [handle]); assert.equal(closed, 2); assert.equal(releases, 4);
    await assert.rejects(Ed.callWithEditorIO(L.intern('view-stream-next'), [two, 1, 4]));
    Ed.worktreeProviders['git:status'] = () => {
      let captured = false;
      return { read: async () => { captured = true; return { rows: [['a', 1, 'source']], done: false }; },
        readBuffered: () => captured ? { rows: [['b', 1, 'buffered']], done: false } : undefined,
        close() {} };
    };
    const cached = await open(), pull = () => Ed.callWithEditorIO(L.intern('view-stream-next'), [cached.s, 1, 4]);
    assert.equal((await pull())[0][0][2], 'source');
    assert.equal((await pull())[0][0][2], 'buffered');
    Ed.checkWorktreeRepo = () => { throw new Error('repository replaced'); };
    await assert.rejects(pull(), /repository replaced/, 'a cached reply must not outlive repository revocation');
  } finally { finish.resolve(); b.destroy(); a.destroy(); }
});
