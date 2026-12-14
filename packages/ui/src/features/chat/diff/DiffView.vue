<!--
  DiffView —— git diff patch 结构化着色渲染（detail-renderers 系列）。

  把 git.getDiff 返回的 unified diff patch 文本（裸 string）解析为 hunks/lines，
  行级着色 + 字符级高亮。全部用 Tailwind 工具类，色值在 tailwind.config.ts 注册为
  color-mix 派生（跟随 --success/--danger/--bg-input 自动适配主题），scoped style 仅保留
  shiki :deep(span) 双主题切换（Tailwind 无法表达的 escape hatch）。

  背景策略：diff-view 容器用 bg-bg-input 作独立 canvas 底色（暗 #1e1f24 / 亮 #f1f3f6），
  让色块对比度不随外层面板底色（surface vs bg-elevated）漂移。canvas 选用语义契合的
  已有 token（凹陷输入区），不新增设计 token。
  canvas 必须覆盖完整内容宽度：diff 代码经 shiki <pre> 渲染，<pre> 的 UA white-space:pre
  让长行不换行（盖过 diff-code span 的 whitespace-pre-wrap 意图），溢出 .diff-view 撑宽
  detail-content（overflow-auto，透明背景）触发横向滚动。.diff-view 默认 block width:auto
  只覆盖容器宽，bg-input 画不到溢出区，滚动后露出 detail-content 的 surface 背景，与 canvas
  不一致。w-max min-w-full 让 .diff-view 撑到 max-content（最长行宽），min-w-full 兜底窄内容
  撑满容器，canvas 完整覆盖滚动区，横向滚动后背景一致。

  三层着色：
    - 行级：bg-diff-add-bg / bg-diff-del-bg（color-mix success/danger 18%，叠加 canvas，对比度 ~1.2-1.4:1）
    - 字符级：bg-diff-add-strong / bg-diff-del-strong（color-mix 45%，叠加行背景，对比度 ~2.2:1）
    - 文字：fg/shiki-dark，在所有背景上 >=4.5:1（WCAG AA）

  代码内容经 shiki 整体高亮（每 hunk 拼接代码体一次性 codeToHtml，再按行拆回 +/- 行），
  兼得语法高亮与 diff 语义着色。有 segments 的行跳过 shiki，改用纯文本 segment 渲染
  （牺牲语法高亮换取字符级 diff 精度，与 GitHub PR 内联 diff 行为一致）。

  v-html 受控点：仅 shiki 高亮片段（codeLines）经 v-html 注入，shiki 转义所有非 token 文本，
  XSS 安全（与 MarkdownRenderer/CodeBlock 同论证）。行号、+/- 符号、meta 行、segments 均用文本插值。

  首次 shiki 加载异步：未就绪时降级为纯文本行（无语法高亮，仍有 +/- 语义色）。
