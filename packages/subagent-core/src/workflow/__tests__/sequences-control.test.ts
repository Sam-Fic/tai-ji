// G4-3 序列矩阵 · 控制面（真实 worker 线程 + 真实 run log fs；TAIJI_TEST_INTEGRATION=1 门控）。
//
// 覆盖设计 §10 控制序列中 workflow-engine.test.ts 未覆盖的缺口：
// (c1) 跨进程对 live owner 的 running 四操作全拒零写（真实活 owner）
// (c2) stop→resume→resume 二次拒绝零写；running 中 setModel 不可用零写
// (c3) interrupted setModel 不可用零写；failed / cancelled 终态四操作 already_terminal
// (c4) deliverSettlement 抛错不炸引擎；redeliverSettlement 幂等键与返回值
// (c5) pending 注册/注销 reason 全集（completed/failed/cancelled/interrupted）与 resume 重登记
// (c6) hasLiveWriter 磁盘活/死 owner 全形态；tree 中断注销 pending 无通知；service 薄壳一致
// (c7) stop 后迟到结算 / worker exit 不写事件；publishEvent seq 严格 +1 且与读回一致
//
// 零定时器零 sleep：等待全部经 ports.waitFor / await 操作 promise / flushEventLoop。

import { afterEach, describe, expect, it } from "vitest";

import {
  INTEGRATION_TESTS_ENABLED,
  INTEGRATION_TESTS_SKIP_REASON,
} from "../../../../../test-guard/integration-gate.ts";
import { readPidStartTimeSec } from "../../shared/file-lock.ts";
import { WorkflowOpError } from "../application/errors.ts";
import { WorkflowService } from "../application/workflow-service.ts";
import type { AgentDispatchResult } from "../engine/ports.ts";
import {
  expectOpError,
  eventsOfType,
  fixtureScript,
  flushEventLoop,
  makeOwnerProbes,
  okResult,
  SequenceEnv,
} from "./helpers/sequence-harness.ts";

const SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

