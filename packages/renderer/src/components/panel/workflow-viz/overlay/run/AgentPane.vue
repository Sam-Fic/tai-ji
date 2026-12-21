<!--
  AgentPane —— 右侧 Agent 对话栏（overlay v2 重构 → overlay-drawer 方案 C G9/G11 统一）。

  布局（demo-v2 .agent-pane 同构）：实例页主体 = 左（DAG/明细，flex-1）+ 右（本栏）；
  未打开时 DAG 全宽（本栏 width:0），打开时本栏为固定宽列 clamp(400px, 40%, 640px)
  推开 DAG（flex 重排一次，无宽度过渡——仅内层 transform/opacity 入场）；窄屏 ≤900
  覆盖主体全宽、经头尾收起钮收起。
  根容器 = DetailSurface 布局原语（bg-surface + 左 hairline + data-surface="detail" 标记
  ——与抽屉内容/画布详情同一 surface 语言，方案 C G11）；tab 条 = ConversationPane
  （ItabStrip sm 密度 36/26 承接，旧自建 ~35px 条退役，G9）；内容复用 AgentTabContent。

  状态边界（api.md「挂点」节契约）：tab 集/激活/开合全部读 core workspace
  `agentByRun[runId]`（per-run 独立——切 run 再回保留；收起不清 tab 集），写入只经
  core 转移函数 openAgentTab/closeAgentTab/toggleAgentPanel；本组件零本地 tab 状态
  （ConversationPane 亦零 per-session 态——ADR-0049，props/emit 注入）。
  非激活 run 不挂载：本组件由实例页容器承载，实例页随激活 run tab 挂载（壳层 :key），
  切 run = 整页卸载 = 对话订阅随 AgentTabContent onUnmounted 停止；收起/切 tab =
  内容 v-if 卸载，同一构造性。

  复用边界（design E28 硬约束）：tab 内容直接复用 AgentTabContent（meta 条 +
  MessageStream `subagent:<mainSid>:<memberSubagentId>` 三段式管线 + 错误态/重试），
  本组件零对话流渲染、零拉取编排，只承担 tab 集/激活展示与转移调用。
  字号口径：chrome 元数据 12px（--text-xs）（tab 条随 ItabStrip mono 12px 统一档）。
-->
<template>
  <DetailSurface
    v-if="run !== null"
    as="aside"
    test-id="agent-pane"
    :bordered="open"
    class="relative shrink-0"
    :class="open
      ? 'w-[clamp(400px,40%,640px)] max-[900px]:absolute max-[900px]:inset-y-0 max-[900px]:right-0 max-[900px]:z-[5] max-[900px]:w-full'
      : 'w-0'"
    :aria-label="t('panel.workflowViz.agentPaneAriaLabel')"
    :aria-hidden="!open"
    :inert="!open"
  >
    <Transition appear name="agent-inner">
      <div v-if="open" class="flex min-h-0 min-w-0 flex-1 flex-col">
        <ConversationPane
          :tabs="paneTabs"
          :active-tab="activeId"
          density="sm"
          :tablist-label="t('panel.workflowViz.agentTabsAriaLabel')"
          list-test-id="agent-tabs"
          :close-test-id="(item) => `agent-tab-close-${item.key}`"
          :close-title="t('panel.sideDrawer.close')"
          :item-attrs="paneItemAttrs"
          @select="activate"
          @close="closeTab"
        >
          <template #strip-item="{ item }">
            <StatusDot :tone="(item.tone as DotTone)" size="sm" />
            <span class="min-w-0 truncate">{{ paneTabTitle(item.key) }}</span>
          </template>
          <template #strip-right>
            <!-- 收起钮（不清 tab 集——tab 集与激活保留在 core，再点实例行恢复） -->
            <Button
              variant="ghost"
              size="icon"
              class="mr-1 size-6 shrink-0 text-neutral-dim hover:text-neutral-fg"
              :title="t('panel.workflowViz.agentPaneCollapse')"
              data-testid="agent-pane-collapse"
              @click="collapse()"
            >
              <ChevronRight class="size-3.5" />
            </Button>
          </template>
          <!-- 激活 tab 内容（AgentTabContent 复用；:key 切 tab 重挂——对话流数据在 chatStore
               虚拟分区，重挂不丢；卸载即停流式订阅，关面板/切 tab 同一构造性） -->
          <AgentTabContent
            v-if="activeCall !== undefined"
            :key="activeCall.id"
            :session-id="sessionId"
            :call="activeCall"
            :run-status="run.status"
            class="min-h-0 flex-1"
          />
        </ConversationPane>
      </div>
    </Transition>
  </DetailSurface>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { DetailSurface, StatusDot } from '@taiji/ui'
import ConversationPane from '@/components/panel/shared/ConversationPane.vue'
import AgentTabContent from '../../panel/AgentTabContent.vue'
import { displayAgentName, subagentVirtualId, type WorkflowAgentCall, type WorkflowRunRecord } from '@taiji/shared'
import { runDotTone, type DotTone } from '@/lib/status-tone'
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
function paneTabTitle(tabId: string): string {
  const call = callOfTab(tabId)
  return call === undefined ? shortId(tabId) : displayAgentName(call.agent)
}

/** tab 状态点 tone（映射单源 lib/status-tone：运行 accent / 成功 / 失败 / 待运行与未知中性 40%/50%）。 */
function paneTabTone(tabId: string): DotTone {
  return runDotTone(callOfTab(tabId)?.status ?? 'pending')
}

/** ConversationPane tab 投影（key/title/closable + tone 展示扩展字段）。 */
const paneTabs = computed(() =>
  tabs.value.map((tabId) => ({ key: tabId, title: paneTabTitle(tabId), closable: true, tone: paneTabTone(tabId) })),
)

/** 登记锚点透传（agent-tab-<vid>）。 */
function paneItemAttrs(item: { key: string }): Record<string, string | undefined> {
  return { 'data-testid': `agent-tab-${item.key}` }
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
