// src/execution/domain/subagent-types.ts
//
// [§2.4 类型归位 第一批] record 域的**状态与身份词汇**（原定义在
// `execution/assembly/types.ts`，属「领域概念住在应用层目录」的错位）。
//
// 归位口径（登记 §2.4 已裁决）：类型若是「业务不变量与业务语言的载体、且不依赖任何
// 外部系统形状」→ 领域层；本文件这批全部满足——状态词表（SubagentStatus /
// SubagentStopReason / SubagentClosedReason / TurnOutcome / SubagentProjectedOutcome /
// SubagentOrigin）、身份与谱系值对象（SubagentReopenGeneration / SubagentAbandonedTurnMark /
// TranscriptRef 族 / AliveClaim）及其配套的判定常量与 `ReopenDeniedError`。
// [Batch B/C 改名 2026-12] SubagentExecutionStatus→SubagentStatus、SubagentOutcome→TurnOutcome、
// SubagentEpoch→SubagentReopenGeneration；ExecutionMode/mode 与 ExternalState(state) 两套
// 退役词表删除（字段删除 + 消费分支收编，见 subagent-actions-core mapExternalState 删除段）。
//
// 现状：`execution/assembly/types.ts` 不再 re-export 本文件——领域词汇的权威路径 =
// execution/domain/，消费方 import 直达本文件；record 聚合（SubagentState）在同
// 目录 subagent-model.ts。
//
// 依赖方向：本文件零内部依赖（只用 TS 内置与 SDK 类型），不得 import assembly 或
// orchestration——这是「领域层在下」的构造性保证。

/**
 * 唯一执行状态（永久会话模型两态，设计 subagent-permanent-session-model.md
 * §3.2.1/§3.2.2；U2 两态转正，终态概念删除）：
 *   running = 本回合有任务在途；idle = 无任务在途，随时可接下一条 message。
 *
 * 「上一回合为什么停」由 {@link SubagentStopReason} 承载（纯展示 + 排障；U6 起 stopReason
 * 参与 isOccupied 占用判定——`running && stopReason === undefined`，带停因的 running
 * 不算占用；原「W4 死亡纳管态靠它排除」措辞随 adoptEngineDeath 写点退役删除，
 * 登记见 subagent-store.ts:179）；旧 running 的隐性子态（resumable）由「idle + transcriptRef 在」统一表达。
 *
 * [U2 桥接不变量 → U5 后现状] 旧「closed 终态」读判据 = `idle && closedReason !==
 * undefined`（读侧兼容位）：写侧只剩 workflow D7 例外族继续产出
 *（trySettleLegacyClosed ← settleWorkflowRecord 收尾单点；completeLegacyClosed ←
 * doFinalizeRecord 编排性收尾）——旧监督器放弃支已随回合活性监督器整机清退删除
 *（out-of-scope 维持现状）；收尾动作（U5）走 settleSession 只写 stopReason 不写
 * closedReason（不终态化），close 收尾写入 journal 记录走 settleOut（不动占用位）——
 * closedReason 不再由 cancel/close/编排性关闭产出。
 *
 * [state-machine-infrastructure M2] 两态词表的翻边判定权威 =
 * subagent-status-machine.ts（permanentSessionStatusMachine，errorPolicy:'result'）
 * ——running/idle 全部 status 翻边写点经机器判定；词表对齐由声明处 satisfies
 * 双向锁定（加态先改本词表，机器声明编译期报错跟投）。
 */
export type SubagentStatus = "running" | "idle";

/**
 * record 来源身份（H2 W1，设计 subagent-workflow-record-unification §3.3 D1 建议新增）：
 *   "tool"     — 主 agent 经 subagent 工具手动派发（现状全部 record）；
 *   "workflow" — workflow 脚本内 agent() 调用派发（生产写入方 W2 executeWorkflowAgent 接线）。
 * 缺省语义 = "tool"：存量 record / 未传字段的 entry 反序列化产物一律视为手动派发，
 * 四个派生视图消费方（subagent_manage action:'list' / renderer 侧栏计数 / renderer 后台工作指示 /
 * TUI /subagents）对缺省 record 的可见性与历史行为完全一致（零迁移）。
 */
export type SubagentOrigin = "tool" | "workflow";

