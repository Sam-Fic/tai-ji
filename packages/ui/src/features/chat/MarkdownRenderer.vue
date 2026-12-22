<template>
  <!--
    展示组件 · Markdown 渲染（W03）。
    shiki 代码高亮（VSCode 级）+ markdown-it 结构解析（标题/列表/表格/行内代码/链接）。

    渲染模式：renderMarkdownSegments 把 markdown 拆成 text 段（HTML，走 v-html）+ mermaid 段
    （源码，走 <MermaidRenderer> 组件）交替。mermaid 作为 template 里的正常 Vue 组件，
    无 Vue render 函数动态挂载（该模式不可靠，曾导致渲染失败）。

    代码块增强（fence 规则覆盖，markdown.ts）：语言标签 + 复制按钮（事件委托）。

    双主题（ADR-0022-B：暗为默认）：shiki defaultColor:false 产出 --shiki-dark(暗)/--shiki-light(亮)
    双套 span，由 :root(暗默认) / [data-theme="light"] 的 scoped 样式切换，走 design-tokens 体系。

    v-html：text 段消费 renderMarkdown 输出，已经 markdown-sanitize 分通道净化——markdown-it html:true，
    可信段（shiki/KaTeX/md-* 契约）以 nonce 哨兵摘出-回填绕过净化，用户 HTML 走 DOMPurify 两级
    白名单（class/style/data-* 构造性全剥）。故在此受控渲染点局部放开 taste-lint vue/no-v-html。仅此组件。
  -->
  <div ref="rootRef" class="md-render select-text" :class="{ 'md-render--thinking': variant === 'thinking' }" @click="onClick">
    <!-- v-for key：增量路径用段稳定键 segId（前缀段引用与 segId 跨帧不变 → DOM 复用，R-19）；
         streaming-fence 占位段例外——segId 每帧重分配，若 key 随帧变 → 占位 DOM 重建 →
         spinner 旋转动画每帧重启（W23 review Fix-2），故用固定哨兵 'sf'（见 segKey）；
         全量/降级路径不携带 segId → 回退 index（等价旧版行为）。s/i 前缀隔离防两类 key 撞号。 -->
    <template v-for="(seg, i) in segments" :key="segKey(seg, i)">
      <!-- eslint-disable-next-line vue/no-v-html -- text 段已经 markdown-sanitize 分通道净化（可信段摘出-回填 + 用户内容白名单），仅此受控点放开。 -->
      <div v-if="seg.type === 'text'" v-html="seg.content" />
      <!-- streaming-fence（D-5/W23，R-20）：未结束 fence 流式期不跑 shiki/mermaid。
           代码 fence → StreamingFenceBlock：已到达源码纯文本实时呈现（thinking-liveness 后续「机制 1」，此前
           只有 loader，整块代码在闭合 / complete 才涌出），complete 后 finalize 换完整渲染；
           html-preview 未结束 fence 保持 loader 占位（正文是半截文件路径，无可读内容） -->
      <StreamingFenceBlock v-else-if="seg.type === 'streaming-fence' && seg.lang !== 'html-preview'" :seg="seg" />
      <div
        v-else-if="seg.type === 'streaming-fence'"
        data-testid="md-streaming-fence"
        class="my-2.5 flex items-center gap-1.5 rounded border border-border bg-surface-2 px-2.5 py-1.5"
      >
        <span class="inline-flex size-[15px] shrink-0 items-center justify-center text-accent [transform:translateZ(0)]">
          <!-- eslint-disable-next-line vue/no-v-html -- 硬编码常量 loader SVG（block-icon.ts RUNNING_LOADER_SVG） -->
          <span class="block size-full animate-loader-spin text-accent" v-html="RUNNING_LOADER_SVG" />
        </span>
        <span data-testid="md-streaming-fence-lang" class="font-mono text-[length:var(--text-2xs)] font-semibold lowercase tracking-[0.08em] text-neutral-dim">{{ seg.lang }}</span>
      </div>
      <!-- html-preview 段（chat-html-support §6.3 D3，v16 内联容器）：纯路径载荷走
           HtmlPreviewInline 组件（不经 v-html/净化信任槽）；路径解析矩阵与 ④路同源——
           props.resourceBaseDir 覆盖优先、缺省由容器经 deps.sessionCwdOf 拿 session cwd。
           源码态经 #source 作用域插槽由本组件承接渲染（fence 高亮通道）：渲染能力由宿主
           单向下供，容器不反向 import 本组件（无组件间静态循环依赖）。插槽内容里的
           <MarkdownRenderer> 是 SFC 文件名隐式自引用——递归有界：容器把源码包进 html
           fence，包裹后不再是 html-preview 语法区，嵌套实例不会命中本分支。 -->
      <HtmlPreviewInline
        v-else-if="seg.type === 'html-preview'"
        :path="seg.content"
        :session-id="props.sessionId"
        :resource-base-dir="props.resourceBaseDir"
      >
        <template #source="{ markdown }">
          <MarkdownRenderer
            :content="markdown"
            :session-id="props.sessionId"
            class="p-1.5"
            data-testid="html-preview-source"
          />
        </template>
      </HtmlPreviewInline>
      <MermaidRenderer v-else :source="seg.content" />
    </template>
    <!-- 歧义文件选择浮层：裸 basename 多匹配时弹出（锚定到点击的 <a>，portal 到 body） -->
    <AmbiguousFilePopover
      :open="!!ambiguousState"
      :basename="ambiguousState?.basename ?? ''"
      :candidates="ambiguousCandidates"
      :anchor-el="ambiguousState?.anchorEl ?? null"
      @update:open="(v) => { if (!v) ambiguousState = null }"
      @select="onAmbiguousSelect"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * Markdown 渲染器（w6 迁 ui，deps 注入重构）。
 * - D-5 增量消费（W23）：流式渲染状态机在 useMarkdownStreaming（rAF 节流 + latest-wins 串行 +
 *   前缀段引用恒等缓存 + tail 段每帧重建 + streaming-fence 占位/finalize + 卸载清理）；
 *   渲染模式 = deps.renderMarkdownIncremental（必填注入，无全量回退路径）
 * - 文件路径经 deps.onFileClick/openDrawer 桥接；歧义浮层选中是本组件本地编排
 *   （onAmbiguousSelect → onFileClick + openDrawer + 清浮层状态）
 * - 代码块复制是 DOM 副作用（v-html 内），ui 内本地处理（base64 解码 data-code + is-copied class）
 * - mermaid 段走 <MermaidRenderer>（经 deps.renderMermaid 渲染 SVG）
 */
