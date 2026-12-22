/**
 * Mock 门面 —— 与 @/api 同接口签名，VITE_MOCK=true 时由 api/index 注入。
 *
 * [G4 类型锚定] 同接口不再靠注释承诺：session/chat/config/model/plugin/composer/workspace/
 * quota/project/preset/btw 十一域对象显式标注 real 域导出类型（XDomain = typeof real 域模块），
 * 并配 AssertExact<DomainParamsExact<...>> 逐方法比较 Parameters 元组全等——real 域加参/改签名时
 * mock 侧缺参/少参/多参/错型直接 tsc 编译失败。锚定范围与未锚定域（settings/extension/
 * search/git/file）的理由登记见下方「[G4 类型锚定]」注释块与 docs/TEST-STRATEGY.md §5。
 *
 * 行为（D7 工程默认）：
 * - 不走 transport/ws-client，直接返回内存 fixture + setTimeout 模拟流式
 * - 不模拟失败（v1 永远成功），除 switchSession 的 id 不存在（契约要求抛）
 * - 全内存（reload 重置）
 * - 流式事件名严格按 protocol.ts ServerMessageType（message_start/text_delta/complete）
 *
 * 依赖方向：无（不 import transport/events/pending，独立内存实现；real 域模块仅 import type
 * 引形状，编译期擦除，无运行时依赖、不影响生产构建 mock 链摇除）。
 *
 * [W17] ⚠️ 事件总线共享警告：mock 直接复用 real events 总线（pushSession/dispatchSession
 * 走的是 real events，core transport/api/events），mock 推送的 server-push 会被所有经 events.on 注册的订阅者收到。
 * 因此 **mock 不可与 real 模式同进程加载**——若 real ws-client 已连，mock 推送会污染 real 订阅者。
 * 工程约定：测试/E2E/演示环境只用 mock（VITE_MOCK=true），生产构建不走 mock 门面（api/index
 * 在构建期静态选 real），两者互斥。若检测到 mock 与 real 同时激活（first-push 时 ws-client 已
 * connected），打一次 console.warn 提示。
 */
import type {
  QuotaPreset,
  Message, ModelInfo, ServerMessageMap, ServerMessageUnion, SessionSummary, SessionGroup, ProviderInfo, BuiltinProviderTemplate,
  ModelTierInput, ModelTiersView,
  BashDispatchReceipt,
  SkillInfo, AgentInfo, PluginInfo, SetProviderData,
  PluginUiSnapshotPayload,
  PluginEventPayload, PluginListAvailableReply, PluginCatalogReply,
  PluginPrepareInstallReply, PluginConfirmInstallReply,
  SkillDirConfig, FileNode, RecommendedExtension, Subagent, WorkflowRunRecord,
  SystemPromptConfig,
  QuotaCallRefreshConfig,
  RetryableErrorRule,
  WorkflowRunEventsReply,
  WorkflowDagReply,
  WorkflowActionVerb,
  TerminalConfig,
  BatchDeleteResult,
  NetworkProxyConfig,
  NetworkProxyStats,
  NetworkProxyStatsRange,
  NetworkProxyTestResult,
  ProviderSource, ProviderImportPreview, ProviderImportResult, ProviderImportedItem,
  SkillCacheInvalidatedPayload,
  ProviderId,
  QuotaConfigurePayload,
  ThinkingLevel,
  LlmRetryConfig,
  CodemodeEnabledResult,
  CodemodeSetEnabledResult,
  ScannedSkillInfo,
  ScannedAgentInfo,
  RenameMode,
  RenameStyle,
  UsageAnalysisFilter,
  UsageAnalysisResult,
  UsageStatsRow,
  UiLocale,
  Segment,
  ArchiveSummary,
  SessionSurface,
  PluginListVersionsReply,
  AggregationRoute,
  AggregationRouteDeleted,
  AggregationRouteSaved,
  AggregationRouteView,
  ExtensionUpgradeResult,
  ProviderInstancesCorruption,
} from '@taiji/shared'
import { recommendedExtensions, PRESET_SKILL_DIRS, PRESET_AGENT_DIRS, PRESET_EXTENSION_DIRS, DEFAULT_DISCOVERY_CONFIG, DEFAULT_PRESETS, DELIVERY_PREVIEW_MAX_CHARS, QUOTA_PRESETS, RETRY_RULES_BASELINE, QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT, nextNoticeKey } from '@taiji/shared'
import { createSession, fixtureMessages, fixtureSessions, e2eTestSession } from './data'
import { fixtureProviders, fixtureSkills, fixtureAgents, fixtureExtensions, toCandidate } from './settings-data'
import { MOCK_MODELS, mockModelToInfo, FILE_CANDIDATES } from './composer-data'
import { SEARCH_MOCK, SEARCH_RECENTS, SEARCH_SUGGESTED_COUNT, type SearchItem } from './search-data'
// 相对路径直达定义处（new-task-search/types.ts）：经 '@taiji/core' barrel 回引会成环，ESM 序隐患
import type { ModelSelection } from '@taiji/shared/workflow-next'
import type { Section } from '../../domain/new-task-search/types'
import { runSendStream, type Timing } from './run-send-stream'
// mock 自生成 messageId（[消息域重构] 消息身份由服务端签发——mock 无 runtime，同形态自签发；
// randomUuid = core 唯一 uuid 入口，secure-context 安全包装）
import { randomUuid } from '../../utils/random-uuid.js'
import { makeMockSubscription, type GlobalHandler } from './subscription'
import { emptySubscribeReply } from './subscribe-reply'
import * as events from '../api/events'
// [W17] 检测 real ws-client 是否已 connected（mock 与 real 同进程时打 warn，防 events 总线污染）
import * as wsClient from '../ws-client'
// [W4] getSystem/updateSystem 持久化已迁 @taiji/core domain/settings/system-storage
// （经 PlatformPort.storage KVStorage，renderer 壳 useSettingsShell providePlatform 注入）。
// mock 不再转发这两个方法（消费方已切 core getSystem(getPlatform().storage)）。

// ── [G4 类型锚定] mock 域对象显式标注 real 域导出类型 ──────────────────────────
// 为什么：门面三元（renderer api/index `isMock ? mockApi.x : realX`）的两侧同构此前只靠
// 注释承诺（「与 real domain 同接口，签名一致」），real 域加参（如 session.create 的
// presetId/projectId/modelOverride/thinkingOverride 四参）时 mock 侧静默漂移、参数被丢弃。
// real 域是散函数模块（无对象/命名空间形态可复用），模块本身（typeof import）即形状单点，
// 直接引用不另抽接口。锚定后漂移变 tsc 编译错误，两层防线：
// ① `export const x: XDomain = xImpl` —— 抓成员缺失/多余、参数/返回类型漂移；
// ② AssertExact<DomainParamsExact<...>> —— 可赋值性抓不到「少可选参」（少参函数可赋给多参函数类型），
//    须逐方法比较 Parameters 元组全等（identity）。断言别名 export：未导出的 unused 类型
//    别名会被 lint no-unused-vars 拦截（tsc 侧本包未开 noUnusedLocals，不设防）。
// 已锚定：session/chat/config/model/plugin/composer/workspace/quota/project/preset/btw/usage（12 域）。
// 未锚定（mock 保真度登记见 docs/TEST-STRATEGY.md §5）：settings（[C3] 字段读写已补齐为
// 内存态 fixture 全域，但 onExtensions 转发沿用 extension 的宽类型偏差——锚定受其阻塞，
// W08 收尾时一并锚定）/ extension（onExtensions 宽类型为登记过的有意偏差，W08 收尾）/
// search（real 侧无单源 domain，编排归 useSearchModalDeps）/ git、file（独立 mock 文件，
// 待后续同法锚定）。
import type * as realSessionDomain from '../api/domains/session'
import type * as realChatDomain from '../api/domains/chat'
import type * as realConfigDomain from '../api/domains/config'
import type * as realModelDomain from '../api/domains/model'
import type * as realPluginDomain from '../api/domains/plugin'
import type * as realComposerDomain from '../api/domains/composer'
import type * as realWorkspaceDomain from '../api/domains/workspace'
import type * as realQuotaDomain from '../api/domains/quota'
import type * as realProjectDomain from '../api/domains/project'
import type * as realPresetDomain from '../api/domains/preset'
import type * as realBtwDomain from '../api/domains/btw'

import type * as realUsageDomain from '../api/domains/usage'
import type * as realTtsDomain from '../api/domains/tts'
import type * as realSubagentDomain from '../api/domains/subagent'


/** real 域形状单点（mock 锚定源；散函数模块的 namespace 类型即域接口） */
export type SessionDomain = typeof realSessionDomain
export type ChatDomain = typeof realChatDomain
export type ConfigDomain = typeof realConfigDomain
export type ModelDomain = typeof realModelDomain
export type PluginDomain = typeof realPluginDomain
export type ComposerDomain = typeof realComposerDomain
export type WorkspaceDomain = typeof realWorkspaceDomain
export type QuotaDomain = typeof realQuotaDomain
export type ProjectDomain = typeof realProjectDomain
export type PresetDomain = typeof realPresetDomain
export type BtwDomain = typeof realBtwDomain

export type UsageDomain = typeof realUsageDomain
export type TtsDomain = typeof realTtsDomain
export type SubagentDomain = typeof realSubagentDomain


/** 去 tuple 标签（Parameters 产 labeled tuple；参数名是修饰不是类型身份，归一后再比对）。导出：被导出的 SameTuple / DomainParamsExact 引用 */
export type PlainTuple<T extends unknown[]> = { [K in keyof T]: T[K] }
/**
 * 元组类型全等（identity 比对而非可赋值性——可赋值性抓不到可选元素的增删）。
 * 判别臂用字符串字面量（非数值）：同为 identity 探针的两臂标记，避免 no-magic-numbers warning。
 * 导出：被导出的 DomainParamsExact 引用（fallow private-type-leaks）。
 */
export type SameTuple<A extends unknown[], B extends unknown[]> =
  (<T>() => T extends PlainTuple<A> ? 'eq' : 'ne') extends (<T>() => T extends PlainTuple<B> ? 'eq' : 'ne') ? true : false
/** 断言恒真（类型实参不满足 true 约束时在使用处报编译错；导出：被导出别名 *ParamsExact 引用） */
export type AssertExact<T extends true> = T
/**
 * 逐方法比较 mock 实现与 real 域的 Parameters 元组全等（identity）；任一方法少参/多参/错型，
 * 结果联合含 false。抓的正是「注解可赋值性放行」的漂移：mock 少声明一个可选参，TS 结构化
 * 比较视为合法（少参函数可赋给多参函数类型）。用法：AssertExact<DomainParamsExact<D, M>>——
 * 泛型定义内不能直接套 AssertExact（未解析泛型上约束不可证，会在定义处误报）。
 * 导出：被导出别名 *ParamsExact 引用（fallow private-type-leaks）。
 */
export type DomainParamsExact<Real, Mock extends Real> = {
  [K in keyof Real]: Real[K] extends (...args: infer P) => unknown
    ? Mock[K] extends (...args: infer Q) => unknown
      ? SameTuple<P, Q>
      : false
    : true
}[keyof Real]

// mock/git.ts 的 git domain + fixtureGitStatus 透出（Wave 1a real git domain 落地后由 api/index 接线）
export { git, fixtureGitStatus } from './git'
// mock/file.ts 的 file domain 透出（W3 file-tree real domain 落地后由 api/index 接线）
export { file } from './file'
// file/git 的 ack 注入缝（setMockTiming 单入口编排：ack 与门面 TIMING 同族同步压缩）
import { __setMockFileAck } from './file'
import { __setMockGitAck } from './git'

// workflow/subagent fixture（E2E 验证 Flows/Agents tab，从 workflow-data.ts 拆出控文件行数）
import { fixtureWorkflows, fixtureSubagents, fixtureRunEventsByRun, fixtureDagByRun, fixtureDagErrors } from './workflow-data'

/** "npm:" 前缀长度（install source 解析用，对齐 runtime NPM_PREFIX_LENGTH） */
const NPM_PREFIX = 'npm:'

/**
 * [W17] mock 与 real 同进程加载的 once-warn（防 events 总线污染）。
 * mock 直接 dispatchSession 走 real events 总线，若 real ws-client 已 connected，
 * mock 推送会污染 real 订阅者。检测到该状态时打一次 warn（不阻断，因测试环境可能合法共用）。
 * 用模块级 flag once-warn，避免每次 pushSession 都刷屏。
 */
let mockRealCollisionWarned = false
function warnIfRealClientActive(): void {
  if (mockRealCollisionWarned) return
  let state: string | undefined
  try {
    state = wsClient.getState?.().value
  } catch {
    // ws-client 未初始化或不可用——mock 独占模式，无需 warn
    return
  }
  if (state === 'connected') {
    mockRealCollisionWarned = true
    console.warn(
      '[mock] 检测到 real ws-client 已 connected，mock 推送将污染 real 订阅者（events 总线共用）。' +
      '工程约定 mock 与 real 互斥加载，请检查 VITE_MOCK 配置。',
    )
  }
}

/**
 * Mock 模拟 runtime session 通道推送（dispatchSession）。
 * 组件用 events.on(sessionId) 订阅 session.commands / context.update / extension:widget 等；
 * mock 不走 transport，故在此桥接——直接 dispatchSession 模拟 server-push，
 * 让组件订阅在 mock 模式下也能触发（mock/real 同构）。
 *
 * [W17] pushSession 是 mock 与 real events 总线的接触点：首次推送时检测 real ws-client 是否
 * 已 connected，若是则 warn（防 mock 推送污染 real 订阅者）。
 */
function pushSession(sessionId: string, msg: ServerMessageUnion): void {
  warnIfRealClientActive()
  events.dispatchSession(sessionId, msg)
}

/**
 * E2E 注入：VITE_E2E === 'true' 时把 e2eTestSession（cwd 指向 e2e/fixtures/sample-project）
 * 并入 fixtureSessions 快照，让 W8 文件树 E2E 拿到带确定 cwd 的 session。
 * [tc-transport-consolidation u3] core 不能读 import.meta.env——VITE_E2E 构建期值改由壳
 * facade 注入（api/index.ts 调 setMockE2E）；未注入时默认 false（非 E2E）。
 */
let isE2E = false

/** 壳注入 VITE_E2E 构建期值（renderer facade 调用；core 保持无 Vite env 依赖） */
export function setMockE2E(enabled: boolean): void {
  isE2E = enabled
}

/** 按 cwd 聚合 fixtureSessions 为 SessionGroup[]（config.sessions reply 与 server-push 共用） */
function buildGroups(): SessionGroup[] {
  // E2E 模式注入 fixture session（不修改 fixtureSessions 源数组，保持 idempotent）
  const base = fixtureSessions.map((s) => ({ ...s }))
  const snapshots = isE2E && e2eTestSession.cwd ? [e2eTestSession, ...base] : base
  const byCwd = new Map<string, SessionSummary[]>()
  for (const s of snapshots) {
    const bucket = byCwd.get(s.cwd)
    if (bucket) bucket.push(s)
    else byCwd.set(s.cwd, [s])
  }
  return Array.from(byCwd, ([cwd, sessions]) => ({ cwd, sessions }))
}

/**
 * mock 推 config.sessions 全量分组快照到 global 通道（create/delete/rename 边沿共用）。
 * 生产形态 = SessionSummaryPublisher 增量帧（session.summary/session.removed）+ 拉取快照；
 * mock 无 publisher 装配，以整表推送近似（VITE_MOCK dev-only，终态收敛一致）。
 * useSidebar 经 events.onGlobalType('config.sessions') 订阅（refCount 防重复），mock 直 dispatchGlobal。
 */
function pushSessionList(): void {
  events.dispatchGlobal({ type: 'config.sessions', id: nextId('sl'), payload: { groups: buildGroups(), archiveCount: mockArchives.length } })
}

// ── session.list 通用查询 mock（W4b，设计 §5-W4b「mock 侧合成方向」）────────────────
//
// 合成规则（与 runtime SessionListQueryService 同口径——filter 语义是契约，两侧不得漂移）：
// - 侧栏条目 = buildGroups()（fixtureSessions，与 config.sessions 广播同源同口径）；
// - btw 条目 = 从 mockBtwThreads 合成（W4b 起线进通用列表，取代 btw.list 拉取）：
//   id = 线 sessionId（mock-btw-N）；cwd = 所属主会话 fixture cwd，孤儿 mainSid
//   （fixture 无该主会话）取约定占位 `<mock>/btw-<线 sessionId>` 不留空；
//   label = `btw-<序号>`（§3.4.3 可区分形态，同一主会话名下按创建次序编号——与 runtime
//   按 createdAt 编号同形态）；status / lastActiveAt 取 mock 静态值（无语义时钟，
//   不做实时派生：status 恒 'idle'，lastActiveAt 取主会话 fixture 值、孤儿落常量）。
// - 过滤：surface 取正向谓词（缺省 = 全量）；mainSessionId 只对线条目生效。
// - {surface:'sidebar'} 结果 = buildGroups() 原样（与 config.sessions 广播逐条一致，
//   验收项 12② 的 mock 侧镜像）；线条目按创建序追加进所属 cwd 组（flatten 后最新线在
//   末位，与 runtime / 旧 btw.list 的 autoSelect 语义一致）。

/** 孤儿 mainSid（fixture 无该主会话）的 btw 线 lastActiveAt 静态兜底（无语义时钟可派）。 */
const MOCK_BTW_ORPHAN_LAST_ACTIVE_AT = 0

function buildBtwLineEntries(query: { surface?: SessionSurface; mainSessionId?: string }): SessionSummary[] {
  const out: SessionSummary[] = []
  for (const [mainSid, lines] of mockBtwThreads) {
    if (query.mainSessionId !== undefined && mainSid !== query.mainSessionId) continue
    const main = fixtureSessions.find((s) => s.id === mainSid)
    lines.forEach((sessionId, idx) => {
      out.push({
        id: sessionId,
        label: `btw-${idx + 1}`,
        // 孤儿 mainSid 占位（归档/删除主会话不清 mockBtwThreads 的形态）——不留空 cwd
        cwd: main?.cwd ?? `<mock>/btw-${sessionId}`,
        status: 'idle',
        lastActiveAt: main?.lastActiveAt ?? MOCK_BTW_ORPHAN_LAST_ACTIVE_AT,
        surface: 'btw',
      })
    })
  }
  return out
}

function buildSessionListGroups(query: { surface?: SessionSurface; mainSessionId?: string }): SessionGroup[] {
  const wantSidebar = query.surface === undefined || query.surface === 'sidebar'
  const wantBtw = query.surface === undefined || query.surface === 'btw'
  const byCwd = new Map<string, SessionSummary[]>()
  const push = (s: SessionSummary): void => {
    const bucket = byCwd.get(s.cwd)
    if (bucket) bucket.push(s)
    else byCwd.set(s.cwd, [s])
  }
  if (wantSidebar) for (const g of buildGroups()) for (const s of g.sessions) push(s)
  if (wantBtw) for (const s of buildBtwLineEntries(query)) push(s)
  // Map 迭代序 = 首次插入序（与原平行 order 数组同序），分组顺序不变。
  return [...byCwd].map(([cwd, sessions]) => ({ cwd, sessions }))
}

// ── session 归档域 mock（session-archive 设计 D5；行为对齐 real 域四函数签名）──────────
// mock 无磁盘搬移/压缩/簿记，归档单元 = 内存 mockArchives 数组派生视图（不变量 3 的 mock
// 同构：列表恒等于数组扫描）。archive 同步落 archived 态条目（mock 无后台压缩任务可过渡，
// 直接给可演示的终态 + 一条演示 turn，VITE_MOCK UI 开发可预览归档列表/摘要视图）；
// 被归档 session 暂存 restored 预备表，unarchive 原样放回 fixtureSessions。
// taste:allow-no-data-owner W24-EX-C（非 GUI 数据技术结构，登记草稿）：归档 mock 内存表
//（mock 面行为对齐 runtime ArchiveService 内存态，非 GUI 数据）
const mockArchives: ArchiveSummary[] = []
// taste:allow-no-data-owner W24-EX-C（非 GUI 数据技术结构，登记草稿）：unarchive 放回预备表
//（mock 行为对齐件，同上非 GUI 数据）
const mockArchivedSessions = new Map<string, SessionSummary>()
/** mock 簿记 sha256 占位长度（archived 态字段形状对齐——64 位 hex；命名常量承载 no-magic-numbers） */
const MOCK_SHA256_HEX_LENGTH = 64

/** Mock 静态 slash 命令（模拟 pi getCommands 返回的扩展命令） */
const MOCK_COMMANDS = [
  { name: '/commit', description: '提交改动', source: 'extension' },
  { name: '/review', description: '代码审查', source: 'extension' },
  { name: '/fix', description: '修复问题', source: 'skill' },
  { name: '/compact', description: '压缩上下文', source: 'builtin' },
]

/**
 * 模拟 runtime 的 session 级 server-push（session.commands + context.update）。
 * 在 switchSession（等价 runtime session 激活）后推，模拟 runtime fetchAndBroadcastCommands +
 * onContextUpdate。延迟模拟异步推送节奏。
 */
