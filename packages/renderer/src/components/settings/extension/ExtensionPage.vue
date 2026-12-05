<template>
  <!--
    Settings · Extension 菜单页（方案 A · 安装多步流 + 内联候选展开 + 卸载确认）。
    刷新机制：finishInstall/uninstall 后 runtime 推 config.extensions → onExtensions 订阅（SettingsModal 持有）
    → extensions prop 流入本页，无需本页自建订阅。
    容器职责：header + 加载路径配置 + 装配子组件（安装流 ExtensionInstallFlow / 列表 ExtensionList）。
    [w3b] demo 对照：ExtensionSection.vue（.pg-set 段）——页容器不设 gap，卡间距由 GroupCard
    相邻 margin（16px）承担；LoadPaths（ui 包组件，非 GroupCard）与读取失败标注行自带
    mb-16 兜住间距断链；「插件贡献」入口钮 = demo .btn.secondary（h32/px12/text-sm）。
  -->
  <div class="flex flex-col">
    <header class="page-head">
      <div class="head-text">
        <h1 class="title">{{ t('settings.menu.extension') }}</h1>
        <p class="desc">{{ t('settings.menu.extensionDesc') }}</p>
      </div>
      <!-- 插件贡献子页入口（M16）：SettingsModal 按 extensionView 切换子页，本页 emit 通知切换。 -->
      <div class="head-actions">
        <Button
          variant="secondary"
          class="h-[32px] px-[12px] text-[length:var(--text-sm)]"
          data-testid="extension-contributions-entry"
          @click="emit('open-contributions')"
        >
          {{ t('settings.extension.contributionsEntry') }}
        </Button>
      </div>
    </header>

    <!-- 加载路径（Phase 4）：共享 LoadPaths 组件，kind=extension。
         extension 的「优先级」语义因资源类型而异（tool 靠前生效、hook 全部执行），
         故措辞用「加载顺序」而非优先级。[agent-dir-bridge] 时机提示由 LoadPaths 内
         extension 分支承载（spawn 期 --extension argv 定集，运行中会话静默持有旧集
         ——原「新会话生效，无需重启提示」注释与发现 B 相悖，已修）。
         不复用 SettingsResourcePage：extension 的实体列表模型与 skill/agent 不同（安装多步流、来源标签）。 -->
    <div class="mb-[16px]">
      <LoadPaths
        kind="extension"
        :forced-dirs="forcedExtDirs"
        :dirs="extensionDirs"
        :save-error="saveExtensionDirs.saveError.value"
        @update-dirs="saveExtensionDirs.run"
      />
    </div>

    <!-- RD-4#11：数据目录读取失败时的显式标注（user 级强制目录不展示，不伪装真实路径） -->
    <p
      v-if="dataDirReadFailed"
      data-testid="extension-datadir-read-failed"
      class="mb-[16px] text-[length:var(--text-2xs)] text-warn"
    >{{ t('settings.extension.dataDirReadFailed') }}</p>

    <!-- 安装流（推荐扩展 + npm/dir/git 安装 + 候选内联展开） -->
    <ExtensionInstallFlow :extensions="extensions" />

    <!-- 已安装列表（行 = ExtensionDetail 信息区 + ExtensionActions 操作区） -->
    <ExtensionList class="mt-[16px]" :extensions="extensions" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, provide } from 'vue'
import { useI18n } from 'vue-i18n'
import type { SkillDirConfig } from '@taiji/shared'
import { LoadPaths, SETTINGS_CHOOSE_DIRECTORY_KEY } from '@taiji/ui/features/settings'
import { Button } from '@/components/ui/button'
import { chooseDirectory, getDataDir } from '@/api/domains/settings'

// v2 §3 目录选择 dialog：LoadPaths 经 inject 调 chooseDirectory（lib/ipc 封装，preload 复用 pick-directory handler）
provide(SETTINGS_CHOOSE_DIRECTORY_KEY, chooseDirectory)
import { getSettingsStore } from '@taiji/core'
import type { ExtensionItem } from '@taiji/core'
import { createMirrorSave } from '@/composables/features/settings/setting-field'
import ExtensionInstallFlow from './ExtensionInstallFlow.vue'
import ExtensionList from './ExtensionList.vue'

defineProps<{ extensions: ExtensionItem[] }>()
const emit = defineEmits<{ 'open-contributions': [] }>()
const settingsStore = getSettingsStore()
const { extensionDirs } = settingsStore
const { t } = useI18n()

// ── 加载路径配置（Phase 4，接 store.extensionDirs，回写 store.setExtensionDirs）──
/**
 * 强制目录（ADR-0021 §1.1 桥接层硬编码注入，UI 只读展示）。
 * user 级动态推导数据目录——与 SettingsResourcePage 同款：写死 '~/.taiji/extensions' 在
 * dev 下与实际扫描路径不一致、误导排查（resource 页已修过同款问题）。
 * getDataDir 为 async（IPC）；返回失败/无 IPC（web/mock）时保持 null → user 级强制目录
 * 不展示——数据目录缺省 dev（~/.taiji-dev）与打包 prod（~/.taiji）不同（C-proc-26），
 * 兜底断言任一具体路径都会误导排查，reject 时经 dataDirReadFailed 显式标注。
 */
const dataDirDisplay = ref<string | null>(null)
/** RD-4#11：getDataDir 读取失败标记——失败时显式标注，不伪装真实路径。 */
const dataDirReadFailed = ref(false)
onMounted(async () => {
  try {
    const dir = await getDataDir()
    if (dir) dataDirDisplay.value = dir
  } catch (e) {
    // RD-4#11：IPC reject 时不回落写死路径。置位 dataDirReadFailed → 显式标注
    // 「数据目录读取失败」，user 级强制目录不展示，避免误导排查。
    console.warn('[ExtensionPage] getDataDir failed:', e)
    dataDirReadFailed.value = true
  }
})
const forcedExtDirs = computed(() =>
  dataDirDisplay.value ? [`${dataDirDisplay.value}/extensions`, '.taiji/extensions'] : ['.taiji/extensions'],
)

/** 加载路径变更 → store 持久化（setting-field module · createMirrorSave，整体透传 SkillDirConfig[]，
 *  含 scope）。拖拽即时性由 LoadPaths 本地状态保证；失败常驻态（RD-4#1：失败置 saveError →
 *  LoadPaths 回弹至最近落盘值 + 常驻红字，每次尝试起点复位）由 module 内化。 */
const saveExtensionDirs = createMirrorSave((dirs: SkillDirConfig[]) => settingsStore.setExtensionDirs(dirs))
</script>
