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
  readonly localsTruncated: boolean;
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
interface SchemeBindingSnapshot { value: SchemeValue }
interface SchemeApi {
  readAll(src: string, opts: SchemeSourceOrigin): SchemeValue[];
  reader(src: string, opts: SchemeSourceOrigin): SchemeReader;
  readInput(src: string): SchemeInputStatus;
  writePreview(value: SchemeValue, limit?: number): string;
  debugText(value: SchemeValue, limit: number): string;
  debugProcName(value: SchemeValue): string;
  aproposBindingSlot(box: SchemeBox | undefined): PropertyDescriptor | undefined;
  defineBindingValue(box: SchemeBox, desc: PropertyDescriptor, peek?: () => SchemeBindingSnapshot | undefined): void;
  trackAproposProcedure(proc: SchemeProcedure): void;
  aproposProcField(proc: Function, key: string): unknown;
  setInteractive(proc: SchemeProcedure, spec: SchemeValue): void;
  debugParts(value: SchemeValue, read?: (object: object, key: PropertyKey) => SchemeValue): Iterable<[string, SchemeValue]>;
  debugRecordName(value: SchemeValue): string | undefined;
  inspectorSlot(object: object, key: PropertyKey): SchemeValue;
  inspectorGetter(value: SchemeValue): (() => SchemeValue) | undefined;
  debugVector(value: unknown): value is SchemeValue[];
  debugLocals(scope: SchemeScope | null, frame: SchemeValue[] | null, bounded?: boolean,
    includeAliases?: boolean): Generator<[string, SchemeValue], boolean>;
  createStepper(mode?: SchemeStepMode): SchemeStepper;
  liveErrorMessage(error: unknown): string;
  liveConditionKind(error: unknown): string | undefined;
  liveConditionIrritants(error: unknown): SchemeValue[] | undefined;
  isUnwind(error: unknown): boolean;
  withThreadDynamics<T>(source: SchemeThreadState, run: () => SchemeGen<T>): SchemeGen<T>;
  StepPause: SchemeClass<SchemeStepPause>;
  Interrupt: SchemeClass<Error, []> & { has(error: unknown): boolean };
  setBreakpoint(name: string, enabled?: boolean): boolean;
  setTrace(name: string, enabled?: boolean): boolean;
}
