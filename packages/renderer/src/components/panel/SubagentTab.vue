<!--
  SubagentTab —— drawer subagent tab：只读嵌套 subagent 对话流。

  D3 完整复用原则（硬约束）：直接挂主对话流同一个 MessageStream（:session-id=虚拟 id），
  连同其内部 Turn/Block/thinking/tool/markdown 整套渲染树完整复用，不重写任何对话流渲染。
  差异化层仅：二级 tab 条（多实例）+ 底部只读行 / composer 带 + 空态/错误态。
  drawer-restyle G9/F18-F21：删除重复面板头（不再显示 agent/slug/引擎徽标）；身份/耗时/模型
  入口迁入 Composer subagent 通道（见 Composer.vue 与 useSubagentChannel）；空态提供「重新
  打开 <最近关闭的>」（仅保留最近 1 个，会话内存态，F19）。

  虚拟 id（D4）：subagent:<mainSid>:<subId> 三段式（chat 块 / sidebar 入口）：
  fetchAndInject 拉历史注入虚拟分区（空历史不写分区，drawer-blank u1）+ 恒订阅 stream_delta 实时增量（E-4：entry 帧走
  routeInbound 兜底链消费，不依赖 drawer 打开；此处只管打字机 delta）。

  MessageStream 对虚拟 id 透明（chatStore.messages Map 按虚拟 id 分区），forceWorking
  内部已按 isSubagentVirtualId 判定。
