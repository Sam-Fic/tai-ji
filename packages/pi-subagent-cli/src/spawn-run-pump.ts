// src/spawn-run-pump.ts
//
// stdout pump + close 收尾 + session 身份回填（自 runSpawnOnce 行为等价提取的
// 子进程生命周期接线点）。身份三路同源：header 行 / get_state 应答（响应行同步
// 路径 + 握手 promise 兜底）/ LC-4 后缀反查——写入口收敛在 identity tracker；
// close 收尾时三路全 miss = 应响亮报错的异常信号，warn 留痕不自动认领。

import type { ChildProcess } from "node:child_process";
import os from "node:os";
import { PassThrough } from "node:stream";

import { isBrokenPipeError } from "@zhushanwen/pi-rpc";
import { getLogger, pumpNdjsonLines } from "@zhushanwen/subagent-engine-sdk";

import { unregisterActiveChild } from "./active-children.ts";
import { dispatchControlResponse } from "./control-responses.ts";
import { toErrorMessage } from "./error-message.ts";
// 经 leaf 子出口取（不进裸 barrel）：bin 的 workspace src 回退形态由 node 原生
// type-stripping 直载，barrel 内无后缀相对导入 node ESM 解析不了（ERR_MODULE_NOT_FOUND），
// leaf 文件零相对导入可安全直载（子出口声明见 extension-protocol package.json，同 main 007edf4ce 形态）。
import { classifyPendingEntryEvent, pendingBashTaskIdsOf } from "@zhushanwen/extension-protocol/pending-entries";
import { extractGetStateFields, type GetStateResult } from "./get-state-handshake.ts";
import type { PromptAckTracker, PromptAckResult } from "./prompt-ack.ts";
import type { RawMirrorWriter } from "./raw-mirror.ts";
import {
  deriveSessionFilePath,
  findSessionFileByHeaderId,
  parseSpawnLine,
  type ExtensionUiRequest,
  type SdkEvent,
  type SpawnSessionHeader,
} from "./spawn-event-adapter.ts";
import type { SpawnRunCallbacks } from "./spawn-runner.ts";

const logger = getLogger("session-runner");

/** 无效 stdout 行的日志截断长度（够诊断、不刷屏）。 */
const INVALID_LINE_LOG_CHARS = 160;

/** 信号退出码合成基值（close 无 code 只有 signal 时按 POSIX 128+signo 约定折算非零）。 */
const SIGNAL_EXIT_CODE_BASE = 128;

/** 信号名 → 编号（SIGTERM=15 等）。os.constants.signals 反查；未知信号回退 0（保持裸 128 口径）。 */
function signalNumberOf(signal: NodeJS.Signals): number {
  const signals = os.constants.signals as Record<string, number>;
  return signals[signal] ?? 0;
}

/**
 * child 'error' 事件（spawn 失败——子进程从未运行）的收尾退出码。POSIX
 * command-not-found 惯例值：与 128+ 信号折算族同为非零异常口径，且语义上贴近
 * 「找不到可执行文件」（典型 ENOENT）。
 */
const SPAWN_ERROR_EXIT_CODE = 127;

/**
 * 杀链失败（进程仍活，run 被 killChild 手动 settle）的收尾退出码。非零失败口径，
 * 但不走 128+signo 折算——那是「被信号杀死」的成功收割口径（normalizeExitCode）；
 * 杀失败是「进程未死、杀链违约」，取 POSIX 惯例的 kill 失败值（GNU timeout 同
 * 语义：125 = timeout/kill 自身失败，与 126 不可执行 / 127 未找到区分）。
 */
export const KILL_FAILED_EXIT_CODE = 125;

/**
 * [kill-chain-architecture §3.3] killChild 杀链失败（进程仍活）的 exitPromise 手动
 * settle——第三个触发源，与 settled resolve / close finalizer 并列：杀不死的进程永不
 * 发 close，等事件 = run 永悬挂。exitResolved 幂等门吸收迟到赛跑（run 已收尾则
 * no-op；反向——本 settle 先行、进程随后真死的迟到 close 由 promise 二次 resolve
 * no-op 吸收，close finalizer 清理照常执行）。
 */
