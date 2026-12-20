// src/execution/persistence/__tests__/workflow2-run-compat.test.ts
//
// wf2 兼容读/写层回归锚（v0.13.13 workflow2 journal 唯一事实源）：
//   ① 统一读面 scanRunJournal：wf2 runId → workflow2 journal（保守空读，不抛派发主链）；
//      旧 runId → 旧 `.record.jsonl` scanRunEvents 语义不变；
//   ② 折叠：latestWorkflow2ModelOverride（最后一条 model.overridden）/
//      findWorkflow2RunSettledEvent；
//   ③ assertRunNotTerminalForSwitch：wf2 run.settled 存在即按已终局拒绝；
//   ④ findRunSettlementEvidence：wf2 run.settled → terminal（outcome 派生 reason）；
//      无帧/缺失/损坏 → 一律 running（保守活跃，绝不误判 missing 注销 pending）；
//   ⑤ appendWorkflowJournalEvent：锁内重读分配 seq + 串行并发写 + 缺失 journal 不建残档
//      + lifecycle 收口（running/terminal 拒绝零写入，dmg-r1-1 锁定）；
//   ⑥ SubagentService.setModel workflow-run 域：wf2 run 覆盖写入 workflow2 journal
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
  clearPiWorkflowRootSessionId,
  resolvePiWorkflowRunsDir,
  setPiWorkflowRootSessionId,
} from "../../assembly/workflow-state-root.ts";
import { assertRunNotRunningForSwitch, assertRunNotTerminalForSwitch, persistRunOverrideForSwitch } from "../../service/model-switch-wiring.ts";
import { SubagentService } from "../../subagent-service.ts";
import type { SubagentServiceSessionInit } from "../../service/session-baselines.ts";
import { reduce } from "../../../workflow2/domain/reduce.ts";
import { _resetResidentWorkflowEnginesForTest, hasResidentWorkflowRun, Workflow2Engine } from "../../../workflow2/engine/engine.ts";
import type { Workflow2EnginePorts } from "../../../workflow2/engine/ports.ts";
import {
  appendWorkflowJournalEvent,
  JournalWriter,
  readJournalEvents,
  workflowRunJournalPathIn,
  type PendingEvent,
} from "../../../workflow2/storage/journal-store.ts";
import { createRunEventJournal, scanRunJournal, setRunEventJournalDirForTest, wf2RunRootSessionId } from "../run-event-journal.ts";
import { findWorkflow2RunSettledEvent, latestWorkflow2ModelOverride } from "../run-event-journal.ts";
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
  clearPiWorkflowRootSessionId();
  setPiWorkflowRootSessionId(ROOT_SID);
});

