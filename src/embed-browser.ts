/// <reference path="./widgets.d.ts" />
/// <reference path="./drawing.d.ts" />

declare const embedBabel: BabelCoreApi;
declare const embedWidgets: typeof EdWidgetControls;
declare const embedLive: typeof edWidgetLive;
declare const embedRunnable: typeof edWidgetRunnable;
declare const embedLiveDelay: typeof EdWidgetLiveDelay;
declare const embedDrawing: typeof EdDrawingValues;

/* Runs inside the generated embed bundle, with no host from the surrounding page. */
(function () {
'use strict';

const CSS = `
.edwin-embed { min-width: 0; color: #202426; font: 15px system-ui, sans-serif; }
.edwin-embed .edwin-embed-surface { --mono: ui-monospace, monospace; --sans: system-ui, sans-serif;
  box-sizing: border-box; height: 18rem; width: 100%; max-width: 100%;
  border: 1px solid #b8b5ad; border-radius: .4rem; background: #fff; }
.edwin-embed textarea.edwin-embed-surface { display: block; resize: vertical; padding: .8rem;
  color: inherit; font: 16px/1.5 ui-monospace, monospace; tab-size: 4; }
.edwin-embed .edwin-embed-blocks { display: grid; gap: .75rem; margin-top: .75rem; }
.edwin-embed .edwin-embed-blocks[hidden] { display: none; }
.edwin-embed .edwin-embed-block { min-width: 0; padding: .75rem; border: 1px solid #b8b5ad;
  border-radius: .4rem; background: #fff; }
.edwin-embed .edwin-embed-block h2 { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: .5rem; margin: 0; font: 600 14px system-ui, sans-serif; }
.edwin-embed .edwin-embed-actions { display: flex; flex-wrap: wrap; gap: .5rem; }
.edwin-embed :is(.edwin-embed-run, .edwin-embed-stop) { min-width: 44px; min-height: 44px; font: inherit; cursor: pointer; }
.edwin-embed .edwin-embed-block pre, .edwin-embed .edwin-embed-block output { white-space: pre-wrap;
  overflow-wrap: anywhere; font: 14px/1.5 ui-monospace, monospace; }
.edwin-embed .edwin-embed-block pre { margin: .5rem 0 0; }
.edwin-embed .edwin-embed-block output:not([hidden]) { display: block; margin-top: .5rem;
  padding-top: .5rem; border-top: 1px solid #dedbd3; }
.edwin-embed .edwin-embed-picture { max-width: 100%; }
.edwin-embed .edwin-embed-picture svg { display: block; width: 100%; height: auto; }
${embedWidgets.css('.edwin-embed')}
.edwin-embed .ed-widget { max-width: calc(100% - 6px); }
@media (max-width: 480px) { .edwin-embed .edwin-embed-surface { height: 10rem; } }
`;

function embedHost(box: HTMLElement): EdHost {
  const storage = new Map<string, string>(), attrs = new Map<string, unknown>(), styles = new Set<string>();
  const doc = box.ownerDocument, win = doc.defaultView!;
  return {
    kind: 'browser', headless: true, loadPath: ['scm'],
    storage: {
      get: key => storage.get(key) ?? null,
      set(key, value) { storage.set(key, String(value)); return true; },
      remove(key) { storage.delete(key); }, keys: () => [...storage.keys()],
      iterKeys: () => storage.keys(),
    },
    config: name => Object.hasOwn(embedSources, name) ? embedSources[name] : null,
    bootIncludes: name => Object.hasOwn(embedSources, name),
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

type SchemeResult = { text: string; drawing?: EdDrawingResult };

function runScheme(code: string, offset?: number): SchemeResult {
  // This instance has no editor bridge or host callbacks. In particular the compiler's `include`
  // form has no reader; `load`, `require`, and native module loading are not available as procedures.
  const { Scheme: S } = createEmbedScheme('gen');
  const drawingValues = embedDrawing.install(S);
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
    let value: SchemeValue = S.UNSPEC;
    if (offset === undefined) value = S.evalString(code);
    else {
      const reader = S.reader(code);
      while (!reader.done) {
        const form = reader.form();
        if (offset < reader.pos) { value = S.evalForm(form); break; }
      }
    }
    const drawing = drawingValues.result(value);
    const result = drawing || value === S.UNSPEC ? '' : S.writePreview(value, 4096);
    const output = printed + (clipped ? '…' : '') + (result && printed && !printed.endsWith('\n') ? '\n' : '') + result;
    return { text: output || (drawing ? '' : 'Done'), drawing };
  } catch (error) {
    return { text: 'Error: ' + S.errorMessage(error).slice(0, limit) };
  }
}

function playDrawing(element: HTMLElement, animation: EdDrawingPlayback, error: Text) {
  const doc = element.ownerDocument, win = doc.defaultView!;
  let visible = false, timer: number | undefined;
  const observer = new win.IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); });
  function stop() {
    win.clearTimeout(timer);
    observer.disconnect();
    doc.removeEventListener('visibilitychange', sync);
  }
  function sync() {
    win.clearTimeout(timer);
    timer = undefined;
    if (visible && !doc.hidden && element.isConnected) timer = win.setTimeout(tick, animation.period);
  }
  function tick() {
    if (!element.isConnected || doc.hidden) return;
    try { element.innerHTML = embedDrawing.svg(animation.draw(win.performance.now())); }
    catch (e) { stop(); error.appendData(`\nAnimation error: ${String(e).slice(0, 1024)}`); return; }
    sync();
  }
  observer.observe(element);
  doc.addEventListener('visibilitychange', sync);
  return stop;
}

