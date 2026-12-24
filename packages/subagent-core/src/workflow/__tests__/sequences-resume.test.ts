// G4-3 序列矩阵 · resume / 回放（真实 worker 线程 + 真实 run log fs；TAIJI_TEST_INTEGRATION=1 门控）。
//
// 覆盖设计 §10 resume 族中 workflow-engine.test.ts 未覆盖的缺口：
// (r1) 并发步骤乱序落定 → 重放按历史首次落定序释放 envelope（脚本侧 log 序验证）
// (r2) 回放依据 spill 被篡改（sha256 不符）→ resume replay_unavailable 零写入
// (r3) modelOverride 指向不可用模型且存在 frontier → resume model_unavailable 零写入；修正后可续
// (r4) 重放 step 身份漂移（name 变更）→ run failed，error 含 replay_mismatch
// (r5) 已落定 effect 回放不重跑；frontier 重派同 idempotencyKey（runId:stepIndex）attempt+1
// (r6) worker 启动失败（createWorker 抛错）→ failed，error 含 worker_start_failed
//
// 零定时器零 sleep：等待全部经 ports.waitFor / await 操作 promise / flushEventLoop。

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  INTEGRATION_TESTS_ENABLED,
  INTEGRATION_TESTS_SKIP_REASON,
} from "../../../../../test-guard/integration-gate.ts";
import { agentInputHash } from "../domain/input-hash.ts";
import type { AgentDispatchResult } from "../engine/ports.ts";
import {
  expectOpError,
  eventsOfType,
  fixtureScript,
  HOST_DEFAULT,
  okEnvelope,
  okResult,
  SequenceEnv,
} from "./helpers/sequence-harness.ts";

const SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

const DEAD_OWNER = { pid: 999_991, pidStartTimeSec: 1_700_000_000 };

