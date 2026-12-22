// src/execution/persistence/__tests__/workflow2-run-compat.test.ts
//
// wf2 兼容读/写层回归锚（v0.13.13 workflow run log 唯一事实源）：
//   ① 统一读面 scanRunLog：wf2 runId → workflow run log（保守空读，不抛派发主链）；
//      非 wf2 runId → 合法空流（旧 `.record.jsonl` 读面已随 Batch 3b 退役）；
//   ② 折叠：latestWorkflow2ModelOverride（最后一条 model.overridden）/
//      findWorkflow2RunSettledEvent；
//   ③ assertRunNotTerminalForSwitch：wf2 run.settled 存在即按已终局拒绝；
//   ④ findRunSettlementEvidence：wf2 run.settled → terminal（outcome 派生 reason）；
//      无事件/缺失/损坏 → 一律 running（保守活跃，绝不误判 missing 注销 pending）；
//   ⑤ appendWorkflowRunLogEvent：锁内重读分配 seq + 串行并发写 + 缺失运行日志不建残档
//      + lifecycle 收口（running/terminal 拒绝零写入，dmg-r1-1 锁定）；
//   ⑥ SubagentService.setModel workflow-run 域：wf2 run 覆盖写入 workflow run log
//      （model.overridden，seq 续接），旧 `.record.jsonl` 不再产生；running 态步骤①
//      前置拒绝（dmg-r2-2 零转发零写）；
//   ⑦ 持有者路由（dmg-r2-1）：引擎驻留 interrupted run 的宿主写链（persistRunOverrideForSwitch）
//      改道引擎写者（内存视图同步 + seq 续接），abort 结清零同 seq 双写。
//
// 真文件系统协作测试（mkdtemp 自建自清，fs-guard 白名单 tmpdir）→ 集成池门控。
// 登记表 test-guard/integration-fs-pool.json 需随新文件重新生成（本轮范围外）。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../../test-guard/integration-gate.ts";
import { ModelConfigService } from "../../assembly/model-config-service.ts";
import type { ModelInfo, ModelRegistryLike } from "../../assembly/model-resolver.ts";
import {
  clearPiWorkflowMainSessionId,
  resolvePiWorkflowRunsDir,
  setPiWorkflowMainSessionId,
} from "../../assembly/workflow-state-root.ts";
import { assertRunNotRunningForSwitch, assertRunNotTerminalForSwitch, persistRunOverrideForSwitch } from "../../service/model-switch-wiring.ts";
import { SubagentService } from "../../subagent-service.ts";
import type { SubagentServiceSessionInit } from "../../service/session-baselines.ts";
import { reduce } from "../../../workflow2/domain/reduce.ts";
import { _resetResidentWorkflowEnginesForTest, hasResidentWorkflowRun, Workflow2Engine } from "../../../workflow2/engine/engine.ts";
import type { Workflow2EnginePorts } from "../../../workflow2/engine/ports.ts";
import {
  appendWorkflowRunLogEvent,
  RunLogWriter,
  readRunLogEvents,
  workflowRunLogPathIn,
  type PendingEvent,
} from "../../../workflow2/storage/run-log-store.ts";
import { findWorkflow2RunSettledEvent, latestWorkflow2ModelOverride, scanRunLog, wf2RunRootSessionId } from "../run-event-log.ts";
import { findRunSettlementEvidence } from "../run-state-evidence.ts";

const DESCRIBE_SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";
const ROOT_SID = "sid-wf2-compat";
const RUN_ID = "wf2-1700000000000-000000000001";

let dir: string;
let originalDataDir: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wf2-compat-"));
  originalDataDir = process.env.TAIJI_AGENT_DATA_DIR;
  process.env.TAIJI_AGENT_DATA_DIR = dir;
  clearPiWorkflowMainSessionId();
  setPiWorkflowMainSessionId(ROOT_SID);
});

