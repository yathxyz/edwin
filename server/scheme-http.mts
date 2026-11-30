import { checkModelUrl, Credential, isLoopbackHost, readCredentialSecret, REQUEST_DEADLINE_MS } from './ai-models.mts';
import type { ModelHttpRequest, ModelHttpResponse, ModelsPlatform, ModelSignal, ModelURL, ProviderModels } from './ai-models.mts';
import type { Lisp, SchemeValue } from './main.mts';
import type { SchemeGen } from './threads.mts';

export const MAX_REDIRECTS = 5;
export const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
// Drop the request's body headers as well as its framing when a redirect drops the body.
export const BODY_HEADERS = ['content-length', 'transfer-encoding', 'content-type', 'content-encoding', 'content-language', 'content-location'];
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export type SchemeHttpHop = Omit<ModelHttpRequest, 'body'> & { body?: string };
interface SchemeHttpPlatform extends Pick<ModelsPlatform, 'parseUrl' | 'byteLength' | 'readCredential'> {
  open(request: SchemeHttpHop): Promise<ModelHttpResponse>;
  cancellation(): { signal: ModelSignal; abort(reason: unknown): void };
}

// Both owners resolve the same kinds of relative reference. The host parser normalizes the
// resulting absolute URL; never let a parser reinterpret a backslash as an authority separator.
function redirectUrl(location: string, from: ModelURL): string | null {
  if (/[\\\p{Cc}\p{Cf}\p{Cs}\s]/u.test(location)) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(location)) return location;
  if (location.startsWith('//')) return from.protocol + location;
  if (location.startsWith('/')) return from.origin + location;
  if (location.startsWith('?')) return from.origin + from.pathname + location;
  if (location.startsWith('#')) return from.href.split('#', 1)[0] + location;
  return from.origin + from.pathname.slice(0, from.pathname.lastIndexOf('/') + 1) + location;
}

