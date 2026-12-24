#!/usr/bin/env node
/**
 * overlay 重构 B16 静态扫描：旧锚点迁移与登记完整性（tests-docs 枝交付物）。
 *
 * 扫描面（acceptance.md B16 行，全部对最终态断言——宿主整合后跑，不为凑绿放宽）：
 *  1. 壳与新域 pane 接线：slug 消歧在 L2 tab（resolveRunTabTitle）、workflow L1 段挂
 *     WorkflowNextRunList/Detail、操作条 ops 驱动（wf-next-op-*）与详情锚；
 *  2. docs/testing 三文档更新：02-panels-sidebar.md（§W 现行锚注册、旧面板锚清退）、
 *     testids-canvas.md（canvas-list/canvas-detail pin）、domain-slices/canvas.json（画布列表域登记）；
 *  3. overlay bundle 与 derivation 测试断言更新：退役锚零残留 + 新域 pane 接线断言在册；
 *  4. 核心/shared/main 连带单测在册（core overlay 四件 + content-slot-registry +
 *     use-extension-host-bridge + browser-display-gate/browser）；
 *  5. 新增单测文件在册（core workspace、run/ 组件族、model thinking、canvas store、
 *     scheduler 插件写路径）；
 *  6. 新增 workflow fixture 与 canvas/scheduler 播种 helper + 真实 spec 在册；
 *  7. e2e-map 已扩 E2E-REAL-01（scope/assets/run）并登记新探针脚本（12 件全量终态）。
 *
 * 输出契约：全部通过打印精确串 `test-anchors-ok` 并 exit 0；任一失败列证据清单 exit 1。
 * 纯 node:fs 静态扫描，零网络零子进程，不写任何文件。
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const rel = (p) => join(REPO_ROOT, p)
const read = (p) => readFileSync(rel(p), 'utf8')

const failures = []
const ok = (name) => console.log(`  ok  ${name}`)
const fail = (name, detail) => {
  failures.push(`${name} — ${detail}`)
  console.log(`FAIL  ${name} — ${detail}`)
}

/** 文件存在断言 */
function expectFile(name, path) {
  if (existsSync(rel(path))) ok(name)
  else fail(name, `磁盘不存在: ${path}`)
}

/** 内容含全部子串断言 */
function expectContains(name, path, needles) {
  let content
  try {
    content = read(path)
  } catch {
    fail(name, `读取失败: ${path}`)
    return
  }
  const missing = needles.filter((n) => !content.includes(n))
  if (missing.length === 0) ok(name)
  else fail(name, `${path} 缺少 ${JSON.stringify(missing)}`)
}

/** 内容不含任何子串断言（退役锚零残留） */
function expectNotContains(name, path, needles) {
  let content
  try {
    content = read(path)
  } catch {
    fail(name, `读取失败: ${path}`)
    return
  }
  const hits = needles.filter((n) => content.includes(n))
  if (hits.length === 0) ok(name)
  else fail(name, `${path} 仍有退役引用 ${JSON.stringify(hits)}`)
}

console.log('[B16] overlay 重构测试锚点 / 文档 / 登记静态扫描')

// ── 1. 旧锚点迁移（源码静态扫描） ──────────────────────────────────────────────

expectContains(
  'slug 消歧在 L2 tab（壳 resolveRunTabTitle）',
  'packages/renderer/src/components/panel/workflow-viz/overlay/WorkflowVizOverlay.vue',
  ['resolveRunTabTitle', 'overlay-l2-tab-', 'overlay-l2-tab-dot'],
)
expectContains(
  '工作区壳 workflow L1 段承载新域 pane（列表/详情）',
  'packages/renderer/src/components/panel/workflow-viz/overlay/WorkflowVizOverlay.vue',
  ['WorkflowNextRunList', 'WorkflowNextRunDetail', 'activeRunIdOf'],
)
expectContains(
  '新域 pane 操作条 ops 驱动按钮集（wf-next-op-<op>）',
  'packages/renderer/src/components/panel/workflow-next/WorkflowNextActionBar.vue',
  ['wf-next-op-', 'wf-next-op-error', 'WORKFLOW_RUN_ACTIONS'],
)
expectContains(
  '新域列表/详情 pane 锚点（列表四态 + 详情返回/事实行）',
  'packages/renderer/src/components/panel/workflow-next/WorkflowNextRunDetail.vue',
  ['wf-next-detail', 'wf-next-detail-back', 'wf-next-owner-alive'],
)

// ── 2. docs/testing 三文档更新 ────────────────────────────────────────────────

