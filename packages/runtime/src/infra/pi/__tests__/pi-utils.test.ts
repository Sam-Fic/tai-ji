/**
 * pi 基础设施纯函数单测合并目标（pi-mcp-probe / argv-redact / config-value-template-parity）。
 */
import { describe, it, expect, vi, beforeAll } from 'vitest'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  mapServerReport,
  parseMcpListOutput,
  runMcpProbe,
  type McpProbeSpawnImpl,
} from '../pi-mcp-probe.js'
import { getConfigDir, getPiAgentDir } from '../pi-paths.js'
import { ARGV_REDACT_MAX, redactArgv, redactArgvLine } from '../argv-redact.js'
import {
  collectConfigValueEnvNames,
  parseConfigValueTemplate,
  resolveConfigValueTemplate,
} from '@zhushanwen/pi-rpc'
import { locatePiCodingAgentDist } from './helpers/pi-semantics-probe.js'
import { convertPiHistory } from '../message-converter.js'
import { formatTurnErrorPresentation } from '@taiji/shared'

// ======================================================================
// ← src/infra/pi/__tests__/pi-mcp-probe.test.ts
// ======================================================================

const FAKE_PI = '/fake/path/to/pi'

/** fake 子进程：只实现 probe 消费的结构（stdout/stderr 事件、error/close、kill）。 */
class FakeChild extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  killSignals: (NodeJS.Signals | number | undefined)[] = []

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal)
    return true
  }
}

interface CapturedCall { // oe-exempt:20261004:framework:spawnImpl 注入缝的测试 fake 调用记录形状（DI 缝断言契约）
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

function makeHarness() {
  const children: FakeChild[] = []
  const calls: CapturedCall[] = []
  const spawnImpl: McpProbeSpawnImpl = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd, env: options.env })
    const child = new FakeChild()
    children.push(child)
    return child
  }
  return { children, calls, spawnImpl }
}

function startProbe(spawnImpl: McpProbeSpawnImpl, timeoutMs?: number): ReturnType<typeof runMcpProbe> {
  return runMcpProbe(timeoutMs === undefined
    ? { piExecutable: FAKE_PI, spawnImpl }
    : { piExecutable: FAKE_PI, spawnImpl, timeoutMs })
}

/**
 * V2 字段集锚定 fixture：pi 1.0.0 cli.js:348-383 条目报告的全部字段（含可选
 * toolExposure/resources/resourceTemplates/error），errors[] 一条，note 一条。
 */
const V2_FULL_OUTPUT = {
  servers: [
    {
      name: 'filesystem',
      scope: 'global',
      source: '/data/agent/mcp.json',
      enabled: true,
      exposure: 'direct',
      transport: 'npx -y @modelcontextprotocol/server-filesystem .',
      state: 'connected',
      tools: ['list_directory', 'read_file', 'write_file'],
      toolExposure: { read_file: 'deferred' },
      resources: 2,
      resourceTemplates: 1,
    },
    {
      name: 'legacy-srv',
      scope: 'global',
      source: '/data/agent/mcp.json',
      enabled: false,
      exposure: 'codemode',
      transport: 'node /path/old.js',
      state: 'disabled',
      tools: [],
    },
    {
      name: 'broken-srv',
      scope: 'global',
      source: '/data/agent/mcp.json',
      enabled: true,
      exposure: 'codemode',
      transport: 'npx -y @modelcontextprotocol/not-exist',
      state: 'failed',
      tools: [],
      error: 'spawn npx ENOENT\n    at ChildProcess.spawn (node:internal/child_process)',
    },
  ],
  errors: ['/data/agent/mcp.json: server "bad name": names may only contain letters, digits, "_" and "-"'],
  note: '/data/.pi/mcp.json is ignored because the project is not trusted.',
}

