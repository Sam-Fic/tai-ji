/**
 * Workflow Extension — lifecycle
 *
 * Workflow run 生命周期 free functions（D-12）。
 *
 * 4 个导出函数：
 * - runWorkflow(spec, deps, signal?) → Promise<runId>
 * - abortRun(runId, deps, reason?, doneReason?) → Promise<void>（done no-op）
 * - terminateRunningRuns(deps, reason) → Promise<void>（session 切换/关闭终止；
 *   [D11] 统一落 interrupted 暂停态——可再 resume，2026-09-29 用户裁决）
 * - evictDoneRunsBeyondCap(runs, keepDone) → number（done run 内存淘汰）
 *（scheduleTimeBudget（C.7 时间预算）已随 run 级墙钟预算机制删除。）
 *
 * 第 6 个导出：recoverCrashedRuns(store, runs, reason, hooks?) —— 崩溃恢复装配
 * （loadAll → 中断收编 → evict），宿主专属事件经 hooks 外置。[D15] 后收编动作改经
 * terminal-actions.interruptRun 终局编排入口（落 run-interrupted 转移事件——[D2]
 * interrupted 暂停态，非终局），v1 兼容尾段（收编时对 v1 实体覆盖写终态快照 +
 * store.save 整文件覆盖写）随 [D1] store 单模式重写即刻删除。
 *
 * 私有 makeHandlers(run, deps) → WorkerHandlers：
 * - onMessage → handleWorkerMessage(run, raw, deps, handlers)
 * - onError → handleWorkerError(run, err, deps, handlers)（一次即 done,failed，ADR-0122）
 * - onExit(code, handle) → handleWorkerExit(run, code, handle, deps, handlers)
 * （G-025：handle.isCurrent 检查内化在 handleWorkerExit 内）
 *
 * **[D15] 发起侧接线**：abortRun / terminateRunningRuns / recoverCrashedRuns 三路
 * 发起全部改经 terminal-actions 终局编排入口（第四路 startupSweep 在 u1b 接线、
 * 第五路正常终局链在 pump 消息侧）——「谁在什么条件下把 run 推向哪个终局/中断」
 * 可在一处审计。
 *
 * **G3-001**（run 一次性生命周期）：AbortController 一次性无法复用，runtime 释放后
 * 只有两类重建——rebuildRuntime（worker-message-pump，崩溃重试路径，run 保持 running、
 * replaceRuntime 原子换新）与 abort/terminate 的终态释放（finalizeRun 内 releaseRuntime，
 * run 不再恢复）。
 *
 * 层归属：Engine。依赖 LifecycleDeps + WorkerHost via port +
 * WorkflowRun + handleWorker* 函数 + terminal-actions（[D15] 终局编排入口）。
 */

import { getLogger } from "../core/logger.ts";
import { PENDING_REGISTER_ENTRY_TYPE } from "@zhushanwen/extension-protocol";
import { dirname } from "node:path";

import { validateRunArgs } from "./args-validator.ts";
// [第 4 道检查扩展] 派发前语法闸原语（与生成期同源；见 assertWorkflowScriptSyntax 头注）。
import { lintScript } from "../shared/script-lint.ts";
import { assertWorkflowScriptSyntax } from "./script-syntax.ts";
// [D11] 引擎窗口实例 dispose（中断分叉的执行资源释放；execution/engine 叶子
// 方向——terminal-actions 同款 import 先例，orchestration → execution/service
// 才成环）。
import { disposeWorkflowWindowEngineState } from "../execution/engine/routing.ts";
import {
  appendWorkflowRecordRegisteredEntry,
  closeOutInFlightCalls,
  dispatchRunCreated,
  finalizeRun,
  forgetSettledRecord,
  interruptRun,
  isRunSettled,
  settledRecordOf,
} from "./terminal-actions.ts";
import {
  handleWorkerError,
  handleWorkerExit,
  handleWorkerMessage,
} from "./worker-message-pump.ts";
import { Budget } from "./models/budget.ts";
import type { LifecycleDeps, RunStore, WorkerHandlers } from "./models/ports.ts";
import { RunRuntime } from "./models/run-runtime.ts";
import type { RunSpec } from "./models/run-spec.ts";
import { Trace } from "./models/trace.ts";
import type { DoneReason } from "./models/types.ts";
import { WorkflowRun } from "./models/workflow-run.ts";
import type { WorkerHandle } from "./worker-handle.ts";
import { WORKFLOW_RECORD_CUSTOM_TYPE } from "./workflow-record-entry.ts";
import { toErrorMessage } from "../core/error-message.ts";

const logger = getLogger("subagents");

// ── 常量 ─────────────────────────────────────────────────────

/** runId 生成：wf-<timestamp>-<base36 random 6 chars>。 */
const RUNID_RADIX = 36;
const RUNID_SLICE_START = 2;
const RUNID_SLICE_END = 8;

/**
 * done run 内存保留窗口（K=20）。
 *
 * 本淘汰是 done run 内存有界性的唯一来源：calls.result 不裁、单聚合大小不随 wave1
 * 裁剪缩小，故内存上限 = K × 实际聚合大小。同时定义 actionStatus 可查刚完成 run
 * 的窗口（超出窗口的 done run 不再出现在列表中——已接受的用户可见变化）。
 */
export const MAX_RETAINED_DONE_RUNS = 20;

function generateRunId(): string {
  return `wf-${Date.now()}-${Math.random().toString(RUNID_RADIX).slice(RUNID_SLICE_START, RUNID_SLICE_END)}`;
}

// ── OR-7：signal abort listener 终态移除 ─────────────────────

