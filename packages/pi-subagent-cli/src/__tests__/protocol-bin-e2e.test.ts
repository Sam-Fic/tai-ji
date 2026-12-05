// protocol-bin-e2e.test.ts —— pi-subagent-cli 集成池合并产物（2026-12-04 集成池合并 M1）。
// 共同被测载体：`bin/pi-subagent-cli.mjs` bin CLI + fake pi 双真进程 NDJSON 往返。
// mock 相容：全簇零 vi.mock。顶层正文按来源 describe 纯前缀分节，it 层名零改动。
// 两来源的同款 FakeHost 手抄已去重为单一实现：构造器统一 extraEnv 注入（chat 形态的
// FAKE_PI_MODE 经 extraEnv 传入，PATH 前缀同为 __fixtures__ 目录）；消费去重面统一为
// 实例级 Set<frame id>（原 chat 版模块级 WeakSet 与协议版 Set<id> 对本组用例可观测
// 行为等价——每 host 单实例、反向请求帧 id 恒唯一）；exit()/exited 观测面双方共用
// （chat 用例只 kill，不消费 exit）。replyReverse 的 ackOnly 死参数（原协议版遗留）
// 随去重移除，两阶段应答 = 同 id 先 {ack:true} 后最终帧，调用点零改动。
//
// 来源：
//   - src/__tests__/protocol-e2e.test.ts（2 用例，skip 0——门关档整 describe skip）
//   - src/__tests__/protocol-chat-e2e.test.ts（1 用例，skip 0——门关档整 describe skip）

// ======== 共享 fixture（两来源手抄去重） ========

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { ENGINE_PROTOCOL_VERSION } from "@zhushanwen/subagent-engine-sdk";

import { assertDistFresh } from "./dist-fresh.ts";
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "./integration-gate.local.ts";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = path.join(PKG_ROOT, "bin", "pi-subagent-cli.mjs");
const FAKE_PI = path.join(PKG_ROOT, "src", "__tests__", "__fixtures__", "fake-pi.mjs");
const FIXTURE_DIR = path.join(PKG_ROOT, "src", "__tests__", "__fixtures__");

interface Frame {
  id?: number | string;
  method?: string;
  result?: unknown;
  error?: { code?: string; message?: string };
  params?: Record<string, unknown>;
}

/** fake 宿主：spawn 引擎 CLI + NDJSON 帧路由（请求应答 + 反向通道应答收集）。 */
class FakeHost {
  readonly proc: ReturnType<typeof spawn>;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<number, (f: Frame) => void>();
  readonly reverseFrames: Frame[] = [];
  private readonly reverseResolvers = new Map<string, ((f: Frame) => void)[]>();
  private exited: Promise<{ code: number | null }>;

