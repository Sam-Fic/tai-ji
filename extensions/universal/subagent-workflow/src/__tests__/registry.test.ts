// registry.test.ts —— subagent-workflow C08 簇合并产物（round5-G）。
// 共同被测业务模块：SubagentService（conversation-wiring / transparent-resume）与 injectors/model-list-injector.ts。mock 相容：单侧 mock @zhushanwen/subagent-core/core/logger.ts——合并后 mock 全文件生效，未 mock 方用例经产物自检全绿核对。
// 顶层正文按来源 describe 纯前缀分节，it 层名零改动。

import { readFileSync } from 'node:fs'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { dirname, join } from 'node:path'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelConfigService, SubagentStore, SubagentService, formatModelList, getModelConfigService, setModelConfigService, type ModelEntry, closeHandler, forkFromHandler, messageHandler } from '@zhushanwen/subagent-core'
import { type ModelInfo, type ModelRegistryLike } from '@zhushanwen/subagent-core/execution/assembly/model-resolver.ts'
import { resetCoreForTests } from '@zhushanwen/subagent-core/core/host-services.ts'
import { fileURLToPath } from 'node:url'
import { type ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { FakeRunnerPort, type FakeRunnerRun } from '@zhushanwen/subagent-core/testing/execution/__tests__/helpers/fake-runner-port.ts'
import { MODEL_LIST_GUIDE, setupModelListInjector } from '../injectors/model-list-injector.ts'
import { seedTerminalRecordForSessionFile } from '@zhushanwen/subagent-core/testing/execution/__tests__/helpers/seed-terminal-subagent.ts'
import { getSubagentSessionDir, getSubagentRecordsDir } from '@zhushanwen/subagent-core/execution/assembly/path-encoding.ts'

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock( "@zhushanwen/subagent-core/core/logger.ts", () => ({ getLogger: () => loggerMock }));

// ======== 来源：conversation-wiring.test.ts ========
describe("conversation-wiring", () => {
  const STUB_MODEL: ModelInfo = { id: "test-model", name: "Test", provider: "test", reasoning: false };

  /** 最小合法 registry（initModel fail-fast 需要；resolveModel 第三层直接透传 ctxModel）。 */
  function makeEmptyRegistry(): ModelRegistryLike {
    return { getAvailable: () => [], find: () => undefined, hasConfiguredAuth: () => true };
  }

  /** initSession 注入的最小 pi duck-type（同 subagent-service PiLike 形状，结构匹配即可）。 */
  interface PiStub { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    appendEntry(customType: string, data?: unknown): void;
    events: { emit(channel: string, data: unknown): void };
    sendMessage(
      message: { customType: string; content: string; display: boolean; details?: unknown },
      options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
    ): void;
  }

  function makePi(): PiStub {
    return {
      appendEntry: vi.fn(),
      events: { emit: vi.fn() },
      sendMessage: vi.fn(),
    };
  }

  /** 暴露私有 store 的接口（测试专用 cast）。 */
  interface ServiceInternals { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    store: SubagentStore;
  }




describe("transparent-resume", () => {
  const IDENTITY_ENV_KEYS = [
    "PI_SUBAGENT_MAIN_SESSION_ID",
    "PI_SUBAGENT_SELF_SUBAGENT_ID",
    "PI_SUBAGENT_DEPTH",
    "PI_SUBAGENT_ROOT_CWD",
    "PI_SUBAGENT_FORK_DEPTH",
  ] as const;

  function makePi() {
    return {
      appendEntry: vi.fn(),
      events: { emit: vi.fn() },
      sendMessage: vi.fn(),
    };
  }

  /** 写一个最小合法 subagent session.jsonl。identity 前置 model_change/thinking_level_change——
 *  light 重建只从头两处 change entry 读 model/thinkingLevel（parseIdentityFromText 找到
 *  identity 即停），respawn 时经子代理 identity 复原进 SpawnResumeOpts（防漂移）。 */
  function writeSessionJsonl(
    sessionsDir: string,
    identity: {
      id: string;
      mainSessionId: string;
      parentSubagentId?: string;
      depth?: number;
      worktree?: boolean;
    },
  ): string {
    const file = path.join(sessionsDir, `${identity.id}.jsonl`);
    const startedAt = 1_700_000_000_000;
    const lines = [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "sess-uuid",
        timestamp: new Date(startedAt).toISOString(),
        cwd: "/tmp",
      }),
      JSON.stringify({ type: "model_change", provider: "p", modelId: "m-1" }),
      JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
      JSON.stringify({
        type: "custom",
        id: "id-1",
        parentId: null,
        timestamp: new Date(startedAt).toISOString(),
        customType: "subagent-identity",
        data: {
          id: identity.id,
          agent: "general-purpose",
          mode: "background",
          task: "disconnected predecessor task",
          slug: identity.id.replace(/^sa-/, ""),
          startedAt,
          mainSessionId: identity.mainSessionId,
          ...(identity.parentSubagentId !== undefined ? { parentSubagentId: identity.parentSubagentId } : {}),
          ...(identity.depth !== undefined ? { depth: identity.depth } : {}),
          ...(identity.worktree !== undefined ? { worktree: identity.worktree } : {}),
        },
      }),
      JSON.stringify({
        type: "message",
        id: "msg-1",
        parentId: "id-1",
        timestamp: new Date(startedAt + 1000).toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "text", text: "predecessor progress" }],
          usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
          stopReason: "stop",
          timestamp: startedAt + 1000,
        },
      }),
    ];
    fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf-8");
    return file;
  }

  /** 存量 .cancelled sidecar 残留 fixture。落定 sidecar 读侧已退场（③）：本文件在场
 *  不参与任何判定（惰性残留），仅用于验证带此残留的子代理照常被识别与放行。 */
  function writeTombstone(sessionFile: string, id: string): void {
    fs.writeFileSync(
      `${sessionFile}.cancelled`,
      `${JSON.stringify({ id, status: "cancelled", agent: "general-purpose", startedAt: 1, endedAt: 2 })}\n`,
      "utf-8",
    );
  }

  /** [W1 / D3] 读子代理事件文件的帧序列（type；turn-started 帧附 `:turn`）。
 *  [W1 / D1] 停写 v1 快照后运行态事实源 = 事件文件——回合/收尾的写入运行日志记录断言改锚
 *  帧序列；路径推导与 SubagentService 装配同源（getSubagentRecordsDir）。 */
  function readSubagentEventLines(id: string): string[] {
    const eventsPath = path.join(getSubagentRecordsDir(ROOT_SID), `${id}.events`);
    const raw = fs.readFileSync(eventsPath, "utf8");
    return raw
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => {
        const frame = JSON.parse(l) as { type: string; turn?: number };
        return frame.turn !== undefined ? `${frame.type}:${frame.turn}` : frame.type;
      });
  }

  /** service 的根会话 id（store 目录分区键——sessions/子代理同树同键）。 */
  const ROOT_SID = "root-session-cur";

  describe("透明重生 + fork-from 恢复通道（壳侧真链路）", () => {
    let agentDir: string;
    let sessionsDir: string;
    let service: SubagentService;
    let pi: ReturnType<typeof makePi>;
    let fake: FakeRunnerPort;

    beforeEach(() => {
      for (const k of IDENTITY_ENV_KEYS) delete process.env[k];
      agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "swf-transparent-resume-"));
      // [session-store-layout-inversion D2/D3] 数据根经 env 注入（生产链同形态）；
      // sessions/子代理两目录由分区键 ROOT_SID 派生（不再有 agentDir/enc 段）。
      vi.stubEnv("TAIJI_AGENT_DATA_DIR", agentDir);
      sessionsDir = getSubagentSessionDir(ROOT_SID);
      fs.mkdirSync(sessionsDir, { recursive: true });

      const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
      // [U4] fork-from 放行后真正走到 service.execute 全链——resolveIdentity 需要
      // modelRegistry stub（modelRefFromVerified 调 source.getAvailable()）。
      modelService.initModel({
        sessionId: "root-session-cur",
        ctxModel: { id: "m", name: "M", provider: "p", reasoning: false },
        modelRegistry: { getAvailable: () => [], find: () => undefined, hasConfiguredAuth: () => false },
      });
      fake = new FakeRunnerPort();
      service = new SubagentService({ cwd: agentDir, modelService, runnerPort: fake });
      pi = makePi();
      service.initSession({ pi, sessionId: ROOT_SID });
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      service.dispose();
      await new Promise((r) => setTimeout(r, 0)); 
      fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      for (const k of IDENTITY_ENV_KEYS) delete process.env[k];
    });

    // ============================================================
    // happy path 帧面：在途中断遗留 → 同 id 重生续写原文件
    // ============================================================

    describe("happy path 帧面", () => {
      it("遗留中断记录（事件流无落定帧）message → 内部状态翻 running + resume 触达 + 原 sessionFile 作为续写目标", async () => {
        // 事件流缺席 = 在途中断形态（重建兜底 idle + interrupted-by-restart）——
        // 万物可续候选，message 同 id 透明重生、续写原文件。
        const file = writeSessionJsonl(sessionsDir, { id: "sa-d-happy", mainSessionId: "root-session-cur" });
        expect(service.queries.findRecord("sa-d-happy")).toBeUndefined(); // 前置：内存无

        const result = await messageHandler(service, { subagentId: "sa-d-happy", text: "continue the work" });
        expect(result.response.accepted).toBe(true);
        // 不开新 JSONL：sessions 目录仍只有原文件一个
        expect(fs.readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl"))).toEqual([
          "sa-d-happy.jsonl",
        ]);

        // 内部状态翻 running（resurrect 回边生效）
        await vi.waitFor(() => {
          const snap = service.queries.findRecord("sa-d-happy");
          expect(snap?.status).toBe("running");
          expect(snap?.sessionFile).toBe(file); // 身份字段复原：原 session 文件
        });
        const snap = service.queries.findRecord("sa-d-happy");
        // [modeless 波5] chatMode 字段消亡：模式不是子代理状态，message 直接续聊
        expect(snap?.chatMode).toBeUndefined();

        // resume 触达（协议 engine.run 捕获）：原 sessionFile 作为续写锚点传递；
        // model 从子代理 identity 复原（fixture 的 model_change entry → ctxModel 解析兜底）。
        await vi.waitFor(() => expect(fake.runs.length).toBe(1));
        expect(fake.runs[0].params.subagentId).toBe("sa-d-happy");
        expect(fake.runs[0].params.task).toBe("continue the work");
        expect(fake.runs[0].params.resumeSessionFile).toBe(file);
        expect(fake.runs[0].params.model).toBe("p/m-1");

        // subagent-record v2 注册条目落盘（[W1 / D1] 停写 v1 快照后 entry 面 = 注册/
        // 终态两条小条目；「状态翻 running」的事实写入运行日志记录 = subagent-turn-started 事件（波 7 改名前旧名 record-round-started）；
        // 事件流缺席的遗留记录重生时补记录 created 帧 + 注册条目）。
        const entries = pi.appendEntry.mock.calls.filter((c) => c[0] === "subagent-record");
        expect(entries.length).toBeGreaterThan(0);
        const lastEntry = entries[entries.length - 1][1] as { v?: number; kind?: string; id?: string };
        expect(lastEntry).toMatchObject({ v: 2, kind: "registered", id: "sa-d-happy" });
        const lines = readSubagentEventLines("sa-d-happy");
        expect(lines).toContain("subagent-created");
        expect(lines).toContain("subagent-turn-started:0");

        // 重生后的死因语义位已清（无 closed 态残留）
        expect(snap?.closedReason).toBeUndefined();
        expect(snap?.endedAt).toBeUndefined();
      });

      it("完成后回合收尾并写入运行日志记录（round 从 0 重建推进 → 第二回合 key=id:1 的基数成立），不与终态通知互吞", async () => {
        // 结构性验证：notifier dedup key = `${id}:${round}`；重生记录 round 重建为 undefined →
        // 首回合应答 settle 时 round=(0)+1=1 —— 与旧实例在另一进程的通知互不可见。
        // [W1 / D1·D3] v1 快照 entry 停写后 round 快照位消亡：回合推进的事实源 = 事件
        // 文件（subagent-turn-started → subagent-turn-ended 事件序；波 7 改名前旧名 record-round-*）+ 记录态收尾翻边（idle）。
        const file = writeSessionJsonl(sessionsDir, { id: "sa-d-notify", mainSessionId: "root-session-cur" });

        await messageHandler(service, { subagentId: "sa-d-notify", text: "go" });
        // 收链：本回合 detached 协议 run 在用例内 settle（防跨用例竞态）
        await vi.waitFor(() => expect(fake.runs.length).toBe(1));
        fake.runs[0].settle({ content: "revived round" });

        const entries = await vi.waitFor(() => {
          const all = pi.appendEntry.mock.calls.filter((c) => c[0] === "subagent-record");
          expect(all.length).toBeGreaterThan(0);
          // 回合推进的事实写入运行日志记录：round-started(round 0) 在前、回合落定 round-idle 在后
          // ——第二回合 dedup key 的 round 基数（=1）由该记录态派生。
          const lines = readSubagentEventLines("sa-d-notify");
          expect(lines).toContain("subagent-turn-started:0");
          // 回合落定帧自带累计回合数（[② 读侧换源] round 进帧）：回合结束帧 = subagent-turn-ended:1
          // ——第二回合 dedup key 的 round 基数（=1）直接在帧载荷可见。
          expect(lines).toContain("subagent-turn-ended:1");
          expect(lines.indexOf("subagent-turn-ended:1")).toBeGreaterThan(lines.indexOf("subagent-turn-started:0"));
          // 收尾翻边：回合结束后记录态 idle（第二回合起 key 正常递增的记录态前提）
          expect(service.queries.findRecord("sa-d-notify")?.status).toBe("idle");
          return all;
        });
        // v2 注册条目在盘（entry 面唯一形态——无 v1 快照、无 round 快照位）
        const last = entries[entries.length - 1][1] as { v?: number; kind?: string };
        expect(last).toMatchObject({ v: 2, kind: "registered" });
      });
    });

    // ============================================================
    // 终态 sidecar 残留惰性（③ 退场后读侧不消费任何落定 sidecar 文件）
    // ============================================================

    describe("终态 sidecar 残留惰性", () => {
      it("旧名空 .finalized 与损坏 .state 残留在场 → 读侧无视（不产出误导死因），记录仍可发现且 message 透明重生", async () => {
        // 两类残留形态并存：旧格式空文件（旧版本写入）+ 现名垃圾内容（外部损坏/手写）。
        // 读侧已整体退场（不读内容、不进缓存戳）：记录按 jsonl identity 正常重建，
        // 死因展示走事件流（缺席 = interrupted-by-restart），不再产出 disconnected/gc。
        const file = writeSessionJsonl(sessionsDir, { id: "sa-a2-legacy", mainSessionId: "root-session-cur" });
        fs.writeFileSync(`${file}.finalized`, "", "utf-8");
        fs.writeFileSync(`${file}.state`, "some random junk", "utf-8");

        const rec = service.queries.collectRecords(50, "all").find((r) => r.id === "sa-a2-legacy");
        expect(rec?.status).toBe("idle");
        expect(rec?.closedReason).toBeUndefined();

        // message 透明重生不受残留影响，续写原文件
        const res = await messageHandler(service, { subagentId: "sa-a2-legacy", text: "hi" });
        expect(res.response.accepted).toBe(true);
        await vi.waitFor(() => expect(fake.runs.length).toBe(1));
        expect(fake.runs[0].params.resumeSessionFile).toBe(file);
      });
    });

    // ============================================================
    // fork-from 贯通（新 id + prompt 注入 + task.forkSource 协议透传）
    // ============================================================

    describe("fork-from 贯通", () => {
      it("正常接续：done 记录 → 新 id + prompt 注入引导语（含源文件指引面）", async () => {
        const sourceFile = writeSessionJsonl(sessionsDir, { id: "sa-src", mainSessionId: ROOT_SID });
        // done 形态播种（现行载体）：事件流 subagent-settled 帧（stopReason=completed）
        seedTerminalRecordForSessionFile(sourceFile, getSubagentRecordsDir(ROOT_SID), {
          stopReason: "completed",
        });

        const result = await forkFromHandler(service, {
          sourceSubagentId: "sa-src",
          prompt: "verify test results first",
        });

        // 返回形状：{ newSubagentId, sourceSessionFile }
        expect(result.response.newSubagentId).toBeTruthy();
        expect(result.response.newSubagentId).not.toBe("sa-src");
        expect(result.response.sourceSessionFile).toBe(sourceFile);
        expect(result.subagentId).toBe(result.response.newSubagentId);

        // prompt 注入：task = 用户指令在前 + 接续框架在后（--fork 上下文重建要求）。
        await vi.waitFor(() => expect(fake.runs.length).toBe(1));
        expect(fake.runs[0].params.task).toContain("verify test results first");
        expect(fake.runs[0].params.task).toMatch(/inherited conversation via --fork/);
        
        
        expect(fake.runs[0].params.forkSource).toBe(sourceFile);

        expect((service.queries.findRecord(result.response.newSubagentId))?.status).toBe("running");
        expect((service.queries.findRecord(result.response.newSubagentId))?.slug).toBe("src-resumed");
      });

      it("无 prompt → 注入默认接管框架（reconstruct state 引导语）", async () => {
        const sourceFile = writeSessionJsonl(sessionsDir, { id: "sa-src2", mainSessionId: ROOT_SID });
        // done 形态播种（载体同上）
        seedTerminalRecordForSessionFile(sourceFile, getSubagentRecordsDir(ROOT_SID), {
          stopReason: "completed",
        });

        await forkFromHandler(service, { sourceSubagentId: "sa-src2" });

        await vi.waitFor(() => expect(fake.runs.length).toBe(1));
        expect(fake.runs[0].params.task).toMatch(/taking over work/i);
        expect(fake.runs[0].params.task).toMatch(/already done|left unfinished/);
        
        expect(fake.runs[0].params.forkSource).toBe(path.join(sessionsDir, "sa-src2.jsonl"));
      });

      // fork cancelled 放行壳内留一（同契约另一份在 core subagent-actions-core 检查 4
      // 删除条参数化覆盖；此处保留真链路断言更全的一份）。
      it("[U4 守卫 4 删除] cancelled 残留源 → 放行分叉（主动告别不再是 fork 例外）", async () => {
        const file = writeSessionJsonl(sessionsDir, { id: "sa-canxx", mainSessionId: ROOT_SID });
        writeTombstone(file, "sa-canxx");

        const r = await forkFromHandler(service, { sourceSubagentId: "sa-canxx" });
        expect(r.response.newSubagentId).not.toBe("sa-canxx");
        expect(r.response.sourceSessionFile).toBe(file);
        await vi.waitFor(() => expect(fake.runs.length).toBe(1));
      });
    });

    // ============================================================
    // 回归边界：严格语义保持
    // ============================================================

    describe("回归边界", () => {
      it("[U4] close action 对遗留中断子代理 → 放行（idle 全候选：对已收尾子代理操作 = 幂等收尾/归档）", async () => {
        const file = writeSessionJsonl(sessionsDir, { id: "sa-d-closestrict", mainSessionId: "root-session-cur" });

        // [U4 万物可续] getRecordForAction 冷查不再按 allowReconnect 把门——close 的
        // 归属校验放行（冷查重建注册），closeSubagent 幂等收尾。不触发续聊执行链。
        const r = await closeHandler(service, { subagentId: "sa-d-closestrict" });
        expect(r.response.closed).toBe(true);
        expect(fake.runs.length).toBe(0);
      });

      it("找不到的 id → 原样透传 not found 文案（id 打错场景不受影响，含 id 回显）", async () => {
        await expect(messageHandler(service, { subagentId: "sa-nonexistent", text: "hi" })).rejects.toThrow(
          /not found or not owned by this session: sa-nonexistent/,
        );
      });
    });
  });
});


  describe("setupModelListInjector", () => {
  	type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

  	function setupWithRegistry(models: ModelEntry[], fail = false): Handler {
  		const handlers: Record<string, Handler> = {};
  		const pi = {
  			on: (name: string, fn: Handler) => {
  				handlers[name] = fn;
  			},
  		} as unknown as Parameters<typeof setupModelListInjector>[0];
  		setupModelListInjector(pi);
  		const registry = fail
  			? { getAvailable: vi.fn(() => { throw new Error("registry boom"); }) }
  			: { getAvailable: vi.fn(() => models) };
  		const handler = handlers["before_agent_start"];
  		if (!handler) throw new Error("before_agent_start handler not registered");
  		return (event: unknown) => handler(event, { modelRegistry: registry });
  	}

  	it("注册 before_agent_start handler，注入 append 到 systemPrompt 尾部", async () => {
  		const handler = setupWithRegistry([entry()]);
  		const result = (await handler({ systemPrompt: "BASE" }, {})) as {
  			systemPrompt: string;
  		};
  		expect(result.systemPrompt.startsWith("BASE")).toBe(true);
  		expect(result.systemPrompt).toContain("<available_provider_models>");
  		expect(result.systemPrompt).toContain("zai-coding-cn/glm-5.2");
  	});

  	it("空模型列表返回 undefined（不返回 systemPrompt，不干预链）", async () => {
  		const handler = setupWithRegistry([]);
  		const result = await handler({ systemPrompt: "BASE" }, {});
  		expect(result).toBeUndefined();
  	});

  	it("registry 异常被吞掉（fail-safe，不阻断 agent turn）", async () => {
  		const handler = setupWithRegistry([], true);
  		const result = await handler({ systemPrompt: "BASE" }, {});
  		expect(result).toBeUndefined();
  	});
  });

  // ── formatModelList guide 全量快照（壳自有文案唯一字节锁）──

  function entry(overrides: Partial<ModelEntry> = {}): ModelEntry {
  	return {
  		provider: "zai-coding-cn",
  		id: "glm-5.2",
  		name: "GLM 5.2",
  		reasoning: true,
  		input: ["text"],
  		contextWindow: 200_000,
  		...overrides,
  	};
  }

  describe("formatModelList guide 全量快照（MODEL_LIST_GUIDE 唯一字节锁）", () => {
  	it("guide 文案全量锚定：骨架 + 引导语 + 条目模板测试内硬编码快照（改写 MODEL_LIST_GUIDE 即红灯）", () => {
  		// 渲染算法契约（排序/caps/转义/空列表）由 core injection-render byte-exact
  		// parity 承载；本条锁壳侧 guide 文案本体（期望值不插值生产常量——文案两侧
  		// 同源插值时漂移无检查，故硬编码）
  		const out = formatModelList([
  			entry({ provider: "p", id: "m", name: "N" }),
  		], { guide: MODEL_LIST_GUIDE });
  		expect(out).toBe(
  			`\n\n<available_provider_models>\nThe following models are available (auth-configured). Use these ids when delegating via the subagent/workflow \`model\` param ("provider/modelId" format) to match the task (e.g. vision models for screenshots, strong reasoners for architecture). Do NOT switch the main conversation model mid-session — per-call model override on delegates only (switching the main model is cache-hostile); use the /model command only when the user explicitly asks to change it.\n  <model><id>p/m</id><name>N</name><caps>reasoning</caps><contextWindow>200000</contextWindow></model>\n</available_provider_models>`,
  		);
  	});
  });
});