import { nextTick, ref, watch } from 'vue'
import type { FileNode } from '@taiji/shared'
import type { MarkdownSegment } from './markdown-types'
import { findByBasename } from '../../lib/file-basename'
import { RUNNING_LOADER_SVG } from './block-icon'
import AmbiguousFilePopover from './AmbiguousFilePopover.vue'
import HtmlPreviewInline from './HtmlPreviewInline.vue'
import MermaidRenderer from './MermaidRenderer.vue'
import StreamingFenceBlock from './StreamingFenceBlock.vue'
import { useChatViewDeps } from './chat-view-deps'
import { decodeB64, isOverlayBrowserHref, isRelativeHref, resolveHrefPath } from './markdown-links'
import { useMarkdownStreaming } from './composables/useMarkdownStreaming'

const props = defineProps<{
  content: string
  /** 所属 session（文件路径识别 + 歧义候选加载用）；命令文档等无 session 场景传 undefined */
  sessionId?: string | null
  /** 渲染变体：默认 undefined（正文级排版）；'thinking' 用于 thinking 块/次要过程信息。 */
  variant?: 'thinking'
  /** 所属 assistant 是否正在流式（Block text 分支透传）。true 期间未结束 fence 走 streaming-fence
   *  占位（finalize 只由翻 false（消息 complete）触发，流中停顿不提前；fence 结束标记到达时
   *  占位分支自然不进入）；false/undefined（complete/静态内容）直接完整渲染。 */
  streaming?: boolean
  /** 相对资源解析基准目录（绝对路径；设计 markdown-html-sanitize-render D4，双通道取值
   *  props 覆盖优先）：props 供 DetailPane 等静态宿主传打开文件所在目录（④路点击语义）；
   *  缺省（对话流/命令文档零模板传 props）经 deps.sessionCwdOf 拿 session cwd；两者皆缺
   *  （未知 sid）→ ④路 preventDefault 无动作（死链无害）。
   *  注意：本 props 只喂 ④路点击；img 相对 src 重写走 deps env（壳层工厂装配）——drawer
   *  宿主经工厂 override 参数使 env 与本 props 同值（D4 矩阵 drawer 行「两通道同值」）。 */
  resourceBaseDir?: string
}>()

const deps = useChatViewDeps()
// D-5 增量流式渲染状态机（content watch → rAF 节流 → 增量协议 → 渲染树，生命周期同组件实例）
const { segments } = useMarkdownStreaming(props, deps)

