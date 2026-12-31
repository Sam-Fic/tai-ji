// PiRunnerPort 测试 fake：捕获 run 调用（params + callbacks），手动 settle/fail 推进。

import type { PiRunnerPort } from "../../pi/port.ts";
import type { AgentEvent } from "../../pi/types.ts";
import type { SpawnRunParams, SpawnRunCallbacks, SpawnRunResult } from "../../pi/runner/spawn-runner.ts";
import type { SetModelForwardOutcome } from "../../pi/runner/control-responses.ts";


export class FakeRunnerRun {
  readonly params: SpawnRunParams;
  readonly callbacks: SpawnRunCallbacks;
  private resolve!: (r: SpawnRunResult) => void;
  private reject!: (err: unknown) => void;
  readonly promise: Promise<SpawnRunResult>;

  constructor(params: SpawnRunParams, callbacks: SpawnRunCallbacks, autoRejectOnAbort = false) {
    this.params = params;
    this.callbacks = callbacks;
    this.promise = new Promise<SpawnRunResult>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
    if (autoRejectOnAbort && params.signal !== undefined) {
      params.signal.addEventListener("abort", () => {
        this.reject(new Error(`runner run aborted (signal): ${params.signal?.reason ?? "aborted"}`));
      }, { once: true });
    }
  }

  
  settle(outcome: Partial<SpawnRunResult> = {}): void {
    this.resolve({
      content: "",
      failureKind: undefined,
      turns: 1,
      durationMs: 1,
      success: true,
      error: undefined,
      sessionId: undefined,
      sessionFile: undefined,
      toolCalls: [],
      parsedOutput: undefined,
      usage: undefined,
      ...outcome,
    });
  }

  
  fail(err: unknown): void {
    this.reject(err);
  }

  
  emitEvent(event: AgentEvent): void {
    this.callbacks.onEvent(event);
  }

  
  emitDelta(delta: string): void {
    this.callbacks.onDelta?.(delta);
  }
}


export class FakeRunnerPort implements PiRunnerPort {
  
  readonly runs: FakeRunnerRun[] = [];

  autoRejectOnAbort = false;

  run(params: SpawnRunParams, callbacks: SpawnRunCallbacks): Promise<SpawnRunResult> {
    const captured = new FakeRunnerRun(params, callbacks, this.autoRejectOnAbort);
    this.runs.push(captured);
    return captured.promise;
  }

  async cancel(): Promise<void> {}

  async setModel(): Promise<SetModelForwardOutcome> {
    return { kind: "not-active" };
  }

  steer(): { delivered: boolean; requestId: string; reason?: string } {
    return { delivered: false, requestId: "" };
  }

  listModels(): null {
    return null;
  }

  validateModel(modelRef: string | undefined): { canonicalRef: string } {
    return { canonicalRef: modelRef ?? "" };
  }

  async dispose(): Promise<void> {}
}
