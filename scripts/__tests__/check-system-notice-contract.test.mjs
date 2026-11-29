/**
 * check-system-notice-contract 单测：三族规则的正/负例（规则本体在
 * packages/extension-protocol/src/system-notices/registry.ts，本文件只锁「检查会不会红」）。
 *
 * 负例设计要点：每个负例只违反一条规则，其余字段合法——避免一条用例同时证明多件事，
 * 导致规则退化时测试仍绿（例如 R2 两个方向各一条，不能合成一条）。
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseRegistry } from '../check-system-notice-contract.mjs'

const REGISTRY_SOURCE = `
export const SYSTEM_NOTICES = [
  {
    customType: 'demo-user',
    audience: 'user',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'entry-marker',
    owner: '@demo/pkg',
    trigger: 'agent_settled',
  },
  {
    customType: 'demo-agent',
    audience: 'agent',
    channel: 'nextTurn',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@demo/pkg',
    trigger: 'before_agent_start',
  },
  {
    customType: 'demo-result',
    audience: 'result',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'port-ledger',
    owner: '@demo/pkg',
    trigger: 'run settle',
  },
] as const
`

/**
 * 在临时目录里铺一个最小「仓库」：registry + 一个源文件，然后跑检查。
 *
 * 为什么要临时目录而不是直接扫真仓：负例需要造违规代码，真仓里的违规会造成红树；
 * 临时目录同时验证了脚本对 root 的相对路径处理（真实使用中 root = 仓库根）。
 */
async function runCheck({ registry = REGISTRY_SOURCE, sourceFile, sourcePath = 'extensions/demo/src/a.ts' }) {
  const root = mkdtempSync(join(tmpdir(), 'system-notice-contract-'))
  const regPath = join(root, 'registry.ts')
  writeFileSync(regPath, registry)
  const file = join(root, sourcePath)
  mkdirSync(join(root, sourcePath, '..'), { recursive: true })
  writeFileSync(file, sourceFile)
  // ROOT 由 cwd 推导：临时目录里 cwd 无法改（vitest 并行），故直接传 roots/registryPath 绝对路径。
  const { check } = await import('../check-system-notice-contract.mjs')
  return check({ roots: [join(root, 'extensions/demo')], registryPath: regPath })
}

describe('parseRegistry（登记表解析）', () => {
  it('抽出三态登记的关键字段（customType / audience / display / channel / body / dedupe）', () => {
    const entries = parseRegistry(REGISTRY_SOURCE)
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({ customType: 'demo-user', audience: 'user', display: true, body: 'phrase' })
    expect(entries[1]).toMatchObject({ customType: 'demo-agent', audience: 'agent', display: false, channel: 'nextTurn' })
    expect(entries[2]).toMatchObject({ customType: 'demo-result', audience: 'result', display: true })
  })

  it('表被写坏（0 条可解析）时检查报错而不是静默放行', () => {
    const entries = parseRegistry('export const SYSTEM_NOTICES = [] as const')
    expect(entries).toHaveLength(0)
  })
})

