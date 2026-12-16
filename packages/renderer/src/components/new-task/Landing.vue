<script setup lang="ts">
import { computed, onMounted, onUnmounted, provide, watch } from 'vue'
/**
 * Landing.vue —— 新建任务落地空态（#2，spec §3.1 / §4.5）。
 *
 * 渲染条件由 Panel 控制（messageCount===0 && !isGenerating）。本组件是 presentational：
 * 接 props（cwd/branch/error 态）+ emit 动作（open-dir/open-branch/retry），不直接耦合状态机。
 * Panel（容器）把 emit 接到 useNewTaskFlow / useSidebar.retryHistory。
 *
 * UC-7 检查（AC-2.2）：gitBranch 为空（非 git 目录）→ branch chip 隐藏。
 * NFR④#2 AC-2.6：historyError=true → 显重试按钮，不永久卡住。
 * 首次启动延迟 create（AC-1.7）：currentCwd 为空 → directory chip 显「选择目录」空态。
 *
 * [w5 壳接线] 5 个跨端组件 + dirNameOf 从 @taiji/ui import（w4 迁入）；
 * NewTaskDeps（12 字段壳适配）经 useNewTaskDeps() 构造 + provide NewTaskDepsKey，
 * ui 组件经 inject 消费（C-W4-1）；flow = deps.flow（core useNewTaskFlow 单例，
 * 与 useSidebar 共享——双状态机断裂防护）。
 */

import { useI18n } from 'vue-i18n'
// 快照 mode 消费 helper（remote-host-parity E19/F5 模式分流判据；core 单一读口）
import { isRemoteProxyMode } from '@taiji/core'
import { Folder, GitFork, LoaderCircle, RefreshCw } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  DirSelectPopover,
  BranchSelectPopover,
  CreateBranchModal,
  CreateWorktreeModal,
  PresetSelectChip,
  ProjectSelectChip,
  NewTaskDepsKey,
  dirNameOf,
} from '@taiji/ui'
import Composer from '@/components/panel/Composer.vue'
import { useNewTaskDeps } from '@/composables/features/new-task/useNewTaskDeps'
import DirectoryBrowserDialog from './DirectoryBrowserDialog.vue'
import { useLandingPresetDisplay } from './useLandingPresetDisplay'

const props = withDefaults(
  defineProps<{
    /** 绑定的 session id（首次启动延迟 create 时为 null） */
    sessionId: string | null
    /** 当前 cwd（chip 回灌；null/空 → 首次启动空态文案） */
    currentCwd?: string | null
    /** 当前分支名（空 → 非 git 目录，branch chip 隐藏，AC-2.2） */
    gitBranch?: string | null
    /** getHistory 加载失败 → 显重试按钮（AC-2.6） */
    historyError?: boolean
  }>(),
  { currentCwd: null, gitBranch: null, historyError: false },
)

const emit = defineEmits<{
  (e: 'open-dir'): void
  (e: 'open-branch'): void
  (e: 'retry'): void
}>()

const { t } = useI18n()
// [w5] deps 组装 + provide NewTaskDepsKey（ui 组件经 inject 消费）；flow = deps.flow
const deps = useNewTaskDeps()
provide(NewTaskDepsKey, deps)
const flow = deps.flow
const toastError = deps.toast.error
const { modeName, modeHasReplace, modeReplaceHint, isNonDefaultPreset } = useLandingPresetDisplay(deps, flow)

/** [D9] landing 输入卡固定窄宽：根元素局部覆写全局令牌 --content-max-w（demo 阅读列形态
 *  min(720px, 100%)——窄容器自动让位满宽）。main-area 恒把该令牌覆写为 100%
 *  （useDrawerSplitWidth），全局封顶在此被解除——landing 内容列不加本覆写会被撑满；
 *  覆写手段与 main-area 的 100% 覆写同族（局部覆写全局令牌，不新造机制/令牌）。 */
const LANDING_CONTENT_MAX_W = 'min(720px, 100%)'