/**
 * 旧 closed 终态的 L2 关闭原因子枚举。
 *
 * [U2 桥接期地位 → W2/V3 后现状] 终态概念已删除（{@link SubagentStatus} 两态），
 * 本枚举退役为**读侧兼容位**：值域完整并入 {@link SubagentStopReason}（旧 7 值 = 旧 closed
 * 的展示迁移）。写侧遗留终态原语（trySettleLegacyClosed / completeLegacyClosed——
 * 均只服务 workflow D7 例外族：settleWorkflowRecord 收尾单点 / doFinalizeRecord
 * 编排性收尾；旧监督器放弃支已随回合活性监督器清退删除）继续写本字段 +
 * stopReason 双写，消费方（deriveSettlementOutcome/notifier 等）零改动；本字段随读侧谓词
 * isLegacyClosedSettled 一并在 W4 sunset 退役。
 *
 * 值语义（历史）：
 *   parent-shutdown  — 父进程 session_shutdown 时回收子进程
 *   parent-fork     — 父进程 fork 新 session 时清理旧子进程
 *   parent-new      — 父进程创建新 subagent 时清理旧子进程
 *   user-close      — 用户手动 close action（含对话模式 close）
 *   cancelled       — 用户取消（close(force:true) / cancelBackground）
 *   gc              — 通用完成/失败（一次执行自然结束、超时、错误等无专属 reason 的终态）
 *   disconnected    — 历史数据读侧兜底（读 sidecar 空内容/损坏 → disconnected：正常结束
 *                     但死因不可考）。现行事件流 fold 与 binding 快照读侧都不产该值
 *                     （「死因不可考」的现行兜底展示 = interrupted-by-restart）；值域
 *                     成员保留供磁盘/内存历史数据（sidecar 时代写入）的读侧判定与
 *                     RECONNECTABLE 集合成员资格。
 */
export type SubagentClosedReason = 'parent-shutdown' | 'parent-fork' | 'parent-new' | 'user-close' | 'cancelled' | 'gc' | 'disconnected';

/**
 * [v8.5 D] 冷查接管被拒（异进程占用）专用错误：messageHandler 的 endedMessageGuard
 * 必须原样透传本类错误（自带完整行动语言），不得按 A1 分流规则改写——否则
 * worktree/异进程占用文案会被「fork-from 指引」覆盖，误导 agent 走已被判死的通道。
 * [Batch C-6 改名] 原名 ResurrectDeniedError。
 */
export class ReopenDeniedError extends Error {}

/**
 * SubagentClosedReason 中 6 个可写终态原因（运行时检查用——防御性解析外部输入时校验成员资格）。
 * disconnected 是历史数据读侧兜底、现行链路无写点（sidecar 读侧已退场），不在本清单；
 * SubagentStopReason 全枚举 = 本清单 + disconnected + NEW_STOP_REASONS + TURN_TERMINAL_STOP_REASONS
 * + LEGACY_INFERRED_STOP_REASONS（2 迁移期旧值），共 16 值（见 STOP_REASONS 注释）。
 */
export const CLOSED_REASONS: readonly SubagentClosedReason[] = [
  'parent-shutdown',
  'parent-fork',
  'parent-new',
  'user-close',
  'cancelled',
  'gc',
];

/**
 * 终态三态对外语义（U3 C-outcome 一等披露）。
 *
 * [W2 D5 词表单源 → D2 实施期裁决]（workflow-run-resume-revision）：原
 * `Exclude<WorkflowSettlementOutcome, "interrupted">` 派生别名取消——interrupted 已移出
 * WorkflowSettlementOutcome，Exclude 失去意义。本域（execution/subagent-record）词表改为独立
 * 实体字面量、与 WorkflowSettlementOutcome 解耦：设计 D2 只裁决了 run 域词表改名
 * （completed→done）与 call 级（run 域 agent-settled 帧）随改传导，未裁决
 * execution/subagent-record 域（Out of scope 射程外——本域 outcome 语义是 record
 * 终局形态，与 run 域 status/outcome 同词原则无涉），本域写入值保持不变。消费方
 * （project/list/notify 文案/渲染器）只读本字段，不再各自手写成败推导 switch。
 *
 * 由 completeLegacyClosed 唯一写入点按 deriveSettlementOutcome 一次计算（判定顺序：cancelled 优先
 * → error 非空 → completed）。
 *
 * [D6 显式取舍] parent-shutdown/parent-fork/parent-new 合成关闭（subagent-service
 * disposeAllRecords 合成 result 恒写 error:"closed due to ..."）落 "failed"——语义为
 * 「父进程关闭时子 agent 未完成即失败」，选定行为而非疏漏，勿当 bug 改回 cancelled。
 */
export type TurnOutcome = "completed" | "failed" | "cancelled";

/**
 * 对外派生视图的 outcome 联合：含历史 record（outcome 字段诞生前的存量数据）兼容态。
 * 派生视图层（projectSettlementOutcome 唯一出口）对无 outcome 字段的 closed record 按
 * deriveSettlementOutcome(closedReason, error) 兜底派生；"closed-legacy" 预留给连派生输入都
 * 不足以判读的存量形态，消费方必须处理该成员（不得因未知值崩溃）。
 */
