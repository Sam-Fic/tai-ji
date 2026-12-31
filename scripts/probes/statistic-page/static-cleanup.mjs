#!/usr/bin/env node
/**
 * 统计页重构 · 静态清理核对探针（轻量，零依赖 node 直跑）。
 *
 * 判据（任一失败 exit 1）：
 *   1. 旧实现已删：八个旧 usage 组件 + 旧分析区块测试 + 旧域聚合及其测试 + 旧 usage.getStats 扫描链服务；
 *   2. 新实现在场：新页组件族 + 状态 composable + core stats-compare 纯函数域 + 本目录探针；
 *   3. 代码中不再引用旧导出（getUsageStats / UsageStatsResult / UsageStatsService / UsageRow）；
 *   4. modal-surface-registry 无 usage-heat-tooltip 登记；
 *   5. i18n：zh-CN / en-US 双侧都含新页 key，且旧死 key 已删。
 *
 * 末行打印 `static-cleanup-ok`。运行：node scripts/probes/statistic-page/static-cleanup.mjs
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = join(dirname(fileURLToPath(import.meta.url)))
const ROOT = join(HERE, '..', '..', '..')

let failures = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`ok   ${name}`)
  else {
    console.log(`FAIL ${name}${detail ? ` ${detail}` : ''}`)
    failures++
  }
}

// ── 1. 旧实现已删 ───────────────────────────────────────────────────────────
const USAGE_DIR = 'packages/renderer/src/components/settings/usage'
const REMOVED = [
  ...['UsageDailyChart', 'UsageHeatCalendar', 'UsageModelRank', 'UsageProjectRank', 'UsageCacheMix', 'UsageDetailTable', 'UsageLedger', 'UsageAnalysisSection'].map(
    (n) => `${USAGE_DIR}/${n}.vue`,
  ),
  `${USAGE_DIR}/__tests__/usage-analysis-section.test.ts`,
  'packages/core/src/domain/usage/usage-aggregate.ts',
  'packages/core/src/domain/usage/__tests__/usage.test.ts',
  'packages/runtime/src/services/usage/usage-stats-service.ts',
  'packages/runtime/src/services/usage/usage-stats-service.test.ts',
  'packages/runtime/src/__tests__/services/usage/usage-stats-fault-tolerance.test.ts',
]
for (const f of REMOVED) check(`已删除 ${f}`, !existsSync(join(ROOT, f)))

// ── 2. 新实现在场 ───────────────────────────────────────────────────────────
const PRESENT = [
  ...['UsagePage', 'StatsOverview', 'StatsCalendar', 'StatsCompareCard', 'StatsBehaviorCard', 'StatsModelFilter', 'StatsChart', 'StatsDetailTable', 'StatsUtilityFooter', 'StatsSegment'].map(
    (n) => `${USAGE_DIR}/${n}.vue`,
  ),
  `${USAGE_DIR}/use-stats-page-state.ts`,
  'packages/core/src/domain/usage/stats-compare.ts',
  'packages/core/src/domain/usage/stats-behavior.ts',
  'packages/core/src/domain/usage/__tests__/stats-compare.test.ts',
  'packages/renderer/src/__tests__/components/settings/UsagePage-stats.test.ts',
  'scripts/probes/statistic-page/static-cleanup.mjs',
  'scripts/probes/statistic-page/stats-compare-math.mjs',
]
for (const f of PRESENT) check(`在场 ${f}`, existsSync(join(ROOT, f)))

// ── 3. 代码不再引用旧导出 ────────────────────────────────────────────────────
const SCAN_ROOTS = ['packages', 'apps', 'extensions', 'scripts']
const SCAN_EXT = /\.(ts|vue|mjs|js)$/
const STALE = [
  { rx: /\bgetUsageStats\(/, why: '旧 usage.getStats transport 方法' },
  { rx: /\bUsageStatsResult\b/, why: '旧结果类型' },
  { rx: /\bUsageStatsService\b/, why: '旧扫描服务' },
  { rx: /\bUsageRow\b/, why: '旧行类型' },
  { rx: /['"]usage\.getStats['"]/, why: '旧消息类型字面量' },
]
const hits = []
function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '.turbo') continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      walk(full)
      continue
    }
    if (!SCAN_EXT.test(name) || full === join(ROOT, 'scripts/probes/statistic-page/static-cleanup.mjs')) continue
    const text = readFileSync(full, 'utf8')
    for (const s of STALE) {
      if (s.rx.test(text)) hits.push(`${relative(ROOT, full)}: ${s.why}`)
    }
  }
}
for (const r of SCAN_ROOTS) if (existsSync(join(ROOT, r))) walk(join(ROOT, r))
check('代码无旧 usage.getStats 扫描链残留引用', hits.length === 0, hits.slice(0, 5).join(' | '))

// ── 4. 浮层登记 ─────────────────────────────────────────────────────────────
const manifest = readFileSync(join(ROOT, 'packages/renderer/src/composables/features/app/modal-surface-registry/manifest.ts'), 'utf8')
check('modal-surface-registry 无 usage-heat-tooltip', !manifest.includes('usage-heat-tooltip'))

// ── 5. i18n ─────────────────────────────────────────────────────────────────
const zh = readFileSync(join(ROOT, 'packages/ui/src/locale/zh-CN/settings.ts'), 'utf8')
const en = readFileSync(join(ROOT, 'packages/ui/src/locale/en-US/settings.ts'), 'utf8')
const NEW_KEYS = ['behaviorTitle', 'behaviorThinkRate', 'behaviorToolRate', 'behaviorTextRate', 'behaviorCharsPerToken', 'overviewTitle', 'overviewRange', 'calendarTitle', 'compareTitle', 'dimModel', 'dimProvider', 'dimDate', 'chartBar', 'chartLine', 'legendTitle', 'selectedModelsCount', 'selectAllModels', 'clearModels', 'selectedDatesCount', 'selectAllDates', 'clearDates', 'chartAllHiddenTitle', 'colObject', 'colAvgDuration', 'toolsTitle', 'noTools', 'compositionTitle', 'dailyAvgCalls', 'dataAsOf', 'ingestFailedFiles', 'ingestSkippedLines', 'clearLedgerConfirm', 'csvExported', 'exportCsv', 'resetDesc', 'emptyTitle', 'quotaRefreshLabel', 'quotaRefreshInvalid', 'quotaRefreshSaved']
const DEAD_KEYS = ['analysisTitle', 'analysisKpiCalls', 'sectionDaily', 'sectionHeat', 'sectionModel', 'sectionProject', 'sectionCache', 'sectionDetail', 'heatTokens', 'isolateClear', 'legendReset', 'metricCost', 'rangeAll', 'emptyScanned', 'footnoteFailedFiles', 'colShare', 'peakDay']
const keyRe = (k) => new RegExp(`^\\s*${k}:`, 'm')
const zhBlock = zh.slice(zh.indexOf('  usage: {'), zh.indexOf('  remoteConnection: {'))
const enBlock = en.slice(en.indexOf('  usage: {'), en.indexOf('  remoteConnection: {'))
for (const k of NEW_KEYS) {
  check(`i18n zh-CN 含 settings.usage.${k}`, keyRe(k).test(zhBlock))
  check(`i18n en-US 含 settings.usage.${k}`, keyRe(k).test(enBlock))
}
for (const k of DEAD_KEYS) {
  check(`i18n zh-CN 已删 settings.usage.${k}`, !keyRe(k).test(zhBlock))
  check(`i18n en-US 已删 settings.usage.${k}`, !keyRe(k).test(enBlock))
}

console.log(failures === 0 ? 'static-cleanup-ok' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