/**
 * run → signal abort listener 收尾句柄注册表。
 *
 * [OR-7] 旧实现 `{ once: true }` 只在 abort 触发时自清——run 经 return / error /
 * abortRun / terminate 等任何终态路径收敛后，listener 仍挂在（可能长生命周期的）
 * 外部 signal 上，同 signal 连续跑多 run 时每次泄漏一个（超 11 个触发
 * MaxListeners 告警；tool-workflow 的 run action 传的是 pi 会话级 signal，泄漏
 * 真实可达）。对齐 launcher.ts L-2 修复形态：命名 handler + run 终态
 * removeEventListener。
 *
 * WeakMap：run 被 GC 时条目随之消亡——即使未来新增终态路径漏调 dispose，
 * 注册表本身也不成为新的无界泄漏面。
 */
const signalAbortDisposers = new WeakMap<WorkflowRun, () => void>();

/** 移除 run 关联的 signal abort listener（幂等；未注册 run 为 no-op）。 */
function disposeSignalAbortListener(run: WorkflowRun): void {
  const dispose = signalAbortDisposers.get(run);
  if (!dispose) return;
  signalAbortDisposers.delete(run);
  dispose();
}

/**
 * [OR-3] 向 worker 广播 {type:"abort"}——终止 run 时先于 transition（= releaseRuntime
 * → worker.terminate）通知 worker 优雅解阻：worker 侧 pending Map 全部 reject
 * （WorkflowAbortedError，worker-script-builder 既有 abort 分支），脚本 catch 后自然
 * 收尾退出，不再依赖 terminate 硬杀。
 *
 * P-T3 语义：广播与 worker 自然退出交错不产 unhandledRejection——postMessage 同步抛错
 * （worker 已退出/通道关闭）只 debug 留痕不中断 abort 主流程（pendings 随 worker 死亡
 * 清理；WorkerHandle.postMessage 对已 terminate handle 本身 no-op）；transition 必须继续。
 */
function broadcastAbortToWorker(run: WorkflowRun, reason: string): void {
  try {
    run.runtime?.worker.postMessage({ type: "abort", reason });
  } catch (err) {
    const msg = toErrorMessage(err);
    logger.debug(
      `[workflow] abort broadcast to worker failed (runId=${run.runId}, worker likely already exited): ${msg}`,
    );
  }
}

// ── makeHandlers（路由 worker 事件到 worker-message-pump handle* 函数） ──────

/**
 * 构造 WorkerHandlers——将 worker 的 onMessage/onError/onExit 事件路由到
 * worker-message-pump 的 handleWorker* 函数。
 *
 * 闭包捕获 run + deps。runtime 重建（replaceRuntime）后 run 实例不变、deps 不变，
 * 故 handlers 对新 worker 仍有效（lifecycle 与 worker-message-pump 共用 handlers）。
 *
 * **onExit G-025**：handleWorkerExit 内部检查 handle.isCurrent（stale exit 丢弃）。
 * 本函数不在 onExit 里重复检查——worker-message-pump.handleWorkerExit 是单一检查点。
 *
 * **workerErrorCount**：[HISTORICAL] 原重试计数载体（C.5）——[ADR-0122] 重试矩阵
 * 删除后无生产写入方，字段保留为旧 record 兼容读。
 * 注意 handleWorkerError 内部也会递增——这里 onError 递增是 worker 事件层面的
 * 「error 事件到达」计数，handleWorkerError 内的是「错误处理决策」计数。
 * 实际 handleWorkerError 会做最终计数（含重试上限判断），onError 不重复递增。
 *
 * [U2] export：resume-run.ts 的 worker 接管复用同一 handlers 构造（复活 run 与
 * 新建 run 的消息路由同构——lifecycle 私有会让 resume 侧复制整段闭包逻辑）。
 */