describe('parseMcpListOutput · 表驱动（V2 字段集锚定 + 分支降级）', () => {
  it('正常输出：三态徽标映射正确，errors/note 原文透传，exitCode 透传', () => {
    const result = parseMcpListOutput(JSON.stringify(V2_FULL_OUTPUT), '', 0)

    expect(result.kind).toBe('ok')
    if (result.kind !== 'ok') return
    expect(result.exitCode).toBe(0)
    expect(result.configErrors).toEqual(V2_FULL_OUTPUT.errors)
    expect(result.note).toBe(V2_FULL_OUTPUT.note)
    expect(result.servers).toEqual([
      {
        name: 'filesystem',
        scope: 'global',
        exposure: 'direct',
        transport: 'npx -y @modelcontextprotocol/server-filesystem .',
        status: {
          kind: 'connected',
          toolsCount: 3,
          toolNames: ['list_directory', 'read_file', 'write_file'],
        },
      },
      {
        name: 'legacy-srv',
        scope: 'global',
        exposure: 'codemode',
        transport: 'node /path/old.js',
        status: { kind: 'disabled' },
      },
      {
        name: 'broken-srv',
        scope: 'global',
        exposure: 'codemode',
        transport: 'npx -y @modelcontextprotocol/not-exist',
        status: {
          kind: 'failed',
          state: 'failed',
          errorDetail: 'spawn npx ENOENT\n    at ChildProcess.spawn (node:internal/child_process)',
        },
      },
    ])
  })

  it('单服务器 error 条目：errorDetail 保留完整多行错误全文（D8 详情入口素材）', () => {
    const output = {
      servers: [V2_FULL_OUTPUT.servers[2]],
      errors: [],
    }
    const result = parseMcpListOutput(JSON.stringify(output), '', 1)
    expect(result.kind).toBe('ok')
    if (result.kind !== 'ok') return
    expect(result.servers).toHaveLength(1)
    expect(result.servers[0].status).toEqual({
      kind: 'failed',
      state: 'failed',
      errorDetail: V2_FULL_OUTPUT.servers[2].error,
    })
  })

  it('非零退出码（有失败服务器）：仍为 ok 结果不抛错，exitCode 原样透出（D3 不阻塞）', () => {
    const result = parseMcpListOutput(JSON.stringify(V2_FULL_OUTPUT), '', 1)
    expect(result.kind).toBe('ok')
    if (result.kind !== 'ok') return
    expect(result.exitCode).toBe(1)
    expect(result.servers.find((entry) => entry.name === 'broken-srv')?.status.kind).toBe('failed')
  })

  it.each([
    { name: 'stdout 非法 JSON', stdout: '{"servers": [ truncated', stderr: '', expectExcerpt: '{"servers": [ truncated' },
    { name: 'stdout 空输出退 stderr 摘要', stdout: '', stderr: 'Unknown mcp command "lst"', expectExcerpt: 'Unknown mcp command "lst"' },
    { name: '顶层形状不符（servers 缺失）', stdout: JSON.stringify({ foo: 1 }), stderr: '', expectExcerpt: '{"foo":1}' },
    { name: 'JSON 标量（非对象）', stdout: '42', stderr: '', expectExcerpt: '42' },
  ])('降级：$name → invalid-output 含原始输出摘要', ({ stdout, stderr, expectExcerpt }) => {
    const result = parseMcpListOutput(stdout, stderr, 0)
    expect(result).toEqual({ kind: 'invalid-output', rawExcerpt: expect.stringContaining(expectExcerpt) })
  })
})

describe('mapServerReport · pi state 枚举映射穷尽表驱动（D8）', () => {
  const base = { scope: 'global', source: '/x', enabled: true, exposure: 'codemode', transport: 'npx x' }

  it.each([
    { state: 'connected', tools: ['a', 'b'], expectStatus: { kind: 'connected', toolsCount: 2, toolNames: ['a', 'b'] } },
    { state: 'needs-auth', tools: [], expectStatus: { kind: 'needs-auth' } },
    { state: 'disabled', tools: [], expectStatus: { kind: 'disabled' } },
    { state: 'failed', tools: [], error: 'connection refused', expectStatus: { kind: 'failed', state: 'failed', errorDetail: 'connection refused' } },
    { state: 'disconnected', tools: [], expectStatus: { kind: 'failed', state: 'disconnected' } },
    { state: 'closed', tools: [], expectStatus: { kind: 'failed', state: 'closed' } },
    { state: 'connecting', tools: [], expectStatus: { kind: 'failed', state: 'connecting' } },
  ])('state=$state → ${expectStatus.kind}', ({ state, tools, error, expectStatus }) => {
    const report = mapServerReport({ ...base, name: 'srv', state, tools, ...(error !== undefined ? { error } : {}) })
    expect(report?.status).toEqual(expectStatus)
  })

  it('未知 state 检查为 failed（不信任外部格式，不编造状态）', () => {
    const report = mapServerReport({ ...base, name: 'srv', state: 'some-future-state', tools: [] })
    expect(report?.status).toEqual({ kind: 'failed', state: 'failed' })
  })

  it.each([
    { name: '非对象条目', raw: 'not-an-object' },
    { name: 'name 缺失', raw: { ...base, state: 'connected', tools: [] } },
    { name: 'name 非字符串', raw: { ...base, name: 42, state: 'connected', tools: [] } },
  ])('非法条目丢弃：$name', ({ raw }) => {
    expect(mapServerReport(raw)).toBeUndefined()
  })

  it('字段缺失按 CLI 默认值兜底（scope=global / exposure=codemode / transport 空串）', () => {
    const report = mapServerReport({ name: 'srv', state: 'disabled' })
    expect(report).toEqual({
      name: 'srv',
      scope: 'global',
      exposure: 'codemode',
      transport: '',
      status: { kind: 'disabled' },
    })
  })
})