/**
 * [perf-landing 跳转先行] 首发提交飞行中（flow.isInflight = createInFlight，submitFirstMessage
 * 入口同步置位）→ 立即离开 landing 内容态（问候语 + chip 行 + composer 卡片 v-show 隐藏），
 * 展示创建中过渡视图。session.create 本体（pi 子进程 spawn + boot，实测 warm ~1.6s /
 * cold ~4.2s，pi 是外部二进制不可改）串行阻塞跳转是原「卡 landing 页」根因——真实 session
 * 页最早只能在 create 返回后渲染（id 权威来自 pi getState），但用户感知的「点击无反应」
 * 由本过渡视图消除：点击同帧离开 landing，create 完成后无缝落入新 session 页。
 *
 * 隐藏用 v-show 而非 v-if：Composer 必须全程挂载——create 失败时 sendLandingFirstMessage
 * 的 catch 调 restoreSegments 回滚草稿，写目标是本实例的 inputRef；v-if 卸载会令回滚写进
 * 已卸载实例 → 输入丢失（[form-hang-fix] 同族教训）。Landing 自身也不卸载（D4 卸载检查
 * 会 cancelFlow 杀掉在途 create），过渡完全发生在组件内部。
 */
const isCreating = computed(() => flow.isInflight.value)
/** [E] 「正在取消…」态（abandonSubmit 置位）：hint 替换 + 取消按钮 disabled；过渡视图保持到 create settle */
const isCancelling = computed(() => flow.isSubmitAbandoned?.value ?? false)
/** [E] 创建中取消：置 abandoned（flow 在 submitFirstMessage 出口收尾：不投递 + 删已建 session + 归还草稿） */
function onCancelCreate(): void {
  flow.abandonSubmit()
}

/**
 * onOpenDirDialog — 打开 OS 目录选择器（AC-5.6 异常反馈）。
 *
 * flow.openDirDialog 的 IPC 招错时 toast 提示用户（不再变 unhandled rejection）。
 * 模板不能内联 flow.openDirDialog()：那样返回的 Promise 无人 catch，reject 变 unhandled rejection。
 */
function onOpenDirDialog(): void {
  flow.openDirDialog().catch((e: unknown) => {
    const reason = e instanceof Error ? e.message : String(e)
    toastError(t('newTask.landing.dirSelectorFailed', { reason }))
  })
}
// landing 态 session 真源是 NewTaskFlow（selectWorkspace/openDirDialog create 的 session 不经
// useSidebar，panel leaf.sessionId 滞后）。优先 flow 真源，props 作 fallback（常态新建两者一致）。
// 前两者都 null（真 landing 态）时 composerSid 为 null——CommandPopover 走 skills fallback
// （settingsStore 全局 skills + projectSkills），不再依赖公共 session pi 命令（W3 已移除公共 session）。
const composerSid = computed(() => flow.currentSessionId.value ?? props.sessionId)
const cwd = computed(() => flow.currentCwd.value ?? props.currentCwd)

/**
 * landing 态进入保障 + cwd 同步：
 * app 启动 / 空 session 时 Panel 因 !sessionId 渲染 Landing，但 flow.state 可能还是 idle
 * （未走 startFlow）→ presetCwd 不执行（要求 state=landing）→ cwd 未同步 → mode 恒 not-repo →
 * Git chip 不显示 + 点 chip 时 idle→branch-popover 非法转换报错。
 * startFlow 幂等（已 landing 不翻 state，只刷新 cwd），idle 态调它会 idle→landing + presetCwd。
 */
onMounted(() => {
  if (flow.state.value !== 'landing') {
    flow.startFlow(props.currentCwd ?? undefined)
  } else if (!flow.currentCwd.value && props.currentCwd) {
    flow.presetCwd(props.currentCwd)
  }
})
/**
 * [D4 卸载检查] Landing 是 landing/overlay 态的唯一承接视图，卸载即终结：
 * 封死「视图消失、状态漂留」的残留路径（flow.state 是 core 模块级单例，视图卸载后
 * 若停留 landing/overlay，无任何承接者能终结它——本检查即 D4 的
 * 出口兜底层）。限定 isActive（landing/overlay 活跃态）才 cancel：正常首发
 * （completed）与切换（cancelled，selectSession 检查已 cancel）路径下卸载时已非活跃，
 * 检查 noop，不产生非法转换。
 *
 * [不变式] Landing 全仓唯一挂载点 = Panel.vue 的 landing 分支（多面板 split 拓扑
 * 已于 2026-07-24 删除），由 landing.test.ts 静态断言锁定。若未来重新引入多挂载点
 * 拓扑，「卸载即 cancel」会误杀其他挂载点正在编辑的草稿（flow 是单例，跨实例协调
 * 不能靠组件实例变量）——本处卸载语义必须先重新设计。
 */
