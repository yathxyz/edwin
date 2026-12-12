/* Append native-worktree-cases.js followed by this file to src/vc.ts ONLY in the
   disposable native release image. Run -nw -f native-worktree-bench on a live pty.
   EDWIN_VC_{FAMILY,REPO,FILE,SAMPLES}, EDWIN_LOG; see native-proc-bench.js for the
   build convention. No model backend, input handler, repository or child is simulated.
   EDWIN_VC_HUNK_PROMPT=legacy-none is ONLY for benchmarking an older, promptless image. */
;(() => {
  'use strict';
  const {Ed, L, __n: N, __native: loop} = globalThis, E = Ed.E;
  const name = 'native-worktree-bench', now = () => performance.now();
  const require = (ok, why) => { if (!ok) throw Error(why); };
  const ms = x => +x.toFixed(3);
  const operations = {status: 1, blame: 1, log: 1, apply: 2,
    'git-compare': 5, 'git-conflict': 3, 'jj-compare': 3, 'jj-conflict': 3};
  let flushReceipt, failure, alarm, where, active, lastDraw;

  // main.rs captures __native.next once on entering its loop. This is the last JS
  // callback AFTER tick and its microtasks, immediately before sys::flush_out().
  // Flush the actual pending bytes at that same boundary (ttyFlush IS flush_out)
  // to timestamp the completed backend write, not just the queued ttyWrite. This
  // does not request, encode or force a redraw. It measures delivery to the pty,
  // not a terminal emulator's subsequent refresh or a monitor's scan-out.
  const next = loop.next;
  loop.next = function () {
    if (flushReceipt) {
      const take = flushReceipt; flushReceipt = undefined;
      try { N.ttyFlush(); take(now()); } catch (e) { fatal(e); }
    }
    return next.call(this);
  };
  function fatal(e) {
    if (failure) return;
    failure = true;
    try {
      const b = E.current, log = Ed.getBuffer('*vc-process*')?.rope;
      const message = `${name} FAILURE ${where}: ${e?.stack ?? e} ` + JSON.stringify({
        buffer: b?.name, mode: b?.mode, echo: E.echo, prompt: E.prompt ?? E.mini?.prompt, queue: Ed.queueLength,
        running: E.running, lastDraw, command: active?.command, published: active?.published,
        question: active?.question, answer: active?.answer, verified: active?.verified, paint: active?.paint,
        children: active?.children.map(c => [c.cmd, c.host]),
        tail: b?.rope.slice(Math.max(0, b.rope.length - 200)), vc: log?.slice(Math.max(0, log.length - 1200)),
      });
      console.error(message); N.eprint(message + '\n');
    } finally { N.exit(1); }
  }
  function watch(what, timeout = 20000) {
    where = what; clearTimeout(alarm);
    alarm = setTimeout(() => fatal(Error('deadline without the required evidence')), timeout);
  }
  function subcommand(argv) {
    require(/(?:^|\/)(git|jj)$/.test(argv[0]), `unexpected child during measurement: ${argv[0]}`);
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '--version' || !arg.startsWith('-')) return i;
      if (['-c', '-C', '--git-dir', '--work-tree', '--config', '--repository', '-R', '--at-operation', '--config-file'].includes(arg)) ++i;
    }
    throw Error(`no VCS subcommand: ${argv.join(' ')}`);
  }
  const stats = xs => {
    xs.sort((a, b) => a - b);
    const at = p => ms(xs[Math.ceil(xs.length * p) - 1]);
    return {min: ms(xs[0]), p50: at(.5), p95: at(.95), max: ms(xs.at(-1))};
  };
  function report(family, samples, records) {
    require(records.size === operations[family], `unexpected number of ${family} measured operations`);
    const print = row => console.log(name, JSON.stringify(row));
    for (const [label, rows] of records) {
      require(rows.length === samples, `${label}: missing samples`);
      const cmds = new Set(rows.flatMap(r => r.children.map(c => c.cmd))), population = {};
      for (const cmd of cmds) {
        const groups = rows.map(r => r.children.filter(c => c.cmd === cmd));
        population[cmd] = {count: stats(groups.map(g => g.length)),
          hostMsPerRun: stats(groups.map(g => g.reduce((sum, c) => sum + c.host, 0))),
          childHostMs: stats(groups.flat().map(c => c.host))};
      }
      const timing = {};
      for (const key of Object.keys(rows[0].times)) timing[key] = stats(rows.map(r => r.times[key]));
      print({type: 'summary', family, label, n: rows.length, ms: timing,
        children: stats(rows.map(r => r.children.length)),
        childrenStartedAfterPublication: stats(rows.map(r => r.children.filter(c => c.at >= r.times.published).length)), population});
      for (const r of rows) print({type: 'sample', family, label, round: r.round,
        ...Object.fromEntries(Object.entries(r.times).map(([k, v]) => [k, ms(v)])),
        children: r.children.map(c => ({cmd: c.cmd, args: c.argv.slice(c.sub + 1), at: ms(c.at), spawn: ms(c.spawn), host: ms(c.host)}))});
    }
  }
  async function run() {
    watch('startup');
    await Ed.whenIdle();
    const repo = N.env('EDWIN_VC_REPO'), file = N.env('EDWIN_VC_FILE'), family = N.env('EDWIN_VC_FAMILY');
    const samples = Number(N.env('EDWIN_VC_SAMPLES') ?? 21);
    require(repo?.startsWith('/') && file?.startsWith('/') && Object.hasOwn(operations, family) &&
      Number.isSafeInteger(samples) && samples > 0, 'expected EDWIN_VC_{REPO,FILE,FAMILY} and optional positive SAMPLES');
    const hunkMode = N.env('EDWIN_VC_HUNK_PROMPT') ?? 'fresh';
    require(['fresh', 'legacy-none'].includes(hunkMode), 'expected fresh or legacy-none EDWIN_VC_HUNK_PROMPT');
    const frame = E.frame, backend = frame?.backend, proc = Ed.host.proc, records = new Map();
    require(Ed.host.kind === 'native' && backend?.tty && typeof globalThis.nativeWorktreeCases === 'function', 'native terminal frame and benchmark cases required');
    const spawn = proc.spawn, draw = backend.draw, write = N.ttyWrite, schedule = Ed.scheduleRender, post = Ed.hooks.postCommand;
    let live = 0, drained, encoded;
    const drain = async () => { while (live) await (drained ??= Promise.withResolvers()).promise; };
    proc.spawn = function (argv, opts, on) {
      const s = active, sub = s && subcommand(argv);
      const c = s && {cmd: argv[0].split('/').at(-1) + ' ' + argv[sub], argv, sub, at: now() - s.start};
      if (s) {
        require(s.complete === undefined, `VCS child after command completion: ${c.cmd}`);
        s.children.push(c);
      }
      const id = spawn.call(this, argv, opts, (kind, data) => {
        if (kind === 'exit') {
          if (c) c.host = now() - s.start - c.at;
          --live;
        }
        on(kind, data);
        if (!live && drained) { const d = drained; drained = undefined; d.resolve(); }
      });
      ++live;
      if (c) c.spawn = now() - s.start - c.at;
      return id;
    };
    // Only the native TUI draw closure uses our evidence slot. An arbitrary
    // ttyWrite, old layout or other frame cannot acknowledge a result or question.
    N.ttyWrite = function (text) {
      const ret = write.call(this, text);
      if (encoded !== undefined && text.startsWith('\x1b[?2026h') && text.endsWith('\x1b[?2026l')) encoded = true;
      return ret;
    };
    backend.draw = function (model) {
      const s = active;
      if (!s || s.paint !== undefined) return draw.call(this, model);
      encoded = false;
      try {
        const ret = draw.call(this, model), w = frame.sel, b = w?.buffer;
        const layout = frame._layout, rect = layout.rects.find(x => x.win === w), win = model.windows.find(x => x.selected);
        lastDraw = {title: model.title, selected: win?.buffer, ver: rect?.version, encoded, windows: model.windows.length};
        const current = model === frame.lastModel && frame === E.frame && layout.tab === frame.tab;
        if (s.prompt && s.answer === undefined) {
          // Do not answer an echoed message, a cached screen, a queued key, or even
          // a live question that the terminal has not received yet.
          const visible = current && w === s.from && s.asked() &&
            model.lines[layout.echoY]?.map(seg => seg.text).join('').includes(s.prompt.text.trimEnd());
          if (visible && (encoded || s.pendingQuestion) && s.question === undefined) {
            s.pendingQuestion = true;
            flushReceipt = time => { s.question = time - s.start; setTimeout(s.prompted.resolve, 0); };
          } else if (!visible) { flushReceipt = undefined; s.pendingQuestion = false; }
          return ret;
        }
        if (current && b === E.current && win?.id === w.id && win.buffer === b.name &&
            rect?.b === b && rect.version === b.ver && win.h > 1 && s.observe() &&
            (!s.panes || (model.windows.length === s.panes && layout.rects.every(r => r.b === r.win.buffer &&
              r.version === r.b.ver && model.windows.some(v => v.id === r.win.id && v.buffer === r.b.name && v.w > 1 && v.h > 1))))) {
          if (encoded || s.pendingVersion === b.ver) {
            s.pendingVersion = b.ver;
            flushReceipt = time => {
              s.paint = time - s.start;
              // Wake the loop after its normal flush even if nothing else is pending.
              setTimeout(s.painted.resolve, 0);
            };
          } else flushReceipt = undefined;
        } else { flushReceipt = undefined; s.pendingVersion = undefined; }
        return ret;
      } catch (e) { fatal(e); throw e; } finally { encoded = undefined; }
    };
    Ed.scheduleRender = function () {
      const ret = schedule.call(this);
      try { active?.observe(); } catch (e) { fatal(e); }
      return ret;
    };
    Ed.hooks.postCommand = function (def, b, failed) {
      post?.call(this, def, b, failed);
      if (failed && active) fatal(Error(`key command ${def?.name ?? def} failed: ${E.echo}`));
    };
    // Same dispatch as native/js/main.ts after terminal key decoding: device
    // input tied to THIS live frame. No direct command invocation in a sample.
    const events = sequence => Ed.kbd(sequence).split(' ').map(key => ({type: 'key', key}));
    const dispatch = evs => { for (const ev of evs) Ed.display.input(frame, ev); };
    const idle = async () => {
      await Ed.whenIdle();
      require(!E.mini && frame.prompt == null && !E.running && !E.depth && !Ed.queueLength, `command awaiting more input: ${frame.prompt ?? E.echo}`);
    };
    const keys = async sequence => {
      watch(`setup keys ${sequence}`);
      require(!active, 'overlapping setup input');
      dispatch(events(sequence)); await idle();
      await Ed.vcDisplayCheck?.(E.current); await drain();
    };
    // Open the normal picker outside the clock. Time named commands from the
    // device RET that invokes the chosen command, not the spelling of its name.
    const pickCommand = async name => {
      watch(`select M-x ${name}`);
      dispatch(events('M-x')); await Ed.whenIdle();
      require(E.mini?.prompt === 'M-x ' && !E.current.text, 'expected a new M-x reader');
      dispatch(events([...name].join(' '))); await Ed.whenIdle();
      const m = E.mini;
      require(m?.prompt === 'M-x ' && frame.minibuf.text === name, `M-x ${name} not entered`);
      // The reader can be idle while its worker ranks the final query. RET
      // must already have the exact target, not enqueue an eventual picker action.
      while (m.pending) await m.pending;
      require(E.mini === m && m.cache?.[m.index] === name && !Ed.queueLength, `M-x ${name} not selected`);
    };
    async function measure(label, sequence, ready, round, {panes, prompt} = {}) {
      watch(`${family}: ${label} (${round})`);
      const from = frame.sel, before = from.buffer, tab = frame.tab, ver = before.ver;
      require(!active && !live && E.frame === frame && !Ed.queueLength && !Ed.vcDisplayCheck?.(before), 'command overlapping previous work');
      const evs = events(sequence), receipt = Promise.withResolvers();
      const s = {round, children: [], painted: Promise.withResolvers(), prompt, from, panes,
        prompted: prompt && Promise.withResolvers(),
        asked: () => prompt.initial !== undefined ? E.mini?.prompt === prompt.text && frame.minibuf.text === prompt.initial
          : !E.mini && frame.prompt === prompt.text,
        observe() {
          const b = E.current;
          if (b !== frame.sel?.buffer || (b === before && b.ver === ver && frame.tab === tab) || !ready()) return false;
          if (!s.buffer) {
            s.buffer = b; s.win = frame.sel; s.tab = frame.tab; s.published = now() - s.start; receipt.resolve(b);
          }
          return s.buffer === b && s.win === frame.sel && s.tab === frame.tab;
        }};
      lastDraw = undefined;
      active = s;
      try {
        s.start = now(); dispatch(evs);
        if (prompt) {
          await Ed.whenIdle();
          require(s.asked() && E.frame === frame && frame.sel === from && from.buffer === before && frame.tab === tab,
            `expected ${JSON.stringify(prompt.text)}, got ${JSON.stringify(E.prompt ?? E.mini?.prompt ?? E.echo)}`);
          await s.prompted.promise;
          require(s.asked() && E.frame === frame && frame.sel === from && from.buffer === before && frame.tab === tab &&
            !Ed.queueLength && (prompt.initial !== undefined || Ed.confirmationToken(frame)),
            'reader changed or not accepting fresh frame input');
          s.answer = now() - s.start;
          Ed.display.input(frame, {type: 'key', key: prompt.key});
        }
        const command = idle().then(() => { s.command = now() - s.start; s.observe(); });
        const verify = receipt.promise.then(async b => {
          const guard = Ed.vcDisplayCheck?.(b);
          if (guard) await guard;
          s.verified = guard ? now() - s.start : s.published;
        });
        // Independent endpoints: old log/blame commands can return before rows
        // exist. Conversely the new view may be painted during verification.
        const completion = Promise.all([command, verify]).then(async () => {
          s.eligible = Math.max(s.command, s.verified);
          if (live) await drain();
          s.complete = now() - s.start;
          require(s.observe() && !Ed.vcDisplayCheck?.(s.buffer), 'display changed during verification');
          require(!/stale|refused|could not be verified|nothing was written/i.test(E.echo), `rejected result: ${E.echo}`);
          if (s.paint === undefined) watch(`${family}: ${label} (${round}): missing completed native paint`, 1000);
        });
        await Promise.all([completion, s.painted.promise]);
        require(!live && s.children.every(c => Number.isFinite(c.host)), 'missing native exit or overlapping child');
        if (round >= 0) {
          const rows = records.get(label) ?? [];
          require(round === rows.length, `${label}: sample out of order`);
          // Raw endpoints are enqueue-relative. Only time from flushed question
          // to answer enqueue is removed from the nonhuman clocks.
          const {children, published, paint, command, verified, eligible, complete, question, answer} = s;
          const times = {published, paint, command, verified, eligible, complete};
          if (prompt) {
            require(question <= answer && answer <= published, 'prompt endpoints out of order');
            const inputWait = answer - question;
            Object.assign(times, {question, answer, inputWait, answerToPaint: paint - answer, answerToEligible: eligible - answer,
              nonhumanPaint: paint - inputWait, nonhumanEligible: eligible - inputWait, nonhumanComplete: complete - inputWait});
          }
          rows.push({round, children, times}); records.set(label, rows);
        }
      } catch (e) { fatal(e); throw e; } finally { active = undefined; flushReceipt = undefined; }
      watch(`setup after ${label} (${round})`);
    }
    try {
      await globalThis.nativeWorktreeCases({family, repo, file, keys, pickCommand, measure, samples, fresh: hunkMode === 'fresh'});
      require(!live && !active, 'benchmark ended with outstanding work');
      clearTimeout(alarm); report(family, samples, records);
    } finally {
      proc.spawn = spawn; N.ttyWrite = write; backend.draw = draw; Ed.scheduleRender = schedule; Ed.hooks.postCommand = post;
    }
  }
  L.CMD(name, '', '', 'Measure worktree commands in the native terminal benchmark image.', () => {
    // -f itself owns the command loop: it MUST return before waiting for idle or typing keys.
    setTimeout(() => { run().then(() => { if (!failure) N.exit(0); }, fatal); }, 0);
    return false;
  });
})();
