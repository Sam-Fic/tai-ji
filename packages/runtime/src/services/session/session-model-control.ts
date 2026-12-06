/**
 * SessionModelControl — 模型/思考等级控制域（S6 迁出，原 Facade 两方法逐字随迁）：
 * switchModel（set RPC + get_state 回执普查 + 三实例 markDirty 失效 + modelId 直写 +
 * trace 补充拉取）与 setThinkingLevel（set RPC + 钳制生效值读回 + thinkingLevel 直写）。
 *
 * 全部依赖经既有公有面窄注入（deps）：session 定位经 lifecycle 只读查询（Registry
 * 元素视图可变语义——session.modelId/thinkingLevel 直写是登记的永久双写形态）、
 * 标量失效经 projection 实例组、trace 补充拉取经 traceSync。销毁无编排需求（switchInFlight
 * 为自清理 in-flight join 表，finally 删自身条目）。Facade 保留两方法一行委托（ISessionService 契约不变）。
 */
import type { ProviderId } from '@taiji/shared'
import { AGGREGATION_PROVIDER_ID, PI_CREDENTIAL_MISSING_PREFIX } from '@taiji/shared'
import type { IPiEngine } from '../ports/pi-engine.js'
import type { IManagedSessionView } from './types.js'
import type { SessionReplicatedStates } from './session-state-projection.js'
import {
  toErrorMessage,
  errorWithCode,
  SESSION_ACTIVATE_FAILED,
  SESSION_NOT_FOUND,
  MODEL_NOT_CONFIGURED,
  RESTORE_FAILED,
  BUILTIN_EXTENSIONS_MISSING,
  MODEL_NOT_FOUND,
  PROVIDER_CREDENTIAL_MISSING,
  ENGINE_MODEL_MISSING,
  AGGREGATION_ROUTE_NOT_IN_SESSION,
  AGGREGATION_EXTENSION_DISABLED,
  PROVIDER_INSTANCE_NOT_IN_SESSION,
  PI_MODEL_NOT_FOUND_PREFIX,
} from '../../utils/errors.js'
import { logger } from '../../infra/logger.js'

/**
 * 激活阶段可原样透传的既有码（U2，设计 §3.4 优先级规则）：这些码的语义与恢复指引已被上层
 * 消费（未配模型 → 去设置选默认模型；产物断链 → 重装应用），重包成 `SESSION_ACTIVATE_FAILED`
 * 会把可操作错误降级成笼统的「会话无法恢复」。
 */
const ACTIVATION_PASSTHROUGH_CODES: ReadonlySet<string | number> = new Set([
  SESSION_NOT_FOUND,
  MODEL_NOT_CONFIGURED,
  RESTORE_FAILED,
  BUILTIN_EXTENSIONS_MISSING,
])

/**
 * 激活阶段错误分型（U2）：既有码原样透传，其余（含无码错误）包 `SESSION_ACTIVATE_FAILED`
 * 并保留原始 message（排障可读性）。
 */
export function classifyActivationError(e: unknown, sessionId: string): Error & { code: string | number } {
  const code = (e as { code?: string | number } | null | undefined)?.code
  if (code !== undefined && ACTIVATION_PASSTHROUGH_CODES.has(code)) {
    return e as Error & { code: string | number }
  }
  return errorWithCode(
    `session activation failed for ${sessionId}: ${toErrorMessage(e)}`,
    SESSION_ACTIVATE_FAILED,
  )
}

/** pi `set_model` 的「模型未找到」文本判定（前缀匹配；pi 实装文本见 `PI_MODEL_NOT_FOUND_PREFIX`）。 */
export function isPiModelNotFoundError(e: unknown): boolean {
  return toErrorMessage(e).startsWith(PI_MODEL_NOT_FOUND_PREFIX)
}

