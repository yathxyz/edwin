import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const ed = await startEdwin({ workers: false });
const ev = ed.eval;

function closeFold(name: string, text: string) {
  ev(`(switch-to-buffer (get-buffer-create ${JSON.stringify(name)})) (markdown-mode)
      (insert ${JSON.stringify(text)}) (goto-char 1) (evil-close-fold)`);
  assert.equal(ev(`(fold-hidden-p ${text.indexOf('body') + 1})`), true);
}

for (const [kind, text, lo] of [
  ['heading', '# Title\nbody\n# Next', 2],
  ['fence', '```js\nbody\n```\nafter', 5],
] as const) {
  test(`editing a narrowed ${kind} title keeps its body hidden unless the physical header is invalidated`, () => {
    closeFold(`narrowed-${kind}.md`, text);
    ev(`(narrow-to-region ${lo} (point-max)) (goto-char ${text.indexOf('\n') + 1}) (insert "!")`);
    assert.equal(ev(`(fold-hidden-p ${text.indexOf('body') + 2})`), true, 'the edit preserved the header');
    ev(`(goto-char ${lo}) ` + (kind === 'heading' ? '(delete-char 1)' : '(insert "`")'));
    assert.equal(ev(`(fold-hidden-p ${ed.text().indexOf('body') + 1})`), false, 'the edit destroyed the header');
  });
}

test('a touched heading or fence delimiter is not an opener in a newly inserted code block', () => {
  for (const [name, text] of [
    ['heading', '# Title\nbody\n# Next'], ['fence', '```js\nbody\n```\nafter'],
    ['closer', '~~~~\nbody\n~~~~\nafter'],
  ]) {
    closeFold(`literal-${name}.md`, text);
    ev('(insert "~~~~\\n")');
    assert.equal(ev(`(fold-hidden-p ${ed.text().indexOf('body') + 1})`), false, name);
  }
});

test('a custom header validator still sees the narrowed buffer and restricted lexer queries', () => {
  const text = '# Title\nbody\n# Next';
  closeFold('custom-physical-header.md', text);
  ev(`(replace-fold-range! ${text.indexOf('\n') + 1} ${text.indexOf('\n#') + 1} #t
        (lambda (h) (and (= h 1) (= (point-min) 3) (= (markdown-heading-level h) 0)
                         (md-valid-fold-header? h) (not (md-valid-fold-header? (point-max))))))
      (narrow-to-region 3 ${text.indexOf('# Next') + 1}) (goto-char 4) (insert "!")`);
  assert.equal(ev(`(fold-hidden-p ${ed.text().indexOf('body') + 1})`), true);
  assert.equal(ev('(md-valid-fold-header? 1)'), false, 'the edit context has expired');
});
