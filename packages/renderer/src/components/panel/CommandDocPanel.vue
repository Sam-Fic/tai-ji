<!-- split-justified: 命令/skill 文档面板单一语义域（应用命令信息卡 + SKILL.md 四态渲染 + 失效重读编排——同一文档面板上下文；realtime-file-refresh F16 接入后 script 超 300，按登记制放行） -->
<template>
  <!--
    展示组件 · 命令/skill 文档（drawer Doc tab 内容）。
    数据源：
    - SessionCommand（commandStore，按 sessionId + selectedCommandName 查）：name/source/icon/description
    - SKILL.md content（file.read RPC 读 sourceInfo.path，W2 透传）：skill 命令渲染完整文档
    skill 路径优先用 command.sourceInfo.path（W2 透传，含项目级 skill）；
    /skill:xxx 格式无 sourceInfo 时兜底从 settings.skills 查 sourcePath。
    非 skill 命令（extension/builtin）：仅有 description，退化为信息卡。
    selectedCommandName 由 core 瞬时参数分区（selection/transient.ts，display-containers
    §6.6②——按会话分区，消跨会话劫持）持有，本面板作活数据源连续读取（用户气泡 slash chip
    点击时经 openDrawerTab('doc', { commandName }) 写入）。
  -->
  <section v-if="command" class="flex h-full flex-col">
    <!-- 元信息头：icon + 命令名 + source 标签 + skill 命令的 sourcePath -->
    <header class="flex items-center gap-2 border-b border-border px-3 py-2.5">
      <component :is="iconComponent" class="size-4 shrink-0 text-reasoning" />
      <span class="font-mono text-[length:var(--text-sm)] font-medium text-neutral-fg">{{ command.name }}</span>
      <span class="ml-auto rounded-sm bg-surface-hover px-1.5 py-0.5 text-[length:var(--text-3xs)] text-neutral-mid">{{ sourceLabel }}</span>
    </header>
    <!-- 文档体：skill 命令渲染完整 SKILL.md；非 skill 渲染 description 信息卡 -->
    <div class="min-h-0 flex-1 overflow-auto p-3">
      <template v-if="skill">
        <!-- 元信息卡片：frontmatter 结构化展示（名称/路径/描述）+ 分块复制 + 复制完整 frontmatter。
             content MR 在 fragment 顶层 v-if，加 key 防 null→有值切换时 diff 错位 -->
        <div class="mb-4 overflow-hidden rounded-md border border-border bg-surface">
          <!-- 卡片头：标题 + 复制 frontmatter -->
          <div class="flex items-center border-b border-border bg-surface-hover px-3 py-1.5">
            <span class="text-[length:var(--text-3xs)] font-medium uppercase tracking-wider text-neutral-dim">{{ t('panel.command.meta') }}</span>
            <Button
              v-if="skill.frontmatter"
              variant="ghost"
              class="ml-auto h-6 gap-1 px-1.5 text-[length:var(--text-2xs)] text-neutral-mid"
              :title="t('panel.command.copyFrontmatter')"
              @click="copy(skill.frontmatter, 'frontmatter')"
            >
              <Check v-if="copied === 'frontmatter'" class="size-3 text-accent" />
              <Copy v-else class="size-3" />
              {{ copied === 'frontmatter' ? t('panel.command.copied') : t('panel.command.copyFrontmatter') }}
            </Button>
          </div>
          <!-- 名称 -->
          <div v-if="skill.name" class="group flex items-start gap-2.5 border-b border-border px-3 py-1.5">
            <span class="w-7 shrink-0 pt-0.5 text-[length:var(--text-2xs)] text-neutral-dim">{{ t('panel.command.metaName') }}</span>
            <span class="min-w-0 flex-1 break-all font-mono text-[length:var(--text-xs)] text-neutral-fg">{{ skill.name }}</span>
            <Button
              variant="ghost"
              class="size-6 shrink-0 p-0 opacity-0 group-hover:opacity-100"
              :class="{ '!opacity-100': copied === 'name' }"
              :title="t('panel.command.metaName')"
              @click="copy(skill.name, 'name')"
            >
              <Check v-if="copied === 'name'" class="size-3.5 text-accent" />
              <Copy v-else class="size-3.5 text-neutral-dim" />
            </Button>
          </div>
          <!-- 路径 -->
          <div v-if="skill.sourcePath" class="group flex items-start gap-2.5 border-b border-border px-3 py-1.5">
            <span class="w-7 shrink-0 pt-0.5 text-[length:var(--text-2xs)] text-neutral-dim">{{ t('panel.command.path') }}</span>
            <span class="min-w-0 flex-1 break-all font-mono text-[11.5px] text-neutral-mid">{{ skill.sourcePath }}</span>
            <Button
              variant="ghost"
              class="size-6 shrink-0 p-0 opacity-0 group-hover:opacity-100"
              :class="{ '!opacity-100': copied === 'path' }"
              :title="t('panel.command.path')"
              @click="copy(skill.sourcePath, 'path')"
            >
              <Check v-if="copied === 'path'" class="size-3.5 text-accent" />
              <Copy v-else class="size-3.5 text-neutral-dim" />
            </Button>
          </div>
          <!-- 描述（长描述折叠/展开） -->
          <div v-if="skill.description" class="group flex items-start gap-2.5 px-3 py-1.5">
            <span class="w-7 shrink-0 pt-0.5 text-[length:var(--text-2xs)] text-neutral-dim">{{ t('panel.command.metaDesc') }}</span>
            <div class="min-w-0 flex-1">
              <p class="break-words text-[length:var(--text-xs)] leading-[1.55] text-neutral-mid" :class="{ 'line-clamp-2': !descExpanded }">{{ skill.description }}</p>
              <Button
                v-if="descNeedsClamp"
                variant="ghost"
                class="h-5 px-0 text-[length:var(--text-2xs)] text-neutral-mid"
                @click="descExpanded = !descExpanded"
              >{{ descExpanded ? t('panel.command.collapse') : t('panel.command.expand') }}</Button>
            </div>
            <Button
              variant="ghost"
              class="size-6 shrink-0 p-0 opacity-0 group-hover:opacity-100"
              :class="{ '!opacity-100': copied === 'desc' }"
              :title="t('panel.command.metaDesc')"
              @click="copy(skill.description, 'desc')"
            >
              <Check v-if="copied === 'desc'" class="size-3.5 text-accent" />
              <Copy v-else class="size-3.5 text-neutral-dim" />
            </Button>
          </div>
        </div>
        <!-- 正文：剥掉 frontmatter 后的 SKILL.md，正常 markdown 渲染。
             [RD-2#3/#4] 四态拆分：content→markdown / loading→加载行（切换命令即清正文，
             请求期间不残留上一文档内容——头部已新条目而正文旧内容 = 串内容误读）/
             failed→显式失败（含绝对路径，区别于「无文档正文」空态；绝对路径可打开所在目录，
             复用 reveal-in-folder IPC）/ loaded 空 body→「无文档正文」 -->
        <MarkdownRenderer v-if="skill.content" key="skill-content" :content="skill.content" :session-id="sessionId ?? undefined" data-testid="command-doc-content" />
        <div
          v-else-if="skillLoadState === 'loading'"
          data-testid="command-doc-loading"
          class="flex items-center justify-center gap-1.5 py-6 text-[length:var(--text-xs)] text-neutral-dim"
        >
          <Loader2 class="size-3 animate-spin" aria-hidden="true" />
          {{ t('panel.command.loading') }}
        </div>
        <div
          v-else-if="skillLoadState === 'failed'"
          data-testid="command-doc-load-failed"
          role="alert"
          class="mb-2 flex flex-wrap items-center gap-2 rounded-sm border border-hairline bg-bg-input px-2.5 py-2"
        >
          <span class="min-w-0 flex-1 break-all text-[length:var(--text-2xs)] leading-relaxed text-neutral-faint">
            {{ t('panel.command.loadFailed') }}<span class="font-mono">{{ skill.sourcePath }}</span>
          </span>
          <Button
            v-if="revealableSkillPath"
            variant="ghost"
            size="sm"
            :disabled="remoteRevealBlocked"
            :title="remoteRevealBlocked ? t('remoteMode.revealDisabled') : undefined"
            class="h-5 shrink-0 gap-1 px-1.5 text-[length:var(--text-2xs)] text-neutral-dim"
            data-testid="command-doc-open-dir"
            @click="onRevealSkillDir"
          >
            <FolderOpen class="size-3" aria-hidden="true" />
            {{ t('panel.command.openDir') }}
          </Button>
        </div>
        <div v-else class="py-6 text-center text-[length:var(--text-xs)] text-neutral-dim">{{ t('panel.command.noDocBody') }}</div>
      </template>
      <!-- 非 skill 命令：信息卡 -->
      <div v-else class="flex h-full flex-col items-start gap-2 py-2">
        <p v-if="command.description" class="text-[length:var(--text-sm)] leading-[1.6] text-neutral-fg">{{ command.description }}</p>
        <p v-else class="text-[length:var(--text-xs)] text-neutral-dim">{{ t('panel.command.noDescription') }}</p>
        <p class="mt-1 text-[length:var(--text-2xs)] text-neutral-dim">
          {{ command.kind === 'extension' ? t('panel.command.commandType') : command.kind === 'builtin' ? t('panel.command.builtinCommand') : t('panel.command.title') }}，
          {{ t('panel.command.noFullDoc') }}。
        </p>
      </div>
    </div>
  </section>
  <!-- 无选中命令 → 空态（SideDrawer v-else 兜底，此处理论上不达，但防御性保留） -->
  <div v-else class="flex h-full flex-col items-center justify-center gap-2 p-4 text-center">
    <p class="text-[length:var(--text-xs)] text-neutral-dim">{{ t('panel.sideDrawer.noDoc') }}</p>
    <p class="text-[length:var(--text-2xs)] text-neutral-dim opacity-50">{{ t('panel.sideDrawer.docHint') }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, provide, ref, toRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Wrench, Copy, Check, FolderOpen, Loader2 } from '@lucide/vue'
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
// [w6 chat-ui-and-shell T7] MarkdownRenderer 迁 ui 包（经 ChatViewDeps inject 消费 renderMarkdown）
import { MarkdownRenderer, ChatViewDepsKey } from '@taiji/ui'
import { Button } from '@/components/ui/button'

const { t } = useI18n()
const { error: toastError } = useToast()

const props = defineProps<{
  /** drawer 所属 panel 的 session（查 commandStore + file.read cwd 守门用） */
  sessionId: string | null
}>()

// [w6 T6] ui MarkdownRenderer 经 ChatViewDeps inject 消费壳层依赖。CommandDocPanel 不在 MessageStream
// provide 作用域内（走 DrawerPanel，与 DetailPane 同级），须自行 provide——否则子 MarkdownRenderer
// setup 调 useChatViewDeps() inject 缺失抛错（description + content 两个 MR 都会崩）。与 DetailPane:283 同范式。
// sessionId 可为 null，coalesce '' 后 renderMarkdown 无路径链接降级（安全）。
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
 * 非 skill 命令返回 null → 走信息卡分支。
 */
const skillPath = computed<string | null>(() => {
  const cmd = command.value
  if (!cmd || cmd.kind !== 'skill') return null
  // 优先用 pi 透传的 sourceInfo.path（含项目级 skill，解决 cwd 错位扫不到的问题）
  if (cmd.sourceInfo?.path) return cmd.sourceInfo.path
  // /skill:xxx 兜底：从 settings.skills 查（旧路径，sourceInfo 不可用时降级）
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
/** SKILL.md 完整 frontmatter 块（---...---），元信息卡片「复制 frontmatter」用。null = 无 frontmatter 或未加载。 */
const skillFrontmatter = ref<string | null>(null)
/**
 * [RD-2#3/#4] SKILL.md 加载态四态：loading（请求在途，切换命令即进入——正文清空防串内容）/
 * loaded（读完，content 仍可能为空串 = 无文档正文）/ failed（两路守门均拒绝或读取异常，
 * 显式失败文案区别于「无文档正文」空态）/ idle（无 skill 路径）。
 */
const skillLoadState = ref<'idle' | 'loading' | 'loaded' | 'failed'>('idle')
/** 防重入标记：避免 watch 多次触发时并发发请求（竞态导致旧请求覆盖新结果） */
let loadingPath: string | null = null

// ── 失效重读（realtime-file-refresh E9 / F16，[D5 用户裁决回写] 纳入）──

/** 当前文档的 etag 记账（E5）：path 绑定——切文档后旧 etag 不参与新路径的 ifNoneMatch */
let docEtag: { path: string; etag: string } | null = null

/** 清空正文/元信息与 etag 记账（P2-4：正文清空后旧 etag 不得再参与 ifNoneMatch 短路） */
function clearDocBody(): void {
  skillContent.value = null
  skillFrontmatter.value = null
  docEtag = null
}
/**
 * 失效重读队列（E7 尾随重拉的 doc 面组装，1 跑 + 1 排零 timer，C-data-18 禁手写同构）：
 * 组件实例级（`<script setup>` 顶层声明，随组件挂载建立 / 卸载销毁；DrawerPanel 按 activeTab
 * 条件挂载保证同时单实例）+ path key。无跨实例共享状态，不属模块级缓存（无 @data-owner 登记义务）。
 */
const docReload = createInflightDedup<void>({ trailing: true })
/** 加载序号（L3 并发检查，useDetailPane.loadTokens 同形态）：切换加载 vs 失效重读后发者胜，
 *  在途慢响应不回写（失效重读的新内容不得被先发的切换加载旧行为覆盖，反之亦然） */
let docLoadSeq = 0

/** 元信息卡片复制 + 反馈态（name/路径/description/frontmatter 各一个 key，copied===key 时切 Check 图标） */
const { copied, copy } = useCopy()
/** description 折叠阈值：超过此字符数显示展开/收起按钮（line-clamp-2 截断） */
const DESC_CLAMP_THRESHOLD = 80
/** description 折叠态：长描述（超过 DESC_CLAMP_THRESHOLD）默认折叠 2 行，点击展开/收起。切换 skill 重置为折叠 */
const descExpanded = ref(false)
const descNeedsClamp = computed(() => (skillDescription.value?.length ?? 0) > DESC_CLAMP_THRESHOLD)

/**
 * 解析 SKILL.md 开头的 YAML frontmatter 块（--- ... ---）。
 * 返回 { frontmatter: 完整 ---...--- 块（元信息卡片「复制 frontmatter」用）， body: 剥掉后的正文 }。
 * frontmatter 是元数据（name/description/triggers），若不剥会被 MarkdownRenderer 当正文渲染：
 * ---→分割线、key:value→段落，整块元数据泄漏成正文。正则锚定 ^---，正文里的 --- 不会误伤；无 frontmatter 原样返回。
 */
function parseFrontmatter(content: string): { frontmatter: string | null; body: string } {
  const m = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/)
  return m ? { frontmatter: m[0], body: content.slice(m[0].length) } : { frontmatter: null, body: content }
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
    // 防竞态：异步期间用户已切到别的命令或新加载/重读已发起（序号失效）——丢弃本次结果。
    if (!stale()) {
      if (result.notModified) {
        // E5 短路：正文已在屏且未变（切换重入清空正文时 etag 同清，不会命中此处）
        skillLoadState.value = 'loaded'
      } else {
        const { frontmatter, body } = parseFrontmatter(result.content)
        skillContent.value = body
        skillFrontmatter.value = frontmatter
        skillLoadState.value = 'loaded'
      }
      if (result.etag) docEtag = { path, etag: result.etag }
    }
  } catch (e) {
    // [RD-2#3] 两路守门均拒绝（路径既不在 cwd 下也不在白名单）或读取异常：留日志（带 path）
    // + 显式失败态——不再并入「无文档正文」空态（用户无法区分「文档坏了」与「没写文档」）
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
// （请求期间头部已是新条目，残留上一文档正文 = 串内容误读）
watch(
  skillPath,
  (path) => {
    descExpanded.value = false
    // [prune-adversarial wave2 P2-4] 切换即清正文并同清 etag：旧 etag 参与 ifNoneMatch
    // 短路会让已清空的正文在 notModified 回执下永久留白。
    clearDocBody()
    // 使在途切换加载回执作废（否则 seq 未变仍可回写旧文档正文/失败态）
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
// 静默重读（E9 同构：1 跑 + 1 排，file.read 带 ifNoneMatch；fact-check N-23：不经切换键
// watch——watch 先清正文进 loading 态，静默路径正文就地替换不闪 loading 不清空）。
// cwd 外文档（用户级 skill 目录）无事件，由 F9 动作边沿补偿（design 显式不做表登记边界）。

/** 文档绝对路径 → 相对 cwd 路径（与 file:changed 帧的 path 同基比对）；cwd 外/无 cwd → null */
function docRelativePath(sid: string | null, absPath: string): string | null {
  if (!sid) return null
  const cwd = useSessionStore().list.find((s) => s.id === sid)?.cwd ?? null
  if (!cwd) return null
  return resolvePreviewPath(cwd, absPath).relative
}

/**
 * 静默重读：notModified → 不动正文（零成本）；全量 → 就地替换正文，不进 loading、不清空；
 * 失败 → 既有失败态（command-doc-load-failed，api.md 降级行为）。
 */
async function reloadSkillDoc(path: string): Promise<void> {
  await docReload.run(`doc\u0000${path}`, async () => {
    if (skillPath.value !== path) return
    const seq = ++docLoadSeq
    try {
      const result = await fetchSkillDocFresh(path, seq)
      if (result === null) return
      if (!result.notModified) {
        const { frontmatter, body } = parseFrontmatter(result.content)
        skillContent.value = body
        skillFrontmatter.value = frontmatter
      }
      if (result.etag) docEtag = { path, etag: result.etag }
      // [prune-adversarial wave2 P1-4] 最新重读接替加载态收敛：notModified 亦须从
      // loading 复位为 loaded（切换加载回执已被 seq 判 stale 提前 return）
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
  // 正文已空时不带旧 etag（切文档已清 etag，双保险防 notModified 留白）
  const etag = skillContent.value !== null && docEtag?.path === path ? docEtag.etag : undefined
  let result = await readSkillDoc(path, etag)
  if (skillPath.value !== path || stale()) return null
  if (result.notModified && skillContent.value === null) {
    // 防御：notModified 不携带正文而本地正文缺失 → 无 etag 全量重读一次
    result = await readSkillDoc(path, undefined)
    if (skillPath.value !== path || stale()) return null
  }
  return result
}

// [prune-adversarial wave2 P3-4 / wave3 P5-1] 补偿边沿（F9 / F16 边界：cwd 外文档无
// file:changed 事件）：面板打开由 watch(skillPath, { immediate }) 首读；窗口聚焦 / 切 session
// 经可见面统一入口重读当前文档（走既有 notModified/etag 静默通路，不闪 loading 不清空正文）。
// 切 session 的 props 传播时序由统一入口的微任务复评承载（refreshVisibleFaces），面板不再
// 自建 props.sessionId 旁路 watcher（单一事实源，避免同一边沿双拉）。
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

// ── [RD-2#3] 失败态「打开所在目录」动作（复用既有 reveal-in-folder IPC 机制，与
//    TraceInspector 损坏行恢复指引同款；~ 前缀路径 renderer 无 homedir 不展开，不给出动作）──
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
