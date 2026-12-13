interface EdBrowserLifecycleReceipt {
  readonly revision: string | null;
  readonly binding: string;
  readonly bytes?: Uint8Array;
  /** Revalidate the captured target before installing its captured bytes. */
  verify(): Promise<void>;
  /** Compare and publish once; check includes the generation after sanctioned save hooks. */
  write(bytes: Uint8Array, check: () => void): Promise<string>;
}
interface EdHostAsyncFiles {
  inspectLifecycle?(path: string, read: boolean, ctx: Pick<EdLifecycleContext, 'check' | 'checkBinding' | 'checkPrivateBrowserSave'>): Promise<EdBrowserLifecycleReceipt>;
}
