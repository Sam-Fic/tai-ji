/**
 * canonical session 模型（设计 D1）：「与 pi 结构一致」的严格定义。
 *
 * 数据语义（冻结接口，消费方 session-reader / runtime 导入 / zcode source 共享）：
 * - type / id / parentId：树结构字段。root（session header）在文件里无 parentId，
 *   归一化为 null。
 * - message：仅 type=message（role/content/toolCalls）。toolName/toolCallId：仅
 *   role=toolResult 的 message 透出（probe 实测 515/515 带，用于精确关联同 turn 内
 *   toolCall 取参数）。
 * - customType / data：仅 type=custom。
 * - parentSession / cwd：仅 type=session；parentSession 是 fork 文件指向来源的路径指针。
 * - summary：仅 type=compaction。
 *
 * 冻结接口未列的 per-type 附加字段不在此暴露；消费方需要时先扩展本接口——解析层
 * 不私自保留未知字段，保证「读到的就是模型声明的」。
 */

/**
 * pi message entry 的 role 域（窄联合：解析时值检查收窄，词表外 role 整文件解析
 * 抛 UnknownMessageRoleError——fail-fast，不静默丢 message）。
 *
 * 八值闭集与 pi 实装版 AgentMessage 的 role 全集对齐（pi-agent-core 基础四值
 * SystemMessage/UserMessage/AssistantMessage/ToolResultMessage + pi-coding-agent
 * dist/core/messages.d.ts CustomAgentMessages 扩展四值）：
 * - `bashExecution`：用户 ! 命令执行，经 appendMessage 以 type=message 落盘
 *   （实测真实 session JSONL 在场）。
 * - `custom`：extension sendMessage 注入消息，同样走 appendMessage 落盘；v2 时代的
 *   hookMessage role 经 pi 自身迁移逻辑改名 custom。
 * - `branchSummary` / `compactionSummary`：当前 pi 实装经 appendBranchSummary/
 *   appendCompaction 落成独立顶层 entry（不走 message entry），词表防御性收录——
 *   pi 未来版本若改变落盘策略或手工修复该行 role 时不再整文件崩。
 *
 * 词表外 role 意味着写入方 pi 版本较新：显式失败优于静默丢内容（用户裁决
 * 2026-10-30），pi 新增 role 时扩展本词表（编译期穷尽断言强制清单同步）并补行为测试。
 */
export type SessionMessageRole =
  | 'user'
  | 'assistant'
  | 'toolResult'
  | 'system'
  | 'bashExecution'
  | 'custom'
  | 'branchSummary'
  | 'compactionSummary'

/**
 * role 词表运行时值清单（isMessageRole 检查取数源）+ 编译期穷尽断言（两层）：
 * - satisfies 层：清单出现词表外的值即编译红；
 * - Exclude 层：SessionMessageRole 扩展新成员而清单未同步时，Exclude 产出非 never
 *   联合，`_ROLE_EXHAUSTIVE` 的条件类型落 `[_RoleExhaustive]` 不可赋 `true`——编译红，
 *   强制新成员在清单显式归宿（类型与值清单单一事实源）。
 */
export const SESSION_MESSAGE_ROLES = [
  'user',
  'assistant',
  'toolResult',
  'system',
  'bashExecution',
  'custom',
  'branchSummary',
  'compactionSummary',
] as const satisfies readonly SessionMessageRole[]

type _RoleExhaustive = Exclude<SessionMessageRole, (typeof SESSION_MESSAGE_ROLES)[number]>
const _ROLE_EXHAUSTIVE: _RoleExhaustive extends never ? true : [_RoleExhaustive] = true
void _ROLE_EXHAUSTIVE

