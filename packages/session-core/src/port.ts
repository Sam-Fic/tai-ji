/**
 * @zhushanwen/session-core/port — 跨 harness 会话读/写端口契约（W5）。
 *
 * 零运行时依赖：纯类型 + 纯函数（无 fs / 无进程 / 无 pi SDK）。端口实现（pi JSONL 读、
 * zcode sqlite 只读）在扩展侧 `@zhushanwen/pi-session` 的 `src/harness/`；本文件只定
 * 「有哪些 harness、每个 harness 声明什么能力、读/改名请求与回包长什么样、失败怎么表达」。
 *
 * 三条契约不变量（实现与测试共同锚定）：
 * 1. **能力单源 = `actions` + `rename`**：`SessionCapabilities` 的 `readFamily` / `readContent`
 *    是派生字段（`defineSessionCapabilities` 计算），适配器不得手写与 `actions` 不一致的组合。
 * 2. **能力门外显**：调用前用 `supportsAction(capabilities, action)` 判定；不支持组合返回
 *    结构化 `unsupported_capability`（`SessionPortError`），不用异常伪装成超时或崩溃。
 * 3. **结果结构化**：`read` / `resolve` / `rename` 一律返回 `SessionPortResult<T>` 判别联合
 *    （`ok:true` 带值 / `ok:false` 带 `SessionPortError`），不靠抛异常表达预期失败。
 *
 * 与 `docs/architecture/session-import-sources.md` 的 `SessionImportSource` SPI 分职：
 * 那是「把外部 harness 会话一次性导入成 pi session」，本端口是「跨 harness 读/检索活会话
 * （+ pi 侧改名）」；两者共用 `@zhushanwen/zcode-session-source` 底座，不合并接口。
 */

/** 会话宿主种类。已知内置 `pi` / `zcode`；开放联合允许后续 harness 不改契约接入。 */
export type HarnessKind = 'pi' | 'zcode' | (string & {})

/** 12 个 `session_read` action 闭集（与工具 schema 枚举同源）。 */
export const SESSION_READ_ACTIONS = [
  'find',
  'family',
  'outline',
  'expand',
  'detail',
  'read',
  'search',
  'export',
  'extract',
  'workflow',
  'result',
  'doctor',
] as const

export type SessionReadAction = (typeof SESSION_READ_ACTIONS)[number]

/** 内容类 8 个 action（读会话内容本体）。 */
export const SESSION_CONTENT_ACTIONS = [
  'outline',
  'expand',
  'detail',
  'read',
  'search',
  'export',
  'extract',
  'result',
] as const satisfies readonly SessionReadAction[]

export type SessionContentAction = (typeof SESSION_CONTENT_ACTIONS)[number]

/** 跨 harness 端口承接的 action = 内容类 8 个 + family（家族关系树）。 */
export const SESSION_PORT_ACTIONS = [
  ...SESSION_CONTENT_ACTIONS,
  'family',
] as const satisfies readonly SessionReadAction[]

export type SessionPortAction = (typeof SESSION_PORT_ACTIONS)[number]

/**
 * 当前仅 pi 支持的 action：`find`（发现层扫描 pi session 根）与 `workflow`（读 pi workflow
 * run log）。落到 zcode harness 的组合由能力门显式拒绝（`unsupported_capability`）。
 * `doctor` 是宿主环境自检（无会话引用、不属于任何 harness 能力面）。
 */
export const SESSION_HOST_ACTIONS = ['doctor'] as const satisfies readonly SessionReadAction[]

/**
 * 可进入 harness 能力面（`SessionCapabilities.actions`）的 action 全集 = 12 action 去掉
 * 宿主层 action（`doctor`）。适配器的 `actions` 声明只能从这个集合取：`doctor` 由
 * `session_read` 在解析/能力门之前直接分派（宿主环境自检，与 harness 无关）。
 */
export const SESSION_HARNESS_ACTIONS = [
  'find',
  'family',
  'outline',
  'expand',
  'detail',
  'read',
  'search',
  'export',
  'extract',
  'workflow',
  'result',
] as const satisfies readonly SessionReadAction[]
export const SESSION_PI_ONLY_ACTIONS = [
  'find',
  'workflow',
] as const satisfies readonly SessionReadAction[]

