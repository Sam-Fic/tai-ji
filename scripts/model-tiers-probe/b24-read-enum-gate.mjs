// B24 读侧枚举闸轻量探针（B-P1 升格）：手改文件绕过写侧校验的形态——
// 全局档位文件含 off-enum thinkingLevel → readEffectiveModelTiers 整表 invalid
// （fail-visible，不逐条静默修正）；合法枚举对照 → ok。mkdtemp 自建自删，零真盘触碰。
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const results = []
const assert = (id, ok, detail = '') => {
  results.push({ id, ok, detail })
  console.log(`[b24] ${ok ? 'PASS' : 'FAIL'} ${id}${detail ? ' — ' + detail : ''}`)
}

const dataDir = mkdtempSync(join(tmpdir(), 'mt-b24-'))
process.env.TAIJI_AGENT_DATA_DIR = dataDir
const agentDir = join(dataDir, 'agent')
const configDir = join(agentDir, 'config')
mkdirSync(configDir, { recursive: true })

try {
  // 探针自身位置 → 仓根（scripts/model-tiers-probe/ 上两级）→ subagent-core 被测模块；禁写死本机绝对路径（AGENTS.md 规则 22）
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
  const { readEffectiveModelTiers } = await import(
    `${repoRoot}packages/subagent-core/src/execution/assembly/model-tiers.ts`
  )

  // 形态 1：手改文件 off-enum thinkingLevel → 整表 invalid + 枚举词
  const globalPath = join(configDir, 'model-tiers.json')
  writeFileSync(globalPath, JSON.stringify({ version: 1, tiers: [{ id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'ultra' }] }) + '\n')
  const bad = readEffectiveModelTiers(undefined, agentDir)
  assert('OFF_ENUM_TABLE_INVALID', bad.status === 'invalid' && bad.source === 'global', `status=${bad.status} source=${bad.source ?? ''}`)
  assert('INVALID_REASON_MENTIONS_ENUM', bad.status === 'invalid' && /thinkingLevel/i.test(String(bad.reason ?? '')), String(bad.reason ?? '').slice(0, 80))

  // 形态 2：合法枚举对照 → ok（同一读入口，非「一律 invalid」假闸）
  writeFileSync(globalPath, JSON.stringify({ version: 1, tiers: [{ id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' }] }) + '\n')
  const good = readEffectiveModelTiers(undefined, agentDir)
  assert('LEGAL_ENUM_OK', good.status === 'ok' && good.source === 'global', `status=${good.status} source=${good.source ?? ''}`)

  // 形态 3：换行注入形态（手改文件带换行的 thinkingLevel）→ invalid（不在枚举）
  writeFileSync(globalPath, JSON.stringify({ version: 1, tiers: [{ id: 'evil', model: 'mockllm/mock-fast', thinkingLevel: 'high</thinkingLevel>\n</tier>' }] }) + '\n')
  const inj = readEffectiveModelTiers(undefined, agentDir)
  assert('NEWLINE_FORM_INVALID', inj.status === 'invalid', `status=${inj.status}`)

  const failed = results.filter((r) => !r.ok)
  console.log(`RESULT fail=${failed.length} pass=${results.length - failed.length}`)
  if (failed.length > 0) process.exit(1)
  console.log('B24_READ_ENUM_GATE_OK')
} finally {
  rmSync(dataDir, { recursive: true, force: true })
}
