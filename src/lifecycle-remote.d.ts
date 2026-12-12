/// <reference path="./buffer-lifecycle.d.ts" />
/// <reference path="./lifecycle-revert.d.ts" />
interface EdRemoteSaveAction {
  question?: string;
  commit(check: () => void): Promise<boolean>;
}
interface EdRemoteFiles {
  prepareSave(b: EdBuffer, name: string, ctx: EdLifecycleContext): Promise<EdRemoteSaveAction>;
}
