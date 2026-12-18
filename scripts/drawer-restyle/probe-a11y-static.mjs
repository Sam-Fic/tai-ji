#!/usr/bin/env node
/**
 * drawer-chrome 枝验收探针（B3）：DrawerPanel 无障碍/键盘/关闭钮 + 减少动效双通道 + 焦点契约。
 *
 * 纯静态源码扫描（不加载 TS/Vue 模块），自包含可重复运行：
 * - DrawerPanel 含 role=tablist/tab/tabpanel、aria-selected/aria-controls、tabpanel aria-label、
 *   roving tabindex、ArrowLeft/ArrowRight 循环、Home/End、Enter/Space；
 * - 关闭钮为 tablist 兄弟元素（不在 tab 内）且 28×28（h-7 w-7 / --ctl-h-sm）；
 * - style.css 同时含 @media (prefers-reduced-motion: reduce) 与 [data-reduce-motion="on"]
 *   双通道压动效；抽屉新增代码不引入 data-reduce-motion="true" 第二通道；
 * - 抽屉焦点作用域类链在位（DrawerPanel aside 根）；新增 tab 控件带 tabindex 落在作用域内；
 * - PanelContainer onDrawerClose → focusComposer 契约保留。
 *
 * 运行：node scripts/drawer-restyle/probe-a11y-static.mjs
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const failures = []

function read(rel) {
  return readFileSync(join(root, rel), 'utf8')
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function check(name, fn) {
  try {
    fn()
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** 从 startIndex 的 <div 开始找匹配的 </div> 结束后的位置（简单深度扫描，只处理 div 标签）。 */
function findElementEnd(src, startIndex) {
  const tagRe = /<\/?div\b[^>]*>/g
  tagRe.lastIndex = startIndex
  let depth = 0
  let m
  while ((m = tagRe.exec(src)) !== null) {
    if (m[0].startsWith('</div')) {
      depth -= 1
      if (depth === 0) return tagRe.lastIndex
    } else if (!m[0].endsWith('/>')) {
      depth += 1
    }
  }
  return -1
}

check('DrawerPanel 含 role=tablist/tab/tabpanel + aria-selected/aria-controls + tabpanel aria-label', () => {
  const src = read('packages/ui/src/features/drawer/DrawerPanel.vue')
  assert(/role="tablist"/.test(src), '缺 role="tablist"')
  assert(/role="tab"/.test(src), '缺 role="tab"')
  assert(/role="tabpanel"/.test(src), '缺 role="tabpanel"')
  assert(/:aria-selected=/.test(src), '缺 aria-selected 绑定')
  assert(/:aria-controls=/.test(src), '缺 aria-controls 绑定')
  assert(/:aria-label="activeTabMeta\.label"/.test(src), 'tabpanel 缺 aria-label（应为 activeTabMeta.label）')
  assert(/drawer-tabpanel-\$\{activeTabMeta\.key\}/.test(src), 'tabpanel id 未与 tab 的 aria-controls 对应')
  assert(!/drawer-tabpanel-\$\{tab\.key\}/.test(src), '非激活 tab 的 aria-controls 悬空（DOM 只有激活 tabpanel）')
})

check('DrawerPanel roving tabindex + ArrowLeft/ArrowRight/Home/End/Enter/Space', () => {
  const src = read('packages/ui/src/features/drawer/DrawerPanel.vue')
  assert(/:tabindex="activeIndex === index \? 0 : -1"/.test(src), '缺 roving tabindex（仅选中 tab 0，其余 -1）')
  assert(/ArrowRight/.test(src) && /ArrowLeft/.test(src), '缺 ArrowLeft/ArrowRight 处理')
  assert(/\(index \+ 1\) % count/.test(src) && /\(index - 1 \+ count\) % count/.test(src), '方向键缺首尾循环取模')
  assert(/event\.key === 'Home'/.test(src) && /event\.key === 'End'/.test(src), '缺 Home/End 处理')
  assert(/event\.key === 'Enter' \|\| event\.key === ' '/.test(src), '缺 Enter/Space 激活')
})

check('关闭钮 28×28 且为 tablist 兄弟元素（不在任何 tab 内）', () => {
  const src = read('packages/ui/src/features/drawer/DrawerPanel.vue')
  const closeIdx = src.indexOf('data-testid="drawer-close"')
  assert(closeIdx >= 0, '未找到 drawer-close')
  const closeTagStart = src.lastIndexOf('<Button', closeIdx)
  const closeFragment = src.slice(closeTagStart, src.indexOf('</Button>', closeIdx) + '</Button>'.length)
  assert(
    /h-7\s+w-7|size-\[var\(--ctl-h-sm\)\]|--ctl-h-sm/.test(closeFragment),
    '关闭钮尺寸未走 28×28（h-7 w-7 或 --ctl-h-sm）',
  )

  const tablistIdx = src.indexOf('role="tablist"')
  assert(tablistIdx >= 0, '未找到 tablist')
  const containerTagStart = src.lastIndexOf('<div', tablistIdx)
  const tablistEnd = findElementEnd(src, containerTagStart)
  assert(tablistEnd > 0, 'tablist 元素边界未解析出')
  assert(closeIdx > tablistEnd, '关闭钮出现在 tablist 元素内部（应为 tablist 兄弟元素）')

  const tabLoopStart = src.indexOf('v-for="(tab, index) in tabs"')
  assert(tabLoopStart >= 0, 'tab v-for 块未找到')
  const tabLoopEnd = src.indexOf('</Button>', tabLoopStart)
  assert(tabLoopEnd > 0, 'tab v-for 块结束未找到')
  const tabLoop = src.slice(tabLoopStart, tabLoopEnd)
  assert(!tabLoop.includes('drawer-close'), '关闭钮嵌在 tab 按钮内（应为其兄弟元素）')
})