onUnmounted(() => {
  if (flow.isActive.value) flow.cancelFlow()
})
watch(() => props.currentCwd, (newCwd) => {
  if (!flow.currentCwd.value && newCwd) {
    flow.presetCwd(newCwd)
  }
})
/**
 * 当前分支名（Git chip 显示）。flow.gitInfo 现已合并 landing 态数据源
 *（useNewTaskFlow 从 dirSelect.worktreeItems HEAD 项派生），无需组件层再查 worktreeItems。
 */
const branch = computed(() => flow.gitInfo.value?.branch ?? props.gitBranch ?? null)
/** 是否为 git 仓库目录（Git chip 可见性检查，pendingCwd 驱动的 workspace.detect 三态）。 */
const isGitRepo = computed(() => flow.mode?.value !== 'not-repo')

/** directory chip 文案：有 cwd 显示目录名，否则首次启动空态（AC-1.7） */
const dirLabel = computed(() => {
  const c = cwd.value
  if (!c) return t('newTask.landing.selectDir')
  // 取末段目录名（dirNameOf 收敛到 logic/path SSOT，与 PanelHeader mono cwd 风格一致）
  return dirNameOf(c)
})

/** 时段问候语前缀（spec §3.1「上午好呀/下午好呀/晚上好呀」） */
// 时段分界：<12 上午，<18 下午，否则晚上（24h 制）
const HOUR_NOON = 12
const HOUR_EVENING = 18
const greetingPrefix = computed(() => {
  const h = new Date().getHours()
  if (h < HOUR_NOON) return t('app.greetingMorning')
  if (h < HOUR_EVENING) return t('app.greetingAfternoon')
  return t('app.greetingEvening')
})
const isDirOpen = computed({
  get: () => flow.state.value === 'dir-popover',
  set: (v) => { if (!v) flow.closeOverlay(); else flow.openDirPopover() },
})
const isBranchOpen = computed({
  get: () => flow.state.value === 'branch-popover',
  set: (v) => { if (!v) flow.closeOverlay(); else flow.openBranchPopover() },
})
/** preset popover 展开绑定（preset 互斥 wave）：与 dir/branch 同模式共享 flow 单实例状态机互斥 */
const isPresetOpen = computed({
  get: () => flow.state.value === 'preset-popover',
  set: (v) => { if (!v) flow.closeOverlay(); else flow.openPresetPopover() },
})
/** project popover 展开绑定（归属项目选择 wave）：与 dir/branch/preset 同模式共享 flow 单实例状态机互斥 */
const isProjectOpen = computed({
  get: () => flow.state.value === 'project-popover',
  set: (v) => { if (!v) flow.closeOverlay(); else flow.openProjectPopover() },
})
/** 创建分支 modal 渲染绑定（#7）：state===branch-modal 时挂载 CreateBranchModal（Dialog teleport 到 body） */
const isBranchModalOpen = computed(() => flow.state.value === 'branch-modal')

/**
 * 远程目录浏览器渲染绑定（remote-host-parity F1/F5）：state===dir-browser 时挂载
 * DirectoryBrowserDialog（远程模式「打开文件夹」自绘替换；本地模式不挂载）。remoteLabel
 * 同源读快照 mode 消费 helper——DirSelectPopover 动作项文案随模式切换（demo「浏览主机…」）。
 */
const isDirBrowserOpen = computed(() => flow.state.value === 'dir-browser')
const isRemoteMode = computed(() => isRemoteProxyMode())

/**
 * 创建 worktree modal 渲染绑定（W2 wave）：state===worktree-modal 时挂载 CreateWorktreeModal。
 * BranchSelectPopover Worktree tab 点「新建 worktree…」→ flow.openCreateWorktree → state=worktree-modal。
 */
const isWorktreeModalOpen = computed(() => flow.state.value === 'worktree-modal')

/** 当前 cwd 所在 workspace 的已有 worktree 列表（BranchSelectPopover Worktree tab 数据源）。 */
const worktreeItems = computed(() => flow.worktreeItems?.value ?? [])

