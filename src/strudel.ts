/// <reference path="./widgets.d.ts" />

/* Edwin's adapter only. The user supplies the library, which runs with the
   authority of the page (or inside the explicitly configured runner frame). */
const EdStrudel = (() => {
  const setup = 'Set strudel-library to a browser library file or URL (export: --strudel-library LOCATION).';
  const timeout = 10000;
  type Engine = { evaluate(code: string): unknown; stop(): void; close?(): void };
  type WebApi = {
    initStrudel?(): unknown;
    evaluate?(code: string, autostart?: boolean): unknown;
    hush?(): void;
    stop?(): void;
  };
  type Setting = { location: string; source: string; runner: boolean };
  type Player = {
    run(location: unknown, code: string, owner: object, live: boolean): Promise<string | undefined>;
    stop(owner?: object): boolean;
  };

  function librarySetting(value: unknown): Setting | undefined {
    if (typeof value !== 'string') return;
    const location = value.trim();
    if (!location || /[\s\\\x00-\x1f\x7f]/.test(location) || location.startsWith('//')) return;
    // The native export serializer has no DOM or WHATWG URL constructor.
    // Accept only CSP-safe HTTP(S) authorities; the browser resolves paths.
    const absolute = /^(https?:\/\/)([a-z\d.-]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?(?=[/?#]|$)/i.exec(location);
    if (/^[a-z][a-z\d+.-]*:/i.test(location) && !absolute) return;
    if (absolute?.[3] && Number(absolute[3]) > 65535) return;
    const source = absolute ? absolute[0].toLowerCase() : "'self'";
    const path = location.slice(absolute?.[0].length ?? 0).split(/[?#]/, 1)[0];
    return { location, source, runner: /\.html?$/i.test(path) };
  }

  function source(code: string, widgets: readonly EdWidgetView[]) {
    // These are editor literals, not Strudel's own widget runtime. Reuse the
    // source scanner so strings, comments and method calls stay untouched.
    let out = '', start = 0;
    for (const w of widgets) {
      if (w.start < start || w.name !== w.kind || w.kind === 'custom') continue;
      out += code.slice(start, w.start) + '(' + code.slice(w.from, w.to) + ')';
      start = w.end;
    }
    return start ? out + code.slice(start) : code;
  }

  async function loadScript(doc: Document, url: string): Promise<Engine> {
    const api = doc.defaultView! as Window & WebApi;
    const before = [api.initStrudel, api.evaluate, api.hush, api.stop];
    const script = doc.createElement('script');
    try {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const timer = setTimeout(() => reject(Error('script load timed out')), timeout);
      script.onload = () => { clearTimeout(timer); resolve(); };
      script.onerror = () => { clearTimeout(timer); reject(Error('script load failed')); };
      script.src = url;
      doc.head.append(script);
      await promise;
      const init = api.initStrudel !== before[0] ? api.initStrudel : undefined;
      const repl = await init?.call(api) as WebApi | undefined;
      const evaluate = repl?.evaluate?.bind(repl) ?? (init || api.evaluate !== before[1] ? api.evaluate?.bind(api) : undefined);
      const hush = repl?.hush?.bind(repl) ?? repl?.stop?.bind(repl) ??
        (init || api.hush !== before[2] ? api.hush?.bind(api) : undefined) ??
        (api.stop !== before[3] ? api.stop?.bind(api) : undefined);
      if (!evaluate || !hush) throw Error('missing evaluate/stop');
      return { evaluate: code => evaluate(code, true), stop: hush, close: () => script.remove() };
    } catch (e) { script.remove(); throw e; }
  }

  async function loadRunner(doc: Document, url: string): Promise<Engine> {
    const win = doc.defaultView!, frame = doc.createElement('iframe');
    const pending = new Map<number, (error?: string) => void>();
    let serial = 0;
    const receive = (e: MessageEvent) => {
      if (e.source === frame.contentWindow && e.data?.strudel === 'reply') pending.get(e.data.id)?.(e.data.error);
    };
    function wait(id: number) {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const timer = setTimeout(() => pending.get(id)?.('Runner did not respond'), timeout);
      pending.set(id, error => {
        pending.delete(id); clearTimeout(timer);
        if (error) reject(Error(error)); else resolve();
      });
      return promise;
    }
    const send = (strudel: string, id?: number, code?: string) => frame.contentWindow?.postMessage({ strudel, id, code }, '*');
    const close = () => { win.removeEventListener('message', receive); frame.remove(); };
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.allow = 'autoplay *';
    frame.hidden = true;
    frame.title = 'Strudel audio runner';
    frame.src = url;
    win.addEventListener('message', receive);
    try {
      const ready = wait(0);
      doc.body.append(frame);
      await ready;
      return {
        evaluate(code) { const id = ++serial, result = wait(id); send('evaluate', id, code); return result; },
        stop: () => send('stop'), close,
      };
    } catch (e) { close(); throw e; }
  }

  const players = new WeakMap<Document, Player>();
  function create(doc: Document) {
    let player = players.get(doc);
    if (!player) players.set(doc, player = newPlayer(doc));
    return player;
  }

  function newPlayer(doc: Document): Player {
    let engine: Engine | undefined, loaded: string | undefined, owner: object | undefined;
    let playing = false, revision = 0, tail = Promise.resolve();
    function silence(api = engine) {
      try { api?.stop(); } catch { /* Don't let third-party stop errors escape the control. */ }
      playing = false;
    }
    function stop(only?: object) {
      if (only && only !== owner) return false;
      owner = undefined; revision++;
      if (playing) silence();
      return true;
    }
    async function run(location: unknown, code: string, who: object, live: boolean): Promise<string | undefined> {
      if (live ? owner !== who : !doc.defaultView?.navigator.userActivation?.isActive) return;
      const setting = librarySetting(location);
      if (!setting) { stop(); return `Strudel library is not configured. ${setup}`; }
      const request = ++revision;
      owner = who;
      // Loads/evaluations share a single scheduler. Coalesce obsolete requests
      // before they can start and never allow a late evaluation to undo Stop.
      const task = tail.then(async () => {
        if (request !== revision) return;
        try {
          const url = new URL(setting.location, doc.baseURI).href;
          if (url !== loaded || !engine) {
            if (playing) silence();
            engine?.close?.(); engine = undefined; loaded = undefined;
            engine = await (setting.runner ? loadRunner(doc, url) : loadScript(doc, url));
            loaded = url;
          }
        } catch {
          if (request !== revision) return;
          owner = undefined;
          return `Could not load the Strudel library. ${setup}`;
        }
        if (request !== revision) return;
        const api = engine;
        playing = true;
        try {
          await api.evaluate(code);
          if (request === revision) return 'Playing';
          if (!owner) silence(api);
        } catch (error) {
          if (!owner || request === revision) silence(api);
          if (request === revision) {
            owner = undefined;
            return `Strudel: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
      });
      tail = task.then(() => {}, () => {});
      return task;
    }
    return { run, stop };
  }
  return { create, librarySetting, source };
})();
