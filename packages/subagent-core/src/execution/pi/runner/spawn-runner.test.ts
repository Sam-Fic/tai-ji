// spawn-runner / stdout 泵 / 事件适配与翻译决策面单测合集。
// 共同被测域：spawn 链（spawn-runner / spawn-event-adapter / spawn-event-translator /
// pi-invocation / logs/stderr-rotation）。mock 相容：全簇零 vi.mock。
// 顶层正文按来源包 describe 纯前缀分节，it 层名零改动。文件名沿用 spawn-runner.test.ts
// （check-test-extremes STOCK 豁免按路径登记，沿用名则豁免继续覆盖搬入形态）。
// stderr-rotation 节的原模块级 dir/NOW/DAY_MS：dir 改名 rotDir（防与 raw-mirror 节
// describe 级 dir 遮蔽告警），beforeEach/afterEach 下沉进用到 rotDir 的两个 describe
// （原模块级钩子只服务本节 7 用例，下沉后作用域等价、不泄漏给其他节）。
//
// 来源：
//   - src/__tests__/raw-mirror.test.ts（20 用例，skip 0）
//   - src/__tests__/spawn-run-pump-prompt-activity.test.ts（3 用例，skip 0）
//   - src/__tests__/spawn-run-pump-session-file-fallback.test.ts（8 用例，skip 0）
//   - src/__tests__/spawn-runner-prompt-ack.test.ts（11 用例，skip 0）
//   - src/__tests__/spawn-event-adapter.test.ts（65 用例，skip 0；round5-G C01 产物：golden-replay + spawn-event-adapter-rpc + spawn-event-adapter + spawn-event-translator）
//   - src/__tests__/pi-invocation.test.ts（10 用例，skip 0）
//   - src/__tests__/stderr-rotation.test.ts（7 用例，skip 0）

import { type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as os from 'node:os'
import { dirname, join } from 'node:path'
import * as path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSessionIdentityTracker, wireChildStdoutPump, type RunEndState, type StdoutPumpDeps, createPromptRunCounters, type PromptRunCounters, type SessionIdentityTracker } from './spawn-run-pump.ts'
import { createActiveChildRegistry, type ActiveChildRegistry } from './active-children.ts'
import { type SpawnRunCallbacks, runSpawnOnce, type SpawnRunParams, type SpawnRunResult } from './spawn-runner.ts'
import { getSubagentModelStamp } from './raw-stdout-relay.ts'

// PiRunnerPort 实例私有账本的单测镜像：每个用例的 run 都挂到同一个 registry 上，
// onChildSpawned 回调经它取子进程 stdin，afterEach killAll 充当防御性收割
// （与 runner-port.ts 的闭包持有同构——实例私有，无模块级全局态）。
const activeRegistry: ActiveChildRegistry = createActiveChildRegistry();
import { createPromptAckTracker, type PromptAckResult } from './prompt-ack.ts'
const { loggerMock, logged } = vi.hoisted(() => {
  const logged: Array<{ level: string; component: string; message: string }> = [];
  const sink = { log: (level: string, component: string, message: string) => { logged.push({ level, component, message }); } };
  const make = () => ({
    debug: (m: string, d?: unknown) => sink.log('debug', 'test', m),
    info: (m: string, d?: unknown) => sink.log('info', 'test', m),
    warn: (m: string, d?: unknown) => sink.log('warn', 'test', m),
    error: (m: string, d?: unknown) => sink.log('error', 'test', m),
  });
  return { loggerMock: make(), logged };
});
vi.mock('../../../core/logger.ts', () => ({ getLogger: () => loggerMock }));
import { createReplayRecord } from '../../persistence/agent-event-reducer.ts'
import { PI_SUBAGENT_TASK_MAX_CHARS } from '../process/identity-env.ts'
import type { AgentEvent } from '../types.ts'
import { applyIdentityEnvToChildEnv, truncateTaskForEnv } from './child-env.ts'
import { parseSpawnLine, deriveSessionFilePath, findSessionFileByHeaderId, type SdkEvent } from './spawn-event-adapter.ts'
import { createSdkEventTranslator, type SdkTranslatorOpts } from './spawn-event-translator.ts'
import { classificationMatchInputs } from './retry-rules-classification.ts'
import { type TurnBudgetExhaustion } from './turn-limiter.ts'
import { getPiInvocation } from './pi-invocation.ts'
import {
  cleanupStaleStderrLogs,
  DEFAULT_STDERR_KEEP_DAYS,
  DEFAULT_STDERR_MAX_BYTES,
  isPidAlive,
  rotateStderrLogIfNeeded,
  stderrLogPathFor,
  stderrLogPidOf,
  stderrRotationParams,
  PI_STDERR_LOG_PREFIX,
} from './logs/stderr-rotation.ts'

/** 回合收尾两连帧（turn_end + agent_end）单行喂入——metrics 重复块消重收敛。 */
/** 可重试失败馈入（error 帧 + 回合收尾 + auto_retry_start——metrics 重复块消重收敛）。 */
function feedRetryableFailure(
  h: { feed: (line: string) => void },
  errorLine: string,
  opts: { attempt: number; maxAttempts: number; delayMs: number; errorMessage: string },
): void {
  h.feed(errorLine);
  feedRoundEnd(h, { willRetry: true });
  h.feed(JSON.stringify({ type: "auto_retry_start", attempt: opts.attempt, maxAttempts: opts.maxAttempts, delayMs: opts.delayMs, errorMessage: opts.errorMessage }));
}

function feedRoundEnd(h: { feed: (line: string) => void }, opts: { willRetry: boolean; reason?: string }): void {
  h.feed(JSON.stringify({ type: "turn_end" }));
  h.feed(JSON.stringify({ type: "agent_end", willRetry: opts.willRetry, ...(opts.reason !== undefined ? { reason: opts.reason } : {}) }));
}

describe("spawn-run-pump-session-file-fallback", () => {
  /** LC-4 后缀反查目标 sessionId（fixture 文件名 `<ts>_<sessionId>.jsonl` 后缀段）。 */
  const SESSION_ID = "pump-sess";

  let dir: string;

  type LogLevel = string;
  let logs: Array<{ level: LogLevel; component: string; message: string }>;

  beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), "pump-close-"));
    logs = [];
    logs = logged as unknown as typeof logs;
  });

  afterEach(() => {
    logged.length = 0;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 本 run 的日志里含 [sessionfile] 的 warn 文案。 */
  function sessionFileWarnings(): string[] {
    return logs
      .filter((l) => l.level === "warn" && l.message.includes("[sessionfile]"))
      .map((l) => l.message);
  }

  /** LC-4 后缀反查目标 fixture（文件在 sessionDir、名以 _<sessionId>.jsonl 结尾即可命中）。 */
  function writeLc4Fixture(): string {
    const filePath = join(dir, `20260910T010101_${SESSION_ID}.jsonl`);
    fs.writeFileSync(filePath, `${JSON.stringify({ type: "message", id: "e1" })}\n`);
    return filePath;
  }

  /** fake child（PassThrough stdout/stdin + 手动 close/error；precedent: ui-request-queue.test.ts）。 */
  function makeFakeChild(): {
    child: ChildProcess;
    fireClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
    fireError: (err: Error) => void;
  } {
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    const stdin = new PassThrough();
    const child = {
      stdout,
      stdin,
      stderr: null,
      killed: false,
      pid: 4242,
      on: emitter.on.bind(emitter),
      once: emitter.once.bind(emitter),
      removeListener: emitter.removeListener.bind(emitter),
    } as unknown as ChildProcess;
    return {
      child,
      fireClose: (code, signal = null) => {
        emitter.emit("close", code, signal);
        stdout.end();
        stdin.end();
      },
      fireError: (err) => {
        emitter.emit("error", err);
      },
    };
  }

  interface PumpHarness { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    identity: SessionIdentityTracker;
    exitPromise: Promise<number>;
    fireClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
    fireError: (err: Error) => void;
    runEnd: import("./spawn-run-pump.ts").RunEndState;
  }

  /** 装配 close 收尾链（endedCleanly 缺省 true = agent_end 主动终结）。 */
  function wirePump(
    overrides: Partial<SpawnRunCallbacks> = {},
    endedCleanly = true,
  ): PumpHarness {
    const { child, fireClose, fireError } = makeFakeChild();
    const callbacks: SpawnRunCallbacks = {
      onEvent: () => {},
      ...overrides,
    };
    const identity = createSessionIdentityTracker(dir);
    const runEnd: import("./spawn-run-pump.ts").RunEndState = { endedCleanly, bashPendingTaskIds: new Set() };
    const deps: StdoutPumpDeps = {
      child,
      subagentId: "rec-pump-test",
      callbacks,
      identity,
      handleSdkEvent: () => {},
      enqueueUi: () => {},
      stderrTee: undefined,
      runEnd,
    };
    return { identity, exitPromise: wireChildStdoutPump(deps), fireClose, fireError, runEnd };
  }

  describe("close finalizer sessionFile 兜底接线（LC-4 + 仍缺响亮 warn）", () => {
    it("close 时 sessionFile 仍缺：响亮 warn（subagentId + unobtainable + 全路 miss 归因 + 排查指引），run 正常终态", async () => {
      const h = wirePump();

      h.fireClose(0);
      const exitCode = await h.exitPromise;

      expect(exitCode).toBe(0); // resolveExit 必达 + 正常折算
      expect(h.identity.sessionFile).toBeUndefined();
      const warns = sessionFileWarnings();
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain("unobtainable for rec-pump-test");
      expect(warns[0]).toContain("all acquisition paths missed: spawn handshake, late response, LC-4 suffix lookup");
      expect(warns[0]).toContain("record finalized without transcript anchor");
      expect(warns[0]).toContain("Recovery:");
    });

    it("sessionFile 已回填（握手/header 命中）：不产生 [sessionfile] warn", async () => {
      writeLc4Fixture();
      const h = wirePump();
      const known = join(dir, "known-session.jsonl");
      h.identity.applyGetStateFields({ sessionFile: known });

      h.fireClose(0);
      const exitCode = await h.exitPromise;

      expect(exitCode).toBe(0);
      expect(h.identity.sessionFile).toBe(known);
      expect(sessionFileWarnings()).toHaveLength(0);
    });

    it("[U-A5] 宿主回调 onChildStateChanged 抛错：不逃出 close 监听器，resolveExit 必达且 LC-4 兜底链不被跳过", async () => {
      const lc4File = writeLc4Fixture();
      const h = wirePump({
        onChildStateChanged: () => {
          throw new Error("宿主镜像回调抛错（模拟 server 组帧链失败）");
        },
      });
      // sessionId 已知（握手只回 sessionId 的形态）、sessionFile 缺 → close 期 LC-4 反查
      h.identity.applyGetStateFields({ sessionId: SESSION_ID });

      // 原实现：异常从 close 监听器逃出（本行即抛）且 LC-4/resolveExit 双双被跳过 → run 永挂
      h.fireClose(0);
      const exitCode = await h.exitPromise;

      expect(exitCode).toBe(0); // resolveExit 必达 + 正常折算（endedCleanly=true）
      expect(h.identity.sessionFile).toBe(lc4File); // LC-4 反查仍执行（必达区）
      expect(sessionFileWarnings()).toHaveLength(0); // LC-4 命中 → 无 unobtainable warn
      // 降级留痕（非 [sessionfile] 前缀，不经过 sessionFileWarnings）
      const allWarnText = logs.filter((l) => l.level === "warn").map((l) => l.message);
      expect(allWarnText.some((w) => w.includes("close finalizer step 'reportChildExited' failed for rec-pump-test"))).toBe(true);
    });

    it("[sessionFile 发起即已知] 显式路径初值：header 派生不覆写、get_state 同值不重写、close 不 warn", async () => {
      const explicit = join(dir, "sa-explicit.jsonl");
      const { child, fireClose } = makeFakeChild();
      const callbacks: SpawnRunCallbacks = { onEvent: () => {} };
      const identity = createSessionIdentityTracker(dir, undefined, explicit);
      const runEnd: import("./spawn-run-pump.ts").RunEndState = { endedCleanly: true, bashPendingTaskIds: new Set() };
      const exitPromise = wireChildStdoutPump({
        child,
        subagentId: "rec-pump-explicit",
        callbacks,
        identity,
        handleSdkEvent: () => {},
        enqueueUi: () => {},
        stderrTee: undefined,
        runEnd,
      });
      identity.noteHeader({ type: "session", id: "hdr-1", timestamp: "2026-09-10T01:02:03.000Z", cwd: "/tmp/x" });
      expect(identity.sessionFile).toBe(explicit);
      identity.applyGetStateFields({ sessionId: "hdr-1", sessionFile: explicit });

      fireClose(0);
      await exitPromise;
      expect(identity.sessionFile).toBe(explicit);
      expect(sessionFileWarnings()).toHaveLength(0);
    });

    it("agent_end 未置位（信号退出）：退出码按 POSIX 128+signo 折算（SIGTERM=143），warn 步骤不改变退出码口径", async () => {
      const h = wirePump({}, false);

      h.fireClose(null, "SIGTERM");
      const exitCode = await h.exitPromise;

      // SIGTERM=15 → 128+15=143（batch A：bare 128 误导 crash triage）
      expect(exitCode).toBe(143);
      expect(h.identity.sessionFile).toBeUndefined();
      expect(sessionFileWarnings()).toHaveLength(1); // 仍缺 → warn 照发（口径与 128+signo 并存）
    });
  });

  describe("child error 事件收尾（spawn 失败形态，F4）", () => {
    /** ENOENT 形态的 fake error（Node spawn 失败的 error 事件等价物）。 */
    const enoentError = (): Error =>
      Object.assign(new Error("spawn /nonexistent/pi ENOENT"), { code: "ENOENT" });

    it("spawn 'error'（典型 ENOENT）：失败码 127 收尾 + 错误快照落 runEnd，绝不伪成功", async () => {
      const h = wirePump({}, false);

      h.fireError(enoentError());
      const exitCode = await h.exitPromise;

      // 子进程从未运行 → 失败终态（127）；(null,null) 的 0 折算（伪成功）已根除
      expect(exitCode).toBe(127);
      expect(h.runEnd.childErrorMessage).toContain("ENOENT");
      // 清理链照走（U-A5）：无身份可回填 → sessionFile 全 miss warn 照发
      expect(h.identity.sessionFile).toBeUndefined();
      expect(sessionFileWarnings().length).toBeGreaterThanOrEqual(1);
    });

    it("error 先达 + 真实 close(-2, null) 迟到再达（Node ENOENT 实测时序）：终态仍 127", async () => {
      const h = wirePump({}, false);

      h.fireError(enoentError());
      // 真实 close 携 negated errno（code=-2）；promise 已按失败口径 settle，
      // close 参数不得经 0 折算改写终态（close finalizer 各步骤幂等重跑无害）
      h.fireClose(-2, null);
      const exitCode = await h.exitPromise;

      expect(exitCode).toBe(127);
    });

    it("endedCleanly 已置位且无 error：口径不变（回归锚，agent_end 主动 kill 仍 0）", async () => {
      const h = wirePump({}, true);

      h.fireClose(null, "SIGTERM"); // agent_end 后 killChain 的 SIGTERM close
      const exitCode = await h.exitPromise;

      expect(exitCode).toBe(0);
      expect(h.runEnd.childErrorMessage).toBeUndefined();
    });
  });
});