describe('runMcpProbe · spawn 通道编排（D3 契约）', () => {
  it('正常路径：args=pi mcp list --json，env 经出站契约构建且 PI_CODING_AGENT_DIR 与会话同源，cwd=数据目录', async () => {
    const harness = makeHarness()
    const promise = startProbe(harness.spawnImpl)
    const child = harness.children[0]
    child.stdout.emit('data', JSON.stringify(V2_FULL_OUTPUT))
    child.emit('close', 0, null)
    const result = await promise

    expect(harness.calls).toHaveLength(1)
    const call = harness.calls[0]
    expect(call.command).toBe(FAKE_PI)
    expect(call.args).toEqual(['mcp', 'list', '--json'])
    // D3 契约②：spawn cwd = taiji 数据目录（非任何会话目录），测试范围恒用户级条目。
    expect(call.cwd).toBe(getConfigDir())
    // D3 契约①：PI_CODING_AGENT_DIR 与会话 spawn 同源（getPiAgentDir SSOT 同值）。
    expect(call.env.PI_CODING_AGENT_DIR).toBe(getPiAgentDir())
    expect(call.env.TAIJI_AGENT_PACKAGED).toBeUndefined()
    expect(call.env.TAIJI_RUNTIME_TOKEN).toBeUndefined()
    expect(result.kind).toBe('ok')
  })

  it('整体墙钟超时：到点 kill 进程，kind=timeout 无任何条目（D3 结构限制：无部分结果）', async () => {
    vi.useFakeTimers()
    try {
      const harness = makeHarness()
      const promise = startProbe(harness.spawnImpl, DEFAULT_PROBE_TIMEOUT_MS)
      const child = harness.children[0]

      vi.advanceTimersByTime(DEFAULT_PROBE_TIMEOUT_MS)
      expect(child.killSignals).toHaveLength(1)

      child.emit('close', null, 'SIGTERM')
      const result = await promise
      expect(result).toEqual({ kind: 'timeout', timeoutMs: DEFAULT_PROBE_TIMEOUT_MS })
    } finally {
      vi.useRealTimers()
    }
  })

  it('超时先于正常退出：kill 后到达的 stdout 不被解析为结果', async () => {
    vi.useFakeTimers()
    try {
      const harness = makeHarness()
      const promise = startProbe(harness.spawnImpl, DEFAULT_PROBE_TIMEOUT_MS)
      const child = harness.children[0]

      vi.advanceTimersByTime(DEFAULT_PROBE_TIMEOUT_MS)
      child.stdout.emit('data', JSON.stringify(V2_FULL_OUTPUT))
      child.emit('close', 1, 'SIGTERM')
      const result = await promise
      expect(result.kind).toBe('timeout')
    } finally {
      vi.useRealTimers()
    }
  })

  it('spawn 系统级错误（error 事件）→ spawn-failed 含错误信息', async () => {
    const harness = makeHarness()
    const promise = startProbe(harness.spawnImpl)
    const child = harness.children[0]
    child.emit('error', new Error('spawn /fake/path/to/pi ENOENT'))
    child.emit('close', null, null)
    const result = await promise

    expect(result).toEqual({
      kind: 'spawn-failed',
      message: expect.stringContaining('ENOENT'),
    })
  })

  it('通道级 stdout 非法 JSON → invalid-output（含原始输出摘要）', async () => {
    const harness = makeHarness()
    const promise = startProbe(harness.spawnImpl)
    const child = harness.children[0]
    child.stdout.emit('data', 'pi-internal panic: not json')
    child.emit('close', 2, null)
    const result = await promise

    expect(result).toEqual({
      kind: 'invalid-output',
      rawExcerpt: expect.stringContaining('pi-internal panic: not json'),
    })
  })

  it('主动取消：cancel() 杀进程，kind=cancelled 无任何条目（D3「取消」按钮——等价于超时到点杀进程的主动形态）', async () => {
    let capturedCancel: (() => boolean) | null = null
    const harness = makeHarness()
    const promise = runMcpProbe({ piExecutable: FAKE_PI, spawnImpl: harness.spawnImpl, onStarted: (cancel) => { capturedCancel = cancel } })
    const child = harness.children[0]

    expect(capturedCancel).not.toBeNull()
    expect(capturedCancel!()).toBe(true)
    expect(child.killSignals).toHaveLength(1)

    child.emit('close', null, 'SIGTERM')
    const result = await promise
    expect(result).toEqual({ kind: 'cancelled' })
  })

  it('取消晚到（进程已自行退出）：kill 返回 false → 结果照常解析，不被标 cancelled', async () => {
    let capturedCancel: (() => boolean) | null = null
    const harness = makeHarness()
    const promise = runMcpProbe({ piExecutable: FAKE_PI, spawnImpl: harness.spawnImpl, onStarted: (cancel) => { capturedCancel = cancel } })
    const child = harness.children[0]

    // kill 桩返回 false = 进程已退出（FakeChild.kill 恒 true，此处以子类覆写模拟晚到窗口）
    child.kill = () => false
    expect(capturedCancel!()).toBe(false)

    child.stdout.emit('data', JSON.stringify(V2_FULL_OUTPUT))
    child.emit('close', 0, null)
    const result = await promise
    expect(result.kind).toBe('ok')
  })
})

