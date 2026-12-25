import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, command, openNote, groups } = await excerptFixture();
const prefix = 'outside one\n```scheme\n', suffix = '\n```\noutside two\n';
const quotePrefix = '# Example\n\n> - ```scheme\n', quoteSuffix = '\n>   ```\n\nOutside.\n';
const quoted = (...lines: string[]) => quotePrefix + lines.map(line => '>   ' + line).join('\n') + quoteSuffix;

function defineSnippet(key: string, template: string) {
  ev(`(define-snippet 'scheme-mode ${JSON.stringify(key)} ${JSON.stringify(template)})`);
}

for (const surface of ['inline', 'excerpt'] as const) {
  test(`${surface}: Scheme TAB and explicit expansion reindent within the quote, leaving point at $0`, async () => {
    const form = '(begin\n  qtag)\n(unchanged)';
    const initial = quoted(...form.split('\n'));
    const { source, main, view, pane } = await openNote(initial, initial.indexOf('qtag'));
    defineSnippet('qtag', '${2:right}\n${1:left}-$2$0');
    const buffer = surface === 'inline' ? source : view;
    const window = surface === 'inline' ? main : pane;
    Ed.selectWindow(window);
    for (const invoke of ['TAB', '<cmd:yas-expand>']) {
      buffer.pt = buffer.text.indexOf('qtag') + 'qtag'.length;
      const history = groups(source);
      await ed.keys(invoke);
      assert.equal(E.mini?.prompt, 'left: ');
      await ed.keys('RET');
      assert.equal(E.mini?.prompt, 'right: ');
      assert.equal(source.text, initial);
      assert.equal(groups(source), history);
      await ed.type('run');
      await ed.keys('RET');
      assert.equal(source.text, quoted('(begin', '  run', '  left-run)', '(unchanged)'));
      assert.equal(view.text, '(begin\n  run\n  left-run)\n(unchanged)');
      assert.equal(buffer.pt, buffer.text.indexOf('left-run)') + 'left-run'.length);
      assert.equal(E.current, buffer);
      assert.equal(E.sel, window);
      assert.equal(groups(source), history + 1);
      await command('undo');
      assert.equal(source.text, initial);
    }
  });

  test(`${surface}: M-x snippet picker resumes in its fence mode`, async () => {
    const initial = quoted('(display )');
    const { source, main, view, pane } = await openNote(initial, initial.indexOf(')'));
    defineSnippet('qinsert', '${1:argument}$0');
    const buffer = surface === 'inline' ? source : view;
    Ed.selectWindow(surface === 'inline' ? main : pane);
    buffer.pt = buffer.text.indexOf(')');
    const history = groups(source);
    await ed.keys('M-x');
    await ed.type('yas-insert-snippet');
    await ed.keys('RET');
    assert.equal(E.mini?.prompt, 'Snippet: ');
    await ed.type('qinsert');
    await ed.keys('RET');
    assert.equal(E.mini?.prompt, 'argument: ');
    assert.equal(source.text, initial);
    await ed.type('42');
    await ed.keys('RET');
    assert.equal(source.text, quoted('(display 42)'));
    assert.equal(E.current, buffer);
    assert.equal(buffer.pt, buffer.text.indexOf(')'));
    assert.equal(groups(source), history + 1);
    await command('undo');
    assert.equal(source.text, initial);
  });

  test(`${surface}: choosing a snippet in another window on the same buffer stops the session`, async () => {
    const initial = prefix + '(display )' + suffix;
    const { source, main, view, pane } = await openNote(initial, initial.indexOf(')'));
    defineSnippet('qfocus', '${1:answer}$0');
    const buffer = surface === 'inline' ? source : view;
    const window = surface === 'inline' ? main : pane;
    Ed.selectWindow(window);
    buffer.pt = buffer.text.indexOf(')');
    const other = Ed.splitWindow(window, 'below');
    const history = groups(source);
    await command('yas-insert-snippet');
    assert.equal(E.mini?.prompt, 'Snippet: ');
    Ed.selectWindow(other);
    await ed.type('qfocus');
    await ed.keys('RET');
    assert.equal(E.current, buffer);
    assert.equal(E.sel, other);
    assert.equal(E.mini, null, 'a stale picker must not open the field prompt');
    assert.match(E.echo, /changed|cancelled/i);
    assert.equal(source.text, initial);
    assert.equal(groups(source), history);
  });
}

test('multiline non-Lisp expansion inherits only logical indentation and leaves point before the suffix', async () => {
  const top = '# Example\n\n> - ```python\n';
  const initial = top + '>     ptag  # keep' + quoteSuffix;
  const { source, view } = await openNote(initial, initial.indexOf('ptag'));
  ev(`(define-snippet 'python-mode "ptag" "first\\n\${1:second}$0")`);
  view.pt = view.text.indexOf('ptag') + 'ptag'.length;
  await ed.keys('TAB');
  assert.equal(E.mini?.prompt, 'second: ');
  await ed.keys('RET');
  assert.equal(source.text, top + '>     first\n>     second  # keep' + quoteSuffix);
  assert.equal(view.text, '  first\n  second  # keep');
  assert.equal(view.pt, '  first\n  second'.length);
});

