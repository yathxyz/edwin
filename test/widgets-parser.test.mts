/// <reference path="../src/widgets.d.ts" />
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { SCHEME_SOURCE, type Scheme, type SchemeMode } from './scheme-load.mts';

const { coreSource } = createRequire(import.meta.url)('../src/host-node.cts') as { coreSource(f: string): { text: string; filename: string } };
const parserSource = coreSource('widgets-parser');
function load(mode: SchemeMode = 'direct') {
  const context = vm.createContext({ SCHEME_MODE: mode });
  vm.runInContext(SCHEME_SOURCE, context, { filename: 'scheme.ts' });
  vm.runInContext(parserSource.text, context, { filename: parserSource.filename });
  const parser: { scan(text: string, syntax: 'scheme' | 'call'): EdWidgetView[]; readonly version: number } = vm.runInContext('EdWidgetParser', context);
  return { parser, scheme: context.Scheme as Scheme };
}
const { parser } = load();

function parts(src: string, views: EdWidgetView[]) {
  return Array.from(views, w => [w.name, src.slice(w.start, w.end), src.slice(w.from, w.to)]);
}

test('C-style scanner finds nested balanced calls and UTF-16 spans, not lookalikes', () => {
  const src = [
    '// slider(0, 0, 1)',
    '/* toggle(true) */ # button("comment")',
    String.raw`"a \"quoted\" slider(0, 0, 1)"; 'pick("no", ["no"])';`,
    '`toggle(false)`; const r = /button("regex")/;',
    'other.slider(0, 0, 1); other?.toggle(true); new button("constructor");',
    'namespace::pick("a", ["a"]); obj->toggle(true); function button("definition") {}',
    '1slider(0, 0, 1); underslider(0, 0, 1); slider(0 + 1, 0, 2); toggle(false, true);',
    'send("🙂", nested(slider(-.75 /* value */, -1.5, 1.5, .25)),',
    '     toggle(false), pick("a", ["a", "b",]), button("run )"));',
    'slider(0, 1, 2; ',
  ].join('\n');
  const views = parser.scan(src, 'call');
  assert.deepEqual(parts(src, views), [
    ['slider', 'slider(-.75 /* value */, -1.5, 1.5, .25)', '-.75'],
    ['toggle', 'toggle(false)', 'false'],
    ['pick', 'pick("a", ["a", "b",])', '"a"'],
    ['button', 'button("run )")', '"run )"'],
  ]);
  assert.equal(views[0].from, src.indexOf('-.75'));
  assert.equal(views[0].to, views[0].from + 4);
  assert.equal(views[0].ratio, .25);
  assert.equal(views[1].update('activate'), 'true');
  assert.equal(views[3].text, 'run )');
  assert.equal(views[3].update('activate'), null);
});

test('Scheme scanner skips comments, datum syntax and non-expression positions', () => {
  const src = [
    '; (slider 0 0 1)',
    '#| #| nested |# (slider 0 0 1) |#',
    '#; #; (button "inner datum comment") (button "outer datum comment")',
    `'((toggle #t) (button "quoted")) (quote (button "long quote"))`,
    '#((button "vector datum")) (list |(toggle #t)| #\\) "(toggle #t) \\\"" )',
    '`((button "template") ,(button "unquoted"))',
    '(let ((toggle (slider -.5 -1.5 1.5 .25))) (consume "🙂" [toggle #false]))',
    '(case x (((slider 0 0 1)) (button "case body")))',
    '(define (slider 0 0 1) (button "definition body"))',
    '(define-syntax m (syntax-rules () ((_ x) (button "macro template"))))',
    '(begin (toggle #t)', // Complete nested forms survive a surrounding unfinished form.
  ].join('\n');
  const views = parser.scan(src, 'scheme');
  assert.deepEqual(parts(src, views), [
    ['button', '(button "unquoted")', '"unquoted"'],
    ['slider', '(slider -.5 -1.5 1.5 .25)', '-.5'],
    ['toggle', '[toggle #false]', '#false'],
    ['button', '(button "case body")', '"case body"'],
    ['button', '(button "definition body")', '"definition body"'],
    ['toggle', '(toggle #t)', '#t'],
  ]);
  assert.equal(views[2].from, src.indexOf('#false'));
  assert.equal(views[2].update('next'), '#true');
  assert.equal(views[5].update('prev'), '#f');
});

test('slider edits step, snap and clamp negative and fractional source numbers', () => {
  const [slider] = parser.scan('(slider -1/4 -1/2 1/2 .125)', 'scheme');
  assert.equal(slider.ratio, .25);
  assert.equal(slider.update('prev'), '-0.375');
  assert.equal(slider.update('next'), '-0.125');
  assert.equal(slider.update(.75), '0.25');
  assert.equal(slider.update(-1), '-0.5');
  assert.equal(slider.update(2), '0.5');
  assert.equal(slider.update(.25), null);
  assert.equal(slider.update(NaN), null);
  const [defaultStep, offGrid, top, zero, decimal] = parser.scan(
    'slider(0, -1, 1); slider(.9, 0, 1, .3); slider(1, 0, 1, .3); slider(0, 0, 1, .3); slider(.2, 0, 1, .1)', 'call');
  assert.equal(defaultStep.update('next'), '0.02');
  assert.equal(offGrid.update('next'), '1');
  assert.equal(top.update('prev'), '0.9');
  assert.equal(zero.update('prev'), null);
  assert.equal(decimal.update('next'), '0.3');
  assert.equal(parser.scan('slider(0, 0, 0); slider(1, 0, 4, 0); slider(1, 0, 1e309); slider(1, [0), 5)', 'call').length, 0);
});

