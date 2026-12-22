<!-- split-justified: composer 容器域（发送四态 + steer/followUp/defer 统一路由 + staging 优先 + 子组件装配——composer-shell 迁移后的视觉壳与面板装配汇聚点，多轨特性天然在同一容器接线） -->
<template>
  <!--
    容器组件 · composer（panel/spec.md zone ④，draft-composer-states）。
    发送位内容驱动双形态（D5，判定源 composer-shell sendButtonState / sendButtonBadge /
    sendButtonStopTarget）：输入框有内容 → 恒 send（↑ 发送；排队去向时叠加时钟角标——
    角标判定 = isActiveTurnPhase ∨ compacting，bash 不参与）；无内容 → stop（■ 回合进行中/
    收尾/压缩中，title 两档分型见 sendButtonStopTarget；bash 不触发停止，取消入口在其输出块）；
    空闲无内容 → send 禁用占位（canSubmit 承担禁用）。模板优先级链 = spinner（isSending
    提交在途）› staging（fork/handoff 横幅）› stop › send±角标。
    ⏎/Alt+⏎ 统一提交（汇入统一发送分发器）；Alt 分流读 isActiveTurn（回合进行中 = 排队语义）。
    staging 优先（fork/handoff，与视觉层 boxClass/placeholder 优先级对齐）：staging 活跃时 ⏎/Alt+⏎
      均提交 staging（发送位也替换为 staging 发送按钮，streaming 中同样生效）；handoff 的
      streaming 拦截在 enterHandoffMode/handleHandoffSend（isSessionActive 检查）。

    [W4 迁移] 壳改写：消费 composer-shell.ts（core dispatch/context/model-thinking deps 组装 +
    视觉派生），ComposerInput 从 ui 包渲染（D5 占位：壳内硬编码渲染，P4 ExtensionHost 前不走
    contribution 路由）。子组件（CommandPopover/AddMenu/ModelSelect 等）留壳，不在本 wave 范围。
  -->
  <!-- 宽度契约：恒 content-col（居中 + 封顶 --content-max-w），与消息列（Turn 根）/FormOverlay 同一内容列——composer 与消息流同宽同缘，overlay 互斥替换不跳变；landing 消费 Landing 根覆写的 --content-max-w=720 阅读列。[HISTORICAL] 曾按 demo .composer 无 max-width 做 panel 全宽（band padding 承接 14px 外距），与消息列 720 居中不同缘，用户裁决回归内容列。 -->
  <div class="composer content-col">
    <!-- retry/queue 指示位（spec C10，#13，composer 上方独立行）：
         auto_retry_end / message_start 到达时 store 自动清 → state=undefined → 组件 v-if 消失 -->
    <RetryIndicator :state="retryState" />
    <!-- QueueBubble（卡片堆叠形态：OD QueuedSendStack 同款相位机）——composer-box **外部**
         上方独立浮层（OD 同款挂载：strip 与 composer 各自成框，卡片不fuse 进 composer），
         紧贴 composer 上沿留 pb 间隙。队列空时不渲染，composer 视觉零变化。
         拖放落点与 composer-box 同源：@dragover/@drop 经单根 fallthrough 落 QueueBubble
         根元素，委托 shell onDragOver/onDrop 同一实现——堆叠区释放图片等同 box 释放；
         若此区域缺 drop handler，释放文件走浏览器默认导航（file://），被主进程
         will-navigate 白名单 preventDefault 拦下成静默无动作，故两区域落点须同步挂。
         [u3c/D7 单源化] 行数据 = session.delivery 状态帧派生视图（useQueueRows），
         × 撤销 → delivery.cancel、failed 行重试 → cancel 取回 + delivery.submit 同内容重投、
         重试全部 → 同一 useQueueRows 编排（Q5）；展开态为组件内瞬态（Q2 复裁：+N
         点击开关已随堆叠形态退役，hover/focus 展开即全量浏览） -->
    <QueueBubble
      :rows="queueRows"
      :hint="queueHint"
      :editing-message-id="editingQueueMessageId"
      @dragover.prevent="onDragOver"
      @drop.prevent="onDrop"
      @cancel="onCancelQueueEntry"
      @edit="onEditQueueEntry"
      @abandon-edit="onAbandonQueueEdit"
      @retry="onRetryQueueEntry"
      @retry-all="onRetryAllQueueFailed"
    />
    <!-- 命令浮层（§2d @/#//）：anchor = composer-box（slot），reka-ui Popover portal body。
         composer-box 内 focus 算 inside 不触发 dismiss，键盘路由见 onKeydown。
         cwd：landing 态 $ 候选的 cwd 通道（landing-composer-session-file-symbols D2；
         panel 有 sid 不消费。flow.currentCwd 是普通对象内嵌套 ComputedRef，模板不自动
         解包，须显式 .value；缺失即无 cwd 不弹，与 S4b 空态语义一致） -->
    <CommandPopover
      ref="commandPopoverRef"
      v-model:open="cmdOpen"
      :type="cmdType"
      :session-id="sessionId ?? undefined"
      :cwd="flow.currentCwd.value"
      :variant="variant"
      :project-skills="projectSkills"
      :global-skills="globalSkills"
      :selected-skill-names="selectedSkillNames"
      :query="popoverQuery"
      :shell-input-ref="shellInputHolder.ref"
      @select="onCmdSelect"
      @select-and-send="onSelectAndSend"
    >
      <div
        ref="composerBoxRef"
        class="composer-box relative border bg-bg"
        :class="[boxClass, focusRingClass, boxRadiusClass]"
        data-testid="composer-box"
        @dragover.prevent="onDragOver"
        @dragleave.prevent="onDragLeave"
        @drop.prevent="onDrop"
      >
        <!-- Staging 模式 banner（fork/handoff 统一，demo .mode-banner 形态对齐）：composer-box 顶缘
             整条横幅，图标染 accent = 模式在途唯一染色点（标题粗体中性 fg，描述 fg-2，× 中性）。
             [HISTORICAL] 前身 mode-chip（accent-soft 底 + accent 字 + accent × + placeholder/box
             整框染色）已随 banner 形态整体退役。经 staging.activeStaging 统一渲染（ADR-0057），
             退出调 staging.exit()（Esc / 发送 / 切 session 三路退出链不变） -->
        <div v-if="staging.activeStaging.value" class="mx-2 mt-2 flex items-center gap-[8px] rounded-[var(--radius)] border border-border bg-bg-card px-2.5 py-[6px]"
          :data-testid="staging.activeStaging.value.type === 'fork' ? 'composer-mode-banner' : 'composer-handoff-banner'"
        >
          <component :is="staging.activeStaging.value.visual.chipIcon" class="size-[14px] shrink-0 text-accent" :stroke-width="1.8" />
          <span class="min-w-0 flex-1 truncate text-[length:var(--text-xs)] text-neutral-fg-2">
            <span class="text-neutral-fg [font-weight:var(--fw-mid)]">{{ stagingBannerTitle }}</span> · {{ stagingBannerDesc }}
          </span>
          <Button variant="ghost" size="icon" class="size-[22px] rounded-[var(--radius-sm)] p-0 text-neutral-dim hover:text-neutral-fg" :title="staging.activeStaging.value.type === 'fork' ? t('panel.composer.forkExit') : t('panel.composer.handoffExit')" @click="staging.exit">
            <X class="size-[12px]" :stroke-width="2" />
          </Button>
        </div>
        <!-- 顶部元信息行（u4 mode-visibility-chip）：对话态只读模式 chip（**仅非默认模式**渲染，
             设计 D5）+ landing 态 slot（directory/branch/模式选择 chip，panel 态不传 slot 即空）。 -->
        <div v-if="modeChipPresetId" class="flex min-w-0 items-center px-2.5 pt-2.5">
          <PresetChip :preset-id="modeChipPresetId" :fallback-to="modeChipFallbackTo" />
        </div>
        <slot name="meta-row" />
        <!-- 已附上下文 chip 行（§2f）。W4：从 segments 派生 image chips，× 删除定位 DOM 节点移除 -->
        <ContextChipsBar :items="attachedItems" :session-id="sessionId" @remove="onRemoveContextChip" />
        <!-- 输入区：ui 包 ComposerInput（contenteditable 富文本，draft §1/§2e，支持 slash chip 与 @/# mention 内联）。
             deps（pasteImage/renderIcon/t）经 ComposerInputDeps inject token 注入（ADR-0058）。 -->
        <ComposerInput
          ref="inputRef"
          :placeholder="placeholder"
          :disabled="isSending"
          :session-id="sessionId"
          :suppress-triggers="isBashMode || subagent"
          @input="onInputChange"
          @keydown="onKeydown"
          @slash-trigger="onSlashTrigger"
          @skill-trigger="onSkillTrigger"
          @file-trigger="onFileTrigger"
          @session-trigger="onSessionTrigger"
          @subagent-trigger="onSubagentTrigger"
          @focus="onBoxFocusIn"
          @blur="onBoxFocusOut"
        />

      <!-- 底栏三簇（「三步聚合」目标次序 = 指标 → 左簇 → 模型）：左簇（`+` / btw / 托盘 /
           插件 toolbar + headerAction，shrink-0）· 中簇（可压缩占位）· 右簇（指标 / 模型+思考 /
           发送位，shrink-0 且发送位右锚）。**flex-nowrap 永不换行**；逐组形态由密度状态机
           （ResizeObserver 实测两簇占宽 vs 可用宽 → composer-density）驱动：序 0 发送位/`+`/btw
           不退化不裁剪 · 序 1 指标 L1 起收**单图标**聚合按钮（hover 聚合页；右簇信息先让位）·
           序 2 左簇收**单图标**聚合按钮 · 序 3 模型+思考收单图标聚合按钮（click 弹层 + hover
           行内切换；非聚合态模型名**恒完整展示**，无截断态）· 顶格仍溢出 → 锚点保护（中部让位）。
           禁硬编码 px 断点（判据全在实测回路，`»` 省略号入口已退役）。左右两簇挂
           data-composer-cluster：fit 回路据二者占宽之和判「放不放得下」（中簇可压到 0）。 -->
      <div
        ref="composerBarRef"
        data-testid="composer-bar"
        :data-fit="density.fitLevel"
        :data-anchor-protected="density.anchorProtected ? 'true' : undefined"
        :data-slot-left-cluster="density.slots.leftCluster"
        :data-slot-metrics="metricsSlot"
        :data-slot-model-thinking="density.slots.modelThinking"
        :data-slot-model-tiers="density.slots.modelTiers"
        class="composer-bar flex flex-nowrap items-center justify-end gap-0 px-2.5 pb-2.5 mt-1.5"
      >
        <!-- 左簇（subagent 不渲染；landing 仅保留 `+` 附件/图片入口，会话专属组件各自门控）：
             `+`（序 0，不退化不裁剪）/ btw 旁路提问（序 0，退化序登记见
             use-composer-bar-density COMPOSER_BTW_BUTTON_DEGRADATION_ORDER）/ 任务托盘
             （左簇唯一聚合入口：aggregated 时单图标按钮承载托盘分段 + 插件 toolbar）/
             展开态插件 toolbar 挂载点 -->
        <div data-composer-cluster="left" class="flex min-w-0 shrink-0 items-center gap-[4px]">
          <AddMenuPopover :show-command="sessionId !== null" @select="onAddSelect" />
          <!-- subagent 通道（G9/F20）屏蔽 btw / 子代理 / 工作流 / 托盘 / 插件入口（负向不渲染）：
               仅保留 `+` 菜单（附件 / 图片 / 斜杠命令）。 -->
          <template v-if="!subagent">
          <!-- plugin headerAction 挂载点（demo 裁决落点 = composer 左簇、「+」之后；用户裁决
               2026-10-06）。显隐由 hidden 管线唯一裁决：无任务插件推 hidden=true → 列表构建层
               剔除，零 DOM 不渲染；无声明同样零 DOM。密度归属（demo composer-bar spec §2.1/§4.2
               B3：L2 聚合范围 = 定时任务 + 托盘 → layers 单钮）：expanded 在左簇渲染；aggregated
               起摘除、同一挂载点数据源改在托盘聚合面板首段渲染（与插件 toolbar 同构）；
               anchorProtected 随托盘折叠（L4）。 -->
          <HeaderActionsHost v-if="sessionId && density.slots.leftCluster === 'expanded'" :session-id="sessionId" />
          <!-- btw 入口（btw-question D7，M3-b）：`+` 之后、托盘之前。show-btw 实例开关
               （false 不出按钮——drawer 内 BtwPanel 的 Composer 传 false 防递归出 btw 入口）；
               无 session 不出（与托盘同判据，badge 数据范围需主会话）。点击 = openDrawerTab('btw')，
               badge = useBtwTabData 聚合 Σ unread（清除 = 线内容进视口）。 -->
          <ComposerBtwButton v-if="showBtw && sessionId" :session-id="sessionId" :class="btwSpacingClass" />
          <!-- 任务托盘（设计 docs/design/composer-task-tray.md——已删除，git 可追溯——D1：`+` 之后、composer.toolbar 之前）。
               挂载/可见拆两层：v-if="sessionId"（landing 态卸载，与指标聚合按钮同判据，无 session 无任务面）；
               锚点保护态 v-show 样式折叠
               **不卸载**——`update:has-items` 的 emitter 与 useTrayCounts 数据范围唯一实例都活在
               本组件内，保护态阈值附近的宽度抖动（拖拽窗口/分屏）每次 protect/unprotect 往返
               若走 v-if 都会重订阅 + 重首次拉取。
               aggregated = 序 2 生效：托盘 + 插件 toolbar 收为**单图标**聚合按钮（角标仅运行数数字，
               禁多 icon 重叠），面板内分段展示。
               **可见性不吃 `leftCluster === 'absent'`**：若按「无条目」卸载托盘，emitter 永冻
               false → 切回有条目会话时托盘永不重挂（e2e/tray-entry-real.spec.ts RE3 挂载回归，原 workflow-sidebar-sync T2，git 可追溯）。
               无条目/零贡献的「不留死入口」由托盘内部三态（逐件不渲染）与聚合按钮自身可见条件
               （有条目或有贡献才出）承接。
               @update:has-items = 托盘三态上抛（托盘数据范围唯一实例在外壳，Composer 不建第二份）。 -->
          <ComposerTray
            v-if="sessionId"
            v-show="!density.anchorProtected"
            :session-id="sessionId"
            :aggregated="density.slots.leftCluster === 'aggregated'"
            @update:has-items="onTrayItemsChange"
          />
          <!-- ExtensionHost composer.toolbar 挂载点（audit §12.1，MountPointRegistry composer.toolbar）。
               展开态渲染（零贡献时 empty=hidden 零 DOM）；序 2 聚合后本处不渲染，同一挂载点 view
               改在托盘聚合面板内渲染（仍是同一份缓存）。[HISTORICAL] `»` Ellipsis 溢出菜单已随
               三步聚合退役（底栏不再有省略号入口）。 -->
          <ViewHost
            v-if="sessionId && density.slots.leftCluster === 'expanded'"
            view-id="composer.toolbar"
            :scope="{ kind: 'session', sessionId }"
            empty="hidden"
          />
          </template>
        </div>
        <!-- 中簇：可压缩占位（宽度不足时只压它，两簇元素不因换行漂位） -->
        <span class="min-w-0 flex-1" />

        <!-- 右簇：指标 / 档位 / 模型+思考 / 发送位（shrink-0，发送位右锚不漂移） -->
        <div data-composer-cluster="right" class="flex min-w-0 shrink-0 items-center gap-[4px]">
          <ComposerMetricsSlot :session-id="sessionId" :metrics-slot="metricsSlot" :current-model-id="currentModelId" />
          <!-- 序 3 同级：档位入口（model-tiers F8/E18/E22）——指标位与模型/思考组之间；
               expanded = 图标+「档位」+badge，aggregated = 图标+badge（同簇聚合形态，不新增 fit 级）；
               badge/内容同源 useModelTiers 分区（组件内聚，Composer 零新状态）；subagent 通道不渲染。 -->
          <ModelTiersButton
            v-if="!subagent && sessionId"
            :session-id="sessionId"
            :form="density.slots.modelTiers"
            :default-target-model="currentModelId"
            :default-target-level="currentThinkingLevel"
          />
          <!-- 序 3：模型 + 推理档位。展开 = 模型名**恒完整展示**（无 88/56px 截断态）+ 档位按钮
               （组容器 = demo 行 gap 4px 对齐位 EXPANDED_MODEL_THINKING_GROUP_CLASS）；
               aggregated = **单图标**聚合按钮（click 弹模型列表+思考档位，hover 行内即切换，D2），
               ml-[8px] 还原 demo L3 下「Gauge ↔ Boxes」12px（demo 由 mt-exp 两个零宽 pop-anchor
               的行 gap 叠出，real 是 v-if 摘除，故补在组容器左距）。
               组间距条件值见 modelThinkingGroupClass 注释（r4 项 3/4，接线件 useComposerSpacingClasses）。 -->
          <div v-if="!subagent" :class="modelThinkingGroupClass">
            <ModelThinkingAggregate
              v-if="density.slots.modelThinking === 'aggregated'"
              :selected="currentModelId"
              :level="currentThinkingLevel"
              :level-map="currentThinkingLevelMap"
              :supported-levels="currentSupportedLevels"
              :switching="isSwitching"
              @select-model="onModelSelect"
              @select-thinking="onThinkingSelect"
            />
            <template v-else>
              <!-- 模型（spec §2b：click 出模型切换 popover；U4 切换中 = 转圈 + 锁开合/点选） -->
              <ModelSelectPopover :selected="currentModelId" :switching="isSwitching" :identity-key="sessionId ?? undefined" @select="onModelSelect" />
              <!-- 思考等级（spec §2c：click 出档位 popover；level 从 session 透传；reasoning 决定可用档集；U4 同上） -->
              <ThinkingLevelPopover :level="currentThinkingLevel" :level-map="currentThinkingLevelMap" :supported-levels="currentSupportedLevels" :switching="isSwitching" @select="onThinkingSelect" />
            </template>
          </div>
          <SubagentChannelModel v-else :channel="subagentChannel" :model-thinking-group-class="modelThinkingGroupClass" :aggregated="density.slots.modelThinking === 'aggregated'" />

          <!-- 发送位（chat-flow-consistency D5 内容驱动双形态·序 0 不退化）。模板优先级链
             （spinner 最高——发送提交后回执未返回的瞬间压过一切形态，含 stop/queue 占用交叉格）：
             spinner（isSending）→ staging（fork/handoff 交接专用按钮，可空发无角标；staging 发送中
             走 spinner）→ stop（sendButtonState='stop'：无内容 + 回合进行中/收尾/压缩中；title 两档
             分型见 sendButtonStopTarget）→ send±时钟角标（sendButtonBadge：有内容 ∧ 回合进行中/
             压缩中 = 消息将排队；Alt+⏎ 同判定同角标；空闲无角标；无内容空闲 = 禁用态发送占位）。
             派生源 = shell sendButtonState / sendButtonBadge（D1 判定集合经 isActiveTurnPhase，
             与 Alt+⏎ 分流共用同一函数——角标恒等于真实去向）。 -->
        <!-- 发送中 spinner = 呼吸弧（chat 域统一 loader 规格同构：15px accent，外层 HTML 容器单层
             旋转 + 弧段静态固定相位；[perf:animation] 2026-11 前为三重动画）。
             svg 骨架与 ui 包 RUNNING_LOADER_SVG 同构（该常量未在 ui 包 exports 白名单，
             共享需动 package.json 归交接项）；弧段动画原语 .ld-track/.ld-arc 仍由
             style.css 全局单源承载，此处仅静态属性无独立样式。优先级链首档（D5）：提交
             后回执未返回压过 stop/send 形态。 -->
        <div
          v-if="isSending"
          class="ml-[4px] grid size-[var(--composer-btn-size)] place-items-center rounded-md bg-accent text-accent-fg"
          :title="t('panel.composer.sending')"
        >
          <!-- translateZ(0) 与 animate-loader-spin 分层（同元素 = 旋转不动，见 ActivityStrip 同款注释） -->
          <span class="inline-block size-[15px] [transform:translateZ(0)]" aria-hidden="true">
            <span class="block size-full animate-loader-spin">
            <svg
              class="size-full"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <circle class="ld-track" cx="12" cy="12" r="10" opacity="0.16" />
              <circle class="ld-arc" cx="12" cy="12" r="10" pathLength="100" />
            </svg>
            </span>
          </span>
        </div>
        <Button
          v-else-if="staging.activeStaging.value"
          variant="default"
          size="icon"
          class="ml-[4px] size-[var(--composer-btn-size)] rounded-md bg-accent text-accent-fg transition-colors enabled:hover:bg-accent-hover disabled:bg-accent-soft disabled:text-neutral-mid disabled:opacity-100"
          :disabled="!canSubmit"
          :data-testid="staging.activeStaging.value.type === 'fork' ? 'fork-send-btn' : 'handoff-send-btn'"
          :title="staging.activeStaging.value.type === 'fork' ? t('panel.composer.forkSend') : t('panel.composer.handoffSend')"
          @click="onSendClick"
        >
          <ArrowUp class="size-[16px]" />
        </Button>
        <Button
          v-else-if="sendButtonState === 'stop'"
          variant="ghost"
          size="icon"
          class="stop-btn ml-[4px] size-[var(--composer-btn-size)] rounded-md bg-surface-hover text-neutral-mid hover:bg-danger-soft hover:text-danger"
          :title="sendButtonStopTarget === 'compacting' ? t('panel.composer.stopCompacting') : t('panel.composer.stop')"
          @click="onStopClick"
        >
          <Square class="size-[13px]" />
        </Button>
        <!-- 发送按钮（±排队角标）：有内容恒发送（任何占用组合）；无内容空闲 = 禁用态发送占位
             （title「输入内容后发送」）。角标 = 时钟（D5 排队视觉锚点，右上角 1/4 尺寸）——
             出现条件见 sendButtonBadge（bash 不参与、空闲无角标）。 -->
        <Button
          v-else
          variant="default"
          size="icon"
          class="relative ml-[4px] size-[var(--composer-btn-size)] rounded-md bg-accent text-accent-fg transition-colors enabled:hover:bg-accent-hover disabled:bg-accent-soft disabled:text-neutral-mid disabled:opacity-100"
          :disabled="!canSubmit"
          data-testid="composer-send-btn"
          :title="sendButtonBadge ? `${t('panel.composer.queueSend')} · ⏎` : canSubmit ? `${t('panel.composer.send')} · ⏎` : t('panel.composer.sendHint')"
          @click="onSendClick"
        >
          <ArrowUp class="size-[16px]" />
          <Clock v-if="sendButtonBadge" class="absolute right-[2px] top-[2px] size-[8px]" aria-hidden="true" />
        </Button>
        </div>
      </div>
    </div>
    </CommandPopover>

  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowUp, Clock, Square, X } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { ComposerInput } from '@taiji/ui/features/composer'
