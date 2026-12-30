// Which files a model may be shown, and the hooks around each request to one.
import type { SchemeValue } from './main.mts';
import type { Backend } from './models.mts';
import { control } from './ai-owner.mts';
import type { AiClient, AiOwner, FileIdentity } from './ai-owner.mts';

type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
type Rule = { roots: string[]; allow: string[][]; deny: string[][] };
export type RoundEnvelope = { id: number; messages: number; tools: number };

const SECRET_NAME = /^(?:\.env(?:\..*)?|\.ssh|\.gnupg|\.git|\.aws|\.azure|\.kube|\.docker|\.codex|\.npmrc|\.netrc|_netrc|\.pypirc|\.git-credentials|\.vault-token|\.authinfo(?:\.gpg)?|(?:[._-])?(?:credentials?|secrets?)(?:[._-].*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?)$/i;
const SECRET_SUFFIX = /(?:\.(?:pem|key|p12|pfx|pkcs12|keystore|jks|tfstate)|[_-]credentials\.json)$/i;
const BEFORE_TRANSPORT = 'ai-transport-before-hook', AFTER_TRANSPORT = 'ai-transport-after-hook';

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

export function installAiContext(server: AiOwner) {
  const { L, files } = server, { S } = L;
  const { identity, relative } = files;
  const intern = (name: string) => S.intern(name);
  const refused = (reason: string) => new S.SchemeError('user-error', `AI request refused: ${reason}`, []);

  /* Whatever name leads to it, a file with secrets is not shown to a model. */
  function identify(file: string): FileIdentity {
    const protectedPath = (p: string) => /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(p)
      || p.split(/[/\\]/).some(part => SECRET_NAME.test(part) || SECRET_SUFFIX.test(part))
      || files.protected(p);
    const secret = () => refused('that is a protected file');
    if (!files.absolute(file)) throw refused('not an absolute local file');
    if (protectedPath(file) || protectedPath(files.resolve(file))) throw secret();
    const target = identity(file, false), config = files.config ? identity(files.config, false) : null;
    if (!target) throw refused('not an existing local file');
    if (protectedPath(target.file) || config && (config.file === target.file || config.key === target.key)) throw secret();
    try { files.checkNamed(target.file); } catch { throw secret(); }
    return target;
  }

  function fileRules(value: SchemeValue): Rule[] {
    const bad = () => refused('invalid backend file rules');
    const list = (v: SchemeValue): SchemeValue[] => { if (!S.isList(v)) throw bad(); return S.arr(v); };
    const patterns = (input: SchemeValue) => list(input).map(glob => {
      if (typeof glob !== 'string' || glob.length > 512 || /[\\:[\]{}()!\x00-\x1f\x7f]/.test(glob)) throw bad();
      const parts = glob.split('/');
      if (parts.some(p => !p || p === '.' || p === '..' || p !== '**' && p.includes('**'))) throw bad();
      return parts;
    });
    return L.absent(value) ? [] : list(value).map(rule => {
      let root: string | undefined, allow: string[][] = [], deny: string[][] = [];
      for (const field of list(rule)) {
        const key = field instanceof S.Pair && field.car instanceof S.Sym && field.car.name;
        if (key === 'project' && typeof field.cdr === 'string' && files.absolute(field.cdr)) root = field.cdr;
        else if (key === 'allow') allow = patterns(field.cdr);
        else if (key === 'deny') deny = patterns(field.cdr);
        else throw bad();
      }
      if (root === undefined) throw bad();
      const real = identity(root, true)?.file;
      return { roots: [files.resolve(root), ...(real ? [real] : [])], allow, deny };
    });
  }

  /* The file behind the name FILE, when BACKEND may see it. A deny rule always holds; once there are allow rules
     only what one of them names is shown. */
  function checkFile(backend: Backend, file: string): string {
    const target = identify(file), rules = fileRules(backend.fileRules as SchemeValue);
    const matches = ({ roots }: Rule, globs: string[][], names: string[]) => names.some(name => roots.some(root => {
      const inside = relative(name, root);
      return inside !== null && globs.some(glob => matchPath(glob, inside.split('/')));
    }));
    if (rules.some(rule => matches(rule, rule.deny, [target.file, files.resolve(file)]))
        || rules.some(rule => rule.allow.length) && !rules.some(rule => matches(rule, rule.allow, [target.file])))
      throw refused(`the file rules of ${backend.name} keep that file from it`);
    return target.file;
  }

  /* Run the hooks before (OUTCOME null) or after a send or an answer. Only those before a send can stop it. */
  function* transport(client: AiClient, backend: Backend, direction: 'send' | 'receive', envelope: RoundEnvelope, outcome: string | null): Gen<void> {
    const name = outcome === null ? BEFORE_TRANSPORT : AFTER_TRANSPORT, guard = outcome === null && direction === 'send';
    const row = (key: string, value: number) => S.cons(intern(key), value);
    for (const hook of L.hookFns(name)) {
      let answer: SchemeValue;
      try {
        answer = yield* S.applyG(L.toFn(hook), [server.recipient(backend.endpoint) ?? false, intern(direction), S.listOf([
          row('request-id', envelope.id), row('message-count', envelope.messages), row('tool-count', envelope.tools),
        ]), ...(outcome === null ? [] : [intern(outcome)])]);
      } catch (e) {
        if (control(S, e)) throw e;
        if (guard) throw refused(`${name} failed`);
        server.log.warn('ai', { event: 'transport hook failed', hook: name, direction });
        client.send({ t: 'msg', level: 'warn', text: `${name} failed; the request goes on` });
        continue;
      }
      if (guard && answer instanceof S.Pair && answer.car === intern('deny')) throw refused(`${name} denied the send`);
    }
  }

  L.defvar(BEFORE_TRANSPORT, S.NIL, 'Procedures (recipient direction envelope), run on the editor owner before each send and each answer. The envelope has counts, no text. (deny reason) stops a send, as does an error.');
  L.defvar(AFTER_TRANSPORT, S.NIL, 'Procedures (recipient direction envelope outcome), run on the editor owner after each send and each answer. What they return is ignored.');
  return { checkFile, transport };
}
