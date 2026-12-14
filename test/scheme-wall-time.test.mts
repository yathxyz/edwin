import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScheme, MODES } from './scheme-load.mts';

const seconds = (iso: string) => Date.parse(iso) / 1000;
const limit = 8_640_000_000_000;
const policies = ['reject', 'earlier', 'later'];
function inZone(zone: string, run: () => void) {
  const saved = process.env.TZ;
  process.env.TZ = zone;
  try { run(); } finally {
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
  }
}
function checks(mode: string) {
  const S = loadScheme(mode);
  return {
    value(form: string, expected: number | number[]) {
      assert.deepEqual(S.evalString(form), expected, form);
    },
    signals(form: string, kind: string) {
      const result = S.evalString(`(guard (c (else (condition-type/name (condition/type c)))) ${form})`);
      assert.equal(S.write(result), kind, form);
    },
  };
}

for (const mode of MODES) {
  test(`UTC civil fields, range and invalid arguments (${mode})`, () => {
    const { value, signals } = checks(mode);
    value("(decode-wall-time -0.001 'utc)", [1969, 12, 31, 23, 59, 59, 0]);
    value(`(decode-wall-time ${limit} 'utc)`, [275760, 9, 13, 0, 0, 0, 0]);
    value(`(decode-wall-time ${-limit} 'utc)`, [-271821, 4, 20, 0, 0, 0, 0]);
    value("(encode-wall-time #(275760 9 13 0 0 0) 'utc 'reject)", limit);
    value("(encode-wall-time #(-271821 4 20 0 0 0) 'utc 'reject)", -limit);
    for (const [label, fields] of [['0000-02-29T04:05:06Z', [0, 2, 29, 4, 5, 6]],
      ['0099-12-31T23:59:59Z', [99, 12, 31, 23, 59, 59]]] as const) {
      value(`(decode-wall-time ${seconds(label)} 'utc)`, [...fields, 0]);
      value(`(encode-wall-time #(${fields.join(' ')}) 'utc 'reject)`, seconds(label));
    }
    for (const form of [
      "(decode-wall-time +nan.0 'utc)", "(decode-wall-time 'now 'utc)", "(decode-wall-time 0 \"utc\")",
      `(decode-wall-time ${limit + 1} 'utc)`, `(decode-wall-time ${-limit - 1} 'local)`,
      "(encode-wall-time #(275760 9 13 0 0 1) 'utc 'reject)",
      "(encode-wall-time #(-271821 4 19 23 59 59) 'utc 'reject)",
      "(encode-wall-time #(1900 2 29 0 0 0) 'utc 'reject)",
      "(encode-wall-time #(2024 4 31 0 0 0) 'local 'reject)",
      "(encode-wall-time #(2024 5 1 24 0 0) 'utc 'reject)",
      "(encode-wall-time #(2024 5 1 0 0 60) 'utc 'reject)",
      "(encode-wall-time #(2024 5 1 0 0 1.5) 'utc 'reject)",
      "(encode-wall-time #(1970 1 1 0 0) 'utc 'reject)",
      "(encode-wall-time #(1970 1 1 0 0 0 #f) 'utc 'reject)",
      "(encode-wall-time #(1970 1 1 0 0 0) 'utc 'compatible)",
      "(encode-wall-time #(1970 1 1 0 0 0) 'etc 'reject)",
    ]) signals(form, 'invalid-wall-time');
  });

  test(`native one-hour gaps and folds (${mode})`, () => inZone('America/New_York', () => {
    const { value, signals } = checks(mode);
    value(`(decode-wall-time ${seconds('2024-03-10T06:59:59Z')} 'local)`, [2024, 3, 10, 1, 59, 59, -300]);
    value(`(decode-wall-time ${seconds('2024-03-10T07:00:00Z')} 'local)`, [2024, 3, 10, 3, 0, 0, -240]);
    for (const policy of policies)
      signals(`(encode-wall-time #(2024 3 10 2 30 0) 'local '${policy})`, 'wall-time-gap');
    const civil = '#(2024 11 3 1 30 0)';
    const early = seconds('2024-11-03T05:30:00Z'), late = seconds('2024-11-03T06:30:00Z');
    signals(`(encode-wall-time ${civil} 'local 'reject)`, 'wall-time-fold');
    value(`(encode-wall-time ${civil} 'local 'earlier)`, early);
    value(`(encode-wall-time ${civil} 'local 'later)`, late);
    value(`(decode-wall-time ${early} 'local)`, [2024, 11, 3, 1, 30, 0, -240]);
    value(`(decode-wall-time ${late} 'local)`, [2024, 11, 3, 1, 30, 0, -300]);
    value(`(encode-wall-time (decode-wall-time ${late} 'local) 'local 'earlier)`, early);
    signals(`(encode-wall-time (decode-wall-time ${late} 'local) 'local 'reject)`, 'wall-time-fold');
  }));

  test(`half-hour transitions and skipped civil day (${mode})`, () => {
    const { value, signals } = checks(mode);
    inZone('Australia/Lord_Howe', () => {
      const civil = '#(2024 4 7 1 45 0)';
      const early = seconds('2024-04-06T14:45:00Z'), late = seconds('2024-04-06T15:15:00Z');
      signals(`(encode-wall-time ${civil} 'local 'reject)`, 'wall-time-fold');
      value(`(encode-wall-time ${civil} 'local 'earlier)`, early);
      value(`(encode-wall-time ${civil} 'local 'later)`, late);
      value(`(decode-wall-time ${early} 'local)`, [2024, 4, 7, 1, 45, 0, 660]);
      value(`(decode-wall-time ${late} 'local)`, [2024, 4, 7, 1, 45, 0, 630]);
      signals("(encode-wall-time #(2024 10 6 2 15 0) 'local 'later)", 'wall-time-gap');
    });
    inZone('Pacific/Apia', () => {
      for (const policy of policies)
        signals(`(encode-wall-time #(2011 12 30 12 0 0) 'local '${policy})`, 'wall-time-gap');
      value("(encode-wall-time #(2011 12 29 23 59 59) 'local 'reject)", seconds('2011-12-30T09:59:59Z'));
      value("(encode-wall-time #(2011 12 31 0 0 0) 'local 'reject)", seconds('2011-12-30T10:00:00Z'));
    });
  });

  test(`local range endpoints and historical second offsets (${mode})`, () => {
    const { value, signals } = checks(mode);
    inZone('Etc/GMT+7', () => {
      value(`(decode-wall-time ${-limit} 'local)`, [-271821, 4, 19, 17, 0, 0, -420]);
      value(`(encode-wall-time (decode-wall-time ${-limit} 'local) 'local 'reject)`, -limit);
      signals("(encode-wall-time #(-271821 4 19 16 59 59) 'local 'reject)", 'invalid-wall-time');
      value("(encode-wall-time #(0 1 1 0 0 0) 'local 'reject)", seconds('0000-01-01T07:00:00Z'));
    });
    inZone('Etc/GMT-9', () => {
      value(`(decode-wall-time ${limit} 'local)`, [275760, 9, 13, 9, 0, 0, 540]);
      value(`(encode-wall-time (decode-wall-time ${limit} 'local) 'local 'reject)`, limit);
      signals("(encode-wall-time #(275760 9 13 9 0 1) 'local 'reject)", 'invalid-wall-time');
    });
    inZone('Europe/Paris', () => {
      const instant = seconds('1900-01-01T00:00:00Z');
      value(`(decode-wall-time ${instant} 'local)`, [1900, 1, 1, 0, 9, 21, 9.35]);
      value("(encode-wall-time #(1900 1 1 0 9 21) 'local 'reject)", instant);
    });
  });
}
