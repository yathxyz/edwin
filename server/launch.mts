// edwind's executable entry. Keep the supervisor out of the server's module graph.
import { writeSync } from 'node:fs';
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import { onProcessStop } from './platform.mts';

export type DaemonOptions = { config: string; mode: 'run' | 'check' | 'export' | 'roots' | 'primitives'; exportDir?: string };
const USAGE = `Usage: edwind --config PATH [--check | --export DIR | --write-roots | --primitives]
edwind, Edwin's text daemon: the buffers and the Lisp machine every Edwin frame shares, on the endpoint its config names.

  --config PATH  the config (JSON: socket, notesDir, stateDir, ...); edwind runs and serves until stopped
  --check        verify every journal and snapshot offline, then exit
  --export DIR   write every live buffer's text to DIR, then exit
  --write-roots  print the write roots, one per line
  --primitives   print the primitive registry as JSON
  -h, --help     show this text

Your own edwind starts with \`edwin --daemon\`, which writes its config and runs edwind with it; edwinclient
attaches to it. A system's is the NixOS service services.edwind.
`;

function usage(why: string): never {
  writeSync(2, `edwind: ${why}\n${USAGE}`);
  process.exit(2);
}
function options(argv: string[]): DaemonOptions {
  let config: string | undefined, exportDir: string | undefined, mode: DaemonOptions['mode'] = 'run';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '-h': case '--help': writeSync(1, USAGE); process.exit(0);
      case '--config': config = argv[++i]; if (!config) usage('--config needs a path'); break;
      case '--check': mode = 'check'; break;
      case '--export': mode = 'export'; exportDir = argv[++i]; if (!exportDir) usage('--export needs a directory'); break;
      case '--write-roots': mode = 'roots'; break;
      case '--primitives': mode = 'primitives'; break;
      default: usage(arg.startsWith('-') ? `unknown option ${arg}` : `no file arguments (${arg}); edit files with edwinclient FILE`);
    }
  }
  if (!config) usage('no --config PATH. To start your own edwind, run `edwin --daemon`: it writes the config and starts edwind with it');
  return { config, mode, exportDir };
}

const argv = process.argv.slice(2);
const opts = isMainThread ? options(argv) : workerData as DaemonOptions;
const MIN_NODE = [22, 13];
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1])) {
  process.stderr.write(`edwind needs Node ${MIN_NODE.join('.')} or newer (R15.2); this is ${process.versions.node}\n`);
  process.exit(1);
}
if (opts.mode === 'run' && isMainThread && !process.env.EDWIND_NO_THREAD) {
  // The Scheme cap needs about 8 MiB in generator mode. Leave room for deep primitives (R4.34).
  const resourceLimits: import('node:worker_threads').ResourceLimits = { stackSizeMb: Math.max(8, Number(process.env.EDWIND_STACK_MIB) || 32) };
  const memoryMiB = Number(process.env.EDWIND_MEMORY_MIB);
  if (memoryMiB > 0) resourceLimits.maxOldGenerationSizeMb = memoryMiB;
  const worker = new Worker(new URL(import.meta.url), { argv, workerData: opts, resourceLimits });
  onProcessStop(sig => worker.postMessage({ t: 'stop', sig }));
  worker.on('error', e => { writeSync(2, `error thread ${JSON.stringify({ error: e.stack || String(e) })}\n`); });
  worker.on('exit', code => process.exit(code));
} else {
  const { run } = await import('./main.mts');
  run(opts).then(code => { if (code !== undefined) process.exit(code); });
}