-->
<template>
  <!-- 方案 C G9：壳层统一容器 ConversationPane（ItabStrip md 承接 tab 条；恒渲染裁决保留
       ——strip-when-empty；composer 带由 ConversationPane 同源 band 壳承载）；数据源仍由
       useSubagentDrawerTabs 注入，本组件零 per-session 态（ADR-0049）。 -->
  <ConversationPane
    root-test-id="drawer-subagent-tab"
    composer-band-test-id="drawer-subagent-composer-band"
    :tabs="subagentItabItems"
    :active-tab="activeTab"
    :tablist-label="t('panel.sideDrawer.tabSubagent')"
    density="md"
    strip-when-empty
    strip-test-id="drawer-subagent-tab-strip"
    item-test-id="drawer-subagent-tab-item"
    close-test-id="drawer-subagent-tab-close"
    :close-title="t('panel.sideDrawer.close')"
    :item-attrs="subagentItemAttrs"
    @select="onTabActivate"
    @close="onTabClose"
  >
    <template #strip-item="{ item, index }">
      <!-- 名称：显示短名（tabLabel），悬停出完整 agent 引用 + 复制（HoverCopy 触发元素
           即本 span，as-child 零额外 DOM）；行点击/键盘激活仍归外层 tab。 -->
      <HoverCopy
        :text="tabAgentRef(item.key) ?? tabLabel(item.key)"
        :label="t('panel.sideDrawer.subagentAgentRef')"
        :testid="`drawer-subagent-tab-name-${index}`"
      >
        <span class="max-w-36 truncate" :data-testid="`drawer-subagent-tab-label-${index}`">{{ tabLabel(item.key) }}</span>
      </HoverCopy>
    </template>

    <!-- 空态：无打开的 subagent tab（activeTab === null）+ 最近关闭恢复（F19）——
         StateBlock page 档（方案 C G8：图标 24px 40% / 标题 13px / 说明 12px） -->
    <EmptyState
      v-if="!activeTab"
      :icon="Bot"
      :title="t('panel.sideDrawer.noSubagent')"
      :description="t('panel.sideDrawer.subagentHint')"
      variant="page"
      test-id="drawer-subagent-empty"
    >
      <Button
        v-if="lastClosedTab"
        variant="ghost"
        class="h-7 rounded-sm px-2 text-[length:var(--text-2xs)] text-accent hover:bg-surface-hover"
        data-testid="drawer-subagent-reopen"
        @click="onReopenLastClosed"
      >
        {{ t('panel.sideDrawer.subagentReopen', { label: tabLabel(lastClosedTab) }) }}
      </Button>
    </EmptyState>


    <template v-else>
      <!-- live 流降级提示（M3 relay-spawn-transport D6）：镜像 seq 空洞 → runtime 停止
           live 发布，reply.degraded=true 经 core 流状态机透传；内容以落盘为准，
           刷新/重开拉全量历史。 -->
      <div
        v-if="streamDegraded"
        class="flex shrink-0 items-center gap-1.5 border-b border-hairline bg-warn-soft px-3.5 py-1.5 text-[length:var(--text-2xs)] text-warn"
        role="status"
        data-testid="subagent-stream-degraded"
      >
        <TriangleAlert class="size-3 shrink-0 opacity-80" aria-hidden="true" />
        <span>{{ t('panel.sideDrawer.subagentStreamDegraded') }}</span>
      </div>

      <!-- 错误态：历史加载失败（fail-fast，提供重试入口，不阻塞主对话流）——
           StateBlock error 档（图标 danger 60% + 标题 fg + 说明 dim + ghost 重试） -->
      <div v-if="loadError" class="flex min-h-0 flex-1 flex-col" data-testid="drawer-subagent-error">
        <EmptyState
          :icon="AlertCircle"
          :title="t('panel.sideDrawer.subagentLoadFailed')"
          :description="loadError"
          variant="page"
          kind="error"
        >
          <Button variant="ghost" class="h-6 text-[length:var(--text-2xs)] text-accent" data-testid="drawer-subagent-retry" @click="reload">
            {{ t('panel.sideDrawer.subagentRetry') }}
          </Button>
        </EmptyState>
      </div>

      <!-- 对话流：复用 MessageStream（D3 硬约束，禁止重建任何 turn/block/thinking/markdown 渲染）。
           MessageStream 按 :session-id 读 chatStore.messages 虚拟分区，对虚拟 id 完全透明。 -->
      <MessageStream
        v-else
        :key="activeTab"
        :session-id="activeTab"
      />

      <!-- 已停诊断行（G9/F21）：已停实例仍挂 composer（停发门在 lane.send，
           发送被拒 toast 是唯一反馈），停因/轮回执失败诊断在 composer 带上方
           补一行紧凑诊断（数据源同源 useSubagentChannel，不新建通路）。 -->
      <div
        v-if="composerVisible && channelStopped"
        class="flex shrink-0 flex-wrap items-center gap-x-1.5 px-3.5 pb-2 text-[length:var(--text-2xs)] text-neutral-mid"
        data-testid="drawer-subagent-stopped-diagnostics"
      >
        <span class="shrink-0 text-neutral-dim">{{ t('panel.sideDrawer.subagentStopped') }}</span>
        <SubagentChannelDiagnostics :session-id="activeTab" />
      </div>
    </template>

    <!-- composer 带（subagent-composer 2026-10-18 → 方案 C G9）：ConversationPane 同源 band 壳
         （COMPOSER_BAND_CLASS 单源）+ 同一 Composer（subagent 通道形态：发送/中止经
         session.subagentAction 分流；模型/来源徽标在 composer 内；不渲染指标/统计行，身份由二级 tab 短名/ title 承载）。无 :key——跨二级 tab
         复用按 props.sessionId 切身份；回显事实源 = SubagentTee entry 帧（含 user entry）。 -->
    <template v-if="activeTab !== null && composerVisible" #composer>
      <Composer :session-id="activeTab" :show-btw="false" subagent />
    </template>
  </ConversationPane>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, Bot, TriangleAlert } from '@lucide/vue'
import { Button, EmptyState, HoverCopy } from '@taiji/ui'
import { useSubagentSelection } from '@taiji/core/domain/drawer'
import { useChatStore } from '@/stores/chat'
import {
  useSubagentStore,
  isSubagentVirtualId,
  extractSubagentId,
  extractMainSessionId,
} from '@/stores/subagent'
import type { Subagent } from '@taiji/shared'
import MessageStream from './MessageStream.vue'
import Composer from './Composer.vue'
import ConversationPane from './shared/ConversationPane.vue'
import SubagentChannelDiagnostics from './SubagentChannelDiagnostics.vue'
import { isSubagentComposerEligible, isSubagentStopped } from '@/composables/panel/subagent-composer-lane'
// u6.1 chat facet 收尾：对话流数据编排（chat store ops 范围消费）下沉 composable，
// 组件只保留 readers 范围消费
import { useSubagentTabData } from '@/composables/panel/useSubagentTabData'
import { useSubagentDrawerTabs } from '@/composables/panel/useSubagentDrawerTabs'
// subagent-model-switch §7.1（U1）：执行模型切换（回执写状态禁乐观写）+ 标签读取规则
// （thinking 槽取值同源 composable 纯函数——热切回执档位优先，回退启动盖章值）
import { useSubagentModel } from '@/composables/features/subagent/useSubagentModel'
import { useSubagentHeaderMeta } from '@/composables/features/subagent/useSubagentHeaderMeta'

