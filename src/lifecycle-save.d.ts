interface EdHooks {
  /** Issue a frame- and version-bound server review, without dispatching a save. */
  prepareReviewedSave?(buffer: EdBuffer, ctx: EdLifecycleContext): Promise<{
    write(check: () => void): Promise<boolean>;
  }>;
}
interface EdApi {
  noteStoredFile(b: EdBuffer, name: string): void;
}