function pushSessionState(sessionId: string): void {
  const cmdTimer = setTimeout(() => {
    pushSession(sessionId, {
      type: 'session.commands',
      id: `mock_cmd_${sessionId}`,
      payload: { sessionId, commands: MOCK_COMMANDS },
    })
  }, TIMING.switchCmd)
  timers.add(cmdTimer)
  const ctxTimer = setTimeout(() => {
    pushSession(sessionId, {
      type: 'context.update',
      id: `mock_ctx_${sessionId}`,
      payload: { sessionId, usagePercent: 6.9, inputTokens: 69000, contextLimit: 1000000 },
    })
  }, TIMING.switchCmd)
  timers.add(ctxTimer)
}

/** 流式时序默认值（ms）—— 仅用于视觉演示节奏，不影响契约。setMockTiming/resetMockTiming 的还原基准 */
const DEFAULT_TIMING: Timing = {
  ack: 40, // 命令 ack
  startGap: 60, // message_start 前
  chunk: 70, // 每个 text/thinking delta 间隔
  done: 40, // complete 前
  switchCmd: 30,
  thinkingGap: 50, // thinking 块各阶段间隔
  toolGap: 90, // tool_call 各阶段间隔（进度感）
  fileChangesGap: 120, // accumulating → ready 间隔
  retryGap: 800, // auto_retry_start → end 间隔（让指示位可见）
  bashDelay: 2000, // bashStart→bashResult 间隔（loading 态可见）
}
/** 运行时时序（对象引用共享给 run-send-stream/branches——注入走原地 merge，消费点运行时读） */
const TIMING: Timing = { ...DEFAULT_TIMING }

/** timeout 分支在 bashDelay 之上再加的强调量（默认合计 3s，强调 timer 到期节奏） */
const MOCK_BASH_TIMEOUT_EXTRA_MS = 1000

/** 时序应用（merge 到 TIMING + 同步 file/git 同族 ack），setMockTiming/resetMockTiming 共用 */
function applyMockTiming(timing: Timing): void {
  Object.assign(TIMING, timing)
  // file/git domain 的 ack 与门面 TIMING.ack 同族（见两文件「与 TIMING.ack 一致量级」注释），单入口同步注入
  __setMockFileAck(timing.ack)
  __setMockGitAck(timing.ack)
}

/**
 * 测试钩子：压缩 mock 演示节奏。默认值面向人眼演示（40ms～2s/步），mock family 测试
 * 真实等待这些墙钟——显式调用本钩子压至 0-5ms（阶段经历顺序不变，各阶段仍按序 await）。
 * 只影响显式调用的测试文件（模块状态），生产/演示默认值零变化；afterEach/afterAll 用
 * resetMockTiming() 还原。仅「时序」可注入——fixture 数据与契约行为不受影响。
 */
export function setMockTiming(partial: Partial<Timing>): void {
  applyMockTiming({ ...TIMING, ...partial })
}

/** 还原默认时序（与 setMockTiming 配对，防跨文件/跨用例泄漏压缩时序） */
export function resetMockTiming(): void {
  applyMockTiming(DEFAULT_TIMING)
}

// taste:allow-no-data-owner W24-EX-D（VITE_MOCK 测试基建，登记草稿）：mock 流式 handler 表
const streamHandlers = new Map<string, Set<(msg: ServerMessageUnion) => void>>()
/** 已 abort 的 session：send 循环检查后提前返回 */
// taste:allow-no-data-owner W24-EX-D（VITE_MOCK 测试基建，登记草稿）：mock 取消标记集合
const cancelled = new Set<string>()
/** 运行中的 setTimeout 句柄，resolve 后自动移除，避免 Set 无限增长 */
// taste:allow-no-data-owner W24-EX-D（VITE_MOCK 测试基建，登记草稿）：mock 定时器句柄集合
const timers = new Set<ReturnType<typeof setTimeout>>()
// session.delivery mock 帧的 preview 截断长度（展示派生视图字段，非全文——与真实 runtime 帧同语义）。
// 值 SSOT = @taiji/shared DELIVERY_PREVIEW_MAX_CHARS（msg-pipeline-debloat D5-5 下沉：
// runtime transport 与本 mock 同源同值，原「注释互指」双定义删除）。

/**
 * 已广播 in-flight 投递条目、且流式序列尚未走完的 session（abort 终态帧依据 + cancelDelivery
 * 的「本 mock 已受理未终局」判定源——P-07-8 wave-1 门面对齐：对自身受理的条目如实回
 * cancelled:true + 全文，对未知条目维持 cancelled:false）。
 * submitDelivery 登记、runSendStream settle（complete 或 aborted 中断退出）时清除——
 * abort 据此区分「有在途投递可补终态帧」与「流已自然走完」（后者 abort 不补帧，保持既有行为）。
 */
// taste:allow-no-data-owner W24-EX-D（VITE_MOCK 测试基建，登记草稿）：在途投递条目跟踪（abort 终态帧依据 + cancel 判定源，非 GUI 数据）
const inflightDeliveryEntries = new Map<string, { messageId: string; preview: string; text: string }>()

/**
 * 已被 cancelDelivery 收回的条目（sessionId → messageId 集）：runSendStream 的取消检查点位
 * 据此中断该条目的流式序列（收回后继续产出 assistant 回复 = 伪造「已撤条目仍有回合」事实，
 * 真实内核对 queued 条目收回后永不投递）。流 settle 后随条目清理。
 */
// taste:allow-no-data-owner W24-EX-D（VITE_MOCK 测试基建，登记草稿）：被收回条目集（流中断依据，非 GUI 数据）
const cancelledDeliveryEntries = new Map<string, Set<string>>()

/** 在途 sleep 的 resolve 句柄（__clearTimers teardown 时统一 settle，防在途 runSendStream 永久悬挂在 await sleep） */
// taste:allow-no-data-owner W24-EX-D（VITE_MOCK 测试基建，登记草稿）：在途 sleep resolve 句柄（teardown settle 用，非 GUI 数据）
const pendingSleepResolves = new Set<() => void>()

/** 清理所有未触发的 timer（测试 teardown / 模块卸载时调用） */
export function __clearTimers(): void {
  for (const t of timers) clearTimeout(t)
  timers.clear()
  // 清 timer 的同时 settle 全部挂起的 sleep promise：只 clearTimeout 不 settle 会把在途的
  // runSendStream 永久悬挂在 await sleep（promise 泄漏）；settle 后其下一轮 cancelled
  // 检查静默退出，teardown 不悬挂。
  for (const resolve of [...pendingSleepResolves]) resolve()
  pendingSleepResolves.clear()
}

let idSeq = 0

function nextId(prefix: string): string {
  idSeq += 1
  return `${prefix}-${idSeq}`
}

function emit(sessionId: string, msg: ServerMessageUnion): void {
  const handlers = streamHandlers.get(sessionId)
  if (!handlers) return
  for (const h of handlers) {
    try {
      h(msg)
    } catch (e) {
      // 订阅者异常隔离，语义对齐 real 侧 events.ts safeForEach（M4）：单 handler 抛错不中断
      // 同通道其余订阅者，也不穿透 runSendStream——否则 mock 流以「无 complete/error 帧」的
      // 合法形态中断，isGenerating 卡至 pendingSend 30s 兜底才复位。console.error 留痕非静默吞。
      console.error(`[mock] stream handler threw for session ${sessionId}, continuing dispatch:`, e)
    }
  }
}

// [u5a 退役] mock 的 `queue_update` 镜像链（mockQueues / emitQueueUpdate /
// emitDrainAssistantTurn + TIMING.steerDrain）已随 `chat.steer` / `chat.followUp` 删除——
// 该链唯一职责是喂 QueueBubble 的 queue_update 快照（u3b 退役该消费路径，u3c 转 session.delivery
// 单源），删除后 mock 层的提交链路只剩 submitDelivery（与真实 runtime 同通道）。

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      timers.delete(t)
      pendingSleepResolves.delete(resolve)
      resolve()
    }, ms)
    timers.add(t)
    pendingSleepResolves.add(resolve)
  })
}

// ── zcode 导入源 mock fixture（sess-session-import u-foundation）─────────────
// 契约语义对齐：sessionId 保持原始 sess_ 前缀形态（候选 id = 源系统主键原始形态，
// 归一化发生在 import source 内部）；sourcePath = db 路径结构占位（契约同构，
// zcode 的 query 匹配不消费）；lastModified 以 now 偏移现算（保持降序演示真实性）。
const ZCODE_MOCK_DB_PATH = '/mock/zcode/session-db/db.sqlite'
const MOCK_HOUR_MS = 3_600_000
const MOCK_DAY_MS = 86_400_000
const MOCK_KB_BYTES = 1024
const ZCODE_MOCK_SIZE_LARGE_KB = 512
const ZCODE_MOCK_SIZE_SMALL_KB = 96
const ZCODE_MOCK_ROWS: ReadonlyArray<{
  sessionId: string
  name: string | null
  cwd: string
  sizeBytes: number
  ageMs: number
  alreadyImported: boolean
}> = [
  { sessionId: 'sess_9d5b3a1f-2e4c-4b8d-a6f0-7c1d9e2b4a88', name: '修复构建脚本', cwd: '/Users/demo/zcode-alpha', sizeBytes: ZCODE_MOCK_SIZE_LARGE_KB * MOCK_KB_BYTES, ageMs: MOCK_HOUR_MS, alreadyImported: false },
  { sessionId: 'sess_1c7e05a2-f3b9-47d2-9a41-5e8c6b0d2f37', name: null, cwd: '/Users/demo/zcode-beta', sizeBytes: ZCODE_MOCK_SIZE_SMALL_KB * MOCK_KB_BYTES, ageMs: MOCK_DAY_MS, alreadyImported: true },
]

/** zcode mock 候选快照（map 新对象——mock 惯例 fixture 快照隔离，调用方突变不污染源数据） */
function zcodeMockCandidates(): import('@taiji/shared').ImportCandidate[] {
  const now = Date.now()
  return ZCODE_MOCK_ROWS.map((r) => ({
    sessionId: r.sessionId,
    name: r.name,
    cwd: r.cwd,
    sourcePath: ZCODE_MOCK_DB_PATH,
    lastModified: now - r.ageMs,
    size: r.sizeBytes,
    // dirLabel = basename(cwd)（zcode 源 dirs 聚合同规则；fixture cwd 无尾斜杠，
    // mock 浏览器环境无 node:path，手写 split 与 composer getFileCandidates 同模式）
    dirLabel: r.cwd.split('/').pop() ?? r.cwd,
    alreadyImported: r.alreadyImported,
    cwdExists: true,
  }))
}

// ── 发现 B（create 幂等化）mock 面：clientUuid → 已建 session ─────────────────
// 行为对齐 runtime create-idempotency（同 uuid 重试返回已建 session 不重复建号 +
// TTL 保留 + 容量上限驱逐最老）；mock 无 spawn，登记清单即内存派生视图。保持签名/行为
// 双同构，防 mock 层（VITE_MOCK UI 开发）把真实面已修的重复建号 bug 重新演一遍。
const MOCK_CREATE_IDEMPOTENCY_TTL_MS = 600_000
const MOCK_CREATE_IDEMPOTENCY_MAX_ENTRIES = 256
// taste:allow-no-data-owner W24-EX-C（非 GUI 数据技术结构，登记草稿）：create clientUuid 幂等去重表
// （mock 面行为对齐 runtime create-idempotency，容量上限 256 + TTL 10min，非 GUI 数据）
const mockCreateByClientUuid = new Map<string, { session: SessionSummary; expiresAt: number }>()

/** 幂等命中（TTL 内）→ 返回已建 session 副本；未命中/过期 → undefined（调用方新建并登记）。 */
function dedupeMockCreate(clientUuid: string): SessionSummary | undefined {
  const now = Date.now()
  for (const [key, rec] of mockCreateByClientUuid) {
    if (rec.expiresAt <= now) mockCreateByClientUuid.delete(key)
  }
  const hit = mockCreateByClientUuid.get(clientUuid)
  return hit ? { ...hit.session } : undefined
}

/** 新建后登记（容量上限驱逐最老，同 runtime 回收策略）。 */
function recordMockCreate(clientUuid: string, session: SessionSummary): void {
  while (mockCreateByClientUuid.size >= MOCK_CREATE_IDEMPOTENCY_MAX_ENTRIES) {
    const oldest = mockCreateByClientUuid.keys().next().value
    if (oldest === undefined) break
    mockCreateByClientUuid.delete(oldest)
  }
  mockCreateByClientUuid.set(clientUuid, {
    session: { ...session },
    expiresAt: Date.now() + MOCK_CREATE_IDEMPOTENCY_TTL_MS,
  })
}