-->
<template>
  <div v-if="parsed.hunks.length" class="diff-view w-max min-w-full bg-bg-input font-mono text-[length:var(--text-xs)] leading-[1.5]">
    <!-- 高亮失败显形（RD-2#2）：内容仍按原始行纯文本渲染（+/- 语义色保留），不静默丢高亮 -->
    <div v-if="renderFailed" class="px-2 py-0.5 text-neutral-dim" data-testid="diff-highlight-failed">
      {{ t('panel.detail.highlightFailed') }}
    </div>
    <div v-for="(hunk, hi) in parsed.hunks" :key="hi" class="diff-hunk">
      <!-- hunk 头：@@ -a,b +c,d @@ -->
      <div class="diff-hunk-header px-2 py-0.5 text-neutral-dim">
        {{ hunk.lines[0]?.content }}
      </div>
      <!-- 行列表。data-line 标记 newNo（有值行），供 DetailPane 选区反推行号（FR-4 diff 模式） -->
      <div
        v-for="(line, li) in codeLines(hunk, hi)"
        :key="li"
        class="flex"
        :class="lineRowClass(line)"
        :data-line="line.newNo ?? ''"
      >
        <!-- 行号槽：oldNo / newNo。newNo 可点击注入该行 file 引用（FR-5） -->
        <span class="w-10 shrink-0 select-none px-1 text-right text-[color-mix(in_oklch,var(--neutral-dim)_60%,transparent)]">{{ line.oldNo ?? '' }}</span>
        <span
          v-if="line.newNo !== undefined && injectable"
          class="w-10 shrink-0 cursor-pointer select-none px-1 text-right text-[color-mix(in_oklch,var(--neutral-dim)_60%,transparent)] transition-colors hover:text-accent"
          :title="t('panel.detail.injectFileRef')"
          @click="onLineClick(line)"
        >{{ line.newNo }}</span>
        <span v-else class="w-10 shrink-0 select-none px-1 text-right text-[color-mix(in_oklch,var(--neutral-dim)_60%,transparent)]"></span>
        <!-- +/- 符号槽 -->
        <span class="w-4 shrink-0 select-none text-center" :class="signClass(line)">{{ sign(line) }}</span>
        <!-- 代码内容：shiki 高亮片段 v-html，降级纯文本。 -->
        <!-- eslint-disable-next-line vue/no-v-html -- shiki codeToHtml 转义所有非 token 文本，与 MarkdownRenderer/CodeBlock 同论证 -->
        <span v-if="line.html" class="diff-code min-w-0 flex-1 whitespace-pre-wrap break-all" :class="line.type === 'context' ? 'text-[color-mix(in_oklch,var(--neutral-fg)_80%,transparent)]' : ''" v-html="line.html" />
        <!-- 字符级 diff：配对的 del/add 行有 segments，按 segment 渲染纯文本 + 字符级背景 -->
        <span
          v-else-if="line.segments"
          class="diff-code min-w-0 flex-1 whitespace-pre-wrap break-all"
          :class="textContentClass(line)"
        >
          <span
            v-for="(seg, si) in line.segments"
            :key="si"
            :class="segmentClass(seg.kind, line.type)"
          >{{ seg.text }}</span>
        </span>
        <span v-else class="min-w-0 flex-1 whitespace-pre-wrap break-all" :class="textContentClass(line)">{{ line.content }}</span>
      </div>
    </div>
  </div>
  <!-- 空 patch（无 hunk） -->
  <div v-else class="flex h-full flex-col items-center justify-center gap-2 p-4 text-center">
    <GitCompare class="size-6 text-neutral-dim opacity-40" />
    <p class="text-[length:var(--text-2xs)] text-neutral-dim opacity-55">{{ t('panel.detail.noDiff') }}</p>
  </div>
</template>

<!-- [C4] 未高亮降级行缓存工厂（双 script 块：工厂供单测直消费引用恒等契约，运行时 WeakMap
     实例在 setup 闭包内创建——组件实例级，非模块级可变量；见下方模块块注释） -->
<script lang="ts">
// parseDiff 导入统一收在本模块块（双 script 块合并编译，setup 块共用同一导入，避免类型重复声明）
import { parseDiff, type ParsedDiff, type DiffHunk, type DiffLine, type DiffSegment } from './parseDiff'

/** 扩展 DiffLine：带高亮后的 html（shiki 拆行结果） */
export interface RenderedLine extends DiffLine {
  html: string
}

/** 降级行缓存（每组件实例一份工厂闭包）。 */
export interface FallbackHunkLineCache {
  linesOf(hunk: DiffHunk): RenderedLine[]
}

/**
 * [C4] 未高亮降级路径的行缓存工厂（frontend-incremental-impl Stage 3）。
 *
 * 高亮未就绪时每次 codeLines 调用都对 hunk.lines 全量克隆补 html:''（千行 hunk 每帧
 * 千个对象）；patch 内 DiffHunk 对象引用稳定（parseDiff 产物在 patch 生命周期内不变），
 * WeakMap 按 hunk 引用缓存降级行数组：命中直接返回同一数组引用，未命中才构造并缓存。
 * patch 切换后旧 hunk 对象被 GC，条目随之回收，无泄漏。正确性锚：hunk 引用同 ⇒ lines
 * 内容同（不可变替换）⇒ 降级行值恒等；高亮就绪后 renderedHunks 接管，本缓存不再被读。
 */
export function createFallbackHunkLineCache(): FallbackHunkLineCache {
  const fallbackHunkLines = new WeakMap<DiffHunk, RenderedLine[]>()
  return {
    linesOf(hunk) {
      const hit = fallbackHunkLines.get(hunk)
      if (hit !== undefined) return hit
      const built: RenderedLine[] = hunk.lines.map((l) => ({ ...l, html: '' }))
      fallbackHunkLines.set(hunk, built)
      return built
    },
  }
}
</script>

<script setup lang="ts">
/**
 * diff 着色渲染器。
 * - parseDiff 解析 patch → hunks（纯函数，logic/parseDiff.ts）
 * - 每 hunk 的代码体（context/add/del 行 content）拼接后整体 shiki 高亮，按行拆回
 *   （shiki 单行高亮无上下文效果差且性能差；整体高亮是 diff2html 等标准做法）
 * - 高亮未就绪时降级纯文本（仍有 +/- 语义色背景）
 */
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { GitCompare } from '@lucide/vue'
import { highlightCode } from '../markdown'
import { extToLang } from './file-type'

