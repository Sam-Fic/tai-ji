/** @real-impl src/transport/settings-message-handler.ts */
/**
 * transport 合并目标 part 5（gated / real 分片；源：test/domains-bundle.test.ts
 * system-prompt-extension 节 + test/mcp-codemode-bundle.test.ts retry-rules 节）。
 *
 * 机械落盘产物（P5 落盘 bucket B59 part 5）；源文件保持原位不删。
 * 相对路径已按目标目录深度重算（test/ → src/transport/__tests__/）。
 * 保留各节最外层 describe 名（cw 验收标记 reporter 依赖），用例名与断言语义逐字保持。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClientMessage, ServerMessage } from '@taiji/shared';
import { SettingsMessageHandler, type SettingsHandlerContext } from '../settings-message-handler.js';

// ======================================================================
// ← test/retry-rules-config-message-handler.test.ts（顶层 helper + vi.mock）
// ======================================================================

const serviceMocks = vi.hoisted(() => ({
  getBuiltinRetryRules: vi.fn(),
  readRetryRulesExtConfig: vi.fn(),
  setRetryRulesCustom: vi.fn(),
}))


vi.mock('../../services/remote-config/remote-retry-rules.js', () => serviceMocks)


/** 最小 ctx：本域 handler 只消费 reply / sendError / broadcast / nextPushId（其余 SettingsHandlerContext 成员不触达）。 */
function makeHarness() {
  const replies: { id: string; type: string; payload: Record<string, unknown> }[] = []
  const broadcasts: ServerMessage[] = []
  const sendErrorCalls: { id: string | undefined; code: string; message: string }[] = []
  const ctx = {
    reply: vi.fn((_ws: unknown, id: string, type: string, payload: Record<string, unknown>) =>
      replies.push({ id, type, payload })),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string) =>
      sendErrorCalls.push({ id, code, message })),
    broadcast: vi.fn((m: ServerMessage) => broadcasts.push(m)),
    nextPushId: vi.fn().mockReturnValue('push-rr-1'),
  }
  const handler = new SettingsMessageHandler(ctx as unknown as SettingsHandlerContext)
  return { handler, replies, broadcasts, sendErrorCalls }
}


function msg_m3(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}


const WS_m3 = {} as never


const BUILTIN = [{ id: 'builtin-1', name: 'b', verdict: 'retryable' as const, class: 'provider' as const, source: 'builtin' as const, match: [{ kind: 'pattern' as const, pattern: 'x' }] }]


const CUSTOM = [{ id: 'c1', name: 'c', verdict: 'non_retryable' as const, class: 'provider' as const, source: 'custom' as const, match: [{ kind: 'pattern' as const, pattern: 'y' }] }]

// ======================================================================
// ← test/domains-bundle.test.ts（system-prompt-extension / @zhushanwen/pi-host-bridge system-prompt 子模块）
// ======================================================================

interface SystemPromptConfig_m3 {  // oe-exempt:20261027:test:
  version: number
  replace: { enabled: boolean; prompt: string }
  append: { enabled: boolean; prompt: string }
  capability?: { enabled: boolean }
}


/** 既有用例隔离关注点用的「capability 显式关闭」片段（保持原精确断言） */
const CAP_OFF: { capability: { enabled: boolean } } = { capability: { enabled: false } }


/** capability 段 header 锚（与扩展源码 renderCapabilitySection 渲染段的 header 一致） */
const CAP_HEADER = '# TaiJi capabilities'


const PLUGIN_PATH = new URL('../../../../../extensions/taiji/host-bridge/src/system-prompt/index.ts', import.meta.url).pathname


function writeConfig(dataDir: string, config: SystemPromptConfig_m3): void {
  writeFileSync(join(dataDir, 'system-prompt.json'), JSON.stringify(config), 'utf-8')
}


/** 写入全局指令候选文件，返回其路径。 */
function writeGlobalAgents(content: string, name = 'AGENTS.md'): string {
  const p = join(agentsDir, name)
  writeFileSync(p, content, 'utf-8')
  return p
}