export function makeHandlers(run: WorkflowRun, deps: LifecycleDeps): WorkerHandlers {
  // [OR-7] per-run deps 视图：包装 onRunDone，把「run 终态」转译为「移除 signal abort
  // listener」。worker-message-pump 全部终态路径（handleReturn / handleWorkerError /
  // handleScriptError / handleWorkerExit / 预算终止 / [OR-2] rebuild
  // 失败收敛——均经 finalizeRun）都经 handlers 调用链消费本视图——消息侧终态在此
  // 统一收尾；abortRun / terminateRunningRuns 两个 lifecycle 自有终态路径另行显式 dispose。
  //
  // 视图必须经 Object.create 原型链承载、禁止 object spread：Interface 层注入的
  // eventBus 是现读 getter（D3——每次属性访问重取当前 pi.events，reload 重跑 factory
  // 后自动路由新 pi），spread 会对 getter 求值一次并快照成静态值。run 启动于 pi
  // reload 前、完成于 reload 后时，经旧 pi 的写路径（历史形态：finalizeRun 的
  // pending:unregister emit，被 assertActive 拒绝、注销事件静默丢失；现行形态：
  // pending:register emit / appendEntry 直落同理）静默丢副作用（幽灵 pending 条目，
  // skill-reload e2e 实证——unregister 侧已由直落 + 调用时解析注入根治，reload
  // closeout D4）。原型链视图把 getter 留在原型上，属性访问仍逐次现读；spread 形态下
  // 未来 deps 新增任何 getter 都会复发同族快照缺陷，故在构造层面排除。
  //
  // onRunDone 覆盖必须走 Object.defineProperty（DefineOwnProperty 语义）、禁止普通
  // 赋值（Set 语义）：生产装配 lazyDeps（workflow-events.ts）的全部成员都是
  // getter-only accessor（含 onRunDone），普通赋值沿原型链命中同名无 setter 的
  // accessor → 严格模式抛 TypeError（Bun/JSC「Attempted to assign to readonly
  // property.」/ V8「Cannot set property ... which has only a getter」），run 派发
  // 即炸（skill-reload e2e 复验实证，2026-09-19）。defineProperty 在视图上定义
  // 自身数据属性，不查原型 setter，两种原型形态（数据属性/getter-only）均合法；
  // eventBus 等其余成员仍走原型链现读，D3 语义不变。
  const depsWithTerminalCleanup: LifecycleDeps = Object.create(deps);
  Object.defineProperty(depsWithTerminalCleanup, "onRunDone", {
    value: (doneRun: WorkflowRun): void => {
      disposeSignalAbortListener(run);
      deps.onRunDone?.(doneRun);
    },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  // 自引用——worker-message-pump rebuildRuntime 需要 handlers 参数（handlers 引用自身）
  const handlers: WorkerHandlers = {
    async onMessage(raw: unknown): Promise<void> {
      await handleWorkerMessage(run, raw, depsWithTerminalCleanup, handlers);
    },
    async onError(err: Error): Promise<void> {
      await handleWorkerError(run, err, depsWithTerminalCleanup, handlers);
    },
    async onExit(code: number, handle: WorkerHandle): Promise<void> {
      // H-2：用 worker-host 传入的 handle（即真正触发 exit 的那个 handle），而非
      // run.runtime?.worker——[HISTORICAL] 原 rebuild 重试竞态注释（replaceRuntime
      // 生产调用方已删，ADR-0122）；运行期 runtime 恒为 start 时绑定实例
      // 为新 handle，导致 handleWorkerExit 内的 isCurrent 检查误判（漏判 stale exit 或
      // 误杀新 worker）。G-025 检查仍在 handleWorkerExit 内（handle.isCurrent）。
      await handleWorkerExit(run, code, handle, depsWithTerminalCleanup, handlers);
    },
  };
  return handlers;
}

// ── runWorkflow ──────────────────────────────────────────────

/**
 * rfl 仪表（tier-1 §7.1）：向 spec.args 原地注入稳定 _runId。全部 args 入口都经
 * runWorkflow 这一 choke point；
 * rebuildRuntime 复用 run.spec.args 同一对象（worker-message-pump.ts），worker rebuild
 * 后脚本侧 $ARGS._runId 不漂移——修复「rebuild 回退 run-<Date.now()> 导致同一
 * 逻辑 run 碎裂到多个 state 目录」。注入在 validateRunArgs 之后，不参与脚本
 * 参数 schema 校验（引擎内部字段）。
 */
function injectRunId(spec: RunSpec, runId: string): void {
  if (spec.args && typeof spec.args === "object") {
    spec.args._runId = runId;
  }
}

/** P1-2: pre-aborted signal → fail fast（run 创建前抛，zero side effects）。 */
function assertSignalNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error("Workflow run aborted before start");
  }
}

/**
 * 派发期静态 lint 闸失败（runWorkflow 在 createRunningRun 之前抛出）。
 *
 * 拦截范围 = 全部 error 级 finding（方言 R-* + meta 质量 / legacy 族），不只方言族——
 * 摘要行因此中性（不笼统归因方言）；finding 行自带 ruleId，归因到具体规则。
 * 文案带 ruleId + 行号摘要（V1-3 契约）：主 agent / 通知侧需要可归因到规则与位置
 * 才能自纠正；恢复指引与 WorkflowScriptSyntaxError 同构（发起期无 AI 生成回路时
 * 用户/agent 需知道怎么改）。
 */
export class WorkflowScriptLintError extends Error {
  readonly workflowName: string;

  constructor(workflowName: string, errorCount: number, summary: string) {
    const plural = errorCount === 1 ? "error" : "errors";
    super(
      `Workflow '${workflowName}' cannot run: script lint errors (${errorCount} ${plural}).\n${summary}\n` +
        `Recovery: fix the violations above (ruleId + line) in the script source before re-running.`,
    );
    this.name = "WorkflowScriptLintError";
    this.workflowName = workflowName;
  }
}

/**
 * 派发前静态 lint 闸（gate D-L 发起位；createRunningRun 之前、validateRunArgs 同
 * chokepoint——失败先于任何副作用）。空脚本文本跳过（旧格式 record 无 scriptSource
 * 字段，无文本可查——与 assertWorkflowScriptSyntax 同款边界）。
 */
function assertWorkflowScriptLint(scriptName: string, scriptSource: string): void {
  if (scriptSource.trim() === "") return;
  const errors = lintScript(scriptSource).findings.filter((f) => f.severity === "error");
  if (errors.length === 0) return;
  const summary = errors
    .map((f) => `  [${f.ruleId ?? "lint"}] L${f.line}: ${f.message}`)
    .join("\n");
  throw new WorkflowScriptLintError(scriptName, errors.length, summary);
}

/** 创建新 run 的 WorkflowRun（按 spec 上限新建 Budget）。 */
function createRunningRun(runId: string, spec: RunSpec): WorkflowRun {
  return new WorkflowRun(
    runId,
    spec,
    {
      budget: new Budget({
        maxTokens: spec.budgetTokens,
      }),
      calls: new Map(),
      trace: new Trace(),
      errorLogs: [],
    },
    { startedAt: new Date().toISOString() },
  );
}

/**
 * 启动 worker（原 startWorkerGuarded 的 timeBudget timer 清理面已随时间预算
 * 机制删除——worker.start 抛错时无残留 timer 需清理）。
 */
function startWorkerGuarded(
  spec: RunSpec,
  deps: LifecycleDeps,
  handlers: WorkerHandlers,
): WorkerHandle {
  return deps.workerHost.start(spec, spec.args, handlers);
}

