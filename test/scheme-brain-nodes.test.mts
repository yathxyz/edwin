import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadSchemeIn, MODES, SCHEME_SOURCE } from './scheme-load.mts';

const nodes = readFileSync(new URL('../scm/brain-nodes.scm', import.meta.url), 'utf8');
const row = (id: string, title: string, tags = '()', place = 'document') => `(vector "${id}" "${title}" "${place}" '${tags} #t)`;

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

  test(`picker labels are told apart by tags and place, then by the end of their ID (${mode})`, () => {
    const ev = setup();
    const labels = ev(`(map car (brain--label-rows (list ${row('n1', 'Meeting', '("note")')} ${row('t1', 'Meeting', '("issue")')}
      ${row('f1', 'Meeting', '()', 'file')} ${row('m-00000000a1', 'Standup')} ${row('m-00000000a2', 'Standup')} ${row('m-00000000a2', 'Standup')}
      ${row('a1', 'First\nletter', '("note")')})))`);
    assert.deepEqual(labelsOf(labels),
      ['Meeting (:note:)', 'Meeting (:issue:)', 'Meeting (file)', 'Standup (000000a1)', 'Standup (000000a2)', 'First letter']);
  });

  test(`a picker annotation gives the tags, and the place of what is no document (${mode})`, () => {
    const ev = setup();
    assert.equal(ev(`(brain--annotation ${row('a1', 'Ship', '("prv" "a\\nb" "")')})`), ':prv:a b:');
    assert.equal(ev(`(brain--annotation ${row('a1', 'Page', '("web")', 'address')})`), 'address :web:');
    assert.equal(ev(`(brain--annotation ${row('a1', 'Bare')})`), '');
    assert.equal(ev('(brain--annotation #f)'), '');
  });

  test(`a second-brain link label stays on one line and cannot end the link (${mode})`, () => {
    const ev = setup();
    assert.equal(ev('(brain-link "[WIP]\nRoadmap" "id-1")'), '[(WIP) Roadmap](id:id-1)');
    assert.equal(ev('(brain-link "⁦⁩" "task:2")'), '[task:2](id:task:2)');
  });

  test(`backlinks come first in a document's link sections, each in second-brain's order (${mode})`, () => {
    const ev = setup();
    assert.equal(ev(`(brain--links-text "Alpha\\nnote" (vector (vector "Links" "id:s" "Section" "") (vector "Backlinks" "id:b" "Beta" "") (vector "Links" "https://example.org" "Page" "")
      (vector "Links" #f "id:gone" "nothing there yet") (vector "Backlinks" "id:t" "Ship [it]" ":issue:")))`),
    '# Alpha note\n\n## Backlinks (2)\n- [Beta](id:b)\n- [Ship (it)](id:t) · :issue:\n\n## Links (3)\n- [Section](id:s)\n- https://example.org\n- id:gone · nothing there yet\n');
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
