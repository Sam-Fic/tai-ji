// jsonl-run-store-merged-merged.test.ts —— subagent-workflow C15 簇合并产物（round5-G）。
// 共同被测业务模块：`src/jsonl-run-store.ts`。mock 相容：全簇零 vi.mock。
// 顶层正文按来源包 describe 纯前缀分节，it 层名零改动。
//
// 来源：
//   - src/__tests__/jsonl-run-store-event-edge.test.ts（4 用例，skip 0）
//   - src/__tests__/review-fix-loop-e2e.test.ts（32 用例，skip 3）
//   - src/__tests__/workflows-e2e.test.ts（8 用例，skip 0）

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import * as os from 'node:os'
import { dirname, join } from 'node:path'
import * as path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Budget } from '@zhushanwen/subagent-core/orchestration/models/budget.ts'
import { Trace } from '@zhushanwen/subagent-core/orchestration/models/trace.ts'
import { type RunSpec } from '@zhushanwen/subagent-core/orchestration/models/run-spec.ts'
import { WorkflowRun } from '@zhushanwen/subagent-core/orchestration/models/workflow-run.ts'
import { RUN_EVENTS_SUFFIX, type LauncherDeps } from '@zhushanwen/subagent-core'
import { JsonlRunStore } from '../jsonl-run-store.ts'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { type Worker } from 'node:worker_threads'
import { type AgentResult } from '@zhushanwen/subagent-core/orchestration/models/types.ts'
import { type AgentRunner, type WorkerHost, type WorkerHandlers } from '@zhushanwen/subagent-core/orchestration/models/ports.ts'
import { WorkerHandle } from '@zhushanwen/subagent-core/orchestration/worker-handle.ts'
import { buildWorkerScript } from '@zhushanwen/subagent-core/orchestration/worker-script-builder.ts'
// fail-fast 用例：F-1 形态 error 哨兵的引擎 SSOT 常量（output-collector 构造 error 时
// 开头拼接）——结构化返回失败已无降级通道，一切 error 哨兵都走终判；此常量只用于
// 构造「真实引擎确定性失败形态」的 error 文本。
import { DETERMINISTIC_SCHEMA_FAILURE_PREFIX } from '@zhushanwen/pi-subagent-cli'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'
// 与 workflows-e2e.test.ts 共享的测试基建（逐字重复段抽取，行为零变化）。
import { bindRunStore, type JsonSchema, makeDeps, MOCK_USAGE, runWorkflowToSettled, wf, WORKFLOWS_DIR, loadWorkflowsFromDir, makeRegistry } from './workflow-e2e-helpers.ts'
import { fileURLToPath } from 'node:url'
import { actionRun } from '../interface/tool/tool-workflow.ts'

// ======== 来源：jsonl-run-store-event-edge.test.ts ========
describe("jsonl-run-store-event-edge", () => {
  function makeSpec(): RunSpec {
    return {
      scriptSource: "module.exports = async () => {};",
      args: {},
      scriptName: "edge-wf",
      scriptPath: "/tmp/x.js",
      description: "test",
    };
  }

  function makeRun(runId: string): WorkflowRun {
    return WorkflowRun.reconstruct(
      runId,
      makeSpec(),
      {
          budget: new Budget(),
        calls: new Map(),
        trace: new Trace(),
        errorLogs: [],
      },
      { startedAt: new Date().toISOString() },
    );
  }

  function recordPath(runId: string): string {
    return path.join(tmpDir, `${runId}${RUN_EVENTS_SUFFIX}`);
  }

  /** 预置 record 流（core journal 单写者链的产物形态），返回写入时快照内容。 */
  function seedRecord(runId: string): string {
    fs.mkdirSync(path.dirname(recordPath(runId)), { recursive: true });
    const content = [
      JSON.stringify({ type: "run-created", seq: 1, ts: Date.now(), runId, workflowName: "edge-wf", argsSummary: "{}" }),
      JSON.stringify({ type: "agent-started", seq: 2, ts: Date.now(), taskIndex: 0, agentName: "coder", attempt: 1 }),
    ].join("\n") + "\n";
    fs.writeFileSync(recordPath(runId), content, "utf8");
    return content;
  }

  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-event-edge-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    vi.restoreAllMocks();
  });

  describe("壳 store 写面退役（[D1] record 单源——append-only 唯一写面）", () => {
    it("save 零写面：多次 save 不产生文件、不建目录、恒 resolve", async () => {
      const store = new JsonlRunStore({ runsDir: tmpDir });
      const run = makeRun("wf-edge-nowrite");

      await store.save(run);
      await store.save(run);
      await store.save(makeRun("wf-edge-nowrite-2"));

      // 零写面 = runs 目录内不产生任何文件（record 流是唯一持久件，save 不写投影）
      expect(fs.readdirSync(tmpDir)).toEqual([]);
      await store.dispose();
    });

    it("record 流对 store 生命周期零改写：save/dispose 前后逐字节不变（append-only 唯一写侧锚）", async () => {
      const runId = "wf-edge-appendonly";
      const seeded = seedRecord(runId);
      const store = new JsonlRunStore({ runsDir: tmpDir });

      await store.save(makeRun(runId));
      await store.flushPendingSaves();
      await store.dispose();
      // dispose 后迟到 save（R5 语义收敛为同一 no-op 通道）
      await store.save(makeRun(runId));

      expect(fs.readFileSync(recordPath(runId), "utf8")).toBe(seeded);
    });

    it("append-only 正向锚：core journal 追加后 store 只读消费（settledRecordOf），流仍只增不改", async () => {
      const runId = "wf-edge-monotonic";
      const seeded = seedRecord(runId);
      const store = new JsonlRunStore({ runsDir: tmpDir });

      // store 读路径（settledRecordOf——与 loadAll 同一读原语）消费后流不变
      expect(store.settledRecordOf(runId)).toBeUndefined();
      expect(fs.readFileSync(recordPath(runId), "utf8")).toBe(seeded);

      // 单写者追加（core journal 实装形态）→ store 再读见到新事实，流仍只增不改
      fs.appendFileSync(recordPath(runId), `${JSON.stringify({ type: "run-settled", seq: 3, ts: Date.now(), outcome: "done", artifactsDir: tmpDir })}\n`, "utf8");
      const lines = fs.readFileSync(recordPath(runId), "utf8").split("\n").filter((l) => l.trim());
      expect(lines).toHaveLength(3);
      expect(store.settledRecordOf(runId)?.outcome).toBe("done");
      await store.dispose();
    });

    it("dispose / flushPendingSaves 幂等 resolve；disposed 后 save 仍 resolve（no-op 单通道）", async () => {
      const store = new JsonlRunStore({ runsDir: tmpDir });
      await store.flushPendingSaves();
      const d1 = store.dispose();
      const d2 = store.dispose();
      expect(d1).toBe(d2); // 同一 Promise（幂等契约保持）
      await d1;
      await store.flushPendingSaves();
      await store.save(makeRun("wf-edge-after-dispose"));
      // disposed 后仍零写（同上：runs 目录内无任何文件）
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    });
  });
});