/**
 * signal abort → abortRun（[OR-7] 命名 listener + run 终态移除，注册表
 * signalAbortDisposers；触发时自移除 = 显式 once 语义）。
 * [B-2] 注册点后移到全部 fail-fast throw（validateRunArgs / 语法闸 / workerHost.start）
 * 成功之后——旧实现先注册 listener，start 等 throw 路径 run
 * 永不到终态，disposeSignalAbortListener 永不被调，同 signal 重试每次泄漏一个
 * listener（MaxListeners 告警面）。移后 throw 路径天然未注册，零泄漏；首个真正
 * 副作用前完成校验的语义保持（addEventListener 本身也是设计意义上的副作用）。
 * 注册点到 store.save 之间无 await（同步段），signal 在此窗口 abort 不可能丢失。
 */
function registerSignalAbortListener(
  run: WorkflowRun,
  runId: string,
  deps: LifecycleDeps,
  signal: AbortSignal | undefined,
): void {
  if (!signal) return;
  const onAbort = (): void => {
    disposeSignalAbortListener(run);
    void abortRun(runId, deps, "External signal aborted").catch((err: unknown) => {
      const msg = toErrorMessage(err);
      logger.error(`[workflow] abortRun on signal failed: ${msg}`);
    });
  };
  signal.addEventListener("abort", onAbort);
  signalAbortDisposers.set(run, () => signal.removeEventListener("abort", onAbort));
}

/**
 * pending-notifications: run 启动 → 注册（所有 workflow 启动路径的单一汇聚点）。
 *
 * 复活形态（同一 runId 的断点续跑）不经本函数：`resumeRun` 的接管后信号点自带
 * `reviveEpoch: true` 申报（差集按世代抵消——缺申报时早先注销会永久抵消复活后的
 * 登记）。本函数只覆盖「run 首次出生」。
 */
function emitPendingRegister(runId: string, deps: LifecycleDeps, spec: RunSpec): void {
  deps.eventBus?.emit(PENDING_REGISTER_ENTRY_TYPE, {
    id: runId,
    type: "workflow",
    name: spec.slug || spec.scriptName || runId,
  });
}

/**
 * 启动一个 workflow run。
 *
 * 流程：创建 WorkflowRun（running，I1 构造期跳过）+ run-created 入队（[Q2/D5]
 * journal 首帧——dispatchRunCreated 的唯一生产调用点；入队先于 worker 启动，
 * 写入 journal 记录的 await 在 store.save 之后）+ makeHandlers + 构建 RunRuntime
 * （worker+gate+controller）+ assignRuntime（注入 runtime，恢复 I1）+ 注册到
 * deps.runs + store.save。
 *
 * @param spec RunSpec（scriptSource 只读；args 会被原地注入 _runId——rfl C2 契约，
 * worker 启动与崩溃重建共用同一 args 对象）
 * @param deps LifecycleDeps（store/workerHost/runner/runs）
 * @param signal 外部 abort signal（可选；abort 时调 abortRun）
 * @returns runId（wf-<timestamp>-<random>）
 * @throws signal 已 abort（pre-abort fail fast）
 */
export async function runWorkflow(
  spec: RunSpec,
  deps: LifecycleDeps,
  signal?: AbortSignal,
): Promise<string> {
  // m3 E9：参数校验单一 chokepoint，钉在所有副作用前（generateRunId/log/signal
  // listener/runs.set/workerHost.start/store.save/pending:register）。校验失败时
  // zero side effects。coerceTypes 原地规范化 spec.args——worker 启动与崩溃重建
  // 共用同一对象（run.spec === spec），恢复路径参数一致。
  validateRunArgs(spec);

  // [D-撞名 / 第 4 道检查扩展到派发期] 语法闸：手工编写或从别处拷进工作流目录的脚本
  // 不过生成期校验（generateWorkflowScript 只服务 AI 生成路径）。脚本顶层重声明宿主
  // 预声明名（args / $ARGS / agent / …）时，Worker 以**异步**语法错暴露，丢分类与
  // 行号。此处与
  // validateRunArgs 同 chokepoint（worker 启动前、失败零副作用），抛
  // WorkflowScriptSyntaxError（生成期同款诊断 + 恢复指引）。空脚本源跳过（旧格式
  // record 无文本可查，见 assertWorkflowScriptSyntax 头注）。
  assertWorkflowScriptSyntax(spec.scriptName, spec.scriptSource);

  // [gate D-L 发起位] 方言 lint 闸：生成期闸（generateWorkflowScript 4c）只服务 AI
  // 生成路径，手工编写或从别处拷进的脚本不经它。语法闸同 chokepoint，失败零副作用
  // （createRunningRun 之前）。空脚本源跳过语义同 assertWorkflowScriptSyntax。
  assertWorkflowScriptLint(spec.scriptName, spec.scriptSource);

  const runId = generateRunId();
  injectRunId(spec, runId);
  deps.log?.("debug", "workflow:lifecycle", "runWorkflow start", { runId, scriptName: spec.scriptName });

  // P1-2: pre-aborted signal → fail fast
  assertSignalNotAborted(signal);

  const run = createRunningRun(runId, spec);

  // [Q2/D5] run-created 正点发射（journal 首帧，唯一生产落点）。入队先于 worker
  // 启动（竞态结构性消除，L4 A4 附带发现 8 跑 1 实测）：dispatchRunCreated 经
  // enqueueRunDispatch 同步入队（执行异步），startWorkerGuarded 之后 worker 首个
  // agent() 的 agent-started 必然排在 created 之后执行——旧实现 created 在
  // store.save（await 让出事件循环）之后才入队，worker 极快时 ask 帧先入队，在
  // created 态表外转移被 yielded 吞（丢 6 帧：3×agent-started + 3×agent-settled）。
  // 修复形态裁决：run-created 入队先行（候选②），候选①「created 态缓冲重放」被
  // 否——重放 = 靠引导静默补齐时序倒置，与 pump dispatchRunTrigger 的既有裁决
  // （表外转移 fail-fast 不补投）冲突。await 留在 store.save 之后原位，保持
  // 「runWorkflow 返回 ⟹ 派生视图可查」语义不变。
  // 取舍登记：workerHost.start 抛错路径上 created 帧可能已落 journal（孤儿首帧，
  // runId 不复用、无 fold 消费方，可接受）；失败 = journal IO 错误，取证侧降级
  // 不阻断创建主链（对齐 SW-DATA-3：error 留痕后继续——此时该 run 的后续事件因
  // fold 停在 created 而表外转移 fail-fast，事件丢失可归因到本条 error 日志）。
  // 宿主会话锚现读（dmg-r2-5：run-created 帧 rootSessionId 的载荷源——同 cwd 多
  // 会话下 runtime 网关 runId 路由的精确归属判据）。deps 未注入（旧测试 deps）时
  // undefined = 帧不落字段（旧格式行形态，读侧放行）。
  const createdDispatch = dispatchRunCreated(run, deps.getSessionRootId?.() ?? undefined);

  const handlers = makeHandlers(run, deps);
  const controller = new AbortController();
  const worker = startWorkerGuarded(spec, deps, handlers);
  const runtime = new RunRuntime(worker, controller);

  // assignRuntime（注入 runtime，恢复 I1：running ⟺ runtime!==undefined）
  run.assignRuntime(runtime);

  // 注册到 deps.runs（assignRuntime 之后——构造到 assignRuntime 之间 run 处于
  // I1 跳过窗口（running 而 runtime undefined），后移保证窗口对外不可见；
  // worker.start 抛错时 run 未注册，无孤儿 run 残留）
  deps.runs.set(runId, run);

  registerSignalAbortListener(run, runId, deps, signal);

  await deps.store.save(run);
  deps.log?.("debug", "workflow:lifecycle", "run saved", { runId });

  try {
    await createdDispatch;
    // [W1 / D1] v2 注册条目（首帧写入 journal 记录成功后写——锚点语义：条目指向的
    // journal 此刻已在盘，无悬挂锚）。appendWorkflowRecordRegisteredEntry 内含
    // best-effort 围栏与 recordPath 可寻址检查（vitest 防线跳过）。
    appendWorkflowRecordRegisteredEntry(run, deps);
  } catch (err) {
    const msg = toErrorMessage(err);
    logger.error(
      `[workflow] run-created journal dispatch failed (runId=${runId}): ${msg} — ` +
        "run continues; its event journal stays unseeded (projection falls back to missing state)",
    );
  }

  // pending-notifications: run 启动 → 注册（actionRun / 未来入口全覆盖）
  deps.log?.("debug", "workflow:lifecycle", "emit pending:register", { runId });
  emitPendingRegister(runId, deps, spec);
  deps.log?.("debug", "workflow:lifecycle", "emit pending:register done", { runId });

  return runId;
}

