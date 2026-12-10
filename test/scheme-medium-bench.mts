import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';

const [mode, group] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen', 'usage: scheme-medium-bench.mts direct|gen group');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin: (opts: { mode: typeof mode; workers: boolean }) => Promise<HeadlessEdwin> } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, L, host, keys, type, eval: ev } = await startEdwin({ mode, workers: false });
ev('(set! corfu-auto #f)');
const b = Ed.getBufferCreate('scheme-medium-bench.scm');
Ed.setWindowBuffer(b);

async function measure(name: string, run: (delta: (f: () => Promise<void>) => Promise<number>) => Promise<number[]>) {
  const samples: number[][] = [];
  const delta = async (f: () => Promise<void>) => { const t = performance.now(); await f(); return performance.now() - t; };
  for (let i = -5; i < 21; i++) {
    const times = await run(delta);
    if (i >= 0) samples.push(times);
  }
  console.log(`${mode} ${name}: ${samples[0].map((_, i) => samples.map(s => s[i]).sort((a, b) => a - b)[10].toFixed(3)).join(' / ')} ms median`);
}
const command = (name: string) => keys(`<cmd:${name}>`);

if (group === 'appearance') {
  b.text = '(one)\n(two)';
  let px = 14;
  const f = Ed.makeFrame(null, { buffer: b, backend: { gui: true, theme: 'light', size: () => ({ cols: 80, rows: 24 }), draw() {},
    fontScale: { get current() { return px; }, baseline: 14, set(n: number) { px = n; } } } });
  Ed.selectFrame(f);
  ev('(evil-emacs-state)');
  for (const [name, prompt] of [['load-theme', 'Load custom theme: '], ['modus-themes-select', 'Select Modus theme: ']]) {
    await measure(`${name} (open / RET)`, async delta => {
      ev('(disable-theme)');
      const open = await delta(() => command(name));
      assert.equal(E.mini?.prompt, prompt);
      await type('modus-vivendi');
      const accept = await delta(() => keys('RET'));
      assert.equal(host.page.getAttr('theme'), 'dark');
      return [open, accept];
    });
  }
  for (const [name, prepare, check] of [
    ['modus-themes-toggle', '(disable-theme)', () => assert.equal(host.page.getAttr('theme'), 'dark')],
    ['disable-theme', "(load-theme 'modus-vivendi-tinted)", () => assert.equal(host.page.getAttr('theme'), undefined)],
    ['centered-view-mode', '(centered-view-mode -1)', () => assert.equal(ev('(minor-mode-active-p \'centered-view-mode)'), true)],
    ['visual-line-mode', '(visual-line-mode -1)', () => assert.equal(ev('(minor-mode-active-p \'visual-line-mode)'), true)],
    ['toggle-ligatures', '(set-ligatures! #f)', () => assert.equal(host.page.getVar('ligatures'), 'normal')],
    ['text-scale-increase', '#f', () => assert.equal(px, 15)],
    ['text-scale-decrease', '#f', () => assert.equal(px, 13)],
  ] as const) await measure(name, async delta => {
    px = 14; ev(prepare);
    const t = await delta(() => command(name));
    check(); return [t];
  });
  await measure('text-scale-adjust (reset)', async delta => {
    px = 18;
    await keys('C-x');
    const t = await delta(() => keys('C-0'));
    assert.equal(px, 14); return [t];
  });
  Ed.deleteFrame(f);
}
else if (group === 'syntax') {
  const form = '(a (b c))\n';
  const prefix = form.repeat(5000), tail = form.repeat(4999);
  const start = prefix.length;
  const cases = [
    ['forward-sexp', 0, 9], ['backward-sexp', 9, 0],
    ['down-list', 3, 4], ['up-list', 4, 8], ['backward-up-list', 4, 3],
    ['forward-list', 1, 8], ['backward-list', 8, 3],
    ['beginning-of-defun', 7, 0], ['end-of-defun', 4, 10],
  ] as const;
  ev('(scheme-mode) (evil-emacs-state)');
  b.text = prefix + form + tail;
  for (const [name, from, to] of cases) await measure(name, async delta => {
    b.pt = start + from;
    const t = await delta(() => command(name));
    assert.equal(b.pt, start + to);
    return [t];
  });
  await measure('transpose-sexps', async delta => {
    b.text = prefix + '(a) (b)\n' + tail;
    b.pt = start + 3;
    const t = await delta(() => command('transpose-sexps'));
    assert.equal(b.rope.slice(start, start + 7), '(b) (a)');
    return [t];
  });
}
else if (group === 'registers') {
  const reset = () => { Ed.setWindowBuffer(b); b.text = 'one two\nthree four\n'; b.pt = 0; ev('(evil-normal-state)'); };
  reset();
  for (const [name, run, check] of [
    ['evil-paste-after', () => keys('" a p'), () => assert.equal(b.text, 'oXne two\nthree four\n')],
    ['evil-paste-before', () => keys('" a P'), () => assert.equal(b.text, 'Xone two\nthree four\n')],
    ['evil-visual-paste', () => keys('v l " a p'), () => assert.equal(b.text, 'Xe two\nthree four\n')],
    ['evil-paste-from-register', () => keys('C-r a'), () => assert.equal(b.text, 'Xone two\nthree four\n')],
    ['evil-ex-registers', () => command('evil-ex-registers'), () => assert.match(E.current.text, /"a   X/)],
    ['evil-ex-marks', () => command('evil-ex-marks'), () => assert.match(E.current.text, / a +1 +0 +one two/)],
  ] as const) await measure(name, async delta => {
    reset();
    ev('(evil-set-register #\\a "X") (evil-set-marker #\\a)');
    if (name === 'evil-paste-from-register') ev('(evil-insert-state)');
    const t = await delta(run);
    check();
    return [t];
  });
  await measure('block put (two 10,000-column rows)', async delta => {
    reset();
    const row = 'a'.repeat(10_000), at = 9991;
    b.text = `${row}\n${row}\n`; b.pt = at - 1;
    ev("(evil-set-register #\\b \"X\\nYZ\" 'block)");
    const t = await delta(() => keys('" b p'));
    assert.equal(b.text, `${row.slice(0, at)}X ${row.slice(at)}\n${row.slice(0, at)}YZ${row.slice(at)}\n`);
    return [t];
  });
}
else if (group === 'snippets') {
  ev('(fundamental-mode) (evil-emacs-state) (define-snippet #t "tag" "<${1:name}>$1$0")');
  for (const [name, run] of [
    ['yas-expand', () => command('yas-expand')], ['TAB expansion', () => keys('TAB')],
  ] as const) await measure(`${name} (open / commit)`, async delta => {
    b.text = 'tag'; b.pt = 3;
    const open = await delta(run);
    assert.equal(E.mini?.prompt, 'name: ');
    const commit = await delta(() => keys('RET'));
    assert.equal(b.text, '<name>name');
    return [open, commit];
  });
  await measure('yas-insert-snippet (open / select / commit)', async delta => {
    b.text = ''; b.pt = 0;
    const open = await delta(() => command('yas-insert-snippet'));
    assert.equal(E.mini?.prompt, 'Snippet: ');
    await type('tag');
    const select = await delta(() => keys('RET'));
    assert.equal(E.mini?.prompt, 'name: ');
    const commit = await delta(() => keys('RET'));
    assert.equal(b.text, '<name>name');
    return [open, select, commit];
  });
}
else if (group === 'help') {
  b.text = '(one)\n(two)';
  ev('(defvar help-bench-variable 42 "Example setting.")');
  const reset = () => { Ed.setWindowBuffer(b); ev('(scheme-mode) (evil-emacs-state)'); };
  for (const [name, needle] of [
    ['describe-bindings', /Key bindings for/], ['list-buffers', /CRM Buffer/], ['view-messages', /benchmark message/],
    ['describe-browser-keys', /Keys the browser keeps/], ['edwin-getting-started', /Motions:/],
  ] as const) await measure(name, async delta => {
    reset();
    if (name === 'view-messages') ev('(message "benchmark message")');
    const t = await delta(() => command(name));
    assert.match(E.current.text, needle);
    return [t];
  });
  for (const [name, input, needle] of [
    ['describe-function', 'forward-sexp', /Move forward over/],
    ['describe-variable', 'help-bench-variable', /help-bench-variable’s value is 42/],
    ['where-is', 'forward-char', /forward-char is on/],
  ] as const) await measure(`${name} (open / RET)`, async delta => {
    reset();
    const open = await delta(() => command(name));
    assert.ok(E.mini);
    await type(input);
    const accept = await delta(() => keys('RET'));
    assert.match(name === 'where-is' ? E.echo : E.current.text, needle);
    return [open, accept];
  });
  for (const name of ['describe-key', 'describe-key-briefly']) await measure(`${name} (open / key)`, async delta => {
    reset();
    const open = await delta(() => command(name));
    const accept = await delta(() => keys('C-f'));
    assert.match(name === 'describe-key' ? E.current.text : E.echo, /C-f runs the command forward-char/);
    return [open, accept];
  });
  reset();
  const map = L.get('scheme-mode-map');
  for (let i = 0; i < 10_000; i++) Ed.defineKey(map, `C-c <fixture-${i.toString().padStart(5, '0')}>`, L.intern('forward-char'));
  await measure('describe-bindings (10,000 custom keys)', async delta => {
    reset();
    const t = await delta(() => command('describe-bindings'));
    assert.match(E.current.text, /C-c <fixture-09999> *forward-char/);
    return [t];
  });
}
else if (group === 'markdown-edit') {
  ev('(markdown-mode) (evil-emacs-state)');
  const rows = Number(process.env.EDWIN_BENCH_ROWS || 250);
  const task = '- group\n' + '  - [ ] child\n'.repeat(rows);
  const table = '| a | b |\n| --- | :---: |\n' + '| long cell | x |\n'.repeat(rows);
  for (const [name, text, point, result] of [
    ['markdown-outline-enter', '19. Entry', 9, /19\. Entry\n20\. /],
    ['markdown-toggle-checkbox', task, 12, new RegExp(`group \\(1/${rows}\\)\\n  - \\[x\\]`)],
    ['markdown-tab', table, 0, /\| a {8} \|/],
    ['markdown-insert-tab', '- entry', 0, /^  - /],
    ['markdown-outdent-list', '  - entry', 0, /^- /],
    ['markdown-todo-cycle', '- TODO entry', 0, /^- NEXT /],
    ['markdown-todo-cycle-backward', '- NEXT entry', 0, /^- TODO /],
  ] as const) {
    await measure(name, async delta => {
      b.text = text; b.pt = point;
      const t = await delta(() => command(name));
      assert.match(b.text, result, name);
      return [t];
    });
  }
}
else if (group === 'ex-local') {
  const neighbor = Ed.getBufferCreate('bench-buffer-neighbor');
  await measure(':set (open / RET)', async delta => {
    Ed.setWindowBuffer(b);
    ev('(evil-normal-state)');
    const open = await delta(() => keys(':'));
    await type('set rnu nornu sw=4 sw?');
    const accept = await delta(() => keys('RET'));
    assert.match(E.echo, /shiftwidth=4/);
    return [open, accept];
  });
  for (const [name, from, to] of [['evil-next-buffer', b, neighbor], ['evil-prev-buffer', neighbor, b]]) {
    await measure(name, async delta => {
      Ed.setWindowBuffer(from);
      const step = await delta(() => command(name));
      assert.equal(E.current, to);
      return [step];
    });
  }
}
else if (group === 'window-local') {
  const first = E.sel, second = Ed.splitWindow(first, 'right');
  const other = Ed.getBufferCreate('bench-window-two');
  b.text = 'first window\n'; other.text = 'second window\n';
  const rect = (left: number, top: number, right: number, bottom: number) => ({ getBoundingClientRect: () => ({ left, top, right, bottom }) });
  for (const [direction, from, to, vertical, backwards] of [
    ['right', first, second, false, false], ['left', second, first, false, true],
    ['down', first, second, true, false], ['up', second, first, true, true],
  ] as const) {
    await measure(`windmove-${direction}`, async delta => {
      first.el = rect(0, 0, 30, 30);
      second.el = vertical ? rect(0, 30, 30, 60) : rect(30, 0, 60, 30);
      Ed.selectWindow(backwards ? second : first);
      const step = await delta(() => command(`windmove-${direction}`));
      assert.equal(E.sel, to);
      assert.notEqual(E.sel, from);
      return [step];
    });
  }
  await measure('evil-window-rotate-downwards', async delta => {
    Ed.selectWindow(first); Ed.setWindowBuffer(b, first); Ed.setWindowBuffer(other, second);
    const step = await delta(() => command('evil-window-rotate-downwards'));
    assert.equal(first.buffer, other); assert.equal(second.buffer, b);
    return [step];
  });
  await command('tab-new');
  for (const [name, to] of [['tab-next', 1], ['tab-previous', 0], ['tab-first', 0], ['tab-last', 1], ['evil-tab-next', 1]] as const) {
    await measure(name, async delta => {
      await command(to ? 'tab-first' : 'tab-last');
      const step = await delta(() => command(name));
      assert.equal(E.implicit.tabIndex, to);
      return [step];
    });
  }
  await measure('tab-select (open / RET)', async delta => {
    await command('tab-first');
    const open = await delta(() => command('tab-select'));
    await type('2');
    const step = await delta(() => keys('RET'));
    assert.equal(E.implicit.tabIndex, 1);
    return [open, step];
  });
}
else if (group === 'evil-local') {
  for (const [source, cases] of [
    ['one two! three\n', [['diw', 'one ! three\n'], ['daw', 'one! three\n'], ['diW', 'one  three\n'], ['daW', 'one three\n']]],
    ['one ' + 'x'.repeat(10000) + ' three\n', [['diw', 'one  three\n'], ['daw', 'one three\n']]],
  ] as const) {
    for (const [key, expected] of cases) await measure(`${key} (${source.length} chars)`, async delta => {
      b.text = source; b.pt = 4;
      ev('(evil-normal-state)');
      const step = await delta(() => keys(key.replaceAll('', ' ').trim()));
      assert.equal(b.text, expected);
      return [step];
    });
  }
  await measure('Visual-block delete (128 rows)', async delta => {
    b.text = 'abcde\n'.repeat(128); b.pt = 1;
    ev('(evil-normal-state)'); await keys('C-v 1 2 7 j l');
    const step = await delta(() => keys('d'));
    assert.equal(b.text, 'ade\n'.repeat(128));
    return [step];
  });
}
else if (group === 'delimiters') {
  ev('(scheme-mode)');
  for (const [label, source, needle, key, expected] of [
    ['inner pair', '(begin (one two))\n', 'two', 'd i (', '(begin ())\n'],
    ['outer pair', '(begin (one two))\n', 'two', 'd a (', '(begin )\n'],
    ['linewise inner pair', '(\n  (list 1)\n)\n', 'list', 'd 2 i (', '(\n)\n'],
    ['inner quote (10,000 chars)', '("'+ 'x'.repeat(10000) + '" next)\n', 'xxx', 'd i "', '("" next)\n'],
    ['outer quote', '(a "a\\\"b" c)\n', 'a\\', 'd a "', '(a c)\n'],
  ] as const) {
    await measure(label, async delta => {
      b.text = source; b.pt = source.indexOf(needle);
      ev('(evil-normal-state)');
      const step = await delta(() => keys(key));
      assert.equal(b.text, expected);
      return [step];
    });
  }
}
else if (group === 'view-controls') {
  const w = E.sel, source = 'abc\n'.repeat(200);
  w.rows = 20;
  for (const [name, position] of [
    ['evil-scroll-down', 280], ['evil-scroll-up', 200], ['evil-scroll-page-down', 312], ['evil-scroll-page-up', 168],
    ['evil-scroll-line-down', 240],
  ] as const) {
    await measure(name, async delta => {
      b.text = source; b.pt = 240; w.start = 236;
      const step = await delta(() => command(name));
      assert.equal(b.pt, position);
      return [step];
    });
  }
  for (const [name, where] of [
    ['evil-scroll-line-to-top', 'top'], ['evil-scroll-line-to-center', 'center'], ['evil-scroll-line-to-bottom', 'bottom'],
    ['recenter', 'center'],
  ] as const) {
    await measure(name, async delta => {
      E.recenter = null;
      const step = await delta(() => command(name));
      assert.equal(E.recenter, where);
      return [step];
    });
  }
  await measure('read-only-mode', async delta => {
    b.readOnly = false;
    const step = await delta(() => command('read-only-mode'));
    assert.ok(b.readOnly);
    return [step];
  });
}
