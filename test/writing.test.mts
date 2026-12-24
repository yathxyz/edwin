// The writing help (scm/writing.scm on harper-ls, src/lsp.ts): what deserves a mark, and with harper-ls itself on PATH
// (EDWIN_LSP_SERVERS=1, which the check sets) the marks, the fixes and one's own words.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin, NodeHost } from './headless.mts';
import { fakeProc } from './fake-proc.mts';
import type { FakeProc } from './fake-proc.mts';
import { checkedLocalFiles } from './checked-local-files.mts';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-writing-')));
process.env.HOME = tmp; process.env.XDG_CONFIG_HOME = path.join(tmp, 'config'); process.env.XDG_DATA_HOME = path.join(tmp, 'data');
const host = createHost({ workers: false }) as NodeHost & { proc?: FakeProc; files?: unknown };
const proc = host.proc = fakeProc();
const Ed: Edwin = loadEdwin(host), Complete: Edwin = (globalThis as unknown as { Complete: Edwin }).Complete;
Ed.boot({ host });
await Ed.whenIdle();
const L: Edwin = (globalThis as unknown as { L: Edwin }).L, E: Edwin = Ed.E;
host.files = checkedLocalFiles(tmp, EdFileCodec);
L.evalText("(begin (set! corfu-auto #f) (global-auto-revert-mode 0) (require 'writing))");
Ed.lsp.timing.change = 20; Ed.lsp.timing.diagnostics = 1;
after(async () => {
  await Ed.lsp.shutdownAll();
  for (const id of proc.running()) proc.kill(id, 'KILL');
  fs.rmSync(tmp, { recursive: true, force: true });
});
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (cond: () => unknown, what: string) => { const end = Date.now() + 8000; while (!cond()) { if (Date.now() > end) throw new Error('timeout waiting for ' + what); await sleep(10); } };
const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); await until(() => E.running === 0, 'the command to end'); await Ed.whenIdle(); };
const type = (s: string) => keys([...s].map(c => (c === ' ' ? 'SPC' : c)).join(' '));
/** What has a line under it. */
const marked = () => ((E.current.textProperties?.get('face') ?? []) as { s: number; e: number; value: { name: string } }[]).map(p => { assert.equal(p.value.name, 'writing-mark'); return E.current.text.slice(p.s, p.e); });

test('what is worth a mark: not code, names, quotations, other languages, or what was in the answer', () => {
  const b = Ed.getBufferCreate('worth'); Ed.setWindowBuffer(b);
  L.evalText('(define real #f)');
  const worth = (text: string, found: string, code = 'SpellCheck') => {
    b.text = text;
    const at = found.split(' | ').map(w => { const s = text.indexOf(w) + 1; return `(vector ${s} ${s + w.length} ${JSON.stringify(code)} "" ${JSON.stringify(w)} ${JSON.stringify(text)} ${s - 1})`; });
    L.evalText(`(set! %eglot-diagnostics (lambda () (vector ${at.join(' ')})))`);
    return [...L.arr(L.evalText('(map writing--text (writing--faults))'))].join(' | ');
  };
  const real = L.evalText('%eglot-diagnostics');
  assert.equal(worth('Please chagne it.', 'chagne'), 'chagne');
  for (const [text, found] of [['Look at src/foo_bar.ts here', 'src'], ['Look at src/foo_bar.ts here', 'ts'], ['Run it with --dyr now', 'dyr'], ['Mind notes.txt there', 'txt'], ['Call fooBarr now', 'fooBarr'], ['Ask Zellij for it', 'Zellij'],
    ['> teh agent wrote this', 'teh']]) assert.equal(worth(text, found), '', text);
  assert.equal(worth('Wich one? Teh second.', 'Wich | Teh'), 'Wich | Teh', 'a capital at a beginning is no name');
  assert.equal(worth('Bitte schau dir die Datei an', 'Bitte | schau | Datei'), '');
  assert.equal(worth('I should of done this and it recieves', 'should of', 'ModalOf'), 'should of');
  for (const code of ['SentenceCapitalization', 'Dashes', 'DiscourseMarkers', 'ExpandDirectory']) assert.equal(worth('the dir', 'the', code), '', code);
  L.evalText("(setq-local writing-known? (lambda (w) (string=? w \"nushell\")))");
  assert.equal(worth('Try nushell and teh rest', 'nushell | teh'), 'teh'); assert.equal(worth('Try nushell and noone', 'nushell | noone', 'SplitWords'), 'noone');
  L.set('real', real); L.evalText('(set! %eglot-diagnostics real)');
});