/**
 * pi 凭据缺失判定词表（PI_CREDENTIAL_MISSING_PREFIX）与出站呈现映射
 * （formatCredentialMissingPresentation）已上移 @taiji/shared provider.ts（C-comm-01
 * 分层修复：凭据文案与 provider 语义同域，infra 出站消费方 event-adapter 改从 shared
 * 直取，infra 不得反向 value import services 层）。此处 re-export 保持既有 services
 * 调用方（含本域单测）不破；isPiCredentialMissingError 依赖 runtime utils 的
 * toErrorMessage，原地保留。
 */
export { formatCredentialMissingPresentation } from '@taiji/shared'

/** pi 凭据缺失错误文本判定（前缀匹配；切换链分型与出站呈现映射共用同一谓词）。 */
export function isPiCredentialMissingError(e: unknown): boolean {
  return toErrorMessage(e).startsWith(PI_CREDENTIAL_MISSING_PREFIX)
}

/**
 * 快照刷新结果（三态而非布尔）：
 * - `refreshed` —— 命令已送达且 pi 侧 handler 已返回。注意这不等于「刷新已生效」：handler
 *   内部失败被扩展 try/catch 收容仅落日志、不改回执，pi 照发回执——所以 `refreshed` 后的
 *   `set_model` 重试本身就是事后校验（model-snapshot-refresh.ts 同款口径）；
 * - `channel-missing` —— 刷新命令未注册（扩展未启用）——「通道没装」与「刷了没修好」
 *   是两个不同的用户处境，日志与降级决策必须能区分，所以不压成 boolean；
 * - `failed` —— 会话拉活失败或传输级错误。
 */
export type RefreshModelSnapshotOutcome =
  | { kind: 'refreshed' }
  | { kind: 'channel-missing' }
  | { kind: 'failed'; message: string }

/**
 * SessionModelControl 装配依赖（窄注入，S5/D2 风格：原 Facade 字段/子模块直读的逐字等价面）。
 */
export interface SessionModelControlDeps {
  /** sessions Map 只读查询（lifecycle 所有者）：session 定位 + modelId/thinkingLevel 直写。 */
  getSession(sessionId: string): IManagedSessionView | undefined
  /** 标量实例组访问器（projection）：modelId/usage/thinkingLevel 三实例的 markDirty 失效。 */
  getReplicatedStates(sessionId: string): SessionReplicatedStates | undefined
  /** trace 增量路径补充拉取（traceSync）：set_model/set_thinking_level 的 RPC 成功后补充拉取。 */
  syncTraceEntries(sessionId: string, trigger: string): void
  /**
   * 会话激活（U2/D5）：停止态/回收态 → 拉起或 join 引擎，返回**存活** client。
   * 既有错误码原样抛出（SESSION_NOT_FOUND / MODEL_NOT_CONFIGURED / RESTORE_FAILED /
   * BUILTIN_EXTENSIONS_MISSING），由本类按 ACTIVATION_PASSTHROUGH_CODES 透传。
   */
  ensureActive(sessionId: string): Promise<IPiEngine>
  /**
   * 按需重载 pi 的模型快照（扩展内部命令通道，见 `REFRESH_MODELS_COMMAND`）。
   * `refreshed` = 命令 handler 已返回（内部失败被收容仅落日志、不改回执），重试
   * `set_model` 即事后校验（无网络，零墙钟）。
   * 组合根注入为 `MessageDispatcher.sendSystemCommand` 的薄包装。
   */
  refreshModelSnapshot(sessionId: string): Promise<RefreshModelSnapshotOutcome>
  /**
   * 模型是否在当前 taiji 注册表（`configService.listProviders()` 派生：catalog 合并集 +
   * models.json override）。用于 `Model not found` 三型分型：不在注册表 = 模型真已不存在。
   * 未就绪（configService 尚未注入）时 fail-open 返 true（宁落双因文案，不误报「已不存在」）。
   */
  isModelRegistered(provider: string, modelId: string): boolean
  /**
   * provider 是否有可用凭据（apiKey 落盘 / OAuth / ambient / env_var 引用）。同一 fail-open
   * 语义：无法证明缺凭据时不误报 `PROVIDER_CREDENTIAL_MISSING`。聚合 provider 由 guards
   * 侧豁免（虚拟 provider 无凭据是设计内形态，AS2/AS9）。
   */
  hasProviderCredential(provider: string): boolean
  /**
   * provider 是否为 provider 实例（`configService.listProviders()` 的 kind='instance' 行）。
   * 实例分型的判据：未注入实现时 fail-open 返 false（宁落双因文案，不误报「实例未注册」）。
   */
  isProviderInstance(provider: string): boolean
  /**
   * 模型路由扩展是否装载（U3/D9 ② 禁用态分型）：runtime 侧解析结果与 pi 进程装载态一致
   * （装载过滤本就发生在 runtime spawn 编排——extension-filter 对 loadable=false 的 feature
   * 层扩展不进 pi 进程）。生产 = ExtensionService 禁用态查询；未注入实现时按 fail-open
   * 返 true（宁落「新建会话」指引，不误报「扩展已禁用」）。
   */
  isRouteExtensionLoadable(): boolean
}

