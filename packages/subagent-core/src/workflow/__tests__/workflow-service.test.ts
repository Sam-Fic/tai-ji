// workflow-service 单测（默认档：参数形态校验 + 错误映射）+ 集成档（真实 engine 错误映射）。
// 零定时器零 sleep；真 fs 部分 mkdtemp 自建自删 + 集成门控。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkflowRunView } from "@taiji/shared/workflow-next";

import {
  INTEGRATION_TESTS_ENABLED,
  INTEGRATION_TESTS_SKIP_REASON,
} from "../../../../../test-guard/integration-gate.ts";
import { IllegalTransitionError, WorkflowOpError } from "../application/errors.ts";
import { applyEvent, RunInvariantError } from "../domain/apply.ts";
import type { WorkflowRunEvent } from "../domain/events.ts";
import { WorkflowService, mapWorkflowError } from "../application/workflow-service.ts";
import { WorkflowEngine, type StartRunInput } from "../engine/engine.ts";
import { RunLogStoreError } from "../persistence/run-log-store.ts";
import { RunRepository } from "../persistence/run-repository.ts";
import { workflowRunLogPath } from "../persistence/paths.ts";
import { FakeWorkflowPorts, writeManualRun } from "./helpers/engine-harness.ts";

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

  it("裸 fs ENOENT / code 在闭集内的跨实例错误对象 → not_found / 闭集码 WorkflowOpError（instanceof 成立）", async () => {
    const enoent = Object.assign(new Error("ENOENT: no such file or directory, open '/tmp/x/run.jsonl'"), { code: "ENOENT" });
    const enoentErr = await captureOpError(makeThrowingService(enoent).status(SESSION, RUN_ID));
    expect(enoentErr.code).toBe("not_found");
    expect(enoentErr.message).toContain("ENOENT");

    // 模拟跨 bundle 边界的普通对象错误（非本模块 class 实例）：mapWorkflowError 归一为 WorkflowOpError，
    // 使 tools.ts 的 `err instanceof WorkflowOpError` 分支生效并序列化为 { code, message, detail }
    const crossRealm = {
      code: "model_unavailable",
      message: "model x/y unavailable",
      detail: { reason: "model_unavailable" },
    };
    const mapped = mapWorkflowError(crossRealm);
    expect(mapped).toBeInstanceOf(WorkflowOpError);
    const payload: Record<string, unknown> = { code: mapped.code, message: mapped.message };
    if (mapped.detail !== undefined) payload.detail = mapped.detail;
    expect(JSON.parse(JSON.stringify(payload))).toEqual(crossRealm);
  });

  it("engine.list 逐 run 容错（纯 mock 仓储）：坏 run 跳过并 warn 留痕，健康 run 正常返回", async () => {
    const dir = makeTempDir();
    const ports = new FakeWorkflowPorts(dir);
    const engine = new WorkflowEngine({ ports, dataDir: dir });
    const badId = "wf-11111111-1111-4111-8111-111111111111";
    const goodId = "wf-22222222-2222-4222-8222-222222222222";
    const events: WorkflowRunEvent[] = [
      {
        seq: 1,
        ts: 1000,
        type: "run.created",
        runId: goodId,
        mainSessionId: SESSION,
        owner: { pid: 1, pidStartTimeSec: 1 },
        spec: { scriptSource: "return 1;", args: {}, workspace: dir },
      },
      { seq: 2, ts: 1010, type: "run.settled", outcome: "completed", result: "ok" },
    ];
    const goodRun = applyEvent(undefined, events[0]!);
    const finalRun = events.slice(1).reduce((acc, e) => applyEvent(acc, e), goodRun);
    const listSpy = vi.spyOn(RunRepository.prototype, "listRunIds").mockReturnValue([badId, goodId]);
    const readSpy = vi.spyOn(RunRepository.prototype, "readRun").mockImplementation((_session, runId) => {
      if (runId === badId) throw new RunLogStoreError("mid_corruption", "mid-corrupted jsonl line");
      return { run: finalRun, events, runLogPath: workflowRunLogPath(SESSION, runId, dir), artifactsDir: dir };
    });
    try {
      const views = await engine.list(SESSION);
      expect(views.map((v) => v.runId)).toEqual([goodId]);
      expect(views[0]?.status).toBe("completed");
      const service = new WorkflowService(engine);
      expect((await service.list(SESSION)).map((v) => v.runId)).toEqual([goodId]);
      const warns = ports.logs.filter((l) => l.level === "warn" && l.message.includes("skipped unreadable run"));
      expect(warns.length).toBeGreaterThanOrEqual(2);
      expect(warns[0]?.data).toMatchObject({ runId: badId });
    } finally {
      listSpy.mockRestore();
      readSpy.mockRestore();
      await engine.dispose();
    }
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

    it("目录里一个损坏 jsonl run log + 一个健康 run：engine.list 与 WorkflowService.list 均返回健康 run 且不抛错", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const engine = new WorkflowEngine({ ports, dataDir: dir });
      const healthyId = "wf-33333333-3333-4333-8333-333333333333";
      const corruptId = "wf-44444444-4444-4444-8444-444444444444";
      const script = `/* @pi-meta\nname: list-tolerance\ndescription: list tolerance\nphases:\n  - main\n*/\nreturn 1;`;
      writeManualRun({
        dataDir: dir,
        mainSessionId: SESSION,
        runId: healthyId,
        scriptSource: script,
        owner: { pid: 999_995, pidStartTimeSec: 1 },
        extraEvents: [
          { type: "run.settled", outcome: "completed", result: "healthy-result" },
        ],
      });
      const bad = writeManualRun({
        dataDir: dir,
        mainSessionId: SESSION,
        runId: corruptId,
        scriptSource: script,
        owner: { pid: 999_995, pidStartTimeSec: 1 },
      });
      // 写入未解析行且带换行终止（触发 mid_corruption 硬拒，而非 EOF 残余尾忽略）
      writeFileSync(bad.runLogPath, '{"seq":1,"ts":1,"type":"run.created"}\n{not-valid-json\n', "utf8");

      const service = new WorkflowService(engine);
      const directViews = await engine.list(SESSION);
      expect(directViews.map((v) => v.runId)).toEqual([healthyId]);
      expect(directViews[0]?.status).toBe("completed");
      expect(directViews[0]?.result).toBe("healthy-result");
      const serviceViews = await service.list(SESSION);
      expect(serviceViews.map((v) => v.runId)).toEqual([healthyId]);
      expect(ports.logs.some((l) => l.level === "warn" && JSON.stringify(l.data).includes(corruptId))).toBe(true);
      await engine.dispose();
    });
  },
);