// ======== 来源：spawn-runner-prompt-ack.test.ts ========
describe("spawn-runner-prompt-ack", () => {
  /**
   * 注入窗（真机 30s 不可等）。S7 用真实时钟验证窗口必须到期；S7b/S8b 的窗口由测试
   * 时钟冻结到 pi 就绪后（见文件头 [确定性]）——窗口值不变，变的是起算点。
   * 窗值是被测参数而非语义常量：50ms 已足够区分「窗口到期」与「立即失败」两类
   * 时序形态（S7 断言 elapsed < 窗×10、错误文案引用注入值），round6 慢用例治理
   * 自 300ms 收紧；S8b 的 fake pi 延迟（100ms）保持 > 窗 的相对关系。
   */
  const ACK_WINDOW_MS = 50;

  /**
 * [m-pi-2 / S9] 立即失败用例的注入窗（拉大只为区分「立即失败」与「等窗口超时」：
 * 失败路径在 prompt 写入同 tick 结算，实测远小于窗；若接线退化为等窗口，elapsed
 * 会 ≥ 窗值或错误文案变成 timeout）。
 */
  const S9_WINDOW_MS = 5_000;

  /** fake pi 脚本：stdin JSONL 命令 → stdout JSONL（M2 故障注入形态）。 */
  const FAKE_PI_SCRIPT = `
import readline from "node:readline";

const mode = process.env.FAKE_PI_MODE ?? "success";

const send = (obj) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };

const SESSION_ID = "fake-ack-sess";

const rl = readline.createInterface({ input: process.stdin });

rl.on("line", (line) => {
  let msg;

  try { msg = JSON.parse(line); } catch { return; }

  if (msg.type === "get_state") {
    if (mode === "silent") return; // S7：对一切命令完全零输出
    send({ type: "response", command: "get_state", success: true, id: msg.id,
      data: { sessionFile: "/tmp/fake-ack/20260910T010101_" + SESSION_ID + ".jsonl", sessionId: SESSION_ID,
        model: { provider: "prov-stamp", id: "effective-from-state" } } });

    return;

  }

  if (msg.type !== "prompt") return;

  if (mode === "silent") return;

  if (mode === "get-state-only") {
    // S8b：get_state 已应答、prompt response 延迟（100ms > 注入窗 50ms）
    setTimeout(() => {
      send({ type: "response", command: "prompt", success: true, id: msg.id, data: { disposition: "started" } });

      send({ type: "message_end", message: { stopReason: "stop" } });

      send({ type: "agent_end", willRetry: false, reason: "end_turn" });

      send({ type: "agent_settled" });

    }, 100);

    return;

  }

  if (mode === "reject-prompt") {
    send({ type: "response", command: "prompt", success: false, id: msg.id, error: "provider quota exceeded (fake)" });

    return;

  }

  if (mode === "echo-task-env") {
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: process.env.PI_SUBAGENT_TASK ?? "<env-absent>" } });

    send({ type: "message_end", message: { stopReason: "stop" } });

    send({ type: "agent_end", willRetry: false, reason: "end_turn" });

    send({ type: "agent_settled" });

    return;

  }

});

if (mode === "silent") { setInterval(() => {}, 1000); } // 零输出形态：不退出，等引擎杀链
`;

  type Harness = {
    rootDir: string;
    sessionDir: string;
    events: AgentEvent[];
    deltas: string[];
    stateChanges: Array<{ pid: number; state: string; killed: boolean; exitCode?: number; signal?: string }>;
    argv1Saved: string;
  }

  function makeHarness(mode: string): Harness {
    const rootDir = fs.mkdtempSync(join(tmpdir(), "pi-cli-ack-test-"));
    const sessionDir = join(rootDir, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(join(rootDir, "cli.js"), FAKE_PI_SCRIPT); // pi 入口白名单词形（分支 1 资格）
    process.env.FAKE_PI_MODE = mode;
    const argv1Saved = process.argv[1] ?? "";
    process.argv[1] = join(rootDir, "cli.js"); // getPiInvocation 分支 1：node <pi 入口>
    return { rootDir, sessionDir, events: [], deltas: [], stateChanges: [], argv1Saved };
  }

  function restoreHarness(h: Harness): void {
    process.argv[1] = h.argv1Saved;
    delete process.env.FAKE_PI_MODE;
    fs.rmSync(h.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }

  function callbacksOf(h: Harness, overrides: Partial<SpawnRunCallbacks> = {}): SpawnRunCallbacks {
    return {
      onEvent: (e) => h.events.push(e),
      onDelta: (d) => h.deltas.push(d),
      onChildStateChanged: (p) => h.stateChanges.push(p),
      ...overrides,
    };
  }

  const baseParams = (h: Harness, overrides: Partial<SpawnRunParams> = {}): SpawnRunParams => ({
    subagentId: "rec-ack-1",
    task: "integrate me",
    agent: "ack-agent",
    model: "prov/model-1",
    sessionDir: h.sessionDir,
    cwd: h.rootDir,
    ...overrides,
  });

  /** [已退役] 原「注入短 ack 窗」随零输出看门狗删除变 no-op（调用点保留 = 用例结构稳定）。 */
  function injectAckWindow(_windowMs: number = ACK_WINDOW_MS): () => void {
    return () => {};
  }

  /** 让出一回合 libuv 事件循环（真实 setImmediate——不受 vi 测试时钟接管）。 */
  function nextImmediate(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  /** 等待谓词成立（kill 链/收尾异步面）。 */
  async function waitFor(pred: () => boolean, timeoutMs = 4000): Promise<void> {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  afterEach(async () => {
    // 防御：正向用例的测试时钟异常退出时不得泄漏到后续用例（S7 用真实时钟验证窗口到期）。
    vi.useRealTimers();
    await activeRegistry.killAll();
  });
  describe("S7b pi 拒绝 prompt → 立即 engine_prompt_rejected（不等窗口、不误报 not_delivered）", () => {
    it("success:false response → 立即失败，错误含 pi error 文本，分型独立", async () => {
      const h = makeHarness("reject-prompt");
      try {
        const result: SpawnRunResult = await runSpawnOnce(baseParams(h), callbacksOf(h), activeRegistry);

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/^engine_prompt_rejected:/);
        expect(result.error).toContain("provider quota exceeded (fake)"); // pi error 文本在 detail
        expect(result.error).not.toContain("engine_prompt_not_delivered"); // 分型防误诊
        expect(result.failureKind).toBe("unknown");
        const errorEvents = h.events.filter((e) => e.type === "error");
        expect(errorEvents).toHaveLength(1);
      } finally {
        restoreHarness(h);
      }
    });
  });

  it("生效模型 stamp 只取 get_state 回读生效值而非 params.model 意图（onStateAnswer 写点接线）", async () => {
    const h = makeHarness("echo-task-env");
    try {
      const result: SpawnRunResult = await runSpawnOnce(
        baseParams(h, { subagentId: "sa-stamp-seed-it", model: "prov/requested-intent" }),
        callbacksOf(h),
        activeRegistry,
      );
      expect(result.success).toBe(true);
      expect(getSubagentModelStamp("sa-stamp-seed-it")).toBe("prov-stamp/effective-from-state");
    } finally {
      restoreHarness(h);
    }
  });

  //（原 S8b 有应答但 prompt response 延迟 → 活性取消计时器零误杀」
  // describe 已随零输出看门狗删除——延迟 response 到达按 acked 正常结算，无计时器
  // 可取消，语义恒成立不再需要用例。）

  // ============================================================
  // [m-pi-2 / S9] stdin 不可用 / EPIPE → 立即失败（run 级装配接线）
  // ============================================================
  // 组件半面（stdin-writer 的 delivered:false/throw、prompt-ack 的 failNow）已有覆盖，
  // 但 `if (!sent.delivered) failNow` 与 catch-EPIPE 两条装配分支此前无 run 级用例
  // 执行——删掉/改错分支不会红。驱动方式：onChildSpawned（prompt 写入前同步触发）
  // 拿到活跃子进程 stdin 注入故障；fake pi 用 silent 形态（读 stdin 但零输出、
  // setInterval 保活），确保失败由 failNow + SIGKILL 收割而非自然退出。

  describe("S9 stdin 不可用 → delivered:false → 立即 engine_prompt_not_delivered（不等窗口）", () => {
    it("spawn 后销毁 stdin → failNow(stdin-unavailable)：错误前缀 + SIGKILL + error 事件 1 条", async () => {
      const h = makeHarness("silent");
      const restoreWindow = injectAckWindow(S9_WINDOW_MS);
      try {
        const startedAt = Date.now();
        const result: SpawnRunResult = await runSpawnOnce(
          baseParams(h),
          callbacksOf(h, {
            onChildSpawned: (_pid, subagentId) => {
              // prompt 写入前拿到活跃子进程（registry.register 先于本回调）
              const stdin = activeRegistry.get(subagentId)?.stdin;
              if (stdin === null || stdin === undefined) {
                throw new Error("S9 harness: active child stdin missing");
              }
              stdin.destroy();
            },
          }),
          activeRegistry,
        );
        const elapsed = Date.now() - startedAt;

        // 立即失败：远小于注入窗（若退化为等窗口，错误文案会变成 timeout）
        expect(elapsed).toBeLessThan(S9_WINDOW_MS);
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/^engine_prompt_not_delivered:/);
        expect(result.error).toContain("stdin-unavailable");
        expect(result.error).not.toContain("zero stdout after prompt write"); // 非 timeout 形态
        expect(result.failureKind).toBe("unknown");

        await waitFor(() => h.stateChanges.some((s) => s.state === "exited"));
        const exited = h.stateChanges.find((s) => s.state === "exited");
        expect(exited).toMatchObject({ killed: true, signal: "SIGKILL" });
        const errorEvents = h.events.filter((e) => e.type === "error");
        expect(errorEvents).toHaveLength(1);
        expect((errorEvents[0] as { message: string }).message).toMatch(/^engine_prompt_not_delivered:/);
      } finally {
        restoreWindow();
        restoreHarness(h);
      }
    });
  });

  describe("S9 prompt 写入 EPIPE → catch → failNow(epipe)（不等窗口、不误报 timeout）", () => {
    it("stdin.write 抛 EPIPE（仅 prompt 帧）→ engine_prompt_not_delivered 含 epipe + SIGKILL", async () => {
      const h = makeHarness("silent");
      const restoreWindow = injectAckWindow(S9_WINDOW_MS);
      try {
        const startedAt = Date.now();
        const result: SpawnRunResult = await runSpawnOnce(
          baseParams(h),
          callbacksOf(h, {
            onChildSpawned: (_pid, subagentId) => {
              const stdin = activeRegistry.get(subagentId)?.stdin;
              if (stdin === null || stdin === undefined) {
                throw new Error("S9 harness: active child stdin missing");
              }
              const originalWrite = stdin.write.bind(stdin);
              stdin.write = ((chunk: string) => {
                // get_state 握手照常写入；只让 prompt 帧抛 EPIPE（模拟管道已断）
                if (chunk.includes('"type":"prompt"')) {
                  throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
                }
                return originalWrite(chunk);
              }) as typeof stdin.write;
            },
          }),
          activeRegistry,
        );
        const elapsed = Date.now() - startedAt;

        expect(elapsed).toBeLessThan(S9_WINDOW_MS);
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/^engine_prompt_not_delivered:/);
        expect(result.error).toContain("epipe");
        expect(result.error).toContain("EPIPE on stdin write"); // writeStdinLine 的 throw 文案
        expect(result.error).not.toContain("zero stdout after prompt write"); // 非 timeout 形态
        expect(result.failureKind).toBe("unknown");

        await waitFor(() => h.stateChanges.some((s) => s.state === "exited"));
        const exited = h.stateChanges.find((s) => s.state === "exited");
        expect(exited).toMatchObject({ killed: true, signal: "SIGKILL" });
        const errorEvents = h.events.filter((e) => e.type === "error");
        expect(errorEvents).toHaveLength(1);
        expect((errorEvents[0] as { message: string }).message).toMatch(/^engine_prompt_not_delivered:/);
      } finally {
        restoreWindow();
        restoreHarness(h);
      }
    });
  });

  // ============================================================
  // [M1 D2] PI_SUBAGENT_TASK 写入点截断
  // ============================================================

  describe("truncateTaskForEnv（写入点截断纯函数面）", () => {
    it("短任务 / 恰好 2000 字符 → 原样（无标记）", () => {
      expect(truncateTaskForEnv("short task")).toBe("short task");
      expect(truncateTaskForEnv("y".repeat(PI_SUBAGENT_TASK_MAX_CHARS))).toBe("y".repeat(PI_SUBAGENT_TASK_MAX_CHARS));
    });

    it("超限 ASCII → 前 2000 字符 + 标记文案（N = 被截字符数）", () => {
      const task = `${"a".repeat(2001)}tail`;
      expect(truncateTaskForEnv(task)).toBe(`${"a".repeat(2000)}…[truncated ${task.length - 2000} chars]`);
    });

    it("CJK 多字节整字符截断（UTF-16 码元边界 = BMP 整字符，不产残字）", () => {
      const task = "あ".repeat(2500);
      const out = truncateTaskForEnv(task);
      expect(out).toBe(`${"あ".repeat(2000)}…[truncated 500 chars]`);
      expect(out).not.toMatch(/[\uD800-\uDFFF]/); // 无代理对残片
    });

    it("边界劈在 astral 字符（emoji 代理对）→ 回退一个码元，env 值无孤立代理（不劈半）", () => {
      const task = `${"x".repeat(1999)}😀tail`;
      const out = truncateTaskForEnv(task);
      // 边界本应劈在 😀 的高低代理之间（keep=2000）→ 回退到 1999，emoji 整体被截
      expect(out).toBe(`${"x".repeat(1999)}…[truncated ${task.length - 1999} chars]`);
      expect(out).not.toMatch(/[\uD800-\uDFFF]/); // 无孤立高低代理（execve UTF-8 编码安全）
    });
  });

  describe("applyIdentityEnvToChildEnv × 截断（装配面）", () => {
    it("identity env 的 task 键写截断值（env 读取点消费方零改动的前提 = 值自含标记）", () => {
      const childEnv: Record<string, string> = {};
      applyIdentityEnvToChildEnv(
        childEnv,
        { subagentId: "rec-1", agent: "agent-a", task: "z".repeat(3000), cwd: "/w" },
        {},
      );
      expect(childEnv.PI_SUBAGENT_TASK).toBe(`${"z".repeat(2000)}…[truncated 1000 chars]`);
      expect(childEnv.PI_SUBAGENT_AGENT).toBe("agent-a");
    });
  });

  describe("M1 D2 截断 × 真实 spawn env 接线（echo-task-env）", () => {
    it("子 pi 实际收到的 PI_SUBAGENT_TASK env = 截断值 + 标记（经 text_delta 回显断言）", async () => {
      const h = makeHarness("echo-task-env");
      try {
        const task = `${"x".repeat(1999)}😀tail`; // 边界 astral 形态（同单测用例）
        const result: SpawnRunResult = await runSpawnOnce(baseParams(h, { task }), callbacksOf(h), activeRegistry);

        expect(result.success).toBe(true);
        const expected = `${"x".repeat(1999)}…[truncated ${task.length - 1999} chars]`;
        expect(result.content).toBe(expected); // 子进程 env 实测值 = 截断投影
        expect(result.content).not.toMatch(/[\uD800-\uDFFF]/);
      } finally {
        restoreHarness(h);
      }
    });
  });
});

// ======== 来源：spawn-event-adapter.test.ts（round5-G C01 产物，四节原样搬入） ========

// ======== 来源：golden-replay.test.ts ========
describe("golden-replay", () => {
  interface PiGoldenFile { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    events: Array<{ type: string; delta?: string; usage?: Record<string, number> }>;
    content: string;
  }

  const golden = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "__golden__", "pi-golden-events.json"), "utf8"),
  ) as PiGoldenFile;

  describe("pi 引擎层 golden（__golden__/pi-golden-events.json）", () => {
    it("产出不变量：终态唯一 turn_end、message_end 在其前、text_delta 拼接 === content（byte 级）", () => {
      const events = golden.events;
      const nonError = events.filter((e) => e.type !== "error");
      expect(nonError[nonError.length - 1]?.type).toBe("turn_end");
      const lastTurnEnd = events.map((e) => e.type).lastIndexOf("turn_end");
      expect(events.slice(0, lastTurnEnd).some((e) => e.type === "message_end")).toBe(true);

      const joined = events.filter((e) => e.type === "text_delta").map((e) => e.delta ?? "").join("");
      expect(Buffer.from(joined, "utf8").toString("hex")).toBe(
        Buffer.from(golden.content, "utf8").toString("hex"),
      );
    });

    it("message_end.usage 出现时为完整四项有限数", () => {
      for (const ev of golden.events) {
        if (ev.type !== "message_end" || ev.usage === undefined) continue;
        for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
          expect(Number.isFinite(ev.usage[key])).toBe(true);
        }
      }
    });

    it("parseSpawnLine 回归：实录行形态（header/事件行）识别不漂移", () => {
      const header = parseSpawnLine(
        JSON.stringify({ type: "session", id: "sess-pi-golden", timestamp: "2026-08-25T01:00:00.000Z", cwd: "/tmp" }),
      );
      expect(header?.kind).toBe("header");

      const toolLine = parseSpawnLine(
        JSON.stringify({ type: "tool_execution_start", toolName: "bash", toolCallId: "c1", args: { command: "ls" } }),
      );
      expect(toolLine?.kind).toBe("event");

      const turnEnd = parseSpawnLine(JSON.stringify({ type: "turn_end" }));
      expect(turnEnd?.kind).toBe("event");
    });
  });
});

