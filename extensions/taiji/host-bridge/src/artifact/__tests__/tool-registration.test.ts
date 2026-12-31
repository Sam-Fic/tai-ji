// tool-registration.test.ts —— pi-artifact 四工具注册面 + 宿主门 + 契约形状门（C-ext-05 SDK 契约测试）。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ARTIFACT_FORMATS,
  ARTIFACT_KINDS,
  ARTIFACT_MARKER,
  ARTIFACT_TARGETS,
  PROVIDER_IDS,
} from '@zhushanwen/extension-protocol'
import artifactExtension from '../index.js'

interface RegisteredTool { // oe-exempt:20261223:test:测试夹具接口（单文件局部 mock 形状契约）
  name: string
  label?: string
  exposure?: string
  promptSnippet?: string
  description?: string
  promptGuidelines?: string[]
  parameters: unknown
  execute: (
    id: string,
    params: unknown,
    signal?: undefined,
    onUpdate?: undefined,
    ctx?: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: { reply: unknown } }>
}

interface ArtifactHarness { // oe-exempt:20261223:test:测试夹具接口（单文件局部 mock 形状契约）
  registered: RegisteredTool[]
  selectMock: ReturnType<typeof vi.fn>
  /** taiji GUI 宿主的 rpc ctx 桩（ui.select → selectMock）。 */
  ctx: { mode: 'rpc'; hasUI: true; ui: { select: ReturnType<typeof vi.fn> } }
}

function mountArtifact(): ArtifactHarness {
  const registered: RegisteredTool[] = []
  artifactExtension({
    registerTool: (tool: RegisteredTool) => registered.push(tool),
    on: () => {},
  } as never)
  const selectMock = vi.fn()
  const ctx = { mode: 'rpc' as const, hasUI: true as const, ui: { select: selectMock } }
  return { registered, selectMock, ctx }
}

function toolOf(harness: ArtifactHarness, name: string): RegisteredTool {
  const tool = harness.registered.find((t) => t.name === name)
  expect(tool, `tool ${name} must be registered`).toBeDefined()
  return tool as RegisteredTool
}

const PREV_ENV = process.env.TAIJI_AGENT_EXT_LOG
function setHostEnv(value: string | undefined): void {
  if (value === undefined) delete process.env.TAIJI_AGENT_EXT_LOG
  else process.env.TAIJI_AGENT_EXT_LOG = value
}

const EXPECTED_TOOL_NAMES = [
  'artifact_register',
  'artifact_present',
  'artifact_comments_list',
  'artifact_comment_respond',
]

describe('pi-artifact 工具注册面', () => {
  afterEach(() => {
    setHostEnv(PREV_ENV)
  })

  it('注册 4 个工具，名集与契约动作词表一致且全部 snake_case', () => {
    const { registered } = mountArtifact()
    expect(registered.map((t) => t.name).sort()).toEqual([...EXPECTED_TOOL_NAMES].sort())
    for (const tool of registered) {
      expect(tool.name, `${tool.name} must be snake_case`).toMatch(/^[a-z0-9_]+$/)
    }
  })

  it('全部 exposure=deferred（artifact 低频入口，经 tool_search 激活）', () => {
    const { registered } = mountArtifact()
    for (const tool of registered) {
      expect(tool.exposure, `${tool.name} must be deferred`).toBe('deferred')
    }
  })

  it('每工具 parameters 顶层为 object schema 且带非空 promptSnippet（deferred 工具激活后索引条目）', () => {
    const { registered } = mountArtifact()
    for (const tool of registered) {
      const schema = tool.parameters as Record<string, unknown>
      expect(schema.type, `${tool.name} parameters must be an object schema`).toBe('object')
      expect(schema.properties, `${tool.name} parameters must expose properties`).toBeTypeOf('object')
      expect(tool.promptSnippet, `${tool.name} must carry a promptSnippet`).toMatch(/\S/)
      expect(tool.description, `${tool.name} must carry a description`).toMatch(/\S/)
    }
  })

  it('闭集参数（kind/format/target/providerId）用词表枚举，与协议常量表同源', () => {
    const harness = mountArtifact()
    type JsonSchema = { anyOf?: Array<{ const?: string }>; description?: string; properties?: Record<string, JsonSchema> }
    const literalsOf = (node: JsonSchema | undefined): string[] =>
      (node?.anyOf ?? []).map((v) => v.const ?? '').filter((v) => v !== '')

    const registerProps = (toolOf(harness, 'artifact_register').parameters as JsonSchema).properties ?? {}
    expect(literalsOf(registerProps.kind)).toEqual([...ARTIFACT_KINDS])
    expect(literalsOf(registerProps.format)).toEqual([...ARTIFACT_FORMATS])
    expect(literalsOf(registerProps.target)).toEqual([...ARTIFACT_TARGETS])

    const presentKey = (toolOf(harness, 'artifact_present').parameters as JsonSchema).properties?.key
    expect(literalsOf(presentKey?.properties?.providerId)).toEqual([...PROVIDER_IDS])
  })

  it('每工具带 promptGuidelines（含 deferred 需经 tool_search 激活）', () => {
    const { registered } = mountArtifact()
    for (const tool of registered) {
      expect(tool.promptGuidelines, `${tool.name} must carry promptGuidelines`).toBeInstanceOf(Array)
      expect((tool.promptGuidelines ?? []).join(' '), `${tool.name} guideline must name tool_search`).toContain('tool_search')
    }
  })
})

