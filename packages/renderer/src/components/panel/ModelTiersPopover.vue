<template>
  <!--
    ModelTiersPopover —— 档位 popover 内容体（E18，model-tiers F8/F11/F17）：标题 / 来源徽标 /
    行列表 / 添加 / 底注 / 恢复链接。结构对齐基准 demo renderTiersPopover
    （docs/model-tiers/baseline/model-tiers-demo.html）。

    状态源 = useModelTiers 的分区（ModelTiersButton 调用并下传 partition + actions——本组件
    是纯内容体，不另建分区表/订阅，badge 与 popover 内容同源同帧）。三态呈现（E24「UI 跟随
    事实、未知显式标注」）：
    - loading：首次拉取在途（骨架提示，不乐观渲染空表）
    - invalid：生效表损坏（view.status=invalid）→ 显式报错路径 + 原因，不回落渲染另一张表（B9 同族）
    - loadError / writeError：拉取/写入失败显式呈现，表保持上次值
  -->
  <div class="flex flex-col gap-[2px]" data-testid="model-tiers-popover-body">
    <!-- head：标题 + 来源徽标 + flash（demo .p-head 同构） -->
    <div class="flex items-start justify-between gap-2 px-2 pt-[6px]">
      <div class="min-w-0">
        <div class="flex items-center gap-[6px]">
          <span class="text-[length:var(--text-xs)] font-medium text-neutral-fg">{{ t('panel.modelTiers.title') }}</span>
          <span
            data-testid="tier-src-badge"
            class="rounded-sm px-[4px] py-[1px] font-mono text-[length:var(--text-3xs)]"
            :class="isOverride ? 'bg-accent-soft text-accent' : 'bg-surface-hover text-neutral-mid'"
          >{{ isOverride ? t('panel.modelTiers.sourceSession') : t('panel.modelTiers.sourceGlobal') }}</span>
          <!-- 「已生效」flash（E24）：写成功事实驱动（writeSeq > seenWriteSeq），零定时器 -->
          <span
            v-if="showFlash"
            data-testid="tier-flash"
            class="font-mono text-[length:var(--text-3xs)] text-success"
          >{{ t('panel.modelTiers.flash') }}</span>
        </div>
        <!-- 副题（demo .p-sub）：本表的派发语义一句话 -->
        <p class="mt-[2px] text-[length:var(--text-3xs)] text-neutral-dim">{{ t('panel.modelTiers.subtitle') }}</p>
      </div>
    </div>

    <!-- 拉取在途（骨架态：不乐观渲染空表） -->
    <p v-if="partition.loading && partition.view === null" class="px-2 py-1 text-[length:var(--text-2xs)] text-neutral-dim">
      {{ t('common.loading') }}
    </p>

    <!-- 拉取失败（显式呈现，ADR-0122 ⑧） -->
    <p v-else-if="partition.loadError" data-testid="tier-load-error" class="px-2 py-1 text-[length:var(--text-2xs)] text-danger">
      {{ t('panel.modelTiers.loadError', { msg: partition.loadError }) }}
    </p>

    <!-- 生效表损坏（view.status = invalid：显式路径 + 原因，不回落，B9 同族） -->
    <div v-else-if="viewInvalid" data-testid="tier-invalid" class="px-2 py-1">
      <p class="text-[length:var(--text-2xs)] font-medium text-danger">{{ t('panel.modelTiers.invalidTitle') }}</p>
      <p class="mt-[2px] break-all font-mono text-[length:var(--text-3xs)] text-neutral-mid">
        {{ t('panel.modelTiers.invalidHint', { path: partition.view?.path, reason: partition.view?.error }) }}
      </p>
    </div>

    <template v-else>
      <!-- 继承态提示（demo .inherit-hint：编辑即复制默认表落会话覆盖） -->
      <p v-if="!isOverride" class="rounded-sm bg-surface-hover px-2 py-[4px] text-[length:var(--text-3xs)] text-neutral-mid">
        {{ t('panel.modelTiers.inheritHint') }}
      </p>

      <!-- 行列表（空态文案 / 档位行） -->
      <div v-if="tiers.length === 0" data-testid="tier-empty" class="px-2 py-1 text-[length:var(--text-2xs)] text-neutral-dim">
        {{ t('panel.modelTiers.empty') }}
      </div>
      <div v-else class="flex flex-col gap-[1px]">
        <ModelTierRow
          v-for="tier in tiers"
          :key="tier.id"
          :tier="tier"
          :disabled="partition.writing"
          @remove="onRemove(tier.id)"
          @update="onUpdate(tier.id, $event)"
        />
      </div>

      <!-- 写入失败（显式呈现，表保持写前值） -->
      <p v-if="partition.writeError" data-testid="tier-write-error" class="px-2 py-1 text-[length:var(--text-2xs)] text-danger">
        {{ t('panel.modelTiers.writeError', { msg: partition.writeError }) }}
      </p>

      <!-- 添加：入口按钮 ↔ 行内输入（名校验同写侧 MODEL_TIER_ID_PATTERN 口径的即时反馈） -->
      <template v-if="adding">
        <div class="flex items-center gap-[4px] px-1 py-[2px]">
          <Input
            v-model="newName"
            :placeholder="t('panel.modelTiers.addPlaceholder')"
            :maxlength="24"
            data-testid="tier-add-input"
            class="h-[26px] flex-1 rounded-sm text-[length:var(--text-2xs)]"
            @keydown.enter.prevent="onAddConfirm"
          />
          <Button
            variant="default"
            data-testid="tier-add-confirm"
            :disabled="partition.writing || !newName.trim()"
            class="h-[26px] rounded-sm px-2 text-[length:var(--text-2xs)]"
            @click="onAddConfirm"
          >{{ t('panel.modelTiers.addConfirm') }}</Button>
          <Button
            variant="ghost"
            data-testid="tier-add-cancel"
            class="h-[26px] rounded-sm px-2 text-[length:var(--text-2xs)] text-neutral-mid"
            @click="onAddCancel"
          >{{ t('panel.modelTiers.addCancel') }}</Button>
        </div>
        <p v-if="addError" data-testid="tier-add-error" class="px-2 text-[length:var(--text-3xs)] text-danger">{{ addError }}</p>
      </template>
      <Button
        v-else
        variant="ghost"
        data-testid="tier-add-btn"
        :disabled="partition.writing"
        class="mx-1 h-[26px] justify-start rounded-sm px-2 text-[length:var(--text-2xs)] text-neutral-mid hover:text-neutral-fg"
        @click="onAddStart"
      >
        <Plus class="mr-1 size-[12px]" />{{ t('panel.modelTiers.addTier') }}
      </Button>
    </template>

    <!-- 底注：改动即保存 + 生效边界；覆盖态 = 恢复继承链接，继承态 = 存储路径（demo .p-foot 同构） -->
    <div
      data-testid="tier-footer"
      class="mt-[2px] flex items-center justify-between gap-2 border-t border-border px-2 pb-[4px] pt-[6px] text-[length:var(--text-3xs)] text-neutral-dim"
    >
      <span>{{ partition.writing ? t('panel.modelTiers.writing') : t('panel.modelTiers.footer') }}</span>
      <Button
        v-if="isOverride"
        variant="ghost"
        data-testid="tier-restore-inherit"
        class="h-auto shrink-0 rounded-sm p-0 text-[length:var(--text-3xs)] font-normal text-neutral-mid underline-offset-2 hover:bg-transparent hover:text-neutral-fg hover:underline"
        :disabled="partition.writing"
        @click="onRestore"
      >{{ t('panel.modelTiers.restoreInherit') }}</Button>
      <span v-else-if="partition.view" class="truncate font-mono" :title="partition.view.path">{{ partition.view.path }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Plus } from '@lucide/vue'