// ── 远程图片异步 hydrate（remote-host-parity E15/F18 + F-08-1）──────────────
// sanitize 同步 hook 只查解析器缓存表（env.imageSrcLookup 桥）：远程未缓存图两形态——
// ① 旧形态 local-file:// 直拼（本地模式或旧缓存命中产物），② F-08-1 后远程未命中
// data-remote-src 占位（不产 src：客户端 local-file 白名单字符串命中即静默错位）。
// 本通道在每轮 segments 落 DOM 后扫两类 img，经 deps.resolveImageSrc 拉取
// （readBinary → 客户端 CAS 缓存）并就地补 src；拉取失败置 data-remote-failed 显式占位
// （无 src 不可见 = 静默丢图，违反 UI 跟随事实）。缓存命中图短路（lookup 命中即 hook
// 已产出正确 URL）；并发拉取由解析器 in-flight 去重。
const rootRef = ref<HTMLElement | null>(null)

/** 从单个 img 读远程待拉路径：data-remote-src 优先（F-08-1 占位），旧直拼 src 兜底解码。 */
function remotePathOf(img: Element): string | null {
  const marked = img.getAttribute('data-remote-src')
  if (marked !== null) {
    try {
      return decodeURIComponent(marked)
    } catch {
      return null // URL 解码失败（非本管线产出的形态）：跳过不动
    }
  }
  const raw = img.getAttribute('src') ?? ''
  if (!raw.startsWith('local-file:///')) return null
  try {
    return decodeURIComponent(raw.slice('local-file:///'.length))
  } catch {
    return null
  }
}

async function hydrateRemoteImages(): Promise<void> {
  const root = rootRef.value
  const sid = props.sessionId ?? undefined
  const resolve = deps.resolveImageSrc
  if (!root || !sid || !resolve) return
  const images = root.querySelectorAll('img[src^="local-file:///"], img[data-remote-src]')
  for (const img of images) {
    const absPath = remotePathOf(img)
    if (absPath === null) continue
    if (deps.lookupImageSrc?.(sid, absPath) !== undefined) continue
    const url = await resolve(sid, absPath)
    // 段重渲染（流式帧）可能已换掉本 img：仅当标记/旧 src 仍挂着本次解析的目标时补写
    if (!img.isConnected) continue
    if (url) {
      img.setAttribute('src', url)
      img.removeAttribute('data-remote-src')
      img.removeAttribute('data-remote-failed')
    } else if (img.getAttribute('data-remote-src') !== null) {
      // F-08-1 显式失败态：拉取失败不静默消失（占位框 + alt 由 data-remote-failed CSS 呈现）
      img.removeAttribute('data-remote-src')
      img.setAttribute('data-remote-failed', '1')
    }
  }
}

watch(segments, () => {
  void nextTick().then(hydrateRemoteImages)
}, { immediate: true })

/**
 * v-for 段 key（W23 review Fix-2）：streaming-fence 占位段固定哨兵 'sf'——占位段的 segId
 * 在协议层每帧重分配（tail 段每帧重建），若 key 随帧变则占位 DOM 重建、loader 旋转动画
 * 每帧从头重启、视觉冻结在起始相位（宿主 tailwind loader-spin，周期随宿主配置）。
 * 文档级至多一个未结束 fence，哨兵不撞号。
 * 其余段沿用 segId（前缀段跨帧不变 → DOM 复用）/ index（全量降级路径）。html-preview 段
 * （fence 结束后才成段，属前缀/稳定区）走 segId——容器预检态随实例保活，不被重建重置。
 */
function segKey(seg: MarkdownSegment, i: number): string {
  if (seg.type === 'streaming-fence') return 'sf'
  return seg.segId !== undefined ? `s${seg.segId}` : `i${i}`
}

// ── 歧义文件选择浮层（多匹配 basename 点击时弹出，见 AmbiguousFilePopover）──
const ambiguousState = ref<{ basename: string; anchorEl: HTMLElement } | null>(null)
/** 歧义浮层候选（经 deps.loadFileCandidates 加载，findByBasename 过滤） */
const ambiguousCandidates = ref<FileNode[]>([])

// ambiguousState 变化 → 经 deps 桥接 useFileSearch 加载候选
watch(ambiguousState, async (st) => {
  if (!st) {
    ambiguousCandidates.value = []
    return
  }
  const sid = props.sessionId
  if (!sid) {
    ambiguousCandidates.value = []
    return
  }
  const nodes = await deps.loadFileCandidates(sid, st.basename)
  ambiguousCandidates.value = findByBasename(nodes, st.basename)
})

/** 歧义浮层选中 → 打开文件 detail + 清状态 */
function onAmbiguousSelect(path: string): void {
  deps.onFileClick(path)
  deps.openDrawer('detail', { filePath: path })
  ambiguousState.value = null
}

