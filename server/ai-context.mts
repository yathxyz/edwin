// Owner-side message provenance and disclosure policy. Nothing here reads file contents.
import { toolHistoryOf } from './ai-session.mts';
import type { SchemeValue } from './main.mts';
import { MAX_PROMPT_BYTES } from './ai-models.mts';
import type { Backend, ChatMessage, ToolHistory } from './models.mts';
import { byteLength } from './ai-owner.mts';
import type { AiOwner, FileIdentity } from './ai-owner.mts';
import { Aborted } from './scheme-values.mts';
import type { SchemeGen } from './threads.mts';

type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
type Define = (name: string, args: string, doc: string, fn: (argv: SchemeValue[]) => SchemeValue,
  gen?: (argv: SchemeValue[]) => SchemeGen) => void;
type Check = () => void;
type SnapshotSource = (source: SchemeValue, historical?: boolean) => { file: string | null; valid: boolean } | null;
type Approve = (recipient: string, files: string[], preview?: string) => Gen<boolean>;
type Direction = 'send' | 'receive';
type Message = { role: 'user' | 'assistant' | 'system'; content: string; source: SchemeValue; direct: boolean; toolHistory?: ToolHistory };
type Project = FileIdentity & { input: string };
type Scope = { backend: Backend; endpoint: string; recipient: string | null; project: Project | false | null };
type Rule = { input: string; canonical: string | null; allow: string[][]; deny: string[][] };

