/* Optional source debugging, cooperative evaluation, and safe display. */
interface SchemeSourceBinding { readonly token: number; readonly owner?: string }
interface SchemeSourceOrigin { file?: string | null; line?: number; col?: number; binding?: SchemeSourceBinding }
interface SchemeInputStatus { complete: boolean; empty?: boolean; error?: unknown }
type SchemeStepMode = 'into' | 'over' | 'out' | 'continue';
type SchemeStopReason = 'step' | 'breakpoint' | 'break';
interface SchemeStepPause {
  readonly reason: SchemeStopReason;
  readonly loc: SchemePlainLoc | null;
  readonly proc: SchemeValue;
  readonly depth: number;
  readonly environment: SchemeEnvironment;
  readonly locals: Map<string, SchemeValue>;
  readonly frames: SchemeFrame[];
  step(mode: SchemeStepMode): void;
}
interface SchemeStepper {
  mode: SchemeStepMode;
  readonly stop: SchemeStepPause | null;
}
interface SchemeThreadState {
  stepper?: SchemeStepper;
  /* A foreground command yields for input but uses ordinary host primitives, not blocking variants. */
  slicesOnly?: boolean;
  inCommandQuitCleanup?: boolean; // only during after-thunks unwinding a command-interrupted
  sliceEnd: number;
  interrupted?: boolean;
  unwinding: boolean;
}
interface SchemeApi {
  readAll(src: string, opts: SchemeSourceOrigin): SchemeValue[];
  reader(src: string, opts: SchemeSourceOrigin): SchemeReader;
  readInput(src: string): SchemeInputStatus;
  writePreview(value: SchemeValue, limit?: number): string;
  debugText(value: SchemeValue, limit: number): string;
  debugProcName(value: SchemeValue): string;
  debugParts(value: SchemeValue): Iterable<[string, SchemeValue]>;
  debugVector(value: unknown): value is SchemeValue[];
  createStepper(mode?: SchemeStepMode): SchemeStepper;
  liveErrorMessage(error: unknown, preview?: (value: SchemeValue, limit: number) => string): string;
  withThreadDynamics<T>(source: SchemeThreadState, run: () => SchemeGen<T>): SchemeGen<T>;
  StepPause: SchemeClass<SchemeStepPause>;
  Interrupt: SchemeClass<Error, []>;
  setBreakpoint(name: string, enabled?: boolean): boolean;
  setTrace(name: string, enabled?: boolean): boolean;
}