// ======================================================================
// ← src/infra/pi/argv-redact.test.ts
// ======================================================================

describe('redactArgv（数组形态；rpc-client spawn 日志）', () => {
  it('值型 flag 的值遮蔽为 <N chars>，非值 token 原样保留', () => {
    const out = redactArgv(['--mode', 'rpc', '--no-extensions', '--system-prompt', 'hello world'])
    expect(out).toBe('--mode rpc --no-extensions --system-prompt <11 chars>')
    expect(out).not.toContain('hello world')
  })

  it('两个提示词 flag 同批遮蔽', () => {
    const out = redactArgv(['--system-prompt', 'aaa', '--append-system-prompt', 'bbbb'])
    expect(out).toBe('--system-prompt <3 chars> --append-system-prompt <4 chars>')
  })

  it('--flag=value 等号形态（防御性覆盖）', () => {
    const out = redactArgv(['--append-system-prompt=abc\ndef'])
    expect(out).toBe('--append-system-prompt <7 chars>')
    expect(out).not.toContain('\n')
  })

  it('值里含 flag 字面量不误伤（按索引遮蔽，非全局替换）', () => {
    const value = 'use --append-system-prompt to append'
    const out = redactArgv(['--system-prompt', value])
    expect(out).toBe(`--system-prompt <${value.length} chars>`)
  })

  it('值本身等于某 flag 名 → 整个值被遮蔽，不被当作 flag', () => {
    const out = redactArgv(['--system-prompt', '--append-system-prompt'])
    expect(out).toBe('--system-prompt <22 chars>')
  })

  it('换行值不注入换行', () => {
    const out = redactArgv(['--system-prompt', 'line1\nline2'])
    expect(out).toBe('--system-prompt <11 chars>')
    expect(out).not.toContain('\n')
  })

  it('长度封顶（超出截断加省略号）', () => {
    expect(redactArgv(['--mode', 'rpc'], 5)).toBe('--mod…')
    expect(redactArgv(['--mode', 'rpc'])).toBe('--mode rpc')
    expect(ARGV_REDACT_MAX).toBeGreaterThan(0)
  })

  it('无值型 flag → 逐字节原样（诊断信息零损失）', () => {
    const args = ['--mode', 'rpc', '--no-extensions', '--approve', '--extension', '/x/y']
    expect(redactArgv(args)).toBe(args.join(' '))
  })
})

