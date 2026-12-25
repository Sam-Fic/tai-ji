<!-- split-justified: 命令/skill 文档面板单一语义域（命令信息 head + SKILL.md 四态渲染 + 失效重读编排——同一文档面板上下文；realtime-file-refresh F16 接入后 script 超 300，按登记制放行） -->
<template>
  <!--
    展示组件 · 命令/skill 文档（files 统一面板 doc 条目的内容层；drawer-restyle F15/F16/E12）。
    数据源：
    - SessionCommand（commandStore，按 sessionId + selectedCommandName 查）：name/source/icon/description
    - SKILL.md content（file.read RPC 读 sourceInfo.path，W2 透传）：skill 命令渲染完整文档
    skill 路径优先用 command.sourceInfo.path（W2 透传，含项目级 skill）；
    /skill:xxx 格式无 sourceInfo 时兜底从 settings.skills 查 sourcePath。
    非 skill 命令（extension/builtin）：仅有 description，退化为信息区。
    selectedCommandName 由 core 瞬时参数分区（selection/transient.ts）持有，本面板作活数据源连续读取。
  -->
  <div v-if="command" class="flex h-full min-h-0 flex-col" data-testid="command-doc-panel">
    <!-- head：名称/来源/路径/描述/复制入口直接做在二级 tab 条下容器（无外层 card、无独立 header 标签） -->
    <!-- 文档头（方案 C G7：PaneHead 原语承载，44px 单行；旧 px-3 py-2 多行自建头退役，
         路径/描述降为头下附属信息区——内容域，非头行） -->
    <PaneHead test-id="command-doc-head">
      <template #leading>
        <component :is="iconComponent" class="size-4 shrink-0 text-reasoning" />
      </template>
      <span class="min-w-0 truncate font-mono text-[length:var(--text-xs)] font-semibold text-neutral-fg">{{ command.name }}</span>
      <span class="shrink-0 rounded-sm bg-surface-hover px-1.5 py-0.5 text-[length:var(--text-2xs)] text-neutral-mid">{{ sourceLabel }}</span>
      <template #actions>
        <Button
          v-if="skill?.name"
          variant="ghost"
          data-testid="command-doc-copy-name"
          class="size-[var(--ctl-h-sm)] shrink-0 rounded-[var(--radius-sm)] p-0 text-neutral-dim hover:text-neutral-fg"
          :title="t('panel.command.metaName')"
          @click="copy(skill.name, 'name')"
        >
          <Check v-if="copied === 'name'" class="size-3.5 text-accent" />
          <Copy v-else class="size-3.5" />
        </Button>
      </template>
    </PaneHead>
    <!-- 附属信息区（头行之下、文档体之上）：来源路径 + 描述（可展开收起）+ 逐项复制 -->
    <div
      v-if="skill?.sourcePath || skill?.description"
      class="flex shrink-0 flex-col gap-1 border-b border-hairline px-[var(--panel-pad)] py-2"
      data-testid="command-doc-meta"
    >
      <div v-if="skill?.sourcePath" class="group flex items-center gap-2">
        <span
          class="min-w-0 flex-1 truncate font-mono text-[length:var(--text-2xs)] text-neutral-dim"
          :title="skill.sourcePath"
        >{{ skill.sourcePath }}</span>
        <Button
          variant="ghost"
          data-testid="command-doc-copy-path"
          class="size-[var(--ctl-h-sm)] shrink-0 rounded-[var(--radius-sm)] p-0 text-neutral-dim hover:text-neutral-fg"
          :title="t('panel.command.path')"
          @click="copy(skill.sourcePath, 'path')"
        >
          <Check v-if="copied === 'path'" class="size-3.5 text-accent" />
          <Copy v-else class="size-3.5" />
        </Button>
      </div>
      <div v-if="skill?.description" class="group flex items-start gap-2">
        <p
          class="min-w-0 flex-1 break-words text-[length:var(--text-xs)] leading-[1.55] text-neutral-mid"
          :class="{ 'line-clamp-2': !descExpanded }"
        >{{ skill.description }}</p>
        <Button
          v-if="descNeedsClamp"
          variant="ghost"
          class="h-5 shrink-0 px-0 text-[length:var(--text-2xs)] text-neutral-mid"
          @click="descExpanded = !descExpanded"
        >{{ descExpanded ? t('panel.command.collapse') : t('panel.command.expand') }}</Button>
        <Button
          variant="ghost"
          data-testid="command-doc-copy-desc"
          class="size-[var(--ctl-h-sm)] shrink-0 rounded-[var(--radius-sm)] p-0 text-neutral-dim hover:text-neutral-fg"
          :title="t('panel.command.metaDesc')"
          @click="copy(skill.description, 'desc')"
        >
          <Check v-if="copied === 'desc'" class="size-3.5 text-accent" />
          <Copy v-else class="size-3.5" />
        </Button>
      </div>
    </div>
    <!-- 文档体：skill 命令渲染完整 SKILL.md（frontmatter 共用件特别展示 + 剥后正文）；非 skill 渲染 description 信息区 -->
    <div class="min-h-0 flex-1 overflow-auto p-3">
      <template v-if="skill">
        <!-- frontmatter 特别展示（共用 FrontmatterBlock：fm-head 复制整段 + kv-grid 键值行逐行复制），
             不参与正文渲染 -->
        <FrontmatterBlock
          v-if="skill.frontmatter"
          :frontmatter="skill.frontmatter"
          :entries="skillFrontmatterEntries"
        />
        <!-- 正文：剥掉 frontmatter 后的 SKILL.md，正常 markdown 渲染。
             [RD-2#3/#4] 四态拆分：content→markdown / loading→加载行 /
             failed→显式失败（含绝对路径，可打开所在目录）/ loaded 空 body→「无文档正文」 -->
        <MarkdownRenderer v-if="skill.content" key="skill-content" :content="skill.content" :session-id="sessionId ?? undefined" data-testid="command-doc-content" />
        <EmptyState
          v-else-if="skillLoadState === 'loading'"
          :icon="Loader2"
          :title="t('panel.command.loading')"
          variant="compact"
          kind="loading"
          icon-class="animate-spin text-neutral-dim"
          test-id="command-doc-loading"
        />
        <div v-else-if="skillLoadState === 'failed'" data-testid="command-doc-load-failed" role="alert">
          <EmptyState
            :icon="AlertCircle"
            :title="t('panel.command.loadFailed')"
            :description="skill.sourcePath"
            variant="compact"
            kind="error"
          >
            <Button
              v-if="revealableSkillPath"
              variant="secondary"
              size="sm"
              :disabled="remoteRevealBlocked"
              :title="remoteRevealBlocked ? t('remoteMode.revealDisabled') : undefined"
              class="gap-1 px-1.5 text-[length:var(--text-2xs)] text-neutral-dim"
              data-testid="command-doc-open-dir"
              @click="onRevealSkillDir"
            >
              <FolderOpen class="size-3" aria-hidden="true" />
              {{ t('panel.command.openDir') }}
            </Button>
          </EmptyState>
        </div>
        <EmptyState v-else :icon="FileText" :title="t('panel.command.noDocBody')" variant="compact" test-id="command-doc-nobody" />
      </template>
      <!-- 非 skill 命令：信息区（去边框卡） -->
      <div v-else class="flex h-full flex-col items-start gap-2 py-2">
        <p v-if="command.description" class="text-[length:var(--text-sm)] leading-[1.6] text-neutral-fg">{{ command.description }}</p>
        <p v-else class="text-[length:var(--text-xs)] text-neutral-dim">{{ t('panel.command.noDescription') }}</p>
        <p class="mt-1 text-[length:var(--text-2xs)] text-neutral-dim">
          {{ command.kind === 'extension' ? t('panel.command.commandType') : command.kind === 'builtin' ? t('panel.command.builtinCommand') : t('panel.command.title') }}，
          {{ t('panel.command.noFullDoc') }}。
        </p>
      </div>
    </div>
  </div>
  <!-- 无选中命令 → 空态（StateBlock page 档，方案 C G8；防御性保留） -->
  <EmptyState
    v-else
    :icon="Wrench"
    :title="t('panel.sideDrawer.noDoc')"
    :description="t('panel.sideDrawer.docHint')"
    variant="page"
    test-id="command-doc-empty"
  />
</template>

<script setup lang="ts">
import { computed, onScopeDispose, provide, ref, toRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, FileText, Wrench, Copy, Check, FolderOpen, Loader2 } from '@lucide/vue'
import type { Component } from 'vue'
import { useCommandStore } from '@/composables/features/command/useCommandStore'
import { getSettingsStore } from '@taiji/core'
import { selectedCommandName } from '@taiji/core/domain/drawer'
import { SLASH_ICON_COMPONENTS } from '@/composables/slashIcons'
import * as fileApi from '@taiji/core/transport/api/domains/file'
import { createInflightDedup } from '@taiji/core/foundation/create-inflight-dedup'
import { sanitizeLogValue } from '@taiji/shared'
import { useChatViewDeps } from '@/composables/panel/useChatViewDeps'
import { useCopy } from '@/composables/useCopy'
import { useToast } from '@/composables/useToast'
import { useSessionEvents } from '@/composables/features/chat/useSessionEvents'
import { registerVisibleFace } from '@/composables/features/file-tree/refresh-visible-faces'
import { useSessionStore } from '@/stores/session'
import { isAbsolutePath, resolvePreviewPath } from '@/lib/path-utils'
import { revealInFolder } from '@/lib/ipc'
import { remoteHandlingActive, guardRemoteHandling } from '@/lib/remote-mode-handling'
import { parseFrontmatter, type FrontmatterEntry } from '@/lib/frontmatter'
// [w6 chat-ui-and-shell T7] MarkdownRenderer 迁 ui 包（经 ChatViewDeps inject 消费 renderMarkdown）
import { EmptyState, MarkdownRenderer, ChatViewDepsKey, PaneHead } from '@taiji/ui'
import { Button } from '@/components/ui/button'
import FrontmatterBlock from './shared/FrontmatterBlock.vue'

const { t } = useI18n()
const { error: toastError } = useToast()

const props = defineProps<{
  /** drawer 所属 panel 的 session（查 commandStore + file.read cwd 守门用） */
  sessionId: string | null
}>()

// [w6 T6] ui MarkdownRenderer 经 ChatViewDeps inject 消费壳层依赖。CommandDocPanel 不在 MessageStream
// provide 作用域内（走 DrawerPanel，与 DetailPane 同级），须自行 provide——否则子 MarkdownRenderer
// setup 调 useChatViewDeps() inject 缺失抛错。与 DetailPane provide 同范式。
provide(ChatViewDepsKey, useChatViewDeps(computed(() => props.sessionId ?? '')))

const commandStore = useCommandStore()
const settings = getSettingsStore()

/** 当前选中的 SessionCommand（从 commandStore 查） */
const command = computed(() => {
  const name = selectedCommandName.value
  const sid = props.sessionId
  if (!name || !sid) return null
  // 如果是 /skill:xxx 格式，构造虚拟命令对象（无 sourceInfo，走 settings.skills 兜底）
  if (name.startsWith('/skill:')) {
    const skillName = name.replace('/skill:', '')
    return {
      name: `/${skillName}`,
      kind: 'skill' as const,
      icon: 'star',
      description: undefined,
      sourceInfo: undefined,
    }
  }
  return commandStore.findCommandByName(sid, name) ?? null
})

/**
 * skill 命令判定 + SKILL.md 路径来源：
 * - source=skill 且 command.sourceInfo.path 存在 → 直接用（W2 透传，主路径）
 * - /skill:xxx 格式无 sourceInfo → 兜底从 settings.skills 查 sourcePath（向后兼容）
 * 非 skill 命令返回 null → 走信息区分支。
 */
const skillPath = computed<string | null>(() => {
  const cmd = command.value
  if (!cmd || cmd.kind !== 'skill') return null
  if (cmd.sourceInfo?.path) return cmd.sourceInfo.path
  const name = selectedCommandName.value
  if (name?.startsWith('/skill:')) {
    const skillName = name.replace('/skill:', '')
    return settings.skills.value.find((s) => s.name === skillName)?.sourcePath ?? null
  }
  const bareName = cmd.name.replace(/^\//, '')
  return settings.skills.value.find((s) => s.name === bareName)?.sourcePath ?? null
})

/** skill 描述：/skill:xxx 从 settings.skills 查，其余用 command.description */
const skillDescription = computed<string | undefined>(() => {
  const name = selectedCommandName.value
  if (name?.startsWith('/skill:')) {
    const skillName = name.replace('/skill:', '')
    return settings.skills.value.find((s) => s.name === skillName)?.description
  }
  return command.value?.description
})

/** skill content（异步从 SKILL.md 加载，已剥 frontmatter）。null = 未加载/加载失败。 */
const skillContent = ref<string | null>(null)
/** SKILL.md 完整 frontmatter 块（---...---），FrontmatterBlock 复制整段用。null = 无 frontmatter 或未加载。 */
const skillFrontmatter = ref<string | null>(null)
/** frontmatter 顶层键值列表（共用 parseFrontmatter 产出，kv-grid 渲染用） */
const skillFrontmatterEntries = ref<FrontmatterEntry[]>([])
/**
 * [RD-2#3/#4] SKILL.md 加载态四态：loading（请求在途，切换命令即进入——正文清空防串内容）/
 * loaded（读完，content 仍可能为空串 = 无文档正文）/ failed（两路守门均拒绝或读取异常，
 * 显式失败文案区别于「无文档正文」空态）/ idle（无 skill 路径）。
 */
const skillLoadState = ref<'idle' | 'loading' | 'loaded' | 'failed'>('idle')
/** 防重入标记：避免 watch 多次触发时并发发请求（竞态导致旧请求覆盖新结果） */
let loadingPath: string | null = null

// ── 失效重读（realtime-file-refresh E9 / F16） ──

/** 当前文档的 etag 记账（E5）：path 绑定——切文档后旧 etag 不参与新路径的 ifNoneMatch */
let docEtag: { path: string; etag: string } | null = null

/** 清空正文/元信息与 etag 记账（P2-4：正文清空后旧 etag 不得再参与 ifNoneMatch 短路） */
function clearDocBody(): void {
  skillContent.value = null
  skillFrontmatter.value = null
  skillFrontmatterEntries.value = []
  docEtag = null
}

/**
 * 失效重读队列（E7 尾随重拉的 doc 面组装，1 跑 + 1 排零 timer）：
 * 组件实例级（`<script setup>` 顶层声明，随组件挂载建立 / 卸载销毁）+ path key。
 */
const docReload = createInflightDedup<void>({ trailing: true })
/** 加载序号（L3 并发检查）：切换加载 vs 失效重读后发者胜，在途慢响应不回写 */
let docLoadSeq = 0

/** 元信息复制 + 反馈态（useCopy） */
const { copied, copy } = useCopy()
/** description 折叠阈值：超过此字符数显示展开/收起按钮（line-clamp-2 截断） */
const DESC_CLAMP_THRESHOLD = 80
/** description 折叠态；切换 skill 重置为折叠 */
const descExpanded = ref(false)
const descNeedsClamp = computed(() => (skillDescription.value?.length ?? 0) > DESC_CLAMP_THRESHOLD)

/** 应用解析产物到正文/元信息 ref（loading 与失效重读共用） */
function applyParsedDoc(content: string): void {
  const { frontmatter, body, entries } = parseFrontmatter(content)
  skillContent.value = body
  skillFrontmatter.value = frontmatter
  skillFrontmatterEntries.value = entries
}

/**
 * 读 SKILL.md：先带 sessionId 走 cwd 守门（项目级 skill 在 cwd 下），
 * 失败（out_of_cwd）再不带 sessionId 走白名单（全局 skill 如 ~/.agents/skills）。
 * 两条守门都不绕过，任一通过即读到。
 */
async function readSkillDoc(path: string, ifNoneMatch: string | undefined) {
  const sid = props.sessionId ?? undefined
  return sid
    ? await fileApi.read(path, sid, ifNoneMatch).catch(() => fileApi.read(path, undefined, ifNoneMatch))
    : await fileApi.read(path, undefined, ifNoneMatch)
}

async function loadSkillContent(path: string): Promise<void> {
  if (!path) {
    clearDocBody()
    skillLoadState.value = 'idle'
    return
  }
  if (loadingPath === path) return
  loadingPath = path
  skillLoadState.value = 'loading'
  const seq = ++docLoadSeq
  const stale = (): boolean => seq !== docLoadSeq || skillPath.value !== path
  try {
    const etag = docEtag?.path === path ? docEtag.etag : undefined
    const result = await readSkillDoc(path, etag)
    if (!stale()) {
      if (result.notModified) {
        skillLoadState.value = 'loaded'
      } else {
        applyParsedDoc(result.content)
        skillLoadState.value = 'loaded'
      }
      if (result.etag) docEtag = { path, etag: result.etag }
    }
  } catch (e) {
    // [RD-2#3] 两路守门均拒绝或读取异常：留日志（带 path）+ 显式失败态
    console.warn(`[command-doc-panel] SKILL.md 读取失败（${sanitizeLogValue(path)}）:`, e)
    if (!stale()) {
      clearDocBody()
      skillLoadState.value = 'failed'
    }
  } finally {
    if (loadingPath === path) loadingPath = null
  }
}

// skillPath 变化（切换命令）重新加载 SKILL.md；[RD-2#4] 切换即同步清正文 + 进 loading 态
watch(
  skillPath,
  (path) => {
    descExpanded.value = false
    clearDocBody()
    docLoadSeq += 1
    loadingPath = null
    if (path) {
      skillLoadState.value = 'loading'
      void loadSkillContent(path)
    } else {
      skillLoadState.value = 'idle'
    }
  },
  { immediate: true },
)

// ── 失效重读订阅（realtime-file-refresh E9 / F16）：file:changed 命中当前文档路径 →
// 静默重读（1 跑 + 1 排，file.read 带 ifNoneMatch；不经切换键 watch——静默路径正文就地替换不闪 loading）──

/** 文档绝对路径 → 相对 cwd 路径（与 file:changed 帧的 path 同基比对）；cwd 外/无 cwd → null */
function docRelativePath(sid: string | null, absPath: string): string | null {
  if (!sid) return null
  const cwd = useSessionStore().list.find((s) => s.id === sid)?.cwd ?? null
  if (!cwd) return null
  return resolvePreviewPath(cwd, absPath).relative
}

/**
 * 静默重读：notModified → 不动正文（零成本）；全量 → 就地替换正文，不进 loading、不清空；
 * 失败 → 既有失败态（command-doc-load-failed）。
 */
async function reloadSkillDoc(path: string): Promise<void> {
  await docReload.run(`doc\u0000${path}`, async () => {
    if (skillPath.value !== path) return
    const seq = ++docLoadSeq
    try {
      const result = await fetchSkillDocFresh(path, seq)
      if (result === null) return
      if (!result.notModified) {
        applyParsedDoc(result.content)
      }
      if (result.etag) docEtag = { path, etag: result.etag }
      skillLoadState.value = 'loaded'
    } catch (e) {
      console.warn(`[command-doc-panel] SKILL.md 失效重读失败（${sanitizeLogValue(path)}）:`, e)
      if (skillPath.value === path && seq === docLoadSeq) {
        clearDocBody()
        skillLoadState.value = 'failed'
      }
    }
  })
}

/** etag 判据 + 读取（含 notModified 留白防御的全量兜底重读）；切档 / stale 提前收敛返回 null。 */
async function fetchSkillDocFresh(path: string, seq: number) {
  const stale = (): boolean => seq !== docLoadSeq
  const etag = skillContent.value !== null && docEtag?.path === path ? docEtag.etag : undefined
  let result = await readSkillDoc(path, etag)
  if (skillPath.value !== path || stale()) return null
  if (result.notModified && skillContent.value === null) {
    result = await readSkillDoc(path, undefined)
    if (skillPath.value !== path || stale()) return null
  }
  return result
}

// 补偿边沿（F9 / F16 边界：cwd 外文档无 file:changed 事件）：窗口聚焦 / 切 session 经可见面
// 统一入口重读当前文档（走既有 notModified/etag 静默通路）。
const unregisterDocFace = registerVisibleFace({
  getSid: () => props.sessionId,
  refresh: (sid) => {
    if (sid !== props.sessionId) return
    const path = skillPath.value
    if (path) void reloadSkillDoc(path)
  },
})
onScopeDispose(unregisterDocFace)

const onDocMessage = useSessionEvents(toRef(props, 'sessionId'))
onDocMessage('file:changed', (msg, sid) => {
  const path = skillPath.value
  if (!path) return
  const rel = docRelativePath(sid, path)
  if (rel === null) return
  const payload = msg.payload as { changes?: unknown; all?: unknown }
  if (payload.all === true) {
    void reloadSkillDoc(path)
    return
  }
  if (!Array.isArray(payload.changes)) return
  if (payload.changes.some((c) => (c as { path?: unknown })?.path === rel)) void reloadSkillDoc(path)
})

/** skill 渲染对象（合并 name/sourcePath/content/description/frontmatter 供模板用） */
const skill = computed(() => {
  if (!skillPath.value) return null
  return {
    name: command.value?.name.replace(/^\//, '') ?? '',
    sourcePath: skillPath.value,
    content: skillContent.value,
    description: skillDescription.value,
    frontmatter: skillFrontmatter.value,
  }
})

/** source 标签：skill→「Skill」、extension→「Extension」、builtin→「内置」 */
const sourceLabel = computed(() => {
  const kind = command.value?.kind
  if (kind === 'skill') return 'Skill'
  if (kind === 'extension') return 'Extension'
  if (kind === 'builtin') return t('panel.command.builtin')
  return kind ?? ''
})

/** chip/命令 icon → lucide 组件（复用 SLASH_ICON_COMPONENTS，与选择框/chip 同源） */
const iconComponent = computed<Component>(() => {
  const iconKey = command.value?.icon
  return (
    (iconKey ? SLASH_ICON_COMPONENTS[iconKey as keyof typeof SLASH_ICON_COMPONENTS] : undefined) ??
    Wrench
  )
})

// ── [RD-2#3] 失败态「打开所在目录」动作（复用既有 reveal-in-folder IPC 机制）──
const revealableSkillPath = computed(() => {
  const p = skillPath.value
  return p !== null && isAbsolutePath(p) && !p.startsWith('~')
})

/** 远程模式禁用 reveal（F32/MS8）：shell.showItemInFolder 在客户端 Finder 执行，远程路径
 *  必然静默 no-op。computed 包裹建立对 core remoteProxyActive ref 的响应式依赖。 */
const remoteRevealBlocked = computed(() => remoteHandlingActive())

function onRevealSkillDir(): void {
  const p = skillPath.value
  if (p === null) return
  // 远程模式显式处置（F32/MS8）：守卫先于 reveal IPC（按钮已禁用，此处兜程序化触发）
  if (guardRemoteHandling('revealDisabled', (k) => toastError(t(k)))) return
  void revealInFolder(p).catch((e: unknown) => {
    toastError(t('panel.command.revealFailed'))
    console.error('[command-doc-panel] reveal-in-folder failed:', e)
  })
}
</script>