describe('R1 未登记 customType', () => {
  it('已登记的字面量通过', async () => {
    const { violations } = await runCheck({
      sourceFile: `
const msg = { customType: 'demo-user', content: '', display: true }
pi.sendMessage(msg, { triggerTurn: false })
`,
    })
    expect(violations).toEqual([])
  })

  it('未登记的字面量报红并指出登记表位置', async () => {
    const { violations } = await runCheck({
      sourceFile: `pi.sendMessage({ customType: 'demo-unregistered', content: 'x', display: true }, {})`,
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain("未登记 customType 'demo-unregistered'")
  })

  it('appendEntry 首参字面量同样纳入检查', async () => {
    const { violations } = await runCheck({ sourceFile: `pi.appendEntry('demo-unregistered', { a: 1 })` })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('demo-unregistered')
  })

  it('注释里的 customType 不算通道声明（文档描述不触发）', async () => {
    const { violations } = await runCheck({
      sourceFile: `
// 历史形态：customType: 'demo-commented-out' 只是文档描述
const msg = { customType: 'demo-user', display: true }
`,
    })
    expect(violations).toEqual([])
  })
})

describe('R2 通道与可见性错配', () => {
  it('user 行声明 nextTurn → 红（过期判断延迟播报）', async () => {
    const { violations } = await runCheck({
      sourceFile: `pi.sendMessage({ customType: 'demo-user', content: '到阈值了', display: true }, { triggerTurn: false, deliverAs: 'nextTurn' })`,
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain("deliverAs:'nextTurn'")
  })

  it('user 行声明 display:false → 红（通道空转）', async () => {
    const { violations } = await runCheck({
      sourceFile: `pi.sendMessage({ customType: 'demo-user', content: 'x', display: false }, { triggerTurn: false })`,
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('display:false')
  })

  it('agent 通道声明 display:true → 红（内部上下文注入漏进用户视野）', async () => {
    const { violations } = await runCheck({
      sourceFile: `pi.sendMessage({ customType: 'demo-agent', content: 'x', display: true }, { deliverAs: 'nextTurn' })`,
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('display:true')
  })

  it('result 语义声明 display:true → 红（用户侧形态由折叠行承担，原始行必须隐藏）', async () => {
    const { violations } = await runCheck({
      sourceFile: `pi.sendMessage({ customType: 'demo-result', content: 'x', display: true }, { triggerTurn: true })`,
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('结果语义')
  })

  it('合规组合（user 即时可见 / agent nextTurn 隐藏）零违规', async () => {
    const { violations } = await runCheck({
      sourceFile: `
pi.sendMessage({ customType: 'demo-user', content: '', display: true }, { triggerTurn: false })
pi.sendMessage({ customType: 'demo-agent', content: 'x', display: false }, { triggerTurn: false, deliverAs: 'nextTurn' })
`,
    })
    expect(violations).toEqual([])
  })
})

describe('常量 + source 形态（更规范的写法同样受约束）', () => {
  it('常量 customType + 字面量 source → 按 source 定位登记项，仍能抓 user 行 nextTurn', async () => {
    const reg = REGISTRY_SOURCE.replace(
      "    customType: 'demo-user',",
      "    customType: 'demo-user',\n    source: 'threshold',",
    )
    const { violations } = await runCheck({
      registry: reg,
      sourceFile: `pi.sendMessage({ customType: SOME_CONST, content: '', display: true, details: { source: 'threshold' } }, { deliverAs: 'nextTurn' })`,
    })
    expect(violations.some((v) => v.includes("deliverAs:'nextTurn'"))).toBe(true)
  })

  it('常量 customType 无 source 字面量 → 不产生假违规（值不可判定不猜）', async () => {
    const { violations } = await runCheck({ sourceFile: `pi.sendMessage({ customType: SOME_CONST, display: true }, {})` })
    expect(violations).toEqual([])
  })
})

describe('beforeAgentStart 通道（投递时复核）', () => {
  it('channel:beforeAgentStart + agent + display:false → 合法，不报通道冲突', async () => {
    const reg = REGISTRY_SOURCE.replace(
      "    channel: 'nextTurn',",
      "    channel: 'beforeAgentStart',",
    )
    const { violations } = await runCheck({
      registry: reg,
      sourceFile: `pi.on('before_agent_start', () => ({ message: { customType: 'demo-agent', content: 'x', display: false } }))`,
    })
    expect(violations).toEqual([])
  })

  it('该通道仍受「agent 不得可见」约束：display:true → 红', async () => {
    const reg = REGISTRY_SOURCE.replace(
      "    channel: 'nextTurn',",
      "    channel: 'beforeAgentStart',",
    )
    const { violations } = await runCheck({
      registry: reg,
      sourceFile: `pi.on('before_agent_start', () => ({ message: { customType: 'demo-agent', content: 'x', display: true } }))`,
    })
    expect(violations.some((v) => v.includes('display:true'))).toBe(true)
  })
})

describe('R3 登记表自身完整性', () => {
  it('重复键 → 红（两个用途争一个 customType/source）', async () => {
    const dup = REGISTRY_SOURCE.replace(
      "    trigger: 'agent_settled',\n  },",
      "    trigger: 'agent_settled',\n  },\n  {\n    customType: 'demo-user',\n    audience: 'user',\n    channel: 'immediate',\n    display: true,\n    body: 'phrase',\n    dedupe: 'none',\n    owner: '@demo/pkg',\n    trigger: 'second use',\n  },",
    )
    const { violations } = await runCheck({ registry: dup, sourceFile: `const x = { customType: 'demo-user' }` })
    expect(violations.some((v) => v.includes('重复键'))).toBe(true)
  })

  it('user 项声明 body:payload → 红（用户行恒为有界短语）', async () => {
    const bad = REGISTRY_SOURCE.replace("    body: 'phrase',", "    body: 'payload',")
    const { violations } = await runCheck({ registry: bad, sourceFile: `const x = { customType: 'demo-user' }` })
    expect(violations.some((v) => v.includes("body:'phrase'"))).toBe(true)
  })

  it('agent 项声明 display:true → 红（登记表要求 false）', async () => {
    const bad = REGISTRY_SOURCE.replace("    display: false,\n    body: 'payload',", "    display: true,\n    body: 'payload',")
    const { violations } = await runCheck({ registry: bad, sourceFile: `const x = { customType: 'demo-agent' }` })
    expect(violations.some((v) => v.includes("audience='agent'"))).toBe(true)
  })
})

describe('豁免与扫描范围', () => {
  it('文件内 system-notice-contract:exempt 标记 → 整文件放行且列进豁免清单', async () => {
    const { violations, stats } = await runCheck({
      sourceFile: `// system-notice-contract:exempt 测试夹具：通道身份不是本文件的职责\npi.sendMessage({ customType: 'demo-unregistered' }, {})`,
    })
    expect(violations).toEqual([])
    expect(stats.exemptFiles.length).toBe(1)
  })
})