export type SessionPiOnlyAction = (typeof SESSION_PI_ONLY_ACTIONS)[number]

/**
 * 会话引用（端口寻址句柄）。
 * - `harness`：宿主种类
 * - `sessionId`：该 harness 内的会话 id（pi = header id / zcode = 库内 session id）
 * - `file`：内容源定位提示（pi = `.jsonl` 绝对路径；zcode = 会话库 `.sqlite` 绝对路径）
 * - `anchor`：可选路由锚（zcode = `sa-<recordId>` 形态的 manifest 锚）
 */
export type SessionRef = {
  harness: HarnessKind
  sessionId: string
  file?: string
  anchor?: string
}

/** `resolve` 成功值：引用已核验、内容源已定位。 */
export type ResolvedSession = {
  ref: SessionRef
  sessionId: string
  /** 已核验的内容源绝对路径（pi `.jsonl` / zcode `.sqlite`） */
  file: string
}

/**
 * 能力声明。`readFamily` / `readContent` 是 `actions` 的派生视图（见
 * `defineSessionCapabilities`）——适配器只声明「支持哪些 action」+「能否改名」。
 */
export type SessionCapabilities = {
  /** 支持 family（家族关系树） */
  readFamily: boolean
  /** 支持全部内容类 8 个 action */
  readContent: boolean
  /** 支持写会话标题 */
  rename: boolean
  /** 本 harness 支持的 action 集合（能力单源） */
  actions: readonly SessionReadAction[]
}

/** `read` action 的内容种类闭集（工具 schema StringEnum 与此同源对拍）。 */
export const READ_KINDS = [
  'user',
  'assistant',
  'error',
  'thinking',
  'toolcall',
  'toolresult',
  'bash',
  'notice',
  'custom',
  'compaction',
] as const

export type ReadKind = (typeof READ_KINDS)[number]

/** `session_read` 读查询（与工具参数同形；schema 校验后的运行时形态）。 */
export type SessionReadQuery = {
  action: SessionReadAction
  session?: string
  query?: string
  turns?: string
  turn?: string
  pattern?: string
  scope?: 'all' | 'user' | 'assistant' | 'toolResult'
  format?: 'outline' | 'full' | 'family'
  includeToolResult?: boolean
  includeThinking?: boolean
  allBranches?: boolean
  granularity?: 'turn' | 'entry'
  cwd?: string
  /** read action: 圈选种类（缺省/空 = 默认纯对话：user text + assistant text）。 */
  types?: readonly ReadKind[]
  /** read action: 起始 entry id（完整 id 或唯一前缀，闭区间含本条；缺省 = 序列头）。 */
  fromId?: string
  /** read action: 结束 entry id（闭区间含本条；缺省 = 序列尾）。 */
  toId?: string
  /** read action: 在筛选结果正文上的大小写不敏感子串二次过滤。 */
  keyword?: string
  source?: 'main' | 'subagent'
  limit?: number
  what?: 'user-messages' | 'commands' | 'files' | 'commits' | 'tool-results'
  tool?: string
  runId?: string
  recursive?: boolean
  includeSubagents?: boolean
}

/**
 * 标题元数据条目（pi `SessionInfo` 的消费子集结构投影；与扩展侧 `SessionMetadataEntry`
 * 逐字段同形——`metadataProvider` 是宿主注入的标题检索元数据来源，find / 跨会话 search 消费）。
 */
export type SessionMetadataEntryLike = {
  path: string
  id: string
  cwd: string
  name?: string
  modified: Date
  firstMessage?: string
}

export type SessionMetadataProvider = (dir: string) => Promise<SessionMetadataEntryLike[]>

/**
 * 端口读取上下文（宿主提供的只读环境，适配器不消费未知字段）。
 * `agentDir` 是数据根（pi agentDir / zcode 库路径白名单派生基准）；`signal` 只被长扫描
 * action（search）消费；`metadataProvider` 是宿主标题元数据注入（缺省 = 标题检索不可用）。
 */
export type SessionReadContext = {
  agentDir?: string
  liveSessionDir?: string
  signal?: AbortSignal
  metadataProvider?: SessionMetadataProvider
}

