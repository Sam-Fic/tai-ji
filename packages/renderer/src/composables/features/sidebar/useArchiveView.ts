/**
 * useArchiveView —— 归档列表视图与主区摘要视图的编排（session-archive 设计 D10/D11，
 * u-renderer-entry；D5 config.archives 拉取 + 恢复/彻底删除成功路径）。
 *
 * 「api 调用只在 features 层」铁律的归档域落点：config.archives / session.unarchive /
 * session.purgeArchive 三 RPC 经此编排；session.archive（归档发起）走
 * useSidebar.archiveSession（core createUseSession 编排——cleanupSessionState 同族 +
 * wasActive 回退，D14），由 useSidebarSessionActions.onArchiveSession 承接。
 *
 * 形态 = 模块级单例函数集（subagent-composer-lane / useChat 的 tFn 先例）：消费点跨
 * Sidebar（侧栏视图切换）与 MainPanel→ArchiveMainView（主区恢复编排）两棵子树，
 * 无组件作用域依赖（store 走 pinia 单例、toast 文案走 i18n.global.t），多调用点返回
 * 等价闭包。恢复后的会话列表刷新走 runtime unarchive 边沿的列表帧回流（publisher 增量
 * session.summary upsert + 拉取快照；core bindSessionListBroadcast 自动 applySnapshot——owner 唯一写通道，
 * 本编排不旁路直呼 store mutation；会话列表重连重拉由 core 域同步器 sessions 域边沿承载，connection-datasync-ssot §6.4）。
 *
 * 恢复成功编排（D5 步骤 7 / D10）：unarchive reply 的 SessionSummary 不自动切入
 * （设计 §5.1：恢复后主区是确认形态，点击行才打开完整对话）——切回会话列表 +
 * 主区导航回 chat + reply.id 登记恢复高亮（原项目组顶部 accent-soft 渐隐——置顶由
 * 恢复路径重写主文件的 mtime 语义构造性成立）+ toast 确认。彻底删除成功：刷新归档
 * 列表；keep-all 保守分支（keptSubagentsDir 携带）出声说明残留目录（D5 步骤 7 失败
 * 显式上报）。
 */
import { onScopeDispose } from 'vue'
import type { ArchiveSummary, ServerMessage, ServerMessageMap } from '@taiji/shared'
import { session as sessionApi } from '@/api'
import * as events from '@taiji/core/transport/api'
import { toErrorMessage } from '@taiji/core'
import { createInflightDedup } from '@taiji/core/foundation/create-inflight-dedup'
import i18n from '@/i18n'
import { useArchiveStore } from '@/stores/archive'
import { useNavigationStore } from '@/stores/navigation'
import { useToast } from '@/composables/useToast'
import { archiveErrorKey } from './archive-error-text'

/** toast/占位文案（i18n 全局实例——模块级编排无组件 setup 上下文，cast 先例同 useChat tFn）。 */
const t = i18n.global.t as (key: string, params?: Record<string, unknown>) => string

/**
 * 拉取归档列表（config.archives；打开视图 / 归档域操作成功后对账 / 压缩完成帧触发）。
 * 失败置 listError 供归档列表重试入口（拉为主：列表 = 归档目录扫描派生，D9 不变量 3）。
 *
 * in-flight 去重 + trailing 补拉经 createInflightDedup 单点工具（C-data-18，禁手写
 * 同构实现）：同 key 在途的新触发复用在途 promise 并登记补拉，settle 后自动再拉一轮
 * ——帧到达密集时旧快照后到覆盖新快照的竞态由串行化收敛（多入口并发同样受益：
 * openView 与恢复/删除后刷新）。单键退化形态（固定 key 常量）。
 */
const archiveRefreshDedup = createInflightDedup<void>({ trailing: true })
const ARCHIVES_REFRESH_KEY = 'config.archives'

function refreshArchives(): Promise<void> {
  const { promise } = archiveRefreshDedup.run(ARCHIVES_REFRESH_KEY, async () => {
    const store = useArchiveStore()
    store.loading = true
    store.listError = null
    try {
      const archives = await sessionApi.listArchives()
      store.setArchives(archives)
    } catch (e) {
      store.listError = toErrorMessage(e)
    } finally {
      store.loading = false
    }
  })
  return promise
}

/**
 * 打开侧栏归档列表视图（D10 入口钮：角标 count 0 隐藏，按钮恒可点）+ 拉取列表。
 */
function openArchiveView(): void {
  useArchiveStore().openView()
  void refreshArchives()
}

/** 返回侧栏会话列表（归档列表头返回钮）。 */
function closeArchiveView(): void {
  useArchiveStore().closeView()
}

