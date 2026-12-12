interface EdApi {
  newFileBuffer(label: string): EdBuffer;
  /** Transfer this byte view to a decoder worker; the returned rope has its indexes populated. */
  decodeDiskBytes(bytes: Uint8Array, coding?: EdFileCoding, register?: EdRegisterCancel): Promise<{ rope: Rope; format: EdFileFormat }>;
}
interface EdHooks {
  prepareSharedRevert?: EdPrepareBackendRevert;
}
interface EdRemoteFiles {
  prepareRevert?: EdPrepareBackendRevert;
}
type EdPrepareBackendRevert = (b: EdBuffer, coding: EdFileCoding | undefined, ctx: EdLifecycleContext) => Promise<EdLifecycleAction>;
