#!/usr/bin/env node
/**
 * drawer-contract 枝验收探针（B1）：8 个一级 tab 单源 + 旧 doc/detail 归一化落 files。
 *
 * 纯静态源码扫描（不加载 TS/Vue 模块），自包含可重复运行：
 * - core drawer registry / RIGHT_DRAWER_TAB_IDS 恰为 8 项、含 files、不含 doc/detail；
 * - content-slot 内置映射与 renderer 分派表均把旧 doc/detail 归到 files / FilesPanel；
 * - coordination openDrawerTab/setDrawerTab 与 content-slots effectiveDrawerTab 含 doc/detail → files 归一化；
 * - FilesPanel 占位骨架存在并委托 CommandDocPanel / DetailPane；
 * - locale 双侧均含 panel.sideDrawer.tabFiles 且 sideDrawer 段 key 集合对齐；
 * - 无悬空 tabDoc/tabDetail 引用（locale 定义除外）。
 *
 * 运行：node scripts/drawer-restyle/probe-contract.mjs
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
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

const EXPECTED_TABS = ['git', 'files', 'subagent', 'bashTask', 'plan', 'btw', 'trace', 'toolCall']

function extractQuotedArray(src, name) {
  const m = src.match(new RegExp(`export const ${name}[^=]*=\\s*\\[([\\s\\S]*?)\\]`))
  assert(m, `${name} 数组未找到`)
  return [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1])
}

/** sideDrawer 段顶层键（4 空格缩进；嵌套对象键在 6 空格被排除，节尾 = 2 空格缩进的 },） */
function extractSideDrawerKeys(src) {
  const lines = src.split('\n')
  const start = lines.findIndex((line) => /^  sideDrawer:\s*\{/.test(line))
  assert(start >= 0, 'sideDrawer 对象块未找到')
  const keys = []
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^  \},?\s*$/.test(line)) break
    const m = line.match(/^    ([A-Za-z0-9_]+):/)
    if (m) keys.push(m[1])
  }
  return keys.sort()
}

function walk(dirRel, out = []) {
  const abs = join(root, dirRel)
  if (!existsSync(abs)) return out
  for (const name of readdirSync(abs)) {
    if (name === 'node_modules' || name === 'dist' || name === '.git') continue
    const rel = join(dirRel, name)
    const st = statSync(join(root, rel))
    if (st.isDirectory()) walk(rel, out)
    else out.push(rel)
  }
  return out
}

// ── 1. core drawer registry / RIGHT_DRAWER_TAB_IDS ─────────────────────────
check('RIGHT_DRAWER_TAB_IDS 恰为 8 项且含 files 不含 doc/detail', () => {
  const src = read('packages/core/src/domain/drawer/types.ts')
  const ids = extractQuotedArray(src, 'RIGHT_DRAWER_TAB_IDS')
  assert(JSON.stringify(ids) === JSON.stringify(EXPECTED_TABS), `RIGHT_DRAWER_TAB_IDS=${JSON.stringify(ids)}`)
  assert(ids.includes('files'), 'RIGHT_DRAWER_TAB_IDS 缺 files')
  assert(!ids.includes('doc') && !ids.includes('detail'), 'RIGHT_DRAWER_TAB_IDS 仍含 doc/detail')
})

check('RIGHT_DRAWER_REGISTRY 恰为 8 条（含 files，不含 doc/detail）', () => {
  const src = read('packages/core/src/domain/drawer/registry.ts')
  const m = src.match(/export const RIGHT_DRAWER_REGISTRY[^=]*=\s*\[([\s\S]*?)\]/)
  assert(m, 'RIGHT_DRAWER_REGISTRY 未找到')
  const entryIds = [...m[1].matchAll(/\b[A-Z][A-Z_]*\b/g)].map((x) => x[0])
  assert(entryIds.length === 8, `RIGHT_DRAWER_REGISTRY 条目数=${entryIds.length}`)
  const contents = entryIds.map((id) => {
    const em = src.match(new RegExp(`const ${id}[\\s\\S]*?content:\\s*'([^']+)'`))
    assert(em, `条目 ${id} 的 content 未找到`)
    return em[1]
  })
  assert(JSON.stringify(contents) === JSON.stringify(EXPECTED_TABS), `registry contents=${JSON.stringify(contents)}`)
  assert(!src.includes('const DOC_ENTRY'), 'registry 仍定义 DOC_ENTRY')
  assert(!src.includes('const DETAIL_ENTRY'), 'registry 仍定义 DETAIL_ENTRY')
  const filesBlock = src.match(/const FILES_ENTRY[\s\S]*?\n\}/)
  assert(filesBlock, 'FILES_ENTRY 未找到')
  const fb = filesBlock[0]
  assert(/content:\s*'files'/.test(fb), 'FILES_ENTRY.content 应为 files')
  assert(/icon:\s*'file-text'/.test(fb), 'FILES_ENTRY.icon 应为 file-text')
  assert(/labelKey:\s*'panel\.sideDrawer\.tabFiles'/.test(fb), 'FILES_ENTRY.labelKey 应为 panel.sideDrawer.tabFiles')
  assert(/emptyTextKey:\s*'panel\.sideDrawer\.noFileSelected'/.test(fb), 'FILES_ENTRY.emptyTextKey 应复用 noFileSelected')
  assert(/emptyHintKey:\s*'panel\.sideDrawer\.detailHint'/.test(fb), 'FILES_ENTRY.emptyHintKey 应复用 detailHint')
})

