#!/usr/bin/env node
/** G2：chat 流式容器 GPU 友好性静态门禁。所有命中均为真实断言，无 witness 放行通道。 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const CHAT = path.join(ROOT, 'packages/ui/src/features/chat')
const failures = []
function check(label, ok, detail = '') {
  console.log(`[g2] ${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}
function walk(dir, rel = '', out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const abs = path.join(dir, name)
    const next = rel ? `${rel}/${name}` : name
    const st = statSync(abs)
    if (st.isDirectory()) {
      if (!['__tests__', 'node_modules', 'dist'].includes(name)) walk(abs, next, out)
    } else if (name.endsWith('.vue') || name.endsWith('.css')) out.push({ abs, rel: next, text: readFileSync(abs, 'utf8') })
  }
  return out
}
function blocks(text, re) {
  const out = []
  for (const m of text.matchAll(re)) {
    let depth = 0
    let end = -1
    for (let i = m.index + m[0].length - 1; i < text.length; i += 1) {
      if (text[i] === '{') depth += 1
      else if (text[i] === '}' && --depth === 0) { end = i; break }
    }
    if (end >= 0) out.push({ name: m[1], body: text.slice(m.index + m[0].length, end) })
  }
  return out
}

const files = walk(CHAT)
check('扫描根存在且非空', files.length > 0, `${files.length} files`)
const gpuHits = []
for (const { rel, text } of files) {
  text.split('\n').forEach((line, i) => {
    if (/mask-image|backdrop-filter|(?:^|[^a-z-])filter\s*:/.test(line)) gpuHits.push(`${rel}:${i + 1}`)
  })
}
check('流式容器零 mask-image / filter / backdrop-filter', gpuHits.length === 0, gpuHits.join('; '))

let animationCount = 0
const badAnimations = []
for (const { rel, text } of files) {
  for (const block of blocks(text, /@keyframes\s+([A-Za-z0-9_-]+)\s*\{/g)) {
    animationCount += 1
    const props = [...new Set([...block.body.matchAll(/([a-zA-Z-]+)\s*:/g)].map((m) => m[1]))]
    const bad = props.filter((p) => !['transform', 'opacity'].includes(p))
    if (bad.length) badAnimations.push(`${rel} @${block.name}: ${bad.join(', ')}`)
  }
}
check('@keyframes 只动画 transform / opacity', badAnimations.length === 0, `${animationCount} scanned${badAnimations.length ? `; ${badAnimations.join('; ')}` : ''}`)

const layoutProps = new Set(['width', 'height', 'min-width', 'min-height', 'max-width', 'max-height', 'top', 'left', 'right', 'bottom', 'inset', 'margin', 'margin-top', 'margin-left', 'margin-right', 'margin-bottom', 'padding', 'padding-top', 'padding-left', 'padding-right', 'padding-bottom', 'font-size', 'line-height', 'border-width', 'border-radius', 'flex-basis', 'gap', 'display'])
const badTransitions = []
for (const { rel, text } of files) {
  text.split('\n').forEach((line, i) => {
    const m = /transition(?:-property)?\s*:\s*([^;}]+)/.exec(line)
    if (!m) return
    const bad = m[1].split(',').map((s) => s.trim().split(/\s+/)[0]).filter((p) => layoutProps.has(p))
    if (bad.length) badTransitions.push(`${rel}:${i + 1} ${bad.join(', ')}`)
  })
}
check('transition 不含布局触发属性', badTransitions.length === 0, badTransitions.join('; '))

const aggregate = readFileSync(path.join(CHAT, 'process-aggregate/AggregateTape.vue'), 'utf8')
check('AggregateTape 渐隐是 absolute / pointer-events-none 覆盖层', /agg-tape-fade pointer-events-none absolute inset-0/.test(aggregate) && /linear-gradient\(to (?:top|bottom), var\(--bg-input\)/.test(aggregate))
const segment = readFileSync(path.join(CHAT, 'process-aggregate/SegmentToolRow.vue'), 'utf8')
const glow = blocks(segment, /@keyframes\s+(agg-fail-glow)\s*\{/g)[0]
check('失败辉光有 opacity 动画装饰层', glow !== undefined && /opacity\s*:/.test(glow.body) && /agg-tool-row-glow pointer-events-none absolute/.test(segment) && !/box-shadow\s*:/.test(glow.body))

const turn = readFileSync(path.join(CHAT, 'Turn.vue'), 'utf8')
const motion = readFileSync(path.join(CHAT, 'process-aggregate/aggregate-motion.css'), 'utf8')
const viewport = readFileSync(path.join(CHAT, 'composables/useTurnViewport.ts'), 'utf8')
check('屏外 turn 启用 content-visibility 与尺寸包含', /\.turn-offscreen\s*\{[^}]*content-visibility:\s*auto;[^}]*contain-intrinsic-size:\s*auto 320px;/.test(motion))
check('屏外后代动画暂停', /\.turn-offscreen \*\s*\{[^}]*animation-play-state:\s*paused/.test(motion))
check('屏外状态由 IntersectionObserver 事件驱动且完整清理', /new IntersectionObserver\(/.test(viewport) && /\.observe\(el\)/.test(viewport) && /\.disconnect\(\)/.test(viewport) && !/setTimeout\(|setInterval\(/.test(viewport))
check('Turn 消费屏外状态类', /offscreen \? 'turn-offscreen'/.test(turn) && /useTurnViewport\(\)/.test(turn))

if (failures.length) {
  console.log(`FAIL: gpu-static-scan ${failures.length} violation(s)`)
  process.exit(1)
}
console.log('GPU_STATIC_OK')
