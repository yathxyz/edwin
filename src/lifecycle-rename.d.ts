interface EdBuffer {
  /** Shipped source installed on this object at startup (not a disk-file authority). */
  shippedConfig?: string;
}
interface EdHostFiles {
  /** Identity of the pinned parent and final name. Refuses every existing entry, including dangling links. */
  renameDestination?(path: string): string;
  /** Move only the observed regular file, into this exact missing entry; never replace. No byte I/O. */
  renameChecked?(src: string, dst: string, observed: EdDiskFileRevision, destination: string): EdDiskFileRevision;
}
interface EdNatives {
  renameVisitedDisk(dst: string, privatePath: string | null): string;
  renameVisitedDisk(dst: string, privatePath: string | null, src: string, destination: string, parent: string, identity: string, stamp: string,
    content: string, permissions: string, links: number): EdDiskFileRevision;
}
interface EdHooks {
  beforeBufferKill?(buffer: EdBuffer): void;
  fileBufferDirty?(buffer: EdBuffer): boolean | undefined;
  publishTemporaryBuffer?(buffer: EdBuffer): void;
}
interface EdApi {
  closeServerBuffer(buffer: EdBuffer): void;
  retireOwnedBuffer(buffer: EdBuffer, stillOwned: () => boolean): void;
  lifecycleDirty(buffer: EdBuffer): boolean;
}
