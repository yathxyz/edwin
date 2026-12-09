export interface Fixture { text: string; lines: string[] }
export interface Workload {
  name: string;
  ts: string;     // L.CMD or an existing editor command
  scheme: string; // define-command using the shipped primitives
  count: number;  // commands per sample
  prepare(): void;
  check(): void;
}