/** 期望的全局指令注入段（头部 + 内容）。 */
function globalSegment(p: string, content: string): string {
  return `\n\n# Global instructions (${p})\n\n${content}`
}

let tmpDir_m2_m2_d1: string


let dataDir: string


let piAgentDir_m2: string


let agentsDir: string


let originalDataDir: string | undefined


let originalPiAgentDir: string | undefined


let originalGlobalAgentsDir: string | undefined


async function loadPlugin(): Promise<(pi: unknown) => void> {
  const mod = await import(PLUGIN_PATH) as unknown as { default?: (pi: unknown) => void }
  if (!mod.default) throw new Error('plugin default export missing')
  return mod.default
}


type PiLike = { on: ReturnType<typeof vi.fn> }


type Handler = (event: { systemPrompt: string }) => { systemPrompt?: string } | undefined


function installPlugin(factory: (pi: unknown) => void): { pi: PiLike; handler: Handler } {
  const pi: PiLike = { on: vi.fn() }
  factory(pi)
  const call = pi.on.mock.calls.find((c) => c?.[0] === 'before_agent_start')
  expect(call).toBeDefined()
  return { pi, handler: call![1] as Handler }
}

// ======================================================================
// ← test/mcp-codemode-bundle.test.ts（retry-rules-config-message-handler 节）
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('mcp-codemode-bundle', () => {
describe('retry-rules-config-message-handler', () => {
beforeEach(() => {
  vi.clearAllMocks()
  serviceMocks.getBuiltinRetryRules.mockReturnValue(BUILTIN)
  serviceMocks.readRetryRulesExtConfig.mockReturnValue({ version: 1, customRules: [], effectiveRules: [] })
  serviceMocks.setRetryRulesCustom.mockReturnValue({ ok: true })
})
describe('RetryRulesConfigMessageHandler（§3.3.12 runtime 端）', () => {
  it('config.getRetryRules → reply config.retryRules { builtinRules, customRules }', async () => {
    serviceMocks.readRetryRulesExtConfig.mockReturnValue({ version: 1, customRules: CUSTOM, effectiveRules: [] })
    const { handler, replies } = makeHarness()
    const handled = await handler.handleSettingsMessage(msg_m3('config.getRetryRules', {}), WS_m3)
    expect(handled).toBe(true)
    expect(replies[0]).toMatchObject({ id: 'm1', type: 'config.retryRules', payload: { builtinRules: BUILTIN, customRules: CUSTOM } })
  })

  it('config.setRetryRules 成功 → 写侧 + reply 读回终态 + broadcast 同帧广播', async () => {
    serviceMocks.readRetryRulesExtConfig.mockReturnValue({ version: 1, customRules: CUSTOM, effectiveRules: [] })
    const { handler, replies, broadcasts } = makeHarness()
    const handled = await handler.handleSettingsMessage(msg_m3('config.setRetryRules', { customRules: CUSTOM }), WS_m3)
    expect(handled).toBe(true)
    expect(serviceMocks.setRetryRulesCustom).toHaveBeenCalledWith(CUSTOM)
    expect(replies[0]).toMatchObject({ id: 'm1', type: 'config.retryRules', payload: { builtinRules: BUILTIN, customRules: CUSTOM } })
    const b = broadcasts.find((m) => m.type === 'config.retryRules')
    expect(b).toBeDefined()
    expect(b?.id).toBe('push-rr-1')
    expect(b?.payload).toMatchObject({ builtinRules: BUILTIN, customRules: CUSTOM })
  })

  it('config.setRetryRules 校验失败 → sendError(set_retry_rules_failed)，不 reply 不广播', async () => {
    serviceMocks.setRetryRulesCustom.mockReturnValue({ ok: false, errors: ['规则 ID 重复', '正则为空'] })
    const { handler, replies, broadcasts, sendErrorCalls } = makeHarness()
    const handled = await handler.handleSettingsMessage(msg_m3('config.setRetryRules', { customRules: [] }), WS_m3)
    expect(handled).toBe(true)
    expect(sendErrorCalls[0]).toMatchObject({ id: 'm1', code: 'set_retry_rules_failed', message: '规则 ID 重复；正则为空' })
    expect(replies).toHaveLength(0)
    expect(broadcasts).toHaveLength(0)
  })

  it('不匹配 type 返回 false（路由继续，settings-message-handler 落 unknown_type 兜底）', async () => {
    const { handler } = makeHarness()
    await expect(handler.handleSettingsMessage(msg_m3('retryRules.notAType', {}), WS_m3)).resolves.toBe(false)
  })
})
});
})

