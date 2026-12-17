/**
 * dir-select —— 工作区目录选择 + OS 原生对话框编排（core 域迁移版，IF4）。
 *
 * [归位] 迁自 renderer composables/new-task/useNewTaskDirSelect.ts（160 行），语义逐条等价。
 * pickDirectory（lib/ipc Electron 直连，D8 收编）经 DirectoryPickerPort 注入；
 * workspaceApi/worktreeApi 经 WorkspaceApiPort 注入；useWorkspaceStore 经 WorkspaceStatePort 注入。
 *
 * 职责（§4.2，延迟 create 语义）：
 * - openDirPopover：landing→dir-popover（overlay 互斥：已开 branch-popover 先归 landing）。
 * - selectWorkspace：dir-popover 选已有 workspace（记 pendingCwd，不 create session）。
 * - openDirDialog：按连接模式分流（remote-host-parity F5）——远程→自绘目录浏览器
 *   （overlay 态 dir-browser，确认经 confirmDirBrowser 回流）；本地→pickDirectory 原样，
 *   选中记 pendingCwd；取消落回 dir-popover。
 *
 * 不含：状态机定义/转换表（在 flow-state）、分支操作（在 branch）、
 * 发送/创建 session 编排（在 flow）。
 *
 * 依赖方向：DirectoryPickerPort/WorkspaceApiPort/WorkspaceStatePort（注入）+ flow-state
 * （transition + openOverlay + refs）。core 零跨包 import。
 */
import { ref, watch } from 'vue'
import { transition, openOverlay, useNewTaskFlowState } from './flow-state'
import type {
  ConnectionModePort,
  DirectoryPickerPort,
  WorkspaceApiPort,
  WorkspaceMode,
  WorkspaceStatePort,
  WorktreeListReply,
} from './ports'

/**
 * @param deps dir-select 的外部依赖端口集（DirectoryPicker/WorkspaceApi/WorkspaceState
 *   + ConnectionMode/F6 分流登记回调）
 * @param currentCwd 当前 flow 的 cwd（chip 回灌判定：cwd 未变则 noop 仅关 popover）
 */
