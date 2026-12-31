/**
 * usage 域入口 —— @taiji/core 的用量聚合域。
 *
 * - usage-analysis-math：账本记录 → `UsageAnalysisResult`（含 statsRows）的纯聚合数学；
 * - stats-compare：statsRows → 统计页对比卡 / 大盘 / 日历 / CSV 的纯函数域。
 *
 * 两者均零 IO、零 Vue 依赖，可独立单测（给定输入输出确定）。
 */
export * from './usage-analysis-math'
export * from './stats-compare'
export * from './stats-behavior'
export * from './stats-model-timeline'
