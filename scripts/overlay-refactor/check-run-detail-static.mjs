#!/usr/bin/env node
/**
 * overlay 重构·workflow 域接线静态扫描（B7 口径，B6 G6-2b 新域接线后重写）。
 *
 * 运行（仓根执行）：node scripts/overlay-refactor/check-run-detail-static.mjs
 * 通过 = stdout 含 run-detail-ok 且 exit 0；失败 = 逐条列出期望/实际并 exit 1。
 *
 * 纯静态扫描（fs 读源码 + 字面/结构断言，不 import 被测模块、不触网络/真实 fs 写）：
 * 1. 工作区壳 workflow L1 段承载新域 pane（WorkflowNextRunList / WorkflowNextRunDetail），
 *    激活 run 锚 = core workspace activeRunIdOf（非激活 run 不挂载）；
 * 2. 新域 pane 契约：列表行点击 → workspace openRunTab；详情返回 → switchL2 固定列表；
 *    操作条按钮集 = view.ops.*.allowed（wf-next-op-<op>）+ inline 错误锚点；
 * 3. workflow-viz-overlay 控制器：workspace 入口四件 + opener 桥接；旧 workflow store /
 *    DAG 骨架缓存 / bindWorkflowRunLookup 已删（B6 G6-2b 删旧）；
 * 4. WorkflowVizOverlayGuard fallback 重挂断言存在（Host guardEpoch + @fallback）；
 * 5. 旧 dock 面板三件 / 旧 workflow-viz 专属组件生产入口引用数 = 0；
 * 6. 新域 pane testid 契约全在册（真机断言锚）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const VIZ = join(ROOT, 'packages/renderer/src/components/panel/workflow-viz')
const NEXT = join(ROOT, 'packages/renderer/src/components/panel/workflow-next')

const read = (p) => readFileSync(join(VIZ, p), 'utf8')
const readNext = (p) => readFileSync(join(NEXT, p), 'utf8')
const check = (name, ok, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` —— ${detail}` : ''}`)
}

const failures = []

// ── 1. 工作区壳 workflow L1 段承载新域 pane ──────────────────────────────────
const shell = read('overlay/WorkflowVizOverlay.vue')
check('工作区壳导入 WorkflowNextRunList', shell.includes('WorkflowNextRunList'))
check('工作区壳导入 WorkflowNextRunDetail', shell.includes('WorkflowNextRunDetail'))
check('工作区壳渲染 <WorkflowNextRunDetail（activeRunId 非 null 分支）', shell.includes('<WorkflowNextRunDetail'))
check('工作区壳渲染 <WorkflowNextRunList（否则分支）', shell.includes('<WorkflowNextRunList'))
check('激活 run 锚 = core workspace activeRunIdOf', shell.includes('activeRunIdOf(workspace)'))
check('L2 run tab 标题消歧走 resolveRunTabTitle（workflowName 素材）', shell.includes('resolveRunTabTitle(') && shell.includes('workflowName'))
check('run 过期清理 = watch runsOf → core removeRunTab', shell.includes('watch(records') && shell.includes('removeRunTab('))
check('旧 WorkflowListPage / WorkflowInstancePage 已从壳移除', !shell.includes('WorkflowListPage') && !shell.includes('WorkflowInstancePage'))

// ── 2. 新域 pane 契约 ──────────────────────────────────────────────────────
const listPane = readNext('WorkflowNextRunList.vue')
check('列表 pane：行点击 → workspace openRunTab', listPane.includes('openRunTab(') && listPane.includes("@taiji/core/domain/overlay"))
check('列表 pane：store.runsOf 消费 + 帧驱动重取（refresh）', listPane.includes('runsOf(') && listPane.includes('refresh('))
check('列表 pane 四态 testid（loading / error / empty / rows）', ['wf-next-list-loading', 'wf-next-list-error', 'wf-next-list-empty', 'wf-next-list-rows'].every((t) => listPane.includes(t)))

const detailPane = readNext('WorkflowNextRunDetail.vue')
check('详情 pane：返回 → switchL2 固定列表 tab', detailPane.includes('switchL2(') && detailPane.includes('WORKFLOW_LIST_TAB_KEY'))
check('详情 pane：store.runViewOf 消费（byRun 索引读，零推导）', detailPane.includes('runViewOf('))
check('详情 pane：操作条挂载（WorkflowNextActionBar）', detailPane.includes('<WorkflowNextActionBar'))
check('详情 pane：ownerAlive 三态展示（含 unknown 显式标注路径）', detailPane.includes('wf-next-owner-alive') && detailPane.includes('ownerAlive') && detailPane.includes("'unknown'"))

const actionBar = readNext('WorkflowNextActionBar.vue')
const modelControl = readNext('WorkflowRunModelControl.vue')
const dag = readNext('WorkflowNextDag.vue')
const convPane = readNext('WorkflowStepConversationPane.vue')
check('操作条：按钮集 = WORKFLOW_RUN_ACTIONS.filter(op => run.ops[op].allowed)', actionBar.includes('WORKFLOW_RUN_ACTIONS.filter') && actionBar.includes('.allowed'))
check('操作条：按钮 testid = wf-next-op-<op>', actionBar.includes('wf-next-op-${op}') || actionBar.includes(':data-testid="`wf-next-op-${op}`"'))
check('操作条：排除 setModel（入口迁至 run 模型控件）', actionBar.includes("op !== 'setModel'"))
check('操作条：派发走 store.runAction（不直调 ws.send）', actionBar.includes('store.runAction(') && !actionBar.includes('ws.send'))
check('操作条：失败 inline 留痕锚点', actionBar.includes('wf-next-op-error'))
check('run 模型控件：setModel 触发钮受 ops.allowed 驱动并打开全局浮卡', modelControl.includes('wf-next-op-setModel') && modelControl.includes('ops.setModel.allowed') && modelControl.includes('openForRun('))
check('详情 pane：DAG 与半屏对话流挂载', detailPane.includes('<WorkflowNextDag') && detailPane.includes('<WorkflowStepConversationPane') && detailPane.includes('wf-next-detail-dag'))
check('DAG：蓝图纯函数布局（dag/layout）+ 实例点击路由上抛 select（选中权归父 pane）', dag.includes('layoutDag') && dag.includes('routeClick') && dag.includes("emit('select'") && dag.includes('wf-next-dag'))
check('半屏对话流：复用 useSubagentTabData + MessageStream', convPane.includes('useSubagentTabData(') && convPane.includes('MessageStream') && convPane.includes('wf-next-conv-pane'))

// ── 3. workflow-viz-overlay 控制器（workspace 口径 + 旧缓存删除）──────────────
const controller = read('overlay/workflow-viz-overlay.ts')
check('控制器：openWorkflowVizOverlay → openOverlayWorkspace', controller.includes('openOverlayWorkspace(sessionId, { kind: \'workflow\', runId })'))
check('控制器：openSchedulerTab → openOverlayWorkspace(scheduler)', controller.includes("kind: 'scheduler'"))
check('控制器：openCanvasTab → openOverlayWorkspace(canvas)', controller.includes("kind: 'canvas', canvasId, title"))
check('控制器：session 删除关 overlay（closeOverlayForSession）', controller.includes('closeOverlayForSession('))
check('控制器：opener 桥接保留（bindWorkflowOverlayOpener + 新 store 反查）', controller.includes('bindWorkflowOverlayOpener(') && controller.includes('useWorkflowNextStore'))
const controllerCode = stripComments(controller)
check('控制器：旧 workflow store / DAG 骨架缓存 / bindWorkflowRunLookup 已删', !controllerCode.includes('useWorkflowStore') && !controllerCode.includes('runDagStateOf') && !controllerCode.includes('bindWorkflowRunLookup'))
check('旧 stores/workflow.ts 已删除', !existsSync(join(ROOT, 'packages/renderer/src/stores/workflow.ts')))

// ── 4. Guard fallback 重挂断言存在 ────────────────────────────────────────
const host = read('overlay/WorkflowVizOverlayHost.vue')
check('WorkflowVizOverlayGuard :key 重挂（guardEpoch）在册', host.includes(':key="guardEpoch"'))
check('WorkflowVizOverlayGuard fallback 上抛接线在册', host.includes('@fallback="onFallback"'))

// ── 5. 旧组件生产入口引用数 = 0 ─────────────────────────────────────────────
const LEGACY = [
  'WorkflowLivePanel',
  'WorkflowTabContent',
  'PhaseTabContent',
  'WorkflowListPage',
  'WorkflowInstancePage',
  'RunEventStream',
  'RunTraceTable',
  'AgentTabContent',
  'RunModelControls',
  'WorkflowNextOverlay',
]

/** 递归收集 .vue/.ts 生产文件（排除测试目录/测试文件）。 */
function collectProductionFiles(dir) {
  const out = []
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, name.name)
    if (name.isDirectory()) {
      if (name.name === '__tests__' || name.name === 'fixtures') continue
      out.push(...collectProductionFiles(p))
    } else if ((name.name.endsWith('.vue') || name.name.endsWith('.ts')) && !name.name.endsWith('.test.ts')) {
      out.push(p)
    }
  }
  return out
}

