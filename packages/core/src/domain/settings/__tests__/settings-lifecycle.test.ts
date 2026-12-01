/**
 * settings-lifecycle 迁移测试（W2 核心测试 1）。
 *
 * 覆盖：init 幂等检查（两次 init 只注册一次订阅）；11 条订阅全部注册且 handler 写 store
 * （fake transport 捕获订阅 + 手动触发 handler 验证 store 更新）；system 初始化从 storage
 * 读并 setSystem 持久化；refreshProviders 成功/失败分支；dispose 清订阅 + 检查复位；
 * transport 未注入 fail-fast。
 */
import type { ProviderId } from '@taiji/shared'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { providePlatform, __resetPlatformForTesting } from '../../../platform/port'
import {
  provideSettingsTransport,
  createSettingsTransportSlot,
} from '../transport'
import { makeFakeTransport } from './helpers/fake-transport'
import { createSettingsStore, getSettingsStore, provideSettingsStore } from '../settings-store'
import { createSettingsLifecycle, useSettings } from '../settings-lifecycle'
import { InMemoryStorage } from './helpers/in-memory-storage'
import { SYSTEM_KEY } from '../system-storage'
import type { ProviderInfo, SkillInfo, AgentInfo, ExtensionInfo } from '@taiji/shared'
import { SCOPED_MODEL_CORE_TOKEN } from './impl-token'

/**
 * fake transport：记录 on* 订阅注册（handler 存表，测试手动触发）。
 * on* 返回取消函数（记录被调）。
 */
function makeRecordingTransport() {
  // 表 = 触发端宽签名：各用例以字面载荷手动触发，载荷形状由下方调用点 + store 断言对齐
  const handlers: Record<string, (arg0: unknown, arg1?: unknown) => void> = {}
  const unsubs: Array<() => void> = []
  // register 返回 vi.fn：外层可断言订阅注册次数；调用时存 handler + 返回 unsub spy。
  // 注册端 never[] 参数 = 反变全接受，与 SettingsTransport 全部 on* 槽位兼容
  //（宽化的 (a: unknown, ...) 会被槽位真实签名拒绝——overrides 实参表逐签名校验）。
  const register = (name: string) => vi.fn((h: (...args: never[]) => void) => {
    handlers[name] = h as unknown as (arg0: unknown, arg1?: unknown) => void
    const unsub = vi.fn(() => {})
    unsubs.push(unsub)
    return unsub
  })
  // [C3] 请求/动作默认值由共享工厂提供（seam 方法侧全覆盖）；on* 用 register 包装记录 handler
  const transport = makeFakeTransport({
    onProviders: register('providers'),
    onModels: register('models'),
    onSkills: register('skills'),
    onAgents: register('agents'),
    onExtensions: register('extensions'),
    onSkillDirs: register('skillDirs'),
    onAgentDirs: register('agentDirs'),
    onExtensionDirs: register('extensionDirs'),
    onDefaults: register('defaults'),
    onSystemPrompt: register('systemPrompt'),
    onTerminalConfig: register('terminalConfig'),
    onQuotaCallRefresh: register('quotaCallRefresh'),
  })
  return { transport, handlers, unsubs }
}

function provideBase() {
  const storage = new InMemoryStorage()
  providePlatform({ kind: 'mock', storage, webSocket: { create: () => ({}) as never } })
  return storage
}

/** 每用例新生命周期实例（unsubs/initialized 收进闭包，实例即隔离）。 */
let lifecycle: ReturnType<typeof createSettingsLifecycle>

beforeEach(() => {
  __resetPlatformForTesting()
  provideSettingsStore(createSettingsStore())
  lifecycle = createSettingsLifecycle()
})

describe('init 幂等检查', () => {
  it('两次 init 只注册一次订阅（12 条 on* 各调一次）', async () => {
    provideBase()
    const { transport } = makeRecordingTransport()
    provideSettingsTransport(transport)
    const { init } = lifecycle
    await init()
    await init()
    expect(transport.onProviders).toHaveBeenCalledTimes(1)
    expect(transport.onModels).toHaveBeenCalledTimes(1)
    expect(transport.onSkills).toHaveBeenCalledTimes(1)
    expect(transport.onAgents).toHaveBeenCalledTimes(1)
    expect(transport.onExtensions).toHaveBeenCalledTimes(1)
    expect(transport.onSkillDirs).toHaveBeenCalledTimes(1)
    expect(transport.onAgentDirs).toHaveBeenCalledTimes(1)
    expect(transport.onExtensionDirs).toHaveBeenCalledTimes(1)
    expect(transport.onDefaults).toHaveBeenCalledTimes(1)
    expect(transport.onSystemPrompt).toHaveBeenCalledTimes(1)
    expect(transport.onTerminalConfig).toHaveBeenCalledTimes(1)
    expect(transport.onQuotaCallRefresh).toHaveBeenCalledTimes(1)
  })

  it('dispose 后检查复位，可重新 init 注册', async () => {
    provideBase()
    const { transport } = makeRecordingTransport()
    provideSettingsTransport(transport)
    const { init, dispose } = lifecycle
    await init()
    dispose()
    await init()
    expect(transport.onProviders).toHaveBeenCalledTimes(2)
  })
})

