# `nix flake check`: Edwin's headless core and Scheme, the evaluator budgets, the OT properties, the type check, the
# edwind gate suites against a real edwind, and the programs.edwin module.
{
  pkgs,
  self,
}:
let
  inherit (pkgs) lib;
  # The repository as it holds it: no in-tree build of the desktop program (native/target), and no .js stripped
  # beside the core's .ts in a checkout (tools/strip.mts --in-place; gitignored).
  sources = lib.fileset.difference (lib.fileset.unions [
    ../src
    ../scm
    ../server
    ../test
    ../native
    ../index.html
    ../console
    ../tsconfig.json
  ]) (
    lib.fileset.unions [
      (lib.fileset.maybeMissing ../native/target)
      (lib.fileset.maybeMissing ../server/node_modules)
      (lib.fileset.fileFilter (f: f.hasExt "js") ../src)
      (lib.fileset.fileFilter (f: f.hasExt "js") ../native/js)
    ]
  );
  # The core and native/js run as classic scripts, which vm cannot strip: the suites get each .ts with its
  # .js beside it, as edwind's package has them (host-node.cts would otherwise strip them in every process).
  # The tree sits in a directory named edwin, as in the package's share/edwin: the debugger names a source
  # file by its path from there (debug.mts defSource).
  edwin = pkgs.runCommand "edwin-tree" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
    mkdir $out
    cp -r ${
      lib.fileset.toSource {
        root = ../.;
        fileset = sources;
      }
    } $out/edwin && chmod -R u+w $out
    node ${../tools/strip.mts} --in-place $out/edwin/src $out/edwin/native/js
    ln -s ${edwindDeps}/node_modules $out/edwin/server/node_modules
  '';
  # pi-ai for the model layer, as edwind's package links it (nix/edwind-deps.nix).
  edwindDeps = pkgs.callPackage ./edwind-deps.nix { };
  # fast-check for the OT properties and the TypeScript tools: dev dependencies pinned in
  # tools/package-lock.json (R15.1), installed from the lock with no scripts.
  devDeps = pkgs.stdenv.mkDerivation {
    pname = "edwin-dev-deps";
    version = (lib.importJSON ../tools/package.json).version;
    src = lib.fileset.toSource {
      root = ../tools;
      fileset = lib.fileset.unions [
        ../tools/package.json
        ../tools/package-lock.json
      ];
    };
    npmDeps = pkgs.importNpmLock {
      package = lib.importJSON ../tools/package.json;
      packageLock = lib.importJSON ../tools/package-lock.json;
    };
    npmFlags = [ "--ignore-scripts" ];
    nativeBuildInputs = [
      pkgs.nodejs
      pkgs.importNpmLock.npmConfigHook
    ];
    dontBuild = true;
    installPhase = ''
      mkdir -p $out
      cp -r node_modules $out/
    '';
  };
  # A suite run in the stripped tree: `node --test` over FILES, with a writable HOME for the edwind ones.
  suite =
    name: files:
    pkgs.runCommand "edwin-${name}" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
      export HOME=$TMPDIR
      node --test ${lib.concatMapStringsSep " " (f: "${edwin}/edwin/test/${f}") files}
      touch $out
    '';
