// G4-3 序列矩阵 · spill / effect / 结算竞速（真实 worker 线程 + 真实 mkdtemp spill fs；TAIJI_TEST_INTEGRATION=1 门控）。
//
// 覆盖设计 §10 终局族与扩展面中 workflow-engine.test.ts 未覆盖的缺口：
// (s1) spill 阈值边界经引擎：envelope 恰 131072 字节内联 / 131073 字节外套 resultSpill 读回
// (s2) 跨 resume 的 spill part 续号：step0(part1) → step1(part2) → run result(part3) 互不覆盖
// (s3) run 结果 BigInt（可结构化克隆到达宿主）→ 宿主结算 failed，error 含 value_not_serializable
// (s4) 步值不可序列化 → 步失败信封 value_not_serializable，脚本可见且后续步继续
// (s5) 步值 undefined 规范为 null；脚本 return undefined → completed 无 result
// (s6) spill 写失败（artifacts 路径被常规文件占用）→ failed，error 含 spill_write_failed，不降级内联
// (s7) effect 成功 / EffectHandlerError 码传播 / 未知 effect 不消耗 ordinal / idempotencyKey
// (s8) 结算竞速与迟到帧（ControllableWorkerHost）：return/exit 胜出后其余帧全部忽略
//
// 零定时器零 sleep：等待全部经 ports.waitFor / await 操作 promise / flushEventLoop。

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  INTEGRATION_TESTS_ENABLED,
  INTEGRATION_TESTS_SKIP_REASON,
} from "../../../../../test-guard/integration-gate.ts";
import { EffectHandlerError } from "../application/effect-registry.ts";
import { SPILL_THRESHOLD_BYTES, parseSpillPart } from "../persistence/spill.ts";
import type { AgentDispatchResult } from "../engine/ports.ts";
import {
  ControllableWorkerHost,
  exactEnvelopeValue,
  eventsOfType,
  fixtureScript,
  flushEventLoop,
  okResult,
  readSpill,
  SequenceEnv,
} from "./helpers/sequence-harness.ts";

const SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

