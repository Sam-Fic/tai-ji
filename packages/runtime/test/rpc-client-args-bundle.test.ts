/**
 * RpcClient spawn args/env 出站契约 bundle（机械合并产物）。
 *
 * 合并成员（同被测模块 RpcClient，spawn args 断言同构骨架统一为单工厂）：
 * - ← test/rpc-client-preset-args.test.ts
 * - ← test/rpc-client-start-args-anchor.test.ts
 * - ← src/__tests__/rpc-client-spawn-env.test.ts（跨目录并入，import 相对路径已按本目录归一）
 *
 * 统一 mock 契约：spawn 捕获 args + env（两套捕获变量并存，各节断言原样）；
 * on 捕获 exit handler（数组 + mock.calls 双记录）；kill 即死（微任务驱动）。
 * provider-store getDefaultModel 经 hoisted holder 可控（缺省 null，各节 beforeEach 重置）。
 *
 * 未并入：rpc-client-timeout-contract.test.ts（零特征池 + e2e-map + chat 域三处登记，
 * 带 mock 产物与零特征池语义冲突，独立保留）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RpcClient, RpcClientOptions } from '../src/infra/pi/rpc-client.js'

// ── 统一 mock（三源骨架同构，合并为单工厂；状态由各节 beforeEach 重置）──

let spawnArgs: string[] = []
let spawnEnv: NodeJS.ProcessEnv = {}
let capturedEnv: Record<string, string> | null = null

let procExitHandlers: Array<(code: number | null) => void> = []

const fakeProc = {
  // exit listener 捕获：kill 即死语义（微任务驱动）短路 killPiProcess grace 真实等待
  // （[HISTORICAL] 空 on/kill 让每次收尾真睡 DEFAULT_PI_KILL_GRACE_MS=2s，2026-09-14 审计）
  on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
    if (event === 'exit') procExitHandlers.push(handler as (code: number | null) => void)
    return fakeProc
  }),
  off: vi.fn(),
  removeListener: vi.fn(),
  stdout: {
    on: vi.fn(),
    resume: vi.fn(),
    destroy: vi.fn(),
  },
  stderr: { on: vi.fn() },
  stdin: {
    write: vi.fn(),
    once: vi.fn(),
    on: vi.fn(), // RT-2#1：wireProcessHandlers 现注册 stdin 'error' listener
  },
  kill: vi.fn((_signal?: NodeJS.Signals | number) => {
    // kill 即死（mock 语义）：微任务内 emit exit；重复驱动由链内 settled 幂等检查兜底
    queueMicrotask(() => {
      if (procExitHandlers.length === 0) return
      const handlers = procExitHandlers
      procExitHandlers = []
      handlers.forEach((h) => h(0))
    })
    return true
  }),
  pid: 12345,
}

vi.mock('node:child_process', () => ({
  spawn: vi.fn((_cmd: string, args: readonly string[], opts: { env?: Record<string, string> }) => {
    spawnArgs = [...args]
    spawnEnv = opts?.env ?? {}
    capturedEnv = opts?.env ?? null
    return fakeProc
  }),
}))

// W-TR-2：importOriginal spread 保留 actual 符号（DEFAULT_PRESETS/BUILTIN_PRESET_IDS/
// ThinkingLevel 等只读常量类型用 actual；仅覆盖 ENV_WHITELIST_PREFIXES 这一个可变环境白名单，
// 避免 spawn 时把真实环境的几十个变量扫进 pi args 污染断言）。三源同款。
vi.mock('@taiji/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  return {
    ...actual,
    ENV_WHITELIST_PREFIXES: ['PATH', 'HOME', 'USER', 'LANG', 'TERM'],
  }
})

vi.mock('@taiji/shared/paths', () => ({
  getDataDir: () => '/mock/home/.taiji',
  // feat 独立升级域：session 存储树推导面随域接入（路径单源 @taiji/shared/paths）——
  // mock 工厂缺导出会让 import 面拿到 undefined，故与 getDataDir 同源补齐
  getSessionStoreDir: () => '/mock/home/.taiji/ext-sessions',
  // holder tee 会话日志目录 = 真实可写 tmp（fail-visible 改造后 rpc-client 经此推导 tee 路径）
  getSessionLogsDir: () => mkdtempSync(join(tmpdir(), 'rpc-args-mock-')),
}))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => '/mock/home' }
})

vi.mock('../src/infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getSessionsDir: () => '/mock/home/.taiji/sessions',
    getPiAgentDir: () => '/mock/home/.taiji/agent',
  }
})

// getDefaultModel 经 hoisted holder 可控（三态 --model 断言需要；缺省 null 与 preset-args /
// spawn-env 原工厂语义一致，各节 beforeEach 重置）
const providerStoreMock = vi.hoisted(() => ({
  defaultModel: null as { provider: string; modelId: string } | null,
}))
vi.mock('../src/infra/pi/pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/infra/pi/pi-provider-store.js')>()
  return { ...actual, getDefaultModel: () => providerStoreMock.defaultModel }
})

// 本文件断言的是「直接 spawn」路径的出站 env；宿主链路可能泄漏 TAIJI_AGENT_PACKAGED=1
// （打包 taiji 内跑测），钉回非打包态让 pi 可执行解析走 dev 分支。holderMode 与打包态
// 已解耦（唯一判据 = holder socket env 在场），spawn 路由由各节 beforeEach 清空
// TAIJI_PI_HOLDER_SOCKET 单独钉 direct。
vi.mock('../src/utils/runtime-env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/runtime-env.js')>()
  return { ...actual, isPackaged: () => false }
})

vi.mock('../src/infra/logger.js', () => ({
  createPiSessionLog: () => ({ write: vi.fn(), end: vi.fn() }),
  // u5b D6-④：rpc-client 新增 import 的内存快照采集（mock 面随源码 import 面同步）
  captureMemorySnapshot: () => ({ rss: 1, heapUsed: 2, heapTotal: 3, external: 4 }),
}))

// ======================================================================
// ← test/rpc-client-preset-args.test.ts
// ======================================================================

describe('rpc-client-preset-args', () => {
  // 共享状态卫生：本节用例不读 env、不触发 kill，防前节残留 exit handler / env 捕获串扰
  beforeEach(() => {
    procExitHandlers.length = 0
    spawnEnv = {}
    capturedEnv = null
    // 文件级钉 direct：宿主链路可能泄漏 TAIJI_PI_HOLDER_SOCKET，带 sessionId 的 spawn
    // 会被引到 holder 形态（不经 node:child_process mock 拦截面，tee 真盘写 /mock 树必炸）。
    // :535 起的 holder 分支用例自行 stubEnv 覆盖本钉。
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '')
  })

  describe('RpcClient preset args CLI', () => {
    let RpcClientCtor: typeof import('../src/infra/pi/rpc-client.js').RpcClient

    beforeEach(async () => {
      spawnArgs = []
      fakeProc.on.mockClear()
      fakeProc.stdin.write.mockClear()
      fakeProc.kill.mockClear()

      const mod = await import('../src/infra/pi/rpc-client.js')
      RpcClientCtor = mod.RpcClient
    })

    afterEach(async () => {
      try {
        const exitHandlers = fakeProc.on.mock.calls
          .filter(([event]) => event === 'exit')
          .map(([, handler]) => handler as (code: number | null) => void)
        for (const h of exitHandlers) {
          h(0)
        }
      } catch {
        // ignore cleanup errors
      }
    })

    it('tools 非空 → args 含 --tools 和逗号连接值', async () => {
      const options = { cwd: '/project', tools: ['read', 'grep'] } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs).toContain('--tools')
      const idx = spawnArgs.indexOf('--tools')
      expect(spawnArgs[idx + 1]).toBe('read,grep')
    })

    it('excludeTools 非空 → args 含 --exclude-tools 和逗号连接值', async () => {
      const options = { cwd: '/project', excludeTools: ['bash', 'write'] } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs).toContain('--exclude-tools')
      const idx = spawnArgs.indexOf('--exclude-tools')
      expect(spawnArgs[idx + 1]).toBe('bash,write')
    })

    it('noTools=true → args 含 --no-tools', async () => {
      const options = { cwd: '/project', noTools: true } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs).toContain('--no-tools')
    })

    it('noSkills=true → args 含 --no-skills', async () => {
      const options = { cwd: '/project', noSkills: true } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs).toContain('--no-skills')
    })

    it('noContextFiles=true → args 含 --no-context-files', async () => {
      const options = { cwd: '/project', noContextFiles: true } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs).toContain('--no-context-files')
    })

    it('thinkingLevel 非空 → args 含 --thinking 和级别值（非 --thinking-level）', async () => {
      const options = { cwd: '/project', thinkingLevel: 'high' } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs).toContain('--thinking')
      const idx = spawnArgs.indexOf('--thinking')
      expect(spawnArgs[idx + 1]).toBe('high')
      // 关键：参数名是 --thinking 不是 --thinking-level
      expect(spawnArgs).not.toContain('--thinking-level')
    })

    it('全字段未传 → args 不含 6 个新参数（零回归）', async () => {
      const options = { cwd: '/project' } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs).not.toContain('--tools')
      expect(spawnArgs).not.toContain('--exclude-tools')
      expect(spawnArgs).not.toContain('--no-tools')
      expect(spawnArgs).not.toContain('--no-skills')
      expect(spawnArgs).not.toContain('--no-context-files')
      expect(spawnArgs).not.toContain('--thinking')
      expect(spawnArgs).not.toContain('--append-system-prompt')
    })

    it('组合：tools + thinkingLevel + noSkills 同时生效', async () => {
      const options = {
        cwd: '/project',
        tools: ['read'],
        thinkingLevel: 'medium',
        noSkills: true,
      } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs).toContain('--tools')
      expect(spawnArgs[spawnArgs.indexOf('--tools') + 1]).toBe('read')
      expect(spawnArgs).toContain('--thinking')
      expect(spawnArgs[spawnArgs.indexOf('--thinking') + 1]).toBe('medium')
      expect(spawnArgs).toContain('--no-skills')
    })
  })

  describe('RpcClient systemPrompt CLI arg（自 rpc-client-system-prompt.test.ts 并入）', () => {
    let RpcClientCtor: typeof import('../src/infra/pi/rpc-client.js').RpcClient

    beforeEach(async () => {
      spawnArgs = []
      fakeProc.on.mockClear()
      fakeProc.stdin.write.mockClear()
      fakeProc.kill.mockClear()

      const mod = await import('../src/infra/pi/rpc-client.js')
      RpcClientCtor = mod.RpcClient
    })

    afterEach(async () => {
      // 不 kill 也可以；如 kill 被调用，触发 exit 让清理逻辑走通
      try {
        const exitHandlers = fakeProc.on.mock.calls
          .filter(([event]) => event === 'exit')
          .map(([, handler]) => handler as (code: number | null) => void)
        for (const h of exitHandlers) {
          h(0)
        }
      } catch {
        // ignore cleanup errors
      }
    })

    it('options.systemPrompt 有值 → args 包含 --system-prompt 和该值（\n 前缀）', async () => {
      const options = { cwd: '/project', systemPrompt: 'custom core prompt' } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs).toContain('--system-prompt')
      const idx = spawnArgs.indexOf('--system-prompt')
      // u2：内联值前置 \n（pi 二义陷阱构造性区分，见 spawn-args.toInlinePromptValue）
      expect(spawnArgs[idx + 1]).toBe('\ncustom core prompt')
    })

    it('options.appendSystemPrompt 有值 → args 包含 --append-system-prompt 和该值（\n 前缀）', async () => {
      const options = { cwd: '/project', appendSystemPrompt: 'mode append prompt' } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs).toContain('--append-system-prompt')
      expect(spawnArgs[spawnArgs.indexOf('--append-system-prompt') + 1]).toBe('\nmode append prompt')
    })

    it('options.systemPrompt + appendSystemPrompt 同时给 → 两 flag 均出现（对称）', async () => {
      const options = { cwd: '/project', systemPrompt: 'sys', appendSystemPrompt: 'app' } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs[spawnArgs.indexOf('--system-prompt') + 1]).toBe('\nsys')
      expect(spawnArgs[spawnArgs.indexOf('--append-system-prompt') + 1]).toBe('\napp')
    })

    it('options.appendSystemPrompt 仅空白/未传 → args 不包含 --append-system-prompt', async () => {
      const blank = { cwd: '/project', appendSystemPrompt: '   \t\n  ' } as unknown as RpcClientOptions
      await new RpcClientCtor(blank).start()
      expect(spawnArgs).not.toContain('--append-system-prompt')

      spawnArgs = []
      const absent = { cwd: '/project' } as unknown as RpcClientOptions
      await new RpcClientCtor(absent).start()
      expect(spawnArgs).not.toContain('--append-system-prompt')
    })

    it('options.systemPrompt 仅空白 → args 不包含 --system-prompt', async () => {
      const options = { cwd: '/project', systemPrompt: '   \t\n  ' } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs).not.toContain('--system-prompt')
    })

    it('options.systemPrompt 未传 → args 不包含 --system-prompt', async () => {
      const options = { cwd: '/project' } as unknown as RpcClientOptions
      const client = new RpcClientCtor(options)
      await client.start()

      expect(spawnArgs).not.toContain('--system-prompt')
    })
  })

  describe('RpcClient spawn 日志 argv 脱敏（设计 §7.2 argv 日志脱敏 / 探针 P15）', () => {
    let RpcClientCtor: typeof import('../src/infra/pi/rpc-client.js').RpcClient

    beforeEach(async () => {
      spawnArgs = []
      fakeProc.on.mockClear()
      fakeProc.stdin.write.mockClear()
      fakeProc.kill.mockClear()

      const mod = await import('../src/infra/pi/rpc-client.js')
      RpcClientCtor = mod.RpcClient
    })

    afterEach(() => {
      try {
        const exitHandlers = fakeProc.on.mock.calls
          .filter(([event]) => event === 'exit')
          .map(([, handler]) => handler as (code: number | null) => void)
        for (const h of exitHandlers) {
          h(0)
        }
      } catch {
        // ignore cleanup errors
      }
    })

    it('spawn 日志不含系统提示词正文，仅 --flag <N chars>（非值 token 保留）', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      try {
        const secret = 'TOP SECRET MODE PROMPT BODY'
        const options = {
          cwd: '/project',
            systemPrompt: secret,
          appendSystemPrompt: `${secret} append`,
        } as unknown as RpcClientOptions
        await new RpcClientCtor(options).start()

        const spawnLines = logSpy.mock.calls
          .map((call) => call.map((part) => String(part)).join(' '))
          .filter((line) => line.includes('[rpc] spawning pi:'))
        expect(spawnLines).toHaveLength(1)
        const line = spawnLines[0]
        // 正文不出现；两个提示词 flag 只记字符数
        expect(line).not.toContain(secret)
        expect(line).toMatch(/--system-prompt <\d+ chars>/)
        expect(line).toMatch(/--append-system-prompt <\d+ chars>/)
        // 非值诊断 token 保留
        expect(line).toContain('--mode rpc')
      } finally {
        logSpy.mockRestore()
      }
    })
  })
});

// ======================================================================
// ← test/rpc-client-start-args-anchor.test.ts
// ======================================================================

describe('rpc-client-start-args-anchor', () => {
  async function startWith(options: RpcClientOptions): Promise<import('../src/infra/pi/rpc-client.js').RpcClient> {
    const { RpcClient } = await import('../src/infra/pi/rpc-client.js')
    const client = new RpcClient({ ...options })
    await client.start()
    return client
  }

  describe('RpcClient start 启动参数锚定（W3 复杂度债务偿还）', () => {
    let consoleWarnSpy: ReturnType<typeof vi.spyOn>

    beforeEach(async () => {
      spawnArgs = []
      spawnEnv = {}
      capturedEnv = null
      procExitHandlers.length = 0
      providerStoreMock.defaultModel = null
      fakeProc.on.mockClear()
      fakeProc.stdin.write.mockClear()
      fakeProc.kill.mockClear()
      consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })

    afterEach(async () => {
      consoleWarnSpy.mockRestore()
      // 触发 exit handler 清理（对齐 rpc-client-preset-args.test.ts afterEach）
      try {
        const exitHandlers = fakeProc.on.mock.calls
          .filter(([event]) => event === 'exit')
          .map(([, handler]) => handler as (code: number | null) => void)
        for (const h of exitHandlers) h(0)
      } catch {
        // ignore cleanup errors
      }
    })

    // ── --model 三态（P1 pi-assumption final gate 语义） ──────────────

    it('M1: options.model 传入 → args 含 --model <options.model>（显式值优先于全局默认）', async () => {
      providerStoreMock.defaultModel = { provider: 'prov', modelId: 'default-mid' }
      await startWith({ cwd: '/project', model: 'custom/model-1' })

      expect(spawnArgs).toContain('--model')
      expect(spawnArgs[spawnArgs.indexOf('--model') + 1]).toBe('custom/model-1')
    })

    it('M2: options.model 未传 + 全局默认存在 → 兜底 --model <provider/modelId>', async () => {
      providerStoreMock.defaultModel = { provider: 'prov', modelId: 'default-mid' }
      await startWith({ cwd: '/project' })

      expect(spawnArgs).toContain('--model')
      expect(spawnArgs[spawnArgs.indexOf('--model') + 1]).toBe('prov/default-mid')
    })

    it('M3: options.model 未传 + 全局默认不存在 → args 不含 --model（空串不拼）', async () => {
      providerStoreMock.defaultModel = null
      await startWith({ cwd: '/project' })

      expect(spawnArgs).not.toContain('--model')
    })

    it('M4: inheritSessionModel=true → 恒不拼 --model（附着恢复路径，options.model 与全局默认兜底都被抑制）', async () => {
      providerStoreMock.defaultModel = { provider: 'prov', modelId: 'default-mid' }
      await startWith({ cwd: '/project', model: 'custom/model-1', inheritSessionModel: true })

      expect(spawnArgs).not.toContain('--model')
    })

    // ── W-RT-6 工具选项互斥冲突（文案逐字节 + 优先级取一） ─────────────

    it('T1: noTools + tools 冲突 → warn 精确文案 + args 按 noTools > tools 取 --no-tools（不抛错）', async () => {
      await startWith({ cwd: '/project', noTools: true, tools: ['read', 'grep'] })

      expect(consoleWarnSpy).toHaveBeenCalledWith(
        '[rpc] conflicting tool options detected, using priority: noTools > tools > excludeTools',
      )
      expect(spawnArgs).toContain('--no-tools')
      expect(spawnArgs).not.toContain('--tools')
    })

    it('T2: tools + excludeTools 冲突 → warn + args 按 tools > excludeTools 取 --tools', async () => {
      await startWith({ cwd: '/project', tools: ['read'], excludeTools: ['bash'] })

      expect(consoleWarnSpy).toHaveBeenCalledWith(
        '[rpc] conflicting tool options detected, using priority: noTools > tools > excludeTools',
      )
      expect(spawnArgs).toContain('--tools')
      expect(spawnArgs[spawnArgs.indexOf('--tools') + 1]).toBe('read')
      expect(spawnArgs).not.toContain('--exclude-tools')
    })

    it('T3: 单选项无冲突 → 不 warn（现状语义）', async () => {
      await startWith({ cwd: '/project', tools: ['read'] })

      expect(consoleWarnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('conflicting tool options'),
      )
    })

    // ── 出站 env 契约（B3 构建器 + D4 观测注入） ──────────────────────

    it('E1: env extras——undefined 键跳过不写、非 undefined 键整体覆盖出站、TAIJI_AGENT_EXT_LOG 恒为 1、PI_CODING_AGENT_DIR 在场', async () => {
      await startWith({
        cwd: '/project',
        env: { GOOD_KEY: 'v1', SKIP_ME: undefined } as unknown as Record<string, string>,
      })

      // undefined extras 键跳过（「undefined=删除」语义不进出站 env）
      expect(spawnEnv.SKIP_ME).toBeUndefined()
      expect('SKIP_ME' in spawnEnv).toBe(false)
      // 非 undefined extras 覆盖出站（extras 在白名单基座之上）
      expect(spawnEnv.GOOD_KEY).toBe('v1')
      // D4/G4 托管环境恒注入（不开放 options.env 覆盖）
      expect(spawnEnv.TAIJI_AGENT_EXT_LOG).toBe('1')
      // pi agent 目录隔离
      expect(spawnEnv.PI_CODING_AGENT_DIR).toBe('/mock/home/.taiji/agent')
      // 白名单基座继承（PATH 来自父 env）
      expect(spawnEnv.PATH).toBe(process.env.PATH)
    })
  })
});

// ======================================================================
// ← src/__tests__/rpc-client-spawn-env.test.ts
// ======================================================================

describe('rpc-client-spawn-env', () => {
  describe('RpcClient 出站 env 契约（U3：deny 剥除 + 基座保全）', () => {
    let client: RpcClient | null = null

    async function startWith(options: { env?: Record<string, string> } = {}): Promise<void> {
      const { RpcClient } = await import('../src/infra/pi/rpc-client.js')
      client = new RpcClient({ cwd: '/project', ...options })
      await client.start()
    }

    beforeEach(() => {
      spawnArgs = []
      capturedEnv = null
      procExitHandlers = []
      // 宿主若在 holder 模式（TAIJI_PI_HOLDER_SOCKET 在场），RpcClient 会走 holder 分支
      // 而不 spawn——本文件测的是 spawn env 契约，必须先清掉该开关再断言。
      vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '')
    })

    afterEach(async () => {
      if (client) {
        try { await client.kill() } catch { /* noop */ }
        client = null
      }
      vi.unstubAllEnvs()
    })

    it('T1: 污染父 env → spawn env 不含 deny 两键，PATH/HOME 基座与 PI_CODING_AGENT_DIR 必备键仍在', async () => {
      vi.stubEnv('TAIJI_AGENT_PACKAGED', '1')
      vi.stubEnv('TAIJI_RUNTIME_TOKEN', 'deadbeef-hex')
      vi.stubEnv('PATH', '/usr/bin:/bin')
      vi.stubEnv('HOME', '/mock/home')

      await startWith({ env: { TAIJI_AGENT_DATA_DIR: '/mock/home/.taiji' } })

      expect(capturedEnv).not.toBeNull()
      const env = capturedEnv!
      // deny 两键：无论从哪条通路进入，出站契约兜底剥除（本案核心修复点）
      expect(env).not.toHaveProperty('TAIJI_AGENT_PACKAGED')
      expect(env).not.toHaveProperty('TAIJI_RUNTIME_TOKEN')
      // R2：白名单过滤后的父 env 基座保全（整体替换语义下 PATH/HOME 丢失即远距离爆炸）
      expect(env.PATH).toBe('/usr/bin:/bin')
      expect(env.HOME).toBe('/mock/home')
      // 必备注入键：pi 子树数据隔离根目录
      expect(env.PI_CODING_AGENT_DIR).toBe('/mock/home/.taiji/agent')
      expect(env.TAIJI_AGENT_DATA_DIR).toBe('/mock/home/.taiji')
    })

    it('T2: 非 deny 的白名单内产品变量仍放行（收尾只剥 deny 清单，不做全量掐断）', async () => {
      vi.stubEnv('TAIJI_AGENT_DEBUG', '1')

      await startWith()

      expect(capturedEnv!.TAIJI_AGENT_DEBUG).toBe('1')
    })

    it('T3: options.env override 覆盖白名单继承值（extras 在基座之上覆盖的既有优先级）', async () => {
      vi.stubEnv('TAIJI_AGENT_DEBUG', '1')

      await startWith({ env: { TAIJI_AGENT_DEBUG: '0' } })

      expect(capturedEnv!.TAIJI_AGENT_DEBUG).toBe('0')
    })

    it('T4: 经 options.env 强塞的 deny 键同样被剥除（deny 兜底位于 extras 之后，不可被调用方复活）', async () => {
      await startWith({ env: { TAIJI_RUNTIME_TOKEN: 'forged-token' } })

      expect(capturedEnv).not.toBeNull()
      expect(capturedEnv).not.toHaveProperty('TAIJI_RUNTIME_TOKEN')
    })

    it('T5: options.env 含 undefined 键时跳过不删（锁定旧实现行为，防吞掉白名单基座 — R2）', async () => {
      vi.stubEnv('PATH', '/usr/bin:/bin')
      vi.stubEnv('TAIJI_AGENT_DEBUG', '1')

      await startWith({
        // 上游若违反 RpcClientOptions.env 类型契约传入 undefined 值：旧行为是跳过该键、
        // 基座继承值原样保留（删除语义属 main 侧 safe-env）；迁移后必须逐字等价。
        env: { TAIJI_AGENT_DEBUG: undefined, PATH: undefined } as unknown as Record<string, string>,
      })

      expect(capturedEnv!.PATH).toBe('/usr/bin:/bin')
      expect(capturedEnv!.TAIJI_AGENT_DEBUG).toBe('1')
    })
  })
});
