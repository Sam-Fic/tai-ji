/**
 * overlay 重构·模型/思考双入口静态扫描（验收 B9）：源码级守卫，只读不执行被扫模块。
 *
 * 运行（仓根执行）：node scripts/overlay-refactor/check-model-thinking-static.mjs
 * 通过 = stdout 含 model-thinking-static-ok 且 exit 0；失败 = 逐条列出缺失项并 exit 1。
 *
 * 覆盖边界（acceptance.md B9 行）：
 * - 模型/思考触发器 testid 五件套（model-trigger / model-trigger-badge / thinking-trigger /
 *   model-popover / thinking-popover）与四态要素（spinner、placeholder、badge、终局禁用
 *   标题）；
 * - ModelPickerPanel 全 props 沿用且 hoverSelect 不传 true（不传或显式 false——click
 *   选择 hover 不切换）；
 * - 思考弹层 supportedLevels 归一调用（availableThinkingLevelOptions）、on/off 开文案
 *   （getDisplayLabel 单点）、档位映射（resolveThinkingValue / currentThinkingLevelKey）；
 * - setSubagentModel 携 thinkingLevel（wire 字段）；
 * - 回执写显示无乐观写（选择路径零显示态赋值——标签/档位均为 computed 派生）；
 * - per-run 单飞锁 = core workspace 转移四函数（begin/end × model/thinking）；
 * - 两弹层互斥（打开一个即关另一个）；
 * - UI 注明「对下一轮派发生效」（脚注 i18n 键在场）；
 * - wire thinkingLevel 字段仍在 shared protocol 的 subagent.setModel 请求形状。
 */
import { readFileSync } from 'node:fs'

const ROOT = new URL('../..', import.meta.url).pathname

const vuePath = 'packages/renderer/src/components/panel/workflow-viz/overlay/model/RunModelControls.vue'
const tsPath = 'packages/renderer/src/components/panel/workflow-viz/overlay/model/run-model-thinking.ts'
const protocolPath = 'packages/shared/src/protocol.ts'

const vue = readFileSync(ROOT + vuePath, 'utf8')
const ts = readFileSync(ROOT + tsPath, 'utf8')
const protocol = readFileSync(ROOT + protocolPath, 'utf8')

const failures = []

/** 断言源文包含字面（缺失即登记失败项）。 */
function expectHas(source, label, needle, file = vuePath) {
  if (!source.includes(needle)) failures.push(`${file} 缺少 ${label}（"${needle}"）`)
}

// ── ① 触发器与弹层 testid（真机定位锚，契约逐字） ────────────────────────────

expectHas(vue, '模型触发器 testid', 'data-testid="model-trigger"')
expectHas(vue, '覆盖 badge testid', 'data-testid="model-trigger-badge"')
expectHas(vue, '思考触发器 testid', 'data-testid="thinking-trigger"')
expectHas(vue, '模型弹层 testid', 'data-testid="model-popover"')
expectHas(vue, '思考弹层 testid', 'data-testid="thinking-popover"')

// ── ② 四态与终局禁用 ─────────────────────────────────────────────────────────

expectHas(vue, '模型 switching spinner', 'animate-spin')
expectHas(vue, '模型 label 未就绪 placeholder', 'panel.modelSelect.placeholder')
expectHas(vue, '思考档位未就绪 placeholder', 'panel.thinkingLevel.placeholder')
expectHas(vue, '覆盖 badge 文案', 'panel.sideDrawer.subagentOverrideBadge')
expectHas(vue, '模型终局禁用标题', 'panel.workflowViz.modelTerminalTitle')
expectHas(vue, '思考终局禁用标题', 'panel.workflowViz.thinkingTerminalTitle')
expectHas(vue, '模型触发器终局/switching 禁用绑定', ':disabled="terminal || modelSwitching"')
expectHas(vue, '思考触发器终局/switching 禁用绑定', ':disabled="terminal || thinkingSwitching"')

// ── ③ ModelPickerPanel 全 props 沿用 + hoverSelect false ─────────────────────

expectHas(vue, 'ModelPickerPanel 复用', 'ModelPickerPanel')
for (const prop of [':groups=', ':model-value=', ':model-value-provider-id=', ':default-model=', ':has-candidates=']) {
  expectHas(vue, `ModelPickerPanel prop ${prop}`, prop)
}
// hoverSelect：不传或显式 false；任何 true 形态即红
const hoverMatches = vue.match(/(?::hover-select|hoverSelect)="[^"]*"/g) ?? []
for (const m of hoverMatches) {
  if (m !== ':hover-select="false"') failures.push(`${vuePath} hoverSelect 必须不传或显式 false，发现 "${m}"`)
}
if (!vue.includes(':hover-select="false"')) {
  failures.push(`${vuePath} 缺少显式 :hover-select="false"（click 选择裁决）`)
}