const MAX_MESSAGES = 1024, MAX_HOOKS = 256, MAX_SOURCES = 1024, MAX_RULES = 256;
const SECRET_NAME = /^(?:\.env(?:\..*)?|\.ssh|\.gnupg|\.git|\.aws|\.azure|\.kube|\.docker|\.codex|\.npmrc|\.netrc|_netrc|\.pypirc|\.git-credentials|\.vault-token|\.authinfo(?:\.gpg)?|(?:[._-])?(?:credentials?|secrets?)(?:[._-].*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?)$/i;
const SECRET_SUFFIX = /(?:\.(?:pem|key|p12|pfx|pkcs12|keystore|jks|tfstate)|[_-]credentials\.json)$/i;
const SOURCE_ID = /^source-[1-9]\d*$/;
const BEFORE_REQUEST = 'ai-before-request-hook', BEFORE_TRANSPORT = 'ai-transport-before-hook', AFTER_TRANSPORT = 'ai-transport-after-hook';

// Project-relative globs: * and ? match within a component; a ** component spans
// zero or more components. The same grammar matches dotfiles for allows and denies.
function matchComponent(pattern: string, value: string): boolean {
  let p = 0, v = 0, star = -1, retry = 0;
  while (v < value.length) {
    if (pattern[p] === '*') { star = p++; retry = v; }
    else if (pattern[p] === '?' || pattern[p] === value[v]) { p++; v++; }
    else if (star >= 0) { p = star + 1; v = ++retry; }
    else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

function matchPath(pattern: string[], value: string[]): boolean {
  let p = 0, v = 0, star = -1, retry = 0;
  while (v < value.length) {
    if (pattern[p] === '**') { star = p++; retry = v; }
    else if (p < pattern.length && matchComponent(pattern[p], value[v])) { p++; v++; }
    else if (star >= 0) { p = star + 1; v = ++retry; }
    else return false;
  }
  while (pattern[p] === '**') p++;
  return p === pattern.length;
}

export function installAiContext(server: AiOwner, D: Define) {
  const { L, files, isLoopback, recipient: recipientOf } = server, { S } = L;
  const { identity, relative } = files;
  const sameIdentity = (a: FileIdentity | null, b: FileIdentity) => a !== null && a.file === b.file && a.key === b.key;
  const intern = (name: string) => S.intern(name);
  const alist = (rows: [string, SchemeValue][]) => S.listOf(rows.map(([key, value]) => S.cons(intern(key), value)));
  const error = (message: string) => new S.SchemeError('user-error', message, []);
  const refused = (reason: string) => error(`AI request refused: ${reason}`);
  const scopes = new WeakMap<object, Scope>();
  const externalRecipients = new WeakMap<object, string>();
  const groups = new WeakMap<object, SchemeValue[]>();
  const derived = new WeakSet<object>();
  const ids = new WeakMap<object, string>();
  // Explicit prompts are valid for one backend, role and exact text. A
  // current-buffer file prompt additionally requires interactive disclosure.
  const prompts = new WeakMap<object, { backend: Backend; endpoint: string; role: string; text: string; check: Check; file: string | null }>();
  function promptSource(backend: Backend, role: string, text: string, check: Check, file: string | null = null) {
    const source = Object.freeze({ __print: () => '#<ai-prompt>' });
    prompts.set(source, { backend, endpoint: backend.endpoint, role, text, check, file });
    return source;
  }
  const captures = new WeakMap<object, Message[]>();
  const unavailable = intern('ai-unavailable-source');
  const localHistory = intern('ai-history-source');
  let sourceId = 0;

  const audit = (decision: 'allow' | 'deny', sourceIds: string[]) =>
    server.log.info('ai', { event: 'disclosure', decision, sourceIds });
  function idOf(source: SchemeValue): string {
    if (!source || typeof source !== 'object') return 'unknown';
    let id = ids.get(source);
    if (id === undefined) { id = `source-${++sourceId}`; ids.set(source, id); }
    return id;
  }

  // S.arr does not bound/cycle-check arbitrarily mutated Scheme lists.
  function list(value: SchemeValue, who: string, limit: number, visit: (item: SchemeValue) => void): void {
    let length = 0;
    while (value instanceof S.Pair) {
      if (++length > limit) throw error(`${who}: exceeded list budget`);
      visit(value.car); value = value.cdr;
    }
    if (value !== S.NIL) throw error(`${who}: expected a proper list`);
  }

  function hookFns(name: string): SchemeValue[] {
    const value = L.get(name);
    if (value instanceof S.Pair) {
      let splice = false;
      list(value, name, MAX_HOOKS, x => { if (x === true) splice = true; });
      if (splice) {
        const defaults = L.hooking.defaultValue(name);
        if (defaults !== value && defaults instanceof S.Pair) list(defaults, name, MAX_HOOKS, () => {});
      }
    }
    const hooks = L.hookFns(name);
    if (hooks.length > MAX_HOOKS) throw error(`${name}: exceeded hook budget`);
    return hooks;
  }

  function readMessages(value: SchemeValue, who: string, previous?: Map<object, Message>): Message[] {
    const messages: Message[] = [];
    let bytes = 0;
    list(value, who, MAX_MESSAGES, item => {
      let role: SchemeValue, content: SchemeValue, source: SchemeValue;
      let seen = 0;
      list(item, who, 3, p => {
        if (!(p instanceof S.Pair)) throw error(`${who}: expected an ai-message alist`);
        switch (p.car) {
          case intern('role'): role = p.cdr instanceof S.Sym ? p.cdr.name : p.cdr; seen |= 1; break;
          case intern('text'): content = p.cdr; seen |= 2; break;
          case intern('source'): source = p.cdr; seen |= 4; break;
          default: throw error(`${who}: expected role, text and source fields`);
        }
      });
      if (seen !== 7 || (role !== 'user' && role !== 'system' && role !== 'assistant') || typeof content !== 'string')
        throw error(`${who}: expected an ai-message with a valid role and text`);
      const toolHistory = toolHistoryOf(source);
      if (toolHistory && (role !== 'assistant' || content !== toolHistory.text))
        throw error(`${who}: an annotated tool history message must be kept unchanged or removed`);
      bytes += toolHistory ? toolHistory.bytes : byteLength(content);
      if (bytes > MAX_PROMPT_BYTES) throw error(`${who}: exceeded message byte budget`);
      const old = previous?.get(item);
      const direct = source === false && (previous ? !!old && old.role === role && old.content === content : !derived.has(item));
      messages.push({ role, content, source, direct, toolHistory });
    });
    return messages;
  }

  // Only the exact unchanged messages offered to a stage retain direct origin.
  // Copies also keep mutations inside callbacks from changing the request inputs or log.
  function expose(messages: Message[], direct?: Map<object, Message>): SchemeValue {
    return S.listOf(messages.map(message => {
      const { role, content, source } = message;
      const provenance = !direct && !message.direct && source === false ? unavailable : source;
      const value = alist([['role', intern(role)], ['text', content], ['source', provenance]]);
      if (message.direct) direct?.set(value, message);
      else derived.add(value);
      return value;
    }));
  }

  function control(e: unknown): boolean {
    return e instanceof Aborted || e instanceof S.Unwind || e instanceof S.Interrupt;
  }

  function* stage(proc: SchemeValue, messages: Message[], scope: SchemeValue, who: string, check: Check, hook: boolean): Gen<Message[]> {
    check();
    const direct = new Map<object, Message>(), input = expose(messages, direct);
    let result: SchemeValue;
    try { result = yield* S.applyG(L.toFn(proc), [input, scope]); }
    catch (e) {
      check();
      if (control(e)) throw e;
      throw error(`${who}: procedure failed`);
    }
    check();
    return hook && result === false ? messages : readMessages(result, who, direct);
  }

  function capture(messages: SchemeValue, who = 'ai-request'): SchemeValue {
    const handle = {};
    try { captures.set(handle, readMessages(messages, who)); }
    catch (e) { audit('deny', []); throw e; }
    return handle;
  }

  function* transform(messages: SchemeValue, transforms: SchemeValue, scope: SchemeValue, check: Check): Gen<Message[]> {
    check();
    let current = captures.get(messages) ?? readMessages(messages, 'ai-context');
    const procs: SchemeValue[] = [];
    if (transforms !== false && transforms !== undefined) list(transforms, 'ai-context transforms', MAX_HOOKS, x => procs.push(x));
    for (const proc of procs) current = yield* stage(proc, current, scope, 'ai-context', check, false);
    return current;
  }

  function externalScope(recipient: string, session: SchemeValue) {
    const value = alist([['backend', 'external'], ['recipient', recipient], ['session', session],
      ['project', false], ['allowed-resources', S.NIL]]);
    for (let p = value; p instanceof S.Pair; p = p.cdr) { Object.freeze(p.car); Object.freeze(p); }
    externalRecipients.set(value, recipient);
    return value;
  }

  // ACP has no Edwin file capabilities. The only input is the exact typed turn
  // or an independently reviewed export; a request hook can remove/veto, not add to it.
  function* prepareExternal(message: SchemeValue, scope: SchemeValue, check: Check): Gen<string> {
    try {
      let current = readMessages(S.listOf([message]), 'external AI prompt');
      const original = current[0];
      if (original.role !== 'user' || !original.direct || !original.content.trim())
        throw refused('external agents need a newly typed text prompt');
      for (const hook of hookFns(BEFORE_REQUEST)) current = yield* stage(hook, current, scope, BEFORE_REQUEST, check, true);
      if (current.length !== 1 || current[0].role !== 'user' || !current[0].direct || current[0].content !== original.content)
        throw refused('external agents only receive the exact authorized text');
      audit('allow', []);
      return original.content;
    } catch (e) { audit('deny', []); throw e; }
  }

  function scope(backend: Backend, project: SchemeValue, session: SchemeValue, resources: SchemeValue = S.NIL): SchemeValue {
    const endpoint = backend.endpoint, recipient = recipientOf(endpoint);
    const root = typeof project === 'string' ? identity(project, true) : null;
    const value = alist([['backend', backend.name], ['project', root?.file ?? false], ['recipient', recipient ?? false],
      ['session', session], ['allowed-resources', resources]]);
    scopes.set(value, { backend, endpoint, recipient, project: root ? { ...root, input: project } : L.absent(project) ? false : null });
    // The scope fields are facts, not a mechanism for rewriting the recipient or grant.
    for (let p = value; p instanceof S.Pair; p = p.cdr) { Object.freeze(p.car); Object.freeze(p); }
    return value;
  }

  function checkScope(value: SchemeValue): Scope & { recipient: string; project: Project | false } {
    const s = scopes.get(value);
    if (!s || s.recipient === null || s.project === null) throw refused('invalid disclosure scope');
    if (s.endpoint !== s.backend.endpoint || (s.project && !sameIdentity(identity(s.project.input, true), s.project)))
      throw refused('recipient or project changed');
    return s as Scope & { recipient: string; project: Project | false };
  }

  const configIdentity = () => files.config ? identity(files.config, false) : null;
  function identifySourceFile(file: string, config: FileIdentity | null): FileIdentity {
    const protectedPath = (p: string) => /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(p)
      || p.split(/[/\\]/).some(part => SECRET_NAME.test(part) || SECRET_SUFFIX.test(part))
      || files.protected(p);
    if (!files.absolute(file)) throw refused('context source is not an absolute local file');
    const absolute = files.resolve(file);
    if (protectedPath(file) || absolute !== file && protectedPath(absolute)) throw refused('context source is a protected file');
    const target = identity(file, false);
    if (!target) throw refused('context source is not an existing local file');
    if (target.file !== absolute && target.file !== file && protectedPath(target.file))
      throw refused('context source is a protected file');
    try { files.checkNamed(target.file); }
    catch { throw refused('context source is a protected file'); }
    if (config && (config.file === target.file || config.key === target.key))
      throw refused('context source is a protected file');
    return target;
  }

  function checkSourceFile(file: string | null): string | null {
    if (file === null) return null;
    try { return identifySourceFile(file, configIdentity()).file; }
    catch (e) { audit('deny', []); throw e; }
  }

  function fileRules(value: SchemeValue): Rule[] {
    const rules: Rule[] = [];
    if (L.absent(value)) return rules;
    const bad = () => refused('invalid backend file rules');
    let patternCount = 0;
    list(value, 'AI file rules', MAX_RULES, item => {
      let root: string | undefined, a: string[][] | undefined, d: string[][] | undefined;
      const patterns = (input: SchemeValue): string[][] => {
        const out: string[][] = [];
        list(input, 'AI file rule patterns', MAX_RULES, glob => {
          if (++patternCount > MAX_RULES || typeof glob !== 'string' || glob.length > 512 || /[\\:[\]{}()!\x00-\x1f\x7f]/.test(glob)) throw bad();
          const parts = glob.split('/');
          if (parts.some(p => !p || p === '.' || p === '..' || p !== '**' && p.includes('**'))) throw bad();
          out.push(parts);
        });
        return out;
      };
      list(item, 'AI file rule', 3, field => {
        if (!(field instanceof S.Pair)) throw bad();
        if (field.car === intern('project') && root === undefined && typeof field.cdr === 'string' && files.absolute(field.cdr)) root = field.cdr;
        else if (field.car === intern('allow') && a === undefined) a = patterns(field.cdr);
        else if (field.car === intern('deny') && d === undefined) d = patterns(field.cdr);
        else throw bad();
      });
      if (root === undefined) throw bad();
      if (a?.length || d?.length) {
        const input = files.resolve(root), canonical = identity(root, true)?.file ?? null;
        // A rule's alias can only restrict grants, not move them.
        rules.push({ input, canonical, allow: input === canonical ? a ?? [] : [], deny: d ?? [] });
      }
    });
    return rules;
  }

  // Legacy interactive commands have no separate project argument. A
  // canonical allow rule can supply it; a directory prefix alone cannot.
  function legacyProject(backend: Backend, file: string): string | false {
    let best: string | false = false;
    for (const { canonical, allow } of fileRules(backend.fileRules)) {
      if (!canonical || !allow.length || best && best.length >= canonical.length) continue;
      const name = relative(file, canonical);
      if (name && allow.some(glob => matchPath(glob, name.split('/')))) best = canonical;
    }
    return best;
  }

  function checkRules(file: string, target: FileIdentity, project: Project | false, rules: Rule[], remote: boolean) {
    if (project && !relative(target.file, project.file)) throw refused('context file is outside the project');
    if (remote && !project) throw refused('remote file context needs an explicit project');
    let granted = !remote;
    const input = files.resolve(file);
    const matches = (globs: string[][], name: string | null) =>
      !!name && globs.some(glob => matchPath(glob, name.split('/')));
    for (const rule of rules) {
      const real = rule.canonical && relative(target.file, rule.canonical);
      const scoped = project && project.file === rule.canonical;
      if (rule.deny.length && (matches(rule.deny, real) || matches(rule.deny, relative(input, rule.input))
          || (rule.canonical && matches(rule.deny, relative(input, rule.canonical)))
          || (project && scoped && matches(rule.deny, relative(input, files.resolve(project.input))))))
        throw refused('context file denied by backend rules');
      if (!granted && scoped && matches(rule.allow, real)) granted = true;
    }
    if (!granted) throw refused('context file is not granted to this recipient');
  }

  function checkLocalToolFile(scope: SchemeValue, file: string): string {
    const s = checkScope(scope);
    if (!isLoopback(s.endpoint)) throw refused('editor tools require loopback');
    const target = identifySourceFile(file, configIdentity());
    checkRules(file, target, s.project, fileRules(s.backend.fileRules), false);
    return target.file;
  }

  function* prepare(messages: SchemeValue, transforms: SchemeValue, value: SchemeValue, backend: Backend,
      snapshotSource: SnapshotSource, check: Check, approve?: Approve,
      infillSource?: SchemeValue): Gen<{ messages: ChatMessage[]; sourceIds: string[]; recheck(): void }> {
    let sourceIds: string[] = [];
    try {
      let current = yield* transform(messages, transforms, value, check);
      for (const hook of hookFns(BEFORE_REQUEST)) current = yield* stage(hook, current, value, BEFORE_REQUEST, check, true);
      if (!current.length && infillSource === undefined) throw refused('no messages');
      const s = scopes.get(value), remote = !isLoopback(backend.endpoint);
      const sources = new Map<SchemeValue, { grouped: boolean; historical: boolean }>();
      const usedGroups = new Set<object>();
      const usedToolGroups = new Set<SchemeValue>();
      const addSource = (source: SchemeValue, historical: boolean) => {
        if (source === false || historical && source === intern('ai-brain-memory-source')) return;
        const set = groups.get(source);
        if (set && !historical) {
          if (usedGroups.has(source)) return;
          usedGroups.add(source);
        }
        for (const member of set ?? [source]) {
          const prior = sources.get(member);
          sources.set(member, { grouped: !!set || prior?.grouped === true, historical: historical && (prior?.historical ?? true) });
        }
        if (sources.size > MAX_SOURCES) throw refused('exceeded source budget');
      };
      // Infill prefix/suffix are outside the message transforms and retain their source.
      if (infillSource !== undefined) addSource(infillSource, false);
      for (const message of current) {
        if (message.toolHistory) {
          if (remote) throw refused('tool history is loopback-only');
          if (usedToolGroups.has(message.source)) throw refused('duplicate tool history group');
          usedToolGroups.add(message.source);
          for (const result of message.toolHistory.results) addSource(result.source, true);
          continue;
        }
        const prompt = prompts.get(message.source);
        if (prompt && (prompt.backend !== backend || prompt.endpoint !== backend.endpoint ||
            prompt.role !== message.role || prompt.text !== message.content))
          throw refused('the prompt or its recipient changed');
        addSource(message.source, false);
      }
      sourceIds = [...new Set(Array.from(sources.keys(), idOf))];
      for (const message of current) {
        if (message.source === false && (!message.direct || remote && message.role !== 'user'))
          throw refused(remote ? 'remote recipients only receive unchanged unsourced user prompts or approved file context' : 'derived context needs explicit sources');
      }
      if (!s || s.backend !== backend || s.recipient === null || s.project === null) throw refused('invalid disclosure scope');
      const { project, recipient } = s;
      const validated = new Map<SchemeValue, FileIdentity | null>();
      const explicitFile = current.some(m => prompts.get(m.source)?.file);

      const verify = (recheck: boolean) => {
        check();
        checkScope(value);
        if (!sources.size) return;
        const rules = fileRules(backend.fileRules);
        const config = configIdentity();
        for (const [source, flags] of sources) {
          const prompt = prompts.get(source);
          if (prompt) {
            if (flags.grouped || flags.historical) throw refused('a prompt cannot authorize other context');
            prompt.check();
            if (prompt.file) {
              if (rules.length || project) throw refused('configured file rules require a project source');
              const target = identifySourceFile(prompt.file, config);
              if (recheck && !sameIdentity(validated.get(source)!, target)) throw refused('file changed during approval');
              validated.set(source, target);
            }
            continue;
          }
          const snap = snapshotSource(source, flags.historical);
          let target: FileIdentity | null = null;
          if (!snap) {
            if (flags.grouped || flags.historical || remote || (project && source !== localHistory) || !(source instanceof S.Sym) || source === unavailable)
              throw refused('unknown context source');
          } else {
            if (!snap.valid) throw refused('snapshot source changed or was closed');
            if (snap.file !== null) {
              target = identifySourceFile(snap.file, config);
              checkRules(snap.file, target, project, rules, remote);
            } else if (remote || project) throw refused('context source is not a file in the project');
          }
          if (recheck) {
            const prior = validated.get(source)!;
            if (prior === null ? target !== null : !sameIdentity(target, prior)) throw refused('context file changed during approval');
          } else validated.set(source, target);
        }
      };
      verify(false);
      if (remote && validated.size) {
        const files = [...new Set(Array.from(validated.values(), target => target!.file))].sort();
        if (!approve) throw refused('file disclosure needs approval in the calling frame');
        const preview = explicitFile
          ? current.map(m => m.role + ': ' + JSON.stringify(m.content)).join('\n\n') : undefined;
        if (preview && byteLength(preview) > 120 * 1024) throw refused('prompt too large for review. Select a smaller passage');
        const approved = yield* approve(recipient, files, preview);
        check();
        if (approved !== true) throw refused('file disclosure was not approved in the calling frame');
        verify(true);
      }
      audit('allow', sourceIds);
      return { messages: current.map(({ role, content, toolHistory }) => ({ role, content, toolHistory })), sourceIds, recheck() {
        try { verify(true); }
        catch (e) { audit('deny', sourceIds); throw e; }
      } };
    } catch (e) { audit('deny', sourceIds); throw e; }
  }

  function redactedEnvelope(envelope: Readonly<Record<string, unknown>>): SchemeValue {
    const fields: [string, SchemeValue][] = [];
    for (const [key, js] of [['request-id', 'requestId'], ['message-count', 'messageCount'], ['tool-count', 'toolCount']] as const) {
      const value = envelope[key] ?? envelope[js];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) fields.push([key, value]);
    }
    const sources = envelope['source-ids'] ?? envelope.sourceIds;
    if (Array.isArray(sources)) fields.push(['source-ids', S.listOf(sources.slice(0, MAX_SOURCES)
      .filter(id => typeof id === 'string' && (SOURCE_ID.test(id) || id === 'unknown')))]);
    return alist(fields);
  }

  function* transport(value: SchemeValue, direction: Direction, envelope: Readonly<Record<string, unknown>>,
      outcome: string | null, check: Check): Gen<void> {
    const name = outcome === null ? BEFORE_TRANSPORT : AFTER_TRANSPORT;
    const guard = outcome === null && direction === 'send';
    const recipient = scopes.get(value)?.recipient ?? externalRecipients.get(value);
    const observerFailed = () => {
      server.log.warn('ai', { event: 'transport hook failed', hook: name, direction });
      const client = server.threads.current?.client;
      if (client?.kind === 'frame' && !client.closed) client.send({ t: 'msg', level: 'warn', text: `${name} failed; transport was not changed` });
    };
    const status = outcome === null ? null : intern(/^[a-z][a-z0-9-]{0,31}$/.test(outcome) ? outcome : 'unknown');
    check();
    if (!recipient && guard) throw refused('invalid transport scope');
    let hooks: SchemeValue[];
    try { hooks = hookFns(name); }
    catch (e) {
      if (control(e)) throw e;
      if (guard) throw refused(`${name} is invalid`);
      observerFailed(); return;
    }
    for (const hook of hooks) {
      let result: SchemeValue;
      try {
        const args = [recipient ?? false, intern(direction), redactedEnvelope(envelope)];
        if (status !== null) args.push(status);
        result = yield* S.applyG(L.toFn(hook), args);
      } catch (e) {
        check();
        if (control(e)) throw e;
        if (guard) throw refused(`${name} failed`);
        observerFailed(); continue;
      }
      check();
      if (guard && result instanceof S.Pair && result.car === intern('deny')) throw refused(`${name} denied the send`);
    }
  }

  D('ai-context', 'messages transforms scope', 'Apply TRANSFORMS left to right as (transform messages scope), without sending. Keep unchanged message objects to preserve direct input. Mark new or modified context with every source ai-region snapshot (use ai-sources to combine). Results without required provenance are marked unavailable and cannot be sent.',
    () => { throw error('ai-context: cannot run here'); }, function* ([messages, transforms, value]) {
      return expose(yield* transform(messages, transforms, value, () => {}));
    });
  D('ai-sources', 'first &rest rest', 'Combine ai-region snapshots as opaque provenance for derived text. Include every contributing snapshot; disclosure requires all of them to be live and allowed.',
    sources => {
      if (!sources.length || sources.length > MAX_SOURCES) throw error('ai-sources: invalid source count');
      const handle = Object.freeze({ __print: () => '#<ai-sources>' });
      groups.set(handle, sources);
      return handle;
    });
  L.defvar(BEFORE_REQUEST, S.NIL, 'Guard (messages scope) after transforms. Return replacement ai-message alists or #f. Preserve unchanged messages and attach every contributing ai-region snapshot to derived context; an error refuses the request.');
  L.defvar(BEFORE_TRANSPORT, S.NIL, 'Observe (recipient direction redacted-envelope) before transport. Return (deny reason) to veto a send; errors fail a send closed. Receive returns are ignored.');
  L.defvar(AFTER_TRANSPORT, S.NIL, 'Observe (recipient direction redacted-envelope outcome) after transport. Returns are ignored and observer errors are reported without changing the outcome.');

  return {
    scope, checkScope, promptSource, capture, prepare, externalScope, prepareExternal, checkSourceFile, checkLocalToolFile, legacyProject,
    *transportBefore(value: SchemeValue, direction: Direction, envelope: Readonly<Record<string, unknown>>, check: Check): Gen<void> {
      yield* transport(value, direction, envelope, null, check);
    },
    *transportAfter(value: SchemeValue, direction: Direction, envelope: Readonly<Record<string, unknown>>, outcome: string, check: Check): Gen<void> {
      yield* transport(value, direction, envelope, outcome, check);
    },
  };
}