export function useNewTaskDirSelect(
  deps: {
    directoryPicker: DirectoryPickerPort
    workspaceApi: WorkspaceApiPort
    workspaceState: WorkspaceStatePort
    connectionMode: ConnectionModePort
    /** 远程目录浏览器确认路径登记（F6 record 分流白名单源；flow 单一入口实现注入） */
    markRemoteKnownCwd: (cwd: string) => void
  },
  currentCwd: () => string | null,
): {
  openDirPopover: () => void
  selectWorkspace: (cwd: string, opts?: { record?: boolean }) => Promise<void>
  openDirDialog: () => Promise<void>
  confirmDirBrowser: (cwd: string) => void
  openWorktreeModal: () => void
  isBare: ReturnType<typeof ref<boolean>>
  mode: ReturnType<typeof ref<WorkspaceMode>>
  worktreeItems: ReturnType<typeof ref<WorktreeListReply['items']>>
} {
  const { directoryPicker, workspaceApi, workspaceState, connectionMode, markRemoteKnownCwd } = deps
  const { state, pendingCwd } = useNewTaskFlowState()

  /**
   * isBare —— landing 态 bare workspace 检测结果（W2）。
   *
   * 旧实现 Landing.vue 读 gitInfo.isBare（依赖已绑定 session），延迟 create 架构下 landing 无 session
   * → gitInfo 恒 null → isBare 恒 false → 「新建 worktree」按钮永不显示。改由 pendingCwd 驱动：
   * watch pendingCwd 变化时调 workspaceApi.detect(cwd)（三态检测，runtime WorkspaceDetector；
   * mode === 'bare-workspace' 即 bare 命中），结果回填本 ref。pendingCwd=null 兜底 false（不调 RPC）。
   * 检测失败静默降级 false（不阻断选目录流程）。
   */
  const isBare = ref(false)
  /** workspace 三态模式（bare-workspace / plain-repo / not-repo）。pendingCwd 驱动。 */
  const mode = ref<WorkspaceMode>('not-repo')
  /** 当前 cwd 所在 workspace 的已有 worktree 列表。pendingCwd 驱动。 */
  const worktreeItems = ref<WorktreeListReply['items']>([])

  watch(
    () => currentCwd(),
    async (cwd) => {
      if (!cwd) {
        isBare.value = false
        mode.value = 'not-repo'
        worktreeItems.value = []
        return
      }
      // 并行加载 workspace detect + worktree list（独立数据源用 allSettled）
      const [detectResult, listResult] = await Promise.allSettled([
        workspaceApi.detect(cwd),
        workspaceApi.listWorktrees(cwd),
      ])
      if (detectResult.status === 'fulfilled') {
        mode.value = detectResult.value.mode
        isBare.value = detectResult.value.mode === 'bare-workspace'
      } else {
        mode.value = 'not-repo'
        isBare.value = false
      }
      // worktree.list 在非 bare repo 下可能失败（NOT_BARE_REPO），静默降级空列表
      worktreeItems.value =
        listResult.status === 'fulfilled' ? listResult.value.items : []
    },
    { immediate: true },
  )

  /**
   * landing→dir-popover（点 directory chip）。
   * overlay 互斥由 openOverlay 统一处理（已开任意 overlay 时先归 landing 再开 dir-popover）。
   */
  function openDirPopover(): void {
    openOverlay('dir-popover')
  }

  /**
   * openWorktreeModal —— 点「新建 worktree…」动作项打开 CreateWorktreeModal（W2 wave）。
   *
   * 来源态：dir-popover（DirSelectPopover 动作项）。overlay 互斥由 openOverlay 统一处理。
   * landing→worktree-modal 在 ALLOWED 表内合法，状态变更统一走检查表。
   * CreateWorktreeModal 由 Landing 按 state==='worktree-modal' 挂载，内部自管五态机。
   */
  function openWorktreeModal(): void {
    openOverlay('worktree-modal')
  }

  /**
   * selectWorkspace —— dir-popover 选已有 workspace（§4.2）。
   *
   * 延迟 create：选目录只记 pendingCwd（chip 回灌所见即所得），不 create session。
   * session 由首发提交 submitFirstMessage 创建。slash 浮层在 landing 态用 config.skills
   * 全局扫描结果（CommandPopover 双源），不再依赖预建 session 取真实命令。
   * - cwd 未变→noop（仅关 popover）
   * - cwd 变→记 pendingCwd + 关 popover
   *
   * @param opts.record 是否计入最近工作区 LRU（缺省 true）。固定入口（「默认会话」目录）
   *   传 false——固定入口恒显，record 进 LRU 反而挤占名额（用户裁决 2026-10-22）。
   */
  async function selectWorkspace(cwd: string, opts?: { record?: boolean }): Promise<void> {
    if (cwd === currentCwd()) {
      transition('landing') // dir-popover→landing（关 popover）
      return
    }
    pendingCwd.value = cwd
    transition('landing') // dir-popover→landing（关 popover，chip 回灌新 cwd）
    // 热更新最近工作区列表：选中后 record 写入 runtime，刷新后的 records 回补 store，
    // 下次打开 popover 即可见（无需重启）。失败静默降级（不阻断选目录流程）。
    if (opts?.record !== false) void workspaceState.record(cwd)
  }

  /**
   * openDirDialog —— 打开目录选择器（§4.2），按连接模式分流（remote-host-parity F5/F1）。
   *
   * 远程代理目标（快照 mode === 'remote-proxy'）：远程主机无 GUI 弹不出 native dialog，
   * 且 native dialog 构造上只能浏览客户端机器——改挂自绘 DirectoryBrowserDialog（overlay
   * 态 dir-browser，renderer 按 flow state 挂载；数据源 file.listDir；确认经
   * confirmDirBrowser 回流）。本地模式保持 pickDirectory 原样（体验最优路径不动）。
   *
   * 本地分支：延迟 create，选中目录只记 pendingCwd，不 create session（同 selectWorkspace
   * 语义）。选中→记 pendingCwd + landing；取消→落回 dir-popover（AC-5.3）。
   * E5 IPC 招错→落回 dir-popover + 向上抛（调用方接 toast，AC-5.6）。
   */
  async function openDirDialog(): Promise<void> {
    if (connectionMode.isRemoteProxy()) {
      // 远程分支：自绘目录浏览器（overlay 直转——与 dir-dialog 同源入口，不经 openOverlay）
      transition('dir-browser')
      return
    }
    transition('dir-dialog') // dir-popover→dir-dialog
    try {
      // defaultPath 候选 = 当前 cwd（chip 回灌值）。主进程 existsSync 检查：存在则定位到该目录，
      // 不存在（目录被删）则回退 ~。避免 macOS 原生 dialog 在记忆位置失效时回退到 Documents。
      const result = await directoryPicker.pickDirectory({
        defaultPath: currentCwd() ?? undefined,
      })
      if (result.canceled || !result.path) {
        transition('dir-popover') // 取消落回（AC-5.3）
        return
      }
      pendingCwd.value = result.path
      transition('landing') // dir-dialog→landing（chip 回灌新 cwd）
      // 热更新（同 selectWorkspace）：选中后 record 刷新列表，下次打开即可见
      void workspaceState.record(result.path)
    } catch (e) {
      // E5：IPC 招错 → 落回 dir-popover + 重抛（调用方显错 toast），不卡 dir-dialog
      transition('dir-popover')
      throw e
    }
  }

  /**
   * confirmDirBrowser —— 远程目录浏览器确认（remote-host-parity F1/F6，dir-browser 态出口）。
   *
   * 选中语义 = 当前所在目录（与 VS Code 打开文件夹一致，demo 基准）。延迟 create 同
   * selectWorkspace：只记 pendingCwd + 回 landing。确认路径先登记 remoteKnownCwd（F6
   * record 分流白名单——file.listDir 导航可达 = 主机确认存在），再经分流入口 record。
   *
   * 检查：仅 dir-browser 态生效（对话框仅在该态挂载，防御性）；同值 noop（关 overlay，
   * 对齐 selectWorkspace）。
   */
  function confirmDirBrowser(cwd: string): void {
    if (state.value !== 'dir-browser') return
    if (cwd === currentCwd()) {
      transition('landing') // 关浏览器（chip 已是当前值）
      return
    }
    markRemoteKnownCwd(cwd)
    pendingCwd.value = cwd
    transition('landing') // dir-browser→landing（chip 回灌新 cwd）
    // 热更新（同 selectWorkspace）：经 flow 单一分流入口，浏览器确认路径远程态必记录
    void workspaceState.record(cwd)
  }

  return {
    openDirPopover,
    selectWorkspace,
    openDirDialog,
    confirmDirBrowser,
    openWorktreeModal,
    isBare,
    mode,
    worktreeItems,
  }
}