export class SessionModelControl {
  /**
   * per-session 模型切换串行化（join 语义，与 RespawnOrchestrator.restoringSessions 同款）：
   * 刷新是**全进程级**副作用（重建整个 provider 集合），两次并发切换会交错——A 的刷新可能
   * 恰救下 B 的 set_model，或者两边的重试各自拿到对方的快照时点，产生难归因的偶发错切。
   * 同一 session 上后到的切换排队等待前一次完成，不报错不双跑；前一次失败则 join 方得到
   * 同一错误。
   *
   * 注：本项目 ADR-0049 的「禁实例级 per-session 状态」限定 renderer composable 层（防组件
   * 多实例各自持一份脏状态）；runtime service 层的 per-session Map 是既有范式（ProcessManager
   * 的 processes / RespawnOrchestrator 的 restoringSessions）。
   */
  private readonly switchInFlight = new Map<string, Promise<string>>()

  constructor(private readonly deps: SessionModelControlDeps) {}

  /**
   * 激活 + 检查（U2）：`ensureActive` 前置（停止态/回收态 / client 已死两态都能拉活），
   * 做错误分型；返回的 client 必须**未退出**（`exited` 过滤是
   * 「不把死 client 交给 set RPC」的检查侧）。
   * [ADR-0122 退役登记] 激活等待上界（raceActivateTimeout，原 15s 墙钟）已删——激活慢时
   * 调用方 RPC 悬挂等待真实完成（ensureActive 内部 join 语义不变）。
   */
  private async activate(sessionId: string): Promise<IPiEngine> {
    let client: IPiEngine
    try {
      client = await this.deps.ensureActive(sessionId)
    } catch (e) {
      const wrapped = classifyActivationError(e, sessionId)
      if (wrapped !== e) {
        console.error(`[session-service] ensureActive failed: sessionId=${sessionId}, ${toErrorMessage(e)}`)
      }
      throw wrapped
    }
    if (client.exited) {
      // 激活返回已死 client（reaper 竞态 / 进程刚退）= 内部不变量破坏，不把死 client 交给 set RPC。
      const err = errorWithCode(
        `activation returned an exited pi client (sessionId=${sessionId})`,
        SESSION_ACTIVATE_FAILED,
      )
      console.error(`[session-service] ${err.message}`)
      throw err
    }
    return client
  }