test('pick emits a round-trippable replacement of only the selected string', () => {
  const src = String.raw`pick('start', ["start", "it\u0027s\\here\n)"])`;
  const [pick] = parser.scan(src, 'call');
  const replacement = pick.update('activate');
  assert.equal(replacement, String.raw`'it\'s\\here\n)'`);
  const edited = src.slice(0, pick.from) + replacement + src.slice(pick.to);
  const [changed] = parser.scan(edited, 'call');
  assert.equal(changed.text, "it's\\here )");
  assert.equal(changed.update('prev'), "'start'");

  for (const list of [String.raw`'("a" "b\x1f642;\"\\")`, String.raw`#("a" "b\x1f642;\"\\")`,
    String.raw`(quote ("a" "b\x1f642;\"\\"))`, String.raw`(list "a" "b\x1f642;\"\\")`]) {
    const expression = `(pick "a" ${list})`;
    const [selection] = parser.scan(expression, 'scheme');
    assert.equal(selection.update('prev'), String.raw`"b🙂\"\\"`);
  }
});

for (const mode of ['direct', 'gen'] as const) test(`module widget registration and callback isolation (${mode})`, () => {
  const { parser, scheme } = load(mode);
  assert.equal(parser.version, 0);
  scheme.evalString(`
    (define ran #f)
    (define (parse syntax text)
      (let ((last (- (string-length text) 1)))
        (vector (- last 2) last (cons syntax text))))
    (define (draw state) (string-append (symbol->string (car state)) ":" (cdr state)))
    (define (edit state action)
      (cond ((number? action) (number->string action))
            ((eq? action 'prev) #f)
            ((eq? action 'next) "42")
            ((eq? action 'activate) (error "edit failed"))))
    (define-inline-widget 'spark parse draw edit)`);
  assert.equal(parser.version, 1);
  const src = '(begin (set! ran #t) (spark "🙂" 13))';
  const [schemeView] = parser.scan(src, 'scheme');
  assert.equal(scheme.evalString('ran'), false, 'redisplay did not evaluate the source form');
  assert.deepEqual(parts(src, [schemeView]), [['spark', '(spark "🙂" 13)', '13']]);
  assert.equal(schemeView.kind, 'custom');
  assert.equal(schemeView.text, 'scheme:(spark "🙂" 13)');
  assert.equal(schemeView.update('next'), '42');
  assert.equal(schemeView.update('prev'), null);
  assert.equal(schemeView.update('activate'), null);
  assert.equal(schemeView.update(.375), '0.375');
  assert.equal(schemeView.update(-4), '0');
  assert.equal(schemeView.update(4), '1');
  assert.equal(schemeView.update(Infinity), null);
  const [callView] = parser.scan('spark("🙂", 13)', 'call');
  assert.equal(callView.text, 'call:spark("🙂", 13)');
  scheme.evalString(`(define-inline-widget 'spark parse (lambda (s) (vector \"fraction\" .25)) edit)`);
  const [moduleSlider] = parser.scan('spark(13)', 'call');
  assert.equal(moduleSlider.kind, 'slider');
  assert.equal(moduleSlider.ratio, .25);
  assert.equal(moduleSlider.update(.75), '0.75');

  scheme.evalString(`
    (define-inline-widget "spark" (lambda (s t) (error "parse failed")) draw edit)
    (define-inline-widget 'draw-fails parse (lambda (s) (error "draw failed")) edit)
    (define-inline-widget 'bad-type (lambda (s t) (vector 5.5 7 #f)) draw edit)
    (define-inline-widget 'bad-range (lambda (s t) (vector 0 100 #f)) draw edit)
    (define-inline-widget 'bad (lambda (s t) (vector 7 8 #f)) draw edit)
    (define-inline-widget 'not-a-widget (lambda (s t) #f) draw edit)
    (define-inline-widget 'overridden parse (lambda (s) 7) edit)`);
  assert.equal(parser.version, 9);
  assert.deepEqual(parts('', parser.scan(`(spark 13) (draw-fails 13) (bad-type 13) (bad-range 13)
    (bad "🙂") (not-a-widget 13) (overridden 13)`, 'scheme')), []);
  assert.throws(() => scheme.evalString(`(define-inline-widget 'spark 1 draw edit)`));
  assert.equal(parser.version, 9);
  assert.equal(parser.scan('(spark 13) (toggle #t)', 'scheme').length, 1);
  assert.equal(scheme.evalString('(slider -.5 -1 1)'), -.5);
  assert.equal(scheme.evalString('(toggle #t)'), true);
  assert.equal(scheme.evalString('(pick "a" \'("a" "b"))'), 'a');
  assert.equal(scheme.evalString('(button "run")'), 'run');
});