import { ViewHost } from '@taiji/ui/extension-host'
import HeaderActionsHost from '@/components/extension/HeaderActionsHost.vue'
import AddMenuPopover from './AddMenuPopover.vue'
import ComposerBtwButton from './tray/ComposerBtwButton.vue'
import ComposerTray from './tray/ComposerTray.vue'
import CommandPopover from './CommandPopover.vue'
import ModelSelectPopover from './ModelSelectPopover.vue'
import ThinkingLevelPopover from './ThinkingLevelPopover.vue'
import ModelThinkingAggregate from './ModelThinkingAggregate.vue'
import ComposerMetricsSlot from './ComposerMetricsSlot.vue'
import SubagentChannelModel from './SubagentChannelModel.vue'
import ModelTiersButton from './ModelTiersButton.vue'
import { useSubagentChannel } from '@/composables/panel/useSubagentChannel'
import ContextChipsBar from './ContextChipsBar.vue'
import RetryIndicator from './RetryIndicator.vue'
import QueueBubble from './QueueBubble.vue'
import PresetChip from './PresetChip.vue'
import { useChatStore } from '@/stores/chat'
import { useSessionStore } from '@/stores/session'
import { useProjectSkills, useGlobalSkills } from '@/composables/features/settings/useProjectSkills'
import { useNewTaskFlow } from '@/composables/features/new-task/useNewTaskFlow'
import { useCommandPopoverTrigger } from '@/composables/panel/useCommandPopoverTrigger'
import { useQueueRows } from '@/composables/panel/useQueueRows'
import { useComposerModeChip } from '@/composables/panel/useComposerModeChip'
import { useComposerFocusRing } from '@/composables/panel/composer-focus-ring'
import {
  useComposerBarDensity, useComposerSpacingClasses,
} from '@/components/panel/tray/use-composer-bar-density'
import { useComposerShell, createComposerDrafts, type ShellInputInstance } from '@/composables/panel/composer-shell'
import { useComposerKeydown } from '@/composables/panel/composer-keydown'
import { useComposerDraftSync } from '@/composables/panel/useComposerDraftSync'
import { useCompositionGuard } from '@/composables/panel/composition-flag'
import { createComposerSendingPort } from '@/stores/composerSendInFlight'
import type { DraftStore } from '@taiji/dom-core/composer/input'
import { provideComposerInputDeps } from '@/composables/panel/composer-input-deps'

