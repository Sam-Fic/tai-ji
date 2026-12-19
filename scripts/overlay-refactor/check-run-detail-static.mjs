#!/usr/bin/env node
/**
 * overlay 重构·运行明细静态扫描（验收 B7）：运行明细复用组件与挂载迁移守卫。
 *
 * 运行（仓根执行）：node scripts/overlay-refactor/check-run-detail-static.mjs
 * 通过 = stdout 含 run-detail-ok 且 exit 0；失败 = 逐条列出期望/实际并 exit 1。
 *
 * 纯静态扫描（fs 读源码 + 字面/结构断言，不 import 被测模块、不触网络/真实 fs 写）：
 * 1. RunTraceTable 结果列仍为 `call.error ?? '—'`、尝试列 `attempts + 1`（复用不改语义）；
 * 2. RunEventStream 错误二分（结构化领域回执无重试 vs 通道错误重试钮）与 oversize 分支在册；
 * 3. WorkflowVizGantt nowMs 由容器注入（组件零时钟）+ 容器 tick 仅「时间线可见 ∧ running」；
 * 4. elapsed tick 仅实例页可见 + 看 run.status==='running' 门控（WorkflowInstancePage）；
 * 5. 实例页容器接管 setActiveWorkflowRun / loadWorkflowRunEvents / releaseActiveWorkflowRun
 *    （现网唯一调用点 WorkflowLivePanel 删除后的迁移落点）；
 * 6. 切 run / 关面板 / 切 tab 卸载对话订阅（AgentTabContent 卸载自停 + AgentPane 内容
 *    v-if/:key 重挂语义 + 实例页承载 AgentPane）；
 * 7. WorkflowVizOverlayGuard fallback 重挂断言存在（Host guardEpoch + @fallback）；
 * 8. WorkflowLivePanel / WorkflowTabContent / PhaseTabContent 生产入口引用数 = 0
 *    （移除断言——壳任务落盘后过；当前引用数逐条列出）；
 * 9. 实例页组件族登记 testid 契约全在册（B6/B7/B8 真机断言锚）。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const VIZ = join(ROOT, 'packages/renderer/src/components/panel/workflow-viz')

const read = (p) => readFileSync(join(VIZ, p), 'utf8')
const check = (name, ok, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` —— ${detail}` : ''}`)
}

const failures = []

// ── 1. RunTraceTable 复用语义（结果列 / 尝试列） ─────────────────────────────
const traceTable = read('panel/RunTraceTable.vue')
check('RunTraceTable 结果列仍为 call.error ?? —', traceTable.includes(`row.call.error ?? '—'`))
check('RunTraceTable 尝试列仍为 attempts + 1', traceTable.includes('attempts === undefined ? 1 : row.call.attempts + 1'))
check(
  'RunTraceTable 行点击守卫 = pending + sessionId/memberSubagentId 双缺失（未归属实例可进对话）',
  traceTable.includes('!call.sessionId && !call.memberSubagentId'),
)

// ── 2. RunEventStream 错误二分 / oversize 分支 ──────────────────────────────
const eventStream = read('panel/RunEventStream.vue')
check(
  'RunEventStream 错误二分：结构化领域回执（record_not_found/legacy_format_unsupported）静态指引无重试',
  eventStream.includes("entry.errorCode !== 'record_not_found' && entry.errorCode !== 'legacy_format_unsupported'"),
)
check('RunEventStream oversize 降级分支在册', eventStream.includes('wf-viz-events-oversize'))
check('RunEventStream 通道错误重试钮在册', eventStream.includes('wf-viz-events-retry'))

// ── 3. Gantt nowMs 容器注入 + tick 门控 ────────────────────────────────────
const gantt = read('gantt/WorkflowVizGantt.vue')
check('WorkflowVizGantt nowMs 为注入 prop（零时钟）', /nowMs\?:\s*number/.test(gantt))
check('WorkflowVizGantt 零时钟（无 setInterval）', !gantt.includes('setInterval'))
const runDetail = read('overlay/run/RunDetailContainer.vue')
check('RunDetailContainer 注入 nowMs 到 WorkflowVizGantt', runDetail.includes(':now-ms="nowMs"'))
check(
  'RunDetailContainer 游标 tick 门控 = 明细可见 ∧ 时间线段 ∧ running',
  /props\.active && props\.activeTab === 'timeline' && props\.run\.status === 'running'/.test(runDetail),
)

// ── 4. elapsed tick status 门控 ───────────────────────────────────────────
const instancePage = read('overlay/run/WorkflowInstancePage.vue')
check(
  'elapsed tick 门控 = run.status === running（WorkflowInstancePage）',
  instancePage.includes("runRecord.value?.status === 'running'"),
)

// ── 5. 实例页容器接管活跃 run 编排 ──────────────────────────────────────────
for (const fn of ['setActiveWorkflowRun', 'loadWorkflowRunEvents', 'releaseActiveWorkflowRun']) {
  check(`实例页容器接管 workflowStore.${fn}`, instancePage.includes(`store.${fn}`))
}

// ── 6. 切 run / 关面板 / 切 tab 卸载对话订阅 ─────────────────────────────────
const agentTabContent = read('panel/AgentTabContent.vue')
check('AgentTabContent 卸载自停订阅（onUnmounted + stopSubagentStream）',
  /onUnmounted\(\(\) => \{\s*stopSubagentStream\(\)/.test(agentTabContent.replace(/\r/g, '')),
)
const agentPane = read('overlay/run/AgentPane.vue')
check('AgentPane 激活 tab 内容 v-if 门控（关面板/切 tab 卸载对话流）', /v-if="activeCall !== undefined"/.test(agentPane))
check('AgentPane tab 内容 :key 重挂语义', agentPane.includes(':key="activeCall.id"'))
check('AgentPane tab 集读 core workspace agentByRun', agentPane.includes('getWorkspaceState().agentByRun'))
check('实例页承载 AgentPane（切 run = 壳卸载实例页 = 订阅随整页消亡）', instancePage.includes('<AgentPane'))

// ── 7. Guard fallback 重挂断言存在 ────────────────────────────────────────
const host = read('overlay/WorkflowVizOverlayHost.vue')
check('WorkflowVizOverlayGuard :key 重挂（guardEpoch）在册', host.includes(':key="guardEpoch"'))
check('WorkflowVizOverlayGuard fallback 上抛接线在册', host.includes('@fallback="onFallback"'))

// ── 8. 旧 dock 面板三件生产入口引用数 = 0（壳任务落盘后过） ────────────────────
const LEGACY = ['WorkflowLivePanel', 'WorkflowTabContent', 'PhaseTabContent']
const LEGACY_FILES = new Set(['panel/WorkflowLivePanel.vue', 'panel/WorkflowTabContent.vue', 'panel/PhaseTabContent.vue'])

/** 递归收集 .vue/.ts 生产文件（排除测试目录/测试文件与三件本体）。 */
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
for (const file of collectProductionFiles(VIZ)) {
  const rel = relative(VIZ, file).replaceAll('\\', '/')
  if (LEGACY_FILES.has(rel)) continue
  const stripped = stripComments(readFileSync(file, 'utf8'))
  for (const name of LEGACY) {
    if (stripped.includes(name)) legacyRefs.push(`${rel}: ${name}`)
  }
}
check(
  'WorkflowLivePanel/WorkflowTabContent/PhaseTabContent 生产入口引用数 = 0',
  legacyRefs.length === 0,
  legacyRefs.length > 0 ? `现存 ${legacyRefs.length} 处（壳任务移除后过）：\n    ${legacyRefs.join('\n    ')}` : '',
)

// ── 9. 实例页组件族 testid 契约（B6/B7/B8 真机断言锚） ────────────────────────
const header = read('overlay/run/InstanceHeader.vue')
const dagPane = read('overlay/run/WorkflowDagPane.vue')
const testidAnchors = [
  ['instance-header', header],
  ['instance-run-pill', header],
  ['instance-elapsed', header],
  ['instance-error-code', header],
  ['instance-legend', header],
  ['instance-detail-toggle', header],
  ['run-detail', runDetail],
  ['run-detail-tab-', runDetail],
  ['agent-pane', agentPane],
  ['agent-tabs', agentPane],
  ['agent-tab-close-', agentPane],
  ['agent-meta', agentTabContent],
  ['workflow-dag-pane', dagPane],
]
for (const [tid, src] of testidAnchors) {
  check(`testid 在册：${tid}`, src.includes(`"${tid}"`) || src.includes(`\`${tid}`) || src.includes(`'${tid}`) || src.includes(`\`${tid}\${`))
}

// ── 汇总 ─────────────────────────────────────────────────────────────────
if (failures.length > 0) {
  console.error(`run-detail-static FAIL（${failures.length} 项）:`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('run-detail-ok')