test('of the words to put for an unknown one, the likeliest slip comes first', () => {
  const best = (from: string, ...to: string[]) => L.evalText(`(car (sort '(${to.map(t => JSON.stringify(t)).join(' ')}) (lambda (x y) (< (writing--far "${from}" x) (writing--far "${from}" y)))))`);
  for (const [from, right, ...others] of [['untill', 'until', 'distill', 'uphill'], ['wich', 'which', 'with', 'wish'], ['Befor', 'before', 'be for', 'bear'], ['teh', 'the', 'ten', 'tech'], ['wether', 'whether', 'wet her', 'wither'],
    ['recieved', 'received', 'relieved'], ['dont', "don't", 'done', 'don'], ['chagne', 'change', 'champagne']]) assert.equal(String(best(from, ...others, right)), right);
  assert.equal(L.evalText('(writing--far "the" "The")'), 0);
});

test('a part of a buffer, and a face someone else put there', async () => {
  const text = 'One teh here.\nTwo wich there.\nThree beleive it.\n', b = Ed.getBufferCreate('part'); Ed.setWindowBuffer(b); b.text = text;
  const spans = () => ((b.textProperties?.get('face') ?? []) as { s: number; e: number; value: { name: string } }[]).map(p => `${b.text.slice(p.s, p.e)} ${p.value.name}`);
  const find = (...words: string[]) => { const at = words.map(w => { const s = b.text.indexOf(w), from = b.text.lastIndexOf('\n', s) + 1; return `(vector ${s + 1} ${s + w.length + 1} "SpellCheck" "" "${w}" ${JSON.stringify(b.text.slice(from, b.text.indexOf('\n', s)))} ${s - from})`; });
    L.evalText(`(begin (set! %eglot-diagnostics (lambda () (vector ${at.join(' ')}))) (when eglot-diagnostics-function (eglot-diagnostics-function (current-buffer))))`); };
  const real = L.evalText('%eglot-diagnostics');
  find('teh', 'wich', 'beleive'); L.evalText('(writing-mode 1)'); const all = ['teh writing-mark', 'wich writing-mark', 'beleive writing-mark']; assert.deepEqual(spans(), all);
  // Narrowed to the second line, the marks around it stay and go as harper says, and the keys keep inside.
  L.evalText('(narrow-to-region 15 30)'); find('teh', 'wich', 'beleive'); assert.deepEqual(spans(), all);
  await keys('ESC g g ] s'); assert.equal(b.pt, b.text.indexOf('wich')); await keys('] s'); assert.equal(b.pt, b.text.indexOf('wich')); await keys('[ s'); assert.equal(b.pt, b.text.indexOf('wich'));
  find('wich', 'beleive'); assert.deepEqual(spans(), all.slice(1));
  L.evalText('(narrow-to-region 19 21)'); find('teh', 'wich'); assert.deepEqual(spans(), all.slice(0, 2)); await keys('] s'); assert.match(E.echo, /Nothing is marked/);
  L.evalText('(widen)'); assert.deepEqual(spans(), all.slice(0, 2)); find('teh', 'wich', 'beleive'); assert.deepEqual(spans(), all);
  // Another's face stays, where a mark comes, goes, and with the mode.
  L.evalText("(put-text-property 1 4 'face 'markdown-bold)"); L.evalText("(put-text-property 19 23 'face 'markdown-bold)");
  const own = ['One markdown-bold', 'wich markdown-bold'];
  find('teh', 'wich', 'beleive'); assert.deepEqual(spans(), ['One markdown-bold', 'teh writing-mark', 'wich markdown-bold', 'beleive writing-mark']);
  L.evalText('(writing-toggle)'); assert.deepEqual(spans(), own); L.evalText('(writing-toggle)'); assert.equal(spans().length, 4); L.evalText('(writing-mode 0)'); assert.deepEqual(spans(), own);
  L.set('real', real); L.evalText('(set! %eglot-diagnostics real)');
});