const sessionImpl = {
  /**
   * session trace 条目清单全量（session-trace，design D4）。mock 层道无真实 JSONL/pi 进程，
   * 恒返回 empty 快照（Trace 视图空态）；真实进程层道走 runtime A1 混合路由。
   * 与 real domain 同接口（api/index 门面三元要求两侧同构）。
   */
  async getTraceEntries(sessionId: string): Promise<import('@taiji/shared').ServerMessageMap['session.traceEntries']> {
    await sleep(TIMING.ack)
    return { sessionId, source: 'empty', entries: [], malformed: [] }
  },
  /**
   * 现取当前 system prompt（session-trace §3.1 失败路径，C2）。mock 层道无 pi 进程，
   * 恒 reject session_not_active（与 真实进程层道「非活跃 session」错误路径同形，供 UI
   * 错误态演示）。与 real domain 同接口（api/index 门面三元要求两侧同构）。
   */
  async fetchCurrentSystemPrompt(sessionId: string): Promise<import('@taiji/shared').ServerMessageMap['session.currentSystemPrompt']> {
    await sleep(TIMING.ack)
    throw Object.assign(new Error(`Session ${sessionId} not active (mock)`), { code: 'session_not_active' })
  },
  /**
   * 按 cwd 分组返回（对齐后端 SessionGroup[]，D7）。
   * runtime 的 config.sessions reply 是 `{ groups: SessionGroup[] }`，同构返分组结构。
   * 同 cwd 的 session 归入一组，组内保持插入顺序（按 lastActiveAt 降序更贴近真实，
   * 但 mock fixture 已手排，此处保持稳定顺序避免打乱既有的 5 态演示）。
   */
  async list(): Promise<SessionGroup[]> {
    await sleep(TIMING.ack)
    // buildGroups 已深拷贝，调用方突变不影响 fixture
    return buildGroups()
  },

  /**
   * 通用列表查询（W4b，设计 §5-W4b mock 侧合成方向）：按 surface / mainSessionId 过滤。
   * 侧栏条目 = buildGroups()（与 list()/config.sessions 广播同源）；btw 条目从
   * mockBtwThreads 合成（线进通用列表——取代 btw.list；mock 的 btw.list 实现随本波退役）。
   * 过滤/合成规则见文件头部 buildSessionListGroups 注释（与 runtime 同口径）。
   */
  async listSessions(query: { surface?: SessionSurface; mainSessionId?: string }): Promise<SessionGroup[]> {
    await sleep(TIMING.ack)
    return buildSessionListGroups(query)
  },

  /**
   * [G4 锚定 SessionDomain] 参数与 real 域 create 全等（含 override 四参 + clientUuid）。
   * 生效范围（对齐 real 关键语义，落 SessionSummary 可断言）：
   * presetId → launchPresetId（real create 即锁预设进 summary）、projectId → projectId
   * （D14 归属）。modelOverride / thinkingOverride 两参保留（签名与 real 域全等，
   * [G4] 参数契约）但**不再落 SessionSummary**——W3 起三状态字段（modelId /
   * thinkingLevel / tokenCount）已从 SessionSummary 删除（状态归 live-state 状态层，
   * 列表只承载导航），mock 无 live-state，override 终值经 composer launchConfig
   * 解析链呈现，不回写列表条目。
   * clientUuid（发现 B）：同 uuid 幂等命中返回已建 session（不重复建号/不重复广播），
   * 见本文件 mockCreateByClientUuid 说明。
   */
  async create(cwd?: string, label?: string, presetId?: string, projectId?: string, _modelOverride?: string, _thinkingOverride?: ThinkingLevel, clientUuid?: string): Promise<SessionSummary> {
    await sleep(TIMING.ack)
    if (clientUuid !== undefined) {
      const existing = dedupeMockCreate(clientUuid)
      if (existing) return existing
    }
    const s = createSession(cwd, label)
    if (presetId !== undefined) s.launchPresetId = presetId
    if (projectId !== undefined) s.projectId = projectId
    if (clientUuid !== undefined) recordMockCreate(clientUuid, s)
    fixtureSessions.push(s)
    // create 后推 config.sessions 全量分组快照（mock 形态；生产 = publisher session.summary 边沿帧）
    pushSessionList()
    return { ...s }
  },

  /**
   * Mock fork：模拟 runtime 截断 + 新进程，返回新 session。
   * mock 模式无真实 JSONL 截断，仅创建空 session（历史由前端 selectSession 拉）。
   * [G4 锚定 SessionDomain] 类型锚定保证与 real 域 fork 签名全等（编译强制，不再靠注释承诺）。
   * override 两参（modelOverride / thinkingOverride）保留签名全等但不再落
   * SessionSummary（W3 三状态字段删除，语义同 create）；血缘字段落 parentSession
   * （FR-20 fallback 键：mock 无 sessionFile，恒用源 sessionId）+ forkEntryId；
   * projectId 继承父归属（real fork 同语义）。
   */
  async fork(
    srcSessionId: string,
    opts: {
      piEntryId?: string
      messageTimestamp?: number
      messageRole?: string
      includeFrom?: boolean
      label?: string
      modelOverride?: string
      thinkingOverride?: string
    },
  ): Promise<SessionSummary> {
    await sleep(TIMING.ack)
    const src = fixtureSessions.find((s) => s.id === srcSessionId)
    const cwd = src?.cwd
    const s = createSession(cwd, opts?.label)
    if (src?.projectId) s.projectId = src.projectId
    s.parentSession = srcSessionId
    if (opts?.piEntryId !== undefined) s.forkEntryId = opts.piEntryId
    fixtureSessions.push(s)
    pushSessionList()
    return { ...s }
  },

  async switchSession(id: string): Promise<void> {
    await sleep(TIMING.switchCmd)
    // E2E 注入的 session 不在 fixtureSessions 数组中，单独放行
    const exists = isE2E && id === e2eTestSession.id ? true : fixtureSessions.some((s) => s.id === id)
    if (!exists) {
      throw new Error(`mock: session ${id} 不存在`)
    }
    // 模拟 runtime session 激活后的 server-push（session.commands + context.update）
    pushSessionState(id)
  },

  /** mock restoreSession：等价 switchSession（mock 不真正 spawn pi，模拟激活即可）。返回 SessionSummary。 */
  async restoreSession(id: string): Promise<SessionSummary> {
    await sleep(TIMING.switchCmd)
    const s = isE2E && id === e2eTestSession.id ? e2eTestSession : fixtureSessions.find((item) => item.id === id)
    if (!s) {
      throw new Error(`mock: session ${id} 不存在`)
    }
    pushSessionState(id)
    return { ...s }
  },

  /** 拉取 session 扩展命令（与 real domain 同接口，mock 返回 MOCK_COMMANDS） */
  async getCommands(id: string): Promise<{ sessionId: string; commands: typeof MOCK_COMMANDS }> {
    await sleep(TIMING.ack)
    return { sessionId: id, commands: MOCK_COMMANDS.map((c) => ({ ...c })) }
  },

  /** 拉取上下文用量（mock 返回固定示例值，与 real domain 同接口；usage 字段 optional = 无值语义，D1） */
  async getContext(id: string): Promise<{ sessionId: string; inputTokens?: number; contextLimit?: number; usagePercent?: number }> {
    await sleep(TIMING.ack)
    return { sessionId: id, inputTokens: 12000, contextLimit: 200000, usagePercent: 6 }
  },

  async rename(sessionId: string, label: string): Promise<void> {
    await sleep(TIMING.ack)
    const target = fixtureSessions.find((s) => s.id === sessionId)
    if (!target) throw new Error(`mock: session ${sessionId} 不存在`)
    target.label = label
    // rename 后推 config.sessions 全量分组快照（mock 形态）
    pushSessionList()
  },

  /** Mock：归入项目（D14 语义修正）——与 real session.setProject 同构，更新归属 + 广播。 */
  async setProject(sessionId: string, projectId: string): Promise<void> {
    await sleep(TIMING.ack)
    const target = fixtureSessions.find((s) => s.id === sessionId)
    if (!target) throw new Error(`mock: session ${sessionId} 不存在`)
    target.projectId = projectId || undefined
    pushSessionList()
  },

  async remove(sessionId: string): Promise<void> {
    await sleep(TIMING.ack)
    const idx = fixtureSessions.findIndex((s) => s.id === sessionId)
    if (idx === -1) throw new Error(`mock: session ${sessionId} 不存在`)
    fixtureSessions.splice(idx, 1)
    delete fixtureMessages[sessionId]
    // delete 后推 config.sessions 全量分组快照（mock 形态）
    pushSessionList()
  },

  /**
   * Mock：folder 维度批量删除（与 real session.removeByCwd 同构）。
   * best-effort 聚合 deleted/failed——mock 永远成功（fixture 删除不抛），failed 始终空。
   */
  async removeByCwd(cwd: string): Promise<BatchDeleteResult> {
    await sleep(TIMING.ack)
    const targets = fixtureSessions.filter((s) => s.cwd === cwd)
    const deleted: string[] = []
    for (const s of targets) {
      // 与 remove() 一致：findIndex 检查 idx===-1，避免 splice(-1) 误删末尾元素。
      // targets 是 filter 快照（迭代安全），splice 在原 fixtureSessions 上原地删。
      const idx = fixtureSessions.findIndex((x) => x.id === s.id)
      if (idx === -1) continue
      fixtureSessions.splice(idx, 1)
      delete fixtureMessages[s.id]
      deleted.push(s.id)
    }
    // deleteByCwd 后单次推 config.sessions 全量分组快照（mock 形态）
    pushSessionList()
    return { cwd, deleted, failed: [] }
  },

  // ── 归档域四函数（[G4 锚定 SessionDomain] 签名与 real 域全等；行为最小同构）──

  /**
   * Mock 归档：fixtureSessions 移除 + mockArchives 落 archived 态条目（内存派生视图，
   * 无磁盘搬移/压缩）+ 广播（archiveCount 随帧）。session 暂存预备表供 unarchive 放回。
   */
  async archive(sessionId: string): Promise<import('@taiji/shared').SessionArchiveReply> {
    await sleep(TIMING.ack)
    const idx = fixtureSessions.findIndex((s) => s.id === sessionId)
    if (idx === -1) {
      throw new Error(`mock: session ${sessionId} 不存在，无法归档`)
    }
    const [removed] = fixtureSessions.splice(idx, 1)
    mockArchivedSessions.set(sessionId, removed!)
    mockArchives.push({
      sessionId,
      name: removed!.label,
      originalFile: `${new Date(removed!.lastActiveAt || Date.now()).toISOString().replace(/[:.]/g, '-')}_${sessionId}.jsonl`,
      cwd: removed!.cwd,
      archivedAt: new Date().toISOString(),
      rawBytes: 1024,
      status: 'archived',
      codec: 'zstd-3',
      compressedBytes: 256,
      sha256: '0'.repeat(MOCK_SHA256_HEX_LENGTH),
      summary: { turns: [{ user: '（mock 归档演示）', agent: null }] },
      ...(removed!.projectId ? { projectId: removed!.projectId } : {}),
    })
    pushSessionList()
    return { sessionId }
  },

  /**
   * Mock 恢复：mockArchives 移除条目 + 预备表 session 放回 fixtureSessions + 广播；
   * reply 形状对齐 real（{ sessionId, session }——前端高亮置顶消费）。放回行为对齐
   * real 置顶语义：列表头插入 + lastActiveAt 更新为恢复时刻（real 侧 = 恢复路径全量
   * 重写主文件使 mtime = 恢复时刻，扫描按 mtime 降序自然置顶）。
   */
  async unarchive(sessionId: string): Promise<SessionSummary> {
    await sleep(TIMING.ack)
    const idx = mockArchives.findIndex((a) => a.sessionId === sessionId)
    if (idx === -1) {
      throw new Error(`mock: 归档记录 ${sessionId} 不存在`)
    }
    mockArchives.splice(idx, 1)
    const session = mockArchivedSessions.get(sessionId)
    mockArchivedSessions.delete(sessionId)
    if (session) {
      session.lastActiveAt = Date.now()
      fixtureSessions.unshift(session)
    }
    pushSessionList()
    return session ?? { id: sessionId, label: `label-${sessionId}`, cwd: '/mock', status: 'idle', lastActiveAt: Date.now() }
  },

  /** Mock 彻底删除：mockArchives 移除条目 + 广播（无 keep-all 分支可触发，恒干净删除）。 */
  async purgeArchive(sessionId: string): Promise<{ sessionId: string }> {
    await sleep(TIMING.ack)
    const idx = mockArchives.findIndex((a) => a.sessionId === sessionId)
    if (idx === -1) {
      throw new Error(`mock: 归档记录 ${sessionId} 不存在`)
    }
    mockArchives.splice(idx, 1)
    mockArchivedSessions.delete(sessionId)
    pushSessionList()
    return { sessionId }
  },

  /**
   * Mock 批量彻底删除：逐条复用 purgeArchive 内存语义，not-found 幂等吸收为 'purged'
   * （与 runtime 口径一致）；mock 无 keep-all 分支，恒干净删除。archiveCount = 收尾后计数。
   */
  async purgeArchiveBatch(sessionIds: string[]): Promise<import('@taiji/shared').SessionPurgeArchiveBatchReply> {
    const results: import('@taiji/shared').SessionPurgeBatchEntryResult[] = []
    for (const sessionId of [...new Set(sessionIds)]) {
      await sleep(TIMING.ack)
      const idx = mockArchives.findIndex((a) => a.sessionId === sessionId)
      if (idx !== -1) {
        mockArchives.splice(idx, 1)
        mockArchivedSessions.delete(sessionId)
      }
      // idx === -1：archive_not_found 幂等达成，计 'purged'（与 runtime 批量口径一致）。
      results.push({ sessionId, outcome: 'purged' })
    }
    pushSessionList()
    return { results, archiveCount: mockArchives.length }
  },

  /** Mock 归档列表：内存数组快照（调用方突变不污染源）。 */
  async listArchives(): Promise<ArchiveSummary[]> {
    await sleep(TIMING.ack)
    return mockArchives.map((a) => ({ ...a }))
  },

  /**
   * 设置思考等级（mock：回执生效值形状对齐协议修型 U6）。
   * W3 起 SessionSummary.thinkingLevel 字段已删（状态归 live-state 状态层，mock 无
   * 状态层），不再持久到 fixture session；回执原样返回请求值（mock 无 pi，生效值 =
   * 请求值回显，与 switchModel 同口径）。
   */
  async setThinkingLevel(sessionId: string, level: string): Promise<{ sessionId: string; level: string }> {    await sleep(TIMING.ack)
    return { sessionId, level }
  },

  /**
   * Mock subagent 列表。
   * s3（E2E 默认激活 session）返回 fixture，其他 session 返回空——
   * 让 E2E 能验证「切 session 后列表刷新」（切到无数据 session 看空态，切回 s3 看列表）。
   * [RT-4#8] 形态对齐 real（getSubagents 结构化返回；mock 恒非 oversize）。
   */
  async getSubagents(sessionId: string): Promise<{ subagents: Subagent[]; oversize?: boolean; found?: boolean }> {
    await sleep(TIMING.ack)
    // found: true = mock 的 session 恒在册（fixture session 无「不在册」形态）
    return { subagents: sessionId === 's3' ? fixtureSubagents.map((s) => ({ ...s })) : [], found: true }
  },

  /** Mock subagent 对话流历史（返回空数组） */
  async getSubagentHistory(_sessionId: string, _subagentId: string): Promise<Message[]> {
    await sleep(TIMING.ack)
    return []
  },

  /**
   * Mock subagent 流状态拉取（B2 subagent-stream-chunk §4.1；[G4 锚定] SessionDomain 类型
   * 锚定下 mock 缺成员即编译红，最小实现与 getSubagentHistory 空数组同风格）：mock 无
   * SubagentTee 流基建，恒 found:false（无进行中流——消费端 §4.3 分支 3 不动作，定稿内容由
   * entry 权威链承载），msgSeq/lastDeltaSeq 无流式语义置 0、lines 空数组（协议缺省形态）。
   */
  async getSubagentStreamState(_sessionId: string, _subagentId: string): Promise<ServerMessageMap['session.getSubagentStreamState']> {
    await sleep(TIMING.ack)
    return { found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] }
  },

  /**
   * Mock workflow 列表。
   * s3 返回 fixture，其他 session 返回空——同 getSubagents 的区分逻辑。
   * [RT-4#8] 形态对齐 real（结构化返回；mock 恒非 oversize）。
   */
  async getWorkflows(sessionId: string): Promise<{ workflows: WorkflowRunRecord[]; oversize?: boolean; found?: boolean }> {
    await sleep(TIMING.ack)
    // found: true = mock 的 session 恒在册（同 getSubagents）
    return { workflows: sessionId === 's3' ? fixtureWorkflows.map((w) => ({ ...w })) : [], found: true }
  },

  /**
   * Mock run 事件流（workflow-visualization §3.1-4；[G4 锚定补齐] 同因：门面三元下 mock
   * 缺成员即接口同构破）。按 runId 查 fixtureRunEventsByRun 返回对应演员的事件行集
   * （[D8] workflow-overlay-refine §3.3 演员清单——wf-mock-001 既有 done + 十演员，
   * 冻结清单见 workflow-data.ts 头注释与 runlog）；未登记 runId 返回结构化
   * record_not_found 领域回执（形态对齐 real 错误臂；该降级形态的 renderer 分流由
   * 组件测试覆盖——workflow-live-panel.test.ts 错误二分用例）。
   */
  async getWorkflowRunEvents(sessionId: string, runId: string): Promise<WorkflowRunEventsReply> {
    await sleep(TIMING.ack)
    if (Object.prototype.hasOwnProperty.call(fixtureRunEventsByRun, runId)) {
      return { sessionId, runId, events: fixtureRunEventsByRun[runId].map((e) => ({ ...e })) }
    }
    return { sessionId, runId, code: 'record_not_found', message: 'mock 无 record 事件流记录' }
  },

  /**
   * Mock run DAG 蓝图（workflow-visualization §3.1-5；[G4 锚定补齐] 同因：门面三元下 mock
   * 缺成员即接口同构破）。[D8 定稿②③] 按 runId 查预置表返回——成功臂 fixtureDagByRun
   * （预置成品 DAG，mock 内不跑解析器）、错误臂 fixtureDagErrors（dag-error 演员——
   * 降级断言的唯一数据源）；未登记 runId 恒 record_not_found 领域回执
   *（形态对齐 real 错误臂；未登记 runId 的降级形态仍由本负例承载）。
   */
  async getWorkflowDag(sessionId: string, runId: string): Promise<WorkflowDagReply> {
    await sleep(TIMING.ack)
    if (Object.prototype.hasOwnProperty.call(fixtureDagByRun, runId)) {
      return { sessionId, runId, dag: { ...fixtureDagByRun[runId] } }
    }
    if (Object.prototype.hasOwnProperty.call(fixtureDagErrors, runId)) {
      return { sessionId, runId, code: fixtureDagErrors[runId].code, message: fixtureDagErrors[runId].message }
    }
    return { sessionId, runId, code: 'record_not_found', message: 'mock 无 record 文件基建' }
  },

  /**
   * Mock 子代理引擎配置视图（[G4 锚定补齐]：锚定前 mock 缺此成员）。mock 无 engines.json
   * 基建，返回空清单 + 空 default（Settings「子代理」页 mock 层展示空态）。
   * engine-provider-unification D5：engineModels/engineDefaults 显式空表/空偏好——与协议
   * 缺省语义等价（optional 键缺失 = 空），mock 层不带可用模型数据。
   */
  async getSubagentEngineConfig(): Promise<ServerMessageMap['session.subagentEngineConfig']> {
    await sleep(TIMING.ack)
    return { engines: [], defaultEngine: '', engineModels: {}, engineDefaults: {} }
  },

  /** Mock 设置默认子代理引擎（回执 = 请求值回显，对齐 model.switchModel mock 同模式；无持久化） */
  async setSubagentDefaultEngine(engineId: string): Promise<{ engineId: string }> {
    await sleep(TIMING.ack)
    return { engineId }
  },

  /**
   * Mock per-engine 默认模型偏好写入（engine-provider-unification D5）：回执 = 请求值回显
   * （setSubagentDefaultEngine mock 同模式）；无持久化/无清单校验（mock 层 engineModels 恒空，
   * 无校验数据源）。
   */
  async setSubagentEngineDefaultModel(
    engineId: string,
    modelRef: string,
  ): Promise<ServerMessageMap['session.subagentEngineDefaultModelSet']> {
    await sleep(TIMING.ack)
    return { engineId, modelRef }
  },

  /** Mock workflow 操作（动作词表随 B5/G5-3 扩展：abort/resume + next 域 stop/discard/setModel；stub resolve 即可） */
  async workflowAction(_sessionId: string, _action: WorkflowActionVerb, _runId: string, _model?: ModelSelection): Promise<void> {
    await sleep(TIMING.ack)
  },

  /**
   * Mock workflow 域重做（next）run 列表拉取（B5/G5-3）：mock 无投影/run log 基建，恒空列表
   *（与协议缺省语义等价——next 域 UI 在 mock 展示空态；不伪造 fixture run，避免假派生字段）。
   */
  async workflowNextList(sessionId: string): Promise<ServerMessageMap['session.workflowNextList']> {
    await sleep(TIMING.ack)
    return { sessionId, runs: [] }
  },

  /** Mock 单 run 事件流拉取（B5/G5-3）：mock 无 run log，恒空事件数组（错误臂归 runtime 真路径） */
  async workflowNextEvents(sessionId: string, runId: string): Promise<ServerMessageMap['session.workflowNextEvents']> {
    await sleep(TIMING.ack)
    return { sessionId, runId, events: [] }
  },

  /** Mock subagent 生命周期/定向消息操作（对称 workflowAction，stub resolve 即可） */
  async subagentAction(
    _sessionId: string,
    _action: 'cancel' | 'message' | 'start',
    _params: { subagentId?: string; text?: string; slug?: string; task?: string },
  ): Promise<void> {
    await sleep(TIMING.ack)
  },

  /**
   * Mock handoff（fast-handoff：stub resolve 即可，E2E 走 runtime 真路径）。
   * [G4 锚定 SessionDomain] options 形参补齐与 real 域全等；mock 不支持仿真——无 runtime
   * HandoffService / handoff turn 可跑，modelOverride/thinkingOverride 无生效范围（显式登记，
   * 非静默丢弃；登记同步 docs/TEST-STRATEGY.md §5 mock 保真度表）。
   */
  async handoff(_sessionId: string, _reply?: string, _options?: { modelOverride?: string; thinkingOverride?: string }): Promise<void> {
    await sleep(TIMING.ack)
  },

  /** Mock 取消 handoff（对称 handoff，stub resolve 即可） */
  async abortHandoff(_sessionId: string): Promise<void> {
    await sleep(TIMING.ack)
  },

  /** Mock 强制退出（对称 real domain，stub resolve 即可；mock 无真实 pi 进程可杀） */
  async forceQuit(_sessionId: string): Promise<void> {
    await sleep(TIMING.ack)
  },

  /**
   * Mock subscribe（runtime-message-bus wave:renderer-subscribe）：与 real session.subscribe 同接口。
   * mock 模式无真实 bus ring，返回空 snapshot + stateSnapshot + lastSeq=0（无历史可回放）。
   * [chat-log filelog] 快照元数据显式补齐（托管定稿，同 getHistory）：watermark 0 /
   * inflight 空、entries 空数组——real reply 的日志侧字段在 mock 下有确定值，消费方
   * （applyRecord / applySnapshot）不因缺字段走兼容分支。
   * 不抛错——保持与 real domain 签名同构（facade 三元要求），renderer 的 reconcile 路径在 mock 下走空 snapshot + stateSnapshot。
   */
  async subscribe(_sessionId: string, _fromSeq?: number, _reason?: import('@taiji/shared').ResyncReason, _opts?: { includeSnapshot?: boolean }): Promise<ServerMessageMap['session.subscribe']> {
    await sleep(TIMING.ack)
    return emptySubscribeReply()
  },

  async subscribeByOrdinal(_sessionId: string, _fromOrdinal?: number, _reason?: import('@taiji/shared').ResyncReason, _opts?: { includeSnapshot?: boolean }): Promise<ServerMessageMap['session.subscribe']> {
    await sleep(TIMING.ack)
    return emptySubscribeReply()
  },

  /** Mock unsubscribe（对称 subscribe，ack 型 stub resolve 即可） */
  async unsubscribe(_sessionId: string): Promise<void> {
    await sleep(TIMING.ack)
  },

  /**
   * [chat-log conflation-ack] Mock client.ack（fire-and-forget stub）。
   *
   * mock 模式没有 runtime 出站层可回报——ack 的语义（消费方把已应用水位告诉 runtime）在 mock
   * 下无接收方，故为 no-op。签名与 real 域全等（G4 锚定 SessionDomain）。
   */
  ackWatermark(_sessionId: string, _watermark: number): boolean {
    return true
  },

  // ── wave:runtime-patch ipc-converge-a3 W2：业务持久化写 stub（与 real domain 同接口）──
  /** Mock writeImage：返伪造落地结果（path/fileName/displayName/id/persisted）。 */
  async writeImage(payload: { sessionId: string; base64: string; mimeType: string; name: string }): Promise<{ path: string; fileName: string; displayName: string; id: string; persisted: boolean }> {
    await sleep(TIMING.ack)
    return {
      path: `/mock/attachments/${payload.sessionId || 'landing'}/mock-image.png`,
      fileName: 'mock-image.png',
      displayName: payload.name || 'mock-image.png',
      id: 'mock-image-id',
      persisted: !!payload.sessionId,
    }
  },
  /** Mock migrateImage：返 fromPath（不实际迁移）。 */
  async migrateImage(payload: { fromPath: string; sessionId: string; fileName: string }): Promise<{ path: string }> {
    await sleep(TIMING.ack)
    return { path: payload.fromPath }
  },
  // [消息域重构] Mock writeSegments 已删除（RPC 退役：sidecar 归 runtime 受理时直写）。
  /** Mock removeAttachment（mobile 债务 W2）：ack 型 stub（removed:true——mock 无真实文件系统）。 */
  async removeAttachment(_payload: { sessionId: string; fileName: string }): Promise<import('@taiji/shared').ServerMessageMap['session.removeAttachment:result']> {
    await sleep(TIMING.ack)
    return { removed: true }
  },
  // ── 导入会话（import-session U5 → sess-session-import u-foundation 多源扩展；与
  //     real domain 同接口，门面三元要求两侧同构；r1-S19：payload 类型 import shared
  //     契约，不手写内联形状）──
  /**
   * Mock importCandidates：source 显式判别（与 importSession 分支策略收敛，r-审查
   * P3——real 侧 resolveSource 未知 source 抛 import_source_missing，mock 否决式分支
   * 曾把缺省/pi/未知合并返回空集不同构）：缺省/'pi' 恒空候选集（mock 层道无外部
   * pi sessions 目录可扫）；'zcode' 返回硬编码 zcode 形态候选（sess_ 前缀
   * sessionId + dirLabel 聚合，驱动导入对话框两阶段视图 mock 模式开发）；其余字面量
   * （WS JSON 注入的类型外运行时值）抛 import_source_missing。不模拟 query 过滤——
   * 与 pi 分支不模拟目录扫描同保真度层级（mock 只驱动 UI 状态机）。
   */
  async importCandidates(payload: import('@taiji/shared').ImportCandidatesRequest): Promise<import('@taiji/shared').ImportCandidatesReply> {
    await sleep(TIMING.ack)
    const source = payload.source ?? 'pi'
    if (source === 'zcode') {
      const items = zcodeMockCandidates()
      // dirs 按 dirLabel 聚合 count（zcode 源 dirs 聚合规则：basename(directory) 分组）
      const countByLabel = new Map<string, number>()
      for (const item of items) countByLabel.set(item.dirLabel, (countByLabel.get(item.dirLabel) ?? 0) + 1)
      const dirs = Array.from(countByLabel, ([label, count]) => ({ label, count }))
      return { total: items.length, items, dirs }
    }
    if (source === 'pi') {
      return { total: 0, items: [], dirs: [] }
    }
    throw Object.assign(new Error('No external sessions available in mock mode'), { code: 'import_source_missing' })
  },
  /**
   * Mock importSession：source='zcode' 返回固定 reply——reply.sessionId = T1 归一化
   * 形态（剥 sess_ 前缀 + '_'→'-'，对齐契约「reply.sessionId 与侧边栏/扫描集同域，
   * 非请求传入的原始 sess_ 形态」）；payload.sessionId 缺省回退首条候选 id。缺省/
   * pi/未知 source 维持现状 reject import_source_missing（空候选集下不可达，供 UI
   * 错误态演示，与 fetchCurrentSystemPrompt 同形）。
   */
  async importSession(payload: import('@taiji/shared').ImportRequest): Promise<import('@taiji/shared').ImportReply> {
    await sleep(TIMING.ack)
    if (payload.source !== 'zcode') {
      throw Object.assign(new Error('No external sessions available in mock mode'), { code: 'import_source_missing' })
    }
    const raw = payload.sessionId ?? ZCODE_MOCK_ROWS[0].sessionId
    const normalized = raw.replace(/^sess_/, '').replace(/_/g, '-')
    return { sessionId: normalized, targetPath: `/mock/taiji/sessions/zcode-demo/${normalized}.jsonl` }
  },

  /**
   * [U5 消息撤回] mock 无 runtime 编排（无树回退），协议合法最小响应 = no-mapping 错误臂
   * （cancelDelivery mock 同款「不伪造事实」哲学：撤回能力在 mock 模式如实不可用，
   * 消费侧按 D8 no-mapping 呈现兜底 toast，不谎报撤销成功）。
   */
  async revokeMessage(sessionId: string, _targetId: string): Promise<import('@taiji/shared').SessionRevokeMessageReply> {
    await sleep(TIMING.ack)
    return { sessionId, revoked: false, error: 'no-mapping' }
  },

  // ── 派发模型档位（model-tiers：mock 内存态 stub，与 real domains/session 同接口；
  // per-session 覆盖分区 Map；继承态 view 派生同构——覆盖存在即整表取代全局默认）──
  async getModelTiers(sessionId: string): Promise<ServerMessageMap['session.modelTiers']> {
    await sleep(TIMING.ack)
    return { sessionId, view: mockSessionModelTiersView(sessionId) }
  },
  async setModelTiers(sessionId: string, tiers: ModelTierInput[]): Promise<ServerMessageMap['session.modelTiers']> {
    await sleep(TIMING.ack)
    mockSessionModelTiers.set(sessionId, structuredClone(tiers))
    return { sessionId, view: mockSessionModelTiersView(sessionId) }
  },
  async clearModelTiers(sessionId: string): Promise<ServerMessageMap['session.modelTiers']> {
    await sleep(TIMING.ack)
    mockSessionModelTiers.delete(sessionId)
    return { sessionId, view: mockSessionModelTiersView(sessionId) }
  },
}