// ── 2. content-slot 内置映射 + renderer 分派表 ─────────────────────────────
check('content-slot-registry 内置映射 doc/detail → files 绑定 FilesPanel', () => {
  const src = read('packages/core/src/extension-host/content-slot-registry.ts')
  const wl = src.match(/export const HOST_COMPONENT_WHITELIST\s*=\s*\[([\s\S]*?)\]\s*as const/)
  assert(wl && /'FilesPanel'/.test(wl[1]), 'HOST_COMPONENT_WHITELIST 缺 FilesPanel')
  const mapBlock = src.match(/const BUILTIN_DRAWER_HOST_COMPONENTS[^{]*\{([\s\S]*?)\n\}/)
  assert(mapBlock, 'BUILTIN_DRAWER_HOST_COMPONENTS 未找到')
  const mb = mapBlock[1]
  assert(/^\s*files\s*:\s*'FilesPanel'/m.test(mb), '内置映射缺 files: FilesPanel')
  assert(!/^\s*(doc|detail)\s*:/m.test(mb), '内置映射仍保留 doc/detail 旧键')
})

check('useDrawerContentDispatch HOST_TAB_PANEL_TABLE 绑定 FilesPanel（无 doc/detail 旧分派）', () => {
  const src = read('packages/renderer/src/composables/features/drawer/useDrawerContentDispatch.ts')
  assert(/import FilesPanel from '@\/components\/panel\/FilesPanel\.vue'/.test(src), '未 import FilesPanel')
  const start = src.indexOf('const HOST_TAB_PANEL_TABLE')
  assert(start >= 0, 'HOST_TAB_PANEL_TABLE 未找到')
  const end = src.indexOf('// 生效 tab 位', start)
  const table = src.slice(start, end > start ? end : undefined)
  assert(/^\s*FilesPanel\s*:/m.test(table), 'HOST_TAB_PANEL_TABLE 缺 FilesPanel 表项')
  assert(/component:\s*FilesPanel/.test(table), 'FilesPanel 表项未绑定 FilesPanel 组件')
  assert(!/^\s*(CommandDocPanel|DetailPane)\s*:/m.test(table), 'HOST_TAB_PANEL_TABLE 仍保留 doc/detail 旧分支')
})

check('FilesPanel 占位骨架存在并委托 CommandDocPanel / DetailPane', () => {
  const rel = 'packages/renderer/src/components/panel/FilesPanel.vue'
  assert(existsSync(join(root, rel)), 'FilesPanel.vue 不存在')
  const src = read(rel)
  assert(/from '@taiji\/core\/domain\/drawer'/.test(src) && /selectedCommandName/.test(src), 'FilesPanel 未读取 selectedCommandName 瞬态参数')
  assert(/<CommandDocPanel[^>]*session-id/.test(src), 'FilesPanel 未挂载 CommandDocPanel（session-id 透传）')
  assert(/<DetailPane[^>]*session-id/.test(src), 'FilesPanel 未挂载 DetailPane（session-id 透传）')
  assert(src.includes('/DetailPane.vue'), 'FilesPanel 未懒加载 DetailPane')
  assert(/selectedCommandName\.value\s*!==\s*(null|'')/.test(src), 'FilesPanel 缺 commandName 分支判定')
})

// ── 3. core 归一化（coordination + content-slots）──────────────────────────
check('coordination openDrawerTab / setDrawerTab 复用 content-slots 归一化单源且保留 subagent/toolCall 早返回', () => {
  const src = read('packages/core/src/domain/drawer/coordination.ts')
  assert(/from '\.\/content-slots'/.test(src) && /normalizeLegacyDrawerTab/.test(src), 'coordination 未复用 content-slots 归一化单源')
  assert(!/tab === 'doc' \|\| tab === 'detail'/.test(src), 'coordination 仍自带归一化映射副本（应单源）')
  const openFn = src.match(/export function openDrawerTab[\s\S]*?\n\}/)
  assert(openFn, 'openDrawerTab 未找到')
  assert(openFn[0].includes('normalizeLegacyDrawerTab('), 'openDrawerTab 未使用归一化')
  assert(openFn[0].includes("tab === 'subagent'") && openFn[0].includes('locateSubagentBySubagentId'), 'openDrawerTab 缺 subagent 早返回分支')
  assert(openFn[0].includes("tab === 'toolCall'") && openFn[0].includes('selectToolCall'), 'openDrawerTab 缺 toolCall 早返回分支')
  assert(openFn[0].includes('selectedCommandName.value') && openFn[0].includes('detailFilePath.value'), 'openDrawerTab 未写瞬时参数')
  const setFn = src.match(/export function setDrawerTab[\s\S]*?\n\}/)
  assert(setFn, 'setDrawerTab 未找到')
  assert(setFn[0].includes('normalizeLegacyDrawerTab('), 'setDrawerTab 未使用归一化')
})

