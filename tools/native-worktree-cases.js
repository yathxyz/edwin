/* Disposable native benchmark image only. Append this file and then native-worktree-bench.js
   to src/vc.ts before building. Run against native-worktree-fixture.py's isolated repository.
   The meter owns the key-to-draw/eligible clocks. Setup keys, independent repository
   reads and full display comparisons never run inside those clocks. */
;globalThis.nativeWorktreeCases = async ({ family, repo, file, keys, pickCommand, measure, samples, fresh }) => {
  const { Ed, L, __n: N } = globalThis, E = Ed.E;
  const check = (ok, why) => { if (!ok) throw Error(`${family}: ${why} (${E.current.name}: ${E.echo})`); };
  const equal = (actual, expected, what) => {
    if (actual === expected) return;
    let i = 0;
    while (i < actual.length && i < expected.length && actual[i] === expected[i]) ++i;
    check(false, `${what} differs at ${i}: got ${JSON.stringify(actual.slice(i, i + 80))}, expected ${JSON.stringify(expected.slice(i, i + 80))}`);
  };
  const path = N.env('PATH').split(':').filter(d => d.startsWith('/'));
  const jj = family.startsWith('jj-'), tool = jj ? 'jj' : 'git';
  const bin = path.map(d => Ed.host.proc.executable(d + '/' + tool)).find(Boolean);
  check(bin, `no ${tool} on PATH`);
  const opts = { cwd: repo, clearEnv: true, rawStdout: true, timeout: 20000,
    env: { PATH: path.join(':'), LC_ALL: 'C', TZ: 'UTC', HOME: N.env('HOME'), JJ_CONFIG: '',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } };
  const query = async (...argv) => {
    const x = await Ed.proc.run([bin, '--no-pager', ...(jj ? ['--ignore-working-copy'] : []), ...argv], opts);
    check(x.code === 0 && !x.signal && !x.error && !x.timedOut && !x.truncated && x.stdoutComplete === true,
      `${tool} ${argv.join(' ')} failed: ${x.error || x.err || x.code}`);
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
  const move = async (b, i, row) => {
    // Use Evil's count-G. No writable row handles, assigned point or staging API.
    await drive(String(i + 1).split('').join(' ') + ' G');
    check(E.current === b && Ed.lineNoB(b, b.pt) === i + 1 && b.text.split('\n')[i] === row, `point missed ${row}`);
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

  if (family.endsWith('-compare') || family.endsWith('-conflict')) {
    const conflict = family.endsWith('-conflict'), frame = E.frame;
    const version = word => `before\n${word}\nafter\n`, paneCount = conflict ? 3 : 2;
    const bytes = N.readFileBytes(file), indexPath = repo + '/.git/index';
    check(N.realpath(file) === N.realpath(repo + '/target.txt') && bytes?.length && bytes.length < 4096, 'invalid compare fixture');
    const working = String.fromCharCode(...bytes), index = !jj && N.readFileBytes(indexPath);
    equal(origin.text, working, 'visited working buffer');
    if (conflict) check(working.includes('<<<<<<<') && working.includes('>>>>>>>'), 'not a materialized conflict');
    else equal(working, version('working'), 'working fixture bytes');
    const blob = rev => jj ? query('file', 'show', '-r', rev, '-T', '""', '--', 'target.txt')
      : query('cat-file', 'blob', rev + ':target.txt');
    const source = async (rev, word) => {
      const text = await blob(rev); equal(text, version(word), `${tool} ${rev} snapshot`); return text;
    };
    const ours = conflict && await source(jj ? 'ours' : ':2', 'ours');
    const theirs = conflict && await source(jj ? 'theirs' : ':3', 'theirs');
    const historical = !conflict && await source(jj ? '@--' : 'HEAD~1', 'shown');
    const parent = !conflict && await source(jj ? '@-' : 'HEAD', jj ? 'parent' : 'head');
    const indexed = !conflict && !jj && await source('', 'index');
    // Older non-streaming views can return before they have rows. Wait only
    // in setup; the command under measurement always begins on a real row.
    const go = async (mode, re) => {
      for (const end = performance.now() + 5000; performance.now() < end;) {
        if (selected(mode)) {
          const b = E.current, lines = b.text.split('\n'), i = lines.findIndex(line => re.test(line));
          if (i !== -1) { await move(b, i, lines[i]); return; }
        }
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      check(false, `missing ${mode} row ${re}: ${E.current.text.slice(0, 1000)}`);
    };
    const compare = async (label, key, left, prompt) => {
      const opener = E.current, w = frame.sel, tab = frame.tab;
      const ready = () => {
        if (frame.tab === tab || E.current !== origin || frame.sel.buffer !== origin || origin.readOnly) return false;
        const ws = Ed.leaves(frame.wroot);
        return ws.length === paneCount && ws[1] === frame.sel && ws.every(win => globalThis.EdSideDiff.active(win));
      };
      for (let round = -4; round < samples; ++round) {
        if (!key) await pickCommand(label);
        await measure(label, key ?? 'RET', ready, round, {panes: paneCount, prompt});
        const bs = Ed.leaves(frame.wroot).map(win => win.buffer);
        check(bs[1] === origin && bs.every((b, i) => !!b.readOnly === (i !== 1)), 'snapshot or selected live target replaced');
        equal(bs[0].text, left, `${label} left pane`); equal(bs[1].text, working, `${label} live pane`);
        if (conflict) equal(bs[2].text, theirs, `${label} right pane`);
        await drive('C-c C-q');
        check(frame.tab === tab && frame.sel === w && E.current === opener, `${label} did not restore origin`);
      }
    };
    await drive(statusOpen);
    if (jj) {
      await go('jj-log-mode', /^@ /); await drive('RET');
      await go('jj-change-mode', conflict ? /^(unmerged|modified) +target\.txt/ : /^modified +target\.txt/);
    } else await go(statusMode, conflict ? /^both modified +target\.txt/ : /^modified +target\.txt/);
    if (conflict) {
      await compare(`${tool} row default conflict`, 'D', ours);
      await compare(`${tool} row conflict key`, 'C-c c', ours);
    } else {
      await compare(jj ? 'jj current first parent' : 'git status HEAD', 'D', parent);
      if (jj) { Ed.setWindowBuffer(origin); await drive(statusOpen); }
      else { await compare('git status index', 'C-c i', indexed); await drive('l l'); }
      await go(jj ? 'jj-log-mode' : logMode, /shown revision/); await drive('RET');
      await go(jj ? 'jj-change-mode' : 'git-revision-mode', /^new file +target\.txt/);
      await compare(`${tool} shown revision row`, 'D', historical);
    }
    Ed.setWindowBuffer(origin);
    if (conflict) await compare('diff-file-conflict', null, ours);
    else {
      await compare('diff-file-revision', null, parent, {
        text: 'Compare with revision: ', initial: jj ? 'first_parent(@)' : 'HEAD', key: 'RET',
      });
      if (!jj) await compare('diff-file-index', null, indexed);
    }
    const unchanged = (p, expected) => {
      const actual = N.readFileBytes(p);
      check(expected && actual?.length === expected.length && actual.every((v, i) => v === expected[i]), `changed bytes of ${p}`);
    };
    unchanged(file, bytes);
    if (!jj) unchanged(indexPath, index);
    return;
  }

  if (family === 'status') {
    const result = await query('status', '--porcelain=v1', '-z'), records = result.split('\0');
    check(records.pop() === '' && records.length === 160, 'expected 160 porcelain records');
    const files = records.map((record, i) => {
      const name = `f${String(i).padStart(3, '0')}.txt`;
      equal(record, ' M ' + name, 'porcelain record');
      return 'modified   ' + name + '…';
    });
    const recent = 'Recent commits\n' + await query('log', '-1', '--format=%h %s');
    const paged = !!Ed.worktreeProviders;
    const expected = 'Head:     main base\n\nUnstaged changes (160)\n' + files.slice(0, paged ? 64 : 160).join('\n')
      + '\n\n' + (paged ? '(more files: + or RET here reads the next 64)\n\n' : '') + recent;
    await opens('status open', origin, statusOpen, statusMode, recent, expected);
    return;
  }
  if (family === 'blame') {
    const revs = (await query('log', '--reverse', '--format=%H', '--', 'history.txt')).trimEnd().split('\n');
    check(revs.length === 3, 'expected three revisions');
    const rows = Array.from({ length: 384 }, (_, i) =>
      `${revs[i % 3].slice(0, 8)} Test 2026-01-01 line ${i + 1} revision ${i % 3}\n`);
    await opens('blame open', origin, 'SPC g b', blameMode, rows.at(-1), rows.join(''));
    return;
  }
  if (family === 'log') {
    const all = (await query('log', '--decorate=short', '--format=%h%d %s  %an %as')).trimEnd().split('\n');
    check(all.length === 640, 'expected 640 commits');
    const lastStatusRow = await query('log', '--skip=9', '-1', '--format=%h %s');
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
    const listing = await query('ls-files', '--stage', '-z');
    const entry = /^100644 ([0-9a-f]{40}(?:[0-9a-f]{24})?) 0\tf000\.txt\0$/.exec(listing);
    check(entry, 'unexpected index membership, mode or conflict stages');
    equal(await query('cat-file', 'blob', entry[1]), expected, 'indexed blob bytes');
    const bytes = N.readFileBytes(file);
    check(bytes?.length === changed.length && bytes.every((b, i) => b === changed.charCodeAt(i)), 'worktree bytes changed');
  };
  await checkBytes(base);
  const recent = 'Recent commits\n' + await query('log', '-1', '--format=%h %s');
  const b = await openStatus(recent), heading = 'modified   f000.txt';
  const inspect = async (part, changes, choose) => {
    const lines = b.text.split('\n'), section = lines.indexOf(part + ' changes (1)'), fileRow = section + 1;
    check(section >= 0 && (lines[fileRow] === heading || lines[fileRow] === heading + '…'), `missing ${part} file row`);
    if (lines[fileRow] !== heading) { await move(b, fileRow, lines[fileRow]); await drive('TAB'); }
    const open = b.text.split('\n'), end = open.indexOf('', fileRow + 1);
    check(open[fileRow] === heading && end > fileRow, `${part} file did not unfold`);
    const body = open.slice(fileRow + 1, end);
    check(body.filter(l => l.startsWith('@@')).length === changes.length, `wrong ${part} hunk count`);
    equal(body.filter(l => l[0] === '+' || l[0] === '-').join('\n'),
      changes.map(n => `-line ${n}\n+bench change ${n}`).join('\n'), `${part} displayed changes`);
    if (choose) {
      const target = '+' + first;
      check(body.includes(target), `missing ${part} first hunk`);
      await move(b, fileRow + 1 + body.indexOf(target), target);
    }
  };
  const ready = staged => E.current === b && selected(statusMode) && ends(recent) && has('\nUnstaged changes (1)\n') &&
    has('\nStaged changes (1)\n') === staged;
  check(ready(false), 'unexpected initial status');
  await inspect('Unstaged', [1, 18], true);
  const consent = action => fresh ? {prompt: {text: `${action} this hunk of f000.txt? (y or n) `, key: 'y'}} : {};
  for (let round = -4; round < samples; ++round) {
    await measure('stage one of two hunks', 's', () => ready(true), round, consent('Stage'));
    await checkBytes(staged);
    await inspect('Unstaged', [18], false);
    await inspect('Staged', [1], true);
    await measure('unstage same hunk', 'u', () => ready(false), round, consent('Unstage'));
    await checkBytes(base);
    await inspect('Unstaged', [1, 18], round < samples - 1);
  }
};
