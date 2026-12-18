#!/usr/bin/env node
/**
 * subagent-trace-tool 枝验收探针（B6）：子代理面板 / TraceInspector 单 block / ToolCallDetailPanel 对齐。
 *
 * 纯静态源码扫描（不加载 TS/Vue 模块），自包含可重复运行：
 * - SubagentTab：删除重复面板头（无 agent/slug/引擎徽标/头部模型触发器）、继续复用 MessageStream、
 *   空态「重新打开 <最近关闭的>」（最近关闭仅保留 1 个内存态，随 session store 分区清理）、
 *   只读行（无 composer）与只读/停止门控（isSubagentComposerEligible 含 stopped 拒绝）；
 * - Composer：subagent 通道扩展（无指标/统计行：T015 裁决③、屏蔽 btw/托盘/插件入口、真实
 *   ModelSelectPopover + PopoverTriggerButton 复用、单源 composer）；
 * - TraceInspector：单 block 模式（无条目列表/聚合态/返回按钮）、选中 entry 默认第 2 block
 *   （不足 2 个第 1 个）、显示与脚注 1 基（内部 key `<entryKey>#block-N` 保持 0 基）、
 *   步进首尾禁用、toolCall 跳工具调用面板（selectToolCall）；既有 trace-inspector 测试断言已迁移；
 * - ToolCallDetailPanel：初始选中 = 传入 toolCallId、phead 步进边界禁用 + 序号 + 复制摘要、
 *   身份条 16px 图标 / 14px 600 工具名 / 7px 状态点 / diffstat / 耗时、目标行 mono12、
 *   结果块（文本 / diff）带 hairline 边框圆角、参数 details 折叠 JSON；保留既有行为。
 *
 * 运行：node scripts/drawer-restyle/probe-subagent-trace.mjs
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

function stripComments(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(?<![:\w])\/\/[^\n]*/g, '')
}