export function settleExitAsKillFailed(
  deps: Pick<StdoutPumpDeps, "child" | "subagentId" | "runEnd">,
  err: unknown,
): void {
  if (deps.runEnd.exitResolved === true) return;
  deps.runEnd.killFailed = err;
  deps.runEnd.endedCleanly = false;
  deps.runEnd.exitResolved = true;
  logger.error(
    `[session-runner] kill failed for ${deps.subagentId} (pid ${String(deps.child.pid)} still alive; run finalized as failure without waiting for close)`,
    { detail: toErrorMessage(err) },
  );
  deps.runEnd.resolveChatRun?.(KILL_FAILED_EXIT_CODE);
}

/** run 收尾状态（轮收敛（agent_end/agent_settled）与 close 收尾共享的可变句柄）。 */
export interface RunEndState {
  /**
   * 轮终置位（队列排空后的轮终 agent_end / agent_settled）：主动收割的 close 按成功口径
   * （exit 0）收尾。[subagent-observability §3.3.1] 置位受双重事实门控——① 错误停因事实
   * （terminalErrorFact）在场时保持 false（settled 不再是任何置 0 依据）；② P3 队列
   * 事实：follow-up/steer 队列非空的 agent_end 是中间边沿（run 将 continue），不置位，
   * 仅队列排空后的轮终边沿置位。handled 短路（P6-A）不置位——其语义 = agent 终态
   * 边沿到达，接管收割不是 agent 轮终边沿（解释标记走 promptHandledNoRun）。
   */
  endedCleanly: boolean;
  /**
   * child 'error' 事件的消息快照（spawn 失败形态：子进程从未运行）。error 事件
   * 先于真实 close 到达且 promise 已被手动收尾 settle——真实 close 的退出码参数
   * 不再生效，终态装配只能靠此快照区分「从未启动」与正常退出（exitCode 判定链
   * 见 spawn-runner collectOutcome）。
   */
  childErrorMessage?: string;
  /** agent_settled 的 run resolve 句柄（exitPromise executor 内落位）。 */
  resolveChatRun?: (code: number) => void;
  /**
   * resolve 时刻的真实轮数快照（agent_settled 传出，见 SdkTranslatorOpts.onAgentSettled；
   * [P5 计账] 已按失败尝试排除）。agent_settled 消费方随后按轮清零 record.turnCount
   * （SP-9），收集侧以本快照恢复成功 run 的真实轮数；undefined = agent_settled 未到达
   * （失败路径），子代理值即真实值。
   */
  settledTurnCount?: number;
  /**
   * [M2 D3] prompt 送达失败的结算结果（tracker onFailure 落位；collectRunResult
   * 据此把退出码文案覆盖为 engine_prompt_not_delivered / engine_prompt_rejected
   * 错误码前缀终态——不是裸「子进程退出 137」）。undefined = 送达链路无失败。
   */
  promptAckFailure?: PromptAckResult;
  /**
   * [subagent-observability §3.3.1] 收尾边沿结构化轮终事实（translator onErroredEnd
   * 落位）：错误停因 + errorMessage + aborted 三源判别产物。collectRunResult 据此
   * 产出终态 error 文案（真实死因优先于退出码文案）与 FailureCause 分类输入。
   */
  terminalErrorFact?: import("./spawn-event-translator.ts").EngineRoundErrorFact;
  /**
   * [subagent-observability P5 计账] agent_settled 快照的剩余半面（失败尝试切片基 +
   * retryAttempts）——collectRunResult 传给 collectOutcome 做 usage 切片与计数上报。
   */
  settledAccounting?: { finalAttemptTurnBase: number; retryAttempts: number };
  /**
   * [pending-hold] bash 域后台任务在册集合（pump 拦截层经 entry_appended(pending:register
   * /pending:unregister) 事件维护，见 applyPendingEntryEvent）：agent_settled 收割前检查
   * ——非空 = 挂起收割（不 resolve 不 kill），等完成事件 steer 唤醒的下一轮 settle（集合
   * 已清）再收割。只收 data.type==="bash" 的 register：workflow/session 债权不阻塞收割
   * （与 sleep-poll-guard 的分域口径同源）。detached 任务不进 pending 体系（扩展侧
   * 跳过 emit），集合里天然不出现。
   */
  bashPendingTaskIds: Set<string>;
  /**
   * [pending-hold R3] entry_appended 拦截层累计的 pending 原始条目（仅 pending 两类）——
   * 在册集合不再由增量 Set 维护，而是每次由共享投影 `pendingBashTaskIdsOf(累计)` 现算
   * （单源 = extension-protocol 差集规则）。只供 pump 内部使用。
   */
  pendingEntrySlices?: unknown[];
  /** [pending-hold] 曾因 pending 挂起收割的事实位（诊断/日志引用；布尔即可）。 */
  heldForPendingTasks?: boolean;
  /**
   * [subagent-observability §3.3.1 turn-limiter 耗尽事实位] limiter abort 经
   * buildTranslatorOpts 的 abort 包装置位（didAbort 事实位镜像）——limiter abort
   * 是 SIGKILL 直杀路径，进程死前没有 message_end 停因可采，本位是三源判别的
   * turn-budget 支事实载体（FailureCause harness.turn_budget_exhausted）。
   */
  turnBudgetExhausted?: boolean;
  /**
   * [subagent-observability §3.3.9/UC-10] limiter 耗尽事实（{used, limit}，abort 边沿
   * 一次产出）：collectRunResult 随 turnBudgetExhausted 事实位传给 collectOutcome，
   * cause.budget 结构化承载。undefined = 事实缺席（轮失败事实不受影响）。
   */
  turnBudgetExhaustion?: import("./turn-limiter.ts").TurnBudgetExhaustion;
  /**
   * [subagent-observability §3.3.1 P6-A] disposition=handled 且执行从未启动的确定性
   * 立即轮终（isStreaming=false 判定后置位）：回执层成功口径 + engineStopReason 无值 +
   * promptDisposition="handled"，无 FailureCause（无失败发生）。
   */
  promptHandledNoRun?: boolean;
  /**
   * [P6 事件位预筛] 已见任何 run 活动 SdkEvent（pump event 分支置位）——handled
   * 结算的事件位短路门：事件在流 = 执行在途形态，继续等 settled，不做 get_state 查询。
   */
  sawAgentActivity?: boolean;
  /**
   * [P6 结算门] exitPromise 已结事实位（settled resolve / close finalizer 两处置位）——
   * handled 结算与取消赛跑的短路判据。
   */
  exitResolved?: boolean;
  /**
   * [kill-chain-architecture §3.3] 杀链失败事实（killChild 的 reject 落位）：SIGKILL
   * 未投递成功且进程仍活（KillSignalError：EPERM / 不可判定），exitPromise 由 killChild
   * 手动 settle（第三个触发源，与 settled resolve / close finalizer 并列）——杀不死的
   * 进程永不发 close，等事件 = run 永悬挂。undefined = 杀链无失败（成功收割或未触发）。
   * 类型 unknown：reject 载荷除 KillSignalError 外还可能是冒出的编程错误（EINVAL 族）。
   */
  killFailed?: unknown;
}