// ======== 来源：spawn-event-adapter-rpc.test.ts ========
describe("spawn-event-adapter-rpc", () => {
  // ── Pi 原生协议样本构造（来源：rpc-types.ts L230-265 真实类型） ──────────
  // 10 种 method，全部 {type:"extension_ui_request", id, method, ...平铺字段}。
  // 注意：无 jsonrpc 字段、无 params 包裹、method 在顶层（非 method:"extension_ui_request"）。

  function piLine(methodFields: Record<string, unknown>): string {
    return JSON.stringify({ type: "extension_ui_request", id: "req-001", ...methodFields });
  }

  /** 判别收窄辅助：string-fallback 变体（method: string）使 !== 收窄失效，
   *  用 Extract 条件类型（可赋值方向）精确取变体。 */
  function asVariant<M extends string>(
    req: import("./spawn-event-adapter.ts").ExtensionUiRequest,
    method: M,
  ): Extract<import("./spawn-event-adapter.ts").ExtensionUiRequest, { method: M }> {
    if (req.method !== method) throw new Error(`request.method 应为 ${method}`);
    return req as Extract<import("./spawn-event-adapter.ts").ExtensionUiRequest, { method: M }>;
  }

  describe("parseSpawnLine — 10 种 method 真实样本分类（Pi 原生格式）", () => {
    describe("dialog 类（select/confirm/input/editor）", () => {
      it("select → kind=extension_ui_request + request.method=select + title/options 平铺", () => {
        const result = parseSpawnLine(piLine({
          method: "select", title: "Pick one", options: ["a", "b"], timeout: 30000,
        }));
        expect(result?.kind).toBe("extension_ui_request");
        if (result?.kind !== "extension_ui_request") return;
        expect(result.id).toBe("req-001");
        const req = asVariant(result.request, "select");
      });

      it("confirm → request.method=confirm + title/message 平铺", () => {
        const result = parseSpawnLine(piLine({
          method: "confirm", title: "Sure?", message: "Proceed?", timeout: 10000,
        }));
        expect(result?.kind).toBe("extension_ui_request");
        if (result?.kind !== "extension_ui_request") return;
        const req = asVariant(result.request, "confirm");
      });

      it("input → request.method=input + title + placeholder", () => {
        const result = parseSpawnLine(piLine({
          method: "input", title: "Name", placeholder: "type here",
        }));
        expect(result?.kind).toBe("extension_ui_request");
        if (result?.kind !== "extension_ui_request") return;
        const req = asVariant(result.request, "input");
      });

      it("editor → request.method=editor + title + prefill", () => {
        const result = parseSpawnLine(piLine({
          method: "editor", title: "Edit", prefill: "initial text",
        }));
        expect(result?.kind).toBe("extension_ui_request");
        if (result?.kind !== "extension_ui_request") return;
        const req = asVariant(result.request, "editor");
      });
    });

    describe("fire-and-forget 类（notify/setStatus/setWidget/setTitle/set_editor_text）", () => {
      it("notify → request.method=notify + message + notifyType", () => {
        const result = parseSpawnLine(piLine({
          method: "notify", message: "hi", notifyType: "info",
        }));
        expect(result?.kind).toBe("extension_ui_request");
        if (result?.kind !== "extension_ui_request") return;
        const req = asVariant(result.request, "notify");
      });

      it("setStatus → request.method=setStatus + statusKey/statusText", () => {
        const result = parseSpawnLine(piLine({
          method: "setStatus", statusKey: "k", statusText: "running",
        }));
        expect(result?.kind).toBe("extension_ui_request");
        if (result?.kind !== "extension_ui_request") return;
        const req = asVariant(result.request, "setStatus");
        expect(req.statusKey).toBe("k");
      });

      it("setWidget → request.method=setWidget + widgetKey/widgetLines/widgetPlacement", () => {
        const result = parseSpawnLine(piLine({
          method: "setWidget", widgetKey: "w1",
          widgetLines: ["line1"], widgetPlacement: "aboveEditor",
        }));
        expect(result?.kind).toBe("extension_ui_request");
        if (result?.kind !== "extension_ui_request") return;
        const req = asVariant(result.request, "setWidget");
        expect(req.widgetKey).toBe("w1");
        expect(req.widgetPlacement).toBe("aboveEditor");
      });

      it("setTitle → request.method=setTitle + title", () => {
        const result = parseSpawnLine(piLine({ method: "setTitle", title: "My Title" }));
        expect(result?.kind).toBe("extension_ui_request");
        if (result?.kind !== "extension_ui_request") return;
        const req = asVariant(result.request, "setTitle");
        expect(req.title).toBe("My Title");
      });

      it("set_editor_text → request.method=set_editor_text + text", () => {
        const result = parseSpawnLine(piLine({ method: "set_editor_text", text: "body" }));
        expect(result?.kind).toBe("extension_ui_request");
        if (result?.kind !== "extension_ui_request") return;
        const req = asVariant(result.request, "set_editor_text");
      });
    });
  });

  describe("parseSpawnLine — 旧 JSON-RPC 2.0 格式不再被识别（检查已删）", () => {
    it("jsonrpc+method:extension_ui_request+params 旧格式 → 不归类为 extension_ui_request", () => {
      // 旧格式（错误假设）：会被识别为 event 或 invalid，因为新检查不认 jsonrpc
      const oldFormat = JSON.stringify({
        jsonrpc: "2.0", id: "x", method: "extension_ui_request", params: { foo: "bar" },
      });
      const result = parseSpawnLine(oldFormat);
      // 旧格式的 method 字段值是 "extension_ui_request"，无 type 字段 → invalid
      // （这是有意的：强制对齐 Pi 原生格式）
      expect(result?.kind).not.toBe("extension_ui_request");
    });
  });

  describe("parseSpawnLine — 判定顺序：isExtensionUiRequest 先于 event 分支", () => {
    it("extension_ui_request 不被 typeof obj.type===string 吞为 event", () => {
      // 关键 bug：extension_ui_request 有 type 字段，若 event 分支在前会被当 event
      const result = parseSpawnLine(piLine({ method: "notify", message: "x" }));
      // 必须是 extension_ui_request，不能是 event
      expect(result?.kind).toBe("extension_ui_request");
      expect(result?.kind).not.toBe("event");
    });
  });

  describe("parseSpawnLine — RPC response（isRpcResponse 重写，SR-1 根因 1b）", () => {
    it("Pi response 格式 {type:response, command, success} → kind=response", () => {
      const result = parseSpawnLine(JSON.stringify({
        type: "response", id: "r1", command: "run_tool", success: true,
      }));
      expect(result?.kind).toBe("response");
      if (result?.kind !== "response") return;
      expect(result.id).toBe("r1");
      expect(result.command).toBe("run_tool");
      expect(result.success).toBe(true);
    });

    it("Pi response 失败 {type:response, command, success:false, error}", () => {
      const result = parseSpawnLine(JSON.stringify({
        type: "response", command: "run_tool", success: false, error: "boom",
      }));
      expect(result?.kind).toBe("response");
      if (result?.kind !== "response") return;
      expect(result.success).toBe(false);
      expect(result.error).toBe("boom");
    });

    it("response 含 data 字段 → 保留", () => {
      const result = parseSpawnLine(JSON.stringify({
        type: "response", command: "read", success: true, data: { out: 42 },
      }));
      expect(result?.kind).toBe("response");
      if (result?.kind !== "response") return;
      expect(result.data).toEqual({ out: 42 });
    });

    it("旧 JSON-RPC 2.0 response（jsonrpc+id+result）→ 不再归类为 response", () => {
      const oldRpc = JSON.stringify({
        jsonrpc: "2.0", id: "x", result: { answers: [] },
      });
      const result = parseSpawnLine(oldRpc);
      expect(result?.kind).not.toBe("response");
    });
  });
});