function envelopeValueOf(envelope: ReturnType<typeof readSpill>): unknown {
  return envelope.ok ? envelope.value : undefined;
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`workflow 序列矩阵 · spill / effect / 结算（真实 worker + fs）${SUFFIX}`, () => {
  it(
    "(s1) spill 阈值边界经引擎：envelope 恰 131072 字节内联 / 131073 字节外套 resultSpill 读回",
    async () => {
      const env = new SequenceEnv();
      try {
        const inlineValue = exactEnvelopeValue(SPILL_THRESHOLD_BYTES);
        const inlineRun = await env.engine.start({
          mainSessionId: env.session,
          scriptSource: fixtureScript("return-arg"),
          args: { value: inlineValue },
        });
        await env.waitDelivery(inlineRun.runId);
        const inlineView = await env.engine.status(env.session, inlineRun.runId);
        expect(inlineView.status).toBe("completed");
        expect(inlineView.result).toBe(inlineValue);
        expect(inlineView.resultSpill).toBeUndefined();
        expect(existsSync(env.artifactsDir())).toBe(false);

        const spillValue = exactEnvelopeValue(SPILL_THRESHOLD_BYTES + 1);
        const spillRun = await env.engine.start({
          mainSessionId: env.session,
          scriptSource: fixtureScript("return-arg"),
          args: { value: spillValue },
        });
        await env.waitDelivery(spillRun.runId);
        const spillView = await env.engine.status(env.session, spillRun.runId);
        expect(spillView.status).toBe("completed");
        expect(spillView.result).toBeUndefined();
        expect(spillView.resultSpill?.ref).toBe(`wf-${spillRun.runId}-1.json`);
        const spilled = readSpill(spillView.resultSpill!, env.artifactsDir());
        expect(envelopeValueOf(spilled)).toBe(spillValue);
        expect(readdirSync(env.artifactsDir())).toEqual([`wf-${spillRun.runId}-1.json`]);
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(s2) 跨 resume 的 spill part 续号：step0(part1) → stop → resume step1(part2) → run result(part3) 互不覆盖",
    async () => {
      const env = new SequenceEnv();
      try {
        const big = (seed: string) => seed.repeat(70000);
        let release: ((result: AgentDispatchResult) => void) | undefined;
        env.ports.setAgentHandler(async (input) => {
          if (input.stepIndex === 0) return okResult(big("a"));
          return new Promise<AgentDispatchResult>((resolve) => { release = resolve; });
        });
        const started = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("spill-chain") });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 2);
        await env.engine.stop(env.session, started.runId);
        const spill1 = (await env.engine.status(env.session, started.runId)).steps[0]?.spill;
        expect(spill1).toBeDefined();
        expect(parseSpillPart(spill1!.ref, started.runId)).toBe(1);
        release?.(okResult(big("b")));
        await env.engine.resume(env.session, started.runId);
        // release 已被 attempt2 派发重指：结算 frontier 步（attempt 2）
        await env.ports.waitFor(() => env.ports.agentCalls.length === 3);
        release?.(okResult(big("b")));
        await env.waitDelivery(started.runId);
        const done = await env.engine.status(env.session, started.runId);
        expect(done.status).toBe("completed");
        const spill2 = done.steps[1]?.spill;
        expect(spill2).toBeDefined();
        expect(parseSpillPart(spill2!.ref, started.runId)).toBe(2);
        expect(done.result).toBeUndefined();
        expect(done.resultSpill).toBeDefined();
        expect(parseSpillPart(done.resultSpill!.ref, started.runId)).toBe(3);
        expect(readdirSync(env.artifactsDir()).sort()).toEqual([
          `wf-${started.runId}-1.json`,
          `wf-${started.runId}-2.json`,
          `wf-${started.runId}-3.json`,
        ]);
        expect(envelopeValueOf(readSpill(spill1!, env.artifactsDir()))).toBe(big("a"));
        expect(envelopeValueOf(readSpill(spill2!, env.artifactsDir()))).toBe(big("b"));
        expect(envelopeValueOf(readSpill(done.resultSpill!, env.artifactsDir()))).toEqual({ a: big("a"), b: big("b") });
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(s3) run 结果 BigInt（可结构化克隆到达宿主）→ 宿主结算失败，error 含 value_not_serializable",
    async () => {
      const env = new SequenceEnv();
      try {
        const view = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("return-bigint") });
        await env.waitDelivery(view.runId);
        const done = await env.engine.status(env.session, view.runId);
        expect(done.status).toBe("failed");
        expect(done.error).toContain("value_not_serializable");
        expect(done.error).toContain("BigInt");
        expect(done.terminal).toBe(true);
        expect(done.result).toBeUndefined();
        expect(env.ports.deliveries.at(-1)).toMatchObject({ runId: view.runId, outcome: "failed" });
        const settled = eventsOfType(env.readEvents(view.runId), "run.settled");
        expect(settled).toHaveLength(1);
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(s4) 步值不可序列化 → 步失败信封 value_not_serializable，脚本可见且后续步继续",
    async () => {
      const env = new SequenceEnv();
      try {
        env.ports.setAgentHandler(async (input) => {
          if (input.stepIndex === 0) {
            return { envelope: { ok: true, value: { n: 1n } as unknown, rawText: "1" } };
          }
          return okResult("after");
        });
        const view = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("envelope-echo") });
        await env.waitDelivery(view.runId);
        const done = await env.engine.status(env.session, view.runId);
        expect(done.status).toBe("completed");
        expect(done.steps).toHaveLength(1);
        expect(done.steps[0]?.status).toBe("failed");
        expect(done.steps[0]?.result && !done.steps[0]!.result.ok ? done.steps[0]!.result.error.code : "").toBe(
          "value_not_serializable",
        );
        expect(done.result).toBe("value_not_serializable");
        const settled0 = eventsOfType(env.readEvents(view.runId), "step.settled").find((event) => event.stepIndex === 0);
        expect(settled0?.outcome).toBe("failed");
        expect(settled0?.result && !settled0.result.ok ? settled0.result.error.code : "").toBe("value_not_serializable");
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(s5) 步值 undefined 规范为 null 落盘读回一致；脚本 return undefined → completed 无 result",
    async () => {
      const env = new SequenceEnv();
      try {
        env.ports.setAgentHandler(async () => okResult(undefined));
        const run1 = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-one-step") });
        await env.waitDelivery(run1.runId);
        const done1 = await env.engine.status(env.session, run1.runId);
        expect(done1.status).toBe("completed");
        const settled = eventsOfType(env.readEvents(run1.runId), "step.settled")[0];
        expect(settled?.result).toEqual({ ok: true, value: null, rawText: "null" });
        expect(env.logText(run1.runId)).toContain('"value":null');
        expect(done1.result).toBeNull();

        const run2 = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("return-undefined") });
        await env.waitDelivery(run2.runId);
        const done2 = await env.engine.status(env.session, run2.runId);
        expect(done2.status).toBe("completed");
        expect(done2.result).toBeUndefined();
        expect(done2.resultSpill).toBeUndefined();
        const settledEvent = eventsOfType(env.readEvents(run2.runId), "run.settled")[0];
        expect(settledEvent?.type === "run.settled" ? settledEvent.result : "present").toBeUndefined();
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(s6) spill 写失败（artifacts 路径被常规文件占用）→ run failed，error 含 spill_write_failed，不降级内联",
    async () => {
      const env = new SequenceEnv();
      try {
        const sessionDir = join(env.dir, "ext-sessions", env.session);
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(join(sessionDir, "artifacts"), "occupied by a regular file", "utf8");
        const big = "z".repeat(70000);
        const view = await env.engine.start({
          mainSessionId: env.session,
          scriptSource: fixtureScript("return-arg"),
          args: { value: big },
        });
        await env.waitDelivery(view.runId);
        const done = await env.engine.status(env.session, view.runId);
        expect(done.status).toBe("failed");
        expect(done.error).toContain("spill_write_failed");
        expect(done.result).toBeUndefined();
        expect(done.terminal).toBe(true);
        const settled = eventsOfType(env.readEvents(view.runId), "run.settled")[0];
        expect(settled?.type === "run.settled" ? settled.outcome : "").toBe("failed");
        expect(env.ports.deliveries.at(-1)).toMatchObject({ runId: view.runId, outcome: "failed" });
        expect(env.ports.unregisterCalls.at(-1)).toEqual({ id: view.runId, reason: "failed" });
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(s7) effect 成功 / EffectHandlerError 码传播 / 未知 effect 不消耗 ordinal / idempotencyKey=runId:stepIndex",
    async () => {
      const env = new SequenceEnv({
        registrySetup: (registry) => {
          registry.register("echo", (input) => ({ echoed: input }));
          registry.register("denied", () => {
            throw new EffectHandlerError("denied", "effect handler rejected the input");
          });
        },
      });
      try {
        const view = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("effect-matrix") });
        await env.waitDelivery(view.runId);
        const done = await env.engine.status(env.session, view.runId);
        expect(done.status).toBe("completed");
        // 未知 effect 在 step.started 前拒绝且不消耗 ordinal：最终 echo 复用 stepIndex 2（共 3 步）
        expect(done.steps.map((step) => step.stepIndex)).toEqual([0, 1, 2]);
        expect(done.steps.map((step) => step.kind)).toEqual(["effect", "effect", "effect"]);
        const result = done.result as { ok: unknown; fail: string; unknown: string; after: unknown };
        expect(result.ok).toEqual({ echoed: { v: 1 } });
        expect(result.fail).toBe("denied");
        expect(result.unknown).toBe("unknown_effect");
        expect(result.after).toEqual({ echoed: { v: 4 } });
        const events = env.readEvents(view.runId);
        expect(eventsOfType(events, "step.started").map((event) => event.stepIndex)).toEqual([0, 1, 2]);
        expect(eventsOfType(events, "step.settled").map((event) => event.stepIndex)).toEqual([0, 1, 2]);
        // 未知 effect 从未到达 runEffect（step.started 前拒绝）
        expect(env.ports.effectCalls.map((call) => `${call.name}:${call.stepIndex}`)).toEqual(["echo:0", "denied:1", "echo:2"]);
        expect(env.ports.handlerCalls).toEqual([
          `echo:${view.runId}:0`,
          `denied:${view.runId}:1`,
          `echo:${view.runId}:2`,
        ]);
        expect(env.ports.effectCalls.map((call) => call.idempotencyKey)).toEqual([
          `${view.runId}:0`,
          `${view.runId}:1`,
          `${view.runId}:2`,
        ]);
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(s8) 结算竞速与迟到帧：return 胜出后 call/exit/return 全忽略；exit 胜出后在途派发回执忽略",
    async () => {
      const env = new SequenceEnv();
      try {
        const hosts: ControllableWorkerHost[] = [];
        let release: ((result: AgentDispatchResult) => void) | undefined;
        env.ports.setAgentHandler(async () => new Promise<AgentDispatchResult>((resolve) => { release = resolve; }));
        const racingEngine = env.addEngine({
          createWorker: (deps) => {
            const host = new ControllableWorkerHost(deps);
            hosts.push(host);
            return host;
          },
        });
        const completed = await racingEngine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-one-step") });
        const winner = hosts.at(-1)!;
        winner.emit({ type: "call", callId: 1, kind: "agent", opts: { name: "only", prompt: "single" } });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 1);
        winner.emit({ type: "return", value: "done" });
        await env.waitDelivery(completed.runId);
        expect((await racingEngine.status(env.session, completed.runId)).status).toBe("completed");
        const eventsAfterComplete = env.readEvents(completed.runId);
        const callsAfterComplete = env.ports.agentCalls.length;
        winner.emit({ type: "call", callId: 2, kind: "agent", opts: { name: "late", prompt: "late" } });
        winner.emitExit({ exitCode: 0 });
        winner.emit({ type: "return", value: "late-return" });
        release?.(okResult("late"));
        await flushEventLoop();
        expect(env.readEvents(completed.runId)).toEqual(eventsAfterComplete);
        expect(env.ports.agentCalls).toHaveLength(callsAfterComplete);
        expect(env.ports.deliveries.filter((d) => d.runId === completed.runId)).toHaveLength(1);
        expect(eventsOfType(eventsAfterComplete, "step.started")).toHaveLength(1);

        const exited = await racingEngine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-one-step") });
        const loser = hosts.at(-1)!;
        loser.emit({ type: "call", callId: 1, kind: "agent", opts: { name: "only", prompt: "single" } });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 2);
        loser.emitExit({ exitCode: 3 });
        await env.waitDelivery(exited.runId);
        const failed = await racingEngine.status(env.session, exited.runId);
        expect(failed.status).toBe("failed");
        expect(failed.error).toContain("worker_exit");
        const exitedEvents = env.readEvents(exited.runId);
        expect(eventsOfType(exitedEvents, "step.started")).toHaveLength(1);
        expect(eventsOfType(exitedEvents, "step.settled")).toHaveLength(0);
        const eventsAfterExit = env.readEvents(exited.runId);
        release?.(okResult("late"));
        await flushEventLoop();
        expect(env.readEvents(exited.runId)).toEqual(eventsAfterExit);
      } finally {
        await env.dispose();
      }
    },
  );
});