/**
 * 点击归档行 → 主区呈现摘要视图（D11）：登记选中条目 + 导航到 view:'archive'。
 * 侧栏保持归档列表（主区/侧栏独立——用户可继续换条目预览）。
 */
function openSummary(archive: ArchiveSummary): void {
  useArchiveStore().selectArchive(archive)
  useNavigationStore().push({ view: 'archive' })
}

/** 主区摘要视图离开（view 切回 chat；选中条目清空防陈旧引用）。 */
function closeSummary(): void {
  useArchiveStore().selectArchive(null)
  useNavigationStore().push({ view: 'chat' })
}

/** 条目显示名（name 空串回退未命名占位，D3 合法形态）。 */
function displayName(archive: ArchiveSummary): string {
  return archive.name.length > 0 ? archive.name : t('archive.summary.unnamed')
}

/**
 * 恢复归档 session（D5 步骤 7 / D10 恢复钮）：解压回原路径原分组成功后——切回会话
 * 列表 + 主区回 chat + 归档列表刷新（该条目消失）+ 恢复高亮登记 + toast 确认。reply 的
 * SessionSummary 消费点（D5 步骤 7「前端高亮置顶」）：id 登记 restoredSessionId 驱动
 * 会话列表行 accent-soft 高亮渐隐（§5.1 恢复样例）；「原项目组顶部」构造性成立——
 * 恢复路径全量重写主文件使 mtime = 恢复时刻，列表序 = mtime 降序，无需前端重排。
 * 恢复的 session 回场会话列表由 runtime 列表帧回流（publisher 增量 session.summary upsert
 * + 拉取快照；core bindSessionListBroadcast 自动 applySnapshot——数据 owner 唯一写通道，本编排不旁路
 * 直呼 store mutation；会话列表重连重拉由 core 域同步器 sessions 域边沿承载，connection-datasync-ssot §6.4）。失败
 * toast 按 error envelope code 分流（§5.2 界面表现 + 恢复指引；未知码回退通用模板）。
 * 入口按 sessionId 防重入：在途期间同一行再次触发直接忽略（列表行钮同时禁用）。
 */
async function restoreArchive(archive: ArchiveSummary): Promise<void> {
  const { error: toastError, info: toastInfo } = useToast()
  const store = useArchiveStore()
  if (store.restoringSessionId === archive.sessionId) return
  store.restoringSessionId = archive.sessionId
  let restoredId: string
  try {
    restoredId = (await sessionApi.unarchive(archive.sessionId)).id
  } catch (e) {
    const key = archiveErrorKey('unarchive', e)
    toastError(t(key ?? 'archive.entry.restoreFailed', { msg: toErrorMessage(e) }))
    return
  } finally {
    store.restoringSessionId = null
  }
  store.markRestored(restoredId)
  store.closeView()
  store.selectArchive(null)
  useNavigationStore().push({ view: 'chat' })
  void refreshArchives()
  toastInfo(t('archive.entry.restoreSuccess', { name: displayName(archive) }))
}

/**
 * 彻底删除归档 session（D5 purgeArchive；归档列表悬停 danger 两段确认后）：成功刷新
 * 归档列表与角标；keep-all 保守分支（keptSubagentsDir 携带，D5 步骤 7）出声说明残留
 * 目录指引——失败显式上报，用户不以「成功 toast + 磁盘无提示残留」组合形态遭遇该分支。
 */
async function purgeArchiveEntry(archive: ArchiveSummary): Promise<void> {
  const { error: toastError, info: toastInfo, warning: toastWarning } = useToast()
  const store = useArchiveStore()
  if (store.purgingSessionId === archive.sessionId) return
  store.purgingSessionId = archive.sessionId
  let keptSubagentsDir: string | undefined
  try {
    const reply = await sessionApi.purgeArchive(archive.sessionId)
    keptSubagentsDir = reply.keptSubagentsDir
  } catch (e) {
    const key = archiveErrorKey('purge', e)
    toastError(t(key ?? 'archive.entry.purgeFailed', { msg: toErrorMessage(e) }))
    return
  } finally {
    store.purgingSessionId = null
  }
  // 主区正在呈现该条目时同步离开（列表行消失，摘要视图不留悬空引用）
  if (store.selected?.sessionId === archive.sessionId) {
    store.selectArchive(null)
    useNavigationStore().push({ view: 'chat' })
  }
  void refreshArchives()
  if (keptSubagentsDir) {
    toastWarning(t('archive.entry.purgeKeptSubagents', { name: displayName(archive), dir: keptSubagentsDir }))
  } else {
    toastInfo(t('archive.entry.purgeSuccess', { name: displayName(archive) }))
  }
}