afterEach(() => {
  clearPiWorkflowMainSessionId();
  if (originalDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR;
  else process.env.TAIJI_AGENT_DATA_DIR = originalDataDir;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

function wf2RunsDir(): string {
  return resolvePiWorkflowRunsDir(ROOT_SID);
}

function createdEvent(runId: string, ownerSid: string = ROOT_SID): PendingEvent {
  return {
    type: "run.created",
    runId,
    mainSessionId: ownerSid,
    workflowName: "demo",
    displayScriptPath: "/tmp/demo.js",
    scriptSource: 'log("x");',
    args: {},
  };
}

async function seedWf2RunLog(runId: string, extra: PendingEvent[] = []): Promise<string> {
  const path = workflowRunLogPathIn(wf2RunsDir(), runId);
  const writer = new RunLogWriter(path, 1);
  await writer.append(createdEvent(runId));
  for (const event of extra) await writer.append(event);
  await writer.flush();
  return path;
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `wf2 兼容读层（scanRunLog / 折叠 / 终局证据）${DESCRIBE_SUFFIX}`,
  () => {
    it("scanRunLog：wf2 runId 读 workflow run log（wf2 事件形状）；缺失文件/锚未绑定返回空数组不抛", async () => {
      await seedWf2RunLog(RUN_ID, [{ type: "model.overridden", provider: "p", modelId: "m", thinkingLevel: "high" }]);

      const scan = await scanRunLog(RUN_ID);
      expect(scan.events.map((e) => e.type)).toEqual(["run.created", "model.overridden"]);

      const missing = await scanRunLog("wf2-1700000000000-0000000000ff");
      expect(missing).toEqual({ events: [] });

      clearPiWorkflowMainSessionId();
      const unbound = await scanRunLog(RUN_ID);
      expect(unbound).toEqual({ events: [] });
    });

    it("scanRunLog：损坏的 wf2 运行日志返回空数组（保守，不抛派发主链）", async () => {
      const path = workflowRunLogPathIn(wf2RunsDir(), RUN_ID);
      mkdirSync(wf2RunsDir(), { recursive: true });
      writeFileSync(path, '{"v":1,"seq":1,"ts":1,"type":"run.logged"}\n', "utf8"); // 首事件非 run.created → 硬拒
      await expect(scanRunLog(RUN_ID)).resolves.toEqual({ events: [] });
    });

    it("scanRunLog：非 wf2 runId（旧 .record.jsonl 形态已退役）→ 合法空流", async () => {
      const scan = await scanRunLog("wf-1700000000000-legacy");
      expect(scan).toEqual({ events: [] });
    });

    it("wf2RunRootSessionId：锚目录命中 → run.created mainSessionId；非 wf2 runId → undefined", async () => {
      await seedWf2RunLog(RUN_ID);
      expect(await wf2RunRootSessionId(RUN_ID)).toBe(ROOT_SID);
      // 非 wf2 runId 形态在路径解析前短路（旧 record 流形态已退役，路径解析前短路）
      await expect(wf2RunRootSessionId("wf-1700000000000-legacy")).resolves.toBeUndefined();
    });
    it("wf2RunRootSessionId：锚未命中 → 扫会话树一级各 runs 目录（同进程换锚后原归属树仍在）；两级皆未命中 → undefined", async () => {
      // run log 落在原归属会话树（otherSid），进程锚仍指向 ROOT_SID（空目录）→
      // 锁定「同进程切会话后，在途 run 归属解析走树扫」的 C-P8 成员派发语义。
      const otherSid = "sid-other-owner";
      const otherPath = workflowRunLogPathIn(resolvePiWorkflowRunsDir(otherSid), RUN_ID);
      const writer = new RunLogWriter(otherPath, 1);
      await writer.append(createdEvent(RUN_ID, otherSid));
      await writer.flush();
      expect(await wf2RunRootSessionId(RUN_ID)).toBe(otherSid);
      // 两级皆未命中（孤立 runId）→ undefined：调用方回落无 sid 解析，不抛
      await expect(wf2RunRootSessionId("wf2-1700000000000-0000000000ff")).resolves.toBeUndefined();
    });
    it("wf2RunRootSessionId：损坏 run log → undefined（保守读，不抛派发主链）", async () => {
      const path = workflowRunLogPathIn(wf2RunsDir(), RUN_ID);
      mkdirSync(wf2RunsDir(), { recursive: true });
      writeFileSync(path, '{broken-json\n', "utf8");
      await expect(wf2RunRootSessionId(RUN_ID)).resolves.toBeUndefined();
    });

    it("latestWorkflow2ModelOverride：取最后一条 model.overridden（provider/modelId/thinkingLevel/ts）", async () => {
      await seedWf2RunLog(RUN_ID, [
        { type: "model.overridden", provider: "p1", modelId: "m1", thinkingLevel: "high" },
        { type: "model.overridden", provider: "p2", modelId: "m2" },
      ]);
      const scan = await scanRunLog(RUN_ID);
      const folded = latestWorkflow2ModelOverride(scan.events);
      expect(folded).toMatchObject({ model: { provider: "p2", modelId: "m2" } });
      expect(folded?.thinkingLevel).toBeUndefined();
      expect(typeof folded?.ts).toBe("number");

      expect(latestWorkflow2ModelOverride([])).toBeUndefined();
      expect(findWorkflow2RunSettledEvent(scan.events)).toBeUndefined();
    });

    it("assertRunNotTerminalForSwitch：wf2 run 未终局放行；run.settled 存在按已终局拒绝（带 outcome）", async () => {
      await seedWf2RunLog(RUN_ID);
      await expect(assertRunNotTerminalForSwitch(RUN_ID)).resolves.toBeUndefined();

      const settledRunId = "wf2-1700000000000-000000000002";
      await seedWf2RunLog(settledRunId, [{ type: "run.settled", outcome: "done" }]);
      await expect(assertRunNotTerminalForSwitch(settledRunId)).rejects.toThrow(/已终局（done）/);
      await expect(assertRunNotTerminalForSwitch(settledRunId)).rejects.toThrow(new RegExp(settledRunId));
    });

    it("findRunSettlementEvidence：wf2 run.settled → terminal（outcome 派生 reason）；无事件/缺失/损坏 → running（绝不 missing）", async () => {
      const liveRunId = "wf2-1700000000000-000000000003";
      await seedWf2RunLog(liveRunId);
      expect(findRunSettlementEvidence(wf2RunsDir(), liveRunId)).toEqual({ kind: "running" });

      const doneRunId = "wf2-1700000000000-000000000004";
      await seedWf2RunLog(doneRunId, [{ type: "run.settled", outcome: "done" }]);
      expect(findRunSettlementEvidence(wf2RunsDir(), doneRunId)).toEqual({ kind: "terminal", reason: "completed" });

      const failedRunId = "wf2-1700000000000-000000000005";
      await seedWf2RunLog(failedRunId, [{ type: "run.settled", outcome: "failed" }]);
      expect(findRunSettlementEvidence(wf2RunsDir(), failedRunId)).toEqual({ kind: "terminal", reason: "failed" });

      // 文件缺失：wf2 保守 running（与旧格式 missing 语义分治）
      expect(findRunSettlementEvidence(wf2RunsDir(), "wf2-1700000000000-0000000000aa")).toEqual({ kind: "running" });

      // 损坏运行日志：保守 running + 不抛
      const corruptRunId = "wf2-1700000000000-000000000006";
      const corruptPath = workflowRunLogPathIn(wf2RunsDir(), corruptRunId);
      writeFileSync(corruptPath, "{broken\n", "utf8");
      expect(findRunSettlementEvidence(wf2RunsDir(), corruptRunId)).toEqual({ kind: "running" });

      // 非 wf2 runId（旧 .record.jsonl 形态已退役，读面收缩后视同不存在）→ missing
      expect(findRunSettlementEvidence(wf2RunsDir(), "wf-old-missing")).toEqual({ kind: "missing" });
    });
  },
);

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `appendWorkflowRunLogEvent（wf2 安全追加写门）${DESCRIBE_SUFFIX}`,
  () => {
    it("续接现有 events 的 max seq +1 追加 model.overridden；文件缺失/损坏抛错且零写入", async () => {
      // 非活跃态种子：run.created 即 running，写门合法态只有 interrupted（run.interrupted 后）。
      const path = await seedWf2RunLog(RUN_ID, [{ type: "run.interrupted", cause: "shutdown", reason: "test" }]);
      const envelope = await appendWorkflowRunLogEvent(path, {
        type: "model.overridden",
        provider: "p",
        modelId: "m",
        thinkingLevel: "high",
      });
      expect(envelope.seq).toBe(3);
      const events = readRunLogEvents(path);
      expect(events.map((e) => e.type)).toEqual(["run.created", "run.interrupted", "model.overridden"]);
      expect(events[2]).toMatchObject({ seq: 3, provider: "p", modelId: "m", thinkingLevel: "high" });

      // 缺失运行日志：严格读抛出 → 零写入（不创建缺首事件残档）
      const missingPath = workflowRunLogPathIn(wf2RunsDir(), "wf2-1700000000000-0000000000dd");
      await expect(
        appendWorkflowRunLogEvent(missingPath, { type: "model.overridden", provider: "p", modelId: "m" }),
      ).rejects.toThrow(/stream_corrupted|file missing/);
      expect(existsSync(missingPath)).toBe(false);

      // 损坏运行日志：严格读抛出 → 字节不变
      const corruptPath = workflowRunLogPathIn(wf2RunsDir(), "wf2-1700000000000-0000000000ee");
      writeFileSync(corruptPath, "{broken\n", "utf8");
      const before = readFileSync(corruptPath, "utf8");
      await expect(
        appendWorkflowRunLogEvent(corruptPath, { type: "model.overridden", provider: "p", modelId: "m" }),
      ).rejects.toThrow();
      expect(readFileSync(corruptPath, "utf8")).toBe(before);
    });

    it("同进程并发追加串行化：两条并发 model.overridden 得到连续 seq 且运行日志可严格读", async () => {
      const path = await seedWf2RunLog(RUN_ID, [{ type: "run.interrupted", cause: "shutdown", reason: "test" }]);
      const [first, second] = await Promise.all([
        appendWorkflowRunLogEvent(path, { type: "model.overridden", provider: "p1", modelId: "m1" }),
        appendWorkflowRunLogEvent(path, { type: "model.overridden", provider: "p2", modelId: "m2" }),
      ]);
      expect([first.seq, second.seq]).toEqual([3, 4]);
      for (const [i, ev] of readRunLogEvents(path).entries()) expect(ev.seq).toBe(i + 1);
    });

    it("running/terminal 态运行日志：写门 lifecycle 收口拒绝且零写入（dmg-r1-1 锁定）", async () => {
      // running（首事件 run.created 即运行态）：活跃 run 权威写者 = 引擎 runtime.writer，
      // 宿主写门拒绝外部追加（对齐 engine.setModel 磁盘分支），文件字节不变。
      const runningPath = await seedWf2RunLog(RUN_ID);
      const before = readFileSync(runningPath, "utf8");
      await expect(
        appendWorkflowRunLogEvent(runningPath, { type: "model.overridden", provider: "p", modelId: "m" }),
      ).rejects.toThrow(/run_already_running/);
      expect(readFileSync(runningPath, "utf8")).toBe(before);
      expect(readRunLogEvents(runningPath).map((e) => e.type)).toEqual(["run.created"]);

      // terminal 同拒（终局不可逆），文件字节不变。
      const settledRunId = "wf2-1700000000000-0000000000cc";
      const settledPath = await seedWf2RunLog(settledRunId, [{ type: "run.settled", outcome: "done" }]);
      const settledBefore = readFileSync(settledPath, "utf8");
      await expect(
        appendWorkflowRunLogEvent(settledPath, { type: "model.overridden", provider: "p", modelId: "m" }),
      ).rejects.toThrow(/already_terminal/);
      expect(readFileSync(settledPath, "utf8")).toBe(settledBefore);
    });
  },
);

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `SubagentService.setModel workflow-run 域（wf2 覆盖持久化）${DESCRIBE_SUFFIX}`,
  () => {
    const TARGET = { provider: "zai-coding-cn", modelId: "glm-5.3-flash" };

    function makeRegistry(models: ModelInfo[]): ModelRegistryLike {
      const available = new Set(models.map((m) => `${m.provider}/${m.id}`));
      return {
        getAvailable: () => models,
        find: (provider, modelId) => models.find((m) => m.provider === provider && m.id === modelId),
        hasConfiguredAuth: (model) => {
          if (model === undefined || model === null || typeof model !== "object") return false;
          const { provider, id } = model as { provider?: unknown; id?: unknown };
          return typeof provider === "string" && typeof id === "string" && available.has(`${provider}/${id}`);
        },
      };
    }

    function makeService(): SubagentService {
      const modelService = new ModelConfigService({ agentDir: join(dir, "agent"), cwd: dir });
      modelService.initModel({
        sessionId: ROOT_SID,
        modelRegistry: makeRegistry([
          { id: "glm-5.3-flash", name: "GLM-5.3-Flash", provider: "zai-coding-cn", reasoning: true, thinkingLevelMap: { high: true } },
        ]),
      });
      const service = new SubagentService({ cwd: dir, modelService });
      const pi = {
        sendMessage: () => {},
        appendEntry: () => {},
        events: { emit: () => {} },
      } as unknown as SubagentServiceSessionInit["pi"];
      service.initSession({ pi, sessionId: ROOT_SID });
      return service;
    }

    it("wf2 run：setModel 写 workflow run log 的 model.overridden（seq 续接），不写旧 .record.jsonl", async () => {
      const service = makeService();
      try {
        const runId = "wf2-1700000000000-0000000000aa";
        const runLogPath = await seedWf2RunLog(runId, [{ type: "run.interrupted", cause: "shutdown", reason: "test" }]);
        const reply = await service.setModel({ domain: "workflow-run", runId }, TARGET, "high");
        expect(reply.scope).toBe("workflow-run");

        const events = readRunLogEvents(runLogPath);
        expect(events.map((e) => e.type)).toEqual(["run.created", "run.interrupted", "model.overridden"]);
        expect(events[2]).toMatchObject({
          seq: 3,
          provider: TARGET.provider,
          modelId: TARGET.modelId,
          thinkingLevel: "high",
        });
        // 旧格式运行日志文件不再产生
        expect(existsSync(join(wf2RunsDir(), `${runId}.record.jsonl`))).toBe(false);
      } finally {
        service.dispose();
      }
    });

    it("wf2 已终局 run：setModel 走 assertRunNotTerminal 校验拒绝（error 应答），运行日志零新增", async () => {
      const service = makeService();
      try {
        const runId = "wf2-1700000000000-0000000000bb";
        const runLogPath = await seedWf2RunLog(runId, [{ type: "run.settled", outcome: "done" }]);
        const before = readFileSync(runLogPath, "utf8");
        const reply = await service.setModel({ domain: "workflow-run", runId }, TARGET);
        expect(reply.scope).toBe("error");
        if (reply.scope === "error") expect(reply.message).toMatch(/已终局（done）/);
        expect(readFileSync(runLogPath, "utf8")).toBe(before);
      } finally {
        service.dispose();
      }
    });

    it("wf2 running run：setModel 步骤①前置拒绝（error 应答，零转发零写入，dmg-r2-2）", async () => {
      const service = makeService();
      try {
        // 仅 run.created = 磁盘 fold lifecycle running（非驻留——running 判定是纯磁盘
        // 事实，步骤①即确定性拒绝，无需引擎在场）；无引擎时写门同样会拒
        // （run_already_running 竞态兜底），本用例锁的是拒绝发生在步骤①。
        const runId = "wf2-1700000000000-0000000000f0";
        const runLogPath = await seedWf2RunLog(runId);
        const before = readFileSync(runLogPath, "utf8");
        const reply = await service.setModel({ domain: "workflow-run", runId }, TARGET, "high");
        expect(reply.scope).toBe("error");
        if (reply.scope === "error") expect(reply.message).toMatch(/正在运行/);
        expect(readFileSync(runLogPath, "utf8")).toBe(before);
      } finally {
        service.dispose();
      }
    });
  },
);

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `引擎驻留 run 的宿主写门持有者路由（dmg-r2-1）${DESCRIBE_SUFFIX}`,
  () => {
    afterEach(() => {
      // 引擎登记挂 Symbol.for 进程槽（跨用例存活）——测试引擎显式清场防泄漏到同进程其他用例。
      _resetResidentWorkflowEnginesForTest();
    });

    /** 条件轮询（engine-resume.test.ts 同款：忙等会饿死事件循环，运行日志事件序被冻结）。 */
    async function waitForRunLogEvent(path: string, eventType: string, timeoutMs = 20_000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (existsSync(path)) {
          try {
            if (readRunLogEvents(path).some((e) => e.type === eventType)) return;
          } catch {
            /* 撕裂尾自愈窗内重试 */
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`waitForRunLogEvent timed out (${eventType}) for ${path}`);
    }

    it("驻留 interrupted run：persistRunOverrideForSwitch 改道引擎写者（内存视图同步），abort 结清全流 seq 严格 +1", { timeout: 30_000 }, async () => {
      // 首派在途挂起（供中断制造驻留 interrupted 态）。
      const holdPromise = new Promise<never>(() => {});
      const ports: Workflow2EnginePorts = {
        workspace: "/display-only-workspace",
        assertModelAvailable() {},
        registerPending() {},
        unregisterPending() {},
        deliverSettlement() {
          return true;
        },
        async dispatchStep(call) {
          if (call.signal.aborted) return { ok: false, error: { code: "aborted", message: "aborted" }, durationMs: 1 };
          await holdPromise.catch(() => undefined);
          return { ok: true, value: "ok", rawText: "ok", durationMs: 3 };
        },
      };
      const engine = new Workflow2Engine(ports);
      const scriptPath = join(dir, "holder-route-probe.js");
      writeFileSync(
        scriptPath,
        `/* @pi-meta
name: holder-route-probe
description: holder routing probe script
phases:
  - run
*/
const a = await agent({ prompt: "step zero", name: "s0" });
return { a: a.value };
`,
        "utf8",
      );
      const run = await engine.startRun({ mainSessionId: ROOT_SID, scriptPath, args: {} });
      const runLogPath = run.runLogPath;
      // 引擎锚定路径与宿主锚（resolvePiWorkflowRunsDir）同源——持有者路由的归属判据。
      expect(runLogPath).toBe(workflowRunLogPathIn(wf2RunsDir(), run.runId));
      await waitForRunLogEvent(runLogPath, "step.started");

      // 中断：run.interrupted 经引擎写者落盘，runtime 不出表 → 驻留 interrupted。
      await engine.interruptRun(ROOT_SID, run.runId, "shutdown", "holder-route probe interrupt");
      const atInterrupt = readRunLogEvents(runLogPath);
      expect(atInterrupt[atInterrupt.length - 1]?.type).toBe("run.interrupted");
      expect(hasResidentWorkflowRun(run.runId)).toBe(true);

      // 宿主写入链（persistRunOverrideForSwitch → 持有者路由）：改道引擎写者落
      // model.overridden——引擎内存视图同步吸收（写门路径不更新引擎内存视图）+ seq 续接。
      await persistRunOverrideForSwitch(run.runId, {
        ref: { provider: "zai-coding-cn", modelId: "glm-5.3-flash" },
        thinkingLevel: "high",
        setAt: Date.now(),
      });
      const atOverride = readRunLogEvents(runLogPath);
      const overrideEvent = atOverride.find((e) => e.type === "model.overridden");
      expect(overrideEvent?.seq).toBe(atInterrupt.length + 1);
      expect(overrideEvent).toMatchObject({ provider: "zai-coding-cn", modelId: "glm-5.3-flash", thinkingLevel: "high" });
      const liveView = engine.statusView(ROOT_SID, run.runId).view;
      expect(liveView.modelOverride).toMatchObject({ provider: "zai-coding-cn", modelId: "glm-5.3-flash" });

      // abort 结清（UC-18 驻留分支）：run.settled 经同一写者续接——修复前的双写者竞态
      // （引擎 stale 内存游标 vs 宿主写门各自分配 seq）会在此以 seq 断档 / 折叠硬拒现形。
      await engine.abortRun(ROOT_SID, run.runId, "holder-route probe abort");
      const events = readRunLogEvents(runLogPath);
      expect(events[events.length - 1]?.type).toBe("run.settled");
      for (const [i, ev] of events.entries()) expect(ev.seq).toBe(i + 1);
      expect(reduce(events).lifecycle).toBe("terminal");
      expect(hasResidentWorkflowRun(run.runId)).toBe(false);
    });
  },
);