/** session 身份回填状态机（三路写同源；get_state 监听表随行持有）。 */
export interface SessionIdentityTracker { // oe-exempt:20260930:framework:CLI 泵与 spawn 编排之间的接缝契约（唯一实装 createSessionIdentityTracker；非投机抽象，后续新增引擎会带来第二实装）
  readonly sessionId: string | undefined;
  readonly sessionFile: string | undefined;
  /** header 行：id 落位（无显式路径时按 header 派生 sessionFile 兜底）。 */
  noteHeader(header: SpawnSessionHeader): void;
  /** get_state response 监听登记（握手 + 迟到 response 自弃）。 */
  addStateListener(id: string, resolver: (data: unknown) => void): void;
  /** response 帧分发（一次性消费；未知 id 自弃；失败帧以 undefined resolve）。@returns 是否消费了已登记的 get_state 应答。 */
  dispatchStateResponse(id: string | undefined, success: boolean, data: unknown): boolean;
  /** get_state 字段落位（同步路径 + 握手兜底共用；新值才覆盖）。 */
  applyGetStateFields(fields: GetStateResult): void;
  /** 兜底反查（LC-4）：header/握手全 miss 时按 sessionId 后缀匹配 sessionDir。 */
  fallbackSessionFileByHeaderId(): void;
  /** close 收尾：未决监听表清空。 */
  clearStateListeners(): void;
}

