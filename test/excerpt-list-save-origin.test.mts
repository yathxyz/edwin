import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import { makeDocument } from './frame-input.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, command, files } = await excerptFixture({ checkedFiles: true });
function dirty(name: string) {
  const file = files.resolve(name); writeFileSync(file, 'original\n');
  const b = L.call('find-file', [file]); Ed.setWindowBuffer(b); ev('(evil-emacs-state)');
  b.pt = b.rope.length; Ed.insertText(b, 'change\n'); return b;
}
function showList(...sources: Edwin[]) {
  const pieces = sources.flatMap(b => [[b, 1, 5], ' | ']);
  const view = L.call('compose-excerpts', ['*Save origin*', L.list(...pieces)]);
  Ed.setWindowBuffer(view); ev('(excerpt-list-mode) (evil-emacs-state)'); view.pt = 1; return view;
}
const disk = (b: Edwin) => readFileSync(b.file, 'utf8');

test('a Scheme-queued save is an ordinary source save, not an export', async () => {
  const b = dirty('plain-save.md'), output = files.resolve('not-an-export.txt');
  Ed.insertText(b, '~~~text tangle=not-an-export.txt\nbody\n~~~\n');
  ev('(unread-editor-key! "<cmd:save-buffer>" #t)'); await Ed.whenIdle();
  assert.equal(disk(b), b.text); assert.equal(existsSync(output), false);
});

test('a pre-command hook cannot redirect a single-source save to another occurrence', async () => {
  const a = dirty('hook-left'), b = dirty('hook-right'), list = showList(a, b);
  ev('(setq-local pre-command-hook (list (lambda () (goto-char 9))))');
  try { await command('save-source-at-point'); }
  finally { ev("(setq-local pre-command-hook '())"); }
  assert.deepEqual([disk(a), disk(b)], ['original\n', 'original\n']);
  assert.match(E.echo, /occurrence.*changed/i);
  list.pt = 1; await command('save-source-at-point'); assert.equal(disk(a), a.text);
});

for (const kind of ['replayed', 'unread', 'typeahead', 'generic']) {
  test(`${kind} input cannot approve whole-file saves in the list`, async () => {
    const a = dirty(`consent-${kind}-a`), b = dirty(`consent-${kind}-b`); showList(a, b);
    if (kind === 'typeahead') await ed.keys('C-x C-s !');
    else {
      await ed.keys('C-x C-s'); assert.match(E.prompt, /Save whole source/);
      if (kind === 'generic') Ed.feedKey('!');
      else ev(`(unread-editor-key! "!" ${kind === 'unread' ? '#t' : '#f'})`);
      await Ed.whenIdle();
    }
    try { assert.deepEqual([disk(a), disk(b)], ['original\n', 'original\n']); }
    finally { if (E.prompt) await ed.keys('C-g'); }
    await ed.keys('C-x C-s'); await ed.keys('!');
    assert.deepEqual([disk(a), disk(b)], [a.text, b.text]);
  });
}

test('a queued save chord does not save the selected buffer of a different frame', async () => {
  const a = dirty('queue-left'), b = dirty('queue-right'), doc = makeDocument();
  const make = (buffer: Edwin) => { const el = doc.createElement('div'); doc.body.appendChild(el); return Ed.makeFrame(el, { buffer }); };
  const origin = make(a), other = make(b);
  try {
    Ed.selectFrame(origin); const pending = ed.keys('C-x C-s'); Ed.selectFrame(other); await pending;
    assert.deepEqual([disk(a), disk(b)], ['original\n', 'original\n']);
    await ed.keys('C-x C-s'); assert.equal(disk(b), b.text);
  } finally { other.destroy(); origin.destroy(); }
});

test('switching frames preserves queued editing keys without replaying a stale save or stealing a live key', async () => {
  const a = dirty('preserved-left'), b = dirty('preserved-right'), doc = makeDocument();
  const make = (buffer: Edwin) => { const el = doc.createElement('div'); doc.body.appendChild(el); return Ed.makeFrame(el, { buffer }); };
  const origin = make(a), other = make(b);
  try {
    Ed.selectFrame(origin); origin.setPoint(a.rope.length);
    const pending = ed.keys('a C-x C-s b C-x');
    Ed.selectFrame(other); other.setPoint(b.rope.length); await ed.keys('x'); await pending;
    assert.equal(E.frame, other); assert.equal(E.current, b);
    assert.equal(b.text, 'original\nchange\nx');
    Ed.selectFrame(origin); await ed.keys('c');
    assert.equal(a.text, 'original\nchange\nabc');
    assert.deepEqual([disk(a), disk(b)], ['original\n', 'original\n']);
  } finally { other.destroy(); origin.destroy(); }
});

test('a resumed key cannot manufacture fresh authority by requeueing a save', async () => {
  const a = dirty('resumed-remap-a'), b = dirty('resumed-remap-b');
  ev(`(define-command (test-requeue-save) (interactive) (unread-editor-key! "<cmd:save-buffer>" #t))`);
  const backend = { size: () => ({ cols: 80, rows: 24 }), draw() {} };
  const origin = Ed.makeFrame(null, { backend, buffer: a }), other = Ed.makeFrame(null, { backend, buffer: b });
  try {
    Ed.selectFrame(origin); const pending = command('test-requeue-save'); Ed.selectFrame(other); await pending;
    Ed.selectFrame(origin); await Ed.whenIdle();
    assert.equal(disk(a), 'original\n');
    await command('test-requeue-save'); assert.equal(disk(a), a.text);
  } finally { other.destroy(); origin.destroy(); }
});

