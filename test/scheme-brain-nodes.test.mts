import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadSchemeIn, MODES, SCHEME_SOURCE } from './scheme-load.mts';

const nodes = readFileSync(new URL('../scm/brain-nodes.scm', import.meta.url), 'utf8');
const row = (id: string, kind: string, title: string, alias: string | false = false, path: string | false = false, tags = '()') =>
  `(vector "${id}" "${kind}" "${title}" ${alias ? `"${alias}"` : '#f'} ${path ? `"${path}"` : '#f'} '${tags})`;

for (const mode of MODES) {
  function setup() {
    const s = loadSchemeIn(SCHEME_SOURCE, { SCHEME_MODE: mode });
    const ev = (code: string) => s.evalString(code, 'brain-nodes-test');
    // Only the command and hook definitions need the editor; these tests call the plain procedures.
    ev('(define-macro (define-command head . body) `(define ,(car head) #f))');
    for (const name of ['put', 'add-hook!', 'set-command-cooperative!', 'provide']) s.def(name, () => false);
    s.evalString(nodes, 'brain-nodes.scm');
    return ev;
  }

  test(`brain node labels are told apart by kind, then by the end of their ID (${mode})`, () => {
    const ev = setup();
    const labels = ev(`(map car (brain--label-rows (list ${row('n1', 'note', 'Meeting', false, 'meeting.md')} ${row('t1', 'task', 'Meeting')}
      ${row('m-00000000a1', 'memory', 'Standup')} ${row('m-00000000a2', 'memory', 'Standup')} ${row('m-00000000a2', 'memory', 'Standup')}
      ${row('a1', 'note', 'Alpha note', 'First\nletter', 'alpha.md')})))`);
    assert.deepEqual(labelsOf(labels),
      ['Meeting (note)', 'Meeting (task)', 'Standup (memory 000000a1)', 'Standup (memory 000000a2)', 'First letter']);
  });

  test(`brain node annotations give a note's path and title, and anything else its tags (${mode})`, () => {
    const ev = setup();
    assert.equal(ev(`(brain--annotation ${row('a1', 'note', 'Alpha‮note', 'First', 'alpha.md')})`), 'note       alpha.md  → Alpha note');
    assert.equal(ev(`(brain--annotation ${row('t1', 'task', 'Ship', false, false, '("prv" "a\nb" "")')})`), 'task       :prv:a b:');
    assert.equal(ev(`(brain--annotation ${row('t1', 'reference-long', 'Ship')})`), 'reference-long ');
    assert.equal(ev('(brain--annotation #f)'), '');
  });

  test(`a Brain link label stays on one line and cannot end the link (${mode})`, () => {
    const ev = setup();
    assert.equal(ev('(brain-link "[WIP]\nRoadmap" "id-1")'), '[(WIP) Roadmap](brain:id-1)');
    assert.equal(ev('(brain-link "⁦⁩" "task:2")'), '[task:2](brain:task:2)');
  });

  test(`backlinks come first in a node's link sections, each relation in Brain's order (${mode})`, () => {
    const ev = setup();
    assert.equal(ev(`(brain--links-text "Alpha\nnote" (vector (vector "linked from" "b" "note" "Beta") (vector "links_to" "s" "note" "Section")
      (vector "linked from" "t" "task" "Ship [it]")))`),
    '# Alpha note\n\n## Backlinks (2)\n- [Beta](brain:b) · note\n- [Ship (it)](brain:t) · task\n\n## links to (1)\n- [Section](brain:s) · note\n');
    assert.equal(ev('(brain--links-text "Section" (vector))'), '# Section\n\n## Backlinks (0)\n');
  });

  test(`only the reply to a session's latest question on its route is current (${mode})`, () => {
    const ev = setup();
    ev('(define state (vector 3 7)) (define (brain-session-state s) state)');
    assert.equal(ev('(brain--latest? \'s (vector 3 7 (vector)))'), true);
    assert.equal(ev('(brain--latest? \'s (vector 3 6 (vector)))'), false, 'a newer question was asked');
    assert.equal(ev('(brain--latest? \'s (vector 2 7 (vector)))'), false, 'the route changed');
    ev('(set! state #f)');
    assert.equal(ev('(brain--latest? \'s (vector 3 7 (vector)))'), false, 'the session ended');
  });
}

function labelsOf(list: { car: string; cdr: unknown }): string[] {
  const out: string[] = [];
  for (let p = list as { car: string; cdr: unknown } | null; p && typeof p === 'object' && 'car' in p; p = p.cdr as typeof p) out.push(p.car);
  return out;
}