function settleOrderOf(env: SequenceEnv, runId: string): Array<number | undefined> {
  return eventsOfType(env.readEvents(runId), "step.settled").map((event) => event.stepIndex);
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`workflow 序列矩阵 · resume / 回放（真实 worker + fs）${SUFFIX}`, () => {
  it(
    "(r1) 并发步骤乱序落定 → 重放按历史首次落定序释放 envelope（脚本侧 log 序验证）",
    async () => {
      const env = new SequenceEnv();
      try {
        const settles: Array<{ stepIndex: number; resolve: (result: AgentDispatchResult) => void }> = [];
        env.ports.setAgentHandler(async (input) => new Promise<AgentDispatchResult>((resolve) => {
          settles.push({ stepIndex: input.stepIndex, resolve });
        }));
        const started = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-concurrent") });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 2);
        const bCall = settles.find((entry) => entry.stepIndex === 1);
        const aCall = settles.find((entry) => entry.stepIndex === 0);
        expect(bCall).toBeDefined();
        expect(aCall).toBeDefined();
        // 确定性乱序：先结算 b(step1)，观察到脚本侧 b-done 日志（证明 b 的 step.settled 已提交
        // 且结果已回发）后再结算 a(step0)，事件流首次落定序恒为 [1, 0]。
        bCall!.resolve(okResult("b-out"));
        await env.ports.waitFor(() => env.ports.logs.some((l) => l.message === "b-done true"));
        aCall!.resolve(okResult("a-out"));
        await env.ports.waitFor(() => env.ports.agentCalls.length === 3);
        await env.engine.stop(env.session, started.runId);
        settles.find((entry) => entry.stepIndex === 2)?.resolve(okResult("c-out-late"));
        const doneLogs = () => env.ports.logs
          .filter((l) => l.message === "b-done true" || l.message === "a-done true")
          .map((l) => l.message);
        expect(doneLogs()).toEqual(["b-done true", "a-done true"]);
        const firstSettleOrder = settleOrderOf(env, started.runId);
        expect(firstSettleOrder).toEqual([1, 0]);

        env.ports.setAgentHandler(async () => okResult("c-out"));
        const resumed = await env.engine.resume(env.session, started.runId);
        expect(resumed.status).toBe("running");
        await env.waitDelivery(started.runId);
        const done = await env.engine.status(env.session, started.runId);
        expect(done.status).toBe("completed");
        expect(done.result).toEqual({ a: "a-out", b: "b-out", c: "c-out" });
        // 重放期释放顺序 = 历史首次落定序（从事件流推导，不假设到达序）：
        // 落定序 [1,0] → b 的 call-result 先回发 → 脚本侧 b-done 先于 a-done
        const expectedReplayLogs = firstSettleOrder.map((stepIndex) => (stepIndex === 0 ? "a-done true" : "b-done true"));
        expect(doneLogs().slice(firstSettleOrder.length)).toEqual(expectedReplayLogs);
        const events = env.readEvents(started.runId);
        // frontier 是 step2(c)：attempt+1 重派；已落定 step0/step1 不回改不重派
        const frontierStarted = eventsOfType(events, "step.started").filter((event) => event.stepIndex === 2);
        expect(frontierStarted.map((event) => event.attempt)).toEqual([1, 2]);
        const settledFrontier = eventsOfType(events, "step.settled").filter((event) => event.stepIndex === 2);
        expect(settledFrontier.map((event) => event.attempt)).toEqual([2]);
        for (const stepIndex of [0, 1]) {
          const startedEvents = eventsOfType(events, "step.started").filter((event) => event.stepIndex === stepIndex);
          expect(startedEvents.map((event) => event.attempt)).toEqual([1]);
          const settledEvents = eventsOfType(events, "step.settled").filter((event) => event.stepIndex === stepIndex);
          expect(settledEvents.map((event) => event.attempt)).toEqual([1]);
        }
        expect(env.ports.agentCalls.map((call) => call.stepIndex)).toEqual([0, 1, 2, 2]);
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(r2) 回放依据 spill 被篡改（sha256 不符）→ resume replay_unavailable 零写入",
    async () => {
      const env = new SequenceEnv();
      try {
        const big = "x".repeat(70000);
        let release: ((result: AgentDispatchResult) => void) | undefined;
        env.ports.setAgentHandler(async (input) => {
          if (input.stepIndex === 0) return okResult(big);
          return new Promise<AgentDispatchResult>((resolve) => { release = resolve; });
        });
        const started = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-two-steps") });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 2);
        await env.engine.stop(env.session, started.runId);
        const spill = (await env.engine.status(env.session, started.runId)).steps[0]?.spill;
        expect(spill).toBeDefined();
        const spillPath = join(env.artifactsDir(), spill!.ref);
        const original = readFileSync(spillPath, "utf8");
        writeFileSync(spillPath, original.replace("xxxx", "yyyy"), "utf8");

        const before = env.logText(started.runId);
        await expectOpError(env.engine.resume(env.session, started.runId), "replay_unavailable");
        expect(env.logText(started.runId)).toBe(before);
        expect(env.published.filter((p) => p.runId === started.runId)).toHaveLength(5);
        release?.(okResult("late"));
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(r3) modelOverride 指向不可用模型且存在 frontier → resume model_unavailable 零写；修正模型后可续",
    async () => {
      const env = new SequenceEnv();
      try {
        const runId = "wf-73737373-7373-4737-8737-737373737373";
        const hash0 = agentInputHash({ prompt: "one", name: "first" });
        const hash1 = agentInputHash({ prompt: "two", name: "second" });
        env.manualRun({
          runId,
          scriptSource: fixtureScript("agent-two-steps"),
          owner: DEAD_OWNER,
          extraEvents: [
            { type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "first", inputHash: hash0, model: HOST_DEFAULT },
            { type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", result: okEnvelope("a-out") },
            { type: "step.started", stepIndex: 1, kind: "agent", attempt: 1, name: "second", inputHash: hash1, model: HOST_DEFAULT },
            { type: "run.interrupted", reason: "user_stop" },
            { type: "model.overridden", model: { provider: "unavailable", modelId: "m" } },
          ],
        });
        const before = env.logText(runId);
        await expectOpError(env.engine.resume(env.session, runId), "model_unavailable");
        expect(env.logText(runId)).toBe(before);
        expect(env.ports.agentCalls).toEqual([]);

        const goodModel = { provider: "prov", modelId: "model-b" };
        const modeled = await env.engine.setModel(env.session, runId, goodModel);
        expect(modeled.status).toBe("interrupted");
        expect(modeled.modelOverride).toEqual(goodModel);
        env.ports.setAgentHandler(async () => okResult("second-out"));
        const resumed = await env.engine.resume(env.session, runId);
        expect(resumed.status).toBe("running");
        await env.waitDelivery(runId);
        const done = await env.engine.status(env.session, runId);
        expect(done.status).toBe("completed");
        expect(done.result).toEqual({ a: "a-out", b: "second-out" });
        expect(done.steps[0]?.attempt).toBe(1);
        expect(done.steps[0]?.result).toEqual(okEnvelope("a-out"));
        expect(done.steps[1]?.attempt).toBe(2);
        expect(done.steps[1]?.model).toEqual(goodModel);
        const events = env.readEvents(runId);
        expect(eventsOfType(events, "run.resumed")).toHaveLength(1);
        expect(eventsOfType(events, "run.interrupted").map((event) => event.reason)).toEqual(["user_stop"]);
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(r4) 重放 step 身份漂移（name 变更）→ run failed，error 含 replay_mismatch，已落定步不回改",
    async () => {
      const env = new SequenceEnv();
      try {
        const runId = "wf-74747474-7474-4747-8747-747474747474";
        env.manualRun({
          runId,
          scriptSource: fixtureScript("agent-one-step"),
          owner: DEAD_OWNER,
          extraEvents: [
            {
              type: "step.started",
              stepIndex: 0,
              kind: "agent",
              attempt: 1,
              name: "other",
              inputHash: agentInputHash({ prompt: "single", name: "only" }),
              model: HOST_DEFAULT,
            },
            { type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", result: okEnvelope("stale") },
            { type: "run.interrupted", reason: "user_stop" },
          ],
        });
        await env.engine.resume(env.session, runId);
        await env.waitDelivery(runId);
        const done = await env.engine.status(env.session, runId);
        expect(done.status).toBe("failed");
        expect(done.error).toContain("replay_mismatch");
        expect(done.error).toContain("name changed");
        expect(done.steps[0]?.status).toBe("done");
        expect(done.steps[0]?.result).toEqual(okEnvelope("stale"));
        expect(done.ops.resume).toEqual({ allowed: false, code: "already_terminal" });
        expect(env.ports.deliveries.at(-1)).toMatchObject({ runId, outcome: "failed" });
        expect(env.ports.unregisterCalls.at(-1)).toEqual({ id: runId, reason: "failed" });
        expect(env.ports.agentCalls).toEqual([]);
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(r5) 已落定 effect 回放不重跑；frontier 重派同 idempotencyKey（runId:stepIndex）attempt+1",
    async () => {
      const env = new SequenceEnv({
        registrySetup: (registry) => {
          registry.register("echo", (input, ctx) => {
            const step = (input as { step?: string }).step;
            if (step === "b" && ctx.attempt === 1) {
              return new Promise<unknown>(() => undefined);
            }
            return { echoed: input, attempt: ctx.attempt };
          });
        },
      });
      try {
        const started = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("effect-two-steps") });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 0 && env.ports.effectCalls.length === 2);
        await env.engine.stop(env.session, started.runId);
        const resumed = await env.engine.resume(env.session, started.runId);
        expect(resumed.status).toBe("running");
        await env.waitDelivery(started.runId);
        const done = await env.engine.status(env.session, started.runId);
        expect(done.status).toBe("completed");
        expect(done.steps).toHaveLength(2);
        expect(done.steps[0]?.attempt).toBe(1);
        expect(done.steps[1]?.attempt).toBe(2);
        expect(done.steps[1]?.model).toEqual(HOST_DEFAULT);
        expect(done.result).toEqual({
          a: { echoed: { step: "a" }, attempt: 1 },
          b: { echoed: { step: "b" }, attempt: 2 },
        });
        // 已落定 step0 回放不重跑（runEffect 只在首跑 + frontier 重派时调用）
        expect(env.ports.effectCalls.map((call) => `${call.stepIndex}:${call.attempt}`)).toEqual(["0:1", "1:1", "1:2"]);
        expect(env.ports.handlerCalls).toEqual([
          `echo:${started.runId}:0`,
          `echo:${started.runId}:1`,
          `echo:${started.runId}:1`,
        ]);
        expect(env.ports.unregisterCalls).toEqual([
          { id: started.runId, reason: "interrupted" },
          { id: started.runId, reason: "completed" },
        ]);
        expect(env.ports.pendingRegistrations.map((entry) => entry.resumed)).toEqual([false, true]);
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(r6) worker 启动失败（createWorker 抛错）→ run failed，error 含 worker_start_failed，pending 注销 + delivery",
    async () => {
      const env = new SequenceEnv();
      try {
        const boomEngine = env.addEngine({
          createWorker: () => {
            throw new Error("no thread available");
          },
        });
        const view = await boomEngine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-one-step") });
        expect(view.status).toBe("failed");
        expect(view.error).toContain("worker_start_failed");
        expect(view.terminal).toBe(true);
        await env.waitDelivery(view.runId);
        expect(env.ports.deliveries.at(-1)).toMatchObject({ runId: view.runId, outcome: "failed", notifyId: `wf-done:${view.runId}` });
        expect(env.ports.unregisterCalls.at(-1)).toEqual({ id: view.runId, reason: "failed" });
        expect(env.readEvents(view.runId).map((event) => event.type)).toEqual(["run.created", "run.settled"]);
        expect(env.ports.agentCalls).toEqual([]);
        expect(await boomEngine.redeliverSettlement(env.session, view.runId)).toBe(true);
      } finally {
        await env.dispose();
      }
    },
  );
});
