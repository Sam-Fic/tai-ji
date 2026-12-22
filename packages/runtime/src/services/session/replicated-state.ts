/**
 * ReplicatedState<T> —— 通用快照复制原语（data-source-governance P1.1 / W6）。
 *
 * 解决问题：六类标量 session 状态（label / thinkingLevel / modelId / usage / queue 深度 /
 * commands）此前各自维护内存缓存、各写各的失效逻辑，形成多源影子状态（D7 原则 4 问题点）。
 * 本原语把「快照拉取 + 事件只做失效 + 退避重新拉取」收敛为一个配置驱动的通用机制：
 * 每类状态退化为一个配置实例——配置三元组（快照 RPC / 失效触发源 / 合并策略含字段
 * 空值语义）即数据登记表条目（docs/architecture/data-source-registry.md）。
 *
 * 核心不变量：
 * 1. **事件永不直接写数据**：失效事件只调 markDirty()（置 dirty + 立即发起重新拉取），
 *    数据只能经 fetchSnapshot → merge 写入。从结构上防退化为「事件直写」影子状态。
 * 2. **快照失败不清除 dirty**：失败保留上次快照（UI 继续显示旧值），不自动重试；
 *    恢复 = 下一次 markDirty / refetch 失效边沿。
 * 3. **失效风暴靠在途合并聚合**（无定时器）：markDirty 立即发起拉取；fetch 在途期间
 *    到达的失效（markDirty / refetch）置 {@link chainedRefetch} 挂起标记，本次 fetch
 *    结束后补充拉取一次——风暴窗口内任意次失效收敛为「在途 + 结束后一次」，行为级
 *    验收「切模型后 1s 内更新」由立即拉取 + 毫秒级 RPC 保证。
 * 4. **在途失效不丢**（epoch 检查）：fetch 在途期间到达的 markDirty 不会被本次成功
 *    快照吞掉——仅当成功快照与发起时同 epoch 才清 dirty / 撤销后续拉取。
 *
 * D1b 两条合并规则内建（docs/architecture/data-source-governance.md §3.3 D1b）：
 * - 规则 1（owner 快照合并）：权威源整字段覆盖**含显式空值**。内建 merge 实现
 *   {@link ownerSnapshotMerge}——显式 undefined 整字段覆盖旧值（未命名 session 的
 *   sessionName undefined 必须覆盖旧名，否则影子状态复活，D1b 反例回归）。
 * - 规则 2（wire 层空值归一）：JSON 序列化会丢弃值为 undefined 的 key，「显式空值」
 *   到 wire 层退化为「key 缺失」。fetchSnapshot 结果先按 fieldsNullSemantics 归一：
 *   - 'explicit-null' 登记（如 sessionName）：key 缺失 → 展开为显式 undefined → 合并覆盖；
 *   - 'required' 登记（如 thinkingLevel，无空值语义、永不 guard）：key 缺失 = 协议异常，
 *     按快照失败处理（退避重试 + 保留旧值），禁止当「字段不动」；
 *   - 未登记字段 key 缺失 = 不在本快照域内，保持当前值（merge 的 spread 语义）。
 *
 * 零外部 npm 依赖（避免 tsup noExternal 变更）。本 wave（W6）只交付原语本体，
 * 不接线任何实例（W7/W8 做，接线时实例配置即登记表条目）。
 *
 * 失败可见性（code-harden RT-4#3）：快照失败不再零日志——每次失败 warn 一条（实例
 * 诊断标签 + 第几次尝试 + RPC 异常 / wire 归一异常分型）；失败后停止重试（核心不变量 2），
 * 恢复路径 = 既有失效边沿（markDirty / refetch）：各实例的失效源与真值变化语义一一对应
 * （usage=turn_end/agent_end/compaction、modelId=switchModel RPC、thinkingLevel=
 * thinking_level_changed 事件 + setThinkingLevel RPC、commands=查询即失效），
 * 不另配低频 poll（对真值只在 runtime RPC 时变化的实例是纯浪费 RPC，且会推翻
 * 「耗尽后停止、等下一次失效」的既有不变量）。
 *
 * @module replicated-state
 */
