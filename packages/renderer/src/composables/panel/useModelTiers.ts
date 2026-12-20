/**
 * useModelTiers —— composer 档位入口的 per-session 状态 composable（model-tiers F8/F9/F17，
 * E17 实现载体）。
 *
 * 状态范式（ADR-0049）：per-session 分区经 useSessionScopedState 工厂（Map 分区，本 composable
 * per 实例一张分区表——split mode 多实例各自持有，无全局焦点语义）。分区结构见 ModelTiersPartition。
 *
 * 数据链（拉为主，ADR-0097；写后 reply 终态校准 + 既有广播，E17/E24「UI 跟随事实」）：
 * - 拉：挂载 / 切 session → `session.getModelTiers` RPC 冷读（reply view 写分区）；
 *   打开 popover 主动拉一次（继承态在全局表变更后的收敛点——拉取即真值，无 watcher 无定时器）。
 * - 订阅：`session.modelTiers` 帧（写成功后 runtime bus.publish 广播，useSessionEvents 编排：
 *   捕获订阅 sid + updateFor(capturedSid) 写「消息所属 sid」分区——AGENTS 规则 8，WS handler
 *   禁裸 update，切 sid 竞态结构性消除）；`config.modelTiers` 帧（全局默认表变更，
 *   config.onModelTiers 全局订阅）→ 当前 sid 仅在非覆盖态（view.source ≠ 'session'）重拉
 *   （继承态生效表随全局表变化；覆盖态生效表不随全局表变，C-10 不发无效 RPC；重拉走同一
 *   RPC 冷读，成本一次轻查询；多实例各自订阅各自重拉幂等）。
 * - 写：行编辑全部整表覆盖走 `session.setModelTiers`（继承态首次编辑 = 以当前生效表 view.tiers
 *   派生新表写入——runtime 落会话覆盖文件，复制语义由「生效表内容 + 整表覆盖写」构造性成立，
 *   B10 表二 T3 行）。reply 携带读回终态 view → updateFor 校准；广播帧与 reply 到达序不定，
 *   同为终态值幂等。set 失败（校验拒绝等）= error envelope reject → 分区 writeError 显式呈现，
 *   不吞（ADR-0122 ⑧ 失败显式上报），表保持写前值。
 * - 恢复继承：`session.clearModelTiers`（删覆盖文件；runtime 读回回落后的生效表）。
 *
 * 「已生效」flash（E24）：写成功事实驱动——reply 到达即分区 writeSeq 自增；UI 侧
 * （ModelTiersButton）打开 popover 时同步 seenWriteSeq，writeSeq > seenWriteSeq 即显示 flash。
 * 零定时器（flash 的消失 = 下一次打开 popover 同步或下一次写覆盖，不用 setTimeout——
 * ADR-0190 时间决策禁令下不引入任何时间窗逻辑）。
 *
 * 必须在组件 setup 同步调用（内部 useSessionEvents 有 getCurrentInstance 检查）。
 */
import { computed, getCurrentScope, onScopeDispose, reactive, watch, type ComputedRef, type Ref } from 'vue'
import type { ModelTierInput, ModelTiersView } from '@taiji/shared'
import type { ModelTier } from '@zhushanwen/extension-protocol/model-tiers'
import { useSessionScopedState } from '@taiji/core/foundation/use-session-scoped-state'
import { useSessionEvents } from '@/composables/features/chat/useSessionEvents'
import { config, session } from '@/api'

/** per-session 档位分区（useSessionScopedState 容器契约：必须 reactive 容器）。 */
export interface ModelTiersPartition { // oe-exempt:20261220:framework:composable 分区形态契约（useSessionScopedState 工厂泛型参数，单实现常态）
  /** 生效表视图（null = 尚未拉到——UI 显「加载中」而非乐观空表） */
  view: ModelTiersView | null
  /** 拉取在途（popover 打开拉取窗口内的骨架态；失败置 false 留 loadError） */
  loading: boolean
  /** 拉取失败显式留痕（null = 无错；非空时 popover 呈错误态，表数据保持上次值） */
  loadError: string | null
  /** 写入失败显式留痕（null = 无错；reply reject 时置位，下一次成功写清除） */
  writeError: string | null
  /** 写入在途（单飞锁：写中禁再次写，防并发 set 的 reply 乱序互相覆盖） */
  writing: boolean
  /** 写成功递增序号（flash 事实源：> UI 侧 seenWriteSeq 即「最近一次写入已生效」） */
  writeSeq: number
}