// ── abortRun ─────────────────────────────────────────────────

/**
 * 中止 workflow（running）。
 *
 * **已终局 no-op**（[W2/V1] 判据 isRunSettled）：已终局 run 不重复 abort。
 * **A4 原子性**：runtime 释放由 finalizeRun 显式 releaseRuntime 承载（原两态机
 * transition 内联副作用随写点删除上提，[W2/V1 D1]）。
 *
 * @param runId
 * @param deps
 * @param reason 可选中止原因（存 run.state.error）
 * @param doneReason 终态原因（默认 "aborted"）
 * @throws runId 不存在
 */
export async function abortRun(
  runId: string,
  deps: LifecycleDeps,
  reason?: string,
  doneReason: DoneReason = "aborted",
): Promise<void> {
  const run = deps.runs.get(runId);
  if (!run) {
    throw new Error(`Workflow '${runId}' not found`);
  }

  deps.log?.("debug", "workflow:lifecycle", "abortRun", { runId, reason, doneReason });

  // 已终局 no-op（[W2/V1] → [D6(a) 第 1 步] 判据换源 isRunSettled = 进程内终局记录
  // 注册表；活体终局经 dispatch 链 note、重新加载的终局经重建点 noteRebuiltSettlement
  // 注入，聚合状态字段不再参与判定）。
  if (isRunSettled(run)) {
    deps.log?.("debug", "workflow:lifecycle", "abortRun no-op: already settled", { runId });
    return;
  }

  if (reason) {
    run.state.error = reason;
  }
  // [OR-3] 先广播 abort 再终局化（finalizeRun 内 releaseRuntime→terminate，
  // terminate 之后广播发不进去）——worker 侧 pending 优雅解阻
  broadcastAbortToWorker(run, reason ?? `Workflow aborted (${doneReason})`);
  // [OR-7] run 终态：移除 signal abort listener（幂等；abort 由 signal 触发时
  // listener 已在 onAbort 内自移除，此处为其余 abort 入口的收尾；即使 finalizeRun
  // 因并发终态化让位，WeakMap 条目也应清除，不依赖 transition 成败）
  disposeSignalAbortListener(run);
  // A4 + C-4: transition 内部 releaseRuntime（cleanup before mutate）；到达 done 终态
  // → 注销 pending-notification + 通知 Interface 层（D5-② 终态 coda 收敛为
  // worker-message-pump 的 finalizeRun 单写点——OR-8 in-flight 收尾 + save best-effort
  // （SW-DATA-3）不再向上抛，内存态已终态，调用方无需因落盘失败收到 abort 异常；
  // OR-4/B-4 unregister 与 onRunDone 各自独立围栏）
  await finalizeRun(run, deps, doneReason, { context: `abortRun (${doneReason})` });
}

// ── terminateRunningRuns（session 切换/关闭：终止全部 running run） ────────

