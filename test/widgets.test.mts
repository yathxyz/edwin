import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin, type Edwin } from './headless.mts';

const editor = await startEdwin({ workers: false });
const { Ed, E, keys } = editor;
const widgetGlobals = globalThis as unknown as { EdWidgets: Edwin };
const widgets = widgetGlobals.EdWidgets;
const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 90, rows: 20 }), draw() {} } });
frame.focus();

function show(name: string, text: string) {
  const b = Ed.getBufferCreate(name);
  frame.showBuffer(b);
  b.text = text;
  frame.setPoint(0);
  Ed.clearUndo(b);
  Ed.render();
  return b;
}

test('widget changes one literal, leaves text point alone and saves/reopens as plain source', async () => {
  const name = 'widget-round-trip.scm';
  const source = String.raw`(list (slider -0.5 -1 1 0.25) (pick "a" '("a" "b\"\\c")))` + '\n';
  const afterSlider = source.replace('-0.5', '-0.25');
  const afterPick = afterSlider.replace('(pick "a"', String.raw`(pick "b\"\\c"`);
  const b = show(name, source);
  await keys('<f6> <right> <f6> RET');
  assert.equal(b.text, afterPick);
  assert.equal(frame.point(), 0);
  await keys('ESC u');
  assert.equal(b.text, afterSlider);
  await keys('u');
  assert.equal(b.text, source);

  await keys('<f6> <right> <f6> RET ESC');
  editor.eval(`(save-buffer ${JSON.stringify(name)})`);
  assert.equal(Ed.Store.get(name), afterPick);
  editor.eval('(kill-buffer (current-buffer))');
  editor.eval(`(find-file ${JSON.stringify(name)})`);
  assert.equal(E.current.text, afterPick);
  assert.deepEqual(widgets.at(E.current, 0).map((w: { name: string }) => w.name), ['slider', 'pick']);
});

test('only runnable fences recognize C-style calls; their spans include raw fence indentation', async () => {
  editor.eval('(babel-define-executor "widget-fixture" (lambda (code block bindings env) (cons \'output code)))');
  const b = show('call-notation.md', '# Example\nslider(-0.5, -1, 1)\n\n  ~~~widget-fixture\n    slider(-0.5, -1, 1, 0.25)\n  ~~~\n\n~~~widget-fixture eval=no\ntoggle(false)\n~~~\n');
  assert.equal(widgets.at(b, b.text.indexOf('slider')), undefined);
  assert.equal(widgets.at(b, b.text.indexOf('toggle')), undefined);
  await keys('<f6> <right> ESC');
  assert.match(b.text, /\n    slider\(-0\.25, -1, 1, 0\.25\)\n/);
  assert.match(b.text, /\nslider\(-0\.5, -1, 1\)\n/);
});

test('a Scheme button evaluates the containing form, not point or the entire buffer', async () => {
  const source = '(define widget-unrelated-form 999)\n(begin (button "Run") (define widget-button-result 42))\n';
  const b = show('widget-button.scm', source);
  await keys('<f6> RET ESC');
  assert.equal(editor.eval('(bound? \'widget-unrelated-form)'), false);
  assert.equal(editor.eval('widget-button-result'), 42);
  assert.equal(frame.point(), 0);
  assert.equal(b.text, source);
});
