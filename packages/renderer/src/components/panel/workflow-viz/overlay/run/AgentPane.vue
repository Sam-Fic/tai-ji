<!--
  AgentPane —— 右侧 Agent 对话栏（overlay v2 重构，spec §4.6 / design F9）。

  布局（demo-v2 .agent-pane 同构）：实例页主体 = 左（DAG/明细，flex-1）+ 右（本栏）；
  未打开时 DAG 全宽（本栏 width:0），打开时本栏为固定宽列
  clamp(400px, 40%, 640px) 推开 DAG（flex 重排一次，无宽度过渡——仅内层
  transform/opacity 入场）；窄屏 ≤900 覆盖主体全宽、经头尾收起钮收起。

  状态边界（api.md「挂点」节契约）：tab 集/激活/开合全部读 core workspace
  `agentByRun[runId]`（per-run 独立——切 run 再回保留；收起不清 tab 集），写入只经
  core 转移函数 openAgentTab/closeAgentTab/toggleAgentPanel；本组件零本地 tab 状态。
  非激活 run 不挂载：本组件由实例页容器承载，实例页随激活 run tab 挂载（壳层 :key），
  切 run = 整页卸载 = 对话订阅随 AgentTabContent onUnmounted 停止；收起/切 tab =
  内容 v-if 卸载，同一构造性。

  复用边界（design E28 硬约束）：tab 内容直接复用 AgentTabContent（meta 条 +
  MessageStream `subagent:<mainSid>:<memberSubagentId>` 三段式管线 + 错误态/重试），
  本组件零对话流渲染、零拉取编排，只承担 tab 集/激活展示与转移调用。
  字号口径：新增 chrome 正文/tab 13px（--text-sm），元数据 12px（--text-xs）。
-->
<template>
  <aside
    v-if="run !== null"
    class="relative flex shrink-0 flex-col overflow-hidden bg-surface"
    :class="open
      ? 'w-[clamp(400px,40%,640px)] border-l [border-left-color:var(--hairline)] max-[900px]:absolute max-[900px]:inset-y-0 max-[900px]:right-0 max-[900px]:z-[5] max-[900px]:w-full'
      : 'w-0 border-l border-transparent'"
    data-testid="agent-pane"
    :aria-label="t('panel.workflowViz.agentPaneAriaLabel')"
    :aria-hidden="!open"
    :inert="!open"
  >
    <Transition appear name="agent-inner">
      <div v-if="open" class="flex min-h-0 min-w-0 flex-1 flex-col">
        <!-- 实例 tab 条（状态点 + basename + 独立关闭钮；横向滚动）+ 收起钮 -->
        <div class="flex shrink-0 items-center gap-0.5 border-b border-hairline pr-1.5">
          <div
            v-if="tabs.length > 0"
            class="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto px-2 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            role="tablist"
            :aria-label="t('panel.workflowViz.agentTabsAriaLabel')"
            data-testid="agent-tabs"
          >
            <div
              v-for="tabId of tabs"
              :key="tabId"
              role="presentation"
              class="flex shrink-0 items-center rounded-sm border py-0.5 pl-1.5 pr-[3px]"
              :class="tabId === activeId
                ? 'border-border-strong bg-surface-hover text-neutral-fg'
                : 'border-transparent text-neutral-mid hover:bg-surface-hover hover:text-neutral-fg'"
            >
              <div
                role="tab"
                :aria-selected="tabId === activeId ? 'true' : 'false'"
                :tabindex="tabId === activeId ? 0 : -1"
                class="flex max-w-44 min-w-0 cursor-pointer select-none items-center gap-1.5 px-1 py-0.5 text-[length:var(--text-sm)]"
                :data-testid="`agent-tab-${tabId}`"
                :title="tabTitle(tabId)"
                @click="activate(tabId)"
                @keydown.enter.prevent="activate(tabId)"
                @keydown.space.prevent="activate(tabId)"
              >
                <span class="size-1.5 shrink-0 rounded-full" :class="tabDotClass(tabId)" aria-hidden="true" />
                <span class="min-w-0 truncate">{{ tabTitle(tabId) }}</span>
              </div>
              <Button
                variant="ghost"
                size="icon"
                class="size-5 shrink-0 rounded-[var(--radius-xs)] p-0 text-neutral-dim hover:bg-danger-soft hover:text-danger"
                :title="t('panel.sideDrawer.close')"
                :data-testid="`agent-tab-close-${tabId}`"
                @click="closeTab(tabId)"
              >
                <X class="size-3" stroke-width="1.8" />
              </Button>
            </div>
          </div>
          <Button
            variant="ghost"
            size="icon"
            class="ml-auto size-6 shrink-0 text-neutral-dim hover:text-neutral-fg"
            :title="t('panel.workflowViz.agentPaneCollapse')"
            data-testid="agent-pane-collapse"
            @click="collapse()"
          >
            <ChevronRight class="size-3.5" />
          </Button>
        </div>

        <!-- 激活 tab 内容（AgentTabContent 复用；:key 切 tab 重挂——对话流数据在 chatStore
             虚拟分区，重挂不丢；卸载即停流式订阅，关面板/切 tab 同一构造性） -->
        <AgentTabContent
          v-if="activeCall !== undefined"
          :key="activeCall.id"
          :session-id="sessionId"
          :call="activeCall"
          :run-status="run.status"
          class="min-h-0"
        />
      </div>
    </Transition>
  </aside>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight, X } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import AgentTabContent from '../../panel/AgentTabContent.vue'
