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
//      （model.overridden，seq 续接），旧 `.record.jsonl` 不再产生。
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
import { assertRunNotTerminalForSwitch } from "../../service/model-switch-wiring.ts";
import { SubagentService } from "../../subagent-service.ts";
import type { SubagentServiceSessionInit } from "../../service/session-baselines.ts";
import {
  appendWorkflowJournalEvent,
  JournalWriter,
  readJournalEvents,
  workflowRunJournalPathIn,
  type PendingEvent,
} from "../../../workflow2/storage/journal-store.ts";
import { createRunEventJournal, scanRunJournal, setRunEventJournalDirForTest } from "../run-event-journal.ts";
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

function createdEvent(runId: string): PendingEvent {
  return {
    type: "run.created",
    runId,
    rootSessionId: ROOT_SID,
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
  },
);
