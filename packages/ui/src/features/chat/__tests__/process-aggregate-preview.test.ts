/** 悬停预览有界性回归：小 fixture 同步断言，不测时延 / 吞吐水位。 */
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import type { ToolCall } from '@taiji/shared'
import AggregateHoverCard from '../process-aggregate/AggregateHoverCard.vue'
import {
  toolArgPreviewText,
  toolArgSummaryText,
  toolOutputPreviewText,
} from '../process-aggregate/tool-arg-summary'

const PREVIEW_TEXT_LIMIT = 500
const JSON_TEXT_LIMIT = 800
const OUTPUT_LINE_LIMIT = 8
const LONG_TEXT_LENGTH = 2000
const LONG_FIELD_REPEAT_COUNT = 500
const DEEP_OBJECT_LAYERS = 10
const JSON_LIST_ITEM_COUNT = 50
const JSON_LIST_TEXT_LENGTH = 100
const WIDE_OBJECT_KEY_COUNT = 50
const OUTPUT_LINE_COUNT = 12

function makeTool(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id: 'tool-1',
    toolName: 'bash',
    input: { command: 'echo ok' },
    status: 'completed',
    startTime: 1000,
    endTime: 1001,
    ...overrides,
  }
}

describe('toolOutputPreviewText', () => {
  it('超长单行截断，保留前缀且不超过单行预算', () => {
    const raw = `${'x'.repeat(LONG_TEXT_LENGTH)}TAIL`
    const preview = toolOutputPreviewText(raw)
    expect(preview).toHaveLength(PREVIEW_TEXT_LIMIT)
    expect(preview).toBe(`${'x'.repeat(PREVIEW_TEXT_LIMIT - 1)}…`)
    expect(preview).not.toContain('TAIL')
  })

  it('单行截断不切断 emoji 的 UTF-16 代理对', () => {
    const raw = `${'x'.repeat(PREVIEW_TEXT_LIMIT - 2)}😀TAIL`
    expect(toolOutputPreviewText(raw)).toBe(`${'x'.repeat(PREVIEW_TEXT_LIMIT - 2)}…`)
  })

  it('超过 8 行只消费前 8 行，不把尾行带进预览', () => {
    const preview = toolOutputPreviewText(Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n'))
    expect(preview.split('\n')).toHaveLength(OUTPUT_LINE_LIMIT)
    expect(preview.endsWith('line-8')).toBe(true)
    expect(preview).not.toContain('line-9')
    expect(preview).not.toContain('line-20')
  })

  it('未超限文本与末尾换行保持原样', () => {
    expect(toolOutputPreviewText('a\nb\n')).toBe('a\nb\n')
    expect(toolOutputPreviewText('')).toBe('')
  })
})

describe('toolArgPreviewText', () => {
  it('命名字段截断，但完整参数通道仍返回全文', () => {
    const command = `${'echo '.repeat(LONG_FIELD_REPEAT_COUNT)}END`
    const preview = toolArgPreviewText({ command })
    expect(preview).toHaveLength(PREVIEW_TEXT_LIMIT)
    expect(preview.endsWith('…')).toBe(true)
    expect(preview).not.toContain('END')
    expect(toolArgSummaryText({ command })).toBe(command)
  })

  it('命名字段截断不切断 emoji，完整参数通道保留原文', () => {
    const command = `${'x'.repeat(PREVIEW_TEXT_LIMIT - 2)}😀TAIL`
    expect(toolArgPreviewText({ command })).toBe(`${'x'.repeat(PREVIEW_TEXT_LIMIT - 2)}…`)
    expect(toolArgSummaryText({ command })).toBe(command)
  })

  it('命名字段 getter 抛错时安全降级为空串', () => {
    const input = {
      get command(): string { throw new Error('unreadable command') },
      path: 'fallback',
    }
    expect(toolArgPreviewText(input)).toBe('')
  })

  it('嵌套大 object 同时受深度、节点与字符预算约束', () => {
    let nested: unknown = 'leaf'
    for (let i = 0; i < DEEP_OBJECT_LAYERS; i += 1) nested = { child: nested }
    const input = {
      first: 'visible',
      nested,
      list: Array.from({ length: JSON_LIST_ITEM_COUNT }, (_, i) => ({ index: i, text: 'x'.repeat(JSON_LIST_TEXT_LENGTH) })),
    }
    const preview = toolArgPreviewText(input)
    expect(preview.length).toBeLessThanOrEqual(JSON_TEXT_LIMIT)
    expect(preview).toContain('"first":"visible"')
    expect(preview).toContain('[Truncated]')
    expect(preview).toMatch(/…\}?$/)
    expect(toolArgSummaryText(input)).toBe(JSON.stringify(input))
  })

  it('object 内超长字符串在字符预算处停止', () => {
    const preview = toolArgPreviewText({ payload: 'x'.repeat(LONG_TEXT_LENGTH) })
    expect(preview).toHaveLength(JSON_TEXT_LIMIT)
    expect(preview).toContain('"payload":"')
    expect(preview.endsWith('…')).toBe(true)
  })

  it('object 恰好写满预算后替换末字符时不切断 emoji', () => {
    const prefix = '{"payload":"'
    const repeated = 'x'.repeat(JSON_TEXT_LIMIT - prefix.length - 2)
    const preview = toolArgPreviewText({ payload: `${repeated}😀TAIL` })
    expect(preview).toBe(`${prefix}${repeated}…`)
    expect(preview).toHaveLength(JSON_TEXT_LIMIT - 1)
  })

  it('宽 object 在节点预算处停止，不为尾字段分配预览文本', () => {
    const input = Object.fromEntries(Array.from({ length: WIDE_OBJECT_KEY_COUNT }, (_, i) => [`key-${i}`, `value-${i}`]))
    const preview = toolArgPreviewText(input)
    expect(preview.length).toBeLessThanOrEqual(JSON_TEXT_LIMIT)
    expect(preview).toContain('"key-0":"value-0"')
    expect(preview).not.toContain('key-49')
    expect(preview).toMatch(/…\}?$/)
  })

  it('循环引用安全降级，不递归失控', () => {
    const input: Record<string, unknown> = { name: 'root' }
    input.self = input
    expect(toolArgPreviewText(input)).toBe('{"name":"root","self":"[Truncated]"}')
  })

  it('不调用对象 toJSON，getter 抛错时安全降级为空串', () => {
    const input = {
      visible: 'ok',
      toJSON() { throw new Error('must not stringify complete input') },
    }
    expect(toolArgPreviewText(input)).toContain('"visible":"ok"')
    const throwing = { get broken(): unknown { throw new Error('unreadable') } }
    expect(toolArgPreviewText(throwing)).toBe('')
  })
})

describe('AggregateHoverCard bounded preview', () => {
  it('浮层使用有界参数与 8 行输出，失败 error 兜底保持可见', () => {
    const command = 'x'.repeat(LONG_TEXT_LENGTH)
    const output = Array.from({ length: OUTPUT_LINE_COUNT }, (_, i) => `line-${i + 1}`).join('\n')
    const wrapper = mount(AggregateHoverCard, {
      props: { tool: makeTool({ input: { command }, output }), anchor: { top: 100, bottom: 124, left: 20 } },
    })
    expect(wrapper.get('[data-testid="agg-hover-param"]').text()).toHaveLength(PREVIEW_TEXT_LIMIT)
    expect(wrapper.get('[data-testid="agg-hover-output"]').text()).not.toContain('line-9')

    const failed = mount(AggregateHoverCard, {
      props: { tool: makeTool({ status: 'error', output: '', error: 'ENOENT' }), anchor: { top: 100, bottom: 124, left: 20 } },
    })
    expect(failed.get('[data-testid="agg-hover-output"]').text()).toBe('ENOENT')
    expect(failed.get('[data-testid="agg-hover-head"]').text()).toContain('panel.message.aggRowFailed')
    wrapper.unmount()
    failed.unmount()
  })
})
