// One image per evaluator process (also run with EDWIN_TEST_MODE=gen).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import type { Edwin } from './headless.mts';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, command, paste, openNote, groups } = await excerptFixture();
ev(`(define-command (excerpt-test-paste-selection) (interactive)
      (let ((a (region-beginning)) (z (region-end))) (delete-region a z) (goto-char a) (clipboard-yank)))`);
ev(`(define-command (excerpt-test-edit-both-edges) (interactive)
      (goto-char (point-min)) (insert "🌱")
      (goto-char (point-max)) (insert "🍂"))`);
const prefix = 'prose 😀\r\n~~~~python {#id}\r\n', suffix = '\r\n~~~~~\r\nafter\r\n';

test('parent and excerpt share one source history and save the entire note, including collateral edits', async () => {
  const { file, source, main, view, pane } = await openNote(prefix + 'abc' + suffix, prefix.length);
  assert.equal(ev('(buffer-file-name)'), false);
  assert.ok(ev('(excerpt-source-buffer)') === source);
  assert.equal(ev('(buffer-string)'), 'abc');
  const check = (body: string) => { assert.equal(view.text, body); assert.equal(source.text, prefix + body + suffix); };
  let count = groups(source);
  for (const [window, p, insert, body] of [
    [main, prefix.length, 'A', 'Aabc'], [pane, 0, 'V', 'VAabc'],
    [main, prefix.length + 5, 'Z', 'VAabcZ'], [pane, 6, 'W', 'VAabcZW'],
  ] as const) {
    Ed.selectWindow(window); E.current.pt = p; await paste(insert); check(body);
    assert.equal(groups(source), ++count, 'one source group per command');
  }
  ev('(evil-normal-state) (evil-set-register #\\a "longer 😀") (evil-select-region 5 (point-max))');
  await ed.type('"ap'); check('VAablonger 😀'); ev('(evil-emacs-state)');
  assert.equal(groups(source), ++count, 'deletion and paste form one group');
  Ed.selectWindow(main); await command('undo'); check('VAabcZW');
  Ed.selectWindow(pane); await command('undo-redo'); check('VAablonger 😀');
  await command('undo'); check('VAabcZW');
  Ed.selectWindow(main); source.pt = 0; await paste('new ');
  Ed.selectWindow(pane); await command('undo');
  assert.match(E.echo, /excerpt-visit-source/); assert.equal(source.text, 'new ' + prefix + 'VAabcZW' + suffix);
  ev('(set-buffer-modified-p #f)'); assert.equal(ev('(buffer-modified-p)'), true);
  // The actual save dispatch, including both hooks and the final-newline policy, runs with the owner current.
  ev(`(define excerpt-save-owners '()) (define (record-excerpt-save) (set! excerpt-save-owners (cons (current-buffer) excerpt-save-owners)))
      (add-hook! 'before-save-hook record-excerpt-save) (add-hook! 'after-save-hook record-excerpt-save)`);
  try { await ed.keys('C-x C-s'); } finally { ev(`(remove-hook! 'before-save-hook record-excerpt-save) (remove-hook! 'after-save-hook record-excerpt-save)`); }
  assert.ok(L.arr(ev('excerpt-save-owners')).length === 2 && L.arr(ev('excerpt-save-owners')).every((b: Edwin) => b === source));
  assert.deepEqual(readFileSync(file), Buffer.from('new ' + prefix + 'VAabcZW' + suffix));
  assert.ok(E.current === view && !source.modified && !view.modified && view.file === null);
  assert.throws(() => ev(`(write-file ${JSON.stringify(file)})`), /excerpt/i);
  assert.throws(() => ev(`(write-region #f #f ${JSON.stringify(file)})`), /excerpt/i);
  view.pt = 3; await command('excerpt-visit-source');
  assert.ok(E.sel === main); assert.equal(source.pt, 4 + prefix.length + 3);
});