const props = withDefaults(
  defineProps<{
    sessionId: string | null
    variant?: 'panel' | 'landing'
    /** btw 入口实例开关（D7，M3-b）：false 不出按钮（drawer 内 BtwPanel 的 Composer 传 false 防递归出 btw 入口；不传默认 true，主 panel 零改动） */
    showBtw?: boolean
    /**
     * subagent 通道形态（subagent-composer 2026-10-18）：drawer subagent 详情页挂载时传 true。
     * 消费面差异（发送/中止/占用分流在 composer-shell 通道层，本 prop 只管模板裁剪）：
     * 左簇（托盘/插件 toolbar 对 subagent 无数据面）隐藏；右簇指标/统计槽位对 subagent 恒 absent
     * （不渲染任何指标/统计行，T015 裁决③），模型触发器改经 SubagentChannelModel 渲染进
     * composer 右簇（单一模型入口在 composer 内，不再有头部入口）；四符号触发浮层抑制
     * （@/#/$ 文本按字面发送）。
     */
    subagent?: boolean
  }>(),
  { variant: 'panel', showBtw: true, subagent: false },
)

const { t } = useI18n()
const sessionIdRef = computed(() => props.sessionId)
/** subagent 通道展示派生（G9/F20：仅 subagent 形态生效，主通道时入参 null 短路）。 */
const subagentChannel = useSubagentChannel(computed(() => (props.subagent ? props.sessionId : null)))
/** 底栏密度接线（D6 修订「三步聚合」）：ResizeObserver 实测溢出 → `density`（逐组形态 / fit 级 / 锚点
 * 保护）；判据与退化序全在 `composer-density.ts` + 本件测量回路，本处零 px 常量（容器 class 见接线件导出）。 */
