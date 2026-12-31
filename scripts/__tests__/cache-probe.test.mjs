// trellis-case:case-b-cache-probe-01
// cache-probe（scripts/perf-probes/cache-probe，W2 移出 extensions/）指纹纯函数 + 状态机断言。
// 合并自原 extensions/universal/cache-probe/src/__tests__/{fingerprint,state-machine}.test.ts；
// 内联 toErrorMessage / isRecord 行为等价由本文件覆盖（源码不含 @zhushanwen/pi-ext-kit import）。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { buildProbeEntry, extractSystem, hashOf, sentToolsOf } from '../perf-probes/cache-probe/src/fingerprint.ts'
import cacheProbe from '../perf-probes/cache-probe/src/index.ts'

const PROBE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'perf-probes', 'cache-probe')

const HASH_HEX_LEN = 16

const fp = (over = {}) => ({
  spFull: 'a'.repeat(HASH_HEX_LEN),
  toolsSent: 'b'.repeat(HASH_HEX_LEN),
  contextFiles: 'c'.repeat(HASH_HEX_LEN),
  skills: 'd'.repeat(HASH_HEX_LEN),
  toolsList: 'e'.repeat(HASH_HEX_LEN),
  toolsReg: 'f'.repeat(HASH_HEX_LEN),
  append: '0'.repeat(HASH_HEX_LEN),
  guidelines: '1'.repeat(HASH_HEX_LEN),
  customPrompt: '2'.repeat(HASH_HEX_LEN),
  ...over,
})

describe('cache-probe 自包含（移出 extensions 后不依赖 workspace 包解析）', () => {
  it('源码不含 @zhushanwen/pi-ext-kit import（toErrorMessage / isRecord 已内联）', () => {
    for (const rel of ['src/index.ts', 'src/fingerprint.ts']) {
      const src = readFileSync(join(PROBE_DIR, rel), 'utf-8')
      expect(src).not.toContain('@zhushanwen/pi-ext-kit')
      expect(src).not.toMatch(/from\s+["']@zhushanwen\//)
    }
  })

  it('内联 toErrorMessage / isRecord 行为等价（异常路径 + 畸形 payload）', async () => {
    // toErrorMessage：Error → message；非 Error → String(e)（经 handler 异常路径观测）
    const handlers = {}
    const entries = []
    const pi = {
      on: vi.fn((type, handler) => {
        handlers[type] = handler
      }),
      appendEntry: vi.fn((customType, data) => {
        entries.push({ customType, data })
        return String(entries.length)
      }),
      getAllTools: vi.fn(() => {
        throw new Error('injected')
      }),
    }
    cacheProbe(pi)
    await handlers.before_agent_start({
      type: 'before_agent_start',
      systemPrompt: 's',
      systemPromptOptions: options(),
    })
    expect(entries[0].data.error).toBe('injected')

    // isRecord：非对象值（null / string / 数组）走 null 分支不抛
    expect(extractSystem(null)).toBeNull()
    expect(extractSystem('str')).toBeNull()
    expect(extractSystem([])).toBeNull()
    expect(sentToolsOf(null)).toBeNull()
  })
})

describe('hashOf（stable stringify 语义经公有面断言）', () => {
  it('hash 为 16 hex 字符且同输入同输出', () => {
    const h = hashOf({ a: 1 })
    expect(h).toMatch(new RegExp(`^[0-9a-f]{${HASH_HEX_LEN}}$`))
    expect(hashOf({ a: 1 })).toBe(h)
    expect(hashOf({ b: 1 })).not.toBe(h)
  })

  it('key 顺序不影响 hash（防假变化的核心保证，嵌套对象同）', () => {
    expect(hashOf({ a: 1, b: 2 })).toBe(hashOf({ b: 2, a: 1 }))
    expect(hashOf({ a: 1, b: { d: 4, c: 3 } })).toBe(hashOf({ b: { c: 3, d: 4 }, a: 1 }))
  })

  it('undefined 归一为 null（与显式 null 同 hash）', () => {
    expect(hashOf(undefined)).toBe(hashOf(null))
    expect(hashOf({ x: undefined })).toBe(hashOf({ x: null }))
  })

  it('数组保序、原始值类型不混淆', () => {
    expect(hashOf([2, 1])).not.toBe(hashOf([1, 2]))
    expect(hashOf('3')).not.toBe(hashOf(3))
  })
})

describe('extractSystem（payload 三口径）', () => {
  it('OpenAI 兼容：messages 内 role=system', () => {
    expect(extractSystem({ messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }] })).toEqual([
      { role: 'system', content: 's' },
    ])
  })

  it('OpenAI 兼容：role=developer（pi useDeveloperRole 分支，实测命中）', () => {
    expect(extractSystem({ messages: [{ role: 'developer', content: 's' }] })).toEqual([
      { role: 'developer', content: 's' },
    ])
  })

  it('Anthropic：顶层 system 数组', () => {
    expect(extractSystem({ system: [{ type: 'text', text: 's' }], messages: [] })).toEqual([
      { type: 'text', text: 's' },
    ])
  })

  it('Google 实装形态：string systemInstruction 不提取（已知失明行为锁，README 已知限制）', () => {
    expect(extractSystem({ systemInstruction: 'You are an agent.', messages: [] })).toBeNull()
  })

  it('无 system 内容返回 null', () => {
    expect(extractSystem({ messages: [{ role: 'user', content: 'u' }] })).toBeNull()
  })
})

