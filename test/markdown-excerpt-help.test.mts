import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, command, openNote, groups } = await excerptFixture();
const prefix = 'outside the example\n```scheme\n', body = '(help subject)\n', suffix = '\n```\nafter the example\n';

test('help reports resolve effective keys and leave a narrowed read-only excerpt and both views untouched', async () => {
  const note = prefix + body + suffix;
  const { source, main, view, pane } = await openNote(note, prefix.length);
  const sibling = Ed.splitWindow(pane, 'below');
  main.popup = true;
  Ed.selectWindow(sibling); view.pt = 4; Ed.selectWindow(pane);
  ev('(scheme-mode) (evil-emacs-state) (narrow-to-region 2 9) (goto-char 3)');
  source.readOnly = true;
  const history = groups(source);
  const collision = L.call('make-fence-excerpt', [source, prefix.length + 1, '*Help*']);
  const global = L.get('global-map'), mode = L.get('scheme-mode-map');
  const prefixMap = new Ed.Keymap('fixture-symbolic-prefix');
  L.set('fixture-symbolic-prefix', prefixMap);
  Ed.defineKey(prefixMap, 'k', L.intern('backward-sexp'));
  Ed.defineKey(mode, '<f7>', L.intern('forward-sexp'));
  Ed.defineKey(global, '<f7> a', L.intern('backward-sexp'));
  Ed.defineKey(mode, '<f8>', L.intern('fixture-symbolic-prefix'));
  Ed.defineKey(global, '<f8>', L.intern('backward-sexp'));

  await command('describe-bindings');
  const help = E.current;
  assert.notEqual(help, collision);
  assert.match(help.text, /scheme-mode-map\n-+\n[\s\S]*<f7> +forward-sexp/);
  assert.match(help.text, /<f8> k +backward-sexp/);
  assert.doesNotMatch(help.text, /<f7> a +backward-sexp|<f8> +backward-sexp/);
  assert.equal(help.readOnly, true);
  assert.equal(help.modified, false);
  assert.equal(groups(help), 1);
  Ed.selectWindow(pane);
  await command('describe-key');
  await ed.keys('<f8> k');
  assert.equal(E.current, help);
  assert.match(help.text, /<f8> k runs the command backward-sexp \(found in scheme-mode-map\)/);
  Ed.selectWindow(pane);
  await command('list-buffers');
  const markers = E.current.text.split('\n').find((line: string) => line.startsWith('.% '));
  assert.ok(markers?.includes(view.name));
  assert.match(markers, new RegExp(` +${body.length} +Scheme`), 'size is the full logical buffer, not the restriction or owner');
  assert.equal(E.current.readOnly, true);
  assert.equal(groups(E.current), 1);
  Ed.selectWindow(pane);
  assert.equal(ev('(point)'), 3);
  assert.equal(sibling.buffer, view);
  assert.equal(sibling.pt, 4);
  assert.equal(groups(source), history);
  assert.equal(source.text, note);
  assert.equal(collision.text, body);
  ev('(message "help fixture message")');
  await command('view-messages');
  assert.equal(E.sel, pane);
  assert.match(E.current.text, /help fixture message/);
});

test('a delayed description rejects a changed excerpt window without showing help', async () => {
  const { main, pane, view } = await openNote(prefix + body + suffix, prefix.length);
  const { promise, resolve } = Promise.withResolvers<void>();
  const f = L.D('help-fixture-native', '', '', () => false);
  const old = Ed.hooks.loadPrimitiveDocs;
  Ed.hooks.loadPrimitiveDocs = (requested: typeof f) => requested === f ? promise : undefined;
  try {
    const pending = Ed.callWithEditorIO(L.intern('describe-function'), [L.intern('help-fixture-native')]);
    Ed.selectWindow(main);
    resolve();
    await assert.rejects(pending, { kind: 'user-error', message: 'Fence command cancelled: its source or window changed' });
    assert.equal(E.sel, main);
    assert.equal(pane.buffer, view);
  } finally {
    Ed.hooks.loadPrimitiveDocs = old;
    resolve();
  }
});