// ── 代码块复制反馈态（DOM imperative：v-html 内 .md-codeblock__copy 无 Vue 响应式）──
let copiedBtn: HTMLElement | null = null
let copiedTimer: ReturnType<typeof setTimeout> | null = null
// demo 权威 1.6s 后复原（specs/chat.md 3.3：成功态对勾图标 1.6s 后复原）
const COPIED_FEEDBACK_MS = 1600

// ④⑤路链接判定/resolve 与 data-path 解码 → ./markdown-links.ts（镜像纯函数模块，设计 markdown-html-sanitize-render D4）

/**
 * v-html 内点击事件委托路由（代码块复制 / 文件路径 / 歧义 basename / 相对链接 / 外链 / 浮层浏览器）。
 * 文件操作经 deps 桥接（onFileClick/openDrawer）；浮层浏览器经 deps.openBrowser 桥接。代码块复制是 DOM 副作用，ui 本地处理。
 */
/** ① 代码块复制按钮（data-code 是 base64 编码的源码）。代码块复制是 DOM 副作用，ui 本地处理。 */
function handleCodeblockCopy(e: MouseEvent, btn: HTMLElement): void {
  e.preventDefault()
  // base64 解码失败（无合法 data-code）：code 保持空串，跳过剪贴板写入，仅保留反馈态
  let code = ''
  try {
    code = atob(btn.dataset.code ?? '')
  } catch {
    code = ''
  }
  // 非安全上下文（LAN http，如移动壳远程访问）clipboard 为 undefined——同步访问即抛
  // TypeError（.catch 接不住），检查早退且不置 is-copied（反馈态须与复制结果一致）。
  if (code && !navigator.clipboard) return
  if (code) {
    navigator.clipboard.writeText(code).catch(() => { /* 剪贴板失败静默 */ })
  }
  btn.classList.add('is-copied')
  if (copiedBtn && copiedBtn !== btn) copiedBtn.classList.remove('is-copied')
  copiedBtn = btn
  if (copiedTimer) clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => {
    btn.classList.remove('is-copied')
    if (copiedBtn === btn) copiedBtn = null
  }, COPIED_FEEDBACK_MS)
}

/** ② 含/路径文件链接（.md-filepath 带 data-path，base64 编码）→ 打开文件 detail */
function handleFilepathClick(e: MouseEvent, pathLink: HTMLElement): void {
  e.preventDefault()
  const raw = pathLink.dataset.path
  const path = raw ? decodeB64(raw) : (pathLink.textContent ?? '')
  if (path) {
    deps.onFileClick(path)
    deps.openDrawer('detail', { filePath: path })
  }
}

/** ③ 裸 basename（.md-ambiguous）：弹歧义浮层（多匹配时由 AmbiguousFilePopover 选择） */
function handleAmbiguousClick(e: MouseEvent, ambLink: HTMLElement): void {
  e.preventDefault()
  const basename = ambLink.textContent ?? ''
  if (basename) ambiguousState.value = { basename, anchorEl: ambLink }
}

/**
 * ④⑤路链接分流：相对链接 → 应用内文件详情（④路，设计 D4）；http(s) localhost/127.0.0.1 →
 * 浮层浏览器（⑤路，display-containers §7.4 URL 注入链：openBrowser(url) → 浮层壳 + BrowserPane）。
 * 其余 scheme 链接不拦截（target=_blank 默认冒泡 → setWindowOpenHandler → 系统浏览器，维持现状）。
 */
function handleAnchorClick(e: MouseEvent, anchor: Element): void {
  // 用 getAttribute 原始值判定：element.href 是浏览器绝对化后的值，相对形态失真（D4）
  const href = anchor.getAttribute('href')
  if (!href) return

  if (!isRelativeHref(href)) {
    // ⑤路浮层浏览器分流：需发起会话（view 键 + 级联/谓词锚）；无会话宿主（命令文档等）
    // 回落系统浏览器（默认冒泡）
    if (isOverlayBrowserHref(href) && props.sessionId) {
      e.preventDefault()
      deps.openBrowser(href, props.sessionId)
    }
    return
  }

  e.preventDefault()
  // 基准目录双通道（D4 传值矩阵）：props 覆盖优先（drawer 文件目录语义）；props 缺省
  // （对话流/命令文档）经 deps.sessionCwdOf 拿 session cwd；两者皆缺（未知 sid）→
  // preventDefault + 无动作（死链无害，优于窗口导航走）
  const base = props.resourceBaseDir ?? deps.sessionCwdOf?.(props.sessionId ?? '')
  if (base) {
    deps.openDrawer('detail', { filePath: resolveHrefPath(base, href) })
  }
}