expectContains(
  '02-panels-sidebar.md §W 现行锚注册（壳 / wf-next 列表·详情·操作条 / scheduler / canvas / artifact）',
  'docs/testing/02-panels-sidebar.md',
  ['overlay-l2-tab', 'wf-next-list', 'wf-next-row-', 'wf-next-detail', 'wf-next-action-bar', 'wf-next-op-', 'scheduler-pane', 'canvas-list-row-', 'wfvz-overlay-artifact-pane', '退役锚（零残留'],
)
expectNotContains(
  '02-panels-sidebar.md 旧锚注册行清退（现行锚表不含退役面板行）',
  'docs/testing/02-panels-sidebar.md',
  [
    '| 实况面板 | `wf-viz-live-panel`',
    '| DAG 画布 | `wfvz-overlay-dag-pane`',
    '`wfvz-overlay-run-pill` / `wfvz-overlay-elapsed`',
    '| workflow 列表页 | `workflow-list`',
    '| 实例页 | `workflow-instance-page`',
    '| DAG 列 | `workflow-dag-pane`',
    '| 双层画布 | `wfvz-canvas2`',
    '| trace 表 | `wf-viz-trace-table`',
    '| 事件流 | `wf-viz-event-stream`',
  ],
)
expectContains(
  'testids-canvas.md 画布列表 pin（canvas-list / canvas-detail）',
  'docs/testing/testids-canvas.md',
  ['canvas-list', 'canvas-detail', 'CanvasListPage'],
)
expectContains(
  'domain-slices/canvas.json 画布列表域登记',
  'docs/testing/domain-slices/canvas.json',
  ['overlay/pages/CanvasListPage.vue', 'overlay/pages/CanvasDetailHost.vue', 'stores/canvas.test.ts'],
)

// ── 3. overlay bundle 与 derivation 测试断言更新 ──────────────────────────────

expectNotContains(
  'overlay bundle 测试退役锚零残留（旧壳 header/L2 dock 族）',
  'packages/renderer/src/components/panel/workflow-viz/overlay/__tests__/workflow-viz-overlay-bundle.test.ts',
  ['wfvz-overlay-slug', 'wfvz-overlay-run-pill', 'wfvz-overlay-elapsed', 'wfvz-overlay-error-code',
    'wfvz-overlay-model-trigger', 'wfvz-overlay-dag-pane', 'wfvz-overlay-live-pane', 'wf-viz-live-panel',
    "panel/WorkflowLivePanel.vue", "panel/AgentStreamDrawer.vue", 'panel/panel-tabs'],
)
expectContains(
  'overlay bundle 测试新域 pane 接线断言在册',
  'packages/renderer/src/components/panel/workflow-viz/overlay/__tests__/workflow-viz-overlay-bundle.test.ts',
  ['wf-next-list', 'wf-next-detail', 'wf-next-row-'],
)
expectContains(
  'derivation 测试新壳边界（overlay-l1-workflow + 新域列表 pane）',
  'packages/renderer/src/__tests__/panel/workflow-viz-overlay-derivation.test.ts',
  ['overlay-l1-workflow', 'wf-next-list'],
)
expectNotContains(
  'derivation 测试退役组件 mock 零残留',
  'packages/renderer/src/__tests__/panel/workflow-viz-overlay-derivation.test.ts',
  ['WorkflowLivePanel.vue', 'AgentStreamDrawer.vue'],
)
expectContains(
  '新域 pane 组件测试在册（列表/详情/操作条）',
  'packages/renderer/src/components/panel/workflow-next/__tests__/workflow-next-panes.test.ts',
  ['wf-next-op-', 'wf-next-detail', 'wf-next-list'],
)
expectNotContains(
  '旧 workflow-viz live-bundle 测试已删（旧组件族零残留）',
  'packages/renderer/src/components/panel/workflow-next/__tests__/workflow-next-panes.test.ts',
  ['WorkflowLivePanel.vue', 'AgentStreamDrawer.vue', 'RunEventStream.vue', 'RunTraceTable.vue'],
)

// ── 4. 核心/shared/main 连带单测在册 ──────────────────────────────────────────

expectFile('core overlay types 单测', 'packages/core/src/domain/overlay/__tests__/types.test.ts')
expectFile('core overlay coordination 单测', 'packages/core/src/domain/overlay/__tests__/coordination.test.ts')
expectFile('core overlay content-slots 单测', 'packages/core/src/domain/overlay/__tests__/content-slots.test.ts')
expectFile('core overlay workspace 单测（tab 模型承接）', 'packages/core/src/domain/overlay/__tests__/workspace.test.ts')
expectFile('core content-slot-registry 单测', 'packages/core/src/extension-host/__tests__/content-slot-registry.test.ts')
expectFile('renderer use-extension-host-bridge 单测', 'packages/renderer/src/__tests__/composables/use-extension-host-bridge-bundle.test.ts')
expectFile('main browser-display-gate 单测', 'apps/electron/main/test/browser-display-gate.test.ts')
expectFile('main browser 单测', 'apps/electron/main/test/browser.test.ts')

