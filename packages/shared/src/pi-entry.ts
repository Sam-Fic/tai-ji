/**
 * pi session entry 的 wire 类型（data-source-governance W21 自 core/domain/chat/apply-entry.ts 下沉）。
 *
 * 下沉动机：entry 形态成为 runtime（event-adapter 实时重构）↔ core（reducer 派生视图）↔ shared
 * （protocol.ts message.* payload 类型）三方共用的 wire 契约——shared 是唯一不破坏包依赖方向
 * （core→shared、runtime→shared）的归属地（plan W20「W21/W22 上收到 protocol 层时重新评估包边界」
 * 的裁决兑现）。core/apply-entry.ts 改为 re-export 本文件保持 API 兼容。
 *
 * 结构镜像 pi session-manager.ts SessionEntry 联合（TS 结构类型，runtime 侧无需 import 本文件
 * 类型即可喂入 reducer）。pi 还有 thinking_level_change / session_info 两个 entry 类型
 * taiji 未建模——reducer 对未建模 type 走 default no-op（不丢弃 entry 语义 = 不崩溃
 * 不吞整个重放，见 apply-entry.ts default 分支注释）。
 *
 * id 可选的原因：pi 真实 entry 恒有 id（uuidv7）；但两个来源无真实 id——
 * ① wire 层 lift 无真实 entry id 的伪消息（get_messages 扁平列表 / __entryId 缺失）；
 * ② 实时路径 message_end 事件重构（pi 在 emit message_end **之后**才 appendMessage 分配 entry id，
 *   agent-session.ts:545-561 持久化时序，事件上拿不到）——此时 piEntryId 不回填，id 由 reducer
 *   按喂入序确定性派生（`e<N>`，见 apply-entry.ts deriveBaseId）。
 */

/** entry 公共字段（pi SessionEntryBase 镜像；timestamp 是 ISO string）。 */
export interface PiEntryBase {
  type: string
  id?: string
  parentId?: string | null
  timestamp: string
}

/**
 * message entry 体（user/assistant/toolResult/bashExecution 四种 role 都在 message 字段里，
 * pi messages.ts AgentMessage 联合镜像）。字段按「消费到的」宽形态声明为 unknown，
 * 读取点全部运行时检查收窄（禁 any，malformed 数据降级不抛错——session JSONL 可能截断）。
 */
export interface PiMessageBody {
  /** role 可选：wire 层 lift 无 role 的畸形记录时为 undefined——reducer 按 unknown role 降级（warn + 跳过） */
  role?: string
  content?: unknown
  timestamp?: number
  usage?: unknown
  /** toolResult role 专属 */
  toolCallId?: unknown
  toolName?: unknown
  isError?: unknown
  details?: unknown
  /**
   * toolResult role 专属：pi 权威工具执行耗时（毫秒，仅 tool.execute 的单调钟实测）。
   * 为什么是这条：pi 是工具耗时的权威产生方，工具耗时优先于「assistant 消息开始时刻」的
   * 时间戳差值估算——reload 链以 toolResult.timestamp − durationMs 回推工具起点。
   * 工具起止时间事实优先级（跨进程契约单点声明，store.ts joinTemporaryToolCallTimes 与
   * apply-entry-convert.ts deriveToolResultTimes 均引用本声明）：live 期 runtime 帧出站戳
   * （tool_call_start/end 帧 timestamp）> pi durationMs 回推（toolResult.timestamp −
   * durationMs）> assistant 消息 timestamp 估算兜底；确认 join 在帧戳在场时以帧戳覆盖回推
   * 值（同源于实测，帧戳是 live 期最近事实），reload 无帧戳时用回推值。
   * 可选：pi createToolResultMessage 条件展开写入（实装锚点
   * node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:656-669；immediate /
   * aborted / 截断路径缺省锚点 :392-398 / :424-431 / :435-443 / :348-366，均已核实无 durationMs），
   * 旧会话文件同样缺省 = 未知，不估算、不伪造。
   */
  durationMs?: number
  /** bashExecution role 专属 */
  command?: unknown
  output?: unknown
  exitCode?: unknown
  cancelled?: unknown
  truncated?: unknown
  excludeFromContext?: unknown
  fullOutputPath?: unknown
  /** compactionSummary role 专属 */
  summary?: unknown
  tokensBefore?: unknown
  /** custom role 专属 */
  customType?: unknown
  display?: unknown
  /** branchSummary role 专属 */
  fromId?: unknown
  /** modelChange role 专属（taiji 的 wire 伪角色：mapSessionEntries 对 pi model_change entry 的映射，
   *  lift 时还原成专用 entry；不是 pi AgentMessage 成员） */
  provider?: unknown
  modelId?: unknown
  /**
   * assistant role 专属：pi StopReason（'stop' | 'length' | 'content_filter' | 'tool_use'
   * | 'error' | 'aborted'）。重放派生消费 'error'（失败回合落盘条目——pi agent.js
   * handleRunFailure 构造的 failureMessage 经 message_end appendMessage 常规落盘）；
   * 其余值不产错误呈现（'aborted' 与 live 链 terminalMessagePatch 口径一致按正常完成派生）。
   */
  stopReason?: unknown
  /**
   * assistant role 专属：pi 失败错误原文（stopReason='error' 时 pi handleRunFailure 恒
   * 写入 error.message；虚拟模型路由凭据拦截 = 「routed to ... which has no credentials.」
   * 形态）。重放侧经 formatTurnErrorPresentation 组合单点映射，与 live 链
   * event-adapter 出口同函数同文本。
   */
  errorMessage?: unknown
}