describe('sentToolsOf', () => {
  it('有 tools 返回数组，缺失返回 null', () => {
    expect(sentToolsOf({ tools: [{ name: 'read' }] })).toEqual([{ name: 'read' }])
    expect(sentToolsOf({})).toBeNull()
  })
})

describe('buildProbeEntry（diff 语义经 changed 数组断言）', () => {
  it('diff 只报变化项（changed 数组 + 增量 h）', () => {
    const e = buildProbeEntry(
      fp({ contextFiles: 'x'.repeat(HASH_HEX_LEN), skills: 'y'.repeat(HASH_HEX_LEN) }),
      fp(),
      { seq: 3, needsBaseline: false, startReason: null, cwd: '/w' },
    )
    expect(e?.changed).toEqual(['contextFiles', 'skills'])
    expect(e?.h).toEqual({
      contextFiles: 'x'.repeat(HASH_HEX_LEN),
      skills: 'y'.repeat(HASH_HEX_LEN),
    })
  })

  it('baseline：全量 hash + changed ["*"] + cwd + startReason', () => {
    const cur = fp()
    const e = buildProbeEntry(cur, null, { seq: 1, needsBaseline: true, startReason: 'startup', cwd: '/w' })
    expect(e).toEqual({
      v: 2,
      seq: 1,
      baseline: true,
      startReason: 'startup',
      cwd: '/w',
      changed: ['*'],
      h: cur,
    })
  })

  it('normal：只存变化项（增量），不带 cwd', () => {
    const last = fp()
    const cur = fp({ contextFiles: 'x'.repeat(HASH_HEX_LEN) })
    const e = buildProbeEntry(cur, last, { seq: 3, needsBaseline: false, startReason: null, cwd: '/w' })
    expect(e).toEqual({
      v: 2,
      seq: 3,
      changed: ['contextFiles'],
      h: { contextFiles: 'x'.repeat(HASH_HEX_LEN) },
    })
  })

  it('无变化返回 null（不写 entry）', () => {
    expect(buildProbeEntry(fp(), fp(), { seq: 2, needsBaseline: false, startReason: null, cwd: '/w' })).toBeNull()
  })
})

// ── 状态机（原 state-machine.test.ts）──

function options(over = {}) {
  return {
    cwd: '/w',
    contextFiles: [{ path: '/w/AGENTS.md', content: 'base' }],
    skills: [{ name: 's1' }],
    selectedTools: ['read'],
    toolSnippets: { read: 'r' },
    appendSystemPrompt: 'append',
    promptGuidelines: ['g'],
    customPrompt: undefined,
    ...over,
  }
}

function payload(systemContent = 'sys') {
  return {
    model: 'm',
    messages: [{ role: 'developer', content: systemContent }, { role: 'user', content: 'u' }],
    tools: [{ name: 'read', description: 'd', parameters: { type: 'object' } }],
  }
}

function createMockPi() {
  const handlers = {}
  const entries = []
  const getAllTools = vi.fn(() => [
    { name: 'read', description: 'd', parameters: { type: 'object' }, promptGuidelines: undefined },
  ])
  const pi = {
    on: vi.fn((type, handler) => {
      handlers[type] = handler
    }),
    appendEntry: vi.fn((customType, data) => {
      entries.push({ customType, data })
      return String(entries.length)
    }),
    getAllTools,
  }
  return { pi, handlers, entries, getAllTools }
}

async function runTurn(setup, opts, payloadArg = payload()) {
  await setup.handlers.before_agent_start({ type: 'before_agent_start', systemPrompt: 's', systemPromptOptions: opts })
  await setup.handlers.before_provider_request({ type: 'before_provider_request', payload: payloadArg })
}

