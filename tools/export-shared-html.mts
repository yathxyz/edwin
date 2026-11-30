import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { parseArgs } from 'node:util';
import { runInNewContext } from 'node:vm';
import { strip } from './strip.mts';

type Mode = 'markdown' | 'text' | 'scheme';
type Strudel = { library?: string };
interface SharedHtml {
  makeBundle(js: (basename: string) => string, scm: (filename: string) => string): string;
  serialize(bundle: string, options: { text: string; mode: Mode; keys: 'plain'; strudel?: Strudel }): string;
}

function modeFor(file: string): Mode {
  switch (extname(file).toLowerCase()) {
    case '.md': case '.markdown': case '.mdown': return 'markdown';
    case '.scm': case '.ss': case '.sld': return 'scheme';
    default: return 'text';
  }
}

function script(name: string): string {
  const file = new URL(`../src/${name}.ts`, import.meta.url);
  return strip(readFileSync(file, 'utf8'), file.pathname);
}

function exportFile(input: string | undefined, output: string, strudel?: Strudel) {
  // The installed exporter needs only the prebuilt bundle and stripped export scripts, not src/ or scm/.
  const installedSerializer = new URL('./shared-html.js', import.meta.url);
  const installedBundle = new URL('../../share/edwin/edwin-embed.js', import.meta.url);
  const installed = existsSync(installedSerializer);
  if (installed && input === undefined) {
    copyFileSync(installedBundle, output);
    return;
  }

  const serializer = installed ? readFileSync(installedSerializer, 'utf8') : script('shared-html');
  const context = {} as { EdSharedHtml: SharedHtml };
  runInNewContext(serializer, context, { filename: installed ? 'shared-html.js' : 'shared-html.ts' });
  const adapter = strudel
    ? installed ? readFileSync(new URL('./strudel.js', import.meta.url), 'utf8') : script('strudel')
    : undefined;
  if (adapter) runInNewContext(adapter, context, { filename: installed ? 'strudel.js' : 'strudel.ts' });
  const shared = context.EdSharedHtml;
  const bundle = installed ? readFileSync(installedBundle, 'utf8') : shared.makeBundle(
    name => name === 'shared-html' ? serializer : name === 'strudel' && adapter !== undefined ? adapter : script(name),
    name => readFileSync(new URL(`../scm/${name}`, import.meta.url), 'utf8'),
  );
  const result = input === undefined ? bundle : shared.serialize(bundle, {
    text: readFileSync(input, 'utf8'), mode: modeFor(input), keys: 'plain', strudel,
  });
  writeFileSync(output, result);
}

function cliOptions() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { bundle: { type: 'boolean' }, strudel: { type: 'boolean' }, 'strudel-library': { type: 'string' } },
  });
  const library = values['strudel-library'];
  const strudel = library !== undefined ? { library } : values.strudel ? {} : undefined;
  if (values.bundle ? positionals.length !== 1 || strudel : positionals.length !== 2)
    throw new Error('Expected an input and output, or --bundle and an output');
  const [first, second] = positionals;
  return values.bundle ? { output: first } : { input: first, output: second, strudel };
}

let args: ReturnType<typeof cliOptions> | undefined;
try { args = cliOptions(); }
catch (e) {
  console.error(`export-shared-html: ${e instanceof Error ? e.message : String(e)}`);
  console.error('usage: export-shared-html [--strudel] [--strudel-library LOCATION] INPUT OUTPUT | --bundle OUTPUT');
  process.exitCode = 2;
}
if (args) {
  try {
    exportFile(args.input, args.output, args.strudel);
  } catch (e) {
    console.error(`export-shared-html: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
