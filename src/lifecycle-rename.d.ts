interface EdBuffer {
  /** Shipped source installed on this object at startup (not a disk-file authority). */
  shippedConfig?: string;
}
type EdDiskRenameOutcome = { revision: EdDiskFileRevision; durabilityWarning?: string };
interface EdHostFiles {
  /** Identity of the pinned parent and final name. Refuses every existing entry, including dangling links. */
  renameDestination?(path: string): string;
  /** Move only the observed regular file, into this exact missing entry; never replace. No byte I/O. */
  renameChecked?(src: string, dst: string, observed: EdDiskFileRevision, destination: string): EdDiskRenameOutcome;
}
interface EdNatives {
  renameVisitedDisk(dst: string, privatePath: string | null): string;
  renameVisitedDisk(dst: string, privatePath: string | null, src: string, destination: string, parent: string, identity: string, stamp: string,
    content: string, permissions: string, links: number): EdDiskRenameOutcome;
}
interface EdHooks {
  /** Rebind local recovery to the moved file's true name and the stamp of the text it was read from (null: no file). */
  localFileRenamed?(buffer: EdBuffer, path: string, stamp: string | null): void;
  beforeBufferKill?(buffer: EdBuffer): void;
  fileBufferDirty?(buffer: EdBuffer): boolean | undefined;
  daemonCloseBacking?(buffer: EdBuffer): EdCloseBacking | undefined;
  publishTemporaryBuffer?(buffer: EdBuffer): void;
}
interface EdCloseBackingReceipt {
  readonly revision: string | null;
  readonly binding?: string;
}
interface EdCloseBacking {
  readonly baseline?: EdCloseBackingReceipt;
  read(): EdCloseBackingReceipt | Promise<EdCloseBackingReceipt>;
}
interface EdApi {
  closeServerBuffer(buffer: EdBuffer): void;
  retireOwnedBuffer(buffer: EdBuffer, stillOwned: () => boolean): void;
  lifecycleDirty(buffer: EdBuffer): boolean;
}
