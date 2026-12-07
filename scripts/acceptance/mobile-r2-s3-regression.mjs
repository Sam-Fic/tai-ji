#!/usr/bin/env node
/**
 * s3 阶段回归门（T6）：跑完 s2 六剧本，判定 = 每个剧本「失败断言数为 0」。
 *
 * 为什么不用 `--strict`：strict 把 `notProvable`（未覆盖项）也当失败，把 verdict 降为
 * degraded 并 exit 2。而未覆盖项是 faux LLM 的结构性限制（无真实逐字流式时序、无真实
 * turn 边界），它们是**人工验收点**，不是回归失败——用 strict 会让回归门永远红，反而
 * 逼人把判据写成 degraded（把降级当绿灯，那是真问题）。
 *
 * 判定：所有剧本 assertions.failed === 0 且 verdict ∈ {pass, degraded} → PASS。
 * 任一剧本 failed > 0 或 blockers 非空 → FAIL（并打印该剧本的失败断言）。
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCENARIOS = [
  'mobile-ia-shell',
  'mobile-run-in-chat',
  'mobile-pending-ia',
  'mobile-session-row',
  'mobile-route-sheets',
  'mobile-composer-family',
]

const artifactsRoot = mkdtempSync(join(tmpdir(), 's3-regression-'))
let failures = 0

for (const name of SCENARIOS) {
  const dir = join(artifactsRoot, name)
  const res = spawnSync(
    'node',
    ['.agents/skills/verify-taiji/scripts/run.mjs', `.agents/skills/verify-taiji/scenarios/${name}.mjs`,
      '--artifacts-dir', dir, '--json'],
    { encoding: 'utf8' },
  )
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`
  const verdictLine = out.split('\n').filter((l) => l.trim().startsWith('{')).pop() ?? ''
  let parsed = null
  try {
    parsed = JSON.parse(verdictLine)
  } catch {
    parsed = null
  }
  if (parsed === null) {
    failures += 1
    console.log(`[FAIL] ${name}：剧本未产出可解析 verdict（exit ${res.status}）`)
    continue
  }
  const failed = parsed.assertions?.failed ?? -1
  const blockers = parsed.blockers ?? []
  const ok = failed === 0 && blockers.length === 0
  const extra = parsed.notProvable?.length ? ` · 未覆盖 ${parsed.notProvable.length} 项（人工验收点）` : ''
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}：${parsed.assertions?.total ?? '?'} 断言 / 失败 ${failed} / ${parsed.verdict}${extra}`)
  if (!ok) failures += 1
}

rmSync(artifactsRoot, { recursive: true, force: true })

if (failures > 0) {
  console.log(`[FAIL] s3 regression — ${failures} 个剧本存在失败断言`)
  process.exit(1)
}
console.log('[PASS] s3-regression — 六剧本零失败断言（未覆盖项为人工验收点，不计失败）')