test('both restrictions, read-only, two windows on one view and failed multi-step commands respect the fence', async () => {
  const body = 'abc😀\r\ndef', text = prefix + body + suffix;
  const { source, main, view, pane } = await openNote(text, prefix.length);
  const second = Ed.splitWindow(pane, 'below'); second.pt = 2;
  const initial = groups(source);
  ev('(narrow-to-region 2 4)'); assert.equal(ev('(buffer-string)'), 'bc');
  assert.equal(Ed.renderBuffer(view, { runs: true })[0].text, 'bc');
  assert.throws(() => ev('(delete-region 1 4)'));
  ev('(widen)'); assert.equal(ev('(buffer-string)'), body);
  for (const p of [4, 6]) { view.pt = p; await paste('BAD'); assert.equal(source.text, text, 'no insertion inside emoji or CRLF'); }
  ev('(set-mark 2) (goto-char (point-max))'); E.pasteText = '\r\n~~~~~\r\nescaped';
  await command('excerpt-test-paste-selection'); assert.equal(source.text, text, 'illegal paste rolls back its selection deletion');
  assert.throws(() => ev(`(replace-region 1 ${body.length + 2} "bad")`));
  ev('(narrow-to-region 2 4)');
  Ed.selectWindow(main); Ed.restrictBuffer(source, prefix.length, source.rope.length); Ed.selectWindow(pane);
  assert.equal(ev('(point-min)'), 1); assert.equal(ev('(point-max)'), 1);
  assert.equal(Ed.renderBuffer(view, { runs: true, count: 2 })[0].text, '');
  ev('(widen)'); assert.equal(ev('(buffer-string)'), ''); await paste('hidden'); assert.equal(source.text, text);
  Ed.restrictBuffer(source); assert.equal(view.text, body);
  source.readOnly = true; assert.equal(ev('(buffer-read-only?)'), true);
  view.pt = 1; await paste('no'); assert.equal(source.text, text);
  source.readOnly = false; ev('(read-only-mode)'); await paste('no'); assert.equal(source.text, text);
  ev('(read-only-mode)'); assert.equal(groups(source), initial);
  Ed.selectWindow(second); view.pt = 3; Ed.selectWindow(pane); view.pt = 0;
  await paste('yes'); assert.equal(second.pt, 6); assert.equal(view.text, 'yes' + body);
  Ed.selectWindow(main); source.pt = prefix.length; await paste('!'); assert.equal(view.text, '!yes' + body); assert.equal(second.pt, 7);
});

test('live clipped properties, source identity and unavailable excerpts survive name reuse without retargeting', async () => {
  const { file, source, main, view, pane } = await openNote(prefix + 'abc' + suffix, prefix.length);
  Ed.setTextProperty(source, prefix.length - 1, prefix.length + 2, 'face', 'kw', false);
  assert.equal(ev("(get-text-property 1 'face)"), 'kw'); assert.equal(ev("(get-text-property 3 'face)"), false);
  ev("(put-text-property 2 3 'face 'st)"); assert.equal(Ed.getTextProperty(source, prefix.length + 1, 'face'), 'kw');
  const row = Ed.renderBuffer(view, { runs: true, active: false })[0];
  assert.equal(row.text, 'abc'); assert.ok(row.runs.some((r: Edwin) => r.s === 1 && /\bst\b/.test(r.cls)));
  const name = view.name; L.call('kill-buffer', [view]);
  assert.ok(E.buffers.includes(source)); Ed.selectWindow(main); source.pt = prefix.length;
  await command('markdown-edit-code-body'); const next = E.current;
  assert.equal(next.name, name); assert.ok(next !== view); assert.equal(next.text, 'abc');
  const latestPane = E.sel; L.call('kill-buffer', [source]);
  const replacement = L.call('find-file', [file]); assert.equal(replacement.name, source.name); assert.ok(replacement !== source);
  Ed.setWindowBuffer(next, latestPane); Ed.selectWindow(latestPane); assert.equal(ev('(buffer-string)'), '');
  assert.equal(ev('(excerpt-source-buffer)'), false); await paste('oops'); assert.equal(replacement.text, prefix + 'abc' + suffix);
  assert.throws(() => ev('(save-buffer)'), /unavailable/i);
});

test('the first edit owns the structural separator in an adjacent empty CRLF fence', async () => {
  const { source, view, pane, main } = await openNote(prefix + suffix.slice(2), prefix.indexOf('~~~~'));
  assert.equal(view.text, ''); const initial = groups(source);
  await paste('a\r\nb'); assert.equal(view.text, 'a\r\nb'); assert.equal(source.text, prefix + 'a\r\nb' + suffix);
  assert.equal(groups(source), initial + 1); await command('undo'); assert.equal(source.text, prefix + suffix.slice(2));
  Ed.selectWindow(main); await command('undo-redo'); assert.equal(source.text, prefix + 'a\r\nb' + suffix);
  Ed.selectWindow(pane); ev('(set-mark (point-min)) (goto-char (point-max))'); E.pasteText = '';
  await command('excerpt-test-paste-selection'); assert.equal(view.text, ''); assert.equal(source.text, prefix + suffix);
});