function createPartition(): ModelTiersPartition {
  // reactive 容器（useSessionScopedState 响应性契约：updateFor mutate 必须触发下游 computed
  // 与组件渲染失效；plain object 的 mutate 无响应性——badge/行内容将冻结在首次渲染值）
  return reactive({
    view: null,
    loading: false,
    loadError: null,
    writeError: null,
    writing: false,
    writeSeq: 0,
  })
}

/** envelope 错误消息提取（request 层 reject 的 Error；message 已含 runtime 恢复动作文案） */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** 整表覆盖前的基础表判据：生效表视图已拉到（ok/empty 都带 tiers，invalid 无表不可派生） */
function tiersOfView(view: ModelTiersView | null): ModelTier[] | null {
  if (view === null) return null
  return view.status === 'invalid' ? null : [...view.tiers]
}

export interface UseModelTiersReturn { // oe-exempt:20261220:framework:composable 返回契约（窄接口先立，单实现常态）
  /** 当前 sid 分区（只读视图；null sid = 默认空分区不写 Map） */
  partition: ComputedRef<ModelTiersPartition>
  /** 主动拉取（popover 打开 / 显式刷新时调用） */
  refresh: (targetSid: string) => Promise<void>
  /** 新增档位（基于当前生效表 append 后整表覆盖；继承态即复制语义） */
  addTier: (targetSid: string, tier: ModelTierInput) => Promise<boolean>
  /** 删除档位（按 id 过滤后整表覆盖） */
  removeTier: (targetSid: string, tierId: string) => Promise<boolean>
  /** 改档位目标模型 / 思考档（整表覆盖；换模型钳制语义由调用方以钳制后的 thinkingLevel 传入） */
  updateTier: (
    targetSid: string,
    tierId: string,
    patch: Partial<Pick<ModelTier, 'model' | 'thinkingLevel'>>,
  ) => Promise<boolean>
  /** 恢复继承全局默认（删会话覆盖文件） */
  restoreInherit: (targetSid: string) => Promise<boolean>
}

/**
 * 组件 setup 内调用（内部 watch / 订阅依赖实例生命周期）。
 *
 * @param sessionIdRef composer 的 session id（string | null；null = 无活跃 session，
 *   分区不建、订阅不开、写入 no-op）
 */
