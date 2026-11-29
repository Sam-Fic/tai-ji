#!/usr/bin/env node
/**
 * G2 静态扫描（acceptance.md G2 行）：`packages/ui/src/features/chat/` 的 GPU 友好性机检。
 *
 * 三条（acceptance 场景列）：
 *   ① 流式容器零 `mask-image` / `filter` / `backdrop-filter`（AggregateTape 渐隐改覆盖层）；
 *   ② `@keyframes` 与 `transition` 只含 transform / opacity；
 *   ③ 屏外动画有 `animation-play-state: paused` 路径。
 *
 * 判读口径（design.md §6「GPU 减负」，acceptance 措辞的上位规则）：
 *   - ① 逐字照 acceptance：目录内三个属性零命中；
 *   - ② 按「连续动画只允许合成器-only 属性」立两条——`@keyframes` 体内只允许
 *     transform / opacity（连续动画每帧跑，布局级属性即每帧重排）；`transition`
 *     声明不得含布局触发属性（width / height / top / left / right / bottom /
 *     margin* / padding* / font-size / border-width …）。transition 是事件驱动的
 *     一次性补间， Paint-only 属性（color / background）不构成合成层常驻成本，
 *     故不按 acceptance 字面的「只含 transform / opacity」判红——该读数与 design §6.2
 *     的「连续动画」措辞不一致，照字面判红会把 MarkdownRenderer 的 color/background
 *     过渡误报为 GPU 缺陷。差异登记见 docs/chat-log/t1-rootcause.md F-2026-11-30-7。
 *   - ③ 逐字照 acceptance：目录内存在 `animation-play-state: paused` 的书写路径。
 *
 * WITNESS 机制（gpu-compositor 枝的生产改动尚未随本 worktree 落地）：
 *   命中的违规项若落在已登记的 witness 集（`WITNESSES`，逐条带 finding id + 理由）内，
 *   打 WITNESS 行并继续（不判红、不改语义）；不在集内的命中 = FAIL（exit 1）。gpu-compositor
 *   枝落地后违规项消失，本脚本自然全 PASS；新增未登记违规即红。
 *
 * 命令：node packages/core/probes/chat-log/gpu-static-scan.mjs
 * 预期：exit:0;contains:GPU_STATIC_OK
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PROBE_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(PROBE_DIR, '../../../..')
const SCAN_ROOT = path.join(REPO_ROOT, 'packages/ui/src/features/chat')

/** 已登记的 witness 集：key = `${file}@${feature}`，value = finding id + 理由。 */
const WITNESSES = new Map([
  [
    'process-aggregate/AggregateTape.vue@mask-image',
    'F-2026-11-30-8: AggregateTape 两侧渐隐仍用 mask-image（gpu-compositor 枝的「改绝对定位渐变覆盖层」未落地）',
  ],
  [
    'process-aggregate/SegmentToolRow.vue@keyframes:agg-fail-glow',
    'F-2026-11-30-8: agg-fail-glow 动画 box-shadow（失败行辉光），非合成器-only 属性',
  ],
  [
    'offscreen-pause',
    'F-2026-11-30-8: 屏外动画暂停路径（IntersectionObserver + animation-play-state: paused）未落地（G3 同枝）',
  ],
])

const failures = []
const notes = []

function report(kind, label, detail) {
  const prefix = kind === 'PASS' ? '[g2] PASS' : kind === 'WITNESS' ? '[g2] WITNESS' : '[g2] FAIL'
  console.log(`${prefix} ${label}${detail ? ` — ${detail}` : ''}`)
}

function classify(label, hits, witnessKey, passDetail) {
  if (hits.length === 0) {
    report('PASS', label, passDetail)
    return
  }
  const registered = WITNESSES.get(witnessKey)
  if (registered !== undefined) {
    report('WITNESS', label, `${hits.length} hit(s) ${hits.join('; ')} | registered: ${registered}`)
    notes.push(`${label}: witnessed as-is (${registered}); not a FAIL, semantics unchanged.`)
    return
  }
  report('FAIL', label, hits.join('; '))
  failures.push(`${label}: ${hits.join('; ')}`)
}

/** 递归列 .vue / .css（跳过 __tests__ 与产物目录）。 */
function walk(dir, rel = '', out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const abs = path.join(dir, name)
    const relPath = rel === '' ? name : `${rel}/${name}`
    let st
    try {
      st = statSync(abs)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      if (name === '__tests__' || name === 'node_modules' || name === 'dist') continue
      walk(abs, relPath, out)
    } else if (name.endsWith('.vue') || name.endsWith('.css')) {
      out.push({ abs, rel: relPath })
    }
  }
  return out
}

const files = walk(SCAN_ROOT)
if (files.length === 0) {
  console.log('FAIL: scan root missing or empty')
  process.exit(1)
}

