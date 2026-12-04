// The same section files run in an R7RS interaction environment; all assertions live there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadScheme, MODES } from './scheme-load.mts';

const dir = join(import.meta.dirname, 'scheme-conformance');
const sections = readdirSync(dir).filter(name => /^\d.*\.scm$/.test(name)).sort();
const fixtures = new Map(readdirSync(join(dir, 'fixtures')).map(name =>
  [`fixtures/${name}`, readFileSync(join(dir, 'fixtures', name), 'utf8')]));

for (const mode of MODES) test(`portable Scheme (${mode})`, t => {
  const S = loadScheme(mode);
  S.hooks.readFile = name => fixtures.get(name) ?? null;
  for (const file of sections) S.evalString(readFileSync(join(dir, file), 'utf8'), file);
  t.diagnostic(`${S.gref('conformance-passed')} conform; ${S.gref('conformance-differed')} expected differences`);
  const failures = S.arr(S.gref('conformance-failures')).reverse().map(f => S.write(f));
  assert.deepEqual(failures, []);
});
