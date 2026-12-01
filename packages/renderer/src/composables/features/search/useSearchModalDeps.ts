/**
 * useSearchModalDeps —— SearchDeps 壳组装（new-task-search 域 w5）。
 *
 * ui 包 SearchModal（w4 迁入）经 props.deps 消费 search 编排依赖（SearchDeps）。
 * 本 composable 把 renderer 真实现适配组装：
 * - ports：isMock（VITE_MOCK）/ isMac（navigator.platform，D8 收编）/ searchMock
 *   （mockApi.search.query）/ fileRead（@/api 门面 file.read，mock/real 构建期切换；AC-6.9 不经吞错层）/
 *   fileCandidates（api/domains/composer.getFileCandidates）/ sessionList（W4b 搜索迁移：
 *   session.list {surface:'sidebar'}——全局/新任务搜索同批改吃通用查询，见下方接线处）/
 *   selectSession（壳传入 useSidebar().selectSession，C-W3-2）/ archiveList（api/domains/
 *   session.listArchives——归档搜索源）/ archiveJump（useArchiveView().openSummary——
 *   归档跳转）/ t（i18n）
 *   （C-W3-3 的 watchFileChanges 端口已随 fileSearchStore 缓存退役删除——缓存治理 U1 1-3）
 * - commandStore：壳单例 useCommandStore()（core createCommandStore 实例，须在
 *   providePlatform 之后——AppShell 时序保证）
 * - storage：getPlatform().storage（recents 持久化，C-W3-4）
 * - fileTree：fileTreeStore.selectFile + useFileTree().loadTree（FileTreePort）
 * - appCommandActions：newSession（壳传入）+ toggleSidebar（useSidebarStore）
 *   + requestPresetOpen（usePresetStore）（C-W3-5）
 *
 * 参数注入（与 useAppCommands 的 actions 注入破环同模式）：selectSession/newSession
 * 是 useSidebar 实例方法（Sidebar 已实例化），由调用方传入避免重复实例化。
 */
import { getPlatform } from '@taiji/core'
import type { SearchDeps } from '@taiji/core'
import * as composerApi from '@taiji/core/transport/api/domains/composer'
import * as sessionApi from '@taiji/core/transport/api/domains/session'
import * as mockApi from '@taiji/core/transport/mock'
// SM-E2E-6：fileRead 必须经 @/api 门面（isMock 切换 mockApi.file / realFile）——直引 core real 域
// 会绕过 mock 切换，mock 层 file.read RPC 无 handler 挂 65s backstop，confirm 永不完成
import { file } from '@/api'
import { getChromeCaps } from '@/composables/effects/usePlatformChrome'
import { useCommandStore } from '@/composables/features/command/useCommandStore'
import { useFileTree } from '@/composables/features/file-tree/useFileTree'
import { useFileTreeStore } from '@/stores/fileTree'
import { usePanelStore } from '@/stores/panel'
import { useSidebarStore } from '@/stores/sidebar'
import { usePresetStore } from '@/stores/preset'
import { useArchiveView } from '@/composables/features/sidebar/useArchiveView'
import i18n from '@/i18n'

export interface SearchModalShellDeps { // oe-exempt:20261003:framework:类型契约先行——容器/编排/注册表契约层，D1 下游单元即为消费方
  selectSession: (id: string) => Promise<void>
  newSession: () => void
}

export function useSearchModalDeps(shell: SearchModalShellDeps): SearchDeps {
  const commandStore = useCommandStore()
  const sidebarStore = useSidebarStore()
  const presetStore = usePresetStore()
  const fileTreeStore = useFileTreeStore()

  // [tc-transport-consolidation D4-②] isMock 构建期常量：searchMock 引用点整体条件化——
  // 生产构建（VITE_MOCK 非 true）下 mockApi.search 属性引用随死分支 DCE，mock 模块链
  // 摇除（A7 探针门）；mock 构建下注入 core mock fixture（SearchPorts.searchMock 可选）。
  const isMock = import.meta.env.VITE_MOCK === 'true'

  return {
    ports: {
      isMock,
      isMac: getChromeCaps().shortcutGlyphs === 'mac',
      searchMock: isMock ? mockApi.search.query : undefined,
      fileRead: (path, sessionId) => file.read(path, sessionId).then(() => {}),
      fileCandidates: composerApi.getFileCandidates,
      // W4b 搜索迁移（设计 §3.3.1/§5-W4b）：session 源从 config.sessions 查询侧改吃
      // session.list 纯查询消息——**调用侧显式传 { surface:'sidebar' }**（不依赖无参
      // 默认语义：无参 = 全量是给抽屉/调试用的口径，搜索只要侧栏口径；btw 线不得进
      // 搜索结果）。端口形状不变（同一 port 换消息），search/search-jump 编排零改动。
      sessionList: () => sessionApi.listSessions({ surface: 'sidebar' }),
      // C-W3-2：SessionSelectPort 接收点归实现域（useSidebar().selectSession）
      selectSession: shell.selectSession,
      // 归档搜索源（config.archives 按需拉取）+ 归档跳转（openSummary = 归档列表行点击同路径）
      archiveList: sessionApi.listArchives,
      archiveJump: (archive) => useArchiveView().openSummary(archive),
      t: i18n.global.t,
    },
    commandStore,
    storage: getPlatform().storage,
    fileTree: {
      loadTree: (sid) => useFileTree().loadTree(sid),
      // 注入目标会话 = focusedSessionId（drawer 分区键同源——search-jump 返回 drawerTab:'detail'
      // 后打开的抽屉即它，注入分区与展示分区必然同区；W3 detail 展示态 per-session 化）
      selectFile: (path) => fileTreeStore.selectFile(usePanelStore().focusedSessionId, path),
    },
    appCommandActions: {
      newSession: shell.newSession,
      toggleSidebar: () => sidebarStore.toggleCollapsed(),
      requestPresetOpen: () => presetStore.requestOpen(),
    },
  }
}