const { t } = useI18n()

const props = withDefaults(
  defineProps<{
  /** unified diff patch 文本（git.getDiff 返回） */
  patch: string
  /** 文件路径（用于推断 shiki 语言；从 patch 内 +++ b/xxx 也可，但 path 更可靠） */
  path?: string
  /** newNo 是否可点击注入 #file:L 引用（FR-5）：DetailPane 上下文可注入；trace 块内
   *  复用时（tool-detail-rich）无注入收尾，传 false 关闭可点击 affordance */
  injectable?: boolean
}>(),
  { injectable: true },
)

/**
 * FR-5: 行号点击注入该行 file chip 到 composer。
 * payload: path（props.path）+ lineNo（优先 newNo，无则 oldNo，用于 #file:Lno 引用）。
 */
const emit = defineEmits<{
  lineInject: [payload: { path: string; lineNo: number }]
}>()

/**
 * 行号点击：emit 行引用信息（FR-5）。仅用 newNo（改动后行号）。
 * 纯删除行（newNo undefined）不可点击注入——该行在新文件已不存在，注入 :L<oldNo>
 * 语义错误（指向被删行）。模板 v-if="line.newNo !== undefined && injectable" 已挡住删除行
 * 与 injectable=false（trace 块复用）的渲染，此处 return 是防御性兜底。
 */
function onLineClick(line: { oldNo?: number; newNo?: number }): void {
  if (!props.path) return
  if (line.newNo === undefined) return
  emit('lineInject', { path: props.path, lineNo: line.newNo })
}

const parsed = ref<ParsedDiff>({ hunks: [] })

/** 高亮失败显形（RD-2#2）：shiki 高亮环节抛错时置位，模板显式「高亮失败，已降级纯文本」
 *  分支——内容仍按原始行渲染（+/- 语义色保留），用户可见降级而非静默丢高亮。 */
const renderFailed = ref(false)

/** 每个 hunk 的渲染行缓存（高亮后），按 hunk 索引存 */
const renderedHunks = ref<RenderedLine[][]>([])

/** [C4] 降级行缓存（工厂闭包 WeakMap，实例级随组件生命周期） */
const fallbackHunkLineCache = createFallbackHunkLineCache()

/**
 * 模板取第 hi 个 hunk 的渲染行。
 * 高亮未就绪时 renderedHunks[hi] 为空，模板走 line.html='' 的纯文本降级分支。
 */
function codeLines(hunk: DiffHunk, hi: number): RenderedLine[] {
  const rendered = renderedHunks.value[hi]
  if (rendered && rendered.length === hunk.lines.length) return rendered
  // 降级：未高亮，用原始 line 补 html='' 走纯文本（[C4] 同 hunk 复用同一数组引用）
  return fallbackHunkLineCache.linesOf(hunk)
}

function sign(line: RenderedLine): string {
  return line.type === 'add' ? '+' : line.type === 'del' ? '−' : line.type === 'meta' ? '' : ''
}
function signClass(line: RenderedLine): string {
  if (line.type === 'add') return 'text-success'
  if (line.type === 'del') return 'text-danger'
  return 'text-[color-mix(in_oklch,var(--neutral-dim)_40%,transparent)]'
}
function lineRowClass(line: RenderedLine): string {
  if (line.type === 'add') return 'bg-diff-add-bg'
  if (line.type === 'del') return 'bg-diff-del-bg'
  if (line.type === 'hunk') return 'bg-surface-2'
  return ''
}
function textContentClass(line: RenderedLine): string {
  if (line.type === 'add') return 'text-[color-mix(in_oklch,var(--success)_90%,transparent)]'
  if (line.type === 'del') return 'text-[color-mix(in_oklch,var(--danger)_90%,transparent)]'
  return 'text-[color-mix(in_oklch,var(--neutral-fg)_80%,transparent)]'
}
/**
 * 字符级 diff segment 着色：
 * - add 行的 add 片段：bg-diff-add-strong（比行级 add-bg 更深，叠加后双重颜色显眼）
 * - del 行的 del 片段：bg-diff-del-strong
 * - normal 片段：无额外背景（继承行级背景）
 */
function segmentClass(kind: DiffSegment['kind'], lineType: DiffLine['type']): string {
  if (kind === 'add' && lineType === 'add') return 'bg-diff-add-strong'
  if (kind === 'del' && lineType === 'del') return 'bg-diff-del-strong'
  return ''
}

