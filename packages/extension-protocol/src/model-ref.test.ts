// model-ref 判据单源测试（mock 型纯逻辑，零 IO）。
// 覆盖：parseModelRef 白名单后缀剥离 / 多斜杠 id / 非白名单冒号保形（ollama tag）；
// isPureModelRef 四判据（provider 段非空、id 段非空、无空白、无 :level 白名单后缀）。

import { describe, expect, it } from 'vitest'

import { isPureModelRef, parseModelRef } from './model-ref'

const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const opts = { allowedThinkingLevels: LEVELS }

describe('parseModelRef（语法单点，无损）', () => {
  it('两段引用：provider/id 切分', () => {
    expect(parseModelRef('mockllm/mock-fast', opts)).toEqual({
      input: 'mockllm/mock-fast',
      ref: 'mockllm/mock-fast',
      provider: 'mockllm',
      id: 'mock-fast',
    })
  })

  it('多斜杠 id：第一个 / 切分，其余属 id（网关型 modelId 放行，B-1）', () => {
    const parsed = parseModelRef('openrouter/anthropic/claude-x', opts)
    expect(parsed).toMatchObject({ ref: 'openrouter/anthropic/claude-x', provider: 'openrouter', id: 'anthropic/claude-x' })
    expect(parsed.thinkingLevel).toBeUndefined()
  })

  it('白名单 :level 后缀剥离并随串返回；非白名单冒号仍属 id（ollama tag）', () => {
    expect(parseModelRef('a/b:high', opts)).toMatchObject({ ref: 'a/b', thinkingLevel: 'high' })
    expect(parseModelRef('ollama/llama3:8b', opts)).toMatchObject({ ref: 'ollama/llama3:8b', id: 'llama3:8b' })
  })

  it('无斜杠 / 首位斜杠 → provider/id 均空串（不切分；形态判定交给 isPureModelRef）', () => {
    expect(parseModelRef('m', opts)).toMatchObject({ provider: '', id: '' })
    expect(parseModelRef('/m', opts)).toMatchObject({ provider: '', id: '' })
  })

  it('空白名单不退化成「剥掉末尾冒号」', () => {
    const parsed = parseModelRef('a/b:', { allowedThinkingLevels: [] })
    expect(parsed).toMatchObject({ ref: 'a/b:', id: 'b:' })
    expect(parsed.thinkingLevel).toBeUndefined()
  })
})

describe('isPureModelRef（纯 provider/modelId 引用判据，无 :level 后缀）', () => {
  it('放行：两段 / 多斜杠 id / ollama tag / 尾部非白名单冒号', () => {
    expect(isPureModelRef('p/m', opts)).toBe(true)
    expect(isPureModelRef('openrouter/anthropic/claude-x', opts)).toBe(true)
    expect(isPureModelRef('ollama/llama3:8b', opts)).toBe(true)
    expect(isPureModelRef('a/b:high:not-a-level', opts)).toBe(true)
  })

  it('拒绝：:level 白名单后缀 / 缺 provider 段 / 空 id 段 / 无斜杠 / 含空白', () => {
    expect(isPureModelRef('a/b:high', opts)).toBe(false)
    expect(isPureModelRef('/m', opts)).toBe(false)
    expect(isPureModelRef('a/', opts)).toBe(false)
    expect(isPureModelRef('m', opts)).toBe(false)
    expect(isPureModelRef('a b/c', opts)).toBe(false)
    expect(isPureModelRef('a/b c', opts)).toBe(false)
    expect(isPureModelRef(' a/b', opts)).toBe(false)
    expect(isPureModelRef('a/b\n', opts)).toBe(false)
    expect(isPureModelRef('', opts)).toBe(false)
  })
})
