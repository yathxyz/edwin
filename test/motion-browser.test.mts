// The text property `motion` (src/motion.ts) in the page: only the cells of a sign are written, and the lines stay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inStandalonePage } from './standalone.mts';

test('a sign in the page writes its own cells, takes a face, goes with its line and rests with motion off', async t => {
  const out = await inStandalonePage(t, `
    const L = win.L, frame = Ed.E.frame, b = Ed.getBufferCreate('*motion*');
    const ev = code => { L.resetOps(); return L.evalText(code); };
    const until = async ready => {
      const end = performance.now() + 3000;
      while (!ready() && performance.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
      if (!ready()) throw Error('Timed out waiting for the sign');
    };
    b.text = 'ab ___ cd\\nmore\\n'; Ed.setWindowBuffer(b); b.pt = b.text.length; Ed.render();
    ev(${JSON.stringify(`(define n 0) (motion-put! 4 7 (lambda (beat on?) (set! n (+ n 1))
      (list 1 "<" (if on? (cons (number->string (modulo beat 10)) (string->symbol (string-append "motion-run-" (number->string (+ 1 (modulo beat 5)))))) "-") ">")))`)});
    Ed.render();
    const view = frame.sel.view, line = () => view.querySelector('.ln');
    const drawn = line().textContent, row = line(), cell = [...row.querySelectorAll('span')].find(s => /^\\d$/.test(s.textContent));
    const face = /motion-run-\\d/.test(cell.className), colour = win.getComputedStyle(cell).color !== win.getComputedStyle(row).color;
    let others = 0, writes = 0;
    const observer = new win.MutationObserver(steps => { for (const s of steps) if (cell.contains(s.target)) writes++; else others++; });
    observer.observe(view, { childList: true, characterData: true, attributes: true, subtree: true });
    const first = cell.textContent;
    await until(() => cell.textContent !== first && writes > 6);
    observer.disconnect();
    const same = line() === row && b.text.startsWith('ab ___ cd');
    b.pt = 4; Ed.render();
    const withCursor = line().textContent;
    b.pt = 0; ev('(insert "x")'); Ed.render();
    const moved = line().textContent;
    ev('(motion-toggle)');
    await until(() => line().textContent === 'xab <-> cd');
    const asleep = !Ed.motion.timerPending, asked = ev('n');
    await new Promise(resolve => setTimeout(resolve, 300));
    const quiet = ev('n') === asked;
    ev('(motion-toggle)'); await until(() => /<\\d>/.test(line().textContent));
    ev(${JSON.stringify(`(define shows (list "123")) (define (sign beat on?) (cons 1 shows)) (remove-text-property 1 10 'motion) (motion-put! 5 8 sign)`)}); Ed.render();
    const odd = [line().textContent];
    for (const next of ['(list "1界3")', '(list "1😀3")', '(list "1")', '(list (cons "123" (quote no-face)))']) {
      ev('(set! shows ' + next + ')'); await new Promise(resolve => setTimeout(resolve, 300));
      odd.push(line().textContent);
    }
    ev("(remove-text-property 1 10 'motion)"); Ed.render();
    return JSON.stringify({ drawn, odd, face, colour, others, same, withCursor, moved, asleep, quiet, bare: line().textContent, idle: !Ed.motion.timerPending });
  `);
  const { drawn, odd, withCursor, moved, ...rest } = JSON.parse(out);
  assert.match(drawn, /^ab <\d> cd$/); assert.match(withCursor, /^ab <\d> cd$/); assert.match(moved, /^xab <\d> cd$/);
  assert.deepEqual(odd, ['xab 123 cd', 'xab 1_3 cd', 'xab 1__ cd', 'xab 1__ cd', 'xab ___ cd'], 'where a sign does not fit, or fails, its text shows');
  assert.deepEqual(rest, { face: true, colour: true, others: 0, same: true, asleep: true, quiet: true, bare: 'xab ___ cd', idle: true });
});
