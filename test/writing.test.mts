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
  const worth = (text: string, found: string, code = 'SpellCheck') => {
    b.text = text;
    const at = found.split(' | ').map(w => { const s = text.indexOf(w) + 1; return `(vector ${s} ${s + w.length} ${JSON.stringify(code)} "")`; });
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
  L.evalText('(define real #f)'); L.set('real', real); L.evalText('(set! %eglot-diagnostics real)');
});

test('of the words to put for an unknown one, the likeliest slip comes first', () => {
  const best = (from: string, ...to: string[]) => L.evalText(`(car (sort '(${to.map(t => JSON.stringify(t)).join(' ')}) (lambda (x y) (< (writing--far "${from}" x) (writing--far "${from}" y)))))`);
  for (const [from, right, ...others] of [['untill', 'until', 'distill', 'uphill'], ['wich', 'which', 'with', 'wish'], ['Befor', 'before', 'be for', 'bear'], ['teh', 'the', 'ten', 'tech'], ['wether', 'whether', 'wet her', 'wither'],
    ['recieved', 'received', 'relieved'], ['dont', "don't", 'done', 'don'], ['chagne', 'change', 'champagne']]) assert.equal(String(best(from, ...others, right)), right);
  assert.equal(L.evalText('(writing--far "the" "The")'), 0);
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