check('style.css 减少动效双通道在位（prefers-reduced-motion + data-reduce-motion="on"）', () => {
  const css = read('packages/renderer/src/style.css')
  const mediaIdx = css.indexOf('@media (prefers-reduced-motion: reduce)')
  assert(mediaIdx >= 0, '缺 @media (prefers-reduced-motion: reduce)')
  const attrIdx = css.indexOf('[data-reduce-motion="on"]')
  assert(attrIdx >= 0, '缺 [data-reduce-motion="on"] 通道')
  const mediaBlock = css.slice(mediaIdx, attrIdx)
  assert(/animation-duration:\s*0\.0*1ms/.test(mediaBlock), '@media reduce 通道缺 animation-duration 压零')
  assert(/transition-duration:\s*0\.0*1ms/.test(mediaBlock), '@media reduce 通道缺 transition-duration 压零')
  const attrBlock = css.slice(attrIdx, attrIdx + 1200)
  assert(/animation-duration:\s*0\.0*1ms/.test(attrBlock), 'data-reduce-motion=on 通道缺 animation-duration 压零')
  assert(/transition-duration:\s*0\.0*1ms/.test(attrBlock), 'data-reduce-motion=on 通道缺 transition-duration 压零')
})

check('抽屉新增代码不引入 data-reduce-motion="true" 第二通道', () => {
  const files = [
    'packages/renderer/src/style.css',
    'packages/ui/src/features/drawer/DrawerPanel.vue',
    'packages/renderer/src/components/panel/shared/ItabStrip.vue',
    'packages/renderer/src/components/panel/DetailPane.vue',
    'packages/renderer/src/components/panel/SubagentTab.vue',
    'packages/renderer/src/components/panel/plan/PlanDocsPanel.vue',
    'packages/renderer/src/components/panel/BtwPanel.vue',
    'packages/renderer/src/components/workspace/PanelContainer.vue',
  ]
  const hits = []
  for (const rel of files) {
    if (read(rel).includes('data-reduce-motion="true"')) hits.push(rel)
  }
  assert(hits.length === 0, `出现第二通道 data-reduce-motion="true"：${hits.join(', ')}`)
})

check('抽屉焦点作用域链保留（DrawerPanel aside 根）+ 新增 tab 控件带 tabindex 落于作用域', () => {
  const drawer = read('packages/ui/src/features/drawer/DrawerPanel.vue')
  const scopeClasses = [
    '[&_input:focus-visible]:shadow-none',
    '[&_input:focus-visible]:outline-none',
    '[&_button:focus-visible]:ring-0',
    '[&_button:focus-visible]:ring-offset-0',
    '[&_button:focus-visible]:shadow-[inset_0_0_0_1px_var(--border-strong)]',
    '[&_[tabindex]:focus-visible]:shadow-[inset_0_0_0_1px_var(--border-strong)]',
    '[&_[tabindex]:focus-visible]:outline-none',
  ]
  for (const cls of scopeClasses) {
    assert(drawer.includes(cls), `DrawerPanel 焦点作用域类缺失：${cls}`)
  }
  const itab = read('packages/renderer/src/components/panel/shared/ItabStrip.vue')
  assert(/:tabindex="tabStopIndex === index \? 0 : -1"/.test(itab), 'ItabStrip 二级 tab 缺 roving tabindex')
  const panel = read('packages/renderer/src/components/workspace/PanelContainer.vue')
  assert(panel.includes('DRAWER_FOCUS_SCOPE'), 'PanelContainer 抽屉焦点作用域常量缺失')
})

check('PanelContainer onDrawerClose → focusComposer 契约保留', () => {
  const src = read('packages/renderer/src/components/workspace/PanelContainer.vue')
  const fnMatch = src.match(/function onDrawerClose\(\)[^{]*\{([\s\S]*?)\n\}/)
  assert(fnMatch, 'onDrawerClose 未找到')
  assert(/closeDrawer\(\)/.test(fnMatch[1]), 'onDrawerClose 缺 closeDrawer()')
  assert(/focusComposer\(\)/.test(fnMatch[1]), 'onDrawerClose 缺 focusComposer()')
  assert(/@close="onDrawerClose"/.test(src), 'DrawerPanel @close 未接 onDrawerClose')
})

if (failures.length > 0) {
  console.error('DRAWER_B3_FAIL')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('DRAWER_B3_OK')
