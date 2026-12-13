# The frame runtime a web page serves (edwind spec R9.19): the console page as index.html, manifest.json (what a
# page loads, in order: the scripts, then the Scheme sources; `api` 1), the core's .ts stripped to
# src/*.js (tools/strip.mts), and the Scheme sources under scm/, which the runtime fetches as text/plain. A page
# that hosts frames serves this tree under one prefix.
{
  lib,
  runCommand,
  nodejs,
  consoleMount ? "/",
}:
let
  # A fixed socket directory, or the literal page directory below a proxy-selected mount.
  relative = builtins.isAttrs consoleMount;
  path = if relative then consoleMount.pageDir else consoleMount;
  lower = lib.toLower path;
  parts = lib.splitString "/" (builtins.replaceStrings [ "%2e" ] [ "." ] lower);
  validMount = if relative then builtins.attrNames consoleMount == [ "pageDir" ]
    && builtins.isString path && builtins.match "([a-zA-Z0-9._~-]+/)+" path != null
    && !builtins.elem "." parts && !builtins.elem ".." parts
    else builtins.match "/(([a-zA-Z0-9._~!$&'()*+,;=:@-]|%[[:xdigit:]]{2})+/)*" path != null
    && !builtins.elem "." parts && !builtins.elem ".." parts
    && !lib.hasInfix "%2f" lower && !lib.hasInfix "%5c" lower;
  src = lib.fileset.toSource {
    root = ../src;
    fileset = lib.fileset.fileFilter (f: f.hasExt "ts" && !lib.hasSuffix ".d.ts" f.name) ../src;
  };
  scm = lib.fileset.toSource {
    root = ../scm;
    fileset = lib.fileset.fileFilter (f: f.hasExt "scm") ../scm;
  };
in
assert lib.assertMsg validMount "edwin-web: consoleMount must be an absolute directory path or { pageDir = \"edwin/\"; } with literal directory names below the mount";
runCommand "edwin-web" { nativeBuildInputs = [ nodejs ]; } ''
  ${lib.optionalString (!relative && lib.hasInfix "%" path) ''
    # Literal segment syntax was checked above. For escapes, apply the browser's
    # UTF-8/NFC round trip before publishing a package with this storage owner.
    node - ${lib.escapeShellArg path} <<'JS'
    const path = process.argv[2];
    try {
      const decoded = decodeURIComponent(path);
      if (!/[%\\?#\x00-\x1f\x7f-\x9f]/.test(decoded) && encodeURI(decoded.normalize('NFC')) === path) process.exit(0);
    } catch { /* invalid UTF-8 */ }
    throw new Error('Noncanonical consoleMount: ' + path);
    JS
  ''}
  install -Dm444 ${../console/manifest.json} $out/manifest.json
  substitute ${../console/index.html} $out/index.html \
    --replace-fail 'data-edwin-mount="/"' ${lib.escapeShellArg ''data-edwin-mount="${lib.escapeXML path}"''}
  node ${../tools/strip.mts} $out/src ${src}/*.ts
  install -Dm444 -t $out/scm ${scm}/*.scm
  install -Dm444 ${../modules/notmuch/1.0.0/notmuch.scm} $out/modules/notmuch/1.0.0/notmuch.scm
  install -m444 ${../modules/notmuch/1.0.0/LICENSE} $out/modules/notmuch/1.0.0/LICENSE
''
