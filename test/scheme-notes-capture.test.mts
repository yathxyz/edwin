import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadSchemeIn, MODES, SCHEME_SOURCE } from './scheme-load.mts';

const civil = readFileSync(new URL('../scm/notes-civil.scm', import.meta.url), 'utf8');
const capture = readFileSync(new URL('../scm/notes-capture.scm', import.meta.url), 'utf8');
const instant = Date.UTC(2024, 1, 29, 17, 5, 7) / 1000;
const id = '0175b055-7d47-451b-9bb4-23a9140c2fc3';

for (const mode of MODES) {
  function setup() {
    const s = loadSchemeIn(SCHEME_SOURCE, { SCHEME_MODE: mode });
    const ev = (code: string) => s.evalString(code, 'notes-capture-test');
    const files = new Map<string, { file: string; text: string }>();
    const prompts: string[] = [];
    const origin = {};
    let selected = origin;
    let key = 's';
    ev('(define-macro (defvar name value doc) `(define ,name ,value))');
    ev(`(set! current-time (lambda () ${instant}))`);
    s.def('%notes-nfkd', ([value]: [string]) => value.normalize('NFKD'));
    s.def('%notes-uuid', () => id);
    s.def('%notes-capture-origin', () => selected);
    s.def('keyboard-quit', () => { throw new s.SchemeError('quit', 'Quit'); });
    s.def('read-editor-key', ([prompt]: [string]) => {
      prompts.push(prompt);
      selected = {}; // Selection changed while the prompt was open.
      return [key, key.length === 1 ? key : false, false, true];
    });
    s.def('%notes-create!', ([token, file, text]: [object, string, string]) => {
      assert.equal(token, origin, 'create must use the origin captured before the prompt');
      if (files.has(file)) return false;
      const buffer = { file, text };
      files.set(file, buffer);
      return buffer;
    });
    s.evalString(civil, 'notes-civil.scm');
    s.evalString(capture, 'notes-capture.scm');
    const run = (title: string) => s.callProc(s.gref('notes--capture'), [title]);
    return { s, ev, files, prompts, run, choose(value: string) { key = value; } };
  }

  test(`${mode}: choose the source template and capture its normalized filename and cursor`, () => {
    const { ev, files, prompts, run } = setup();
    ev('(set! note-directory "notes/")');
    const stamp = ev(`(notes--strftime "%Y%m%d%H%M%S" ${instant})`);
    const [noteId, file, cursor, buffer] = run('  Café / 東京 ①  ');
    assert.deepEqual(prompts, ['Capture template: [n] note  [c] concept  [p] project  [s] source ']);
    assert.equal(noteId, id);
    assert.equal(file, `notes/references/${stamp}-cafe_東京_1.md`);
    assert.equal(buffer, files.get(file));
    assert.ok(buffer);
    assert.equal(buffer.text.slice(cursor), '\n\n## Notes\n\n## Links\n');
    assert.ok(buffer.text.endsWith('\n## Summary\n\n\n## Notes\n\n## Links\n'));
  });

  test(`${mode}: escape front matter and interpolate literal values with the first UTF-16 cursor`, () => {
    const { s, ev, prompts, run } = setup();
    const title = 'Quote" \\ ${id} %? %<%Y> 😺\r\n---\u0000\u0085\u2028';
    const line = title.replace(/[\r\n]+/g, ' ');
    const tag = 'a"\n---\\😺';
    s.gset('note-capture-templates', s.list(s.list('x', 'Example', 'nested/${id}.MARKDOWN', '${title}%?after %?${missing} ${id}', s.list(tag))));
    const [, file, cursor, { text }] = run(title);
    assert.deepEqual(prompts, []);
    assert.equal(file, `nested/${id}.MARKDOWN`);
    const [, titleJSON, createdJSON, tagsJSON] = /^---\nid: .*\ntitle: (.*)\ncreated: (.*)\ntags: (.*)\n---\n\n/m.exec(text)!;
    assert.equal(JSON.parse(titleJSON), line);
    assert.equal(JSON.parse(createdJSON), ev(`(notes--strftime "%FT%T%z" ${instant})`));
    assert.deepEqual(JSON.parse(tagsJSON), [tag]);
    assert.equal(text.slice(text.indexOf('\n---\n\n') + 6, cursor), line);
    assert.equal(text.slice(cursor), `after  ${id}\n`);
  });

  test(`${mode}: cancel, reject unsafe paths, and leave an existing empty file intact`, () => {
    const cancelled = setup();
    cancelled.choose('C-g');
    assert.throws(() => cancelled.run('Cancelled'), { kind: 'quit' });
    assert.equal(cancelled.files.size, 0);
    const { s, files, run } = setup();
    const template = (file: string) => s.gset('note-capture-templates', s.list(s.list('x', 'test', file, '%?', s.NIL)));
    template('${title}.md');
    assert.throws(() => run('../Escape'), /filename placeholder/);
    template('not-markdown.txt');
    assert.throws(() => run('Example'), /target a Markdown file/);
    assert.equal(files.size, 0);
    template('exists.md');
    const existing = { file: 'exists.md', text: '' };
    files.set(existing.file, existing);
    assert.throws(() => run('Example'), /exists\.md already exists/);
    assert.equal(files.get(existing.file), existing);
    assert.equal(existing.text, '');
  });
}
