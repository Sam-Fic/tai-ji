// workflow-engine 集成测试（真实 worker 线程 + 真实 run log fs；TAIJI_TEST_INTEGRATION=1 门控）。
//
// 全部等待事件驱动（FakeWorkflowPorts.waitFor / 直接 await 操作 promise），零定时器零 sleep。

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  INTEGRATION_TESTS_ENABLED,
  INTEGRATION_TESTS_SKIP_REASON,
} from "../../../../../test-guard/integration-gate.ts";
import { WorkflowOpError } from "../application/errors.ts";
import { agentInputHash } from "../domain/input-hash.ts";
import type { ModelSelection, StepOutcomeEnvelope } from "../domain/types.ts";
import { WorkflowEngine, type WorkflowEngineOptions } from "../engine/engine.ts";
import type { AgentDispatchResult } from "../engine/ports.ts";
import { workflowRunLogPath, workflowRunSpillDir } from "../persistence/paths.ts";
import { readRunLogEvents } from "../persistence/run-log-store.ts";
import type { RunEventPublisherInput } from "../persistence/run-repository.ts";
import { parseSpillPart, readSpillEnvelope } from "../persistence/spill.ts";
import {
  WorkflowWorkerHost,
  type WorkflowWorkerHostDeps,
} from "../sandbox/worker-host.ts";
import {
  FakeWorkflowPorts,
  HOST_DEFAULT,
  deferred,
  makeOwnerProbes,
  okEnvelope,
  okResult,
  spillRefOf,
  workflowScript,
  writeManualRun,
} from "./helpers/engine-harness.ts";

const SESSION = "sess-engine";
const tempDirs: string[] = [];
const engines: WorkflowEngine[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wf-engine-"));
  tempDirs.push(dir);
  return dir;
}

function makeEngine(
  dir: string,
  ports: FakeWorkflowPorts,
  extra: Partial<WorkflowEngineOptions> = {},
): WorkflowEngine {
  const engine = new WorkflowEngine({ ports, dataDir: dir, ...extra });
  engines.push(engine);
  return engine;
}

async function expectOpError(
  promise: Promise<unknown>,
  code: string,
  reason?: string,
): Promise<WorkflowOpError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(WorkflowOpError);
  const opError = caught as WorkflowOpError;
  expect(opError.code).toBe(code);
  if (reason !== undefined) expect(opError.detail?.reason).toBe(reason);
  return opError;
}

