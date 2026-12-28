import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadSchemeIn, MODES, SCHEME_SOURCE } from './scheme-load.mts';

const civil = readFileSync(new URL('../scm/notes-civil.scm', import.meta.url), 'utf8');
const capture = readFileSync(new URL('../scm/notes-capture.scm', import.meta.url), 'utf8');
const instant = Date.UTC(2024, 1, 29, 17, 5, 7) / 1000;

for (const mode of MODES) {
  function setup() {
    const s = loadSchemeIn(SCHEME_SOURCE, { SCHEME_MODE: mode });
    const ev = (code: string) => s.evalString(code, 'notes-capture-test');
    const prompts: string[] = [];
    let key = 's';
    ev('(define-macro (defvar name value doc) `(define ,name ,value))');
    ev(`(set! current-time (lambda () ${instant}))`);
    s.def('keyboard-quit', () => { throw new s.SchemeError('quit', 'Quit'); });
    s.def('read-editor-key', ([prompt]: [string]) => { prompts.push(prompt); return [key, key.length === 1 ? key : false, false, true]; });
    s.evalString(civil, 'notes-civil.scm');
    s.evalString(capture, 'notes-capture.scm');
    const run = (title: string) => { const [text, point] = s.callProc(s.gref('notes--capture'), [title]); return { text, point }; };
    return { s, ev, prompts, run, choose(value: string) { key = value; } };
  }

  test(`${mode}: a template that is chosen gives the text, the point and the tags`, () => {
    const { ev, prompts, run } = setup(), { text, point } = run('Anything');
    assert.deepEqual(prompts, ['Capture template: [n] note  [c] concept  [p] project  [s] source ']);
    assert.equal(text, '## Summary\n\n\n## Notes\n\n## Links\n'); assert.equal(text.slice(point), '\n\n## Notes\n\n## Links\n');
    assert.equal(ev('(string-join (vector-ref (notes--capture "x") 2) " ")'), 'note source');
  });

  test(`${mode}: values are put in as they are, and the first cursor counts UTF-16 units`, () => {
    const { s, ev, prompts, run } = setup(), title = 'Quote" \\ ${id} %? %<%Y> 😺';
    s.gset('note-capture-templates', s.list(s.list('x', 'Example', '${title}%?after %?${missing} %<%Y-%m-%d>', s.NIL)));
    const { text, point } = run(title);
    assert.deepEqual(prompts, []);
    assert.equal(text.slice(0, point), title);
    assert.equal(text.slice(point), `after  ${ev(`(notes--strftime "%Y-%m-%d" ${instant})`)}`);
  });

  test(`${mode}: C-g cancels, and a template that is none is refused`, () => {
    const { s, run, choose } = setup();
    choose('C-g'); assert.throws(() => run('Cancelled'), { kind: 'quit' });
    choose('z'); assert.throws(() => run('Unknown'), /Invalid key z/);
    s.gset('note-capture-templates', s.list(s.list('x', 'With a file', 'name.md', '%?', s.NIL)));
    assert.throws(() => run('Old'), /KEY DESCRIPTION TEXT TAGS/);
  });
}
