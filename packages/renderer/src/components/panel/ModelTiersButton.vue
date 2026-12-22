<template>
  <!--
    ModelTiersButton —— composer 右簇档位入口（E18，model-tiers F8/F17/F18）：
    图标 + 「档位」文案 + 档位数 badge（demo `.bar-btn[data-act="open-tiers"]` 同构，位置 =
    指标位与模型/思考组之间）。density.slots.modelTiers 降解（E22）：aggregated 收窄为
    图标 + badge（badge 是档位数信息位，聚合态保留），恒不缺席。

    本组件是 useModelTiers 的唯一调用点（badge 与 popover 内容同源同帧——分区内聚合一次，
    内容体 ModelTiersPopover 经 props 消费，不自持分区表）。popover 打开 = 主动拉取
    （ADR-0097 拉为主：继承态在全局表变更后的收敛点）+ flash 基准同步（seenWriteSeq，
    E24「已生效」零定时器判据）。
  -->
  <Popover v-model:open="open">
    <PopoverTriggerButton
      :open="open"
      variant="text"
      class="rounded-sm px-[6px] text-[length:var(--text-2xs)]"
      data-testid="composer-tiers-btn"
      :title="t('panel.modelTiers.title')"
    >
      <template #leading>
        <Layers class="size-[12px] shrink-0" />
      </template>
      <!-- expanded：图标 + 「档位」+ badge；aggregated：收窄为图标 + badge（E22） -->
      <span v-if="form === 'expanded'">{{ t('panel.modelTiers.title') }}</span>
      <span
        data-testid="composer-tiers-badge"
        class="min-w-[16px] rounded-full bg-surface-hover px-[4px] text-center font-mono text-[length:var(--text-3xs)] leading-[16px] text-neutral-mid"
      >{{ badgeCount }}</span>
    </PopoverTriggerButton>
    <!-- 容器对齐同簇 ModelSelectPopover：右锚 / 锚距 10px / r-lg；宽度容纳三列行（名 64 +
         模型 flex + 思考 + 删除），搜索面板在行内嵌套弹出（reka 嵌套，R9 由 B11 首跑验证） -->
    <PopoverContent
      side="top"
      align="end"
      :side-offset="10"
      class="w-[400px] rounded-lg p-1"
      data-testid="composer-tiers-popover"
    >
      <ModelTiersPopover
        v-if="sessionId"
        :session-id="sessionId"
        :partition="tiers.partition.value"
        :actions="tierActions"
        :show-flash="showFlash"
        :default-target-model="defaultTargetModel"
        :default-target-level="defaultTargetLevel"
      />
    </PopoverContent>
  </Popover>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Layers } from '@lucide/vue'
import { Popover, PopoverContent, PopoverTriggerButton } from '@/components/ui/popover'
import ModelTiersPopover from './ModelTiersPopover.vue'
import { useModelTiers } from '@/composables/panel/useModelTiers'

const props = defineProps<{
  /** 挂载 composer 的 session id（null = landing 态，入口不渲染——外层 v-if 已保证） */
  sessionId: string | null
  /** 密度形态（E22：expanded = 图标+文案+badge；aggregated = 图标+badge） */
  form: 'expanded' | 'aggregated'
  /** 新档位初始目标（demo addTier 同款 = 本会话主模型复合串，Composer shell 透传） */
  defaultTargetModel: string
  /** 新档位初始思考档（runtime value，Composer shell 透传；可选） */
  defaultTargetLevel?: string
}>()

const { t } = useI18n()

const open = ref(false)
const sessionIdRef = computed(() => props.sessionId)
// useModelTiers 唯一调用点：per-session 分区 + 拉取/订阅编排（本组件恒渲染，badge 有数据面）
const tiers = useModelTiers(sessionIdRef)

// 写入动作面下传内容体（同源 composable 的 action 引用，无第二份编排）
const tierActions = computed(() => ({
  addTier: tiers.addTier,
  removeTier: tiers.removeTier,
  updateTier: tiers.updateTier,
  restoreInherit: tiers.restoreInherit,
  refresh: tiers.refresh,
}))

/** badge = 生效表档位数（view 未拉到 / 无表 = 0；demo badge 同口径 effTiers.length） */
const badgeCount = computed(() =>
  tiers.partition.value.view && tiers.partition.value.view.status !== 'invalid'
    ? tiers.partition.value.view.tiers.length
    : 0,
)

/**
 * 打开 popover = 拉取 + flash 基准同步（E24「已生效」零定时器判据）：
 * seenWriteSeq 同步到当前 writeSeq 后，写入成功的 writeSeq 自增 > 基准 → flash 显示；
 * 重新打开重新同步 → flash 复位。flash 的消失由下一次打开/下一次写驱动，不用 setTimeout。
 */
const seenWriteSeq = ref(0)
watch(open, (v) => {
  if (v && props.sessionId) {
    seenWriteSeq.value = tiers.partition.value.writeSeq
    void tiers.refresh(props.sessionId)
  }
})
const showFlash = computed(() => tiers.partition.value.writeSeq > seenWriteSeq.value)
</script>
