#!/usr/bin/env node
/**
 * overlay 重构·workflow 模型切换入口静态扫描（B9 口径，setModel 入口迁至 run 模型控件后更新）。
 *
 * 运行（仓根执行）：node scripts/overlay-refactor/check-model-thinking-static.mjs
 * 通过 = stdout 含 model-thinking-static-ok 且 exit 0；失败 = 逐条列出缺失项并 exit 1。
 *
 * 覆盖边界（run 级模型/思考入口收敛为 ops.setModel）：
 * - 详情 pane 头部挂 run 模型控件（WorkflowRunModelControl）与 DAG / 半屏对话流；
 * - 操作条只承载直派动作（stop/discard/resume），visibleOps 排除 setModel；
 * - setModel 触发钮（wf-next-op-setModel）在模型控件：ops.setModel.allowed 驱动，
 *   terminal 退回非交互 span（wf-next-run-model）；点击打开全局单例改模型浮卡 store
 *   （useWorkflowSetModelStore().openForRun），不直发 RPC；
 * - 浮卡（WorkflowSetModelPopover）拉 config.listProviders 构建候选（shared
 *   selectModelCandidates 单源过滤/排序），确认经 store.runAction 派发 ModelSelection
 *   （含显式 thinkingLevel），失败 inline 留痕；
 * - 模型/思考展示单源 = workflow-model-display（effectiveRunModel / formatModelWithThinking）；
 * - wire thinkingLevel 字段仍在 shared protocol 的 subagent.setModel 请求形状。
 */
import { readFileSync } from 'node:fs'

const ROOT = new URL('../..', import.meta.url).pathname

const NEXT_DIR = 'packages/renderer/src/components/panel/workflow-next'
const barPath = `${NEXT_DIR}/WorkflowNextActionBar.vue`
const detailPath = `${NEXT_DIR}/WorkflowNextRunDetail.vue`
const controlPath = `${NEXT_DIR}/WorkflowRunModelControl.vue`
const popoverPath = `${NEXT_DIR}/WorkflowSetModelPopover.vue`
const displayPath = `${NEXT_DIR}/workflow-model-display.ts`
const protocolPath = 'packages/shared/src/protocol.ts'

const bar = readFileSync(ROOT + barPath, 'utf8')
const detail = readFileSync(ROOT + detailPath, 'utf8')
const control = readFileSync(ROOT + controlPath, 'utf8')
const popover = readFileSync(ROOT + popoverPath, 'utf8')
const display = readFileSync(ROOT + displayPath, 'utf8')
const protocol = readFileSync(ROOT + protocolPath, 'utf8')

const failures = []

/** 断言源文包含字面（缺失即登记失败项）。 */
function expectHas(source, label, needle, file = barPath) {
  if (!source.includes(needle)) failures.push(`${file} 缺少 ${label}（"${needle}"）`)
}

// ── ① ops 驱动按钮集 + setModel 入口定位 ─────────────────────────────────────

expectHas(bar, '冻结动词词表消费（WORKFLOW_RUN_ACTIONS）', 'WORKFLOW_RUN_ACTIONS.filter')
expectHas(bar, 'allowed 判据（view.ops 只读消费）', '.allowed')
expectHas(bar, '直派按钮 testid 模板', ':data-testid="`wf-next-op-${op}`"')
expectHas(bar, '操作条排除 setModel（入口迁至模型控件）', "op !== 'setModel'")
expectHas(bar, 'inline 错误锚点', 'data-testid="wf-next-op-error"')
expectHas(bar, 'ownerAlive unknown 显式标注', 'wf-next-owner-unknown')
expectHas(detail, '详情 pane 把 run 视图传给操作条', ':run="view"')
expectHas(detail, '详情 pane 挂载操作条', '<WorkflowNextActionBar')
expectHas(detail, '详情 pane 挂载 run 模型控件', '<WorkflowRunModelControl')
expectHas(detail, '详情 pane 挂载 DAG', '<WorkflowNextDag')
expectHas(detail, '详情 pane 挂载半屏对话流', '<WorkflowStepConversationPane')