// [G4] 参数全等断言：mock session 任一方法少参/多参/错型（含 override 参数）在此行编译失败
export type SessionDomainParamsExact = AssertExact<DomainParamsExact<SessionDomain, typeof sessionImpl>>
export const session: SessionDomain = sessionImpl

/**
 * W7（PR#116 review）：按命令关键字分流 mock bash 结果（success/error/empty/timeout 四态）。
 *
 * - happy path（默认）：exitCode:0 + '(mock) <command>'（保留原行为）
 * - 命令含 'fail' → error：exitCode:1 + 'command not found'（覆盖错误态视觉）
 * - 命令含 'empty' → empty-output：exitCode:0 + ''（覆盖空输出态）
 * - 命令含 'timeout' → 近似超时：cancelled:true + exitCode:null（覆盖取消态视觉；
 *   bashResultEffect 构造 entry 不读 error 字段、mock 无法注入 error:'timeout'
 *   标记（原写方 bash timer 收尾已随 dormant 契约删除），用 cancelled 近似 + 长 delay
 *   模拟超时节奏）
 * - 命令含 'truncate' → truncated:true（覆盖 W4 截断标记视觉）
 *
 * delay 是 bashStart→bashResult 间隔，让 streaming loading 态可见。
 */
// result 锚定 protocol 契约（ServerMessageMap['message.bashResult'] 的分支可变字段子集）——
// spread 进 payload 后由 map 登记静态校验（emit 参数为分发联合，缺字段即编译错）
function resolveBashMockBranch(
  command: string,
): { result: Pick<ServerMessageMap['message.bashResult'], 'output' | 'exitCode' | 'cancelled' | 'truncated'>; delay: number } {
  const cmd = command.toLowerCase()
  // delay 是 bashStart→bashResult 间隔，让 streaming loading 态可见（bashDelay 默认 2s，
  // 测试经 setMockTiming 压缩）；timeout 分支 +1s 强调 timer 到期节奏（默认合计 3s）
  if (cmd.includes('timeout')) {
    return {
      result: { output: '', exitCode: null, cancelled: true, truncated: false },
      delay: TIMING.bashDelay + MOCK_BASH_TIMEOUT_EXTRA_MS,
    }
  }
  if (cmd.includes('fail')) {
    return {
      result: { output: 'command not found: fail-demo', exitCode: 1, cancelled: false, truncated: false },
      delay: TIMING.bashDelay,
    }
  }
  if (cmd.includes('empty')) {
    return {
      result: { output: '', exitCode: 0, cancelled: false, truncated: false },
      delay: TIMING.bashDelay,
    }
  }
  if (cmd.includes('truncate')) {
    return {
      result: { output: '(mock) long output demo…', exitCode: 0, cancelled: false, truncated: true },
      delay: TIMING.bashDelay,
    }
  }
  return {
    result: { output: `(mock) ${command}`, exitCode: 0, cancelled: false, truncated: false },
    delay: TIMING.bashDelay,
  }
}

const chatImpl = {
  /**
   * 拉 session 历史（深拷贝 fixture，避免外部突变污染）。
   * [u6] 窗口契约字段必填（legacy historyTruncated 退役，偏差表 D7 双轨收敛）；mock 无截断
   * （truncated=false，loadedTurns 数 fixture user 消息）。query 游标参数 mock 不模拟翻页
   * （fixture 无窗口概念，恒返回全量——与 truncated=false 一致）；类型引 real 域 HistoryQuery
   *（G4 锚定，杜绝内联形状漂移）。
   *
   * [chat-log filelog] 快照元数据显式补齐（托管定稿）：watermark 0 + inflight 空。
   * 字段显式给出而非缺省，让 mock 与 real 的 reply 形状逐字段对齐。
   */
  async getHistory(sessionId: string, _query?: realChatDomain.HistoryQuery): Promise<realChatDomain.HistoryResult> {
    await sleep(TIMING.ack)
    const messages = (fixtureMessages[sessionId] ?? []).map((m) => ({ ...m }))
    return {
      messages,
      truncated: false,
      loadedTurns: messages.filter((m) => m.role === 'user').length,
      totalTurnsEstimate: messages.filter((m) => m.role === 'user').length,
      watermark: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
    }
  },

  /**
   * [降级 stub] u3b 统一提交后生产零调用，协议镜像保留：core 编排侧发送链已收敛
   * submitDelivery（useChat / new-task 全走 composable 提交通路），本方法仅剩门面三元
   * 同构要求（G4 锚定成员存在、签名不动）。实现降为 ack stub——不再驱动流式序列
   * （mock 流式演示由 submitDelivery 承担，同一 runSendStream 流）。
   */
  async send(
    _sessionId: string,
    _text: string,
    _images?: Array<{ data: string; mimeType: string }>,
    _options?: { clientUuid?: string },
  ): Promise<void> {
    await sleep(TIMING.ack)
  },

  /**
   * compactBackground（#6，C2 /compact 后台化）：模拟受理回执——触发即返回，不发生命
   * 周期帧。真实链路里后台压缩不产生 pi compaction_start/end（smart-context 后台管理器
   * 落盘不发事件，UD6），完成反馈走 smart-context custom_message 通知 + 分界行（pi 驱动，
   * mock 无 pi 不模拟——显式登记，非静默丢弃）。
   * [G4 锚定 ChatDomain] customInstructions 形参补齐与 real 域全等。
   */
  async compactBackground(_sessionId: string, _customInstructions?: string): Promise<void> {
    await sleep(TIMING.ack)
  },

  async abort(sessionId: string): Promise<void> {
    // 标记取消，send 循环下一轮检测后退出
    cancelled.add(sessionId)
    // [mock 投递状态机不悬挂] abort 时对在途的 submitDelivery 条目补发终态帧：state 取
    // 'failed'——shared DeliveryFrameEntry 派生视图态无 'aborted'（D5③ cancelled 不生成派生视图），
    // 'delivered' 会伪造送达事实，'failed' 是唯一诚实表达「未送达」的派生视图终态。仅当该
    // session 有未走完的投递流时发（流已自然走完的 session abort 保持既有行为，不补帧）。
    const delivery = inflightDeliveryEntries.get(sessionId)
    if (delivery) {
      inflightDeliveryEntries.delete(sessionId)
      emit(sessionId, {
        type: 'session.delivery',
        payload: {
          sessionId,
          entries: [{ messageId: delivery.messageId, preview: delivery.preview, state: 'failed', lane: 'direct' }],
        },
      })
    }
    emit(sessionId, {
      type: 'message.complete',
      payload: { sessionId, stopReason: 'aborted' },
    })
    await sleep(TIMING.ack)
  },

  // bash 执行（composer-bash-execute）：mock 模式 ack + 广播 bashStart 后，按命令关键字分流
  // 模拟 success/error/empty/timeout 四态（W7 PR#116 review）+ bashStart→bashResult 间 mockDelay
  // 让开发者能看到 loading 态（spinner + 取消按钮）。
  // 不模拟真实 shell 输出（与 send 的 mock 策略一致——只驱动 UI 状态机，不验证业务逻辑）。
  // happy path：普通命令 → exitCode:0 + '(mock) <command>'（保留原有行为，不破坏）。
  // 回执（bash 投递可靠性契约）：mock 全分支都「已执行并收尾」→ settled（与 真实进程层
  // ChatApiPort.bash 同契约）。
  async bash(sessionId: string, command: string, excludeFromContext?: boolean): Promise<BashDispatchReceipt> {
    await sleep(TIMING.ack)
    emit(sessionId, {
      type: 'message.bashStart',
      payload: { sessionId, command, excludeFromContext: !!excludeFromContext, timestamp: Date.now() },
    })
    // bashStart→bashResult 间 mockDelay 让 loading 态可见（W1 entry 化后 bashStart 写
    // ephemeral executingBash 瞬时执行反馈，非消息数组项）。timeout 分支用更长 delay 模拟
    // 超时节奏（真实 error:'timeout' 无 mock 可注入的写方——bashResultEffect 构造
    // bashExecution entry 不含 error 字段，此处只能用 cancelled:true 近似）。
    const branch = resolveBashMockBranch(command)
    await sleep(branch.delay)
    emit(sessionId, {
      type: 'message.bashResult',
      payload: {
        sessionId,
        command,
        ...branch.result,
        excludeFromContext: !!excludeFromContext,
        timestamp: Date.now(),
      },
    })
    return { status: 'settled' }
  },

  async abortBash(sessionId: string): Promise<void> {
    await sleep(TIMING.ack)
    // 兜底终态走独立帧 message.bashAborted（msg-pipeline-debloat D4-3，与 runtime
    // BashDispatcher.abortBash 同形）——原 bashResult{command:''} 哨兵形态已退役。
    emit(sessionId, {
      type: 'message.bashAborted',
      payload: { sessionId, timestamp: Date.now() },
    })
  },

  /**
   * [chat-log perf-batch P4] body.subscribe mock：mock 无 runtime 日志，按「块不在场」回
   * （closed: true + 空 text）——与 runtime 对未种子化 session 的回包同形，调用方按本地
   * 已有正文呈现。
   */
  async subscribeBody(_sessionId: string, _key: string, _contentIndex: number): Promise<{ from: 0; text: string; closed: boolean; type: 'text' | 'thinking' }> {
    await sleep(TIMING.ack)
    return { from: 0, text: '', closed: true, type: 'thinking' }
  },

  /**
   * [投递所有权内核 u3b] 统一提交 mock：与 send 同流（ack + 流式序列），并广播一条
   * session.delivery 快照帧（direct/in-flight）供前端派生视图/morph 链路在 mock 模式可见。
   * 内核状态机不在 mock 层复刻（真实形态由 runtime 侧 u2/u3a 提供）——mock 只保证
   * 「提交 → 快照帧 → 回执」三帧在 mock 模式可达。
   * [P-07-8 wave-1 门面对齐] 受理回执 state 回 'queued'（真 runtime 受理回执同款——受理时刻
   * 条目未出站；快照帧仍回 in-flight 供演示），漂移的受理态不再与 P-07-1 的 reply 消费叠加。
   */
  async submitDelivery(
    sessionId: string,
    text: string,
    _images?: Array<{ data: string; mimeType: string }>,
    _segments?: Segment[],
    _intent?: 'interrupt-at-turn-boundary' | 'after-run',
  ): Promise<ServerMessageMap['delivery.submit']> {
    // mock 无 runtime：消息身份按同形态自签发（真实链路 = registry randomUUID）
    const messageId = randomUuid()
    cancelled.delete(sessionId)
    await sleep(TIMING.ack)
    emit(sessionId, {
      type: 'session.delivery',
      payload: {
        sessionId,
        entries: [{ messageId, preview: text.slice(0, DELIVERY_PREVIEW_MAX_CHARS), state: 'delivering', lane: 'direct' }],
      },
    })
    // 登记在途条目（abort 终态帧依据 + cancelDelivery 判定源）：流序列 settle（complete 或
    // cancelled 退出）即清，避免流走完后 session 再 abort 被误补 failed 帧。
    inflightDeliveryEntries.set(sessionId, { messageId, preview: text.slice(0, DELIVERY_PREVIEW_MAX_CHARS), text })
    // [受理先于执行] 流启动推迟到 reply 之后（宏任务）：真实通道里 runtime 回受理 ack 后
    // pi 才开跑（受理事实先于执行事实）；mock 的同步 fire-and-forget 曾让 assistant 首事件
    // 抢在 reply 前落 chat store——appendUser（reply 后上屏）被排到 assistant 之后，分组
    // 拆成两个 turn（user 气泡挂尾，P0 smoke TC-MSGSTREAM-TURN 实测）。宏任务保证 renderer
    // 侧 reply-resolve 微任务链（含 appendUser）全部走完后再开流。
    setTimeout(() => {
      // fire-and-forget 补 .catch 留痕（红线 1）：内部异常不落成无痕 unhandled rejection
      void runSendStream(sessionId, text, {
        nextId,
        emit,
        sleep,
        pushSession,
        isCancelled: (s) => cancelled.has(s) || cancelledDeliveryEntries.get(s)?.has(messageId) === true,
        TIMING,
      })
        .catch((e) => {
          console.error('[mock] send stream failed:', e)
        })
        .finally(() => {
          if (inflightDeliveryEntries.get(sessionId)?.messageId === messageId) {
            inflightDeliveryEntries.delete(sessionId)
          }
          cancelledDeliveryEntries.get(sessionId)?.delete(messageId)
        })
    }, 0)
    return { messageId, state: 'queued', lane: 'direct' }
  },

  /**
   * [edit-resend Q8 裁决] mock 门面最小委托既有 mock submitDelivery（mock 层如实回复受理
   * 语义）：mock 无服务端树回退编排，编辑重发在 mock 模式下退化为普通提交演示（submitDelivery
   * 同一 runSendStream 流），reply 包装为 edited:true + 受理回执。完整流式模拟不做（显式
   * 不做表）；targetId 在 mock 无消费方（无树语义可回退）。
   */
  async editAndResend(
    sessionId: string,
    _targetId: string,
    content: string,
    segments?: Segment[],
  ): Promise<import('@taiji/shared').SessionEditAndResendReply> {
    const submit = await this.submitDelivery(sessionId, content, undefined, segments)
    return { sessionId, edited: true, submit }
  },

  /**
   * [u5a 收编] cancel / drain / resync 三方法的 mock 实现（前身由 renderer 侧
   * `api/domains/delivery.ts` 自建临时分支承担——core mock 缺方法致门面三元无法取自 mock，
   * u5a 补齐后回归「门面只做 real/mock 切换」的既有范式）。
   *
   * 协议合法最小响应，**不伪造投递事实**：mock 无服务端内核（条目只由 submitDelivery 帧
   * 产生，无收回语义），故——
   * - cancel：cancelled=false → UI 走「已投递不可撤」文案（§3.4 合法分支），不谎报撤销成功、
   *   不产生「草稿凭空回填」的假象；
   * - drain：空条目集 → forceQuit 提示 N=0 不显示（与「队列本就没有条目」同形）；
   * - resync：空去重集 → 无本地残留可去重。
   */
  async cancelDelivery(sessionId: string, messageId: string): Promise<ServerMessageMap['delivery.cancel']> {
    await sleep(TIMING.ack)
    // [P-07-8 wave-1 门面对齐] 回执形态对齐真 runtime：本 mock 受理且未终局的条目如实回
    // cancelled:true + 全文（真 queued 条目收回同款——cancelDelivery reply 契约 §3.4/D7），
    // 撤销意图兑现为流中断 + 派生视图帧清条目；未知条目维持 cancelled:false + reason（mock
    // 无内核持有，不伪造收回事实）。恒 false 的旧形态会与 P-07-1 的 reply 消费叠加——
    // 编辑重发未送达分支在 mock 下永远走「竞态落败」拒绝。
    const pending = inflightDeliveryEntries.get(sessionId)
    if (pending?.messageId === messageId) {
      inflightDeliveryEntries.delete(sessionId)
      if (!cancelledDeliveryEntries.has(sessionId)) cancelledDeliveryEntries.set(sessionId, new Set())
      cancelledDeliveryEntries.get(sessionId)!.add(messageId)
      emit(sessionId, {
        type: 'session.delivery',
        payload: { sessionId, entries: [] },
      })
      return { messageId, cancelled: true, content: pending.text }
    }
    return { messageId, cancelled: false, reason: `mock: no kernel backing for ${sessionId}` }
  },

  async drainDelivery(sessionId: string): Promise<ServerMessageMap['delivery.drain']> {
    await sleep(TIMING.ack)
    return { sessionId, entries: [] }
  },

  async resyncDelivery(sessionId: string, _messageIds: string[]): Promise<ServerMessageMap['delivery.resync']> {
    await sleep(TIMING.ack)
    return { sessionId, deduped: [] }
  },

  /**
   * peek / edit mock（chat-flow-consistency D6）：同「不伪造投递事实」哲学——mock 无服务端
   * 内核（submitDelivery 帧是呈现模拟，无条目持有语义），peek 如实答 found=false、edit 如实
   * 答 not-found；编辑发送链据此走「按普通新消息发出」的降级通路（mock 模式下 ✎ 编辑 =
   * 编辑草稿后正常发送，行为连贯不阻塞）。
   */
  async peekDelivery(_sessionId: string, messageId: string): Promise<ServerMessageMap['delivery.peek']> {
    await sleep(TIMING.ack)
    return { messageId, found: false }
  },

  async editDelivery(
    _sessionId: string,
    messageId: string,
    _content: string,
    _segments?: Segment[],
  ): Promise<ServerMessageMap['delivery.edit']> {
    await sleep(TIMING.ack)
    return { messageId, edited: false, reason: 'not-found' }
  },

  // [u5a/MF-1-8 退役] `steer` / `followUp` mock 镜像已删除（连同其 queue_update 镜像链，见上方注）：
  // u3b 统一 submit 化后 core 编排零调用，u3c 后队列区数据源 = session.delivery 帧，本链
  // 无任何消费方。协议侧 message.steer / message.follow_up 条目已随 runtime 通路删除同批退役。

  async appendNotice(sessionId: string, text: string): Promise<ServerMessageMap['notice.append']> {
    const key = nextNoticeKey()
    pushSession(sessionId, {
      type: 'message.notice',
      payload: { sessionId, key, kind: 'mobile-action', text, afterOrdinal: 0 },
    })
    return { sessionId, key, afterOrdinal: 0 }
  },

  streamSubscribe(sessionId: string, handler: (msg: ServerMessageUnion) => void): () => void {
    let set = streamHandlers.get(sessionId)
    if (!set) {
      set = new Set()
      streamHandlers.set(sessionId, set)
    }
    set.add(handler)
    return () => {
      streamHandlers.get(sessionId)?.delete(handler)
    }
  },
}

// [G4] 参数全等断言：mock chat 任一方法少参/多参/错型在此行编译失败
export type ChatDomainParamsExact = AssertExact<DomainParamsExact<ChatDomain, typeof chatImpl>>
export const chat: ChatDomain = chatImpl

/* ── Config mock（请求 + 订阅 + 动作）── */

// 订阅型 sub（注册即触发初始值）；请求型直接返 fixture 深拷贝
// fixture 快照深拷贝（provider 与 model 层各自展开）——mock 快照隔离策略单点
function cloneFixtureProviders() {
  return fixtureProviders.map((p) => ({ ...p, models: p.models.map((m) => ({ ...m })) }))
}
/**
 * 实例 create / update 载荷的协议外键拒绝（与 runtime describeInstancePayloadProblem 同一
 * 判据：白名单外的键拒绝、不静默丢弃）。为什么 mock 也要拒：实例的端点与请求头不在实例面，
 * runtime 对 baseUrl / headers / authHeader 等键统一 instance_field_invalid——mock 若静默
 * 接受，同一载荷就会「mock 通过、真实 RPC 必拒」。
 */
function rejectInstancePayloadForeignKeys(payload: Record<string, unknown>, allowedFields: readonly string[]): void {
  for (const key of Object.keys(payload)) {
    if (!allowedFields.includes(key)) {
      throw Object.assign(
        new Error(`不支持的入参字段 ${JSON.stringify(key)}（允许的字段：${allowedFields.join(' / ')}）`),
        { code: 'instance_field_invalid' },
      )
    }
  }
}
// 带 scopedModels 的 providers 广播（config.providers payload 扩展）
const providersSubWithScoped = makeMockSubscription(() => ({
  providers: cloneFixtureProviders(),
  // 与 listProviders / broadcastProviders 同源（setScopedModels 后订阅初始推送一致）
  scopedModels: [...mockScopedModels],
}))
const skillsSub = makeMockSubscription(() => fixtureSkills.map((s) => ({ ...s })))
const agentsSub = makeMockSubscription(() => fixtureAgents.map((a) => ({ ...a })))
const defaultsSub = makeMockSubscription(() => 'Anthropic/claude-sonnet-4.5')

/** 向 skills 订阅者广播最新 fixture 快照（模拟 runtime 动作后广播；同 broadcastProviders 先例） */
function broadcastSkills(): void {
  skillsSub.broadcast(fixtureSkills.map((s) => ({ ...s })))
}
/** 向 agents 订阅者广播最新 fixture 快照（同 broadcastProviders 先例） */
function broadcastAgents(): void {
  agentsSub.broadcast(fixtureAgents.map((a) => ({ ...a })))
}

// ADR-0021 §1 discovery 加载路径配置（v2 嵌套 project/global，UI 层 A 勾选/↑↓ 用）。
// preset 直接引 shared SSOT（PRESET_*_DIRS），scope 按路径特征拆（相对→project / ~或/开头→global），
// 消除此前本地副本漂移（旧副本含已移除的 ~/.claude/* 与不存在的 .agents/extensions）。
const isGlobalShape = (p: string): boolean => p.startsWith('/') || p.startsWith('~')
const splitPreset = (preset: readonly string[]): { project: string[]; global: string[] } => ({
  project: preset.filter((p) => !isGlobalShape(p)),
  global: preset.filter(isGlobalShape),
})
const PRESET_SKILL_DIRS_PROJECT = splitPreset(PRESET_SKILL_DIRS).project
const PRESET_SKILL_DIRS_GLOBAL = splitPreset(PRESET_SKILL_DIRS).global
const PRESET_AGENT_DIRS_PROJECT = splitPreset(PRESET_AGENT_DIRS).project
const PRESET_AGENT_DIRS_GLOBAL = splitPreset(PRESET_AGENT_DIRS).global
const PRESET_EXTENSION_DIRS_PROJECT = splitPreset(PRESET_EXTENSION_DIRS).project
const PRESET_EXTENSION_DIRS_GLOBAL = splitPreset(PRESET_EXTENSION_DIRS).global

