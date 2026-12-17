/**
 * useNewTaskFlow —— 新建任务流程编排（壳适配版，new-task-search 域 w5）。
 *
 * [归位] w2 core flow.ts 迁入 core 域后，本文件改写为壳：构造 NewTaskFlowDeps
 * （12 端口适配 renderer api/stores/composables，与旧实现逐条对齐）+ 模块级单例缓存
 * core useNewTaskFlow 实例。Landing.vue 与 useSidebar 都调本壳拿同一 core 实例
 * （core flow-state 是 core 包模块级单例，renderer 旧 useNewTaskFlowState 是 renderer 包
 * 模块级单例，两套互不相通——双状态机会断裂，故必须统一实例）。
 *
 * 端口适配映射（C-NT-2 / C-SS-2 / D8 裁决）：
 * - createSessionFlow：core domain/session createSessionFlow(ctx, input) 包一层
 *   （ctx 的 store/api/defaultCwd/onCwdFallback 由本壳组装）
 * - chat：useChat().send / sendBash（判真 `r !== false`；A 消费侧保稿依赖 false 语义）
 * - navigation：useSessionStore().activeId + usePanelStore().loadSession +
 *   useNavigationStore().push + useWorkspaceStore().defaultCwd
 * - toast：useToast().error / warning / info（info = 后台投递可发现性 F12）
 * - session：@/api session.remove（E 取消收尾删已建 session，best-effort）
 * - fileTree：useFileTree().loadTree + useFileTreeStore().selectFile
 * - t：i18n.global.t
 * - migrateImage：sessionApi.migrateImage
 * - launchConfig（U2d 接线）：preset store 数据基座 + usePiPresets().loadPresets 就绪源
 *   + settings 单例 getters + core KV 双源（lastUsedModel / 记忆表）——submit 侧
 *   resolveLaunchConfig 获得完整输入（preset 档透传恢复，D3 默认预设生效化）
 * - gitApi：@/api git domain（checkout/checkoutByCwd/createBranch）
 * - directoryPicker：lib/ipc pickDirectory
 * - workspaceApi：@/api workspace.detect + worktreeApi.list
 * - workspaceState：useWorkspaceStore().record
 *
 * 公共 API 兼容：useNewTaskFlow() 返回类型与旧版逐字段对齐（core flow 返回结构一致）；
 * resetNewTaskFlow / NewTaskFlowState / GitInfo 重导出改从 @taiji/core（旧消费方
 * 与测试 import 路径不变即获得 core 版）。
 */
import { session as sessionApi, git as gitApi, workspace as workspaceApi } from '@/api'
import { createSessionFlow, getSettingsStore, isRemoteProxyMode, useNewTaskFlow as useCoreNewTaskFlow } from '@taiji/core'
import type { CreateSessionFlowCtx, LaunchConfigPort } from '@taiji/core'
import { lookup as lookupRememberedLevel, lookupLastUsedModel } from '@taiji/core/domain/composer'
import { useSessionStore } from '@/stores/session'
import { useWorkspaceStore } from '@/stores/workspace'
import { useProjectStore } from '@/stores/project'
import { usePanelStore } from '@/stores/panel'
import { useNavigationStore } from '@/stores/navigation'
import { usePresetStore } from '@/stores/preset'
import { useChat } from '@/composables/features/chat/useChat'
import { usePiPresets } from '@/composables/features/settings/usePiPresets'
import { useFileTree } from '@/composables/features/file-tree/useFileTree'
import { useFileTreeStore } from '@/stores/fileTree'
import { useToast } from '@/composables/useToast'
import { worktreeApi } from '@taiji/core/transport/api/domains/worktree'
import { pickDirectory } from '@/lib/ipc'
import { buildSessionApiPort } from '@/api/session-api-port'
import i18n from '@/i18n'
// supportedLevelsOf：显示侧（composer-shell）与 submit 侧共用的唯一实现（F5，实现单源
// core new-task-search/supported-levels.ts，本目录 shim re-export——独立文件形态防
// composer 系列测试对本模块的整体 mock 波及 composer-shell 的 import 链）
import { supportedLevelsOf } from './supported-levels'