import { toErrorMessage } from '../../utils/errors.js'

/**
 * 字段空值语义登记条目（D1b 规则 2 wire 归一依据）。
 *
 * 语义区分必须在登记表唯一化（曾双登记出相反语义）：
 * - 'explicit-null' 只用于「空 = 权威合法态」的字段（sessionName 未命名）；
 * - 'required' 只用于「值域不含空、永不 guard」的字段（thinkingLevel）；
 * - 磁盘扫描占位值检查（modelId ''/tokenCount 0，W15）不属本原语——占位符不是权威空值。
 */
export type FieldNullSemantic =
  /** key 缺失 = 显式空值（合法态，如 sessionName 未命名）→ 展开为显式 undefined，合并时整字段覆盖 */
  | 'explicit-null'
  /** 无空值语义（值域不含空、永不 guard，如 thinkingLevel）→ key 缺失 = 协议异常，按快照失败处理 */
  | 'required'

/**
 * 字段空值语义登记表：字段名 → 语义。
 * 空对象 = 快照无 wire 归一需求（如数组 / 标量形态状态）。
 */
export type FieldsNullSemantics = Readonly<Record<string, FieldNullSemantic>>

/** wire 快照协议异常（'required' 字段 key 缺失 / 声明了字段语义但快照非对象）。 */
export class WireSnapshotSchemaError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WireSnapshotSchemaError'
  }
}

/**
 * ReplicatedState 构造配置——配置三元组的代码形态（快照 RPC / 合并策略含字段空值语义；
 * 失效触发源由调用方在自己的事件订阅里调 markDirty() 完成，不进本配置）。
 */
export interface ReplicatedStateConfig<T> {
  /** 快照 RPC：权威源唯一读取入口（如 get_state / get_commands）。唯一数据写入来源。 */
  fetchSnapshot: () => Promise<T>
  /** 合并策略：D1b 规则 1 语义可直接用内建 {@link ownerSnapshotMerge}。 */
  merge: (snapshot: T, current: T) => T
  /** 字段空值语义登记（D1b 规则 2 wire 归一依据）。 */
  fieldsNullSemantics: FieldsNullSemantics
  /**
   * 快照应用成功后的同步回调（「派生一次」发布挂钩，message-domain 单快照改造接入）：
   * applySnapshot 写入合并后快照后同步执行，参数 = **本次应用的归一快照**（merge 前形态
   * ——消费方用它区分「本次 fetch 无值/部分字段缺失」与「merge 保持旧值」；要读合并后
   * 最新视图走 .get()）。发布逻辑（如组合派生视图广播）挂在此处即与「快照应用」同拍
   * 完成——快照应用是唯一发布触发点，调用方不再需要定时器垫拍或 diff 基线。失败路径
   * 不回调（快照未变）。
   */
  onApplied?: (snapshot: T) => void
  /**
   * 诊断标签（可选，code-harden RT-4#3）：失败 warn 日志的实例身份（如 'usage(s1)'）。
   * 缺省 'unnamed-replicated-state'——日志仍产生，但建议实例化时提供以定位 session。
   */
  diagnosticLabel?: string
}

/**
 * D1b 规则 1 内建合并：owner 快照整字段覆盖，含显式空值。
 *
 * spread 复制 snapshot 的自有属性（含显式 undefined——覆盖 current 同名字段实现
 * 「空值覆盖旧值」）；snapshot 上不存在的字段保持 current（不在本快照域内）。
 * wire 层的「key 缺失」必须先经 {@link normalizeWireSnapshot} 归一为显式 undefined，
 * 才能走到本函数的覆盖分支——两规则协同，缺一则空值覆盖失效。
 */