test('while a word waits for its mark, a key does not judge every fault again', async () => {
  const b = Ed.getBufferCreate('waits'); Ed.setWindowBuffer(b); b.text = 'It werks';
  const real = L.evalText('%eglot-diagnostics'); L.evalText('(define asked 0)');
  L.evalText('(set! %eglot-diagnostics (lambda () (set! asked (+ asked 1)) (vector (vector 4 9 "SpellCheck" "" "werks" "It werks" 3))))'); L.evalText('(writing-mode 1)');
  await keys('ESC A'); L.evalText('(eglot-diagnostics-function (current-buffer))'); assert.deepEqual(marked(), []);
  const before = Number(L.evalText('asked')); await type('hop'); assert.equal(Number(L.evalText('asked')), before);
  await keys('DEL DEL DEL'); assert.equal(Number(L.evalText('asked')), before); await type(' '); assert.deepEqual(marked(), ['werks']); await keys('ESC');
  const markers = b.markers.size; await keys('A'); for (let i = 0; i < 5; i++) { b.pt = 8; L.evalText('(eglot-diagnostics-function (current-buffer))'); } assert.ok(b.markers.size <= markers + 2, 'markers do not pile up'); await keys('ESC');
  L.evalText('(writing-mode 0)'); L.set('real', real); L.evalText('(set! %eglot-diagnostics real)');
});

test('faults that touch, a face on one of them, and what is offered', async () => {
  const b = Ed.getBufferCreate('touch'); Ed.setWindowBuffer(b); b.text = 'tehrecieves it';
  const names = ['%eglot-diagnostics', '%eglot-replacements', '%eglot-execute-command'], real = names.map(n => L.evalText(n));
  L.evalText(`(begin (define kept '()) (define puts '())
    (set! %eglot-diagnostics (lambda () (if (string-prefix? "tehrec" (buffer-string)) (vector (vector 1 4 "SpellCheck" "" "teh" "tehrecieves it" 0) (vector 4 12 "SpellCheck" "" "recieves" "tehrecieves it" 3)) (vector))))
    (set! %eglot-replacements (lambda (s e) (list->vector puts)))
    (set! %eglot-execute-command (lambda (name args) (set! kept (cons (vector-ref args 0) kept)))))`);
  L.evalText("(put-text-property 1 4 'face 'markdown-bold)"); await keys('ESC'); L.evalText('(writing-mode 1)');
  assert.deepEqual((b.textProperties.get('face') as { s: number; e: number; value: { name: string } }[]).map(p => [p.s, p.e, p.value.name]), [[0, 3, 'markdown-bold'], [3, 11, 'writing-mark']]);
  const kept = () => [...L.arr(L.evalText('kept'))].map(String);
  b.pt = 3; await keys('z g'); assert.deepEqual(kept(), ['recieves']);
  await keys('[ s'); assert.equal(b.pt, 0);
  // The word that is named is the one kept, wherever the cursor is by then.
  const choose = async (what: string) => { const i = E.corfu.cands.findIndex((c: { text: string }) => c.text.startsWith(what)); assert.ok(i >= 0, what); for (let k = 0; k < i; k++) await keys('C-n'); };
  b.pt = 3; await keys('i M-s'); await choose('keep'); const named = E.corfu.cands[E.corfu.index].text; b.pt = 12; await keys('RET');
  assert.equal(named, `keep “${kept()[0]}” as a word`);
  // An offer that only puts something in is for the text it was made for.
  L.evalText('(set! puts (list (vector 1 1 "x")))'); await keys('ESC'); b.pt = 0; await keys('z ='); await choose('xteh');
  Ed.replaceText(b, 1, 2, 'E'); await keys('RET'); assert.equal(b.text, 'tEhrecieves it'); assert.match(E.echo, /The text here has changed/);
  // Words of any length: harper's order for those that are none, and no wait.
  const long = 'a'.repeat(2000); L.evalText(`(set! puts (list (vector 1 4 "${long}b") (vector 1 4 "${long}")))`);
  const t = performance.now(); assert.equal(String(L.evalText(`(vector-ref (car (writing--replacements (vector 1 4 "SpellCheck" "" "${long}" "" 0))) 2)`)), long + 'b'); assert.ok(performance.now() - t < 500);
  await keys('ESC'); L.evalText('(writing-mode 0)'); names.forEach((n, i) => { L.set('real', real[i]); L.evalText(`(set! ${n} real)`); });
});