const t = i18n.global.t

// 重导出供既有 import 消费（types + reset 原从本模块导入，改从 core 获得）
export type { NewTaskFlowState, GitInfo } from '@taiji/core'
export { resetNewTaskFlow } from '@taiji/core'

/** 模块级单例（Landing 与 useSidebar 共享同一 core flow 实例）。 */
let cachedFlow: ReturnType<typeof useCoreNewTaskFlow> | null = null

/** 仅测试用：重置单例（pinia 重建后旧实例捕获的 store 引用失效，beforeEach 调；对齐 core reset 先例）。 */
function __resetNewTaskFlowForTesting(): void {
  cachedFlow = null
}

/** 测试后门命名空间（生产代码禁止消费，对齐 __testing 先例；MF-1-10 裸导出收编）。 */
export const __testing = { __resetNewTaskFlowForTesting }

/**
 * [U2d] LaunchConfigPort 壳适配——submit 侧 resolveLaunchConfig 的完整数据基座：
 * - preset 档：presetStore（presets / defaultPresetId；core 无镜像，接线前该档不可达）
 * - providers / defaultModel / getSupportedLevels：settings 单例（与显示链同源）
 * - lastUsedModel / 记忆表：core 域 KV 单例（经 composer barrel 别名导出读取）——
 *   getInput 返回值整体替换 core fallback 基座（flow.ts spread 语义），KV 字段缺失会
 *   使 lastUsed/memory 档在 submit 侧丢失、与显示链（直接 import）发散，必须覆盖
 * - ensureReady：loadPresets 拉最新 preset 数据（allSettled 收敛，失败回落默认不阻塞）
 */
function buildLaunchConfigPort(
  presetStore: ReturnType<typeof usePresetStore>,
  settings: ReturnType<typeof getSettingsStore>,
  loadPresets: () => Promise<void>,
): LaunchConfigPort {
  return {
    getInput: () => ({
      presets: presetStore.presets,
      defaultPresetId: presetStore.defaultPresetId || null,
      providers: settings.providers.value,
      defaultModel: settings.defaultModel.value,
      getSupportedLevels: (modelId) => supportedLevelsOf(modelId, settings.providers.value),
      lastUsedModel: lookupLastUsedModel(),
      getRememberedThinkingLevel: (modelId) => lookupRememberedLevel(modelId),
    }),
    ensureReady: () => loadPresets(),
  }
}

/**
 * 新建任务流程编排器（壳）。返回 core useNewTaskFlow 实例（单例缓存）。
 */