/** 剥注释（行注释/块注释/HTML 注释）后扫描——注释提法不是生产入口引用。 */
function stripComments(src) {
  return src
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
}

const legacyRefs = []
for (const file of [...collectProductionFiles(VIZ), ...collectProductionFiles(NEXT)]) {
  const rel = relative(VIZ, file).replaceAll('\\', '/')
  const stripped = stripComments(readFileSync(file, 'utf8'))
  for (const name of LEGACY) {
    if (stripped.includes(name)) legacyRefs.push(`${rel}: ${name}`)
  }
}
check(
  '旧 workflow-viz 组件 / 旧浮层壳生产入口引用数 = 0',
  legacyRefs.length === 0,
  legacyRefs.length > 0 ? `现存 ${legacyRefs.length} 处：\n    ${legacyRefs.join('\n    ')}` : '',
)

// ── 6. 新域 pane testid 契约（真机断言锚） ────────────────────────────────────
const testidAnchors = [
  ['wf-next-list', listPane],
  ['wf-next-list-loading', listPane],
  ['wf-next-list-error', listPane],
  ['wf-next-list-empty', listPane],
  ['wf-next-list-retry', listPane],
  ['wf-next-detail', detailPane],
  ['wf-next-detail-back', detailPane],
  ['wf-next-detail-name', detailPane],
  ['wf-next-detail-status', detailPane],
  ['wf-next-owner-alive', detailPane],
  ['wf-next-action-bar', actionBar],
  ['wf-next-op-error', actionBar],
  ['wf-next-owner-unknown', actionBar],
  ['wf-next-op-setModel', modelControl],
  ['wf-next-run-model', modelControl],
  ['wf-next-detail-dag', detailPane],
  ['wf-next-dag', dag],
  ['wf-next-conv-pane', convPane],
]
for (const [tid, src] of testidAnchors) {
  check(`testid 在册：${tid}`, src.includes(`"${tid}"`) || src.includes(`\`${tid}`) || src.includes(`'${tid}`) || src.includes(`\`${tid}\${`))
}
check('L2 run tab 锚点（overlay-l2-tab）在壳', shell.includes('overlay-l2-tab'))

// ── 汇总 ─────────────────────────────────────────────────────────────────
if (failures.length > 0) {
  console.error(`run-detail-static FAIL（${failures.length} 项）:`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('run-detail-ok')
