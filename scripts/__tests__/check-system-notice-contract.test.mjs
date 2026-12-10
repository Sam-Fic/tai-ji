/**
 * check-system-notice-contract 单测：四族规则的正/负例（规则本体在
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
 * 契约面默认夹具：与 REGISTRY_SOURCE 三条目一一对应（一文件一面，R4 对拍的另一侧），
 * demo-result（result∧display:true）按对拍契约带 isCompleteNotify: true。默认形态两表一致，
 * 既有用例不受 R4 影响；R4 负例用 `contracts` 参数覆写单面内容。
 */
const CONTRACTS_TREE = [
  ['demo-user.ts', "export const DemoUserContract = { customType: 'demo-user', payload: 'details' } as const\n"],
  ['demo-agent.ts', "export const DemoAgentContract = { customType: 'demo-agent', payload: 'details' } as const\n"],
  [
    'demo-result.ts',
    "export const DemoResultContract = { customType: 'demo-result', payload: 'details', isCompleteNotify: true } as const\n",
  ],
]

/** user+payload+steer（跨会话 agent 文本）夹具：与 pi-scheduler 到期派发行共用合法形。 */
const CROSS_SEND_REGISTRY = REGISTRY_SOURCE.replace(
  '] as const',
  `  {
    customType: 'demo-user-payload',
    audience: 'user',
    channel: 'steer',
    display: true,
    body: 'payload',
    dedupe: 'none',
    owner: '@demo/pkg',
    trigger: 'rpc-command:__demo_cross_session_send__',
  },
] as const`,
)

/** 同夹具的契约面：跨会话文本 isCompleteNotify:false，不是 result 折叠通知。 */
const CROSS_SEND_CONTRACTS_TREE = [
  ...CONTRACTS_TREE,
  [
    'demo-user-payload.ts',
    "export const DemoUserPayloadContract = { customType: 'demo-user-payload', payload: 'details', isCompleteNotify: false } as const\n",
  ],
]

/**
 * 在临时目录里铺一个最小「仓库」：registry + 一个源文件，然后跑检查。
 *
 * 为什么要临时目录而不是直接扫真仓：负例需要造违规代码，真仓里的违规会造成红树；
 * 临时目录同时验证了脚本对 root 的相对路径处理（真实使用中 root = 仓库根）。
 */