type CardLanguage = 'scheme' | 'strudel';

interface BlockCard {
  lang: CardLanguage; begin: number; end: number; from: number; source: string; code: string;
  live: boolean; saved?: string; widgets: EdWidgetView[];
  element: HTMLElement; pre: HTMLPreElement; output: HTMLOutputElement; label: Text;
  timer?: number; stopDrawing?: () => void; epoch: number;
}

const playing = new WeakMap<Document, BlockCard>();

function stopEffects(card: BlockCard) {
  clearTimeout(card.timer); card.timer = undefined;
  card.stopDrawing?.(); card.stopDrawing = undefined;
}

function clearOutput(card: BlockCard) {
  if (card.output.hidden) return;
  card.output.replaceChildren();
  card.output.hidden = true;
}

function showResult(card: BlockCard, { text, drawing }: SchemeResult) {
  const doc = card.output.ownerDocument;
  const message = doc.createTextNode(text);
  card.output.append(message);
  if (drawing) {
    const picture = doc.createElement('div');
    picture.className = 'edwin-embed-picture';
    picture.style.width = `${drawing.picture.width}px`;
    picture.innerHTML = embedDrawing.svg(drawing.picture);
    card.output.append(picture);
    if (drawing.animation) card.stopDrawing = playDrawing(picture, drawing.animation, message);
  }
  card.output.hidden = false;
}

function renderSource(card: BlockCard) {
  const { source, widgets, pre } = card;
  if (!widgets.length) { pre.textContent = source; return; }
  let html = '', start = 0;
  for (const [i, widget] of widgets.entries()) {
    html += embedWidgets.escape(source.slice(start, widget.end)) +
      embedWidgets.html(widget, source.slice(widget.from, widget.to), ` data-ed-widget="${i}"`);
    start = widget.end;
  }
  pre.innerHTML = html + embedWidgets.escape(source.slice(start));
}

