# edwin, Edwin on the desktop (native/, DT1 and DT2): the terminal program (`edwin`, `edwin -nw`), the
# window (`edwin -g`), the user's own daemon (`edwin --daemon`, which runs edwind through edwin-daemon), and its
# client (`edwinclient`, a link to edwin, which is the client by that name), as Emacs ships emacs,
# emacs --daemon and emacsclient. edwin never attaches to an edwind; edwinclient always does.
{
  lib,
  bash,
  rustPlatform,
  fetchurl,
  writeShellScript,
  nodejs,
  python3,
  makeFontsConf,
  dejavu_fonts,
  edwind,
  coreutils,
  util-linux,
  # What the window loads at run time (winit and wgpu open them with dlopen).
  libxkbcommon,
  wayland,
  vulkan-loader,
  libGL,
  libx11,
  libxcursor,
  libxrandr,
  libxi,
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
  # EDWIN_NOTES_DIR (~/notes): state in ~/.local/state/edwin/edwind, the user's Scheme in ~/.config/edwin.
  # In the background unless --fg (what a systemd user service runs).
  daemon = writeShellScript "edwin-daemon" ''
    set -eu
    PATH=${
      lib.makeBinPath [
        coreutils
        util-linux
      ]
    }:$PATH
    fg=; [ "''${1:-}" = --fg ] && { fg=1; shift; }
    cfg=''${EDWIND_CONFIG:-}
    if [ -z "$cfg" ]; then
      run=''${XDG_RUNTIME_DIR:?edwin --daemon needs XDG_RUNTIME_DIR (or EDWIND_CONFIG)}/edwin
      home=''${HOME:?}
      notes=''${EDWIN_NOTES_DIR:-$home/notes}
      state=''${XDG_STATE_HOME:-$home/.local/state}/edwin
      mkdir -p -m 700 "$run" "$state/edwind"
      mkdir -p "$notes"
      if [ -S "$run/edit.sock" ] && ${nodejs}/bin/node -e 'require("net").connect(process.argv[1]).on("connect", () => process.exit(0)).on("error", () => process.exit(1))' "$run/edit.sock"; then
        echo "edwin: an edwind already runs on $run/edit.sock" >&2; exit 1
      fi
      cfg=$run/edwind.json
      ${nodejs}/bin/node -e 'const [f, sock, notes, state, conf] = process.argv.slice(1);
        require("fs").writeFileSync(f, JSON.stringify({ socket: sock, notesDir: notes, stateDir: state, configDir: conf,
          refusePaths: ["~/.ssh", "~/.config/systemd", "~/.local/share/systemd"] }), { mode: 0o600 });' \
        "$cfg" "$run/edit.sock" "$(realpath "$notes")" "$state/edwind" "''${XDG_CONFIG_HOME:-$home/.config}/edwin"
    fi
    if [ -n "$fg" ]; then exec ${edwind}/bin/edwind --config "$cfg"; fi
    log=''${XDG_STATE_HOME:-''${HOME:?}/.local/state}/edwin/edwind.log
    mkdir -p "''${log%/*}"
    setsid -f ${edwind}/bin/edwind --config "$cfg" </dev/null >>"$log" 2>&1
    echo "edwin: edwind started (log: $log)" >&2
  '';
in
rustPlatform.buildRustPackage {
  pname = "edwin";
  version = "0.1.7";

  src = lib.fileset.toSource {
    root = ../.;
    # An in-tree build leaves its target/ beside the sources.
    fileset = lib.fileset.difference (lib.fileset.unions [
      ../src
      ../scm
      ../server
      ../test
      ../native
      ../modules
    ]) (lib.fileset.unions [ (lib.fileset.maybeMissing ../native/target) (lib.fileset.maybeMissing ../server/node_modules) ]);
  };
  buildAndTestSubdir = "native";
  cargoRoot = "native";
  cargoLock.lockFile = ../native/Cargo.lock;

  env.RUSTY_V8_ARCHIVE = rustyV8;
  # build.rs embeds the ICU data the v8 crate carries; here the crate is in the vendored sources.
  # sources.rs embeds the core and native/js as JavaScript: each .ts stripped to the .js beside it.
  nativeBuildInputs = [ nodejs ];
  preBuild = ''
    node ${../tools/strip.mts} --in-place src native/js
    export EDWIN_ICU_DATA=$(find -L "$NIX_BUILD_TOP/cargo-vendor-dir" -path '*/v8-130.0.1/third_party/icu/flutter_desktop/icudtl.dat' | head -n1)
    test -f "$EDWIN_ICU_DATA"
  '';

  # The pseudo-terminal suite (edwinclient's tests run node on test/) and the window's unit tests,
  # which skip without a GPU adapter; tests/gui.rs skips without Xvfb and xdotool.
  nativeCheckInputs = [ nodejs bash python3 ];
  # The window's renders need a font (and a GPU adapter, which the sandbox lacks, so they skip after it).
  preCheck = ''
    export HOME=$TMPDIR FONTCONFIG_FILE=${makeFontsConf { fontDirectories = [ dejavu_fonts ]; }}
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
  '';

  postInstall = ''
    ln -s edwin $out/bin/edwinclient
    ln -s ${daemon} $out/bin/edwin-daemon
    ln -s ${edwind}/bin/edwind $out/bin/edwind
    install -Dm644 native/include/edwin-module.h "$out/include/edwin-module.h"
  '';
  # After the fixup's RPATH shrinking, which would drop libraries no DT_NEEDED names.
  postFixup = ''
    patchelf --add-rpath ${lib.makeLibraryPath windowLibs} $out/bin/edwin
  '';
  # The installed link is edwinclient by its name: its own version, and with no edwind one line and status 1.
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    $out/bin/edwin --version | grep -q '^edwin '
    $out/bin/edwinclient --version | grep -q '^edwinclient '
    status=0
    env -u EDWIN_SOCKET -u XDG_RUNTIME_DIR $out/bin/edwinclient a.txt 2>"$TMPDIR/err" || status=$?
    test "$status" = 1
    grep -q '^edwinclient: no edwind to attach to' "$TMPDIR/err"
    runHook postInstallCheck
  '';

  meta = {
    description = "Edwin on the desktop: a terminal editor and $EDITOR, a window, and a daemon whose frames edwinclient opens";
    mainProgram = "edwin";
    platforms = [ "x86_64-linux" ];
  };
}
