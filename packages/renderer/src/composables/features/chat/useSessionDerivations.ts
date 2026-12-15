/**
 * useSessionDerivations —— session 派生状态轻量 composable（R2 features 层）。
 *
 * 重构动机（2026-07-02 架构返工 C3）：useSidebar 曾吞 5 个关注点
 * （session CRUD + 启动编排 initApp + 派生状态 derivedStatus + 命令时序修补 +
 * 文件树预触发），8 个消费者各只用一部分。其中 derivedStatus 是纯派生计算，
 * 被多个「只需派生状态、不需要 session CRUD 巨型闭包」的消费者（Sidebar/PanelContainer）共用。
 *
 * 本 composable 把派生职责从 useSidebar 抽离，让只用派生状态的消费者改依赖本轻量 composable，
 * 不再拉入 useSidebar 的 session CRUD 巨型闭包（消除不必要的依赖耦合）。
 *
 * 派生逻辑本体（deriveSessionStatus 参数化谓词）已下沉 @taiji/core（remote-use A14/U20：
 * session store 导出——桌面全量派生视图 / 移动 occupancy+subagent 运行态子集双壳同源）；
 * 本 composable 只做「读 chat/session store 收集输入 → 包成响应式 ComputedRef」的薄包装
 * （桌面派生视图收集层——extensionUI/backgroundWork 是 pinia store，core 不感知）。
 *
 * 为什么是 features 层而非 store 内：stores 互不 import，派生需同时读 chat store（消息分区）+
 * session store（activeId），无法放在单个 store 内（R2 铁律：stores 间禁止互相 import）。
 */
import { computed } from 'vue'
import type { ComputedRef } from 'vue'
import { deriveSessionStatus } from '@taiji/core'
import { useChatStore } from '@/stores/chat'
import { useSessionStore } from '@/stores/session'
import { useExtensionUIStore } from '@/stores/extension-ui'
import { useBackgroundWork } from '@/composables/features/chat/useBackgroundWork'
import type { DerivedStatus } from '@/types'

/**
 * computed 实例缓存（W3，ADR 侧栏性能优化）。
 *
 * 模块级 Map 缓存 derivedStatus 的 ComputedRef 实例，同 id 复用，
 * 消除 Sidebar statusOf 每次 `derivedStatus(id).value` 新建 computed 立即丢弃的浪费
 * （原实现缓存机制完全失效，侧栏每次渲染 O(N×M)）。
 *
 * 缓存共享合理：所有 useSessionDerivations() 调用者（Sidebar）读同一 chat store，
 * session id 命名空间一致，Pinia store 是应用级单例。deleteSession 时调 invalidateStatusCache
 * 清理，避免已删 session 的 computed 残留（残留非泄漏——页面刷新全清，但显式清理更洁）。
 */
// @data-owner #11 —— #11 session 活跃态的 renderer 派生缓存（per-session DerivedStatus computed 复用；失效经 invalidateStatusCache，非第二写方）
const statusCache = new Map<string, ComputedRef<DerivedStatus>>()

export function useSessionDerivations() {
  const chat = useChatStore()
  // W6：重新引入 session store 取元数据 status（metaStatus）——去全量预 hydrate 后，
  // 未访问 session 的终态（done/error/stopped）来自 runtime session_end 元数据。
  const session = useSessionStore()
  // RK3：subagent/workflow/extensionUI store 在 useSessionDerivations 外层闭包取（Pinia 单例引用稳定）。
  // computed 体内实际调用 hasBackgroundWork/hasPendingBlockingOverlay（后者含 planReview 员，D12），建立对各自 records Map 的响应式依赖。
  // 别名 hasSessionBackgroundWork：与 derivedStatus computed 体内同名局部变量解耦（避免 shadow）。
  const { hasBackgroundWork: hasSessionBackgroundWork } = useBackgroundWork()
  const extensionUIStore = useExtensionUIStore()

  /**
   * 响应式派生指定 session 的状态点（D6）。
   * 读 chat store 分区末尾消息 + isActive（pendingSend ∨ isGenerating）。
   * [W1] isActive 作为 UI 层 SSOT，消除提交后到 message_start 之间空窗期的状态不一致。
   * [W3] 同 id 复用缓存的 ComputedRef（消除每次新建丢弃的浪费）。computed 只在依赖变化时重算，
   * 配合 W2 的 isGenerating O(1)，单次重算也高效。
   * [W6] 传 metaStatus（session 元数据 status），未 hydrate session 用它兜底终态。
   */
  function derivedStatus(id: string): ComputedRef<DerivedStatus> {
    let c = statusCache.get(id)
    if (!c) {
      c = computed(() => {
        // [frontend-incremental C3] O(1) 索引查找：session store 的 sessionById（E9，groups 派生的
        // id→SessionSummary 只读索引）。侧栏 S 个会话各建一个 derivedStatus computed，线性扫描
        // 合计 O(S²)，索引查找合计 O(S)。sessionById 是 groups 纯派生视图，响应式依赖与线性
        // 扫描等价（groups 引用替换即失效重算）。
        const meta = session.sessionById.get(id)?.status
        // hasBackgroundWork：主 turn 已结束但有 background subagent/workflow 仍在跑 → working 态。
        // 必须在 computed 体内读（建立对 recordsBySession 的响应式依赖，records 变化自动重算）。
        const hasBackgroundWork = hasSessionBackgroundWork(id)
        // hasBlockingOverlay：阻塞型交互 overlay 请求 pending → waiting 态（桌面全量派生视图成员）。
        // 判定键 = form 键 + planReview 键（D12 拓宽：plan 审批挂起同计入 waiting，多 session
        // 下后台 session 的审批挂起侧栏可见），权威口径见 stores/extension-ui.ts
        // hasPendingBlockingOverlay 注释：新 form 帧原生携带、legacy askUser / scheduleCreate
        // 帧经归一层附加后统一命中（T3 + schedule-create U6 随判定键收敛自动联动）；planReview
        // 键由 runtime event-adapter PLAN_REVIEW_MARKER 分支附加。
        // 非响应式 getter，但 computed 通过其引用的 requestsBySession 响应式 ref 建立依赖。
        //（core SessionStatusInputs.hasBlockingOverlay 承接该输入；移动壳无此源恒 false，D9② 白名单）
        const hasBlockingOverlay = extensionUIStore.hasPendingBlockingOverlay(id)
        // 判定谓词 = core deriveSessionStatus（U20 下沉单点，与移动列表同源）；
        // isActive/isCompacting 体内读取建立 chat 分区响应式依赖。
        // occupancyTurn（E3）：occupancy 派生视图 turn 维（sessionPhase 单键读建立同分区
        // 依赖）——生成档压制终态兑底（订阅 reply stateSnapshot 回放即生效，订阅
        // 后须 useTurnInFlight 经派生自动受益，零额外接线）。
        return deriveSessionStatus(id, chat, {
          isActive: chat.isActive(id),
          isCompacting: chat.isCompacting(id),
          hasBackgroundWork,
          metaStatus: meta,
          hasBlockingOverlay,
          occupancyTurn: chat.sessionPhase(id).turn,
        })
      })
      statusCache.set(id, c)
    }
    return c
  }

  return {
    derivedStatus,
    invalidateStatusCache,
  }
}

/**
 * 清除派生状态缓存（deleteSession 时调用，W3）。
 * @param sessionId 指定 id 清除；不传则清除全部。
 */
export function invalidateStatusCache(sessionId?: string): void {
  if (sessionId) {
    statusCache.delete(sessionId)
  } else {
    statusCache.clear()
  }
}