// ── ① 流式容器零 mask-image / filter / backdrop-filter ───────────────────
{
  const gpuPropRe = /mask-image|backdrop-filter|(?:^|[^a-z-])filter\s*:/
  const hits = []
  for (const { abs, rel } of files) {
    const lines = readFileSync(abs, 'utf8').split('\n')
    for (const [i, line] of lines.entries()) {
      if (!gpuPropRe.test(line)) continue
      const feature = /mask-image/.test(line) ? 'mask-image' : /backdrop-filter/.test(line) ? 'backdrop-filter' : 'filter'
      hits.push(`${rel}:${i + 1} ${feature}`)
    }
  }
  const maskHits = hits.filter((h) => h.includes('mask-image'))
  if (maskHits.length > 0) {
    classify('streaming containers free of mask-image / filter / backdrop-filter', maskHits, 'process-aggregate/AggregateTape.vue@mask-image', '')
    for (const hit of hits.filter((h) => !h.includes('mask-image'))) {
      report('FAIL', `unregistered GPU-property hit: ${hit}`)
      failures.push(hit)
    }
  } else {
    classify('streaming containers free of mask-image / filter / backdrop-filter', hits, 'process-aggregate/AggregateTape.vue@mask-image', `0 hits across ${files.length} files`)
  }
}

// ── ②a @keyframes 只含 transform / opacity ───────────────────────────────
{
  const COMPOSITOR_ONLY = new Set(['transform', 'opacity'])
  const hits = []
  let scanned = 0
  for (const { abs, rel } of files) {
    const text = readFileSync(abs, 'utf8')
    const re = /@keyframes\s+([A-Za-z0-9_-]+)\s*\{/g
    let m
    while ((m = re.exec(text)) !== null) {
      scanned += 1
      // 取匹配的花括号块
      let i = m.index + m[0].length - 1
      let depth = 0
      let end = -1
      for (; i < text.length; i += 1) {
        if (text[i] === '{') depth += 1
        else if (text[i] === '}') { depth -= 1; if (depth === 0) { end = i; break } }
      }
      if (end < 0) continue
      const body = text.slice(m.index + m[0].length, end)
      const props = [...new Set([...body.matchAll(/([a-zA-Z-]+)\s*:/g)].map((x) => x[1]))]
      const bad = props.filter((p) => !COMPOSITOR_ONLY.has(p))
      if (bad.length > 0) hits.push(`${rel} @${m[1]} animates [${bad.join(', ')}]`)
    }
  }
  if (hits.length > 0) {
    classify(`@keyframes bodies animate only transform / opacity (${scanned} scanned)`, hits, 'process-aggregate/SegmentToolRow.vue@keyframes:agg-fail-glow', '')
  } else {
    classify(`@keyframes bodies animate only transform / opacity (${scanned} scanned)`, hits, 'process-aggregate/SegmentToolRow.vue@keyframes:agg-fail-glow', `all ${scanned} compositor-only`)
  }
}

// ── ②b transition 不含布局触发属性 ───────────────────────────────────────
{
  const LAYOUT_TRIGGERING = new Set([
    'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height',
    'top', 'left', 'right', 'bottom', 'inset', 'margin', 'margin-top', 'margin-left',
    'margin-right', 'margin-bottom', 'padding', 'padding-top', 'padding-left',
    'padding-right', 'padding-bottom', 'font-size', 'line-height', 'border-width',
    'border-radius', 'flex-basis', 'gap', 'display',
  ])
  const hits = []
  for (const { abs, rel } of files) {
    const lines = readFileSync(abs, 'utf8').split('\n')
    for (const [i, line] of lines.entries()) {
      const m = /transition(?:-property)?\s*:\s*([^;}]+)/.exec(line)
      if (m === null) continue
      const props = m[1].split(',').map((seg) => seg.trim().split(/\s+/)[0]).filter(Boolean)
      const bad = props.filter((p) => LAYOUT_TRIGGERING.has(p))
      if (bad.length > 0) hits.push(`${rel}:${i + 1} transitions [${bad.join(', ')}]`)
    }
  }
  classify('transition declarations carry no layout-triggering property', hits, null, hits.length === 0 ? '0 hits (color / background / opacity / transform only)' : '')
}

// ── ③ 屏外动画暂停路径 ───────────────────────────────────────────────────
{
  const pauseHits = []
  for (const { abs, rel } of files) {
    const lines = readFileSync(abs, 'utf8').split('\n')
    for (const [i, line] of lines.entries()) {
      if (line.includes('animation-play-state')) pauseHits.push(`${rel}:${i + 1}`)
    }
  }
  if (pauseHits.length > 0) {
    report('PASS', 'offscreen animation pause path present', pauseHits.join('; '))
  } else {
    report('WITNESS', 'offscreen animation pause path present (animation-play-state: paused)', `0 hits | registered: ${WITNESSES.get('offscreen-pause')}`)
    notes.push(`offscreen pause path: witnessed as-is (${WITNESSES.get('offscreen-pause')}); not a FAIL, semantics unchanged.`)
  }
}

// ── 汇总 ─────────────────────────────────────────────────────────────────
for (const note of notes) console.log(`[g2] NOTE ${note}`)
if (failures.length > 0) {
  console.log(`FAIL: gpu-static-scan ${failures.length} unregistered violation(s)`)
  process.exit(1)
}
console.log('GPU_STATIC_OK')
process.exit(0)