  /**
   * `Model not found` 分型 + 凭据缺失映射（U2 §3.4 三型 + U3/D1 ③/D4/D9 路由分支）：
   * pi 的错误文本只说明「引擎侧拒绝」，成因由 taiji 侧两判分开。
   *
   * 分型序（按 pi setModel 实际发生顺序）：
   * ① 凭据缺失（`No API key` 前缀，checkAuth 在快照查找之前）→ `PROVIDER_CREDENTIAL_MISSING`
   *    （message 含端点标识 + pi 原文；renderer 按既有码映射恢复指引文案）；
   * ② `Model not found` 前缀三分型：
   *    - 不在 taiji 注册表 → `MODEL_NOT_FOUND`（真已不存在）；
   *    - 路由条目（聚合 provider）且扩展禁用 → `AGGREGATION_EXTENSION_DISABLED`
   *      （指引「在扩展管理中启用」——不落「新建会话」，新会话同样不装载扩展会循环）；
   *    - 路由条目且扩展已装载 → `AGGREGATION_ROUTE_NOT_IN_SESSION`（运行中新建窗口：
   *      taiji 注册表是磁盘派生即时可见、pi 进程在会话加载时注册，D1 ③ 时点差）；
   *    - 物理模型无凭据 → `PROVIDER_CREDENTIAL_MISSING`；
   *    - provider 实例（运行中新增实例窗口：实例在会话加载时注册，本会话没有）→
   *      `PROVIDER_INSTANCE_NOT_IN_SESSION`（指引「新建会话」）；
   *    - 其余 → `ENGINE_MODEL_MISSING`（双因文案）。
   * 非命中文本的错误原样返回（不吞、不重包）。
   */
  private classifySetModelError(e: unknown, provider: string, modelId: string): unknown {
    if (isPiCredentialMissingError(e)) {
      return errorWithCode(
        `provider has no credential: ${provider}/${modelId} (pi said: ${toErrorMessage(e)})`,
        PROVIDER_CREDENTIAL_MISSING,
      )
    }
    if (!isPiModelNotFoundError(e)) return e
    const target = `${provider}/${modelId}`
    if (!this.deps.isModelRegistered(provider, modelId)) {
      return errorWithCode(
        `model not in taiji registry: ${target} (pi said: ${toErrorMessage(e)})`,
        MODEL_NOT_FOUND,
      )
    }
    // 路由条目分支（D1 ③/D4/D9 ②）：taiji 注册表命中（注入层磁盘派生）但 pi 进程未注册。
    if (provider === AGGREGATION_PROVIDER_ID) {
      if (!this.deps.isRouteExtensionLoadable()) {
        return errorWithCode(
          `model route extension disabled: ${target} (pi said: ${toErrorMessage(e)})`,
          AGGREGATION_EXTENSION_DISABLED,
        )
      }
      return errorWithCode(
        `model route not registered in this session yet: ${target} (pi said: ${toErrorMessage(e)})`,
        AGGREGATION_ROUTE_NOT_IN_SESSION,
      )
    }
    if (!this.deps.hasProviderCredential(provider)) {
      return errorWithCode(
        `provider has no credential: ${provider} (pi said: ${toErrorMessage(e)})`,
        PROVIDER_CREDENTIAL_MISSING,
      )
    }
    if (this.deps.isProviderInstance(provider)) {
      return errorWithCode(
        `provider instance not registered in this session yet: ${target} (pi said: ${toErrorMessage(e)}; `
        + 'instances register when a session loads — start a new session to use it)',
        PROVIDER_INSTANCE_NOT_IN_SESSION,
      )
    }
    return errorWithCode(
      `engine has not recognized the model yet: ${target} (pi said: ${toErrorMessage(e)}; `
      + 'snapshot not yet refreshed, or provider config rejected by the engine)',
      ENGINE_MODEL_MISSING,
    )
  }

