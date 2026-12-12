interface EdHooks {
  /** A checked write of the current file is pending for this exact buffer revision. */
  localSavePending?(buffer: EdBuffer, result: Promise<void>): void;
}
interface EdHostFiles {
  /** Inspect the opened target off-thread. The hint never substitutes for the writer's exact-byte check. */
  diskStateAsync?(name: string, baseline?: EdDiskFileRevision, register?: EdRegisterCancel): Promise<EdDiskRevision>;
  /** ROPE is an immutable fork. CHECK can revoke the save until submission, not after publication. */
  writeCheckedAsync?(name: string, rope: Rope, format: EdFileFormat | undefined, expected: EdWritableDiskRevision,
    allowReadOnly: boolean, check: () => void): Promise<EdDiskFileRevision>;
}
type EdDiskReply<T> = (...args: [value: T, error: null] | [value: null, error: Error & { published?: boolean }]) => void;
interface EdNatives {
  diskStateAsync(path: string, reply: EdDiskReply<EdDiskRevision>, excluded?: string, baseline?: EdDiskFileRevision): number;
  /** Consumes the supplied view(s)' backing stores. Dispatch is the point of no cancellation. */
  writeCheckedDiskAsync(path: string, bytes: Uint8Array | Uint8Array[], expected: EdWritableDiskRevision,
    allowReadOnly: boolean, reply: EdDiskReply<EdDiskFileRevision>, excluded?: string): number;
}
interface Rope { cr: number[] }
interface EdNativeHostModule {
  encodeFile(immutable: Rope, format: EdFileFormat | undefined, check: () => void): Promise<Uint8Array[]>;
  decodeFile(bytes: Uint8Array, coding?: EdFileCoding, register?: EdRegisterCancel): Promise<{ rope: Rope; format: EdFileFormat }>;
}