/** scoped 路径组 → SkillDirConfig[]（全部 enabled，对齐 runtime 默认态 = preset 全勾）。 */
const toEnabledConfigs = (scoped: { projectPaths: readonly string[]; globalPaths: readonly string[] }): SkillDirConfig[] => [
  ...scoped.projectPaths.map((path) => ({ path, enabled: true, scope: 'project' as const })),
  ...scoped.globalPaths.map((path) => ({ path, enabled: true, scope: 'global' as const })),
]

// v2 mock 当前态：完整 SkillDirConfig[]（含 enabled + scope）。初始 fixture = 默认态
// （DEFAULT_DISCOVERY_CONFIG，pi+taiji 全勾，与 runtime ENOENT 回落一致），
// 顺序与 runtime buildDirConfigs 一致（project.enabled → global.enabled → ...）。
// setSkillDirs 等整体透传 SkillDirConfig[]（v2 scope 穿越路 A，不降维为 string[]）。
let mockSkillDirs: SkillDirConfig[] = toEnabledConfigs(DEFAULT_DISCOVERY_CONFIG.skill)
let mockAgentDirs: SkillDirConfig[] = toEnabledConfigs(DEFAULT_DISCOVERY_CONFIG.agent)
// extension 默认同样全勾（与 runtime 默认态一致）
let mockExtensionDirs: SkillDirConfig[] = toEnabledConfigs(DEFAULT_DISCOVERY_CONFIG.extension)

/**
 * v2 buildMockDirConfigs：产带 scope 的 SkillDirConfig[]，顺序对齐 runtime buildDirConfigs
 * `[project.enabled → global.enabled → project 未启用 → global 未启用]`（项目优先级 > 全局）。
 * current 是用户最新下发的完整态；preset 中缺失的路径补为 enabled:false（scope 按所属组）。
 */
function buildMockDirConfigs(
  current: SkillDirConfig[],
  presetProject: string[],
  presetGlobal: string[],
): SkillDirConfig[] {
  const byKey = new Map<string, SkillDirConfig>()
  for (const d of current) byKey.set(d.path, { ...d })
  for (const path of presetProject) {
    if (!byKey.has(path)) byKey.set(path, { path, enabled: false, scope: 'project' })
  }
  for (const path of presetGlobal) {
    if (!byKey.has(path)) byKey.set(path, { path, enabled: false, scope: 'global' })
  }
  const all = [...byKey.values()]
  const pick = (scope: 'project' | 'global', enabled: boolean) =>
    all.filter((d) => d.scope === scope && d.enabled === enabled)
  return [...pick('project', true), ...pick('global', true), ...pick('project', false), ...pick('global', false)]
}
const skillDirsSub = makeMockSubscription(() => buildMockDirConfigs(mockSkillDirs, PRESET_SKILL_DIRS_PROJECT, PRESET_SKILL_DIRS_GLOBAL).map((d) => ({ ...d })))
const agentDirsSub = makeMockSubscription(() => buildMockDirConfigs(mockAgentDirs, PRESET_AGENT_DIRS_PROJECT, PRESET_AGENT_DIRS_GLOBAL).map((d) => ({ ...d })))
const extensionDirsSub = makeMockSubscription(() => buildMockDirConfigs(mockExtensionDirs, PRESET_EXTENSION_DIRS_PROJECT, PRESET_EXTENSION_DIRS_GLOBAL).map((d) => ({ ...d })))

/** 默认系统提示词配置（与 W7 system-prompt-page.test defaultConfig 同构）。 */
function defaultSystemPromptConfig(): SystemPromptConfig {
  return {
    version: 1,
    replace: { enabled: false, prompt: '' },
    append: { enabled: false, prompt: '' },
  }
}
// 系统提示词配置订阅（模拟 config.systemPrompt 广播；初始推默认配置，corrupted=false）。
const systemPromptSub = makeMockSubscription(() => ({ config: defaultSystemPromptConfig(), corrupted: false }))

/** 默认终端配置（Phase 6）。 */
function defaultTerminalConfig(): TerminalConfig {
  return {
    version: 1,
    shell: '',
    shellArgs: [],
    fontSize: 14,
    fontFamily: '',
    scrollback: 1000,
    cursorStyle: 'block',
    bell: false,
  }
}
// 终端配置订阅（模拟 config.terminalConfig 广播；初始推默认配置，corrupted=false）。
const terminalSub = makeMockSubscription(() => ({ config: defaultTerminalConfig(), corrupted: false }))

/** 默认调用计数刷新阈值（quota-call-refresh §G4；shared 常量单源，不手抄 50）。 */
function defaultQuotaCallRefreshConfig(): QuotaCallRefreshConfig {
  return { threshold: QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT }
}
// 调用计数刷新阈值订阅（模拟 config.quotaCallRefresh 广播；初始推缺省阈值，corrupted=false）。
const quotaCallRefreshSub = makeMockSubscription(() => ({ config: defaultQuotaCallRefreshConfig(), corrupted: false }))

// 网络代理配置订阅（llm-network-proxy U4：模拟 config.networkProxy 广播；初始推内存态）。
const networkProxySub = makeMockSubscription(() => ({ config: cloneMockNetworkProxyConfig() }))

// retry-rules mock 内存态（get/set/onRetryRules 消费；builtin 快照自 shared 基线）
let mockRetryRulesCustom: RetryableErrorRule[] = []
const retryRulesSub = makeMockSubscription(() => ({
  builtinRules: mockRetryRulesBuiltin(),
  customRules: structuredClone(mockRetryRulesCustom),
}))
function mockRetryRulesBuiltin(): RetryableErrorRule[] {
  return structuredClone(RETRY_RULES_BASELINE) as RetryableErrorRule[]
}

// ── 派发模型档位（model-tiers：mock 内存态 stub，与 real domains 同构）──
// 全局默认表 + per-session 覆盖分区（Map）；get 回内存态、set 深拷贝后广播
// config.modelTiers（session 域 mock 无广播通道，消费方以 reply 终态校准）；不持久化
//（真实校验/落盘归 runtime services/model-tiers 域，view 的三态/源派生同构：覆盖存在
// 即整表取代全局默认，两份都空 = empty）。
const MOCK_TIERS_PATH_GLOBAL = '/mock/agent/config/model-tiers.json'
const mockGlobalModelTiers: ModelTierInput[] = [] // @data-owner #134
const mockSessionModelTiers = new Map<string, ModelTierInput[]>() // @data-owner #134
const modelTiersSub = makeMockSubscription(() => ({ view: mockGlobalModelTiersView() }))

function mockGlobalModelTiersView(): ModelTiersView {
  if (mockGlobalModelTiers.length === 0) {
    return { status: 'empty', source: 'none', tiers: [], path: MOCK_TIERS_PATH_GLOBAL }
  }
  return { status: 'ok', source: 'global', tiers: structuredClone(mockGlobalModelTiers), path: MOCK_TIERS_PATH_GLOBAL }
}

function mockSessionModelTiersView(sessionId: string): ModelTiersView {
  const override = mockSessionModelTiers.get(sessionId)
  if (override !== undefined) {
    return {
      status: 'ok',
      source: 'session',
      tiers: structuredClone(override),
      path: `/mock/ext-sessions/${sessionId}/model-tiers.json`,
    }
  }
  return mockGlobalModelTiersView()
}