import { displayAgentName, subagentVirtualId, type WorkflowAgentCall, type WorkflowRunRecord } from '@taiji/shared'
import { closeAgentTab, getWorkspaceState, openAgentTab, shortId, toggleAgentPanel } from '@taiji/core/domain/overlay'

const props = defineProps<{
  /** 归属 session（三段式虚拟 id 的命名空间中段——overlay 绑定发起 session）。 */
  sessionId: string
  /** 归属 runId（core workspace agentByRun 分区键；null = 实例页未就绪，不渲染）。 */
  runId: string | null
  /** 当前 run 记录（null = 记录未就绪，不渲染——call 反查数据源）。 */
  run: WorkflowRunRecord | null
}>()

const { t } = useI18n()

// ── core workspace per-run 右栏状态（读 = getWorkspaceState 直读；写 = 转移函数）────

/** per-run 右栏状态条目（未开过 = undefined——open/tabs/activeId 全部按缺省派生）。 */
const entry = computed(() => (props.runId === null ? undefined : getWorkspaceState().agentByRun[props.runId]))
const open = computed(() => entry.value?.open === true)
const tabs = computed(() => entry.value?.tabs ?? [])
const activeId = computed(() => entry.value?.activeId ?? null)

// ── tab ↔ call 反查（tabId = subagent:<mainSid>:<memberSubagentId> 三段式虚拟 id）────

/** tabId → call（memberSubagentId 反查；记录更新后 call 换引用，每次现查保持最新投影）。 */
function callOfTab(tabId: string): WorkflowAgentCall | undefined {
  const run = props.run
  if (run === null) return undefined
  return run.agentCalls.find((c) => c.memberSubagentId !== undefined && subagentVirtualId(props.sessionId, c.memberSubagentId) === tabId)
}

const activeCall = computed<WorkflowAgentCall | undefined>(() => (activeId.value === null ? undefined : callOfTab(activeId.value)))

/** tab 主名：call.agent 取 basename（agent ref 路径短名），call 缺席兜底短 id。 */
function tabTitle(tabId: string): string {
  const call = callOfTab(tabId)
  return call === undefined ? shortId(tabId) : displayAgentName(call.agent)
}

/** tab 状态点（四态同色语言：运行 accent / 成功 / 失败 / 其余中性灰）。 */
function tabDotClass(tabId: string): string {
  switch (callOfTab(tabId)?.status) {
    case 'running': return 'bg-accent'
    case 'done': return 'bg-success'
    case 'failed': return 'bg-danger'
    default: return 'bg-neutral-dim opacity-40'
  }
}

// ── 转移调用（状态与回退规则全部在 core workspace，本组件零裁决） ─────────────

/** tab 点击 = 切激活（core openAgentTab 幂等：已存在仅激活）。 */
function activate(tabId: string): void {
  if (props.runId === null) return
  openAgentTab(props.runId, tabId)
}

/** 独立关闭钮（关激活 tab 的左邻→右邻→收起回退规则在 core closeAgentTab 单点）。 */
function closeTab(tabId: string): void {
  if (props.runId === null) return
  closeAgentTab(props.runId, tabId)
}

/** 收起（不清 tab 集——tab 集与激活保留在 core，再点实例行恢复）。 */
function collapse(): void {
  if (props.runId === null) return
  if (open.value) toggleAgentPanel(props.runId)
}
</script>

<style scoped>
/*
 * 布局走 Tailwind 工具类（开合宽度 clamp(400px,40%,640px) 推开 DAG / 窄屏 ≤900
 * absolute 覆盖全宽，见模板 class）；此处仅保留 <Transition> 类——Vue 过渡类是
 * 三层样式的合法 escape hatch。入场仅 transform/opacity；reduced-motion 由全局
 * [data-reduce-motion="on"] 通道关闭。宽度变化瞬时（无宽度过渡）。
 */
.agent-inner-enter-active {
  transition:
    transform 200ms var(--ease-out),
    opacity 180ms var(--ease-out);
}
.agent-inner-enter-from {
  opacity: 0;
  transform: translateX(12px);
}
</style>