/**
 * session 身份回填状态机。get_state 身份回填走响应行的同步路径（不经握手
 * promise 的 .then 微任务）：同一 stdout data 事件内握手应答行之后的轮终事件行
 * （chat 的 agent_settled → idle 相位 anchor）立即可见 sessionFile——整 chunk
 * 同帧处理时微任务时序不可靠。
 */
export function createSessionIdentityTracker(
  sessionDir: string,
  /**
   * [quota-call-refresh §G2] get_state 应答携带生效模型时的回调（stamp 播种/更新）。
   *
   * 挂在 {@link applyGetStateFields} 单点 = 两条路径共用同一写点：① 握手 promise 的
   * `.then`（spawn-runner）；② stdout 响应行的同步路径（本文件 stateListeners 包装）
   * ——后者任一 get_state 应答都先过 extractGetStateFields，不依赖 sessionFile 在手，
   * 取先生效者（两路写同一 stamp，值同源）。
   */
  onStateAnswer?: (fields: GetStateResult) => void,
  /**
   * 宿主派发即确定的显式 session 文件绝对路径（--session <path>，fresh / resume 皆可）。
   * 提供时作为 sessionFile 初值（header 派生兜底不再覆写；get_state 应答同值不重写）。
   */
  explicitSessionFile?: string,
): SessionIdentityTracker {
  let sessionId: string | undefined;
  let sessionFile: string | undefined = explicitSessionFile;
  const stateListeners = new Map<string, (data: unknown) => void>();

  const applyGetStateFields = (fields: GetStateResult): void => {
    if (fields.modelProvider !== undefined || fields.modelId !== undefined) {
      onStateAnswer?.(fields);
    }
    if (fields.sessionId !== undefined && sessionId === undefined) sessionId = fields.sessionId;
    if (fields.sessionFile !== undefined && fields.sessionFile !== sessionFile) {
      sessionFile = fields.sessionFile;
    }
  };

  return {
    get sessionId() {
      return sessionId;
    },
    get sessionFile() {
      return sessionFile;
    },
    noteHeader(header) {
      sessionId = header.id;
      // 显式 --session 路径已知时不按 header 时间戳命名规则覆写（显式路径才是真实文件）；
      // 无显式路径（旧宿主 / 独立运行形态）保留 header 派生兜底。
      if (sessionFile === undefined) {
        sessionFile = deriveSessionFilePath(header, sessionDir);
      }
    },
    addStateListener(id, resolver) {
      stateListeners.set(id, (data: unknown) => {
        const picked: GetStateResult = {};
        extractGetStateFields(data, picked);
        applyGetStateFields(picked);
        resolver(data);
      });
    },
    dispatchStateResponse(id, success, data) {
      if (id === undefined || !stateListeners.has(id)) return false;
      const resolver = stateListeners.get(id);
      stateListeners.delete(id);
      resolver?.(success ? data : undefined);
      return true;
    },
    applyGetStateFields,
    fallbackSessionFileByHeaderId() {
      if (sessionFile !== undefined || sessionId === undefined) return;
      const found = findSessionFileByHeaderId(sessionDir, sessionId);
      if (found === undefined) return;
      // 走既有回填面（与 M2 回补同一条路）：sessionFile 落位（collectOutcome 的
      // outcome.sessionFile 生效）——run 在 agent_settled 已应答，close 兜底是
      // 子代理补 transcript 锚点的最后时机（只补 sessionFile，sessionId 已知不再变更）。
      applyGetStateFields({ sessionFile: found });
    },
    clearStateListeners() {
      stateListeners.clear();
    },
  };
}

/** run 内 stdout/stdin 诊断计数（[M2 D3] 五元组的计数半面；spawn-runner 闭包读）。 */
export interface PromptRunCounters {
  /** stdin 已写字节（stdin-writer onBytesWritten 累计）。 */
  bytesWritten: number;
  /** 子进程 stdout 总字节（chunk 层累计，含 prompt 前的握手应答与未成行字节）。 */
  stdoutBytes: number;
  /** prompt 写入后的 stdout 字节（promptWritten 置位后按 chunk 累计，含未成行字节）。 */
  stdoutBytesAfterPrompt: number;
  /** prompt 已写入（spawn-runner 在 sendPromptCommand delivered 后置位）。 */
  promptWritten: boolean;
  /** get_state response 已应答（success 与否都算——证明 stdout 活着）。 */
  getStateAnswered: boolean;
  /** 最近一次 SdkEvent 的 type（pump event 分支更新）。 */
  lastEventType?: string;
}