const { t } = useI18n()
const chatStore = useChatStore()
const subagentStore = useSubagentStore()

const { selectedSubagentId } = useSubagentSelection()

// displayOf 供 tab 文案派生视图的 thinking 槽读取（模型切换入口已迁入 composer 通道）
const { displayOf } = useSubagentModel()

/** tab 文案派生视图（短名显示 + 完整 agent 引用悬停）——取数与显示口径
 *  单点在 useSubagentHeaderMeta。 */
const { tabLabel, tabFullLabel, tabAgentRef } = useSubagentHeaderMeta({
  activeTab: () => activeTab.value ?? null,
  recordsOf: (sid) => subagentStore.getRecordsBySession(sid),
  displayOf,
})

/** 当前选中的 chat 域子代理（对话流与标题栏元信息语义） */
const chatMeta = computed<Subagent | null>(() => {
  const vid = activeTab.value
  if (!vid || !isSubagentVirtualId(vid)) return null
  const record = subagentStore
    .getRecordsBySession(extractMainSessionId(vid))
    .find((r) => r.subagentId === extractSubagentId(vid))
  return record ?? null
})

/** 当前选中 subagent 的子代理＝chatMeta（对话流加载 / 已停诊断行消费键） */
const currentRecord = chatMeta

// 对话流数据编排（loadError 兜底态 + 加载/停止）
const { loadError, loadSubagentData, stopSubagentStream } = useSubagentTabData({
  currentRecord,
})

// ── drawer 二级 tab 编排（subagent-detail-tabs 2026-10-15）：状态在 store per-session
// 分区（组件随 drawer 类型 tab 切换卸载），编排下沉 composable（行数上限合规 + 可测）；
// 内容数据在 chatStore 按虚拟 id 分区——切 tab 不丢详情。
// 最近关闭恢复槽（G9/F19）：仅保留最近 1 个实例，会话内存态，随 store 分区释放。
const {
  openTabs,
  activeTab,
  lastClosedTab,
  activate: onTabActivate,
  close: onTabClose,
  reopenLastClosed: onReopenLastClosed,
} = useSubagentDrawerTabs({
  selectedSubagentId,
  labelOf: tabLabel,
  stopStream: () => stopSubagentStream(),
})

/** 二级 tab 统一载体条目（key = 子代理虚拟 id；可关闭项由 ItabStrip 渲染 20×20 关闭叉） */
const subagentItabItems = computed(() =>
  openTabs.value.map((vid) => ({ key: vid, title: tabFullLabel(vid) ?? tabLabel(vid), closable: true })),
)
function subagentItemAttrs(item: { key: string }): Record<string, string> {
  return {
    'data-vid': item.key,
    'data-active': item.key === activeTab.value ? 'true' : 'false',
  }
}

/** live 流降级可见性（M3 D6）：core 流状态机透传 degraded=true（镜像 seq 空洞 → runtime
 * 停止发布）。恢复 = 刷新/重开拉全量历史（内容以落盘为准）。 */
const streamDegraded = computed<boolean>(() => {
  const vid = activeTab.value
  const record = currentRecord.value
  if (!vid || !record) return false
  return chatStore.isSubagentStreamDegraded(vid, record.subagentId)
})

/** composer 可见性（判据单点在 subagent-composer-lane.isSubagentComposerEligible；
 *  已停止实例保留 composer——停发门在 lane.send，诊断由上方已停诊断行承接） */
const composerVisible = computed(() => isSubagentComposerEligible(activeTab.value))

/** 已停止判据（G9/F21 停发门同源 judge）：已停实例在 composer 带上方渲染已停诊断行 */
const channelStopped = computed(() => isSubagentStopped(currentRecord.value))

/** selectedSubagentId 变化：停旧订阅 + 加载新数据（immediate 覆盖 onMounted 首次加载） */
watch(
  selectedSubagentId,
  (vid, oldVid) => {
    if (oldVid) stopSubagentStream()
    if (vid) void loadSubagentData(vid)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  stopSubagentStream()
})

function reload(): void {
  const vid = activeTab.value
  if (vid) void loadSubagentData(vid)
}
</script>