/**
 * 批量彻底删除（归档列表筛选行的「N 项」钮，两段确认后）：单次 session.purgeArchiveBatch
 * 承载整批（runtime 侧单次扫描定位全部簿记 + 有限并发逐条执行 + 尾帧单次批量广播调用合并——
 * 替代旧「前端串行循环逐条 session.purgeArchive」：那形态每条前后各一次无缓存归档根全扫，
 * 批量 N 条 = O(N·M) 次同步文件读 + N 次往返）。结果 toast 分流与 selected 联动语义与
 * 串行版一致：archive_not_found 幂等达成按成功口径吸收（reply 'purged' 已含该语义，
 * 不触发「可重试」误导指引）；逐条失败不中断整批（reply 'failed' 逐条承载），结束统一
 * refreshArchives 一次 + toast 按结果分流：全成功 info；含 keep-all 保守分支 warning
 * 出声（keptSubagentsDir 携带，与单条 purgeArchiveEntry 同语义）；含失败 warning 汇总
 * 成功/失败数并附首个失败原因文案（archiveErrorKey 单点映射按 reply 携带 errorCode 复用）。
 * 整批 RPC 级失败（连接中断 / archive_unsupported 等逐条吸收不了的形态）toastError 显式
 * 上报。在途防重入：store.batchPurging 期间新触发直接忽略。主区 selected 落在成功删除
 * 集合时与单条删除同编排：清空选中 + 导航回 chat；落在失败条目时保留选中与摘要视图
 * （与单条 purgeArchiveEntry 失败分支同编排——失败显式上报后用户经摘要视图与列表行
 * 重试，不清选中不踢回 chat）。
 */
/** 批量 purge 逐条统计（结果 toast 分流与 selected 联动判定共用同一口径）。 */
interface BatchPurgeStats {
  ok: number
  kept: number
  failed: number
  firstFailure: string | null
  failedSessionIds: Set<string>
}

/**
 * [purge-archive-batch] 批量 purge 结果统计归集：单次批量 RPC 的 reply.results 映射为
 * toast 分流口径（与串行版逐条统计一致——'purged' 含 not-found 幂等达成计成功，
 * 'purged_kept' 另计 keep-all，'failed' 登记首条失败文案）。函数不捕异常——整批 RPC
 * 级失败向上抛，由 purgeArchivesBatch catch 出声。
 */
async function purgeEachArchive(entries: ArchiveSummary[]): Promise<BatchPurgeStats> {
  const stats: BatchPurgeStats = { ok: 0, kept: 0, failed: 0, firstFailure: null, failedSessionIds: new Set() }
  const reply = await sessionApi.purgeArchiveBatch(entries.map((e) => e.sessionId))
  for (const result of reply.results) {
    if (result.outcome === 'failed') {
      stats.failed += 1
      stats.failedSessionIds.add(result.sessionId)
      if (stats.firstFailure === null) {
        // archiveErrorKey 单点映射按 reply 携带 errorCode 复用（{code} 形态适配同一映射表，
        // 与单条 catch 分支同源）；errorCode 缺席（理论不可达）回退操作级通用模板。
        const key = archiveErrorKey('purge', { code: result.errorCode })
        stats.firstFailure = t(key ?? 'archive.entry.purgeFailed', { msg: result.errorMessage ?? '' })
      }
    } else {
      stats.ok += 1
      if (result.outcome === 'purged_kept') stats.kept += 1
    }
  }
  return stats
}

async function purgeArchivesBatch(entries: ArchiveSummary[]): Promise<void> {
  const { error: toastError, info: toastInfo, warning: toastWarning } = useToast()
  const store = useArchiveStore()
  if (store.batchPurging || entries.length === 0) return
  store.batchPurging = true
  let stats: BatchPurgeStats
  try {
    stats = await purgeEachArchive(entries)
  } catch (e) {
    // 整批 RPC 级失败（连接中断 / archive_unsupported 等）：显式上报 + 列表不刷新
    //（磁盘无变化）；batchPurging 复位由 finally 承担。逐条失败不走本分支（service
    // 逐条吸收进 reply.results）。
    toastError(t('archive.entry.purgeFailed', { msg: toErrorMessage(e) }))
    return
  } finally {
    store.batchPurging = false
  }
  // 局部快照一次读取：闭包内 TS 无法跨箭头函数保持 store.selected 的非空收窄，
  // 提取常量后判定与成员匹配共用同一值（同步代码段内选中态不会变化）
  const selectedId = store.selected?.sessionId ?? null
  if (selectedId !== null && !stats.failedSessionIds.has(selectedId) && entries.some((e) => e.sessionId === selectedId)) {
    store.selectArchive(null)
    useNavigationStore().push({ view: 'chat' })
  }
  void refreshArchives()
  if (stats.failed > 0) {
    // failed > 0 ⟹ 首个真实失败已登记原因（同一判别分支计数），?? '' 仅为类型收窄
    toastWarning(t('archive.entry.batchPurgePartial', { ok: stats.ok, failed: stats.failed, msg: stats.firstFailure ?? '' }))
  } else if (stats.kept > 0) {
    toastWarning(t('archive.entry.batchPurgeKept', { count: stats.ok, kept: stats.kept }))
  } else {
    toastInfo(t('archive.entry.batchPurgeSuccess', { count: stats.ok }))
  }
}