  /**
   * `set_model` 一次尝试（含快照自愈）。成功即返回；失败抛最后（最可归因）那次的错误。
   *
   * 为什么需要自愈：pi 的可用模型集合冻结在 spawn 时刻——`set_model` 从
   * `session.modelRuntime.getAvailableSnapshot()` 里 find 目标模型，未命中即回
   * `Model not found`（pi 没有 refresh RPC、没有文件 watcher）。taiji 侧 `listProviders()`
   * 是磁盘派生、即时可见，所以会出现「选择器里有这个模型但引擎里没有」的断裂。表现为
   * 用户在会话运行期新增模型后切不过去，只能重开会话（重开 = 一次 session_start = 一次刷新）。
   *
   * 自愈形态：**先刷新一次快照，再重试一次**。刷新有确定性完成回执——runtime 侧
   * `refreshModelSnapshot` 走 `sendSystemCommand`（pi 内部命令），而 pi 的 `prompt` RPC 回执由
   * `preflightResult` 在扩展命令 handler **返回之后**才发出，故 `kind === 'refreshed'` = handler
   * 已返回（handler 内部失败被扩展 try/catch 收容仅落日志、不改回执——此刻回执不改写，重试
   * `set_model` 即事后校验）。零定时器、零轮询、零墙钟（ADR-0122 / ADR-0190）。
   *
   * 只重试一次：刷新已把磁盘最新配置读进 pi，第二次仍失败说明是配置本身的问题（或凭据注入
   * 失败），再刷再试是空转。不命中可自愈形态时不刷新——避免给「模型真的不存在」「缺凭据」
   * 「聚合路由未在本会话注册」这类有专用归因的错误盖上「快照过期」的错误帽子。
   */
  private async setModelWithSnapshotHeal(
    client: IPiEngine,
    sessionId: string,
    provider: ProviderId,
    modelId: string,
  ): Promise<void> {
    try {
      await client.setModel(provider, modelId)
      return
    } catch (firstError) {
      if (!this.isSnapshotStaleCandidate(firstError, provider, modelId)) throw firstError

      logger.info('[session-service] switchModel self-heal: engine snapshot stale, refreshing', {
        sessionId,
        model: `${provider}/${modelId}`,
        reason: toErrorMessage(firstError),
      })
      const outcome = await this.deps.refreshModelSnapshot(sessionId)
      if (outcome.kind !== 'refreshed') {
        // 刷新通道不可用：保留首次错误（它的分型更准确），日志把「为什么没自愈」说清。
        logger.warn('[session-service] switchModel self-heal skipped: refresh channel unavailable', {
          sessionId,
          kind: outcome.kind,
          detail: outcome.kind === 'failed' ? outcome.message : undefined,
        })
        throw firstError
      }

      try {
        await client.setModel(provider, modelId)
        logger.info('[session-service] switchModel self-heal succeeded after refresh', {
          sessionId,
          model: `${provider}/${modelId}`,
        })
      } catch (secondError) {
        // 抛第二次错误：刷新后仍失败，成因已与「快照过期」无关，分类器用它的文本更准
        // （tests/mocks 的 firstError 可能只是一句笼统文本）。
        logger.warn('[session-service] switchModel self-heal failed after refresh', {
          sessionId,
          model: `${provider}/${modelId}`,
          reason: toErrorMessage(secondError),
        })
        throw secondError
      }
    }
  }

  /**
   * 是否属于「快照过期」可自愈形态（用与 `classifySetModelError` 同一套事实判定，但不产出错误码）：
   * - pi 文本不是 `Model not found` → false（凭据缺失等其他错误，刷新救不了）；
   * - 聚合 provider 条目 → false（成因是路由扩展装载 / 会话内注册时点，已有专用文案）；
   * - provider 实例条目 → false（与聚合排除同构：实例注册仅 session_start 通道——
   *   instancesBridge.reconcile 只在会话加载执行，刷新结构性救不了，已有专用文案）；
   * - taiji 注册表里都没有该模型 → false（真的不存在，刷不出来）。
   *
   * 剩下的一类正是可自愈的：taiji 注册表有（磁盘派生可见）、pi 快照没有。
   */
  private isSnapshotStaleCandidate(e: unknown, provider: ProviderId, modelId: string): boolean {
    if (!isPiModelNotFoundError(e)) return false
    if (provider === AGGREGATION_PROVIDER_ID) return false
    // 实例注册仅 session_start 通道、刷新结构性救不了——不烧自愈预算，直接落专用文案。
    if (this.deps.isProviderInstance(provider)) return false
    return this.deps.isModelRegistered(provider, modelId)
  }