export function installSchemeHttp(L: Lisp, models: ProviderModels, platform: SchemeHttpPlatform, where?: 'server') {
  const S = L.S, who = 'http-request';
  const error = (kind: string, message: string, irritants: SchemeValue[] = []) => new S.SchemeError(kind, message, irritants);
  const D = (name: string, args: string, doc: string, fn: (args: SchemeValue[]) => SchemeValue, gen?: (args: SchemeValue[]) => SchemeGen) => {
    const proc = L.D(name, args, doc, fn);
    if (where) proc.where = where;
    if (gen) proc.gen = gen;
  };
  const credential = (value: SchemeValue, name: string) => {
    if (!(value instanceof Credential)) throw S.typeErr('credential', value, name);
    return value;
  };
  const parse = (url: string) => platform.parseUrl(url);

  D('credential', 'name', 'The opaque handle for the configured credential file NAME in $CREDENTIALS_DIRECTORY, bound to its origin. Prints as #<credential NAME>; http-request can use it as a request header.',
    ([name]) => models.credential(S.str(name, 'credential')));
  D('credential?', 'x', '#t if X is a credential handle.', ([x]) => x instanceof Credential);
  D('credential-name', 'credential', 'The name of CREDENTIAL (never its contents).', ([c]) => credential(c, 'credential-name').name);
  D('credential-origin', 'credential', 'The origin CREDENTIAL is bound to.', ([c]) => credential(c, 'credential-origin').origin);
  D('credential-available?', 'credential', '#t if the file behind CREDENTIAL is loaded and readable.', ([c]) => models.credentialAvailable(credential(c, 'credential-available?')));
  D('credential-names', '', 'The configured credential names.', () => S.listOf([...models.credentials.keys()]));

  D(who, 'url [:method m] [:headers alist] [:body string] [:credential c] [:credential-header name] [:timeout secs] [:on-chunk proc]',
    'An HTTPS request (plain http to loopback only); an alist ((status . n) (headers . alist) (body . string) (url . final-url)). A credential is sent only to its own origin, as the header :credential-header (default authorization, with Bearer); a cross-origin redirect fails the request while a credential is attached. With :on-chunk, PROC gets each body chunk as it arrives and body is "".',
    () => { throw error('cannot-block', `${who}: cannot wait here`); },
    function* ([url, ...rest]) {
      const opts: Record<string, SchemeValue> = Object.create(null);
      for (let i = 0; i < rest.length; i += 2) {
        const key = rest[i];
        if (!(key instanceof S.Sym) || key.name[0] !== ':') throw error('wrong-type-argument', `${who}: expected a keyword, got ${S.write(key)}`, [key]);
        if (i + 1 >= rest.length) throw error('wrong-number-of-arguments', `${who}: ${key.name} needs a value`);
        opts[key.name.slice(1)] = rest[i + 1];
      }
      const headers: Record<string, string> = Object.create(null);
      if (opts.headers !== undefined && opts.headers !== false) for (const pair of S.arr(opts.headers)) {
        if (!(pair instanceof S.Pair)) throw error('wrong-type-argument', `${who}: expected an alist`, [opts.headers]);
        const key = pair.car instanceof S.Sym ? pair.car.name : S.str(pair.car, who);
        headers[key.toLowerCase()] = pair.cdr instanceof S.Sym ? pair.cdr.name : typeof pair.cdr === 'string' ? pair.cdr : S.write(pair.cdr);
      }
      const onChunk = opts['on-chunk'] === undefined || opts['on-chunk'] === false ? null : S.proc(opts['on-chunk'], who);
      const timeout = opts.timeout === undefined || opts.timeout === false ? REQUEST_DEADLINE_MS : S.num(opts.timeout, who) * 1000;
      const cred = opts.credential === undefined || opts.credential === false ? null : opts.credential;
      if (cred !== null && !(cred instanceof Credential))
        throw error('wrong-type-argument', `${who}: expected a (credential NAME) handle`);
      const header = (opts['credential-header'] === undefined ? 'authorization' : S.str(opts['credential-header'], who) || 'authorization').toLowerCase();
      let u = checkModelUrl(S.str(url, who), who, parse, error);
      if (cred && u.origin !== cred.origin)
        throw error('credential-origin', `${who}: ${cred.__print()} is bound to ${cred.origin}, not ${u.origin}`, [cred]);
      // A caller-supplied Host must not change the virtual host that receives a credential.
      if (cred && (header === 'host' || headers.host !== undefined))
        throw error('http-error', `${who}: a credential-bearing request cannot override Host`);
      let method = (opts.method === undefined ? 'GET' : (opts.method instanceof S.Sym ? opts.method.name : S.str(opts.method, who)) || 'GET').toUpperCase();
      let body = opts.body === undefined || opts.body === false ? undefined : S.str(opts.body, who);
      if (body !== undefined) headers['content-length'] ??= String(platform.byteLength(body));

      const originalHost = u.host, deadline = timeout === 0 ? Infinity : Date.now() + timeout;
      const ctl = platform.cancellation(), { signal } = ctl;
      const timedOut = () => error('timeout', `the request to ${u.host} passed its deadline`);
      const checkDeadline = () => {
        signal.throwIfAborted();
        if (Date.now() >= deadline) throw timedOut();
      };
      // Do not surface transport exceptions: they may contain request header values.
      const wait = <T,>(p: Promise<T>, action: string) => new S.Block(p.catch(() => {
        checkDeadline();
        throw error('http-error', `${who}: ${action} ${u.host} failed`);
      }), `${who} ${action} ${u.host}`);
      const timer = timeout ? setTimeout(() => ctl.abort(timedOut()), timeout) : undefined;
      try {
        for (let hop = 0; ; hop++) {
          checkDeadline();
          if (cred) {
            const secret = readCredentialSecret(cred.name, platform.readCredential);
            if (secret === null) throw error('user-error', `${who}: ${cred.__print()} is not available: no readable file ${cred.name} in the credentials directory (LoadCredential)`, [cred]);
            headers[header] = header === 'authorization' ? `Bearer ${secret}` : secret;
          }
          const response: ModelHttpResponse = yield wait(platform.open({ url: u.href.split('#', 1)[0], method, headers, body,
            deadline, maxBytes: MAX_RESPONSE_BYTES, fixedLoopback: isLoopbackHost(u.hostname), signal }), 'request to');
          try {
            checkDeadline();
            const location = response.headers.location;
            if (REDIRECT_STATUS.has(response.status) && location) {
              if (hop >= MAX_REDIRECTS) throw error('http-error', `${who}: too many redirects from ${originalHost}`);
              const nextUrl = redirectUrl(location, u);
              let next: ModelURL | null = null;
              try { if (nextUrl) next = parse(nextUrl); } catch { /* Invalid redirect. */ }
              if (!nextUrl || !next) throw error('http-error', `${who}: a redirect from ${u.host} named no valid location`);
              if (cred && next.origin !== u.origin)
                throw error('credential-origin', `${who}: ${u.host} redirected to another origin (${next.host}) while ${cred.__print()} was attached; the request was not followed`, [cred]);
              u = checkModelUrl(nextUrl, who, () => next, error);
              if (response.status === 301 || response.status === 302 || response.status === 303) {
                if (method !== 'GET' && method !== 'HEAD') method = 'GET';
                if (body !== undefined) for (const key of BODY_HEADERS) delete headers[key];
                body = undefined;
              }
              continue;
            }
            let text = '';
            for (;;) {
              const chunk: string | null = yield wait(response.next(), 'reading from');
              checkDeadline();
              if (chunk === null) break;
              if (onChunk) {
                yield* S.applyG(onChunk, [chunk]);
                checkDeadline();
              } else text += chunk;
            }
            return S.listOf([S.cons(S.intern('status'), response.status), S.cons(S.intern('headers'),
              S.listOf(Object.entries(response.headers).map(([k, v]) => S.cons(k, String(v))))), S.cons(S.intern('body'), text), S.cons(S.intern('url'), u.href)]);
          } finally { response.cancel(); }
        }
      } finally {
        clearTimeout(timer);
        // Also interrupts a hop whose headers had not arrived when Scheme unwound.
        ctl.abort(error('cancelled', 'the request was cancelled'));
      }
    });
}
