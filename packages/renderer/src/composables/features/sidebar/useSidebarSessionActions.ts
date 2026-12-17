/**
 * useSidebarSessionActions —— Sidebar session 操作 handler 集合（从 Sidebar.vue 提取，减行用）。
 *
 * 职责：session 选择/新建/重命名/删除 + folder 删除 + 软停止（abort） + 强制退出 + 列表重试
 * + SearchModal 接线（searchDeps/onOpenSearchDrawer，复用 selectSession/newSession
 * 注入）的事件处理。跨 store 编排（chat abort / 队列回收）在此层完成。
 *
 * [2026-09-16 侧栏任务 tab 退役] 原 subagent/workflow 列表 retry handler
 * （onRetrySubagents/onRetryWorkflows）与随之的 subagent/workflow store 依赖已删除——
 * 两列表的挂载范围（Agents/Flows tab）退役后无调用方，列表重新拉取路径现归 composer 任务托盘
 * （useTrayCounts 的 retry + watch(sessionId) 首次拉取）。
 *
 * 依赖注入说明：useSidebar 的方法（selectSession/newSession/loadSessions/renameSession/
 * deleteFolder）由调用方注入——useSidebar 非单例（每次调用
 * createSessionStore + createUseSession 新建实例），不能在本 composable 内重复调用。
 * renameOpen/targetSessionId 是 RenameSessionDialog 的本地 UI ref，由 Sidebar.vue 创建并注入，
 * onRenameSession 设置这两个 ref 打开 dialog。useChat/useToast/useI18n/useSearchModalDeps/
 * useSideDrawer 为单例/无状态 composable，内部安全调用。
 */
import type { Ref } from 'vue'
import { useChat } from '@/composables/features/chat/useChat'
import { session as sessionApi } from '@/api'
import { delivery } from '@/api/domains/delivery'
import { exportSessionJsonl } from '@/api/domains/session-export'
import { guardRemoteHandling } from '@/lib/remote-mode-handling'
import { composerInjectionStore } from '@/composables/panel/composer-injection-store'
import { useSearchModalDeps } from '@/composables/features/search/useSearchModalDeps'
import { useSideDrawer } from '@/composables/features/drawer/useSideDrawer'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useToast } from '@/composables/useToast'
import { markForcedExit, consumeForcedExit } from '@/composables/effects/forced-exit-marks'
import { useI18n } from 'vue-i18n'
import {
  beginSessionSwitch,
  releaseSessionSwitch,
  retargetSessionSwitch,
  useSessionSwitchVeilState,
} from './useSessionSwitchVeil'
import { archiveErrorKey } from './archive-error-text'

/**
 * folder 批删 failed[].code → i18n key 单点映射。code 是 runtime 定义的封闭枚举
 * （SSOT = shared BatchDeleteResult 注释）：命中给本地化短语替代 runtime 原文作 toast
 * error 占位（原文语言随 runtime 编译期定，en 用户不可读）；未知码/缺失回落原文
 * （既有行为）。新码三处同 commit：shared 登记 + 此处补映射 + 双语词条。
 */
const DELETE_FAILED_I18N_KEYS: Record<string, string> = {
  delete_generating: 'sidebar.deleteFolderGenerating',
}

/** useSidebarSessionActions 所需的注入依赖（来自 useSidebar + Sidebar.vue 本地 UI ref） */
export interface UseSidebarSessionActionsOptions {
  selectSession: (id: string) => Promise<void>
  /** dead session 重开（显式 restore RPC），sidebar 点击 dead session 时分流到此 */
  restoreSession: (id: string) => Promise<void>
  newSession: (cwd?: string) => Promise<string | null>
  loadSessions: () => void
  renameSession: (id: string, label: string) => Promise<void>
  /**
   * 归档（session-archive D6/D14，u-renderer-entry）：SessionItem 悬停归档钮两段确认后
   * emit archive → 本 handler → useSidebar.archiveSession（core 编排：
   * cleanupSessionState 同族 + wasActive 回退）。
   */
  archiveSession: (id: string) => Promise<void>
  deleteFolder: (cwd: string) => Promise<{ failed: Array<{ sessionId: string; error?: string; code?: string }> }>
  /** 归入项目（D14 语义修正，2026-08-04）：RPC + 乐观更新编排在 useSidebar。 */
  assignSessionToProject: (sessionId: string, projectId: string) => Promise<void>
  /** RenameSessionDialog 开关 ref（Sidebar.vue 本地 UI 状态） */
  renameOpen: Ref<boolean>
  /** RenameSessionDialog 目标 session ref（Sidebar.vue 本地 UI 状态） */
  targetSessionId: Ref<string>
}