/** 新建归零计数器（spawn-runner 每 run 装配）。 */
export function createPromptRunCounters(): PromptRunCounters {
  return { bytesWritten: 0, stdoutBytes: 0, stdoutBytesAfterPrompt: 0, promptWritten: false, getStateAnswered: false };
}

/** stdout pump 接线依赖（runSpawnOnce 装配后的每 run 依赖集）。 */
export interface StdoutPumpDeps {
  child: ChildProcess;
  subagentId: string;
  callbacks: SpawnRunCallbacks;
  identity: SessionIdentityTracker;
  handleSdkEvent: (raw: SdkEvent) => void;
  enqueueUi: (id: string, request: ExtensionUiRequest) => void;
  stderrTee: { close(): void } | undefined;
  runEnd: RunEndState;
  /** [M2 D3] prompt 回执 tracker（response 分支分发 + chunk 层活性上报；缺省 = 旧形态直通，兼容既有装配/测试）。 */
  promptAck?: PromptAckTracker;
  /** [M2 D3] 诊断计数器（缺省 = 不计数，兼容既有装配/测试）。 */
  runCounters?: PromptRunCounters;
  /**
   * [M3 D6] fd3 raw mirror 写入器（缺省 = 镜像通道未开通，stdout 走原 setEncoding
   * 直路）。开通时 child.stdout 保持原始字节形态：tap 先挂（原始 Buffer，行切分在
   * 写入器内），主解析链经 PassThrough 桥接后再 setEncoding（pumpNdjsonLines 单点）
   * ——两条链消费同一次读取的同一 chunk 序列（tap 先注册，顺序一致）。
   */
  rawMirror?: RawMirrorWriter;
}

/**
 * stdout 行消费（parseSpawnLine 分类 → 身份/事件/响应/UI 各通道 + [M2 D3] 回执分发）。
 * 字节计数与零输出活性上报**不在这里**：它们是 chunk 级事实（{@link wireChildStdoutPump}
 * 的 noteStdoutChunk），行消费器只做解析——否则未成行的 partial chunk（极端大行
 * 慢写）不产生行、既不计字节也不取消计时器，健康 pi 会被误判 not_delivered。
 */
function createLineConsumer(deps: StdoutPumpDeps): (line: string) => void {
  const { subagentId, identity, handleSdkEvent, enqueueUi, promptAck, runCounters } = deps;
  return (line: string): void => {
    const parsed = parseSpawnLine(line);
    if (parsed === null) return;
    switch (parsed.kind) {
      case "header":
        identity.noteHeader(parsed.header);
        return;
      case "event": {
        // [pending-hold] bash 域后台任务在册集合维护：entry_appended 在 translator 词表外
        // （default 丢弃），这里先于 SDK 分发拦截——它不是 agent 活动信号（不置
        // sawAgentActivity / lastEventType，否则零 agent 活动的防伪判据会被误置位），
        // 只驱动在册集合。落盘形态唯一写点 = pending-notifications safeAppendEntry：
        // register data {id, type:"bash", name, registeredAt, sessionId}；
        // unregister data {id, reason, status}。
        if (parsed.event.type === "entry_appended") {
          applyPendingEntryEvent(deps.runEnd, parsed.event);
          return;
        }
        if (runCounters !== undefined) runCounters.lastEventType = parsed.event.type;
        // [subagent-observability P6 事件位预筛] 任何 run 活动 SdkEvent 在流 = 执行在途
        // 形态的事实信号（agent 事件流只在 run 执行期产生）——handled 结算的零成本
        // 短路门置位（主判据仍 = get_state isStreaming 同步查询）。
        deps.runEnd.sawAgentActivity = true;
        handleSdkEvent(parsed.event);
        return;
      }
      case "response":
        // [M2 D3] get_state response（无论 success）证明 stdout 活着 → 五元组置位；
        // 同时分发 prompt 回执 tracker（只有 command==="prompt" 且 id 匹配才结算）。
        if (identity.dispatchStateResponse(parsed.id, parsed.success, parsed.data) && runCounters !== undefined) {
          runCounters.getStateAnswered = true;
        }
        promptAck?.dispatch(parsed.id, parsed.command, parsed.success, parsed.data, parsed.error);
        // [subagent-model-switch §7.3] 进程级控制应答等待表并行分发（setModel 通路
        // ——run 生命周期外的控制范围操作等不到 per-run 监听表；两表按 id 各自一次性
        // 消费，未登记 id 各自自弃）。
        dispatchControlResponse(parsed.id, parsed.success, parsed.data, parsed.error);
        return;
      case "extension_ui_request":
        enqueueUi(parsed.id, parsed.request);
        return;
      case "invalid":
        // [C-U1] invalid 行不产生事件，但同样的字节已经在 chunk 层上报过活性
        // （noteStdoutChunk）——「只吐非 JSON / 缺 type 行」的健康 pi 不会在
        // 30s 窗口被误杀。此处只留解析失败诊断。
        logger.debug(
          `[session-runner] invalid stdout line from ${subagentId} (ignored): ${parsed.raw.slice(0, INVALID_LINE_LOG_CHARS)}`,
          { error: parsed.error },
        );
        return;
    }
  };
}