describe('12 条订阅注册 + handler 写 store', () => {
  it('触发各订阅 handler → store 对应 state 更新', async () => {
    provideBase()
    const { transport, handlers } = makeRecordingTransport()
    provideSettingsTransport(transport)
    const { init } = lifecycle
    await init()
    const store = getSettingsStore()

    const p: ProviderInfo = { id: 'p1' as ProviderId, name: 'P1', apiKeySet: false, status: 'connected', models: [] }
    handlers.providers([p], ['openai/gpt-4o', 'deepseek/v3'])
    expect(store.providers.value).toEqual([p])
    expect(store.scopedModels.value).toEqual(['openai/gpt-4o', 'deepseek/v3'])

    handlers.models([{ id: 'm1', name: 'M1', providerId: 'p1', providerName: 'P1' }])
    expect(store.models.value).toHaveLength(1)

    const s: SkillInfo = { id: 's1', name: 'S1', version: '1.0.0' } as unknown as SkillInfo
    handlers.skills([s])
    expect(store.skills.value).toEqual([s])

    const a: AgentInfo = { id: 'a1', name: 'A1', version: '1.0.0' } as unknown as AgentInfo
    handlers.agents([a])
    expect(store.agents.value).toEqual([a])

    const e: ExtensionInfo = { name: 'e1', version: '1.0.0' } as ExtensionInfo
    handlers.extensions([e])
    expect(store.extensions.value).toEqual([e])

    handlers.skillDirs([{ path: '/d', enabled: true }])
    expect(store.skillDirs.value).toHaveLength(1)

    handlers.agentDirs([{ path: '/d2', enabled: false }])
    expect(store.agentDirs.value).toHaveLength(1)

    handlers.extensionDirs([{ path: '/d3', enabled: true }])
    expect(store.extensionDirs.value).toHaveLength(1)

    handlers.defaults('p1/m1')
    expect(store.defaultModel.value).toBe('p1/m1')

    handlers.systemPrompt({ version: 1, replace: { enabled: true, prompt: 'x' }, append: { enabled: false, prompt: '' } }, false)
    expect(store.systemPromptConfig.value?.config.replace.prompt).toBe('x')
    expect(store.systemPromptConfig.value?.corrupted).toBe(false)

    handlers.terminalConfig({ shell: '/bin/zsh', shellArgs: [], fontSize: 14, fontFamily: 'mono', scrollback: 1000, cursorStyle: 'block' }, false)
    expect(store.terminalConfig.value?.config.shell).toBe('/bin/zsh')

    // 调用计数刷新阈值（quota-call-refresh §G4）：handler 写 store.quotaCallRefresh
    handlers.quotaCallRefresh({ threshold: 7 }, false)
    expect(store.quotaCallRefresh.value).toEqual({ config: { threshold: 7 }, corrupted: false })

    // corrupted 透传（文件损坏/越界回落缺省 50 时提示用户重置）
    handlers.quotaCallRefresh({ threshold: 50 }, true)
    expect(store.quotaCallRefresh.value).toEqual({ config: { threshold: 50 }, corrupted: true })
  })
})

describe('system 初始化（IF3）', () => {
  it('从 storage 读 system → store.setSystem 合并 + 持久化', async () => {
    const storage = provideBase()
    storage.set(SYSTEM_KEY, JSON.stringify({ theme: 'light', locale: 'en-US' }))
    const { transport } = makeRecordingTransport()
    provideSettingsTransport(transport)
    const { init } = lifecycle
    await init()
    const store = getSettingsStore()
    expect(store.system.value.theme).toBe('light')
    expect(store.system.value.locale).toBe('en-US')
    // setSystem 内部经 IF3 updateSystem 写回（幂等持久化）
    const raw = storage.peek(SYSTEM_KEY)
    expect(JSON.parse(raw!).theme).toBe('light')
  })

  it('storage 无数据 → DEFAULT_SYSTEM', async () => {
    provideBase()
    const { transport } = makeRecordingTransport()
    provideSettingsTransport(transport)
    const { init } = lifecycle
    await init()
    const store = getSettingsStore()
    expect(store.system.value.theme).toBe('dark')
    expect(store.system.value.locale).toBe('zh-CN')
  })
})