/**
 * v-html 内点击事件委托路由（代码块复制 / 文件路径 / 歧义 basename / 相对链接 / 外链 / 浮层浏览器）。
 * 文件操作经 deps 桥接（onFileClick/openDrawer）。
 */
function onClick(e: MouseEvent): void {
  const target = e.target as HTMLElement

  const btn = target.closest('.md-codeblock__copy') as HTMLElement | null
  if (btn) {
    handleCodeblockCopy(e, btn)
    return
  }

  const pathLink = target.closest('.md-filepath') as HTMLElement | null
  if (pathLink) {
    handleFilepathClick(e, pathLink)
    return
  }

  const ambLink = target.closest('.md-ambiguous') as HTMLElement | null
  if (ambLink) {
    handleAmbiguousClick(e, ambLink)
    return
  }

  const anchor = target.closest('a')
  if (anchor) {
    handleAnchorClick(e, anchor)
  }
  // 其余点击：默认冒泡，不拦截
}
</script>

<style scoped>
/* ── markdown 排版（design-tokens 语义色，不硬编码）──
   全局默认已翻转：style.css 内容默认可选，交互控件统一禁选。
   .md-render div 的 select-text 类保留为显式语义标记（行为上已与全局默认一致）。 */
/* 标题六级（M3c demo 复刻）：demo workbench.css 对 .md 内标题零定制 → 权威 = 浏览器 UA
   默认档（字号/边距各档如下）；Tailwind preflight 已抹掉 UA 默认，须在此显式还原。
   行高不设（demo .md line-height 1.8 经继承进入标题）；字重 = demo --fw-bold。 */
.md-render :deep(h1),
.md-render :deep(h2),
.md-render :deep(h3),
.md-render :deep(h4),
.md-render :deep(h5),
.md-render :deep(h6) {
  font-weight: var(--fw-bold);
  color: var(--neutral-fg);
}
.md-render :deep(h1) { font-size: 2em; margin: 0.67em 0; }
.md-render :deep(h2) { font-size: 1.5em; margin: 0.83em 0; }
.md-render :deep(h3) { font-size: 1.17em; margin: 1em 0; }
.md-render :deep(h4) { font-size: 1em; margin: 1.33em 0; }
.md-render :deep(h5) { font-size: 0.83em; margin: 1.67em 0; }
.md-render :deep(h6) { font-size: 0.67em; margin: 2.33em 0; }

/* p 段内呼吸（ui-optimize-unified 决策 4）：下 margin 0.4em 小量级，多段落有可感知间距；
   [HISTORICAL] 旧值 margin:0（更旧 0.5em 0 让用户气泡列表上下多 7px 空行被裁决归零）——
   历史裁决「用户气泡列表不该有大间距感」由 0.4em 小量级满足（决策 4 衔接条款）。 */
.md-render :deep(p) {
  margin: 0 0 0.4em;
  line-height: 1.8;
}

/* 列表（M3c demo 复刻 workbench.css .md ul）：上下 margin 0.2em/0.4em 让列表作为块内
   子结构获得 demo 同款呼吸（与相邻 p 的 margin 按 CSS 规则折叠，间距不叠加）；
   缩进 1.4em（demo 权威）。[HISTORICAL] 旧值 margin:0 + 1.2em（用户气泡列表零间距裁决）
   ——0.4em 小量级下「不大间距感」仍然成立（同 p 的衔接条款），缩进档位对齐 demo。
   ol 缩进跟随 ul（demo 无 ol 内容样例，与 ul 同形取一致性；ol margin 保持 0 登记于
   M3c 报告——demo UA 默认 ol margin 无 real 对应消费场景）。 */
.md-render :deep(ul),
.md-render :deep(ol) {
  margin: 0.2em 0 0.4em;
  padding-left: 1.4em;
}
/* 恢复 Tailwind preflight 清掉的 list-style-type（preflight 对 ol/ul 设 list-style:none）。
   不恢复则 <ol> 数字编号不可见——用户气泡里的编号列表会丢编号只剩换行。 */
.md-render :deep(ul) {
  list-style-type: disc;
}
.md-render :deep(ol) {
  list-style-type: decimal;
}
.md-render :deep(li) {
  margin: 0 0 0.25em;
  line-height: 1.8;
}
/* 叠加核算（决策 4）：首/末元素的块级 margin 不参与「容器 gap + 首段 margin」叠加——
   块间 20px/12px 两档节奏由 Block/Turn 容器层单值承载（Turn.vue trace 相邻选择器），
   .md-render 首元素 top / 末元素 bottom 归零使段内呼吸与块间节奏解耦、距离可断言。
   无 > 限定：v-html 段外层有段容器 div，:last-child 逐层命中末子元素（li 内末 p、
   blockquote 内末 p 一并归零，条目/引用间距始终由其宿主元素承载）。 */