/**
 * 终止 deps.runs 中全部 running run（session 切换 / session 关闭时调用）。
 *
 * [D11] 统一中断（2026-09-29 用户裁决）：全部 running run 被动失联一律转
 * interrupted 暂停态（落 run-interrupted(terminated)，可再 resume）——被打断
 * 不等于失败，failed 会谎报「执行失败」；来源不再分叉（原 resume 来源标记
 * 进程内注册表随分叉消失整体删除）。
 *
 * per-run 序列：`state.error = reason` → 优雅解阻（broadcastAbortToWorker）+
 * signal listener 收尾 → 中断转移（[D15] interruptRun 入口——零终局副作用：
 * 不写 manifest 派生缓存、不发终局通知、不落 pending:unregister）→ 在途 call
 * 观测侧收尾（closeOutInFlightCalls——record 侧无 settled 帧的 call 天然在
 * 「未完成」侧，resume 按三档恢复处置）→ 执行资源释放（releaseRuntime + 引擎
 * 窗口实例 dispose，时序红线对齐 finalizeRun：在途收敛之后释放实例）。
 *
 * 用户可见性：中断态经 v2 中断条目（appendInterruptedEntry）进 workflow 列表
 * （「已中断（可续跑）」，场景 25 派生视图断言），无聊天流完成通知——session 切换/
 * 关闭语境下主 agent 已离开本 session，注入完成通知只会把消息发给已离开的
 * session（对齐 session_start 恢复先例）。
 *
 * 单 run 失败（try/catch + log 带 runId/reason）不中断其余 run——终止是批量收尾，
 * 一个 run 落盘失败不应放走其余 run 的中断状态。
 *
 * @param deps LifecycleDeps（runs/store/eventBus/log）
 * @param reason 终止原因（写入 run.state.error，如 "Session switched: run terminated"）
 */
export async function terminateRunningRuns(deps: LifecycleDeps, reason: string): Promise<void> {
  for (const run of deps.runs.values()) {
    // [W2/V1 → D6(a) 第 1 步] 已终局 run 跳过（判据换源 isRunSettled——终局记录
    // 注册表；重新加载 done run 的注册表条目由重建点 noteRebuiltSettlement 注入）。
    if (isRunSettled(run)) continue;
    try {
      deps.log?.("debug", "workflow:lifecycle", "terminateRunningRuns: run → interrupted", { runId: run.runId, reason });
      run.state.error = reason;
      // [OR-3] 同 abortRun：先广播 abort 再转移（worker 侧 pending 优雅解阻）
      broadcastAbortToWorker(run, reason);
      // [OR-7] 移除 signal abort listener（本路径不走 onRunDone——显式收尾）
      disposeSignalAbortListener(run);
      // 中断转移（[D15] interruptRun 入口）。幂等让位：重复 terminate 对已
      // interrupted 的 run 表外转移 fail-fast → 返回 false，无重复帧。
      const interrupted = await interruptRun(run.runId, {
        errorCode: "terminated",
        reason,
        workflowName: run.spec?.scriptName,
        appendInterruptedEntry:
          deps.appendEntry !== undefined
            ? (entry) => deps.appendEntry?.(WORKFLOW_RECORD_CUSTOM_TYPE, entry)
            : undefined,
      });
      // 在途 call 观测侧收尾（内存翻取消终态——观测纪律不变）
      closeOutInFlightCalls(run);
      // 执行资源释放：worker/controller 停止（中断后无活体），引擎窗口实例
      // dispose（时序红线：在途收敛之后释放实例）。
      run.releaseRuntime();
      await disposeWorkflowWindowEngineState(run.runId, "aborted", "terminateRunningRuns [D11] unified interrupted");
      if (interrupted) {
        deps.log?.("debug", "workflow:lifecycle", "run interrupted (resumable)", { runId: run.runId, reason });
      }
    } catch (err) {
      const msg = toErrorMessage(err);
      logger.error(
        `[workflow] terminateRunningRuns interrupted failed for run ${run.runId}: ${msg} (reason: ${reason})`,
      );
    }
  }
}

// ── evictDoneRunsBeyondCap（done run 内存淘汰，原地裁剪函数） ────────

/**
 * 淘汰 runs Map 中超出保留窗口的已终局 run，返回本次淘汰数量。
 *
 * 规则（契约 W3C1；[W2/V1 D1] 判据与排序键换源后的形态）：
 * 1. **终局白名单**：仅 `isRunSettled` 可淘汰——判据 = 进程内终局记录注册表，
 *    活体终局经 dispatch 链 note、重新加载的终局经重建点 noteRebuiltSettlement 注入
 *    （[D6(a) 第 1 步] 换源后不再读聚合状态字段）。活跃执行 run 永不淘汰，即使排序
 *    键缺失也绝不参与排序淘汰。
 * 2. **排序**：[W2/V1 D1] 排序键换终局帧时间戳——settledRecordOf().settledAt
 *    （journal run-settled 帧自带时序；活体终局后 meta.completedAt 不再更新）。
 *    注册表 miss（防御异常形态：终局记录已被回收而 run 仍在册）回落
 *    `meta.completedAt`，两者均缺失 fallback 0——数值最小=最旧，先被淘汰。
 * 3. **tie 稳定排序**：比较器三态返回（相等返回 0），Array#sort 稳定性（Node≥12）
 *    保持元素原序——原序 = Map 插入序 = 创建序，tie 组内先创建者视为更旧先被淘汰
 *    （kill-9 批量恢复同 ms 时间戳场景的确定性保证）。
 * 4. **淘汰执行**：超限数 excess = settledCount - keepDone（<=0 时 no-op 返回 0），
 *    对升序前 excess 项逐个 `runs.delete(runId)`，并同步回收终局记录注册表条目
 *    （forgetSettledRecord——注册表与内存 run 同生命周期）。
 * 5. **边界不变式**：禁止按 Map 插入序直接淘汰——插入序 = 创建序，与终局序可能
 *    相反（先创建的 run 完成最晚），插入序淘汰会在其自身 onRunDone 同步裁剪中
 *    淘汰它，消费方轮询窗口内 get 不到 → 误判 run 丢失。
 * 6. **副作用边界**：只清内存 runs Map 与终局记录注册表，不动磁盘 state 文件与
 *    manifest、不发任何事件。
 *
 * @param runs per-session 的 run 注册表（原地裁剪）
 * @param keepDone 已终局 run 保留数（生产传 MAX_RETAINED_DONE_RUNS）
 * @returns 本次淘汰的 run 数量
 */
