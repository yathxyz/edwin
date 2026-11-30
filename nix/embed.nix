{
  lib,
  nodejs,
  runCommand,
  stdenv,
}:
let
  source = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      (lib.fileset.fileFilter (f: f.hasExt "ts" && !lib.hasSuffix ".d.ts" f.name) ../src)
      (lib.fileset.fileFilter (f: f.hasExt "scm") ../scm)
      ../tools/export-shared-html.mts
      ../tools/strip.mts
    ];
  };
in
runCommand "edwin-embed" {
  nativeBuildInputs = [ nodejs ];
  meta = {
    description = "Self-contained Edwin browser embed and shared HTML exporter";
    mainProgram = "export-shared-html";
  };
} ''
  mkdir -p "$out/bin" "$out/share/edwin"
  node --no-warnings=ExperimentalWarning ${source}/tools/export-shared-html.mts --bundle "$out/share/edwin/edwin-embed.js"

  install -Dm444 -t "$out/libexec/edwin" ${source}/tools/{export-shared-html,strip}.mts
  node ${source}/tools/strip.mts "$out/libexec/edwin" ${source}/src/{shared-html,strudel}.ts
  cat > "$out/bin/export-shared-html" <<EOF
  #!${stdenv.shell}
  exec ${nodejs}/bin/node "$out/libexec/edwin/export-shared-html.mts" "\$@"
  EOF
  chmod 555 "$out/bin/export-shared-html"
''