.md-render :deep(:first-child) {
  margin-top: 0;
}
.md-render :deep(:last-child) {
  margin-bottom: 0;
}
/* 编号颜色与正文一致（旧 --subtle 让编号变灰，与正文 fg 脱节）；
   strong 字重显式取 demo --fw-bold（preflight 的 bolder 在嵌套强调下会漂移档位） */
.md-render :deep(li)::marker {
  color: var(--neutral-fg);
}
.md-render :deep(strong) {
  font-weight: var(--fw-bold);
}

.md-render :deep(blockquote) {
  border-left: 2px solid var(--border-strong);
  padding-left: 0.85em;
  margin: 0.6em 0;
  color: var(--neutral-mid);
}

/* img 布局约束（设计 D8）：README 的 width=900 截图等撑破容器——max-width 封顶 + height
   auto 保比例；垂直 margin 对齐 blockquote 同族节奏（图片是内容通道，不引入装饰）。 */
.md-render :deep(img) {
  max-width: 100%;
  height: auto;
  margin: 0.6em 0;
}

/* 远程图片 hydrate 失败占位（F-08-1）：无 src 的 img 零尺寸不可见 = 静默丢图；
   显式占位框 + alt 文本（与 ImageThumb 降级 badge 同语义：用户可见的失败态） */
.md-render :deep(img[data-remote-failed]) {
  display: inline-block;
  min-width: 120px;
  min-height: 36px;
  margin: 0.6em 0;
  padding: 4px 8px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-sm);
}
.md-render :deep(img[data-remote-failed])::before {
  content: attr(alt);
  font-family: var(--font-mono);
  font-size: 0.85em;
  color: var(--neutral-mid);
}

/* 链接正蓝（M3c demo 复刻：--link-c 职能分色，wave1 六主题挂值；demo 对话流域无 a 定制
   ——UA 默认蓝的同职能令牌化。hover 下划线保留 real 既有反馈形态）。 */
.md-render :deep(a) {
  color: var(--link-c);
  text-decoration: none;
}
.md-render :deep(a:hover) { text-decoration: underline; }

/* 文件路径链接：等宽 + 下划线点示，区别于普通外链（提示是文件而非网页） */
.md-render :deep(.md-filepath) {
  font-family: var(--font-mono);
  font-size: 0.9em;
  color: var(--accent);
  text-decoration: underline dotted;
  text-underline-offset: 2px;
  cursor: pointer;
}
.md-render :deep(.md-filepath:hover) {
  text-decoration: underline;
}

/* 行内代码：R4 chip 形态（demo workbench.css）——圆角弱底 + 1px 细边框，字号比正文
   小一档 0.85em；底/字色消费 --md-code-bg/fg（style.css 挂值，字 = 主前景 85% 混
   code-c 微暖档）。对比断言见 contrast-tokens.test.ts 场景 2③（≥4:1，朱印豁免行见该文件）。
   [HISTORICAL] 旧底色直引 --surface-2（无专属字色、随正文继承）——明度差过大且
   不随主题 accent 成色，随决策 5 退役。 */
.md-render :deep(code:not(pre code)) {
  font-family: var(--font-mono);
  font-size: 0.85em;
  background: var(--md-code-bg);
  color: var(--md-code-fg);
  border: 1px solid var(--border);
  padding: 0.1em 0.35em;
  border-radius: var(--radius-sm);
}

/* ── 代码块容器（fence 规则覆盖产出 .md-codeblock）──
   shiki 产出的 <pre class="shiki"> 被包在 .md-codeblock 内，外层统一控制圆角/边框/overflow。
   header 含语言标签（左）+ 复制按钮（右）。复制按钮 icon 用 CSS 伪元素 + .is-copied 切换。
   代码区底色：pre 用 var(--bg-input)（min-dark/min-light 透明底，跟随全部主题/preset），
   header 用 --surface-2。 */
.md-render :deep(.md-codeblock) {
  margin: 0.7em 0;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
}
/* header（M3c demo 复刻 .cb-head）：padding 4px 6px 4px 12px / hover 底（demo --hover ↔
   --surface-hover）/ gap 8px；两端对齐由 space-between 承担（demo = 语言标签 + auto-margin
   复制钮，构图等效）。 */