// ======== 来源：spawn-event-adapter.test.ts ========
describe("spawn-event-adapter", () => {
  describe("parseSpawnLine", () => {
    describe("空白行", () => {
      it("空字符串返回 null", () => {
        expect(parseSpawnLine("")).toBeNull();
      });

      it("纯空白返回 null", () => {
        expect(parseSpawnLine("   ")).toBeNull();
        expect(parseSpawnLine("\t\t")).toBeNull();
      });
    });

    describe("header 行", () => {
      it("type=session + id 识别为 header", () => {
        const line = JSON.stringify({
          type: "session",
          id: "abc-123",
          timestamp: "2026-07-03T12:00:00.000Z",
          cwd: "/home/user/project",
        });
        const result = parseSpawnLine(line);
        expect(result?.kind).toBe("header");
        if (result?.kind === "header") {
          expect(result.header.id).toBe("abc-123");
          expect(result.header.cwd).toBe("/home/user/project");
        }
      });

      it("header 含 parentSession + version", () => {
        const line = JSON.stringify({
          type: "session",
          id: "child-456",
          timestamp: "2026-07-03T12:00:00.000Z",
          cwd: "/home/user/project",
          parentSession: "parent-789",
          version: 2,
        });
        const result = parseSpawnLine(line);
        expect(result?.kind).toBe("header");
        if (result?.kind === "header") {
          expect(result.header.parentSession).toBe("parent-789");
          expect(result.header.version).toBe(2);
        }
      });
    });

    describe("事件行", () => {
      it("tool_execution_start 识别为 event", () => {
        const line = JSON.stringify({
          type: "tool_execution_start",
          toolName: "bash",
          toolCallId: "call-1",
          args: { command: "ls" },
        });
        const result = parseSpawnLine(line);
        expect(result?.kind).toBe("event");
        if (result?.kind === "event") {
          expect(result.event.type).toBe("tool_execution_start");
          expect(result.event.toolName).toBe("bash");
        }
      });

      it("message_end 识别为 event", () => {
        const line = JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            usage: { input: 100, output: 50 },
          },
        });
        const result = parseSpawnLine(line);
        expect(result?.kind).toBe("event");
        if (result?.kind === "event") {
          expect(result.event.type).toBe("message_end");
        }
      });

      it("turn_end 识别为 event", () => {
        const result = parseSpawnLine(JSON.stringify({ type: "turn_end" }));
        expect(result?.kind).toBe("event");
      });

      it("未知 type 仍识别为 event（schema 校验由调用方）", () => {
        const result = parseSpawnLine(JSON.stringify({ type: "some_future_event" }));
        expect(result?.kind).toBe("event");
      });
    });

    describe("invalid 行", () => {
      it("非 JSON 返回 invalid", () => {
        const result = parseSpawnLine("not json at all");
        expect(result?.kind).toBe("invalid");
        if (result?.kind === "invalid") {
          expect(result.raw).toBe("not json at all");
          expect(result.error).toBeTruthy();
        }
      });

      it("JSON 但无 type 字段返回 invalid", () => {
        const result = parseSpawnLine(JSON.stringify({ foo: "bar" }));
        expect(result?.kind).toBe("invalid");
        if (result?.kind === "invalid") {
          expect(result.error).toContain("type");
        }
      });

      it("JSON 但 type 非 string 返回 invalid", () => {
        const result = parseSpawnLine(JSON.stringify({ type: 123 }));
        expect(result?.kind).toBe("invalid");
      });

      it("JSON null 返回 invalid", () => {
        const result = parseSpawnLine("null");
        expect(result?.kind).toBe("invalid");
      });
    });
  });

  describe("deriveSessionFilePath", () => {
    it("拼接 sessionDir + fileTimestamp(冒号点转连字符) + id", () => {
      const header = {
        type: "session" as const,
        id: "abc-123",
        timestamp: "2026-07-03T12:00:00.000Z",
        cwd: "/proj",
      };
      const path = deriveSessionFilePath(header, "/sessions/dir");
      // fileTimestamp = timestamp.replace(/[:.]/g, "-") = "2026-07-03T12-00-00-000Z"
      expect(path).toBe("/sessions/dir/2026-07-03T12-00-00-000Z_abc-123.jsonl");
    });
  });

  describe("findSessionFileByHeaderId", () => {
    it("sessionId 后缀匹配返回实际文件路径", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-adapter-test-"));
      const expectedFile = path.join(tmpDir, "2026-07-03T12-00-00-000Z_sid-456.jsonl");
      fs.writeFileSync(expectedFile, "{}");
      const result = findSessionFileByHeaderId(tmpDir, "sid-456");
      expect(result).toBe(expectedFile);
      fs.rmSync(tmpDir, { recursive: true, maxRetries: 5, retryDelay: 20 });
    });

    it("无匹配返回 undefined", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-adapter-test-"));
      const result = findSessionFileByHeaderId(tmpDir, "nonexistent");
      expect(result).toBeUndefined();
      fs.rmSync(tmpDir, { recursive: true, maxRetries: 5, retryDelay: 20 });
    });

    it("目录不存在返回 undefined（不抛错）", () => {
      const result = findSessionFileByHeaderId("/nonexistent/path/foo", "sid");
      expect(result).toBeUndefined();
    });
  });
});