describe('宿主门（非 taiji GUI 宿主在 select 之前前置拒绝）', () => {
  beforeEach(() => {
    setHostEnv('1')
  })

  afterEach(() => {
    setHostEnv(PREV_ENV)
  })

  it('env 缺失：四个工具全部抛宿主错误（unsupported_capability 显式错误码），select 未被调用', async () => {
    setHostEnv(undefined)
    const harness = mountArtifact()
    for (const name of EXPECTED_TOOL_NAMES) {
      await expect(
        toolOf(harness, name).execute('t1', {}, undefined, undefined, harness.ctx),
      ).rejects.toThrow(`[unsupported_capability] ${name} requires the taiji GUI host`)
    }
    expect(harness.selectMock).not.toHaveBeenCalled()
  })

  it('env=1 但 mode 非 rpc：同样前置拒绝，不进入 select', async () => {
    const harness = mountArtifact()
    await expect(
      toolOf(harness, 'artifact_comments_list').execute('t1', {}, undefined, undefined, {
        ...harness.ctx,
        mode: 'tui',
      }),
    ).rejects.toThrow('[unsupported_capability] artifact_comments_list requires the taiji GUI host')
    expect(harness.selectMock).not.toHaveBeenCalled()
  })
})

describe('marker 通道往返与契约形状门', () => {
  beforeEach(() => {
    setHostEnv('1')
  })

  afterEach(() => {
    setHostEnv(PREV_ENV)
  })

  it('artifact_present：经 ARTIFACT_MARKER select 发出 {action,params} 嵌套载荷并回吐 JSON 应答', async () => {
    const harness = mountArtifact()
    const reply = { ok: true, presented: true }
    harness.selectMock.mockResolvedValue(JSON.stringify(reply))
    const tool = toolOf(harness, 'artifact_present')
    const result = await tool.execute(
      't1',
      { key: { providerId: 'file', artifactId: 'index.html' } },
      undefined,
      undefined,
      harness.ctx,
    )
    expect(harness.selectMock).toHaveBeenCalledTimes(1)
    const [marker, options] = harness.selectMock.mock.calls[0] as [string, [string]]
    expect(marker).toBe(ARTIFACT_MARKER)
    expect(JSON.parse(options[0])).toEqual({
      action: 'present',
      params: { key: { providerId: 'file', artifactId: 'index.html' } },
    })
    expect(JSON.parse(result.content[0].text)).toEqual(reply)
    expect(result.details.reply).toEqual(reply)
  })

  it('非契约形状参数（providerId 不在词表）→ 抛契约错误，select 未被调用', async () => {
    const harness = mountArtifact()
    await expect(
      toolOf(harness, 'artifact_present').execute(
        't1',
        { key: { providerId: 'nope', artifactId: 'a' } },
        undefined,
        undefined,
        harness.ctx,
      ),
    ).rejects.toThrow('不在契约形状内')
    expect(harness.selectMock).not.toHaveBeenCalled()
  })

  it('通道无应答（select resolve undefined）→ 抛 cancelled/channel error', async () => {
    const harness = mountArtifact()
    harness.selectMock.mockResolvedValue(undefined)
    await expect(
      toolOf(harness, 'artifact_comments_list').execute('t1', {}, undefined, undefined, harness.ctx),
    ).rejects.toThrow('cancelled or channel error')
  })
})