function onSelectWorkspace(payload: { cwd: string }): void {
  flow.selectWorkspace(payload.cwd)
}
/**
 * onDirBrowserConfirm —— 远程目录浏览器确认出口（remote-host-parity F1/F6）：
 * flow.confirmDirBrowser 写 pendingCwd + 回 landing + 经分流入口 record（浏览器确认路径
 * 远程态必记录）。对话框自身不关（overlay 归 flow 状态机收口，与 CreateWorktreeModal 同律）。
 */
function onDirBrowserConfirm(payload: { cwd: string }): void {
  flow.confirmDirBrowser(payload.cwd)
}
/**
 * onSelectDefaultSession — 「默认会话」固定入口（用户裁决 2026-10-22）：选定 runtime 下发的
 * 默认会话目录，且不计入最近工作区 LRU（record:false——固定入口恒显，record 反而挤占名额）。
 */
function onSelectDefaultSession(): void {
  const dir = deps.defaultSessionDir.value
  if (!dir) return
  flow.selectWorkspace(dir, { record: false })
}
function onSelectBranch(payload: { name: string }): void {
  flow.selectBranch(payload.name)
}
/**
 * worktree 创建成功（CreateWorktreeModal emit success）：创建成功即回灌新 worktree cwd
 * （chip 同刻切换），不关 overlay——modal 成功屏自行展示后 emit close（或用户提前关），
 * 统一走 closeOverlay 回 landing。
 * [HISTORICAL] 旧链路：success emit 挂在 modal 的 2s 展示定时器上，窗口内关 modal
 * → 卸载清 timer → 切换静默丢失（chip 留旧目录，首发 create 也落旧目录）。
 */
function onWorktreeCreated(payload: { cwd: string }): void {
  flow.adoptWorktreeCwd(payload.cwd)
}
/**
 * exists 态「直接开始」（CreateWorktreeModal emit use-existing）：
 * 选定 worktree 的 cwd（chip 回灌）+ 关 overlay 回 landing（无成功屏，直接切换）。
 */
function onWorktreeActivated(payload: { cwd: string }): void {
  flow.selectWorkspace(payload.cwd)
  flow.closeOverlay()
}

/**
 * selectWorktree —— 选择已有 worktree，切换到该 worktree 的 cwd。
 * 语义同 selectWorkspace（记 pendingCwd + 关 popover），路径来源为 worktree item.path。
 */
function onSelectWorktree(payload: { path: string }): void {
  flow.selectWorkspace(payload.path)
  flow.closeOverlay()
}
function onRetry(): void {
  emit('retry')
}
/**
 * onPresetSelect — PresetSelectChip emit select 的接收点（B6 透传链路修复）。
 *
 * 用户在 landing 态真实点击选预设（非默认回显）→ 写 flow.pendingPreset（对齐 pendingCwd/pendingModel
 * 范式），submitFirstMessage create session 时透传 sessionApi.create。Composer.onSend 不再
 * 直接读 store.selectedPresetId（已删除第二真源），统一经 flow 单一真源。
 */
function onPresetSelect(payload: { presetId: string }): void {
  flow.setPendingPreset(payload.presetId)
}
/**
 * onProjectSelect — ProjectSelectChip emit select 的接收点（对齐 onPresetSelect 范式）。
 * 用户在 landing 态真实点击选归属项目 → 写经 flow.setPendingProject（pending 语义：只影响本次
 * 创建，不切换侧栏锚定），submitFirstMessage create session 时经 input.projectId 透传。
 */
function onProjectSelect(payload: { projectId: string }): void {
  flow.setPendingProject(payload.projectId)
}
</script>