  /**
   * session 级状态单一 owner：切换模型的 RPC + 缓存更新 + 失效。
   *
   * W12（data-source-governance P1.5）：广播职责归快照挂钩——markDirty modelId / usage /
   * thinkingLevel 三实例后，各自防抖重新拉取，快照应用后经挂钩发布 session.state_changed
   * （payload 全字段来自实例快照，见 publishStateChangedFromSnapshot）。旧 broadcastSessionState
   * 的「get_state 直读 thinkingLevel + resolver 窗口重算 + session.modelId 直写派生视图」中间层
   * 已删（plan W12 步骤 3）；UI 更新延迟 = 防抖窗口 + 快照 RPC（W7 行为级验收预算 1s 内）。
   *
   * 为什么除 config.defaults 外还要发 session.state_changed（原 model-service 注释保留）：
   * config.defaults 是全局默认（不带 sessionId），前端无法据它定位「哪个 session 换了模型」。
   * session.state_changed 带 sessionId，前端据它同步 Composer 工具条（模型显示 / 思考强度；
   * 用量刷新走 context.update 帧，D1 协议收敛后 state_changed 不再携带 usage）。
   *
   * W10 owner 结构：inputTokens 唯一数据源 = usage 实例快照（fetch get_session_stats 写入，
   * 事件只 markDirty）。本方法的失效与 context 事件失效任意顺序到达，防抖到点后快照收敛
   * pi 权威值（pi 侧 setModel 后 getContextUsage 天然按新模型窗口），结构自愈。
   */
  async switchModel(sessionId: string, provider: ProviderId, modelId: string): Promise<string> {
    return this.runExclusiveSwitch(sessionId, () => this.switchModelUnserialized(sessionId, provider, modelId))
  }

  /**
   * 同 session 切换串行化（join 语义）：已有 in-flight 则排队等它落定再跑（不报错、不双跑）；
   * 前一次失败时排队方按自己的参数重新跑（不继承对方的错误——那是另一个模型的切换）。
   *
   * 为什么失败不 join 错误：两次切换可能目标是不同模型，A 因「该模型不存在」失败不影响 B。
   * 排队保的是「刷新副作用不交错」，不是「结果共享」。
   */
  private async runExclusiveSwitch(sessionId: string, run: () => Promise<string>): Promise<string> {
    // 循环重读而非单次快照：A 在飞时 B、C 同拍到达都捕获 previous=A；若只 await 一次，
    // A 落定后 B、C 的续体会并发续跑（≥3 深排队串行化静默失效）。逐轮重读 Map 直至无人
    // 排队：先恢复者（B）在同一次微任务同步段内 run()+set，后恢复者（C）重读即捕到 B——
    // 任意排队深度都严格串行。join 只保副作用不交错，不共享结果/错误（见上）。
    for (;;) {
      const previous = this.switchInFlight.get(sessionId)
      if (!previous) break
      await previous.catch(() => undefined)
    }

    const current = run()
    this.switchInFlight.set(sessionId, current)
    try {
      return await current
    } finally {
      // 只有仍是自己那笔记录才删除（重入场景不误删后来者）
      if (this.switchInFlight.get(sessionId) === current) this.switchInFlight.delete(sessionId)
    }
  }