const { barRef: composerBarRef, density, onTrayItemsChange } = useComposerBarDensity(sessionIdRef)
/** 底栏指标槽位：子代理通道不渲染任何指标/统计行（T015 裁决③），槽位恒 absent 不占位。 */
const metricsSlot = computed<'expanded' | 'aggregated' | 'absent'>(() =>
  props.subagent ? 'absent' : density.value.slots.metrics,
)
// 右簇组容器 / btw 左间距的档位条件值（r4 视觉对齐，判据与 demo 权威值见接线件注释）
const { modelThinkingGroupClass, btwSpacingClass } = useComposerSpacingClasses(sessionIdRef, density)
const chatStore = useChatStore()
const sessionStore = useSessionStore()
const flow = useNewTaskFlow()
// 对话态只读模式 chip（u4，判据与 E7 三态闸见 useComposerModeChip）
const { modeChipPresetId, modeChipFallbackTo } = useComposerModeChip(() => props.sessionId, () => props.variant)
// 项目 skill 的 cwd 源（ADR-0050 修订）：panel 态 = sessionStore 派生视图的 session cwd（创建时锁定，split 各 pane 天然分流）；landing 态 = flow.currentCwd（嵌套 ComputedRef 须显式 .value）
const projectSkillsCwd = computed<string | null>(() => {
  if (props.variant === 'panel') {
    if (!props.sessionId) return null
    return sessionStore.list.find((s) => s.id === props.sessionId)?.cwd ?? null
  }
  return flow.currentCwd.value
})
const { projectSkills } = useProjectSkills(projectSkillsCwd) // W3 ADR-0051：当前 cwd 项目 skill（两态接线见上）
const { globalSkills } = useGlobalSkills() // W4 FR-5：全局 skill（skill 段两态共用）
const isActive = computed(() => (props.sessionId ? chatStore.isActive(props.sessionId) : false))