export function evictDoneRunsBeyondCap(
  runs: Map<string, WorkflowRun>,
  keepDone: number,
): number {
  // 显式白名单：仅已终局参与淘汰（活跃 run 误删即功能破坏）
  const settled = Array.from(runs.values()).filter((r) => isRunSettled(r));
  const excess = settled.length - keepDone;
  if (excess <= 0) return 0;
  // [W2/V1 D1] 排序键 = 终局帧时间戳（注册表；重新加载 run 的条目 = 重建 fold 注入的
  // run-settled 帧时序）→ 注册表 miss 回落 meta.completedAt → 0 兜底；
  // 数值升序 = 时间升序，缺失 fallback 最小 = 最旧先淘汰
  const keyOf = (r: WorkflowRun): number =>
    settledRecordOf(r.runId)?.settledAt ?? (Date.parse(r.meta.completedAt ?? "") || 0);
  // 三态比较器 + sort 稳定性：tie 保持 Array.from 的 Map 插入序（=创建序）——
  // 先插入者更旧先淘汰，禁止按插入序直接 slice 淘汰（边界不变式 5）
  settled.sort((a, b) => keyOf(a) - keyOf(b));
  for (const r of settled.slice(0, excess)) {
    runs.delete(r.runId);
    forgetSettledRecord(r.runId);
  }
  return excess;
}

// ── recoverCrashedRuns（kill-9/崩溃恢复装配，D8/B1 → [D2]/[D15] 中断收编） ────

/**
 * 崩溃恢复循环的宿主事件外置 hooks（core 平台中立，宿主注入专属行为）。
 *
 * pi 宿主在 onRunRecovered 中发射 `pending:unregister` 事件（pending-notifications
 * 扩展的注销信号灯）；zsw/第三宿主可接自己的通知通道。不注入 = 无宿主事件，
 * 恢复语义（中断转移 + 淘汰）不受影响。
 */
export interface RecoverCrashedRunsHooks {
  /**
   * 每个 running 遗留被中断收编的 run 恰好调用一次。
   *
   * payload 形状对齐 pi `pending:unregister` 事件：`{ id: runId, reason: "interrupted" }`
   * ——宿主可直接把 payload 转发到自己的事件总线。
   *
   * 错误围栏：回调同步 throw 经 core logger facade warn 留痕后被吞掉，恢复循环
   * 继续其余 run（转移/条目不受影响）——与「单 run 失败不中断其余」容错口径对称。
   */
  onRunRecovered?: (payload: { id: string; reason: string }) => void;
  /**
   * [D2] 中断条目补写通道（主 session appendEntry 面；缺省 = 不写条目）。
   * run-interrupted 转移事件写入 journal 记录后调用——收编产物的条目半边（status 'interrupted'
   * 暂停态收敛词，[D2] 宿主派生视图裁决②）。错误围栏与 onRunRecovered 同款。
   */
  appendSettledEntry?: (customType: string, data: unknown) => void;
}

/**
 * recoverCrashedRuns 的计数结果（宿主启动日志/健康检查侧用）。
 *
 * `recovered` 只计 running 遗留被中断收编的条数；`loaded` 是 loadAll
 * 重新加载的全量数（含 done 历史）——两者分开口径，避免宿主把「重新加载 N 条」
 * 误报为「恢复 N 条」。
 */
export interface RecoverCrashedRunsResult {
  /** loadAll 重新加载的 run 总数（含 done 历史）。 */
  loaded: number;
  /** running 遗留被中断收编的条数（0 = 无崩溃遗留）。 */
  recovered: number;
}

/**
 * 崩溃恢复装配（原 D8/B1 四步 → [D2]/[D15]/[D1] 后三步）：loadAll → 中断收编 →
 * evict。
 *
 * 平移自 pi 壳 session_start 恢复循环与 zsw orchestration-host recoverOrphans
 * （pending:unregister 为唯一宿主差异点——经 {@link RecoverCrashedRunsHooks} 外置）。
 *
 * 步骤语义：
 * 1. **loadAll**：从 store 全量重新加载运行状态快照（[D1] record 流 fold 重建）。失败向上抛
 *    ——fail-fast 策略（pi 的 storeHealthy=false 停初始化）是宿主职责，调用方
 *    catch 后自行决定；
 * 2. **中断收编**（[D15] 发起侧第三路，经 terminal-actions.interruptRun 入口）：
 *    残留 running run（进程被杀，worker 必死）逐个落 run-interrupted 转移事件
 *    （[D2] running → interrupted 暂停态——崩溃 ≠ 失败，可 resume）+ 中断条目
 *    补写 + 宿主事件（hooks）。**v1 兼容尾段已删除**（[D15] 豁免条款删除：原
 *    「收编时对 v1 实体覆盖写终态快照」依赖的覆盖写语义在
 *    [D1] store 单模式重写后不存在——收编不再覆盖任何文件，只追加转移事件；
 *    启动收编触达 v1 形态实体由 loadAll 的只认 record 流构造性跳过——v1 历史
 *    run 不复活，其两件遗留文件按 [D1] 历史数据处置不读不写，跟随裁决点 7 清理
 *    消亡）。单 run 收编失败仅记日志不中断其余 run——恢复天然幂等，下次启动重试；
 * 3. **evict**：全量重新加载后立即 `evictDoneRunsBeyondCap(runs,
 *    MAX_RETAINED_DONE_RUNS)`——done run 内存有界性；只 delete 内存
 *    Map 条目，磁盘文件不动。
 *
 * 所有 loaded run（含 done）都注册进 runs Map（runId → WorkflowRun）——done run
 * 也入 Map 供列表/查询消费。
 *
 * @param store RunStore port（loadAll）
 * @param runs per-session 的 run 注册表（原地写入 + 淘汰）
 * @param reason 恢复原因（run-interrupted 帧载荷 reason，如
 *   "Process killed (kill-9 or crash recovery)"）
 * @param hooks 宿主事件外置（可选）
 * @returns 计数 `{ loaded, recovered }`——recovered 只计中断收编条数
 * @throws store.loadAll 失败时原样抛出（步骤 1）
 */
