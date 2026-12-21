// workflow-service 单测（默认档：参数形态校验 + 错误映射）+ 集成档（真实 engine 错误映射）。
// 零定时器零 sleep；真 fs 部分 mkdtemp 自建自删 + 集成门控。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import type { WorkflowRunView } from "@taiji/shared/workflow-next";

import {
  INTEGRATION_TESTS_ENABLED,
  INTEGRATION_TESTS_SKIP_REASON,
} from "../../../../../test-guard/integration-gate.ts";
import { IllegalTransitionError, WorkflowOpError } from "../application/errors.ts";
import { RunInvariantError } from "../domain/apply.ts";
import { WorkflowService } from "../application/workflow-service.ts";
import { WorkflowEngine, type StartRunInput } from "../engine/engine.ts";
import { RunLogStoreError } from "../persistence/run-log-store.ts";
import { workflowRunLogPath } from "../persistence/paths.ts";
import { FakeWorkflowPorts } from "./helpers/engine-harness.ts";

const SESSION = "sess-service";
const RUN_ID = "wf-12121212-1212-4121-8121-121212121212";

class ThrowingEngine extends WorkflowEngine {
  error: unknown = new Error("boom");
  override async status(_mainSessionId: string, _runId: string): Promise<WorkflowRunView> {
    throw this.error;
  }
}

function makeThrowingService(error: unknown): WorkflowService {
  const engine = new ThrowingEngine({ ports: new FakeWorkflowPorts("/ws") });
  engine.error = error;
  return new WorkflowService(engine);
}

async function captureOpError(promise: Promise<unknown>): Promise<WorkflowOpError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(WorkflowOpError);
  return caught as WorkflowOpError;
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wf-service-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

describe("WorkflowService 参数形态校验（invalid_params）", () => {
  it("runId 形态非法 → invalid_params（各操作一致）", async () => {
    const service = makeThrowingService(new WorkflowOpError("not_found", "unused"));
    for (const call of [
      () => service.status(SESSION, "bad-id"),
      () => service.stop(SESSION, "wf-not-uuid"),
      () => service.discard(SESSION, "bad"),
      () => service.resume(SESSION, "../escape"),
      () => service.setModel(SESSION, "bad", { provider: "p", modelId: "m" }),
      () => service.redeliverSettlement(SESSION, "bad"),
    ]) {
      const err = await captureOpError(call());
      expect(err.code).toBe("invalid_params");
    }
    let syncCaught: unknown;
    try {
      service.hasLiveWriter(SESSION, "bad");
    } catch (err) {
      syncCaught = err;
    }
    expect(syncCaught).toBeInstanceOf(WorkflowOpError);
    expect((syncCaught as WorkflowOpError).code).toBe("invalid_params");
  });

  it("mainSessionId / model / reason / start 形态非法 → invalid_params", async () => {
    const service = makeThrowingService(new WorkflowOpError("not_found", "unused"));
    expect((await captureOpError(service.list(""))).code).toBe("invalid_params");
    expect((await captureOpError(service.setModel(SESSION, RUN_ID, { provider: "", modelId: "m" }))).code).toBe("invalid_params");
    expect(
      (await captureOpError(service.setModel(SESSION, RUN_ID, { provider: "p", modelId: 123 } as unknown as { provider: string; modelId: string }))).code,
    ).toBe("invalid_params");
    expect(
      (await captureOpError(service.interruptRunningRuns(SESSION, "crash" as unknown as "shutdown"))).code,
    ).toBe("invalid_params");
    expect((await captureOpError(service.start({ mainSessionId: "", scriptSource: "x" }))).code).toBe("invalid_params");
    expect(
      (await captureOpError(service.start({ mainSessionId: SESSION, scriptSource: 1 } as unknown as StartRunInput))).code,
    ).toBe("invalid_params");
  });
});

describe("WorkflowService 错误映射（对外只抛 WorkflowOpError）", () => {
  it("IllegalTransitionError 按 from/on 映射 already_terminal / not_interrupted / run_already_running / corrupt_run_log", async () => {
    const cases: Array<[IllegalTransitionError, string]> = [
      [new IllegalTransitionError({ machine: "M", from: "completed", on: "step.started", detail: "" }), "already_terminal"],
      [new IllegalTransitionError({ machine: "M", from: "failed", on: "run.resumed", detail: "" }), "already_terminal"],
      [new IllegalTransitionError({ machine: "M", from: "cancelled", on: "model.overridden", detail: "" }), "already_terminal"],
      [new IllegalTransitionError({ machine: "M", from: "interrupted", on: "run.interrupted", detail: "" }), "not_interrupted"],
      [new IllegalTransitionError({ machine: "M", from: "running", on: "run.resumed", detail: "" }), "run_already_running"],
      [new IllegalTransitionError({ machine: "M", from: "interrupted", on: "run.settled", detail: "" }), "corrupt_run_log"],
    ];
    for (const [error, expectedCode] of cases) {
      const err = await captureOpError(makeThrowingService(error).status(SESSION, RUN_ID));
      expect(err.code).toBe(expectedCode);
      expect(err.message.length).toBeGreaterThan(0);
    }
  });

  it("RunInvariantError → corrupt_run_log；RunLogStoreError missing→not_found，其余→corrupt_run_log", async () => {
    const invariant = await captureOpError(
      makeThrowingService(new RunInvariantError("I5", "bad attempt")).status(SESSION, RUN_ID),
    );
    expect(invariant.code).toBe("corrupt_run_log");
    expect(invariant.message).toContain("I5");

    const missing = await captureOpError(
      makeThrowingService(new RunLogStoreError("missing", "run log missing")).status(SESSION, RUN_ID),
    );
    expect(missing.code).toBe("not_found");

    for (const kind of ["mid_corruption", "seq_gap", "first_frame_missing", "invalid_envelope", "io_unusable"] as const) {
      const err = await captureOpError(
        makeThrowingService(new RunLogStoreError(kind, "bad log")).status(SESSION, RUN_ID),
      );
      expect(err.code).toBe("corrupt_run_log");
    }
  });

  it("WorkflowOpError 原样透传；未知错误映射 corrupt_run_log（闭集不泄漏）", async () => {
    const lockErr = new WorkflowOpError("lock_held", "lock held");
    const passed = await captureOpError(makeThrowingService(lockErr).status(SESSION, RUN_ID));
    expect(passed).toBe(lockErr);
    expect(passed.code).toBe("lock_held");

    const unknownErr = await captureOpError(makeThrowingService(new Error("unexpected")).status(SESSION, RUN_ID));
    expect(unknownErr.code).toBe("corrupt_run_log");
  });
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `WorkflowService 真实引擎错误映射${INTEGRATION_TESTS_ENABLED ? "" : `；${INTEGRATION_TESTS_SKIP_REASON}`}`,
  () => {
    it("缺失 run log → not_found；损坏 run log → corrupt_run_log", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const engine = new WorkflowEngine({ ports, dataDir: dir });
      const service = new WorkflowService(engine);
      const missing = await captureOpError(service.status(SESSION, RUN_ID));
      expect(missing.code).toBe("not_found");

      const logPath = workflowRunLogPath(SESSION, RUN_ID, dir);
      mkdirSync(join(dir, "ext-sessions", SESSION, "workflow", "runs"), { recursive: true });
      writeFileSync(logPath, '{"seq":1,"ts":1,"type":"run.created"}\n', "utf8");
      const corrupt = await captureOpError(service.status(SESSION, RUN_ID));
      expect(corrupt.code).toBe("corrupt_run_log");
      await engine.dispose();
    });
  },
);