import { MODEL_TIER_ID_PATTERN, type ModelTier } from '@zhushanwen/extension-protocol/model-tiers'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import ModelTierRow from './ModelTierRow.vue'
import type { ModelTiersPartition, UseModelTiersReturn } from '@/composables/panel/useModelTiers'

const props = defineProps<{
  /** 档位分区（ModelTiersButton 的 useModelTiers 分区下传——badge 与内容同源同帧） */
  partition: ModelTiersPartition
  /** 写入 / 刷新动作（同源 composable 的 action 面；本组件不自持分区表） */
  actions: Pick<UseModelTiersReturn, 'addTier' | 'removeTier' | 'updateTier' | 'restoreInherit' | 'refresh'>
  /** 打开时刻同步的 flash 基准（writeSeq 与 seenWriteSeq 的差值判据归宿主，见 ModelTiersButton） */
  showFlash: boolean
  /** 写入目标 session（必传——本组件恒在有效 session 的 composer 内渲染） */
  sessionId: string
  /** 新档位初始目标（demo addTier 同款 = 本会话主模型 + 当前思考档；复合串） */
  defaultTargetModel: string
  /** 新档位初始思考档（runtime value；可选——不传则新行无自带档 = 派发期最高档） */
  defaultTargetLevel?: string
}>()