describe('redactArgvLine（字符串形态；reap-orphan-pi argv 摘要 → crash log）', () => {
  it('保留诊断 token，遮蔽多 token 提示词值', () => {
    const line = '/opt/pi/pi --mode rpc --no-extensions --approve --system-prompt hello world --no-skills'
    const out = redactArgvLine(line)
    expect(out).toBe(
      '/opt/pi/pi --mode rpc --no-extensions --approve --system-prompt <11 chars> --no-skills',
    )
    expect(out).not.toContain('hello')
    expect(out).not.toContain('world')
  })

  it('两个提示词 flag 同时出现（各自吸收到下一个已知 flag）', () => {
    const line = 'pi --system-prompt aaa bbb --append-system-prompt ccc ddd --thinking high'
    const out = redactArgvLine(line)
    expect(out).toBe('pi --system-prompt <7 chars> --append-system-prompt <7 chars> --thinking high')
  })

  it('换行值归一为单行', () => {
    const out = redactArgvLine('pi --system-prompt line1\nline2 --mode rpc')
    expect(out).toBe('pi --system-prompt <11 chars> --mode rpc')
    expect(out).not.toContain('\n')
  })

  it('等号形态', () => {
    const out = redactArgvLine('pi --append-system-prompt=abc def --mode rpc')
    expect(out).toBe('pi --append-system-prompt <7 chars> --mode rpc')
    expect(out).not.toContain('abc')
  })

  it('值含单横线 markdown 列表不被误判为 flag 边界', () => {
    const out = redactArgvLine('pi --system-prompt - item one - item two --no-skills')
    expect(out).toBe('pi --system-prompt <21 chars> --no-skills')
  })

  it('长度封顶（reap 200 字符窗口）', () => {
    const long = `pi --extension ${'a'.repeat(300)}`
    const out = redactArgvLine(long, 200)
    expect(out.length).toBe(201)
    expect(out.endsWith('…')).toBe(true)
  })

  it('reap 判据 token 不因脱敏丢失（pi 路径 / --mode rpc / --extension 值）', () => {
    const line =
      '/opt/pi/pi --mode rpc --no-extensions --approve --extension /Applications/TaiJi.app/Contents/Resources/extensions/pi-host-internals'
    const out = redactArgvLine(line)
    expect(out).toContain('/opt/pi/pi')
    expect(out).toContain('--mode rpc')
    expect(out).toContain('--extension /Applications/TaiJi.app')
  })
})

// ======================================================================
// ← src/infra/pi/__tests__/config-value-template-parity.test.ts
// ======================================================================

/** pi resolve-config-value.js 的消费面（动态 import 的 dist 模块按结构声明）。 */
type PiConfigValueModule = {
  getConfigValueEnvVarNames(config: string): string[]
  resolveConfigValue(config: string, env?: Record<string, string>): string | undefined
}

let pi: PiConfigValueModule

beforeAll(async () => {
  const dist = locatePiCodingAgentDist()
  if (dist === null) throw new Error('pi-coding-agent dist not found — cannot run the config-value parity check')
  pi = (await import(pathToFileURL(join(dist, 'core', 'resolve-config-value.js')).href)) as PiConfigValueModule
})

/** 语料覆盖 pi parseConfigValueTemplate 的每条分支：裸引用 / 花括号 / 合法与非法名 / 转义对 / 缺结束花括号 / 孤立 $。 */
const CORPUS: readonly string[] = [
  'sk-plain-key',
  '',
  '$PINST_PARITY_A',
  'prefix-$PINST_PARITY_A-suffix',
  '${PINST_PARITY_A}',
  'a${PINST_PARITY_A}b$PINST_PARITY_B',
  '$PINST_PARITY_A$PINST_PARITY_A',
  '$PINST_PARITY_A$!',
  '$$PINST_PARITY_A',
  'a$$b$!c',
  '${1BAD}',
  '${A-B}',
  '${PINST_PARITY_A',
  'tail$',
  '$}',
  '$PINST_PARITY_A.B-C',
  '!cat $PINST_PARITY_A',
  '${ PINST_PARITY_A }',
  '$pinst_parity_lower',
]

