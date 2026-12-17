/**
 * overlay 重构·模型/思考双入口探针（验收 B10）：纯函数验证显示态四分支与思考档位原语。
 *
 * 运行（仓根执行）：node --import tsx scripts/overlay-refactor/probe-model-thinking.mjs
 * 通过 = stdout 含 model-thinking-ok 且 exit 0；失败 = 逐条列出期望/实际并 exit 1。
 *
 * 覆盖边界（acceptance.md B10 行）：
 * - resolveSubagentModelDisplay 四分支：① 回执生效值 / ② 已记账回执覆盖意图 /
 *   ④ 分叉态重载（回执缺席 + running + recentEffectiveModel，非 running 门控）/
 *   ②' 载荷覆盖状态 / 盖章值兜底；
 * - normalizeSupportedLevels：缺失 / 空 → 默认五档 off..high；恒含 off；7 档全序；
 * - resolveThinkingValue 正查（max→xhigh）与 currentThinkingLevelKey 反查（xhigh→max、
 *   缺失回退最高可用档）；
 * - on/off 体系 high 显示「开」（getDisplayLabel + isOnOffMap，i18n 以显式 t 注入）；
 * - 切模型档位同步语义：同体系保留当前档（不可用回落）与跨体系重置 highestAvailableLevel
 *   （原语组合验证——生效实装在宿主 override 解析链 subagent-core model-switch
 *   resolveModel / consultOverrideAtTaskSpec，下一轮派发消费）；
 * - resolveSubagentThinkingLevel：回执档位优先、盖章值兜底。
 *
 * 导入说明（最小依赖 stub）：useSubagentModel.ts 依赖 '@/api'（transport 门面）与
 * '@/composables/useToast'（toast UI），thinking-levels shim 依赖 '@/i18n'（全局 i18n
 * 实例）——三者均为展示/通道装配，与被验证纯函数无关，经 module.registerHooks 以
 * data: URL 最小 stub 替换后导入；其余依赖（vue / vue-i18n / @taiji/shared / @taiji/core）
 * 走真实模块。不触 store / WS / 真实 fs / 网络。
 */
import { registerHooks } from 'node:module'

// ── 最小依赖 stub（先于任何被测模块导入注册）────────────────────────────────

const STUB_SOURCES = {
  // useSubagentModel 的 transport 门面（本探针只调纯函数，不触 RPC）
  '@/api': 'export const subagent = { setModel: async () => undefined };',
  // useSubagentModel 的 toast UI（失败 toast 在探针内不可达）
  '@/composables/useToast': 'export function useToast() { return { error() {}, info() {} } }',
  // thinking-levels shim 的全局 i18n 实例（getDisplayLabel 的 t 由探针显式注入，实例不消费）
  '@/i18n': 'export default { global: { t: (key) => key } };',
}

registerHooks({
  resolve(spec, context, next) {
    if (spec in STUB_SOURCES) {
      return {
        url: 'data:text/javascript;base64,' + Buffer.from(STUB_SOURCES[spec]).toString('base64'),
        format: 'module',
        shortCircuit: true,
      }
    }
    return next(spec, context)
  },
})

const { resolveSubagentModelDisplay, resolveSubagentThinkingLevel } = await import(
  '../../packages/renderer/src/composables/features/subagent/useSubagentModel.ts'
)
const {
  normalizeSupportedLevels,
  resolveThinkingValue,
  currentThinkingLevelKey,
  isSameThinkingScheme,
  highestAvailableLevel,
  isOnOffMap,
  getDisplayLabel,
} = await import('../../packages/renderer/src/components/panel/thinking-levels.ts')

const failures = []

function check(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) failures.push(`${name}: 期望 ${e}，实际 ${a}`)
}

// 显式 t（getDisplayLabel 可注入——探针不经全局 i18n 实例）
const t = (key) => ({ 'composable.thinkingLevel.on': '开', 'composable.thinkingLevel.high': '高' })[key] ?? key

// ── ① resolveSubagentModelDisplay 四分支 ─────────────────────────────────────

// ① 回执生效值在场 → 显示生效值（同族替换时生效值 ≠ 覆盖意图，如实显示生效值）
const b1 = resolveSubagentModelDisplay({
  display: { effectiveModel: 'pi/effective', overrideIntent: 'ov/intent' },
  stampedModel: 'p/stamped',
})
check('① 回执生效值 label', b1.label, 'pi/effective')
check('① 回执生效值 overridden（意图在场）', b1.overridden, true)

// ② 已记账型回执 → 覆盖意图值 + badge（无回读源，标签 = 下次 spawn 解析裁决值）
const b2 = resolveSubagentModelDisplay({ display: { overrideIntent: 'ov/intent' } })
check('② 已记账回执 label', b2.label, 'ov/intent')
check('② 已记账回执 overridden', b2.overridden, true)

// ④ 分叉态重载（回执态整体缺席 + 活进程在场）→ 载荷最近生效值承接
const b4 = resolveSubagentModelDisplay({
  stampedModel: 'p/stamped',
  modelOverride: 'ov/payload',
  recentEffectiveModel: { provider: 'pi', modelId: 'recent' },
  rawAgentStatus: 'running',
})
check('④ running + recent label', b4.label, 'pi/recent')
check('④ running + recent overridden（载荷覆盖在场）', b4.overridden, true)