const configImpl = {
  // 请求型：直接返 fixture 深拷贝（不依赖 sub）。
  // scoped-model D7：与真实门面同形返回 { providers, scopedModels }，scopedModels 与
  // broadcastProviders 同源（mockScopedModels，setScopedModels 后保持一致）。
  async listProviders() {
    await sleep(TIMING.ack)
    return {
      providers: cloneFixtureProviders(),
      scopedModels: [...mockScopedModels],
    }
  },
  // wave 3：内置 provider 模板。mock 模式不接 runtime generated JSON，返空数组保持签名同构（facade 三元）。
  async listBuiltinProviders(): Promise<BuiltinProviderTemplate[]> {
    await sleep(TIMING.ack)
    return []
  },
  // 远程模型目录按需刷新：mock 无网络层，空结果保持签名同构（facade 三元）。
  async refreshProviderCatalogs(): Promise<{ refreshed: string[]; failed: Array<{ providerId: string; reason: string }>; corrupt: Array<'own' | 'pi'>; persistFailed?: boolean }> {
    await sleep(TIMING.ack)
    return { refreshed: [], failed: [], corrupt: [] }
  },
  // quota presets 合并视图：mock 无 remote-config 层，返编译期基线（与 runtime
  // listQuotaPresets() 的「远程 presets ?? 基线」同口径——mock 层额度类型下拉非空）。
  async listQuotaPresets(): Promise<QuotaPreset[]> {
    await sleep(TIMING.ack)
    return QUOTA_PRESETS
  },
  // wave-env-check：env 检测。mock 读 process.env 同构（浏览器 mock 下多为未设置）。
  async checkEnvVars(names: string[]): Promise<Record<string, boolean>> {
    await sleep(TIMING.ack)
    const results: Record<string, boolean> = {}
    for (const name of names) {
      const proc = (globalThis as Record<string, unknown>).process as { env?: Record<string, string | undefined> } | undefined
      const v = proc?.env?.[name]
      results[name] = v !== undefined && v !== ''
    }
    return results
  },
  // 2026-10-18：已存 API Key 回显（编辑体眼睛按钮）。mock 无真实凭据文件——apiKeySet=true
  // 的 fixture 返回占位明文（保 UI 可演示），未设置返回 available:false（同实机语义）。
  async revealProviderApiKey(providerId: string): Promise<{ available: boolean; apiKey?: string; source?: 'auth.json' | 'models.json' }> {
    await sleep(TIMING.ack)
    const target = fixtureProviders.find((p) => p.id === providerId)
    if (!target?.apiKeySet) return { available: false }
    return { available: true, apiKey: `sk-mock-${providerId}`, source: 'models.json' }
  },
  // wave-oauth-infra：OAuth RPC。mock 模式无 runtime flow（无真实授权），返回 started 失败提示签名同构。
  async oauthLogin(_providerId: string): Promise<{ started: boolean; error?: string }> {
    await sleep(TIMING.ack)
    return { started: false, error: 'mock 模式不支持 OAuth 授权' }
  },
  async oauthCancel(_providerId: string): Promise<{ cancelled: boolean }> {
    await sleep(TIMING.ack)
    return { cancelled: false }
  },
  // B-1 场景 C：退出登录。mock 模式无真实 auth.json，幂等直接成功（签名同构）。
  async oauthLogout(_providerId: string): Promise<{ ok: boolean; error?: string }> {
    await sleep(TIMING.ack)
    return { ok: true }
  },
  // MF-1：mock 模式无真实 auth.json，恒 false（不默认 oauth radio）。
  async hasOAuth(_providerId: string): Promise<boolean> {
    return false
  },
  // OAuth 事件订阅：mock 不推送，返回 no-op unsubscribe 保持签名同构。
  // payload 类型引 real 域导出别名（锚定曾抓出 onAuthSuccess 内联手抄缺 oauthName? 字段——杜绝再漂移）
  onAuthDeviceCode: (_h: (payload: realConfigDomain.AuthDeviceCodePayload) => void) => () => {},
  onAuthAuthUrl: (_h: (payload: realConfigDomain.AuthAuthUrlPayload) => void) => () => {},
  onAuthSuccess: (_h: (payload: realConfigDomain.AuthSuccessPayload) => void) => () => {},
  onAuthError: (_h: (payload: realConfigDomain.AuthErrorPayload) => void) => () => {},
  // [G4 锚定 ConfigDomain] req 形状与 real 全等（含 mode?: 'test' | 'discover'——锚定抓出
  // mock 缺该键）。mock 无网络发现层，恒返回空模型集 + success（真实发现由 runtime 驱动）。
  async discoverModels(req: { baseUrl: string; apiKey?: string; providerType?: string; providerId?: string; mode?: 'test' | 'discover' }) {
    await sleep(TIMING.ack)
    void req
    // mock：返回空模型集 + success（真实发现由 runtime discoverModelsFromApi 驱动）
    return { success: true, models: [], error: undefined }
  },
  // 订阅型（handler 类型与 real domains 对齐：facade 三元要求两侧同构）
  // mock 的实例存储恒不降级：instancesCorrupted 恒 false，定位信息不携带（第四参缺省）
  onProviders: (h: (providers: ProviderInfo[], scopedModels?: string[], instancesCorrupted?: boolean, instancesCorruption?: ProviderInstancesCorruption) => void) => providersSubWithScoped.subscribe((p) => h(p.providers, p.scopedModels, false)),
  onSkills: (h: (skills: SkillInfo[]) => void) => skillsSub.subscribe(h),
  onAgents: (h: (agents: AgentInfo[]) => void) => agentsSub.subscribe(h),
  onDefaults: (h: (defaultModel: string) => void) => defaultsSub.subscribe(h),
  // P2：带 source 的 defaults 订阅（mock 广播不携带 source，source 恒 undefined）
  onDefaultsWithSource: (h: (payload: { defaultModel: string; source?: string }) => void) => defaultsSub.subscribe((defaultModel: string) => h({ defaultModel })),
  onSkillDirs: (h: (dirs: SkillDirConfig[]) => void) => skillDirsSub.subscribe(h),
  // Wave3：skill 缓存失效信号订阅。mock 模式无真实文件系统 watcher（不广播失效信号），
  // 返回 no-op unsubscribe 保持与 real domains 签名同构（facade 三元要求）。
  onSkillCacheInvalidated: (_h: (payload: SkillCacheInvalidatedPayload) => void) => () => {},
  onAgentDirs: (h: (dirs: SkillDirConfig[]) => void) => agentDirsSub.subscribe(h),
  onExtensionDirs: (h: (dirs: SkillDirConfig[]) => void) => extensionDirsSub.subscribe(h),
  // 动作型：mock 同构——更新 fixture 后经订阅广播推回（与 real sendInitialState/广播一致）
  async setProvider(providerId: ProviderId, data: SetProviderData) {
    await sleep(TIMING.ack)
    const target = fixtureProviders.find((p) => p.id === providerId)
    if (target) {
      // 合并透传字段（name/type/apiKey/baseUrl/models/enabled）
      if (data.name !== undefined) target.name = data.name
      if (data.type !== undefined) target.api = data.type
      if (data.baseUrl !== undefined) target.baseUrl = data.baseUrl
      if (data.enabled !== undefined) target.enabled = data.enabled
      if (data.apiKey !== undefined) target.apiKeySet = data.apiKey.length > 0
      if (data.models !== undefined) {
        target.models = data.models.map((m) => (typeof m === 'string' ? { id: m } : { ...m, id: m.id }))
      }
    }
    broadcastProviders()
    // 对齐 real reply 形状（config.providerUpdated 载荷消费型）：mock 不模拟额度自动开启
    return {}
  },
  async deleteProvider(providerId: ProviderId) {
    await sleep(TIMING.ack)
    const idx = fixtureProviders.findIndex((p) => p.id === providerId)
    if (idx >= 0) fixtureProviders.splice(idx, 1)
    broadcastProviders()
  },
  // wave4：provider 启用切换（写 enabledModels 白名单 mock）。与 runtime toggleProviderEnabled 对齐——
  // 乐观改本地 provider.enabled + 广播 provider 列表（mock 不模拟 enabledModels 白名单语义，简化处理）。
  async toggleProviderEnabled(providerId: ProviderId, enabled: boolean) {
    await sleep(TIMING.ack)
    const p = fixtureProviders.find((p) => p.id === providerId)
    if (p) p.enabled = enabled
    broadcastProviders()
  },
  // wave4：按体系移除 provider mock。catalog/custom 统一从 fixtureProviders 移除（mock 不区分体系语义）。
  async removeProviderByKind(providerId: ProviderId, _kind: 'catalog' | 'custom') {
    await sleep(TIMING.ack)
    const idx = fixtureProviders.findIndex((p) => p.id === providerId)
    if (idx >= 0) fixtureProviders.splice(idx, 1)
    broadcastProviders()
  },
  // provider-instances 设计：实例 CRUD 四 RPC mock（与 real 域同构）。mock 无 auth.json /
  // models.json 独立源，占用判定只看 fixtureProviders（与 runtime 三源判定同型简化）。
  // 实例行模型集继承 base fixture 行（pi 内置实例继承 base 动态定义的 mock 对应）。
  // 载荷白名单与 runtime 同判据（协议外键以 instance_field_invalid 拒绝，不静默丢弃）：
  // 同一载荷在 mock 与真实 runtime 必须同一结局，否则「mock 通过、真实 RPC 必拒」。
  async createProviderInstance(input: {
    instanceOf: ProviderId
    apiKey?: string
    name?: string
  }): Promise<{ providerId: string }> {
    await sleep(TIMING.ack)
    rejectInstancePayloadForeignKeys(input, ['instanceOf', 'name', 'apiKey'])
    const occupied = new Set(fixtureProviders.map((p) => p.id as string))
    let id = input.instanceOf as string
    if (occupied.has(id)) {
      let n = 2
      while (occupied.has(`${input.instanceOf as string}-${n}`)) n++
      id = `${input.instanceOf as string}-${n}`
    }
    const base = fixtureProviders.find((p) => p.id === input.instanceOf)
    fixtureProviders.push({
      id: id as ProviderId,
      name: input.name ?? `${base?.name ?? input.instanceOf}（实例）`,
      apiKeySet: Boolean(input.apiKey),
      status: input.apiKey ? 'connected' : 'not_configured',
      enabled: true,
      models: (base?.models ?? []).map((m) => ({ ...m })),
      kind: 'instance',
      instanceOf: input.instanceOf,
    })
    broadcastProviders()
    return { providerId: id }
  },
  async updateProviderInstance(
    providerId: ProviderId,
    patch: { name?: string; apiKey?: string },
  ): Promise<{ providerId: string }> {
    await sleep(TIMING.ack)
    rejectInstancePayloadForeignKeys(patch, ['name', 'apiKey'])
    const target = fixtureProviders.find((p) => p.id === providerId)
    if (target) {
      if (patch.name !== undefined) target.name = patch.name
      if (patch.apiKey !== undefined) target.apiKeySet = patch.apiKey.length > 0
    }
    broadcastProviders()
    return { providerId }
  },
  async deleteProviderInstance(providerId: ProviderId): Promise<{ providerId: string }> {
    await sleep(TIMING.ack)
    const idx = fixtureProviders.findIndex((p) => p.id === providerId)
    if (idx >= 0) fixtureProviders.splice(idx, 1)
    broadcastProviders()
    return { providerId }
  },
  async setProviderInstanceEnabled(providerId: ProviderId, enabled: boolean): Promise<{ providerId: string }> {
    await sleep(TIMING.ack)
    const target = fixtureProviders.find((p) => p.id === providerId)
    if (target) target.enabled = enabled
    broadcastProviders()
    return { providerId }
  },
  /**
   * 设默认模型（W3 协议 config.setDefaultModel 的 mock 对齐）。
   * 改 defaultsSub 内部值并广播 "provider/modelId" 复合串，与 runtime 广播 config.defaults 同构。
   * 状态经 onDefaults 订阅推回 settingsStore.defaultModel，前端无需本地乐观更新。
   */
  async setDefaultModel(provider: ProviderId, modelId: string) {
    await sleep(TIMING.ack)
    defaultsSub.broadcast(`${provider}/${modelId}`)
  },
  /**
   * 上报 UI 语言（u-locale-channel 的 mock 层对齐）：ack 即成功，**不落盘**——mock 无真实
   * 数据目录也无 extension 读取方，仅保证门面同构（ConfigDomainParamsExact 编译期锁定）。
   */
  async setUiLocale(_locale: UiLocale): Promise<void> {
    await sleep(TIMING.ack)
  },
  /**
   * 设置 scoped models 白名单（mock 对齐 runtime config.setScopedModels）。
   * 去重保序 → 更新 mockScopedModels → 广播 providers + scopedModels。
   * default 联动：列表非空时 default = scoped[0]，经 defaultsSub 广播 "provider/modelId"
   * 复合串（形态同 setDefaultModel mock；空列表不动 default，对齐 runtime S7 语义）。
   */
  async setScopedModels(models: string[]): Promise<string[]> {
    await sleep(TIMING.ack)
    // 去重保序（Set 迭代序 = 插入序）
    const deduped = [...new Set(models)]
    mockScopedModels = deduped
    broadcastProviders()
    if (deduped.length > 0) defaultsSub.broadcast(deduped[0])
    return deduped
  },
  /**
   * [G4 锚定 ConfigDomain] 返回类型补齐：real scanSkills 返回扫描结果 ScannedSkillInfo[]
   * （锚定前 mock 返回 void，调用方读返回值在 mock 层静默 undefined）。mock 无真实文件系统
   * 扫描，返回空结果（空 sources 扫描的同形语义）；skillsSub 广播照旧驱动订阅演示。
   */
  async scanSkills(_sources: string[]): Promise<ScannedSkillInfo[]> {
    await sleep(TIMING.ack)
    // 扫描后广播当前 skills 快照（runtime scan 后会刷新 config.skills）
    broadcastSkills()
    return []
  },
  // W2（ADR-0051）：按 session cwd 拉 project skill。mock 返回空（mock 模式无真实文件系统扫描）。
  async scanSessionSkills(_cwd: string) {
    await sleep(TIMING.ack)
    return []
  },
  // W4（FR-5）：landing 全局 skill 走 skillRegistry globalCache。mock 返回 fixtureSkills（复用 settings-data）。
  async getGlobalSkills() {
    await sleep(TIMING.ack)
    return fixtureSkills.map((s) => ({ ...s }))
  },
  // W4：按 cwd 拉项目 skill（skillRegistry projectCache）。mock 返回空（无真实文件系统）。
  async getProjectSkills(_cwd: string) {
    await sleep(TIMING.ack)
    return []
  },
  /** ADR-0021 §1 目录级管道写入（v2 scope 穿越）：更新 mock skillDirs + 广播 skill 列表 + 目录配置 */
  async setSkillDirs(dirs: SkillDirConfig[]) {
    await sleep(TIMING.ack)
    mockSkillDirs = dirs.map((d) => ({ ...d }))
    skillDirsSub.broadcast(buildMockDirConfigs(mockSkillDirs, PRESET_SKILL_DIRS_PROJECT, PRESET_SKILL_DIRS_GLOBAL).map((d) => ({ ...d })))
    broadcastSkills()
  },
  async setSkill(skill: SkillInfo) {
    await sleep(TIMING.ack)
    const idx = fixtureSkills.findIndex((s) => s.id === skill.id)
    if (idx >= 0) fixtureSkills[idx] = { ...skill }
    broadcastSkills()
  },
  async deleteSkill(skillId: string) {
    await sleep(TIMING.ack)
    const idx = fixtureSkills.findIndex((s) => s.id === skillId)
    if (idx >= 0) fixtureSkills.splice(idx, 1)
    broadcastSkills()
  },
  /** [G4 锚定 ConfigDomain] 返回类型补齐（同 scanSkills——real 返回 ScannedAgentInfo[]，mock 无扫描返回空） */
  async scanAgents(_sources: string[]): Promise<ScannedAgentInfo[]> {
    await sleep(TIMING.ack)
    broadcastAgents()
    return []
  },
  /**
   * W1（cw-2026-07-26-migration-other-agents）：检测本机其他 agent 的 skill/agent 目录。
   * mock 返回空数组（无真实文件系统扫描）；UI 在 mock 模式下显示「未检测到候选」空态。
   */
  async detectSources() {
    await sleep(TIMING.ack)
    return []
  },
  /** W2：预览导入 provider。mock 返回示例 preview，让 preview→apply 演示链路完整可见。 */
  async previewImportProviders(source: ProviderSource): Promise<{ importId: string; preview: ProviderImportPreview }> {
    await sleep(TIMING.ack)
    const preview: ProviderImportPreview = {
      source,
      providers: [{
        id: 'demo-provider',
        name: 'Demo Provider',
        protocol: 'openai-completions',
        modelCount: 1,
        apiKeyExtracted: true,
        credentialType: 'plaintext',
        conflict: 'none',
        warnings: [],
      }],
    }
    return { importId: 'mock-import-id', preview }
  },
  /** W2：应用导入。mock 触发广播让前端演示看到列表刷新（模拟 runtime apply 后 broadcastProviderList）。 */
  async applyImportProviders(_importId: string, _selectedIds: string[]): Promise<{ result: ProviderImportResult }> {
    await sleep(TIMING.ack)
    // mock 演示：追加一个示例导入 provider 让列表刷新可见
    const mockImported: ProviderImportedItem = {
      id: 'imported-demo',
      name: 'Imported Demo',
      status: 'imported',
    }
    // 这里不真的改 fixtureProviders（mock preview 返回空，无真实 selectedIds 对应），
    // 但触发广播让前端演示看到列表刷新（模拟 runtime apply 后 broadcastProviderList）
    broadcastProviders()
    return { result: { source: 'pi' as ProviderSource, imported: [mockImported], failedCount: 0 } }
  },
  /** ADR-0021 §1 目录级管道写入（v2 scope 穿越）：更新 mock agentDirs + 广播 agent 列表 + 目录配置 */
  async setAgentDirs(dirs: SkillDirConfig[]) {
    await sleep(TIMING.ack)
    mockAgentDirs = dirs.map((d) => ({ ...d }))
    agentDirsSub.broadcast(buildMockDirConfigs(mockAgentDirs, PRESET_AGENT_DIRS_PROJECT, PRESET_AGENT_DIRS_GLOBAL).map((d) => ({ ...d })))
    broadcastAgents()
  },
  /** Phase 4 目录级管道写入（v2 scope 穿越）：更新 mock extensionDirs + 广播目录配置（靠后端权威值推回） */
  async setExtensionDirs(dirs: SkillDirConfig[]) {
    await sleep(TIMING.ack)
    mockExtensionDirs = dirs.map((d) => ({ ...d }))
    extensionDirsSub.broadcast(buildMockDirConfigs(mockExtensionDirs, PRESET_EXTENSION_DIRS_PROJECT, PRESET_EXTENSION_DIRS_GLOBAL).map((d) => ({ ...d })))
  },
  async setAgent(agent: AgentInfo) {
    await sleep(TIMING.ack)
    const idx = fixtureAgents.findIndex((a) => a.id === agent.id)
    if (idx >= 0) fixtureAgents[idx] = { ...agent }
    broadcastAgents()
  },
  async deleteAgent(agentId: string) {
    await sleep(TIMING.ack)
    const idx = fixtureAgents.findIndex((a) => a.id === agentId)
    if (idx >= 0) fixtureAgents.splice(idx, 1)
    broadcastAgents()
  },
  // ── 系统提示词配置（W6 FR-4/FR-5，与 real domains/config 同构）──
  // mock 持内存默认配置；setSystemPrompt 广播 config.systemPrompt，与 runtime 行为一致。
  async getSystemPrompt() {
    await sleep(TIMING.ack)
    return { config: defaultSystemPromptConfig(), corrupted: false }
  },
  async setSystemPrompt(cfg: SystemPromptConfig) {
    await sleep(TIMING.ack)
    const next = { config: cfg, corrupted: false }
    systemPromptSub.broadcast(next)
    return next
  },
  onSystemPrompt: (h: (config: SystemPromptConfig, corrupted: boolean) => void) =>
    systemPromptSub.subscribe((p) => h(p.config, p.corrupted)),
  // ── 终端配置（Phase 6，与 real domains/config 同构）──
  // mock 持内存默认配置；setTerminalConfig 广播 config.terminalConfig，与 runtime 行为一致。
  async getTerminalConfig() {
    await sleep(TIMING.ack)
    return { config: defaultTerminalConfig(), corrupted: false }
  },
  async setTerminalConfig(cfg: TerminalConfig) {
    await sleep(TIMING.ack)
    const next = { config: cfg, corrupted: false }
    terminalSub.broadcast(next)
    return next
  },
  onTerminalConfig: (h: (config: TerminalConfig, corrupted: boolean) => void) =>
    terminalSub.subscribe((p) => h(p.config, p.corrupted)),
  // ── 调用计数刷新阈值（quota-call-refresh §G4，与 real domains/config 同构）──
  // mock 持内存默认配置；setQuotaCallRefresh 广播 config.quotaCallRefresh，与 runtime 行为一致。
  async getQuotaCallRefresh() {
    await sleep(TIMING.ack)
    return { config: defaultQuotaCallRefreshConfig(), corrupted: false }
  },
  async setQuotaCallRefresh(cfg: QuotaCallRefreshConfig) {
    await sleep(TIMING.ack)
    // 与 runtime 一致（D4-8）：回写落盘规范化形状 {threshold}，不透传客户端额外字段
    const next = { config: { threshold: cfg.threshold }, corrupted: false }
    quotaCallRefreshSub.broadcast(next)
    return next
  },
  onQuotaCallRefresh: (h: (config: QuotaCallRefreshConfig, corrupted: boolean) => void) =>
    quotaCallRefreshSub.subscribe((p) => h(p.config, p.corrupted)),
  // ── 重试配置（[G4 锚定补齐]：锚定前 mock 缺 getRetryConfig/setRetryConfig/onRetryConfig，
  //    Settings 重试页在 mock 层调用会 crash）──
  // mock 内存态 stub：get 恒 configured=false（无 config.json 条目的同形语义）、set 回显
  // configured=true；不持久化、不广播（onRetryConfig no-op）——登记 docs/TEST-STRATEGY.md §5。
  async getRetryConfig(): Promise<{ config: LlmRetryConfig; configured: boolean }> {
    await sleep(TIMING.ack)
    return { config: mockRetryConfig, configured: false }
  },
  async setRetryConfig(config: LlmRetryConfig): Promise<{ config: LlmRetryConfig; configured: boolean }> {
    await sleep(TIMING.ack)
    mockRetryConfig = { ...config }
    return { config: mockRetryConfig, configured: true }
  },
  onRetryConfig: (_h: (payload: { config: LlmRetryConfig; configured: boolean }) => void) => () => {},
  // ── 重试规则（subagent-observability §3.3.12：mock 内存态 stub，与 retry 域同构）——
  // get 回内存态（builtin = shared RETRY_RULES_BASELINE 快照）、set 深拷贝后广播
  // config.retryRules；不持久化（真实合并/落盘归 runtime remote-config 域 3）。
  async getRetryRules(): Promise<{ builtinRules: RetryableErrorRule[]; customRules: RetryableErrorRule[] }> {
    await sleep(TIMING.ack)
    return { builtinRules: mockRetryRulesBuiltin(), customRules: mockRetryRulesCustom }
  },
  async setRetryRules(customRules: RetryableErrorRule[]): Promise<{ builtinRules: RetryableErrorRule[]; customRules: RetryableErrorRule[] }> {
    await sleep(TIMING.ack)
    mockRetryRulesCustom = structuredClone(customRules)
    const view = { builtinRules: mockRetryRulesBuiltin(), customRules: structuredClone(mockRetryRulesCustom) }
    retryRulesSub.broadcast(view)
    return view
  },
  onRetryRules: (h: (payload: { builtinRules: RetryableErrorRule[]; customRules: RetryableErrorRule[] }) => void) =>
    retryRulesSub.subscribe((p) => h(p)),
  // ── 派发模型档位（model-tiers：mock 内存态 stub，与 real domains/config 同构）——
  // get 回内存态三态 view、set 深拷贝后广播 config.modelTiers（真实校验/落盘归 runtime）。
  async getModelTiers(): Promise<ServerMessageMap['config.modelTiers']> {
    await sleep(TIMING.ack)
    return { view: mockGlobalModelTiersView() }
  },
  async setModelTiers(tiers: ModelTierInput[]): Promise<ServerMessageMap['config.modelTiers']> {
    await sleep(TIMING.ack)
    mockGlobalModelTiers.length = 0
    mockGlobalModelTiers.push(...structuredClone(tiers))
    const view = { view: mockGlobalModelTiersView() }
    modelTiersSub.broadcast(view)
    return view
  },
  onModelTiers: (h: (payload: ServerMessageMap['config.modelTiers']) => void) => modelTiersSub.subscribe((p) => h(p)),
  // ── 网络代理（llm-network-proxy U4：mock 内存态 stub，与 real domains/config 同构；
  //    G4 参数全等断言强制五方法 + 订阅签名对齐）──
  // get 回内存态、set 深拷贝后广播 config.networkProxy；test 恒成功（message/耗时为演示值）；
  // stats 固定演示行、reset 清空（真实聚合归 runtime，mock 无 jsonl 语义）。
  async getNetworkProxyConfig(): Promise<{ config: NetworkProxyConfig }> {
    await sleep(TIMING.ack)
    return { config: cloneMockNetworkProxyConfig() }
  },
  async setNetworkProxyConfig(config: NetworkProxyConfig): Promise<{ config: NetworkProxyConfig }> {
    await sleep(TIMING.ack)
    mockNetworkProxyConfig = cloneNetworkProxyConfig(config)
    const next = { config: cloneMockNetworkProxyConfig() }
    networkProxySub.broadcast(next)
    return next
  },
  async testNetworkProxy(_config: NetworkProxyConfig): Promise<NetworkProxyTestResult> {
    await sleep(TIMING.ack)
    return { ok: true, stage: 'done', message: '代理连接成功', elapsedMs: 42 }
  },
  async getNetworkProxyStats(_range: NetworkProxyStatsRange): Promise<{ stats: NetworkProxyStats[] }> {
    await sleep(TIMING.ack)
    return { stats: mockNetworkProxyStats.map((s) => ({ ...s })) }
  },
  async resetNetworkProxyStats(): Promise<{ stats: NetworkProxyStats[] }> {
    await sleep(TIMING.ack)
    mockNetworkProxyStats = []
    return { stats: [] }
  },
  onNetworkProxyConfig: (h: (config: NetworkProxyConfig) => void) => networkProxySub.subscribe((p) => h(p.config)),

  // ── 模型路由页（provider-aggregation U9：mock 内存态 stub，与 real domains/config 同构；
  //    G4 参数全等断言强制四成员签名对齐。真实编排归 runtime aggregation-message-handler +
  //    extras store；mock 无 providers.json 域，getRouteView 恒空视图（无卡无孤儿）、
  //    saveRoute 回显保存值、deleteRoute 回显 routeId + 空 scopedModels、routeView 广播不推送）──
  async getRouteView(): Promise<AggregationRouteView> {
    await sleep(TIMING.ack)
    return { cards: [], orphanRefs: [] }
  },
  async saveRoute(route: AggregationRoute): Promise<AggregationRouteSaved> {
    await sleep(TIMING.ack)
    return { route, memberIssues: [] }
  },
  async deleteRoute(routeId: string): Promise<AggregationRouteDeleted> {
    await sleep(TIMING.ack)
    return { routeId, scopedModels: [] }
  },
  onRouteView: (_h: (view: AggregationRouteView) => void) => () => {},
}

// retry 配置内存态（pi 默认值兜底；声明在 configImpl 之后同 mockScopedModels 模式——方法运行期才读）
let mockRetryConfig: LlmRetryConfig = { enabled: true, maxRetries: 3, baseDelayMs: 2000 }

// 网络代理内存态（默认禁用态 + 常见本地代理地址占位，与 shared DEFAULT_NETWORK_PROXY_CONFIG 同构；
// 声明在 configImpl 之后同 mockRetryConfig 模式——方法运行期才读）
let mockNetworkProxyConfig: NetworkProxyConfig = {
  enabled: false,
  proxy: { protocol: 'http', host: '127.0.0.1', port: 7890, username: '', password: '' },
  noProxy: ['localhost', '127.0.0.1'],
  rules: [],
  ipv4Only: [],
}
// 统计演示行（非零双通道示例，mock 层统计卡可演示计数条；reset 清空）
let mockNetworkProxyStats: NetworkProxyStats[] = [
  { host: 'api.anthropic.com', proxied: 12, direct: 0 },
  { host: 'openrouter.ai', proxied: 4, direct: 8 },
  { host: 'api.z.ai', proxied: 0, direct: 34 },
]

/** 网络代理配置深拷贝（嵌套 proxy 对象 + 数组条目独立副本，防 fixture 被调用方原地改写）。 */
function cloneNetworkProxyConfig(config: NetworkProxyConfig): NetworkProxyConfig {
  return {
    enabled: config.enabled,
    proxy: { ...config.proxy },
    noProxy: [...config.noProxy],
    rules: [...config.rules],
    ipv4Only: [...(config.ipv4Only ?? [])],
  }
}
function cloneMockNetworkProxyConfig(): NetworkProxyConfig {
  return cloneNetworkProxyConfig(mockNetworkProxyConfig)
}

// [G4] 参数全等断言：mock config 任一方法少参/多参/错型/返回漂移在此行编译失败
export type ConfigDomainParamsExact = AssertExact<DomainParamsExact<ConfigDomain, typeof configImpl>>
export const config: ConfigDomain = configImpl

/** 向 providers 订阅者广播最新 fixture 快照（模拟 runtime 动作后广播） */
let mockScopedModels: string[] = []
function broadcastProviders(): void {
  const snapshot = cloneFixtureProviders()
  providersSubWithScoped.broadcast({ providers: snapshot, scopedModels: mockScopedModels })
}

/* ── Model mock ── */
// scoped-model：模型列表按 mockScopedModels 白名单过滤（空 = 不过滤，同 runtime aggregateModels
// 空白名单语义）。mock 不模拟 scoped 有序重排，也不在 setScopedModels 后重推 modelsSub
//（与 runtime 一致——model.list 是订阅首推 + 按需拉取，setScopedModels 不主动广播模型列表）。
const modelsSub = makeMockSubscription(() =>
  mockScopedModels.length === 0
    ? MOCK_MODELS.map(mockModelToInfo)
    : MOCK_MODELS.filter((m) => mockScopedModels.includes(`${m.providerId}/${m.id}`)).map(mockModelToInfo),
)

const modelImpl = {
  onModels: (h: (models: ModelInfo[]) => void) => modelsSub.subscribe(h),
  // 主动拉取（与 onModels 同源快照，对齐 real 侧「订阅首推 + 按需拉取」双通路契约；
  // settings-lifecycle init 的 listModels 兜底拉取在 mock 模式依赖本方法——u17 mock 接回）
  async listModels(): Promise<ModelInfo[]> {
    return modelsSub.snapshot()
  },
  async switchModel(sessionId: string, provider: ProviderId, modelId: string) {
    await sleep(TIMING.ack)
    // 回执契约与真实 api 对齐（C-pi-13）：mock 无 pi，生效值 = 请求值回显
    return { sessionId, provider, modelId }
  },
}

// [G4] 参数全等断言：mock model 任一方法少参/多参/错型在此行编译失败
export type ModelDomainParamsExact = AssertExact<DomainParamsExact<ModelDomain, typeof modelImpl>>
export const model: ModelDomain = modelImpl

/* ── Extension mock ── */
// fixture 的 FixtureExtension 带 tools（ExtensionPage 模板依赖），与 shared ExtensionInfo
// （dirName/path/source）结构不同。onExtensions 暂留宽类型，由 SettingsModal 用本地
// ExtensionItem 桥接；tools/dirName/source 字段统一属 W08（Extension CRUD）。

const extensionsSub = makeMockSubscription(() => fixtureExtensions.map((e) => ({ ...e })))

/** 向 extensions 订阅者广播最新 fixture 快照（同 broadcastProviders 先例） */
function broadcastExtensions(): void {
  extensionsSub.broadcast(fixtureExtensions.map((e) => ({ ...e })))
}

export const extension = {
  onExtensions: (h: GlobalHandler<unknown>) => extensionsSub.subscribe(h),
  /** 主动重新拉取（对齐 runtime extension.list → 广播 config.extensions 刷新） */
  async scan() {
    await sleep(TIMING.ack)
    broadcastExtensions()
  },
  async toggle(name: string, enabled: boolean): Promise<{ extensions: ReturnType<typeof toCandidate>[] }> {
    await sleep(TIMING.ack)
    const target = fixtureExtensions.find((e) => e.name === name)
    if (target) target.enabled = enabled
    // 真实 runtime：RPC reply { extensions }（scanExtensions 最新快照），routeInbound 命中 pending
    // 不触发 onExtensions 全局订阅，前端用 reply 刷新 store。mock 对齐：返回 toCandidate 转换快照
    // （toCandidate 覆盖 ExtensionInfo 必需字段，类型可赋给 Ref<ExtensionInfo[]>）。
    // broadcast 保留以模拟连接级 onExtensions 推送（幂等，值一致）。
    const snapshot = fixtureExtensions.map(toCandidate)
    broadcastExtensions()
    return { extensions: snapshot }
  },
  /**
   * npm 直装（mock：剥 npm: 前缀后以真实包名加入 fixture 并广播刷新）。
   * 对齐 runtime installExtension 语义：source 形如 "npm:@scope/pkg"，runtime 用
   * pkgName（剥前缀）install，scanExtensions 读出的 name 是 package.json 的真实包名。
   * mock 直接用剥前缀后的 source 作为 name，让推荐区的 installed 匹配能命中。
   */
  async install(source: string) {
    await sleep(TIMING.ack)
    const name = source.startsWith('npm:') ? source.slice(NPM_PREFIX.length) : source
    if (!fixtureExtensions.some((e) => e.name === name)) {
      fixtureExtensions.push({ name, version: '0.0.0', description: `mock-installed: ${name}`, enabled: true, tools: [] })
    }
    broadcastExtensions()
  },
  async uninstall(name: string) {
    await sleep(TIMING.ack)
    const idx = fixtureExtensions.findIndex((e) => e.name === name)
    if (idx >= 0) fixtureExtensions.splice(idx, 1)
    broadcastExtensions()
  },
  /** dir/git 多步第一步：返回发现的候选（mock 把现有 fixture 当候选） */
  async installDir(_path: string) {
    await sleep(TIMING.ack)
    return { tempDir: `/mock/tmp/${Date.now()}`, candidates: fixtureExtensions.map(toCandidate) }
  },
  async installGitRepository(_url: string) {
    await sleep(TIMING.ack)
    return { tempDir: `/mock/tmp/${Date.now()}`, candidates: fixtureExtensions.map(toCandidate) }
  },
  /** 多步第二步：选中即视为已装（mock 已在 fixture 中，仅广播刷新） */
  async finishInstall(_tempDir: string, _selected: string[]) {
    await sleep(TIMING.ack)
    broadcastExtensions()
  },
  async cancelInstall(_tempDir: string) {
    await sleep(TIMING.ack)
  },
  /** 拉取推荐扩展（含已安装状态）。mock 用 fixtureExtensions 判断 installed。 */
  async fetchRecommended(): Promise<Array<RecommendedExtension & { installed: boolean }>> {
    await sleep(TIMING.ack)
    const installedNames = new Set(fixtureExtensions.map((e) => e.name))
    return recommendedExtensions.map((r) => ({ ...r, installed: installedNames.has(r.name) }))
  },
  /** 升级扩展（mock：仅等待 ack，不实际升级）。upgraded=false = mock 不装新版本，
   *  前端按「已是最新」提示，与 mock「不真升级」语义一致。 */
  async upgrade(_name: string): Promise<ExtensionUpgradeResult> {
    await sleep(TIMING.ack)
    return { upgraded: false, from: '', to: '' }
  },
  /** 设置自动升级开关（mock：仅等待 ack） */
  async setAutoUpgrade(_name: string, _enabled: boolean) {
    await sleep(TIMING.ack)
  },
}