afterEach(() => {
  clearPiWorkflowRootSessionId();
  setRunEventJournalDirForTest(undefined);
  if (originalDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR;
  else process.env.TAIJI_AGENT_DATA_DIR = originalDataDir;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

function wf2RunsDir(): string {
  return resolvePiWorkflowRunsDir(ROOT_SID);
}

function createdEvent(runId: string, rootSessionId: string = ROOT_SID): PendingEvent {
  return {
    type: "run.created",
    runId,
    rootSessionId,
    workflowName: "demo",
    displayScriptPath: "/tmp/demo.js",
    scriptSource: 'log("x");',
    args: {},
  };
}

async function seedWf2Journal(runId: string, extra: PendingEvent[] = []): Promise<string> {
  const path = workflowRunJournalPathIn(wf2RunsDir(), runId);
  const writer = new JournalWriter(path, 1);
  await writer.append(createdEvent(runId));
  for (const event of extra) await writer.append(event);
  await writer.flush();
  return path;
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `wf2 兼容读层（scanRunJournal / 折叠 / 终局证据）${DESCRIBE_SUFFIX}`,
  () => {
    it("scanRunJournal：wf2 runId 读 workflow2 journal（wf2 事件形状）；缺失文件/锚未绑定返回空数组不抛", async () => {
      await seedWf2Journal(RUN_ID, [{ type: "model.overridden", provider: "p", modelId: "m", thinkingLevel: "high" }]);

      const scan = await scanRunJournal(RUN_ID);
      expect(scan.format).toBe("wf2");
      if (scan.format !== "wf2") return;
      expect(scan.events.map((e) => e.type)).toEqual(["run.created", "model.overridden"]);

      const missing = await scanRunJournal("wf2-1700000000000-0000000000ff");
      expect(missing).toEqual({ format: "wf2", events: [] });

      clearPiWorkflowRootSessionId();
      const unbound = await scanRunJournal(RUN_ID);
      expect(unbound).toEqual({ format: "wf2", events: [] });
    });

    it("scanRunJournal：损坏的 wf2 journal 返回空数组（保守，不抛派发主链）", async () => {
      const path = workflowRunJournalPathIn(wf2RunsDir(), RUN_ID);
      mkdirSync(wf2RunsDir(), { recursive: true });
      writeFileSync(path, '{"v":1,"seq":1,"ts":1,"type":"run.logged"}\n', "utf8"); // 首帧非 run.created → 硬拒
      await expect(scanRunJournal(RUN_ID)).resolves.toEqual({ format: "wf2", events: [] });
    });

    it("wf2RunRootSessionId：锚目录命中 → run.created rootSessionId；非 wf2 runId → undefined", async () => {
      await seedWf2Journal(RUN_ID);
      expect(await wf2RunRootSessionId(RUN_ID)).toBe(ROOT_SID);
      // 非 wf2 runId 形态在路径解析前短路（旧 record 流 run 无归属会话派生）
      await expect(wf2RunRootSessionId("wf-1700000000000-legacy")).resolves.toBeUndefined();
    });

    it("wf2RunRootSessionId：锚未命中 → 扫会话树一级各 runs 目录（同进程换锚后原归属树仍在）；两级皆未命中 → undefined", async () => {
      // run journal 落在原归属会话树（otherSid），进程锚仍指向 ROOT_SID（空目录）→
      // 锁定「同进程切会话后，在途 run 归属解析走树扫」的 C-P8 成员派发语义。
      const otherSid = "sid-other-owner";
      const otherPath = workflowRunJournalPathIn(resolvePiWorkflowRunsDir(otherSid), RUN_ID);
      const writer = new JournalWriter(otherPath, 1);
      await writer.append(createdEvent(RUN_ID, otherSid));
      await writer.flush();
      expect(await wf2RunRootSessionId(RUN_ID)).toBe(otherSid);
      // 两级皆未命中（孤立 runId）→ undefined：调用方回落无 sid 解析，不抛
      await expect(wf2RunRootSessionId("wf2-1700000000000-0000000000ff")).resolves.toBeUndefined();
    });

    it("wf2RunRootSessionId：损坏 journal → undefined（保守读，不抛派发主链）", async () => {
      const path = workflowRunJournalPathIn(wf2RunsDir(), RUN_ID);
      mkdirSync(wf2RunsDir(), { recursive: true });
      writeFileSync(path, '{broken-json\n', "utf8");
      await expect(wf2RunRootSessionId(RUN_ID)).resolves.toBeUndefined();
    });

    it("scanRunJournal：旧 runId 仍走旧 scanRunEvents（旧 record 流语义不变）", async () => {
      const legacyDir = join(dir, "legacy-journal");
      mkdirSync(legacyDir, { recursive: true });
      setRunEventJournalDirForTest(legacyDir);
      const legacyRunId = "wf-1700000000000-legacy";
      const journal = createRunEventJournal(legacyDir);
      await journal.append(legacyRunId, {
        type: "run-created",
        runId: legacyRunId,
        workflowName: "legacy-demo",
        argsSummary: "{}",
        ts: 1,
      });
      await journal.append(legacyRunId, {
        type: "model-override",
        model: { provider: "p", modelId: "m" },
        ts: 2,
      });

      const scan = await scanRunJournal(legacyRunId);
      expect(scan.format).toBe("legacy");
      if (scan.format !== "legacy") return;
      expect(scan.events.map((e) => e.type)).toEqual(["run-created", "model-override"]);
    });

    it("latestWorkflow2ModelOverride：取最后一条 model.overridden（provider/modelId/thinkingLevel/ts）", async () => {
      await seedWf2Journal(RUN_ID, [
        { type: "model.overridden", provider: "p1", modelId: "m1", thinkingLevel: "high" },
        { type: "model.overridden", provider: "p2", modelId: "m2" },
      ]);
      const scan = await scanRunJournal(RUN_ID);
      if (scan.format !== "wf2") return;
      const folded = latestWorkflow2ModelOverride(scan.events);
      expect(folded).toMatchObject({ model: { provider: "p2", modelId: "m2" } });
      expect(folded?.thinkingLevel).toBeUndefined();
      expect(typeof folded?.ts).toBe("number");

      expect(latestWorkflow2ModelOverride([])).toBeUndefined();
      expect(findWorkflow2RunSettledEvent(scan.events)).toBeUndefined();
    });

    it("assertRunNotTerminalForSwitch：wf2 run 未终局放行；run.settled 存在按已终局拒绝（带 outcome）", async () => {
      await seedWf2Journal(RUN_ID);
      await expect(assertRunNotTerminalForSwitch(RUN_ID)).resolves.toBeUndefined();

      const settledRunId = "wf2-1700000000000-000000000002";
      await seedWf2Journal(settledRunId, [{ type: "run.settled", outcome: "done" }]);
      await expect(assertRunNotTerminalForSwitch(settledRunId)).rejects.toThrow(/已终局（done）/);
      await expect(assertRunNotTerminalForSwitch(settledRunId)).rejects.toThrow(new RegExp(settledRunId));
    });

    it("findRunSettlementEvidence：wf2 run.settled → terminal（outcome 派生 reason）；无帧/缺失/损坏 → running（绝不 missing）", async () => {
      const liveRunId = "wf2-1700000000000-000000000003";
      await seedWf2Journal(liveRunId);
      expect(findRunSettlementEvidence(wf2RunsDir(), liveRunId)).toEqual({ kind: "running" });

      const doneRunId = "wf2-1700000000000-000000000004";
      await seedWf2Journal(doneRunId, [{ type: "run.settled", outcome: "done" }]);
      expect(findRunSettlementEvidence(wf2RunsDir(), doneRunId)).toEqual({ kind: "terminal", reason: "completed" });

      const failedRunId = "wf2-1700000000000-000000000005";
      await seedWf2Journal(failedRunId, [{ type: "run.settled", outcome: "failed" }]);
      expect(findRunSettlementEvidence(wf2RunsDir(), failedRunId)).toEqual({ kind: "terminal", reason: "failed" });

      // 文件缺失：wf2 保守 running（与旧格式 missing 语义分治）
      expect(findRunSettlementEvidence(wf2RunsDir(), "wf2-1700000000000-0000000000aa")).toEqual({ kind: "running" });

      // 损坏 journal：保守 running + 不抛
      const corruptRunId = "wf2-1700000000000-000000000006";
      const corruptPath = workflowRunJournalPathIn(wf2RunsDir(), corruptRunId);
      writeFileSync(corruptPath, "{broken\n", "utf8");
      expect(findRunSettlementEvidence(wf2RunsDir(), corruptRunId)).toEqual({ kind: "running" });

      // 旧格式分支行为不变：无 journal/manifest → missing
      expect(findRunSettlementEvidence(wf2RunsDir(), "wf-old-missing")).toEqual({ kind: "missing" });
    });
  },
);

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `appendWorkflowJournalEvent（wf2 安全追加写门）${DESCRIBE_SUFFIX}`,
  () => {
    it("续接现有 events 的 max seq +1 追加 model.overridden；文件缺失/损坏抛错且零写入", async () => {
      // 非活跃态种子：run.created 即 running，写门合法态只有 interrupted（run.interrupted 后）。
      const path = await seedWf2Journal(RUN_ID, [{ type: "run.interrupted", cause: "shutdown", reason: "test" }]);
      const envelope = await appendWorkflowJournalEvent(path, {
        type: "model.overridden",
        provider: "p",
        modelId: "m",
        thinkingLevel: "high",
      });
      expect(envelope.seq).toBe(3);
      const events = readJournalEvents(path);
      expect(events.map((e) => e.type)).toEqual(["run.created", "run.interrupted", "model.overridden"]);
      expect(events[2]).toMatchObject({ seq: 3, provider: "p", modelId: "m", thinkingLevel: "high" });

      // 缺失 journal：严格读抛出 → 零写入（不创建缺首帧残档）
      const missingPath = workflowRunJournalPathIn(wf2RunsDir(), "wf2-1700000000000-0000000000dd");
      await expect(
        appendWorkflowJournalEvent(missingPath, { type: "model.overridden", provider: "p", modelId: "m" }),
      ).rejects.toThrow(/stream_corrupted|file missing/);
      expect(existsSync(missingPath)).toBe(false);

      // 损坏 journal：严格读抛出 → 字节不变
      const corruptPath = workflowRunJournalPathIn(wf2RunsDir(), "wf2-1700000000000-0000000000ee");
      writeFileSync(corruptPath, "{broken\n", "utf8");
      const before = readFileSync(corruptPath, "utf8");
      await expect(
        appendWorkflowJournalEvent(corruptPath, { type: "model.overridden", provider: "p", modelId: "m" }),
      ).rejects.toThrow();
      expect(readFileSync(corruptPath, "utf8")).toBe(before);
    });

    it("同进程并发追加串行化：两条并发 model.overridden 得到连续 seq 且 journal 可严格读", async () => {
      const path = await seedWf2Journal(RUN_ID, [{ type: "run.interrupted", cause: "shutdown", reason: "test" }]);
      const [first, second] = await Promise.all([
        appendWorkflowJournalEvent(path, { type: "model.overridden", provider: "p1", modelId: "m1" }),
        appendWorkflowJournalEvent(path, { type: "model.overridden", provider: "p2", modelId: "m2" }),
      ]);
      expect([first.seq, second.seq]).toEqual([3, 4]);
      for (const [i, ev] of readJournalEvents(path).entries()) expect(ev.seq).toBe(i + 1);
    });

    it("running/terminal 态 journal：写门 lifecycle 收口拒绝且零写入（dmg-r1-1 锁定）", async () => {
      // running（首帧 run.created 即运行态）：活跃 run 权威写者 = 引擎 runtime.writer，
      // 宿主写门拒绝外部追加（对齐 engine.setModel 磁盘分支），文件字节不变。
      const runningPath = await seedWf2Journal(RUN_ID);
      const before = readFileSync(runningPath, "utf8");
      await expect(
        appendWorkflowJournalEvent(runningPath, { type: "model.overridden", provider: "p", modelId: "m" }),
      ).rejects.toThrow(/run_already_running/);
      expect(readFileSync(runningPath, "utf8")).toBe(before);
      expect(readJournalEvents(runningPath).map((e) => e.type)).toEqual(["run.created"]);

      // terminal 同拒（终局不可逆），文件字节不变。
      const settledRunId = "wf2-1700000000000-0000000000cc";
      const settledPath = await seedWf2Journal(settledRunId, [{ type: "run.settled", outcome: "done" }]);
      const settledBefore = readFileSync(settledPath, "utf8");
      await expect(
        appendWorkflowJournalEvent(settledPath, { type: "model.overridden", provider: "p", modelId: "m" }),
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

    it("wf2 run：setModel 写 workflow2 journal 的 model.overridden（seq 续接），不写旧 .record.jsonl", async () => {
      const service = makeService();
      try {
        const runId = "wf2-1700000000000-0000000000aa";
        const journalPath = await seedWf2Journal(runId, [{ type: "run.interrupted", cause: "shutdown", reason: "test" }]);
        const reply = await service.setModel({ domain: "workflow-run", runId }, TARGET, "high");
        expect(reply.scope).toBe("workflow-run");

        const events = readJournalEvents(journalPath);
        expect(events.map((e) => e.type)).toEqual(["run.created", "run.interrupted", "model.overridden"]);
        expect(events[2]).toMatchObject({
          seq: 3,
          provider: TARGET.provider,
          modelId: TARGET.modelId,
          thinkingLevel: "high",
        });
        // 旧格式 journal 文件不再产生
        expect(existsSync(join(wf2RunsDir(), `${runId}.record.jsonl`))).toBe(false);
      } finally {
        service.dispose();
      }
    });

    it("wf2 已终局 run：setModel 走 assertRunNotTerminal 校验拒绝（error 应答），journal 零新增", async () => {
      const service = makeService();
      try {
        const runId = "wf2-1700000000000-0000000000bb";
        const journalPath = await seedWf2Journal(runId, [{ type: "run.settled", outcome: "done" }]);
        const before = readFileSync(journalPath, "utf8");
        const reply = await service.setModel({ domain: "workflow-run", runId }, TARGET);
        expect(reply.scope).toBe("error");
        if (reply.scope === "error") expect(reply.message).toMatch(/已终局（done）/);
        expect(readFileSync(journalPath, "utf8")).toBe(before);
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
        const journalPath = await seedWf2Journal(runId);
        const before = readFileSync(journalPath, "utf8");
        const reply = await service.setModel({ domain: "workflow-run", runId }, TARGET, "high");
        expect(reply.scope).toBe("error");
        if (reply.scope === "error") expect(reply.message).toMatch(/正在运行/);
        expect(readFileSync(journalPath, "utf8")).toBe(before);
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

    /** 条件轮询（engine-resume.test.ts 同款：忙等会饿死事件循环，journal 事件序被冻结）。 */
    async function waitForJournalEvent(path: string, eventType: string, timeoutMs = 20_000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (existsSync(path)) {
          try {
            if (readJournalEvents(path).some((e) => e.type === eventType)) return;
          } catch {
            /* 撕裂尾自愈窗内重试 */
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`waitForJournalEvent timed out (${eventType}) for ${path}`);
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
      const run = await engine.startRun({ rootSessionId: ROOT_SID, scriptPath, args: {} });
      const journalPath = run.journalPath;
      // 引擎锚定路径与宿主锚（resolvePiWorkflowRunsDir）同源——持有者路由的归属判据。
      expect(journalPath).toBe(workflowRunJournalPathIn(wf2RunsDir(), run.runId));
      await waitForJournalEvent(journalPath, "step.started");

      // 中断：run.interrupted 经引擎写者落盘，runtime 不出表 → 驻留 interrupted。
      await engine.interruptRun(ROOT_SID, run.runId, "shutdown", "holder-route probe interrupt");
      const atInterrupt = readJournalEvents(journalPath);
      expect(atInterrupt[atInterrupt.length - 1]?.type).toBe("run.interrupted");
      expect(hasResidentWorkflowRun(run.runId)).toBe(true);

      // 宿主写入链（persistRunOverrideForSwitch → 持有者路由）：改道引擎写者落
      // model.overridden——引擎内存视图同步吸收（写门路径不更新引擎内存视图）+ seq 续接。
      await persistRunOverrideForSwitch(run.runId, {
        ref: { provider: "zai-coding-cn", modelId: "glm-5.3-flash" },
        thinkingLevel: "high",
        setAt: Date.now(),
      });
      const atOverride = readJournalEvents(journalPath);
      const overrideEvent = atOverride.find((e) => e.type === "model.overridden");
      expect(overrideEvent?.seq).toBe(atInterrupt.length + 1);
      expect(overrideEvent).toMatchObject({ provider: "zai-coding-cn", modelId: "glm-5.3-flash", thinkingLevel: "high" });
      const liveView = engine.statusView(ROOT_SID, run.runId).view;
      expect(liveView.modelOverride).toMatchObject({ provider: "zai-coding-cn", modelId: "glm-5.3-flash" });

      // abort 结清（UC-18 驻留分支）：run.settled 经同一写者续接——修复前的双写者竞态
      // （引擎 stale 内存游标 vs 宿主写门各自分配 seq）会在此以 seq 断档 / 折叠硬拒现形。
      await engine.abortRun(ROOT_SID, run.runId, "holder-route probe abort");
      const events = readJournalEvents(journalPath);
      expect(events[events.length - 1]?.type).toBe("run.settled");
      for (const [i, ev] of events.entries()) expect(ev.seq).toBe(i + 1);
      expect(reduce(events).lifecycle).toBe("terminal");
      expect(hasResidentWorkflowRun(run.runId)).toBe(false);
    });
  },
);