// ======== scoped-models 白名单过滤（model list injector）========
describe("model-list-injector scoped filter", () => {
  /** 自包含最小 fixture（链序 fixture 在外层 describe 作用域内，不跨作用域复用）。 */
  const ENTRIES: ModelEntry[] = [
    { provider: "zai-coding-cn", id: "glm-5.3", name: "GLM 5.3", reasoning: true, input: ["text"], contextWindow: 200_000 },
    { provider: "minimax-cn", id: "MiniMax-M3", name: "MiniMax M3", reasoning: true, input: ["text", "image"], contextWindow: 1_000_000 },
  ]
  const BASE_PROMPT = "You are a coding agent."

  async function renderPrompt(): Promise<string> {
    const handlers: Array<(event: { systemPrompt: string }, ctx: unknown) => unknown> = []
    const api = {
      on: (_event: string, handler: (...args: unknown[]) => unknown) => {
        handlers.push(((event: unknown, ctx: unknown) => handler(event, ctx)) as typeof handlers[number])
      },
    } as unknown as ExtensionAPI
    setupModelListInjector(api)
    const ctx = { modelRegistry: { getAvailable: () => ENTRIES } }
    let prompt = BASE_PROMPT
    for (const handler of handlers) {
      const result: unknown = await handler({ systemPrompt: prompt }, ctx)
      if (typeof result === "object" && result !== null && "systemPrompt" in result) {
        const sp: unknown = (result as { systemPrompt: unknown }).systemPrompt
        if (typeof sp === "string") prompt = sp
      }
    }
    return prompt
  }

  afterEach(() => {
    // 还原进程级单例（本文件其他用例依赖「缺席 → 全量回退」形态）
    setModelConfigService(null)
  })

  it("单例缺席（生产不可达形态）→ 全量回退，行为与旧版一致", async () => {
    setModelConfigService(null)
    const prompt = await renderPrompt()
    expect(prompt).toContain("glm-5.3")
    expect(prompt).toContain("MiniMax-M3")
  })

  it("白名单非空 → 注入段只含白名单内模型（带后缀条目归一命中）", async () => {
    const fake = {
      getModelRegistry: () => undefined,
      getScopedModels: () => ["zai-coding-cn/glm-5.3:high"],
    } as unknown as ModelConfigService
    setModelConfigService(fake)
    const prompt = await renderPrompt()
    expect(prompt).toContain("glm-5.3")
    expect(prompt).not.toContain("MiniMax-M3")
  })

  it("白名单为空（未启用）→ 全量注入", async () => {
    const fake = {
      getModelRegistry: () => undefined,
      getScopedModels: () => [],
    } as unknown as ModelConfigService
    setModelConfigService(fake)
    const prompt = await renderPrompt()
    expect(prompt).toContain("glm-5.3")
    expect(prompt).toContain("MiniMax-M3")
  })
})