for (const surface of ['excerpt', 'inline'] as const) {
  const inline = surface === 'inline';

  test(`${surface}: help commands leave fence text, point, and undo alone`, async () => {
    const note = prefix + body + suffix;
    const { source, main, view, pane } = await openNote(note, prefix.length);
    const origin = inline ? main : pane, report = inline ? pane : main;
    const buffer = origin.buffer;
    report.popup = true;
    Ed.selectWindow(origin);
    ev('(evil-emacs-state)');
    const point = (inline ? prefix.length : 0) + 2;
    buffer.pt = point;
    source.readOnly = true;
    const history = groups(source);
    Ed.defineKey(L.get('global-map'), '<f6>', L.intern('forward-char'));

    for (const [name, input, pattern] of [
      ['describe-function', 'forward-char', /\(forward-char\b/],
      ['describe-variable', 'fill-column', /fill-column’s value is/],
      ['describe-key', '<f6>', /<f6> runs the command forward-char/],
      ['describe-bindings', '', /Key bindings for /],
      ['describe-browser-keys', '', /Keys the browser keeps/],
      ['edwin-getting-started', '', /Motions:/],
      ['list-buffers', '', /CRM Buffer/],
    ] as const) {
      await command(name);
      if (input.startsWith('<')) await ed.keys(input);
      else if (input) { await ed.type(input); await ed.keys('RET'); }
      assert.equal(E.sel, report, name);
      assert.match(report.buffer.text, pattern, name);
      assert.equal(origin.buffer, buffer, name);
      assert.equal(origin.pt, point, name);
      Ed.selectWindow(origin);
    }

    ev('(evil-normal-state)');
    await ed.keys(': h RET');
    assert.match(report.buffer.text, /^Edwin key reference\b/);
    assert.match(report.buffer.text, /LEADER +SPC f f find file/);
    Ed.selectWindow(origin);
    await ed.keys(':');
    await ed.type('h forward-char');
    await ed.keys('RET');
    assert.match(report.buffer.text, /\(forward-char\b/);
    Ed.selectWindow(origin);
    ev('(evil-emacs-state)');
    await command('describe-key-briefly');
    await ed.keys('<f6>');
    assert.match(E.echo, /<f6> runs the command forward-char/);
    await command('where-is');
    await ed.type('forward-char');
    await ed.keys('RET');
    assert.match(E.echo, /forward-char is on .*<f6>/);
    assert.equal(E.sel, origin);
    assert.equal(buffer.pt, point);

    ev('(message "fence help log fixture")');
    await command('view-messages');
    assert.equal(E.sel, origin);
    assert.match(E.current.text, /fence help log fixture/);
    assert.equal(source.text, note);
    assert.equal(view.text, body);
    assert.equal(groups(source), history);
  });

  for (const cause of ['window', 'source'] as const) {
    test(`${surface}: a delayed key description reports cancellation when its ${cause} changes`, { timeout: 5000 }, async () => {
      const { source, main, view, pane } = await openNote(prefix + body + suffix, prefix.length);
      const origin = inline ? main : pane, other = inline ? pane : main;
      Ed.selectWindow(origin);
      ev('(evil-emacs-state)');
      origin.buffer.pt = (inline ? prefix.length : 0) + 2;
      // The language-local binding makes the actual key dispatch run inside the inline fence.
      Ed.defineKey(L.get('scheme-mode-map'), '<f9>', L.intern('describe-key'));
      const name = L.intern('help-fixture-key-doc');
      const f = L.D('help-fixture-key-doc', '', 'A late native doc fixture.', () => false);
      Ed.defineKey(L.get('global-map'), '<f10>', name);
      const ready = Promise.withResolvers<void>(), docs = Promise.withResolvers<void>();
      const old = Ed.hooks.loadPrimitiveDocs;
      Ed.hooks.loadPrimitiveDocs = (requested: typeof f) => {
        if (requested !== f) return;
        ready.resolve();
        return docs.promise;
      };
      try {
        await ed.keys('<f9>');
        assert.equal(E.prompt, 'Describe key: ');
        const reports = () => Ed.getBuffer('*Help*')?.text;
        const before = reports();
        const pending = ed.keys('<f10>');
        await ready.promise;
        if (cause === 'window') Ed.selectWindow(other);
        else Ed.replaceText(source, 0, 0, 'external edit\n');
        docs.resolve();
        await pending;
        assert.match(E.echo, inline
          ? /Fence command cancelled: its source, point or window changed/
          : /Fence command cancelled: its source or window changed/);
        assert.equal(E.sel, cause === 'window' ? other : origin);
        assert.equal(origin.buffer, inline ? source : view);
        assert.equal(reports(), before);
      } finally {
        Ed.hooks.loadPrimitiveDocs = old;
        docs.resolve();
      }
    });
  }
}
