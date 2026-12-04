#!/usr/bin/env npx tsx
/**
 * B7 验收探针：分位数数学（nearest-rank 精确断言 + n=0 → null）。
 */
const { percentileNearestRank, describeDistribution, describeToolDuration } = await import('../../packages/core/src/domain/usage/usage-analysis-math.ts')
let failures = 0
const check = (n, c, d) => { if (!c) { console.log(`FAIL ${n} ${d ?? ''}`); failures++ } else console.log(`ok   ${n}`) }

check('P50 of 1..10 = 5', percentileNearestRank([1,2,3,4,5,6,7,8,9,10], 50) === 5)
check('P95 of 1..10 = 10', percentileNearestRank([1,2,3,4,5,6,7,8,9,10], 95) === 10)
check('P50 of [100,200,300] = 200（nearest-rank 不插值）', percentileNearestRank([100,200,300], 50) === 200)
check('P50 of [1,2] = 1（下中位，非均值 1.5）', percentileNearestRank([1,2], 50) === 1)
check('空集 → null（不产假 0）', percentileNearestRank([], 50) === null)

const dist = describeDistribution([100, 200, 300])
check('distribution p50=200 min=100 max=300 avg=200', dist.p50 === 200 && dist.min === 100 && dist.max === 300 && dist.avg === 200)
check('空分布全 null', Object.values(describeDistribution([])).every((v) => v === null))
const tool = describeToolDuration([10, 20, 30])
check('工具分布含 p50/p95/max（无 min/avg）', tool.p50 === 20 && tool.p95 === 30 && tool.max === 30 && !('min' in tool))

console.log(failures === 0 ? 'quantile-ok' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
