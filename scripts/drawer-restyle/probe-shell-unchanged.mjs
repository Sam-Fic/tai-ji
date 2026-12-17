#!/usr/bin/env node
/**
 * drawer-chrome 枝验收探针（B10）：外壳未变更约束（保持真实壳，不引入原型覆盖层/汉堡/互斥）。
 *
 * 纯静态源码扫描（不加载 TS/Vue 模块），自包含可重复运行：
 * - PanelHeader 保持 h-[40px] border-b border-hairline；
 * - NARROW_WINDOW_MAX_WIDTH_PX 保持 960；
 * - 抽屉宽度百分比控制：20–60、默认 50、持久化键 taiji:drawer-width；
 * - 既有开合控制态默认未改为视口断点（core drawer control 默认 isOpen:false，抽屉相关文件无
 *   1024/768 视口断点）；
 * - 无 1024/768 覆盖层 / 汉堡按钮 / 抽屉与侧栏互斥新增；
 * - --content-max-w 保持 720px。
 *
 * 运行：node scripts/drawer-restyle/probe-shell-unchanged.mjs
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

check('PanelHeader 保持 h-[40px] + border-b border-hairline', () => {
  const src = read('packages/renderer/src/components/panel/PanelHeader.vue')
  assert(/<header[\s\S]{0,200}h-\[40px\][\s\S]{0,200}border-b border-hairline/.test(src), 'PanelHeader 不再是 h-[40px] border-b border-hairline')
})

check('NARROW_WINDOW_MAX_WIDTH_PX 保持 960', () => {
  const src = read('packages/shared/src/constants.ts')
  assert(/export const NARROW_WINDOW_MAX_WIDTH_PX\s*=\s*960\b/.test(src), 'NARROW_WINDOW_MAX_WIDTH_PX 不是 960')
})

check('抽屉宽度百分比控制：20–60 默认 50 + taiji:drawer-width 持久化仍在', () => {
  const src = read('packages/renderer/src/composables/features/drawer/useDrawerSplitWidth.ts')
  assert(/DRAWER_WIDTH_KEY\s*=\s*'taiji:drawer-width'/.test(src), '缺 taiji:drawer-width 持久化键')
  assert(/DRAWER_MIN_PCT\s*=\s*20\b/.test(src), 'DRAWER_MIN_PCT 不是 20')
  assert(/DRAWER_MAX_PCT\s*=\s*60\b/.test(src), 'DRAWER_MAX_PCT 不是 60')
  assert(/DRAWER_DEFAULT_PCT\s*=\s*50\b/.test(src), 'DRAWER_DEFAULT_PCT 不是 50')
})

check('既有开合控制态默认未改为视口断点（isOpen:false 默认 + 抽屉相关文件无 1024/768 断点）', () => {
  const control = read('packages/core/src/domain/drawer/control.ts')
  assert(/isOpen:\s*false/.test(control), 'core drawer control 默认 isOpen:false 丢失')
  const files = [
    'packages/core/src/domain/drawer/control.ts',
    'packages/core/src/domain/drawer/coordination.ts',
    'packages/renderer/src/composables/features/drawer/useDrawerSplitWidth.ts',
    'packages/ui/src/features/drawer/DrawerPanel.vue',
    'packages/renderer/src/components/workspace/PanelContainer.vue',
  ]
  const hits = []
  for (const rel of files) {
    const src = read(rel)
    // 仅禁止把开合/布局决策绑到 1024/768 视口断点（数值 20/60/720 等合法）
    if (/\b1024\b/.test(src) || /\b768\b/.test(src)) hits.push(rel)
    if (/matchMedia|window\.innerWidth/.test(src)) hits.push(rel)
  }
  assert(hits.length === 0, `抽屉/壳层出现视口断点绑定：${hits.join(', ')}`)
})

check('无 1024/768 覆盖层 / 汉堡按钮 / 抽屉与侧栏互斥新增', () => {
  const files = [
    'packages/renderer/src/components/shell/AppShell.vue',
    'packages/renderer/src/components/workspace/PanelContainer.vue',
    'packages/ui/src/features/drawer/DrawerPanel.vue',
  ]
  const forbidden = [
    /drawer-overlay/,
    /drawer-hamburger/,
    /drawer-mutex/,
    /sidebar-drawer-mutex/,
    /hamburger/i,
    /\b1024px\b/,
    /\b768px\b/,
  ]
  const hits = []
  for (const rel of files) {
    const src = read(rel)
    for (const pattern of forbidden) {
      if (pattern.test(src)) hits.push(`${rel} ~ ${pattern}`)
    }
  }
  assert(hits.length === 0, `出现原型外壳新增：${hits.join(', ')}`)
})

check('--content-max-w 保持 720px（min(720px, 100%)）', () => {
  const css = read('packages/renderer/src/style.css')
  assert(
    /--content-max-w\s*:\s*min\(720px,\s*100%\)\s*;/.test(css),
    '--content-max-w 不再是 min(720px, 100%)',
  )
  assert(!/--content-max-w\s*:\s*760px/.test(css), '--content-max-w 被改为原型 760px')
})

if (failures.length > 0) {
  console.error('DRAWER_B10_FAIL')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('DRAWER_B10_OK')