/**
 * 逐 hunk 高亮：把 hunk 内 context/add/del 行的 content 拼成一段代码，
 * shiki codeToHtml 整体高亮，再按 <span class="line"> 拆回各行 html。
 *
 * shiki codeToHtml 默认每行包一个 <span class="line">（lineOptions 之外的行为），
 * 用 DOMParser-free 的字符串拆分：取 <span class="line">...</span> 序列。
 * 简化实现：shiki 产出的每行是独立 <span class="line">，按 \n 拆 codeToHtml 输出不可靠
 * （含跨行 span），改用：对每行单独 codeToHtml 但传相同 lang（牺牲跨行 token，但 +/- 行本就是
 * 代码片段，单行高亮可接受）。最终选「单行 codeToHtml」——简单、可靠、性能可控（千行千次同步调用，
 * shiki 单例建好后纯 CPU 字符串处理，实测可接受）。
 */
async function highlightHunk(hunk: DiffHunk, lang: string): Promise<RenderedLine[]> {
  const out: RenderedLine[] = []
  for (const line of hunk.lines) {
    if (line.type === 'hunk' || line.type === 'meta') {
      out.push({ ...line, html: '' })
      continue
    }
    // 配对的 del/add 行有 segments：跳过 shiki 高亮，模板走字符级 diff 渲染分支
    if (line.segments) {
      out.push({ ...line, html: '' })
      continue
    }
    // context/未配对的 add/del 行：对 content 单行高亮
    const html = line.content ? await highlightCode(line.content, lang) : ''
    out.push({ ...line, html })
  }
  return out
}

// 序号检查（RD-2#2，范式照抄同目录 CodeBlock.vue：`const seq = ++renderSeq` + 每个 await 后
// 比对）：patch 切换后旧异步循环不得向新 diff 的 renderedHunks 写入——行数相等即被
// codeLines 采纳，旧文件正文会显示在新 patch 行号下（数据误读）。watch 源含 props.path：
// path 变化（同名切换语言推断）也要重新高亮，且重启循环使旧循环的待写结果作废。
let renderSeq = 0

watch(
  () => [props.patch, props.path] as const,
  async ([patch, path]) => {
    const seq = ++renderSeq
    renderFailed.value = false
    // 局部快照：循环内一律读本帧解析结果（不回读 parsed.value——中途被下一次 watch 重写时
    // hunks[i] 可能 undefined，旧实现会在 highlightHunk 处抛 TypeError 且无人 catch）
    let hunks: DiffHunk[] = []
    try {
      parsed.value = parseDiff(patch)
      hunks = parsed.value.hunks
      renderedHunks.value = hunks.map(() => [])
      if (!hunks.length) return
      const lang = extToLang(path ?? '')
      // 逐 hunk 高亮（串行，避免并发触发多次 shiki 调用栈）
      for (let i = 0; i < hunks.length; i++) {
        const hunk = hunks[i]
        const rendered = await highlightHunk(hunk, lang)
        // 序号检查：await 期间 patch/path 已变 → 本循环整体作废，一个结果都不写入
        if (seq !== renderSeq) return
        renderedHunks.value[i] = rendered
      }
    } catch (e) {
      if (seq !== renderSeq) return
      // 降级显形：高亮失败置 renderFailed，模板显式提示；内容仍走 codeLines 的纯文本
      // 分支（renderedHunks 停留空数组），不静默丢高亮。watch async 回调无人 catch，
      // 此处是唯一兜位点。
      console.warn(`[DiffView] highlight failed for ${props.path ?? '(unknown path)'}, degraded to plain text:`, e)
      renderFailed.value = true
    }
  },
  { immediate: true },
)
</script>

<style scoped>
/* shiki 高亮 span 双主题切换（与 CodeBlock/MarkdownRenderer 同机制）。
   [HISTORICAL] 亮色规则曾写 :global([data-theme="light"]) X :deep(Y)，Vue scoped 编译
   退化成裸 [data-theme="light"]，亮色主题下 diff 代码恒用暗色 token（浅字浅底不可读）。
   修复：整条选择器包进 :global。
   diff 行/字符级背景色（bg-bg-input / bg-diff-* / bg-surface-2）全部用 Tailwind 工具类，
   色值在 tailwind.config.ts 注册为 color-mix 派生，跟随 --success/--danger/--bg-input 自动适配主题。 */
.diff-code :deep(span) {
  color: var(--shiki-dark);
}
:global([data-theme="light"] .diff-code span) {
  color: var(--shiki-light);
}
</style>