export function useNewTaskFlow() {
  if (cachedFlow) return cachedFlow
  const session = useSessionStore()
  const workspaceStore = useWorkspaceStore()
  const projectStore = useProjectStore()
  const panel = usePanelStore()
  const navigation = useNavigationStore()
  const chat = useChat()
  const { error: toastError, warning: toastWarning, info: toastInfo } = useToast()
  // [U2d] launch 配置解析数据源：preset store（presets/defaultPresetId）+ 惰性加载编排
  //（usePiPresets.loadPresets 内部 allSettled 永不 reject——E1/E4 收敛语义）+ settings
  // 单例（与显示链 composer-shell 同一 getSettingsStore，两链同源）
  const presetStore = usePresetStore()
  const { loadPresets } = usePiPresets()
  const settings = getSettingsStore()

  cachedFlow = useCoreNewTaskFlow({
    ports: {
      launchConfig: buildLaunchConfigPort(presetStore, settings, loadPresets),
      createSessionFlow: {
        // 会话创建编排（guard→cwd 兜底→label→create→INV-7 降级→appendSession→migrateImages）
        createSession: async (input) => {
          const ctx: CreateSessionFlowCtx = {
            // pinia useSessionStore cast——createSessionFlow 只调 store.appendSession
            // （方法调用，pinia proxy 方法调用正常），不碰 ref，故 cast 可行。
            store: session as unknown as CreateSessionFlowCtx['store'],
            api: buildSessionApiPort(),
            defaultCwd: workspaceStore.defaultCwd ?? '',
            // INV-7 cwd 降级比对（F7 重写后仅剩空串场景）：runtime 对显式路径不存在已改抛
            // cwd_not_found（零创建，经任务失败 toast 呈现），不再静默降级 homedir；
            // 降级回调只剩 E7 两空分支（'' = 未选目录且无 defaultCwd → 主目录），专属文案承接。
            onCwdFallback: () => toastError(t('composable.cwdFallbackToHome')),
          }
          // D14 语义修正（2026-08-04）：归属 project 经 input 透传——创建时归属当前
          // activeProject（与 cwd 无关，project 可跨目录）。默认项目不传（undefined = 未归类，
          // 读取侧统一兜底默认项目，不写 sidecar）。fork 路径不走 createSessionFlow
          //（useForkActions 直接 sessionApi.fork），fork 在 runtime 侧继承父归属。
          // landing 显式选择优先（用户裁决 2026-10-22 pending 语义）：flow.pendingProjectId
          // 非空时已由 core 经 input.projectId 透传（只影响本次创建，不切换侧栏锚定）；
          // null = 未显式选择，回落「当前 activeProject 归属」既有语义。
          const result = await createSessionFlow(ctx, {
            ...input,
            projectId:
              input.projectId ??
              (projectStore.isDefaultProject ? undefined : projectStore.activeProjectId),
          })
          return result
        },
      },
      chat: {
        send: (sid, segments) => chat.send(sid, segments),
        // [A 兼容形态] sendBash boolean 化过渡：r 为 boolean 后即真透传；当前 void→true
        // 即现状「不可知=当作已投递」语义（chat.send 已是 Promise<boolean> 直透传）
        sendBash: async (sid, command, excludeFromContext) => {
          const r: unknown = await chat.sendBash(sid, command, excludeFromContext)
          return r !== false
        },
      },
      navigation: {
        activePanelId: () => panel.activePanelId,
        loadPanel: (panelId, sid) => {
          if (!panelId) return // 无活跃 panel 时 noop（core 契约）
          panel.loadSession(panelId, sid)
        },
        clearActiveSession: () => {
          session.activeId = null
        },
        setActiveSession: (sid) => {
          session.activeId = sid
        },
        pushChat: (sid) => navigation.push({ view: 'chat', sessionId: sid }),
      },
      toast: {
        error: (msg) => toastError(msg),
        warning: (msg) => toastWarning(msg),
        info: (msg) => toastInfo(msg),
      },
      // [E] 取消收尾：删除本次提交已建的 session（防幽灵任务烧 token，best-effort）
      session: {
        remove: (sessionId: string) => sessionApi.remove(sessionId),
      },
      fileTree: {
        loadTree: (sid) => useFileTree().loadTree(sid),
        // 注入目标会话 = focusedSessionId（drawer 分区键同源——search-jump 返回 drawerTab:'detail'
        // 后打开的抽屉即它，注入分区与展示分区必然同区；W3 detail 展示态 per-session 化）
        selectFile: (path) => useFileTreeStore().selectFile(usePanelStore().focusedSessionId, path),
      },
      t,
      migrateImage: {
        migrateImage: (p) => sessionApi.migrateImage(p),
      },
    },
    gitApi: {
      checkout: (sid, name) => gitApi.checkout(sid, name),
      checkoutByCwd: (cwd, name) => gitApi.checkoutByCwd(cwd, name),
      createBranch: (sid, name) => gitApi.createBranch(sid, name),
    },
    directoryPicker: {
      pickDirectory: (p) => pickDirectory(p),
    },
    workspaceApi: {
      detect: (cwd) => workspaceApi.detect(cwd),
      listWorktrees: (cwd) => worktreeApi.list(cwd),
    },
    workspaceState: {
      record: (cwd) => workspaceStore.record(cwd),
    },
    // remote-host-parity E19/F5：连接模式判据端口（快照 mode === 'remote-proxy'，core 单一读口）。
    // dir-select openDirDialog 分流 + flow record 分流均经此端口消费，协议字段零改动。
    connectionMode: {
      isRemoteProxy: () => isRemoteProxyMode(),
    },
  })
  return cachedFlow
}