/**
 * 归档域编排函数集（多调用点等价闭包——store 走 pinia 单例，无实例态）。
 * 消费点：Sidebar（侧栏视图切换 + 事件接线）、ArchiveMainView（主区恢复编排）。
 */
export function useArchiveView() {
  return {
    refreshArchives,
    openArchiveView,
    closeArchiveView,
    openSummary,
    closeSummary,
    restoreArchive,
    purgeArchiveEntry,
    purgeArchivesBatch,
  }
}

/**
 * archiveCount 角标订阅（E 程序 OQ-2 采纳裁定 + F14：双通道单消费，替代旧
 * config.sessions 整表广播的角标即时性）。
 *
 * 通道一 config.archivesMeta（全局通道，≈40B）：压缩开始/结束边沿发布——「压缩中」
 * 标注即时性的载体（整表广播退役后触发点 #13 的唯一信号源）。
 * 通道二 crossSession 帧 archiveCount 字段（F14）：归档域边沿随帧携带——session.removed
 * 携（archived/purged）、session.summary 携（unarchive）。非归档边沿恒缺省 = 不动角标。
 *
 * 模块级 refCount + onScopeDispose 订阅——范式对齐 core use-session.ts 的
 * bindSessionListBroadcast：首个实例注册、末个实例卸载退订，多实例共享同一监听；
 * 组件 setup 顶层同步绑定（订阅只是 handler 注册表写操作，不依赖 mounted 时序）。
 * 裸订阅配逐实例退订会在多实例挂载下提前删掉共享监听。字段缺省（旧 runtime / mock
 * 无归档数据）不覆盖现值；冷启动首帧前角标读初始 0 隐藏，Sidebar 挂载时的
 * openArchiveView 首拉对账兜底。
 *
 * 收帧时归档视图（viewOpen）或摘要视图（selected）打开则顺带 refreshArchives 重拉
 * config.archives，「压缩中」标注与「摘要生成中」占位随之刷新（D11/§5.1 renderer
 * 消费点）。推管即时拉管正确（ADR-0097）：帧丢失或视图关闭时按既有拉取路径收敛，
 * 无轮询无补偿。
 */
let archiveCountSubCount = 0
let archiveCountUnsub: (() => void) | null = null
let summaryCountUnsub: (() => void) | null = null

export function useArchiveCountBroadcast(): void {
  archiveCountSubCount += 1
  if (archiveCountSubCount === 1) {
    archiveCountUnsub = events.onGlobalType('config.archivesMeta', handleArchivesMetaFrame)
    summaryCountUnsub = events.onCrossSession(handleSummaryFrameArchiveCount)
  }
  onScopeDispose(() => {
    archiveCountSubCount = Math.max(0, archiveCountSubCount - 1)
    if (archiveCountSubCount === 0 && archiveCountUnsub && summaryCountUnsub) {
      archiveCountUnsub()
      summaryCountUnsub()
      archiveCountUnsub = null
      summaryCountUnsub = null
    }
  })
}

/** 收帧处理（提取为模块函数供测试直调）：角标更新 + 视图打开时的归档列表顺带刷新。 */
function handleArchivesMetaFrame(msg: { payload: ServerMessageMap['config.archivesMeta'] }): void {
  handleArchiveCount(msg.payload.archiveCount)
}

/**
 * crossSession 帧 archiveCount（F14）：仅归档域边沿携带（removed archived/purged、
 * upsert unarchive）；非归档边沿缺省 = 不动角标不刷新（diff 无变化帧高频，字段缺席即滤）。
 */
function handleSummaryFrameArchiveCount(msg: ServerMessage): void {
  if (msg.type !== 'session.summary' && msg.type !== 'session.removed') return
  const count = (msg.payload as { archiveCount?: unknown }).archiveCount
  if (typeof count !== 'number') return
  handleArchiveCount(count)
}

/** 角标更新 + 视图打开时的归档列表顺带刷新（双通道共用尾段）。缺数字字段（旧 runtime）不覆盖现值。 */
function handleArchiveCount(count: unknown): void {
  const store = useArchiveStore()
  if (typeof count !== 'number') return
  store.setCount(count)
  if (store.viewOpen || store.selected !== null) void refreshArchives()
}