  private async switchModelUnserialized(sessionId: string, provider: ProviderId, modelId: string): Promise<string> {
    const newModelId = `${provider}/${modelId}`
    // U2/D5：**激活前置**——停止态（不在 Map）/ 回收态 / 死 client 一律先拉活（join 同一
    // in-flight），再谈缓存写与广播。旧实现把 `getSession` 判空放在最前、且 `getClient`
    // 不过滤已死进程，两个状态都到不了激活分支：不在 Map → throw 'session not active'；
    // 无 client → 直接 `return sessionId` 假成功（前端按请求值回显，用户看到切了但引擎没动）。
    const client = await this.activate(sessionId)
    const session = this.deps.getSession(sessionId)
    if (!session) {
      // 激活成功但 Map 仍无条目 = 内部不变量破坏（激活路径负责注册），显式失败不静默。
      throw errorWithCode(
        `session not registered after activation (sessionId=${sessionId})`,
        SESSION_ACTIVATE_FAILED,
      )
    }
    try {
      await this.setModelWithSnapshotHeal(client, sessionId, provider, modelId)
    } catch (e) {
      console.error(`[session-service] switchModel RPC failed: sessionId=${sessionId}, model=${newModelId}`, e)
      throw this.classifySetModelError(e, provider, modelId)
    }
    // 回执普查（U6，D3④）：pi pattern 引擎可能把请求模型静默换成同族条目（事故 A 形态），
    // 请求值 ≠ 生效值——set 后 get_state 读回实际生效模型，双写缓存与返回值都用生效值
    //（与 setThinkingLevel 的 set→get_state→effective 同款模式，PS-03/PS-01）。
    // get_state 失败 fallback 请求值（旧行为），不反噬切模型主链路。
    const effectiveModelId = await this.readEffectiveModelId(sessionId, client, newModelId)
    // W7：switchModel RPC 成功响应 = modelId 实例的失效源（RPC 响应驱动，「事件只做失效」的
    // 补充合法形态，D7）。markDirty 防抖重新拉取 get_state，实例快照与 pi 权威值收敛（行为级
    // 验收：模型名 1s 内更新）。失败路径（上方 throw）不失效——pi 侧未生效，实例保持旧快照。
    this.deps.getReplicatedStates(sessionId)?.modelId.markDirty()
    // W10：switchModel 重算失效 = usage 失效源（contextWindow 随模型变化——markDirty 重新拉取
    // get_session_stats 后快照持有 pi 侧按新模型窗口算出的权威值）。失败路径不失效（同上）。
    this.deps.getReplicatedStates(sessionId)?.usage.markDirty()
    // W12：thinkingLevel 失效——pi 切模型时若新模型 thinkingLevel 与当前相同则不 emit 事件
    //（thinking_level_changed 覆盖不住），markDirty 重新拉取 get_state 刷新快照（旧实现靠
    // broadcastSessionState 内 get_state 直读，随该方法删除改经实例）。
    this.deps.getReplicatedStates(sessionId)?.thinkingLevel.markDirty()
    // PR #185 S2 裁决的永久双写形态：RPC 已成功（pi 侧生效），直写让 toSummary（session
    // 列表）与 state_changed fallback（防抖 300ms + 重新拉取窗口内快照未收敛）立即读到新值；
    // 实例快照收敛后主路径照常读快照（与直写同值，无冲突）。U6：直写 get_state 读回的
    // 生效值（pi pattern 换模时 ≠ 请求值），缓存不再携带未生效的请求模型。
    session.modelId = effectiveModelId
    // 持久层唯一写方 = pi（model_change entry 落 JSONL，缓存治理 U8a W1 写点退役）——
    // 会话列表经 scanSessionMeta 反向读 JSONL 在下次刷新可见，本方法只负责内存直写派生。
    // session-trace（A33）：lifecycle RPC 成功后主动补充拉取——model_change 的 append 无通用事件
    //（design D4：model_change / label 无事件，这些动作由 runtime 自身发起，RPC 成功后补充拉取覆盖）。
    // fire-and-forget：补充拉取失败不影响切模型主流程（syncTraceEntries 内部吞错）。
    this.deps.syncTraceEntries(sessionId, 'set_model')
    // U6 回执普查：返回 pi 实际生效模型（get_state 读回，'provider/id' 复合串）——
    // plugin agent.setModel 经此拿生效值回执；WS 侧 settings-message-handler 的
    // model.switch case 拆解该复合串回填 reply（对齐 C-pi-13 改状态 RPC 一律回生效值）。
    return effectiveModelId
  }

