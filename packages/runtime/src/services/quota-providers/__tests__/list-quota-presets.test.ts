/**
 * listQuotaPresets 真实远程合并路径直测（prune card-07-2）。
 *
 * 随迁测试（packages/quota-fetchers fetchers.test.ts「listQuotaPresets 合并视图」块）
 * 的被测对象是包内手写合并镜像 presetsViewOf——runtime 适配文件的真实 listQuotaPresets
 * （读 overlay 缓存 + guard + 整体替换）从此零直接覆盖，镜像与实现分叉时不会红。
 * 本文件补回直接覆盖：vi.mock 只替换读盘通道（loadRemoteConfig），被测对象是
 * quota-providers/index.ts 的真实 listQuotaPresets，载荷经能力层 guard 真实裁决。
 *
 * 覆盖（对外可观察行为：合并视图返回值）：
 * - 缓存缺席（guard 拒绝/读不到在 loadRemoteConfig 语义下同为 undefined）→ 基线 QUOTA_PRESETS；
 * - 远程 presets 合法（经 isQuotaFetchersRemoteConfig 真实 guard）→ 整体替换基线；
 * - 远程 presets 为空数组 → 返回 []（整体替换语义——空表是合法远程态，不是回退触发器）；
 * - guard 拒绝的畸形 payload（preset 元素缺 match）→ 回退基线（fail-safe）。
 *
 * 运行：cd packages/runtime && node scripts/vitest-run.mjs src/services/quota-providers/__tests__/list-quota-presets.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { QUOTA_PRESETS } from '@taiji/shared'
import type { QuotaPreset } from '@taiji/shared'

const remoteState = vi.hoisted(() => ({ payload: undefined as unknown }))

// 只替换读盘通道：mock 复刻 loadRemoteConfig 的 guard 语义（payload 过 guard 才返回，
// 否则 undefined）——载荷经能力层 isQuotaFetchersRemoteConfig 真实裁决，被测链路与
// 生产唯一差异是「不读磁盘文件」。
vi.mock('../../remote-config/remote-config-fetch.js', () => ({
  loadRemoteConfig: vi.fn(<T>(_: string, guard: (v: unknown) => v is T): T | undefined => {
    const payload = remoteState.payload
    if (payload === undefined) return undefined
    return guard(payload) ? payload : undefined
  }),
}))

// 被测对象 = 真实适配文件（importActual 绕开 vi.mock 替身，直驱 quota-providers/index.js 本体）
const actual = await vi.importActual<typeof import('../index.js')>('../index.js')
const { listQuotaPresets } = actual

// loadRemoteConfig 的返回值 = 信封内层的 data 段（拆信封在读侧实现内）——guard 与
// 合并视图看到的都是 data 段形态 { version: 1, presets?, fetchers? }。
function remoteConfig(presets: unknown): Record<string, unknown> {
  return { version: 1, presets }
}

function validPreset(overrides: Partial<QuotaPreset> = {}): QuotaPreset {
  return {
    fetcher: 'kimi-coding',
    label: 'Kim Coding Plan',
    auth: ['oauth'],
    match: { namePattern: '\\bkimi\\b' },
    ...overrides,
  }
}

beforeEach(() => {
  remoteState.payload = undefined
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('listQuotaPresets 真实合并路径（card-07-2：runtime 侧直接覆盖）', () => {
  it('缓存缺席（payload undefined）→ 基线 QUOTA_PRESETS（同引用）', () => {
    expect(listQuotaPresets()).toBe(QUOTA_PRESETS)
  })

  it('远程 presets 合法（过真实 guard）→ 整体替换基线（远程表权威）', () => {
    const remotePresets = [validPreset({ fetcher: 'remote-only-fetcher', label: 'Remote Plan' })]
    remoteState.payload = remoteConfig(remotePresets)
    const presets = listQuotaPresets()
    expect(presets).toEqual(remotePresets)
    expect(presets).not.toBe(QUOTA_PRESETS)
  })

  it('远程 presets 为空数组 → 返回 []（整体替换含空数组语义——空表是合法远程态，不回退基线）', () => {
    remoteState.payload = remoteConfig([])
    expect(listQuotaPresets()).toEqual([])
  })

  it('guard 拒绝（preset 元素缺 match 的畸形 payload）→ 整体拒用回退基线（fail-safe）', () => {
    remoteState.payload = remoteConfig([{ fetcher: 'f', label: 'L', auth: ['api-key'] }])
    expect(listQuotaPresets()).toBe(QUOTA_PRESETS)
  })

  it('payload 非信封形态（version 非 1）→ guard 拒绝回退基线', () => {
    remoteState.payload = { version: 2, data: { version: 1, presets: [validPreset()] } }
    expect(listQuotaPresets()).toBe(QUOTA_PRESETS)
  })
})