<template>
  <div
    data-testid="new-task-landing"
    class="relative flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-hidden p-6"
    :style="{ '--content-max-w': LANDING_CONTENT_MAX_W }"
  >

    <!-- [perf-landing 跳转先行] 创建中过渡视图：点击发送后同帧出现（isInflight 入口同步置位），
         替换问候语/composer 内容态；create 完成后 Panel 切 conversation 分支，本视图随 Landing
         一并卸载。失败时 isInflight 复位 → 内容态回显 + restoreSegments 已回滚草稿。
         [E] 取消按钮：abandonSubmit 置 abandoned → 「正在取消…」态（disabled 防重入），
         过渡视图保持到 create settle（防 create 仍在途时重发造成并发双 create）。 -->
    <div
      v-if="isCreating"
      data-testid="new-task-creating"
      class="z-10 flex flex-col items-center gap-3"
      role="status"
    >
      <LoaderCircle class="size-6 animate-spin text-neutral-mid" />
      <p class="text-[length:var(--text-sm)] text-neutral-mid">
        {{ isCancelling ? t('newTask.creating.cancellingHint') : t('newTask.creating.hint') }}
      </p>
      <Button
        data-testid="new-task-cancel-create"
        variant="ghost"
        class="h-auto gap-1.5 px-3 py-1.5 text-[length:var(--text-xs)] text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg disabled:pointer-events-none disabled:opacity-50"
        :disabled="isCancelling"
        @click="onCancelCreate"
      >
        {{ t('common.cancel') }}
      </Button>
    </div>

    <!-- landing 内容态（问候语 + chip 行 + composer 卡片）：创建中 v-show 隐藏（保挂载）。
         display:contents 包裹层——子元素仍作为根 flex 的直接项参与 gap/居中布局，
         v-show 切 display:none/'' 不改变原有布局（若用普通 div 包裹会多一层 flex item 断 gap）。 -->
    <div v-show="!isCreating" class="contents">

    <!-- 问候语（22px / --fg，spec §3.1；字重 demo 为 650 无独立档，归展示级 bold 档）；
         landing-cascade 首项（级联入场见文件尾 scoped 注释） -->
    <h1 class="landing-cascade-greet z-10 text-center text-[22px] font-bold text-neutral-fg">
      {{ greetingPrefix }}，{{ t('app.greetingPrompt') }}
    </h1>

    <!-- getHistory 失败重试出口（AC-2.6，不永久卡住） -->
    <Button
      v-if="historyError"
      data-testid="retry-history"
      variant="secondary"
      class="z-10 h-auto gap-1.5 px-3 py-1.5 text-[length:var(--text-xs)] text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg [&_svg]:size-3.5"
      @click="onRetry"
    >
      <RefreshCw class="shrink-0" />
      {{ t('newTask.landing.retryHistory') }}
    </Button>

    <!-- composer 卡片（variant=landing：根元素覆写 --content-max-w=720px 后本注释描述的
         「720px 居中窄卡」真实生效（ui-signal-density D9）——此前 main-area 恒 100% 覆写
         使该形态从未生效。--bg-input + --border + --radius-lg）。
         spec §3.1：chip 是 composer 卡片顶部元信息行，非悬空 → 经 #meta-row slot 注入。
         landing 态 session 真源用 flow（composerSid），props 作 fallback。 -->
    <Composer variant="landing" :session-id="composerSid" class="landing-cascade-composer">
      <template #meta-row>
        <!-- 首行四 chip（目录 ｜ 分支 ｜ 模式 ｜ 归属项目；设计 §7.4 + 归属项目选择 2026-10-22）：
             容器 nowrap + overflow-hidden，各 chip min-w-0；截断优先级 = 目录截断(110px) →
             分支截断(76px) → 分支退化为图标（纯 CSS flex-shrink，分支 shrink-[8] 先于模式/项目
             收缩）→ 模式退化为纯图标（PresetSelectChip 内部实测自适应，颜色即状态）→
             项目名截断(110px)。 -->
        <div class="flex min-w-0 flex-nowrap items-center gap-2 overflow-hidden px-2.5 pt-2.5">
          <Popover v-model:open="isDirOpen">
            <PopoverTrigger as-child>
              <Button
                data-testid="chip-directory"
                variant="ghost"
                class="h-auto min-h-6 min-w-0 shrink-0 gap-1.5 rounded-sm px-2 py-[3px] font-normal text-[length:var(--text-xs)] text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg [&_svg]:size-3.5"
                :class="{ '!text-accent': !cwd }"
              >
                <Folder class="shrink-0" />
                <span class="max-w-[110px] truncate font-mono">{{ dirLabel }}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" :side-offset="10" :collision-padding="8" class="w-[320px] p-0">
              <DirSelectPopover
                :current-cwd="currentCwd ?? null"
                :remote="isRemoteMode"
                @select="onSelectWorkspace"
                @select-default="onSelectDefaultSession"
                @open-dir-dialog="onOpenDirDialog"
                @close="flow.closeOverlay()"
              />
            </PopoverContent>
          </Popover>
          <span v-if="isGitRepo" aria-hidden="true" class="h-3.5 w-px shrink-0 bg-border" />
          <Popover v-if="isGitRepo" v-model:open="isBranchOpen">
            <PopoverTrigger as-child>
              <Button
                data-testid="chip-branch"
                variant="ghost"
                class="h-auto min-h-6 min-w-0 shrink-[8] gap-1.5 rounded-sm px-2 py-[3px] font-normal text-[length:var(--text-xs)] text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg [&_svg]:size-3.5"
              >
                <GitFork class="shrink-0" />
                <span class="max-w-[76px] min-w-0 truncate font-mono">{{ branch || t('newTask.landing.gitRepo') }}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" :side-offset="10" :collision-padding="8" class="w-[420px] p-0">
              <BranchSelectPopover
                :mode="flow.mode?.value === 'bare-workspace' ? 'bare-workspace' : 'plain-repo'"
                :cwd="cwd ?? ''"
                :current-branch="branch"
                :worktree-items="worktreeItems"
                @select="onSelectBranch"
                @open-branch-modal="flow.openBranchModal()"
                @select-worktree="onSelectWorktree"
                @create-worktree="flow.openCreateWorktree()"
                @close="flow.closeOverlay()"
              />
            </PopoverContent>
          </Popover>
          <span aria-hidden="true" class="h-3.5 w-px shrink-0 bg-border" />
          <PresetSelectChip
            :session-id="composerSid"
            :launch-preset-id="flow.currentSession.value?.launchPresetId"
            :accent="isNonDefaultPreset"
            :mode-name="modeName"
            :has-replace-prompt="modeHasReplace"
            :replace-hint="modeReplaceHint"
            v-model:preset-open="isPresetOpen"
            @select="onPresetSelect"
          />
          <ProjectSelectChip
            :session-id="composerSid"
            :project-id="flow.currentSession.value?.projectId"
            v-model:project-open="isProjectOpen"
            @select="onProjectSelect"
          />
        </div>
      </template>
    </Composer>

    <!-- 创建分支 modal（#7）：BranchSelectPopover emit open-branch-modal → openBranchModal → state=branch-modal → 渲染。modal 内 Esc/提交失败留 modal（D-7）。 -->
    <CreateBranchModal v-if="isBranchModalOpen" />

    <!-- 创建 worktree modal（W2 wave）：BranchSelectPopover emit create-worktree → openCreateWorktree →
         state=worktree-modal → 渲染。modal 内五态自管；success → adoptWorktreeCwd（chip 同刻切换，
         不关 overlay）；close（2s 定时器/用户关）→ closeOverlay 回 landing；
         use-existing → selectWorkspace + closeOverlay（无成功屏直接切换）。 -->
    <CreateWorktreeModal
      v-if="isWorktreeModalOpen"
      @close="flow.closeOverlay()"
      @success="onWorktreeCreated"
      @use-existing="onWorktreeActivated"
    />

    <!-- 远程目录浏览器（remote-host-parity F1）：state=dir-browser 时挂载；确认 →
         confirmDirBrowser（写 pendingCwd + record 分流），取消/Esc/点外 → closeOverlay 回 landing -->
    <DirectoryBrowserDialog
      v-if="isDirBrowserOpen"
      :initial-path="flow.currentCwd.value ?? undefined"
      @confirm="onDirBrowserConfirm"
      @cancel="flow.closeOverlay()"
    />
    </div><!-- /v-show 内容态（display:contents 包裹） -->
  </div>
</template>

<style scoped>
/* 首屏级联入场（demo shell/chat spec 裁决 9A 可落部分）：问候语 → composer 卡片依次淡入上浮
   （位移 10px、软缓出，参数 = demo unpacked.css 空态入场段实装：300ms/项、次项延迟 100ms——
   spec 文本「260ms/步进 40ms」与 demo 实装 CSS 有口径漂移，视觉权威按 demo 实装取值，
   漂移已登记 shell 域对齐报告）。示例/最近会话分区 real 无对应产品功能（chat 域已登记不造）。
   挂载即播一次（CSS 动画随挂载播、无循环；创建失败回显不重播）；no-preference 包裹 =
   prefers-reduced-motion 用户直接满态呈现（无动画无位移）。 */
@media (prefers-reduced-motion: no-preference) {
  .landing-cascade-greet {
    animation: landing-cascade-in 300ms var(--ease-out-soft) both;
  }
  .landing-cascade-composer {
    animation: landing-cascade-in 300ms var(--ease-out-soft) 100ms both;
  }
}
@keyframes landing-cascade-in {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
}
</style>
