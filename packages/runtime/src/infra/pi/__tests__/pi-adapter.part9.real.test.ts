import { describe, expect, it } from 'vitest'
import { normalizePiToolResult as coreNormalize } from '../../../../../core/src/domain/chat/apply-entry-utils.js'
import { normalizePiToolResult, normalizePiToolResult as runtimeNormalize, stripAnsi } from '../normalize-tool-result.js'

describe('event-adapter-bundle', () => {
describe('normalize-tool-result', () => {
describe('normalizePiToolResult — U3: ANSI_REGEX 单一定义点', () => {
  // ANSI_REGEX / stripAnsi 只应存在于 normalize-tool-result.ts。
  // 这里通过 import 确认 stripAnsi 来自本模块（event-adapter / message-converter 改造后应 re-import）。
  it('stripAnsi 从 normalize-tool-result 导出且为函数', () => {
    expect(typeof stripAnsi).toBe('function')
  })

  it('stripAnsi 与 normalizePiToolResult 行为一致（内部使用同一正则）', () => {
    // 含 ANSI 的 string 走 normalize，output 应等于直接调 stripAnsi 的结果
    const raw = '\x1b[36mcyan\x1b[0m'
    expect(normalizePiToolResult(raw).output).toBe(stripAnsi(raw))
  })
})

describe('normalize-tool-result-parity', () => {
  /** 共同契约字段抽取：双侧输出收敛到 { output, outputRaw, images } 后 deep equal。
   *  runtime 版额外产 details（raw.details 提取）——core 消费路径的 details 由 handler
   *  直接读 entry.message.details（registry tool_call_end），不属归一契约，不参与 parity。 */
  function commonFields(r: { output: string; outputRaw?: string; images?: Array<{ data: string; mimeType: string }> }) {
    return { output: r.output, outputRaw: r.outputRaw, images: r.images }
  }

  describe('normalizePiToolResult parity（runtime 实时路径 ↔ core reducer 路径）', () => {
    // 任务点名的四个输入组 + 边界补充，覆盖三态判定全分支
    const cases: Array<{ name: string; raw: unknown }> = [
      // 组 1：ANSI 转义序列（string 形态）
      { name: 'string 含 ANSI（outputRaw 保留原始）', raw: '\x1b[31mhello\x1b[0m world' },
      { name: 'string 含复合 ANSI（1;32m）', raw: '\x1b[1;32mgreen bold\x1b[0m' },
      { name: 'string 纯文本（无 outputRaw）', raw: 'plain output' },
      { name: 'string 空串', raw: '' },
      // 组 2：content-array 含图片块
      { name: 'content text + image 混合', raw: { content: [
        { type: 'text', text: 'screenshot below' },
        { type: 'image', data: 'dGVzdA==', mimeType: 'image/png' },
      ] } },
      { name: 'content 双空 image 块过滤（data 与 mimeType 均空）', raw: { content: [
        { type: 'image', data: '', mimeType: '' },
        { type: 'image', data: 'keep', mimeType: 'image/jpeg' },
      ] } },
      { name: 'content text 块含 ANSI', raw: { content: [{ type: 'text', text: '\x1b[32mgreen\x1b[0m' }] } },
      { name: 'content 多 text 块 join', raw: { content: [
        { type: 'text', text: 'foo' },
        { type: 'text', text: 'bar' },
      ] } },
      { name: 'content text 缺 text 字段（畸形块按空串）', raw: { content: [{ type: 'text' }, { type: 'text', text: 'ok' }] } },
      { name: 'content 非识别类型块忽略', raw: { content: [{ type: 'tool_use', name: 'x' }, { type: 'text', text: 'keep' }] } },
      // 组 3：非对象 raw（原始值形态）
      { name: 'number', raw: 42 },
      { name: 'boolean', raw: true },
      { name: 'null', raw: null },
      { name: 'undefined', raw: undefined },
      // 组 4：空 content
      { name: '空 content 数组', raw: { content: [] } },
      // 补充：非 content 形态对象（JSON.stringify 分支）与数组
      { name: '普通对象 JSON.stringify', raw: { foo: 'bar', n: 1 } },
      { name: '数组 JSON.stringify', raw: [1, 2, 3] },
      // 补充：runtime 版独有 details 携带时共同字段不漂移
      { name: 'content + details（runtime 提取 details，共同字段不受影响）', raw: {
        content: [{ type: 'text', text: 'x' }],
        details: { __gui__: { v: 1 } },
      } },
    ]

    for (const c of cases) {
      it(`${c.name}：双侧 output/outputRaw/images deep equal`, () => {
        expect(commonFields(coreNormalize(c.raw))).toEqual(commonFields(runtimeNormalize(c.raw)))
      })
    }

    it('core 版不产 details 字段（details 归 handler 直读 entry.message.details，非归一契约）', () => {
      const raw = { content: [{ type: 'text', text: 'x' }], details: { __gui__: { v: 1 } } }
      expect('details' in coreNormalize(raw)).toBe(false)
      // runtime 版照常提取（形态差异锚定，防未来「顺手对齐」抹掉语义差异）
      expect(runtimeNormalize(raw).details).toEqual({ __gui__: { v: 1 } })
    })

    it('core 版不产 durationMs、runtime 版透传（[thinking-time-fix F3] 形态差异锚定，防「顺手对齐」抹掉 pi 权威耗时通道）', () => {
      const raw = { content: [{ type: 'text', text: 'x' }], durationMs: 1500 }
      expect('durationMs' in coreNormalize(raw)).toBe(false)
      expect(runtimeNormalize(raw).durationMs).toBe(1500)
    })

    it('[thinking-time-fix F3] durationMs 外部宽形态拒收（readDurationMs）：负值 / NaN / Infinity / 非数视为缺省，不钳值不伪造', () => {
      const bads: unknown[] = [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, '100', null]
      for (const bad of bads) {
        // 显式第二参数通道（live tool_execution_end 顶层 durationMs）
        expect(normalizePiToolResult('ok', bad).durationMs).toBeUndefined()
        // raw 自带通道（历史 toolResult 消息体）
        expect(normalizePiToolResult({ content: [{ type: 'text', text: 'x' }], durationMs: bad }).durationMs).toBeUndefined()
      }
    })

    it('[thinking-time-fix F3] durationMs 取值序：显式参数优先 raw 自带，显式非法回落 raw 合法值，0 是合法耗时', () => {
      expect(normalizePiToolResult({ durationMs: 100 }, 200).durationMs).toBe(200)
      expect(normalizePiToolResult({ durationMs: 100 }, Number.NaN).durationMs).toBe(100)
      expect(normalizePiToolResult('ok', 0).durationMs).toBe(0)
      expect(normalizePiToolResult('ok').durationMs).toBeUndefined()
    })

    it('双侧 outputRaw 不变量：仅在含 ANSI 时出现且 !== output（对称回归在双侧同构成立）', () => {
      const ansiCases: unknown[] = ['\x1b[31mred\x1b[0m', { content: [{ type: 'text', text: '\x1b[33myellow\x1b[0m' }] }]
      for (const raw of ansiCases) {
        for (const fn of [coreNormalize, runtimeNormalize]) {
          const r = fn(raw)
          expect(r.outputRaw).toBeDefined()
          expect(r.outputRaw).not.toBe(r.output)
        }
      }
    })
  })
})
})
})
