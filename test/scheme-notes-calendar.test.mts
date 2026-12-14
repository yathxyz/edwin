import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadSchemeIn, MODES, SCHEME_SOURCE } from './scheme-load.mts';

const source = readFileSync(new URL('../scm/notes-civil.scm', import.meta.url), 'utf8');
const leapDay = Date.UTC(2024, 1, 29, 17, 5, 7) / 1000;

function inZone(zone: string, run: () => void) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  try { run(); }
  finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

for (const mode of MODES) {
  function calendar() {
    const scheme = loadSchemeIn(SCHEME_SOURCE, { SCHEME_MODE: mode });
    const ev = (expr: string) => scheme.evalString(expr, 'notes-calendar-test');
    scheme.evalString(source, 'notes-civil.scm');
    const parse = (input: string, base = leapDay) =>
      ev(`(let ((d (notes--parse ${JSON.stringify(input)} ${base}))) (and d (notes--iso d)))`);
    const format = (fmt: string, instant = leapDay) => ev(`(notes--strftime ${JSON.stringify(fmt)} ${instant})`);
    return { ev, parse, format };
  }

  test(`${mode}: leap-day shorthand, calendar overflow, and ISO output`, () => inZone('America/New_York', () => {
    const { ev, parse } = calendar();
    for (const [input, expected] of [
      ['', '2024-02-29'], ['  ToDaY  ', '2024-02-29'], ['.', '2024-02-29'],
      ['tom', '2024-03-01'], ['tomorrow', '2024-03-01'], ['yesterday', '2024-02-28'],
      ['+3', '2024-03-03'], ['-2w', '2024-02-15'], ['+1y', '2025-03-01'],
      ['-1y', '2023-03-01'], ['2/28', '2025-02-28'], ['02-29', '2024-02-29'], ['1', '2024-03-01'],
      ['Thursday', '2024-03-07'], ['  FRI 8:30  ', '2024-03-01T08:30'],
      ['2024-2-29T9:08', '2024-02-29T09:08'], ['29t7:30', '2024-02-29T07:30'],
      ['9:01', '2024-02-29T09:01'], ['24:30', '2024-03-01T00:30'], ['0000-02-29', '0000-02-29'],
    ]) assert.equal(parse(input), expected, input);
    assert.equal(parse('+1m', Date.UTC(2024, 0, 31, 17) / 1000), '2024-03-02');
    assert.equal(parse('1', Date.UTC(2024, 11, 31, 17) / 1000), '2025-01-01');
    for (const input of ['2023-02-29', '1900-02-29', '2024-00-29', '31', '2024-03-12T24:30',
      'tom 9:99', 'tom 25:00', '2024-03-12 or so', '2024-02-29T08:30:59', '2024-02-29T08:30Z',
      '+999999999999999999999999w']) assert.equal(parse(input), false, input);

    const now = Date.UTC(2024, 2, 1, 2);
    ev(`(set! current-time (lambda () ${now / 1000}))`);
    assert.equal(ev('(notes-parse-date "today")'), '2024-02-29');
    assert.equal(ev('(notes-parse-date "24:05")'), '2024-03-01');
    assert.equal(ev('(notes-parse-date "2023-02-29")'), false);
    assert.equal(ev('(journal-day-string)'), '2024-02-29');
    assert.equal(ev(`(journal-day-string ${now - 86400000})`), '2024-02-28');
  }));

  test(`${mode}: reject gaps, accept folds and preserve date-only midnight gaps`, () => {
    inZone('America/New_York', () => {
      const { parse, format } = calendar();
      assert.equal(parse('2024-03-10'), '2024-03-10');
      assert.equal(parse('2024-03-10 02:30'), false);
      assert.equal(parse('2024-03-10 03:30'), '2024-03-10T03:30');
      assert.equal(parse('2024-11-03T01:30'), '2024-11-03T01:30');
      assert.equal(format('%FT%T%z', Date.UTC(2024, 10, 3, 5, 30) / 1000), '2024-11-03T01:30:00-0400');
      assert.equal(format('%FT%T%z', Date.UTC(2024, 10, 3, 6, 30) / 1000), '2024-11-03T01:30:00-0500');
    });
    inZone('America/Sao_Paulo', () => {
      const { parse } = calendar();
      assert.equal(parse('2018-11-04'), '2018-11-04');
      assert.equal(parse('2018-11-03 24:30'), false);
      assert.equal(parse('2018-11-04 00:30'), false);
      assert.equal(parse('2018-11-04 01:30'), '2018-11-04T01:30');
    });
    inZone('Pacific/Apia', () => {
      const { parse, ev } = calendar();
      const before = Date.UTC(2011, 11, 29, 22) / 1000;
      assert.equal(parse('2011-12-30', before), false);
      assert.equal(parse('tomorrow', before), false);
      assert.equal(parse('2011-12-29 24:00', before), false);
      assert.equal(parse('2011-12-30 24:00', before), false);
      assert.equal(parse('+2d', before), '2011-12-31');
      assert.equal(ev(`(notes--format-day "%A %e %B %Y %j" (notes--add-days '#(2011 12 29) 1))`),
        'Friday 30 December 2011 364');
    });
  });

  test(`${mode}: date and instant formatting directives`, () => {
    inZone('America/New_York', () => {
      const { format, ev } = calendar();
      assert.equal(format('%Y %m %d %H %M %S %F %T %z %a %A %b %B %e %I %p %j %u %w %y %% %Q'),
        '2024 02 29 12 05 07 2024-02-29 12:05:07 -0500 Thu Thursday Feb February 29 12 PM 060 4 4 24 % %Q');
      assert.equal(ev(`(notes--format-day "%A/%u/%w: %e" '#(2024 3 3))`), 'Sunday/7/0:  3');
    });
    inZone('Asia/Kathmandu', () => {
      const { format } = calendar();
      assert.equal(format('%F %I:%M %p %z'), '2024-02-29 10:50 PM +0545');
      assert.equal(format('%z', Date.UTC(1900, 0, 1) / 1000), '+0541');
    });
  });
}
