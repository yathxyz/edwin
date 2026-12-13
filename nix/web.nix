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
  # An absolute URL directory path, never a URL reference or a dot-segment alias.
  lower = lib.toLower consoleMount;
  parts = lib.splitString "/" (builtins.replaceStrings [ "%2e" ] [ "." ] lower);
  validMount = builtins.match "/(([a-zA-Z0-9._~!$&'()*+,;=:@-]|%[[:xdigit:]]{2})+/)*" consoleMount != null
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
assert lib.assertMsg validMount "edwin-web: consoleMount must be an absolute URL path ending in / with no dot segments or escaped separators";
runCommand "edwin-web" { nativeBuildInputs = [ nodejs ]; } ''
  install -Dm444 ${../console/manifest.json} $out/manifest.json
  substitute ${../console/index.html} $out/index.html \
    --replace-fail 'data-edwin-mount="/"' ${lib.escapeShellArg ''data-edwin-mount="${lib.escapeXML consoleMount}"''}
  node ${../tools/strip.mts} $out/src ${src}/*.ts
  install -Dm444 -t $out/scm ${scm}/*.scm
  install -Dm444 ${../modules/notmuch/1.0.0/notmuch.scm} $out/modules/notmuch/1.0.0/notmuch.scm
  install -m444 ${../modules/notmuch/1.0.0/LICENSE} $out/modules/notmuch/1.0.0/LICENSE
''