export type SubagentProjectedOutcome = TurnOutcome | "closed-legacy";

// [Batch C-5/C-9 删除登记] ExternalState（active/idle 对外语义词表）已删除：对外只留
// SubagentStatus 两态（running/idle）——同事实双词表（state=active 与 status=running 同义）
// 的冗余映射随 mapExternalState 一并删除（C-9 裁决）。
// [Batch B-4 删除登记] ExecutionMode（唯一值 "background"，modeless 波5 已删 chat 模式）
// 已删除：record.mode 字段 / created 帧载荷 mode 键 / wire identity.mode / 身份 env
// PI_SUBAGENT_MODE 同批退役；存量磁盘 mode 键读侧自然忽略（多余 JSON 键无害）。

/**
 * 展示维度（§3.2.1）：上一回合为什么停。[subagent-observability §3.3.3] 回合落定
 * 事实化后的三层词表（停因只存事实，不存推断）：
 *   引擎原值（{@link TURN_TERMINAL_STOP_REASONS}）
 *     stop / error / aborted       — 引擎停因事实（settleTurn 存引擎原值；
 *                                    completed/failed 从「存储值 + 独立写入」降为
 *                                    派生展示词——引擎停因=stop 且无失败分类 → 展示
 *                                    「正常收尾」，写入判据「没报错 = completed」废除）
 *   宿主中断族（事实词——宿主打断时引擎没机会报停因）
 *     interrupted                  — 用户 cancel 中断当前回合（§3.2.5 cancel = 暂停这一回合）
 *     interrupted-by-restart       — 宿主重启中断（§3.2.2 host shutdown 行；失联清点
 *                                    的回合落定补写复用本值，清点事实落回合落定附注）
 *     interrupted-by-parent        — 编排性关闭打断在途回合（宿主 session fork/new 自动收尾）
 *     reopened                     — 锚失效带历史重开（§3.2.3 reopen 降级，epoch+1 的首回合）
 *   归档族（SubagentClosedReason 可写 6 值沿用 + disconnected 读侧兜底——历史帧解析放行的事实词）
 *   迁移期旧值（completed / failed——旧推断值存储位退役中）
 *     历史帧解析按解析词表纪律放行；写侧产出随 u3 判定链接线改引擎原值后，双写期
 *     并行产出结束即删（§3.4「迁移完删旧值」——删除时撞类型错/测试红有既定归宿：
 *     本联合成员 + STOP_REASONS 成员 + ROUND_TERMINAL 旧展示断言同批清理）。
 *
 * 「cancelled 族」是 cause 分型（FailureCause user.cancelled）不是停因值——不新增
 * cancelled 停因成员，防第二套中止词表（§3.3.3 三层词表映射裁决）。
 *
 * 展示 + 排障（列表主展示用派生 outcome）+ [U6] 占用资格判定（isOccupied =
 * `running && stopReason === undefined`——回合落定已写 = 本回合不在途的等价信号）；
 * 复活资格判据仍是物理三件套（§3.2.3）。在途期本字段被回合开始清点族清空
 *（startTurn / resume 格，[U6/D4]）——「stopReason 不参与任何资格判定」的
 * 旧裁决随 two-state-convergence U6 退役。
 */
export type SubagentStopReason =
  | SubagentClosedReason
  | "stop"
  | "error"
  | "aborted"
  | "interrupted"
  | "interrupted-by-restart"
  | "interrupted-by-parent"
  | "reopened"
  | "completed"
  | "failed";

/** 宿主中断/重开事实词 4 值（§3.3.3 三层词表成员，口径同上方类型注释「宿主中断族」——受成员同 commit 登记纪律约束，非展示词；运行时检查与枚举完整性测试锚；值域见类型注释）。 */
export const NEW_STOP_REASONS = [
  "interrupted",
  "interrupted-by-restart",
  "interrupted-by-parent",
  "reopened",
] as const satisfies readonly SubagentStopReason[];

/**
 * 回合结束停因写入值域（[subagent-observability §3.3.3] 引擎原值事实词——settleTurn
 * 停因存引擎事实：stop=正常收尾 / error=引擎报错 / aborted=引擎侧中止）。u3 判定链
 * 接线后为本词表的唯一回合结束写入方；旧推断值 completed/failed 的写入病句随接线废除，
 * 双写期两族并存（迁移期双写，§3.4）。
 */
export const TURN_TERMINAL_STOP_REASONS = ["stop", "error", "aborted"] as const satisfies readonly SubagentStopReason[];