describe('refreshProviders 分支', () => {
  it('成功：listProviders 结果写 store.providers', async () => {
    provideBase()
    const { transport } = makeRecordingTransport()
    ;(transport.listProviders as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      providers: [{ id: 'p1' as ProviderId, name: 'P1', apiKeySet: false, status: 'connected', models: [] }],
    })
    provideSettingsTransport(transport)
    const { refreshProviders } = lifecycle
    await refreshProviders()
    const store = getSettingsStore()
    expect(store.providers.value).toHaveLength(1)
    expect(store.providers.value[0].id).toBe('p1')
  })

  it('D7: reply 含 scopedModels → store.scopedModels 同步填充', async () => {
    provideBase()
    const { transport } = makeRecordingTransport()
    ;(transport.listProviders as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      providers: [{ id: 'p1', name: 'P1', apiKeySet: false, status: 'connected', models: [] }],
      scopedModels: ['openai/gpt-4o', 'deepseek/v3'],
    })
    provideSettingsTransport(transport)
    const { refreshProviders } = lifecycle
    await refreshProviders()
    const store = getSettingsStore()
    expect(store.scopedModels.value).toEqual(['openai/gpt-4o', 'deepseek/v3'])
  })

  it('D7: reply 不含 scopedModels（undefined）→ store 已有值不被覆盖', async () => {
    provideBase()
    const { transport } = makeRecordingTransport()
    ;(transport.listProviders as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      providers: [{ id: 'p1', name: 'P1', apiKeySet: false, status: 'connected', models: [] }],
    })
    provideSettingsTransport(transport)
    const store = getSettingsStore()
    store.scopedModels.value = ['openai/gpt-4o']
    const { refreshProviders } = lifecycle
    await refreshProviders()
    // undefined 不覆盖（对齐 onProviders handler 的检查语义），由广播通道兜底推回
    expect(store.scopedModels.value).toEqual(['openai/gpt-4o'])
  })

  it('失败：不抛错（console.warn 兜底）', async () => {
    provideBase()
    const { transport } = makeRecordingTransport()
    ;(transport.listProviders as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('net'))
    provideSettingsTransport(transport)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { refreshProviders } = lifecycle
    await expect(refreshProviders()).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('refreshModels 分支', () => {
  it('成功：listModels 结果写 store.models', async () => {
    provideBase()
    const { transport } = makeRecordingTransport()
    ;(transport.listModels as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { id: 'm1', name: 'M1', providerId: 'p1', providerName: 'P1' },
    ])
    provideSettingsTransport(transport)
    const { refreshModels } = lifecycle
    await refreshModels()
    const store = getSettingsStore()
    expect(store.models.value).toHaveLength(1)
    expect(store.models.value[0].id).toBe('m1')
  })

  it('失败：不抛错（console.warn 兜底）', async () => {
    provideBase()
    const { transport } = makeRecordingTransport()
    ;(transport.listModels as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('net'))
    provideSettingsTransport(transport)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { refreshModels } = lifecycle
    await expect(refreshModels()).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('refreshQuotaPresets 分支（W3c quota presets 下发缓存）', () => {
  it('失败：不抛错（console.warn 兜底，沿用现有缓存/基线）', async () => {
    provideBase()
    const { transport } = makeRecordingTransport()
    ;(transport.listQuotaPresets as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('net'))
    provideSettingsTransport(transport)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(lifecycle.refreshQuotaPresets()).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('dispose 清理', () => {
  it('dispose 调用全部取消函数', async () => {
    provideBase()
    const { transport, unsubs } = makeRecordingTransport()
    provideSettingsTransport(transport)
    const { init, dispose } = lifecycle
    await init()
    expect(unsubs.length).toBe(12)
    dispose()
    unsubs.forEach((u) => expect(u).toHaveBeenCalled())
  })
})

describe('transport 未注入 fail-fast', () => {
  it('未 provideSettingsTransport → 新 slot get() throw 含 getSettingsTransport', () => {
    // 不碰默认 slot（行为用例已向其注入），用独立 slot 断言 fail-fast 文案
    const slot = createSettingsTransportSlot()
    expect(() => slot.get()).toThrow('getSettingsTransport')
  })
})

describe('RD-3#10: init 失败可重试（成功后才置 initialized，失败回滚订阅）', () => {
  it('getSystem 抛错 → init reject + 订阅回滚 + initialized 不置位（换正常 storage 重试能重新注册）', async () => {
    // 自定义 storage：get 抛错（模拟配额/读取失败——原 void init() + initialized 先置位下
    // 此失败仅 rejection 且被检查吞为 no-op，主题停留默认且不可恢复）。
    providePlatform({
      kind: 'mock',
      storage: {
        get: async () => { throw new Error('storage read failed') },
        set: async () => {},
        remove: async () => {},
      },
      webSocket: { create: () => ({}) as never },
    })
    const { transport, unsubs } = makeRecordingTransport()
    provideSettingsTransport(transport)
    const { init } = lifecycle

    // 首次 init 失败（reject），订阅已注册但被回滚（unsub 被调）
    await expect(init()).rejects.toThrow('storage read failed')
    expect(transport.onProviders).toHaveBeenCalledTimes(1)
    expect(unsubs.every((u) => vi.mocked(u).mock.calls.length >= 1)).toBe(true)

    // 关键：initialized 未置位 → 换正常 storage 后重试真正重新注册（不被检查吞为 no-op）
    const storage2 = new InMemoryStorage()
    providePlatform({ kind: 'mock', storage: storage2, webSocket: { create: () => ({}) as never } })
    await init() // 重试成功
    // onProviders 被调 2 次（首次失败回滚 + 重试注册）——证明失败可重试
    expect(transport.onProviders).toHaveBeenCalledTimes(2)
    // 重试成功后 initialized 置位：第三次 init 为 no-op（幂等检查恢复）
    await init()
    expect(transport.onProviders).toHaveBeenCalledTimes(2)
  })
})

describe('A4: onProviders 推送 scopedModels 时 store 更新', () => {
  it('A4: impl-token 存在（红阶段区分力检查）', () => {
    expect(SCOPED_MODEL_CORE_TOKEN).toBe('scoped-model-core-v1')
  })

  it('A4: onProviders handler 含 scopedModels → store.scopedModels 更新', async () => {
    provideBase()
    const { transport, handlers } = makeRecordingTransport()
    provideSettingsTransport(transport)
    const { init } = lifecycle
    await init()
    const store = getSettingsStore()
    expect(store.scopedModels.value).toEqual([])

    // 触发 onProviders handler 带 scopedModels → store 更新
    const p: ProviderInfo = { id: 'openai' as ProviderId, name: 'OpenAI', apiKeySet: true, status: 'connected', models: [] }
    handlers.providers([p], ['openai/gpt-4o', 'openai/gpt-4o-mini'])
    expect(store.scopedModels.value).toEqual(['openai/gpt-4o', 'openai/gpt-4o-mini'])

    // 不含 scopedModels（undefined）时 store 保持原值
    handlers.providers([p])
    expect(store.scopedModels.value).toEqual(['openai/gpt-4o', 'openai/gpt-4o-mini'])
  })

  it('A4: onProviders handler scopedModels=undefined 不覆盖已有值', async () => {
    provideBase()
    const { transport, handlers } = makeRecordingTransport()
    provideSettingsTransport(transport)
    const { init } = lifecycle
    await init()
    const store = getSettingsStore()

    // 先推一次带 scopedModels
    handlers.providers([], ['openai/gpt-4o'])
    expect(store.scopedModels.value).toEqual(['openai/gpt-4o'])

    // 再推一次不带 scopedModels（undefined）→ 不覆盖
    handlers.providers([], undefined)
    expect(store.scopedModels.value).toEqual(['openai/gpt-4o'])
  })
})

describe('useSettings 模块级单例', () => {
  it('返回 defaultLifecycle（同一引用，消费方共享订阅生命周期入口）', () => {
    // 单例语义：多次调用同一引用（renderer 原 useSettings 语义保持）
    expect(useSettings()).toBe(useSettings())
    // 形状：订阅生命周期方法齐备
    const lifecycle = useSettings()
    expect(typeof lifecycle.init).toBe('function')
    expect(typeof lifecycle.refreshProviders).toBe('function')
    expect(typeof lifecycle.dispose).toBe('function')
  })
})
