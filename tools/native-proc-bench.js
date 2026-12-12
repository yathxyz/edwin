/* Native VC child latency probe. Append THIS file to src/vc.ts in a disposable copy
   of the revision under test before stripping TS and building the terminal binary.
   Do not add a JS loader to the product. Example with the package's Nix environment:

   nix develop --max-jobs 1 --cores 4 .#edwin
   cat /path/to/this/native-proc-bench.js >> src/vc.ts
   mkdir -p .cargo
   printf '[source.crates-io]\nreplace-with="vendor"\n[source.vendor]\ndirectory="%s"\n' "$cargoDeps" > .cargo/config.toml
   ln -s "$cargoDeps" "$NIX_BUILD_TOP/cargo-vendor-dir"
   eval "$preBuild"
   cargo build --locked --offline --release -j1 --no-default-features --manifest-path native/Cargo.toml --bin edwin

   bin=$PWD/native/target/release/edwin
   d=$(mktemp -d); mkdir "$d/home"; git init -q "$d/repo"
   git -C "$d/repo" -c user.name=n -c user.email=n@example.org commit -q --allow-empty -m fixture
   export HOME=$d/home XDG_CONFIG_HOME=$d/home/config XDG_STATE_HOME=$d/home/state
   export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null SHELL=$(command -v bash) TERM=xterm-256color
   export EDWIN_LOG=$d/log EDWIN_PROBE_REPO=$d/repo EDWIN_PROBE_GIT=$(command -v git)
   export EDWIN_PROBE_HEAD=$(git -C "$d/repo" rev-parse --verify HEAD)
   script -qefc "$bin -nw -f native-proc-bench" /dev/null </dev/null >/dev/null
   grep 'native-proc-bench ' "$EDWIN_LOG"

   Four warmups and 21 samples per operation, interleaved but never concurrent.
   Each field is [median, nearest-rank p95] in ms. Wall: call through resolved
   result; host: native host spawn entry through exit callback entry; spawn: the
   synchronous part, ending at returned ID. lastStdoutToExit starts at delivery
   of the last stdout chunk, not kernel EOF. Pin and repository setup, checking
   results, and output of statistics are outside the clock.

   Optional: export GIT_TRACE2_EVENT=$d/trace (a fresh path) and repeat, separately
   from the untraced measurement. git is Trace2's process-internal elapsed time;
   outsideGit subtracts that from the SAME child's host interval, so it includes
   program loading, scheduling and teardown, not just Edwin code.
*/
;(() => {
  const { Ed, L, Vc, __n: N } = globalThis;
  L.CMD('native-proc-bench', '', '', 'Measure the native process host in this benchmark image.', async () => {
    try {
      const cwd = N.env('EDWIN_PROBE_REPO'), git = N.env('EDWIN_PROBE_GIT'), head = N.env('EDWIN_PROBE_HEAD');
      const trace = N.env('GIT_TRACE2_EVENT');
      const args = ['rev-parse', '--verify', 'HEAD'], argv = [git, ...args];
      const host = Ed.host.proc, pin = host.openCwd(cwd), repo = Vc.repo(cwd, 'git');
      let close;
      const scope = Ed.openWorktreeRepo && await Ed.openWorktreeRepo(cwd, 'git', f => { close = f; });
      const calls = [
        ['raw/path', () => Ed.proc.run(argv, { cwd }), ['rev-parse']],
        ['raw/pin', () => Ed.proc.run(argv, { cwdHandle: pin.id }), ['rev-parse']],
        ['vc/path', () => Vc.run(repo, args), ['config', 'rev-parse']],
      ];
      if (scope) calls.push(['vc/scope', () => Vc.run(scope, args), ['config', 'rev-parse']]);
      const observations = [], spawn = host.spawn;
      const now = () => performance.now();
      let children;
      host.spawn = function(argv, opts, on) {
        const child = { cmd: argv.includes('config') ? 'config' : argv.includes('rev-parse') ? 'rev-parse' : argv[0],
          pin: opts.cwdHandle !== undefined, waitGroup: !!opts.waitGroup };
        children.push(child);
        const t = now();
        const id = spawn.call(this, argv, opts, (kind, data) => {
          if (kind === 'exit') child.host = now() - t;
          else if (kind === 'out') child.out = now() - t;
          on(kind, data);
        });
        child.spawn = now() - t;
        return id;
      };
      try {
        for (let round = -4; round < 21; ++round) {
          for (const [name, run, commands] of calls) {
            children = [];
            const t = now(), x = await run(), wall = now() - t;
            if (x.code !== 0 || x.error || x.timedOut || x.signal || x.truncated || x.stdoutComplete !== true ||
                x.out !== head + '\n' || children.length !== commands.length || children.some((c, i) =>
                  c.cmd !== commands[i] || !Number.isFinite(c.host) || c.pin !== (name === 'raw/pin' || name === 'vc/scope')))
              throw Error(`${name}: unexpected result or child sequence: ${JSON.stringify([x, children])}`);
            observations.push({ round, name, wall, children });
          }
        }
      } finally { host.spawn = spawn; close?.(); pin.close(); }
      if (trace) {
        const records = N.readFile(trace).trim().split('\n').map(s => JSON.parse(s));
        const exits = records.filter(r => r.event === 'exit');
        const all = observations.flatMap(o => o.children);
        if (exits.length !== all.length) throw Error(`expected ${all.length} Git exits, got ${exits.length} (use a fresh trace path)`);
        // These operations and their Git preflights are serial, with no external Git helpers.
        for (const [i, child] of all.entries()) child.git = exits[i].t_abs * 1000;
      }
      const q = points => {
        points.sort((a, b) => a - b);
        const at = p => +points[Math.ceil(points.length * p) - 1].toFixed(3);
        return [at(.50), at(.95)];
      };
      for (const [name] of calls) {
        const rows = observations.filter(o => o.name === name && o.round >= 0);
        const children = rows[0].children.map(({cmd, pin, waitGroup}, i) => {
          const xs = rows.map(o => o.children[i]);
          return {cmd, pin, waitGroup, spawn: q(xs.map(c => c.spawn)), host: q(xs.map(c => c.host)),
            ...(xs.every(c => c.out !== undefined) && {lastStdoutToExit: q(xs.map(c => c.host - c.out))}),
            ...(trace && {git: q(xs.map(c => c.git)), outsideGit: q(xs.map(c => c.host - c.git))})};
        });
        console.log('native-proc-bench', JSON.stringify({name, n: rows.length, wall: q(rows.map(o => o.wall)), children}));
      }
      N.exit(0);
    } catch (e) { console.error('native-proc-bench', e.stack ?? e); N.exit(1); }
  });
})();
