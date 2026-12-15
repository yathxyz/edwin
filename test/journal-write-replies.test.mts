// Exercise the custom CLI JSON boundary with synthetic records; no external profile or service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const { L, E, Ed, host, keys } = await startEdwin({ workers: false });
let dispatch: (args: string[], input: string) => unknown;
class AdapterTimeout extends Error {}
// The Node host has no subprocess primitive. Stand in only for that primitive;
// the editor still builds its real argv, parses the reply and saves the real draft.
Object.assign(host, { runProgram: true });
L.D('%brain-spawn', 'PROGRAM ARGS INPUT TIMEOUT OUTPUT CANCEL', 'Synthetic journal CLI.',
  ([, args, input]: unknown[]) => {
    const r = dispatch(L.arr(args), String(input));
    if (r instanceof AdapterTimeout) return [L.intern('timeout'), false, '', r.message, '', false];
    return r instanceof Error ? [L.intern('exited'), 1, '', r.message, '', false] :
      [L.intern('exited'), 0, JSON.stringify(r) ?? '', '', '', false];
  });
L.set('brain-program', 'synthetic-journal');
let serial = 0;
function fixture(existing = false) {
  const date = `2033-01-${String(++serial).padStart(2, '0')}`;
  const id = `00000000-0000-4000-8000-${String(serial).padStart(12, '0')}`;
  const n = { id, revision: 1, title: date, tags: ['journal', 'prv'], kind: 'note', props: { journal: { date, tz: 'UTC' } }, body: 'Fixture body' };
  const f = { n, date, exists: existing, posts: 0, patches: 0, hiding: { prv: 'Owner' } as Record<string, unknown>,
    receipt: { id, revision: 1 } as unknown, patchReceipt: { id, revision: 2 } as unknown, afterCreate() {} };
  dispatch = (args, input) => {
    const [, op, sub] = args;
    if (op === 'whoami') return { hiding: f.hiding };
    if (op === 'journal' && sub === 'list') return { entries: f.exists ? [{ id, date }] : [], next_cursor: null };
    if (op === 'journal' && sub === 'add') {
      f.posts++; f.exists = true; n.body = input;
      n.props.journal.tz = args.find(arg => arg.startsWith('--tz='))!.slice(5);
      f.afterCreate(); return f.receipt;
    }
    if (op === 'show') return f.n;
    if (op === 'edit') { f.patches++; return f.patchReceipt; }
    throw new Error('Unexpected fixture command');
  };
  return f;
}
async function edit(date: string) {
  await L.call('dailies-goto-date', [date]);
  const b = E.current;
  assert.equal(b.brainNote?.journal?.date, date);
  Ed.insertText(b, ' Synthetic edit');
  return b;
}
const messages = () => Ed.getBuffer('*Messages*').text as string;
async function save() { const from = messages().length; await keys('C-x C-s'); return messages().slice(from); }

test('journal CLI refuses malformed hiding descriptions before creating a record', async () => {
  const f = fixture(), b = await edit(f.date);
  f.hiding.prv = false;
  await save();
  assert.equal(f.posts, 0); assert.equal(b.brainNote.id, null); assert.equal(b.modified, true);
});

test('journal CLI adopts a verified create and updates only that held entry', async () => {
  const f = fixture(), b = await edit(f.date);
  await save();
  assert.equal(b.brainNote.id, f.n.id); assert.equal(b.brainNote.revision, 1); assert.equal(b.modified, false);
  Ed.insertText(b, ' second edit'); await save();
  assert.equal(f.posts, 1); assert.equal(f.patches, 1); assert.equal(b.brainNote.revision, 2); assert.equal(b.modified, false);
});

for (const fault of ['clearance changed', 'tag missing', 'different date', 'different id', 'nonjournal', 'invalid receipt', 'lost receipt', 'wrong revision'] as const)
  test(`journal CLI warns without adopting or retrying an unconfirmed create: ${fault}`, async () => {
    const f = fixture(), b = await edit(f.date);
    f.afterCreate = () => {
      switch (fault) {
        case 'clearance changed': f.hiding = {}; break;
        case 'tag missing': f.n.tags = ['journal']; break;
        case 'different date': f.n.props.journal.date = '2032-12-01'; break;
        case 'different id': f.n.id = '00000000-0000-4000-8000-000000000099'; break;
        case 'nonjournal': Object.assign(f.n, { props: {} }); break;
        case 'invalid receipt': f.receipt = { id: '', revision: 1 }; break;
        case 'lost receipt': f.receipt = undefined; break;
        case 'wrong revision': f.n.revision++; break;
      }
    };
    const message = await save();
    assert.equal(f.posts, 1); assert.equal(f.patches, 0); assert.match(message, /entry may be open/i);
    assert.equal(b.brainNote.id, null); assert.equal(b.modified, true);
  });