/** composer-box 圆角分档（demo 同款）：panel = --radius-lg 12px（workbench.css .composer-box）；
 *  landing = --radius 8px（unpacked.css .landing .composer，M9 交接项对齐）。 */
const boxRadiusClass = computed(() => (props.variant === 'landing' ? 'rounded' : 'rounded-lg'))

/** #13 retry 指示位数据源（store 由 W0/#8 维护，不可变 Map 更新触发响应）。[u3c] queueState 已退役：队列区数据源收敛为 session.delivery 帧派生视图（useQueueRows）。 */
const retryState = computed(() => (props.sessionId ? chatStore.getRetryState(props.sessionId) : undefined))

const draft = ref('')
const inputRef = ref<InstanceType<typeof ComposerInput> | null>(null)
// W4：shell input 契约是结构类型 ShellInputInstance（ComposerInput 实例结构兼容）——Vue 实例类型含 props/emits 无法直接赋给结构契约 ref，故断言传递
const shellInputRef = inputRef as Ref<ShellInputInstance | null>
// 模板顶层 ref 会被渲染代理解包成值——经普通对象字段中转保活「传引用」语义（通道缺口③，fail-closed 见 CommandPopover）
const shellInputHolder = { ref: shellInputRef }

/**
 * U4「切换中」（设计 §5.1 U4 语义②③）：core 的 `switching` 是**每实例**瞬态真值，
 * 但读条件必须判 `sessionId` 等值——split 面板/切 session 后不得残留旧面板的「切换中」，
 * 也不得误禁新 session 的 chip；语义③ = **任一在途即禁全部模型/档位 chip**（防两条
 * 切换 RPC 并发 → 回执乱序与 `session.modelId` 双写竞争），故两个 chip 共用同一布尔。
 */
