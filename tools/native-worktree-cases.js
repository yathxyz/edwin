/* Disposable native benchmark image only. Append this file and then native-worktree-bench.js
   to src/vc.ts before building. Run against native-worktree-fixture.py's isolated repository.
   The meter owns the key-to-draw/eligible clocks. Setup keys, independent Git reads and
   full display comparisons never run inside those clocks. */
;globalThis.nativeWorktreeCases = async ({ family, repo, file, keys, measure, samples }) => {
  const { Ed, L, __n: N } = globalThis, E = Ed.E;
  const check = (ok, why) => { if (!ok) throw Error(`${family}: ${why} (${E.current.name}: ${E.echo})`); };
  const equal = (actual, expected, what) => {
    if (actual === expected) return;
    let i = 0;
    while (i < actual.length && i < expected.length && actual[i] === expected[i]) ++i;
    check(false, `${what} differs at ${i}: got ${JSON.stringify(actual.slice(i, i + 80))}, expected ${JSON.stringify(expected.slice(i, i + 80))}`);
  };
  const path = N.env('PATH').split(':').filter(d => d.startsWith('/'));
  const gitBin = path.map(d => Ed.host.proc.executable(d + '/git')).find(Boolean);
  check(gitBin, 'no git on PATH');
  const gitOpts = { cwd: repo, clearEnv: true, rawStdout: true, timeout: 20000,
    env: { PATH: path.join(':'), LC_ALL: 'C', TZ: 'UTC', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } };
  const git = async (...argv) => {
    const x = await Ed.proc.run([gitBin, '--no-pager', ...argv], gitOpts);
    check(x.code === 0 && !x.signal && !x.error && !x.timedOut && !x.truncated && x.stdoutComplete === true,
      `git ${argv.join(' ')} failed: ${x.error || x.err || x.code}`);
    return x.out;
  };
  const origin = await Ed.visit(file, true);
  check(origin && origin === E.current && N.realpath(origin.file) === N.realpath(file), 'fixture file not visited');
  const call = (name, ...args) => L.call(name, args);
  const selected = mode => E.current === E.sel?.buffer && E.current.readOnly && E.current.mode === mode;
  const ends = suffix => {
    const r = E.current.rope;
    return r.length >= suffix.length && r.slice(r.length - suffix.length, r.length) === suffix;
  };
  const has = text => E.current.rope.indexOf(text) >= 0;
  const drive = async sequence => {
    await Ed.vcDisplayCheck?.(E.current);
    await keys(sequence);
    await Ed.vcDisplayCheck?.(E.current);
  };
  // Each open starts from its ordinary origin, with no view to reuse. Blame may
  // have split the previous round's frame to leave its source visible alongside it.
  const opens = async (label, opener, sequence, mode, suffix, expectedText) => {
    for (let round = -4; round < samples; ++round) {
      Ed.setWindowBuffer(opener);
      if (family === 'blame') await drive('C-x 1');
      await measure(label, sequence, () => E.current !== opener && selected(mode) && ends(suffix), round);
      equal(E.current.text, expectedText, label);
      await call('kill-buffer', E.current);
      await Ed.whenIdle();
    }
  };
  const statusMode = 'git-status-mode', logMode = 'git-log-mode', blameMode = 'git-blame-mode';
  const statusOpen = 'SPC g g';
  const openStatus = async suffix => {
    await measure('prepare status', statusOpen, () => E.current !== origin && selected(statusMode) && ends(suffix), -1);
    return E.current;
  };

  if (family === 'status') {
    const result = await git('status', '--porcelain=v1', '-z'), records = result.split('\0');
    check(records.pop() === '' && records.length === 160, 'expected 160 porcelain records');
    const files = records.map((record, i) => {
      const name = `f${String(i).padStart(3, '0')}.txt`;
      equal(record, ' M ' + name, 'porcelain record');
      return 'modified   ' + name + '…';
    });
    const recent = 'Recent commits\n' + await git('log', '-1', '--format=%h %s');
    const paged = !!Ed.worktreeProviders;
    const expected = 'Head:     main base\n\nUnstaged changes (160)\n' + files.slice(0, paged ? 64 : 160).join('\n')
      + '\n\n' + (paged ? '(more files: + or RET here reads the next 64)\n\n' : '') + recent;
    await opens('status open', origin, statusOpen, statusMode, recent, expected);
    return;
  }
  if (family === 'blame') {
    const revs = (await git('log', '--reverse', '--format=%H', '--', 'history.txt')).trimEnd().split('\n');
    check(revs.length === 3, 'expected three revisions');
    const rows = Array.from({ length: 384 }, (_, i) =>
      `${revs[i % 3].slice(0, 8)} Test 2026-01-01 line ${i + 1} revision ${i % 3}\n`);
    await opens('blame open', origin, 'SPC g b', blameMode, rows.at(-1), rows.join(''));
    return;
  }
  if (family === 'log') {
    const all = (await git('log', '--decorate=short', '--format=%h%d %s  %an %as')).trimEnd().split('\n');
    check(all.length === 640, 'expected 640 commits');
    const lastStatusRow = await git('log', '--skip=9', '-1', '--format=%h %s');
    const opener = await openStatus(lastStatusRow);
    const footer = '(more: + or RET here reads the next 256)\n';
    const page = `Commits in ${repo}\n` + all.slice(0, 256).join('\n') + '\n' + footer;
    await opens('log open', opener, 'l l', logMode, all[255] + '\n' + footer, page);
    return;
  }

  check(family === 'apply', 'unknown family');
  const first = 'bench change 1', second = 'bench change 18';
  const base = Array.from({ length: 20 }, (_, i) => `line ${i + 1}\n`).join('');
  const staged = base.replace('line 1\n', first + '\n'), changed = staged.replace('line 18\n', second + '\n');
  const checkBytes = async expected => {
    equal(await git('cat-file', 'blob', ':f000.txt'), expected, 'indexed blob bytes');
    const bytes = N.readFileBytes(file);
    check(bytes?.length === changed.length && bytes.every((b, i) => b === changed.charCodeAt(i)), 'worktree bytes changed');
  };
  await checkBytes(base);
  const recent = 'Recent commits\n' + await git('log', '-1', '--format=%h %s');
  const b = await openStatus(recent), heading = 'modified   f000.txt';
  const move = async (i, row) => {
    // Use Evil's count-G. No writable row handles, assigned point or staging API.
    await drive(String(i + 1).split('').join(' ') + ' G');
    check(E.current === b && Ed.lineNoB(b, b.pt) === i + 1 && b.text.split('\n')[i] === row, `point missed ${row}`);
  };
  const inspect = async (part, changes, choose) => {
    const lines = b.text.split('\n'), section = lines.indexOf(part + ' changes (1)'), fileRow = section + 1;
    check(section >= 0 && (lines[fileRow] === heading || lines[fileRow] === heading + '…'), `missing ${part} file row`);
    if (lines[fileRow] !== heading) { await move(fileRow, lines[fileRow]); await drive('TAB'); }
    const open = b.text.split('\n'), end = open.indexOf('', fileRow + 1);
    check(open[fileRow] === heading && end > fileRow, `${part} file did not unfold`);
    const body = open.slice(fileRow + 1, end);
    check(body.filter(l => l.startsWith('@@')).length === changes.length, `wrong ${part} hunk count`);
    equal(body.filter(l => l[0] === '+' || l[0] === '-').join('\n'),
      changes.map(n => `-line ${n}\n+bench change ${n}`).join('\n'), `${part} displayed changes`);
    if (choose) {
      const target = '+' + first;
      check(body.includes(target), `missing ${part} first hunk`);
      await move(fileRow + 1 + body.indexOf(target), target);
    }
  };
  const ready = staged => E.current === b && selected(statusMode) && ends(recent) && has('\nUnstaged changes (1)\n') &&
    has('\nStaged changes (1)\n') === staged;
  check(ready(false), 'unexpected initial status');
  await inspect('Unstaged', [1, 18], true);
  for (let round = -4; round < samples; ++round) {
    await measure('stage one of two hunks', 's', () => ready(true), round);
    await checkBytes(staged);
    await inspect('Unstaged', [18], false);
    await inspect('Staged', [1], true);
    await measure('unstage same hunk', 'u', () => ready(false), round);
    await checkBytes(base);
    await inspect('Unstaged', [1, 18], round < samples - 1);
  }
};