// ======== 来源：spawn-event-translator.test.ts ========
describe("spawn-event-translator", () => {
  /**
   * 实装 pi 0.84.4 rpc 形态的原始 stdout 行（agent-loop emit → agent-session _emit →
   * rpc-mode output(toJsonEvent(event)) → JSON 行；字段与 dist 逐字对齐）。
   */
  function toolUpdateLine(partialText = "partial build output line 1"): string {
    return JSON.stringify({
      type: "tool_execution_update",
      toolCallId: "call_bash_1",
      toolName: "bash",
      args: { command: "npm run build" },
      partialResult: { content: [{ type: "text", text: partialText }], details: null },
    });
  }

  /** 走真实「stdout 行 → parseSpawnLine → SdkEvent」链（到达形态不在本文件另设包装）。 */
  function parseEventLine(line: string): SdkEvent {
    const parsed = parseSpawnLine(line);
    if (parsed === null || parsed.kind !== "event") {
      throw new Error(`expected kind=event, got: ${JSON.stringify(parsed)}`);
    }
    return parsed.event;
  }

  interface Harness { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
    record: ReturnType<typeof createReplayRecord>;
    events: AgentEvent[];
    deltas: string[];
    feed: (line: string) => void;
  }

  function makeHarness(overrides: Partial<SdkTranslatorOpts> = {}): Harness {
    const record = createReplayRecord();
    const events: AgentEvent[] = [];
    const deltas: string[] = [];
    const translator = createSdkEventTranslator(record, {
      onEvent: (e) => events.push(e),
      onDelta: (d) => deltas.push(d),
      abort: () => {},
      ...overrides,
    });
    return { record, events, deltas, feed: (line) => translator(parseEventLine(line)) };
  }

  /** 活性信号 = 第一类 activity 变体（纯活性信号，见 spawn-event-translator 载体注释）。 */
  const ACTIVITY_EVENT: AgentEvent = { type: "activity" };

  describe("[U-A6] tool_execution_update 到达形态与活性信号", () => {
    it("到达形态核实：rpc 行经 parseSpawnLine 归 SdkEvent（kind=event），字段形状与 pi dist 对齐", () => {
      const parsed = parseSpawnLine(toolUpdateLine());

      expect(parsed?.kind).toBe("event");
      if (parsed?.kind !== "event") throw new Error("unreachable");
      expect(parsed.event.type).toBe("tool_execution_update");
      expect(parsed.event.toolCallId).toBe("call_bash_1");
      expect(parsed.event.toolName).toBe("bash");
      // partialResult 是 pi 的增量快照（bash 为累积输出，非切片）——本修复不消费其内容
      expect(parsed.event.partialResult).toMatchObject({
        content: [{ type: "text", text: "partial build output line 1" }],
      });
    });

    it("活性信号：onEvent 收到（core 刷新面消费）；onDelta 不收（硬约束① 不污染正文槽）", () => {
      const h = makeHarness();
      h.feed(toolUpdateLine());

      expect(h.events).toEqual([ACTIVITY_EVENT]);
      expect(h.deltas).toEqual([]); // 工具输出绝不进 text_delta/onDelta 通道
    });

    it("不污染聊天记录：活性信号对子代理零写入（无正文/思考/工具条目/错误）", () => {
      const h = makeHarness();
      h.feed(JSON.stringify({ type: "tool_execution_start", toolCallId: "call_bash_1", toolName: "bash" }));
      h.feed(toolUpdateLine());

      // tool_start 是唯一写记录的来源；活性信号不得追加任何字段
      expect(h.record.turns).toHaveLength(1);
      expect(h.record.turns[0]).toMatchObject({ text: "", thinking: "", toolCalls: [{ toolName: "bash" }] });
      expect(h.record.lastError).toBeUndefined();
      expect(h.record.totalTokens).toBe(0);
      expect(h.record.turnCount).toBe(0);
      // 工具输出文本不出现在子代理的任何字段（取证：整条子代理序列化后不含输出）
      expect(JSON.stringify(h.record)).not.toContain("partial build output");
    });

    it("硬约束②：静默工具（tool_start + 启动瞬间一条空 content update，此后零 update）不持续产活性信号——楔死工具不被续命", () => {
      vi.useFakeTimers();
      try {
        const h = makeHarness();
        h.feed(JSON.stringify({ type: "tool_execution_start", toolCallId: "call_bash_1", toolName: "bash" }));
        // 实装 pi bash.js:287：execute 入口**无条件**发一条空 content update——「静默工具」
        // 的实装形态是启动瞬间恰一条刷新，而非零 update。此后该工具零产出（finishOutput 前
        // 无任何 handleData），不再有 update。
        h.feed(
          JSON.stringify({
            type: "tool_execution_update",
            toolCallId: "call_bash_1",
            toolName: "bash",
            partialResult: { content: [], details: undefined },
          }),
        );
        // 工具静默楔死：1 小时内零 update（真实守护窗 30min 远小于该时间）
        vi.advanceTimersByTime(3_600_000);

        // 启动那条至多把检查多等一次窗口；1h 静默期内活性信号不增殖 → 检查照常回收
        expect(h.events).toEqual([
          { type: "tool_start", toolName: "bash", args: undefined },
          ACTIVITY_EVENT,
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("既有翻译面零变化：tool_start / text_delta / turn_end 语义不受新分支影响", () => {
      const h = makeHarness();
      h.feed(JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "a" } }));
      h.feed(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } }));
      h.feed(JSON.stringify({ type: "turn_end" }));

      expect(h.events).toEqual([
        { type: "tool_start", toolName: "read", args: { path: "a" } },
        { type: "text_delta", delta: "hi" },
        { type: "turn_end" },
      ]);
      expect(h.deltas).toEqual(["hi"]);
      expect(h.record.turns[0]?.text).toBe("hi");
    });
  });

  // [codemode u5 / D4] 嵌套工具调用事件过滤（live ≡ reload 对齐）。
  //
  // 判据来源（pi 1.0.0 dist 实证；非 codemode 专属逻辑——本注释防止未来被误判为
  // codemode 专属而错误放行）：工具经 ctx.executeTool() 发起的嵌套调用，其
  // tool_execution_start / tool_execution_update / tool_execution_end 事件一律携带
  // parentToolCallId（pi dist/core/nested-tool-calls.js 三处 emit 点，嵌套 id 形态
  // `${parentToolCallId}/${n}`），且嵌套调用不落 transcript（pi dist/core/extensions/
  // types.d.ts executeTool 契约「It does not appear in the transcript」）。过滤语义 =
  // 与 transcript 派生视图对齐：reload 后嵌套调用只有外层一个工具块，live 期放行 start/end
  // 会经本翻译层各产独立 tool_start/tool_end → 派生视图不一致（AGENTS.md 关键规则 9 /
  // codemode 设计 §3.3 D4）。
  //
  // start 与 end 必须同判同滤：仅滤 start 会让嵌套 end 对未注册 toolCallId 发出孤儿
  // tool_end。tool_execution_update 豁免（判据不含 update）：嵌套 update 是 U-A6
  // 无进展守护的活性信号载体（嵌套执行窗口内唯一在途刷新源），照常映射。
  describe("[codemode u5 / D4] 嵌套工具调用事件过滤（表驱动）", () => {
    const OUTER_ID = "call_outer_1";
    const NESTED_ID = `${OUTER_ID}/1`;

    /** 行 = 单条 stdout 行 + 期望 onEvent 收到的事件数组（filtered 行期望空数组）。 */
    const ROWS: Array<{ name: string; raw: Record<string, unknown>; expected: AgentEvent[] }> = [
      {
        name: "嵌套 start → 过滤（不产独立 tool_start）",
        raw: { type: "tool_execution_start", toolCallId: NESTED_ID, toolName: "read", args: { path: "a" }, parentToolCallId: OUTER_ID },
        expected: [],
      },
      {
        name: "嵌套 end → 过滤（不对未注册 toolCallId 发孤儿 tool_end）",
        raw: { type: "tool_execution_end", toolCallId: NESTED_ID, toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false, parentToolCallId: OUTER_ID },
        expected: [],
      },
      {
        name: "嵌套 update → 豁免（U-A6 活性信号照发，嵌套窗口内唯一在途刷新源）",
        raw: { type: "tool_execution_update", toolCallId: NESTED_ID, toolName: "read", partialResult: { content: [{ type: "text", text: "partial" }] }, parentToolCallId: OUTER_ID },
        expected: [ACTIVITY_EVENT],
      },
      {
        name: "非嵌套 start → 零影响（tool_start 照常）",
        raw: { type: "tool_execution_start", toolCallId: "call_top", toolName: "read", args: { path: "a" } },
        expected: [{ type: "tool_start", toolName: "read", args: { path: "a" } }],
      },
      {
        name: "非嵌套 end → 零影响（tool_end 照常；无 start 时 args 缺省回退）",
        raw: { type: "tool_execution_end", toolCallId: "call_top", toolName: "bash", result: { content: [{ type: "text", text: "done" }] }, isError: false },
        expected: [{ type: "tool_end", toolName: "bash", result: { content: [{ type: "text", text: "done" }] }, isError: false }],
      },
      {
        name: "非嵌套 update → 零影响（活性信号照常）",
        raw: { type: "tool_execution_update", toolCallId: "call_top", toolName: "bash", partialResult: { content: [{ type: "text", text: "partial" }] } },
        expected: [ACTIVITY_EVENT],
      },
      {
        name: "边界：parentToolCallId 空串按非嵌套放行（畸形值宁放行不误丢顶层块）",
        raw: { type: "tool_execution_start", toolCallId: NESTED_ID, toolName: "read", args: { path: "a" }, parentToolCallId: "" },
        expected: [{ type: "tool_start", toolName: "read", args: { path: "a" } }],
      },
    ];

    for (const row of ROWS) {
      it(row.name, () => {
        const h = makeHarness();
        h.feed(JSON.stringify(row.raw));

        expect(h.events).toEqual(row.expected);
        // 过滤行对子代理零写入（无工具条目——live 工具块计数 ≡ reload 的子代理侧锚点）
        if (row.expected.length === 0) {
          expect(JSON.stringify(h.record)).not.toContain(row.raw.toolCallId as string);
        }
      });
    }

    it("同判复合场景：外层 start/end 之间夹嵌套 start+update+end——恰产外层一对 tool_start/tool_end，无孤儿 tool_end", () => {
      const h = makeHarness();
      h.feed(JSON.stringify({ type: "tool_execution_start", toolCallId: OUTER_ID, toolName: "codemode", args: { code: "await tools.read({path:'a'})" } }));
      h.feed(JSON.stringify({ type: "tool_execution_start", toolCallId: NESTED_ID, toolName: "read", args: { path: "a" }, parentToolCallId: OUTER_ID }));
      h.feed(JSON.stringify({ type: "tool_execution_update", toolCallId: NESTED_ID, toolName: "read", partialResult: { content: [{ type: "text", text: "partial" }] }, parentToolCallId: OUTER_ID }));
      h.feed(JSON.stringify({ type: "tool_execution_end", toolCallId: NESTED_ID, toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false, parentToolCallId: OUTER_ID }));
      h.feed(JSON.stringify({ type: "tool_execution_end", toolCallId: OUTER_ID, toolName: "codemode", result: { content: [{ type: "text", text: "script done" }] }, isError: false }));

      expect(h.events).toEqual([
        { type: "tool_start", toolName: "codemode", args: { code: "await tools.read({path:'a'})" } },
        ACTIVITY_EVENT, // 嵌套 update 豁免——嵌套窗口内活性信号照发
        { type: "tool_end", toolName: "codemode", args: { code: "await tools.read({path:'a'})" }, result: { content: [{ type: "text", text: "script done" }] }, isError: false },
      ]);
      // 子代理只有外层一个工具条目（嵌套不写子代理）——live 工具块计数 ≡ reload
      expect(h.record.turns[0]?.toolCalls).toHaveLength(1);
      expect(h.record.turns[0]?.toolCalls[0]?.toolName).toBe("codemode");
    });
  });

  // [subagent 派生视图丢失修复] tool_execution_end result 的 content 块形状透传（表驱动）。
  //
  // 丢失形态锚定：subagent 会话图片可见性依赖 tool_end.result.content 里的 image 块
  // 原样透传（下游 = 运行日志重放 + GUI 派生视图的提取源）。本层为逐字透传层——result
  // 不压缩不改写，任何形状（纯文本 / 纯 image / 混合交错）逐块保留；此处表驱动锁定
  // 三种形状，防未来「翻译层顺手归一」回归（归一 = image 块丢失）。
  describe("[subagent 派生视图丢失修复] tool_execution_end result content 形状透传（表驱动）", () => {
    const IMG = { type: "image", data: "aGVsbG8taW1hZ2U=", mimeType: "image/png" };

    const ROWS: Array<{ name: string; content: unknown[]; details?: unknown }> = [
      {
        name: "纯文本 content",
        content: [{ type: "text", text: "Script completed" }],
      },
      {
        name: "纯 image content",
        content: [IMG],
      },
      {
        name: "混合 content（text + image 交错，codemode 真机形状）",
        content: [{ type: "text", text: "Script completed" }, IMG, { type: "text", text: "done: 1x1 PNG" }],
        details: { calls: [{ id: "n1", name: "read", status: "done" }] },
      },
    ];

    for (const row of ROWS) {
      it(`result.content ${row.name} → tool_end 逐块透传 + 子代理保留`, () => {
        const h = makeHarness();
        h.feed(
          JSON.stringify({
            type: "tool_execution_end",
            toolCallId: "call_img_1",
            toolName: "codemode",
            args: { code: "img()" },
            result: { content: row.content, ...(row.details !== undefined ? { details: row.details } : {}) },
            isError: false,
          }),
        );

        const toolEnd = h.events.find((e) => e.type === "tool_end") as
          | { result?: { content?: unknown[]; details?: unknown } }
          | undefined;
        expect(toolEnd?.result?.content).toEqual(row.content);
        if (row.details !== undefined) {
          expect(toolEnd?.result?.details).toEqual(row.details);
        }
        // 子代理（运行日志重放路径）同样保留 image 块——GUI reload 路径的提取源
        const rec = h.record.turns[0]?.toolCalls[0];
        expect(rec?.result?.content).toEqual(row.content);
      });
    }
  });

  // [subagent-observability §3.3.1] 收尾边沿停因事实优先（判定事实化）。
  //
  // 判据（设计定稿）：最后一条 assistant 消息停因 ∈ {error, aborted} 或存在未消费的
  // 引擎 error 事件 → onErroredEnd（失败收口）→ endedCleanly=false → 退出码非 0 →
  // 回合失败；settled 只是 run 结束事实，不再是任何置 0 依据。aborted 三源判别在同一
  // 收尾边沿裁决：宿主取消 > turn-limiter 耗尽（didAbort 事实位）> 引擎异常兜底；
  // 禁止把 aborted 一律记失败。结构化输入（rawStopReason/diagnostics）随事实携带
  //（§3.3.2 停止丢弃）。P5 统计：失败尝试识别锚 = auto_retry_start 边界，turns 排除
  // 失败尝试、usage 切片基与 retryAttempts 计数随 settled 快照传出。
  describe("[subagent-observability §3.3.1] 收尾边沿停因事实优先（表驱动）", () => {
    /** 标准错误 message_end 行（openai 兼容层 "<status>: <body>" 机读主通道形态）。 */
    const errorLine = (overrides: Record<string, unknown> = {}): string =>
      JSON.stringify({
        type: "message_end",
        message: { stopReason: "error", errorMessage: "429: rate limited", ...overrides },
      });

    it("停因=error → onErroredEnd（停因 + errorMessage + 结构化输入三汇合），onAgentEnd 不触发", () => {
      let errored: import("./spawn-event-translator.ts").EngineRoundErrorFact | undefined;
      let agentEndSeen = false;
      const h = makeHarness({
        onAgentEnd: () => { agentEndSeen = true; },
        onErroredEnd: (fact) => { errored = fact; },
      });
      h.feed(errorLine());
      feedRoundEnd(h, { willRetry: false, reason: "error" });

      expect(agentEndSeen).toBe(false); // 成功默认口径不再适用
      expect(errored).toMatchObject({ stopReason: "error", errorMessage: "429: rate limited", abortSource: "engine" });
    });

    it("结构化输入停止丢弃：rawStopReason / diagnostics 随收尾边沿事实携带（§3.3.2）", () => {
      let errored: import("./spawn-event-translator.ts").EngineRoundErrorFact | undefined;
      const h = makeHarness({
        onErroredEnd: (fact) => { errored = fact; },
      });
      h.feed(errorLine({ rawStopReason: "throttled", diagnostics: [{ type: "bedrock_response_failure", timestamp: 1 }] }));
      h.feed(JSON.stringify({ type: "agent_end", willRetry: false }));

      expect(errored?.rawStopReason).toBe("throttled");
      expect(errored?.diagnostics).toEqual([{ type: "bedrock_response_failure", timestamp: 1 }]);
    });

    it("重试后再失败：结构化输入与最终失败帧同帧绑定，不携带先前尝试的 diagnostics（§3.3.2 死因错标防线）", () => {
      let errored: import("./spawn-event-translator.ts").EngineRoundErrorFact | undefined;
      const h = makeHarness({
        onErroredEnd: (fact) => { errored = fact; },
      });
      // 尝试 1：error 停因带 diagnostics A（结构化码表可命中的 error.code 形态）
      h.feed(errorLine({
        rawStopReason: "error",
        diagnostics: [{ type: "response_failure", error: { name: "APIError", message: "1311: insufficient balance", code: "1311" } }],
      }));
      feedRoundEnd(h, { willRetry: true, reason: "retryable" });
      h.feed(JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "1311" }));
      // 尝试 2：最终失败帧不带 diagnostics（最终死因文本与尝试 1 不同）
      h.feed(errorLine({ errorMessage: "1211: permission denied" }));
      feedRoundEnd(h, { willRetry: false, reason: "error" });

      // 收尾边沿结构化事实属「最后一条停因帧」：旧尝试 diagnostics 不再留存
      expect(errored?.diagnostics).toBeUndefined();
      expect(errored?.rawStopReason).toBeUndefined();
      expect(errored?.errorMessage).toBe("1211: permission denied");
      // 分类输入不再合成 A 帧结构化文本（码表不按旧尝试死因分类）
      const inputs = classificationMatchInputs(errored!);
      expect(inputs).toEqual(["1211: permission denied"]);
      expect(JSON.stringify(inputs)).not.toContain("1311");
    });

    it("重试恢复：失败尝试（willRetry=true）不判终；成功响应清除未消费 error 事实 → 干净收尾", () => {
      let errored: import("./spawn-event-translator.ts").EngineRoundErrorFact | undefined;
      let agentEndSeen = false;
      const h = makeHarness({
        onAgentEnd: () => { agentEndSeen = true; },
        onErroredEnd: (fact) => { errored = fact; },
      });
      // 失败尝试（真实事件序 error → turn_end → agent_end willRetry=true）
      h.feed(errorLine());
      feedRoundEnd(h, { willRetry: true, reason: "retryable" });
      expect(errored).toBeUndefined(); // 重试在途——非回合结束
      h.feed(JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "429" }));
      // 最终尝试成功（非 error 停因到达 = 未消费 error 事实清除）
      h.feed(JSON.stringify({ type: "message_end", message: { usage: { input: 1 }, stopReason: "stop" } }));
      feedRoundEnd(h, { willRetry: false, reason: "end_turn" });

      expect(agentEndSeen).toBe(true);
      expect(errored).toBeUndefined();
    });

    it("aborted 三源判别（表驱动）：宿主取消 > limiter 耗尽 > 引擎异常兜底", () => {
      const rows: Array<{
        name: string;
        hostAborted: boolean;
        limiterAbort: boolean;
        expected: "host-cancel" | "turn-budget" | "engine";
      }> = [
        { name: "宿主取消信号置位 → host-cancel（中止非失败）", hostAborted: true, limiterAbort: false, expected: "host-cancel" },
        { name: "宿主取消 + limiter 同时置位 → 宿主取消优先", hostAborted: true, limiterAbort: true, expected: "host-cancel" },
        { name: "limiter didAbort（宽限回合耗尽）→ turn-budget", hostAborted: false, limiterAbort: true, expected: "turn-budget" },
        { name: "无前两者的 aborted → 引擎异常兜底", hostAborted: false, limiterAbort: false, expected: "engine" },
      ];
      for (const row of rows) {
        let errored: import("./spawn-event-translator.ts").EngineRoundErrorFact | undefined;
        const h = makeHarness({
          isHostAbortRequested: () => row.hostAborted,
          onErroredEnd: (fact) => { errored = fact; },
          ...(row.limiterAbort
            ? // limiter 耗尽形态：同一 translator 闭包内制造 didAbort 事实位
              //（maxTurns=1 + graceTurns=0 下两个 turn_end 触发 abort——abort 经
              // opts.abort 注入，didAbort 翻真后停因事实才到达）
              { maxTurns: 1, graceTurns: 0 }
            : {}),
        });
        if (row.limiterAbort) {
          h.feed(JSON.stringify({ type: "turn_end" }));
          h.feed(JSON.stringify({ type: "turn_end" })); // steered 后 grace 耗尽 → abort
        }
        h.feed(JSON.stringify({ type: "message_end", message: { stopReason: "aborted", errorMessage: "aborted by user" } }));
        h.feed(JSON.stringify({ type: "agent_end", willRetry: false, reason: "aborted" }));

        expect(errored?.stopReason).toBe("aborted");
        expect(errored?.abortSource).toBe(row.expected);
      }
    });

    it("干净停因（stop）→ onAgentEnd（成功口径维持）；settled 快照停因记 stop", () => {
      let agentEndSeen = false;
      let erroredSeen = false;
      let snapshot: import("./spawn-event-translator.ts").SettledRoundSnapshot | undefined;
      const h = makeHarness({
        onAgentEnd: () => { agentEndSeen = true; },
        onErroredEnd: () => { erroredSeen = true; },
        onAgentSettled: (s) => { snapshot = s; },
      });
      h.feed(JSON.stringify({ type: "message_end", message: { usage: { input: 3 }, stopReason: "stop" } }));
      h.feed(JSON.stringify({ type: "agent_end", willRetry: false, reason: "end_turn" }));
      h.feed(JSON.stringify({ type: "agent_settled" }));

      expect(agentEndSeen).toBe(true);
      expect(erroredSeen).toBe(false);
      expect(snapshot).toMatchObject({ turnsAtSettle: 0, finalAttemptTurnBase: 0, retryAttempts: 0, stopReason: "stop" });
    });

    it("P5 统计：auto_retry_start 边界后的 turns 才计入（失败尝试排除）+ retryAttempts 计数", () => {
      let snapshot: import("./spawn-event-translator.ts").SettledRoundSnapshot | undefined;
      const h = makeHarness({
        onAgentSettled: (s) => { snapshot = s; },
      });
      // 失败尝试：1 个 turn
      feedRetryableFailure(h, errorLine(), { attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "429" });
      // 最终尝试：1 个 turn
      h.feed(JSON.stringify({ type: "message_end", message: { usage: { input: 1 }, stopReason: "stop" } }));
      h.feed(JSON.stringify({ type: "turn_end" }));
      h.feed(JSON.stringify({ type: "agent_end", willRetry: false }));
      h.feed(JSON.stringify({ type: "agent_settled" }));

      // record.turnCount 原始累计 2（reducer 语义不动）；快照排除失败尝试 → 1
      expect(h.record.turnCount).toBe(0); // settled 后按回合清零（SP-9）
      expect(snapshot?.turnsAtSettle).toBe(1);
      expect(snapshot?.finalAttemptTurnBase).toBe(1);
      expect(snapshot?.retryAttempts).toBe(1);
      expect(snapshot?.stopReason).toBe("stop");
    });
  });

  describe("[subagent-observability §3.3.9/UC-10] 预算显式化：limiter 管道生效 + 耗尽事实随收尾边沿带出", () => {
    /** aborted 停因行（limiter 耗尽与 aborted 停因并存的防御性同判形态）。 */
    const abortedLine = (): string =>
      JSON.stringify({ type: "message_end", message: { stopReason: "aborted", errorMessage: "aborted by user" } });

    it("maxTurns 显式传参：宽限回合耗尽 → opts.abort 收到 {used, limit}（UC-9 缺省不传 = 管道禁用零 abort）", () => {
      const abortCalls: TurnBudgetExhaustion[] = [];
      const h = makeHarness({ maxTurns: 1, abort: (info) => abortCalls.push(info) });
      h.feed(JSON.stringify({ type: "turn_end" })); // steer（到达 maxTurns）
      h.feed(JSON.stringify({ type: "turn_end" })); // grace 0（显式缺省 2 未到）——不 abort
      expect(abortCalls).toEqual([]); // 缺省宽限回合 2：steer 后两回合内不杀
      h.feed(JSON.stringify({ type: "turn_end" })); // 缺省宽限第 2 回合耗尽 → abort
      expect(abortCalls).toEqual([{ used: 3, limit: 1 }]);
      // unbounded 对照：maxTurns 缺省（不传）下同规模回合数零 abort（UC-9 默认行为不变）
      const abortUnbounded: TurnBudgetExhaustion[] = [];
      const hu = makeHarness({ abort: (info) => abortUnbounded.push(info) });
      for (let i = 0; i < 10; i++) hu.feed(JSON.stringify({ type: "turn_end" }));
      expect(abortUnbounded).toEqual([]);
    });

    it("limiter 耗尽 + aborted 停因并存 → EngineRoundErrorFact 带 turnBudget {used, limit}（abortSource=turn-budget）", () => {
      let errored: import("./spawn-event-translator.ts").EngineRoundErrorFact | undefined;
      const abortCalls: TurnBudgetExhaustion[] = [];
      const h = makeHarness({
        maxTurns: 1,
        abort: (info) => abortCalls.push(info),
        onErroredEnd: (fact) => { errored = fact; },
      });
      h.feed(JSON.stringify({ type: "turn_end" })); // steer
      h.feed(JSON.stringify({ type: "turn_end" })); // 缺省宽限回合 1 —— 不 abort
      expect(abortCalls).toEqual([]);
      h.feed(JSON.stringify({ type: "turn_end" })); // 缺省宽限回合 2 耗尽 → abort({used:3,limit:1})
      expect(abortCalls).toEqual([{ used: 3, limit: 1 }]);
      h.feed(abortedLine());
      h.feed(JSON.stringify({ type: "agent_end", willRetry: false, reason: "aborted" }));

      expect(errored?.stopReason).toBe("aborted");
      expect(errored?.abortSource).toBe("turn-budget");
      expect(errored?.turnBudget).toEqual({ used: 3, limit: 1 });
    });

    it("非 turn-budget 支无 turnBudget 事实（host-cancel / engine，无耗尽发生）", () => {
      const rows: Array<{ name: string; hostAborted: boolean; expected: "host-cancel" | "engine" }> = [
        { name: "宿主取消", hostAborted: true, expected: "host-cancel" },
        { name: "引擎异常兜底", hostAborted: false, expected: "engine" },
      ];
      for (const row of rows) {
        let errored: import("./spawn-event-translator.ts").EngineRoundErrorFact | undefined;
        const h = makeHarness({
          isHostAbortRequested: () => row.hostAborted,
          onErroredEnd: (fact) => { errored = fact; },
        });
        h.feed(abortedLine());
        h.feed(JSON.stringify({ type: "agent_end", willRetry: false, reason: "aborted" }));
        expect(errored?.abortSource).toBe(row.expected);
        expect(errored?.turnBudget).toBeUndefined();
      }
    });
  });

  // [subagent-observability §3.3.1 P3 队列事实 + P5 运行日志事件]
  //
  // P3：pi 1.0.0 _runAgentPrompt 循环（agent-session.js:1354-1368）——follow-up/steer
  // 队列非空时 agent_end 后 run 继续（agent.continue()），此刻 agent_end 是中间边沿；
  // 队列事实取自 queue_update 事件（_emitQueueUpdate 入队/出队逐事件刷新）。中间边沿不
  // 判终（onAgentEnd/onErroredEnd 都不发），回合结束判定留给队列排空后的末边沿。
  // F1-32：auto_retry_start/end 边界事件翻译进运行日志（{type:"auto_retry", phase, ...}），
  // 失败尝试轨迹不静默；事件为观测面，子代理派生视图零写入（reducer no-op）。
  describe("[subagent-observability §3.3.1] P3 队列事实边沿门控 + auto_retry 运行日志事件", () => {
    const queueLine = (steering: string[], followUp: string[] = []): string =>
      JSON.stringify({ type: "queue_update", steering, followUp });
    const stopLine = (): string =>
      JSON.stringify({ type: "message_end", message: { usage: { input: 1 }, stopReason: "stop" } });
    const errorLine = (): string =>
      JSON.stringify({ type: "message_end", message: { stopReason: "error", errorMessage: "429: rate limited" } });

    it("P3：队列非空的 agent_end = 中间边沿不判终；队列排空后的 agent_end 才触发 onAgentEnd", () => {
      let agentEndSeen = 0;
      let erroredSeen = false;
      const h = makeHarness({
        onAgentEnd: () => { agentEndSeen += 1; },
        onErroredEnd: () => { erroredSeen = true; },
      });
      // steer 注入（workflow-hook deliverAs=steer 形态）→ 中间 run 完成
      h.feed(queueLine(["follow-up task"]));
      h.feed(stopLine());
      feedRoundEnd(h, { willRetry: false, reason: "end_turn" });
      expect(agentEndSeen).toBe(0); // 中间边沿：不置 clean、不判终
      expect(erroredSeen).toBe(false);

      // 队列排空（出队事件）→ 续 run 完成 → 末边沿判终
      h.feed(queueLine([], []));
      h.feed(stopLine());
      feedRoundEnd(h, { willRetry: false, reason: "end_turn" });
      expect(agentEndSeen).toBe(1);
    });

    it("P3 × 错误停因：中间边沿不产 onErroredEnd；续 run 恢复后末边沿干净收尾（旧失败不翻终局）", () => {
      let errored: import("./spawn-event-translator.ts").EngineRoundErrorFact | undefined;
      let agentEndSeen = 0;
      const h = makeHarness({
        onAgentEnd: () => { agentEndSeen += 1; },
        onErroredEnd: (fact) => { errored = fact; },
      });
      // steer 在途 + 第一段 run 非重试错误结束（队列非空 → pi 会 continue）
      h.feed(queueLine(["next step"]));
      h.feed(errorLine());
      feedRoundEnd(h, { willRetry: false, reason: "error" });
      expect(errored).toBeUndefined(); // 中间边沿不判终（失败事实已由 error 事件入运行日志）
      expect(agentEndSeen).toBe(0);

      // 续 run 成功（非 error 停因清除未消费 error 事实）→ 末边沿干净收尾
      h.feed(queueLine([], []));
      h.feed(stopLine());
      feedRoundEnd(h, { willRetry: false, reason: "end_turn" });
      expect(agentEndSeen).toBe(1);
      expect(errored).toBeUndefined();
    });

    it("P3：末边沿错误停因仍照常判终（队列排空后的 error → onErroredEnd 通路不受门控影响）", () => {
      let errored: import("./spawn-event-translator.ts").EngineRoundErrorFact | undefined;
      const h = makeHarness({
        onErroredEnd: (fact) => { errored = fact; },
      });
      h.feed(queueLine(["x"]));
      h.feed(queueLine([], [])); // 入队即出队（续 run 消费后队列已空）
      h.feed(errorLine());
      feedRoundEnd(h, { willRetry: false, reason: "error" });
      expect(errored).toMatchObject({ stopReason: "error", errorMessage: "429: rate limited" });
    });

    it("F1-32：auto_retry_start/end 翻译为 auto_retry 运行日志事件（边界事实字段原样承载）", () => {
      const h = makeHarness();
      h.feed(errorLine());
      feedRoundEnd(h, { willRetry: true, reason: "retryable" });
      h.feed(JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "429: rate limited" }));
      h.feed(stopLine());
      feedRoundEnd(h, { willRetry: false, reason: "end_turn" });
      h.feed(JSON.stringify({ type: "auto_retry_end", success: true, attempt: 1 }));

      expect(h.events).toContainEqual({
        type: "auto_retry",
        phase: "start",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 10,
        errorMessage: "429: rate limited",
      });
      expect(h.events).toContainEqual({ type: "auto_retry", phase: "end", attempt: 1, success: true });
    });

    it("F1-32：auto_retry 事件对子代理零写入（观测面——失败尝试不混进 turns 聚合）", () => {
      const h = makeHarness();
      feedRetryableFailure(h, errorLine(), { attempt: 1, maxAttempts: 3, delayMs: 5, errorMessage: "boom" });
      h.feed(JSON.stringify({ type: "auto_retry_end", success: false, attempt: 1, finalError: "boom" }));

      // 事件本身不产生 turn / usage / toolCall（P5 统计锚在引擎收尾快照，不依赖宿主消费）
      expect(h.events.filter((e) => e.type === "auto_retry")).toHaveLength(2);
      expect(h.record.turns).toHaveLength(1); // 仅失败尝试的 message_end 产出的 turn
      expect(JSON.stringify(h.record)).not.toContain("auto_retry");
    });
  });
});

