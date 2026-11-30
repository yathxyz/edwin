import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { runInNewContext } from 'node:vm';
import { strip } from './strip.mts';

type Mode = 'markdown' | 'text' | 'scheme';
interface SharedHtml {
  makeBundle(js: (basename: string) => string, scm: (filename: string) => string): string;
  serialize(bundle: string, options: { text: string; mode: Mode; keys: 'plain' }): string;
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

function exportFile(input: string, output: string) {
  // The installed exporter needs only the prebuilt bundle and the stripped serializer, not src/ or scm/.
  const installedSerializer = new URL('./shared-html.js', import.meta.url);
  const installedBundle = new URL('../../share/edwin/edwin-embed.js', import.meta.url);
  const installed = existsSync(installedSerializer);
  if (installed && input === '--bundle') {
    copyFileSync(installedBundle, output);
    return;
  }

  const serializer = installed ? readFileSync(installedSerializer, 'utf8') : script('shared-html');
  const context = {} as { EdSharedHtml: SharedHtml };
  runInNewContext(serializer, context, { filename: installed ? 'shared-html.js' : 'shared-html.ts' });
  const shared = context.EdSharedHtml;
  const bundle = installed ? readFileSync(installedBundle, 'utf8') : shared.makeBundle(
    name => name === 'shared-html' ? serializer : script(name),
    name => readFileSync(new URL(`../scm/${name}`, import.meta.url), 'utf8'),
  );
  const result = input === '--bundle' ? bundle : shared.serialize(bundle, {
    text: readFileSync(input, 'utf8'), mode: modeFor(input), keys: 'plain',
  });
  writeFileSync(output, result);
}

const args = process.argv.slice(2);
if (args.length !== 2 || (args[0].startsWith('-') && args[0] !== '--bundle')) {
  console.error('usage: node tools/export-shared-html.mts INPUT OUTPUT | --bundle OUTPUT');
  process.exitCode = 2;
} else {
  try {
    exportFile(args[0], args[1]);
  } catch (e) {
    console.error(`export-shared-html: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
