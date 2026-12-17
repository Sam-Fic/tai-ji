#!/usr/bin/env node
/**
 * task-panels-composer 枝验收探针（B8）：Composer 密度机制 / 三处挂载单源 / 真实模型弹层 / 既有入口保留。
 *
 * 纯静态源码扫描（不加载 TS/Vue 模块），自包含可重复运行：
 * - composer-density.ts：三步聚合序（指标→左簇→模型）、锚点保护、模型两态、absent 判据保留，
 *   未改写为原型 data-fit 静态档位（无固定断点/tier 阈值）；
 * - use-composer-bar-density.ts：ResizeObserver 实测收敛回路 + 锚点保护 + btw 序 0 登记；
 * - 三处 composer 挂载点（Panel / SubagentTab / BtwPanel）复用同一 Composer.vue 单源，
 *   无第二套 composer 组件实现；
 * - 三处模型触发器统一走真实 ModelSelectPopover / ModelPickerPanel / PopoverTriggerButton
 *   （规格：触发器 28px/rounded-xs/px-2/12px/600/chevron 9px；弹层 min-w 190/rounded-lg/p-1/
 *   side top align end offset 10/搜索行/max-h 280/分组标题/行 28/Check 13/两空态），无自造模型弹层；
 * - 既有 + 菜单 / btw / 托盘 / 插件 toolbar / 命令浮层入口保留；子代理屏蔽 btw/托盘/插件；
 *   旁路 composer 传 show-btw=false。
 *
 * 运行：node scripts/drawer-restyle/probe-composer-static.mjs
 */
import { readFileSync, readdirSync } from 'node:fs'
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

const DENSITY = 'packages/renderer/src/components/panel/composer-density.ts'
const DENSITY_HOOK = 'packages/renderer/src/components/panel/tray/use-composer-bar-density.ts'
const COMPOSER = 'packages/renderer/src/components/panel/Composer.vue'
const PANEL = 'packages/renderer/src/components/panel/Panel.vue'
const SUBAGENT = 'packages/renderer/src/components/panel/SubagentTab.vue'
const SUBAGENT_MODEL = 'packages/renderer/src/components/panel/SubagentChannelModel.vue'
const BTW = 'packages/renderer/src/components/panel/BtwPanel.vue'
const MODEL_SELECT = 'packages/renderer/src/components/panel/ModelSelectPopover.vue'
const MODEL_PICKER = 'packages/renderer/src/components/panel/ModelPickerPanel.vue'
const THINKING_AGG = 'packages/renderer/src/components/panel/ModelThinkingAggregate.vue'
const TRIGGER = 'packages/ui/src/primitives/popover/PopoverTriggerButton.vue'
const TRIGGER_STYLES = 'packages/ui/src/primitives/popover/styles.ts'
const ADD_MENU = 'packages/renderer/src/components/panel/AddMenuPopover.vue'
const METRICS_SLOT = 'packages/renderer/src/components/panel/ComposerMetricsSlot.vue'
const SUBAGENT_STATS = 'packages/renderer/src/components/panel/SubagentChannelStats.vue'