export interface Entry {
  type: string
  id: string
  parentId: string | null
  timestamp?: string
  message?: {
    role: SessionMessageRole
    content: unknown
    toolCalls?: unknown[]
    /** toolResult 的工具名（仅 role=toolResult 时存在） */
    toolName?: string
    /** toolResult 关联的 toolCall.id（仅 role=toolResult 时存在） */
    toolCallId?: string
    /** assistant 的停止原因（pi StopReason：stop/length/toolUse/error/aborted/deferred/pending） */
    stopReason?: string
    /** assistant 失败时的错误全文（pi AssistantMessage.errorMessage） */
    errorMessage?: string
    /** toolResult 失败标志（pi ToolResultMessage.isError） */
    isError?: boolean
    /** bashExecution 的命令行（仅 role=bashExecution） */
    command?: string
    /** bashExecution 的输出文本（仅 role=bashExecution；pi 实装为 string，null 防御） */
    output?: string | null
    /** bashExecution 的退出码（pi 实装 number | undefined，落盘缺席或 null 防御） */
    exitCode?: number | null
    /** custom 消息的消息型 customType（role=custom 的 message 内字段，区别于顶层 customType） */
    customType?: string
    /** assistant 的模型 id（pi AssistantMessage.model；error 定位用） */
    model?: string
    /** bashExecution 是否被取消（仅 role=bashExecution） */
    cancelled?: boolean
    /** bashExecution 是否被排除出 LLM 上下文（!! 前缀形态，仅 role=bashExecution） */
    excludeFromContext?: boolean
  }
  customType?: string
  data?: unknown
  parentSession?: string
  cwd?: string
  summary?: unknown
  /** custom_message entry 的正文（顶层字段，不在 message 内；string 或 text/image 块数组） */
  content?: unknown
  /** custom_message entry 的展示标志（true = 进 TUI 对话流） */
  display?: boolean
  /** custom_message entry 的结构化附加信息 */
  details?: unknown
  /** context_edit entry 的被改写目标 entry id */
  targetId?: string
  /** context_edit 的改写内容（null = 该 entry 已被自动恢复省略，不再进入 LLM 上下文） */
  replacement?: unknown
  /** compaction entry 的压缩前 token 数（pi appendCompaction 顶层字段） */
  tokensBefore?: number
}

export interface ParseResult {
  entries: Entry[]
  /** JSON 解析失败（含缺必填结构字段）的行数 */
  skippedLines: number
  totalBytes: number
}

/**
 * session header（首行 type='session' entry 的模型）。
 *
 * runtime / reader 两版消费形态的并集：reader 侧仅消费 id（cwd 可缺），
 * runtime 侧要求 id+cwd 非空（乐观约定 timestamp 必有）。「缺 cwd 的 header 算不算
 * 合法」是两侧不同的行为契约，由各消费侧谓词裁决（基座不导出 header 谓词），
 * 本接口只声明字段形状：除 id 外全部可选。
 */
export interface SessionHeader {
  id: string
  cwd?: string
  timestamp?: string
  /** 父 session 血缘键（fork 出的 session header 指回源文件/源 sessionId）。 */
  parentSession?: string
  /** fork 锚点 entry id（截断点）。 */
  forkEntryId?: string
}

/**
 * 转换降级记录（zcode→canonical 转换的信息损失按性质分档）。
 *
 * 与 `@taiji/shared` 的 wire 契约类型 `ImportDegradation` 为结构等价声明：基座是零
 * 依赖包（设计负面清单），不 import shared——两处定义字段逐一同步（code 五值闭集 /
 * kind / source / count / sample / zcodeSchemaVersion），漂移由消费侧（runtime 导入
 * 薄包装把本类型赋给 wire 契约类型）的类型检查拦截。档位语义：
 * - `dropped_redundant`（L1）：内容已由 tool 通道保留的运行时注入丢弃，无损
 * - `dropped_transient`（L2）：无对话语义的瞬态/注入形态丢弃 + part 级诊断登记
 * - `truncated_output` / `compaction_unlinked`（L3）：保真损失
 * - `unclassified`（L4）：超出闭集无法分类，丢弃 + 独立告警
 */
export interface ImportDegradation {
  /** 降级码（五值闭集） */
  code:
    | 'dropped_redundant'
    | 'dropped_transient'
    | 'truncated_output'
    | 'compaction_unlinked'
    | 'unclassified'
  /** zcode semantics.kind 原值（按可得性携带的聚合维度） */
  kind?: string
  /** metadata.source / source 原值（按可得性携带的聚合维度） */
  source?: string
  /** 该 (code, kind, source) 维度的聚合计数 */
  count: number
  /** 定位样本（unclassified 必带；part 级诊断可携带便于日志定位） */
  sample?: {
    messageId: string
    preview: string
  }
  /** zcode schema_migration.app_version（回归定位锚，按可得性携带） */
  zcodeSchemaVersion?: string
}

/**
 * source 包读取链的统一返回类型：`readZcodeSession(dbPath, sessionId)` 等具体读取
 * 函数产出本形状。
 * - header：canonical 化后的会话头（pi 侧 = 直读 JSONL 首行的 SessionHeader；zcode 侧
 *   由 converter 从库内 session 行构造——zcode 无 cwd 概念，缺省留空不伪造）。
 * - entries：严格 Entry 树（parentId 链完整，坏行/未知 part 不占位）。
 * - degradations：结构化降级明细（pi 恒为 []——JSONL 直读无转换损失；zcode 侧由
 *   converter 在降级点登记，不静默丢弃）。
 */
export interface NormalizedSession {
  header: SessionHeader
  entries: Entry[]
  degradations: ImportDegradation[]
}
