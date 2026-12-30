// A model request holds one of the owner's slots and passes its deadline in one place, for both editor owners.
import { REQUEST_DEADLINE_MS, ROUND_RECEIVE } from './ai-models.mts';
import type { Gate, ModelSignal, RoundResult, RoundStream } from './ai-models.mts';
import { Aborted } from './scheme-values.mts';
import type { Lisp, SchemeValue } from './main.mts';

type Scheme = Lisp['S'];
type Gen<T> = Generator<SchemeValue, T, SchemeValue>;

export function* modelSlotG<T>(S: Scheme, gate: Gate, abort: (reason: unknown) => void,
  run: (deadline: number) => Gen<T>, deadlineMs = REQUEST_DEADLINE_MS): Gen<T> {
  const deadline = Date.now() + deadlineMs, ticket = gate.acquire();
  let acquired = false;
  try { yield new S.Block(ticket.promise, 'a model slot'); acquired = true; }
  finally { if (!acquired) ticket.cancel(); }
  const timeout = () => new S.SchemeError('timeout', 'AI request passed its deadline', []);
  let finished = false, completed = false;
  const finish = (error?: unknown) => {
    if (finished) return;
    finished = true;
    try { abort(error); }
    finally { ticket.cancel(); }
  };
  // A consumer can park between ai-next calls; expire and return the slot while parked.
  const timer = setTimeout(() => finish(timeout()), Math.max(0, deadline - Date.now()));
  timer.unref?.(); // node's handle; native timers are numeric
  try {
    if (Date.now() >= deadline) throw timeout();
    const result = yield* run(deadline);
    completed = true;
    return result;
  } catch (error) { finish(error); throw error; }
  finally {
    clearTimeout(timer);
    if (!finished) finish(completed ? undefined : new Aborted());
  }
}

export function* driveModelRoundG(S: Scheme, round: RoundStream, signal: ModelSignal, beginReceive: () => Gen<void>): Gen<RoundResult> {
  try {
    for (;;) {
      signal.throwIfAborted();
      const event: Awaited<ReturnType<RoundStream['next']>> = yield new S.Block(round.next(), 'an AI provider response');
      signal.throwIfAborted();
      if (event.done) return event.value;
      if (event.value === ROUND_RECEIVE) yield* beginReceive();
      else yield event.value;
    }
  } finally { void round.return(undefined!).catch(() => {}); }
}