// ── ④ 模型弹层 280px 向下弹出 ────────────────────────────────────────────────

expectHas(vue, '模型弹层向下弹出', 'side="bottom"')
expectHas(vue, '模型弹层 280px 宽', 'w-[280px]')

// ── ⑤ 思考弹层档位原语与 on/off 开文案 ──────────────────────────────────────

expectHas(ts, 'supportedLevels 归一调用（availableThinkingLevelOptions）', 'availableThinkingLevelOptions(supportedLevels')
expectHas(ts, '当前值反查（currentThinkingLevelKey）', 'currentThinkingLevelKey(')
expectHas(ts, '档位 key→value 正查（resolveThinkingValue）', 'resolveThinkingValue(')
expectHas(ts, 'supportedLevels 数据源（supportedLevelsOf 单源）', 'supportedLevelsOf(')
expectHas(vue, '档位显示单点（getDisplayLabel——on/off 体系 high「开」）', 'getDisplayLabel(')
expectHas(vue, '下一轮派发生效脚注', 'panel.workflowViz.thinkingNextDispatchNote')
expectHas(vue, '思考弹层头部「思考等级」标题', 'panel.thinkingLevel.title')

// ── ⑥ setSubagentModel 携 thinkingLevel + 回执写显示无乐观写 ─────────────────

expectHas(ts, '切换 RPC（setSubagentModel）', 'setSubagentModel(')
// 切换载荷必须携 thinkingLevel（wire 字段）：思考选择直传所选档；模型切换由
// thinkingLevelForModelSwitch 前端裁决档位同步（同体系保留/回落最高可用档）——仅传
// model 时宿主 override 解析链取新模型最高档而非保留当前档，载荷缺字段即缺陷重现。
// 各自定位函数体切片，避免误伤另一分支。
const modelFnIdx = ts.indexOf('async function selectModel')
const modelFnSlice = modelFnIdx === -1 ? '' : ts.slice(modelFnIdx, modelFnIdx + 1200)
if (!modelFnSlice.includes('thinkingLevel:')) {
  failures.push(`${tsPath} selectModel 未携 thinkingLevel 字段（G8/F11 档位同步随载荷下发）`)
}
if (!modelFnSlice.includes('thinkingLevelForModelSwitch(')) {
  failures.push(`${tsPath} selectModel 的档位同步未走 thinkingLevelForModelSwitch 单源`)
}
const thinkFnIdx = ts.indexOf('async function selectThinking')
const thinkFnSlice = thinkFnIdx === -1 ? '' : ts.slice(thinkFnIdx, thinkFnIdx + 900)
if (!thinkFnSlice.includes('thinkingLevel:')) {
  failures.push(`${tsPath} selectThinking 未携 thinkingLevel 字段（wire 契约）`)
}
if (!thinkFnSlice.includes('resolveThinkingValue(')) {
  failures.push(`${tsPath} selectThinking 的 thinkingLevel 未经 resolveThinkingValue 映射`)
}
expectHas(ts, '切模型档位同步真源（thinkingLevelForModelSwitch 导出）', 'export function thinkingLevelForModelSwitch(', tsPath)

// 无乐观写：显示态字段一律 computed 派生（回执态写入单点在 useSubagentModel 注册表）；
// 选择路径出现任何显示态赋值即红（正则排除 === / !== 比较，只命中真赋值）。
for (const badWrite of [
  'modelDisplay\\.value\\s*=[^=]',
  'label\\.value\\s*=[^=]',
  'thinking\\.value\\s*=[^=]',
  'key\\.value\\s*=[^=]',
  'currentModelRef\\.value\\s*=[^=]',
  'levelMap\\.value\\s*=[^=]',
]) {
  if (new RegExp(badWrite).test(ts)) failures.push(`${tsPath} 发现显示态乐观写 /${badWrite}/（回执才写显示）`)
}
expectHas(ts, '标签/档位 computed 派生', 'computed(')

// ── ⑦ per-run 单飞锁 = core workspace 转移 ───────────────────────────────────

expectHas(ts, 'core overlay workspace 转移导入', '@taiji/core/domain/overlay', tsPath)
for (const fn of ['beginModelSwitch(', 'endModelSwitch(', 'beginThinkingSwitch(', 'endThinkingSwitch(']) {
  expectHas(ts, `单飞锁转移 ${fn}`, fn, tsPath)
}

// ── ⑧ 两弹层互斥（打开一个即关另一个）────────────────────────────────────────

expectHas(ts, '思考弹层互斥关闭', 'thinkingOpenBase.value = false', tsPath)
expectHas(ts, '模型弹层互斥关闭', 'modelOpenBase.value = false', tsPath)

// ── ⑨ wire thinkingLevel 字段仍在 shared protocol 的 subagent.setModel ───────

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
