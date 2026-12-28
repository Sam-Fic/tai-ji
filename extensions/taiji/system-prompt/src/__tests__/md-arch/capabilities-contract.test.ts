import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('@zhushanwen/pi-extension-logger', () => ({
  getLogger: () => loggerMock,
  createLogger: () => loggerMock,
}))

import { readFileSync, readdirSync, statSync } from 'node:fs'
import createExtension from '../../index'
import type { ExtensionAPI, BeforeAgentStartEvent } from '@earendil-works/pi-coding-agent'

vi.mock('node:fs', () => ({
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
  statSync: vi.fn(),
}))

const CAP_HEADER = '# TaiJi capabilities'
const DATA_DIR = '/taiji-test/data'
const GLOBAL_DIR = '/taiji-test/global-agents'
const ENV_KEYS = ['TAIJI_AGENT_DATA_DIR', 'TAIJI_GLOBAL_AGENTS_DIR', 'PI_CODING_AGENT_DIR'] as const
const savedEnv: Record<string, string | undefined> = {}

function setupFs(): void {
  vi.mocked(readdirSync).mockImplementation(() => {
    throw new Error('ENOENT: no global agents dir')
  })
  vi.mocked(statSync).mockImplementation(() => {
    throw new Error('ENOENT: no config file')
  })
  vi.mocked(readFileSync).mockImplementation(() => {
    throw new Error('ENOENT: no config file')
  })
}

function capabilitySection(): string {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const pi = {
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(event, handler)
    },
  } as unknown as ExtensionAPI
  createExtension(pi)
  const event = {
    type: 'before_agent_start',
    prompt: 'hi',
    systemPrompt: 'BASE',
  } as unknown as BeforeAgentStartEvent
  const result = handlers.get('before_agent_start')!(event, undefined) as
    | { systemPrompt?: string }
    | undefined
  const prompt = result?.systemPrompt ?? ''
  const i = prompt.indexOf(CAP_HEADER)
  if (i < 0) throw new Error('capability section missing from system prompt')
  return prompt.slice(i)
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  process.env.TAIJI_AGENT_DATA_DIR = DATA_DIR
  process.env.TAIJI_GLOBAL_AGENTS_DIR = GLOBAL_DIR
  delete process.env.PI_CODING_AGENT_DIR
  setupFs()
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

describe('capabilities 段：文件引用格式约定', () => {
  it('含 header 锚', () => {
    expect(capabilitySection().startsWith(CAP_HEADER)).toBe(true)
  })

  it('声明文件引用格式 [name](path#L24-L30)', () => {
    const section = capabilitySection()
    expect(section).toMatch(/\[[^\]\n]+\]\(<?[^)>\n]*#L\d+(?:-L\d+)?>?\)/)
  })

  it('声明外部网页优先 Markdown 链接且裸 URL 仍须正确渲染', () => {
    const section = capabilitySection()
    expect(section).toMatch(/\[[^\]\n]+\]\(https?:\/\/[^)\n]+\)/)
    expect(section).toMatch(/bare URL|naked URL/i)
    expect(section).toMatch(/still render|render correctly/i)
  })

  it('声明含空格路径用 <> 包裹', () => {
    const section = capabilitySection()
    expect(section).toMatch(/\]\(<[^>\n]*\s[^>\n]*>\)/)
  })

  it('声明反引号路径仍自动链接', () => {
    const section = capabilitySection()
    expect(section).toMatch(/backtick/i)
    expect(section).toMatch(/auto-?link/i)
  })
})

describe('capabilities 段：不要求模型回避合法输入', () => {
  it('不出现「避免使用 **URL**」类约束', () => {
    const section = capabilitySection()
    expect(section).not.toMatch(/(avoid|do not|don't|never)[^.\n]{0,80}\*\*[^.\n]{0,40}\*\*/i)
    expect(section).not.toMatch(/(avoid|do not|don't|never)[^.\n]{0,80}(bold|emphasis)[^.\n]{0,40}(url|link)/i)
  })

  it('不出现「避免中文标点」类约束', () => {
    const section = capabilitySection()
    expect(section).not.toMatch(
      /(avoid|do not|don't|never)[^.\n]{0,80}(chinese punctuation|中文标点|fullwidth punctuation)/i,
    )
  })
})

describe('capabilities 段：不承诺未实现能力', () => {
  it('不承诺 path:line 形态可点击', () => {
    const section = capabilitySection()
    expect(section).not.toMatch(/path:line/i)
    const claim = section.match(/:\d+[^.\n]{0,40}(clickable|click)/i)
    if (claim) expect(claim[0]).toMatch(/\bnot\b|n't/i)
  })
})