  constructor(extraEnv: Record<string, string>) {
    this.proc = spawn(process.execPath, [BIN], {
      env: {
        ...process.env,
        TAIJI_AGENT_DATA_DIR: extraEnv.TAIJI_AGENT_DATA_DIR,
        PATH: `${FIXTURE_DIR}${path.delimiter}${process.env.PATH ?? ""}`,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.exited = new Promise((resolve) => {
      this.proc.once("exit", (code) => resolve({ code }));
    });
    this.proc.stdout!.setEncoding("utf8");
    this.proc.stdout!.on("data", (chunk: string) => {
      this.buffer += chunk;
      let nl = this.buffer.indexOf("\n");
      while (nl >= 0) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        if (line.trim() !== "") this.consume(JSON.parse(line) as Frame);
        nl = this.buffer.indexOf("\n");
      }
    });
  }

  private consume(frame: Frame): void {
    if (typeof frame.id === "number") {
      this.pending.get(frame.id)?.(frame);
      return;
    }
    // 反向请求（id: string "rev-N"）
    this.reverseFrames.push(frame);
    const waiters = this.reverseResolvers.get(String(frame.method));
    const w = waiters?.shift();
    w?.(frame);
  }

  send(frame: unknown): void {
    this.proc.stdin!.write(`${JSON.stringify(frame)}\n`);
  }

  request(method: string, params: unknown): Promise<Frame> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.send({ id, method, params });
    });
  }

  /** 已消费（应答过）的反向帧 id 集合——waitForReverse 的去重面。 */
  private readonly consumedReverse = new Set<string>();

  /** 等指定 method 的反向请求帧（先扫已到达未消费的，再等未来帧；每帧只匹配一次）。 */
  waitForReverse(method: string, timeoutMs = 10_000): Promise<Frame> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for reverse ${method}`)), timeoutMs);
      const done = (f: Frame): void => {
        clearTimeout(timer);
        resolve(f);
      };
      const buffered = this.reverseFrames.find(
        (f) => f.method === method && f.id !== undefined && !this.consumedReverse.has(String(f.id)),
      );
      if (buffered !== undefined && buffered.id !== undefined) {
        this.consumedReverse.add(String(buffered.id));
        done(buffered);
        return;
      }
      const list = this.reverseResolvers.get(method) ?? [];
      list.push((f) => {
        if (f.id !== undefined) this.consumedReverse.add(String(f.id));
        done(f);
      });
      this.reverseResolvers.set(method, list);
    });
  }

  /** 应答反向请求（两阶段形态：先 {ack:true} 记账帧，后最终结果帧——同一连接 FIFO 保序）。 */
  replyReverse(id: string, result: unknown): void {
    this.send({ id, result });
  }

  async exit(): Promise<{ code: number | null }> {
    return this.exited;
  }

  kill(): void {
    this.proc.kill("SIGKILL");
  }
}

// ======== 来源：protocol-e2e.test.ts ========
//
// 最小 e2e（W7 验收口径）：真实 spawn bin/pi-subagent-cli.mjs + NDJSON 往返——
// initialize → run（fake pi 子进程经 PATH 注入）→ host/* 反向通道到 fake 宿主
// 应答（host/childSpawned / host/handleReady / host/log / host/askUser ack 两阶段
// ——[池抽象降级] host/poolResolved 已退役）：→ run 终态应答（handle + outcome 等价断言）。
//
// fake pi（fixtures/fake-pi.mjs）：rpc 形态子进程——应答 get_state、回放事件流
// （tool/text_delta/turn_end/message_end）、发出 extension_ui_request（select
// ask_user）并等 extension_ui_response 后收尾退出。

// bin CLI + fake pi 双真进程协议往返 = 代码 × OS 组合行为（无完成信号可等，窗口随
// 负载拉长）——移出默认单测层，集成门控（TAIJI_TEST_INTEGRATION）启用时真跑。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `pi-subagent-cli 协议 e2e（bin 真机 NDJSON 往返）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""}`,
  () => {
  // bin 加载 dist-first：stale dist 会让本套件验证旧引擎代码（假红），先过时效门
  beforeAll(assertDistFresh);

  let dataDir: string | undefined;

  afterEach(() => {
    if (dataDir !== undefined) {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      dataDir = undefined;
    }
  });

  it("initialize → run → host/* 反向通道 → askUser 两阶段 → 终态应答", async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cli-e2e-"));
    const host = new FakeHost({ TAIJI_AGENT_DATA_DIR: dataDir });
    try {
      // 1. initialize：版本协商 + 能力应答
      const init = await host.request("initialize", {
        protocolVersion: ENGINE_PROTOCOL_VERSION,
        hostInfo: { name: "fake-host", version: "0.0.0", dataRoot: dataDir },
        engineConfig: {},
      });
      expect(init.error).toBeUndefined();
      const initResult = init.result as { engineId: string; capabilities: { maxTurns: boolean } };
      expect(initResult.engineId).toBe("pi");
      expect(initResult.capabilities.maxTurns).toBe(true);

      // 2. run：fake pi 子进程执行（事件回流 + ask_user 反向）。sessionDir =
      // 宿主真实形态必传字段（remote-engine 恒传，缺失 fail-fast engine_not_found），
      // 取测试 tmp 目录子路径（fake-pi recursive mkdir 兜底，不碰真实目录）。
      const runP = host.request("run", {
        runId: "run-e2e-1",
        task: { prompt: "say hi then ask", description: "e2e", agent: "worker" },
        ctx: {
          cwd: dataDir,
          sessionDir: path.join(dataDir, "subagent-sessions"),
          model: "fake-provider/fake-model",
        },
      });

      // 3. 反向通道断言（按协议契约逐个应答；poolResolved 已随池抽象降级退役）
      const childSpawned = await host.waitForReverse("host/childSpawned");
      const childPid = (childSpawned.params as { pid: number }).pid;
      expect(Number.isInteger(childPid)).toBe(true);
      expect(typeof (childSpawned.params as { recordId: string }).recordId).toBe("string");
      host.replyReverse(String(childSpawned.id), { ok: true });

      // host/log 是条件通道（仅引擎有 warn/error 时发出）——不在此等待，
      // 数据范围应答形态已由 poolResolved/childSpawned/handleReady 覆盖。

      // handleReady：get_state 握手回填 sessionFile
      const handleReady = await host.waitForReverse("host/handleReady");
      expect(typeof (handleReady.params as { sessionRef: Record<string, string> }).sessionRef.sessionFile).toBe("string");
      host.replyReverse(String(handleReady.id), { ok: true });

      // askUser 两阶段：先 ack（不终结等待——引擎 settleReverse 对 ack 只记账计时侧，
      // 最终结果帧才落位），fake pi 挂起等用户答案
      const askUser = await host.waitForReverse("host/askUser");
      const askParams = askUser.params as { runId: string; request: { method: string; channel?: string } };
      expect(askParams.runId).toBe("run-e2e-1");
      expect(askParams.request.method).toBe("select");
      host.replyReverse(String(askUser.id), { ack: true });
      // 第二阶段：最终结果（value 送达 fake pi → extension_ui_response）。
      // 无需间隔等待：ack/value 是同一 NDJSON 连接的两帧，FIFO 保序；引擎侧
      // settleReverse 两阶段处理纯同步（ack 分支不 settle、value 分支按 id 落位），
      // 顺序由通道构造性保证，原 100ms 固定等待无任何时序保护作用。
      host.replyReverse(String(askUser.id), { value: "A" });

      // 4. 终态应答：handle + outcome
      const runFrame = await runP;
      expect(runFrame.error).toBeUndefined();
      // 协议 run 终态应答的 handle = EngineHandleData 本体（进程内 {data} 包装已拆，
      // 与 RemoteEngine `handle: { data: result.handle }` 互证）
      const runResult = runFrame.result as {
        handle: { engineId: string; sessionRef: Record<string, string> };
        outcome: { content: string; sessionId?: string; usage?: { input: number } };
      };
      expect(runResult.handle.engineId).toBe("pi");
      expect(runResult.handle.sessionRef.recordId).toBe("run-e2e-1");
      expect(typeof runResult.handle.sessionRef.sessionFile).toBe("string");
      expect(runResult.outcome.content).toContain("final answer");
      expect(runResult.outcome.usage?.input).toBeGreaterThan(0);

      // [cwd 传导链 e2e] wire ctx.cwd=dataDir → 引擎还原 task.cwd → pi 子进程
      // spawn cwd：fake-pi 在 get_state 握手时落盘自身真实 cwd（cwd-probe.txt），
      // 此处比对——worktree 隔离修复的端到端锚点（pi-engine-bundle.test.ts 的 server 节只覆盖协议还原层）。
      // realpath 归一：macOS 上 tmpdir 的 /var 与子进程 getcwd 的 /private/var 同指。
      const sessionFile = runResult.handle.sessionRef.sessionFile as string;
      const probedCwd = fs.readFileSync(path.join(path.dirname(sessionFile), "cwd-probe.txt"), "utf8");
      expect(fs.realpathSync(probedCwd)).toBe(fs.realpathSync(dataDir));

      // 5. dispose + ping（引擎进程不退出——生命周期归宿主）
      const dispose = await host.request("dispose", {});
      expect((dispose.result as { ok: boolean }).ok).toBe(true);
      const ping = await host.request("ping", {});
      expect((ping.result as { pong: boolean }).pong).toBe(true);

      // stdin EOF = 宿主死亡主判据（R9-4②）：引擎应自灭（杀进程组，exit = signal
      // 形态 code null）——本断言同时隐式验证 fake pi 任务子进程随组收割（A3 面）。
      host.proc.stdin!.end();
      const { code } = await host.exit();
      expect(code).toBeNull();
    } finally {
      host.kill();
    }
  }, 60_000);
});

// fake pi 可执行性自检（spawnSync 探针失败时给出可操作报错）——fixture 自检属集成
// 层（真进程），同受门控。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `fake pi fixture 自检${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""}`,
  () => {
    it("fake-pi.mjs 可执行且应答 --version", () => {
      const probe = spawnSync(process.execPath, [FAKE_PI, "--version"], { encoding: "utf8", timeout: 5000 });
      expect(propeOk(probe.status)).toBe(true);
    });
  },
);

function propeOk(status: number | null): boolean {
  return status === 0;
}

// ======== 来源：protocol-chat-e2e.test.ts ========
//
// [H1 U3] chat 轮 run 派发形态 e2e（真机 NDJSON 往返）：spawn bin/pi-subagent-cli.mjs
// + fake-pi-chat.mjs（PATH 注入，每轮一进程——agent_settled 后引擎杀链收割）。
// 覆盖 chat-run 统一的线上形态（设计 docs/architecture/subagent-chat-run-unification.md
// §3.3 D6/D7 + §5 U3 验收「resume run 续写同文件、历史召回」）：
//   ① 首轮 run chat（无 resume）→ 反向帧链（childSpawned[recordId]/
//      handleReady/streamDelta[runId]）→ run 应答（handle 锚 recordId）→ 收割
//      （childStateChanged exited 上报）；不经 ChatSessionRegistry——无轮次相位帧；
//   ② 续聊 = 新 run chat + resume（首轮 sessionFile）→ fake 从同文件读到首轮写入
//      的历史（构造性召回断言：当且仅当 --session 穿透正确）→ run 应答 sessionFile
//      与首轮一致（同文件续写）；
//   ③ 反向帧面收缩断言：全部反向帧 ∈ run 域 8 通道白名单（[H1 U5] 轮次相位
//      通道已退役——轮终 = run 应答本身，无相位帧）。
// cancel 收敛的升级路径（fake timers 杀链）见 run-spawn-once 集成测试；one-shot 收割
// 对照见 run-spawn-once.integration。

async function initialize(host: FakeHost, dataDir: string): Promise<void> {
  const init = await host.request("initialize", {
    protocolVersion: ENGINE_PROTOCOL_VERSION,
    hostInfo: { name: "fake-host", version: "0.0.0", dataRoot: dataDir },
    engineConfig: {},
  });
  expect(init.error).toBeUndefined();
}

/** 收割链自动应答：等 childStateChanged exited（数据范围）并回 ack，防引擎侧反向等待挂起。 */
async function awaitReaped(host: FakeHost, recordId: string): Promise<void> {
  const exited = await host.waitForReverse("host/childStateChanged");
  expect(exited.params).toMatchObject({ recordId, state: "exited" });
  host.replyReverse(String(exited.id), { ok: true });
}

// bin CLI chat 轮派发 + resume 锚 = 双真进程协议往返（代码 × OS 组合行为，无完成
// 信号可等，窗口随负载拉长）——移出默认单测层，集成门控启用时真跑。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `pi-subagent-cli chat 轮 run 派发形态 e2e（bin 真机 NDJSON 往返）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ""}`,
  () => {
  // bin 加载 dist-first：stale dist 会让本套件验证旧引擎代码（假红），先过时效门
  beforeAll(assertDistFresh);

  let dataDir: string | undefined;
  let host: FakeHost | undefined;

  afterEach(() => {
    host?.kill();
    host = undefined;
    if (dataDir !== undefined) {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      dataDir = undefined;
    }
  });

  it("首轮 → resume 续聊（同文件续写 + 历史召回）→ 收割 + 反向帧面收缩", async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cli-chat-"));
    host = new FakeHost({ TAIJI_AGENT_DATA_DIR: dataDir, FAKE_PI_MODE: "chat" });
    await initialize(host, dataDir);

    // ① 首轮 run chat（无 resume）：反向帧链（recordId 锚定）→ run 应答。
    // sessionDir = 宿主真实形态必传字段（remote-engine 恒传，缺失 fail-fast
    // engine_not_found）——取测试 tmp 目录子路径（fake recursive mkdir 兜底，
    // 不碰真实目录），首轮与 resume 轮同传。
    const runP = host.request("run", {
      runId: "run-chat-1",
      task: { prompt: "hello", description: "chat-e2e" },
      ctx: {
        cwd: dataDir,
        sessionDir: path.join(dataDir, "subagent-sessions"),
        model: "fake-provider/fake-model",
        streamMode: "stream",
      },
      resume: { recordId: "rec-chat-1" },
    });

    const childSpawned = await host.waitForReverse("host/childSpawned");
    expect((childSpawned.params as { recordId: string }).recordId).toBe("rec-chat-1");
    host.replyReverse(String(childSpawned.id), { ok: true });

    const handleReady = await host.waitForReverse("host/handleReady");
    const sessionFile = (handleReady.params as { sessionRef: Record<string, string> }).sessionRef.sessionFile;
    expect(typeof sessionFile).toBe("string");
    host.replyReverse(String(handleReady.id), { ok: true });

    const firstDelta = await host.waitForReverse("host/streamDelta");
    expect(firstDelta.params).toEqual({ runId: "run-chat-1", delta: "chat-first-answer" });
    host.replyReverse(String(firstDelta.id), { ok: true });

    const runFrame = await runP;
    expect(runFrame.error).toBeUndefined();
    const runResult = runFrame.result as { handle: { sessionRef: Record<string, string> }; outcome: { content: string } };
    expect(runResult.handle.sessionRef.recordId).toBe("rec-chat-1");
    expect(runResult.handle.sessionRef.sessionFile).toBe(sessionFile);
    expect(runResult.outcome.content).toBe("chat-first-answer");

    // agent_settled 后杀链收割（每轮一进程）：exited 镜像上报（killed）
    await awaitReaped(host, "rec-chat-1");

    // [H1 U5] 反向帧面收缩（收割后 = 首轮全程帧齐备）：全部反向帧 ∈ run 域 8 通道
    // 白名单（轮次相位通道已随协议退役——轮终 = agent_settled 的 run 应答本身，
    // 无相位帧）。host/log = cwd 传导修复后的预期日志：ctx.cwd=dataDir（tmpdir 非
    // git repo）→ buildEnvBlock 的 git branch lookup 失败 fallback（设计内 warn）。
    expect([...new Set(host.reverseFrames.filter((f) => f.method !== "event").map((f) => f.method))].sort()).toEqual([
      "host/childSpawned",
      "host/childStateChanged",
      "host/handleReady",
      "host/log",
      "host/streamDelta",
    ]);

    // ② 续聊 = 新 run chat + resume（首轮 sessionFile，--session 续写同文件）：
    //    fake 从同文件读到首轮写入的 1 行历史 → 回复 resumed-history:1（构造性召回
    //    断言——历史可见当且仅当 resume 锚点穿透到 spawn 参数）
    const resumeP = host.request("run", {
      runId: "run-resume-1",
      task: { prompt: "continue" },
      ctx: { cwd: dataDir, sessionDir: path.join(dataDir, "subagent-sessions"), model: "fake-provider/fake-model" },
      resume: {
        recordId: "rec-chat-1",
        resume: { sessionRef: { recordId: "rec-chat-1", sessionFile }},
      },
    });
    const resumeSpawned = await host.waitForReverse("host/childSpawned");
    expect((resumeSpawned.params as { recordId: string }).recordId).toBe("rec-chat-1");
    host.replyReverse(String(resumeSpawned.id), { ok: true });

    const resumeReady = await host.waitForReverse("host/handleReady");
    // 同文件续写：resume 轮的 session 身份 = 首轮文件（--session 定位不变）
    expect((resumeReady.params as { sessionRef: Record<string, string> }).sessionRef.sessionFile).toBe(sessionFile);
    host.replyReverse(String(resumeReady.id), { ok: true });

    const resumeFrame = await resumeP;
    expect(resumeFrame.error).toBeUndefined();
    const resumeResult = resumeFrame.result as { handle: { sessionRef: Record<string, string> }; outcome: { content: string } };
    expect(resumeResult.handle.sessionRef.sessionFile).toBe(sessionFile);
    // 历史召回：第二轮进程读到首轮进程写入的内容（1 行）
    expect(resumeResult.outcome.content).toBe("resumed-history:1");

    await awaitReaped(host, "rec-chat-1");

    // ③ [H1 U5] 收割后进程无保活——续聊只能经 ② 的 resume run 形态（interact 面
    // 已随协议退役，此处不再有冷拒绝断言载体）。
  }, 60_000);
});
