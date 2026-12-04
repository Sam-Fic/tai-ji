// scenario-probes.test.ts —— subagent-workflow 集成池合并产物（2026-12-04 集成池合并批次，分析组 G4）。
// 共同被测域：session-reader 跨包对拍 probe（scenario-kit runSessionReaderProbe 消费点清单恰列此两件，
// scenario-kit.ts:415-419）——tsx 子进程 probe 加载跨包实装（vite resolver 不解析跨包物理相对路径）。
// mock 相容：两来源零 vi.mock（真 proper-lockfile 进程内 resume 链——不并入 scenario.test.ts 的
// proper-lockfile 锁桩载体，零 mock 件被有 mock 载体吸收会改变被测语义）。
// 顶层正文按来源分节，it 层名零改动；文件级常量下沉进对应来源 describe（体逐字保留）。
// 场景编号锚（场景 6 / 场景 25）保留在 describe 名与用例名中，grep 兼容不受文件改名影响。
// fs-pool / e2e-map 登记同步由集成池合并批次统一收口。
//
// 来源：
//   - src/__tests__/scenario-06-record-rebuild-fidelity.test.ts（2 用例，skip 1——集成门段）
//   - src/__tests__/scenario-25-host-projection.test.ts（5 用例，skip 1——集成门段；另有 CDP env 门段）

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { buildWorkflowRecordInterruptedEntryData } from "@zhushanwen/subagent-core";

import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../test-guard/integration-gate.ts";

import {
  adoptCrashedRun,
  mkScenarioEnv,
  runSessionReaderProbe,
  seedCrashedRun,
  THREE_CALL_SERIAL_SCRIPT,
} from "./record-mode/scenario-kit.ts";
import { mkCtxWith, registeredEntry } from "./record-mode/helpers.ts";
import { JsonlRunStore } from "../jsonl-run-store.ts";


// ======== 来源：scenario-06-record-rebuild-fidelity.test.ts ========
// 场景 6（修订设计 §4 新增，[D1]）：record 重建保真——真收编链（recoverCrashedRuns）
// 落 run-interrupted 后，直接检查盘上 record 事件流。
//
// 通过标准（原文）：agent-settled 事件含 result 全文；run-created 含 scriptSource；
// 在途调用无 settled 事件；run-interrupted 事件在场。
//
// 分层说明：单测层（fold 重建逐字段等价）在 record-mode/record-integrity.test.ts
// （u-foundation）；本文件是场景层——收编经真 recoverCrashedRuns 链（loadAll fold →
// interruptRun），并承接任务书 D16 ③ 强制连带断言：session_read workflow 概览对
// record 流 run 正常渲染（runId/状态/calls 可见），错误契约形态保持（不可读流由
// 概览函数容错承接——上层 skippedRuns 归 session-reader 侧既有用例）。概览实装的
// 加载经 tsx 子进程 probe（vite resolver 不解析跨包物理相对路径——见
// scenario-kit 尾注）；probe 是 tsx 冷编译 spawn（负载下无完成信号上界，判据
// 第 3 档），消费用例经 TAIJI_TEST_INTEGRATION 门控（本地默认跳过）。
describe("场景 6：record 重建保真（真收编链 + D16 ③ 概览消费）", () => {
  const RUN_ID = "wf-s6-fidelity";

  const RESULT_A = {
    content: "stage-A output: 42 items",
    durationMs: 41_000,
    sessionId: "sess-a",
    sessionFile: "/abs/sessions/a.jsonl",
  };
  it("kill → 重启收编（recoverCrashedRuns）→ 盘上流：settled 含 result 全文 / created 含 scriptSource / 在途无 settled / run-interrupted 在场", async () => {
    const env = mkScenarioEnv("06");
    try {
      // 崩溃形态（三调用 run 第 2 调用完成后）：无 interrupted 帧
      await seedCrashedRun(env, RUN_ID, {
        scriptSource: THREE_CALL_SERIAL_SCRIPT,
        settled: [{ agent: "A", result: RESULT_A }, { agent: "B" }],
        inflight: [{ agent: "C" }],
        interrupted: false,
      });

      // 重启收编（真链：store.loadAll fold → interruptRun 落 run-interrupted 转移帧）
      const adopted = await adoptCrashedRun(env, RUN_ID);
      expect(adopted.recovered).toBe(1);

      // 直接检查盘上 record 事件流（场景 6 通过标准）
      const raw = readFileSync(env.recordPath(RUN_ID), "utf8");
      const lines = raw.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);
      const created = lines.find((l) => l["type"] === "run-created");
      expect(created?.["scriptSource"]).toBe(THREE_CALL_SERIAL_SCRIPT);
      const settled = lines.filter((l) => l["type"] === "agent-settled");
      expect(settled).toHaveLength(2);
      expect(settled[0]?.["result"]).toEqual(RESULT_A);
      expect(settled.find((l) => l["taskIndex"] === 2)).toBeUndefined(); // 在途 C 无 settled
      expect(lines.some((l) => l["type"] === "run-interrupted")).toBe(true); // 收编帧在场

      // 收编不覆盖：收编后 loadAll 重建仍保全文（设计目标 1 断言范围，场景层复述）
      const store = new JsonlRunStore({
        runsDir: env.runsDir,
        ctx: mkCtxWith([registeredEntry(RUN_ID, env.recordPath(RUN_ID))]) as never,
      });
      const [run] = await store.loadAll();
      expect(run!.spec.scriptSource).toBe(THREE_CALL_SERIAL_SCRIPT);
      expect(run!.state.calls.get(0)!.result).toEqual(RESULT_A);
    } finally {
      env.cleanup();
    }
  });

  it.skipIf(!INTEGRATION_TESTS_ENABLED)(
    "[D16 ③] session_read workflow 概览对本场景 record 流正常渲染：runId/中断状态/calls 可见（sessionFile 可提取），错误契约形态保持" +
      (INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""),
    async () => {
      const env = mkScenarioEnv("06ov");
      try {
        await seedCrashedRun(env, RUN_ID, {
          scriptSource: THREE_CALL_SERIAL_SCRIPT,
          settled: [
            { agent: "A", result: { content: "a", sessionFile: "/abs/sessions/a.jsonl" } },
            { agent: "B", result: { content: "b", sessionFile: "/abs/sessions/b.jsonl" } },
          ],
          inflight: [{ agent: "C" }],
        });

        // 概览链消费（D16 ③ 换源后：record 流直读；tsx 子进程加载 session-reader
        // 实装——断言体在 driver-session-reader.ts 的 overview-interrupted 族）
        await runSessionReaderProbe("overview-interrupted", env.recordPath(RUN_ID), RUN_ID);
        // 错误契约形态保持：坏行/不可读流的容错（上层 skippedRuns 的承接前提）
        await runSessionReaderProbe("overview-corrupt-tolerant", env.recordPath(RUN_ID), RUN_ID);
      } finally {
        env.cleanup();
      }
    },
  );
});

