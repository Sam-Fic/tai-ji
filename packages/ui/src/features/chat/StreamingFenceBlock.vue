<!--
  展示组件 · 流式期未闭合代码块（MarkdownRenderer 的 streaming-fence 段，D-5/W23 R-20 占位的
  thinking-liveness 后续「机制 1」）。

  此前未闭合 fence 只有 loader + 语言名，**代码一个字都不显示**，直到 fence 闭合 / 消息 complete
  才整块高亮涌出——模型写一个上百行代码块的几十秒里用户看到的是一个小转圈（像卡住），然后整块
  出现（像大量输出）。现在：已到达源码以纯文本实时呈现，闭合 / complete 后换 shiki 高亮版。

  性能约束（每帧 tail 段重建、组件随哨兵 key 'sf' 跨帧复用）：
  - 纯文本节点：不走 v-html（每帧重解析 HTML）、不经 markdown-it、不跑 shiki（终态才跑一次）；
    每帧只补丁一个文本节点。
  - 尾部视窗：最多呈现 MAX_STREAM_LINES 行（streaming-fence-tail.ts），每帧 layout 成本有上界；
    `[contain:content]` 隔离 pre 的内部 layout / paint，不波及同级段。
  - 度量与终态 .md-codeblock 逐项对齐（header 31px = 4px 内边距 + 22px 内容 + 1px 下边框；pre
    10px 13px 内边距、mono text-sm lh1.6、--bg-input 底），finalize 换高亮版时不跳动。内边距用
    px 精确类而非 rem 刻度类：终态 CSS 按 px 写，而应用根字号是 14px（py-1 = 3.5px、py-2.5 =
    8.75px，真机实测差 1px / 1.25px）。
  - 零定时器：何时换高亮版只由 complete 事件决定（useMarkdownStreaming），流中停顿保持现状。

  html-preview 未闭合 fence 不进本组件（正文是半截文件路径，无可读内容）——MarkdownRenderer 保留
  loader 占位分流。
-->
<template>
  <div
    class="my-[0.7em] overflow-hidden rounded-[var(--radius)] border border-border"
    data-testid="md-streaming-fence"
  >
    <div class="flex items-center gap-2 border-b border-border bg-[color:var(--surface-hover)] py-[4px] pl-3 pr-1.5">
      <span class="inline-flex size-[22px] shrink-0 items-center justify-center text-accent [transform:translateZ(0)]">
        <!-- eslint-disable-next-line vue/no-v-html -- 硬编码常量 loader SVG（block-icon.ts RUNNING_LOADER_SVG） -->
        <span class="block size-[15px] animate-loader-spin text-accent" v-html="RUNNING_LOADER_SVG" />
      </span>
      <span
        data-testid="md-streaming-fence-lang"
        class="font-mono text-[length:var(--text-xs)] text-neutral-dim lowercase"
      >{{ lang }}</span>
      <span
        v-if="view.omitted > 0"
        data-testid="md-streaming-fence-truncated"
        class="ml-auto shrink-0 font-mono text-[length:var(--text-2xs)] text-neutral-faint tabular-nums"
      >{{ t('panel.message.streamingFenceTruncated', { n: view.omitted }) }}</span>
    </div>
    <pre
      class="m-0 overflow-x-auto bg-[color:var(--bg-input)] px-[13px] py-[10px] font-mono text-[length:var(--text-sm)] leading-[1.6] [contain:content]"
      data-testid="md-streaming-fence-code"
    ><code>{{ view.text }}</code></pre>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { MarkdownSegment } from './markdown-types'
import { RUNNING_LOADER_SVG } from './block-icon'
import { MAX_STREAM_LINES, streamTailView } from './streaming-fence-tail'

const props = defineProps<{
  /** streaming-fence 段（content = 已到达源码；lang = 语言名） */
  seg: MarkdownSegment
}>()

const { t } = useI18n()
const lang = computed(() => props.seg.lang ?? 'text')
/** 每帧一次尾部视窗计算（O(maxLines + 被省略前缀的换行计数)），不切分行数组 */
const view = computed(() => streamTailView(props.seg.content, MAX_STREAM_LINES))
</script>
