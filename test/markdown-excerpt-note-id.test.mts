import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, command, openNote, groups, files } = await excerptFixture();
const { Notes } = globalThis as typeof globalThis & { Notes: {
  idPosition(b: Edwin, id: string): number; idAtPoint(b: Edwin): string | null; findId(id: string): Promise<unknown>;
} };
function visit(name: string, text: string) {
  const file = files.resolve(name);
  writeFileSync(file, text);
  return L.call('find-file', [file]);
}

const refused = /unnarrowed Markdown note/i;
const identified = '---\nid: existing-id\n---\n\nBody.\n';

test('a restriction spanning the entire note allows ID reads but refuses whole-note edits', async () => {
  const b = visit('restricted.md', identified), before = groups(b);
  ev('(narrow-to-region (point-min) (point-max))');
  assert.equal(ev('(note-id-get)'), 'existing-id');
  await command('note-id-get-create');
  assert.match(E.echo, refused);
  assert.equal(b.text, identified);
  assert.equal(Notes.idPosition(b, 'existing-id'), 0);
  assert.deepEqual(await Notes.findId('existing-id'), { buffer: b, pos: 0 });
  assert.equal(groups(b), before);
  ev('(widen)');
  assert.equal(ev('(note-id-get-create)'), 'existing-id');
});

test('a widened Markdown fence can read and navigate its own ID, not change or read its source metadata', async () => {
  const prefix = '---\nid: outside\n---\n```markdown\n', text = prefix + identified + '```\nafter\n';
  const { source, view } = await openNote(text, prefix.length + 2), before = groups(source);
  ev("(set-major-mode! 'markdown-mode) (widen)");
  assert.equal(ev('(note-id-get)'), 'existing-id');
  assert.equal(Notes.idPosition(view, 'outside'), -1);
  await L.call('second-brain-node-find', ['markdown-id:existing-id']);
  assert.equal(E.current, view); assert.equal(view.pt, 0);
  await command('note-id-get-create');
  assert.match(E.echo, refused);
  assert.equal(E.current, view);
  assert.equal(source.text, text);
  assert.equal(groups(source), before);
});

test('a partial note exposes only complete, accessible ID fields and headings', async () => {
  const text = '---\nid: file-id\n---\n# First {#duplicate}\nbody\n# Next {#duplicate}\nSecond {#setext}\n------\n';
  const b = visit('partial-ids.md', text);
  const narrow = (lo: number, hi: number) => ev(`(widen) (narrow-to-region ${lo + 1} ${hi + 1})`);
  const field = text.indexOf('id:'), endField = text.indexOf('\n', field);
  narrow(field, endField);
  assert.equal(ev('(note-id-get)'), 'file-id');
  await L.call('second-brain-node-find', ['markdown-id:file-id']);
  assert.equal(b.pt, field, 'navigation must not jump to the inaccessible opening delimiter');
  narrow(field + 1, endField);
  assert.equal(ev('(note-id-get)'), false);
  assert.equal(Notes.idPosition(b, 'file-id'), -1);
  const next = text.indexOf('# Next'), underline = text.indexOf('------');
  narrow(text.indexOf('body'), underline + 2);
  assert.equal(ev('(note-id-get)'), false);
  assert.equal(Notes.idAtPoint(b), null, 'neither the enclosing hidden heading nor hidden metadata is visible');
  await L.call('second-brain-node-find', ['markdown-id:duplicate']);
  assert.equal(b.pt, next, 'skip the first, inaccessible copy of this heading ID');
  assert.equal(Notes.idAtPoint(b), 'duplicate');
  assert.equal(Notes.idPosition(b, 'setext'), -1, 'a clipped underline does not identify a Setext heading');
  narrow(next, text.length);
  assert.equal(Notes.idPosition(b, 'setext'), text.indexOf('Second'));
});

test('the private Markdown language reader of a composed excerpt cannot assign an ID after widening', async () => {
  const text = '# Title\n\nBody.\n', source = visit('private-reader.md', text), before = groups(source);
  ev(`(define-command (try-list-note-id)
        (interactive)
        (unless (eq? (major-mode) 'markdown-mode) (user-error "Not in Markdown reader"))
        (widen)
        (note-id-get-create))
      (define-key markdown-mode-map "C-c C-q" 'try-list-note-id)`);
  const list = L.call('compose-excerpts', ['Note ID reader', L.list('prefix ', [source, 1, text.length + 1])]);
  Ed.setWindowBuffer(list); ev('(evil-emacs-state)'); list.pt = 'prefix # '.length;
  await ed.keys('C-c C-q');
  assert.match(E.echo, refused);
  assert.equal(source.text, text);
  assert.equal(groups(source), before);
});

test('the checked write aborts when a before-change hook narrows and widens again', async () => {
  const text = '# Title\n\nBody.\n', b = visit('transient-restriction.md', text), before = groups(b);
  ev(`(setq-local before-change-functions
        (list (lambda (start end) (narrow-to-region 1 2) (widen))))`);
  await command('note-id-get-create');
  assert.match(E.echo, /edit target changed/i);
  assert.equal(b.text, text);
  assert.equal(groups(b), before);
});

test('ID assignment preserves literal CRLF, logical point and the unsaved file', async () => {
  const body = '# Title\r\n\r\nBody.\r\n', b = visit('crlf-note.md', body), before = groups(b);
  b.pt = body.indexOf('Body.');
  await command('note-id-get-create');
  const id = ev('(note-id-get)');
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.equal(b.text, `---\r\nid: ${id}\r\n---\r\n\r\n${body}`);
  assert.equal(b.pt, b.text.indexOf('Body.'));
  assert.equal(readFileSync(b.file, 'utf8'), body);
  assert.equal(groups(b), before + 1);
  await command('undo');
  assert.equal(b.text, body);

  const invalid = '---\r\nid: invalid ID\r\n---\r\n\r\n' + body, second = visit('replace-id.md', invalid);
  second.pt = invalid.indexOf('id:');
  const replacement = ev('(note-id-get-create)');
  assert.equal(second.text, invalid.replace('invalid ID', replacement));
  assert.equal(second.pt, second.text.indexOf('id:'));
  assert.equal(ev('(note-id-get)'), replacement);
});

test('an unsaved open ID wins before the local index, and an unsaved removal vetoes a stale hit', async () => {
  const b = visit('open-id.md', identified.replace('existing-id', 'disk-id')), indexCopy = files.resolve('indexed-copy.md');
  writeFileSync(indexCopy, identified.replace('existing-id', 'unsaved-id'));
  const requests: string[] = [];
  L.D('%local-note-id-location', 'ID', 'Synthetic local index.', ([id]: [string]) => {
    requests.push(id);
    return [id === 'unsaved-id' ? indexCopy : b.file, 1];
  });
  const from = b.text.indexOf('disk-id');
  Ed.replaceText(b, from, from + 'disk-id'.length, 'unsaved-id');
  Ed.setWindowBuffer(Ed.getBuffer('*scratch*'));
  assert.deepEqual(await Notes.findId('unsaved-id'), { buffer: b, pos: 0 });
  assert.deepEqual(requests, [], 'an open ID never enters the index');
  await assert.rejects(Notes.findId('disk-id'), /current buffer does not expose note ID/);
  assert.deepEqual(requests, ['disk-id']);
});