class ExitWithoutSettleHost extends WorkflowWorkerHost {
  private readonly exitDeps: WorkflowWorkerHostDeps;
  constructor(deps: WorkflowWorkerHostDeps) {
    super(deps);
    this.exitDeps = deps;
  }
  override start(): void {
    this.exitDeps.onExit({ exitCode: 7 });
  }
  override abort(): void {}
  override dispose(): Promise<void> {
    return Promise.resolve();
  }
}

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.interruptRunningRuns(SESSION, "shutdown");
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `WorkflowEngine（真实 worker + fs${INTEGRATION_TESTS_ENABLED ? "" : `；${INTEGRATION_TESTS_SKIP_REASON}`}）`,
  () => {
    it("(a) start 预检失败零写入无 runId：meta / 静态检查 / args / schema / 模型", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const engine = makeEngine(dir, ports);
      await expectOpError(engine.start({ mainSessionId: SESSION, scriptSource: "return 1;" }), "invalid_script", "meta_invalid");
      await expectOpError(
        engine.start({ mainSessionId: SESSION, scriptSource: workflowScript("bad", "const t = Date.now(); return t;") }),
        "invalid_script",
        "static_check_failed",
      );
      const good = workflowScript("good", "return 1;");
      await expectOpError(
        engine.start({ mainSessionId: SESSION, scriptSource: good, args: { bad: undefined as unknown as string } }),
        "invalid_params",
        "args_invalid",
      );
      const schemaScript = `/* @pi-meta\nname: schema-flow\ndescription: schema test\nphases:\n  - main\nparameters:\n  type: object\n  required: [goal]\n  properties:\n    goal:\n      type: string\n*/\nreturn $ARGS;`;
      await expectOpError(
        engine.start({ mainSessionId: SESSION, scriptSource: schemaScript, args: { goal: 123 } }),
        "invalid_params",
        "args_invalid",
      );
      await expectOpError(
        engine.start({
          mainSessionId: SESSION,
          scriptSource: good,
          initialModel: { provider: "unavailable", modelId: "m" },
        }),
        "model_unavailable",
      );
      // P2-1：静态 import/export 与顶层 facade 同名声明预检即拒（不在 worker AsyncFunction 构造时才炸）
      await expectOpError(
        engine.start({ mainSessionId: SESSION, scriptSource: workflowScript("imp", 'import x from "node:fs";\nreturn 1;') }),
        "invalid_script",
        "static_check_failed",
      );
      await expectOpError(
        engine.start({ mainSessionId: SESSION, scriptSource: workflowScript("exp", "export const x = 1;\nreturn 1;") }),
        "invalid_script",
        "static_check_failed",
      );
      await expectOpError(
        engine.start({ mainSessionId: SESSION, scriptSource: workflowScript("shadow", "const fs = 1;\nreturn fs;") }),
        "invalid_script",
        "static_check_failed",
      );
      // meta 文案补全 phases 必填说明
      const metaErr = await expectOpError(
        engine.start({ mainSessionId: SESSION, scriptSource: "/* @pi-meta\nname: x\n*/\nreturn 1;" }),
        "invalid_script",
        "meta_invalid",
      );
      expect(metaErr.message).toContain("phases");
      expect(await engine.list(SESSION)).toEqual([]);
      expect(ports.pendingRegistrations).toEqual([]);
      expect(ports.deliveries).toEqual([]);
    });

    it("(b)(k) 完整 run：agent→effect→agent，return completed；seq 严格 +1；视图派生与 publishEvent 序列", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      ports.setAgentHandler(async (input) => {
        if (input.stepIndex === 0) return okResult("a-out", { input: 10, output: 5, cacheRead: 2 });
        return okResult("c-out", { input: 3, output: 4 });
      });
      ports.registerEffect("echo", (input) => okEnvelope({ echoed: input.input, key: input.idempotencyKey }));
      const published: RunEventPublisherInput[] = [];
      const engine = makeEngine(dir, ports, { publishEvent: (p) => published.push(p) });
      const script = workflowScript(
        "full-flow",
        `phase("main");
const a = await agent({ name: "first", prompt: "do first" });
const b = await effect("echo", { value: a.value });
const c = await agent({ name: "second", prompt: "do second", model: "prov/model-x", thinkingLevel: "high" });
return { a: a.value, b: b.value, c: c.value };`,
      );
      const started = await engine.start({
        mainSessionId: SESSION,
        scriptSource: script,
        args: { goal: "g" },
        initialModel: { provider: "init", modelId: "m0" },
      });
      expect(started.status).toBe("running");
      await ports.waitFor(() => ports.deliveries.length >= 1);
      const view = await engine.status(SESSION, started.runId);
      expect(view.status).toBe("completed");
      expect(view.terminal).toBe(true);
      expect(view.workflowName).toBe("full-flow");
      expect(view.ownerAlive).toBe(false);
      expect(view.owner).toBeUndefined();
      expect(view.resumable).toEqual({ resumable: false, code: "already_terminal" });
      expect(view.ops.stop).toEqual({ allowed: false, code: "already_terminal" });
      expect(view.steps.map((s) => s.kind)).toEqual(["agent", "effect", "agent"]);
      expect(view.steps[0]?.model).toEqual({ provider: "init", modelId: "m0" });
      expect(view.steps[1]?.model).toEqual({ provider: "init", modelId: "m0" });
      expect(view.steps[2]?.model).toEqual({ provider: "prov", modelId: "model-x", thinkingLevel: "high" });
      expect(view.steps[0]?.usage).toEqual({ input: 10, output: 5, cacheRead: 2 });
      expect(view.steps[0]?.totalTokens).toBe(17);
      expect(view.steps[0]?.durationMs).toBeGreaterThanOrEqual(0);
      expect(view.steps[0]?.cost).toBeUndefined();
      expect(view.usageTotal).toEqual({ input: 13, output: 9, cacheRead: 2 });
      expect(view.createdAt).toBeGreaterThan(0);
      expect(view.elapsed).toBe(view.lastEventTs - view.createdAt);
      expect(view.result).toEqual({
        a: "a-out",
        b: { echoed: { value: "a-out" }, key: `${started.runId}:1` },
        c: "c-out",
      });
      const events = readRunLogEvents(workflowRunLogPath(SESSION, started.runId, dir));
      expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
      expect(events.map((e) => e.type)).toEqual([
        "run.created",
        "step.started",
        "step.settled",
        "step.started",
        "step.settled",
        "step.started",
        "step.settled",
        "run.settled",
      ]);
      expect(view.seq).toBe(8);
      expect(published.map((p) => p.event)).toEqual(events);
      expect(ports.pendingRegistrations).toEqual([{ id: started.runId, name: "full-flow", resumed: false }]);
      expect(ports.unregisterCalls).toEqual([{ id: started.runId, reason: "completed" }]);
      expect(ports.deliveries).toHaveLength(1);
      expect(ports.deliveries[0]).toMatchObject({
        runId: started.runId,
        mainSessionId: SESSION,
        workflowName: "full-flow",
        outcome: "completed",
        notifyId: `wf-done:${started.runId}`,
      });
    });

    it("(b2) invalid_step_opts / unknown_effect 返回失败信封且不写事件不消耗 ordinal", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const engine = makeEngine(dir, ports);
      const script = workflowScript(
        "opts-flow",
        `const bad = await agent({ name: "bad", prompt: 123 });
const tl = await agent({ name: "tl", prompt: "p", thinkingLevel: "high" });
const emptyName = await agent({ name: "  ", prompt: "p" });
const blankPrompt = await agent({ name: "bp", prompt: "" });
const unknown = await effect("missing", { x: 1 });
const ok = await agent({ name: "ok", prompt: "fine" });
return { bad, tl, emptyName, blankPrompt, unknown, ok };`,
      );
      const started = await engine.start({ mainSessionId: SESSION, scriptSource: script });
      await ports.waitFor(() => ports.deliveries.length >= 1);
      const view = await engine.status(SESSION, started.runId);
      expect(view.status).toBe("completed");
      expect(view.steps).toHaveLength(1);
      expect(view.steps[0]?.stepIndex).toBe(0);
      expect(view.steps[0]?.name).toBe("ok");
      expect(ports.agentCalls).toHaveLength(1);
      const result = view.result as {
        bad: StepOutcomeEnvelope;
        tl: StepOutcomeEnvelope;
        emptyName: StepOutcomeEnvelope;
        blankPrompt: StepOutcomeEnvelope;
        unknown: StepOutcomeEnvelope;
      };
      expect(result.bad.ok).toBe(false);
      expect(result.bad.ok === false ? result.bad.error.code : "").toBe("invalid_step_opts");
      expect(result.tl.ok).toBe(false);
      expect(result.tl.ok === false ? result.tl.error.code : "").toBe("invalid_step_opts");
      expect(result.emptyName.ok === false ? result.emptyName.error.code : "").toBe("invalid_step_opts");
      expect(result.blankPrompt.ok === false ? result.blankPrompt.error.code : "").toBe("invalid_step_opts");
      expect(result.unknown.ok).toBe(false);
      expect(result.unknown.ok === false ? result.unknown.error.code : "").toBe("unknown_effect");
      // 空 name/prompt 拒收发生在 step.started 前：事件流无半截 step.started，合法步 ordinal 不错位
      const events = readRunLogEvents(workflowRunLogPath(SESSION, started.runId, dir));
      expect(events.filter((e) => e.type === "step.started")).toHaveLength(1);
    });

    it("(b3) model 串 :level 后缀端到端拆入 thinkingLevel 并写 step.started.model；坏 model 串零 step.started", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const engine = makeEngine(dir, ports);
      const script = workflowScript(
        "model-colon-flow",
        `const bad = await agent({ name: "bad", prompt: "p", model: "no-slash-model" });
const ok = await agent({ name: "colon", prompt: "q", model: "prov/model-c:low" });
return { badCode: bad.error && bad.error.code, model: ok.ok ? ok.value : null };`,
      );
      ports.setAgentHandler(async (input) => okResult({ model: input.model }));
      const started = await engine.start({ mainSessionId: SESSION, scriptSource: script });
      await ports.waitFor(() => ports.deliveries.length >= 1);
      const view = await engine.status(SESSION, started.runId);
      expect(view.status).toBe("completed");
      expect(view.steps).toHaveLength(1);
      expect(view.steps[0]?.model).toEqual({ provider: "prov", modelId: "model-c", thinkingLevel: "low" });
      expect(view.result).toEqual({
        badCode: "invalid_step_opts",
        model: { model: { provider: "prov", modelId: "model-c", thinkingLevel: "low" } },
      });
    });

    it("(c) stop→interrupted→setModel→resume：frontier attempt+1 model=M，已落定步回放不回改 → completed", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const second = deferred<AgentDispatchResult>();
      let calls = 0;
      ports.setAgentHandler(async () => {
        calls += 1;
        if (calls === 1) return okResult("first-result", { input: 7, output: 3 });
        if (calls === 2) return second.promise;
        return okResult("second-result", { input: 2, output: 1 });
      });
      const engine = makeEngine(dir, ports);
      const script = workflowScript(
        "resume-flow",
        `const a = await agent({ name: "first", prompt: "one" });
const b = await agent({ name: "second", prompt: "two" });
return { a: a.value, b: b.value };`,
      );
      const started = await engine.start({ mainSessionId: SESSION, scriptSource: script });
      await ports.waitFor(() => ports.agentCalls.length === 2);
      const stopped = await engine.stop(SESSION, started.runId);
      expect(stopped.status).toBe("interrupted");
      expect(stopped.interruptedReason).toBe("user_stop");
      expect(stopped.owner).toBeUndefined();
      expect(stopped.ownerAlive).toBe(false);
      expect(stopped.ops.stop).toEqual({ allowed: false, code: "not_interrupted" });
      expect(stopped.steps[0]?.status).toBe("done");
      expect(stopped.steps[1]?.status).toBe("interrupted");
      expect(ports.unregisterCalls).toEqual([{ id: started.runId, reason: "interrupted" }]);
      expect(ports.deliveries).toEqual([]);
      second.resolve(okResult("late-result"));
      await expectOpError(engine.stop(SESSION, started.runId), "not_interrupted");

      const modelM: ModelSelection = { provider: "prov", modelId: "model-m", thinkingLevel: "low" };
      const modeled = await engine.setModel(SESSION, started.runId, modelM);
      expect(modeled.status).toBe("interrupted");
      expect(modeled.modelOverride).toEqual(modelM);
      expect(modeled.steps).toHaveLength(2);

      const resumed = await engine.resume(SESSION, started.runId);
      expect(resumed.status).toBe("running");
      await ports.waitFor(() => ports.deliveries.length >= 1);
      const done = await engine.status(SESSION, started.runId);
      expect(done.status).toBe("completed");
      expect(done.result).toEqual({ a: "first-result", b: "second-result" });
      expect(done.steps[0]?.attempt).toBe(1);
      expect(done.steps[0]?.result).toEqual(okEnvelope("first-result"));
      expect(done.steps[1]?.attempt).toBe(2);
      expect(done.steps[1]?.model).toEqual(modelM);
      expect(done.steps[1]?.result).toEqual(okEnvelope("second-result"));
      const logPath = workflowRunLogPath(SESSION, started.runId, dir);
      const events = readRunLogEvents(logPath);
      const started1 = events.filter((e) => e.type === "step.started" && e.stepIndex === 0);
      expect(started1).toHaveLength(1);
      const frontierStarted = events.filter((e) => e.type === "step.started" && e.stepIndex === 1);
      expect(frontierStarted.map((e) => (e.type === "step.started" ? e.attempt : 0))).toEqual([1, 2]);
      const lastFrontierStarted = frontierStarted.at(-1);
      expect(lastFrontierStarted?.type === "step.started" ? lastFrontierStarted.model : undefined).toEqual(modelM);
      expect(events.filter((e) => e.type === "run.resumed")).toHaveLength(1);
      expect(events.some((e) => e.type === "run.interrupted" && e.reason === "user_stop")).toBe(true);
      expect(ports.pendingRegistrations.map((p) => p.resumed)).toEqual([false, true]);
      expect(ports.unregisterCalls).toEqual([
        { id: started.runId, reason: "interrupted" },
        { id: started.runId, reason: "completed" },
      ]);
    });

    it("(d) stop→discard / running discard → cancelled + delivery；terminal 四操作 already_terminal 零写入", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const pending1 = deferred<AgentDispatchResult>();
      const pending2 = deferred<AgentDispatchResult>();
      let call = 0;
      ports.setAgentHandler(async () => {
        call += 1;
        if (call === 1) return pending1.promise;
        if (call === 2) return pending2.promise;
        return okResult("ok");
      });
      const engine = makeEngine(dir, ports);
      const waiting = workflowScript("wait-flow", `const a = await agent({ name: "wait", prompt: "wait" }); return a.value;`);

      const run1 = await engine.start({ mainSessionId: SESSION, scriptSource: waiting });
      await ports.waitFor(() => ports.agentCalls.length === 1);
      await engine.stop(SESSION, run1.runId);
      const discarded = await engine.discard(SESSION, run1.runId);
      expect(discarded.status).toBe("cancelled");
      expect(discarded.steps[0]?.status).toBe("cancelled");
      expect(discarded.terminal).toBe(true);
      expect(ports.deliveries.at(-1)).toMatchObject({ runId: run1.runId, outcome: "cancelled", notifyId: `wf-done:${run1.runId}` });
      expect(ports.unregisterCalls.slice(0, 2)).toEqual([
        { id: run1.runId, reason: "interrupted" },
        { id: run1.runId, reason: "cancelled" },
      ]);
      pending1.resolve(okResult("late"));

      const run2 = await engine.start({ mainSessionId: SESSION, scriptSource: waiting });
      await ports.waitFor(() => ports.agentCalls.length === 2);
      const cancelledRunning = await engine.discard(SESSION, run2.runId);
      expect(cancelledRunning.status).toBe("cancelled");
      expect(ports.deliveries.at(-1)).toMatchObject({ runId: run2.runId, outcome: "cancelled" });
      pending2.resolve(okResult("late"));

      const run3 = await engine.start({ mainSessionId: SESSION, scriptSource: workflowScript("done-flow", "return 1;") });
      await ports.waitFor(() => ports.deliveries.filter((d) => d.runId === run3.runId).length === 1);
      const before = await engine.status(SESSION, run3.runId);
      const logPath = workflowRunLogPath(SESSION, run3.runId, dir);
      const eventsBefore = readRunLogEvents(logPath);
      await expectOpError(engine.stop(SESSION, run3.runId), "already_terminal");
      await expectOpError(engine.discard(SESSION, run3.runId), "already_terminal");
      await expectOpError(engine.resume(SESSION, run3.runId), "already_terminal");
      await expectOpError(engine.setModel(SESSION, run3.runId, { provider: "p", modelId: "m" }), "already_terminal");
      const after = await engine.status(SESSION, run3.runId);
      expect(after.seq).toBe(before.seq);
      expect(readRunLogEvents(logPath)).toEqual(eventsBefore);
    });

    it("(e1) running resume→owner_alive；死主 status 只读 ownerAlive=false；stop/discard/setModel/resume 收编序列", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const pending = deferred<AgentDispatchResult>();
      ports.setAgentHandler(async () => pending.promise);
      const deadPid = 999_999;
      const probes = makeOwnerProbes({ isPidAlive: (pid) => pid !== deadPid });
      const engine = makeEngine(dir, ports, { ownerProbes: probes });
      const script = workflowScript("dead-flow", "return 7;");
      const deadOwner = { pid: deadPid, pidStartTimeSec: 100 };

      const runId = "wf-55555555-5555-4555-8555-555555555555";
      const manual = writeManualRun({ dataDir: dir, mainSessionId: SESSION, runId, scriptSource: script, owner: deadOwner });
      const before = readRunLogEvents(manual.runLogPath);
      const statusView = await engine.status(SESSION, runId);
      expect(statusView.status).toBe("running");
      expect(statusView.ownerAlive).toBe(false);
      expect(readRunLogEvents(manual.runLogPath)).toEqual(before);

      const stopped = await engine.stop(SESSION, runId);
      expect(stopped.status).toBe("interrupted");
      expect(stopped.interruptedReason).toBe("owner_process_exited");
      expect(ports.unregisterCalls.at(-1)).toEqual({ id: runId, reason: "interrupted" });
      expect(ports.deliveries).toEqual([]);
      const afterStop = readRunLogEvents(manual.runLogPath);
      expect(afterStop.map((e) => e.type)).toEqual(["run.created", "run.interrupted"]);
      await expectOpError(engine.stop(SESSION, runId), "not_interrupted");

      const discardId = "wf-66666666-6666-4666-8666-666666666666";
      const discardLog = writeManualRun({ dataDir: dir, mainSessionId: SESSION, runId: discardId, scriptSource: script, owner: deadOwner });
      const cancelled = await engine.discard(SESSION, discardId);
      expect(cancelled.status).toBe("cancelled");
      expect(readRunLogEvents(discardLog.runLogPath).map((e) => e.type)).toEqual([
        "run.created",
        "run.interrupted",
        "run.settled",
      ]);
      expect(ports.deliveries.at(-1)).toMatchObject({ runId: discardId, outcome: "cancelled" });

      const modelId = "wf-77777777-7777-4777-8777-777777777777";
      const modelLog = writeManualRun({ dataDir: dir, mainSessionId: SESSION, runId: modelId, scriptSource: script, owner: deadOwner });
      const modeled = await engine.setModel(SESSION, modelId, { provider: "p", modelId: "m" });
      expect(modeled.status).toBe("interrupted");
      expect(modeled.modelOverride).toEqual({ provider: "p", modelId: "m" });
      expect(readRunLogEvents(modelLog.runLogPath).map((e) => e.type)).toEqual([
        "run.created",
        "run.interrupted",
        "model.overridden",
      ]);

      const resumeId = "wf-88888888-8888-4888-8888-888888888888";
      writeManualRun({ dataDir: dir, mainSessionId: SESSION, runId: resumeId, scriptSource: script, owner: deadOwner });
      const resumed = await engine.resume(SESSION, resumeId);
      expect(resumed.status).toBe("running");
      await ports.waitFor(() => ports.deliveries.some((d) => d.runId === resumeId));
      const done = await engine.status(SESSION, resumeId);
      expect(done.status).toBe("completed");
      expect(done.result).toBe(7);
      const resumeEvents = readRunLogEvents(workflowRunLogPath(SESSION, resumeId, dir));
      expect(resumeEvents.map((e) => e.type)).toEqual([
        "run.created",
        "run.interrupted",
        "run.resumed",
        "run.settled",
      ]);

      const runningRun = await engine.start({ mainSessionId: SESSION, scriptSource: workflowScript("run-flow", "const a = await agent({ name: \"a\", prompt: \"p\" }); return a;") });
      await ports.waitFor(() => ports.agentCalls.length === 1);
      await expectOpError(engine.resume(SESSION, runningRun.runId), "run_already_running", "owner_alive");
      pending.resolve(okResult("late"));
      await engine.interruptRunningRuns(SESSION, "shutdown");
    });

    it("(e2) unknown owner：status ownerAlive=unknown；stop/discard/setModel/resume 全拒零写入", async () => {
      const dir = makeTempDir();
      const unknownPid = 4242;
      const probes = makeOwnerProbes({ isPidAlive: () => true });
      const ports = new FakeWorkflowPorts(dir);
      const engine = makeEngine(dir, ports, { ownerProbes: probes });
      const runId = "wf-99999999-9999-4999-8999-999999999999";
      const script = workflowScript("unknown-flow", "return 1;");
      const manual = writeManualRun({
        dataDir: dir,
        mainSessionId: SESSION,
        runId,
        scriptSource: script,
        owner: { pid: unknownPid },
      });
      const eventsBefore = readRunLogEvents(manual.runLogPath);
      const view = await engine.status(SESSION, runId);
      expect(view.ownerAlive).toBe("unknown");
      await expectOpError(engine.stop(SESSION, runId), "run_already_running", "owner_unknown");
      await expectOpError(engine.discard(SESSION, runId), "run_already_running", "owner_unknown");
      await expectOpError(engine.setModel(SESSION, runId, { provider: "p", modelId: "m" }), "run_already_running", "owner_unknown");
      await expectOpError(engine.resume(SESSION, runId), "run_already_running", "owner_unknown");
      expect(readRunLogEvents(manual.runLogPath)).toEqual(eventsBefore);
      expect(ports.unregisterCalls).toEqual([]);
      expect(ports.deliveries).toEqual([]);
    });

    it("(f) resume 前置事实失败零写入：frontier_active / replay_unavailable / model_unavailable", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const pending = deferred<AgentDispatchResult>();
      let call = 0;
      ports.setAgentHandler(async () => {
        call += 1;
        if (call === 1) return okResult("first");
        if (call === 2) return pending.promise;
        return okResult("bad-model-late");
      });
      const engine = makeEngine(dir, ports);
      const twoStep = workflowScript(
        "frontier-flow",
        `const a = await agent({ name: "a", prompt: "p" });
const b = await agent({ name: "b", prompt: "q" });
return { a: a.value, b: b.value };`,
      );
      const run = await engine.start({ mainSessionId: SESSION, scriptSource: twoStep });
      await ports.waitFor(() => ports.agentCalls.length === 2);
      await engine.stop(SESSION, run.runId);
      const logPath = workflowRunLogPath(SESSION, run.runId, dir);
      const eventsBefore = readRunLogEvents(logPath);
      ports.frontierRelease = false;
      await expectOpError(engine.resume(SESSION, run.runId), "run_already_running", "frontier_active");
      expect(readRunLogEvents(logPath)).toEqual(eventsBefore);
      pending.resolve(okResult("late"));

      const missingId = "wf-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const missingLog = writeManualRun({
        dataDir: dir,
        mainSessionId: SESSION,
        runId: missingId,
        scriptSource: workflowScript("missing-flow", `const a = await agent({ name: "a", prompt: "p" }); return a.value;`),
        owner: { pid: 999_998, pidStartTimeSec: 1 },
        extraEvents: [
          { type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "a", inputHash: "h", model: HOST_DEFAULT },
          { type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done" },
          { type: "run.interrupted", reason: "user_stop" },
        ],
      });
      const missingEvents = readRunLogEvents(missingLog.runLogPath);
      await expectOpError(engine.resume(SESSION, missingId), "replay_unavailable");
      expect(readRunLogEvents(missingLog.runLogPath)).toEqual(missingEvents);

      ports.frontierRelease = true;
      // 不可用模型在 step.started 前模型解析即失败：不再派发 agent 也不返回失败信封给脚本，
      // 而是直接写 run.interrupted 保持可恢复中断（0 次 agent 派发、0 个 step.started）。
      const badModelScript = workflowScript(
        "bad-model-flow",
        `const a = await agent({ name: "a", prompt: "p", model: "unavailable/x" }); return a.value;`,
      );
      const modelRun = await engine.start({ mainSessionId: SESSION, scriptSource: badModelScript });
      await ports.waitFor(() => ports.unregisterCalls.some((u) => u.id === modelRun.runId));
      const modelLogPath = workflowRunLogPath(SESSION, modelRun.runId, dir);
      const modelEvents = readRunLogEvents(modelLogPath);
      expect(modelEvents.map((e) => e.type)).toEqual(["run.created", "run.interrupted"]);
      expect(ports.agentCalls).toHaveLength(2); // 仍只有本用例前段 frontier-flow 的 2 次派发
      const interruptedView = await engine.status(SESSION, modelRun.runId);
      expect(interruptedView.status).toBe("interrupted");
      expect(interruptedView.steps).toEqual([]);
      // 新步在首个 step.started 前失败，run.steps 无该步 frontier 可供预检预知其脚本内 model：
      // 未修模型直接 resume 会重跑并在同一调用点再次干净中断（仍非 failed、无错位 step.settled、不烧 ordinal）。
      const reInterruptUnregister = ports.unregisterCalls.filter((u) => u.id === modelRun.runId).length + 1;
      const reAttempt = await engine.resume(SESSION, modelRun.runId);
      expect(reAttempt.status).toBe("running");
      await ports.waitFor(() => ports.unregisterCalls.filter((u) => u.id === modelRun.runId).length >= reInterruptUnregister);
      const stillInterrupted = await engine.status(SESSION, modelRun.runId);
      expect(stillInterrupted.status).toBe("interrupted");
      expect(stillInterrupted.steps).toEqual([]);
      expect(ports.agentCalls).toHaveLength(2);

      // 用户修好模型后 resume：frontier 新步重新解析模型成功，run 正常跑完
      ports.unavailableProviders.delete("unavailable");
      ports.setAgentHandler(async () => okResult("model-fixed-out"));
      await engine.resume(SESSION, modelRun.runId);
      await ports.waitFor(() => ports.deliveries.length >= 1);
      const fixedView = await engine.status(SESSION, modelRun.runId);
      expect(fixedView.status).toBe("completed");
      expect(fixedView.result).toBe("model-fixed-out");
      expect(fixedView.steps).toHaveLength(1);
      expect(fixedView.steps[0]?.attempt).toBe(1);
      expect(fixedView.steps[0]?.model).toEqual({ provider: "unavailable", modelId: "x" });
    });

    it("(g) replay mismatch → run failed error 含 replay_mismatch + delivery failed", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const engine = makeEngine(dir, ports);
      const runId = "wf-cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const script = workflowScript("mismatch-flow", `const a = await agent({ name: "a", prompt: "p" }); return a.value;`);
      writeManualRun({
        dataDir: dir,
        mainSessionId: SESSION,
        runId,
        scriptSource: script,
        owner: { pid: 999_997, pidStartTimeSec: 1 },
        extraEvents: [
          { type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "a", inputHash: "bogus-hash", model: HOST_DEFAULT },
          { type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", result: okEnvelope("old") },
          { type: "run.interrupted", reason: "user_stop" },
        ],
      });
      await engine.resume(SESSION, runId);
      await ports.waitFor(() => ports.deliveries.length >= 1);
      const view = await engine.status(SESSION, runId);
      expect(view.status).toBe("failed");
      expect(view.error).toContain("replay_mismatch");
      expect(view.ops.resume).toEqual({ allowed: false, code: "already_terminal" });
      expect(ports.deliveries.at(-1)).toMatchObject({ runId, outcome: "failed" });
      expect(ports.unregisterCalls.at(-1)).toEqual({ id: runId, reason: "failed" });
    });

    it("(h) 脚本 throw / worker 无结算退出 → failed + delivery", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const engine = makeEngine(dir, ports);
      const thrown = await engine.start({
        mainSessionId: SESSION,
        scriptSource: workflowScript("throw-flow", `throw new Error("boom");`),
      });
      await ports.waitFor(() => ports.deliveries.some((d) => d.runId === thrown.runId));
      const thrownView = await engine.status(SESSION, thrown.runId);
      expect(thrownView.status).toBe("failed");
      expect(thrownView.error).toContain("boom");
      expect(ports.deliveries.find((d) => d.runId === thrown.runId)?.outcome).toBe("failed");

      const exitPorts = new FakeWorkflowPorts(dir);
      const exitEngine = makeEngine(dir, exitPorts, {
        createWorker: (deps) => new ExitWithoutSettleHost(deps),
      });
      const exited = await exitEngine.start({
        mainSessionId: SESSION,
        scriptSource: workflowScript("exit-flow", "return 1;"),
      });
      await exitPorts.waitFor(() => exitPorts.deliveries.some((d) => d.runId === exited.runId));
      const exitView = await exitEngine.status(SESSION, exited.runId);
      expect(exitView.status).toBe("failed");
      expect(exitView.error).toContain("worker_exit");
      expect(exitView.error).toContain("7");
    });

    it("(i) spill 续号 + 读回 + 阈值；run 结果超阈值走 resultSpill", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const big1 = "a".repeat(70_000);
      const big2 = "b".repeat(70_000);
      const pending = deferred<AgentDispatchResult>();
      let call = 0;
      ports.setAgentHandler(async () => {
        call += 1;
        if (call === 1) return okResult(big1);
        if (call === 2) return pending.promise;
        return okResult(big2);
      });
      const engine = makeEngine(dir, ports);
      const script = workflowScript(
        "spill-flow",
        `const a = await agent({ name: "a", prompt: "p" });
const b = await agent({ name: "b", prompt: "q" });
return { a: a.value.length, b: b.value.length };`,
      );
      const started = await engine.start({ mainSessionId: SESSION, scriptSource: script });
      await ports.waitFor(() => ports.agentCalls.length === 2);
      await engine.stop(SESSION, started.runId);
      pending.resolve(okResult("late"));
      await engine.resume(SESSION, started.runId);
      await ports.waitFor(() => ports.deliveries.some((d) => d.runId === started.runId));
      const view = await engine.status(SESSION, started.runId);
      expect(view.status).toBe("completed");
      const artifactsDir = workflowRunSpillDir(SESSION, dir);
      const spill0 = view.steps[0]?.spill;
      const spill1 = view.steps[1]?.spill;
      expect(view.steps[0]?.result).toBeUndefined();
      expect(view.steps[1]?.result).toBeUndefined();
      expect(spill0?.ref).toBeDefined();
      expect(spill1?.ref).toBeDefined();
      expect(parseSpillPart(spill0!.ref, started.runId)).toBe(1);
      expect(parseSpillPart(spill1!.ref, started.runId)).toBe(2);
      expect(readSpillEnvelope(spill0!, artifactsDir)).toEqual({ ok: true, value: big1, rawText: JSON.stringify(big1) });
      expect(readSpillEnvelope(spill1!, artifactsDir)).toEqual({ ok: true, value: big2, rawText: JSON.stringify(big2) });

      const bigResult = "c".repeat(70_000);
      const resultRun = await engine.start({
        mainSessionId: SESSION,
        scriptSource: workflowScript("big-result-flow", `return "c".repeat(70000);`),
      });
      await ports.waitFor(() => ports.deliveries.some((d) => d.runId === resultRun.runId));
      const resultView = await engine.status(SESSION, resultRun.runId);
      expect(resultView.status).toBe("completed");
      expect(resultView.result).toBeUndefined();
      expect(resultView.resultSpill?.ref).toBeDefined();
      const spilledResult = readSpillEnvelope(resultView.resultSpill!, artifactsDir);
      expect(spilledResult.ok ? spilledResult.value : undefined).toBe(bigResult);
    });

    it("(l) hasLiveWriter 与 interruptRunningRuns（shutdown / tree）", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const pending = deferred<AgentDispatchResult>();
      ports.setAgentHandler(async () => pending.promise);
      const engine = makeEngine(dir, ports);
      const script = workflowScript("live-flow", `const a = await agent({ name: "a", prompt: "p" }); return a.value;`);
      const run1 = await engine.start({ mainSessionId: SESSION, scriptSource: script });
      await ports.waitFor(() => ports.agentCalls.length === 1);
      expect(engine.hasLiveWriter(SESSION, run1.runId)).toBe(true);
      const interrupted = await engine.interruptRunningRuns(SESSION, "shutdown");
      expect(interrupted).toEqual([run1.runId]);
      const view1 = await engine.status(SESSION, run1.runId);
      expect(view1.status).toBe("interrupted");
      expect(view1.interruptedReason).toBe("shutdown");
      expect(ports.unregisterCalls.at(-1)).toEqual({ id: run1.runId, reason: "interrupted" });
      expect(ports.deliveries).toEqual([]);
      expect(engine.hasLiveWriter(SESSION, run1.runId)).toBe(false);
      pending.resolve(okResult("late"));

      const run2 = await engine.start({ mainSessionId: SESSION, scriptSource: script });
      await ports.waitFor(() => ports.agentCalls.length === 2);
      const tree = await engine.interruptRunningRuns(SESSION, "tree");
      expect(tree).toEqual([run2.runId]);
      expect((await engine.status(SESSION, run2.runId)).interruptedReason).toBe("tree");
      expect(engine.hasLiveWriter("other-session", run1.runId)).toBe(false);
      expect(existsSync(join(dir, "ext-sessions", SESSION, "workflow", "runs"))).toBe(true);
    });

    it("(m) declared 模型不依赖宿主缺省且经 ports.resolveModel 规范化后写入 step.started.model", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const resolveSelections: Array<ModelSelection | undefined> = [];
      ports.resolveModelTransform = (input) => {
        resolveSelections.push(input.selection);
        if (input.selection === undefined) throw new WorkflowOpError("model_unavailable", "host default down");
        // 宿主规范化：档位缺省补 medium，别名 alias-x 归一到真实 model-x
        return {
          provider: input.selection.provider,
          modelId: input.selection.modelId === "alias-x" ? "model-x" : input.selection.modelId,
          thinkingLevel: input.selection.thinkingLevel ?? "medium",
        };
      };
      ports.setAgentHandler(async (input) => okResult({ model: input.model }));
      const engine = makeEngine(dir, ports);
      // 显式 initialModel 供 start 预检；步骤 0 显式 declared（:low），步骤 1 用 spec.initialModel——都不走宿主缺省
      const script = workflowScript(
        "declared-model-flow",
        `const a = await agent({ name: "a", prompt: "p", model: "prov/alias-x:low" });
const b = await agent({ name: "b", prompt: "q" });
return { a: a.value, b: b.value };`,
      );
      const started = await engine.start({
        mainSessionId: SESSION,
        scriptSource: script,
        initialModel: { provider: "init", modelId: "m0" },
      });
      await ports.waitFor(() => ports.deliveries.length >= 1);
      const view = await engine.status(SESSION, started.runId);
      expect(view.status).toBe("completed");
      expect(view.steps[0]?.model).toEqual({ provider: "prov", modelId: "model-x", thinkingLevel: "low" });
      expect(view.steps[1]?.model).toEqual({ provider: "init", modelId: "m0", thinkingLevel: "medium" });
      // 派发参数携带规范化后的模型；除 start 预检外，运行期步骤解析从不触碰 selection: undefined
      expect(ports.agentCalls[0]?.model).toEqual({ provider: "prov", modelId: "model-x", thinkingLevel: "low" });
      expect(resolveSelections).toEqual([
        { provider: "init", modelId: "m0" },
        { provider: "prov", modelId: "alias-x", thinkingLevel: "low" },
        // spec.initialModel 在 start 预检时已规范化补了 medium
        { provider: "init", modelId: "m0", thinkingLevel: "medium" },
      ]);
    });

    it("(n) 新步运行中宿主缺省不可用 → run.interrupted 可恢复中断（非 failed / 无错位 settled），修好后 resume 完成", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      ports.setAgentHandler(async (input) => {
        if (input.stepIndex === 0) {
          // step0 派发落定后宿主缺省失效——确定性触发下一新步模型解析失败，零时序猜测
          ports.hostDefaultUnavailable = true;
          return okResult("first-out");
        }
        return okResult("second-out");
      });
      const engine = makeEngine(dir, ports);
      const script = workflowScript(
        "frontier-host-down",
        `const a = await agent({ name: "first", prompt: "one" });
const b = await agent({ name: "second", prompt: "two" });
return { a: a.value, b: b.value };`,
      );
      const started = await engine.start({ mainSessionId: SESSION, scriptSource: script });
      await ports.waitFor(() => ports.unregisterCalls.some((u) => u.id === started.runId && u.reason === "interrupted"));
      const interrupted = await engine.status(SESSION, started.runId);
      expect(interrupted.status).toBe("interrupted");
      expect(interrupted.error).toBeUndefined();
      expect(interrupted.steps).toHaveLength(1); // 失败的新步未写半截 step.started
      expect(interrupted.steps[0]?.status).toBe("done");
      expect(ports.deliveries).toEqual([]); // 不发终局 failed 通知
      expect(ports.agentCalls).toHaveLength(1); // step1 未派发
      const logPath = workflowRunLogPath(SESSION, started.runId, dir);
      expect(readRunLogEvents(logPath).map((e) => e.type)).toEqual([
        "run.created",
        "step.started",
        "step.settled",
        "run.interrupted",
      ]);

      // 宿主缺省恢复 → resume：step0 回放不重派，step1 以 attempt=1 正常执行并 completed
      ports.hostDefaultUnavailable = false;
      const resumed = await engine.resume(SESSION, started.runId);
      expect(resumed.status).toBe("running");
      await ports.waitFor(() => ports.deliveries.length >= 1);
      const done = await engine.status(SESSION, started.runId);
      expect(done.status).toBe("completed");
      expect(done.result).toEqual({ a: "first-out", b: "second-out" });
      expect(ports.agentCalls.map((c) => [c.stepIndex, c.attempt])).toEqual([
        [0, 1],
        [1, 1],
      ]);
      expect(ports.deliveries.map((d) => d.outcome)).toEqual(["completed"]);
    });

    it("(o) frontier attempt+1 模型解析失败 → run.interrupted 不撞 replay_mismatch、不写 attempt 2 半截记录，恢复后 resume 完成", async () => {
      const dir = makeTempDir();
      const ports = new FakeWorkflowPorts(dir);
      const runId = "wf-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const script = workflowScript(
        "frontier-replay-model",
        `const a = await agent({ name: "first", prompt: "one" });
const b = await agent({ name: "second", prompt: "two" });
return { a: a.value, b: b.value };`,
      );
      writeManualRun({
        dataDir: dir,
        mainSessionId: SESSION,
        runId,
        scriptSource: script,
        owner: { pid: 999_996, pidStartTimeSec: 1 },
        extraEvents: [
          { type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "first", inputHash: agentInputHash({ prompt: "one", name: "first" }), model: HOST_DEFAULT },
          { type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", result: okEnvelope("first-out") },
          { type: "step.started", stepIndex: 1, kind: "agent", attempt: 1, name: "second", inputHash: agentInputHash({ prompt: "two", name: "second" }), model: HOST_DEFAULT },
          { type: "run.interrupted", reason: "user_stop" },
        ],
      });
      // 预检以 step.model（selection 非空）评估通过；执行时脚本未声明 model → 解析宿主缺省（selection: undefined）抛 model_unavailable
      ports.resolveModelTransform = (input) => {
        if (input.selection === undefined) throw new WorkflowOpError("model_unavailable", "host default down at dispatch");
        return { ...input.selection };
      };
      ports.setAgentHandler(async () => okResult("second-out"));
      const engine = makeEngine(dir, ports);
      const resumed1 = await engine.resume(SESSION, runId);
      expect(resumed1.status).toBe("running");
      await ports.waitFor(() => ports.unregisterCalls.some((u) => u.id === runId && u.reason === "interrupted"));

      const after = await engine.status(SESSION, runId);
      expect(after.status).toBe("interrupted");
      expect(after.error).toBeUndefined();
      expect(ports.deliveries).toEqual([]);
      expect(ports.agentCalls).toEqual([]); // frontier attempt 2 未派发
      const logPath = workflowRunLogPath(SESSION, runId, dir);
      const midEvents = readRunLogEvents(logPath);
      expect(midEvents.some((e) => e.type === "step.started" && e.attempt === 2)).toBe(false);
      expect(midEvents.some((e) => e.type === "step.settled" && e.stepIndex === 1)).toBe(false);
      expect(midEvents.some((e) => e.type === "run.settled")).toBe(false);

      // 恢复宿主缺省后再 resume：同一 frontier 以 attempt=2 正常派发完成
      delete ports.resolveModelTransform;
      await engine.resume(SESSION, runId);
      await ports.waitFor(() => ports.deliveries.length >= 1);
      const done = await engine.status(SESSION, runId);
      expect(done.status).toBe("completed");
      expect(done.result).toEqual({ a: "first-out", b: "second-out" });
      expect(done.steps[1]?.attempt).toBe(2);
      expect(ports.agentCalls.map((c) => [c.stepIndex, c.attempt])).toEqual([[1, 2]]);
    });
  },
);