/**
 * 读成功值：文本 + 结构化 details（details 是序列化细节包，字段形状按 action 各异，
 * 消费方沿用既有的运行时守卫读取——与 `session_read` 工具 details 通道同形）。
 */
export type SessionReadPayload = {
  text: string
  details?: Readonly<Record<string, unknown>>
}

/** 改名成功值：回读的实际标题。 */
export type SessionRenameValue = {
  sessionId: string
  title: string
}

export type SessionPortErrorCode =
  | 'unsupported_capability'
  | 'invalid_input'
  | 'not_found'
  | 'read_failed'
  | 'rename_failed'

export type SessionPortError = {
  code: SessionPortErrorCode
  message: string
  harness?: HarnessKind
  action?: SessionReadAction
  /** 可操作的恢复动作（拼进面向 agent 的错误文案；缺省 = 无额外指引） */
  recover?: string
}

export type SessionPortResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: SessionPortError }

/**
 * 单个 harness 的端口契约。`rename` 仅在 `capabilities().rename === true` 时实现
 * （zcode 只读适配器不实现）。
 */
export type SessionHarnessPort = {
  readonly harness: HarnessKind
  capabilities(): SessionCapabilities
  /**
   * 核验并定位一个会话引用；找不到返回 `not_found` 结构化错误（不抛异常）。
   * `context` 提供数据根等只读环境（zcode 库路径白名单派生需要 `agentDir`）。
   */
  resolve(
    ref: SessionRef,
    context?: SessionReadContext,
  ): Promise<SessionPortResult<ResolvedSession>>
  /** 执行一个已解析会话的读取（调用前须经 `supportsAction` 能力门） */
  read(
    query: SessionReadQuery,
    ref: SessionRef,
    context?: SessionReadContext,
  ): Promise<SessionPortResult<SessionReadPayload>>
  /** 写会话标题（仅 pi 等支持改名的 harness 实现） */
  rename?(ref: SessionRef, title: string): Promise<SessionPortResult<SessionRenameValue>>
}

/**
 * 由「支持的 action 集合 + 是否支持改名」构造能力声明（派生 `readFamily` / `readContent`，
 * 适配器不得手写与 `actions` 不一致的组合）。`actions` 按 `SESSION_READ_ACTIONS` 顺序归一
 * 去重，保证同集合声明产生同一对象形状（测试可比对）。
 */
export function defineSessionCapabilities(input: {
  actions: readonly SessionReadAction[]
  rename: boolean
}): SessionCapabilities {
  const present = new Set(input.actions)
  const actions = SESSION_READ_ACTIONS.filter((a) => present.has(a))
  return {
    readFamily: present.has('family'),
    readContent: SESSION_CONTENT_ACTIONS.every((a) => present.has(a)),
    rename: input.rename,
    actions,
  }
}

/** 能力门判定：该 harness 是否支持此 action。 */
export function supportsAction(capabilities: SessionCapabilities, action: SessionReadAction): boolean {
  return capabilities.actions.includes(action)
}

/** 结构化「不支持能力」错误（调用前能力门命中时产出；不抛异常）。 */
export function unsupportedCapabilityError(
  harness: HarnessKind,
  action: SessionReadAction,
  recover?: string,
): SessionPortError {
  return {
    code: 'unsupported_capability',
    harness,
    action,
    message: `action "${action}" is not supported on the "${harness}" harness`,
    ...(recover !== undefined ? { recover } : {}),
  }
}

/** 结果构造：成功。 */
export function portOk<T>(value: T): SessionPortResult<T> {
  return { ok: true, value }
}

/** 结果构造：结构化失败。 */
export function portErr<T>(error: SessionPortError): SessionPortResult<T> {
  return { ok: false, error }
}

/** 错误文本（面向 agent 的单行：`[code] harness=… action=… message 👉 recover`）。 */
export function formatPortError(error: SessionPortError): string {
  const scope: string[] = []
  if (error.harness !== undefined) scope.push(`harness=${error.harness}`)
  if (error.action !== undefined) scope.push(`action=${error.action}`)
  const prefix = `[${error.code}]${scope.length > 0 ? ` ${scope.join(' ')}` : ''}`
  const recover = error.recover !== undefined ? ` 👉 ${error.recover}` : ''
  return `${prefix} ${error.message}${recover}`
}
