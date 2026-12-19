#!/usr/bin/env node
/**
 * drawer-chrome 枝验收探针（B2）：抽屉 token 与 DESIGN 同步 + 禁止裸色/非阶梯圆角。
 *
 * 纯静态源码扫描（不加载 TS/Vue 模块），自包含可重复运行：
 * - style.css 主 :root 定义 --panel-pad:16px / --panel-head-h:44px（方案 C 调值）/
 *   --itab-strip-h:44px /
 *   --itab-h:30px / --ctl-h-sm:28px，--content-max-w 保持 min(720px, 100%)；
 * - docs/DESIGN.md §4 token 表与 style.css 主 :root 同值（新增 5 token + content-max-w 自解析对账；
 *   check_css_token_ssot.py 只覆盖 13 个既有映射）；
 * - docs/DESIGN.md §6.3 已从 9 tab 更新为 8 tab（含 files）且不再写 9 tab；
 * - 抽屉新增/改动的组件与 ItabStrip 无裸 hex 颜色、无新造 5/7px 圆角。
 *
 * 运行：node scripts/drawer-restyle/probe-tokens.mjs
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const failures = []

function read(rel) {
  return readFileSync(join(root, rel), 'utf8')
}

function check(name, fn) {
  try {
    fn()
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '')
}

function normalizeValue(value) {
  return value.replace(/\s+/g, '').toLowerCase()
}

function extractRootValues(css) {
  const rootMatch = css.match(/:root\s*\{([\s\S]*?)\n\}/)
  assert(rootMatch, 'style.css 主 :root 块未找到')
  const values = {}
  for (const m of stripComments(rootMatch[1]).matchAll(/(--[a-zA-Z][\w-]*)\s*:\s*([^;]+);/g)) {
    values[m[1]] = normalizeValue(m[2])
  }
  return values
}

function extractDesignSectionTokens(md, sectionStart, sectionEnd) {
  const start = md.indexOf(sectionStart)
  assert(start >= 0, `DESIGN.md 未找到节 ${sectionStart}`)
  const end = md.indexOf(sectionEnd, start)
  assert(end > start, `DESIGN.md 未找到节 ${sectionEnd}`)
  const section = md.slice(start, end)
  const values = {}
  for (const m of stripComments(section).matchAll(/(--[a-zA-Z][\w-]*)\s*:\s*([^;]+);/g)) {
    if (!(m[1] in values)) values[m[1]] = normalizeValue(m[2])
  }
  return { section, values }
}

const EXPECTED_TOKENS = {
  '--panel-pad': '16px',
  '--panel-head-h': '44px',
  '--itab-strip-h': '44px',
  '--itab-h': '30px',
  '--ctl-h-sm': '28px',
}
const CONTENT_MAX_W = 'min(720px, 100%)'

check('style.css 主 :root 定义 5 个抽屉布局 token 且值精确', () => {
  const values = extractRootValues(read('packages/renderer/src/style.css'))
  for (const [name, expected] of Object.entries(EXPECTED_TOKENS)) {
    assert(values[name] === normalizeValue(expected), `style.css ${name}=${values[name] ?? '(缺失)'}，期望 ${expected}`)
  }
})

check('style.css --content-max-w 保持 min(720px, 100%)（不改 760）', () => {
  const values = extractRootValues(read('packages/renderer/src/style.css'))
  assert(
    values['--content-max-w'] === normalizeValue(CONTENT_MAX_W),
    `--content-max-w=${values['--content-max-w'] ?? '(缺失)'}，期望 ${CONTENT_MAX_W}`,
  )
})

check('DESIGN.md §4 与 style.css 主 :root 逐 token 同值（5 新 token + content-max-w）', () => {
  const cssValues = extractRootValues(read('packages/renderer/src/style.css'))
  const { values: designValues } = extractDesignSectionTokens(read('docs/DESIGN.md'), '## §4 Design Tokens', '## §5')
  const names = [...Object.keys(EXPECTED_TOKENS), '--content-max-w']
  for (const name of names) {
    assert(designValues[name] !== undefined, `DESIGN.md §4 缺 ${name}`)
    assert(
      designValues[name] === cssValues[name],
      `DESIGN.md §4 ${name}=${designValues[name]} 与 style.css ${cssValues[name]} 不一致`,
    )
  }
})

check('DESIGN.md §6.3 已更新为 8 tab（含 files / doc+detail 合并），不再写 9 tab', () => {
  const md = read('docs/DESIGN.md')
  const start = md.indexOf('### 6.3 右侧 Drawer')
  assert(start >= 0, 'DESIGN.md §6.3 未找到')
  const end = md.indexOf('### 6.4', start)
  assert(end > start, 'DESIGN.md §6.3 结束边界未找到')
  const section = md.slice(start, end)
  assert(/8\s*tab/.test(section), '§6.3 标题/正文缺 8 tab 描述')
  assert(/8\s*条/.test(section), '§6.3 缺 L1 8 条描述')
  assert(/files/.test(section), '§6.3 缺 files 描述')
  assert(/doc\/detail/.test(section) && /合并/.test(section), '§6.3 缺 doc/detail 合并说明')
  assert(!/9\s*tab/.test(section), '§6.3 仍出现 9 tab')
  assert(!/注册表驱动，\s*9\s*条/.test(section), '§6.3 仍写 L1 注册表 9 条')
})

check('抽屉新增/改动组件与 ItabStrip 无裸 hex 颜色', () => {
  const files = [
    'packages/ui/src/features/drawer/DrawerPanel.vue',
    'packages/renderer/src/components/panel/shared/ItabStrip.vue',
    'packages/renderer/src/components/panel/DetailPane.vue',
    'packages/renderer/src/components/panel/SubagentTab.vue',
    'packages/renderer/src/components/panel/plan/PlanDocsPanel.vue',
    'packages/renderer/src/components/panel/BtwPanel.vue',
    'packages/renderer/src/components/panel/model-popover-close.ts',
  ]
  const hits = []
  for (const rel of files) {
    const src = read(rel)
    const lines = src.split('\n')
    lines.forEach((line, i) => {
      if (/#[0-9a-fA-F]{3,8}\b/.test(line)) hits.push(`${rel}:${i + 1}`)
    })
  }
  assert(hits.length === 0, `发现裸 hex 颜色：${hits.join(', ')}`)
})

check('抽屉新增/改动组件与 ItabStrip 无新造 5/7px 圆角', () => {
  const files = [
    'packages/ui/src/features/drawer/DrawerPanel.vue',
    'packages/renderer/src/components/panel/shared/ItabStrip.vue',
    'packages/renderer/src/components/panel/DetailPane.vue',
    'packages/renderer/src/components/panel/SubagentTab.vue',
    'packages/renderer/src/components/panel/plan/PlanDocsPanel.vue',
    'packages/renderer/src/components/panel/BtwPanel.vue',
  ]
  const pattern = /rounded-\[(?:5|7)px\]|rounded-(?:5|7)\b|border-radius\s*:\s*(?:5|7)px/
  const hits = []
  for (const rel of files) {
    const lines = read(rel).split('\n')
    lines.forEach((line, i) => {
      if (pattern.test(line)) hits.push(`${rel}:${i + 1}`)
    })
  }
  assert(hits.length === 0, `发现 5/7px 圆角：${hits.join(', ')}`)
})

if (failures.length > 0) {
  console.error('DRAWER_B2_FAIL')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('DRAWER_B2_OK')