.md-render :deep(.md-codeblock__header) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 6px 4px 12px;
  background: var(--surface-hover);
  border-bottom: 1px solid var(--border);
}
.md-render :deep(.md-codeblock__lang) {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--neutral-dim);
  text-transform: lowercase;
}
.md-render :deep(.md-codeblock__copy) {
  appearance: none;
  border: 0;
  background: transparent;
  cursor: pointer;
  width: 22px;
  height: 22px;
  padding: 0;
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-xs);
  color: var(--neutral-dim);
  transition: color var(--duration-fast) var(--ease), background var(--duration-fast) var(--ease);
}
/* 热区外扩 24px（demo .cb-copy::after，specs/chat.md 3.3）：视觉 22px 不变，命中区 24px */
.md-render :deep(.md-codeblock__copy::after) {
  content: '';
  position: absolute;
  inset: -1px;
}
.md-render :deep(.md-codeblock__copy:hover) {
  color: var(--neutral-fg);
  background: var(--bg-elevated);
}
/* 复制 icon：默认 Copy（用 inline SVG mask），已复制态用 .is-copied 切换为 Check。
   v-html 内不能用 Vue 组件 icon，用 CSS background + currentColor mask 实现 icon 着色。 */
.md-render :deep(.md-codeblock__copy::before) {
  content: '';
  display: block;
  width: 13px;
  height: 13px;
  background-color: currentColor;
  /* Copy icon（lucide copy path） */
  -webkit-mask: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><rect x='9' y='9' width='13' height='13' rx='2' ry='2'/><path d='M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'/></svg>") center / contain no-repeat;
  mask: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><rect x='9' y='9' width='13' height='13' rx='2' ry='2'/><path d='M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'/></svg>") center / contain no-repeat;
}
.md-render :deep(.md-codeblock__copy.is-copied) {
  color: var(--success);
}
.md-render :deep(.md-codeblock__copy.is-copied::before) {
  /* Check icon（lucide check path） */
  -webkit-mask: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><polyline points='20 6 9 17 4 12'/></svg>") center / contain no-repeat;
  mask: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><polyline points='20 6 9 17 4 12'/></svg>") center / contain no-repeat;
}

/* shiki <pre>：被容器包住后去掉自身 margin/圆角，仅保留内边距 + 横向滚动。
   内边距 10px 13px / 字号 13px（--text-sm，demo .codeblock pre = fs-base 档；M3c 对齐）。
   背景用 --bg-input（凹陷容器语义，跟随 6 套主题；min 系列 shiki 主题背景透明）。 */
.md-render :deep(.md-codeblock pre.shiki) {
  margin: 0;
  padding: 10px 13px;
  border-radius: 0;
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: 1.6;
  background: var(--bg-input);
}
.md-render :deep(.md-codeblock pre.shiki code) {
  font-family: inherit;
  background: transparent;
  padding: 0;
}

/* mermaid 容器：居中 + 内边距（MermaidRenderer 内的 .md-mermaid-wrap） */
.md-render :deep(.md-mermaid) {
  margin: 0.8em 0;
  text-align: center;
}

/* 表格滚动 CSS 化（原 .md-table-wrap div 包裹已删——markdown.ts 不再产出 wrapper，
   table 直挂滚动能力）：GitHub 全套四条声明缺一不可——只写 display:block+overflow 时
   块盒默认撑满容器、收缩只发生在内部匿名 table 盒，出现「全宽外框 + 收缩网格 + 外框
   内大片空白」的混合形态；补 width:max-content 后窄表真收缩、max-width:100% 封顶，
   超宽表横向滚动不撑宽 .md-render / detail-content。窄表收缩到内容宽 = GitHub 同形态
   （显式接受的行为变化，设计 §3.5）。border/radius/margin 自原 wrapper 迁移直挂。 */
.md-render :deep(table) {
  display: block;
  overflow-x: auto;
  width: max-content;
  max-width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  margin: 0.7em 0;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.92em;
}
/* th/td 规则拆两条（th/td 对齐转写的配套条件，设计 D3 R5/R6）：border/padding 无条件
   ——整条加检查会让带 align 的单元格连边框内边距一起丢；仅 text-align 移入 :not([align])
   检查——无 align 属性兜底 left（维持现状视觉基线），有 align 属性（markdown-it 的
   style 经 markdown.ts 转写而来）时检查不命中、HTML 呈现属性生效（align 优先级低于
   任何作者规则，转写不同批改宿主 CSS 则列对齐回归依旧）。
   min-width 列宽地板同样留无条件侧：地板与列对齐无关，进检查会让带 align 的列丢地板。 */
