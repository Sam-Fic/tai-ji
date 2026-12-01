import { describe, it, expect } from 'vitest'
import { DEFAULT_MIN_WINDOW_WIDTH_PX, NARROW_WINDOW_MAX_WIDTH_PX, PROVIDER_API_TYPES, SUBAGENT_RECORD_CUSTOM_TYPE } from '../src/constants'
import type { ProviderApiType } from '../src/constants'

// W1：PROVIDER_API_TYPES 是 pi 支持的 provider api 标识 SSOT，前后端共享。
// runtime 不再翻译别名（mapTypeToApi 已删），前端直接发送此集合内的终值。
describe('PROVIDER_API_TYPES（W1 SSOT）', () => {
  it('包含 pi 支持的两个终值', () => {
    expect(PROVIDER_API_TYPES).toContain('anthropic-messages')
    expect(PROVIDER_API_TYPES).toContain('openai-completions')
  })

  it('是 readonly tuple', () => {
    // as const 编译期保护；运行期断言两个元素
    expect(PROVIDER_API_TYPES.length).toBe(2)
  })

  it('ProviderApiType 类型可赋值为集合成员（编译期校验的运行期映射）', () => {
    const t: ProviderApiType = 'anthropic-messages'
    expect(PROVIDER_API_TYPES).toContain(t)
  })
})

// SUBAGENT_RECORD_CUSTOM_TYPE 是 core 权威值的 renderer 镜像（shared 不依赖
// core，无法直接 import 互证）——本锁固定镜像侧字面量，与 core 侧
// record-entry-collect.test.ts 的字面量锁构成双侧等值检查：任一侧改值即红，
// 报错点就在改动所在的包。
describe('SUBAGENT_RECORD_CUSTOM_TYPE（core 镜像等值锁）', () => {
  it('镜像值与 core 权威源字面量一致（subagent-record）', () => {
    expect(SUBAGENT_RECORD_CUSTOM_TYPE).toBe('subagent-record')
  })
})

// 窄窗口阈值是渲染层窄窗判定与 main 首启默认窗口宽度下限的跨进程共同依据（issue #79）。
// 首启尺寸会随关窗持久化，成为从不调窗用户的长期尺寸——默认宽度落在阈值以内 = 每次启动
// 都是强制收起态，且窄窗内展开按钮不生效。下列守卫让「改阈值 / 改下限」在改动所在的包直接变红。
describe('窄窗口阈值与首启默认窗口宽度下限（issue #79 不变量）', () => {
  it('默认宽度下限 > 窄窗口阈值（首启必落完整形态）', () => {
    expect(DEFAULT_MIN_WINDOW_WIDTH_PX).toBeGreaterThan(NARROW_WINDOW_MAX_WIDTH_PX)
  })

  it('阈值 = 960、下限 = 1000（产品裁决值；改动须同步 ADR-0117 与分歧登记 §4.2）', () => {
    expect(NARROW_WINDOW_MAX_WIDTH_PX).toBe(960)
    expect(DEFAULT_MIN_WINDOW_WIDTH_PX).toBe(1000)
  })
})