const isSwitching = computed(
  () => switching.value !== null && switching.value.sessionId === sessionIdRef.value,
)

const {
  cmdOpen,
  cmdType,
  slashQuery,
  fileQuery,
  sessionQuery,
  subagentQuery,
  skillQuery,
  commandPopoverRef,
  onSlashTrigger,
  onFileTrigger,
  onSessionTrigger,
  onSubagentTrigger,
  onSkillTrigger,
  onAddSelect,
  onCmdSelect,
  onSelectAndSend,
  // 第三参 = 晚绑定闭包：本调用先于 useComposerKeydown，事件发生时 onKeydown（dispatchEnter 链）已就绪
} = useCommandPopoverTrigger(shellInputRef, sessionIdRef, (e) => onKeydown(e))

/** 命令浮层过滤 query 五路映射（四符号体系 + skill：$ file / # session / @ subagent / 行首 / slash / 空格后 / skill） */
const popoverQuery = computed(() => {
  if (cmdType.value === 'file') return fileQuery.value
  if (cmdType.value === 'session') return sessionQuery.value
  if (cmdType.value === 'subagent') return subagentQuery.value
  if (cmdType.value === 'skill') return skillQuery.value
  return slashQuery.value
})

/**
 * 已插入 skill 名集合（多 skill 注入 D2 已选禁选数据范围）：从 composer 当前 segments 取，
 * 透传 CommandPopover.selectedSkillNames。显式刷新（非 computed）——getSegments 读 DOM
 * 非响应式，随 onInputChange 同步刷新（chip 插入/删除走 onChanged → emit input，
 * 与 refreshAttachedItems 同一模式）。
 */