// ======== 来源：pi-invocation.test.ts ========
describe("getPiInvocation", () => {
  const originalArgv = process.argv;
  const originalExecPath = process.execPath;
  let tmpScript: string;
  let tmpDir: string | undefined;

  afterEach(() => {
    Object.defineProperty(process, "argv", { value: originalArgv, configurable: true });
    Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
    if (tmpScript && fs.existsSync(tmpScript)) fs.unlinkSync(tmpScript);
    if (tmpDir !== undefined && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
    tmpDir = undefined;
  });

  /** 用例共用装配：stub argv/execPath/PATH → 调 getPiInvocation（断言由用例自持）。
   *  PATH 默认置空：分支 3 的事实探测会真扫 PATH（本机可能命中 runtime-cache 的
   *  发行二进制或 npm bin pi），受控空 PATH 保证断言确定性（探测全 miss → 保底裸
   *  "pi"）；需验证探测命中的用例在 pi-invocation.test.ts 已有专项覆盖。 */
  function invocationOf(argv: string[], execPath: string, userArgs: string[]) {
    const savedPath = process.env.PATH;
    process.env.PATH = "";
    Object.defineProperty(process, "argv", { value: argv, configurable: true });
    Object.defineProperty(process, "execPath", { value: execPath, configurable: true });
    try {
      return getPiInvocation(userArgs);
    } finally {
      process.env.PATH = savedPath;
    }
  }

  it("本进程从 pi 入口（cli.js）启动 → node <入口> <userArgs>", () => {
    // 创建真实临时脚本文件（避免 ESM spy 限制）；basename 必须精确命中 pi 入口白名单
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-entry-"));
    tmpScript = path.join(tmpDir, "cli.js");
    fs.writeFileSync(tmpScript, "// test");
    const result = invocationOf(["node", tmpScript], "/usr/bin/node", ["--mode", "json", "Task: x"]);
    expect(result.command).toBe("/usr/bin/node");
    expect(result.args).toEqual([tmpScript, "--mode", "json", "Task: x"]);
  });

  it("本进程从 npm bin（pi）启动 → node <bin> <userArgs>", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bin-"));
    tmpScript = path.join(tmpDir, "pi");
    fs.writeFileSync(tmpScript, "#!/usr/bin/env node");
    const result = invocationOf(["node", tmpScript], "/usr/bin/node", ["--mode", "json"]);
    expect(result.command).toBe("/usr/bin/node");
    expect(result.args).toEqual([tmpScript, "--mode", "json"]);
  });

  it("staged 引擎形态（argv[1] = engines/<id>/index.js 真实文件）→ 不得复现，落 PATH", () => {
    // 回归锚点：staged 引擎入口 basename 是 index.js，不在 pi 入口白名单——
    // 复现它等于递归 spawn 引擎自身（对 pi 指令零应答，送达看门狗判死）。
    const stagedDir = fs.mkdtempSync(path.join(os.tmpdir(), "engines-pi-"));
    tmpDir = stagedDir;
    tmpScript = path.join(stagedDir, "index.js");
    fs.writeFileSync(tmpScript, "// staged engine bundle");
    const result = invocationOf(["node", tmpScript], "/usr/bin/node", ["--mode", "rpc"]);
    expect(result.command).toBe("pi");
    expect(result.args).toEqual(["--mode", "rpc"]);
    expect(result.args[0]).not.toBe(tmpScript);
  });

  it("引擎 npm bin 形态（subagent-cli.mjs 真实文件）→ 不得复现，落 PATH", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-bin-"));
    tmpScript = path.join(tmpDir, "subagent-cli.mjs");
    fs.writeFileSync(tmpScript, "// engine bin");
    const result = invocationOf(["node", tmpScript], "/usr/bin/node", ["--mode", "rpc"]);
    expect(result.command).toBe("pi");
    expect(result.args).toEqual(["--mode", "rpc"]);
  });

  it("bun 虚拟脚本（/$bunfs/root/）→ 退化到 pi-in-PATH", () => {
    tmpScript = "";
    const virtualScript = "/$bunfs/root/pi";
    const result = invocationOf(["bun", virtualScript], "/usr/bin/bun", ["--mode", "json"]);
    expect(result.command).toBe("pi");
    expect(result.args).toEqual(["--mode", "json"]);
  });

  it("非通用 runtime + pi standalone binary 命名（pi-darwin-arm64）→ 直接 execPath", () => {
    tmpScript = "";
    const result = invocationOf(
      ["/opt/pi/pi-darwin-arm64", "/nonexistent"],
      "/opt/pi/pi-darwin-arm64",
      ["--mode", "json"],
    );
    expect(result.command).toBe("/opt/pi/pi-darwin-arm64");
    expect(result.args).toEqual(["--mode", "json"]);
  });

  it("非通用 runtime + npm bin 命名（pi）→ 直接 execPath", () => {
    tmpScript = "";
    const result = invocationOf(["/opt/pi/pi", "/nonexistent"], "/opt/pi/pi", ["--mode", "json"]);
    expect(result.command).toBe("/opt/pi/pi");
    expect(result.args).toEqual(["--mode", "json"]);
  });

  it("打包态 Electron 执行器形态（execPath = TaiJi.app 二进制）→ 不得直接 spawn，落 PATH", () => {
    // 回归锚点（2026-10 实测事故）：runtime 以宿主 Electron 二进制作 node 执行器
    // spawn 引擎 CLI（ELECTRON_RUN_AS_NODE=1），引擎进程 execPath 是 Electron 而非
    // pi 二进制——原「非 node/bun 即 pi binary」假设把它当 pi 直接 spawn，node 选项
    // 解析器拒掉 --mode（"bad option: --mode"，exit 9，subagent/workflow 派发全灭）。
    // 正确通路 = 分支 3（pi 走 PATH；runtime 引擎 env 注入 pi 目录作 PATH 前缀）。
    tmpScript = "";
    const result = invocationOf(
      ["/Applications/TaiJi.app/Contents/MacOS/TaiJi", "/opt/engines/pi/index.js"],
      "/Applications/TaiJi.app/Contents/MacOS/TaiJi",
      ["--mode", "rpc"],
    );
    expect(result.command).toBe("pi");
    expect(result.args).toEqual(["--mode", "rpc"]);
  });

  it("node 通用 runtime + 脚本不存在 → pi-in-PATH", () => {
    tmpScript = "";
    const result = invocationOf(["node", "/nonexistent"], "/usr/bin/node", ["--mode", "json"]);
    expect(result.command).toBe("pi");
    expect(result.args).toEqual(["--mode", "json"]);
  });

  it("空 userArgs 合法（仅 command + 空 args）", () => {
    tmpScript = "";
    const result = invocationOf(["node"], "/usr/bin/node", []);
    expect(result.command).toBe("pi");
    expect(result.args).toEqual([]);
  });

  
  
  });