check('content-slots effectiveDrawerTab 将旧 doc/detail 映射到 files（归一化单源）', () => {
  const src = read('packages/core/src/domain/drawer/content-slots.ts')
  const norm = src.match(/function normalizeLegacyDrawerTab[\s\S]*?\n\}/)
  assert(norm, 'normalizeLegacyDrawerTab 未找到')
  assert(/tab === 'doc' \|\| tab === 'detail' \? 'files'/.test(norm[0]), 'content-slots 归一化规则不是 doc/detail → files')
  const eff = src.match(/export function effectiveDrawerTab[\s\S]*?\n\}/)
  assert(eff && eff[0].includes('normalizeLegacyDrawerTab('), 'effectiveDrawerTab 未使用归一化')
})

// ── 4. locale 双侧 tabFiles + key 对齐 ────────────────────────────────────
check('locale 双侧均含 panel.sideDrawer.tabFiles 且 sideDrawer key 集合对齐', () => {
  const zh = read('packages/ui/src/locale/zh-CN/panel.ts')
  const en = read('packages/ui/src/locale/en-US/panel.ts')
  assert(/^\s*tabFiles:\s*'文件',/m.test(zh), 'zh-CN 缺 tabFiles=文件')
  assert(/^\s*tabFiles:\s*'Files',/m.test(en), 'en-US 缺 tabFiles=Files')
  const zhKeys = extractSideDrawerKeys(zh)
  const enKeys = extractSideDrawerKeys(en)
  assert(zhKeys.includes('tabFiles') && enKeys.includes('tabFiles'), 'sideDrawer 顶层 key 缺 tabFiles')
  assert(
    JSON.stringify(zhKeys) === JSON.stringify(enKeys),
    `sideDrawer key 集合不一致：zh=${zhKeys.length} en=${enKeys.length}`,
  )
})

// ── 5. 无悬空 tabDoc/tabDetail 引用（允许 locale 定义）────────────────────
check('无悬空 tabDoc/tabDetail 引用（locale 定义除外）', () => {
  const ranges = ['packages/core/src', 'packages/ui/src', 'packages/renderer/src', 'apps']
  const hits = []
  for (const range of ranges) {
    for (const rel of walk(range)) {
      if (!/\.(ts|vue|mjs|js)$/.test(rel)) continue
      if (rel.startsWith('packages/ui/src/locale/')) continue
      const src = read(rel)
      if (/\btabDoc\b|\btabDetail\b/.test(src)) hits.push(rel)
    }
  }
  assert(hits.length === 0, `残留引用：${hits.join(', ')}`)
})

if (failures.length > 0) {
  console.error('DRAWER_B1_FAIL')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}

console.log('drawer-contract probe passed: 8 tabs (files 合并 doc/detail), 归一化/映射/FilesPanel/locale 全部对齐')
console.log('DRAWER_B1_OK')