// ======== 来源：scenario-25-host-projection.test.ts ========
// 场景 25（修订设计 §4，D2/D16）：中断 run 宿主派生视图。
//
// 三段结构（任务书 §2 + 单测层极端测试整治）：
// - 本地段（默认跑）：宿主派生视图数据中的进程内纯逻辑——中断形态条目
//   （workflow-record-entry 契约单源）、v2 注册条目锚点。
// - 集成门段（TAIJI_TEST_INTEGRATION 门控）：session-reader 实装对拍——经 tsx
//   子进程 probe 加载（vite resolver 不解析跨包物理相对路径——见 scenario-kit
//   尾注）。tsx 冷编译 spawn 在负载下无完成信号上界（判据第 3 档），归集成组；
//   概览链三态渲染 + 执行树家族链 calls[].sessionFile 提取（D16 ③ 强制连带断言
//   ——挂靠本文件：宿主派生视图族同域）的断言体在 driver-session-reader.ts。
// - CDP 门段（describe.skipIf(!process.env.TAIJI_E2E_HOST_PROJECTION_CDP)）：
//   真机 dev app（TAIJI_DEV_BACKGROUND=1 pnpm dev + CDP）断 GUI workflow 列表
//   文案字面量「已中断（可续跑）」（复审 F4：文案可脚本断言、色调已由
//   state-tone-lock L1 锁死）——D3 端到端验收剧本注入 env 触发。
describe("场景 25 本地段：中断 run 宿主派生视图数据（进程内纯逻辑）", () => {
  const RUN_ID = "wf-s25-projection";
  it("中断形态条目（workflow-record-entry 契约单源）：status 字面量 'interrupted'", () => {
    const entry = buildWorkflowRecordInterruptedEntryData({
      runId: RUN_ID,
      workflowName: "proj-flow",
      errorCode: "crashed",
      interruptedAt: 1_759_000_000_000,
      callCount: 2,
      usedTokens: 0,
    });
    // D2 宿主派生视图②：进入 interrupted 时写中断形态条目——kind 复用 settled 条目
    // 形态，中断语义由 status 字面量 'interrupted' 承载（schema 契约单源
    // workflow-record-entry 的现行设计）
    expect(entry).toMatchObject({ kind: "settled", runId: RUN_ID, status: "interrupted" });
  });

  it.skipIf(!INTEGRATION_TESTS_ENABLED)(
    "概览链三态渲染：中断 run 显示 interrupted（非 running）；复活流回 running（run-resumed 转移证据被概览链消费）" +
      (INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""),
    async () => {
      const env = mkScenarioEnv("25ov");
      try {
        await seedCrashedRun(env, RUN_ID, {
          scriptSource: THREE_CALL_SERIAL_SCRIPT,
          settled: [
            { agent: "A", result: { content: "a", sessionFile: "/abs/sessions/a.jsonl" } },
            { agent: "B", result: { content: "b", sessionFile: "/abs/sessions/b.jsonl" } },
          ],
          inflight: [{ agent: "C" }],
        });
        // 中断态：概览渲染 interrupted（GUI「已中断（可续跑）」的数据——文案消费
        // 归 renderer，词面由 state-tone-lock 锁）
        await runSessionReaderProbe("overview-interrupted", env.recordPath(RUN_ID), RUN_ID);
        // 复活流（run-resumed 落流、无终局帧）：run-resumed 是 interrupted → running
        // 的转移证据，session_read 概览链消费该帧回 running——与 runtime
        // events-projection（foldRunEventCheckpoint 同款转移帧消费）状态语义一致。
        await runSessionReaderProbe("overview-resumed", env.recordPath(RUN_ID), RUN_ID);
      } finally {
        env.cleanup();
      }
    },
  );

  it.skipIf(!INTEGRATION_TESTS_ENABLED)(
    "[D16 ③] 执行树家族链：calls[].sessionFile 从 record 流新数据源可提取——workflow 子节点不退空" +
      (INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""),
    async () => {
      const env = mkScenarioEnv("25fam");
      try {
        await seedCrashedRun(env, RUN_ID, {
          scriptSource: THREE_CALL_SERIAL_SCRIPT,
          settled: [
            { agent: "A", result: { content: "a", sessionFile: "/abs/sessions/a.jsonl" } },
            { agent: "B", result: { content: "b", sessionFile: "/abs/sessions/b.jsonl" } },
          ],
          inflight: [{ agent: "C" }],
        });

        // 家族链发现范围（D16 ③ 换源后的单点提取函数）：settled 帧 result.sessionFile
        // 按 taskIndex 归位提取，非空 = workflow 子节点可跳转（不退空）
        await runSessionReaderProbe("family-files", env.recordPath(RUN_ID), RUN_ID);
      } finally {
        env.cleanup();
      }
    },
  );

  it("v2 注册条目锚点 = record 流路径（新形态实体——发现链数据；registeredEntry 纯构造逻辑）", () => {
    const env = mkScenarioEnv("25entry");
    try {
      const entry = registeredEntry(RUN_ID, env.recordPath(RUN_ID));
      expect(entry.data).toMatchObject({
        v: 2,
        kind: "registered",
        runId: RUN_ID,
        recordPath: env.recordPath(RUN_ID),
      });
      expect((entry.data as { recordPath: string }).recordPath.endsWith(".record.jsonl")).toBe(true);
    } finally {
      env.cleanup();
    }
  });
});