.md-render :deep(th),
.md-render :deep(td) {
  border-right: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  padding: 5px 9px;
  /* 列宽地板（CJK min-content 修正，2026-09-18）：table 的 width:max-content +
     max-width:100% 夹紧后，auto table layout 把所有列压向各自 min-content。拉丁文
     min-content = 最长单词（合理地板），CJK = 任意两个汉字间都是合法断行点 → 1 个
     汉字（病态地板）：短中文标签列（「维度」「报告目录」）会被合法压成 1 字宽竖排，
     而含长 inline code token 的列 min-content 大、占住大部分宽度。抬地板到 4em 后
     表头不再竖排（border-box 含 1.2em padding ≈ 2.8 字空间；4 字标签仍可折 2 行——
     地板语义是兜底非撑满，列有余量时照常伸长）。
     已披露代价：① 窄表轻微变蓬（1 格内容的 2 列表 ~50px → ~105px）；② 多列表在
     split mode 窄面板下从「挤扁」变「横向滚动」——挤扁不可读，滚动是上方
     overflow-x:auto 设计好的逃生口，方向上更优。
     否决备案：word-break:keep-all（让 CJK min-content = 整段）在窄容器下会把无标点
     长中文变成不可断 → 表格被迫横滚，比现状更糟；table-layout:fixed + colgroup 百分比
     需 renderer 侧改造且 fixed 下不可断 code token 会溢出单元格，留作后续升级。
     布局回归检查（jsdom 无 layout 引擎，单测不可行）：e2e/markdown-table-layout.spec.ts
     @p0-smoke（L1 行为轨）。 */
  min-width: 4em;
}
.md-render :deep(th:not([align])),
.md-render :deep(td:not([align])) {
  text-align: left;
}
.md-render :deep(th:last-child),
.md-render :deep(td:last-child) {
  border-right: 0;
}
.md-render :deep(tbody tr:last-child td) {
  border-bottom: 0;
}
/* 表头（M3c demo 复刻 .mds th）：bg-input 底（demo --card-inset）+ 12px 字号（--text-xs，
   demo fs-md）+ fw-mid；td 次级正文色（demo .mds td = --fg-2 ↔ --neutral-fg-2，wave1 挂值） */
.md-render :deep(th) {
  background: var(--bg-input);
  font-size: var(--text-xs);
  font-weight: var(--fw-mid);
  color: var(--neutral-fg);
}
.md-render :deep(td) {
  color: var(--neutral-fg-2);
}

.md-render :deep(hr) {
  border: 0;
  border-top: 1px solid var(--border);
  margin: 1em 0;
}

/* ── shiki 双主题切换（defaultColor:false，min-dark/min-light 透明底）──
   [HISTORICAL] 亮色切换曾写 :global([data-theme="light"]) X :deep(Y)，Vue scoped 编译
   把「:global 开头 + :deep 结尾」的组合退化成裸 [data-theme="light"]（只匹配 html 元素），
   亮色规则从未作用于代码块——亮色主题下代码块恒为暗色画布。修复：整条选择器包进
   :global（compileStyle 验证输出 [data-theme="light"] .md-render .shiki span）。
   代码块底色由 .md-codeblock pre.shiki 的 var(--bg-input) 提供（跟随全部主题），
   shiki 只提供语法 token 色（明暗两档，独立彩色通道不跟 accent 走）。 */
.md-render :deep(.shiki span) {
  color: var(--shiki-dark);
}

:global([data-theme="light"] .md-render .shiki span) {
  color: var(--shiki-light);
}

/* ── thinking variant：次要过程信息的降级排版 ──
   用于 thinking 块等「过程性次要信息」语境。
   设计取向（impeccable critique 确认）：
   - 标题用 --reasoning（紫）而非 --fg（白），避免与正文 summary 白标题撞色，保持紫色语义族
   - li::marker / blockquote 压到 --subtle（三级灰），结构存在但不抢戏
   - strong 回升到 --fg，提供强调层级（muted 段落里 fg 粗体是唯一强调点）
   - p 行高随全局 1.8（决策 7 为不分 variant 的全局规则，thinking 无覆盖——thinking 直挂
     文本与 p/li 同 1.8，流中/流毕跳变已消除（2026-10-11 按 demo 权威执行）），段落间距与正文一致 */
.md-render--thinking :deep(h1),
.md-render--thinking :deep(h2),
.md-render--thinking :deep(h3),
.md-render--thinking :deep(h4) {
  color: var(--reasoning);
}
.md-render--thinking :deep(li)::marker {
  color: var(--neutral-dim);
}
.md-render--thinking :deep(blockquote) {
  color: var(--neutral-dim);
  border-left-color: var(--border-strong);
}
.md-render--thinking :deep(blockquote) p {
  color: var(--neutral-dim);
}
.md-render--thinking :deep(strong) {
  color: var(--neutral-fg);
  font-weight: 600;
}
</style>