describe('cache-probe 状态机（SDK 契约）', () => {
  let setup
  beforeEach(() => {
    setup = createMockPi()
    cacheProbe(setup.pi)
  })

  it('注册 4 个事件 handler，不注册 tool / 不发消息（零行为影响）', () => {
    expect(setup.handlers.session_start).toBeDefined()
    expect(setup.handlers.before_agent_start).toBeDefined()
    expect(setup.handlers.before_provider_request).toBeDefined()
    expect(setup.handlers.agent_end).toBeDefined()
  })

  it('进程首笔请求写 baseline（v2、全量 9 key、16 hex、cwd、startReason）', async () => {
    await setup.handlers.session_start({ type: 'session_start', reason: 'startup' })
    await runTurn(setup, options())
    expect(setup.entries).toHaveLength(1)
    const e = setup.entries[0]
    expect(e.customType).toBe('cache-probe')
    expect(e.data).toMatchObject({ v: 2, seq: 1, baseline: true, startReason: 'startup', cwd: '/w', changed: ['*'] })
    const h = e.data.h
    expect(Object.keys(h).sort()).toEqual(
      ['append', 'contextFiles', 'customPrompt', 'guidelines', 'skills', 'spFull', 'toolsList', 'toolsReg', 'toolsSent'].sort(),
    )
    expect(Object.values(h).every((v) => /^[0-9a-f]{16}$/.test(v))).toBe(true)
  })

  it('同状态连续 turn 不写 entry；变化只写增量 entry（省数据量的核心）', async () => {
    await setup.handlers.session_start({ type: 'session_start', reason: 'startup' })
    await runTurn(setup, options())
    await runTurn(setup, options())
    await runTurn(setup, options())
    expect(setup.entries).toHaveLength(1)
    await runTurn(setup, options({ contextFiles: [{ path: '/w/AGENTS.md', content: 'changed' }] }))
    expect(setup.entries).toHaveLength(2)
    expect(setup.entries[1].data).toMatchObject({ v: 2, seq: 4, changed: ['contextFiles'] })
    expect(Object.keys(setup.entries[1].data.h)).toEqual(['contextFiles'])
  })

  it('payload 侧变化（spFull）单独可检测（extension 链注入场景）', async () => {
    await setup.handlers.session_start({ type: 'session_start', reason: 'startup' })
    await runTurn(setup, options(), payload('sys-1'))
    await runTurn(setup, options(), payload('sys-2'))
    expect(setup.entries).toHaveLength(2)
    expect(setup.entries[1].data.changed).toEqual(['spFull'])
  })

  it('agent_end 后 pending 被丢弃：无 turn 上下文的 provider 请求不写 entry', async () => {
    await setup.handlers.session_start({ type: 'session_start', reason: 'startup' })
    await runTurn(setup, options())
    await setup.handlers.before_agent_start({ type: 'before_agent_start', systemPrompt: 's', systemPromptOptions: options() })
    await setup.handlers.agent_end({ type: 'agent_end' })
    await setup.handlers.before_provider_request({ type: 'before_provider_request', payload: payload() })
    expect(setup.entries).toHaveLength(1)
  })

  it('session_start 重置：跨进程写新 baseline', async () => {
    await setup.handlers.session_start({ type: 'session_start', reason: 'startup' })
    await runTurn(setup, options())
    await setup.handlers.session_start({ type: 'session_start', reason: 'startup' })
    await runTurn(setup, options())
    expect(setup.entries).toHaveLength(2)
    expect(setup.entries[1].data.baseline).toBe(true)
  })

  it('handler 异常写 error entry 且下一 turn 恢复 baseline', async () => {
    await setup.handlers.session_start({ type: 'session_start', reason: 'startup' })
    setup.getAllTools.mockImplementationOnce(() => {
      throw new Error('injected')
    })
    await setup.handlers.before_agent_start({ type: 'before_agent_start', systemPrompt: 's', systemPromptOptions: options() })
    await setup.handlers.before_provider_request({ type: 'before_provider_request', payload: payload() })
    expect(setup.entries).toHaveLength(1)
    expect(setup.entries[0].data).toMatchObject({ v: 2, seq: 1, error: 'injected' })
    await runTurn(setup, options())
    expect(setup.entries).toHaveLength(2)
    expect(setup.entries[1].data.baseline).toBe(true)
  })

  it('appendEntry 失败不崩（stderr 诊断吞掉）', async () => {
    setup.pi.appendEntry.mockImplementation(() => {
      throw new Error('disk full')
    })
    await setup.handlers.session_start({ type: 'session_start', reason: 'startup' })
    await expect(runTurn(setup, options())).resolves.toBeUndefined()
  })
})
