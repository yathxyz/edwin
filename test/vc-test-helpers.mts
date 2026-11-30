import { setTimeout } from 'node:timers/promises';

/* The replay gate stays up through its own turn and any microtasks it starts. Wait for its actual release
   before checking that no child escaped or running another command. The abort signal only guards a stuck gate. */
export async function afterReplay(proc: { replaying(): boolean }): Promise<void> {
  const signal = AbortSignal.timeout(20_000);
  while (proc.replaying()) await setTimeout(0, undefined, { signal });
}