/** 挂起式 agent handler：每次派发把 resolve 推进队列，测试按序放行。 */
function hangHandler(ports: SequenceEnv["ports"]): Array<(result: AgentDispatchResult) => void> {
  const releases: Array<(result: AgentDispatchResult) => void> = [];
  ports.setAgentHandler(async () => new Promise<AgentDispatchResult>((resolve) => { releases.push(resolve); }));
  return releases;
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`workflow 序列矩阵 · 控制面（真实 worker + fs）${SUFFIX}`, () => {
  it(
    "(c1) 跨进程对 live owner 的 running 发 stop/discard/setModel/resume → run_already_running(owner_alive) 零写入",
    async () => {
      const env = new SequenceEnv();
      try {
        const owner = { pid: process.pid, pidStartTimeSec: readPidStartTimeSec(process.pid) };
        expect(owner.pidStartTimeSec).toBeDefined();
        const runId = "wf-51515151-5151-4515-8151-515151515151";
        env.manualRun({ runId, scriptSource: fixtureScript("agent-one-step"), owner });
        const statusView = await env.engine.status(env.session, runId);
        expect(statusView.status).toBe("running");
        expect(statusView.ownerAlive).toBe(true);
        const before = env.logText(runId);
        await expectOpError(env.engine.stop(env.session, runId), "run_already_running", "owner_alive");
        await expectOpError(env.engine.discard(env.session, runId), "run_already_running", "owner_alive");
        await expectOpError(
          env.engine.setModel(env.session, runId, { provider: "p", modelId: "m" }),
          "run_already_running",
          "owner_alive",
        );
        await expectOpError(env.engine.resume(env.session, runId), "run_already_running", "owner_alive");
        expect(env.logText(runId)).toBe(before);
        expect(env.ports.unregisterCalls).toEqual([]);
        expect(env.ports.deliveries).toEqual([]);
        expect(env.published).toEqual([]);
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(c2) stop→resume→resume 第二次 run_already_running(owner_alive) 零写；running 中 setModel 不可用 → model_unavailable 零写",
    async () => {
      const env = new SequenceEnv();
      try {
        const releases = hangHandler(env.ports);
        const started = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-one-step") });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 1);
        await env.engine.stop(env.session, started.runId);
        const resumed = await env.engine.resume(env.session, started.runId);
        expect(resumed.status).toBe("running");
        await env.ports.waitFor(() => env.ports.agentCalls.length === 2);
        const seqBefore = (await env.engine.status(env.session, started.runId)).seq;
        const publishedBefore = env.published.filter((p) => p.runId === started.runId).length;
        await expectOpError(env.engine.resume(env.session, started.runId), "run_already_running", "owner_alive");
        expect((await env.engine.status(env.session, started.runId)).seq).toBe(seqBefore);

        const before = env.logText(started.runId);
        await expectOpError(
          env.engine.setModel(env.session, started.runId, { provider: "unavailable", modelId: "m" }),
          "model_unavailable",
        );
        expect(env.logText(started.runId)).toBe(before);
        expect(env.published.filter((p) => p.runId === started.runId)).toHaveLength(publishedBefore);
        releases.at(-1)?.(okResult("late"));
        await env.waitDelivery(started.runId);
        expect((await env.engine.status(env.session, started.runId)).status).toBe("completed");
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(c3) interrupted 上 setModel 不可用零写；failed / cancelled 终态四操作全 already_terminal",
    async () => {
      const env = new SequenceEnv();
      try {
        const releases = hangHandler(env.ports);
        const interrupted = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-one-step") });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 1);
        await env.engine.stop(env.session, interrupted.runId);
        const before = env.logText(interrupted.runId);
        await expectOpError(
          env.engine.setModel(env.session, interrupted.runId, { provider: "unavailable", modelId: "m" }),
          "model_unavailable",
        );
        expect(env.logText(interrupted.runId)).toBe(before);
        releases[0]?.(okResult("late"));

        const failed = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("throw-error") });
        await env.waitDelivery(failed.runId);
        expect((await env.engine.status(env.session, failed.runId)).status).toBe("failed");
        await expectOpError(env.engine.stop(env.session, failed.runId), "already_terminal");
        await expectOpError(env.engine.discard(env.session, failed.runId), "already_terminal");
        await expectOpError(env.engine.resume(env.session, failed.runId), "already_terminal");
        await expectOpError(
          env.engine.setModel(env.session, failed.runId, { provider: "p", modelId: "m" }),
          "already_terminal",
        );

        const cancelled = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-one-step") });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 2);
        await env.engine.discard(env.session, cancelled.runId);
        expect((await env.engine.status(env.session, cancelled.runId)).status).toBe("cancelled");
        await expectOpError(env.engine.stop(env.session, cancelled.runId), "already_terminal");
        await expectOpError(env.engine.discard(env.session, cancelled.runId), "already_terminal");
        await expectOpError(env.engine.resume(env.session, cancelled.runId), "already_terminal");
        await expectOpError(
          env.engine.setModel(env.session, cancelled.runId, { provider: "p", modelId: "m" }),
          "already_terminal",
        );
        releases[1]?.(okResult("late"));
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(c4) deliverSettlement 抛错不炸引擎；redeliverSettlement 幂等键 wf-done:<runId>，非终态返回 false",
    async () => {
      const env = new SequenceEnv();
      try {
        env.ports.deliverThrows = true;
        const done = await env.engine.start({
          mainSessionId: env.session,
          scriptSource: fixtureScript("return-arg"),
          args: { value: 42 },
        });
        await env.ports.waitFor(() => env.ports.deliveries.some((d) => d.runId === done.runId));
        expect((await env.engine.status(env.session, done.runId)).status).toBe("completed");
        expect(env.ports.deliveries).toHaveLength(1);
        expect(env.ports.deliveries[0]?.notifyId).toBe(`wf-done:${done.runId}`);
        expect(env.ports.logs.some((l) => l.level === "warn" && l.message === "deliverSettlement failed")).toBe(true);
        expect(await env.engine.redeliverSettlement(env.session, done.runId)).toBe(false);
        expect(env.ports.deliveries).toHaveLength(2);
        env.ports.deliverThrows = false;
        expect(await env.engine.redeliverSettlement(env.session, done.runId)).toBe(true);
        expect(env.ports.deliveries).toHaveLength(3);
        expect(env.ports.deliveries.every((d) => d.notifyId === `wf-done:${done.runId}` && d.outcome === "completed")).toBe(true);

        const releases = hangHandler(env.ports);
        const running = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-one-step") });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 1);
        expect(await env.engine.redeliverSettlement(env.session, running.runId)).toBe(false);
        expect(env.ports.deliveries.filter((d) => d.runId === running.runId)).toHaveLength(0);
        releases[0]?.(okResult("late"));
        await env.waitDelivery(running.runId);
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(c5) pending 注册/注销 reason 全集（completed/failed/cancelled/interrupted）与 resume 重新登记 resumed:true",
    async () => {
      const env = new SequenceEnv();
      try {
        const releases = hangHandler(env.ports);
        const done = await env.engine.start({
          mainSessionId: env.session,
          scriptSource: fixtureScript("return-arg"),
          args: { value: "x" },
        });
        await env.waitDelivery(done.runId);
        const failed = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("throw-error") });
        await env.waitDelivery(failed.runId);
        const cancelled = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-one-step") });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 1);
        await env.engine.discard(env.session, cancelled.runId);
        releases[0]?.(okResult("late"));

        const resumed = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-one-step") });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 2);
        await env.engine.stop(env.session, resumed.runId);
        releases[1]?.(okResult("abandoned"));
        const resumedAgain = await env.engine.resume(env.session, resumed.runId);
        expect(resumedAgain.status).toBe("running");
        await env.ports.waitFor(() => env.ports.agentCalls.length === 3);
        releases[2]?.(okResult("second"));
        await env.waitDelivery(resumed.runId);

        expect(env.ports.pendingRegistrations.filter((r) => r.id === done.runId)).toEqual([
          { id: done.runId, name: "return-arg", resumed: false },
        ]);
        expect(env.ports.pendingRegistrations.filter((r) => r.id === resumed.runId)).toEqual([
          { id: resumed.runId, name: "agent-one-step", resumed: false },
          { id: resumed.runId, name: "agent-one-step", resumed: true },
        ]);
        expect(env.ports.unregisterCalls).toEqual([
          { id: done.runId, reason: "completed" },
          { id: failed.runId, reason: "failed" },
          { id: cancelled.runId, reason: "cancelled" },
          { id: resumed.runId, reason: "interrupted" },
          { id: resumed.runId, reason: "completed" },
        ]);
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(c6) hasLiveWriter 全形态（actor / 磁盘活 owner / 磁盘死 owner / 异会话）；tree 中断注销 pending 无通知；service 薄壳一致",
    async () => {
      const env = new SequenceEnv();
      try {
        const service = new WorkflowService(env.engine);
        const releases = hangHandler(env.ports);
        const run = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-one-step") });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 1);
        expect(env.engine.hasLiveWriter(env.session, run.runId)).toBe(true);
        expect(service.hasLiveWriter(env.session, run.runId)).toBe(true);

        const foreignPid = 4242;
        const foreignStart = 1_700_000_000;
        const foreignEngine = env.addEngine({
          ownerProbes: makeOwnerProbes({
            isPidAlive: (pid) => pid === foreignPid,
            readStartTimeSec: (pid) => (pid === foreignPid ? foreignStart : undefined),
          }),
        });
        const diskId = "wf-62626262-6262-4626-8262-626262626262";
        env.manualRun({
          runId: diskId,
          scriptSource: fixtureScript("agent-one-step"),
          owner: { pid: foreignPid, pidStartTimeSec: foreignStart },
        });
        expect(foreignEngine.hasLiveWriter(env.session, diskId)).toBe(true);
        expect(env.engine.hasLiveWriter(env.session, diskId)).toBe(false);
        expect(env.engine.hasLiveWriter("sess-other", run.runId)).toBe(false);
        expect(env.engine.hasLiveWriter(env.session, "wf-not-a-uuid")).toBe(false);
        let caught: unknown;
        try {
          service.hasLiveWriter(env.session, "bad-id");
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(WorkflowOpError);
        expect((caught as WorkflowOpError).code).toBe("invalid_params");

        const tree = await env.engine.interruptRunningRuns(env.session, "tree");
        expect(tree).toEqual([run.runId]);
        expect((await env.engine.status(env.session, run.runId)).interruptedReason).toBe("tree");
        expect(env.ports.unregisterCalls.at(-1)).toEqual({ id: run.runId, reason: "interrupted" });
        expect(env.ports.deliveries.filter((d) => d.runId === run.runId)).toHaveLength(0);
        expect(env.engine.hasLiveWriter(env.session, run.runId)).toBe(false);
        expect(await env.engine.interruptRunningRuns(env.session, "tree")).toEqual([]);
        releases[0]?.(okResult("late"));
      } finally {
        await env.dispose();
      }
    },
  );

  it(
    "(c7) stop 后迟到结算 / worker exit 不写事件；publishEvent 事件 seq 严格 +1 且与读回一致",
    async () => {
      const env = new SequenceEnv();
      try {
        const releases = hangHandler(env.ports);
        const started = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-one-step") });
        await env.ports.waitFor(() => env.ports.agentCalls.length === 1);
        await env.engine.stop(env.session, started.runId);
        const logAfterStop = env.logText(started.runId);
        releases[0]?.(okResult("late"));
        await flushEventLoop();
        expect((await env.engine.status(env.session, started.runId)).status).toBe("interrupted");
        expect(env.logText(started.runId)).toBe(logAfterStop);
        expect(env.ports.deliveries.filter((d) => d.runId === started.runId)).toHaveLength(0);

        env.ports.setAgentHandler(async () => okResult("v"));
        const full = await env.engine.start({ mainSessionId: env.session, scriptSource: fixtureScript("agent-two-steps") });
        await env.waitDelivery(full.runId);
        const published = env.published.filter((p) => p.runId === full.runId);
        expect(published.map((p) => p.event.seq)).toEqual(published.map((_, i) => i + 1));
        expect(published.map((p) => p.event)).toEqual(env.readEvents(full.runId));
        const events = env.readEvents(full.runId);
        expect(eventsOfType(events, "run.settled")).toHaveLength(1);
        expect(events.at(-1)?.type).toBe("run.settled");
        expect(env.published.at(-1)?.run.seq).toBe(events.length);
      } finally {
        await env.dispose();
      }
    },
  );
});