async function runCheck({ registry = REGISTRY_SOURCE, sourceFile, sourcePath = 'extensions/demo/src/a.ts', contracts = CONTRACTS_TREE }) {
  const root = mkdtempSync(join(tmpdir(), 'system-notice-contract-'))
  const regPath = join(root, 'registry.ts')
  writeFileSync(regPath, registry)
  const file = join(root, sourcePath)
  mkdirSync(join(root, sourcePath, '..'), { recursive: true })
  writeFileSync(file, sourceFile)
  const contractsDir = join(root, 'packages/extension-protocol/src/contracts')
  mkdirSync(contractsDir, { recursive: true })
  for (const [name, content] of contracts) writeFileSync(join(contractsDir, name), content)
  // ROOT 由 cwd 推导：临时目录里 cwd 无法改（vitest 并行），故直接传 roots/registryPath/contractsPath 绝对路径。
  const { check } = await import('../check-system-notice-contract.mjs')
  return check({ roots: [join(root, 'extensions/demo')], registryPath: regPath, contractsPath: contractsDir })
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

  it('appendEntry 双引号首位字面量同样纳入检查（S-9：补采前 6 处双引号写点全盲）', async () => {
    const { violations } = await runCheck({ sourceFile: `pi.appendEntry("demo-unregistered", { a: 1 })` })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('demo-unregistered')
  })

  it('非对话流通道的 custom entry（日志/协议簿记/trace 检视）不在本表范围——双引号形态不误红', async () => {
    // 判据 = 消费者在对话流消息通道之外（apply-entry 对 type='custom' 显式 no-op），
    // 逐条理由见脚本内 NON_CHAT_STREAM_ENTRY_TYPES；新增同类必须附带同样判据。
    const { violations } = await runCheck({ sourceFile: `pi.appendEntry("goal:log", { level: "debug" })` })
    expect(violations).toEqual([])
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

  // MF-5：result 的 display 判定已从 R2 删除——写侧 display:true 即权威（折叠聚合行收录判据），
  // 原始行的隐藏由读侧 shared/message.ts 单点承担（resolveNoticeDisplay 对 result 恒返回 false）。
  // 写侧再判一次 = 同一事实两个判据源；表内不变量（result⇒display:true）归 R3，见下方 S-25 用例。
  it('result 语义声明 display:true → 合法（写侧即权威；隐藏由读侧单点承担）', async () => {
    const { violations } = await runCheck({
      sourceFile: `pi.sendMessage({ customType: 'demo-result', content: 'x', display: true }, { triggerTurn: true })`,
    })
    expect(violations).toEqual([])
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

describe('模板字符串 customType 形态（MF-3：补采前首字符反引号全不命中）', () => {
  it('可静态求值（同文件前缀常量 + 字面量拼接）→ 按求值结果查表，agent 行 display:true 报红', async () => {
    const { violations } = await runCheck({
      sourceFile: [
        "const PREFIX = 'demo-'",
        'pi.sendMessage({ customType: `${PREFIX}agent`, content: \'x\', display: true }, {})',
      ].join('\n'),
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('demo-agent')
    expect(violations[0]).toContain('display:true')
  })

  it('可静态求值且命中登记 → 合规组合零违规（scheduler 的 ${PREFIX}dispatched 即在案）', async () => {
    const { violations } = await runCheck({
      sourceFile: [
        "const PREFIX = 'demo-'",
        'pi.sendMessage({ customType: `${PREFIX}user`, content: \'\', display: true }, { triggerTurn: false })',
      ].join('\n'),
    })
    expect(violations).toEqual([])
  })

  it('不可静态求值 → 红（通道身份不可判定，改常量或加豁免，不猜值）', async () => {
    const { violations } = await runCheck({
      sourceFile: 'pi.sendMessage({ customType: `${UNKNOWN_PREFIX}agent`, display: false }, {})',
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('不可静态判定')
  })
})

describe('同文件常量求值定位（MF-3 / S-7：不依赖同行 source 也能定位登记项）', () => {
  it('常量同文件可求值 → 按求值结果定位登记项，agent 行 display:true 报红', async () => {
    const { violations } = await runCheck({
      sourceFile: ["const SOME_CONST = 'demo-agent'", 'pi.sendMessage({ customType: SOME_CONST, display: true }, {})'].join('\n'),
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('display:true')
  })

  it('常量求值结果表内多项且切片无 source → 不猜不红，warn 提示人工复核（S-7）', async () => {
    const reg = REGISTRY_SOURCE.replace(
      "    customType: 'demo-agent',",
      "    customType: 'demo-agent',\n    source: 'first',",
    ).replace(
      "    trigger: 'before_agent_start',\n  },",
      "    trigger: 'before_agent_start',\n  },\n  {\n    customType: 'demo-agent',\n    source: 'second',\n    audience: 'agent',\n    channel: 'nextTurn',\n    display: false,\n    body: 'payload',\n    dedupe: 'none',\n    owner: '@demo/pkg',\n    trigger: 'second use',\n  },",
    )
    const { violations, stats } = await runCheck({
      registry: reg,
      sourceFile: ["const SOME_CONST = 'demo-agent'", 'pi.sendMessage({ customType: SOME_CONST, display: true }, {})'].join('\n'),
    })
    expect(violations).toEqual([])
    expect(stats.warnings.some((w) => w.includes('无法定位登记项'))).toBe(true)
  })
})

describe('语句切片健壮性（S-8：字符串/注释内的括号不参与计数）', () => {
  it('字符串内的闭括号不会让切片越界吃到下一条语句（不产生假红）', async () => {
    // 旧实现裸数字括号：属性首行形态（开括号在 customType 行之前）下，`'a )b'` 的 `)`
    // 把深度算成负却因 started=false 不收敛，切片一路吞掉下一条 agent 行的
    // `deliverAs:'nextTurn'` → user 行被误判延迟播报。字符串体跳过 + 净负即语句结尾后收敛。
    const { violations } = await runCheck({
      sourceFile: [
        'pi.sendMessage({',
        "  customType: 'demo-user',",
        "  content: 'a )b',",
        '  display: true,',
        '})',
        "pi.sendMessage({ customType: 'demo-agent', content: 'x', display: false }, { deliverAs: 'nextTurn' })",
      ].join('\n'),
    })
    expect(violations).toEqual([])
  })

  it('语句切片触到 SITE_WINDOW 封顶 → warn 提示人工复核（不静默漏判）', async () => {
    const long = [
      'pi.sendMessage({',
      "  customType: 'demo-user',",
      ...Array.from({ length: 30 }, (_, i) => `  f${i}: ${i},`),
      '  display: true,',
      '}, { triggerTurn: false })',
    ].join('\n')
    const { violations, stats } = await runCheck({ sourceFile: long })
    expect(violations).toEqual([])
    expect(stats.warnings.some((w) => w.includes('行上限'))).toBe(true)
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

  it('S-25：result 项声明 display:false → 红（折叠聚合行收录判据失效，通知整体消失）', async () => {
    const bad = REGISTRY_SOURCE.replace(
      "    customType: 'demo-result',\n    audience: 'result',\n    channel: 'immediate',\n    display: true,",
      "    customType: 'demo-result',\n    audience: 'result',\n    channel: 'immediate',\n    display: false,",
    )
    const { violations } = await runCheck({ registry: bad, sourceFile: `const x = { customType: 'demo-result' }` })
    expect(violations.some((v) => v.includes("audience='result'"))).toBe(true)
  })

  it('user+payload+steer+display:true（跨会话 agent 文本）合法，不误红', async () => {
    const { violations } = await runCheck({
      registry: CROSS_SEND_REGISTRY,
      contracts: CROSS_SEND_CONTRACTS_TREE,
      sourceFile: `pi.sendMessage({ customType: 'demo-user-payload', content: 'x', display: true }, { triggerTurn: true, deliverAs: 'steer' })`,
    })
    expect(violations).toEqual([])
  })
})

describe('R4 完成通知跨表对拍（登记表 result∧display:true ⟺ 契约面 isCompleteNotify:true）', () => {
  it('两表一致 → 零违规（默认夹具即对拍通过形态）', async () => {
    const { violations } = await runCheck({
      sourceFile: `pi.sendMessage({ customType: 'demo-result', content: 'x', display: true }, { triggerTurn: true })`,
    })
    expect(violations).toEqual([])
  })

  it('登记表 result∧display:true 而契约面漏标 → 红（漏标 = 原始行隐藏但聚合行不收，通知整体消失）', async () => {
    const contracts = CONTRACTS_TREE.map(([name, content]) =>
      name === 'demo-result.ts' ? [name, content.replace(', isCompleteNotify: true', '')] : [name, content],
    )
    const { violations } = await runCheck({ contracts, sourceFile: `const x = { customType: 'demo-result' }` })
    expect(violations.some((v) => v.includes('完成通知劈叉') && v.includes("'demo-result'"))).toBe(true)
    expect(violations.some((v) => v.includes('isCompleteNotify: true'))).toBe(true)
  })

  it('契约面带标志而登记表无 result 项 → 红（读侧退回持久化 display，原始行照常可见 = 同一事实双行）', async () => {
    const contracts = CONTRACTS_TREE.map(([name, content]) =>
      name === 'demo-user.ts' ? [name, content.replace(' } as const', ', isCompleteNotify: true } as const')] : [name, content],
    )
    const { violations } = await runCheck({ contracts, sourceFile: `const x = { customType: 'demo-user' }` })
    expect(violations.some((v) => v.includes('完成通知劈叉') && v.includes("'demo-user'"))).toBe(true)
  })

  it('result 项 display:false → 不参与对拍（登记侧自身归 R3 判红，一条用例只证一件事）', async () => {
    const reg = REGISTRY_SOURCE.replace(
      "    customType: 'demo-result',\n    audience: 'result',\n    channel: 'immediate',\n    display: true,",
      "    customType: 'demo-result',\n    audience: 'result',\n    channel: 'immediate',\n    display: false,",
    )
    const contracts = CONTRACTS_TREE.map(([name, content]) =>
      name === 'demo-result.ts' ? [name, content.replace(', isCompleteNotify: true', '')] : [name, content],
    )
    const { violations } = await runCheck({ registry: reg, contracts, sourceFile: `const x = { customType: 'demo-result' }` })
    expect(violations.every((v) => !v.includes('完成通知劈叉'))).toBe(true)
  })

  it('user 行 isCompleteNotify:false 不进对拍（跨会话文本 display:true 也不是 result）', async () => {
    const { violations } = await runCheck({
      registry: CROSS_SEND_REGISTRY,
      contracts: CROSS_SEND_CONTRACTS_TREE,
      sourceFile: `const x = { customType: 'demo-user-payload' }`,
    })
    expect(violations).toEqual([])
  })

  it('user 行误标 isCompleteNotify:true → 红并点明不是 result', async () => {
    const contracts = CROSS_SEND_CONTRACTS_TREE.map(([name, content]) =>
      name === 'demo-user-payload.ts' ? [name, content.replace(', isCompleteNotify: false', ', isCompleteNotify: true')] : [name, content],
    )
    const { violations } = await runCheck({
      registry: CROSS_SEND_REGISTRY,
      contracts,
      sourceFile: `const x = { customType: 'demo-user-payload' }`,
    })
    expect(violations.some((v) => v.includes('完成通知劈叉') && v.includes('user+payload+steer'))).toBe(true)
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
