# edwin, Edwin on the desktop (native/, DT1 and DT2): the terminal program (`edwin`, `edwin -nw`), the
# window (`edwin -g`), the user's own daemon (`edwin --daemon`, which runs edwind through edwin-daemon), and its
# client (`edwinclient`, a link to edwin, which is the client by that name), as Emacs ships emacs,
# emacs --daemon and emacsclient. edwin never attaches to an edwind; edwinclient always does, and so does
# `edwin --web` (edwin-web-local), attached Edwin in this user's browser on loopback.
{
  lib,
  bash,
  rustPlatform,
  fetchurl,
  writeShellScript,
  nodejs,
  python3,
  openssl, # the certificate of the provider in the account test
  perl,
  tzdata,
  git,
  jujutsu,
  curl,
  cacert,
  makeFontsConf,
  dejavu_fonts,
  edwind,
  # The frame runtime (nix/web.nix) that edwin --web serves.
  edwin-web,
  # The tree-sitter grammars and query files (nix/grammars.nix), linked as share/edwin/grammars.
  grammars,
  coreutils,
  util-linux,
  # Window tests: a virtual X display, input, window properties, clipboard selections, and software Vulkan.
  xvfb,
  xclip,
  xdotool,
  xprop,
  mesa,
  # What the window loads at run time (winit and wgpu open them with dlopen).
  libxkbcommon,
  wayland,
  vulkan-loader,
  libGL,
  libx11,
  libxcursor,
  libxrandr,
  libxi,
  withGui ? true,
}:
let
  # The prebuilt V8 the v8 crate links (its build script would download it): a fixed-output fetch, so the
  # build itself stays offline. The version follows Cargo.toml's `v8 = "=130.0.1"`.
  rustyV8 = fetchurl {
    url = "https://github.com/denoland/rusty_v8/releases/download/v130.0.1/librusty_v8_release_x86_64-unknown-linux-gnu.a.gz";
    sha256 = "1f9pzbpc2bg1a0i0sknz43wypk761wx7p3mn4byvhcvph5l6m9rh";
  };
  windowLibs = [
    libxkbcommon
    wayland
    vulkan-loader
    libGL
    libx11
    libxcursor
    libxrandr
    libxi
  ];
  # edwin --daemon: edwind for this user on $XDG_RUNTIME_DIR/edwin/edit.sock, where edwinclient looks after
  # $EDWIN_SOCKET. The config is EDWIND_CONFIG when set, else one made at each start from
  # EDWIN_NOTES_DIR (~/notes): state in ~/.local/state/edwin/edwind, the user's Scheme in ~/.config/edwin, and
  # the fields of EDWIND_CONFIG_EXTRA (programs.edwin.daemon.settings) merged in; EDWIND_CONFIG with it is refused.
  # In the background unless --fg (what a systemd user service runs); a background start returns once the socket
  # answers, and --wait starts nothing and returns once it answers (failing at once when the process MAINPID
  # names, the user service's edwind, has exited). Without EDWIND_CONFIG a start holds
  # ~/.local/state/edwin/edwind.lock from its check until the edwind it started answers (edwind itself never
  # holds it), so of two starts one runs edwind and the other, which waited on the lock, exits with status 3; a
  # start that finds an edwind answering at once exits with status 1. The command line is checked before anything
  # else: --help prints the usage; an unknown option, both modes, or a FILE (edwin --daemon FILE: edwin hands it
  # every argument after --daemon) is refused with status 2 before any directory, lock or edwind. The edwin-daemon
  # check tests it.
  daemon = writeShellScript "edwin-daemon" ''
    set -eu
    PATH=${
      lib.makeBinPath [
        coreutils
        util-linux
      ]
    }:$PATH
    usage() {
      cat <<'EOF'
    Usage: edwin-daemon [--fg | --wait]      (edwin --daemon; edwin --fg-daemon is edwin-daemon --fg)
    Start your own edwind, Edwin's text daemon, on $XDG_RUNTIME_DIR/edwin/edit.sock, for edwinclient to attach to.

      (none)      start it in the background and return once its socket answers (at most 30 s)
      --fg        run it in the foreground (what the user service runs)
      --wait      start nothing; return once the socket answers, or fail after 30 s, or at once when the
                  process MAINPID names (systemd sets it for the service's ExecStartPost) has exited
      -h, --help  show this text

    Statuses: 0 it answers; 1 it did not start, or an edwind already runs; 2 a usage error; 3 another start
    started it meanwhile. It opens no files: once it runs, edit them with edwinclient FILE.
    EDWIND_CONFIG names edwind's config (its socket among it); without it the config is made at each start, with
    the notes in EDWIN_NOTES_DIR (~/notes), the state in ~/.local/state/edwin and the Scheme in ~/.config/edwin,
    and the fields of the JSON object in EDWIND_CONFIG_EXTRA merged in (its refusePaths added to the made ones).
    EOF
    }
    # The whole command line is read before anything else is looked at or made.
    mode=bg
    for a in "$@"; do
      case $a in
        -h | --help) usage; exit 0 ;;
        --fg | --wait)
          if [ "$mode" != bg ]; then echo "edwin: give one of --fg and --wait" >&2; usage >&2; exit 2; fi
          mode=''${a#--} ;;
        -?*) echo "edwin: unknown option $a" >&2; usage >&2; exit 2 ;;
        *) echo "edwin: the daemon opens no files ($a); once it runs, edit them with edwinclient FILE" >&2; exit 2 ;;
      esac
    done
    # How long a start and --wait wait for edwind to answer, and a start for another start's lock.
    wait_s=30 lock_s=40
    # answers SECONDS [PID]: whether something accepts on $sock within SECONDS (0: asked once); status 2 when
    # process PID is gone before then.
    answers() {
      ${nodejs}/bin/node -e 'const [sock, s, pid] = process.argv.slice(1), end = Date.now() + 1000 * s;
        const gone = () => {
          try { process.kill(Number(pid), 0); return false; } catch (e) { return e.code === "ESRCH"; }
        };
        const go = () => require("net").connect(sock).on("connect", () => process.exit(0)).on("error", () =>
          pid && gone() ? process.exit(2) : Date.now() < end ? setTimeout(go, 20) : process.exit(1));
        go();' "$sock" "$@"
    }
    cfg=''${EDWIND_CONFIG:-}
    if [ -n "$cfg" ] && [ -n "''${EDWIND_CONFIG_EXTRA:-}" ]; then
      echo "edwin: EDWIND_CONFIG_EXTRA is merged into the config made at a start; with EDWIND_CONFIG, put its fields there" >&2; exit 1
    fi
    if [ -z "$cfg" ]; then
      run=''${XDG_RUNTIME_DIR:?edwin --daemon needs XDG_RUNTIME_DIR (or EDWIND_CONFIG)}/edwin
      sock=$run/edit.sock
    elif [ "$mode" != fg ]; then
      # The socket edwind listens on, as edwind reads the config.
      # Load the config without starting the launcher or a server worker.
      sock=$(${nodejs}/bin/node --no-warnings=ExperimentalWarning --input-type=module -e '
        const { loadConfig } = await import("${edwind}/share/edwin/server/main.mts");
        try { process.stdout.write(loadConfig(process.argv[1]).socket); } catch (e) { console.error(`edwin: ''${e.message}`); process.exit(1); }' \
        "$cfg")
    fi
    if [ "$mode" = wait ]; then
      # As the user service's ExecStartPost, MAINPID (set by systemd) is the service's edwind: once it has exited
      # nothing will answer, and the start fails at once rather than after wait_s.
      pid=''${MAINPID:-}
      case $pid in
        "") ;;
        0* | *[!0-9]*) echo "edwin: MAINPID is not a process id: $pid" >&2; exit 2 ;;
      esac
      st=0; answers "$wait_s" $pid || st=$?
      case $st in
        0) exit 0 ;;
        2) echo "edwin: the service's edwind (pid $pid) exited before it answered on $sock" >&2; exit 1 ;;
      esac
      echo "edwin: no edwind answered on $sock within $wait_s s" >&2; exit 1
    fi
    locked=
    if [ -z "$cfg" ]; then
      home=''${HOME:?}
      notes=''${EDWIN_NOTES_DIR:-$home/notes}
      state=''${XDG_STATE_HOME:-$home/.local/state}/edwin
      mkdir -p -m 700 "$run" "$state/edwind"
      mkdir -p "$notes"
      exec 9>>"$state/edwind.lock"
      raced=
      if ! flock -n 9; then
        raced=1
        flock -w "$lock_s" 9 || { echo "edwin: another start held $state/edwind.lock for $lock_s s" >&2; exit 1; }
      fi
      locked=1
      if [ -S "$sock" ] && answers 0; then
        if [ -n "$raced" ]; then echo "edwin: another start started the edwind on $sock" >&2; exit 3; fi
        echo "edwin: an edwind already runs on $sock" >&2; exit 1
      fi
      cfg=$run/edwind.json
      # EDWIND_CONFIG_EXTRA (programs.edwin.daemon.settings) names a JSON object of more fields: its refusePaths
      # are added to these, the four fields made here are not its to set, and any other field is taken as it is.
      ${nodejs}/bin/node -e 'const fs = require("fs"), [f, sock, notes, state, conf, extra] = process.argv.slice(1);
        const fail = m => { console.error(`edwin: EDWIND_CONFIG_EXTRA (''${extra}): ''${m}`); process.exit(1); };
        let x = {};
        if (extra) {
          try { x = JSON.parse(fs.readFileSync(extra, "utf8")); } catch (e) { fail(e.message); }
          if (!x || typeof x !== "object" || Array.isArray(x)) fail("not a JSON object");
          for (const k of ["socket", "notesDir", "stateDir", "configDir"]) if (k in x) fail(`''${k} is made by edwin-daemon`);
          if ("refusePaths" in x && !Array.isArray(x.refusePaths)) fail("refusePaths must be a list of paths");
        }
        fs.writeFileSync(f, JSON.stringify({ ...x, socket: sock, notesDir: notes, stateDir: state, configDir: conf,
          refusePaths: ["~/.ssh", "~/.config/systemd", "~/.local/share/systemd", ...(x.refusePaths || [])] }), { mode: 0o600 });' \
        "$cfg" "$sock" "$(realpath "$notes")" "$state/edwind" "''${XDG_CONFIG_HOME:-$home/.config}/edwin" "''${EDWIND_CONFIG_EXTRA:-}"
    fi
    # edwind never gets the lock's descriptor (9>&-), so an edwind that dies leaves no lock held.
    if [ "$mode" = fg ]; then
      # A detached helper keeps the lock until this edwind answers, as a background start keeps it.
      if [ -n "$locked" ]; then (answers "$wait_s" </dev/null >/dev/null 2>&1 &); fi
      exec ${edwind}/bin/edwind --config "$cfg" 9>&-
    fi
    log=''${XDG_STATE_HOME:-''${HOME:?}/.local/state}/edwin/edwind.log
    mkdir -p "''${log%/*}"
    setsid -f ${edwind}/bin/edwind --config "$cfg" </dev/null >>"$log" 2>&1 9>&-
    if ! answers "$wait_s"; then
      echo "edwin: the edwind started did not answer on $sock within $wait_s s (log: $log)" >&2; exit 1
    fi
    echo "edwin: edwind started (log: $log)" >&2
  '';
  # edwin --web: attached Edwin in this user's browser. The user's edwind (started as edwin --daemon starts it,
  # unless one answers), and edwin-front's local mode (server/front.mts, docs/design/front-local.md) in the
  # foreground, which listens on loopback only and prints a link that works once. Ctrl-C stops the front; the
  # edwind stays, as edwin --daemon's does.
  webLocal = writeShellScript "edwin-web-local" ''
    set -eu
    usage() {
      cat <<'EOF'
    Usage: edwin --web [--listen 127.0.0.1:PORT | --listen [::1]:PORT]      (edwin-web-local)
    Open attached Edwin in your browser: start your own edwind unless one answers on
    $XDG_RUNTIME_DIR/edwin/edit.sock (or the socket EDWIND_CONFIG names), serve Edwin on this machine's loopback
    only, and print a link that signs this browser in once. Ctrl-C stops serving; edwind keeps running.

      --listen ADDRESS:PORT  127.0.0.1 or [::1], and a port (default 127.0.0.1 and a free port)
      -h, --help             show this text
    EOF
    }
    for a in "$@"; do
      case $a in -h | --help) usage; exit 0 ;; esac
    done
    # The socket edwin-daemon starts edwind on, found as it finds it.
    if [ -n "''${EDWIND_CONFIG:-}" ]; then
      sock=$(${nodejs}/bin/node --no-warnings=ExperimentalWarning --input-type=module -e '
        const { loadConfig } = await import("${edwind}/share/edwin/server/main.mts");
        try { process.stdout.write(loadConfig(process.argv[1]).socket); } catch (e) { console.error(`edwin: ''${e.message}`); process.exit(1); }' \
        "$EDWIND_CONFIG")
    else
      sock=''${XDG_RUNTIME_DIR:?edwin --web needs XDG_RUNTIME_DIR (or EDWIND_CONFIG) for the edwind socket}/edwin/edit.sock
    fi
    # Nothing is asked of a listener at $sock unless it and its directory are this user's and no one else can
    # write them (edwin-front checks again before every relay).
    for f in "''${sock%/*}" "$sock"; do
      if [ -e "$f" ] || [ -L "$f" ]; then
        s=$(${coreutils}/bin/stat -c '%u %a' "$f")
        mode=''${s#* }
        if [ "''${s%% *}" != "$(${coreutils}/bin/id -u)" ] || [ $(( 0$mode & 022 )) != 0 ] || [ -L "$f" ]; then
          echo "edwin: $f must be yours, not a link, and writable by no one else; not using it" >&2; exit 1
        fi
      fi
    done
    answers() {
      ${nodejs}/bin/node -e 'require("net").connect(process.argv[1]).on("connect", () => process.exit(0)).on("error", () => process.exit(1))' "$sock"
    }
    # Of two starts, the second exits 1 or 3 and --wait sees the first's edwind answer.
    answers || ${daemon} || ${daemon} --wait
    exec ${edwind}/bin/edwin-front --local --web-root ${edwin-web} --edit-socket "$sock" "$@"
  '';
in
rustPlatform.buildRustPackage {
  pname = "edwin";
  version = (builtins.fromTOML (builtins.readFile ../native/Cargo.toml)).package.version;

  src = lib.fileset.toSource {
    root = ../.;
    # Leave in-tree build products and runtime dependencies out of the source.
    fileset = lib.fileset.difference (lib.fileset.unions [
      ../src
      ../scm
      ../server
      ../test
      ../native
      ../modules/index.json
      ../modules/example
      ../docs/changes.md
      ../docs/ai-chat.md
    ]) (
      lib.fileset.unions [
        (lib.fileset.maybeMissing ../native/target)
        (lib.fileset.maybeMissing ../native/js/ai-modules.rs)
        (lib.fileset.maybeMissing ../server/node_modules)
        (lib.fileset.fileFilter (f: f.hasExt "js") ../src)
        (lib.fileset.fileFilter (f: f.hasExt "js") ../native/js)
      ]
    );
  };
  # The terminal and window tests have limits in seconds (nix/checks.nix).
  requiredSystemFeatures = [ "benchmark" ];
  buildAndTestSubdir = "native";
  cargoRoot = "native";
  cargoLock.lockFile = ../native/Cargo.lock;
  buildNoDefaultFeatures = !withGui;
  cargoTestFlags = lib.optionals (!withGui) [
    "--bin"
    "edwin"
    "--test"
    "terminal"
  ];

  env.RUSTY_V8_ARCHIVE = rustyV8;
  env.EDWIN_CA_BUNDLE = "${cacert}/etc/ssl/certs/ca-bundle.crt";
  env.EDWIN_GIT_BINARY = "${git}/bin/git";
  env.EDWIN_JJ_BINARY = "${jujutsu}/bin/jj";
  # build.rs embeds the ICU data the v8 crate carries; here the crate is in the vendored sources.
  # sources.rs embeds the stripped classic scripts and the standalone AI ES modules.
  nativeBuildInputs = [ nodejs ];
  preBuild = ''
    # The Rust bridge declares a narrow C ABI; it needs the library, not curl's headers or binaries.
    export NIX_LDFLAGS="$NIX_LDFLAGS -L${lib.getLib curl}/lib -rpath ${lib.getLib curl}/lib"
    substituteInPlace native/js/pi-provider.mts \
      --replace-fail '@node@' '${nodejs}/bin/node' \
      --replace-fail '@worker@' '${edwind}/share/edwin/server/pi-worker.mts'
    node --input-type=module <<'JS'
    import fs from 'node:fs';
    import { piCatalog } from '${edwind}/share/edwin/server/pi-catalog.mts';
    const file = 'native/js/pi-provider.mts';
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('{} /* @catalog@ */', () => JSON.stringify(piCatalog)));
    JS
    node ${../tools/strip.mts} --in-place src native/js
    export EDWIN_ICU_DATA=$(find -L "$NIX_BUILD_TOP/cargo-vendor-dir" -path '*/v8-130.0.1/third_party/icu/flutter_desktop/icudtl.dat' | head -n1)
    test -f "$EDWIN_ICU_DATA"
  '';

  # Both variants run the native unit tests and pseudo-terminal suite (Node for edwinclient, Python
  # and git for the fake SSH and remote helper tests). The default package also runs the offscreen renders
  # and the window tests under Xvfb; EDWIN_TEST_REQUIRE_GUI makes those fail rather than skip.
  nativeCheckInputs = [
    nodejs
    bash
    python3
    openssl
    git
  ] ++ lib.optionals withGui [
    xvfb
    xclip
    xdotool
    xprop
  ];
  preCheck = ''
    # Native frame tests also start edwind directly from the source tree.
    ln -s ${edwind}/share/edwin/server/node_modules server/node_modules
    export HOME=$TMPDIR
    export TZDIR=${tzdata}/share/zoneinfo
    export EDWIN_TEST_PERL=${lib.getExe perl}
    # The tree-sitter tests (native/src/syntax.rs) load the grammar bundle; the binary under test has no share/.
    export EDWIN_TEST_GRAMMARS=${grammars}
    export EDWIN_TEST_MODULE_DIR="$TMPDIR/edwin-test-modules"
    mkdir -p "$EDWIN_TEST_MODULE_DIR"
    cc -std=c11 -shared -fPIC -fvisibility=hidden -Inative/include \
      native/examples/modules/example-c.c -o "$EDWIN_TEST_MODULE_DIR/example-c.so"
    ln -s example-c.so "$EDWIN_TEST_MODULE_DIR/example-c-link.so"
    rustc --edition=2021 --crate-name example_rust --crate-type cdylib -C panic=unwind \
      native/examples/modules/example-rust.rs -o "$EDWIN_TEST_MODULE_DIR/example-rust.so"
    cc -std=c11 -shared -fPIC -fvisibility=hidden -Inative/include -DEDWIN_TEST_WRONG_ABI \
      native/tests/module-rejected.c -o "$EDWIN_TEST_MODULE_DIR/wrong-abi.so"
    cc -std=c11 -shared -fPIC -fvisibility=hidden -Inative/include \
      native/tests/module-rejected.c -o "$EDWIN_TEST_MODULE_DIR/failed-init.so"
    cp "$EDWIN_TEST_MODULE_DIR/failed-init.so" "$EDWIN_TEST_MODULE_DIR/failed-throw.so"
    cc -std=c11 -shared -fPIC -fvisibility=hidden -Inative/include -DEDWIN_TEST_FAILED_STATUS \
      native/tests/module-rejected.c -o "$EDWIN_TEST_MODULE_DIR/failed-status.so"
  '' + lib.optionalString withGui ''
    # Lavapipe supplies Vulkan. target/'s binary has no RPATH to the window's libraries (postFixup adds it).
    export FONTCONFIG_FILE=${makeFontsConf { fontDirectories = [ dejavu_fonts ]; }}
    export VK_DRIVER_FILES=${mesa}/share/vulkan/icd.d/lvp_icd.x86_64.json
    export LD_LIBRARY_PATH=${lib.makeLibraryPath windowLibs}''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}
    export EDWIN_TEST_REQUIRE_GUI=1
  '';

  postInstall = ''
    ln -s edwin $out/bin/edwinclient
    ln -s ${daemon} $out/bin/edwin-daemon
    ln -s ${webLocal} $out/bin/edwin-web-local
    ln -s ${edwind}/bin/edwind $out/bin/edwind
    mkdir -p $out/share/edwin
    ln -s ${grammars} $out/share/edwin/grammars
    ln -s ${edwind}/share/edwin/modules $out/share/edwin/modules
    install -Dm644 native/include/edwin-module.h "$out/include/edwin-module.h"
  '';
  # After the fixup's RPATH shrinking, which would drop libraries no DT_NEEDED names.
  postFixup = lib.optionalString withGui ''
    patchelf --add-rpath ${lib.makeLibraryPath windowLibs} $out/bin/edwin
  '';
  # The installed link is edwinclient by its name: its own version, and with no edwind one line and status 1.
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    $out/bin/edwin --version | grep -q '^edwin '
    $out/bin/edwinclient --version | grep -q '^edwinclient '
    $out/bin/edwin-web-local --help | grep -q '^Usage: edwin --web'
    status=0
    env -u EDWIN_SOCKET -u XDG_RUNTIME_DIR $out/bin/edwinclient a.txt 2>"$TMPDIR/err" || status=$?
    test "$status" = 1
    grep -q '^edwinclient: no edwind to attach to' "$TMPDIR/err"
    test -f $out/share/edwin/grammars/grammars.json
    test -s $out/share/edwin/modules/notmuch/1.0.0/notmuch.scm
    test -s $out/share/edwin/modules/notmuch/1.0.0/LICENSE
    test -f $out/include/edwin-module.h
    runHook postInstallCheck
  '';

  # The edwin-daemon-models and edwin-web-local checks run these scripts without building the program.
  passthru = { inherit daemon webLocal; };

  meta = {
    description = "Edwin on the desktop: a terminal editor and $EDITOR, a window, and a daemon whose frames edwinclient opens";
    mainProgram = "edwin";
    platforms = [ "x86_64-linux" ];
  };
}