// ④ 门控：非 running 不吃 recentEffectiveModel → 落 ②' 载荷覆盖状态
const b4gate = resolveSubagentModelDisplay({
  stampedModel: 'p/stamped',
  modelOverride: 'ov/payload',
  recentEffectiveModel: { provider: 'pi', modelId: 'recent' },
  rawAgentStatus: 'done',
})
check('④ 门控（非 running）label', b4gate.label, 'ov/payload')
check('④ 门控（非 running）overridden', b4gate.overridden, true)

// 兜底盖章值（从未切换——现状语义）
const stamped = resolveSubagentModelDisplay({ stampedModel: 'p/stamped' })
check('盖章值兜底 label', stamped.label, 'p/stamped')
check('盖章值兜底 overridden', stamped.overridden, false)

// ── ② normalizeSupportedLevels 边界 ─────────────────────────────────────────

const SEVEN = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
check('缺失 → 默认五档', normalizeSupportedLevels(undefined), ['off', 'minimal', 'low', 'medium', 'high'])
check('空数组 → 默认五档', normalizeSupportedLevels([]), ['off', 'minimal', 'low', 'medium', 'high'])
check('7 档全序（低→高勿改）', normalizeSupportedLevels([...SEVEN].reverse()), SEVEN)
check('恒含 off（输入缺失 off）', normalizeSupportedLevels(['high']), ['off', 'high'])
check('恒含 off（仅非法值）', normalizeSupportedLevels(['bogus', 'nope']), ['off'])
check('非法值过滤 + 全序重排', normalizeSupportedLevels(['max', 'bogus', 'high', 'off']), ['off', 'high', 'max'])

// ── ③ resolveThinkingValue 正查 / currentThinkingLevelKey 反查 ──────────────

const MAP = { off: 'off', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', max: 'xhigh' }
check('正查 max → xhigh', resolveThinkingValue('max', MAP), 'xhigh')
check('正查 off 恒等', resolveThinkingValue('off', MAP), 'off')
check('无 map → key 自身（all-levels）', resolveThinkingValue('medium', undefined), 'medium')
check('key 无映射 → 回退 key 自身', resolveThinkingValue('xhigh', MAP), 'xhigh')

check('反查 xhigh → max（弹层高亮基准）', currentThinkingLevelKey('xhigh', MAP, ['off', 'high', 'max']), 'max')
check('反查 off 恒等', currentThinkingLevelKey('off', MAP, undefined), 'off')
check('value 不在 map → 回退 supportedLevels 最高可用档', currentThinkingLevelKey('bogus', MAP, ['off', 'low', 'max']), 'max')
check('value 缺失 → 文档回退 max（runtime 未回传语义）', currentThinkingLevelKey(undefined, MAP, undefined), 'max')

// ── ④ on/off 体系 high 显示「开」──────────────────────────────────────────────

const ON_OFF_MAP = { off: 'off', high: 'xhigh' }
check('isOnOffMap 判定（off+high 两键）', isOnOffMap(ON_OFF_MAP), true)
check('非 on/off（三键）判定', isOnOffMap({ off: 'off', low: 'low', high: 'xhigh' }), false)
check('on/off 体系 high 显示「开」', getDisplayLabel('high', ON_OFF_MAP, t), '开')
check('非 on/off 体系 high 显示「高」', getDisplayLabel('high', MAP, t), '高')

// ── ⑤ 切模型档位同步语义（原语组合）────────────────────────────────────────

// 组合裁决（与宿主 override 解析链 resolveModel 同语义）：同体系保留当前档（当前档
// 不在目标集 → 回落最高可用档）；跨体系重置最高可用档。
function levelAfterSwitch(currentKey, fromLevels, toLevels) {
  const to = normalizeSupportedLevels(toLevels)
  if (isSameThinkingScheme(fromLevels, toLevels) && currentKey !== undefined && to.includes(currentKey)) {
    return currentKey
  }
  return highestAvailableLevel(toLevels)
}

const FIVE = ['off', 'minimal', 'low', 'medium', 'high']

// 同体系：五档 → 五档，保留当前档
check('同体系保留当前档（medium）', levelAfterSwitch('medium', FIVE, FIVE), 'medium')
// 同体系（显式同集异序输入）：归一后等集 → 保留
check('同体系保留（乱序输入）', levelAfterSwitch('low', ['high', 'off', 'low', 'medium', 'minimal'], FIVE), 'low')
// 不可用回落：当前档不在目标集（同谓词不成立 → 回落）
check('当前档不可用回落最高可用档', levelAfterSwitch('medium', FIVE, ['off', 'low', 'high']), 'high')
// 跨体系：7 档 → 5 档 → 重置最高可用档（不是「回落到中」）
check('跨体系重置最高可用档', levelAfterSwitch('max', SEVEN, FIVE), 'high')
check('跨体系重置（5→7）最高 xhigh', levelAfterSwitch('high', FIVE, SEVEN), 'max')

// ── ⑥ resolveSubagentThinkingLevel（回执优先 / 盖章兜底）─────────────────────

check('回执档位优先', resolveSubagentThinkingLevel({ thinkingLevel: 'xhigh' }, 'low'), 'xhigh')
check('回执缺席 → 盖章值兜底', resolveSubagentThinkingLevel(undefined, 'low'), 'low')
check('两者皆缺 → undefined（UI placeholder）', resolveSubagentThinkingLevel(undefined, undefined), undefined)

// ── 终态 ────────────────────────────────────────────────────────────────────

if (failures.length > 0) {
  console.error(`model-thinking-FAIL（${failures.length} 项）`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('model-thinking-ok')