const REAL = process.env.EDWIN_LSP_SERVERS === '1' ? false : 'EDWIN_LSP_SERVERS is not 1 (the check sets it, with harper-ls on PATH)';
test('marks come by themselves and quietly, a fault is put right, and a word is kept', { skip: REAL }, async () => {
  const file = path.join(tmp, 'prompt.md'); fs.writeFileSync(file, 'Please chagne the the plan.\n\nMind the colour. Then ask nushell.\n');
  L.call('find-file', [file]);
  const b = E.current;
  L.evalText('(writing-mode 1)'); Ed.message('');
  await until(() => marked().length === 3, 'the marks');
  assert.deepEqual(marked(), ['chagne', 'the the', 'nushell']);
  assert.equal(b.modified, false); assert.equal(E.echo, ''); assert.equal(Ed.hooks.look(b, E.sel).extra ?? '', '');
  await keys('g g ] s ] s'); assert.equal(b.pt, b.text.indexOf('the the')); await keys('[ s'); assert.equal(b.pt, b.text.indexOf('chagne'));

  // From the end of the text, still writing: from fault to fault, then back.
  await keys('G A'); await type(' It');
  const end = b.pt; await keys('M-s');
  assert.ok(E.corfu, 'the offers'); assert.equal(E.corfu.cands[0].text, 'change'); assert.equal(E.corfu.cands.at(-1).text, 'leave it');
  assert.equal(Complete.typed(E.corfu, 'change'), 0, 'no letters of the fault are shown as typed'); assert.equal(Complete.typed({ prefix: 'Pro' }, 'prompt'), 3);
  await keys('RET'); assert.match(b.text, /^Please change the the/);
  await keys('M-s'); assert.equal(E.corfu.cands[0].text, 'the'); await keys('RET'); assert.match(b.text, /^Please change the plan/);
  await until(() => Ed.lsp.diagnostics(b).length === 1, 'harper to see both');
  await keys('M-s'); const keep = E.corfu.cands.findIndex((c: { text: string }) => c.text.startsWith('keep')); for (let i = 0; i < keep; i++) await keys('C-n');
  await keys('RET');
  await until(() => marked().length === 0, 'the word to be known');
  assert.match(fs.readFileSync(path.join(tmp, 'config/harper-ls/dictionary.txt'), 'utf8'), /nushell/);
  assert.equal(b.evilState, 'insert'); assert.equal(b.pt, end - 'the '.length, 'back where writing went on');
  await type(' recieves'); await until(() => Ed.lsp.diagnostics(b).length === 1, 'harper to see it'); await sleep(50);
  assert.deepEqual(marked(), [], 'not the word being typed'); await type('.'); await type(' '); assert.deepEqual(marked(), ['recieves']);
  await keys('ESC');

  // Looking at another offer does not keep one at the fault; what is put goes where the fault is by then.
  await keys('G A'); await type('Teh end. '); await until(() => marked().length === 2, 'both marks');
  const back = b.pt; await keys('M-s'); assert.equal(E.corfu.cands[0].text, 'receives'); const why = E.echo; assert.equal(why, 'harper does not know “recieves”'); await keys('C-n'); assert.equal(E.echo, why, 'the reason stays'); await keys('M-s'); assert.equal(E.corfu.cands[0].text, 'The');
  Ed.replaceText(b, 0, 0, 'Hello. '); await keys('RET'); assert.match(b.text, /^Hello\. Please[^]*It recieves\. The end\. /); assert.equal(marked()[0], 'recieves');
  await keys('M-s'); assert.equal(E.corfu.cands[0].text, 'receives'); await keys('RET'); assert.match(b.text, /It receives\. The end/); assert.equal(b.pt, back + 7);
  await type('Teh '); await until(() => marked().length === 1, 'the last mark');
  await Ed.lsp.shutdownAll(); await until(() => marked().length === 0, 'the marks to go with the server'); await keys('ESC');
});