export function ownerSnapshotMerge<T extends object>(snapshot: T, current: T): T {
  return { ...current, ...snapshot }
}

/**
 * D1b 规则 2 内建 wire 归一：key 缺失按 fieldsNullSemantics 判定语义。
 *
 * JSON 序列化丢弃值为 undefined 的 key，故 wire 快照上「显式空值」表现为「key 缺失」。
 * 本函数把 wire 形态还原为内存语义：
 * - 'explicit-null' 字段 key 缺失 → 展开为自有属性 undefined（合并时整字段覆盖）；
 * - 'required' 字段 key 缺失 → 抛 {@link WireSnapshotSchemaError}（协议异常，
   *   由调用方按快照失败处理：退避重新拉取 + 保留旧值）；
 * - 未登记字段不动（key 缺失 = 不在快照域内，合并保持当前值）。
 *
 * 返回浅拷贝（需要展开时），不修改 fetchSnapshot 返回的原始对象。
 */
export function normalizeWireSnapshot<T>(raw: T, semantics: FieldsNullSemantics): T {
  const fields = Object.keys(semantics)
  if (fields.length === 0) return raw
  // 声明了字段语义却拿到非对象快照 = 配置与快照形态不匹配，按协议异常处理
  if (typeof raw !== 'object' || raw === null) {
    throw new WireSnapshotSchemaError(
      `wire snapshot is not an object while field null semantics are registered: ${fields.join(', ')}`,
    )
  }
  const record = raw as Record<string, unknown>
  // 浅拷贝（Object.assign 保住泛型 T），不修改 fetchSnapshot 返回的原始对象
  const normalized = Object.assign({}, raw)
  const normalizedRecord = normalized as Record<string, unknown>
  for (const field of fields) {
    const semantic = semantics[field]
    const keyMissing = !(field in record)
    if (semantic === 'explicit-null') {
      if (keyMissing) {
        // 展开显式空值：禁止把 wire 层 key 缺失当「字段不动」
        normalizedRecord[field] = undefined
      }
    } else if (keyMissing) {
      throw new WireSnapshotSchemaError(
        `required field "${field}" is missing on wire snapshot (no null semantics; key missing = protocol anomaly)`,
      )
    }
  }
  return normalized
}

/**
 * 通用快照复制原语。
 *
 * 生命周期：构造 → markDirty/refetch 驱动拉取 → dispose() 清理定时器（per-session
 * 实例随 session 销毁调用，防定时器泄漏）。
 * dispose 后 markDirty/refetch 为 no-op，在途 fetch 的迟到结果静默丢弃（失败不落
 * warn、不排退避），get() 仍可读最后快照（纯读无害）。
 */
export class ReplicatedState<T> {
  private readonly config: ReplicatedStateConfig<T>
  /** 上次成功应用的快照。undefined = 尚无成功快照（首次拉取完成前）。 */
  private snapshot: T | undefined = undefined
  /** 快照可能过期标志：markDirty 置位，仅「成功应用快照且在途无新失效」时清除（失败不清除）。 */
  private dirty = false
  /** 失效代数：每次 markDirty 自增。检查「fetch 在途期间的失效不被成功快照吞掉」。 */
  private invalidationEpoch = 0
  private inFlight = false
  /** 在途 fetch 期间又有拉取触发（markDirty/refetch）→ 挂起，fetch 结束后补充拉取一次。 */
  private chainedRefetch = false
  private disposed = false

  constructor(config: ReplicatedStateConfig<T>) {
    this.config = config
  }

  /**
   * 失效入口：失效事件（如 session_info_changed）到达时调用。
   *
   * 只置 dirty + 立即发起重新拉取，**永不直接写数据**（核心不变量 1）。
   * 在途期间重复 markDirty 不并发第二次拉取——置 chainedRefetch，本次 fetch 结束后
   * 补充拉取一次（核心不变量 3：失效风暴聚合靠在途合并，无防抖定时器）。
   */
  markDirty(): void {
    if (this.disposed) return
    this.dirty = true
    this.invalidationEpoch += 1
    void this.doFetch()
  }