for (const head of ['', '> ']) test(`draft reads ${head ? 'quoted' : 'plain'} CRLF fence edges in source coordinates`, async () => {
  const prose = 'before 😀\r\n'.repeat(400), opener = head + '~~~scheme\r\n', closer = head + '~~~ \t\r\n';
  const first = '😀first', last = 'last😀', body = `${head}${first}\r\n${head}${last}`;
  const prefix = prose + opener, suffix = '\r\n' + closer + 'after 😀\r\n'.repeat(400), note = prefix + body + suffix;
  const { source, view } = await openNote(note, prefix.length);
  const count = groups(source), checkDraft = Ed.hooks.fenceDraftBody;
  const observations: unknown[] = [];
  Ed.hooks.fenceDraftBody = (owner: Edwin, bounds: Edwin, draft: Edwin, close: number, rows: Edwin) => {
    if (owner === source) {
      const { rope } = view, line = rope.lineStart(2);
      observations.push({
        before: source.text,
        opener: draft.slice(bounds.open - 2, bounds.start),
        closer: draft.slice(close - 2, Ed.eol(draft, close) + 1),
        body: [rope.slice(0, line), rope.slice(line), rope.codePointAt(0)],
        search: [rope.indexOf('first\r\nlast'), rope.lastIndexOf('😀')],
      });
    }
    return checkDraft(owner, bounds, draft, close, rows);
  };
  try { await command('excerpt-test-edit-both-edges'); }
  finally { Ed.hooks.fenceDraftBody = checkDraft; }
  const logical = `🌱${first}\r\n${last}🍂`;
  assert.deepEqual(observations, [{
    before: note, opener: '\r\n' + opener, closer: '\r\n' + closer,
    body: [`🌱${first}\r\n`, `${last}🍂`, 0x1f331],
    search: [logical.indexOf('first\r\nlast'), logical.lastIndexOf('😀')],
  }]);
  assert.equal(view.text, logical);
  assert.equal(source.text, `${prefix}${head}🌱${first}\r\n${head}${last}🍂${suffix}`);
  assert.equal(groups(source), count + 1);
  await command('undo');
  assert.equal(source.text, note);
  ev('(set-mark (point-min)) (goto-char (point-max))'); E.pasteText = 'first\r\n~~~\r\nlast';
  await command('excerpt-test-paste-selection');
  assert.equal(source.text, note, 'a newly inserted closer must also roll back the preceding deletion');
  assert.equal(view.text, `${first}\r\n${last}`);
});

test('a source edit during the draft write check invalidates the entire private batch', async () => {
  const note = prefix + '😀\r\nlast' + suffix, external = 'external\r\n';
  const { source, view } = await openNote(note, prefix.length);
  const prior = Ed.hooks.checkEdit;
  Ed.hooks.checkEdit = (b: Edwin, pos: number, del: number, ins: string) => {
    prior?.(b, pos, del, ins);
    if (b !== source) return;
    Ed.hooks.checkEdit = prior;
    Ed.applyOps(source, [[0, 0, external]]);
  };
  try { await command('excerpt-test-edit-both-edges'); }
  finally { Ed.hooks.checkEdit = prior; }
  assert.match(E.echo, /changed during this command/);
  assert.equal(source.text, external + note);
  assert.equal(view.text, '😀\r\nlast');
  view.pt = 0;
  await paste('live');
  assert.equal(source.text, external + prefix + 'live😀\r\nlast' + suffix);
});

test('a structurally different block cannot inherit an old writable view; shared source writes are refused', async () => {
  const { source, view, main, pane } = await openNote(prefix + 'abc' + suffix, prefix.length);
  const text = source.text;
  source.shared = true;
  try { await paste('unsafe'); assert.equal(source.text, text); } finally { source.shared = false; }
  Ed.selectWindow(main); source.pt = 0; await paste('~~~~javascript\r\n');
  Ed.selectWindow(pane); assert.equal(view.text, ''); await paste('stale'); assert.equal(source.text, '~~~~javascript\r\n' + text);
});

test('saving from the view applies the source final-newline policy outside the fence', async () => {
  const text = 'before\n```scheme\n42\n```\nafter';
  const { source, file, view, main } = await openNote(text, text.indexOf('42'));
  await paste('!'); const modified = text.replace('42', '!42');
  const count = groups(source);
  ev('(set! require-final-newline #t)');
  try { await ed.keys('C-x C-s'); } finally { ev('(set! require-final-newline #f)'); }
  assert.equal(view.text, '!42'); assert.equal(source.text, modified + '\n');
  assert.deepEqual(readFileSync(file), Buffer.from(modified + '\n')); assert.equal(groups(source), count + 1);
  await command('undo'); assert.match(E.echo, /excerpt-visit-source/); assert.equal(source.text, modified + '\n');
  Ed.selectWindow(main); await command('undo'); assert.equal(source.text, modified); assert.equal(source.modified, true);
});