const ENV: Record<string, string> = {
  PINST_PARITY_A: 'va',
  PINST_PARITY_B: 'vb',
  pinst_parity_lower: 'vl',
}

describe('配置值模板语法：taiji 解析器对拍 pi resolve-config-value.js', () => {
  it('引用名集合逐输入一致（getConfigValueEnvVarNames）', () => {
    for (const template of CORPUS) {
      expect(collectConfigValueEnvNames(template), template).toEqual(pi.getConfigValueEnvVarNames(template))
    }
  })

  it('展开结果逐输入一致（全部引用有值 / 全部引用缺失两轮）', () => {
    // command 形态不进展开对拍：pi 的 resolveConfigValue 对它会真的执行 shell 命令
    for (const template of CORPUS.filter(t => !t.startsWith('!'))) {
      const ours = (env: Record<string, string>) => resolveConfigValueTemplate(parseConfigValueTemplate(template), n => env[n])
      expect(ours(ENV), template).toBe(pi.resolveConfigValue(template, ENV))
      // 空环境下 pi 会回落 process.env；语料里的变量名带专有前缀，进程环境里必然没有
      expect(ours({}), template).toBe(pi.resolveConfigValue(template, {}))
    }
  })

  it('command 形态：两侧都不产出引用名，taiji 侧不执行命令', () => {
    expect(collectConfigValueEnvNames('!echo should-not-run')).toEqual([])
    expect(pi.getConfigValueEnvVarNames('!echo should-not-run')).toEqual([])
  })
})

// ── 以下用例自独立测试文件并簇（test-growth files 棘轮；断言内容原样保留，仅包一层 describe 隔离顶层 hooks）──
describe("convertPiHistory 失败回合重放（原独立文件并簇）", () => {
// 真机捕获的 pi 凭据缺失原文（agg-error-presentation 剧本 V4 逐字形态）
const VIRTUAL_ROUTE_RAW =
  'Virtual model aggregation/agg-err-route routed to mockllm/ep-cred-a, which has no credentials.'

/** pi session JSONL 失败回合 assistant 条目的 message 体形态（agent.js handleRunFailure 产物）。 */
function failureMessageRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: '' }],
    api: 'openai-completions',
    provider: 'aggregation',
    model: 'agg-err-route',
    usage: { input: 0, output: 0 },
    stopReason: 'error',
    errorMessage: VIRTUAL_ROUTE_RAW,
    timestamp: 1762000000000,
    ...overrides,
  }
}

describe('convertPiHistory 失败回合条目重放', () => {
  it('stopReason=error 条目产出 status=error + 映射错误文本（live 与重放同文本）', () => {
    const messages = convertPiHistory([failureMessageRecord()])
    expect(messages).toHaveLength(1)
    const m = messages[0]
    expect(m?.role).toBe('assistant')
    expect(m?.status).toBe('error')
    // TextRow error 独立行（block-text-error）的驱动字段：非空结构化文案
    expect(m?.error).toBe(formatTurnErrorPresentation(VIRTUAL_ROUTE_RAW))
    expect(m?.error).toContain('凭据缺失或已失效')
  })

  it('正常 assistant 条目（stopReason=stop）保持 complete、无 error 字段', () => {
    const messages = convertPiHistory([failureMessageRecord({ stopReason: 'stop', errorMessage: undefined })])
    expect(messages).toHaveLength(1)
    expect(messages[0]?.status).toBe('complete')
    expect(messages[0]?.error).toBeUndefined()
  })

  it('user/assistant 混合序列：失败条目不影响相邻消息派生', () => {
    const user = { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1762000000000 }
    const messages = convertPiHistory([user, failureMessageRecord()])
    expect(messages).toHaveLength(2)
    expect(messages[0]?.role).toBe('user')
    expect(messages[0]?.status).toBe('complete')
    expect(messages[1]?.status).toBe('error')
    expect(messages[1]?.error).toBe(formatTurnErrorPresentation(VIRTUAL_ROUTE_RAW))
  })
})
})
