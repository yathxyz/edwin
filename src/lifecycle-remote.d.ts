/// <reference path="./buffer-lifecycle.d.ts" />
/// <reference path="./lifecycle-revert.d.ts" />
/// <reference path="./lifecycle-rename.d.ts" />
interface EdRemoteSaveAction {
  question?: string;
  commit(check: () => void): Promise<boolean>;
}
interface EdRemoteFiles {
  prepareSave(b: EdBuffer, name: string, ctx: EdLifecycleContext): Promise<EdRemoteSaveAction>;
  closeBacking?(b: EdBuffer, life: Pick<EdLifecycleContext, 'check' | 'onCancel'>): EdCloseBacking;
}