// ======== 来源：review-fix-loop-e2e.test.ts ========
describe("review-fix-loop-e2e", () => {
  // agentMd 创建真实临时 fixture .md（e2e 自包含，不依赖包内 agents/ 清单）。
  // R3 启动期 stat 校验要求路径真实存在；fixtureDir 在 beforeEach 创建。
  let fixtureDir: string;

  const agentMd = (name: string): string => {
    const p = join(fixtureDir, name + ".md");
    writeFileSync(p, `---\nname: ${name}\ndescription: "${name} fixture"\n---\nbody`, "utf-8");
    return p;
  };

  let runsDir: string;

  let createdStores: JsonlRunStore[] = [];

  // ══ faux worker 宿主（单测层确定性同步化）═══════════════════════════════
  //
  // mock 的只有两个进程/OS 端点（编排状态机与对账逻辑零 mock，见文件头）：
  //   1. worker thread 端点：FauxWorkerHost 实现 WorkerHost port，用 buildWorkerScript
  //      生成与 WorkerHostImpl 逐字相同的 worker 产物，经 node:vm 在本进程执行——
  //      parentPort 是 in-process EventEmitter 通道（脚本侧 postMessage/on("message")
  //      协议不变），消息投递走 microtask（对齐真实 worker 的异步跨线程投递语义，
  //      且防同步重入）。
  //   2. git 端点：child_process 全方法抛错 = 脚本既定的「非 git 目录」降级路径
  //      （gitQuery / resolveRunRoot / prevHead / git diff 的 try/catch 消费），单测层
  //      零真 spawn。真 git 场景见文件末尾集成门控 describe（MF-1-1a/b）。

  const FAUX_CHILD_PROCESS_MESSAGE =
    "faux worker host: child_process 端点已按「非 git 目录」降级路径禁用（单测层不 spawn 真进程；真链见集成门控 describe）";

  function fauxChildProcessDisabled(): never {
    throw new Error(FAUX_CHILD_PROCESS_MESSAGE);
  }

  /** child_process 替身：全部方法抛错（调用方均有 try/catch 降级）。 */
  const FAUX_CHILD_PROCESS = {
    exec: fauxChildProcessDisabled,
    execSync: fauxChildProcessDisabled,
    execFile: fauxChildProcessDisabled,
    execFileSync: fauxChildProcessDisabled,
    spawn: fauxChildProcessDisabled,
    spawnSync: fauxChildProcessDisabled,
  };

  /** 真实 require 锚点（workflows 目录）——fs/path/os 与绝对路径 require 走真实模块。 */
  const realRequire = createRequire(join(WORKFLOWS_DIR, "review-fix-loop.js"));

  /**
 * review-fix-loop-utils.cjs 经 git-shim require 装载：utils 内部的
 * require("child_process")（resolveRunRoot 的 execFn 缺省）必须同样命中禁用端点，
 * 故不能直接用真实 require 加载（builtin 模块无法从 require.cache 替换）。
 * 纯函数模块无状态，模块级缓存一次、跨用例共享安全。
 */
  let utilsWithGitShim: unknown;

  /** vm 包装的 CJS 模块装载器签名（utils 版：无 console 影参）。 */
  type UtilsCjsLoader = (
    require: (id: string) => unknown,
    module: { exports: Record<string, unknown> },
    exports: Record<string, unknown>,
    filename: string,
    dirname: string,
  ) => void;

  /** vm 包装的 CJS 模块装载器签名（worker 产物版：console 影参防 PRE 模板重写污染）。 */
  type WorkerCjsLoader = (
    require: (id: string) => unknown,
    module: { exports: Record<string, unknown> },
    exports: Record<string, unknown>,
    console: Record<string, () => void>,
    filename: string,
    dirname: string,
  ) => void;

  function loadUtilsWithGitShim(): unknown {
    if (utilsWithGitShim) return utilsWithGitShim;
    const utilsPath = join(WORKFLOWS_DIR, "review-fix-loop-utils.cjs");
    const loader = vm.runInThisContext(
      `(function (require, module, exports, __filename, __dirname) {\n${readFileSync(utilsPath, "utf-8")}\n})`,
      { filename: utilsPath },
    ) as UtilsCjsLoader;
    const mod = { exports: {} as Record<string, unknown> };
    loader(
      (id: string) => (id === "child_process" ? FAUX_CHILD_PROCESS : realRequire(id)),
      mod,
      mod.exports,
      utilsPath,
      WORKFLOWS_DIR,
    );
    utilsWithGitShim = mod.exports;
    return utilsWithGitShim;
  }

  /**
 * 仿 parentPort（脚本侧视角）：postMessage = worker → main 投递（microtask，
 * 终止后丢弃）；on("message") = 接收 main → worker 的 agent-result /
 * budget-update / abort。
 */
  class FauxParentPort extends EventEmitter {
    constructor(private readonly deliver: (msg: unknown) => void) {
      super();
    }
    postMessage(msg: unknown): void {
      this.deliver(msg);
    }
  }

  /**
 * 仿 node:worker_threads.Worker（主线程视角）：WorkerHandle 经 on("message"|"error"|
 * "exit") 绑事件、经 postMessage 发 main → worker 消息、经 terminate 终止——形态与
 * 真实 Worker 兼容（WorkerHandle 按此鸭子形态消费）。
 */
  class FauxWorker extends EventEmitter {
    private terminated = false;
    constructor(private readonly parentPort: FauxParentPort) {
      super();
    }
    /** main → worker：转发到脚本 parentPort 的 "message" 事件。 */
    postMessage(msg: unknown): void {
      if (this.terminated) return;
      this.parentPort.emit("message", msg);
    }
    /** worker 终止（run 终局 releaseRuntime 调用）——幂等，此后双向消息停发。 */
    async terminate(): Promise<void> {
      this.terminated = true;
    }
    get isTerminated(): boolean {
      return this.terminated;
    }
  }

  /**
 * WorkerHost port 的 in-process 实现（接口与 WorkerHostImpl 一致）。
 * start 的执行语义：同步求值 worker 产物顶层（async IIFE 内代码同步段），脚本后续
 * 推进全部由 microtask 驱动——与真实 worker 的异步起步等价，且 handlers 绑定先于
 * 首条消息投递（投递恒经 microtask 延迟）。
 */
  class FauxWorkerHost implements WorkerHost {
    start(spec: RunSpec, args: Record<string, unknown>, handlers: WorkerHandlers): WorkerHandle {
      const workerCode = buildWorkerScript(spec.scriptSource);

      const fauxWorkerHolder: { worker?: FauxWorker } = {};
      const parentPort = new FauxParentPort((msg) => {
        // worker → main：真实 worker 的 postMessage 是跨线程异步投递，这里以
        // microtask 保序 + 防同步重入；terminate 后丢弃（对齐真实 worker 通道关闭）。
        queueMicrotask(() => {
          const worker = fauxWorkerHolder.worker;
          if (!worker || worker.isTerminated) return;
          worker.emit("message", msg);
        });
      });

      const fauxWorker = new FauxWorker(parentPort);
      fauxWorkerHolder.worker = fauxWorker;

      // workerData 组装与 WorkerHostImpl 逐字对齐（budget/model/thinkingLevel 注入契约）。
      const workerData = {
        scriptPath: spec.scriptPath,
        args,
        workspace: process.cwd(),
        meta: {
          name: spec.scriptName,
          description: spec.description,
        },
        budget: {
          maxTokens: spec.budgetTokens,
          usedTokens: 0,
          usedCost: 0,
        },
        model: spec.model,
        thinkingLevel: spec.thinkingLevel,
      };

      const requireShim = (id: string): unknown => {
        if (id === "node:worker_threads") {
          return { parentPort, workerData, isMainThread: false };
        }
        if (id === "child_process") return FAUX_CHILD_PROCESS;
        if (id.endsWith("/review-fix-loop-utils.cjs")) return loadUtilsWithGitShim();
        return realRequire(id);
      };

      // 事件绑定顺序与 WorkerHostImpl 相同（handle 包装 → onMessage/onError/onExit）。
      // 双重断言理由（taste/no-unsafe-cast）：WorkerHandle 构造签名固定为 node:worker_threads
      // 的 Worker 具体类（含 threadId/ref 等本宿主无关成员），FauxWorker 只实现其消费方
      // 用到的三个方法（postMessage / terminate / on("message"|"error"|"exit")）——结构
      // 不兼容是构造签名固定所致，非数据不确定；运行时 guard = 下方消息协议逐字对齐 +
      // 集成门控真链 describe（E2E-1）以真实 WorkerHandle×真实 Worker 锚定同一编排语义。
      const handle = new WorkerHandle(fauxWorker as unknown as Worker);
      handle.onMessage((raw) => {
        void handlers.onMessage(raw);
      });
      handle.onError((err) => {
        void handlers.onError(err);
      });
      handle.onExit((code) => {
        void handlers.onExit(code, handle);
      });

      // console 用独立对象：PRE 模板会重写 console.log/warn/error/info（防污染主进程
      // vitest 输出）；其余全局（Promise/JSON/process/setTimeout/Buffer）与主 realm
      // 同一身份——beforeEach 的 stubEnv 隔离（HOME/SKILL_DATA_DIR）对 in-process
      // 脚本同样生效（os.homedir() 每次现读 process.env.HOME）。
      const sandboxConsole = { log(): void {}, warn(): void {}, error(): void {}, info(): void {} };
      const loader = vm.runInThisContext(
        `(function (require, module, exports, console, __filename, __dirname) {\n${workerCode}\n})`,
        { filename: spec.scriptPath + " (faux-worker)" },
      ) as WorkerCjsLoader;
      const mod = { exports: {} as Record<string, unknown> };
      try {
        loader(requireShim, mod, mod.exports, sandboxConsole, spec.scriptPath, dirname(spec.scriptPath));
      } catch (err) {
        // 同步求值期异常 ≈ 真实 worker 的 "error" 事件（IIFE 内的异常走脚本自身的
        // .catch → type:"error" 消息，不会到这）。发 error + 非 0 exit，对齐真实
        // worker 的崩溃事件序列。
        fauxWorker.emit("error", err instanceof Error ? err : new Error(String(err)));
        fauxWorker.emit("exit", 1);
      }
      // 正常完成不主动发 exit(0)：终态由 return/error 消息驱动（handleReturn /
      // handleScriptError → finalizeRun），handleWorkerExit 对「已交付终态消息后的
      // exit(0)」本就 no-op——省去终态消息与 exit 事件的投递排序耦合。
      return handle;
    }
  }

  /** 组装 faux deps：共享 helper 的 registry/store 产物不变，仅替换 workerHost 端点。 */
  function makeFauxDeps(runner: AgentRunner): LauncherDeps {
    return { ...makeDeps(runner), workerHost: new FauxWorkerHost() };
  }

  /**
 * 轻量 schema 契约校验（m8）：递归校验 parsed 是否符合 opts.schema，防止 mock runner
 * 绕过权威 ajv 校验掩盖「实现与契约脱节」（severity 对象被拒、report_content 丢失等
 * 事故）。支持 type/oneOf/required/properties/items；description 等无关键忽略，
 * 多出的属性不报错。校验失败抛 Error（测试立即失败，message 含 SCHEMA CONTRACT VIOLATION）。
 */
  function miniValidator(schema: unknown, value: unknown, path: string): void {
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) return; // 无契约不校验
    const s = schema as JsonSchema;
    if (Array.isArray(s.oneOf) && s.oneOf.length > 0) {
      const anyPass = s.oneOf.some((alt) => {
        try {
          miniValidator(alt, value, path);
          return true;
        } catch {
          return false;
        }
      });
      if (!anyPass) throw new Error(`SCHEMA CONTRACT VIOLATION: ${path} (no oneOf branch matched)`);
      return;
    }
    if (s.type) {
      // rfl C5：JSON Schema union type（如 total: ["number", "null"]）——任一分支匹配即过
      const types = Array.isArray(s.type) ? s.type : [s.type];
      const ok = types.some((t) =>
        (t === "string" && typeof value === "string") ||
        (t === "number" && typeof value === "number") ||
        (t === "integer" && typeof value === "number" && Number.isInteger(value)) ||
        (t === "boolean" && typeof value === "boolean") ||
        (t === "null" && value === null) ||
        (t === "object" && value !== null && typeof value === "object" && !Array.isArray(value)) ||
        (t === "array" && Array.isArray(value)));
      if (!ok) throw new Error(`SCHEMA CONTRACT VIOLATION: ${path} (expected ${JSON.stringify(s.type)})`);
    }
    const rec = value as Record<string, unknown> | null;
    if (Array.isArray(s.required) && rec !== null && typeof rec === "object") {
      for (const key of s.required) {
        if (!(key in rec)) throw new Error(`SCHEMA CONTRACT VIOLATION: ${path}.${key} (missing required property)`);
      }
    }
    if (s.properties && rec !== null && typeof rec === "object" && !Array.isArray(rec)) {
      for (const [key, sub] of Object.entries(s.properties)) {
        if (rec[key] !== undefined) miniValidator(sub, rec[key], `${path}.${key}`);
      }
    }
    if (s.items && Array.isArray(value)) {
      value.forEach((item, i) => miniValidator(s.items, item, `${path}[${i}]`));
    }
  }

  /** 按 schema 形状识别调用阶段（review / aggregator / fix / repair）。
 *  repair = 统一 commit 补修子循环的补修 agent（commitRepairSchema：repairedFiles/note，
 *  autoCommit 补修链专用——mock 剧本经 scenario.repair 提供）。 */
  function classifyCall(opts: { schema?: unknown }): "review" | "aggregate" | "fix" | "repair" {
    const props = (opts.schema as JsonSchema | undefined)?.properties ?? {};
    if ("must_fix_ids" in props) return "aggregate";
    if ("fixed_count" in props) return "fix";
    if ("repairedFiles" in props) return "repair";
    return "review";
  }

  /**
 * 对 worker 返回的不可信 scriptResult 做最小运行时形状校验（S-16）：
 * workflow 脚本是 JS（无 TS 类型），scriptResult 形状不受静态约束，直接类型断言
 * 会在结构漂移时掩盖真实形状。guard 校验 terminated 为 string（所有终止路径必含），
 * 再返回带可选字段的 view；其余字段由断言侧校验存在性。
 */
  function assertScriptOutcome(scriptResult: unknown): {
    terminated: string;
    totalFixed?: number;
    message?: string;
    runDir?: string;
  } {
    const raw = scriptResult as Record<string, unknown> | null | undefined;
    if (raw === null || typeof raw !== "object") {
      throw new Error(`scriptResult 缺失或非对象（worker 输出形状漂移）: ${JSON.stringify(scriptResult)}`);
    }
    if (typeof raw.terminated !== "string") {
      throw new Error(`scriptResult.terminated 非 string（worker 输出形状漂移）: ${JSON.stringify(raw.terminated)}`);
    }
    return raw as { terminated: string; totalFixed?: number; message?: string; runDir?: string };
  }

  /**
 * 剧本单次调用返回值：正常结构化数据 / __invalidOutput 哨兵（违约 value）/
 * __error 哨兵（returnMeta error 形态——fail-fast 用例：F-1 deterministic 前缀
 * 或 AgentRegistry not found 等，一切 error 形态都立即终判）。
 */
  type ScenarioReturn =
    | Record<string, unknown>
    | { __invalidOutput: unknown }

    | { __error: string; __failureKind?: string };

  /**
 * 剧本哨兵解包：__error = AgentResult 带 error、parsedOutput 缺席（脚本 returnMeta
 * 侧收到 {value: content, error}——failFastAgent 包装把 error 信封转为 reject，
 * Promise.all 立即收敛落终判）。__error 默认带
 * failureKind="schema_deterministic"（对齐真实 F-1 形态：引擎产出侧 output-collector
 * 构造 error 时同步标记，execute-agent-call 分诊不重试、error 原样透传到脚本层——
 * returnMeta 只挑 error 字段，脚本只见字符串）；显式传 __failureKind: undefined 形态
 * （如 AgentRegistry not found）走引擎可重试路径（重试耗尽后透传）。__invalidOutput
 * = value 刻意违约（既有 F2/F3 语义）。两者都跳过 miniValidator（契约校验防的是
 * mock 无意脱节，刻意违约剧本必须绕过）。
 */
  function unwrapScenario(raw: ScenarioReturn): {
    parsed: unknown;
    error: string | undefined;
    failureKind: string | undefined;
    skipContractCheck: boolean;
  } {
    if (raw && typeof raw === "object" && "__error" in raw) {
      // 默认 schema_deterministic（F-1 真实形态，不重试直达脚本层）；非确定性场景
      // 显式传其他值（如 "unknown"）——execute-agent-call 分诊只认 stale_context /
      // schema_deterministic，其余落可重试路径（幂等剧本重试耗尽后透传 error）
      return {
        parsed: undefined,
        error: String((raw as { __error: unknown }).__error),
        failureKind: (raw as { __error: string; __failureKind?: string }).__failureKind ?? "schema_deterministic",
        skipContractCheck: true,
      };
    }
    if (raw && typeof raw === "object" && "__invalidOutput" in raw) {
      return { parsed: (raw as { __invalidOutput: unknown }).__invalidOutput, error: undefined, failureKind: undefined, skipContractCheck: true };
    }
    return { parsed: raw, error: undefined, failureKind: undefined, skipContractCheck: false };
  }

  interface Scenario {
    /** review 调用序 → 返回数据生成器；R2+ 回调收到 prompt 文本（可用于对账/传递断言）。
   * 返回 { __invalidOutput: value } 哨兵 = 模拟「reviewer 输出无效」（F3/W2 锁定用例，
   * 语义同 aggregate 哨兵）；返回 { __error } 哨兵 = 模拟结构化失败（fail-fast 用例）。 */
    review: Array<(prompt: string) => ScenarioReturn>;
    /**
   * aggregate 剧本（回调收到 prompt 文本）。返回 { __invalidOutput: value } 哨兵 =
   * 模拟「aggregator 输出无效」（真实 LLM 违约场景，W4 e2e）：runner 解包后直接返回
   * value 并跳过 miniValidator——契约校验防的是 mock 无意脱节，刻意违约剧本必须绕过。
   */
    aggregate: (prompt: string) => ScenarioReturn;
    /** fix 剧本；回调收到 prompt 文本（fail-fast / 分组用例按 "group G<k>/<n>" header 分流）。 */
    fix: (prompt: string) => ScenarioReturn;
    /**
   * 补修 agent 剧本（可选；autoCommit 补修链用例提供）。返回 CommitRepairReport 形态
   * （{repairedFiles, note}）——空申报 = 补修 agent 判不可修（unrepairable 终态的最短路径）。
   * 未配置而补修调用发生 = 用例剧本错配，立即抛错可见。
   */
    repair?: (prompt: string) => ScenarioReturn;
  }

  /**
 * 场景化 mock runner：记录每次调用的 prompt 与分类，按剧本返回。
 * R2 review 调用（剧本元素）若返回含 must_fix: 9 表示"断言失败"信号（测试可见）。
 */
  function makeScenarioRunner(scenario: Scenario) {
    const reviewCalls: Array<{ prompt: string; result: Record<string, unknown> }> = [];
    const calls: Array<{ kind: "review" | "aggregate" | "fix" | "repair"; prompt: string; agent?: string; schema?: unknown; model?: string }> = [];
    const run = vi.fn(async (opts: { prompt?: string; schema?: unknown; agent?: string; model?: string }): Promise<AgentResult> => {
      const kind = classifyCall(opts);
      const prompt = opts.prompt ?? "";
      // m5：记录 agent 字段（review/fix 派发验证）。内置名（reviewer/doc-reviewer）走
      // def.name，自定义 .md agent 为 undefined——只断言 fix 调用的（fixAgent 派发）。
      // rfl B6：记录 opts.schema（aggregatorSchema 扩展断言——防 schema 与 prompt 脱节）。
      // rfl C5：记录 opts.model（aggregatorModel 降档断言）。
      calls.push({ kind, prompt, agent: opts.agent, schema: opts.schema, model: opts.model });
      let parsed: unknown = null;
      // F2 e2e：__invalidOutput 哨兵 = 刻意模拟 aggregator 违约输出（缺 must_fix 等），
      // miniValidator 对故意无效无校验意义，跳过（防契约校验拦截违约剧本）；
      // fail-fast 用例：__error 哨兵 = returnMeta error 形态（F-1 前缀 / 非确定性 error），
      // failureKind 对齐引擎产出侧标记（execute-agent-call 分诊依据）。
      let error: string | undefined;
      let failureKind: string | undefined;
      let skipContractCheck = false;
      if (kind === "review") {
        const idx = reviewCalls.length;
        const gen = scenario.review[Math.min(idx, scenario.review.length - 1)];
        const result = gen(prompt);
        reviewCalls.push({ prompt, result });
        // F3 锁定用例：review 剧本同样支持 __invalidOutput 哨兵——模拟 reviewer 违约
        // 输出（缺 must_fix），绕过 miniValidator（契约校验防的是 mock 无意脱节）。
        const unwrapped = unwrapScenario(result);
        parsed = unwrapped.parsed; error = unwrapped.error; failureKind = unwrapped.failureKind; skipContractCheck = unwrapped.skipContractCheck;
      } else if (kind === "aggregate") {
        const unwrapped = unwrapScenario(scenario.aggregate(prompt));
        parsed = unwrapped.parsed; error = unwrapped.error; failureKind = unwrapped.failureKind; skipContractCheck = unwrapped.skipContractCheck;
      } else if (kind === "repair") {
        if (!scenario.repair) {
          throw new Error(`测试剧本错配：补修 agent 调用发生但 scenario.repair 未配置（prompt 首行：${prompt.split("\n")[0] ?? ""}）`);
        }
        const unwrapped = unwrapScenario(scenario.repair(prompt));
        parsed = unwrapped.parsed; error = unwrapped.error; failureKind = unwrapped.failureKind; skipContractCheck = unwrapped.skipContractCheck;
      } else {
        const unwrapped = unwrapScenario(scenario.fix(prompt));
        parsed = unwrapped.parsed; error = unwrapped.error; failureKind = unwrapped.failureKind; skipContractCheck = unwrapped.skipContractCheck;
      }
      // m8：schema 契约校验——mock 返回的 parsedOutput 必须符合 workflow 声明的权威 schema
      // （防止未来 schema 收紧时 E2E 仍绿）。校验失败抛错让测试立即失败。
      if (!skipContractCheck) miniValidator(opts.schema, parsed, "parsedOutput");
      // rfl 仪表（T1）：sessionId 逐调用编号——A6 断言 calls[].sessionId 与调用序对应
      return {
        content: "mock",
        parsedOutput: parsed,
        usage: MOCK_USAGE,
        durationMs: 1,
        sessionId: "sess-e2e-" + (calls.length - 1),
        error,
        ...(failureKind !== undefined ? { failureKind } : {}),
      };
    });
    return {
      run,
      stats: () => ({
        reviewCalls,
        kinds: calls.map((c) => c.kind),
        prompts: calls.map((c) => c.prompt),
        agents: calls.map((c) => c.agent),
        schemas: calls.map((c) => c.schema),
        models: calls.map((c) => c.model),
      }),
    };
  }

  let rflHomeDir: string;

  beforeEach(() => {
    runsDir = mkdtempSync(join(tmpdir(), "rfl-e2e-"));
    fixtureDir = mkdtempSync(join(tmpdir(), "rfl-e2e-agents-"));
    // rfl 仪表（tier-1 T3）：state.json 现落 skill-data 根下 review-fix-loop/rfl/
    // ——根隔离主通道 = SKILL_DATA_DIR 直指隔离树（被测代码的根替代 SSOT，经
    // process.env JS 读，forks/threads 双池一致；threads 池下 worker 的 env 拷贝
    // JS 写不传导 os.homedir() 读的 C environ，置空回退 HOME 通道会落回真实 HOME）。
    // 值取隔离树内 .agents/skill-data，与 HOME 形态的落盘路径逐字同构；HOME 一并
    // stub，防真 fork 子进程（faux 外通道）读宿主 HOME。
    rflHomeDir = mkdtempSync(join(tmpdir(), "rfl-e2e-home-"));
    vi.stubEnv("HOME", rflHomeDir);
    vi.stubEnv("SKILL_DATA_DIR", join(rflHomeDir, ".agents", "skill-data"));
    // 压缩 script-error 重试矩阵的真实指数退避（1+2+4s → 3ms；fail-fast 用例走完
    // 重试矩阵才收敛 failed，退避占单用例耗时大头）。生产默认不变，见
    // worker-message-pump RETRY_BACKOFF_BASE_ENV 测试通道。
    vi.stubEnv("TAIJI_SUBAGENT_TEST_RETRY_BACKOFF_BASE_MS", "1");
    // 压缩 agent 重试退避（1s → 10ms，W6 用例走 executeAgentCall 重试矩阵不再付
    // 3s 真实等待；调用时读 env，生产默认不变——见 core 侧
    // AGENT_RETRY_BACKOFF_BASE_ENV）。轮询等待已随 helper runWorkflowToSettled
    // 内建小间隔，不再经 env 通道。
    vi.stubEnv("TAIJI_SUBAGENT_TEST_AGENT_RETRY_BACKOFF_BASE_MS", "10");
    bindRunStore(runsDir, createdStores);
    createdStores = [];
  });

  afterEach(() => {
    try {
      rmSync(runsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      rmSync(rflHomeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    } catch {
      // 临时目录清理失败不影响测试结论
    }
    runsDir = "";
    fixtureDir = "";
    rflHomeDir = "";
    createdStores = [];
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // faux 层用例预算：in-process 执行收敛在几十 ms 量级，10s 只是失败探测器上限
  // （较此前真链的 60s 收紧；单条真实耗时验收 ≤1s）。
  const FAUX_RUN_TIMEOUT_MS = 10_000;

  // 真链集成组（真 worker thread + 真 git）保留原预算。
  const RUN_TIMEOUT_MS = 60_000;

  const RUN_ID = () => "rfl-e2e-" + Date.now() + "-" + Math.floor(Math.random() * 1e6);

  /**
 * MF-1-1 临时 git 仓：统一 commit 块（autoCommit）的真链载体（消费方 = 文件末尾
 * 集成门控 describe）。仓内 config 写死
 * user.name/email（不依赖宿主全局 git 配置——CI 环境可能缺失）。worker 未显式传
 * cwd（WorkerHost 的 new Worker 默认继承主进程 cwd）——测试主线程 process.chdir(repo)

 * 后再 runWorkflowToSettled，脚本内 execFileSync("git", ...) 即作用于本仓。
 */
  /**
 * 测试内全部 git 子进程统一 env：显式钉 LC_ALL=C，使 git 自身报错文案跨系统
 * locale 恒为英文（macOS LANG 未设时 git gettext 回落系统中文，空仓
 * `git rev-parse HEAD` 输出「未知的版本或路径」→ MF-1-1b 的 'unknown revision
 * 断言在中文 locale 下失真）。只钉 git 子进程输出语言，断言语义不变。
 */
  const gitEnv = (): NodeJS.ProcessEnv => ({ ...process.env, LC_ALL: "C" });

  function makeTmpGitRepo(): string {
    const repo = mkdtempSync(join(tmpdir(), "rfl-e2e-git-"));
    execFileSync("git", ["init", "-q"], { cwd: repo, timeout: 10_000, env: gitEnv() });
    execFileSync("git", ["config", "user.email", "rfl-e2e@test.local"], { cwd: repo, timeout: 10_000, env: gitEnv() });
    execFileSync("git", ["config", "user.name", "rfl-e2e"], { cwd: repo, timeout: 10_000, env: gitEnv() });
    return repo;
  }

  describe("review-fix-loop 编排（faux worker 宿主 in-process + 场景化 mock runner）", () => {
    it(
      "E2E-1b：suggestions-only 轮进 fix（全等级修复语义）→ R2 全清才 clean 终止",
      async () => {
        const runner = makeScenarioRunner({
          review: [
            // R1：suggestions-only（must_fix=0 + suggestion=2）——旧语义会在 all-clean break 提前终止（漏修）；
            // 新语义必须走 aggregate → fix 修复建议级问题
            () => ({ report_file: "/tmp/r1b-sugg.md", must_fix: 0, suggestion: 2, reconciliation: [] }),
            // R2：全 0 → all-clean（must-fix 与 suggestion 双零）终止
            () => ({ report_file: "/tmp/r2b-sugg.md", must_fix: 0, suggestion: 0, reconciliation: [] }),
          ],
          aggregate: () => ({
            report_file: "/tmp/agg-sugg.md", must_fix: 0, suggestion: 2,
            must_fix_ids: [],
            suggestion_ids: [
              { id: "S-1", severity: "minor", title: "suggestion 1", files: ["src/a.ts"] },
              { id: "S-2", severity: "minor", title: "suggestion 2", files: ["src/b.ts"] },
            ],
            fixes_caution: [],
          }),
          fix: () => ({
            fixed_count: 2,
            fixes: [
              { issue_id: "S-1", description: "fix suggestion 1", self_check: "grep: 1 hit; synced", affected_files: ["src/a.ts"] },
              { issue_id: "S-2", description: "fix suggestion 2", self_check: "grep: 1 hit; synced", affected_files: ["src/b.ts"] },
            ],
            deferred: [],
          }),
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID() },
          deps,
          FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("clean");
        expect(outcome.totalFixed).toBe(2);

        // 关键差异：suggestions-only 轮也派 fixer（旧语义 R1 即 all-clean break，0 次 fix）
        const { kinds, reviewCalls, prompts } = runner.stats();
        expect(reviewCalls.length).toBe(2);
        expect(kinds.filter((k) => k === "fix").length).toBe(1);
        expect(kinds.filter((k) => k === "aggregate").length).toBe(1);
        // fix prompt 携带全等级修复指令
        const fixPrompt = prompts[kinds.indexOf("fix")];
        expect(fixPrompt).toContain("all severity levels");
        expect(fixPrompt).toContain("Minor (suggestion) issues are in fix scope too");
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "E2E-2：skipCleanAgents 语义（clean agent 下轮跳过）+ fixAgent 参数接受（§7.2 2/3）",
      async () => {
        const runner = makeScenarioRunner({
          review: [
            // R1 两个 agent（顺序不定）：reviewer → dirty（2）；doc-reviewer → clean（0）。
            // doc-reviewer 走 schema-only 真实形态（M3 回归）：无 write 工具 → report_file="" +
            // report_content 返回正文，由 workflow 落盘。按 prompt 内的报告路径区分 agent
            // （顺序无关：两 generator 对同一 agent 返回同一结果）。
            (prompt) => prompt.includes("doc-reviewer.md")
              ? { report_content: "# doc-reviewer report\nPass 1 完成", report_file: "", must_fix: 0, suggestion: 0, reconciliation: [] }
              : { report_file: "/tmp/r1a.md", must_fix: 2, suggestion: 0, reconciliation: [] },
            (prompt) => prompt.includes("doc-reviewer.md")
              ? { report_content: "# doc-reviewer report\nPass 1 完成", report_file: "", must_fix: 0, suggestion: 0, reconciliation: [] }
              : { report_file: "/tmp/r1b.md", must_fix: 2, suggestion: 0, reconciliation: [] },
            // R2：仅 dirty agent 被重派（clean 被 skipCleanAgents 过滤）；返回 clean → 终止。
            // 若 skip 失效，会出现第 4 次 review 调用（断言总数=3 拦截）。
            () => ({
              report_file: "/tmp/r2.md", must_fix: 0, suggestion: 0,
              reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read" }, { prev_id: "MF-2", status: "fixed", evidence: "read" }],
            }),
          ],
          aggregate: () => ({
            report_file: "/tmp/agg.md", must_fix: 2, suggestion: 0,
            must_fix_ids: [{ id: "MF-1", severity: "major" }, { id: "MF-2", severity: "major" }], fixes_caution: [],
          }),
          fix: () => ({
            fixed_count: 2,
            fixes: [
              { issue_id: "MF-1", description: "fix1", self_check: "grep: 1 hit", affected_files: [] },
              { issue_id: "MF-2", description: "fix2", self_check: "grep: 1 hit", affected_files: [] },
            ],
            deferred: [],
          }),
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer") + "," + agentMd("doc-reviewer"), fixAgent: agentMd("reviewer"), _runId: RUN_ID() },
          deps,
          FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("clean");
        expect(outcome.totalFixed).toBe(2);

        // skipCleanAgents：R1 两 review + R2 一 review = 3；skip 失效则为 4
        const { kinds, reviewCalls, agents, prompts } = runner.stats();
        expect(reviewCalls.length).toBe(3);
        expect(kinds.filter((k) => k === "fix").length).toBe(1);
        expect(kinds.filter((k) => k === "aggregate").length).toBe(1);
        // W6：schema-only reviewer 的 report_content 已落盘（report_file 回填），聚合
        // prompt 只内嵌计数与路径清单——正文不得随 reviewResults JSON 再嵌一份
        //（同一内容双份付费，实测 ~48% 重复）；修复前 sub_reviews JSON 含 report_content
        const aggPrompt = prompts[kinds.indexOf("aggregate")];
        expect(aggPrompt).toContain('<untrusted source="sub_reviews">'); // reviewResults JSON 仍在
        expect(aggPrompt).not.toContain("Pass 1 完成"); // 正文不在（已落盘，read 指引可取）
        expect(aggPrompt).toContain("doc-reviewer.md"); // 路径清单在（READ FIRST 段数据源）
        // S4：fixAgent 派发验证——fix 调用带 agentRef 路径（<available_subagents> location 语义）
        const fixIdx = kinds.indexOf("fix");
        expect(agents[fixIdx]).toBe(agentMd("reviewer"));
        // M3 直接证据：doc-reviewer（schema-only，report_file=""）报告经 report_content
        // 落盘到 <runDir>/batch-1/round-1/doc-reviewer.md（def.report 文件名 = 路径 basename，
        // resolveAgentDefs 路径解析）。修复前 normalizeReviewResult 丢弃
        // report_content → 落盘内容为空文件，本断言失败。
        const docReportPath = join(outcome.runDir, "batch-1", "round-1", "doc-reviewer.md");
        expect(existsSync(docReportPath)).toBe(true);
        expect(readFileSync(docReportPath, "utf-8")).toContain("doc-reviewer report");
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "E2E-3：ES3 硬校验拦截（deferred critical → fix-failure）+ [UNRESOLVED] 渲染 gate（§7.2 3/3）",
      async () => {
        const runner = makeScenarioRunner({
          review: [
            () => ({ report_file: "/tmp/r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
          ],
          aggregate: () => ({
            report_file: "/tmp/agg.md", must_fix: 1, suggestion: 0,
            must_fix_ids: [{ id: "MF-1", severity: "critical" }], fixes_caution: [],
          }),
          // 红线违反：must-fix 被 defer 且标 critical
          fix: () => ({
            fixed_count: 0,
            fixes: [],
            deferred: [{ issue_id: "MF-1", severity: "critical", reason: "cannot fix in this round" }],
          }),
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID() },
          deps,
          FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed"); // 结构化终止而非抛错
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("fix-failure");
        // 渲染 gate（5.9）：非 clean 终止 message 带 [UNRESOLVED] 前缀 + 残留原因
        expect(outcome.message).toContain("[UNRESOLVED]");
        expect(outcome.message).toContain("must-fix 不得 defer");
        expect(outcome.message).toContain("MF-1");
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "E2E-4：全 fixed + 新发现（M2：reconcile 门控 reconCount + 新发现 merge 独立执行）",
      async () => {
        // M2 回归场景：R2 所有 prev ID 声明 fixed（reconSeen 空）但仍有新发现 MF-2。
        // 修复前：reconcile 分支整体跳过 → MF-1 停留 fix-attempted（永不转 fixed）、
        // MF-2（新发现 merge 在分支内）不创建 → 残留清单含 MF-1 而非 MF-2。
        // 修复后：reconCount>0 触发 reconcileIssues → MF-1 转 fixed；新发现 merge 独立
        // 于 reconcile 执行 → MF-2 创建 → 残留仅 MF-2（max-rounds 终止）。
        let aggRound = 0;
        let fixRound = 0;
        const runner = makeScenarioRunner({
          review: [
            // R1：1 must-fix
            () => ({ report_file: "/tmp/r1-reviewer.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            // R2：MF-1 声明 fixed（全 fixed → reconSeen 空）+ 1 新发现；走 R2+ 分支
            (prompt) => {
              if (!prompt.includes("RECONCILE PREVIOUS ROUND")) {
                return { report_file: "/tmp/r2-reviewer.md", must_fix: 9, suggestion: 0, reconciliation: [] };
              }
              return {
                report_file: "/tmp/r2-reviewer.md", must_fix: 1, suggestion: 0,
                reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read confirmed" }],
              };
            },
          ],
          aggregate: () => {
            aggRound++;
            return {
              report_file: "/tmp/agg.md", must_fix: 1, suggestion: 0,
              // R1 只含 MF-1；R2 中 MF-1 已被 reconciliation 声明 fixed，must_fix 只剩新发现 MF-2
              must_fix_ids: aggRound === 1 ? [{ id: "MF-1", severity: "major" }] : [{ id: "MF-2", severity: "major" }],
              fixes_caution: [],
            };
          },
          fix: () => {
            fixRound++;
            return {
              fixed_count: 1,
              fixes: [{
                issue_id: fixRound === 1 ? "MF-1" : "MF-2",
                description: "mock fix",
                self_check: "grep: 1 hit; synced",
                affected_files: [],
              }],
              deferred: [],
            };
          },
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), maxRounds: 2, _runId: RUN_ID() },
          deps,
          FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        // R2 后仍有 must-fix（MF-2 新发现）且达到 maxRounds → max-rounds 终止
        expect(outcome.terminated).toBe("max-rounds");
        expect(outcome.totalFixed).toBe(2);
        // M2 直接可观测证据：MF-1 已被 reconcile 转 fixed → 不进残留清单；MF-2 在残留中
        // （修复前：MF-1 停留 fix-attempted 会出现在残留里、MF-2 不创建 → 本断言失败）
        expect(outcome.message).toContain("MF-2");
        expect(outcome.message).not.toContain("MF-1");

        // 两轮 review 各 1 次调用（maxRounds=2 未超轮）；aggregator/fix 各 2 次
        const { reviewCalls, kinds } = runner.stats();
        expect(reviewCalls.length).toBe(2);
        expect(kinds.filter((k) => k === "aggregate").length).toBe(2);
        expect(kinds.filter((k) => k === "fix").length).toBe(2);
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "E2E-5：recheckAfterFix=true → 全批重派 + clean agent 走 scoped 分支（M4 回归）",
      async () => {
        // R1：reviewer dirty + doc-reviewer clean → fix 后 R2 全批重派（强回归模式），
        // doc-reviewer（上轮 clean）走 scoped 限定分支（modifiedFiles ∪ affectedFiles）。
        // M4 修复目标：scoped 分支的 lastModifiedFiles 在批内可读（state.lastModifiedFiles
        // 即时字段）——修复前读 state.batches（批内未 push）恒空。
        const runner = makeScenarioRunner({
          review: [
            // R1 两 agent（parallel 顺序不定）：按 prompt 内报告路径区分
            (prompt) => prompt.includes("doc-reviewer.md")
              ? { report_content: "# doc-reviewer report", report_file: "", must_fix: 0, suggestion: 0, reconciliation: [] }
              : { report_file: "/tmp/r1a.md", must_fix: 2, suggestion: 0, reconciliation: [] },
            (prompt) => prompt.includes("doc-reviewer.md")
              ? { report_content: "# doc-reviewer report", report_file: "", must_fix: 0, suggestion: 0, reconciliation: [] }
              : { report_file: "/tmp/r1b.md", must_fix: 2, suggestion: 0, reconciliation: [] },
            // R2 两个调用（reviewer 全量 R2+ / doc-reviewer scoped）：全部 clean
            () => ({ report_file: "/tmp/r2a.md", must_fix: 0, suggestion: 0, reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read" }, { prev_id: "MF-2", status: "fixed", evidence: "read" }] }),
            () => ({ report_file: "/tmp/r2b.md", must_fix: 0, suggestion: 0, reconciliation: [] }),
          ],
          aggregate: () => ({
            report_file: "/tmp/agg.md", must_fix: 2, suggestion: 0,
            must_fix_ids: [{ id: "MF-1", severity: "major" }, { id: "MF-2", severity: "major" }], fixes_caution: [],
          }),
          fix: () => ({
            fixed_count: 2,
            fixes: [
              { issue_id: "MF-1", description: "fix1", self_check: "grep: 1 hit", affected_files: ["src/x.ts"] },
              { issue_id: "MF-2", description: "fix2", self_check: "grep: 1 hit", affected_files: [] },
            ],
            deferred: [],
          }),
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer") + "," + agentMd("doc-reviewer"), recheckAfterFix: true, _runId: RUN_ID() },
          deps,
          FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("clean");
        expect(outcome.totalFixed).toBe(2);

        // R1 两 review + R2 两 review（全批重派）= 4；skipCleanAgents 被 recheckAfterFix 覆盖
        const { prompts, kinds, reviewCalls } = runner.stats();
        expect(reviewCalls.length).toBe(4);
        // scoped 分支被触发：prompt 含 "Scoped recheck"（clean agent 限定重审）
        const scopedPrompt = prompts.filter((p) => p.includes("Scoped recheck"));
        expect(scopedPrompt.length).toBe(1);
        // M4 数据通路：affectedFiles（fix 自检标注）进 scoped prompt
        expect(scopedPrompt[0]).toContain("src/x.ts");
        // scoped prompt 含 modifiedFiles 结构行（git 实测内容取决于测试环境工作区，
        // 只断言结构存在——M4 修复的是数据源可读性）
        expect(scopedPrompt[0]).toContain("Modified files:");
        // R2+ 全量分支同时被触发（reviewer）
        expect(prompts.some((p) => p.includes("RECONCILE PREVIOUS ROUND"))).toBe(true);
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "E2E-6：doc-reviewer-only 批（reconciliation 恒空）→ 重新报告转 regressed → needs-redesign（F1 回归）",
      async () => {
        // F1 场景：全部 agent 为 doc-reviewer（§5.8 推荐配置），reconciliation 恒空 →
        // reconCount 恒 0。MF-1 连续 3 轮被重新报告（must_fix_ids 含 MF-1）：
        // 修复前：merge 跳过已存在 ID → fixAttempts 恒 0 → needs-redesign 不可达；
        //   newFindings 恒 0 → R3 触发 converged（streak 2）——提前终止掩盖未修复问题。
        // 修复后：merge 把 fix-attempted 转 regressed + fixAttempts+1 → R3 时
        //   fixAttempts=2 → needs-redesign 终止（在 converged 之前，顺序正确）。
        let aggRound = 0;
        let fixRound = 0;
        const runner = makeScenarioRunner({
          review: [
            // R1
            () => ({ report_file: "/tmp/r1-dr.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            // R2：MF-1 重新报告（未修复）
            () => ({ report_file: "/tmp/r2-dr.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            // R3：MF-1 再次报告（第 2 次修复失败）
            () => ({ report_file: "/tmp/r3-dr.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
          ],
          aggregate: () => {
            aggRound++;
            return {
              report_file: "/tmp/agg.md", must_fix: 1, suggestion: 0,
              must_fix_ids: [{ id: "MF-1", severity: "major" }], fixes_caution: [],
            };
          },
          fix: () => {
            fixRound++;
            return {
              fixed_count: 1,
              fixes: [{ issue_id: "MF-1", description: "fix " + fixRound, self_check: "grep: 1 hit; synced", affected_files: [] }],
              deferred: [],
            };
          },
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("doc-reviewer"), _runId: RUN_ID() },
          deps,
          FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        // F1 判别：修复前此处是 converged（提前终止掩盖未修复）；修复后 needs-redesign
        expect(outcome.terminated).toBe("needs-redesign");
        expect(outcome.message).toContain("MF-1");
        expect(outcome.message).toContain("2 次修复仍未收敛");

        const { reviewCalls } = runner.stats();
        expect(reviewCalls.length).toBe(3); // R1/R2/R3 各一次，R3 终止不再续轮
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "E2E-7：fixed 条目复发 → 不收敛 → 继续修复 → needs-redesign（MF-2 回归）",
      async () => {
        // MF-2 场景（reconciliation 驱动）：R1 报 MF-1 → R2 确认 fixed + 新发现 MF-2 →
        // R3 MF-1 复发（reconciliation not-fixed）。修复前：fixed 条目复发不转换（停留
        // fixed）→ R3 newFindings=0 收敛 streak 达 2 → terminated=converged 提前终止而
        // must-fix 仍活跃；finalMessage「残留: 无 deferred」掩盖 MF-1。
        // 修复后：R3 reconcile 把 MF-1 转 regressed（fixAttempts+1）→ 收敛门槛
        // （无 open/regressed 活跃条目）拦截 → 继续 R4 → MF-1 第 2 次 regressed
        // （fixAttempts=2）→ needs-redesign 终止（在 converged 之前，顺序正确）。
        let aggRound = 0;
        let fixRound = 0;
        const runner = makeScenarioRunner({
          review: [
            // R1：MF-1 首次发现
            () => ({ report_file: "/tmp/r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            // R2：MF-1 确认 fixed + 新发现 MF-2
            () => ({ report_file: "/tmp/r2.md", must_fix: 1, suggestion: 0, reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read confirmed" }] }),
            // R3：MF-1 复发（修复前此处不转换 → converged 提前终止）+ MF-2 未修
            () => ({ report_file: "/tmp/r3.md", must_fix: 2, suggestion: 0, reconciliation: [{ prev_id: "MF-1", status: "not-fixed", evidence: "still wrong" }, { prev_id: "MF-2", status: "not-fixed", evidence: "still wrong" }] }),
            // R4：MF-1 再次复发（第 2 次 regressed → needs-redesign）；MF-2 已修（转 fixed）
            // ——MF-2 不再累计 openStreak，避免其先触达 stuckThreshold 抢先终止
            () => ({ report_file: "/tmp/r4.md", must_fix: 1, suggestion: 0, reconciliation: [{ prev_id: "MF-1", status: "not-fixed", evidence: "still wrong" }, { prev_id: "MF-2", status: "fixed", evidence: "read confirmed" }] }),
          ],
          aggregate: () => {
            aggRound++;
            if (aggRound === 1) return { report_file: "/tmp/agg.md", must_fix: 1, suggestion: 0, must_fix_ids: [{ id: "MF-1", severity: "major" }], fixes_caution: [] };
            if (aggRound === 2) return { report_file: "/tmp/agg.md", must_fix: 1, suggestion: 0, must_fix_ids: [{ id: "MF-2", severity: "major" }], fixes_caution: [] };
            if (aggRound === 3) return { report_file: "/tmp/agg.md", must_fix: 2, suggestion: 0, must_fix_ids: [{ id: "MF-1", severity: "major" }, { id: "MF-2", severity: "major" }], fixes_caution: [] };
            return { report_file: "/tmp/agg.md", must_fix: 1, suggestion: 0, must_fix_ids: [{ id: "MF-1", severity: "major" }], fixes_caution: [] };
          },
          fix: () => {
            fixRound++;
            if (fixRound === 1) {
              return { fixed_count: 1, fixes: [{ issue_id: "MF-1", description: "fix1", self_check: "grep: 1 hit; synced", affected_files: [] }], deferred: [] };
            }
            if (fixRound === 2) {
              return { fixed_count: 1, fixes: [{ issue_id: "MF-2", description: "fix2", self_check: "grep: 1 hit; synced", affected_files: [] }], deferred: [] };
            }
            if (fixRound === 3) {
              return {
                fixed_count: 2,
                fixes: [
                  { issue_id: "MF-1", description: "fix3", self_check: "grep: 1 hit; synced", affected_files: [] },
                  { issue_id: "MF-2", description: "fix4", self_check: "grep: 1 hit; synced", affected_files: [] },
                ],
                deferred: [],
              };
            }
            return { fixed_count: 1, fixes: [{ issue_id: "MF-1", description: "fix5", self_check: "grep: 1 hit; synced", affected_files: [] }], deferred: [] };
          },
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), maxRounds: 4, _runId: RUN_ID() },
          deps,
          FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        // 修复前此处是 converged（fixed 停留 + 收敛 streak 2 → 提前终止掩盖活跃 must-fix）；
        // 修复后 fixed 复发转 regressed → 收敛门槛拦截 → R4 needs-redesign
        expect(outcome.terminated).toBe("needs-redesign");
        expect(outcome.message).toContain("MF-1");
        expect(outcome.message).toContain("2 次修复仍未收敛");

        const { reviewCalls } = runner.stats();
        expect(reviewCalls.length).toBe(4); // R1/R2/R3/R4——修复前 R3 即 converged（3 次）
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "E2E-8：L2 换号改键后对账翻译用上一轮 idMap（MF-1 回归：prev 表格号 ≠ 本轮表格号）",
      async () => {
        // MF-1 场景：同一问题（同 title）跨轮换表格号——R2 报 MF-5（改键 MF-5→MF-1）、
        // R3 报 MF-9（改键 MF-9→MF-1）。R3 reviewer 的 reconciliation prev_id 抄自 R2
        // 报告（MF-5），必须经 R2 的 idMap 翻译。修复前 reconcile 误用本轮（R3）map
        // {MF-9→MF-1}：MF-5 miss → MF-1 fix-attempted 未 seen 被假转 fixed + 幽灵 MF-5
        // 新建 → R3 不终止 needs-redesign 继续 R4。修复后：MF-5 → MF-1 seen → 第 2 次
        // regressed → needs-redesign 终止于 R3。
        let aggRound = 0;
        let fixRound = 0;
        const runner = makeScenarioRunner({
          review: [
            // R1：MF-1 首次发现
            () => ({ report_file: "/tmp/r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            // R2：对账 prev_id = MF-1（抄自 R1 报告，无改键）。must_fix 1 避免全员 clean
            // 早退（clean 轮不聚合，改键剧本不可达）
            () => ({ report_file: "/tmp/r2.md", must_fix: 1, suggestion: 0, reconciliation: [{ prev_id: "MF-1", status: "not-fixed", evidence: "still wrong" }] }),
            // R3：对账 prev_id = MF-5（抄自 R2 报告——R2 聚合把同一问题换号为 MF-5）
            () => ({ report_file: "/tmp/r3.md", must_fix: 1, suggestion: 0, reconciliation: [{ prev_id: "MF-5", status: "not-fixed", evidence: "still wrong" }] }),
            // R4（仅修复前的错误路径会到达）
            () => ({ report_file: "/tmp/r4.md", must_fix: 0, suggestion: 0, reconciliation: [] }),
          ],
          aggregate: () => {
            aggRound++;
            if (aggRound === 1) return { report_file: "/tmp/agg.md", must_fix: 1, suggestion: 0, must_fix_ids: [{ id: "MF-1", severity: "major", title: "Null check missing in parser" }], fixes_caution: [] };
            // R2 聚合：同一问题（同 title）换表格号为 MF-5 → L2 改键 MF-5→MF-1
            if (aggRound === 2) return { report_file: "/tmp/agg.md", must_fix: 1, suggestion: 0, must_fix_ids: [{ id: "MF-5", severity: "major", title: "Null check missing in parser" }], fixes_caution: [] };
            // R3 聚合：再换号为 MF-9 → 本轮 map {MF-9→MF-1}（错误的翻译空间）
            return { report_file: "/tmp/agg.md", must_fix: 1, suggestion: 0, must_fix_ids: [{ id: "MF-9", severity: "major", title: "Null check missing in parser" }], fixes_caution: [] };
          },
          fix: () => {
            fixRound++;
            // R2 fix 申报表格号 MF-5（经 round2 fixIdMap 翻译到 MF-1）
            if (fixRound === 1) {
              return { fixed_count: 1, fixes: [{ issue_id: "MF-1", description: "fix1", self_check: "grep: 1 hit; synced", affected_files: [] }], deferred: [] };
            }
            return { fixed_count: 1, fixes: [{ issue_id: "MF-5", description: "fix2", self_check: "grep: 1 hit; synced", affected_files: [] }], deferred: [] };
          },
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), maxRounds: 4, stuckThreshold: 5, _runId: RUN_ID() },
          deps,
          FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        // 修复前：MF-1 在 R3 被假转 fixed（翻译 miss）→ 不终止 → R4 继续；
        // 修复后：MF-5 经 R2 map 翻译命中 MF-1 → 第 2 次 regressed → needs-redesign @ R3
        expect(outcome.terminated).toBe("needs-redesign");
        expect(outcome.message).toContain("MF-1");
        expect(outcome.message).toContain("2 次修复仍未收敛");
        const { reviewCalls } = runner.stats();
        expect(reviewCalls.length).toBe(3);

        // MF-3 连带：aggregatorSchema 对象分支必须含 title（生成/校验不丢身份锚点字段）
        const { schemas } = runner.stats();
        const aggSchema = schemas.find((s: Record<string, unknown> | undefined) => s && "must_fix_ids" in ((s as { properties?: Record<string, unknown> }).properties ?? {})) as {
          properties: { must_fix_ids: { items: { oneOf: Array<{ properties: Record<string, unknown> }> } } };
        } | undefined;
        expect(aggSchema).toBeDefined();
        const objBranch = aggSchema!.properties.must_fix_ids.items.oneOf.find((b) => "properties" in b);
        expect(objBranch!.properties.title).toBeDefined();
        expect(objBranch!.properties.title.type).toBe("string");
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "E2E-9：聚合器空壳重报（无 title/severity 的延续条目）不抹已追踪身份锚点——正常销账 clean 终止（need-design 8 空壳缺陷 e2e 锁定）",
      async () => {
        // wf-1792073055433 空壳缺陷现象链：聚合器延续条目无 title/severity → 旧无条件
        // 赋值把已追踪条目抹成空壳 → 跨轮身份锚点（title）断链 → 后续 clean 轮对账
        // 无法销账 → 连续 clean 轮误判 stuck。修复（inheritCarryoverFields：title 缺失
        // 侧才回填、severity 采信本轮显式标注）的 e2e 执法点：R2 空壳重报后字段保留 +
        // R3 正常销账终止 clean。
        let aggRound9 = 0;
        const runner = makeScenarioRunner({
          review: [
            // R1：首次发现
            () => ({ report_file: "/tmp/e2e9-r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            // R2：对账 not-fixed（同号重报，无改键）
            () => ({ report_file: "/tmp/e2e9-r2.md", must_fix: 1, suggestion: 0, reconciliation: [{ prev_id: "MF-1", status: "not-fixed", evidence: "still wrong" }] }),
            // R3：对账 fixed → 全员销账
            () => ({ report_file: "/tmp/e2e9-r3.md", must_fix: 0, suggestion: 0, reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read confirmed" }] }),
          ],
          aggregate: () => {
            aggRound9++;
            if (aggRound9 === 1) {
              // R1：条目带完整身份锚点（title + severity）
              return { report_file: "/tmp/e2e9-agg.md", must_fix: 1, suggestion: 0, must_fix_ids: [{ id: "MF-1", severity: "major", title: "Parser null check missing" }], fixes_caution: [] };
            }
            // R2：空壳重报——同 id 延续条目缺 title/severity（schema required 仅 id，合法）
            return { report_file: "/tmp/e2e9-agg.md", must_fix: 1, suggestion: 0, must_fix_ids: [{ id: "MF-1" }], fixes_caution: [] };
          },
          fix: () => ({
            fixed_count: 1,
            fixes: [{ issue_id: "MF-1", description: "mock fix", self_check: "grep: 1 hit; synced", affected_files: [] }],
            deferred: [],
          }),
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), maxRounds: 4, _runId: RUN_ID() },
          deps,
          FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        // 空壳重报不断身份链：R3 对账销账成功，clean 终止（修复前该链路误判 stuck）
        expect(outcome.terminated).toBe("clean");
        expect(outcome.totalFixed).toBe(2); // R1/R2 两轮 fix 各申报 1 次修复的累计计数
        const { reviewCalls } = runner.stats();
        expect(reviewCalls.length).toBe(3);
        // 终态问题清单：延续条目保留 R1 身份锚点（title 未被 R2 空壳抹掉；severity 仍为合法值）
        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          issues: Record<string, { title?: string; severity?: string; status?: string }>;
        };
        const issue = st.issues["MF-1"];
        expect(issue).toBeDefined();
        expect(issue.status).toBe("fixed");
        expect(issue.title).toBe("Parser null check missing");
        expect(issue.severity).toBe("major");
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "fail-fast：未知参数名（batchl 拼错）→ workflow 失败且 error 含未知参数提示（S-19）",
      async () => {
        const runner = makeScenarioRunner({
          review: [() => ({ report_file: "/tmp/r1.md", must_fix: 0, suggestion: 0, reconciliation: [] })],
          aggregate: () => ({ report_file: "/tmp/agg.md", must_fix: 0, suggestion: 0, must_fix_ids: [], fixes_caution: [] }),
          fix: () => ({ fixed_count: 0, fixes: [], deferred: [] }),
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), batchl: "fallow-scan", _runId: RUN_ID() },
          deps,
          FAUX_RUN_TIMEOUT_MS,
        );

        // 脚本顶层白名单校验 fail() 抛错 → worker type:"error" → 一次即 done,failed
        // 显式上报（[ADR-0122] 无脚本错误重试）
        expect(result.reason).toBe("failed");
        expect(result.error).toContain("未知参数: batchl");
        // 校验发生在任何 agent 调用之前（参数校验在脚本最顶部）
        expect(runner.stats().kinds).toEqual([]);
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    // 【targetType 非法枚举 / target 空串变体已并入 workflows-e2e.test.ts 的
    // actionRun 参数校验用例（同走 validateRunArgs chokepoint，throw + 指引文案）】
    // 【MF-1-1a/b（autoCommit 统一 commit，真 git 集成场景）移至文件末尾集成门控
    // describe（TAIJI_TEST_INTEGRATION）——真链核心场景保留，本地默认跳过】

    // ── MF-1-12：多分组并行派发编排（非退化 k=2 形态） ─────────────────────

    it(
      "MF-1-12: groups=2 并行派发——fix 调用 2 次（组后缀 description）、per-fixer 文档 ×2 落盘、合并计数 + ES3 全 id 覆盖",
      async () => {
        let fixN = 0;
        const runner = makeScenarioRunner({
          review: [
            // R1：2 must-fix（G1/G2 各一条）
            () => ({ report_file: "/tmp/mf112-r1.md", must_fix: 2, suggestion: 0, reconciliation: [] }),
            // R2：全 clean（两组修复经对账逐条处理完毕（关闭））
            () => ({
              report_file: "/tmp/mf112-r2.md", must_fix: 0, suggestion: 0,
              reconciliation: [
                { prev_id: "MF-1", status: "fixed", evidence: "read confirmed" },
                { prev_id: "MF-2", status: "fixed", evidence: "read confirmed" },
              ],
            }),
          ],
          aggregate: () => ({
            report_file: "/tmp/mf112-agg.md", must_fix: 2, suggestion: 0,
            must_fix_ids: [
              { id: "MF-1", severity: "major", adjudication: "evidence", files: ["src/a.ts"] },
              { id: "MF-2", severity: "major", adjudication: "evidence", files: ["src/b.ts"] },
            ],
            // 两组文件集不相交（相交会被 reconcileGroups 防御性合并回单组）
            groups: [
              { id: "G1", issueIds: ["MF-1"], files: ["src/a.ts"] },
              { id: "G2", issueIds: ["MF-2"], files: ["src/b.ts"] },
            ],
            fixes_caution: [],
          }),
          fix: () => {
            fixN++;
            // 按调用序分流（parallel 起跑顺序不定，但两组结果集对称——合并断言不受影响）
            return fixN === 1
              ? {
                fixed_count: 1,
                fixes: [{ issue_id: "MF-1", description: "fix g1", self_check: "grep: 1 hit", affected_files: ["src/a.ts"] }],
                deferred: [],
              }
              : {
                fixed_count: 1,
                fixes: [{ issue_id: "MF-2", description: "fix g2", self_check: "grep: 1 hit", affected_files: ["src/b.ts"] }],
                deferred: [],
              };
          },
        });
        const deps = makeFauxDeps(runner);
        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID() },
          deps, undefined, FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        // ③ ES3 校验输入含全部 id：must-fix 全进合并 fixes[]（漏修 → fix-failure，到不了 clean）
        expect(outcome.terminated).toBe("clean");
        expect(outcome.totalFixed).toBe(2);

        // ① fix agent 被调用 2 次（两组各一）
        const { kinds, prompts } = runner.stats();
        const fixIdxs = kinds.map((k, i) => (k === "fix" ? i : -1)).filter((i) => i >= 0);
        expect(fixIdxs.length).toBe(2);
        const fixPrompts = fixIdxs.map((i) => prompts[i]!);
        // fix prompt header 带组标识（group G1/2 · group G2/2），两组各占其一
        const groupTags = fixPrompts.map((p) => (p.includes("group G1/2") ? "G1" : p.includes("group G2/2") ? "G2" : "?"));
        expect(groupTags.sort()).toEqual(["G1", "G2"]);

        // ② 两份 aggregate-4-fixer-{1,2}.md 落盘且各含本组 issue 行（不含他组）
        const docOf = (fp: string): string => {
          const m = fp.match(/(\S*aggregate-4-fixer-\d+\.md)/);
          if (!m) throw new Error("fix prompt missing per-fixer doc path:\n" + fp.slice(0, 300));
          return m[1]!;
        };
        const docs = fixPrompts.map(docOf);
        expect(docs).toHaveLength(2);
        expect(new Set(docs).size).toBe(2); // 两份不同文档（G1/G2 各一份）
        const docTexts = docs.map((d) => readFileSync(d, "utf-8"));
        expect(docTexts.some((t) => t.includes("MF-1") && !t.includes("MF-2"))).toBe(true);
        expect(docTexts.some((t) => t.includes("MF-2") && !t.includes("MF-1"))).toBe(true);

        // ③ 合并 fixResult：fixed_count = 两组之和、fixes 覆盖全部 id
        // ① 组后缀 description（role=fixer 的 calls name）：fix-G1 / fix-G2
        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          fixResults: Array<{ fixed_count: number; fixes: Array<{ issue_id: string }> }>;
          calls: Array<{ role: string; name: string }>;
        };
        expect(st.fixResults).toHaveLength(1);
        expect(st.fixResults[0]!.fixed_count).toBe(2);
        expect(st.fixResults[0]!.fixes.map((f) => f.issue_id).sort()).toEqual(["MF-1", "MF-2"]);
        const fixerNames = st.calls.filter((c) => c.role === "fixer").map((c) => c.name).sort();
        expect(fixerNames).toEqual(["fix-G1", "fix-G2"]);
      },
      FAUX_RUN_TIMEOUT_MS,
    );
  });

    it(
      "E2E-SUGG-1：21 条 suggestion 台账 + fixer 遗漏 11 条 → ES3 suggestion-not-accounted 终止（不得静默 clean）",
      async () => {
        const mfIds = Array.from({ length: 6 }, (_, i) => "MF-" + (i + 1));
        const sugIds = Array.from({ length: 21 }, (_, i) => "S-" + (i + 1));
        const fixedSuggestions = sugIds.slice(0, 8);
        const deferredSuggestions = sugIds.slice(8, 10);
        const omittedSuggestions = sugIds.slice(10);

        const runner = makeScenarioRunner({
          // R1：6 must-fix + 21 suggestion（线上事故形态）。若 workflow 错误地继续跑
          // 第二轮，同一剧本重复返回（断言会先因 fix-failure 终止失败）。
          review: [
            () => ({ report_file: "/tmp/r1-sugg.md", must_fix: 6, suggestion: 21, reconciliation: [] }),
          ],
          aggregate: () => ({
            report_file: "/tmp/agg-sugg.md", must_fix: 6, suggestion: 21,
            must_fix_ids: mfIds.map((id) => ({ id, severity: "major", title: id + " must-fix", files: ["src/mf.ts"], guidance: "fix it" })),
            suggestion_ids: sugIds.map((id) => ({ id, severity: "minor", title: id + " suggestion", files: ["src/" + id.toLowerCase() + ".ts"], guidance: "tidy it" })),
            // groups 只覆盖 must-fix：21 条 suggestion 靠 reconcileGroups 漏分兜底认领
            groups: [{ id: "G1", issueIds: mfIds }],
            fixes_caution: [],
          }),
          // 组序：G1 = 6 must-fix；G2..G22 = S-1..S-21（backfill 按 activeIds 插入序）。
          // 8 条修 + 2 条 defer（minor）+ 11 条完全不报（遗漏）→ ES3 必须拦截。
          fix: (prompt: string) => {
            const gm = prompt.match(/group G(\d+)\//);
            const groupNo = gm ? Number(gm[1]) : 0;
            if (groupNo === 1) {
              return {
                fixed_count: mfIds.length,
                fixes: mfIds.map((id) => ({
                  issue_id: id, description: "fix", self_check: "grep: 1 hit", affected_files: ["src/mf.ts"],
                })),
                deferred: [],
              };
            }
            const sugIdx = groupNo - 1; // G2 -> S-1
            const sugId = "S-" + sugIdx;
            if (sugIdx <= fixedSuggestions.length) {
              return {
                fixed_count: 1,
                fixes: [{ issue_id: sugId, description: "fix suggestion", self_check: "grep: 1 hit", affected_files: ["src/" + sugId.toLowerCase() + ".ts"] }],
                deferred: [],
              };
            }
            if (sugIdx <= fixedSuggestions.length + deferredSuggestions.length) {
              return {
                fixed_count: 0, fixes: [],
                deferred: [{ issue_id: sugId, severity: "minor", reason: "needs a new standalone fixture across modules, high cost" }],
              };
            }
            // 遗漏：fixer 既不修也不 defer/dispute——旧实现会让这些 suggestion 静默消失
            return { fixed_count: 0, fixes: [], deferred: [], disputed: [] };
          },
        });
        const deps = makeDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID() },
          deps,
          RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        // 核心断言：ES3 拦截，终止态不是 clean
        expect(outcome.terminated).toBe("fix-failure");
        expect(outcome.message).toContain("[UNRESOLVED]");
        expect(outcome.message).toContain("suggestion 未在 fixes[]/deferred[]/disputed[] 中处理（漏修）");
        for (const id of omittedSuggestions) {
          expect(outcome.message).toContain("s-" + id.slice(2));
        }

        // suggestion 全部进台账（open）；11 条遗漏条目不得消失
        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          issues: Record<string, { severity: string; status: string }>;
        };
        for (const id of sugIds) {
          expect(st.issues[id]).toBeDefined();
          expect(st.issues[id]!.severity).toBe("minor");
          expect(st.issues[id]!.status).toBe("open"); // fix 状态写入发生在 ES3 之后
        }
        for (const id of omittedSuggestions) expect(st.issues[id]!.status).toBe("open");

        // suggestion 有 owner：aggregator groups 只覆盖 must-fix，21 条 suggestion 被兜底
        // 独立组认领并各自派发 fixer（22 组 = 1 must-fix 组 + 21 suggestion 组）
        const { kinds } = runner.stats();
        expect(kinds.filter((k) => k === "fix").length).toBe(22);
        // fixer 任务文档渲染 suggestion（含 severity），不再只存在于 aggregated.md
        const doc2 = readFileSync(join(outcome.runDir!, "batch-1", "round-1", "aggregate-4-fixer-2.md"), "utf-8");
        expect(doc2).toContain("- S-1 [minor] S-1 suggestion");
      },
      RUN_TIMEOUT_MS,
    );

    it(
      "E2E-SUGG-2：R2 reviewer 报 suggestion 0 但台账 suggestion 仍 open → 继续对账到 stuck，不得 clean/converged",
      async () => {
        const runner = makeScenarioRunner({
          review: [
            () => ({ report_file: "/tmp/r1-ledger.md", must_fix: 1, suggestion: 1, reconciliation: [] }),
            // R2+：reviewer 数字报 0（历史事故的假 clean 信号），对账里明确 S-1 not-fixed。
            // 台账守门必须让 workflow 继续，而不是因数字 0 收工。
            () => ({
              report_file: "/tmp/r2-ledger.md", must_fix: 0, suggestion: 0,
              reconciliation: [
                { prev_id: "MF-1", status: "fixed", evidence: "read src/mf.ts, fix present" },
                { prev_id: "S-1", status: "not-fixed", evidence: "read src/s-1.ts, still untidy" },
              ],
            }),
          ],
          aggregate: () => ({
            report_file: "/tmp/agg-ledger.md", must_fix: 1, suggestion: 1,
            must_fix_ids: [{ id: "MF-1", severity: "major", title: "must fix", files: ["src/mf.ts"] }],
            suggestion_ids: [{ id: "S-1", severity: "minor", title: "tidy", files: ["src/s-1.ts"] }],
            groups: [{ id: "G1", issueIds: ["MF-1", "S-1"] }],
            fixes_caution: [],
          }),
          fix: () => ({
            fixed_count: 2,
            fixes: [
              { issue_id: "MF-1", description: "fix", self_check: "grep: 1 hit", affected_files: ["src/mf.ts"] },
              { issue_id: "S-1", description: "fix suggestion", self_check: "grep: 1 hit", affected_files: ["src/s-1.ts"] },
            ],
            deferred: [],
          }),
        });
        const deps = makeDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          {
            targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID(),
            maxRounds: 4, stuckThreshold: 3,
          },
          deps,
          RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        // 不是 clean/converged：台账 residue 让循环继续，最终由 stuck 诚实终止
        expect(outcome.terminated).toBe("stuck");
        expect(outcome.message).toContain("S-1");
        expect(outcome.message).not.toContain("All batches clean");

        // R3 prompt 的台账注入段含 suggestion（R2 时 S-1 是 fix-attempted 不在 open 清单，
        // R2 对账 not-fixed 后转 regressed → R3 注入 OPEN ISSUES；reviewer 有对账对象）
        const { kinds, prompts } = runner.stats();
        const reviewPrompts = prompts.filter((_, i) => kinds[i] === "review");
        expect(reviewPrompts.length).toBeGreaterThanOrEqual(3);
        const ledgerPrompt = reviewPrompts.find((p) => p.includes("OPEN ISSUES FROM WORKFLOW LEDGER"));
        expect(ledgerPrompt).toBeDefined();
        expect(ledgerPrompt).toContain("S-1 [minor]");

        // 台账事实：S-1 仍是 minor 且未 fixed（regressed：修过但 reviewer 确认未修好）
        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          issues: Record<string, { severity: string; status: string }>;
        };
        expect(st.issues["S-1"]).toBeDefined();
        expect(st.issues["S-1"]!.severity).toBe("minor");
        expect(st.issues["S-1"]!.status).toBe("regressed");
      },
      RUN_TIMEOUT_MS,
    );

    it(
      "E2E-SUGG-3：aggregator 报 suggestion:3 但缺 suggestion_ids → 重试一次后 aggregator-failure（不得 clean/converged）",
      async () => {
        const runner = makeScenarioRunner({
          review: [
            () => ({ report_file: "/tmp/r1-no-ledger.md", must_fix: 1, suggestion: 3, reconciliation: [] }),
          ],
          // 声称 3 条 suggestion 但完全没有条目级台账（正是线上事故形态）。重试仍返回同一
          // 缺陷 → 必须 aggregator-failure，不得带着「只有数字」的聚合结果进入 fix/clean。
          aggregate: () => ({
            report_file: "/tmp/agg-no-ledger.md", must_fix: 1, suggestion: 3,
            must_fix_ids: [{ id: "MF-1", severity: "major", title: "must fix", files: ["src/mf.ts"] }],
            fixes_caution: [],
          }),
          fix: () => ({
            fixed_count: 1,
            fixes: [{ issue_id: "MF-1", description: "fix", self_check: "grep: 1 hit", affected_files: ["src/mf.ts"] }],
            deferred: [],
          }),
        });
        const deps = makeDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID() },
          deps,
          RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("aggregator-failure");
        expect(outcome.message).toContain("aggregator suggestion 台账缺陷（reported=3, ids=0）");
        expect(outcome.message).toContain("恢复动作");
        expect(outcome.message).toContain("suggestion_ids");

        // 重试一次（聚合调用 2 次），且从未派发 fixer
        const { kinds, prompts } = runner.stats();
        expect(kinds.filter((k) => k === "aggregate").length).toBe(2);
        expect(kinds).not.toContain("fix");
        const aggPrompts = prompts.filter((_, i) => kinds[i] === "aggregate");
        expect(aggPrompts[1]).toContain("[RETRY]");
        expect(aggPrompts[1]).toContain("suggestion_ids");
      },
      RUN_TIMEOUT_MS,
    );

    it(
      "E2E-SUGG-4：aggregator 报 suggestion:3 但 suggestion_ids 只有 1 条 → aggregator-failure",
      async () => {
        const runner = makeScenarioRunner({
          review: [
            () => ({ report_file: "/tmp/r1-short-ledger.md", must_fix: 1, suggestion: 3, reconciliation: [] }),
          ],
          aggregate: () => ({
            report_file: "/tmp/agg-short-ledger.md", must_fix: 1, suggestion: 3,
            must_fix_ids: [{ id: "MF-1", severity: "major", title: "must fix", files: ["src/mf.ts"] }],
            suggestion_ids: [{ id: "S-1", severity: "minor", title: "only one", files: ["src/s-1.ts"] }],
            fixes_caution: [],
          }),
          fix: () => ({
            fixed_count: 1,
            fixes: [{ issue_id: "MF-1", description: "fix", self_check: "grep: 1 hit", affected_files: ["src/mf.ts"] }],
            deferred: [],
          }),
        });
        const deps = makeDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID() },
          deps,
          RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("aggregator-failure");
        expect(outcome.message).toContain("reported=3, ids=1");
        expect(outcome.message).toContain("恢复动作");

        const { kinds } = runner.stats();
        expect(kinds.filter((k) => k === "aggregate").length).toBe(2);
        expect(kinds).not.toContain("fix");
      },
      RUN_TIMEOUT_MS,
    );

  describe("startup fail-fast (ADR-0003 D6)", () => {
    const emptyScenario = {
      review: [() => ({ issues: [], must_fix: [], stuck: false })],
      aggregate: () => ({ issues: [], must_fix: [], stuck: false }),
      fix: () => ({ fixed_count: 0, fixes: [], deferred: [] }),
    };

    // TC1/TC2 表驱动合并：agent 路径 fail-fast 的两个入列分支（batchN 的 agents 路径 /
    // fixAgent 路径）各配不存在路径变体；makeArgs 惰性求值（fixtureDir 在 beforeEach 创建）。
    it.each([
      {
        label: "batchN(agents) 不存在路径",
        makeArgs: (): Record<string, unknown> => ({
          targetType: "file", target: "README.md", agents: "/nonexistent/missing.md",
        }),
        missingPath: "/nonexistent/missing.md",
      },
      {
        label: "fixAgent 不存在路径（agents 合法入列）",
        makeArgs: (): Record<string, unknown> => ({
          targetType: "file", target: "README.md", agents: agentMd("reviewer"), fixAgent: "/nonexistent/fix.md",
        }),
        missingPath: "/nonexistent/fix.md",
      },
    ])("TC1/TC2: $label → 启动期 fail-fast，未调 agent", async ({ makeArgs, missingPath }) => {
      const runner = makeScenarioRunner(emptyScenario);
      const deps = makeFauxDeps(runner);
      const result = await runWorkflowToSettled(
        wf("review-fix-loop"),
        { ...makeArgs(), _runId: RUN_ID() },
        deps, undefined, FAUX_RUN_TIMEOUT_MS,
      );
      expect(result.reason).not.toBe("completed");
      expect(String(result.error ?? "")).toContain("Agent file not found");
      expect(String(result.error ?? "")).toContain(missingPath);
      // fail-fast 在 round 前：agent mock 未被调用
      expect(runner.stats().kinds.length).toBe(0);
    }, FAUX_RUN_TIMEOUT_MS);

    // ── A6: rfl 仪表 e2e（tier-1 T3+T4：存储迁移 + calls[] 采集） ──

    it(
      "A6: state.json 落 <HOME>/.agents/skill-data/review-fix-loop/rfl/<slug>/<runId>/ 且 calls[] 十字段全集 + phaseTimings 采集（默认剧本）",
      async () => {
        // 剧本：R1 1 must-fix → fix → R2 clean（two-round clean 终止）
        const runner = makeScenarioRunner({
          review: [
            () => ({ report_file: "/tmp/a6-r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            () => ({
              report_file: "/tmp/a6-r2.md", must_fix: 0, suggestion: 0,
              reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read confirmed" }],
            }),
          ],
          aggregate: () => ({
            report_file: "/tmp/a6-agg.md", must_fix: 1, suggestion: 0,
            must_fix_ids: [{ id: "MF-1", severity: "major" }], fixes_caution: [],
          }),
          fix: () => ({
            fixed_count: 1,
            fixes: [{ issue_id: "MF-1", description: "mock fix", self_check: "grep: 1 hit", affected_files: ["src/a.ts"] }],
            deferred: [],
          }),
        });
        const deps = makeFauxDeps(runner);
        const userRunId = RUN_ID();
        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: userRunId },
          deps, undefined, FAUX_RUN_TIMEOUT_MS,
        );
        expect(result.reason).toBe("completed");
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("clean");

        // T3 存储迁移：runDir 位于隔离 skill-data 根（SKILL_DATA_DIR 直指
        // rflHomeDir 树）下 .agents/skill-data/review-fix-loop/rfl/<slug>/<runId>
        expect(typeof outcome.runDir).toBe("string");
        expect(outcome.runDir).toContain(join(rflHomeDir, ".agents", "skill-data", "review-fix-loop", "rfl"));
        // 引擎注入的 _runId 覆盖用户预传值（A3 语义）——state 目录名 = 引擎 runId
        expect(outcome.runDir).not.toContain(userRunId);
        expect(result.runId).toBeTruthy();
        expect(outcome.runDir!.endsWith(result.runId)).toBe(true);

        const stateFile = join(outcome.runDir!, "state.json");
        expect(existsSync(stateFile)).toBe(true);
        const st = JSON.parse(readFileSync(stateFile, "utf8")) as {
          meta: { terminated: string };
          calls: Array<Record<string, unknown>>;
          batches: Array<{ rounds: Array<{ round: number; phaseTimings: Record<string, unknown> }> }>;
        };

        // terminated 快照（saveState 落盘）
        expect(st.meta.terminated).toBe("clean");

        // calls[]：R1 review + R1 aggregate + R1 fix + R2 review = 4 条，十字段全集
        expect(st.calls.length).toBe(4);
        const roles = st.calls.map((c) => c.role as string);
        expect(roles.filter((r) => r === "reviewer").length).toBe(2);
        expect(roles.filter((r) => r === "aggregator").length).toBe(1);
        expect(roles.filter((r) => r === "fixer").length).toBe(1);
        for (const c of st.calls) {
          expect(typeof c.batch).toBe("number");
          expect(typeof c.round).toBe("number");
          expect(typeof c.name).toBe("string");
          expect(c.name.length).toBeGreaterThan(0);
          expect(typeof c.model).toBe("string");
          expect(typeof c.durationMs).toBe("number");
          expect(c.usage).toMatchObject({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 });
          // A12 语义精确化：promptMode = review prompt 模式（reviewer full/scoped）；
          // 非 reviewer 角色（aggregator/fixer）该字段无意义，显式落 null
          if (c.role === "reviewer") {
            expect(c.promptMode).toBe("full");
          } else {
            expect(c.promptMode).toBeNull();
          }
          expect(typeof c.promptBytes).toBe("number");
          expect(c.promptBytes).toBeGreaterThan(0);
          expect(c.sessionId).toMatch(/^sess-e2e-\d+$/);
        }
        // sessionId 与 mock runner 调用序一一对应（0..3 各出现一次）
        const sessionIds = st.calls.map((c) => c.sessionId as string).sort();
        expect(sessionIds).toEqual(["sess-e2e-0", "sess-e2e-1", "sess-e2e-2", "sess-e2e-3"]);

        // phaseTimings：R1 三键齐全（number 对），R2 clean 轮仅 review、aggregate/fix null
        const rounds = st.batches[0].rounds;
        expect(rounds.length).toBe(2);
        const [r1, r2] = rounds;
        const pair = [expect.any(Number), expect.any(Number)];
        expect(r1.phaseTimings.review).toEqual(pair);
        expect(r1.phaseTimings.aggregate).toEqual(pair);
        expect(r1.phaseTimings.fix).toEqual(pair);
        expect(r2.phaseTimings.review).toEqual(pair);
        expect(r2.phaseTimings.aggregate).toBeNull();
        expect(r2.phaseTimings.fix).toBeNull();
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "A6: recheckAfterFix=true 剧本 → calls[] 出现 promptMode=\"scoped\"（scoped 分支采集）",
      async () => {
        // 剧本同 E2E-5：R1 reviewer dirty + doc-reviewer clean → fix → R2 全批重派，
        // doc-reviewer 走 scoped 限定分支。
        const runner = makeScenarioRunner({
          review: [
            (prompt) => prompt.includes("doc-reviewer.md")
              ? { report_content: "# doc-reviewer report", report_file: "", must_fix: 0, suggestion: 0, reconciliation: [] }
              : { report_file: "/tmp/a6s-r1a.md", must_fix: 2, suggestion: 0, reconciliation: [] },
            (prompt) => prompt.includes("doc-reviewer.md")
              ? { report_content: "# doc-reviewer report", report_file: "", must_fix: 0, suggestion: 0, reconciliation: [] }
              : { report_file: "/tmp/a6s-r1b.md", must_fix: 2, suggestion: 0, reconciliation: [] },
            () => ({
              report_file: "/tmp/a6s-r2a.md", must_fix: 0, suggestion: 0,
              reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read" }, { prev_id: "MF-2", status: "fixed", evidence: "read" }],
            }),
            () => ({ report_file: "/tmp/a6s-r2b.md", must_fix: 0, suggestion: 0, reconciliation: [] }),
          ],
          aggregate: () => ({
            report_file: "/tmp/a6s-agg.md", must_fix: 2, suggestion: 0,
            must_fix_ids: [{ id: "MF-1", severity: "major" }, { id: "MF-2", severity: "major" }], fixes_caution: [],
          }),
          fix: () => ({
            fixed_count: 2,
            fixes: [
              { issue_id: "MF-1", description: "fix1", self_check: "grep: 1 hit", affected_files: ["src/x.ts"] },
              { issue_id: "MF-2", description: "fix2", self_check: "grep: 1 hit", affected_files: [] },
            ],
            deferred: [],
          }),
        });
        const deps = makeFauxDeps(runner);
        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer") + "," + agentMd("doc-reviewer"), recheckAfterFix: true, _runId: RUN_ID() },
          deps, undefined, FAUX_RUN_TIMEOUT_MS,
        );
        expect(result.reason).toBe("completed");
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("clean");

        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          calls: Array<Record<string, unknown>>;
        };
        // 4 review（R1 ×2 + R2 ×2）+ 1 aggregate + 1 fix
        expect(st.calls.length).toBe(6);
        const reviewCalls2 = st.calls.filter((c) => c.role === "reviewer");
        const modes = reviewCalls2.map((c) => c.promptMode as string).sort();
        // R1 两调用 full；R2 全批重派：reviewer 走 R2+ full、doc-reviewer（上轮 clean）走 scoped
        expect(modes).toEqual(["full", "full", "full", "scoped"]);
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    // ── B6: rfl 数据链 e2e（tier-1 M1：origin/dormant/复活/消费侧过滤/schema） ──

    it(
      "B6: issues 带 origin/guidance/evidence + dormant 落盘/复活 + 消费侧过滤 + aggregatorSchema 扩展",
      async () => {
        // 剧本（三轮到 clean）：R1 聚合 2 条目（MF-1 活跃带扩展字段 + MF-D1 降级），
        // fix 只修 MF-1（降级条目被 filterActiveIds 过滤出修复队列）；R2 聚合 3 条目
        //（N-1 files 与 fix affected_files 相交 → regression；N-2 不相交 → new；
        // MF-D1 复活重新上报）fix 修 3 条；R3 全 clean 终止。
        // aggregate/fix 按调用序分流（闭包计数，不改 runner 接口）。
        let aggN = 0;
        let fixN = 0;
        const runner = makeScenarioRunner({
          review: [
            // R1：1 must-fix（触发聚合）
            () => ({ report_file: "/tmp/b6-r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            // R2：3 must-fix（N-1/N-2/MF-D1 复活——聚合结构化源），对账 MF-1 fixed
            () => ({
              report_file: "/tmp/b6-r2.md", must_fix: 3, suggestion: 0,
              reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read confirmed" }],
            }),
            // R3：全 clean（对账 3 条 fixed）
            () => ({
              report_file: "/tmp/b6-r3.md", must_fix: 0, suggestion: 0,
              reconciliation: [
                { prev_id: "N-1", status: "fixed", evidence: "read" },
                { prev_id: "N-2", status: "fixed", evidence: "read" },
                { prev_id: "MF-D1", status: "fixed", evidence: "read" },
              ],
            }),
          ],
          aggregate: () => {
            aggN++;
            if (aggN === 1) {
              return {
                report_file: "/tmp/b6-agg1.md", must_fix: 1, suggestion: 0,
                must_fix_ids: [
                  { id: "MF-1", severity: "major", adjudication: "evidence",
                    files: ["src/feature.ts"], evidence: "line 42 off-by-one", guidance: "fix boundary in parser" },
                  { id: "MF-D1", severity: "major", adjudication: "downgraded", note: "claim contradicts known facts" },
                ],
                fixes_caution: [],
              };
            }
            return {
              report_file: "/tmp/b6-agg2.md", must_fix: 3, suggestion: 0,
              must_fix_ids: [
                { id: "N-1", severity: "major", adjudication: "evidence",
                  files: ["src/touched.ts"], evidence: "regression found", guidance: "restore guard" },
                { id: "N-2", severity: "major", adjudication: "evidence",
                  files: ["docs/guide.md"], evidence: "stale doc", guidance: "update doc" },
                { id: "MF-D1", severity: "major", adjudication: "evidence",
                  files: ["src/touched.ts"], evidence: "revived with concrete repro" },
              ],
              fixes_caution: [],
            };
          },
          fix: () => {
            fixN++;
            if (fixN === 1) {
              return {
                fixed_count: 1,
                fixes: [{ issue_id: "MF-1", description: "fix1", self_check: "grep: 1 hit", affected_files: ["src/touched.ts"] }],
                deferred: [],
              };
            }
            return {
              fixed_count: 3,
              fixes: [
                { issue_id: "N-1", description: "fix n1", self_check: "grep: 1 hit", affected_files: ["src/touched.ts"] },
                { issue_id: "N-2", description: "fix n2", self_check: "grep: 1 hit", affected_files: ["docs/guide.md"] },
                { issue_id: "MF-D1", description: "fix revived", self_check: "grep: 1 hit", affected_files: [] },
              ],
              deferred: [],
            };
          },
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID() },
          deps, undefined, FAUX_RUN_TIMEOUT_MS,
        );
        expect(result.reason).toBe("completed");
        const outcome = assertScriptOutcome(result.scriptResult);
        // 到达 clean = ES3 未拦截 = R1 fix 只修 MF-1 而聚合 must_fix=1（非降级计数）口径一致；
        // 若降级条目未过滤，mustFixIds 含 MF-D1、fix 剧本不修它 → fix-failure 终止（R3 不可达）。
        expect(outcome.terminated).toBe("clean");

        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          issues: Record<string, { origin?: string; guidance?: string; evidence?: string; status: string }>;
          dormant: Array<{ id: string; reason: string; detail: string; round: number }>;
        };

        // ① 消费侧过滤（间接+直接双证）：run 到达 clean = R1 fix 只修 MF-1 而
        // mustFixIds=filterActiveIds=[MF-1]（若降级条目未过滤，ES3 判 MF-D1 漏修 →
        // fix-failure，R3 不可达）；直接证 = R2 prompt 注入 dormant 段（见③）。
        // ⑥（旧格式回归由现有 e2e 用例守护——本用例全部新格式）
        expect(st.issues["MF-1"]).toMatchObject({
          guidance: "fix boundary in parser",
          evidence: "line 42 off-by-one",
        });
        expect(st.issues["MF-1"].origin).toBeUndefined(); // R1 条目无 origin（设计 6.1）

        // ② R2 新发现 origin：N-1 regression（files 与 fix 剧本 affected_files 相交——
        // mock fixer 不写文件，regression 经 fixImpactFiles 触发）；N-2 new
        expect(st.issues["N-1"]).toMatchObject({ origin: "regression", guidance: "restore guard" });
        expect(st.issues["N-2"]).toMatchObject({ origin: "new", evidence: "stale doc" });

        // ④ 复活闭环（migrate-out 语义，ADR-0139）：MF-D1 以活跃身份重报 → 在复活点
        // 从 dormant 迁出（列表恒 pending 单形态，无 revived 形态标志），回修复队列。
        // 落盘字段形态（reason=adjudication-* / detail=note 优先）由 subagent-core B3
        // 单测覆盖；本 e2e 经 ③ 的 R2 prompt 注入段间接验证。
        expect(st.dormant.find((d) => d.id === "MF-D1")).toBeUndefined();
        expect(st.issues["MF-D1"]).toBeDefined(); // 复活回修复队列

        // ③ R2 review prompt 含 dormant 清单（MF-D1 尚未复活）；R3 prompt 不再注入
        //（已迁出 → dormant 空 → 无该段）
        const { prompts, kinds, schemas } = runner.stats();
        const reviewPrompts = prompts.filter((_, i) => kinds[i] === "review");
        expect(reviewPrompts[1]).toContain("DORMANT ISSUES");
        expect(reviewPrompts[1]).toContain("MF-D1");
        expect(reviewPrompts[1]).toContain("adjudication-downgraded");
        expect(reviewPrompts[2]).not.toContain("DORMANT ISSUES");

        // ⑤ aggregatorSchema 扩展：条目 oneOf object 分支 properties 含五扩展字段
        const aggSchemaIdx = kinds.findIndex((k) => k === "aggregate");
        const aggSchema = schemas[aggSchemaIdx] as {
          properties?: { must_fix_ids?: { items?: { oneOf?: Array<{ properties?: Record<string, unknown> }> } }; scores?: unknown };
        };
        const objBranch = aggSchema.properties?.must_fix_ids?.items?.oneOf?.find(
          (b) => b.properties && "files" in b.properties,
        );
        expect(objBranch).toBeDefined();
        for (const field of ["files", "evidence", "guidance", "adjudication", "note"]) {
          expect(objBranch!.properties).toHaveProperty(field);
        }
        expect(aggSchema.properties).toHaveProperty("scores");
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    // ── C5: rfl 打分 + clean 轮回填 + aggregatorModel（tier-1 M2） ──

    it(
      "C5: scores 落盘 + regression 确定性回填 + clean 轮对账回填 + aggregatorModel 降档",
      async () => {
        // 剧本（三轮到 clean）：R1 聚合带 reviewer scores；R2 聚合带 R2 reviewer 分 +
        // R1 fix LLM 三维度分 + 1 条新 issue；R2 reconciliation 全 fixed（R1 fix
        // regression 回填 = 10）；R3 全 clean → 确定性对账（N-1 fix-attempted → fixed）
        // + R2 fix 的 regression 回填（clean 轮 entry，LLM 维度 null）。
        let aggN = 0;
        const runner = makeScenarioRunner({
          review: [
            () => ({ report_file: "/tmp/c5-r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            () => ({
              report_file: "/tmp/c5-r2.md", must_fix: 1, suggestion: 0,
              reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read confirmed" }],
            }),
            () => ({
              report_file: "/tmp/c5-r3.md", must_fix: 0, suggestion: 0,
              reconciliation: [{ prev_id: "N-1", status: "fixed", evidence: "read confirmed" }],
            }),
          ],
          aggregate: () => {
            aggN++;
            if (aggN === 1) {
              return {
                report_file: "/tmp/c5-agg1.md", must_fix: 1, suggestion: 0,
                must_fix_ids: [{ id: "MF-1", severity: "major", adjudication: "evidence", files: ["src/a.ts"], evidence: "off-by-one", guidance: "fix boundary" }],
                fixes_caution: [],
                scores: [{
                  round: 1, targetKind: "reviewer", targetName: "reviewer",
                  dimensions: { evidence: 9, severity: 7, actionability: 8, reconciliation: 9 },
                  total: 8.2,
                }],
              };
            }
            return {
              report_file: "/tmp/c5-agg2.md", must_fix: 1, suggestion: 0,
              must_fix_ids: [{ id: "N-1", severity: "major", adjudication: "evidence", files: ["src/b.ts"], evidence: "new issue", guidance: "patch it" }],
              fixes_caution: [],
              scores: [
                { round: 2, targetKind: "reviewer", targetName: "reviewer",
                  dimensions: { evidence: 8, severity: 8, actionability: 9, reconciliation: 10 }, total: 8.6 },
                { round: 1, targetKind: "fix", targetName: "fix",
                  dimensions: { coverage: 8, selfCheck: 9, minimality: 7 }, total: 8 },
              ],
            };
          },
          fix: () => ({
            // R1 修 MF-1、R2 修 N-1（按调用序内容差异不影响断言——issue_id 由 reconcile 驱动）
            fixed_count: 1,
            fixes: [{ issue_id: aggN === 1 ? "MF-1" : "N-1", description: "fix", self_check: "grep: 1 hit", affected_files: ["src/c.ts"] }],
            deferred: [],
          }),
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"),
            aggregatorModel: "mock-model-x", _runId: RUN_ID() },
          deps, undefined, FAUX_RUN_TIMEOUT_MS,
        );
        expect(result.reason).toBe("completed");
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("clean");

        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          issues: Record<string, { status: string; history: Array<{ round: number; status: string }> }>;
          scores: Array<{ round: number; targetKind: string; targetName: string; dimensions: Record<string, number | null>; total: number | null; note?: string }>;
        };

        // ① R1 reviewer entry（4 维度 + total）与 R1 fix entry（LLM 三维度 + regression 由
        // R2 reconcile 确定性回填 = 10：R2 reconciliation 全 fixed，无 regressed）
        const r1Reviewer = st.scores.find((s) => s.targetKind === "reviewer" && s.round === 1);
        expect(r1Reviewer).toMatchObject({ targetName: "reviewer", total: 8.2 });
        expect(r1Reviewer!.dimensions).toEqual({ evidence: 9, severity: 7, actionability: 8, reconciliation: 9 });

        const r1Fix = st.scores.find((s) => s.targetKind === "fix" && s.round === 1);
        expect(r1Fix).toBeDefined();
        expect(r1Fix!.dimensions).toEqual({ coverage: 8, selfCheck: 9, minimality: 7, regression: 10 });
        expect(r1Fix!.total).toBe(8); // LLM entry 的 total 保持，regression 只补维度

        // ②③ clean 轮黑洞修复：R2 fix 的 N-1 从 fix-attempted → fixed（history 有 R3
        // fixed 记录）；R2 fix 的确定性 entry（round=2，LLM 三维度 null + regression=10 +
        // total null + note 标注）
        expect(st.issues["N-1"].status).toBe("fixed");
        expect(st.issues["N-1"].history).toContainEqual({ round: 3, status: "fixed" });
        const r2Fix = st.scores.find((s) => s.targetKind === "fix" && s.round === 2);
        expect(r2Fix).toBeDefined();
        expect(r2Fix!.dimensions).toEqual({ coverage: null, selfCheck: null, minimality: null, regression: 10 });
        expect(r2Fix!.total).toBeNull();
        expect(r2Fix!.note).toContain("clean-round deterministic backfill");

        // ④ aggregatorModel 降档：aggregate 调用 model=mock-model-x；review/fix 不受影响
        const { kinds, models } = runner.stats();
        const aggModels = kinds.map((k, i) => (k === "aggregate" ? models[i] : null)).filter((m) => m !== null);
        expect(aggModels).toEqual(["mock-model-x", "mock-model-x"]);
        const reviewModels = kinds.map((k, i) => (k === "review" ? models[i] : null)).filter((m) => m !== null);
        expect(reviewModels.every((m) => m !== "mock-model-x")).toBe(true);

        // ⑤ usage 提示载体：pi-meta parameters 的 aggregatorModel description（用户可见层）
        const wfSource = readFileSync(wf("review-fix-loop"), "utf-8");
        expect(wfSource).toContain("aggregatorModel");
        expect(wfSource).toContain("AGENTS.md");
        expect(wfSource).toContain("confirm with the owner");
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "B6: exec-review 修复回归——对账通道不绕过 dormant 分区 + 已追踪条目降级重报不翻 regressed/不落 dormant",
      async () => {
        // 剧本：R1 聚合 2 条目（MF-1 活跃 + MF-D1 降级）→ fix(MF-1)；R2 reconciliation
        // 声明 MF-D1 not-fixed（绕过尝试）+ MF-1 fixed；R2 聚合把 MF-1 降级重报
        //（已追踪条目降级）+ N-1 活跃 → fix(N-1)；R3 clean。
        let aggN = 0;
        let fixN = 0;
        const runner = makeScenarioRunner({
          review: [
            () => ({ report_file: "/tmp/b6b-r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            () => ({
              report_file: "/tmp/b6b-r2.md", must_fix: 1, suggestion: 0,
              reconciliation: [
                { prev_id: "MF-1", status: "fixed", evidence: "read confirmed" },
                { prev_id: "MF-D1", status: "not-fixed", evidence: "still present" },
              ],
            }),
            () => ({
              report_file: "/tmp/b6b-r3.md", must_fix: 0, suggestion: 0,
              reconciliation: [{ prev_id: "N-1", status: "fixed", evidence: "read confirmed" }],
            }),
          ],
          aggregate: () => {
            aggN++;
            if (aggN === 1) {
              return {
                report_file: "/tmp/b6b-agg1.md", must_fix: 1, suggestion: 0,
                must_fix_ids: [
                  { id: "MF-1", severity: "major", adjudication: "evidence", files: ["src/a.ts"] },
                  { id: "MF-D1", severity: "major", adjudication: "downgraded", note: "no evidence" },
                ],
                fixes_caution: [],
              };
            }
            return {
              report_file: "/tmp/b6b-agg2.md", must_fix: 1, suggestion: 0,
              must_fix_ids: [
                { id: "MF-1", severity: "major", adjudication: "downgraded", note: "re-adjudicated down" },
                { id: "N-1", severity: "major", adjudication: "evidence", files: ["src/b.ts"] },
              ],
              fixes_caution: [],
            };
          },
          fix: () => {
            fixN++;
            return {
              fixed_count: 1,
              fixes: [{ issue_id: fixN === 1 ? "MF-1" : "N-1", description: "fix", self_check: "grep: 1 hit", affected_files: ["src/c.ts"] }],
              deferred: [],
            };
          },
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID() },
          deps, undefined, FAUX_RUN_TIMEOUT_MS,
        );
        expect(result.reason).toBe("completed");
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("clean");

        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          issues: Record<string, { status: string; history: Array<{ round: number; status: string }> }>;
          dormant: Array<{ id: string }>;
        };

        // major-1 回归：reviewer 对 dormant id（MF-D1）声明 not-fixed 不经对账通道建
        // issue（复活唯一入口 = 聚合活跃重报）——issues 无 MF-D1，dormant 记录保持
        // pending 形态（无复活触发即不迁出）
        expect(st.issues["MF-D1"]).toBeUndefined();
        expect(st.dormant.find((d) => d.id === "MF-D1")).toBeDefined();

        // major-2a 回归：已追踪条目（MF-1）被 R2 聚合降级重报 → 不翻 regressed
        //（对账 fixed 声明是权威转换：fix-attempted → fixed，history R2 fixed）
        expect(st.issues["MF-1"].status).toBe("fixed");
        expect(st.issues["MF-1"].history).toContainEqual({ round: 2, status: "fixed" });
        expect(st.issues["MF-1"].history).not.toContainEqual({ round: 2, status: "regressed" });

        // major-2b 回归：MF-1 在 issues 活跃追踪（recordDormant excludeIds）→ 不落 dormant
        expect(st.dormant.find((d) => d.id === "MF-1")).toBeUndefined();

        // N-1 正常链路 + R3 clean 轮对账回填（fix-attempted → fixed）
        expect(st.issues["N-1"].status).toBe("fixed");
        expect(st.issues["N-1"].history).toContainEqual({ round: 3, status: "fixed" });
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    // ── D1/D4: T9 前缀稳定化（schema 跨轮统一 + R1 空数组下游无异常） ──

    it(
      "D1/D4: 同一 run 内 R1 与 R2 review 调用 schema 逐字节相同 + 无 per-round spread + R1 空数组下游无异常",
      async () => {
        // 剧本同 B6b 骨架（R1 带 reconciliation: [] 显式输出 → fix → R2 → clean）
        let aggN = 0;
        let fixN = 0;
        const runner = makeScenarioRunner({
          review: [
            // R1：显式 reconciliation: []（required 统一后的合规输出）
            () => ({ report_file: "/tmp/d-r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            () => ({
              report_file: "/tmp/d-r2.md", must_fix: 0, suggestion: 0,
              reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read confirmed" }],
            }),
          ],
          aggregate: () => {
            aggN++;
            return {
              report_file: "/tmp/d-agg.md", must_fix: 1, suggestion: 0,
              must_fix_ids: [{ id: "MF-1", severity: "major", adjudication: "evidence", files: ["src/a.ts"] }],
              fixes_caution: [],
            };
          },
          fix: () => {
            fixN++;
            return {
              fixed_count: 1,
              fixes: [{ issue_id: "MF-1", description: "fix", self_check: "grep: 1 hit", affected_files: ["src/b.ts"] }],
              deferred: [],
            };
          },
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID() },
          deps, undefined, FAUX_RUN_TIMEOUT_MS,
        );
        expect(result.reason).toBe("completed");
        const outcome = assertScriptOutcome(result.scriptResult);
        // R1 空数组下游无异常：run 到达 clean（reconcile 门控 reconCount===0 行为不变）
        expect(outcome.terminated).toBe("clean");

        // schema 跨轮逐字节相同（缓存前缀稳定化的 system 段前提）
        const { kinds, schemas } = runner.stats();
        const reviewSchemas = kinds
          .map((k, i) => (k === "review" ? JSON.stringify(schemas[i]) : null))
          .filter((s) => s !== null);
        expect(reviewSchemas.length).toBe(2);
        expect(reviewSchemas[0]).toBe(reviewSchemas[1]);
        const parsed = JSON.parse(reviewSchemas[0]) as { required?: string[] };
        expect(parsed.required).toEqual(["report_file", "must_fix", "suggestion", "reconciliation"]);
        expect(JSON.stringify(parsed)).not.toContain("optional for R1"); // stale description 已更新
        // 【源码 grep 断言已删（"...reviewerSchema, required:" 不在脚本内）——同用例上方
        // 的真实调用 schema 逐字节比对已覆盖该行为范围】
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    // ── 实施后对抗式审查修复（v7.1）：A1/A2/A3/A4 ──────────────────────

    it(
      "A4: 全降级轮（reviewer 报 must-fix、aggregator 全部降级）→ 不派 fixer，批推进 + 跨批 skip（W5）",
      async () => {
        // 剧本：批 1 R1 reviewer-a 报 1 must-fix，aggregator 裁决全部降级
        //（must_fix=0、唯一条目 downgraded）→ A4 检查生效：批 1 视同 clean 终止本轮，
        // 不空转派发 fixer（修复前：mustFix===0 混过 all-clean 判定（用的是 reviewer
        // 原始计数口径）→ 照常进 Fix 阶段 → fixCount++ 白跑）；批 2 = reviewer-a +
        // reviewer-b：W5 修复后 reviewer-a 在 A4 break 前被补记 recordAgentClean
        //（裁决降级=噪声，语义等价 clean；A4 轮无 fix → fixCount 快照不变）→ 批 2
        // cross-batch skip，仅 reviewer-b 派发且直接 clean。
        const runner = makeScenarioRunner({
          review: [
            () => ({ report_file: "/tmp/a4-r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            () => ({ report_file: "/tmp/a4-r2.md", must_fix: 0, suggestion: 0, reconciliation: [] }),
          ],
          aggregate: () => ({
            report_file: "/tmp/a4-agg.md", must_fix: 0, suggestion: 0,
            must_fix_ids: [{ id: "MF-1", severity: "major", adjudication: "downgraded", note: "no reproducible evidence" }],
            fixes_caution: [],
          }),
          fix: () => ({ fixed_count: 0, fixes: [], deferred: [] }),
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          {
            targetType: "file", target: "README.md",
            batch1: agentMd("reviewer-a"),
            batch2: agentMd("reviewer-a") + "," + agentMd("reviewer-b"), _runId: RUN_ID(),
          },
          deps, undefined, FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("clean");
        // 无 fixer 调用（检查生效）；聚合 1 次（批 1），批 2 全 clean 不聚合
        const { kinds } = runner.stats();
        expect(kinds.filter((k) => k === "fix").length).toBe(0);
        expect(kinds.filter((k) => k === "aggregate").length).toBe(1);
        // W5：review 总数 2 = 批 1 reviewer-a + 批 2 仅 reviewer-b（reviewer-a 被跨批
        // skip）；修复前 reviewer-a 未记 clean → 批 2 派 2 个 agent → 总 3，本断言拦截
        expect(kinds.filter((k) => k === "review").length).toBe(2);
        // 批推进到批 2（检查视同 clean，不 fail-fast）+ fixCount 不虚增
        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          batches: unknown[];
          fixCount: number;
          dormant: Array<{ id: string }>;
          agentStatus: Record<string, { lastCleanBatch: number; lastCleanFixCount: number }>;
        };
        expect(st.batches).toHaveLength(2);
        expect(st.fixCount).toBe(0);
        // W5：A4 break 前对 must_fix>0 的 reviewer 补记 clean 快照（batch=1、当时
        // fixCount=0）——shouldSkipAgent 的判定数据源
        expect(st.agentStatus["reviewer-a"]).toMatchObject({ lastCleanBatch: 1, lastCleanFixCount: 0 });
        // 批 1 的降级条目在批 1 期间落过 dormant（中间 saveState 可查）；批 2 开始时
        // dormant 批作用域重置（A2）且批 2 无降级 → 最终落盘为空
        expect(st.dormant).toEqual([]);
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "F2: aggregator 缺条目级数据（schema 合法但无 must_fix_ids）不授予跨批 clean-skip——批 2 仍派该 agent",
      async () => {
        // F2 场景（第 3 轮复审 minor，弱格式 md 兜底拆除后形态）：批 1 R1 reviewer-a 报
        // 1 must-fix；aggregator 返回 schema 合法 JSON 但漏输出 must_fix_ids（降档模型
        // 漏输出的真实形态，normalizeAggregatorResult 刻意保持键缺失语义）。A4 第三条件
        // 对 undefined 恒真仍 break（保留），但 W5 补记循环若无 agg.must_fix_ids 前置，
        // 会凭「聚合自报 must_fix=0」的弱证据给 reviewer-a 记 clean → 批 2 cross-batch
        // skip →「跳一轮」被 shouldSkipAgent 放大为「跳到底」且无条目级裁决证据。修复后：
        // 批 2 reviewer-a 照常全价重扫。
        const runner = makeScenarioRunner({
          review: [
            // 批 1 R1（reviewer-a）：1 must-fix（dirty）
            () => ({ report_file: "/tmp/f2-b1r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            // 批 2 R1（reviewer-a / reviewer-b 顺序不定，两 generator 同结果）：全 clean
            () => ({ report_file: "/tmp/f2-b2r1a.md", must_fix: 0, suggestion: 0, reconciliation: [] }),
            () => ({ report_file: "/tmp/f2-b2r1b.md", must_fix: 0, suggestion: 0, reconciliation: [] }),
          ],
          // schema 合法（report_file/must_fix/suggestion 齐全）但无 must_fix_ids 键 →
          // A4 break 路径（mustFix=0 且无条目级裁决证据）
          aggregate: () => ({ report_file: "/tmp/f2-agg.md", must_fix: 0, suggestion: 0, fixes_caution: [] }),
          fix: () => ({ fixed_count: 0, fixes: [], deferred: [] }),
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          {
            targetType: "file", target: "README.md",
            batch1: agentMd("reviewer-a"),
            batch2: agentMd("reviewer-a") + "," + agentMd("reviewer-b"), _runId: RUN_ID(),
          },
          deps, undefined, FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("clean");

        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          batches: Array<{ rounds: Array<{ round: number; mustFix: number | null }> }>;
          fixCount: number;
          agentStatus: Record<string, { lastCleanBatch?: number; lastCleanFixCount?: number }>;
        };
        expect(st.batches).toHaveLength(2);
        expect(st.fixCount).toBe(0);
        // 批 1 的轮条目 mustFix=0（聚合自报值），A4 break 路径
        expect(st.batches[0].rounds[0].mustFix).toBe(0);

        // 核心判别：批 2 仍派 reviewer-a（3 次 review = 批 1 ×1 + 批 2 ×2）。
        // 修复前 W5 凭弱证据补记 clean（batch=1、fixCount=0）→ 批 2 skip → 仅 2 次。
        const { kinds } = runner.stats();
        expect(kinds.filter((k) => k === "review").length).toBe(3);
        // aggregate 1 次（批 1 R1；批 2 全 clean 不聚合）
        expect(kinds.filter((k) => k === "aggregate").length).toBe(1);
        expect(kinds.filter((k) => k === "fix").length).toBe(0);
        // agentStatus 佐证：reviewer-a 的 clean 记录来自批 2 真实 clean 轮（=2），
        // 而非批 1 弱证据补记（修复前 =1）
        expect(st.agentStatus["reviewer-a"]).toMatchObject({ lastCleanBatch: 2, lastCleanFixCount: 0 });
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "A4/W4: R2 全降级 + 登记清单残留 → 守门不假 clean，追账轮 openStreak 单计至 stuck 诚实终止",
      async () => {
        // 剧本：R1 reviewer 报 2 must-fix（MF-1/MF-2 聚合均活跃）→ fix 修两个
        //（fix-attempted）；R2 reviewer 原始报 1 must-fix + 对账 MF-1 fixed /
        // MF-2 not-fixed；R2 聚合全部降级（mustFix=0、唯一条目 MF-2 downgraded）。
        // 登记清单守门后（2026-08-29 假 clean 修复）：A4 出口检出 MF-2 regressed 残留 →
        // 不以 clean 收工（旧行为「A4 break → clean + 登记清单躺着 regressed 条目」即
        // 假 clean 缺陷），跳过 fix（修复队列空）continue 追账。mock review 耗尽后
        // 重复 R2 剧本（must_fix=1 + MF-2 not-fixed）→ 每轮 reconcile 恰好一次
        //（同轮不双计，W4 语义在守门路径下保持）→ openStreak 1/2/3 → 第 3 次达
        // stuckThreshold=3 → stuck 诚实终止。
        let aggN = 0;
        const runner = makeScenarioRunner({
          review: [
            () => ({ report_file: "/tmp/w4-r1.md", must_fix: 2, suggestion: 0, reconciliation: [] }),
            () => ({
              report_file: "/tmp/w4-r2.md", must_fix: 1, suggestion: 0,
              reconciliation: [
                { prev_id: "MF-1", status: "fixed", evidence: "read confirmed" },
                { prev_id: "MF-2", status: "not-fixed", evidence: "still wrong" },
              ],
            }),
          ],
          aggregate: () => {
            aggN++;
            if (aggN === 1) {
              return {
                report_file: "/tmp/w4-agg1.md", must_fix: 2, suggestion: 0,
                must_fix_ids: [
                  { id: "MF-1", severity: "major", adjudication: "evidence" },
                  { id: "MF-2", severity: "major", adjudication: "evidence" },
                ],
                fixes_caution: [],
              };
            }
            return {
              report_file: "/tmp/w4-agg2.md", must_fix: 0, suggestion: 0,
              must_fix_ids: [{ id: "MF-2", severity: "major", adjudication: "downgraded", note: "weak evidence" }],
              fixes_caution: [],
            };
          },
          fix: () => ({
            fixed_count: 2,
            fixes: [
              { issue_id: "MF-1", description: "fix1", self_check: "grep: 1 hit; synced", affected_files: [] },
              { issue_id: "MF-2", description: "fix2", self_check: "grep: 1 hit; synced", affected_files: [] },
            ],
            deferred: [],
          }),
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID() },
          deps, undefined, FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        // 守门生效：不再以 clean 收工（假 clean 缺陷修复）——残留追账至 stuck 诚实终止
        expect(outcome.terminated).toBe("stuck");

        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          issues: Record<string, { status: string; openStreak?: number; fixAttempts?: number; history: Array<{ round: number; status: string }> }>;
        };
        // R2 对账：MF-1 申报 fixed（带 evidence）→ fixed；MF-2 regressed（fixAttempts=1）
        expect(st.issues["MF-1"].status).toBe("fixed");
        expect(st.issues["MF-2"].status).toBe("regressed");
        expect(st.issues["MF-2"].fixAttempts).toBe(1);
        // openStreak 单计：R2/R3/R4 追账轮各 +1（3 轮 not-fixed 达阈值；同轮不双计的
        // W4 语义在守门路径下保持——每轮 reconcile 恰好一次）
        expect(st.issues["MF-2"].openStreak).toBe(3);
        expect(st.issues["MF-2"].history.filter((h) => h.round === 2 && h.status === "regressed")).toHaveLength(1);

        // 调用数：review 4（R1 + R2/R3/R4 追账）+ aggregate 4 + fix 1（追账轮修复队列空不派 fixer）
        const { kinds } = runner.stats();
        expect(kinds.filter((k) => k === "review").length).toBe(4);
        expect(kinds.filter((k) => k === "aggregate").length).toBe(4);
        expect(kinds.filter((k) => k === "fix").length).toBe(1);
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "F3: review-failure 轮的 batchRounds 条目 mustFix/suggestion 为 null（未知非 0）",
      async () => {
        // 第 3 轮终审 info 锁定：失败轮（review-failure）聚合未发生，mustFix 是未知
        // 而非 0——W8 曾落 0，时间线行会被误读为 clean 轮（消费侧 rfl.mjs `?? "-"`）。
        // 剧本：reviewer 返回缺 must_fix 的违约输出（__invalidOutput 哨兵绕过契约校验）
        // → 脚本结构化终止 review-failure，断言该轮 rounds 条目 mustFix/suggestion 为 null。
        const runner = makeScenarioRunner({
          review: [() => ({ __invalidOutput: { report_file: "/tmp/f3-invalid.md", suggestion: 0 } })],
          aggregate: () => {
            throw new Error("aggregate must not run after review-failure");
          },
          fix: () => ({ fixed_count: 0, fixes: [], deferred: [] }),
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          {
            targetType: "file", target: "README.md",
            batch1: agentMd("reviewer-a"), _runId: RUN_ID(),
          },
          deps, undefined, FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        expect(outcome.terminated).toBe("review-failure");

        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          batches: Array<{ rounds: Array<{ round: number; mustFix: number | null; suggestion: number | null }> }>;
        };
        expect(st.batches).toHaveLength(1);
        expect(st.batches[0].rounds).toHaveLength(1);
        // 判别点：失败轮 mustFix/suggestion = null（未知），非 0（clean 语义）——
        // 回退为 0 时时间线 "mustFix 0" 与真实 clean 轮无法区分，本断言拦截。
        expect(st.batches[0].rounds[0].mustFix).toBeNull();
        expect(st.batches[0].rounds[0].suggestion).toBeNull();
        // 聚合/修复未发生（review-failure 在聚合前终止）
        const { kinds } = runner.stats();
        expect(kinds.filter((k) => k === "aggregate").length).toBe(0);
        expect(kinds.filter((k) => k === "fix").length).toBe(0);
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "A2+A3: dormant 批作用域重置（跨批同 id 不污染对账）+ fix prompt 含 guidance 通道",
      async () => {
        // A2 剧本（跨批 id 冲突）：批 1 R1 聚合 2 条目（MF-1 活跃带 guidance / MF-3 降级
        // 落 dormant）→ fix 修 MF-1；批 1 R2 clean（对账 MF-1 fixed）→ 批 1 终止，
        // dormant=[批1的 MF-3]。批 2 R1 reviewer-b 报 1 must-fix，聚合返回活跃 MF-3
        //（aggregator id 空间每批从 MF-1 重新编号，批 2 的 MF-3 是新问题）→ fix 修它；
        // 批 2 R2 对账声明 MF-3 not-fixed（未修好）→ 聚合仍报活跃 MF-3 → fix 再修。
        // 修复前：批 1 残留 dormant MF-3 被 filterDormantFromRecon 从 reconSeen 剥离 →
        // 批 2 的 MF-3 fix-attempted 被误反转 fixed → converged 提前终止（掩盖未修复）；
        // 修复后：dormant 批作用域重置 → reconcile 正常转 regressed → 继续 fix → max-rounds。
        let aggN = 0;
        let fixN = 0;
        const runner = makeScenarioRunner({
          review: [
            // 批 1 R1（reviewer-a）：2 must-fix
            () => ({ report_file: "/tmp/a2-b1r1.md", must_fix: 2, suggestion: 0, reconciliation: [] }),
            // 批 1 R2（reviewer-a）：clean + 对账 MF-1 fixed → all-clean 终止批 1
            () => ({
              report_file: "/tmp/a2-b1r2.md", must_fix: 0, suggestion: 0,
              reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read confirmed" }],
            }),
            // 批 2 R1（reviewer-b）：1 must-fix（批 2 的 MF-3）
            () => ({ report_file: "/tmp/a2-b2r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            // 批 2 R2（reviewer-b）：MF-3 not-fixed（未修好）
            () => ({
              report_file: "/tmp/a2-b2r2.md", must_fix: 1, suggestion: 0,
              reconciliation: [{ prev_id: "MF-3", status: "not-fixed", evidence: "still wrong" }],
            }),
          ],
          aggregate: () => {
            aggN++;
            if (aggN === 1) {
              return {
                report_file: "/tmp/a2-agg1.md", must_fix: 1, suggestion: 0,
                must_fix_ids: [
                  { id: "MF-1", severity: "major", adjudication: "evidence",
                    files: ["src/a.ts"], evidence: "off-by-one", guidance: "fix the boundary check in parser" },
                  // W2：降级条目刻意带 guidance——per-fixer 文档渲染与修复队列
                  //（filterActiveIds）同口径，降级条目的 guidance 不进 fixer 文档
                  { id: "MF-3", severity: "major", adjudication: "downgraded", note: "weak evidence at the time", guidance: "downgraded-noise guidance" },
                ],
                fixes_caution: [],
              };
            }
            if (aggN === 2) {
              return {
                report_file: "/tmp/a2-agg2.md", must_fix: 1, suggestion: 0,
                must_fix_ids: [{ id: "MF-3", severity: "major", adjudication: "evidence",
                  files: ["src/z.ts"], evidence: "new issue in batch 2", guidance: "patch the z guard" }],
                fixes_caution: [],
              };
            }
            return {
              report_file: "/tmp/a2-agg3.md", must_fix: 1, suggestion: 0,
              must_fix_ids: [{ id: "MF-3", severity: "major", adjudication: "evidence",
                files: ["src/z.ts"], evidence: "still broken" }],
              fixes_caution: [],
            };
          },
          fix: () => {
            fixN++;
            return {
              fixed_count: 1,
              fixes: [{
                issue_id: fixN === 1 ? "MF-1" : "MF-3",
                description: "fix " + fixN, self_check: "grep: 1 hit; synced", affected_files: [],
              }],
              deferred: [],
            };
          },
        });
        const deps = makeFauxDeps(runner);

        const result = await runWorkflowToSettled(
          wf("review-fix-loop"),
          {
            targetType: "file", target: "README.md", maxRounds: 2,
            batch1: agentMd("reviewer-a"), batch2: agentMd("reviewer-b"), _runId: RUN_ID(),
          },
          deps, undefined, FAUX_RUN_TIMEOUT_MS,
        );

        expect(result.reason).toBe("completed");
        expect(result.error).toBeUndefined();
        const outcome = assertScriptOutcome(result.scriptResult);
        // 判别点：修复前批 2 R2 的 MF-3 被误反转 fixed → converged 提前终止；
        // 修复后 regressed → 不收敛 → R2 再修一轮 → maxRounds=2 到顶 → max-rounds。
        expect(outcome.terminated).toBe("max-rounds");

        const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
          issues: Record<string, { status: string; history: Array<{ round: number; status: string }> }>;
          dormant: Array<{ id: string }>;
        };
        // 核心断言：批 2 的 MF-3 走 regressed（对账 not-fixed 生效）而非被批 1 dormant
        // 残留反转 fixed。批 1 的 MF-1 已被批 2 的 issues 批作用域重置清除（MF-1 批级
        // 生命周期，不跨批残留——与 dormant 同点重置）。
        expect(st.issues["MF-1"]).toBeUndefined();
        expect(st.issues["MF-3"].history).toContainEqual({ round: 2, status: "regressed" });
        expect(st.issues["MF-3"].history).not.toContainEqual({ round: 2, status: "fixed" });
        // dormant 批作用域：批 1 记录的 MF-3 在批 2 被重置；批 2 的 MF-3 活跃不落 dormant
        expect(st.dormant).toEqual([]);

        // fix 正常派发：批 1 R1 + 批 2 R1 + 批 2 R2（regressed 后再修）= 3 次
        const { kinds, prompts } = runner.stats();
        const fixIdxs = kinds.map((k, i) => (k === "fix" ? i : -1)).filter((i) => i >= 0);
        expect(fixIdxs.length).toBe(3);

        // A3 e2e（文件总线形态）：guidance 随 per-fixer 文档（aggregate-4-fixer-<k>.md，
        // 工作流从 must_fix_ids 数据确定性渲染）直达 fixer——prompt 只给文档路径
        const fixPrompts = fixIdxs.map((i) => prompts[i]);
        const docOf = (fp: string): string => {
          const m = fp.match(/(\S*aggregate-4-fixer-\d+\.md)/);
          if (!m) throw new Error("fix prompt missing per-fixer doc path:\n" + fp.slice(0, 300));
          return m[1]!;
        };
        expect(fixPrompts[0]).toContain("YOUR FIXER TASK DOCUMENT");
        const doc0 = docOf(fixPrompts[0]);
        const doc0Text = readFileSync(doc0, "utf-8");
        expect(doc0Text).toContain("MF-1");
        expect(doc0Text).toContain("guidance: fix the boundary check in parser");
        // W2：降级条目（MF-3 downgraded）的 guidance 不进文档——修复队列
        //（filterActiveIds）同口径渲染，不诱导修复已裁决噪声
        expect(doc0Text).not.toContain("downgraded-noise guidance");
        // R2+（批 2 的 fix）同样生效
        expect(readFileSync(docOf(fixPrompts[1]), "utf-8")).toContain("guidance: patch the z guard");
        // 无 guidance 条目的轮（agg3 无 guidance）→ 文档无 guidance 行
        expect(readFileSync(docOf(fixPrompts[2]), "utf-8")).not.toContain("guidance:");
      },
      FAUX_RUN_TIMEOUT_MS,
    );

  });

  // ── fail-fast（弱格式降级通道拆除后的唯一失败语义，mock 层）─────────────
  //
  // 结构化返回是必须满足的前提：reviewer / aggregator / fixer 任一结构化返回失败 =
  // 立即终止整个 workflow（结构化终判 + 恢复指引），不等全批跑完，由上游修环境。
  // 覆盖：reviewer error 哨兵（报告文件在盘也不再降级采信——弱通道恢复已拆除）/
  // reviewer 结果无效（无 error 的解析失败）/ fixer error 哨兵（F-1 形态与非确定性
  // error 终判同语义）/ aggregator 重试失败终判（md 兜底解析已随通道拆除）。
  describe("review-fix-loop fail-fast（结构化返回失败立即终判）", () => {
    /** F-1 形态 error 哨兵：前缀逐字 = 引擎 SSOT 常量 + failureKind 分类段（对齐
   *  真实引擎确定性失败形态）。 */
    const F1_ERROR = DETERMINISTIC_SCHEMA_FAILURE_PREFIX
      + " failureKind=schema_mismatch (structured_output tool absent) — mock F-1 sentinel";

    /** 从 review prompt 的 "Write report to: <roundDir>/<report>.md" 行解析 roundDir。 */
    function roundDirFromReviewPrompt(prompt: string): string {
      const m = /^Write report to: (.+)\/[^/]+\.md$/m.exec(prompt);
      if (!m) throw new Error("fail-fast e2e: report path line not found in review prompt");
      return m[1].trim();
    }

    /** state.json 读取（runDir 在 rflHomeDir 隔离树下）。 */
    const readState = (runDir: string): Record<string, unknown> =>
      JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<string, unknown>;

    interface FailFastOutcome {
      terminated: string;
      totalFixed?: number;
      message?: string;
      runDir?: string;
      remaining?: Array<{ id: string; status: string }>;
      disputed?: unknown[];
    }

    async function runFailFastCase(
      runner: ReturnType<typeof makeScenarioRunner>,
      args: Record<string, unknown> = {},
    ): Promise<FailFastOutcome> {
      const deps = makeFauxDeps(runner);
      const result = await runWorkflowToSettled(
        wf("review-fix-loop"),
        { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID(), ...args },
        deps, undefined, FAUX_RUN_TIMEOUT_MS,
      );
      // [subagent-observability §3.3.8 行为反转连带] run 终局吸收成员交付：fail-fast
      // case 的失败成员（reviewer/fixer 结构化 error）传导 run 终局——reason 落
      // completed（无失败成员形态）/ partially_succeeded（部分失败）/ failed（全失败）
      // 三者之一；终判语义由脚本返回值承载（assertScriptOutcome），run 级断言只锁
      // 「正常收尾族 + 无 run 级错误」（time_limited/budget_limited/aborted 均非本组语义）。
      expect(["completed", "partially_succeeded", "failed"]).toContain(result.reason);
      expect(result.error).toBeUndefined();
      return assertScriptOutcome(result.scriptResult) as FailFastOutcome;
    }

    it(
      "W1: reviewer 结构化 error（F-1 形态 + 报告文件在盘）→ 立即 review-failure + 恢复指引，聚合未发生",
      async () => {
        const runner = makeScenarioRunner({
          review: [
            // F-1 error 哨兵 + 报告文件照常落盘（真实引擎形态：报告早于结构化提交落盘）
            // ——弱格式恢复已拆除：报告在盘也不再降级采信，直接终判
            (prompt) => {
              const roundDir = roundDirFromReviewPrompt(prompt);
              writeFileSync(join(roundDir, "reviewer.md"), "- Must-fix: 1\n- Suggestions: 0\n\n# Report\nfound one issue\n", "utf-8");
              return { __error: F1_ERROR };
            },
          ],
          aggregate: () => {
            throw new Error("aggregate must not run after review-failure");
          },
          fix: () => {
            throw new Error("fix must not run after review-failure");
          },
        });
        const outcome = await runFailFastCase(runner);

        expect(outcome.terminated).toBe("review-failure");
        // 终判 message 三要素：失败 agent 名 + error 原文 + 恢复指引（重试闭环）
        expect(outcome.message).toContain("审查 agent 调用失败 reviewer");
        expect(outcome.message).toContain(DETERMINISTIC_SCHEMA_FAILURE_PREFIX);
        expect(outcome.message).toContain("恢复动作");
        expect(outcome.message).toContain("structured_output");
        expect(outcome.message).toContain("[UNRESOLVED]");
        // fail-fast 立即收敛：R2 未派发（review 恰 1 次）、聚合/修复未发生
        const { kinds } = runner.stats();
        expect(kinds.filter((k) => k === "review").length).toBe(1);
        expect(kinds.filter((k) => k === "aggregate").length).toBe(0);
        expect(kinds.filter((k) => k === "fix").length).toBe(0);
        // 时间线如实：失败轮 mustFix/suggestion 为 null（未知非 0）
        const st = readState(outcome.runDir!);
        const rounds = (st.batches as Array<{ rounds: Array<{ mustFix: number | null; suggestion: number | null }> }>)[0]!.rounds;
        expect(rounds[0]!.mustFix).toBeNull();
        expect(rounds[0]!.suggestion).toBeNull();
        // degraded 可观测范围零残留（返回值 / state.meta 均无 degradedRounds）
        expect("degradedRounds" in outcome).toBe(false);
        expect("degradedRounds" in (st.meta as Record<string, unknown>)).toBe(false);
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "W2: reviewer 结果无效（无 error 的解析失败，拼接文本形态）→ 同 review-failure 终判",
      async () => {
        const runner = makeScenarioRunner({
          review: [
            // 旧引擎形态：value 为多轮拼接文本（normalizeReviewResult 必然 null）
            () => ({ __invalidOutput: "Round 1 turn output concatenated as plain text without schema envelope" }),
          ],
          aggregate: () => {
            throw new Error("aggregate must not run after review-failure");
          },
          fix: () => {
            throw new Error("fix must not run after review-failure");
          },
        });
        const outcome = await runFailFastCase(runner);

        expect(outcome.terminated).toBe("review-failure");
        expect(outcome.message).toContain("审查 agent 结果无效");
        expect(outcome.message).toContain("concatenated as plain text"); // raw dump 便于定位
        expect(outcome.message).toContain("恢复动作");
        const { kinds } = runner.stats();
        // 校验失败由同一 agent 回注失败原因重试一次（CR 门 fail-fast 语义，dev-merge-gates
        // 同步机制）——第二次仍无效才 review-failure 终判，聚合/修复不发生。
        expect(kinds.filter((k) => k === "review").length).toBe(2);
        expect(kinds.filter((k) => k === "aggregate").length).toBe(0);
        expect(kinds.filter((k) => k === "fix").length).toBe(0);
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "W3: fixer 结构化 error（F-1 形态）→ 立即 fix-failure，后续轮不发生",
      async () => {
        const runner = makeScenarioRunner({
          review: [
            () => ({ report_file: "/tmp/w3-ff-r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
            () => {
              throw new Error("R2 review must not run after fix-failure");
            },
          ],
          aggregate: () => ({
            report_file: "/tmp/w3-ff-agg.md", must_fix: 1, suggestion: 0,
            must_fix_ids: [{ id: "MF-1", severity: "major" }], fixes_caution: [],
          }),
          fix: () => ({ __error: F1_ERROR }),
        });
        const outcome = await runFailFastCase(runner);

        expect(outcome.terminated).toBe("fix-failure");
        // 终判 message：失败组名 + error 原文 + 工作区接管恢复动作
        expect(outcome.message).toContain("fix agent 调用失败");
        expect(outcome.message).toContain(DETERMINISTIC_SCHEMA_FAILURE_PREFIX);
        expect(outcome.message).toContain("恢复动作：git status");
        expect(outcome.message).toContain("[UNRESOLVED]");
        // fail-fast 立即收敛：R2 重审不发生、fix 恰 1 次
        const { kinds } = runner.stats();
        expect(kinds.filter((k) => k === "review").length).toBe(1);
        expect(kinds.filter((k) => k === "aggregate").length).toBe(1);
        expect(kinds.filter((k) => k === "fix").length).toBe(1);
        // fixCount 不虚增（结构化返回失败即终止，fix-attempted 未记账）
        const st = readState(outcome.runDir!);
        expect(st.fixCount).toBe(0);
        expect(st.fixResults).toEqual([]);
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "W4: aggregator 重试失败且无 md 兜底 → aggregator-failure 终判",
      async () => {
        const runner = makeScenarioRunner({
          review: [
            () => ({ report_file: "/tmp/w4-ff-r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
          ],
          aggregate: () => ({ __invalidOutput: { fixes_caution: [] } }), // 原调用 + 重试均违约
          fix: () => {
            throw new Error("fix must not run after aggregator-failure");
          },
        });
        const outcome = await runFailFastCase(runner);

        expect(outcome.terminated).toBe("aggregator-failure");
        expect(outcome.message).toContain("aggregator 失败");
        expect(outcome.message).toContain("[UNRESOLVED]");
        // 重试发生（aggregate 恰 2 次），fix 未发生，review 恰 1 次
        const { kinds } = runner.stats();
        expect(kinds.filter((k) => k === "review").length).toBe(1);
        expect(kinds.filter((k) => k === "aggregate").length).toBe(2);
        expect(kinds.filter((k) => k === "fix").length).toBe(0);
      },
      FAUX_RUN_TIMEOUT_MS,
    );

    it(
      "W6: fixer 非确定性 error（AgentRegistry not found）→ 与确定性 error 同语义 fix-failure 终判",
      async () => {
        // fail-fast 语义强化：拆除弱通道前只有非确定性 error 终判（F-1 形态降级续跑），
        // 现在一切 error 形态都终判——断言从「分诊例外」变为「同语义覆盖」
        const runner = makeScenarioRunner({
          review: [
            () => ({ report_file: "/tmp/w6-ff-r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
          ],
          aggregate: () => ({
            report_file: "/tmp/w6-ff-agg.md", must_fix: 1, suggestion: 0,
            must_fix_ids: [{ id: "MF-1", severity: "major" }], fixes_caution: [],
          }),
          fix: () => ({ __error: "AgentRegistry not found: no agent named 'fix' is registered", __failureKind: "unknown" }),
        });
        const outcome = await runFailFastCase(runner);

        expect(outcome.terminated).toBe("fix-failure");
        expect(outcome.message).toContain("AgentRegistry not found");
        expect(outcome.message).toContain("恢复动作：git status");
        // 无续跑：R2 review 不发生
        const { kinds } = runner.stats();
        expect(kinds.filter((k) => k === "review").length).toBe(1);
      },
      FAUX_RUN_TIMEOUT_MS,
    );
  });

  // ══ 真链集成组（真 worker thread + 真 git，集成门控）════════════════════
  //
  // 保留的核心真链场景（本地默认跳过、CI / TAIJI_TEST_INTEGRATION=1 真跑）：
  //   1. E2E-1——worker 线程消息协议全链锚点（defer 跨轮传递 + R2 对账段 + clean
  //      终止），防上方 faux 通道与真实协议漂移；
  //   2. MF-1-1a/b——autoCommit 统一 commit 的真 git 集成（staged 收敛 / commit
  //      message 格式 / index.lock 争用失败路径），git 端点无法 faux 化。
  describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
    "review-fix-loop 真链 e2e（真实 worker thread + 真实 git）" +
      (INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""),
    () => {
      // 沙盒 locale 钉 C：工作流内部 execFileSync("git", …) 继承测试进程 env，git 的
      // 本地化 stderr（中文 locale「致命错误：无法创建」）会让 MF-1-1b 的英文原文断言
      //（"Unable to create"）随机器 locale 翻红（CI 英文 locale 绿、中文 locale 机器红）。
      // 钉 C 后沙盒内 git 输出确定性英文，断言锁的语义（原始 git 报错进终态可溯）不随
      // 环境漂移。worker thread 构造时拷贝主进程 env，beforeAll 先于一切 spawn 生效。
      let prevLcAll: string | undefined;
      let prevLang: string | undefined;
      beforeAll(() => {
        prevLcAll = process.env.LC_ALL;
        prevLang = process.env.LANG;
        process.env.LC_ALL = 'C';
        process.env.LANG = 'C';
      });
      afterAll(() => {
        if (prevLcAll === undefined) delete process.env.LC_ALL;
        else process.env.LC_ALL = prevLcAll;
        if (prevLang === undefined) delete process.env.LANG;
        else process.env.LANG = prevLang;
      });

      it(
        "E2E-1：defer 跨轮传递 + R2 prompt 对账段 + clean 终止（§7.2 1/3）",
        async () => {
          const runner = makeScenarioRunner({
            review: [
              // R1：1 must-fix + 1 suggestion
              () => ({ report_file: "/tmp/r1-reviewer.md", must_fix: 1, suggestion: 1, reconciliation: [] }),
              // R2：known-remaining 必须含 S-1（fix 阶段 deferred 写入 → 同步 knownRemaining）；
              // 对账 MF-1 已修。若 prompt 缺 S-1 → must_fix=9 使测试失败可见。
              (prompt) => {
                if (!prompt.includes("S-1")) {
                  return { report_file: "/tmp/r2-reviewer.md", must_fix: 9, suggestion: 0, reconciliation: [] };
                }
                return {
                  report_file: "/tmp/r2-reviewer.md", must_fix: 0, suggestion: 0,
                  reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read confirmed" }],
                };
              },
            ],
            aggregate: () => ({
              report_file: "/tmp/agg.md", must_fix: 1, suggestion: 1,
              must_fix_ids: [{ id: "MF-1", severity: "major" }],
              suggestion_ids: [{ id: "S-1", severity: "minor", title: "suggestion", files: ["src/a.ts"] }],
              fixes_caution: [],
            }),
            fix: () => ({
              fixed_count: 1,
              fixes: [{ issue_id: "MF-1", description: "mock fix", self_check: "grep: 1 hit; synced", affected_files: ["src/a.ts"] }],
              deferred: [{ issue_id: "S-1", severity: "minor", reason: "needs new mechanism across modules, high cost" }],
            }),
          });
          const deps = makeDeps(runner);

          const result = await runWorkflowToSettled(
            wf("review-fix-loop"),
            { targetType: "file", target: "README.md", agents: agentMd("reviewer"), _runId: RUN_ID() },
            deps,
            RUN_TIMEOUT_MS,
          );


          expect(result.reason).toBe("completed");
          expect(result.error).toBeUndefined();
          const outcome = assertScriptOutcome(result.scriptResult);
          expect(outcome.terminated).toBe("clean");
          expect(outcome.totalFixed).toBe(1);
          expect(outcome.message).toContain("All batches clean");

          // prompt 内容断言：R1 全量深挖（Round 1）→ fix 分流段 → R2 对账段 + known-remaining
          const { prompts, kinds, reviewCalls } = runner.stats();
          const reviewPrompts = prompts.filter((_, i) => kinds[i] === "review");
          expect(reviewPrompts[0]).toContain("Round 1");
          expect(reviewPrompts[1]).toContain("RECONCILE PREVIOUS ROUND");
          expect(reviewPrompts[1]).toContain("S-1"); // 5.3-4 deferred 跨轮继承
          // m6：aggregator prompt 裁决段（5.4 ADJUDICATION）——裁决证据/降级保真/采信抽查
          const aggPrompt = prompts[kinds.indexOf("aggregate")];
          expect(aggPrompt).toContain("ADJUDICATION");
          // m6：fix prompt 全等级修复文案（must-fix + minor 都修 / minor defer 需真实阻塞理由）+ 自检要求
          const fixPrompt = prompts[kinds.indexOf("fix")];
          expect(fixPrompt).toContain("Fix scope");
          expect(fixPrompt).toContain("all severity levels");
          expect(fixPrompt).toContain("Minor (suggestion) issues are in fix scope too");
          expect(fixPrompt).toContain("concrete blocker");
          expect(fixPrompt).toContain("self_check in each fixes[] entry MUST include");
          expect(fixPrompt).toContain("grep command + hit count + sync action");
          expect(reviewCalls.length).toBe(2);
        },
        RUN_TIMEOUT_MS,
      );

      // ── MF-1-1：统一 commit 块（autoCommit）e2e——真实 tmp git 仓 ──────────

      it(
        "MF-1-1a: autoCommit=true 统一 commit——staged ≡ 去重后存在路径、message 格式、误报路径过滤",
        async () => {
          const repo = makeTmpGitRepo();
          // mock fixer 声称触碰的文件（真实落盘两个）；affected_files 含重复/空白/空串/误报
          mkdirSync(join(repo, "src"), { recursive: true });
          writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n", "utf-8");
          writeFileSync(join(repo, "src", "b.ts"), "export const b = 2;\n", "utf-8");
          const origCwd = process.cwd();
          process.chdir(repo);
          try {
            const runner = makeScenarioRunner({
              review: [
                () => ({ report_file: "/tmp/mf11a-r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
                () => ({
                  report_file: "/tmp/mf11a-r2.md", must_fix: 0, suggestion: 0,
                  reconciliation: [{ prev_id: "MF-1", status: "fixed", evidence: "read confirmed" }],
                }),
              ],
              aggregate: () => ({
                report_file: "/tmp/mf11a-agg.md", must_fix: 1, suggestion: 0,
                must_fix_ids: [{ id: "MF-1", severity: "major" }], fixes_caution: [],
              }),
              fix: () => ({
                fixed_count: 1,
                fixes: [{
                  issue_id: "MF-1", description: "mock fix", self_check: "grep: 1 hit; synced",
                  // 重复 + 尾随空白 + 空串/纯空白 + 误报（磁盘不存在）——staged 收敛为两个存在文件
                  affected_files: ["src/a.ts", " src/a.ts ", "", "   ", "src/b.ts", "ghost/missing.ts"],
                }],
                deferred: [],
              }),
            });
            const deps = makeDeps(runner);
            const result = await runWorkflowToSettled(
              wf("review-fix-loop"),
              { targetType: "file", target: "README.md", agents: agentMd("reviewer"), autoCommit: true, _runId: RUN_ID() },
              deps, undefined, RUN_TIMEOUT_MS,
            );

            expect(result.reason).toBe("completed");
            expect(result.error).toBeUndefined();
            const outcome = assertScriptOutcome(result.scriptResult);
            expect(outcome.terminated).toBe("clean");
            expect(outcome.totalFixed).toBe(1);

            // commit message 格式（batch/round/计数插值，与 planUnifiedCommit 单测同锚）
            const subject = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: repo, encoding: "utf-8", timeout: 10_000, env: gitEnv() }).trim();
            expect(subject).toBe("fix: review batch 1 round 1 — 1 must-fix + 0 suggestion");
            // staged 集合 ≡ 去重后存在的 affected_files（误报路径被过滤，未炸整次 git add）
            const committed = execFileSync("git", ["show", "--name-only", "--pretty=", "HEAD"], { cwd: repo, encoding: "utf-8", timeout: 10_000, env: gitEnv() })
              .split("\n").map((s) => s.trim()).filter(Boolean).sort();
            expect(committed).toEqual(["src/a.ts", "src/b.ts"]);
            // fixImpactFiles 不做存在性过滤（收集层语义：声称触碰即进 recheck 观测点）
            const st = JSON.parse(readFileSync(join(outcome.runDir!, "state.json"), "utf8")) as {
              fixImpactFiles: string[];
            };
            expect(st.fixImpactFiles).toEqual(["src/a.ts", "src/b.ts", "ghost/missing.ts"]);
          } finally {
            process.chdir(origCwd);
            rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
          }
        },
        RUN_TIMEOUT_MS,
      );

      it(
        "MF-1-1b: 统一 commit 的 git add 失败（index.lock 争用）→ 环境恢复重试仍败 → 补修子循环 → fix-failure 结构化终止 + state.json 落盘",
        async () => {
          const repo = makeTmpGitRepo();
          mkdirSync(join(repo, "src"), { recursive: true });
          writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n", "utf-8");
          // 预置 index.lock：模拟并行进程持锁（统一 commit 设计注释点名的真实风险形态——
          // 计划层（planUnifiedCommit）只过滤不存在路径，锁争用仍须走 fix-failure 分类）
          writeFileSync(join(repo, ".git", "index.lock"), "", "utf-8");
          const origCwd = process.cwd();
          process.chdir(repo);
          try {
            const runner = makeScenarioRunner({
              review: [
                () => ({ report_file: "/tmp/mf11b-r1.md", must_fix: 1, suggestion: 0, reconciliation: [] }),
              ],
              aggregate: () => ({
                report_file: "/tmp/mf11b-agg.md", must_fix: 1, suggestion: 0,
                must_fix_ids: [{ id: "MF-1", severity: "major" }], fixes_caution: [],
              }),
              fix: () => ({
                fixed_count: 1,
                fixes: [{ issue_id: "MF-1", description: "mock fix", self_check: "grep: 1 hit; synced", affected_files: ["src/a.ts"] }],
                deferred: [],
              }),
              // 补修 agent：锁争用报错未写明可改文件的恢复动作 → 空申报（unrepairable 最短路径）
              repair: () => ({ repairedFiles: [], note: "index.lock 争用是环境态问题，报错未写明可改文件的恢复动作" }),
            });
            const deps = makeDeps(runner);
            const result = await runWorkflowToSettled(
              wf("review-fix-loop"),
              { targetType: "file", target: "README.md", agents: agentMd("reviewer"), autoCommit: true, _runId: RUN_ID() },
              deps, undefined, RUN_TIMEOUT_MS,
            );

            // 结构化终止而非抛错：run 终局吸收失败成员（subagent-observability §3.3.8
            // 行为反转），reason 落正常收尾族——终判语义由 scriptResult 承载（对齐 W3
            // runFailFastCase 的 run 级断言约定）
            expect(["completed", "partially_succeeded", "failed"]).toContain(result.reason);
            expect(result.error).toBeUndefined();
            const outcome = assertScriptOutcome(result.scriptResult);
            // git add 抛错 → terminated='fix-failure'（结构化终止语义）
            expect(outcome.terminated).toBe("fix-failure");
            expect(outcome.message).toContain("[UNRESOLVED]");
            // 恢复链完整走过：env 恢复 agent 先行（重试 add+commit 仍败）→ 补修子循环
            //（空申报判不可修）→ fix-failure。终态文案 = buildRepairFailureMessage 信息全集。
            expect(outcome.message).toContain("补修 agent 判定不可修");
            expect(outcome.message).toContain("统一 git commit 补修 1 次仍被拦截");
            expect(outcome.message).toContain("Unable to create"); // index.lock 报错原文进终态（证据可溯）
            expect(outcome.message).toContain("git status"); // 恢复动作指引
            const { prompts, kinds } = runner.stats();
            // 环境恢复通道先行锁定：env-fix agent 派发过（prompt 含 pre-commit 拦截语境）
            expect(prompts.some((p) => p.includes("pre-commit hook"))).toBe(true);
            // 补修 agent 恰 1 次（空申报立即终止：不回注、不消耗剩余补修次数）
            expect(kinds.filter((k) => k === "repair").length).toBe(1);
            // 终止路径 saveState 已落盘（断点恢复依据）
            expect(existsSync(join(outcome.runDir!, "state.json"))).toBe(true);
            // 无 commit 产生（add 失败在 commit 之前；空仓 HEAD 仍不存在）
            let revParseErr = "";
            try {
              execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, timeout: 10_000, env: gitEnv() });
            } catch (e) {
              revParseErr = String(e);
            }
            expect(revParseErr).toContain("unknown revision");
          } finally {
            process.chdir(origCwd);
            rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
          }
        },
        RUN_TIMEOUT_MS,
      );
    },
  );
});

// ======== 来源：workflows-e2e.test.ts ========
describe("workflows-e2e", () => {
  // ── 路径：定位包内 agents 静态目录 ───────────────────────────────────────
  const __dirname = dirname(fileURLToPath(import.meta.url));

  const AGENTS_DIR = join(__dirname, "..", "..", "..", "agents");

  // S2：workflowRef/agentRef = 绝对路径（注入段 <location> 同源）
  const agentMd = (name: string): string => join(AGENTS_DIR, name + ".md");

  // ── 临时 session 目录（RunStore 持久化根），每用例重建 ──────────────────
  let runsDir: string;

  let createdStores: JsonlRunStore[] = [];

  /**
 * 从 JSON schema 生成占位值。
 *
 * - string → "mock"（脚本只校验存在性/字符串类型，不校验内容）
 * - number → 7（0-10 评分等都能用）
 * - boolean → true
 * - array → [generate(items)]（至少 1 项；subtasks 这类对象数组给 2 项让脚本有东西可处理）
 * - object → { properties 递归生成 }

 *
 * schema 缺失时回退 null（agent() 在 parsedOutput 为 null 时回退 content，但本测试
 * 每个 agent() 都带 schema，故不会命中）。
 */
  function generateFromSchema(schema: JsonSchema | undefined): unknown {
    if (!schema) return null;
    switch (schema.type) {
      case "string":
        return "mock";
      case "number":
      case "integer":
        return 7;
      case "boolean":
        return true;
      case "array": {
        const item = generateFromSchema(schema.items);
        // 对象数组给 2 项（scatter-gather 的 subtasks 需 ≥1 项才能进 process 段；
        // 给 2 项让并行处理有意义），基本类型数组给 1 项。
        return schema.items?.type === "object" ? [item, item] : [item];
      }
      case "object":
      default: {
        const out: Record<string, unknown> = {};
        if (schema.properties) {
          for (const [key, sub] of Object.entries(schema.properties)) {
            out[key] = generateFromSchema(sub);
          }
        }
        return out;
      }
    }
  }

  /**
 * 构造 mock AgentRunner：根据每次调用的 opts.schema 生成符合 schema 的 AgentResult。
 *
 * runner.run 签名（ports.ts:35）：
 *   run(opts, signal, onEvent?, stream?) => Promise<AgentResult>
 * signal/onEvent/stream 接受但忽略（mock 不消费）。parsedOutput 为符合 schema 的对象，
 * worker 内 agent()/parallel() 取 parsedOutput ?? content 作为脚本可见值。
 */
  function makeMockRunner(): AgentRunner & { run: ReturnType<typeof vi.fn> } {
    const run = vi.fn(async (opts: { schema?: unknown }): Promise<AgentResult> => {
      const parsed = generateFromSchema(opts.schema as JsonSchema | undefined);
      return {
        content: "mock",
        parsedOutput: parsed,
        usage: MOCK_USAGE,
        durationMs: 1,
        error: undefined,
      };
    });
    // AgentRunner 接口仅含 run 方法（ports.ts:35），{ run } 已满足结构。
    // 额外标注 run 为 vi.fn 返回类型，便于断言调用次数。
    return { run } as AgentRunner & { run: ReturnType<typeof vi.fn> };
  }

  // ── setup/teardown ──────────────────────────────────────────────────────

  beforeEach(() => {
    runsDir = mkdtempSync(join(tmpdir(), "wf-e2e-"));
    createdStores = [];
    bindRunStore(runsDir, createdStores);
    // 压缩 agent 重试退避（1s → 10ms）：起 worker 的用例不再付真实退避等待
    // （调用时读 env，生产默认不变——见 core 侧 AGENT_RETRY_BACKOFF_BASE_ENV）。
    // （轮询等待已随 helper runWorkflowToSettled 内建小间隔，不再经 env 通道。）
    vi.stubEnv("TAIJI_SUBAGENT_TEST_AGENT_RETRY_BACKOFF_BASE_MS", "10");
  });

  afterEach(() => {
    for (const dir of [runsDir]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      } catch (e) {
        // 临时目录清理失败（CI 偶发 EBUSY）不影响测试结论
        void e;
      }
    }
    runsDir = "";
    createdStores = [];
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // ── 断言 helper：对每个 workflow 的结果派生视图做统一终态断言 ──────

  interface ScriptOutcome {
    status: string;
    message?: string;
    error?: string;
  }

  /**
 * 断言 runWorkflowToSettled 返回成功完成的终态。
 *
 * - result.reason === "completed"（脚本正常 return，非 failed/aborted/time_limited）
 * - result.scriptResult.status 是 "ok" 或 "partial"（脚本层 outcome，非 "error"）
 * - result.error 为 undefined
 */
  function assertCompleted(
    result: { reason: string; scriptResult?: unknown; error?: string },
    workflowName: string,
  ): void {
    expect(result.reason, `${workflowName}: reason 应为 completed`).toBe("completed");
    expect(result.error, `${workflowName}: error 应为 undefined`).toBeUndefined();
    const outcome = result.scriptResult as ScriptOutcome | undefined;
    expect(outcome, `${workflowName}: scriptResult 应存在`).toBeDefined();
    expect(outcome!.status, `${workflowName}: outcome.status 不应为 error`).toMatch(
      /^(ok|partial)$/,
    );
  }

  // ── 超时：真实 worker 启动 + 多轮 agent mock，30s 足够 ─────────────────────
  const RUN_TIMEOUT_MS = 30_000;

  // ── tests ────────────────────────────────────────────────────────────────

  describe("内置 workflow E2E（真实 worker thread + mock LLM runner）", () => {
    it(
      "parallel workflow：多视角并行分析 → 聚合，reason=completed, outcome.status != error",
      async () => {
        const deps = makeDeps(makeMockRunner());
        const result = await runWorkflowToSettled(
          wf("parallel"),
          { target: "src/auth/login.ts" },
          deps,
          RUN_TIMEOUT_MS,
        );
        assertCompleted(result, "parallel");
        const outcome = result.scriptResult as {
          status: string;
          perspectives_analyzed: number;
          per_perspective: unknown[];
        };
        expect(outcome.perspectives_analyzed).toBe(3); // 默认 3 视角
        expect(outcome.per_perspective).toHaveLength(3);
      },
      RUN_TIMEOUT_MS,
    );

    it(
      "chain workflow：analyze → transform → synthesize 顺序三步，reason=completed, outcome.status != error",
      async () => {
        const deps = makeDeps(makeMockRunner());
        const result = await runWorkflowToSettled(
          wf("chain"),
          { task: "把这段需求文档拆成技术任务" },
          deps,
          RUN_TIMEOUT_MS,
        );
        assertCompleted(result, "chain");
        const outcome = result.scriptResult as {
          status: string;
          phases_run: string[];
          final: { summary: string; recommendation: string };
        };
        expect(outcome.phases_run).toEqual(["analyze", "transform", "synthesize"]);
        expect(outcome.final.summary).toBe("mock"); // mock runner 生成 string→"mock"
      },
      RUN_TIMEOUT_MS,
    );

    it(
      "map-reduce workflow：parallel map → reduce 两段，reason=completed, outcome.status != error",
      async () => {
        const deps = makeDeps(makeMockRunner());
        const result = await runWorkflowToSettled(
          wf("map-reduce"),
          { operation: "审查代码风格", items: ["file1.ts", "file2.ts"] },
          deps,
          RUN_TIMEOUT_MS,
        );
        assertCompleted(result, "map-reduce");
        const outcome = result.scriptResult as {
          status: string;
          phases_run: string[];
          items_total: number;
          items_mapped: number;
        };
        expect(outcome.phases_run).toEqual(["map", "reduce"]);
        expect(outcome.items_total).toBe(2);
        expect(outcome.items_mapped).toBe(2);
      },
      RUN_TIMEOUT_MS,
    );

    it(
      "scatter-gather workflow：scatter 拆分 → parallel 处理 → gather 合并 三段，reason=completed, outcome.status != error",
      async () => {
        const deps = makeDeps(makeMockRunner());
        const result = await runWorkflowToSettled(
          wf("scatter-gather"),
          { task: "重构认证模块，涉及 session/jwt/oauth 三块" },
          deps,
          RUN_TIMEOUT_MS,
        );
        assertCompleted(result, "scatter-gather");
        const outcome = result.scriptResult as {
          status: string;
          phases_run: string[];
          subtasks_total: number;
          subtasks_processed: number;
        };
        expect(outcome.phases_run).toEqual(["scatter", "process", "gather"]);
        // mock runner 的 subtasks 对象数组给 2 项
        expect(outcome.subtasks_total).toBe(2);
        expect(outcome.subtasks_processed).toBe(2);
      },
      RUN_TIMEOUT_MS,
    );

    // 【TC10 已删除】原「runAndWait 参数校验失败 → reason=invalid_args 三元组」随
    // runAndWait 删除退役；同一 chokepoint（validateRunArgs）的拒绝行为由下方 TC6/TC9
    // 的 actionRun throw 形态覆盖（含同样的 targetType/指引文案断言）。

    it(
      "TC12: coerce 结果到达 worker（chokepoint 原地 coerce → $ARGS 收到 boolean false）",
      async () => {
        // fixture 必须过 lint 入口检查（含 agent( 调用）+ typecheckMeta（name/description/phases）
        const fixtureDir = mkdtempSync(join(tmpdir(), "wf-tc12-"));
        try {
          writeFileSync(
            join(fixtureDir, "args-probe.js"),
            [
              "/* @pi-meta",
              "name: args-probe",
              "description: TC12 coerce probe fixture",
              "phases: [a]",
              "parameters:",
              "  type: object",
              "  properties:",
              "    autoCommit: { type: boolean }",
              "  required: [autoCommit]",
              "*/",
              'module.exports.execute = async ({ agent, $ARGS }) => {',
              '  await agent({ prompt: "x" });',
              "  return { t: typeof $ARGS.autoCommit, v: $ARGS.autoCommit };",
              "};",
              "",
            ].join("\n"),
            "utf-8",
          );
          const scripts = loadWorkflowsFromDir(fixtureDir);
          const deps = { ...makeDeps(makeMockRunner()), registry: makeRegistry(scripts) };

          const result = await runWorkflowToSettled(
            join(fixtureDir, "args-probe.js"),
            { autoCommit: "false" },
            deps,
            RUN_TIMEOUT_MS,
          );

          expect(result.reason).toBe("completed");
          const outcome = result.scriptResult as { t: string; v: unknown };
          expect(outcome.t).toBe("boolean");
          expect(outcome.v).toBe(false);
        } finally {
          rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
        }
      },
      RUN_TIMEOUT_MS,
    );

    it("TC4: actionRun 顺序——not_found 优先（平铺 + 不存在名）；slug 护栏保留；chain 平铺 Correct 文案", async () => {
      const deps = makeDeps(makeMockRunner());
      // 平铺 + 不存在 name → not_found 优先（m6：registry.get 先于平铺检测）。
      // W4：not_found 改 throw（pi 只对 execute throw 置 isError:true，返回值里的
      // isError 被 agent-loop 丢弃）——文案含 not found + Available 候选列表（b178dedf7
      // 起候选携带绝对 location，裸名重试被拒后按 location 重试是唯一活路），
      // pi catch 后原样进 toolResult content。
      const notFoundErr: Error = await actionRun(
        { action: "run", name: wf("nope"), task: "x" },
        deps,
        undefined,
      ).catch((e: unknown) => e as Error);
      expect(notFoundErr).toBeInstanceOf(Error);
      expect(notFoundErr.message).toContain("not found"); // DoD 用户可见断言
      expect(notFoundErr.message).toContain("Available");
      expect(notFoundErr.message).toContain("location:");
      // chain 平铺 task → throw Correct 正例（动态集来自 registry；W4b：原 textResult
      // 间接 isError 返回改 throw——pi 只对 execute throw 置 isError:true，
      // 返回值里的 isError 被 agent-loop 丢弃）
      const flatErr: Error = await actionRun(
        { action: "run", name: wf("chain"), task: "x" },
        deps,
        undefined,
      ).catch((e: unknown) => e as Error);
      expect(flatErr).toBeInstanceOf(Error);
      expect(flatErr.message).toContain("Detected task at top level");
      expect(flatErr.message).toContain("Correct:");
      // slug 护栏保留（m6 顺序调整后仍在 runWorkflow 前；W4b 同改 throw）
      const slugErr: Error = await actionRun(
        { action: "run", name: wf("chain"), args: { task: "x" }, slug: "a".repeat(40) },
        deps,
        undefined,
      ).catch((e: unknown) => e as Error);
      expect(slugErr).toBeInstanceOf(Error);
      expect(slugErr.message).toContain("slug exceeds");
    });

    it("TC6: 跨 workflow 平铺语义——review-fix-loop 平铺 task（非其参数）走 args-validator", async () => {
      const deps = makeDeps(makeMockRunner());
      // task 是 chain 参数非 review-fix-loop 参数 → 不报平铺 → args 缺 targetType
      // → m3 chokepoint invalid_args（错误更准——评审 m-5 语义锁定）。
      // W4：ArgsValidationError 直接 throw（message 原文即 §5.3 指引）
      await expect(
        actionRun({ action: "run", name: wf("review-fix-loop"), task: "x" }, deps, undefined),
      ).rejects.toThrow(/Invalid args for workflow 'review-fix-loop'[\s\S]*targetType/);
    });

    it("TC9: actionRun 参数校验失败 → throw + §5.3 指引（W4）", async () => {
      const deps = makeDeps(makeMockRunner());
      await expect(
        actionRun(
          { action: "run", name: wf("review-fix-loop"), args: { batch1: agentMd("code-reviewer") } },
          deps,
          undefined,
        ),
      ).rejects.toThrow(
        /Invalid args for workflow 'review-fix-loop'[\s\S]*targetType[\s\S]*Read the workflow script file/,
      );
    });


  });
});