const { t } = useI18n()

/** 生效表 tiers（invalid 态无表可渲染，空数组兜底由 viewInvalid 分支先拦） */
const tiers = computed<ModelTier[]>(() => (props.partition.view && props.partition.view.status !== 'invalid' ? props.partition.view.tiers : []))

/** 来源徽标（E24：source 由会话覆盖文件存在性派生，runtime 读回即真值） */
const isOverride = computed(() => props.partition.view?.source === 'session')

const viewInvalid = computed(() => props.partition.view?.status === 'invalid')

// ── 添加行（demo addTierRowHTML 同构：input + 添加 + 取消 + 校验错误） ──────────────
const adding = ref(false)
const newName = ref('')
const addError = ref<string | null>(null)

function onAddStart(): void {
  adding.value = true
  newName.value = ''
  addError.value = null
}

function onAddCancel(): void {
  adding.value = false
  newName.value = ''
  addError.value = null
}

/** 客户端预校验（写侧 MODEL_TIER_ID_PATTERN 同一正则单源 import；runtime 写侧校验仍是权威——
 *  预校验只给即时反馈，拦截失败形态的 reply 往返，双保险不双口径） */
function validateName(raw: string): string | null {
  if (!MODEL_TIER_ID_PATTERN.test(raw)) return t('panel.modelTiers.addInvalidName')
  if (tiers.value.some((tier) => tier.id === raw)) return t('panel.modelTiers.addDuplicate')
  return null
}

async function onAddConfirm(): Promise<void> {
  const name = newName.value.trim()
  const error = validateName(name)
  if (error) {
    addError.value = error
    return
  }
  // 新档位初始目标（demo addTier 同款）= 本会话主模型 + 当前思考档；用户再经行内选择改。
  // 主模型缺省（无 session 模型态）时 model 落空串 → 写侧校验拒绝 → writeError 显式呈现。
  const ok = await props.actions.addTier(props.sessionId, {
    id: name,
    model: props.defaultTargetModel,
    ...(props.defaultTargetLevel ? { thinkingLevel: props.defaultTargetLevel } : {}),
  })
  if (ok) {
    onAddCancel()
  }
}

function onRemove(tierId: string): void {
  void props.actions.removeTier(props.sessionId, tierId)
}

function onUpdate(tierId: string, patch: { model?: string; thinkingLevel?: string }): void {
  void props.actions.updateTier(props.sessionId, tierId, patch)
}

function onRestore(): void {
  void props.actions.restoreInherit(props.sessionId)
}
</script>
