interface EdHostProc {
  vcProgram?(tool: VcTool): string | null;
  gitView?(common: string, object: string, refs: string, data: string): { path: string; close(): void };
  jjTomlCopy?(text: string): { path: string; close(): void };
  jjView?(repoId: string | null, repoDir: string, workspaceId: string | null, workspaceDir: string): { path: string; close(): void };
}
interface EdNatives {
  vcProgram?(tool: VcTool): string;
  gitViewOpen?(common: string, object: string, refs: string, data: string): string;
  jjTomlCopy?(text: string): string;
  gitViewClose?(path: string): void;
  jjViewOpen?(repoId: string | null, repoDir: string, workspaceId: string | null, workspaceDir: string): string;
  jjViewClose?(path: string): void;
}