export function useSidebarSessionActions(options: UseSidebarSessionActionsOptions) {
  const {
    selectSession,
    restoreSession,
    newSession,
    loadSessions,
    renameSession,
    archiveSession,
    deleteFolder,
    assignSessionToProject,
    renameOpen,
    targetSessionId,
  } = options
  const { t } = useI18n()
  const { error: toastError, info: toastInfo } = useToast()
  const { abort: abortSession } = useChat()
  const veil = useSessionSwitchVeilState()

  /**
   * 带幕布的 session 切换统一入口（session-switch-veil）：侧栏点击（onSelectSession）与
   * 搜索跳转（searchDeps.selectSession）两个用户手势路径共用。
   * - 空窗反馈：切换 promise settle 前，幕布层（SessionSwitchVeil）压暗对话流 + chip 报目标，
   *   header 标题乐观切换（呈现层读 useSessionSwitchVeilState，编排只驱动状态机）；
   * - 等待中再切换 = 改投：只换幕布目标（retarget），不打断进行中的切换——driver 循环 settle
   *   后按最新目标接续（被改投的旧链自然结束，其历史拉取独立落库不受影响）；跨入口同态
   *   （幕布状态机模块级单例：侧栏点击与搜索跳转互为改投来源）；
   * - dead session → 显式 restore（重新 spawn pi + revive 统一在 useSidebar.restoreSession）；
   *   非 dead → 常规切换。useSessionStore 是 pinia store，可在非 setup 上下文调用。
   * - 恒 resolve（失败已 toast），调用方无需重复 catch——搜索编排消费方按既有无 catch
   *   形态直调即可，不产生双份错误提示。
   */
  async function switchWithVeil(id: string): Promise<void> {
    const label = useSessionStore().list.find((s) => s.id === id)?.label ?? ''
    if (veil.phase !== 'idle') {
      retargetSessionSwitch(id, label)
      return
    }
    beginSessionSwitch(id, label)
    try {
      await driveVeiledSwitch(id)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toastError(t('sidebar.switchSessionFailed', { msg }))
    }
  }

  async function onSelectSession(id: string): Promise<void> {
    await switchWithVeil(id)
  }

  /**
   * 幕布 driver 循环：按幕布当前目标串行执行切换。settle 时目标已被改投 → 接续新目标
   * （连点竞态的结构性收敛：后 settle 的旧链可能把 panel 切回旧 session，「以最后一次
   * 目标为准重跑」保证最终停在用户最后点击的 session）；中途目标失败且未改投 → release
   * 并上抛（外层既有 toast 口径）；失败但已改投 → 静默接续（当前意图是新目标，旧目标
   * 失败与用户无关）。restoreSession 内部已自行 catch selectSession 错误恒 resolve，
   * 不会走到上抛路径。
   */
  async function driveVeiledSwitch(firstId: string): Promise<void> {
    let current = firstId
    // 幕布进行中判定 = 非 idle（单一状态词表）。经函数封装读取：循环体跨 await，phase 可被
    // 并发手势 release/改投，直比会被 TS 流程收窄误判为恒真（TS2367——reactive 突变不进类型系统）
    const veilActive = (): boolean => veil.phase !== 'idle'
    while (veilActive()) {
      const isDead = useSessionStore().list.find((s) => s.id === current)?.status === 'dead'
      try {
        if (isDead) {
          await restoreSession(current)
        } else {
          await selectSession(current)
        }
      } catch (e) {
        const redirect = veil.targetId
        if (veilActive() && redirect !== null && redirect !== current) {
          current = redirect
          continue
        }
        releaseSessionSwitch()
        throw e
      }
      const next = veil.targetId
      if (veilActive() && next !== null && next !== current) {
        current = next
        continue
      }
      releaseSessionSwitch()
    }
  }

  async function onNewSession(): Promise<void> {
    try {
      await newSession()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toastError(t('sidebar.newTaskFailed', { msg }))
    }
  }

  async function onRenameSession(id: string): Promise<void> {
    targetSessionId.value = id
    renameOpen.value = true
  }

  /**
   * 归档 session（session-archive D6/D13，u-renderer-entry）：悬停归档钮两段确认后经
   * SessionItem/SessionList emit 到此。成功 toast「已归档 "<名>"」（§5.1 成功路径；压缩
   * 在后台进行，文案不宣称已压缩——toast 无 action 通道，[查看归档] 跳转降级为侧栏
   * 归档入口角标 +1 的即时可见反馈）。失败 toast 按 error envelope code 分流（§5.2
   * 界面表现 + 恢复指引的双语文案；未知码回退通用模板 + runtime message）。
   * 生成中已由归档钮禁用拦截（D13 renderer 层），此处到达的均为可归档态。
   */
  async function onArchiveSession(id: string): Promise<void> {
    const label = useSessionStore().list.find((s) => s.id === id)?.label ?? ''
    try {
      await archiveSession(id)
    } catch (e) {
      const key = archiveErrorKey('archive', e)
      toastError(t(key ?? 'sidebar.archiveSessionFailed', { msg: e instanceof Error ? e.message : String(e) }))
      return
    }
    toastInfo(t('sidebar.archiveSessionDone', { name: label.length > 0 ? label : t('archive.summary.unnamed') }))
  }

  /** 目录行「+」：以该目录为预选 cwd 进 landing（延迟 create，session 由首发提交创建） */
  async function onNewSessionInFolder(cwd: string): Promise<void> {
    try {
      await newSession(cwd)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toastError(t('sidebar.newTaskFailed', { msg }))
    }
  }

  /** 删除指定 cwd 下所有 session（folder 批量删除）。部分失败 toast 带 error；全成功不提示。 */
  async function onDeleteFolder(cwd: string): Promise<void> {
    try {
      const res = await deleteFolder(cwd)
      if (res.failed.length > 0) {
        // 首条 failed 的 code 命中封闭枚举 → error 占位插本地化短语；未命中/缺失 → 回落
        // runtime 原文（既有行为）。混合失败以第一条为准，与既有 firstError 口径一致。
        const first = res.failed[0]
        const localizedKey = first?.code !== undefined ? DELETE_FAILED_I18N_KEYS[first.code] : undefined
        const firstError = localizedKey !== undefined ? t(localizedKey) : first?.error ?? ''
        toastError(
          t('sidebar.deleteFolderPartialFailed', res.failed.length, {
            named: { count: res.failed.length, error: firstError },
          }),
        )
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toastError(t('sidebar.deleteFolderFailed', { msg }))
    }
  }

  /** 停止运行中的 session（软停止）：SessionItem 右键菜单两段确认后 emit abort。
   *  与 onForceQuitSession（硬杀 pi → dead）区分：abort 只中止当前生成，会话转 stopped 可 restore。 */
  function onAbortSession(id: string): void {
    void abortSession(id)
  }

  /**
   * 强制退出卡死 session（SessionItem 右键两段确认后）：杀 pi 进程 + stopped 收敛。
   * 成功后的 UI 收敛不在此处：终态经 session.exited 广播由 useMessageEffects.handleSessionExited
   * 统一处理（markDead 置灰 + 错误消息入流 + toast），之后点击 dead session 走 restore 重开。
   * 失败（RPC error envelope）toast；session 不在活跃进程表时 runtime 幂等成功。
   *
   * [T4] RPC 前置强制退出意图标记：session.exited 帧对意外崩溃（runtime 自动 respawn →
   * renderer 过渡态）与本路径（runtime 构造性不 respawn → 终态 dead 页）不可区分，靠
   * renderer 本地标记分流（forced-exit-marks，读后即清）。RPC 失败撤销标记，防残留把
   * 该 session 下次意外崩溃误判为强制退出。
   * [投递所有权内核 u3c / D10] forceQuit = 全量回收（abort **不**取消队列——两条语义显式分离，
   * 见设计 D10）：成功后 delivery.drain 回收内核全部未送达条目（queued + 投递中），文本经
   * composer injection 一次性通道写回 Composer 草稿（insertTextAtCursor 追加语义，不覆盖用户
   * 正在输入的内容；多条按序 '\n\n' 拼接）。
   * 时序：RPC reply 前 session.exited 已按 WS FIFO 到达并 markDead → dead 占位接管、Composer
   * 已卸载 → 注入请求滞留槽位，用户点击 dead session 走 restore 重开后由 useComposerInjection
   * 的 onMounted 遗留请求补消费（草稿可见、可改、可一键重发）。
   * [F-U2] 槽位是单值覆盖通道（forceQuit 后、restore 前任何其他注入都会覆盖），回收侧写入前
   * 读槽位现状做 '\n\n' 累积追加，防止 toast 已宣称「已收回草稿」的文本被后续注入静默吞掉。
 * toast 一条「N 条排队消息已收回草稿」（N=实际收回的非空条目数，0 不提示）；drain RPC 失败
 * 必须出声（回收文本不可再生，静默失败 = 故事 A 的丢失形态）；条目内容为空的同样出声计入
 * 失败（写不回草稿且不可再生）。
   * [HISTORICAL] 前身：本地 defer 队列 drain + clearDeferFlushRetryTimer（1s 重投 timer + 熔断
   * 计数）——内核接管重投（backoff + settled 边沿 + watchdog），renderer 不再持队列/定时器
   * （设计 §3.1 删除范围），编排收窄为「drain RPC → 文本回草稿」。
   */
  async function onForceQuitSession(id: string): Promise<void> {
    markForcedExit(id)
    try {
      await sessionApi.forceQuit(id)
    } catch (e) {
      consumeForcedExit(id)
      const msg = e instanceof Error ? e.message : String(e)
      toastError(t('sidebar.forceQuitFailed', { msg }))
      return
    }
    // [u5a 退役] 前身此处调 clearQueueState 清 pi queue_update 快照（session-dead G1）——
    // queueStates 分区随投递所有权内核整体退役（本单元删除），无残留可清：队列区唯一数据源
    // = session.delivery 派生视图，其本体由下方 drain 回收、展示随 runtime 快照帧收敛。
    let drained: Array<{ content: string }> = []
    try {
      const reply = await delivery.drainDelivery(id)
      drained = reply.entries
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toastError(t('sidebar.forceQuitQueueRecoverFailed', { msg }))
      return
    }
    // 空内容条目计入失败出声：content ?? '' 防御（类型声明 string，runtime 帧字段缺失时可能
    // nullish）——空内容写不回草稿且内核条目已 drain（不可再生），静默 = 消息丢失形态；
    // 成功 toast 只按实际收回条数报，不按条目数虚报。
    const recoveredTexts = drained.map((entry) => entry.content ?? '').filter((text) => text.trim().length > 0)
    const emptyCount = drained.length - recoveredTexts.length
    if (emptyCount > 0) {
      toastError(t('sidebar.forceQuitQueueRecoverEmpty', emptyCount, { named: { count: emptyCount } }))
    }
    if (recoveredTexts.length > 0) {
      const draftText = recoveredTexts.join('\n\n')
      // [F-U2] 槽位为单值覆盖语义（幂等以最后一次为准）：回收文本是唯一副本（内核条目已
      // drain，不可再生），直接请求会在「forceQuit 后、restore 前」窗口被任何其他注入
      // （drawer 注入 / 另一 session 的 forceQuit 回收）覆盖丢失，且 toast 已宣称「已收回
      // 草稿」——违背「消息不丢」。故槽位已有 text 时累积 '\n\n' 追加而非覆盖（不动 store
      // 的单值通道语义，拼接留在唯一需要它的回收侧）。槽位为 path/refSessionId chip 注入时
      // 无 text 可拼，回收文本优先覆盖——chip 由用户操作产生可重发，唯一副本优先。
      const pendingText = composerInjectionStore.pendingInjection.value?.text
      composerInjectionStore.requestInjection({
        target: 'current',
        sessionId: id,
        text: pendingText ? `${pendingText}\n\n${draftText}` : draftText,
      })
      toastInfo(
        t('sidebar.forceQuitQueueRecovered', recoveredTexts.length, { named: { count: recoveredTexts.length } }),
      )
    }
  }

  async function onConfirmRename(payload: { sessionId: string; label: string }): Promise<void> {
    try {
      await renameSession(payload.sessionId, payload.label)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toastError(t('sidebar.renameFailed', { msg }))
    }
  }

  /** 归入项目（D14 语义修正）：SessionItem 菜单/悬停浮层选择后 RPC + 乐观更新。
   *  成功 toast 反馈（spec sessions §3.3「移动到项目点击即迁移 + toast」）；失败 toast。 */
  async function onAssignProject(payload: { sessionId: string; projectId: string }): Promise<void> {
    try {
      await assignSessionToProject(payload.sessionId, payload.projectId)
      const name = payload.projectId
        ? useProjectStore().projects.find((p) => p.id === payload.projectId)?.name || payload.projectId
        : t('sidebar.projectGroup.defaultName')
      toastInfo(t('sidebar.movedToProject', { name }))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toastError(t('sidebar.assignProjectFailed', { msg }))
    }
  }

  /** S5：重试加载会话列表（loadSessions 失败后用户点击重试） */
  function onRetryLoadSessions(): void {
    void loadSessions()
  }

  /**
   * 导出会话 JSONL（SessionItemContextMenu 两段无确认
   * 单击 emit）：payload 原样交 main 侧 IPC（源路径三树校验 + 保存对话框 + copyFile 都在
   * main）。三态永不 reject（shared SessionJsonlExportResult 契约，无需 catch）：
   * exported → 成功 toast（含保存路径）；error → 错误 toast（含错误码）；canceled → 静默
   * （用户取消对话框 = 导出未发生，与 DiagnosticsExportAction 同口径）。
   */
  async function onExportSessionJsonl(payload: { sessionId: string; sessionFile?: string; suggestedName?: string }): Promise<void> {
    // 远程模式显式处置（F25/MS1）：源路径三树校验与 copyFile 都在客户端 main 执行，
    // 远程会话文件不在客户端磁盘 → 必然 EPATH 不可读错误。守卫先于 IPC，给可读提示。
    if (guardRemoteHandling('exportLocalOnly', (k) => toastError(t(k)))) return
    const res = await exportSessionJsonl(payload)
    if (res.status === 'exported') {
      toastInfo(t('sidebar.exportJsonlSuccess', { path: res.path }))
    } else if (res.status === 'error') {
      toastError(t('sidebar.exportJsonlFailed', { code: res.error.code, message: res.error.message }))
    }
  }

  /** [w5] SearchModal deps 组装（SearchDeps 壳适配）+ drawer/toast 接线（C-NT-3/C-W4-5）：file 跳转开 detail tab；confirm 失败 toast（复用顶部 toastError）。
   *  selectSession 经 switchWithVeil（session-switch-veil）：搜索跳转与侧栏点击同享幕布过渡
   *  与改投语义（同一状态机单例；switchWithVeil 恒 resolve，跳转编排无需新增 catch）。 */
  const searchDeps = useSearchModalDeps({
    selectSession: switchWithVeil,
    newSession: () => { void newSession() },
  })
  function onOpenSearchDrawer(tab: string): void {
    const { open } = useSideDrawer()
    // SearchModal drawerTab（'tasks'|'sideDrawer'|'detail'）→ RightDrawerTab；实际 file 跳转恒 'detail'，'sideDrawer' 历史抽象值映射 undefined。
    open(tab === 'sideDrawer' ? undefined : (tab as Parameters<typeof open>[0]))
  }

  return {
    onSelectSession,
    onNewSession,
    onNewSessionInFolder,
    onRenameSession,
    onArchiveSession,
    onDeleteFolder,
    onAbortSession,
    onForceQuitSession,
    onConfirmRename,
    onAssignProject,
    onExportSessionJsonl,
    onRetryLoadSessions,
    searchDeps,
    onOpenSearchDrawer,
  }
}