test('a prompted expansion is one bounded edit; read-only and cancellation leave no edit', async () => {
  const body = '( tag)\n(unchanged)';
  const initial = prefix + body + suffix;
  const { source, view, pane } = await openNote(initial, prefix.length);
  const sibling = Ed.splitWindow(pane, 'below');
  defineSnippet('tag', '${1:name}-$1$0');
  ev('(narrow-to-region 2 6) (goto-char 6)');
  sibling.pt = 1;
  const history = groups(source);
  source.readOnly = true;
  await command('yas-expand');
  assert.match(E.echo, /read.only/i);
  assert.equal(E.mini, null);
  source.readOnly = false;
  await command('yas-expand');
  assert.equal(E.mini?.prompt, 'name: ');
  await ed.type('discarded');
  await ed.keys('C-g');
  assert.equal(source.text, initial);
  assert.equal(groups(source), history);
  assert.equal(E.current, view);
  await ed.keys('TAB');
  assert.equal(E.mini?.prompt, 'name: ');
  await ed.type('run');
  await ed.keys('RET');
  assert.equal(source.text, prefix + '( run-run)\n(unchanged)' + suffix);
  assert.equal(groups(source), history + 1);
  assert.equal(ev('(point)'), 10);
  assert.equal(sibling.pt, 1);
  await command('undo');
  assert.equal(source.text, initial);
});

test('a range cut through either end of a word is not a snippet trigger', async () => {
  const body = '(xtag tagz)', initial = prefix + body + suffix;
  const { source, main, view, pane } = await openNote(initial, prefix.length);
  defineSnippet('tag', '${1:name}$0');
  for (const start of [body.indexOf('tag'), body.lastIndexOf('tag')]) {
    Ed.restrictBuffer(view, start, start + 3);
    view.pt = start + 3;
    await command('yas-expand');
    assert.equal(E.mini, null);
    assert.match(E.echo, /no snippet key/i);
    assert.equal(source.text, initial);
  }
  Ed.selectWindow(main);
  const start = initial.lastIndexOf('tag');
  Ed.restrictBuffer(source, start, start + 3);
  source.pt = start + 3;
  await command('yas-expand');
  assert.equal(E.mini, null);
  assert.match(E.echo, /no snippet key/i);
  assert.equal(source.text, initial);
  Ed.restrictBuffer(source);
  Ed.selectWindow(pane);
});

test('inline expansion cannot resume at the same key in another occurrence', async () => {
  const fence = prefix + '(tag)' + suffix;
  const initial = fence + fence;
  const { source, main } = await openNote(initial, initial.indexOf('tag'));
  defineSnippet('tag', '${1:name}$0');
  Ed.selectWindow(main);
  source.pt = initial.indexOf('tag') + 'tag'.length;
  const history = groups(source);
  await ed.keys('TAB');
  assert.equal(E.mini?.prompt, 'name: ');
  const end = initial.lastIndexOf('tag') + 'tag'.length;
  source.pt = end;
  await ed.type('incorrect');
  await ed.keys('RET');
  assert.equal(E.mini, null);
  assert.equal(E.current, source);
  assert.equal(source.pt, end);
  assert.equal(source.text, initial);
  assert.equal(groups(source), history);
  assert.match(E.echo, /cancelled/i);
});

test('an accepted snippet cannot act on a different excerpt with the same name', async () => {
  const body = 'first\n', initial = prefix + body + suffix + prefix + 'second' + suffix;
  const { source, view, pane } = await openNote(initial, prefix.length);
  Ed.deleteOtherWindows(pane);
  defineSnippet('tag', '${1:name}$0');
  await command('yas-insert-snippet');
  assert.equal(E.mini?.prompt, 'Snippet: ');
  await ed.type('tag');
  await ed.keys('RET');
  assert.equal(E.mini?.prompt, 'name: ');
  L.call('kill-buffer', [view]);
  const later = L.call('make-fence-excerpt', [source, initial.indexOf('second') + 1, view.name]);
  assert.equal(later.name, view.name);
  Ed.setWindowBuffer(later, pane);
  await ed.type('incorrect');
  await ed.keys('RET');
  assert.equal(E.mini, null);
  assert.equal(E.current, later);
  assert.equal(source.text, initial);
  assert.match(E.echo, /changed|cancelled/i);
});

test('a Lisp snippet indents only the rows that start in the narrowed text', () => {
  const b = Ed.getBufferCreate('snippet-narrowed');
  Ed.setWindowBuffer(b);
  ed.eval('(scheme-mode)');
  Ed.insertText(b, '  (let ()   x)\n');
  ed.eval('(narrow-to-region 11 15) (goto-char 13) (snippet--replace 13 14 "(begin\\ny)" #t)');
  assert.equal(b.text, '  (let ()   (begin\n              y))\n');
});