function check(name, fn) {
  try {
    fn()
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const SUBAGENT_TAB = 'packages/renderer/src/components/panel/SubagentTab.vue'
const COMPOSER = 'packages/renderer/src/components/panel/Composer.vue'
const SUBAGENT_STATS = 'packages/renderer/src/components/panel/SubagentChannelStats.vue'
const SUBAGENT_MODEL = 'packages/renderer/src/components/panel/SubagentChannelModel.vue'
const METRICS_SLOT = 'packages/renderer/src/components/panel/ComposerMetricsSlot.vue'
const SUBAGENT_CHANNEL = 'packages/renderer/src/composables/panel/useSubagentChannel.ts'
const SUBAGENT_LANE = 'packages/renderer/src/composables/panel/subagent-composer-lane.ts'
const SUBAGENT_STORE = 'packages/renderer/src/stores/subagent.ts'
const SUBAGENT_TABS = 'packages/renderer/src/composables/panel/useSubagentDrawerTabs.ts'
const TRACE_INSPECTOR = 'packages/renderer/src/components/panel/trace/TraceInspector.vue'
const TRACE_DISPLAY_ITEMS = 'packages/renderer/src/composables/features/trace/trace-display-items.ts'
const TRACE_TEST = 'packages/renderer/src/__tests__/panel/session-trace/trace-inspector.test.ts'
const TOOL_CALL = 'packages/renderer/src/components/panel/ToolCallDetailPanel.vue'
const TOOL_CALL_TEST = 'packages/renderer/src/__tests__/panel/tool-call-detail-panel.test.ts'
const ZH_PANEL = 'packages/ui/src/locale/zh-CN/panel.ts'
const EN_PANEL = 'packages/ui/src/locale/en-US/panel.ts'
const ZH_SUBAGENT = 'packages/renderer/src/i18n/locales/zh-CN/subagent.ts'
const EN_SUBAGENT = 'packages/renderer/src/i18n/locales/en-US/subagent.ts'

check('SubagentTab 删除重复面板头 + 继续复用 MessageStream', () => {
  const src = read(SUBAGENT_TAB)
  for (const gone of ['drawer-subagent-head-agent', 'subagent-engine-badge', 'subagent-model-trigger']) {
    assert(!src.includes(gone), `SubagentTab 仍渲染重复面板头元素：${gone}`)
  }
  assert(!/subagentMeta\?\.slug/.test(src), 'SubagentTab 仍显示 slug（重复面板头残留）')
  assert(/<MessageStream/.test(src), 'SubagentTab 未继续复用 MessageStream')
  assert(/ItabStrip/.test(src) && /closable:\s*true/.test(src), 'SubagentTab 二级 tab 载体/可关闭项缺失')
  assert(/noSubagent/.test(src) && /subagentHint/.test(src), '空态提示文案键缺失')
})

check('SubagentTab 最近关闭恢复仅 1 个内存态（F19）：空态按钮 + 会话分区 store + 编排接线', () => {
  const tab = read(SUBAGENT_TAB)
  assert(/lastClosedTab/.test(tab), 'SubagentTab 未消费 lastClosedTab')
  assert(/data-testid="drawer-subagent-reopen"/.test(tab), '空态缺「重新打开」按钮（drawer-subagent-reopen）')
  assert(/subagentReopen/.test(tab), '空态缺 subagentReopen i18n 文案')
  const store = read(SUBAGENT_STORE)
  assert(/lastClosed:\s*string \| null/.test(store), 'subagent store 分区无 lastClosed 单槽（应仅保留最近 1 个）')
  assert(!/lastClosedStack|closedStack|lastClosed\s*:\s*string\[\]/.test(store), '出现完整关闭栈（F19 简化：仅保留最近 1 个）')
  assert(/entry\.lastClosed = virtualId/.test(store), 'closeDrawerTab 未写最近关闭槽')
  assert(/entry\.lastClosed === virtualId/.test(store), 'openDrawerTab 未在重开时清最近关闭槽')
  assert(/drawerTabs\.delete\(sessionId\)/.test(store), 'clearSession 未释放 drawerTabs 分区（会话内存态清理）')
  assert(!/localStorage|sessionStorage/.test(store), '最近关闭恢复不应持久化（应为会话内存态）')
  const tabs = read(SUBAGENT_TABS)
  assert(/lastClosedTab/.test(tabs) && /reopenLastClosed/.test(tabs), 'useSubagentDrawerTabs 未暴露最近关闭恢复')
})

check('只读行与停止发送 err toast 接线（F21）', () => {
  const tab = read(SUBAGENT_TAB)
  assert(/<SubagentChannelStats[^>]*:session-id="activeTab"/.test(tab), 'SubagentTab 只读行未接 SubagentChannelStats',)
  assert(/composerVisible/.test(tab) && /isSubagentComposerEligible/.test(tab), 'composerVisible 门控丢失')
  const lane = read(SUBAGENT_LANE)
  assert(/export function isSubagentStopped/.test(lane), '缺已停止实例判据 isSubagentStopped')
  // 已停止实例仍渲染 composer（发送门在 lane.send 拒绝并弹 err toast——否则拒绝反馈无入口）
  assert(/record\?\.chatCapable === true/.test(lane), 'isSubagentComposerEligible 应只判 chatCapable（已停止实例保留 composer 以承载 err toast）')
  assert(!/isSubagentComposerEligible[\s\S]{0,220}!isSubagentStopped/.test(lane), 'isSubagentComposerEligible 不应提前摘掉已停止实例 composer（err toast 无入口）')
  assert(/toastError\(tFn\('panel\.sideDrawer\.subagentStopped'\)\)/.test(lane), '向已停止实例发送未接 err toast')
  const stats = read(SUBAGENT_STATS)
  assert(/drawer-subagent-readonly/.test(stats), 'SubagentChannelStats 缺只读行锚点（drawer-subagent-readonly）')
  assert(/subagentReadonly/.test(stats), '只读行缺只读说明文案')
  const zh = read(ZH_SUBAGENT)
  const en = read(EN_SUBAGENT)
  assert(/subagentStopped:\s*'该子代理已停止'/.test(zh), 'zh-CN 缺「该子代理已停止」文案')
  assert(/subagentStopped:/.test(en), 'en-US 缺 subagentStopped 文案（双侧对齐）')
  assert(/subagentReopen:/.test(zh) && /subagentReopen:/.test(en), 'reopen 文案双侧缺失')
})

check('Composer subagent 通道（F20/F31）：真实 ModelSelectPopover / PopoverTriggerButton、无指标/统计行（T015③）、屏蔽 btw/托盘/插件', () => {
  const c = read(COMPOSER)
  const sub = c + '\n' + read(SUBAGENT_MODEL) + '\n' + read(METRICS_SLOT)
  const stats = read(SUBAGENT_STATS)
  assert(/useSubagentChannel/.test(c), 'Composer 未接 subagent 通道派生（useSubagentChannel）')
  assert(/channel\.hasModelSwitch/.test(sub), 'Composer 缺 subagent 模型开关分支')
  assert(/<ModelSelectPopover[\s\S]{0,400}channel\.hasModelSwitch/.test(sub), 'Composer subagent 通道未复用真实 ModelSelectPopover')
  assert(/<PopoverTriggerButton/.test(sub), 'Composer subagent 模型触发器未复用 PopoverTriggerButton')
  assert(/data-testid="subagent-model-trigger"/.test(sub), 'Composer 缺 subagent-model-trigger 锚点')
  // T015 裁决③：子代理 composer 不渲染任何指标/统计行（改造前现状）
  assert(!/SubagentChannelStats/.test(sub), 'Composer 仍挂 SubagentChannelStats（子代理 composer 不应有指标/统计行）')
  for (const anchor of ['subagent-composer-stats', 'subagent-composer-stats-aggregate', 'subagent-composer-stats-panel', 'subagent-composer-identity', 'subagent-composer-elapsed']) {
    assert(!stats.includes(anchor), `SubagentChannelStats 仍含 composer 统计行锚点：${anchor}`)
  }
  assert(!/aggregated|PopoverTrigger|PopoverContent|elapsed/.test(stripComments(stats)), 'SubagentChannelStats 仍保留 bar 形态（aggregated/Popover/elapsed）')
  assert(/drawer-subagent-readonly/.test(stats), 'SubagentChannelStats 缺只读行形态（F21 保留）')
  assert(/props\.subagent\s*\?\s*'absent'/.test(c), 'Composer metricsSlot 对 subagent 未恒 absent（空槽不得占位）')
  assert(!/tokens|¥/.test(stats), '子代理只读行不应新增 tokens/¥ 行（F30/G15）')
  // 屏蔽 btw / 托盘 / 插件入口：ComposerBtwButton / ComposerTray / HeaderActionsHost / ViewHost 位于 !subagent 分支
  assert(/v-if="showBtw && sessionId"/.test(c), 'ComposerBtwButton 条件变化（应保留主通道）')
  const leftBlock = c.slice(c.indexOf('data-composer-cluster="left"'), c.indexOf('<!-- 中簇'))
  assert(/<template v-if="!subagent">/.test(leftBlock), '左簇未以 !subagent 门屏蔽 btw/托盘/插件入口')
  const templateGuardIdx = leftBlock.indexOf('<template v-if="!subagent">')
  for (const hidden of ['ComposerBtwButton', 'ComposerTray', 'HeaderActionsHost', 'ViewHost']) {
    const idx = leftBlock.indexOf(hidden)
    assert(idx > templateGuardIdx, `${hidden} 未落在 !subagent 门内（subagent 应负向不渲染）`)
  }
  // 模型切换逻辑单源在 useSubagentChannel（复用既有 useSubagentModel 回执通道）
  const channel = read(SUBAGENT_CHANNEL)
  assert(/useSubagentModel\(\)/.test(channel) && /setSubagentModel/.test(channel), 'subagent 模型切换未复用既有 setSubagentModel 通道')
  assert(/useSubagentModelSourceBadge/.test(channel), 'subagent 模型标签/来源派生未复用既有单源')
})

check('TraceInspector 单 block 模式（G13/F26）：无条目列表/聚合态/返回按钮', () => {
  const src = read(TRACE_INSPECTOR)
  assert(!/trace-inspector-back/.test(src), 'TraceInspector 仍存在返回按钮（移除返回按钮语义）')
  assert(!/trace-inspector-blocks/.test(src), 'TraceInspector 仍渲染块列表（应只展示单个 block）')
  assert(!/v-for="b in blocks"/.test(src), 'TraceInspector 仍逐块渲染列表')
  assert(!/onBack\s*\(/.test(src), 'TraceInspector 仍保留 onBack 语义')
  assert(!/trace-inspector-block-\$\{/.test(src), 'TraceInspector 仍渲染块清单项')
  // 空态/非 block 详情保留，主窗口列表不动
  assert(/trace-inspector-footnote/.test(src), 'TraceInspector 缺脚注区')
  assert(/inspectorBlockFootnote/.test(src), 'TraceInspector 脚注未用 1 基 block 文案')
})

check('TraceInspector 默认第 2 block（不足 2 个第 1 个）+ 显示/脚注 1 基，内部 key 保持 0 基', () => {
  const src = read(TRACE_INSPECTOR)
  assert(/blocks\.length > DEFAULT_BLOCK_INDEX \? DEFAULT_BLOCK_INDEX : 0/.test(src), '选中 entry 未按「默认第 2 个、不足 2 个第 1 个」定默认 block')
  assert(/blockIndex \?\? 0\) \+ 1/.test(src), 'phead 定位未按 1 基显示')
  assert(/inspectorBlockFootnote', \{ index: \(blockIndex \?\? 0\) \+ 1, total: blockCount \}/.test(src), '脚注未按 1 基注入 index/total')
  assert(/traceBlockKey\(r\.key, next\)/.test(src), '步进未写回既有 block key 通道')
  const items = read(TRACE_DISPLAY_ITEMS)
  assert(/return `\$\{parentKey\}\$\{BLOCK_KEY_SEPARATOR\}\$\{index\}`/.test(items), 'trace 内部 block key 应保持 0 基 `#block-N` 不改')
  assert(!/#block-1/.test(src), 'TraceInspector 硬编码 1 基内部 key（应仅显示 1 基）')
})

check('TraceInspector phead 步进边界禁用 + 类型徽标 + 复制 JSON + toolCall 跳工具调用', () => {
  const src = read(TRACE_INSPECTOR)
  assert(/:disabled="!canStepBlock\(-1\)"/.test(src) && /:disabled="!canStepBlock\(1\)"/.test(src), 'phead ‹ › 步进未绑边界禁用')
  assert(/function canStepBlock\(delta: number\)/.test(src), '缺 canStepBlock 边界判据')
  assert(/trace-inspector-prev/.test(src) && /trace-inspector-next/.test(src), '缺 phead 步进按钮')
  assert(/trace-inspector-copy/.test(src), '缺复制 JSON 按钮')
  assert(/copy\(rawJson, 'entry'\)/.test(src), '复制按钮未复制当前 block 原始 JSON')
  assert(/INSPECTOR_BLOCK_BADGE_CLASS/.test(src), 'phead 未用 inspector 类型徽标色板')
  const style = read('packages/renderer/src/components/panel/trace/trace-kind-style.ts')
  assert(/thinking: 'bg-reasoning-soft text-reasoning'/.test(style), 'thinking 徽标应为 reasoning 软底')
  assert(/toolCall: 'bg-warn-soft text-warn'/.test(style), 'toolCall 徽标应为 warn 软底')
  assert(/text: 'bg-surface-2 text-neutral-mid'/.test(style), 'text 徽标应为中性')
  assert(/import \{ selectToolCall \} from '@taiji\/core\/domain\/drawer'/.test(src), 'toolCall 跳转未复用 selectToolCall 通道')
  assert(/selectToolCall\(b\.callId/.test(src), 'toolCall 跳转未传 callId')
  assert(/border-l-2 border-reasoning/.test(src), 'thinking 引用卡缺 2px reasoning 竖条')
  assert(/text-neutral-fg-2/.test(src) && /leading-\[1\.85\]/.test(src), 'thinking 引用卡缺 13px/1.85/fg-2 规格')
  assert(/trace-inspector-arguments-card/.test(src), 'toolCall arguments 卡缺失')
  assert(/trace-inspector-jump-tool-result/.test(src), '缺「查看该工具结果 →」按钮')
  const zh = read(ZH_PANEL)
  const en = read(EN_PANEL)
  assert(/inspectorBlockFootnote:\s*'来源：session trace JSONL · 只读 · 第 \{index\} \/ \{total\} 个 block'/.test(zh), 'zh 脚注 1 基文案不符')
  assert(/inspectorBlockFootnote:/.test(en), 'en 脚注文案缺失')
  assert(/jumpToolResult:\s*'查看该工具结果 →'/.test(zh), 'zh 跳转按钮文案不符')
})

check('既有 trace-inspector 测试断言已随实现迁移（聚合态/返回钮断言移除，1 基/默认第 2 block 断言在场）', () => {
  const test = read(TRACE_TEST)
  assert(!/trigger\('click'\).*trace-inspector-back/.test(test), '测试仍依赖已移除的返回按钮')
  assert(/block 2 \/ 3/.test(test), '测试缺默认第 2 block / 1 基定位断言')
  assert(/第 2 \/ 3 个 block/.test(test), '测试缺 1 基脚注断言')
  assert(/trace-inspector-blocks"\]'\)\.exists\(\)\)\.toBe\(false\)/.test(test), '测试未断言无块列表（负向）')
  assert(/a1#block-0/.test(test) && /a1#block-2/.test(test), '测试缺 0 基内部 key 断言')
  assert(/selectedToolCallId\.value\)\.toBe\('call_1'\)/.test(test), '测试缺 toolCall 跳转断言')
})

check('ToolCallDetailPanel 对齐（G14/F27）：初始选中=传入 toolCallId + phead 边界禁用 + 序号 + 身份条/结果块', () => {
  const src = read(TOOL_CALL)
  assert(/useToolCallSelection\(\)/.test(src), 'ToolCallDetailPanel 未消费既有选中通道')
  assert(/selectedToolCallId/.test(src), '未按打开方传入 toolCallId 读取选中')
  assert(!/siblings\.value\[1\]|index\s*=\s*computed\(\(\)\s*=>\s*1\)/.test(src), '初始选中被固定第 2 个覆盖（应 = 传入 toolCallId）')
  assert(/:disabled="!canStep\(-1\)"/.test(src) && /:disabled="!canStep\(1\)"/.test(src), 'phead 步进未绑边界禁用')
  assert(/\{\{ index \+ 1 \}\} \/ \{\{ siblings\.length \}\}/.test(src), 'phead 序号缺失（1 基 2 / 3）')
  assert(/data-testid="tool-call-detail-count"/.test(src) && /data-testid="tool-call-detail-copy"/.test(src), 'phead 序号/复制锚点缺失')
  assert(/size-\[16px\][^"]*text-neutral-dim/.test(src), '身份条图标应为 16px（size-[16px]）')
  assert(/text-\[length:var\(--text-base\)\] \[font-weight:var\(--fw-mid\)\]/.test(src), '工具名应为 14px 600')
  assert(/size-\[7px\].*rounded-full/.test(src), '状态点应为 7px')
  assert(/tool-call-detail-diffstat/.test(src) && /tool-call-detail-duration/.test(src), '身份条缺 diffstat / 耗时')
  assert(/font-mono text-\[length:var\(--text-xs\)\]/.test(src), '目标行应为 mono 12')
  assert(/overflow-hidden rounded-\[var\(--radius-sm\)\] border border-hairline bg-bg-input/.test(src), '结果块（文本/diff）缺 hairline 边框 + 圆角')
  assert(!/isDiffBody/.test(src), '结果块边框不应按 diff/文本分型（G14/F27 文本同带边框圆角）')
  assert(/<details[\s\S]*tool-call-detail-params/.test(src), '参数 details 折叠缺失')
  assert(/tool-call-detail-md-toggle/.test(src), '既有 Markdown 切换被删（F36 回归保护）')
})

check('ToolCallDetailPanel 测试覆盖初始 toolCallId / 边界禁用 / 序号', () => {
  const test = read(TOOL_CALL_TEST)
  assert(/初始选中 = 打开方传入 toolCallId/.test(test), '测试缺初始选中=传入 toolCallId 用例')
  assert(/2 \/ 3/.test(test), '测试缺 2 / 3 序号断言')
  assert(/tool-call-detail-next"\]'\)\.attributes\('disabled'\)\)\.toBeDefined\(\)/.test(test), '测试缺末位边界禁用断言')
})

if (failures.length > 0) {
  console.error('DRAWER_B6_FAIL')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('DRAWER_B6_OK')