// ── CDP 门段：真机 dev app 断 GUI 列表文案（D3 剧本注入 env 触发）────────────
//
// 前置（AGENTS.md 前端调试规约）：TAIJI_DEV_BACKGROUND=1 pnpm dev 起本 worktree
// 实例，node apps/electron/scripts/dev-instance.mjs --print 取 CDP 端口注入
// TAIJI_E2E_HOST_PROJECTION_CDP；窗口内已构造一个 interrupted run（剧本步骤）。
// 断言 = workflow 列表渲染「已中断（可续跑）」（非「运行中」）；resume 后复查
// 恢复 running 派生视图。
describe("场景 25 CDP 门段：GUI workflow 列表文案（真机 dev app）", () => {
  it.skipIf(!process.env.TAIJI_E2E_HOST_PROJECTION_CDP)("中断 run 列表显示「已中断（可续跑）」；resume 后恢复 running 派生视图", async () => {
    const port = Number(process.env.TAIJI_E2E_HOST_PROJECTION_CDP);
    const listRes = await fetch(`http://localhost:${port}/json/list`);
    const pages = (await listRes.json()) as Array<{ type: string; webSocketDebuggerUrl: string; url: string }>;
    const page = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl);
    expect(page, "CDP page target not found").toBeDefined();

    const evalBodyText = (): Promise<string> =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(page!.webSocketDebuggerUrl);
        const timeout = setTimeout(() => reject(new Error("CDP evaluate timeout")), 10_000);
        ws.onopen = () => {
          ws.send(JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: { expression: "document.body.innerText", returnByValue: true },
          }));
        };
        ws.onmessage = (ev: MessageEvent) => {
          const msg = JSON.parse(String(ev.data)) as { id?: number; result?: { result?: { value?: unknown } } };
          if (msg.id === 1) {
            clearTimeout(timeout);
            ws.close();
            resolve(String(msg.result?.result?.value ?? ""));
          }
        };
        ws.onerror = () => reject(new Error("CDP websocket error"));
      });

    // 中断态文案（复审 F4：文案可脚本断言——字面量）
    const bodyOnInterrupted = await evalBodyText();
    expect(bodyOnInterrupted).toContain("已中断（可续跑）");
    expect(bodyOnInterrupted).not.toContain("运行中");

    // resume 后复查（剧本执行 resume 步骤后轮询恢复 running 派生视图）
    const deadline = Date.now() + 60_000;
    for (;;) {
      const body = await evalBodyText();
      if (!body.includes("已中断（可续跑）") && body.includes("运行中")) break;
      if (Date.now() > deadline) throw new Error("workflow list did not return to running within 60s");
      await new Promise((r) => setTimeout(r, 500));
    }
  });
});