  /**
   * switchModel 的 get_state 回执普查读回（U6）：读回实际生效模型。字段缺失/非法/
   * get_state 抛错一律保持请求值 fallback（旧行为），不反噬切模型主链路。
   * thinkingLevel 不在此读回——其持久层由 pi 落 JSONL，内存快照经 thinkingLevel 实例
   * markDirty 重新拉取 get_state 收敛（U8a 前 sidecar 持久化是该读回的唯一消费者）。
   */
  private async readEffectiveModelId(
    sessionId: string,
    client: IPiEngine,
    fallbackModelId: string,
  ): Promise<string> {
    try {
      const state = await client.getState()
      return SessionModelControl.parseStateModelRef(state) ?? fallbackModelId
    } catch (e) {
      // 读回失败保持请求值（下游 markDirty 防抖重新拉取 get_state 仍会收敛到权威值）
      console.warn(`[session-service] switchModel get_state read-back failed for ${sessionId}, keeping requested model: ${toErrorMessage(e)}`)
      return fallbackModelId
    }
  }

  /** get_state.model 字段防卫解析：provider/id 均为非空 string 时返回 `${provider}/${id}` 复合串，否则 undefined（调用方 fallback 请求值）。 */
  private static parseStateModelRef(state: Record<string, unknown> | undefined): string | undefined {
    const model = state?.model
    const m = typeof model === 'object' && model !== null ? model as Record<string, unknown> : undefined
    if (!m || typeof m.id !== 'string' || m.id === '' || typeof m.provider !== 'string' || m.provider === '') {
      return undefined
    }
    return `${m.provider}/${m.id}`
  }

  /**
   * 设置思考档并返回 pi 生效值。
   *
   * P3（pi-assumption final gate）：pi 会钳制模型族不支持的档位（如 mimo 族 max →
   * high，clampThinkingLevel 就近回落），reply 与内存缓存若用请求值，会把 UI 的
   * pending 确认与 session 缓存污染成未生效档位。事件侧（PS-04 实证）：钳制致值变
   * （effective ≠ previous）必发 thinking_level_changed，isChanging=false 仅覆盖
   * 「值未变」场景；生效值以 set 后 get_state 快照为准（标量状态唯一权威读路径，
   * ADR-0062）。
   */
  async setThinkingLevel(sessionId: string, level: string): Promise<string> {
    // U2/D7：与 switchModel **同一激活语义**——停止态/回收态先在引擎侧真生效；不再有
    // 「无 client 时请求值兜底 + 内存直写」的第三种语义（它让 UI 显示一个引擎里并不存在的
    // 档位，且与相邻的模型控件行为不一致）。
    const client = await this.activate(sessionId)
    const session = this.deps.getSession(sessionId)
    if (!session) {
      throw errorWithCode(
        `session not registered after activation (sessionId=${sessionId})`,
        SESSION_ACTIVATE_FAILED,
      )
    }
    await client.setThinkingLevel(level)
    // session-trace（A33）：thinking_level_change 的 append 虽有事件但消费点在 pi 侧
    // extension 回调（taiji 不订阅）；与 set_model 同款，RPC 成功后主动补充拉取。
    // fire-and-forget：补充拉取失败不影响设档主流程（syncTraceEntries 内部吞错）。
    this.deps.syncTraceEntries(sessionId, 'set_thinking_level')
    const state = await client.getState()
    const effective = typeof state?.thinkingLevel === 'string' ? state.thinkingLevel : level
    // U6（P-S2 可观察点）：set→get_state→effective 链路日志——被钳场景（如 mimo 族
    // max → high）在 runtime 日志即可见「请求值 ≠ 生效值」，不再依赖前端体感反推。
    logger.debug('[session-service] setThinkingLevel effective', {
      sessionId,
      requested: level,
      effective,
      clamped: effective !== level,
    })
    // PR #185 S2 裁决的永久双写形态：effective 来自 pi get_state（权威值），直写让
    // toSummary 与 state_changed fallback 在实例防抖重新拉取窗口内即读准值（modelId 同理，
    // 见 switchModel）。值未变时 pi 不发事件、不写 entry（PS-04），此直写是唯一同步点；
    // 值变场景事件随后到达，直写保证防抖窗口内的即时性。
    session.thinkingLevel = effective
    // 持久层唯一写方 = pi（thinking_level_change entry 落 JSONL，缓存治理 U8a W2 写点退役），
    // 本方法只负责内存直写派生。
    return effective
  }
}
