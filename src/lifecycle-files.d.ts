interface EdHooks {
  /** Checked publication is pending; CURRENT still identifies the immutable revision sent. */
  localSavePending?(buffer: EdBuffer, current: () => boolean, result: Promise<void>): void;
  /** FILE is about to be written in place: a crash meanwhile leaves part of the text there. */
  localWriteInPlace?(buffer: EdBuffer, file: string, stamp: string | null): void;
}
interface EdHostFiles {
  /** Inspect the opened target off-thread. The hint never substitutes for the writer's exact-byte check. */
  diskStateAsync?(name: string, baseline?: EdDiskFileRevision, register?: EdRegisterCancel, strict?: boolean): Promise<EdDiskRevision>;
  /** ROPE is an immutable fork. CHECK can revoke the save until submission, not after publication. BEFORE_IN_PLACE is
      called before the first byte of a file that cannot be replaced (it has links, or an owner a new one cannot have). */
  writeCheckedAsync?(name: string, rope: Rope, format: EdFileFormat | undefined, expected: EdWritableDiskRevision,
    allowReadOnly: boolean, check: () => void, beforeInPlace?: () => void): Promise<EdDiskFileRevision>;
}
type EdDiskReply<T> = (...args: [value: T, error: null] | [value: null, error: Error & { published?: boolean; inPlace?: boolean }]) => void;
interface EdNatives {
  /** Publish a retained history in ROOT under its lease, off-thread. PREFIX moves out and comes back with REPLY.
      No error and no stamp: another editor has the lease. An error with a stamp: written, but old records remain. */
  writeHistoryRecord(root: string, path: string, stamp: string | null, prefix: Uint8Array, tail: string,
    reply: (error: string | null, stamp: string | null, prefix?: Uint8Array) => void): number;
  diskStateAsync(path: string, reply: EdDiskReply<EdDiskRevision>, excluded?: string, baseline?: EdDiskFileRevision, strict?: boolean): number;
  /** Consumes the supplied view(s)' backing stores. Dispatch is the point of no cancellation. Without IN_PLACE a file
      that can only be written so is left as it is, and the error says inPlace. */
  writeCheckedDiskAsync(path: string, bytes: Uint8Array | Uint8Array[], expected: EdWritableDiskRevision,
    allowReadOnly: boolean, reply: EdDiskReply<EdDiskFileRevision>, excluded?: string, inPlace?: boolean): number;
}
interface Rope { cr: number[] }
interface EdNativeHostModule {
  encodeFile(immutable: Rope, format: EdFileFormat | undefined, check: () => void): Promise<Uint8Array[]>;
  decodeFile(bytes: Uint8Array, coding?: EdFileCoding, register?: EdRegisterCancel): Promise<{ rope: Rope; format: EdFileFormat }>;
}