/* ── Plugin mock（订阅骨架，无 fixture；第3项真实集成补数据）── */

const pluginsSub = makeMockSubscription((): PluginInfo[] => [])

// plugin:event 订阅骨架（provider-plugin-access D9）：mock 无插件运行时、无事件生产方，
// 恒空订阅（结构面与 real 同构，消费方可订阅但收不到帧——mock 无插件的真实形态）。
const pluginEventsSub = makeMockSubscription((): PluginEventPayload => ({ pluginId: '', channel: '', payload: null }))

// plugin:crashed 订阅骨架（S13 崩溃恢复）：恒空订阅（mock 无插件进程可崩溃，同上形态）。
const pluginCrashedSub = makeMockSubscription((): { pluginId: string; workerId?: string; error?: string } => ({ pluginId: '' }))

const pluginImpl = {
  onPlugins: (h: (plugins: PluginInfo[]) => void) => pluginsSub.subscribe(h),
  // 插件运行态（S13 崩溃恢复）：list/toggle mock 无插件运行时返回空列表（与 onPlugins
  // 恒空同形态——家族卡无崩溃标记可呈）；crashed 订阅恒空（无生产方）。
  async listPlugins(): Promise<PluginInfo[]> {
    await sleep(TIMING.ack)
    return []
  },
  async togglePlugin(_pluginId: string, _enabled: boolean): Promise<PluginInfo[]> {
    await sleep(TIMING.ack)
    return []
  },
  onPluginCrashed: (h: (payload: { pluginId: string; workerId?: string; error?: string }) => void) => pluginCrashedSub.subscribe(h),
  // 插件权限审批/回收/拒绝（[G4 锚定补齐]：锚定前 mock 缺此族成员，门面三元下不可达）。
  // mock 无插件运行时，ack 型 stub resolve 即可。revokePermissions / denyPermissions
  // 与 real 同为单参（锚定曾抓出 stub 多参，已对齐）。
  async approvePermissions(_pluginId: string, _permissions: string[]): Promise<void> {
    await sleep(TIMING.ack)
  },
  async revokePermissions(_pluginId: string): Promise<void> {
    await sleep(TIMING.ack)
  },
  async denyPermissions(_pluginId: string): Promise<void> {
    await sleep(TIMING.ack)
  },
  // 插件 UI 快照拉取（ADR-0097 拉为主）：mock 无插件运行时，恒返空快照（渲染端按
  // 「未推送」处理——headerAction 入口不渲染，与 mock 模式零插件的真实形态一致）。
  // 过滤参数为 scope 二选一（U2：{ sessionId } 会话域 / { mountId, pluginId } 全局域）。
  async getPluginUiSnapshot(_filter: { sessionId?: string; mountId?: string; pluginId?: string; viewId?: string } = {}): Promise<PluginUiSnapshotPayload> {
    await sleep(TIMING.ack)
    return { headerActions: [], views: [] }
  },
  // ── provider-plugin-access D9 / D8 / U5（mock 不支持项显式登记，非静默丢弃）──
  // invoke / uiEvent：mock 无插件 Worker 可执行，ack 型 stub（invoke 返回 undefined——
  // mock 模式下无插件业务方法可调，消费方拿到 undefined 与「插件返回 undefined」同形）。
  async invokePlugin(_pluginId: string, _method: string, _params?: Record<string, unknown>): Promise<unknown> {
    await sleep(TIMING.ack)
    return undefined
  },
  async sendPluginUiEvent(_payload: { pluginId: string; viewId: string; componentId: string; event: string; value: unknown }): Promise<void> {
    await sleep(TIMING.ack)
  },
  // executeCommand：mock 无插件 Worker 可执行，ack 型 stub（与 invokePlugin 同款降级形态）。
  async executePluginCommand(_payload: { pluginId: string; commandId: string; args?: Record<string, unknown> }): Promise<void> {
    await sleep(TIMING.ack)
  },
  // plugin:event 订阅骨架：恒空（无生产方），与 onPlugins 同款订阅形态。
  onPluginEvent: (h: (payload: PluginEventPayload) => void) => pluginEventsSub.subscribe(h),
  // 清单域：mock 无远程清单基建（runtime remote-config 通道），恒空清单（UI 按
  // 「清单为空」空态渲染，与 mock 模式无清单数据的真实形态一致）。
  async listAvailablePlugins(): Promise<PluginListAvailableReply> {
    await sleep(TIMING.ack)
    return { plugins: [] }
  },
  async getPluginCatalog(): Promise<PluginCatalogReply> {
    await sleep(TIMING.ack)
    return { entries: [] }
  },
  // 两段式安装（U4/U6）：mock 无安装基建（无 registry / 暂存 / manifest），prepare 返回
  // 空声明的最小知情面（确认卡展示「无声明」即 mock 模式的真实形态）、confirm 演示成功
  //——三段流（家族卡 → 确认卡 → 授权）在 mock 模式可走通，无真实落盘。
  async preparePluginInstall(packageSpec: string): Promise<PluginPrepareInstallReply> {
    await sleep(TIMING.ack)
    return { pluginId: packageSpec, packageName: packageSpec, version: '0.0.0', capabilities: [], readPaths: [], permissions: [] }
  },
  async confirmPluginInstall(_pluginId: string): Promise<PluginConfirmInstallReply> {
    await sleep(TIMING.ack)
    return { success: true }
  },
  // 挂载位分区清理（U2 裁决①家族切换防陈旧）：mock 无快照存储，ack 型 stub。
  async clearPluginMountUi(_mountId: string): Promise<void> {
    await sleep(TIMING.ack)
  },
  async cancelPluginInstall(_pluginId: string): Promise<void> {
    await sleep(TIMING.ack)
  },
  // 版本下拉数据源：mock 无 registry 通道，返回单版本演示形态（三段流在 mock 模式可走通）
  async listPluginVersions(_packageName: string): Promise<PluginListVersionsReply> {
    await sleep(TIMING.ack)
    return { versions: ['0.1.0'], latest: '0.1.0' }
  },
}

// [G4] 参数全等断言：mock plugin 任一方法少参/多参/错型在此行编译失败
export type PluginDomainParamsExact = AssertExact<DomainParamsExact<PluginDomain, typeof pluginImpl>>
export const plugin: PluginDomain = pluginImpl

/* ── Composer mock（@ 引用 / # 文件候选；# 已接 real domain，mock 模式仍用 fixture 演示）── */
/* 门面三元同构：getFileCandidates 返回 FileNode[]（与 real composer domain 一致），
   FILE_CANDIDATES（UI 形状）→ FileNode 映射在此处，消费侧 lib/file-candidates.ts 统一做 FileNode→候选映射。 */

const composerImpl = {
  /**
   * [G4 锚定 ComposerDomain] 返回类型对齐 real 域：real getMentionCandidates 已废弃、恒返回
   * 空数组（类型 Promise<[]>），mock 原返回 MENTION_CANDIDATES 演示数据属漂移，对齐后恒 []。
   */
  async getMentionCandidates(): Promise<[]> {
    await sleep(TIMING.ack)
    return []
  },
  async getFileCandidates(_sessionId: string): Promise<FileNode[]> {
    await sleep(TIMING.ack)
    // FILE_CANDIDATES（UI 形状 {name,kind,path}）→ FileNode（{path,name,type}），与 real 同构
    return FILE_CANDIDATES.map((f) => ({
      path: f.path ?? f.name,
      name: f.name.replace(/\/$/, ''),
      type: (f.kind === '目录' ? 'dir' : 'file') as FileNode['type'],
    }))
  },
  /**
   * [G4 锚定补齐] landing cwd 路文件候选（锚定前 mock 缺此成员）。现消费方
   * （command-popover-open-fetch）直连 real domain 不经本门面，mock stub 返回空页保持签名同构。
   */
  async getFileCandidatesByCwd(_cwd: string): Promise<{ files: FileNode[]; truncated: boolean }> {
    await sleep(TIMING.ack)
    return { files: [], truncated: false }
  },
}

// [G4] 参数全等断言：mock composer 任一方法少参/多参/错型在此行编译失败
export type ComposerDomainParamsExact = AssertExact<DomainParamsExact<ComposerDomain, typeof composerImpl>>
export const composer: ComposerDomain = composerImpl

/* ── Search mock（全局搜索浮层 ⌘K；后端 LSP/命令注册表就绪后接 real domain）── */

export const search = {
  /**
   * 按查询过滤四类数据，空查询返回 recent + suggested。
   * W1 i18n-frontend-p2：返回 Section[] 带 kind 字段（recent/suggested/command/file/symbol/session），
   * 供 SearchModal kind-based 判定用（不再依赖中文字面量 s.label === '最近' 比较）。
   * label 仍为本地化文案（mock 内联 zh-CN 默认值，真实进程层 useSearch 统一走 i18n.t）。
   */
  async query(q: string): Promise<Section[]> {
    await sleep(TIMING.ack)
    const trimmed = q.trim().toLowerCase()
    if (!trimmed) {
      return [
        { kind: 'recent', label: '最近', items: SEARCH_RECENTS.map((i) => ({ ...i })) },
        { kind: 'suggested', label: '建议命令', items: SEARCH_MOCK.command.slice(0, SEARCH_SUGGESTED_COUNT).map((i) => ({ ...i })) },
      ]
    }
    const TYPES: SearchItem['type'][] = ['command', 'file', 'symbol', 'session', 'archive']
    const LABEL: Record<SearchItem['type'], string> = { command: '命令', file: '文件', symbol: '符号', session: '会话', archive: '归档' }
    return TYPES
      .map((t) => ({
        kind: t,
        label: LABEL[t],
        items: SEARCH_MOCK[t]
          .filter((it) => it.title.toLowerCase().includes(trimmed) || it.sub.toLowerCase().includes(trimmed))
          .map((it) => ({ ...it })),
      }))
      .filter((s) => s.items.length > 0)
  },
}

/* ── Settings mock（对齐新契约：转发 config/extension 订阅 + 复用 real 的 localStorage 偏好）── */
/* 必须在 config/extension 块之后（转发引用它们） */

// [C3] system 设置项字段内存态（worktree / 自动重命名 / 智能上下文）：mock 无持久化，
// get 返回当前内存值、set 写内存后回显生效值；real 侧这些字段同样无独立广播通道。
const MOCK_WORKTREE_TIMEOUT_SECONDS = 60
const mockWorktreePrefs = {
  rootDir: '',
  setupScript: '',
  bareSetupScript: '',
  timeout: MOCK_WORKTREE_TIMEOUT_SECONDS,
  baseBranch: '',
}
const mockAutoRenamePrefs = { enabled: false, mode: 'first-stop' as RenameMode, model: '', style: 'slug' as RenameStyle, instruction: '', maxLength: 50 }
const mockSmartContextPrefs = {
  enabled: false,
  compactModel: '',
  reminderThresholds: [] as number[],
  excludedModels: [] as string[],
  autoCompactThresholdRatio: 0.9,
}
// codemode 开关内存态（默认开 = 产品裁决「常驻默认打开」，与启动迁移写 +codemode 后的读侧一致）
const mockCodemodePrefs = { enabled: true }

export const settings = {
  onProviders: config.onProviders,
  onSkills: config.onSkills,
  onAgents: config.onAgents,
  onExtensions: extension.onExtensions,
  onDefaults: config.onDefaults,
  // 请求
  listProviders: config.listProviders,
  // 动作
  setProvider: config.setProvider,

  // ── [C3] system 设置项字段（worktree）：内存态 fixture（不持久化）──
  async getWorktreeRootDir(): Promise<ServerMessageMap['config.worktreeRootDir']> {
    return { dir: mockWorktreePrefs.rootDir }
  },
  async setWorktreeRootDir(dir: string): Promise<ServerMessageMap['config.worktreeRootDir']> {
    mockWorktreePrefs.rootDir = dir
    return { dir }
  },
  async getSetupScript(): Promise<ServerMessageMap['config.setupScript']> {
    return { script: mockWorktreePrefs.setupScript }
  },
  async setSetupScript(script: string): Promise<ServerMessageMap['config.setupScript']> {
    mockWorktreePrefs.setupScript = script
    return { script }
  },
  async getBareSetupScript(): Promise<ServerMessageMap['config.bareSetupScript']> {
    return { script: mockWorktreePrefs.bareSetupScript }
  },
  async setBareSetupScript(script: string): Promise<ServerMessageMap['config.bareSetupScript']> {
    mockWorktreePrefs.bareSetupScript = script
    return { script }
  },
  async getWorktreeTimeout(): Promise<ServerMessageMap['config.worktreeTimeout']> {
    return { timeout: mockWorktreePrefs.timeout }
  },
  async setWorktreeTimeout(timeout: number): Promise<ServerMessageMap['config.worktreeTimeout']> {
    mockWorktreePrefs.timeout = timeout
    return { timeout }
  },
  async getDefaultBaseBranch(): Promise<ServerMessageMap['config.defaultBaseBranch']> {
    return { baseBranch: mockWorktreePrefs.baseBranch }
  },
  async setDefaultBaseBranch(baseBranch: string): Promise<ServerMessageMap['config.defaultBaseBranch']> {
    mockWorktreePrefs.baseBranch = baseBranch
    return { baseBranch }
  },

  // ── [C3] system 设置项字段（自动重命名）：内存态 fixture ──
  async getAutoRenameEnabled(): Promise<ServerMessageMap['config.autoRenameEnabled']> {
    return { enabled: mockAutoRenamePrefs.enabled }
  },
  async setAutoRenameEnabled(enabled: boolean): Promise<ServerMessageMap['config.autoRenameEnabled']> {
    mockAutoRenamePrefs.enabled = enabled
    return { enabled }
  },
  async getRenameMode(): Promise<ServerMessageMap['config.renameMode']> {
    return { mode: mockAutoRenamePrefs.mode }
  },
  async setRenameMode(mode: RenameMode): Promise<ServerMessageMap['config.renameMode']> {
    mockAutoRenamePrefs.mode = mode
    return { mode }
  },
  async getRenamePrompt(): Promise<ServerMessageMap['config.renamePrompt']> {
    return { style: mockAutoRenamePrefs.style, instruction: mockAutoRenamePrefs.instruction, corrupted: false }
  },
  async setRenamePrompt(style: RenameStyle, instruction: string): Promise<ServerMessageMap['config.renamePrompt']> {
    mockAutoRenamePrefs.style = style
    mockAutoRenamePrefs.instruction = instruction
    return { style, instruction, corrupted: false }
  },
  async getRenameMaxLength(): Promise<ServerMessageMap['config.renameMaxLength']> {
    return { maxLength: mockAutoRenamePrefs.maxLength }
  },
  async setRenameMaxLength(maxLength: number): Promise<ServerMessageMap['config.renameMaxLength']> {
    mockAutoRenamePrefs.maxLength = maxLength
    return { maxLength }
  },
  async getRenameModel(): Promise<ServerMessageMap['config.renameModel']> {
    return { model: mockAutoRenamePrefs.model }
  },
  async setRenameModel(model: string): Promise<ServerMessageMap['config.renameModel']> {
    mockAutoRenamePrefs.model = model
    return { model }
  },

  // ── [C3] system 设置项字段（智能上下文）：内存态 fixture ──
  async getSmartContextConfig(): Promise<ServerMessageMap['config.smartContextConfig']> {
    return {
      enabled: mockSmartContextPrefs.enabled,
      compactModel: mockSmartContextPrefs.compactModel,
      reminderThresholds: [...mockSmartContextPrefs.reminderThresholds],
      excludedModels: [...mockSmartContextPrefs.excludedModels],
      autoCompactThresholdRatio: mockSmartContextPrefs.autoCompactThresholdRatio,
    }
  },
  async setSmartContextEnabled(enabled: boolean): Promise<ServerMessageMap['config.smartContextEnabled']> {
    mockSmartContextPrefs.enabled = enabled
    return { enabled }
  },
  async setSmartContextCompactModel(model: string): Promise<ServerMessageMap['config.smartContextCompactModel']> {
    mockSmartContextPrefs.compactModel = model
    return { model }
  },
  async setSmartContextThresholds(thresholds: number[]): Promise<ServerMessageMap['config.smartContextThresholds']> {
    mockSmartContextPrefs.reminderThresholds = [...thresholds]
    return { thresholds: [...thresholds] }
  },
  async setSmartContextExcludedModels(models: string[]): Promise<ServerMessageMap['config.smartContextExcludedModels']> {
    mockSmartContextPrefs.excludedModels = [...models]
    return { models: [...models] }
  },
  async setSmartContextAutoCompactThresholdRatio(ratio: number): Promise<ServerMessageMap['config.smartContextAutoCompactThresholdRatio']> {
    mockSmartContextPrefs.autoCompactThresholdRatio = ratio
    return { ratio }
  },
  // ── [C3] system 设置项字段（codemode）：内存态 fixture（不持久化；损坏错误态为 runtime
  //    读侧 raw 预检行为，mock 模式文件系统态不模拟，恒 corruption=null）──
  async getCodemodeEnabled(): Promise<CodemodeEnabledResult> {
    return { enabled: mockCodemodePrefs.enabled, corruption: null }
  },
  async setCodemodeEnabled(enabled: boolean): Promise<CodemodeSetEnabledResult> {
    mockCodemodePrefs.enabled = enabled
    return { ok: true, enabled }
  },
}

// Mock workspace domain（W3：最近工作区记录，mock 返回 3 条子代理供 E2E 验证）

/**
 * 固定 3 条样例（lastUsedAt 递减，最新在前），供 T4.1/T4.3 E2E 验证 popover 渲染与搜索过滤。
 * label = cwd basename（与 runtime workspace-message-handler 的 label 派生一致）。
 *
 * 抽为模块级内部函数而非 workspace.listRecent 方法内联：子代理需复用同一份数据，
 * 早期实现子代理调 this.listRecent() 依赖 this 绑定——但 workspace 对象方法被解构赋值
 * 或脱离对象调用（如 `const { record } = workspace; record(cwd)`）时 this=undefined → 抛错。
 * 提到模块级避免该 this 绑定陷阱（S12 修复）。
 */
function listRecentRecords(): import('@taiji/shared').RecentWorkspaceRecord[] {
  const now = Date.now()
  const DAY = 86_400_000
  const oldestOffset = DAY + DAY // 2 天前（相加避免魔数 lint）
  return [
    { cwd: '/Users/demo/project-a', lastUsedAt: now, label: 'project-a' },
    { cwd: '/Users/demo/project-b', lastUsedAt: now - DAY, label: 'project-b' },
    { cwd: '/Users/demo/another-foo', lastUsedAt: now - oldestOffset, label: 'another-foo' },
  ]
}

// Mock quota domain（w4 coding-plan 额度查询）
const quotaImpl = {
  async getCached(_providerId: string) {
    return { data: null, lastFetchAt: null }
  },
  async fetchQuota(_providerId: string) {
    return { data: null, lastFetchAt: null }
  },
  async refreshQuota(_providerId: string) {
    return { data: null, lastFetchAt: null }
  },
  // [G4 锚定 QuotaDomain] 签名同构由编译强制（原注释「非编译强制」随锚定退役）
  async configure(_payload: QuotaConfigurePayload) {
    return { ok: true }
  },
}

// [G4] 参数全等断言：mock quota 任一方法少参/多参/错型在此行编译失败
export type QuotaDomainParamsExact = AssertExact<DomainParamsExact<QuotaDomain, typeof quotaImpl>>
export const quota: QuotaDomain = quotaImpl