/** entry_appended 事件的结构化切片（只取本拦截层关心的字段；pi 原样转发 session 事件）。 */
interface PendingEntryEventSlice {
  entry?: {
    customType?: unknown;
    data?: unknown;
  };
}

/**
 * [pending-hold] entry_appended → bash 域后台任务在册集合维护。
 *
 * customType 分流与 id/type 提取收编协议单点 classifyPendingEntryEvent
 * （extension-protocol pending-entries——映射段收敛决策禁消费方本地复制）；
 * 分域判据（type === "bash"）是引擎侧消费策略：base-tool-enhance 是唯一 bash 域
 * emit 方，workflow/session/subagent 债权条目不入集合（它们故意长期在途，阻塞
 * 收割会永挂）。unregister 不分域按 id 删（bash 任务 id 前缀 bt- 与其他域无碰撞；
 * 他域 id 删除是 no-op）。
 * 集合的写侧时序事实：扩展 appendEntry 同步入账先于完成通知投递（pending-reconcile
 * 文件头实证），本拦截层看到 unregister 时集合先清、完成 steer 后到——收割门在下一轮
 * settle 处重查，不依赖事件顺序。
 */
function applyPendingEntryEvent(runEnd: RunEndState, event: SdkEvent): void {
  const { entry } = event as PendingEntryEventSlice;
  if (entry === undefined || typeof entry !== "object") return;
  if (classifyPendingEntryEvent(entry) === undefined) return;
  const acc = (runEnd.pendingEntrySlices ??= []);
  acc.push(entry);
  // 在册集合 = 共享投影现算（与 core 侧 settleTurn 门同一投影函数：差集单源）。
  const ids = pendingBashTaskIdsOf(acc);
  runEnd.bashPendingTaskIds.clear();
  for (const id of ids) runEnd.bashPendingTaskIds.add(id);
}

/** 镜像上报：子进程退出态（core childStateChanged 数据源；pid 缺失不上报）。 */
function reportChildExited(
  child: ChildProcess,
  subagentId: string,
  callbacks: SpawnRunCallbacks,
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  if (child.pid === undefined) return;
  callbacks.onChildStateChanged?.({
    pid: child.pid,
    subagentId,
    state: "exited",
    killed: child.killed,
    ...(code !== null ? { exitCode: code } : {}),
    ...(signal !== null ? { signal } : {}),
  });
}

/** close 退出码口径：轮终主动收割 = 0；其余 signal 退出按 POSIX 128+signo 折算（异常判据）。 */
function normalizeExitCode(
  endedCleanly: boolean,
  code: number | null,
  signal: NodeJS.Signals | null,
): number {
  return endedCleanly
    ? 0
    : code ?? (signal !== null ? SIGNAL_EXIT_CODE_BASE + signalNumberOf(signal) : 0);
}