  /**
   * 读当前快照值。dirty 时返回上次快照（失败路径 UI 显示旧值，核心不变量 2）。
   * 返回值禁止原地修改（浅引用，无防御性拷贝）。
   */
  get(): T | undefined {
    return this.snapshot
  }

  /** 快照是否可能过期（markDirty 置位、成功拉取清除、失败不清除）。 */
  isDirty(): boolean {
    return this.dirty
  }

  /**
   * 重连全量重新拉取：立即拉取（与 markDirty 同通道；在途时同样走 chainedRefetch 合并）。
   * 调用点：重连 / session 激活后的主动拉取。
   */
  refetch(): void {
    if (this.disposed) return
    void this.doFetch()
  }

  /** 停止拉取，实例退役。per-session 实例销毁时调用（无定时器需清）。 */
  dispose(): void {
    this.disposed = true
  }

  /** 拉取一次：wire 归一 → merge 应用；失败退避重试。在途时挂起补充拉取（chainedRefetch）。 */
  private async doFetch(): Promise<void> {
    if (this.inFlight) {
      this.chainedRefetch = true
      return
    }
    this.inFlight = true
    const epochAtStart = this.invalidationEpoch
    try {
      const raw = await this.config.fetchSnapshot()
      // dispose 后在途 fetch 的迟到成功：与迟到失败同口径静默丢弃（不应用快照、不发布）。
      if (this.disposed) return
      const normalized = normalizeWireSnapshot(raw, this.config.fieldsNullSemantics)
      this.applySnapshot(normalized, epochAtStart)
    } catch (e: unknown) {
      // dispose 后在途 fetch 的迟到失败：静默结束（不落失败 warn、不排退避）——dispose
      // 语义「实例不再拉取」覆盖在途残余，迟到 warn 在测试环境下会落进 vitest worker
      // 关闭窗口引发 EnvironmentTeardownError（unhandled rejection → 覆盖率门禁 flake）。
      if (this.disposed) return
      // 快照失败（含 wire 协议异常）：保留 dirty + 保留上次快照，不自动重试。
      // 失败显式上报（warn），恢复 = 下一失效边沿（markDirty）/ refetch。
      const kind = e instanceof WireSnapshotSchemaError ? 'wire-schema' : 'rpc'
      console.warn(
        `[replicated-state] ${this.diagnosticLabel} snapshot fetch failed (kind=${kind}): ${toErrorMessage(e)}`,
      )
    } finally {
      this.inFlight = false
      if (this.chainedRefetch && !this.disposed) {
        this.chainedRefetch = false
        void this.doFetch()
      }
    }
  }

  /** 应用归一后的快照。首份快照直接落位（无 current 可合并）；应用后同步回调 onApplied。 */
  private applySnapshot(normalized: T, epochAtStart: number): void {
    this.snapshot =
      this.snapshot === undefined ? normalized : this.config.merge(normalized, this.snapshot)
    // 「派生一次」发布挂钩：与快照应用同拍同步执行（无定时器垫拍）；参数 = 本次应用的
    // 归一快照（merge 前形态，见 config.onApplied JSDoc——merge 后视图无法区分「本次
    // fetch 无值」与「保持旧值」）。
    this.config.onApplied?.(normalized)
    if (epochAtStart === this.invalidationEpoch) {
      // 拉取期间无新失效：数据新鲜 → 清 dirty（在途失效由 chainedRefetch 补充拉取兜住）
      this.dirty = false
    }
  }

  /** 诊断标签（失败 warn 的实例身份；缺省兜底，建议实例化时提供）。 */
  private get diagnosticLabel(): string {
    return this.config.diagnosticLabel ?? 'unnamed-replicated-state'
  }
}