/* ── Usage mock（[C3] usage seam 收编配套：settings 页用量统计全 seam 可用）── */
// mock 无账本，返回小型 fixture 让 UsagePage 演示链路完整；真实进程层走账本聚合。
const MOCK_USAGE_INPUT_TOKENS = 12_000
const MOCK_USAGE_OUTPUT_TOKENS = 3_400
const MOCK_USAGE_CACHE_READ_TOKENS = 8_000
const MOCK_USAGE_CACHE_WRITE_TOKENS = 500
const MOCK_USAGE_COST_USD = 0.42
const MOCK_USAGE_SESSION_COUNT = 2
/** mock 分析视图的调用数（带思考筛选时较小，模拟思考事件子集）。 */
const MOCK_ANALYSIS_CALLS_ALL = 26
const MOCK_ANALYSIS_CALLS_THINKING = 12
/** mock statsRows：两日 × 两模型（日期升序，与真实聚合器排序契约一致），支撑对比卡演示。 */
const MOCK_STATS_ROWS: UsageStatsRow[] = [
  {
    date: '2026-09-23', provider: 'anthropic', model: 'claude-sonnet-4.5', src: 'main',
    calls: 6, durationMs: 21_000, thinkingChars: 4_000, thinkingCount: 2, toolCalls: 0,
    tools: [],
    input: 2_400, output: 900, cacheRead: 1_600, cacheWrite: 100, costUSD: 0.09,
  },
  {
    date: '2026-09-24', provider: 'anthropic', model: 'claude-sonnet-4.5', src: 'main',
    calls: 18, durationMs: 55_800, thinkingChars: 18_000, thinkingCount: 9, toolCalls: 22,
    tools: [{ name: 'read', count: 14 }, { name: 'bash', count: 6 }, { name: 'edit', count: 2 }],
    input: 8_000, output: 2_200, cacheRead: 5_200, cacheWrite: 320, costUSD: 0.28,
  },
  {
    date: '2026-09-24', provider: 'openai', model: 'gpt-5', src: 'subagent',
    calls: 8, durationMs: 30_600, thinkingChars: 12_400, thinkingCount: 8, toolCalls: 5,
    tools: [{ name: 'grep', count: 3 }, { name: 'read', count: 2 }],
    input: 4_000, output: 1_200, cacheRead: 2_800, cacheWrite: 180, costUSD: 0.14,
  },
]
const usageImpl = {
  async getUsageAnalysis(filter: UsageAnalysisFilter): Promise<UsageAnalysisResult> {
    await sleep(TIMING.ack)
    const model = 'claude-sonnet-4.5'
    const provider = 'anthropic'
    const calls = filter.withThinking ? MOCK_ANALYSIS_CALLS_THINKING : MOCK_ANALYSIS_CALLS_ALL
    const tokens = { i: MOCK_USAGE_INPUT_TOKENS, o: MOCK_USAGE_OUTPUT_TOKENS, cr: MOCK_USAGE_CACHE_READ_TOKENS, cw: MOCK_USAGE_CACHE_WRITE_TOKENS, r: 1200 }
    return {
      generatedAt: Date.now(),
      ingestedAt: Date.now(),
      ingest: { files: MOCK_USAGE_SESSION_COUNT, failedFiles: 0, skippedLines: 0, errors: 0 },
      groups: [{
        date: '2026-09-24', provider, model, project: 'mock-project', src: 'main' as const,
        calls, messages: calls, input: tokens.i, output: tokens.o, cacheRead: tokens.cr, cacheWrite: tokens.cw, costUSD: MOCK_USAGE_COST_USD,
      }],
      perSource: {
        main: { calls, tokens, costUSD: MOCK_USAGE_COST_USD },
        subagent: { calls: 0, tokens: { i: 0, o: 0, cr: 0, cw: 0, r: 0 }, costUSD: 0 },
        workflow: { calls: 0, tokens: { i: 0, o: 0, cr: 0, cw: 0, r: 0 }, costUSD: 0 },
        zcode: { calls: 0, tokens: { i: 0, o: 0, cr: 0, cw: 0, r: 0 }, costUSD: 0 },
      },
      perModel: {
        [`${provider}/${model}`]: {
          calls,
          tokens,
          costUSD: MOCK_USAGE_COST_USD,
          thinking: { count: 12, chars: { p50: 1200, p95: 3200, min: 200, max: 4800, avg: 1500 } },
          duration: { p50: 2400, p95: 8200, min: 800, max: 12000, avg: 3100 },
          tools: {
            read: { count: 18, completed: 18, errors: 0, dur: { p50: 320, p95: 800, max: 1200 } },
            bash: { count: 6, completed: 5, errors: 1, dur: { p50: 4200, p95: 9000, max: 12000 } },
          },
        },
      },
      totals: { calls, messages: calls, input: tokens.i, output: tokens.o, cacheRead: tokens.cr, cacheWrite: tokens.cw, costUSD: MOCK_USAGE_COST_USD },
      perProvider: {
        [provider]: { calls, messages: calls, input: tokens.i, output: tokens.o, cacheRead: tokens.cr, cacheWrite: tokens.cw, costUSD: MOCK_USAGE_COST_USD },
      },
      perDay: [{
        date: '2026-09-24',
        total: { calls, messages: calls, input: tokens.i, output: tokens.o, cacheRead: tokens.cr, cacheWrite: tokens.cw, costUSD: MOCK_USAGE_COST_USD },
        providers: { [provider]: { calls, messages: calls, input: tokens.i, output: tokens.o, cacheRead: tokens.cr, cacheWrite: tokens.cw, costUSD: MOCK_USAGE_COST_USD } },
      }],
      statsRows: filter.withThinking
        ? MOCK_STATS_ROWS.map((r) => ({ ...r, calls: Math.min(r.calls, MOCK_ANALYSIS_CALLS_THINKING), thinkingCount: Math.min(r.thinkingCount, MOCK_ANALYSIS_CALLS_THINKING) }))
        : MOCK_STATS_ROWS.map((r) => ({ ...r })),
    }
  },
  async clearUsageLedger(): Promise<{ clearedAt: number }> {
    await sleep(TIMING.ack)
    return { clearedAt: Date.now() }
  },
}

// [G4] 参数全等断言：mock usage 任一方法少参/多参/错型在此行编译失败
export type UsageDomainParamsExact = AssertExact<DomainParamsExact<UsageDomain, typeof usageImpl>>
export const usage: UsageDomain = usageImpl

const workspaceImpl = {
  async listRecent(): Promise<import('@taiji/shared').RecentWorkspaceRecord[]> {
    return listRecentRecords()
  },
  // 子代理不再依赖 this.listRecent（this 绑定陷阱，见 listRecentRecords 注释），直接调模块级函数
  async record(_cwd: string): Promise<import('@taiji/shared').RecentWorkspaceRecord[]> {
    // Mock 子代理：模拟写入后返回最新列表（与 listRecent 一致，简化实现）
    return listRecentRecords()
  },
  // detect：mock 恒返 not-repo（三态检测，真实进程层驱动）
  async detect(_cwd: string): Promise<import('@taiji/shared').ServerMessageMap['workspace.detected']> {
    return { mode: 'not-repo', wsRoot: '', barePath: '', repoRoot: '', defaultBranch: '' }
  },
  // setPinned：mock 无持久化，恒返回当前列表 + applied=true（E2E 只验 UI 链路）
  async setPinned(
    _cwd: string,
    _pinned: boolean,
  ): Promise<{ records: import('@taiji/shared').RecentWorkspaceRecord[]; degraded?: boolean }> {
    return { records: listRecentRecords() }
  },
  // defaultSessionDir：mock 返回固定演示路径（真实路径由 runtime 动态推导）
  async defaultSessionDir(): Promise<string> {
    return '/tmp/taiji-mock/defaultSession'
  },
}

// [G4] 参数全等断言：mock workspace 任一方法少参/多参/错型在此行编译失败
export type WorkspaceDomainParamsExact = AssertExact<DomainParamsExact<WorkspaceDomain, typeof workspaceImpl>>
export const workspace: WorkspaceDomain = workspaceImpl

// project 域 mock（D14，2026-08-04；命令通道 connection-datasync-ssot §6.6/u6a 补齐）：
// mock 模式无 runtime 持久化，load/命令在内存态上运转（命令语义与 runtime ProjectStore
// 对齐：默认项兜底 + revision 计数 + 校验），签名与 真实进程层 api/domains/project.ts
// 同构（[G4] AssertExact 断言强制），避免门面三元崩溃。默认项兜底与归一化规则消费
// @taiji/shared/project 的共享 SSOT（makeDefaultProject / normalizeProjectState，与
// runtime ProjectStore 同源——规则演进两方同步，mock 防的正是静默分叉）。
import {
  DEFAULT_PROJECT_ID as PROJECT_DEFAULT_ID,
  makeDefaultProject,
  normalizeProjectState,
  type ProjectCommandReply,
  type ProjectLoadReply,
  type ProjectStoreState,
} from '@taiji/shared'

const mockProjects: ProjectStoreState['projects'] = [makeDefaultProject()]
let mockActiveProjectId = PROJECT_DEFAULT_ID
let mockRevision = 0
let mockProjectSeq = 0

/** mock 内存态归一化：共享纯函数算出不变量满足视图后写回内存（mock 仍自持内存数据）。 */
function mockNormalize(): ProjectStoreState {
  const normalized = normalizeProjectState({ projects: mockProjects, activeProjectId: mockActiveProjectId })
  mockProjects.splice(0, mockProjects.length, ...normalized.projects)
  mockActiveProjectId = normalized.activeProjectId
  return { projects: mockProjects.map((p) => ({ ...p })), activeProjectId: mockActiveProjectId }
}

function mockCommit(): ProjectCommandReply {
  mockRevision += 1
  return { state: mockNormalize(), revision: mockRevision }
}

function mockAssertRevision(revision: number): void {
  if (revision !== mockRevision) {
    throw Object.assign(new Error(`revision 失配：当前 ${mockRevision}，命令携带 ${revision}`), {
      code: 'project_revision_mismatch',
    })
  }
}

const projectImpl = {
  async load(): Promise<ProjectLoadReply> {
    return { ...mockNormalize(), revision: mockRevision }
  },
  async createProject(name: string, revision: number): Promise<ProjectCommandReply> {
    mockAssertRevision(revision)
    const trimmed = name.trim()
    if (!trimmed) throw Object.assign(new Error('project name 不能为空'), { code: 'project_invalid_name' })
    mockProjectSeq += 1
    const id = `proj-${Date.now()}-${mockProjectSeq}`
    mockProjects.push({ id, name: trimmed, lastUsedAt: Date.now() })
    mockActiveProjectId = id
    return mockCommit()
  },
  async renameProject(projectId: string, name: string, revision: number): Promise<ProjectCommandReply> {
    mockAssertRevision(revision)
    const trimmed = name.trim()
    if (!trimmed) throw Object.assign(new Error('project name 不能为空'), { code: 'project_invalid_name' })
    const target = mockProjects.find((p) => p.id === projectId)
    if (!target) throw Object.assign(new Error(`project 不存在：${projectId}`), { code: 'project_not_found' })
    if (!target.name) throw Object.assign(new Error('默认项目不可改名'), { code: 'project_default_protected' })
    target.name = trimmed
    return mockCommit()
  },
  async removeProject(projectId: string, revision: number): Promise<ProjectCommandReply> {
    mockAssertRevision(revision)
    if (projectId === PROJECT_DEFAULT_ID) {
      throw Object.assign(new Error('默认项目不可删除'), { code: 'project_default_protected' })
    }
    const idx = mockProjects.findIndex((p) => p.id === projectId)
    if (idx === -1) throw Object.assign(new Error(`project 不存在：${projectId}`), { code: 'project_not_found' })
    mockProjects.splice(idx, 1)
    if (mockActiveProjectId === projectId) mockActiveProjectId = PROJECT_DEFAULT_ID
    return mockCommit()
  },
  async setActiveProject(projectId: string, revision: number): Promise<ProjectCommandReply> {
    mockAssertRevision(revision)
    const target = mockProjects.find((p) => p.id === projectId)
    if (!target) throw Object.assign(new Error(`project 不存在：${projectId}`), { code: 'project_not_found' })
    mockActiveProjectId = projectId
    return mockCommit()
  },
}

// [G4] 参数全等断言：mock project 任一方法少参/多参/错型在此行编译失败
export type ProjectDomainParamsExact = AssertExact<DomainParamsExact<ProjectDomain, typeof projectImpl>>
export const project: ProjectDomain = projectImpl

// preset 域 mock（pi-launch-presets wave1）：返回内置预设目录 + 默认全工具模式 id。
// 与 真实进程层 api/domains/preset.ts 签名同构（list/getDefault/setDefault + CRUD），避免门面三元崩溃。
// mock 无自定义预设持久化（CRUD 只改内存），但**内置目录必须非空**：模式可见性三态判定
// （u5 设计 D5）把「presets 空 + 无错误」当「未加载 → 不渲染」，空列表会让非默认模式会话的
// chip / 声明行永远落不到正常分支——[u7a] 补 DEFAULT_PRESETS 后 mock fixture 的
// launchPresetId='builtin:session-dispatch' 才可解析出模式名（原为纯占位空列表，2026-09-19 收尾）。
import type { PiLaunchPreset } from '@taiji/shared'
const mockPresets: PiLaunchPreset[] = DEFAULT_PRESETS.map((p) => ({ ...p }))
const presetImpl = {
  async list(): Promise<PiLaunchPreset[]> {
    return mockPresets.map((p) => ({ ...p }))
  },
  async getDefault(): Promise<string> {
    return 'builtin:full'
  },
  async setDefault(_presetId: string): Promise<void> {
    // no-op（mock 模式不持久化）
  },
  async create(p: PiLaunchPreset): Promise<PiLaunchPreset> {
    mockPresets.push({ ...p })
    return { ...p }
  },
  async update(p: PiLaunchPreset): Promise<PiLaunchPreset> {
    const idx = mockPresets.findIndex((x) => x.id === p.id)
    if (idx >= 0) mockPresets[idx] = { ...p }
    return { ...p }
  },
  async remove(presetId: string): Promise<void> {
    const idx = mockPresets.findIndex((x) => x.id === presetId)
    if (idx >= 0) mockPresets.splice(idx, 1)
  },
}

// [G4] 参数全等断言：mock preset 任一方法少参/多参/错型在此行编译失败
export type PresetDomainParamsExact = AssertExact<DomainParamsExact<PresetDomain, typeof presetImpl>>
export const preset: PresetDomain = presetImpl

// ── btw 域 mock（btw-question D6，M2-a）─────────────────────────────────────
// in-memory 线注册表（mainSid → 有序线 session id 列表）：create 建线 / list 枚举 / remove
// 关线，与 real 域同接口（门面三元要求两侧同构）。W4a 键统一：线 id = pi 真实会话 id形态
// （`btw:<piSessionId>` 两段式虚拟 id 已退役）——mock 不校验值域、不依赖工厂，字面形态
// 仅驱动 UI 状态机（注册表按 mainSid 分区，多主会话互不串）。
// taste:allow-no-data-owner W24-EX-D（VITE_MOCK 测试基建，登记草稿）：mock btw 线注册表
const mockBtwThreads = new Map<string, string[]>()
let mockBtwSeq = 0

// W4b 收编（设计 §5-W4b 四步之③）：原 mock 侧 session.surfaces 广播（pushSurfaces，W4a
// 判别器通道 mock 接线）随该消息按协议收缩删除——renderer 抑制类判别改读 session.list
// {surface:'btw'} 拉取缓存，create/remove 后不再重播派生视图帧。

const btwImpl = {
  /**
   * 建线：线 session id 递增 + 登记进 mainSid 名下。mock 无 pi fork 面，forkState 恒 'full'（分支①）
   * ——truncated/none 两支的真实三分叉归 runtime BtwService（M1-b），显式登记非静默丢弃。
   */
  async create(mainSid: string): Promise<ServerMessageMap['btw.create']> {
    await sleep(TIMING.ack)
    mockBtwSeq += 1
    // W4a 键统一：线 session id = pi 真实 id 形态（mock 无 pi，用可读确定串；chatStore
    // 分区键 / drawer 选中态 / data-session-id 选择器全按同一形态驱动）。
    const sessionId = `mock-btw-${mockBtwSeq}`
    const threads = mockBtwThreads.get(mainSid) ?? []
    threads.push(sessionId)
    mockBtwThreads.set(mainSid, threads)
    return { sessionId, mainSid, forkState: 'full' }
  },

  // 线枚举（btw.list）已随 W4b 退役：线列表改走 session.list {surface:'btw', mainSessionId}
  // （btw 进通用列表，设计 §5-W4b）——mock 与 real 域同批删除本成员，双门面保持同构。

  /** 关线：命中即移除；未命中 no-op resolve（mock 不模拟失败——v1 永远成功口径；
   *  真实 runtime 对未知线 id 的语义由 M2-b handler 裁决，此处不预设）。 */
  async remove(sessionId: string): Promise<void> {
    await sleep(TIMING.ack)
    for (const threads of mockBtwThreads.values()) {
      const idx = threads.indexOf(sessionId)
      if (idx !== -1) {
        threads.splice(idx, 1)
        return
      }
    }
  },
}

// [G4] 参数全等断言：mock btw 任一方法少参/多参/错型在此行编译失败
export type BtwDomainParamsExact = AssertExact<DomainParamsExact<BtwDomain, typeof btwImpl>>
export const btw: BtwDomain = btwImpl

// ── tts 域 mock（ai-voice-tts 设计 §7.5，M0）────────────────────────────────
// 与 real 域同接口（门面三元要求两侧同构）。行为（设计 §7.5）：speak 恒以
// tts_not_configured 失败（mock 无 runtime 合成链，错误路径驱动按钮/toast 状态机）；
// getCapabilities 回 mock 内嵌静态演示数据（tts-data.ts 三家最小 TtsFormModel）；
// getConfig/configure 持内存态（u4 保存/读取往返单测依赖 configure → getConfig 回读一致）。
// taste:allow-no-data-owner W24-EX-D（VITE_MOCK 测试基建，登记草稿）：mock tts 配置态
import { MOCK_TTS_FORMS, mockDefaultTtsConfig } from './tts-data'
import type { SanitizedTtsConfig, TtsProviderId, TtsConfig } from '@taiji/shared'
type MockTtsState = SanitizedTtsConfig
const mockTtsState: MockTtsState = mockDefaultTtsConfig()

const ttsImpl = {
  /** 读脱敏配置派生视图：mock 内存态快照（深拷贝——调用方突变不污染 mock 态，fixture 惯例）。 */
  async getConfig(): Promise<ServerMessageMap['tts.getConfig:result']> {
    await sleep(TIMING.ack)
    return { config: JSON.parse(JSON.stringify(mockTtsState)) as SanitizedTtsConfig }
  },

  /**
   * 保存配置：更新内存态（providerId 条目 + activeProvider）后回脱敏派生视图。mock 不做
   * runtime 写路校验（真实校验在 TtsService，ok 恒 true 与 quota mock「不模拟失败」口径一致）；
   * apiKeys 语义照协议（字符串非空 = 写入、null/空串 = 清除、'from-provider' = 模拟联动带入成功）。
   */
  async configure(payload: realTtsDomain.TtsConfigurePayload): Promise<ServerMessageMap['tts.configure:result']> {
    await sleep(TIMING.ack)
    const entry = mockTtsState.providers[payload.providerId]
    entry.config = JSON.parse(JSON.stringify(payload.config)) as TtsConfig
    mockTtsState.activeProvider = payload.providerId
    for (const [id, key] of Object.entries(payload.apiKeys ?? {})) {
      const provider = id as TtsProviderId
      const target = mockTtsState.providers[provider]
      if (key === null || key === '') target.hasApiKey = false
      else target.hasApiKey = true // 字符串写入 / 'from-provider'（mock 无凭据链，联动恒成功）
    }
    return { ok: true, config: JSON.parse(JSON.stringify(mockTtsState)) as SanitizedTtsConfig }
  },

  /** 拉三家表单派生视图：mock 内嵌静态演示数据（mock 本职 = 模拟 runtime，设计 §7.5）。 */
  async getCapabilities(): Promise<ServerMessageMap['tts.getCapabilities:result']> {
    await sleep(TIMING.ack)
    return {
      forms: JSON.parse(JSON.stringify(MOCK_TTS_FORMS)) as ServerMessageMap['tts.getCapabilities:result']['forms'],
    }
  },

  /**
   * mock 恒以 tts_not_configured 失败（与 真实进程层「未配置」错误路径同形，供按钮/toast
   * 状态机与错误码→i18n 映射在 mock 层开发；真实合成链验收归 runtime 层）。
   */
  async speak(_payload: { sessionId?: string; text: string }): Promise<ServerMessageMap['tts.speak:result']> {
    await sleep(TIMING.ack)
    throw Object.assign(new Error('Speech service is not configured (mock)'), { code: 'tts_not_configured' })
  },
}

// [G4] 参数全等断言：mock tts 任一方法少参/多参/错型在此行编译失败
export type TtsDomainParamsExact = AssertExact<DomainParamsExact<TtsDomain, typeof ttsImpl>>
export const tts: TtsDomain = ttsImpl

// ── subagent 域 mock（subagent-model-switch §7.1 入口层，U1）────────────────
// 与 real 域同接口（门面三元要求两侧同构）。行为：setModel 恒回已记账型应答
// （mock 无宿主编排/活进程链——「已记录，下次执行生效」是 mock 语境下唯一诚实的
// 形态；已生效型需引擎回读，mock 不虚构生效值）。
const subagentImpl = {
  async setModel(params: Parameters<typeof realSubagentDomain.setModel>[0]): Promise<ServerMessageMap['subagent.modelSet']> {
    await sleep(TIMING.ack)
    void params
    return { kind: 'recorded', note: '已记录，下次执行生效（mock）' }
  },
}

// [G4] 参数全等断言：mock subagent 任一方法少参/多参/错型在此行编译失败
export type SubagentDomainParamsExact = AssertExact<DomainParamsExact<SubagentDomain, typeof subagentImpl>>
export const subagent: SubagentDomain = subagentImpl