/**
 * close 收尾的 sessionFile 仍缺响亮 warn：握手 / 迟到应答 / LC-4 后缀反查全 miss
 * 本身是应响亮报错的异常信号，不做启发式自动认领（prompt 头键误配的代价——错
 * sessionFile 让冷续 resume 共写他 session 文件——高于收益，且旗舰并发形态头部
 * 同质必然多命中、结构性地采不中）。warn 附人工排查指引，不静默。
 */
function warnSessionFileUnobtainable(deps: StdoutPumpDeps): void {
  const { subagentId, identity } = deps;
  if (identity.sessionFile !== undefined) return;
  logger.warn(
    `[sessionfile] unobtainable for ${subagentId} (all acquisition paths missed: spawn handshake, late response, LC-4 suffix lookup); ` +
      `record finalized without transcript anchor. Recovery: 若需 transcript 取证，用 session-reader 列 sessionDir 内 mtime 窗口文件人工归档；若需完整结果，重派任务。`,
  );
}

/**
 * close/exit 收尾：监听表清理 + tee 关闭 + 镜像上报 + LC-4 反查 + sessionFile 仍缺 warn + 退出码折算 resolve。
 *
 * 必达契约（U-A5，G1 破口）：链上任一步抛错都不许跳过后续步骤，尤其不许跳过
 * `resolveExit`——`reportChildExited` 直调宿主回调（server 组帧链）且原先无包裹，
 * 宿主回调抛出即让 LC-4 兜底与 resolveExit 全部丢失 = run 永挂（G1 要根除的形态）。
 * 故每步独立 best-effort（单个步骤抛错只降级该步并 warn 留痕），resolveExit 放
 * finally 必达区；异常也不得逃出 close 监听器（逃出即宿主 uncaughtException）。
 */
function createCloseFinalizer(
  deps: StdoutPumpDeps,
  resolveExit: (code: number) => void,
): (code: number | null, signal: NodeJS.Signals | null) => void {
  const { child, subagentId, callbacks, identity, stderrTee, runEnd } = deps;
  const bestEffort = (step: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      logger.warn(
        `[session-runner] close finalizer step '${step}' failed for ${subagentId} `
          + `(degraded; remaining steps and resolveExit still run)`,
        { detail: toErrorMessage(err) },
      );
    }
  };
  return (code, signal) => {
    try {
      bestEffort("clearStateListeners", () => identity.clearStateListeners());
      bestEffort("stderrTee.close", () => stderrTee?.close());
      bestEffort("unregisterActiveChild", () => unregisterActiveChild(subagentId, child));
      // 宿主回调（onChildStateChanged → server 组帧链）：抛错不得阻断下面的兜底链
      bestEffort("reportChildExited", () => reportChildExited(child, subagentId, callbacks, code, signal));
      bestEffort("LC-4 suffix lookup", () => identity.fallbackSessionFileByHeaderId());
      // LC-4 之后仍缺 = 全路 miss 的异常信号：响亮 warn + 人工排查指引（不自动认领）
      bestEffort("sessionfile unobtainable warn", () => warnSessionFileUnobtainable(deps));
    } finally {
      // 轮终主动收割（agent_settled reap）的 close 是正常完成（exit code 0 口径）；其余信号退出
      // 保持 128+ 折算（异常路径判据）。child 'error'（spawn 失败，子进程从未
      // 运行）必须按失败码收尾——(code=null, signal=null) 落回 0 折算会把从未
      // 启动的 run 伪成功（F4）。resolveExit 无条件必达。
      // [subagent-observability P6 结算门] exit 即将结算的事实位先行置位（handled
      // 结算与 close 赛跑的短路判据）。
      deps.runEnd.exitResolved = true;
      resolveExit(
        runEnd.childErrorMessage !== undefined
          ? SPAWN_ERROR_EXIT_CODE
          : normalizeExitCode(runEnd.endedCleanly, code, signal),
      );
    }
  };
}

/**
 * stdout pump + close 收尾接线（resolve = 子进程 close/exit/error；返回 exit
 * promise）。注册序（data → close → error → stdin error）与事件时序契约见
 * runSpawnOnce 各步注释。
 */