export async function recoverCrashedRuns(
  store: RunStore,
  runs: Map<string, WorkflowRun>,
  reason: string,
  hooks?: RecoverCrashedRunsHooks,
): Promise<RecoverCrashedRunsResult> {
  // 步骤 1：loadAll（失败上抛，宿主决定 fail-fast 策略）
  const loaded = await store.loadAll();
  let recovered = 0;

  for (const run of loaded) {
    // 收编候选 = 未终局的重建 run（[D6(a)] 判据换源 isRunSettled——原读聚合
    // status === "running"，重建 run 的 status 与「流上有无 run-settled 帧」一一
    // 对应，注册表条目由壳重建点注入，两判据等价；已中断 run 仍进入本分支，由
    // interruptRun 的表内让位承接双重启幂等）。
    if (!isRunSettled(run)) {
      run.state.error = reason;
      // 步骤 2：中断收编（[D15] 入口接线——run-interrupted 转移事件 + 中断条目，
      // [D2] interrupted 暂停态非终局；收编不再覆盖任何文件，v1 尾段已删）。
      // 双重启幂等由入口两道承接（三面证据前置 + 表外转移 fail-fast 让位——
      // IllegalTransitionError 返回 false 不计数不补条目）；loadAll 侧条目幂等由
      // 壳 rebuildRunsFromRecordStreams 的条目抑制承接。
      // 失败围栏：record IO error 留痕后继续（收编是旁路维护不放大失败——A-5
      // 语义降级，run 保持 running 形态待下次启动重试收编）。
      try {
        // journalDir 显式注入：RunStore port 的 stateFilePath（record 流绝对路径）
        // 取 dirname——interruptRun 缺省走 resolvePiWorkflowRunsDir（会话锚未绑定时
        // fail-fast；启动恢复发生在 initSession 绑定前，缺省路径必然解析失败，
        // 收编被围栏吞成 recovered=0。2026-11-05 三方宿主探针实证）。
        const journalDir = dirname(store.stateFilePath(run.runId));
        const adopted = await interruptRun(run.runId, {
          // [D2] 中断来源标记：崩溃收编 = crashed（RunErrorCode 中断族新成员——
          // 设计 §3.1 事件表已登记）。
          errorCode: "crashed",
          reason,
          journalDir,
          workflowName: run.spec?.scriptName,
          appendInterruptedEntry:
            hooks?.appendSettledEntry !== undefined
              ? (entry) => hooks.appendSettledEntry?.(WORKFLOW_RECORD_CUSTOM_TYPE, entry)
              : undefined,
        });
        if (adopted) {
          recovered += 1;
          // 内存派生视图同步（[D2] 中断标记）：record 侧转移事件已落，聚合侧
          // meta.interruptedAt 同步置位——runSummary 派生视图 'interrupted'（CLI/TUI
          // 不显示僵尸「运行中」；fold 重建路径同款写点见壳 foldRecordStreamToRun）。
          run.meta.interruptedAt = new Date().toISOString();
        }
      } catch (err) {
        const msg = toErrorMessage(err);
        logger.warn(
          `[workflow] recoverCrashedRuns interrupt dispatch failed for run ${run.runId} (recovery continues): ${msg}`,
        );
      }
      // [OR-8] 重新加载的 running 聚合可携带 in-flight call（崩溃瞬间的 running 节点）——
      // 内存观测侧收尾为取消终态（观测纪律不变；[D2] 中断非终局，record 侧无
      // settled 帧的可续语义由 fold 承接——在途 call 天然在「未完成」侧）。
      closeOutInFlightCalls(run);
      // 宿主事件外置点：pi 发 pending:unregister（对齐既有 emit 位置——中断转移
      // 后）。错误围栏：宿主回调同步 throw 只 warn 不中断循环。
      try {
        hooks?.onRunRecovered?.({ id: run.runId, reason: "interrupted" });
      } catch (err) {
        const msg = toErrorMessage(err);
        logger.warn(
          `[workflow] recoverCrashedRuns onRunRecovered hook failed for run ${run.runId} (recovery continues): ${msg}`,
        );
      }
    }
    runs.set(run.runId, run);
  }

  // 步骤 3：done run 内存有界性。kill-9 恢复转出的 done run
  // completedAt 为 transition 时刻（全局最新）必在保留端；多条恢复 run 同 ms
  // completedAt → tie 稳定排序（evictDoneRunsBeyondCap 契约）。
  const evicted = evictDoneRunsBeyondCap(runs, MAX_RETAINED_DONE_RUNS);
  if (evicted > 0) {
    logger.debug(
      `[workflow] recoverCrashedRuns evicted ${evicted} done runs beyond cap (keep=${MAX_RETAINED_DONE_RUNS})`,
    );
  }
  return { loaded: loaded.length, recovered };
}