in
{
  # Edwin's editing core in Node with no browser and no page stand-ins (step E0 of the edwind plan).
  edwin-headless = suite "headless" [
    "headless.test.mts"
    "fuzzy.test.mts"
    "minibuffer-review.test.mts"
    "multiple-cursors.test.mts"
    "palette.test.mts"
    "preview-local.test.mts"
    "start-screen.test.mts"
  ];
  edwin-history = suite "history" [
    "undo-tree.test.mts"
    "history-view.test.mts"
    "journal-history.test.mts"
    "history-compaction-review.test.mts"
    "history-diff-review.test.mts"
    "shared-history-review.test.mts"
  ];
  edwin-side-diff = pkgs.runCommand "edwin-side-diff" {
    nativeBuildInputs = [ pkgs.nodejs pkgs.gitMinimal pkgs.jujutsu ];
  } ''
    export HOME=$TMPDIR
    node --test ${edwin}/edwin/test/side-diff*.test.mts
    touch $out
  '';

  # Native module fixtures and real terminal tests (including fake SSH), without the GUI.
  edwin-native-modules = self.packages.${pkgs.stdenv.hostPlatform.system}.edwin.overrideAttrs {
    cargoBuildNoDefaultFeatures = true;
    cargoCheckNoDefaultFeatures = true;
    cargoTestFlags = [ "--bin" "edwin" "--test" "terminal" ];
    postFixup = "";
  };

  # The real standalone page, in a private headless Chromium with no external requests.
  edwin-standalone = pkgs.runCommand "edwin-standalone" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
    export HOME=$TMPDIR
    export FONTCONFIG_FILE=${pkgs.makeFontsConf { fontDirectories = [ pkgs.dejavu_fonts ]; }}
    export NO_SANDBOX=1 CHROMIUM=${pkgs.chromium}/bin/chromium
    node --test ${edwin}/edwin/test/standalone.test.mts ${edwin}/edwin/test/row-offsets.test.mts \
      ${edwin}/edwin/test/prescient-browser.test.mts ${edwin}/edwin/test/browser-image.test.mts
    touch $out
  '';

  # Edwin's Scheme: the language (R4.3-R4.10, R4.31-R4.34), the editor-level forms (hooks, advice,
  # minor modes, buffer-locals, markers) and the shadow-stack cost bound (R4.34, at most 10%).
  edwin-scheme = suite "scheme" [ "scheme*.test.mts" ];

  # The evaluator budgets (E2 gate): the shadow stack at most 10% (R4.34) and generator mode at most 3x direct
  # (R4.38, measured 1.2x). The bench recurses 1,000 deep in both modes, so it needs more stack than Node's default.
  edwin-bench = pkgs.runCommand "edwin-bench" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
    node --stack-size=6900 ${edwin}/edwin/test/scheme-bench.mts
    touch $out
  '';

  # The worker pool's Node host (E2): jobs on worker_threads, the main-thread fallback, cancellation.
  edwin-pool = suite "pool" [ "pool.test.mts" ];

  # The OT properties (R16.1–R16.4): fast-check over random sessions, plus the undo properties and the
  # wire checks (R7.7, R7.8, R7.14, R6.16, R6.17). OT_RUNS raises the run count; the check uses the default.
  edwin-ot = pkgs.runCommand "edwin-ot" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
    export NODE_PATH=${devDeps}/node_modules
    node --test ${edwin}/edwin/test/ot.test.mts
    touch $out
  '';

  # tsc --strict over the TypeScript: edwind and its suites (tsconfig.json), the core (src) and desktop Edwin's
  # JavaScript (native/js). Node and tools/strip.mts only strip the types; this checks them.
  edwin-typecheck = pkgs.runCommand "edwin-typecheck" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
    cp -r ${
      lib.fileset.toSource {
        root = ../.;
        fileset = sources;
      }
    } src && chmod -R u+w src && cd src
    mkdir tools && ln -s ${devDeps}/node_modules tools/node_modules
    cp ${../tools/agent-live.mts} tools/agent-live.mts
    ln -s ${edwindDeps}/node_modules server/node_modules
    for p in . src native/js; do node tools/node_modules/typescript/bin/tsc -p $p; done
    touch $out
  '';

  # The intrinsics lockdown every thread of edwind runs in place of --frozen-intrinsics (R14.11, R16.16).
  edit-lockdown = suite "lockdown" [ "lockdown.test.mts" ];

  # A real edwind in a temp directory, under bin/edwind's Node flags, over every §7 message and error code,
  # the limits, chunking, resend, replay, the E1 server commands and the socket checks (R14.3, R16.12, R16.16, R16.17).
  edit-conformance = suite "conformance" [ "conformance.test.mts" ];

  # SIGKILL at 1,000 random points under a three-client load, a journal torn at every byte offset, and a
  # full disk during save and journal append (R16.5–R16.7). About thirteen minutes.
  edit-crash = suite "crash" [ "crash.test.mts" ];

  # External writes, the three-way merge, the conflict and deleted marks, CRLF, atomic save (R8.12–R8.15).
  edit-disk = suite "disk" [ "disk.test.mts" ];

  # Shared anchors (R9.12) and the frame's small server commands (E3): the after-marker rule through every writer,
  # relocation after a disk revert, survival across restart and compaction, user-init, capf-candidates, sel.
  edit-anchors = suite "anchors" [ "anchors.test.mts" ];

  # The E2 gates of the edwind spec (§17.1): the image log and its replication (edit-image), the notes index,
  # its grammar and the /api shapes (edit-notes).
  edit-image = suite "image" [
    "image.test.mts"
    "generations.test.mts"
  ];
  edit-notes = suite "notes" [ "notes.test.mts" ];

  # markdown-mode (E3, §10.1, R10.1-R10.5): the parity table's commands, faces, overlays, folding, the keyword
  # table shared with Org, journal-today, and the incremental font-lock budget (a keystroke in 10,000 lines
  # re-fontifies in 2 ms), in the headless runtime.
  edwin-markdown = suite "markdown" [ "markdown.test.mts" ];

  # The display seam (DT0 of desktop Edwin): model frames laid out on a cell grid for a backend that is not a page,
  # and the face and palette tables checked against index.html's, markdown-mode's and Org's stylesheets.
  edwin-display = suite "display" [ "display.test.mts" "inline-images.test.mts" "window-layouts.test.mts" ];

  # The desktop program's JavaScript (DT1): the terminal encoder and decoder (native/js/term.ts), and the
  # core's seams it uses (files on a disk, leaving with an exit status, input events). The program itself is
  # tested in a pseudo-terminal by native/tests (cargo test).
  edwin-native = suite "native" [
    "term.test.mts"
    "native.test.mts"
  ];

  # The frame runtime (E3 H1, §6.3, §7, §9.5): Edwin's core as a protocol client against a real edwind:
  # open and snap, batches and acks, transform against pending edits, undo by group, reconnect and resend,
  # image replication, server commands and ask, anchors, server-only stubs.
  edit-frame = suite "frame" [ "frame.test.mts" ];

  # The console page's frame (console/index.html): booted with the Scheme the page fetches and driven by keys,
  # against a real edwind and a loopback provider: the pi and gptel keys run in edwind.
  edit-console = suite "console" [ "console.test.mts" ];

  # The Lisp machine (E2, §4.6–§4.9): threads, held buffers, ask and answer, interrupt, timers, server
  # commands; the debugger, the inspector, introspection and the primitive registry.
  edit-lisp = suite "lisp" [
    "threads.test.mts"
    "debug.test.mts"
  ];

  # Processes through the hub (R4.43-R4.45), against the fake hub.
  edit-process = suite "process" [ "process.test.mts" ];
  # edwin-front (server/front.mts): the floor, edwin-web from memory, and /edit's line relay and close codes.
  edit-front = suite "front" [ "front.test.mts" ];

  # Source blocks in notes (hypernotes H1: scm/babel.scm, server/babel.mts): the reader and writer, then the
  # engine against a real edwind and the fake hub, for markdown and Org.
  edit-babel = suite "babel" [ "babel.test.mts" ];

  # The Scheme boundary (R16.15, R4.52) and the credential rules (R16.19, in models.test.mts).
  edit-security = suite "security" [
    "security.test.mts"
    "models.test.mts"
  ];

  # Directories (server/fs.mts, src/dired.ts): the fs-* commands and their refusals, dired and find-file's path
  # reading in a served Edwin against a real edwind, and dired on the desktop program's own files (the natives
  # behind them are tested by the package's cargo tests).
  edit-dired = suite "dired" [
    "fs.test.mts"
    "dired.test.mts"
    "dired-local.test.mts"
  ];

  # The note projector (server/projector.mts): the record of each note file as brain is sent it, saved text only,
  # retries, refusals, the ledger across a restart, and where the token may go.
  edit-projector = suite "projector" [ "projector.test.mts" ];

  # Nodes, held notes and tasks from brain (server/brain.mts, src/brain.ts): a served Edwin against a real edwind
  # and a stand-in for brain. The read token is sent and never logged, nor is what was asked; finding, linking
  # and opening a node; the backlinks window; id: and title links; a new note and a daily made on disk through
  # edwind. Held notes are edited with a notes token and a revision check; tests cover creation and stale saves.
  # Tasks use the read and task tokens; the agenda's views and keys; task capture, edit, clashes and refusals.
  edit-brain = suite "brain" [ "brain.test.mts" ];

  # pi agents in chat notes (server/agent.mts, scm/pi.scm): the agent loop, a tool after a yes, a no, the saved
  # session, and a switch of provider mid-session.
  edit-agent = suite "agent" [ "agent.test.mts" ];

  # Hub HTTP/SSE agent sessions, with no real agents or credentials.
  edit-agent-sessions = suite "agent-sessions" [ "agent-off-parity.test.mts" "agent-frame.test.mts" "agent-sessions.test.mts" "agent-transcript.test.mts" "agent-transcript-integration.test.mts" "agent-prompts.test.mts" "agent-capabilities.test.mts" ];

  # programs.edwin (nix/edwin-module.nix) evaluates into a system: the user unit runs `edwin --fg-daemon` from the
  # package, EDITOR is edwin. Evaluation only, so the edwin package itself is not built here.
  edwin-module =
    let
      sys = pkgs.nixos {
        imports = [ self.nixosModules.edwin ];
        system.stateVersion = lib.trivial.release;
        boot.isContainer = true; # no root file system or boot loader to declare
        programs.edwin = {
          enable = true;
          daemon.enable = true;
          defaultEditor = true;
        };
      };
      unit = sys.config.systemd.user.services.edwind;
      edwin = self.packages.${pkgs.stdenv.hostPlatform.system}.edwin;
      show = v: builtins.unsafeDiscardStringContext (builtins.toJSON v);
      got = show {
        exec = unit.serviceConfig.ExecStart;
        notes = unit.environment.EDWIN_NOTES_DIR;
        wanted = unit.wantedBy;
        editor = sys.config.environment.variables.EDITOR;
        system = builtins.seq sys.config.system.build.toplevel.drvPath true;
      };
      want = show {
        exec = "${edwin}/bin/edwin --fg-daemon";
        notes = "%h/notes";
        wanted = [ "default.target" ];
        editor = "edwin";
        system = true;
      };
    in
    assert lib.assertMsg (got == want) "programs.edwin evaluated to ${got}, expected ${want}";
    pkgs.runCommand "edwin-module" { } "touch $out";

  # services.edwind (nix/edwind-module.nix) evaluates into a system, and edwind itself accepts the edit.json it
  # writes: loadConfig refuses unknown fields, so a module that drifts from the server fails here.
  edwind-module =
    let
      sys = pkgs.nixos {
        imports = [ self.nixosModules.edwind ];
        system.stateVersion = lib.trivial.release;
        boot.isContainer = true;
        users.users.alice = {
          isNormalUser = true;
          home = "/home/alice";
        };
        services.edwind = {
          enable = true;
          user = "alice";
          notesDir = "/home/alice/notes";
          hubSocket = "/run/hub/hub.sock";
          models.anthropic.apiKeyFile = "/run/secrets/anthropic";
          brain = {
            url = "http://127.0.0.1:7676";
            readTokenFile = "/run/secrets/brain-read";
            taskTokenFile = "/run/secrets/brain-task";
          };
          credentials.search = {
            file = "/run/secrets/search";
            origin = "https://search.example";
          };
          front = {
            enable = true;
            address = "10.0.0.2";
            publicOrigin = "https://edwin.example";
            trustedProxy = "10.0.0.1";
            proxySecretFile = "/run/secrets/front";
            firewall.interface = "wg0";
          };
        };
      };
      withHub =
        settings:
        sys.extendModules {
          modules = [
            {
              services.edwind.agentHub = {
                url = "https://hub.example";
                tokenFile = "/run/secrets/agent-hub";
              } // settings;
            }
          ];
        };
      hubSys = withHub {
        url = "http://hub.example";
        steer = true;
        allowCleartext = true;
      };
      notesSys = sys.extendModules {
        modules = [
          {
            services.edwind.brain = {
              notesTokenFile = "/run/secrets/brain-notes";
              noteTags = [ "prv" ];
            };
          }
        ];
      };
      notesJson = notesSys.config.environment.etc."edwind/edit.json".source;
      hasToplevel = system: (builtins.tryEval system.config.system.build.toplevel.drvPath).success;
      wrongRefusal =
        expected: settings:
        let
          system = withHub settings;
          failures = map (a: a.message) (lib.filter (a: !a.assertion) system.config.assertions);
        in
        hasToplevel system || failures != [ expected ];
      editJson = sys.config.environment.etc."edwind/edit.json".source;
      hubJson = hubSys.config.environment.etc."edwind/edit.json".source;
      hubService = hubSys.config.systemd.services.edwind.serviceConfig;
      frontUnit = sys.config.systemd.services.edwin-front;
      frontJson = lib.head frontUnit.restartTriggers;
      unit = sys.config.systemd.services.edwind;
      edwind = self.packages.${pkgs.stdenv.hostPlatform.system}.edwind;
      show = v: builtins.unsafeDiscardStringContext (builtins.toJSON v);
      got = show {
        exec = unit.serviceConfig.ExecStart;
        user = unit.serviceConfig.User;
        creds = unit.serviceConfig.LoadCredential;
        preventRestart = unit.serviceConfig.RestartPreventExitStatus or null;
        hubCreds = hubService.LoadCredential;
        hubPreventRestart = hubService.RestartPreventExitStatus;
        notesCreds = notesSys.config.systemd.services.edwind.serviceConfig.LoadCredential;
        readOnly = unit.serviceConfig.ReadOnlyPaths;
        frontCreds = frontUnit.serviceConfig.LoadCredential;
        frontAllow = frontUnit.serviceConfig.IPAddressAllow;
        system = builtins.seq sys.config.system.build.toplevel.drvPath true;
        hubSystem = builtins.seq hubSys.config.system.build.toplevel.drvPath true;
        tokenRefusalMismatches = lib.filter (wrongRefusal
          "services.edwind.agentHub.tokenFile must be a runtime path outside the Nix store."
        ) [
          { tokenFile = ../flake.nix; } # Harmless path inside the flake source in the store.
          { tokenFile = lib.strings.addContextFrom edwind "/run/secrets/agent-hub"; }
        ];
        urlRefusalMismatches = lib.filter (wrongRefusal
          "services.edwind.agentHub.url must be an HTTP or HTTPS URL; plain HTTP outside loopback requires allowCleartext."
        ) [
          { url = ""; }
          { url = "ftp://localhost"; }
          { url = "http://hub.example"; }
          { url = "http://localhost.example"; }
          { url = "http://127.0.0.1.example"; }
          { url = "http://localhost@hub.example"; }
          { url = "http://127.256.0.1"; }
        ];
        rejectedLoopback = lib.filter (host: !hasToplevel (withHub { url = "http://${host}:1234/prefix"; })) [
          "localhost"
          "127.23.45.67"
          "[::1]"
        ];
      };
      want = show {
        exec = "${edwind}/bin/edwind --config /etc/edwind/edit.json";
        user = "alice";
        creds = [
          "anthropic-api-key:/run/secrets/anthropic"
          "brain-read-token:/run/secrets/brain-read"
          "brain-task-token:/run/secrets/brain-task"
          "search:/run/secrets/search"
        ];
        preventRestart = null;
        hubCreds = [
          "anthropic-api-key:/run/secrets/anthropic"
          "brain-read-token:/run/secrets/brain-read"
          "brain-task-token:/run/secrets/brain-task"
          "agent-hub-token:/run/secrets/agent-hub"
          "search:/run/secrets/search"
        ];
        notesCreds = [
          "anthropic-api-key:/run/secrets/anthropic"
          "brain-read-token:/run/secrets/brain-read"
          "brain-task-token:/run/secrets/brain-task"
          "brain-notes-token:/run/secrets/brain-notes"
          "search:/run/secrets/search"
        ];
        hubPreventRestart = 73;
        readOnly = [
          "/home/alice/.ssh"
          "/home/alice/.config/systemd"
          "/home/alice/.local/share/systemd"
        ];
        frontCreds = [ "proxy-secret:/run/secrets/front" ];
        frontAllow = [ "10.0.0.1" ];
        system = true;
        hubSystem = true;
        tokenRefusalMismatches = [ ];
        urlRefusalMismatches = [ ];
        rejectedLoopback = [ ];
      };
    in
    assert lib.assertMsg (got == want) "services.edwind evaluated to ${got}, expected ${want}";
    pkgs.runCommand "edwind-module" { } ''
      export HOME=$TMPDIR
      # Digest of this fixture's edit.json before the agentHub option.
      echo "3a7e67eb4fe98287ffe6ba186535471917fdb7364b8707b21d9ff40c102b54da  ${editJson}" | sha256sum -c -
      ${edwind}/bin/edwind --config ${editJson} --write-roots > roots
      grep -qx /home/alice/notes roots
      grep -qx /run/edwind roots
      # Only the credential path, never the source file or its contents, belongs in edit.json.
      ${pkgs.jq}/bin/jq -e --slurpfile base ${editJson} '. == ($base[0] + {agentHub: {
        url: "http://hub.example", tokenFile: "/run/credentials/edwind.service/agent-hub-token",
        steer: true, allowCleartext: true
      }})' ${hubJson} > /dev/null
      ${edwind}/bin/edwind --config ${hubJson} --write-roots > /dev/null
      ${pkgs.jq}/bin/jq -e --slurpfile base ${editJson} '. == ($base[0] * {brain: {
        notesCredential: "brain-notes-token", noteTags: ["prv"]
      }})' ${notesJson} > /dev/null
      ${edwind}/bin/edwind --config ${notesJson} --write-roots > /dev/null
      # edwin-front accepts the front.json the module writes, with the credential where systemd would put it.
      printf '%048d' 0 > secret
      sed "s|/run/credentials/edwin-front.service/proxy-secret|$PWD/secret|" ${frontJson} > front.json
      ${pkgs.nodejs}/bin/node --no-warnings=ExperimentalWarning --input-type=module -e "
        const { loadConfig } = await import('${edwind}/share/edwin/server/front.mts');
        const c = loadConfig('front.json');
        if (c.listen.port !== 8091 || c.editSocket !== '/run/edwind/edit.sock') throw new Error(JSON.stringify(c));
      "
      touch $out
    '';
}