export function wireChildStdoutPump(deps: StdoutPumpDeps): Promise<number> {
  const { child } = deps;
  return new Promise<number>((resolveExit) => {
    // agent_settled resolve 句柄落位（见 runEnd 声明处注释）
    deps.runEnd.resolveChatRun = resolveExit;
    const consumeLine = createLineConsumer(deps);
    const onClose = createCloseFinalizer(deps, resolveExit);
    // [M2 D3 零输出判定] 活性/字节计数在 chunk 层（任意字节，含无换行的 partial
    // chunk）——行消费器只做解析，避免「极端大行慢写」不产出完整行时计时器不被
    // 取消而误走 engine_prompt_not_delivered + SIGKILL（设计 D3「任意字节」）。
    // 注册序在解析链监听器之后：同一 chunk 内的完整行先完成解析（get_state /
    // lastEventType 已落位），随后 chunk 上报只补「解析链仍在缓冲的未成行字节」的
    // 活性证据；timer 已清时 onChannelActivity 为 no-op，不会重复 warn。
    const noteStdoutChunk = (chunk: Buffer | string): void => {
      if (chunk.length === 0) return;
      if (deps.runCounters !== undefined) {
        const bytes = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.length;
        deps.runCounters.stdoutBytes += bytes;
        if (deps.runCounters.promptWritten) deps.runCounters.stdoutBytesAfterPrompt += bytes;
      }
    };
    if (deps.rawMirror !== undefined && child.stdout !== null) {
      // [M3 D6] 镜像通道开通：tap 必须挂 setEncoding 之前——Node 的 setEncoding 是
      // 流级状态（同一流上先注册的监听器同样收到解码后的 string），保持 child.stdout
      // 不解码、把解码留给 PassThrough，tap 才能拿到原始 Buffer。
      child.stdout.on("data", (chunk: Buffer) => {
        deps.rawMirror?.tap(chunk);
      });
      const decoderInput = new PassThrough();
      child.stdout.pipe(decoderInput);
      pumpNdjsonLines(decoderInput, consumeLine);
      // 解析链监听器（pump）先注册 → 同 chunk 先解析；chunk 活性紧随其后。
      decoderInput.on("data", noteStdoutChunk);
    } else {
      pumpNdjsonLines(child.stdout, consumeLine);
      // 同上：pump 监听器先注册（其 setEncoding 对后续监听器同样生效）。
      child.stdout?.on("data", noteStdoutChunk);
    }
    child.once("close", onClose);
    child.once("error", (err) => {
      logger.error(`[session-runner] child ${deps.subagentId} error event`, {
        detail: toErrorMessage(err),
      });
      // spawn 失败（典型 ENOENT）：error 事件先于真实 close 到达，promise 在此处
      // 手动收尾时 settle——真实 close 携带的退出码参数（negated errno）不再生效。
      // 先快照错误消息让收尾按失败口径 resolve（终态装配携带可诊断文案），不落回
      // (null, null) 的 0 折算伪成功。清理链仍复用 onClose（U-A5 必达契约的步骤
      // 一个不少；真实 close 再达时各步骤幂等）。
      deps.runEnd.childErrorMessage = toErrorMessage(err);
      onClose(null, null);
    });
    // stdin 异步 error 监听器必挂：'error' 事件无监听即进程级 uncaught exception。
    // 原 EPIPE 失败计数器（热路径投递判死的消费方）已随协议化删除，此处仅 debug
    // 留痕；不能 warn——agent_settled 收割（killPiProcess）每次正常 run 都会断
    // stdin 管道触发 EPIPE，属正常路径。判别经 pi-rpc isBrokenPipeError 单源
    // （同步半面①在 stdin-writer writeStdinLine 的 EPIPE throw）。
    child.stdin?.on("error", (err) => {
      if (isBrokenPipeError(err)) {
        logger.debug(`[session-runner] stdin EPIPE for ${deps.subagentId} (expected on reap/exit; ignored)`);
      }
    });
  });
}

/** 镜像上报：spawn 成功（childSpawned 先行——未收上报前宿主 = 无句柄）。 */
export function reportChildSpawned(
  child: ChildProcess,
  subagentId: string,
  callbacks: SpawnRunCallbacks,
): void {
  if (child.pid === undefined) return;
  callbacks.onChildSpawned?.(child.pid, subagentId);
  callbacks.onChildStateChanged?.({
    pid: child.pid,
    subagentId,
    state: "running",
    killed: false,
  });
}