export interface PiMessageEntry extends PiEntryBase {
  type: 'message'
  message: PiMessageBody
}

/** custom entry（extension appendEntry 写入，不进 LLM 上下文）。 */
export interface PiCustomEntry extends PiEntryBase {
  type: 'custom'
  customType: string
  data?: unknown
}

/** label entry（用户书签；重放侧不产出消息，显式 no-op case）。 */
export interface PiLabelEntry extends PiEntryBase {
  type: 'label'
  label?: string
  targetId?: string
}

/** model_change entry（pi `setModel` 的落盘记录）：只带切换后的 provider/modelId，不带来源。
 *  模型切换行由 reducer 从本 entry 派生；实时侧经尾读器确认本 entry（`message.entry_appended`）
 *  直接喂 reducer，回放侧经 `liftHistoryToEntries` 还原成同一种 entry——两路同一派生。 */
export interface PiModelChangeEntry extends PiEntryBase {
  type: 'model_change'
  provider?: string
  modelId?: string
}

/** compaction entry（compact 摘要）。summary/tokensBefore 在 pi 是必填，lift 容忍缺失。 */
export interface PiCompactionEntry extends PiEntryBase {
  type: 'compaction'
  summary?: string
  tokensBefore?: number
}

/** branch_summary entry（branch 摘要）。 */
export interface PiBranchSummaryEntry extends PiEntryBase {
  type: 'branch_summary'
  fromId?: string
  summary?: string
}

/** custom_message entry（扩展 sendMessage 注入，进 LLM 上下文 + 对话流渲染）。 */
export interface PiCustomMessageEntry extends PiEntryBase {
  type: 'custom_message'
  customType: string
  content?: unknown
  display?: boolean
  details?: unknown
}

/** usage entry（pi 1.0.0 新增：cache_warm 等非对话操作的用量记录；不进对话流，用量统计计入）。 */
export interface PiUsageEntry extends PiEntryBase {
  type: 'usage'
  kind?: string
  provider?: string
  model?: string
  usage?: unknown
  note?: string
}

/** context_edit entry（pi 1.0.0 新增：对更早 context-producing entry 的追加式编辑；只改未来模型上下文，对话流不显示）。 */
export interface PiContextEditEntry extends PiEntryBase {
  type: 'context_edit'
  targetId: string
  replacement?: unknown
}

/** reducer 输入的 pi entry 联合（9 个 taiji 建模类型）。 */
export type PiEntry =
  | PiMessageEntry
  | PiModelChangeEntry
  | PiCustomEntry
  | PiLabelEntry
  | PiCompactionEntry
  | PiBranchSummaryEntry
  | PiCustomMessageEntry
  | PiUsageEntry
  | PiContextEditEntry

/**
 * toolCall entry 形态（W21 实时路径 tool_execution_start 的重构载体）。
 *
 * pi entry schema 中 toolCall 不是独立 entry（是 assistant message content 的 block）——
 * 本形态是「对齐 pi entry 字段风格」的实时 overlay 载体（W21 plan 步骤 1 映射表的
 * toolCall 侧），携带模型产出顺序锚点（contentIndex）与挂载目标（messageId），
 * 供前端 overlay 挂 running toolCall；不进 reducer（reducer 只消费上方 PiEntry 联合，
 * 权威 toolCalls 随 assistant message entry 提交）。
 *
 * 字段来源：toolCallId/toolName/arguments 来自 pi tool_execution_start 事件
 * （pi 用 args 是规范字段名，此处命名对齐 pi entry schema 用 arguments）；
 * contentIndex 来自 message_update{toolcall_start} 的产出顺序锚点（interpreter 缓存后补）；
 * messageId 来自 message_start 翻译产物（interpreter 的 currentMessageId）；
 * turnId 留 optional：pi 事件不带 turn 边界信息，值填充归 fix-chat-flow-order 分组 wave
 * （本 wave 只保证字段在类型契约上稳定存在，构造点不填——不写投机代码）。
 */
export interface PiToolCallEntryForm extends PiEntryBase {
  type: 'toolCall'
  /** pi toolCall 的稳定 id（assistant content block 的 id，与 toolResult.toolCallId 配对） */
  toolCallId: string
  toolName: string
  /** 工具入参（pi tool_execution_start.args 原值；plugin hook 改写后为改写值） */
  arguments: Record<string, unknown>
  /** 模型产出顺序锚点（§11 检查点 3）。缺失（旧 pi/异常）时前端退化为 append 尾部 */
  contentIndex?: number
  /** 挂载目标：所属 assistant 消息的翻译层 messageId（interpreter currentMessageId） */
  messageId?: string
  /** turn 分组字段：值填充归 fix-chat-flow-order（本 wave 恒缺省，见上方注释） */
  turnId?: string
}