const selectedSkillNames = ref<string[]>([])

// [R2-1] 发送在途态按会话身份分区（Pinia store）：宿主不 keyed 重挂复用同一 Composer 实例
// 切 props.sessionId 时，A 的发送在途不得锁 B（disabled / spinner / sendBusy），A 的回执
// 落定复位发起身份。模板 disabled/spinner 读 sending.current（当前会话身份）。
const sending = createComposerSendingPort(() => props.sessionId)
const isSending = sending.current
// [u6b] 本地 isCompacting computed 已退役：压缩维度唯一读口 = shell sendButtonState /
// sendButtonStopTarget（effectivePhase 派生；压缩期无输入按钮 = stop，title 分型见
// sendButtonStopTarget——仅 turn 非生成中的压缩（idle /compact、settling+overflow）标
// 「终止压缩」，生成中压缩标「停止」）

// composer-box 容器 ref（拖拽落位 + 视觉）——先声明，再喂给 shell
const composerBoxRef = ref<HTMLElement | null>(null)
// FR4: per-session 草稿存储（ADR-0049 分区，工厂在 composer-shell）
const drafts: DraftStore = createComposerDrafts()

// ── W4 壳改写：core 模块 deps 组装 + 视觉派生集中在 composer-shell.ts（替代 14 个 useComposer* shim）──
const shell = useComposerShell({
  sessionIdRef,
  variantRef: computed(() => props.variant),
  inputRef: shellInputRef,
  composerBoxRef,
  draft,
  sending,
  drafts,
  isActive,
  cmdOpen,
})
const {
  currentModelId,
  currentThinkingLevel,
  currentThinkingLevelMap,
  currentSupportedLevels,
  switching,
  onModelSelect,
  onThinkingSelect,
  handleArrowUp,
  handleArrowDown,
  resetBrowsing,
  isBrowsingFor,
  getSavedSegments,
  restoreSegments,
  attachedItems,
  refreshAttachedItems,
  onRemoveContextChip,
  onDragOver,
  onDragLeave,
  onDrop,
  staging,
  onFollowUp,
  onAbort,
  onSend,
  // [u3c] 队列条目撤销/回收的文本回草稿（useQueueRows 的 restoreDraft 注入）
  restoreToDraft,
  // [D6] 队列编辑锚定：编辑入口 / 放弃编辑 / 编辑态（提示条显隐，chat-flow-consistency）
  beginQueueEntryEdit,
  abandonQueueEdit,
  editingQueueMessageId,
  isActiveTurn,
  sendButtonState,
  sendButtonBadge,
  sendButtonStopTarget,
  canSubmit,
  boxClass,
  placeholder,
  stagingBannerTitle,
  stagingBannerDesc,
  // bash 态（draft.trimStart().startsWith('!')，core dispatch/bash.ts isBashMode 同源判定）：
  // 传 ComposerInput suppressTriggers——bash 模式下 $/#/@/ 全部不触发浮层（设计 D6 豁免）
  isBashMode,
} = shell

// [u3c/D7] 队列区行（session.delivery 帧派生视图）+ 撤销/重试编排（行数约束拆出 useQueueRows；
// 依赖 shell 的 restoreToDraft，故在解构后调用）。展开态 = 堆叠 hover/focus 瞬态（QueueBubble
// 组件内自持）；onRetryAllFailed = 重试全部失败项（Q5）
const {
  rows: queueRows,
  hint: queueHint,
  onCancelEntry: onCancelQueueEntry,
  onEditEntry: onEditQueueEntry,
  onRetryEntry: onRetryQueueEntry,
  onRetryAllFailed: onRetryAllQueueFailed,
} = useQueueRows(sessionIdRef, { restoreDraft: restoreToDraft, beginEdit: beginQueueEntryEdit })

/** 放弃编辑（D6 提示条按钮）：解除锚定但草稿文本保留（shell 单点实现）。 */
const onAbandonQueueEdit = abandonQueueEdit

// composer-box 聚焦态 + 聚焦环视觉（v6 §6.1 .focused）：从本组件拆出（script 行数约束，
// 见 composer-focus-ring.ts）；依赖 shell 的 boxClass/staging，故在解构后调用
const { focusRingClass, onBoxFocusIn, onBoxFocusOut } = useComposerFocusRing(
  boxClass,
  () => !!staging.activeStaging.value,
)