// ======== 来源：stderr-rotation.test.ts ========
// W11 引擎侧 stderr 轮转模块守护（设计 §3.9 写侧表「宿主侧引擎 stderr」行同款契约；
// pi 侧 tee 落点 = 任务子进程 stderr（W11 前无消费方））。
//
// 三视角：①构建者——路径/参数/轮转原语逐分支；②使用者——tee 落盘经实例维度
// 路径；③观察者——清理三判据（同前缀 + pid 已死 + mtime 过期同时成立才删，
// 双实例互不删对方文件）。
//
// 原文件模块级 dir（此处 rotDir，防与 raw-mirror 节 describe 级 dir 同名遮蔽）+
// 模块级 beforeEach/afterEach 下沉进用到 rotDir 的「尺寸轮转」「过期清理三判据」
// 两个 describe（「路径与参数」不触 rotDir，原模块钩子对它是死装载）。

const NOW = 1_800_000_000_000;
const DAY_MS = 24 * 3600 * 1000;
let rotDir: string;

describe("路径与参数", () => {
  it("实例维度路径：<engineDataDir>/logs/pi-task-stderr-<pid>.log", () => {
    expect(stderrLogPathFor("/data", 1234)).toBe(
      `/data/logs/${PI_STDERR_LOG_PREFIX}1234.log`,
    );
    expect(PI_STDERR_LOG_PREFIX).toBe("pi-task-stderr-");
  });

  it("轮转参数缺省 50MB / 7 天；env 两键覆盖；非法值回缺省", () => {
    expect(DEFAULT_STDERR_MAX_BYTES).toBe(50 * 1024 * 1024);
    expect(DEFAULT_STDERR_KEEP_DAYS).toBe(7);
    expect(stderrRotationParams({})).toEqual({
      maxBytes: DEFAULT_STDERR_MAX_BYTES,
      keepDays: DEFAULT_STDERR_KEEP_DAYS,
    });
    expect(
      stderrRotationParams({ TAIJI_LOG_MAX_BYTES: "1024", TAIJI_LOG_KEEP_DAYS: "3" }),
    ).toEqual({ maxBytes: 1024, keepDays: 3 });
    expect(stderrRotationParams({ TAIJI_LOG_MAX_BYTES: "-1", TAIJI_LOG_KEEP_DAYS: "x" })).toEqual(
      stderrRotationParams({}),
    );
  });

  it("pid 解析：本前缀形态（含轮转副本）；非本前缀 undefined", () => {
    expect(stderrLogPidOf("pi-task-stderr-42.log")).toBe(42);
    expect(stderrLogPidOf("pi-task-stderr-42.log.1690000000000")).toBe(42);
    expect(stderrLogPidOf("other.log")).toBeUndefined();
    expect(stderrLogPidOf("pi-task-stderr-abc.log")).toBeUndefined();
  });
});

