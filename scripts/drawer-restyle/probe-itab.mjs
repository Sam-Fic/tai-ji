#!/usr/bin/env node
/**
 * drawer-chrome 枝验收探针（B9）：二级 tab 统一载体（6 面板接入 + 视觉常量 + 键盘 + 空条禁令；
 * overlay-drawer 方案 C：overlay L2 / AgentPane 两处随四抽屉面板统一接入 ItabStrip）。
 *
 * 纯静态源码扫描（不加载 TS/Vue 模块），自包含可重复运行：
 * - overlay L2 / AgentPane / 文件 / 子代理 / 计划产物 / 旁路提问 6 处都使用 ItabStrip
 *   （共享载体）并保留键盘激活；
 * - ItabStrip 视觉常量：条 44（--itab-strip-h）/ 项 30（--itab-h）/ mono 12 / 圆角 6 /
 *   border + bg-input 底 / 选中 surface-hover + border-border + neutral-fg（§5.3.1 基准）；
 *   可关闭项 20×20 关闭叉（hover danger）且为 tab 兄弟元素（不嵌套在 tab 内）；
 * - 计划 tab vN + 5px 修订点；旁路 tab 6px pending 点；
 * - 键盘/ARIA：tablist/tab/roving tabindex/ArrowLeft/Right 循环/Home/End/Enter/Space；
 * - 无二级面板（Git / 后台命令 / Trace / 工具调用）不引入 ItabStrip（不渲染空条）。
 *
 * 运行：node scripts/drawer-restyle/probe-itab.mjs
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

const ITAB = 'packages/renderer/src/components/panel/shared/ItabStrip.vue'

check('ItabStrip 存在且被 6 处二级面板共同使用（overlay L2/AgentPane/文件/子代理/计划产物/旁路提问）', () => {
  const panels = [
    'packages/renderer/src/components/panel/workflow-viz/overlay/WorkflowVizOverlay.vue',
    'packages/renderer/src/components/panel/workflow-viz/overlay/run/AgentPane.vue',
    'packages/renderer/src/components/panel/shared/ConversationPane.vue',
    'packages/renderer/src/components/panel/FilesPanel.vue',
    'packages/renderer/src/components/panel/SubagentTab.vue',
    'packages/renderer/src/components/panel/plan/PlanDocsPanel.vue',
    'packages/renderer/src/components/panel/BtwPanel.vue',
  ]
  for (const rel of panels) {
    const src = read(rel)
    assert(/ItabStrip/.test(src), `${rel} 未使用 ItabStrip`)
    // AgentPane / SubagentTab 经 ConversationPane（内含 ItabStrip）间接承接——两种形态等价
    assert(/<ItabStrip/.test(src) || /<ConversationPane/.test(src), `${rel} 未渲染 <ItabStrip>（或 <ConversationPane>）`)
  }
  const itab = read(ITAB)
  assert(/role="tablist"/.test(itab), 'ItabStrip 缺 role="tablist"')
  assert(/role="tab"/.test(itab), 'ItabStrip 缺 role="tab"')
})

check('ItabStrip 键盘/ARIA：roving tabindex + ArrowLeft/Right 循环 + Home/End + Enter/Space', () => {
  const itab = read(ITAB)
  assert(/:aria-selected="isActive\(item\.key\)"/.test(itab), 'ItabStrip tab 缺 aria-selected')
  assert(/:tabindex="tabStopIndex === index \? 0 : -1"/.test(itab), 'ItabStrip 缺 roving tabindex')
  assert(/ArrowRight/.test(itab) && /ArrowLeft/.test(itab), 'ItabStrip 缺 ArrowLeft/Right')
  assert(/\(index \+ 1\) % count/.test(itab) && /\(index - 1 \+ count\) % count/.test(itab), 'ItabStrip 方向键缺首尾循环')
  assert(/event\.key === 'Home'/.test(itab) && /event\.key === 'End'/.test(itab), 'ItabStrip 缺 Home/End')
  assert(/event\.key === 'Enter' \|\| event\.key === ' '/.test(itab), 'ItabStrip 缺 Enter/Space')
})

check('ItabStrip 视觉常量：条 44 / 项 30 / mono 12 / 圆角 6 / border+bg-input / 选中三态 / 关闭叉 20', () => {
  const itab = read(ITAB)
  const required = [
    'h-[var(--itab-strip-h)]',
    'border-b border-hairline',
    'px-[8px]',
    'h-[var(--itab-h)]',
    'rounded-[var(--radius-sm)]',
    'font-mono',
    'text-[length:var(--text-xs)]',
    'border-border',
    'bg-bg-input',
    'bg-surface-hover',
    'text-neutral-fg',
    'h-[20px] w-[20px]',
    'hover:bg-danger-soft',
    'hover:text-danger',
  ]
  for (const token of required) {
    assert(itab.includes(token), `ItabStrip 缺视觉常量：${token}`)
  }
  const tabIdx = itab.indexOf('role="tab"')
  const closeIdx = itab.indexOf(':data-testid="resolveCloseTestId(item, index)"')
  assert(tabIdx >= 0 && closeIdx > tabIdx, '关闭叉未作为 role=tab 之后的兄弟节点渲染')
  const tabBlock = itab.slice(tabIdx, itab.indexOf('</div>', tabIdx))
  assert(!tabBlock.includes('closeTestId'), '关闭叉嵌在 tab 元素内（应为 tab 兄弟元素）')
})

check('计划 tab 带 vN + 5px 修订点；旁路 tab 带 6px pending 点', () => {
  const plan = read('packages/renderer/src/components/panel/plan/PlanDocsPanel.vue')
  assert(/v\{\{\s*docItems\[index\]\?\.version\s*\}\}/.test(plan), '计划 tab 缺 vN 版本号')
  assert(/plan-docs-tab-revising/.test(plan) && /size-\[5px\]/.test(plan), '计划 tab 缺 5px 修订点')
  const btw = read('packages/renderer/src/components/panel/BtwPanel.vue')
  assert(/btw-thread-pending/.test(btw) && /size-1\.5/.test(btw), '旁路 tab 缺 6px pending 点')
  assert(/closable:\s*false/.test(plan), '计划 tab 应为无关闭项（closable: false）')
  assert(/closable:\s*false/.test(btw), '旁路 tab 应为无关闭项（closable: false）')
})

check('可关闭项在文件 / 子代理面板启用（closable: true）', () => {
  const files = read('packages/renderer/src/components/panel/FilesPanel.vue')
  const subagent = read('packages/renderer/src/components/panel/SubagentTab.vue')
  assert(/closable:\s*true/.test(files), 'FilesPanel 文件 tab 应为可关闭项')
  assert(/closable:\s*true/.test(subagent), 'SubagentTab 子代理 tab 应为可关闭项')
})

check('无二级面板不引入 ItabStrip（Git / 后台命令 / Trace / 工具调用）', () => {
  const noSecondary = [
    'packages/renderer/src/components/panel/GitPanel.vue',
    'packages/renderer/src/components/extension/BackgroundTaskDetailPanel.vue',
    'packages/renderer/src/components/panel/trace/TraceInspector.vue',
    'packages/renderer/src/components/panel/ToolCallDetailPanel.vue',
  ]
  for (const rel of noSecondary) {
    const src = read(rel)
    assert(!src.includes('ItabStrip'), `${rel} 不应引入 ItabStrip（无二级 tab 不渲染空条）`)
  }
})

if (failures.length > 0) {
  console.error('DRAWER_B9_FAIL')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('DRAWER_B9_OK')