// per-session 草稿三边沿同步（切 session / 卸载保存 / 挂载回填；browsing 态取历史快照，
// 恢复走 restoreSegmentsIntoInput 单点——含 draft 文本镜像同步）
useComposerDraftSync({
  sessionId: () => props.sessionId,
  drafts,
  inputRef: shellInputRef,
  draft,
  isBrowsingFor,
  getSavedSegments,
  restoreSegments,
  exitStaging: () => staging.exit(),
  resetBrowsing,
})

/** ComposerInput input 事件 → 维护 draft（纯文本，用于发送判断）+ 刷新 image chips + 已选 skill 集合 */
function onInputChange(text: string): void {
  draft.value = text
  // 单次 getSegments 遍历复用（性能 A 档）：attachedItems 与 selectedSkillNames 消费同一
  // segments 快照（同帧无 DOM 写，两次独立读取原本就恒等；getSegments 是全树递归解析，
  // 长草稿每次击键省一次 O(节点数) 遍历）
  const segments = inputRef.value?.getSegments() ?? []
  refreshAttachedItems(segments)
  // 已选禁选数据范围（多 skill 注入 D2）：skill segment 有 name，其余类型跳过
  // （TS 5.5 推断 type predicate：filter 后 s 收窄为 skill segment）
  selectedSkillNames.value = segments.filter((s) => s.type === 'skill').map((s) => s.name)
  // 用户修改了内容，重置浏览历史状态（下次按上重新从最后一条开始）
  resetBrowsing()
}

/** IME 组合态（window capture 监听，[GUI 快修④] 发送按钮 click 路径检查消费） */
const { composing } = useCompositionGuard()

/** 键盘分发（composer-keydown.ts，U02 拆出）：staging 优先 ⏎ 提交（fork/handoff，含 streaming 中）；
 *  ⏎ 汇入统一发送分发器（Enter 提交后去向由 runtime 内核裁定）；Alt+⏎ 读 D1「回合进行中」判定
 *  集合（shell isActiveTurn，与发送按钮角标共用同一函数）分流：集合内（回合进行中/收尾）→
 *  followUp 下一轮（等本回合结束后另起一轮，排队语义），其余 → onSend；⇧⏎ 换行，↑/↓ 翻历史。
 *  命令浮层 open 时优先路由到浮层。[HISTORICAL] isActive→onSteer 与 isCompacting→onSend 两套
 *  分散判定（优先级倒挂根因）已退役；resolveSendRoute 六行预测表随 D5 退役（Alt 分流改读判定
 *  集合）。 */
const onKeydown = useComposerKeydown({
  cmdOpen,
  commandPopoverRef,
  inputRef: shellInputRef,
  staging,
  activeTurn: isActiveTurn,
  shortcutActions: shell.shortcutActions,
  handleArrowUp,
  handleArrowDown,
  onFollowUp,
  onSend,
})

/**
 * stop 按钮点击：先尝试取消进行中的 staging 操作（handoff inflight），否则 abort。
 * abort 的中止对象由 runtime 权威态判定（renderer 只表达「停止」意图）：
 * - isCompacting ∧ ¬isGenerating（= sendButtonStopTarget='compacting'：idle /compact、
 *   settling+overflow；生成中压缩 isGenerating=true → 归回合中止，title=停止）→ 中止压缩流程
 *   （pi session.abort → abortCompaction，runtime 走压缩取消语义：不写 stopped 终态、
 *   不广播 message.complete，队列经 abort-idle 对账立即 flush）
 * - 否则 → 中止当前 LLM turn（既有语义）
 * 在 Composer 包一层而非改 useComposerSubmit——避免影响其他消费方（onAbort 语义保持「取消 LLM turn」）。
 */
async function onStopClick(): Promise<void> {
  // staging 操作进行中（handoff inflight）→ 取消 staging（abortHandoff 乐观清 handingOff + RPC 中断）
  if (props.sessionId && await staging.abortIfInProgress(props.sessionId)) return
  // 否则 abort（中止对象 = 压缩流程 / 当前回合，由 runtime 按权威态判定）
  await onAbort()
}

/**
 * 发送按钮点击入口 [GUI 快修④ 三吞点收尾]（staging / queue / send 三颗发送位按钮共用）：
 * 1. IME 组字检查补 click 路径——composer-keydown 的 e.isComposing 检查只覆盖回车，
 *    点击路径此前缺失（组字中点击会提交半截拼音/竞态文本）；组字中静默不发送（与
 *    keydown 检查同语义，组字提交后再点/回车即发）。
 * 2. canSubmit 与 draft 同步一帧竞态——点击瞬间分发器可能读到滞后一帧的 canSend/draft
 *    被检查拦下（点了没反应）：canSubmit 为 false 时下一帧重读再走分发器（真·空输入/
 *    占用由 onSend 内 toast 反馈，不再静默）。
 */
async function onSendClick(): Promise<void> {
  if (composing.value) return
  if (!canSubmit.value) await nextTick()
  onSend()
}

// ── ui ComposerInput deps 注入（ADR-0058：pasteImage/renderIcon/t 三壳层能力）──
// 共享装配器（user-bubble-edit-composer）：底部 composer 与消息流内用户气泡编辑框
// （简化版 composer）复用同一 ComposerInput，deps 实现单点在此，防两份 renderIcon 漂移。
provideComposerInputDeps()

/** 外部编排入口（如 BtwPanel 新建线程后聚焦输入框）经模板 ref 调用 */
defineExpose({ focusInput: () => inputRef.value?.focus() })
</script>