test('journal CLI checks the live record rather than a parked draft’s cached protection', async () => {
  const f = fixture(true), b = await edit(f.date);
  // Model two snapshots selected by the same synthetic adapter. An identical
  // snapshot is indistinguishable; a snapshot without the required tag is not.
  f.n = { ...structuredClone(f.n), tags: ['journal'] };
  const result = await save();
  assert.equal(f.patches, 0); assert.match(result, /open|hiding tag/i); assert.equal(b.modified, true);
});

for (const fault of ['different id', 'zero revision', 'negative revision', 'old revision'] as const)
  test(`journal CLI keeps the original update target and baseline after a malformed receipt: ${fault}`, async () => {
    const f = fixture(true), b = await edit(f.date);
    f.patchReceipt = { id: fault === 'different id' ? '00000000-0000-4000-8000-000000000099' : f.n.id,
      revision: fault === 'different id' ? 2 : fault === 'zero revision' ? 0 : fault === 'negative revision' ? -1 : 1 };
    await save();
    assert.equal(f.patches, 1); assert.equal(b.brainNote.id, f.n.id); assert.equal(b.brainNote.revision, 1); assert.equal(b.modified, true);
  });

test('journal CLI refuses to update a node no longer listed for the draft’s date', async () => {
  const f = fixture(true), b = await edit(f.date);
  f.exists = false;
  await save();
  assert.equal(f.patches, 0); assert.equal(b.modified, true);
});

test('generic CLI updates cannot bypass the journal writer', async () => {
  const f = fixture(true);
  const { Brain } = globalThis as unknown as { Brain: { status: { request(cmd: string, fields: unknown, id: string): Promise<unknown> } } };
  await assert.rejects(() => Brain.status.request('brain-note-set', { body: 'Synthetic body', expect_revision: 1 }, f.n.id), /only reads/);
  assert.equal(f.patches, 0);
});

test('ordinary CLI update conflicts do not expose a journal body when the record type changes', async () => {
  const f = fixture(true), journal = structuredClone(f.n), ordinary = { ...f.n, props: {} };
  dispatch = args => {
    if (args[1] === 'show') return f.patches ? journal : ordinary;
    if (args[1] === 'edit') { f.patches++; return new Error('HTTP 409'); }
    throw new Error('Unexpected fixture command');
  };
  // A held note's draft of the ordinary record, saved after it became a journal entry.
  const { Brain } = globalThis as unknown as { Brain: { status: { prepareNoteDraft(n: unknown): Promise<() => typeof E.current> } } };
  const b = (await Brain.status.prepareNoteDraft(ordinary))(), shown = () => E.buffers.filter((x: { name: string }) => x.name.startsWith('*brain current')).length;
  const before = shown();
  Ed.insertText(b, 'Synthetic edit ');
  assert.match(await save(), /changed; reopen it in Brain/);
  assert.equal(f.patches, 1);
  assert.equal(shown(), before, 'the journal body is not shown');
});

for (const stage of ['whoami', 'edit']) test(`journal diagnostic redacts a synthetic CLI timeout during ${stage}`, async () => {
  const f = fixture(true), b = await edit(f.date), run = dispatch;
  f.n.title = 'Private timeout title';
  const marker = 'Private timeout fixture prose';
  Ed.insertText(b, marker);
  let timedOut = false;
  dispatch = (args, input) => {
    if (args[1] !== stage) return run(args, input);
    timedOut = true;
    return new AdapterTimeout((stage === 'edit' ? input : marker) + ' / ' + f.n.title);
  };
  const text = await save();
  assert.ok(timedOut); assert.ok(!text.includes(marker) && !text.includes(f.n.title));
  assert.ok(text.includes(f.date)); assert.equal(b.modified, true);
});

test('a custom adapter changing during POST leaves the create unconfirmed', async () => {
  const f = fixture(), b = await edit(f.date), program = L.get('brain-program');
  f.afterCreate = () => L.set('brain-program', 'different-synthetic-journal');
  try {
    const text = await save();
    assert.equal(f.posts, 1); assert.match(text, /entry may be open/i); assert.equal(b.brainNote.id, null); assert.equal(b.modified, true);
  } finally { L.set('brain-program', program); }
});

test('a CLI that exits unsuccessfully after accepting a POST cannot confirm privacy', async () => {
  const f = fixture(), b = await edit(f.date);
  f.afterCreate = () => { f.receipt = new Error('Synthetic opaque adapter failure'); };
  const text = await save();
  assert.equal(f.posts, 1); assert.match(text, /entry may be open/i); assert.equal(b.modified, true);
  assert.ok(!text.includes('Synthetic opaque adapter failure')); assert.equal(b.brainNote.id, null);
});