export function useModelTiers(sessionIdRef: Ref<string | null>): UseModelTiersReturn {
  const sid = computed(() => sessionIdRef.value ?? null)
  const scoped = useSessionScopedState<ModelTiersPartition>(sid, createPartition)

  /** 拉取（冷读路径）：updateFor(targetSid) 写「请求所属 sid」分区，切 sid 竞态结构性消除 */
  async function refresh(targetSid: string): Promise<void> {
    scoped.updateFor(targetSid, (p) => {
      p.loading = true
      p.loadError = null
    })
    try {
      const reply = await session.getModelTiers(targetSid)
      scoped.updateFor(targetSid, (p) => {
        p.view = reply.view
        p.loading = false
      })
    } catch (err) {
      scoped.updateFor(targetSid, (p) => {
        p.loading = false
        p.loadError = errorText(err)
      })
    }
  }

  // 焦点同步 + 首次拉取（use-plan-sync 同款 immediate watch：挂载与切换合一时点）
  watch(
    sid,
    (next) => {
      if (next) void refresh(next)
    },
    { immediate: true },
  )

  // session.modelTiers 帧：写成功广播（runtime bus.publish），写入「消息所属 sid」分区。
  // 帧与 reply 同为终态值，到达序不定幂等；广播丢失由下次打开 popover 的 refresh 收敛（ADR-0097）。
  // 订阅编排（重订/退订/捕获 sid）归 useSessionEvents 单点（use-plan-sync 同款）。
  const onMessage = useSessionEvents(sessionIdRef)
  onMessage('session.modelTiers', (msg, capturedSid) => {
    scoped.updateFor(capturedSid, (p) => {
      p.view = msg.payload.view
    })
  })

  // config.modelTiers 帧（全局默认表变更，无 sid 全局帧）：只有继承态会话的生效表随全局表
  // 变化（覆盖态 source='session' 的生效表来自会话覆盖文件，全局表改动不影响——C-10：
  // 覆盖态不重拉，省一次无效 RPC）；view 未拉到（source undefined）照拉（首拉收敛）。
  // 处置 = 当前 sid 重拉（一次轻 RPC 冷读拉真值，不本地推测合并——UI 跟随事实）。
  const unsubGlobal = config.onModelTiers(() => {
    const current = sid.value
    if (current && scoped.current.value.view?.source !== 'session') void refresh(current)
  })
  // 实例销毁退订（useSessionEvents 的订阅自退订；全局订阅的退订责任在本 composable）
  if (getCurrentScope()) {
    onScopeDispose(unsubGlobal)
  }

  return {
    partition: scoped.current,
    refresh,
    addTier,
    removeTier,
    updateTier,
    restoreInherit,
  }

  // ── 写路径（单飞锁 + reply 终态校准；闭包后置声明提升可读序：读链在上、写链在下）──

  /**
   * 整表覆盖写（行编辑三动作共用单点）：单飞锁 + reply 终态校准 + flash 序号递增。
   * 返回 false = 写中（调用方按钮态已禁用，此分支为防御）或写失败（分区 writeError 已置位）。
   */
  async function persist(targetSid: string, tiers: ModelTierInput[]): Promise<boolean> {
    let busy = false
    scoped.updateFor(targetSid, (p) => {
      if (p.writing) {
        busy = true
        return
      }
      p.writing = true
    })
    if (busy) return false
    try {
      const reply = await session.setModelTiers(targetSid, tiers)
      scoped.updateFor(targetSid, (p) => {
        p.view = reply.view
        p.writing = false
        p.writeError = null
        p.writeSeq += 1
      })
      return true
    } catch (err) {
      scoped.updateFor(targetSid, (p) => {
        p.writing = false
        p.writeError = errorText(err)
      })
      return false
    }
  }

  /** 以分区当前生效表派生新表（继承态 = 生效表内容即全局默认表内容，写入即复制；未拉到 = null 拒写） */
  function baseTiers(targetSid: string): ModelTier[] | null {
    if (targetSid !== sid.value) return null
    return tiersOfView(scoped.current.value.view)
  }

  async function addTier(targetSid: string, tier: ModelTierInput): Promise<boolean> {
    const base = baseTiers(targetSid)
    if (base === null) return false
    return persist(targetSid, [...base, tier])
  }

  async function removeTier(targetSid: string, tierId: string): Promise<boolean> {
    const base = baseTiers(targetSid)
    if (base === null) return false
    return persist(targetSid, base.filter((t) => t.id !== tierId))
  }

  async function updateTier(
    targetSid: string,
    tierId: string,
    patch: Partial<Pick<ModelTier, 'model' | 'thinkingLevel'>>,
  ): Promise<boolean> {
    const base = baseTiers(targetSid)
    if (base === null) return false
    return persist(
      targetSid,
      base.map((t) => (t.id === tierId ? { ...t, ...patch } : t)),
    )
  }

  /** 恢复继承（删会话覆盖文件；runtime 读回回落后的生效表，reply 校准同 persist） */
  async function restoreInherit(targetSid: string): Promise<boolean> {
    let busy = false
    scoped.updateFor(targetSid, (p) => {
      if (p.writing) {
        busy = true
        return
      }
      p.writing = true
    })
    if (busy) return false
    try {
      const reply = await session.clearModelTiers(targetSid)
      scoped.updateFor(targetSid, (p) => {
        p.view = reply.view
        p.writing = false
        p.writeError = null
        p.writeSeq += 1
      })
      return true
    } catch (err) {
      scoped.updateFor(targetSid, (p) => {
        p.writing = false
        p.writeError = errorText(err)
      })
      return false
    }
  }
}