function mount(element: HTMLElement, { text = '', mode = 'text', keys = 'plain', strudel }: Partial<EdwinEmbedOptions> = {}): EdwinEmbedBuffer {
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
  const markdown = mode === 'markdown';
  const player = markdown && strudel ? EdStrudel.create(doc) : undefined;
  const library = strudel?.library;
  const input = modal ? null : surface as HTMLTextAreaElement;
  const list = mode === 'text' ? null : doc.createElement('div'), cards: BlockCard[] = [];
  const byElement = new WeakMap<Element, BlockCard>();
  let widgetEdit: BlockCard | undefined;
  const { signal } = controller;
  function resetCard(card: BlockCard) {
    stopEffects(card);
    if (card.lang === 'strudel') {
      const stopped = player?.stop(card), previous = playing.get(doc);
      if (stopped || previous === card) {
        if (previous && previous !== card) clearOutput(previous);
        playing.delete(doc);
      }
      card.epoch++;
    }
    clearOutput(card);
  }
  function runCard(card: BlockCard, offset?: number, live = false) {
    stopEffects(card);
    if (card.lang === 'scheme') {
      clearOutput(card);
      showResult(card, runScheme(card.code, offset));
      return;
    }
    const epoch = card.epoch;
    const code = EdStrudel.source(card.code, globals.widgets.scan(card.code, 'call'));
    void player?.run(library, code, card, live).then(text => {
      if (text === undefined || card.epoch !== epoch) return;
      const previous = playing.get(doc);
      if (previous && previous !== card) clearOutput(previous);
      if (text === 'Playing') playing.set(doc, card);
      else playing.delete(doc);
      clearOutput(card);
      showResult(card, { text });
    });
  }
  function invalidateStrudel(from: number, to = from) {
    if (!player || widgetEdit) return;
    for (const card of cards)
      if (card.lang === 'strudel' && from < card.end && (from >= card.begin || to > card.begin)) resetCard(card);
  }
  function bufferPosition(point: number, source: string) {
    // Textareas normalize CRLF to one code unit; the backing buffer need not.
    for (let at = source.indexOf('\r\n'); at >= 0 && at < point; at = source.indexOf('\r\n', at + 2)) point++;
    return point;
  }
  function syncCard(index: number, lang: CardLanguage, labelText: string, begin: number, end: number,
      from: number, source: string, code: string, live: boolean, saved?: string, widgets?: EdWidgetView[]) {
    let card: BlockCard | undefined = cards[index];
    if (card && card.lang !== lang) {
      resetCard(card); card.element.remove();
      card = undefined;
    }
    if (!card) {
      const element = doc.createElement('section'), heading = doc.createElement('h2'), label = doc.createTextNode('');
      const pre = doc.createElement('pre'), output = doc.createElement('output');
      element.className = 'edwin-embed-block';
      heading.append(label);
      if (markdown) {
        const run = doc.createElement('button');
        run.className = 'edwin-embed-run'; run.type = 'button';
        run.textContent = lang === 'scheme' ? 'Run Scheme' : 'Run Strudel';
        if (lang === 'strudel') {
          const actions = doc.createElement('span'), stop = doc.createElement('button');
          actions.className = 'edwin-embed-actions';
          stop.className = 'edwin-embed-stop'; stop.type = 'button'; stop.textContent = 'Stop Strudel';
          actions.append(run, stop); heading.append(actions);
        } else heading.append(run);
      }
      element.append(heading, pre, output); list!.insertBefore(element, list!.children[index] ?? null);
      output.hidden = true;
      card = { lang, begin, end, from, source: '', code: '', live, widgets: [], element, pre, output, label, epoch: 0 };
      cards[index] = card; byElement.set(element, card);
    }
    card.label.data = labelText;
    const invalidated = lang === 'strudel' && !widgetEdit &&
      (card.begin !== begin || card.end !== end || card.from !== from || card.live !== live);
    card.begin = begin; card.end = end; card.from = from; card.live = live;
    if (!live) { clearTimeout(card.timer); card.timer = undefined; }
    const changed = card.source !== source || card.code !== code;
    const savedChanged = card.saved !== saved;
    if (changed || savedChanged || invalidated) {
      // Keep the last still visible during a live edit. Hiding it can move controls
      // under the user's finger at the bottom of the page between consecutive edits.
      if (card === widgetEdit && live && !savedChanged) stopEffects(card);
      else resetCard(card);
    }
    if (changed) {
      card.source = source; card.code = code;
      card.widgets = (widgets ?? globals.widgets.scan(source, lang === 'scheme' ? 'scheme' : 'call'))
        .sort((a, b) => a.end - b.end || a.start - b.start);
      renderSource(card);
    }
    if (savedChanged) {
      card.saved = saved;
      const picture = saved !== undefined && embedDrawing.decode(saved)?.picture;
      if (picture) showResult(card, { text: '', drawing: { picture } });
    }
  }
  function refresh() {
    if (!list) return;
    const text = buffer.text;
    let count = 0;
    if (markdown) {
      for (const block of embedBabel.parse(text).blocks) {
        const { lang } = block;
        if ((lang !== 'scheme' && !(lang === 'strudel' && player)) || !block.closed || !embedRunnable(block)) continue;
        const saved = lang === 'scheme' && block.result?.bodyStart !== undefined ? block.result.text : undefined;
        syncCard(count++, lang, `${lang === 'scheme' ? 'Scheme' : 'Strudel'} · line ${block.line}`,
          block.begin, block.end, block.bodyStart, text.slice(block.bodyStart, block.bodyEnd),
          block.body, embedLive(block), saved);
      }
    } else {
      const widgets = cards[0]?.source === text ? cards[0].widgets : globals.widgets.scan(text, 'scheme');
      if (widgets.length) syncCard(count++, 'scheme', 'Scheme source', 0, text.length, 0, text, text, false, undefined, widgets);
    }
    while (cards.length > count) {
      const card = cards.pop()!;
      resetCard(card); card.element.remove();
    }
    list.hidden = !count;
  }
  function inputChanged(event?: Event) {
    if (!input) return;
    const old = buffer.text, next = input.value;
    if (old === next) return;
    // Positions/content alone cannot distinguish removing the first of two identical
    // cards from removing the second. Invalidate the card at the edit before reuse.
    if (event?.isTrusted) invalidateStrudel(bufferPosition(input.selectionStart, old));
    else invalidateStrudel(0, old.length);
    buffer.text = next; refresh();
  }
  if (list) {
    list.className = 'edwin-embed-blocks'; box.append(list);
    function findCard(el: Element) {
      const section = el.closest('.edwin-embed-block');
      return section ? byElement.get(section) : undefined;
    }
    function hit(e: Event) {
      const el = (e.target as Element | null)?.closest?.<HTMLButtonElement>('.ed-widget');
      const card = el && findCard(el), index = Number(el?.dataset.edWidget), widget = card?.widgets[index];
      if (card?.lang === 'strudel' && widget?.kind === 'button' && !e.isTrusted) return;
      return el && card && widget ? { el, card, widget, index } : undefined;
    }
    function use({ el, card, widget, index }: NonNullable<ReturnType<typeof hit>>, action: EdWidgetAction) {
      // An editor input event can invalidate a drag that began against an earlier render.
      if (!el.isConnected || card.widgets[index] !== widget) return;
      if (widget.kind === 'button') {
        if (action === 'activate') runCard(card, markdown ? undefined : widget.start);
        return;
      }
      const insert = widget.update(action);
      if (insert === null) return;
      const from = card.from + widget.from, to = card.from + widget.to, ver = buffer.ver;
      if (insert === buffer.rope.slice(from, to)) return;
      const active = doc.activeElement, inputMode = input?.inputMode;
      widgetEdit = card;
      try {
        if (input) {
          // Use the browser's edit transaction so Ctrl-Z works alongside typed edits.
          const start = input.selectionStart, end = input.selectionEnd, direction = input.selectionDirection;
          let a = from, z = to;
          if (buffer.text !== input.value) {
            a = buffer.rope.slice(0, from).replace(/\r\n?/g, '\n').length;
            z = a + buffer.rope.slice(from, to).replace(/\r\n?/g, '\n').length;
          }
          input.inputMode = 'none'; // Do not open the soft keyboard during the temporary focus transfer.
          input.focus({ preventScroll: true });
          input.setSelectionRange(a, z);
          if (!doc.execCommand('insertText', false, insert)) { input.setRangeText(insert, a, z); inputChanged(); }
          const move = (p: number) => p <= a ? p : Math.max(a + insert.length, p + insert.length - (z - a));
          input.setSelectionRange(move(start), move(end), direction);
        } else {
          const current = Ed.E.current;
          Ed.E.current = buffer;
          try { Ed.runCallback(() => { Ed.editText(buffer, from, to - from, insert); buffer.modified = true; }); }
          finally { Ed.E.current = current; }
        }
      } finally {
        widgetEdit = undefined;
        if (active === el || typeof action === 'number')
          card.pre.querySelector<HTMLButtonElement>(`[data-ed-widget="${index}"]`)?.focus({ preventScroll: true });
        else if (input && active !== input) (active as HTMLElement | null)?.focus({ preventScroll: true });
        if (input) input.inputMode = inputMode!;
      }
      if (card.live && card.element.isConnected && buffer.ver !== ver)
        card.timer = window.setTimeout(() => runCard(card, undefined, true), embedLiveDelay);
    }
    embedWidgets.wire(list, (type, fn) => list.addEventListener(type, fn as EventListener, { signal }), hit, use);
    list.addEventListener('keydown', e => {
      const target = hit(e);
      if (!target || target.widget.kind === 'button') return;
      const action = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? 'prev'
        : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 'next' : null;
      if (action) { e.preventDefault(); use(target, action); }
    }, { signal });
    list.addEventListener('click', e => {
      const button = (e.target as Element | null)?.closest?.('.edwin-embed-run, .edwin-embed-stop');
      if (!button) return;
      const card = findCard(button);
      if (!card) return;
      if (button.classList.contains('edwin-embed-stop')) {
        resetCard(card);
        showResult(card, { text: 'Stopped' });
      } else if (card.lang === 'scheme' || e.isTrusted) runCard(card);
    }, { signal });
  }
  let frame: EdFrame | undefined;
  if (modal) {
    // emacs.scm binds keys in the maps of subsystems the embed leaves out.
    for (const map of ['vc-conflict-mode-map', 'grep-mode-map', 'xref-mode-map', 'flymake-diagnostics-buffer-mode-map', 'excerpt-list-mode-map'])
      L.set(map, new Ed.Keymap(map));
    // markdown.scm requires these; the embed has no second-brain and runs fences only in runScheme's sealed environment.
    for (const feature of ['brain', 'babel', 'pi']) L.call('provide', [L.intern(feature)]);
    Ed.boot({ served: true, deferScratchMode: true }); // Reuse local boot without exposing the shipped settings as editable buffers.
    Ed.resetBuffers([buffer, Ed.getBuffer('*Messages*')!]);
    Ed.setWindowBuffer(buffer, Ed.E.sel);
    L.call(`${mode === 'text' ? 'fundamental' : mode}-mode`, []);
    Ed.E.evil = keys === 'evil';
    Ed.E.leaderKey = ''; // There is no enclosing board to take C-SPC.
    Ed.E.echo = '';
  }
  Ed.resetLocalText(buffer, new Rope(text)); buffer.pt = 0;
  if (modal) {
    if (list) Ed.hooks.applied = (changed, ops) => {
      if (changed !== buffer) return;
      for (const [from, deleted] of ops) invalidateStrudel(from, from + deleted.length);
      refresh();
    };
    frame = Ed.makeFrame(surface, { kind: 'card', buffer });
  } else {
    // Browser-owned selection, clipboard, IME and undo; use the textarea only as a view of the buffer.
    if (mode !== 'text') buffer.mode = `${mode}-mode`;
    if (!input) throw new Error('Plain embeds require a textarea');
    input.value = text;
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Buffer text');
    input.setAttribute('autocomplete', 'off');
    input.addEventListener('input', inputChanged, { signal });
    input.addEventListener('drop', event => { if (event.dataTransfer?.files.length) event.preventDefault(); }, { signal });
    if (player) {
      let first: { card: BlockCard; time: number } | undefined;
      input.addEventListener('keydown', e => {
        if (!e.isTrusted || e.isComposing || e.repeat) return;
        if (!(e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && e.key === 'c')) {
          if (e.key !== 'Control') first = undefined;
          return;
        }
        const point = bufferPosition(input.selectionStart, buffer.text);
        const card = cards.find(c => c.lang === 'strudel' && c.begin <= point && point < c.end);
        if (card && first?.card === card && e.timeStamp - first.time < 1000) {
          e.preventDefault();
          first = undefined;
          runCard(card);
        } else first = card ? { card, time: e.timeStamp } : undefined;
      }, { signal });
      input.addEventListener('blur', () => { first = undefined; }, { signal });
    }
  }
  refresh();
  element.append(box);
  return {
    getText: () => buffer.text,
    destroy() {
      controller.abort();
      for (const card of cards) resetCard(card);
      cards.length = 0;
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