// ======================================================================
// ← test/domains-bundle.test.ts（system-prompt-extension / @zhushanwen/pi-system-prompt）
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('settings-systemprompt-bundle', () => {
describe('system-prompt-extension', () => {
beforeEach(() => {
  tmpDir_m2_m2_d1 = mkdtempSync(join(tmpdir(), 'system-prompt-ext-'))
  dataDir = tmpDir_m2_m2_d1
  // 新布局形态（方案 B）：agentDir = <dataDir>/agent，插件回退推导 1 层上溯得 dataDir
  piAgentDir_m2 = join(tmpDir_m2_m2_d1, 'agent')
  mkdirSync(piAgentDir_m2, { recursive: true })
  agentsDir = join(tmpDir_m2_m2_d1, 'agents')
  mkdirSync(agentsDir, { recursive: true })
  originalDataDir = process.env.TAIJI_AGENT_DATA_DIR
  originalPiAgentDir = process.env.PI_CODING_AGENT_DIR
  originalGlobalAgentsDir = process.env.TAIJI_GLOBAL_AGENTS_DIR
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  delete process.env.PI_CODING_AGENT_DIR
  process.env.TAIJI_GLOBAL_AGENTS_DIR = agentsDir
})
afterEach(() => {
  if (originalDataDir === undefined) {
    delete process.env.TAIJI_AGENT_DATA_DIR
  } else {
    process.env.TAIJI_AGENT_DATA_DIR = originalDataDir
  }
  if (originalPiAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR
  } else {
    process.env.PI_CODING_AGENT_DIR = originalPiAgentDir
  }
  if (originalGlobalAgentsDir === undefined) {
    delete process.env.TAIJI_GLOBAL_AGENTS_DIR
  } else {
    process.env.TAIJI_GLOBAL_AGENTS_DIR = originalGlobalAgentsDir
  }
  rmSync(tmpDir_m2_m2_d1, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('@zhushanwen/pi-host-bridge system-prompt', () => {
  // 冷加载预热：loadPlugin 首次动态 import 需现场变换扩展 TS 源，满并行门禁负载下实测 5.46s
  // 越过默认 5s 用例预算；把冷加载成本挂进 beforeAll 自带显式超时，各用例保持默认预算。
  beforeAll(async () => { await loadPlugin() }, 30_000)
  it('append 开启且非空 → 返回 BASE + "\\n\\n" + EXTRA', async () => {
    const factory = await loadPlugin()
    writeConfig(dataDir, {
      version: 1,
      replace: { enabled: false, prompt: '' },
      append: { enabled: true, prompt: 'EXTRA' },
      ...CAP_OFF,
    })
    const { handler } = installPlugin(factory)

    const result = handler({ systemPrompt: 'BASE' })
    expect(result).toEqual({ systemPrompt: 'BASE\n\nEXTRA' })
  })

  it('append 关闭 → 返回 undefined', async () => {
    const factory = await loadPlugin()
    writeConfig(dataDir, {
      version: 1,
      replace: { enabled: false, prompt: '' },
      append: { enabled: false, prompt: 'ignored' },
      ...CAP_OFF,
    })
    const { handler } = installPlugin(factory)

    expect(handler({ systemPrompt: 'BASE' })).toBeUndefined()
  })

  it('配置文件缺失 → capability 默认开，仅注入 capability 段（D6：缺字段 → true）', async () => {
    const factory = await loadPlugin()
    const { handler } = installPlugin(factory)

    expect(handler({ systemPrompt: 'BASE' })).toEqual({
      systemPrompt: expect.stringContaining(CAP_HEADER),
    })
  })

  it('配置文件 JSON 损坏 → 同缺省语义，capability 默认开', async () => {
    const factory = await loadPlugin()
    writeFileSync(join(dataDir, 'system-prompt.json'), '{ not json', 'utf-8')
    const { handler } = installPlugin(factory)

    expect(handler({ systemPrompt: 'BASE' })).toEqual({
      systemPrompt: expect.stringContaining(CAP_HEADER),
    })
  })

  it('capability 段含 M0 正/负面清单文案（设计 D1 ①②）', async () => {
    const factory = await loadPlugin()
    const { handler } = installPlugin(factory)

    const result = handler({ systemPrompt: 'BASE' })
    const prompt = result!.systemPrompt as string
    const capability = prompt.slice(prompt.indexOf(CAP_HEADER))
    // ① 正面清单（标签族 + 呈现属性）与 ② 负面清单均在真实注入文本里
    expect(capability).toContain('You may use these tags: ')
    expect(capability).toContain('Presentational attributes allowed: ')
    expect(capability).toContain('Do not use these tags (they are stripped before rendering): ')
    expect(capability).toContain('Do not use these attributes (they are stripped and have no effect): ')
    expect(capability).toContain('table')
    expect(capability).toContain('colspan')
    expect(capability).toContain('svg')
    expect(capability).toContain('data-*')
  })

  it('append.prompt 纯空白 → 返回 undefined', async () => {
    const factory = await loadPlugin()
    writeConfig(dataDir, {
      version: 1,
      replace: { enabled: false, prompt: '' },
      append: { enabled: true, prompt: '   \t\n  ' },
      ...CAP_OFF,
    })
    const { handler } = installPlugin(factory)

    expect(handler({ systemPrompt: 'BASE' })).toBeUndefined()
  })

  it('未设 TAIJI_AGENT_DATA_DIR 时可用 PI_CODING_AGENT_DIR 回退定位配置', async () => {
    delete process.env.TAIJI_AGENT_DATA_DIR
    process.env.PI_CODING_AGENT_DIR = piAgentDir_m2

    const factory = await loadPlugin()
    // PI_CODING_AGENT_DIR/.. === tmpDir_m2_m2 === dataDir（<dataDir>/agent 1 层上溯）
    writeConfig(tmpDir_m2_m2_d1, {
      version: 1,
      replace: { enabled: false, prompt: '' },
      append: { enabled: true, prompt: 'FALLBACK' },
      ...CAP_OFF,
    })
    const { handler } = installPlugin(factory)

    expect(handler({ systemPrompt: 'BASE' })).toEqual({ systemPrompt: 'BASE\n\nFALLBACK' })
  })

  it('全局 AGENTS.md 存在 → 追加带头部的内容', async () => {
    const factory = await loadPlugin()
    writeConfig(dataDir, {
      version: 1,
      replace: { enabled: false, prompt: '' },
      append: { enabled: false, prompt: '' },
      ...CAP_OFF,
    })
    const p = writeGlobalAgents('GLOBAL_RULES')
    const { handler } = installPlugin(factory)

    expect(handler({ systemPrompt: 'BASE' })).toEqual({
      systemPrompt: 'BASE' + globalSegment(p, 'GLOBAL_RULES'),
    })
  })

  it('全局 AGENTS.md + append 配置 → 全局在前、append 在后', async () => {
    const factory = await loadPlugin()
    writeConfig(dataDir, {
      version: 1,
      replace: { enabled: false, prompt: '' },
      append: { enabled: true, prompt: 'EXTRA' },
      ...CAP_OFF,
    })
    const p = writeGlobalAgents('GLOBAL_RULES')
    const { handler } = installPlugin(factory)

    expect(handler({ systemPrompt: 'BASE' })).toEqual({
      systemPrompt: 'BASE' + globalSegment(p, 'GLOBAL_RULES') + '\n\nEXTRA',
    })
  })

  it('全局文件内容纯空白 → 不注入（返回 undefined）', async () => {
    const factory = await loadPlugin()
    writeConfig(dataDir, {
      version: 1,
      replace: { enabled: false, prompt: '' },
      append: { enabled: false, prompt: '' },
      ...CAP_OFF,
    })
    writeGlobalAgents('   \n\t  ')
    const { handler } = installPlugin(factory)

    expect(handler({ systemPrompt: 'BASE' })).toBeUndefined()
  })

  it('AGENTS.md 是目录（非文件）→ 跳过该候选，不注入', async () => {
    const factory = await loadPlugin()
    writeConfig(dataDir, {
      version: 1,
      replace: { enabled: false, prompt: '' },
      append: { enabled: false, prompt: '' },
      ...CAP_OFF,
    })
    // 同名目录：existsSync 为真但 isFile 为假 → 跳过。其余候选（AGENTS.MD）与本
    // 目录在大小写不敏感文件系统（macOS 默认）上冲突，无法共存，故断言跳过后不注入；
    // 「首候选不可用 → 落下一候选」的 fall-through 由扩展单测（内存 mock FS）覆盖。
    mkdirSync(join(agentsDir, 'AGENTS.md'))
    const { handler } = installPlugin(factory)

    expect(handler({ systemPrompt: 'BASE' })).toBeUndefined()
  })

  it('AGENTS.MD（大写变体）被识别为全局指令文件', async () => {
    const factory = await loadPlugin()
    writeConfig(dataDir, {
      version: 1,
      replace: { enabled: false, prompt: '' },
      append: { enabled: false, prompt: '' },
      ...CAP_OFF,
    })
    const p = writeGlobalAgents('UPPER_RULES', 'AGENTS.MD')
    const { handler } = installPlugin(factory)

    expect(handler({ systemPrompt: 'BASE' })).toEqual({
      systemPrompt: 'BASE' + globalSegment(p, 'UPPER_RULES'),
    })
  })

  it('--no-context-files 在 argv → 全局不注入，append 仍生效', async () => {
    const factory = await loadPlugin()
    writeGlobalAgents('GLOBAL_RULES')
    writeConfig(dataDir, {
      version: 1,
      replace: { enabled: false, prompt: '' },
      append: { enabled: true, prompt: 'EXTRA' },
      ...CAP_OFF,
    })
    const { handler } = installPlugin(factory)

    process.argv.push('--no-context-files')
    try {
      expect(handler({ systemPrompt: 'BASE' })).toEqual({ systemPrompt: 'BASE\n\nEXTRA' })
    } finally {
      const idx = process.argv.lastIndexOf('--no-context-files')
      if (idx >= 0) process.argv.splice(idx, 1)
    }
  })

  // [review 修复 R4] pi CLI 的 -nc 是 --no-context-files 的等价短形式（cli/args.ts），
  // 检查须双形式命中——只匹配长形式时手动以 -nc 启动 pi 的用户绕过 opt-out。
  it('-nc 短形式在 argv → 全局同样不注入，append 仍生效', async () => {
    const factory = await loadPlugin()
    writeGlobalAgents('GLOBAL_RULES')
    writeConfig(dataDir, {
      version: 1,
      replace: { enabled: false, prompt: '' },
      append: { enabled: true, prompt: 'EXTRA' },
      ...CAP_OFF,
    })
    const { handler } = installPlugin(factory)

    process.argv.push('-nc')
    try {
      expect(handler({ systemPrompt: 'BASE' })).toEqual({ systemPrompt: 'BASE\n\nEXTRA' })
    } finally {
      const idx = process.argv.lastIndexOf('-nc')
      if (idx >= 0) process.argv.splice(idx, 1)
    }
  })
})
});
})