// ── ② run 模型控件（setModel 触发钮 + 全局浮卡）──────────────────────────────

expectHas(control, 'run 模型控件 setModel 触发钮 testid', 'data-testid="wf-next-op-setModel"', controlPath)
expectHas(control, '触发受 ops.setModel.allowed 驱动', 'ops.setModel.allowed', controlPath)
expectHas(control, 'terminal 非交互模型文本锚点', 'data-testid="wf-next-run-model"', controlPath)
expectHas(control, '点击打开全局浮卡 store（openForRun）', 'openForRun(', controlPath)
expectHas(control, '模型解析单源 effectiveRunModel', 'effectiveRunModel(', controlPath)
expectHas(control, '模型 + 思考展示单源', 'formatModelWithThinking(', controlPath)
expectHas(control, '模型控件 aria-label 文案键', 'panel.workflowNext.modelControlAria', controlPath)
expectHas(control, 'override badge 文案键', 'panel.workflowNext.overrideBadge', controlPath)

// ── ③ 改模型浮卡（候选过滤 + 派发单源 + 展示派生）─────────────────────────────

expectHas(display, 'run 级模型优先级解析', 'export function effectiveRunModel(', displayPath)
expectHas(display, '思考等级目录派生最高档', 'highestAvailableLevel(', displayPath)
expectHas(popover, '浮卡复用 effectiveRunModel', 'effectiveRunModel(', popoverPath)
expectHas(popover, '浮卡档位文案复用共享 formatThinkingText', 'formatThinkingText(', popoverPath)
expectHas(popover, '候选过滤/排序单源 selectModelCandidates', 'selectModelCandidates(', popoverPath)
expectHas(popover, '惰性拉取模型目录', 'config.listProviders()', popoverPath)
expectHas(popover, 'ModelSelection 载荷 provider/modelId/thinkingLevel', 'workflowNextStore.runAction(props.sessionId, \'setModel\', props.runId, model)', popoverPath)
expectHas(popover, '失败 inline 留痕', 'actionError.value =', popoverPath)
expectHas(popover, '选择器占位文案键', 'panel.workflowNext.setModelDialog.modelPlaceholder', popoverPath)
if (/\bws\.send\s*\(/.test(bar) || /\bws\.send\s*\(/.test(popover)) {
  failures.push('操作条/浮卡发现直调 ws.send（须走 store.runAction 单源 seam）')
}
// 无乐观写：不得对 props.run 的 ops/status 赋值（视图字段只读消费，重取后由新 view 决定）
if (/\bprops\.run\.(status|ops)\s*=[^=]/.test(bar) || /\brun\.(status|ops)\s*=[^=]/.test(bar)) {
  failures.push(`${barPath} 发现对视图字段的乐观写（按钮集必须由重取后的新 view.ops 决定）`)
}
expectHas(bar, '按钮集 computed（visibleOps）', 'const visibleOps = computed')

// ── ④ wire thinkingLevel 字段仍在 shared protocol 的 subagent.setModel ───────

const wireIdx = protocol.indexOf("'subagent.setModel':")
if (wireIdx === -1) {
  failures.push(`${protocolPath} 缺少 'subagent.setModel' 请求形状`)
} else {
  const wireSlice = protocol.slice(wireIdx, wireIdx + 300)
  if (!wireSlice.includes('thinkingLevel?: string')) {
    failures.push(`${protocolPath} subagent.setModel 请求形状缺 thinkingLevel?: string 字段`)
  }
}

// ── 终态 ────────────────────────────────────────────────────────────────────

if (failures.length > 0) {
  console.error(`model-thinking-static-FAIL（${failures.length} 项）`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('model-thinking-static-ok')