check('composer-density.ts：三步聚合序 / 锚点保护 / 模型两态 / absent 判据保留，未改写为静态 data-fit 档位', () => {
  const src = read(DENSITY)
  assert(/METRICS_AGGREGATE:\s*1/.test(src), '缺序 1 指标聚合')
  assert(/LEFT_CLUSTER_AGGREGATE:\s*2/.test(src), '缺序 2 左簇聚合')
  assert(/MODEL_THINKING_AGGREGATE:\s*3/.test(src), '缺序 3 模型+思考聚合')
  assert(/resolveComposerDensity\(/.test(src), '缺状态机入口 resolveComposerDensity')
  assert(/allowsWrap:\s*false/.test(src), '缺永不换行硬约束（allowsWrap: false）')
  assert(/readonly modelThinking: 'expanded' \| 'aggregated'/.test(src), '模型态应仅完整/聚合两态')
  assert(!/truncate|88px|56px/.test(src.replace(/\/\*[\s\S]*?\*\//g, '')), '密度状态机不应含模型名截断中间态')
  assert(/anchorProtected/.test(src) && /anchorOverflow/.test(src), '缺锚点保护判据')
  assert(/anchorProtected\s*\?\s*'absent'/.test(src), '锚点保护未将左簇/指标置 absent')
  assert(/!hasTrayItems && !hasPluginToolbarContributions && !hasHeaderActionEntries/.test(src), 'leftCluster absent 判据缺失')
  assert(/COMPOSER_FIT_LEVEL_NONE\s*=\s*0/.test(src), '缺 fit 0 展开态')
  // 未改写为原型静态断点档位：状态机不读宽度 / 无固定阈值表
  assert(!/BREAKPOINT|breakpoint|>= ?640|>= ?520|window\.innerWidth|clientWidth/.test(src), '状态机不应引入固定断点或读容器宽度')
})

check('use-composer-bar-density.ts：ResizeObserver 实测回路 + 锚点保护 + btw 序 0 登记', () => {
  const src = read(DENSITY_HOOK)
  assert(/new ResizeObserver/.test(src), '缺 ResizeObserver 实测回路')
  assert(/resolveComposerDensity\(/.test(src), '接线层未消费状态机（不得复制形态判据）')
  assert(/CLUSTER_LEFT_SELECTOR/.test(src) && /CLUSTER_RIGHT_SELECTOR/.test(src), '缺两簇测量选择器')
  assert(/anchorProtected/.test(src), '缺锚点保护态')
  assert(/COMPOSER_BTW_BUTTON_DEGRADATION_ORDER\s*=\s*0/.test(src), 'btw 按钮退化序应为 0')
  assert(/FIT_TOLERANCE_PX/.test(src), '缺实测容差收敛判据')
  assert(/useComposerBarDensity\(/.test(src), '缺接线入口 useComposerBarDensity')
  const composer = read(COMPOSER)
  assert(/useComposerBarDensity\(sessionIdRef\)/.test(composer), 'Composer 未接 useComposerBarDensity 实测回路')
  assert(/data-fit="density\.fitLevel"/.test(composer), 'Composer 未消费 density.fitLevel')
  assert(/flex flex-nowrap/.test(composer), '底栏应 flex-nowrap 永不换行')
  assert(/data-composer-cluster="left"/.test(composer) && /data-composer-cluster="right"/.test(composer), '缺左右簇测量锚点')
})

check('三处 composer 挂载点复用同一 Composer.vue 单源（无第二套 composer 组件）', () => {
  const panel = read(PANEL)
  const subagent = read(SUBAGENT)
  const btw = read(BTW)
  assert(/<Composer[^>]*:session-id="sessionId"/.test(panel), 'Panel 未挂载 Composer 单源')
  assert(/<Composer[^>]*:session-id="activeTab"[^>]*subagent/.test(subagent), 'SubagentTab 未挂载同一 Composer（subagent 通道）')
  assert(/<Composer[\s\S]{0,200}:session-id="selectedSessionId"[\s\S]{0,200}variant="panel"/.test(btw), 'BtwPanel 未挂载同一 Composer')
  for (const [name, src] of [['Panel', panel], ['SubagentTab', subagent], ['BtwPanel', btw]]) {
    assert(/import Composer from ['"][^'"]*Composer\.vue['"]/.test(src), `${name} 未从同一 Composer.vue 导入`)
  }
  const allVue = readdirSync(join(root, 'packages/renderer/src/components/panel')).filter((n) => n.endsWith('.vue'))
  const composerImpls = allVue.filter((n) => /Composer(?!.*(Slot|BtwButton|Tray|Metrics|Command))/.test(n))
  assert(composerImpls.length === 1 && composerImpls[0] === 'Composer.vue', `发现第二套 composer 组件实现：${composerImpls.join(', ')}`)
  assert(!/<Composer\s*:session-id="[^"]*"\s*\/>\s*<!--\s*second/i.test(panel), 'Panel 存在第二套 composer 挂载')
})

check('三处模型触发器统一真实组件：ModelSelectPopover / ModelPickerPanel / PopoverTriggerButton（无自造弹层）', () => {
  const composer = read(COMPOSER)
  const subagentModel = read(SUBAGENT_MODEL)
  const btw = read(BTW)
  const modelSelect = read(MODEL_SELECT)
  const picker = read(MODEL_PICKER)
  const thinkingAgg = read(THINKING_AGG)
  const trigger = read(TRIGGER)
  const styles = read(TRIGGER_STYLES)

  // 主窗口 / 旁路：Composer 主通道真实 ModelSelectPopover；子代理：SubagentChannelModel 经同一 ModelSelectPopover
  assert(/<ModelSelectPopover[^>]*:selected="currentModelId"/.test(composer), 'Composer 主通道未使用真实 ModelSelectPopover')
  assert(/<ModelSelectPopover[\s\S]{0,400}channel\.hasModelSwitch/.test(subagentModel), '子代理通道未复用真实 ModelSelectPopover')
  assert(/<PopoverTriggerButton/.test(subagentModel), '子代理触发器未复用 PopoverTriggerButton')
  assert(/<ModelThinkingAggregate/.test(composer), '模型聚合态未走真实 ModelThinkingAggregate（含 ModelPickerPanel）')
  assert(/<ModelPickerPanel/.test(thinkingAgg), '聚合弹层未复用 ModelPickerPanel')
  assert(/<ModelPickerPanel/.test(modelSelect), 'ModelSelectPopover 未复用 ModelPickerPanel')
  assert(/from ['"][^'"]*Composer\.vue['"]/.test(btw) && /:show-btw="false"/.test(btw), '旁路 composer 未走单源 Composer（模型触发经同一 ModelSelectPopover）')
  assert(!/model-popover|ModelPickerPanel|<ModelSelectPopover/.test(stripComments(btw)), 'BtwPanel 自造模型弹层（应复用 Composer 单源）')
  assert(!/ModelPickerPanel|<ModelPickerPanel/.test(stripComments(subagentModel)), 'SubagentChannelModel 自造模型列表（应复用 ModelSelectPopover）')

  // 触发器规格：28px / rounded-xs / px-2 / 12px / 600 / chevron 9px
  assert(/h-\[28px\] rounded-\[var\(--radius-xs\)\] px-2 text-\[length:var\(--text-xs\)\] text-neutral-fg font-semibold/.test(styles), '模型触发器规格漂移（h-[28px]/rounded-xs/px-2/12px/600）')
  assert(/size-\[9px\]/.test(trigger), '触发器 chevron 应为 9px')
  assert(/PopoverTriggerButton/.test(modelSelect), 'ModelSelectPopover 未走 PopoverTriggerButton')

  // 弹层规格：min-w 190 / rounded-lg / p-1 / side top align end offset 10 / 搜索行 / max-h 280 / 分组标题 / 行 28 / Check 13 / 两空态
  assert(/min-w-\[190px\] rounded-lg p-1/.test(modelSelect), '模型弹层容器规格漂移（min-w 190 / rounded-lg / p-1）')
  assert(/side="top"[\s\S]{0,80}align="end"[\s\S]{0,80}:side-offset="10"/.test(modelSelect), '模型弹层定位规格漂移（side top / align end / offset 10）')
  assert(/border-b border-hairline p-1/.test(picker) && /class="h-7[^"]*"/.test(picker), '模型弹层搜索行规格缺失（border-b hairline p-1 + input h-7）')
  assert(/max-h-\[280px\]/.test(picker), '模型列表应 max-h 280')
  assert(/font-mono text-\[length:var\(--text-3xs\)\] uppercase tracking-\[0\.08em\] text-neutral-dim/.test(picker), '分组标题规格漂移（mono 3xs uppercase tracking .08em neutral-dim）')
  assert(/min-h-\[28px\][^"]*px-2 py-\[5px\][^"]*text-\[length:var\(--text-xs\)\]/.test(picker), '模型行规格漂移（min-h 28 / px-2 py-[5px] / 12px）')
  assert(/size-\[13px\]/.test(picker), '选中行尾 Check 应为 13px')
  assert(/hasAnyCandidate \? t\('panel\.modelSelect\.noMatch'\) : t\('panel\.modelSelect\.noModel'\)/.test(picker), '模型弹层两种空态文案缺失')
  assert(/LoaderCircle/.test(modelSelect) && /size-\[13px\]/.test(modelSelect), 'switching 回执中 LoaderCircle 13px 缺失')
  assert(/useSwitchingGatedPopoverOpen/.test(modelSelect), 'switching 回执门控缺失')
  // 点当前项仅关闭（不触发切换/不进入 switching）+ 键盘导航（spec §4.5 / G16）
  assert(/current\.modelId === id && current\.providerId === provider/.test(modelSelect), '模型弹层缺「点当前项仅关闭」同值守卫')
  assert(/event\.key === 'ArrowDown'/.test(picker) && /event\.key === 'ArrowUp'/.test(picker), '模型弹层缺 ArrowUp/Down 键盘导航')
  assert(/event\.key === 'Home'/.test(picker) && /event\.key === 'End'/.test(picker), '模型弹层缺 Home/End 键盘导航')
  assert(/event\.key === 'Enter'/.test(picker), '模型弹层缺 Enter 选当前/首项')
  assert(/data-active/.test(picker), '模型弹层缺键盘高亮行标记')
})

check('既有工具入口保留：+ 菜单 / btw / 托盘 / 插件 toolbar / 命令浮层；子代理屏蔽 btw·托盘·插件；无新增统计行', () => {
  const composer = read(COMPOSER)
  const addMenu = read(ADD_MENU)
  const metrics = read(METRICS_SLOT)
  const subStats = read(SUBAGENT_STATS)
  assert(/<AddMenuPopover/.test(composer), '+ 菜单入口丢失')
  assert(/<ComposerBtwButton[^>]*v-if="showBtw && sessionId"/.test(composer), 'btw 入口丢失')
  assert(/<ComposerTray/.test(composer), '任务托盘入口丢失')
  assert(/<HeaderActionsHost/.test(composer), '插件 headerAction 入口丢失')
  assert(/<ViewHost[\s\S]{0,200}view-id="composer\.toolbar"/.test(composer), '插件 composer.toolbar 入口丢失')
  assert(/<CommandPopover/.test(composer), '命令浮层入口丢失')
  assert(/<GenStatsTriggers/.test(metrics) && /<ContextCapacityPopover/.test(metrics), '既有指标组（TTFT/速度/缓存/容量环）丢失')
  assert(/<ComposerMetricsAggregate/.test(metrics), '指标聚合入口丢失')
  assert(!/tokens|¥|费用/.test(stripComments(metrics)) && !/tokens|¥|费用/.test(stripComments(subStats)), '不应新增 tokens/耗时/¥ 统计行（F30 裁定）')
  // 子代理 composer 无指标/统计行（T015 裁决③）；SubagentChannelStats 仅保留 readonly 形态（F21）
  assert(!/SubagentChannelStats/.test(metrics), 'ComposerMetricsSlot 仍挂 SubagentChannelStats（子代理不应有统计行）')
  assert(!/subagent-composer-stats|subagent-composer-identity|subagent-composer-elapsed/.test(subStats), 'SubagentChannelStats 仍含 composer 统计行锚点')
  assert(!/aggregated|PopoverTrigger|PopoverContent/.test(stripComments(subStats)), 'SubagentChannelStats 仍保留 bar 聚合形态')
  assert(/drawer-subagent-readonly/.test(subStats), 'SubagentChannelStats 缺只读行形态（F21 保留）')
  assert(/props\.subagent\s*\?\s*'absent'/.test(composer), 'Composer metricsSlot 对 subagent 未恒 absent（不占位）')
  // 子代理屏蔽 btw / 托盘 / 插件（左簇模板闸）
  const leftBlock = composer.slice(composer.indexOf('data-composer-cluster="left"'), composer.indexOf('<!-- 中簇'))
  const guardIdx = leftBlock.indexOf('<template v-if="!subagent">')
  assert(guardIdx > 0, '左簇缺 !subagent 门（子代理应屏蔽 btw/托盘/插件）')
  for (const hidden of ['ComposerBtwButton', 'ComposerTray', 'HeaderActionsHost', 'ViewHost']) {
    assert(leftBlock.indexOf(hidden) > guardIdx, `${hidden} 未落在 !subagent 门内`)
  }
  // + 菜单既有三路入口保留
  for (const key of ['attach', 'image', 'slash']) {
    assert(new RegExp(`type: '${key}'`).test(addMenu), `+ 菜单缺既有入口 ${key}`)
  }
  assert(/panel\.composer\.attach/.test(addMenu) && /panel\.composer\.image/.test(addMenu) && /panel\.composer\.command/.test(addMenu), '+ 菜单文案键缺失')
})

if (failures.length > 0) {
  console.error('DRAWER_B8_FAIL')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('DRAWER_B8_OK')