/**
 * [迁移期] 旧推断值 completed/failed（原 ROUND_TERMINAL 成员，[A-lite] 独立写入位）：
 * 存储位退役中——历史帧解析放行 + 双写期写侧兼容（u3 接线前现状写点仍产此值），
 * 迁移完删旧值（§3.4，退役条件登记于 SubagentStopReason 类型注释）。
 */
export const LEGACY_INFERRED_STOP_REASONS = ["completed", "failed"] as const satisfies readonly SubagentStopReason[];

/**
 * SubagentStopReason 全枚举（运行时检查用——防御性解析外部输入时校验成员资格）。
 * = CLOSED_REASONS（6 个可写终态原因）+ disconnected（读侧兜底产出，不写入，
 * 见 CLOSED_REASONS 注释）+ NEW_STOP_REASONS（4 宿主中断/重开事实词）+ TURN_TERMINAL_STOP_REASONS
 * （3 引擎原值）+ LEGACY_INFERRED_STOP_REASONS（2 迁移期旧值，退役条件见注释），
 * 共 16 值。
 * 完整性由 execution/domain/__tests__/subagent-types.test.ts 断言（值数 + 成员逐一）。
 */
export const STOP_REASONS: readonly SubagentStopReason[] = [
  ...CLOSED_REASONS,
  "disconnected",
  ...NEW_STOP_REASONS,
  ...TURN_TERMINAL_STOP_REASONS,
  ...LEGACY_INFERRED_STOP_REASONS,
];

/**
 * 世代计数（§3.2.3 reopen 防撞）：常态 0（undefined 同义），reopen（带历史重开）+1。
 * 单调递增依赖跨重启持久化（随 `.record-binding` 落盘，丢世代会被二次 reopen 击穿）。
 * 消费点：通知记录集 notifyId 的世代段（`id:epoch:round` 数字段格式不变——世代 0
 * 保持旧格式，磁盘记录集零迁移）；迟到回注 gate 第一步的世代比较基准。
 * [Batch C-5 改名] 原名 SubagentEpoch；磁盘冻结键 `epoch` 读侧忽略（C-5 裁决）。
 */
export type SubagentReopenGeneration = number;

/**
 * 放弃回合标记（§3.2.7 通知 gate ②判据，单槽）：abort（用户 cancel / 编排性关闭
 * 打断）时置为在途回合 {reopenGeneration, turn}；reopen（世代 +1）后残留标记自然失效（跨
 * 世代丢弃是去重语义的正确执行）。迟到回注判定**显式两步**（比较基准 =
 * record 当前世代 {@link SubagentReopenGeneration}，非标记槽世代）：①回注世代 ≠ record 当前世代 → 丢弃；
 * ②同世代且回注回合 ≤ 标记回合 → 丢弃；否则放行。
 * [Batch B-3 改名] 原名 SubagentAbandonedRoundMark（字段 round→turn）。
 */
export interface SubagentAbandonedTurnMark { // oe-exempt:20260930:framework:领域值对象——record 回合弃置标记（§2.4 归位搬迁，非新增抽象）
  readonly reopenGeneration: SubagentReopenGeneration;
  readonly turn: number;
}

/** pi 引擎锚：子 session jsonl 文件（口径与 SubagentState.sessionFile 一致）。 */
export interface PiTranscriptRef { // oe-exempt:20260930:framework:领域值对象——pi 会话谱系引用（§2.4 归位搬迁，非新增抽象）
  readonly engine: "pi";
  readonly sessionFile: string;
}

/** zcode 引擎锚：隔离会话库条目（sessionId + dbPath 二元组，§3.2.6）。 */
export interface ZcodeTranscriptRef { // oe-exempt:20260930:framework:领域值对象——zcode 会话谱系引用（§2.4 归位搬迁，非新增抽象）
  readonly engine: "zcode";
  readonly sessionId: string;
  readonly dbPath: string;
}

/**
 * 对话记录指针（§3.2.6 引擎中立锚，判别联合以 engine 字段判别）：会话历史的物理
 * 定位。与 SDK 协议层 EngineHandleData.sessionRef 是同一概念的两层派生视图——传输层
 * 弱类型 Record<string,string>，领域层强类型判别联合。锚的可解析性表达资源维度
 * （在 / 被回收），无独立字段；失效时 message 走 reopen 降级（§3.2.3）。
 */
export type TranscriptRef = PiTranscriptRef | ZcodeTranscriptRef;

/** alive marker：跨进程写权声明载体（写者 = 宿主进程；acquire/release 见
 *  alive-store 模块头；startedAt 仅载体字段，判活不消费——pid 单判据）。 */
export interface AliveClaim { // oe-exempt:20260930:framework:领域值对象——record 存活标记（§2.4 归位搬迁，非新增抽象）
  readonly pid: number;
  readonly id: string;
  readonly startedAt: number;
}