// ── 5. 新增单测文件在册 ───────────────────────────────────────────────────────

for (const f of [
  'workflow-next-panes.test.ts',
  'workflow-next-fixtures.ts',
]) {
  expectFile(`workflow-next pane 测试族 ${f}`, `packages/renderer/src/components/panel/workflow-next/__tests__/${f}`)
}
expectFile('workflow-next store / set-model popover 单测（默认档）', 'packages/renderer/src/__tests__/stores/stores-pure-bundle.test.ts')
expectFile('workflow-viz overlay bundle 测试（壳/新域 pane 回归）', 'packages/renderer/src/components/panel/workflow-viz/overlay/__tests__/workflow-viz-overlay-bundle.test.ts')
expectFile('canvas store 单测', 'packages/renderer/src/stores/canvas.test.ts')
expectFile('scheduler 插件写路径单测', 'resources/plugins/scheduler-manager/__tests__/index.test.ts')

// ── 6. fixture / 播种 helper / 真实 spec 在册 ─────────────────────────────────

expectFile('workflow 多形态 fixture', 'e2e/fixtures/overlay-refactor-workflow-fixtures.ts')
expectFile('canvas/scheduler 播种与装配 helper', 'e2e/fixtures/overlay-refactor-real-helpers.ts')
expectFile('真实进程层 spec', 'e2e/overlay-refactor-real.spec.ts')
expectContains(
  '真实 spec test.setTimeout(300000)',
  'e2e/overlay-refactor-real.spec.ts',
  ['test.setTimeout(300_000)'],
)

// ── 7. e2e-map 登记（E2E-REAL-01 扩面 + 探针脚本全量终态） ────────────────────

const PROBE_SCRIPTS = [
  'scripts/overlay-refactor/probe-workspace.mjs',
  'scripts/overlay-refactor/probe-scheduler-write.mjs',
  'scripts/overlay-refactor/probe-canvas-phase.mjs',
  'scripts/overlay-refactor/check-consumers.mjs',
  'scripts/overlay-refactor/check-shell-static.mjs',
  'scripts/overlay-refactor/check-run-detail-static.mjs',
  'scripts/overlay-refactor/check-model-thinking-static.mjs',
  'scripts/overlay-refactor/check-scheduler-static.mjs',
  'scripts/overlay-refactor/check-canvas-static.mjs',
  'scripts/overlay-refactor/check-test-anchors.mjs',
]

let e2eMap
try {
  e2eMap = JSON.parse(read('docs/testing/e2e-map.json'))
} catch (e) {
  fail('e2e-map.json 可解析', String(e))
  e2eMap = { rules: [] }
}

const realRule = e2eMap.rules.find((r) => r.id === 'E2E-REAL-01')
if (!realRule) {
  fail('E2E-REAL-01 在册', '规则不存在')
} else {
  const scopeHasSpec = (realRule.scope ?? []).includes('e2e/overlay-refactor-real.spec.ts')
  const assetRefs = (realRule.assets ?? []).map((a) => a.ref)
  const assetsHaveFixtures =
    assetRefs.includes('e2e/fixtures/overlay-refactor-workflow-fixtures.ts') &&
    assetRefs.includes('e2e/fixtures/overlay-refactor-real-helpers.ts')
  const runHasSpec = (realRule.run ?? '').includes('e2e/overlay-refactor-real.spec.ts')
  if (scopeHasSpec && assetsHaveFixtures && runHasSpec) ok('E2E-REAL-01 scope/assets/run 已扩')
  else {
    fail(
      'E2E-REAL-01 scope/assets/run 已扩',
      `scope=${scopeHasSpec} assets=${assetsHaveFixtures} run=${runHasSpec}`,
    )
  }
}

const registeredRefs = new Set()
for (const rule of e2eMap.rules) {
  for (const a of rule.assets ?? []) registeredRefs.add(a.ref)
}
const unregistered = PROBE_SCRIPTS.filter((s) => !registeredRefs.has(s))
const missingOnDisk = PROBE_SCRIPTS.filter((s) => !existsSync(rel(s)))
if (unregistered.length === 0 && missingOnDisk.length === 0) ok('探针/扫描脚本 12 件已登记且磁盘在（终态）')
else {
  if (unregistered.length > 0) fail('探针/扫描脚本登记（终态）', `未登记: ${unregistered.join(', ')}`)
  if (missingOnDisk.length > 0) fail('探针/扫描脚本磁盘在（终态）', `未落盘: ${missingOnDisk.join(', ')}`)
}

// ── 结果收敛 ──────────────────────────────────────────────────────────────────

if (failures.length > 0) {
  console.error(`\n[B16] ${failures.length} 项未过终态扫描（宿主整合后复查；不得放宽断言凑绿）`)
  process.exit(1)
}
console.log('test-anchors-ok')
