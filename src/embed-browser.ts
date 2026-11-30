/* Runs inside the generated embed bundle, with no host from the surrounding page. */
(function () {
'use strict';

const CSS = `
.edwin-embed { color: #202426; font: 15px system-ui, sans-serif; }
.edwin-embed .edwin-embed-surface { --mono: ui-monospace, monospace; --sans: system-ui, sans-serif;
  box-sizing: border-box; height: 18rem; width: 100%; border: 1px solid #b8b5ad; border-radius: .4rem; background: #fff; }
.edwin-embed textarea.edwin-embed-surface { display: block; resize: vertical; padding: .8rem;
  color: inherit; font: 14px/1.5 ui-monospace, monospace; tab-size: 4; }
.edwin-embed .edwin-embed-blocks { display: grid; gap: .75rem; margin-top: .75rem; }
.edwin-embed .edwin-embed-blocks[hidden] { display: none; }
.edwin-embed .edwin-embed-block { min-width: 0; padding: .75rem; border: 1px solid #b8b5ad;
  border-radius: .4rem; background: #fff; }
.edwin-embed .edwin-embed-block h2 { display: flex; align-items: center; justify-content: space-between;
  gap: .5rem; margin: 0; font: 600 14px system-ui, sans-serif; }
.edwin-embed .edwin-embed-block pre, .edwin-embed .edwin-embed-block output { white-space: pre-wrap;
  overflow-wrap: anywhere; font: 14px/1.5 ui-monospace, monospace; }
.edwin-embed .edwin-embed-block pre { margin: .5rem 0 0; }
.edwin-embed .edwin-embed-block output:not([hidden]) { display: block; margin-top: .5rem;
  padding-top: .5rem; border-top: 1px solid #dedbd3; }
`;

function embedHost(box: HTMLElement): EdHost {
  const storage = new Map<string, string>(), attrs = new Map<string, unknown>(), styles = new Set<string>();
  const doc = box.ownerDocument, win = doc.defaultView!;
  return {
    kind: 'browser', headless: true, loadPath: [],
    storage: {
      get: key => storage.get(key) ?? null,
      set(key, value) { storage.set(key, String(value)); return true; },
      remove(key) { storage.delete(key); }, keys: () => [...storage.keys()],
    },
    config: name => Object.hasOwn(embedSources, name) ? embedSources[name] : null,
    userConfig: () => null, readFile: () => null,
    page: {
      getAttr: name => attrs.get(name), setAttr(name, value) { attrs.set(name, value); },
      getVar: name => box.style.getPropertyValue('--' + name),
      setVar(name, value) { box.style.setProperty('--' + name, String(value)); },
      prefersDark: () => false,
      addStyle(id, css) {
        if (styles.has(id)) return;
        const style = doc.createElement('style');
        if (id === 'markdown-css') css = css.replaceAll('.text ', '.edwin-embed .text ');
        else if (id === 'edwin-frame-style') css = css.replaceAll('.edwin-frame', ':is(.edwin-embed .edwin-frame)');
        else if (id === 'edwin-tab-bar-style') css = css.replaceAll('.ed-tab-bar', '.edwin-embed .ed-tab-bar');
        style.textContent = css;
        box.append(style); styles.add(id);
      },
      onResize() {}, onMedia() {}, onFontsLoaded() {},
    },
    onSuspend() {}, whenLoaded(f) { f(); },
    clipboard: '', setClipboard(text) { this.clipboard = text; },
    openUrl: () => 'Opening links is disabled in Edwin embeds', onCspViolation() {},
    idle: f => win.setTimeout(f, 0), nextFrame: f => win.requestAnimationFrame(f),
  };
}

interface Fence { line: number; code: string }
function* schemeFences(text: string): Generator<Fence> {
  // Track fences of other languages too: a Scheme-looking example inside one is not runnable.
  const starts = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r\n|\r|\n|$)/gm;
  let open: { mark: string; body: number; scheme: boolean; line: number } | undefined;
  let line = 1, scanned = 0;
  for (const hit of text.matchAll(starts)) {
    const [raw, mark, info] = hit, at = hit.index;
    const label = info.trim();
    if (open) {
      if (mark[0] === open.mark[0] && mark.length >= open.mark.length && !label) {
        if (open.scheme) yield { line: open.line, code: text.slice(open.body, at) };
        open = undefined;
      }
    } else if (mark[0] === '~' || !info.includes('`')) {
      const scheme = /^scheme(?:\s|$)/i.test(label);
      if (scheme) {
        for (; scanned < at; scanned++) {
          const ch = text.charCodeAt(scanned);
          if (ch === 10 || ch === 13 && text.charCodeAt(scanned + 1) !== 10) line++;
        }
      }
      open = { mark, body: at + raw.length, scheme, line };
    }
  }
}

function runScheme(code: string) {
  // This instance has no editor bridge or host callbacks. In particular the compiler's `include`
  // form has no reader; `load`, `require`, and native module loading are not available as procedures.
  const { Scheme: S } = createEmbedScheme('gen');
  for (const name of ['load', 'load-module', 'load-path', 'require']) S.globals.delete(name);
  const limit = 8192;
  let printed = '', clipped = false;
  S.hooks.output = chunk => {
    const room = limit - printed.length;
    if (chunk.length > room) clipped = true;
    printed += chunk.slice(0, room);
  };
  S.watchdog.limitMs = 1000;
  S.watchdog.reset();
  try {
    const value = S.evalString(code);
    const result = value === S.UNSPEC ? '' : S.writePreview(value, 4096);
    return printed + (clipped ? '…' : '') + (result && printed && !printed.endsWith('\n') ? '\n' : '') + result || 'Done';
  } catch (error) {
    return 'Error: ' + S.errorMessage(error).slice(0, limit);
  }
}

interface FenceCard {
  code: string; element: HTMLElement; pre: HTMLPreElement; output: HTMLOutputElement; label: Text;
}
function syncFences(list: HTMLElement, cards: FenceCard[], text: string, signal: AbortSignal) {
  const doc = list.ownerDocument;
  let index = 0;
  for (const { line, code } of schemeFences(text)) {
    let card = cards[index++];
    if (!card) {
      const element = doc.createElement('section'), heading = doc.createElement('h2'), label = doc.createTextNode('');
      const run = doc.createElement('button'), pre = doc.createElement('pre'), output = doc.createElement('output');
      element.className = 'edwin-embed-block';
      run.type = 'button'; run.textContent = 'Run Scheme';
      heading.append(label, run); element.append(heading, pre, output); list.append(element);
      card = { code: '', element, pre, output, label }; cards.push(card);
      output.hidden = true;
      run.addEventListener('click', () => {
        output.textContent = runScheme(card.code);
        output.hidden = false;
      }, { signal });
    }
    card.label.nodeValue = `Scheme · line ${line}`;
    if (card.code !== code) {
      card.code = card.pre.textContent = code;
      card.output.textContent = ''; card.output.hidden = true;
    }
  }
  while (cards.length > index) cards.pop()!.element.remove();
  list.hidden = !index;
}

function mount(element: HTMLElement, { text = '', mode = 'text', keys = 'plain' }: Partial<EdwinEmbedOptions> = {}): EdwinEmbedBuffer {
  if (!['text', 'markdown', 'scheme'].includes(mode) || !['plain', 'evil', 'emacs'].includes(keys))
    throw new TypeError('Edwin.mount: unsupported mode or keys');
  const doc = element.ownerDocument, box = doc.createElement('div'), controller = new AbortController();
  box.className = 'edwin-embed';
  const modal = keys !== 'plain', globals = createEmbedScheme(modal ? 'gen' : undefined);
  const host = globals.EdHost = embedHost(box);
  loadEmbedCore(globals, modal);
  const { Ed, L, Rope } = globals;
  const name = mode === 'markdown' ? 'Document.md' : mode === 'scheme' ? 'Document.scm' : 'Document';
  const buffer = Ed.getBufferCreate(name);
  const surface = doc.createElement(modal ? 'div' : 'textarea');
  surface.className = 'edwin-embed-surface';
  box.append(surface);
  host.page.addStyle('embed', CSS);
  const list = mode === 'markdown' ? doc.createElement('div') : null, cards: FenceCard[] = [];
  if (list) { list.className = 'edwin-embed-blocks'; box.append(list); }
  const refresh = () => { if (list) syncFences(list, cards, buffer.text, controller.signal); };
  let frame: EdFrame | undefined;
  if (modal) {
    Ed.boot({ served: true }); // Reuse local boot without exposing the shipped settings as editable buffers.
    Ed.E.buffers = [buffer, Ed.getBuffer('*Messages*')!];
    Ed.setWindowBuffer(buffer, Ed.E.sel);
    L.call(`${mode === 'text' ? 'fundamental' : mode}-mode`, []);
    Ed.E.evil = keys === 'evil';
    Ed.E.leaderKey = ''; // There is no enclosing board to take C-SPC.
    Ed.E.echo = '';
  }
  Ed.resetLocalText(buffer, new Rope(text)); buffer.pt = 0;
  if (modal) {
    if (list) Ed.hooks.applied = changed => { if (changed === buffer) refresh(); };
    frame = Ed.makeFrame(surface, { kind: 'card', buffer });
  } else {
    // Browser-owned selection, clipboard, IME and undo; use the textarea only as a view of the buffer.
    if (mode === 'markdown') buffer.mode = 'markdown-mode';
    const input = surface as HTMLTextAreaElement;
    input.value = text;
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Buffer text');
    input.setAttribute('autocomplete', 'off');
    input.addEventListener('input', () => { buffer.text = input.value; refresh(); }, { signal: controller.signal });
    input.addEventListener('drop', event => { if (event.dataTransfer?.files.length) event.preventDefault(); }, { signal: controller.signal });
  }
  refresh();
  element.append(box);
  return {
    getText: () => buffer.text,
    destroy() {
      controller.abort();
      frame?.destroy(); frame = undefined;
      for (const timer of Ed.E.timers.values()) clearTimeout(timer);
      Ed.E.timers.clear();
      box.remove();
    },
  };
}

globalThis.Edwin = { mount };
const script = document.currentScript;
if (script?.hasAttribute('data-edwin-shared')) {
  const options: EdwinEmbedOptions = JSON.parse(document.getElementById('edwin-data')!.textContent!);
  const editor = mount(document.getElementById('edwin-document')!, options);
  document.getElementById('edwin-download')!.addEventListener('click', () => {
    const html = EdSharedHtml.serialize(script.textContent!, { ...options, text: editor.getText() });
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url; link.download = 'edwin-shared.html'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}
})();