test('parked typeahead never edits the replacement window of its frame', async () => {
  const a = dirty('rebound-left'), b = dirty('rebound-right');
  const backend = { size: () => ({ cols: 80, rows: 24 }), draw() {} };
  const origin = Ed.makeFrame(null, { backend, buffer: a }), other = Ed.makeFrame(null, { backend, buffer: b });
  try {
    Ed.selectFrame(origin); const pending = ed.keys('a'); Ed.selectFrame(other); await pending;
    origin.showBuffer(b); Ed.selectFrame(origin); await Ed.whenIdle();
    assert.equal(b.text, 'original\nchange\n');
  } finally { other.destroy(); origin.destroy(); }
});

test('an abandoned confirmation leaves the new frame’s first editing key alone', async () => {
  const a = dirty('answer-left'), b = dirty('answer-right'), view = showList(a);
  const backend = { size: () => ({ cols: 80, rows: 24 }), draw() {} };
  const origin = Ed.makeFrame(null, { backend, buffer: view }), other = Ed.makeFrame(null, { backend, buffer: b });
  try {
    Ed.selectFrame(origin); await ed.keys('C-x C-s'); assert.match(origin.prompt, /Save whole source/);
    Ed.selectFrame(other); other.setPoint(b.rope.length); await ed.keys('y');
    assert.equal(b.text, 'original\nchange\ny'); assert.equal(disk(a), 'original\n');
  } finally { other.destroy(); origin.destroy(); }
});

test('a single character composed during the live save prompt confirms its source', async () => {
  const a = dirty('ime-source'), view = showList(a), doc = makeDocument();
  const el = doc.createElement('div'); doc.body.appendChild(el);
  const frame = Ed.makeFrame(el, { buffer: view }), input = frame.el('input');
  try {
    Ed.selectFrame(frame); await ed.keys('C-x C-s'); assert.match(frame.prompt, /ime-source/);
    input.dispatch('compositionstart', { isTrusted: true });
    input.dispatch('compositionend', { isTrusted: true, data: 'y' });
    await Ed.whenIdle(); assert.equal(disk(a), a.text, E.echo);
  } finally { frame.destroy(); }
});

test('a scripted start or end, a commit from an earlier prompt, and a paste cannot approve a source save', async () => {
  const a = dirty('untrusted-source'), view = showList(a), doc = makeDocument();
  const el = doc.createElement('div'); doc.body.appendChild(el);
  const frame = Ed.makeFrame(el, { buffer: view }), input = frame.el('input');
  try {
    Ed.selectFrame(frame);
    for (const kind of ['scripted start', 'scripted end', 'earlier prompt', 'paste']) {
      await ed.keys('C-x C-s'); assert.match(frame.prompt, /untrusted-source/);
      if (kind === 'paste') {
        input.value = 'y'; input.dispatch('input', { isTrusted: true, inputType: 'insertFromPaste', data: 'y' });
      } else {
        input.dispatch('compositionstart', { isTrusted: kind !== 'scripted start' });
        if (kind === 'earlier prompt') {
          await ed.keys('C-g'); await ed.keys('C-x C-s'); assert.match(frame.prompt, /untrusted-source/);
        }
        input.dispatch('compositionend', { isTrusted: kind !== 'scripted end', data: 'y' });
      }
      await Ed.whenIdle(); assert.equal(disk(a), 'original\n', kind);
    }
  } finally { frame.destroy(); }
});

for (const queued of ['chord', 'unread event']) test(`a queued ${queued} cannot save a replacement window buffer`, async () => {
  const a = dirty(`queued-from-${queued}`), b = dirty(`queued-to-${queued}`);
  Ed.setWindowBuffer(a);
  if (queued === 'chord') { Ed.feedKey('C-x', true); Ed.feedKey('C-s', true); }
  else ev('(unread-editor-key! "<cmd:save-buffer>" #t)');
  Ed.setWindowBuffer(b); await Ed.whenIdle();
  assert.deepEqual([disk(a), disk(b)], ['original\n', 'original\n']);
  await ed.keys('C-x C-s'); assert.equal(disk(b), b.text);
});

test('a checked handler cannot flush its real buffer even after catching a save error', async () => {
  const b = dirty('checked-handler'), handlers = L.get('self-insert-handlers'), key = 'λ', previous = handlers.get(key);
  try {
    ev(`(define checked-save-hooks 0)
        (define checked-save-error #f)
        (setq-local before-save-hook (list (lambda () (set! checked-save-hooks (+ checked-save-hooks 1)))))
        (hash-table-set! self-insert-handlers "${key}" (lambda (s) (insert "!")
          (with-current-buffer (get-buffer ${JSON.stringify(b.name)})
            (guard (e (else (set! checked-save-error (error-message e)))) (save-buffer))) #t))`);
    await ed.type(key);
    assert.equal(disk(b), 'original\n'); assert.equal(b.text, 'original\nchange\n');
    assert.match(ev('checked-save-error'), /save.*draft/i); assert.equal(ev('checked-save-hooks'), 0);
    await ed.keys('C-x C-s'); assert.equal(disk(b), b.text);
  } finally { if (previous === undefined) handlers.delete(key); else handlers.set(key, previous); }
});

test('a caught write-region in a checked edit cannot create another file', async () => {
  const b = dirty('region-source'), output = files.resolve('region-copy');
  const handlers = L.get('self-insert-handlers'), key = 'λ', previous = handlers.get(key);
  try {
    ev(`(hash-table-set! self-insert-handlers "${key}" (lambda (s) (insert "!")
          (guard (e (else #f)) (write-region #f #f ${JSON.stringify(output)})) #t))`);
    await ed.type(key);
    assert.equal(existsSync(output), false); assert.equal(b.text, 'original\nchange\n');
  } finally { if (previous === undefined) handlers.delete(key); else handlers.set(key, previous); }
});