describe("尺寸轮转", () => {
  beforeEach(() => {
    rotDir = mkdtempSync(join(tmpdir(), "pi-stderr-rot-"));
  });

  afterEach(() => {
    rmSync(rotDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("超阈值 rename 副本返回 true；未超 / 文件不存在返回 false", () => {
    const over = join(rotDir, "pi-task-stderr-1.log");
    writeFileSync(over, "x".repeat(100));
    expect(rotateStderrLogIfNeeded(over, { maxBytes: 10, keepDays: 7 })).toBe(true);
    expect(
      readdirSync(rotDir).some((n) => n.startsWith("pi-task-stderr-1.log.")),
    ).toBe(true);

    const under = join(rotDir, "pi-task-stderr-2.log");
    writeFileSync(under, "x");
    expect(rotateStderrLogIfNeeded(under, { maxBytes: 1024, keepDays: 7 })).toBe(false);

    expect(
      rotateStderrLogIfNeeded(join(rotDir, "nope.log"), { maxBytes: 1, keepDays: 7 }),
    ).toBe(false);
  });
});

describe("过期清理三判据", () => {
  beforeEach(() => {
    rotDir = mkdtempSync(join(tmpdir(), "pi-stderr-rot-"));
  });

  afterEach(() => {
    rmSync(rotDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("pid 已死 + mtime 过期 → 删；任一不成立 → 保留；双实例互不删对方文件", () => {
    const deadPid = 4_000_000; // 极大概率未被占用；意外存活的保守分支下用例自跳过
    if (isPidAlive(deadPid)) return;
    const deadOld = join(rotDir, `${PI_STDERR_LOG_PREFIX}${deadPid}.log`);
    const deadFresh = join(rotDir, `${PI_STDERR_LOG_PREFIX}${deadPid + 1}.log`);
    const aliveOld = join(rotDir, `${PI_STDERR_LOG_PREFIX}${process.pid}.log`);
    const unrelated = join(rotDir, "unrelated.log");
    for (const f of [deadOld, deadFresh, aliveOld, unrelated]) writeFileSync(f, "x");
    const old = new Date(NOW - 8 * DAY_MS);
    const fresh = new Date(NOW - 1 * DAY_MS);
    utimesSync(deadOld, old, old);
    utimesSync(deadFresh, fresh, fresh);
    utimesSync(aliveOld, old, old);

    const result = cleanupStaleStderrLogs(rotDir, {}, NOW);
    expect(existsSync(deadOld)).toBe(false);
    expect(existsSync(deadFresh)).toBe(true); // mtime 未过期
    expect(existsSync(aliveOld)).toBe(true); // 本进程存活——实例文件不删
    expect(existsSync(unrelated)).toBe(true); // 非本前缀
    expect(result).toEqual({ deleted: 1, skipped: 2 });
  });

  it("keepDays env 覆盖生效（1 天删 2 天旧件；7 天保留）", () => {
    const deadPid = 4_000_002;
    if (isPidAlive(deadPid)) return;
    const f = join(rotDir, `${PI_STDERR_LOG_PREFIX}${deadPid}.log`);
    writeFileSync(f, "x");
    const twoDaysAgo = new Date(NOW - 2 * DAY_MS);
    utimesSync(f, twoDaysAgo, twoDaysAgo);
    expect(cleanupStaleStderrLogs(rotDir, { TAIJI_LOG_KEEP_DAYS: "1" }, NOW).deleted).toBe(1);
    writeFileSync(f, "x");
    utimesSync(f, twoDaysAgo, twoDaysAgo);
    expect(cleanupStaleStderrLogs(rotDir, { TAIJI_LOG_KEEP_DAYS: "7" }, NOW).deleted).toBe(0);
  });

  it("目录缺失 → 零删除不抛", () => {
    expect(cleanupStaleStderrLogs(join(rotDir, "nope"), {}, NOW)).toEqual({
      deleted: 0,
      skipped: 0,
    });
  });
});

// ============================================================================
// ActiveChildRegistry 实例隔离（D1：dispose 实例作用域语义）
// 纯 mock 型（fake child 无真进程）——登记义务说明：承载于本文件（runner 行为域）
// 而非新建文件，因新增测试文件有 domain-slices 登记义务且 docs/ 在本阶段禁改；
// 本文件属 fs 门控池，本组用例随门控开启档（bun 层 1 / 重型档）真跑。
// ============================================================================
describe("ActiveChildRegistry 实例隔离（dispose 只杀本实例账本）", () => {
  function fakeAliveChild(pid: number) {
    const killCalls: string[] = [];
    return {
      exitCode: null,
      signalCode: null,
      pid,
      killed: false,
      kill(signal?: NodeJS.Signals | number): boolean {
        killCalls.push(String(signal));
        return true;
      },
      on(): unknown {
        return undefined;
      },
      killCalls,
    };
  }

  it("registry A killAll 只注销/杀 A 的 child，B 的 child 完好且未被 kill", async () => {
    const registryA = createActiveChildRegistry();
    const registryB = createActiveChildRegistry();
    const childA = fakeAliveChild(4_100_001);
    const childB = fakeAliveChild(4_100_002);
    registryA.register("sa-a", childA as unknown as ChildProcess);
    registryB.register("sa-b", childB as unknown as ChildProcess);

    const tally = await registryA.killAll();

    // A 的 child 被发了终止信号；真实 close/unregister 前仍留在账本与镜像中（不提前报假死），注销后移除
    expect(tally.killed).toContain("sa-a");
    expect(childA.killCalls.length).toBeGreaterThan(0);
    expect(registryA.get("sa-a")).toBe(childA);
    registryA.unregister("sa-a", childA as unknown as ChildProcess);
    expect(registryA.get("sa-a")).toBeUndefined();
    // B 的 child 不受牵连：仍在 B 账本，kill 零调用
    expect(registryB.get("sa-b")).toBe(childB);
    expect(childB.killCalls).toHaveLength(0);
  });

  it("已退出 child 只注销不杀（finished 分支）", async () => {
    const registry = createActiveChildRegistry();
    const dead = fakeAliveChild(4_100_003);
    (dead as { exitCode: number | null }).exitCode = 0;
    registry.register("sa-dead", dead as unknown as ChildProcess);

    const tally = await registry.killAll();

    expect(tally.finished).toEqual(["sa-dead"]);
    expect(dead.killCalls).toHaveLength(0);
    expect(registry.get("sa-dead")).toBeUndefined();
  });
});
