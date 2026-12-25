#!/usr/bin/env node
/**
 * overlay 重构·workflow 模型切换入口静态扫描（B9 口径，B6 G6-2b 新域接线后重写）。
 *
 * 运行（仓根执行）：node scripts/overlay-refactor/check-model-thinking-static.mjs
 * 通过 = stdout 含 model-thinking-static-ok 且 exit 0；失败 = 逐条列出缺失项并 exit 1。
 *
 * 覆盖边界（旧 run 级模型/思考入口已随 workflow-viz 旧实例页删除；新域收敛为 ops.setModel）：
 * - 操作条按钮集 = view.ops.*.allowed（按钮集由 runtime 投影 ops 决定，UI 零状态自推导）；
 * - setModel 入口：wf-next-op-setModel 触发钮 + @taiji/ui Select（wf-next-setmodel-trigger）；
 * - 惰性拉取 config.listProviders 构建 provider × model 选项；选中即派发 ModelSelection
 *   （只含 provider/modelId——thinkingLevel 缺省，派发侧四象限规则「仅模型 → 最高档」承接）；
 * - 派发走 store.runAction（session.workflowAction 单源 seam，不直调 ws.send）；
 * - 失败 inline 留痕（wf-next-op-error），无乐观写（按钮集由重取后新 view.ops 决定）；
 * - 单飞锁 = 本地 pendingOp ref（旧 core workspace per-run 单飞锁随旧实例页退役）；
 * - wire thinkingLevel 字段仍在 shared protocol 的 subagent.setModel 请求形状（保留子代理域）。
 */
import { readFileSync } from 'node:fs'

const ROOT = new URL('../..', import.meta.url).pathname

const barPath = 'packages/renderer/src/components/panel/workflow-next/WorkflowNextActionBar.vue'
const detailPath = 'packages/renderer/src/components/panel/workflow-next/WorkflowNextRunDetail.vue'
const protocolPath = 'packages/shared/src/protocol.ts'

const bar = readFileSync(ROOT + barPath, 'utf8')
const detail = readFileSync(ROOT + detailPath, 'utf8')
const protocol = readFileSync(ROOT + protocolPath, 'utf8')

const failures = []

/** 断言源文包含字面（缺失即登记失败项）。 */
function expectHas(source, label, needle, file = barPath) {
  if (!source.includes(needle)) failures.push(`${file} 缺少 ${label}（"${needle}"）`)
}

// ── ① ops 驱动按钮集 ─────────────────────────────────────────────────────────

expectHas(bar, '冻结动词词表消费（WORKFLOW_RUN_ACTIONS）', 'WORKFLOW_RUN_ACTIONS.filter')
expectHas(bar, 'allowed 判据（view.ops 只读消费）', '.allowed')
expectHas(bar, 'setModel 触发钮 testid', 'data-testid="wf-next-op-setModel"')
expectHas(bar, '直派按钮 testid 模板', ':data-testid="`wf-next-op-${op}`"')
expectHas(bar, 'inline 错误锚点', 'data-testid="wf-next-op-error"')
expectHas(bar, 'ownerAlive unknown 显式标注', 'wf-next-owner-unknown')
expectHas(detail, '详情 pane 把 run 视图传给操作条', ':run="view"')
expectHas(detail, '详情 pane 挂载操作条', '<WorkflowNextActionBar')

// ── ② setModel 选择器（@taiji/ui Select）─────────────────────────────────────

expectHas(bar, 'Select 原语导入', "from '@/components/ui/select'")
expectHas(bar, 'Select 触发器 testid', 'data-testid="wf-next-setmodel-trigger"')
expectHas(bar, '惰性拉取模型目录', 'config.listProviders()')
expectHas(bar, 'provider × model 扁平化', 'provider.id')
expectHas(bar, 'ModelSelection 只含 provider/modelId（thinkingLevel 缺省 → 派发侧最高档）', 'model: { provider: provider.id, modelId: model.id }')
expectHas(bar, 'setModel i18n 键', 'panel.workflowNext.op.setModel')
expectHas(bar, '占位/不可用文案键', 'panel.workflowNext.setModelPlaceholder')

// ── ③ 派发单源 + 无乐观写 + 单飞锁 ──────────────────────────────────────────

expectHas(bar, '派发走 store.runAction 单源', 'store.runAction(')
expectHas(bar, '派发失败 inline 留痕（actionError）', 'actionError.value =')
expectHas(bar, '本地单飞锁（pendingOp）', 'const pendingOp = ref<WorkflowRunAction | null>(null)')
if (/\bws\.send\s*\(/.test(bar)) failures.push(`${barPath} 发现直调 ws.send（须走 store.runAction 单源 seam）`)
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
