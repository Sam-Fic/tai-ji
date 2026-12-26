/**
 * SettingsModal · 模型档位分区冒烟（model-tiers 域 F10/F11，B13 UI 面的 mock 型单测层）。
 *
 * 挂载脚手架与 settings-modal-smoke.test.ts 同型（platform in-memory + SettingsTransport
 * seam 桩 + '@/api' 门面 mock + ui 注入键 stub）；分区内容 = ModelTiersSettings 组件。
 *
 * 覆盖面（三视角落 DOM 断言）：
 * ① 分区接线：settings-nav-modelTiers 注册渲染 + 深链直达挂载 ModelTiersSettings（B13 nav 面）；
 * ② 行编辑器（B-3a 真共用 panel ModelTierRow）：读回行渲染（名/模型显示名/配置值正文）/
 *   删除行 → config.setModelTiers 整表覆盖调用；不可用判定无跨 provider 回退（B-3b：
 *   ghost/gpt-5 → 模型不可用）；行 update patch 应用写路径；
 * ③ 添加行：非法名 → 界面错误 + 零 RPC（B13 INVALID_NAME_REJECTED_UI 面）；合法名 → RPC 携带新档位；
 * ④ 当前会话状态卡（F11）：source=override → 徽标「本会话覆盖」+ 恢复继承链接 → 点击调
 *   session.clearModelTiers；source=global → 徽标「继承全局默认」+ 链接不在场；
 * ⑤ 损坏态：invalid view → 错误卡（path + 原因）在场、行编辑器不渲染（F14 不回落）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/settings/model-tiers-settings.test.ts
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import {
  providePlatform,
  provideSettingsTransport,
  __resetPlatformForTesting,
  provideSettingsStore,
  createSettingsStore,
  getSettingsStore,
} from '@taiji/core'
import type { ModelTiersView } from '@taiji/shared'
import { SETTINGS_TOAST_KEY, QUOTA_CONFIGURE_FACTORY_KEY } from '@taiji/ui/features/settings'

vi.mock('@/api', () => settingsModalApiModule())

// '@/api' mock 工厂 import 必须先于组件 import 求值（vi.hoisted 同族坑，见 settings-modal-smoke.test.ts）
import { settingsModalApiModule } from '../helpers/settings-modal-api-mock'
import { inMemoryStorage } from '../helpers/platform-storage-stub'
import SettingsModal from '@/components/settings/SettingsModal.vue'
import ModelTierRow from '@/components/panel/ModelTierRow.vue'
import { makeQuotaModuleStub } from '@taiji/core/testing'
import { makeSettingsTransportStub } from '../helpers/settings-transport-stub'
import { useToast } from '@/composables/useToast'
import { useSessionStore } from '@/stores/session'
import { session as sessionApi } from '@/api'
import type { ModelInfo, ProviderInfo } from '@taiji/shared'

/** open=true 深链直达 modelTiers 分区挂载（首访挂载语义 = 内容分支立即可见）。 */
function mountTiersSection(transportOverrides: Parameters<typeof makeSettingsTransportStub>[0] = {}): ReturnType<typeof mount> {
  providePlatform({
    kind: 'mock',
    storage: inMemoryStorage(),
    webSocket: { create: () => ({ readyState: 0, send: () => {}, close: () => {}, onopen: null, onclose: null, onmessage: null, onerror: null }) },
  })
  provideSettingsTransport(makeSettingsTransportStub(transportOverrides))
  return mount(SettingsModal, {
    props: { open: true, initialSection: 'modelTiers' },
    attachTo: document.body,
    global: {
      provide: {
        [SETTINGS_TOAST_KEY as symbol]: { error: vi.fn(), info: vi.fn(), warning: vi.fn() },
        [QUOTA_CONFIGURE_FACTORY_KEY]: () => makeQuotaModuleStub(),
      },
    },
  })
}

/** 注入一个含模型的渠道 provider + 同源 models 注册表快照（行模型显示名 / 新行模型缺省 /
 *  思考等级 supportedLevels 反查的前提）。调用时点在 mount+flush 之后：open watch immediate
 *  的 refreshProviders 会以 mock 空列表覆盖预置 providers；models 注册表由 onModels 首推
 *  填充（stub no-op），测试直接写 store ref（与 settings-lifecycle 写入口同形）。 */
function seedCatalog(): void {
  const provider: ProviderInfo = {
    id: 'zhipu' as ProviderInfo['id'], // ProviderId branded string
    name: 'zhipu',
    kind: 'catalog',
    apiKeySet: true,
    status: 'connected',
    models: [{ id: 'glm-5-3', name: 'GLM-5.3 Flash' }],
  }
  const store = getSettingsStore()
  store.setProviders([provider])
  store.models.value = [{ providerId: provider.id, id: 'glm-5-3', name: 'GLM-5.3 Flash', enabled: true } as ModelInfo]
}

/** 全局表读回 view 工厂（单档位 fast → zhipu/glm-5-3:medium）。 */
function oneTierView(status: ModelTiersView['status'] = 'ok'): ModelTiersView {
  if (status === 'invalid') {
    return { status: 'invalid', source: 'global', tiers: [], path: '/data/agent/config/model-tiers.json', error: 'unsupported version 2 (expected 1)' }
  }
  return {
    status,
    source: 'global',
    tiers: status === 'ok' ? [{ id: 'fast', model: 'zhipu/glm-5-3', thinkingLevel: 'medium' }] : [],
    path: '/data/agent/config/model-tiers.json',
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  __resetPlatformForTesting()
  provideSettingsStore(createSettingsStore())
})

// teleport 到 body 的挂载件用例间必须卸载（焦点断言/跨用例 DOM 污染）
enableAutoUnmount(afterEach)

describe('模型档位分区接线（F10 / B13 nav 面）', () => {
  it('分区已注册：nav 项渲染；深链直达挂载 ModelTiersSettings + 页头文案（menu.modelTiers）', async () => {
    mountTiersSection()
    await flushPromises()
    const navBtn = document.body.querySelector('[data-testid="settings-nav-modelTiers"]')
    expect(navBtn).not.toBeNull()
    // 深链 initialSection 直达 → aria-current 落位 + 内容分支挂载
    expect(navBtn!.getAttribute('aria-current')).toBe('page')
    expect(document.body.querySelector('[data-testid="model-tiers-page"]')).not.toBeNull()
    expect(document.body.textContent).toContain('模型档位')
    expect(document.body.textContent).toContain('默认档位')
  })
})

describe('行编辑器（F10：名/模型/思考等级 + 添加/删除；改动即保存）', () => {
  it('读回行渲染：名 + 模型显示名 + 思考等级 label；删除行 → setModelTiers 收空表并回填空态', async () => {
    const setModelTiers = vi.fn(async (tiers: Array<{ id: string; model: string; thinkingLevel?: string }>) => ({
      view: { status: 'ok' as const, source: 'global' as const, tiers: structuredClone(tiers), path: '/data/agent/config/model-tiers.json' },
    }))
    mountTiersSection({ getModelTiers: async () => ({ view: oneTierView() }), setModelTiers })
    await flushPromises()
    seedCatalog()
    await flushPromises()

    // 行渲染（观察者）：名（共用行 data-tier-id 锚）+ 模型显示名（目录命中）+ 配置值正文
    expect(document.body.querySelector('[data-testid="model-tier-row"][data-tier-id="fast"]')).not.toBeNull()
    expect(document.body.querySelector('[data-testid="tier-model-btn-fast"]')!.textContent).toContain('GLM-5.3 Flash')
    // 单行展示：复合串落 title（行内不换行）
    expect(document.body.querySelector('[data-testid="tier-model-btn-fast"]')!.getAttribute('title')).toBe('zhipu/glm-5-3')

    // 使用者：点删除 → 整表覆盖 RPC 收空表 → 回填空态提示（reply 读回终态校准）
    document.body.querySelector<HTMLElement>('[data-testid="tier-del-fast"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(setModelTiers).toHaveBeenCalledWith([])
    expect(document.body.querySelector('[data-testid="model-tiers-empty"]')).not.toBeNull()
    expect(document.body.querySelector('[data-testid="model-tier-row"]')).toBeNull()
  })

  it('添加行：非法名 → 界面错误提示 + setModelTiers 零调用（文件不变）；合法名 → RPC 携带新档位', async () => {
    const setModelTiers = vi.fn(async (tiers: Array<{ id: string; model: string; thinkingLevel?: string }>) => ({
      view: { status: 'ok' as const, source: 'global' as const, tiers: structuredClone(tiers), path: '/data/agent/config/model-tiers.json' },
    }))
    mountTiersSection({ getModelTiers: async () => ({ view: { status: 'empty' as const, source: 'none' as const, tiers: [], path: '/data/agent/config/model-tiers.json' } }), setModelTiers })
    await flushPromises()
    seedCatalog()
    await flushPromises()

    document.body.querySelector<HTMLElement>('[data-testid="model-tiers-add-btn"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    const input = document.body.querySelector<HTMLInputElement>('[data-testid="model-tiers-add-input"]')
    expect(input).not.toBeNull()

    // 非法名（大写开头）：错误提示在场 + 零 RPC
    input!.value = 'Fast'
    input!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    document.body.querySelector<HTMLElement>('[data-testid="model-tiers-add-confirm"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(document.body.querySelector('[data-testid="model-tiers-add-error"]')).not.toBeNull()
    expect(setModelTiers).not.toHaveBeenCalled()

    // 合法名：RPC 收到新档位（模型缺省 = 目录首个候选），行计数 +1
    input!.value = 'deep'
    input!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    document.body.querySelector<HTMLElement>('[data-testid="model-tiers-add-confirm"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(setModelTiers).toHaveBeenCalledTimes(1)
    expect(setModelTiers.mock.calls[0]![0]).toEqual([{ id: 'deep', model: 'zhipu/glm-5-3' }])
    expect(document.body.querySelectorAll('[data-testid="model-tier-row"]').length).toBe(1)
    expect(document.body.querySelector('[data-testid="model-tier-row"][data-tier-id="deep"]')).not.toBeNull()
  })

  it('保存失败：RPC reject → 回滚 + toast 错误显式上报（无乐观残留）', async () => {
    mountTiersSection({
      getModelTiers: async () => ({ view: oneTierView() }),
      setModelTiers: vi.fn(async () => { throw new Error('tier id "fast" is duplicated in the tier table') }),
    })
    await flushPromises()
    seedCatalog()
    await flushPromises()

    document.body.querySelector<HTMLElement>('[data-testid="tier-del-fast"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    // 回滚：行仍在（最近持久化态），错误 toast 入队（真实 useToast 单例队列）
    expect(document.body.querySelector('[data-testid="model-tier-row"][data-tier-id="fast"]')).not.toBeNull()
    const { toasts } = useToast()
    expect(toasts.value.some((toast) => toast.type === 'error' && toast.message.includes('保存失败'))).toBe(true)
  })

  it('不可用判定无跨 provider 回退（B-3b）：ghost/gpt-5 → 模型不可用 + 配置值，不显同名裸 id 行名', async () => {
    mountTiersSection({
      getModelTiers: async () => ({
        view: { status: 'ok' as const, source: 'global' as const, tiers: [{ id: 'fast', model: 'ghost/gpt-5' }], path: '/data/agent/config/model-tiers.json' },
      }),
    })
    await flushPromises()
    // 目录里只有 openai/gpt-5（同名裸 id）：跨 provider 回退不得把它当命中
    const provider: ProviderInfo = {
      id: 'openai' as ProviderInfo['id'],
      name: 'openai',
      kind: 'catalog',
      apiKeySet: true,
      status: 'connected',
      models: [{ id: 'gpt-5', name: 'GPT-5' }],
    }
    const store = getSettingsStore()
    store.setProviders([provider])
    store.models.value = [{ providerId: provider.id, id: 'gpt-5', name: 'GPT-5', enabled: true } as ModelInfo]
    await flushPromises()

    const modelBtn = document.body.querySelector('[data-testid="tier-model-btn-fast"]')!
    expect(modelBtn.textContent).toContain('模型不可用')
    expect(modelBtn.getAttribute('title')).toContain('ghost/gpt-5')
    expect(modelBtn.textContent).not.toContain('GPT-5')
  })

  it('共用行编辑器写路径（B-3a）：行 update patch 并入行草稿 → setModelTiers 整表携带钳制档 + 行刷新', async () => {
    const setModelTiers = vi.fn(async (tiers: Array<{ id: string; model: string; thinkingLevel?: string }>) => ({
      view: { status: 'ok' as const, source: 'global' as const, tiers: structuredClone(tiers), path: '/data/agent/config/model-tiers.json' },
    }))
    const wrapper = mountTiersSection({ getModelTiers: async () => ({ view: oneTierView() }), setModelTiers })
    await flushPromises()
    seedCatalog()
    await flushPromises()

    // 共用行组件上抛 patch（三分支钳制后的形态由 ModelTierRow 单源产出，此处锁设置页应用侧：
    // patch 并入行草稿 + 改动即保存整表覆盖 + DOM 跟随新模型）
    const row = wrapper.findComponent(ModelTierRow)
    expect(row.exists()).toBe(true)
    row.vm.$emit('update', { model: 'zhipu/glm-5-3', thinkingLevel: 'off' })
    await flushPromises()

    expect(setModelTiers).toHaveBeenCalledWith([{ id: 'fast', model: 'zhipu/glm-5-3', thinkingLevel: 'off' }])
    expect(document.body.querySelector('[data-testid="tier-model-btn-fast"]')!.textContent).toContain('GLM-5.3 Flash')
  })
})

describe('在途保存与编辑合并（A-P1 回归：单飞锁 + 排队编辑 + 回包不覆盖在途编辑）', () => {
  type Tier = { id: string; model: string; thinkingLevel?: string }

  /**
   * 桩侧载荷副本（替代 structuredClone）。vmThreads 池下组件载荷可能是 reactive Proxy（Vue 数组插装
   * 对跨 realm 原始数组走 toReactive 回退），structuredClone 对 Proxy 抛 DataCloneError → async 桩 reject →
   * 组件 drainSaves 回滚并释放锁，单飞锁断言随之失效；而宿主 structuredClone 的产物又落宿主 realm，
   * 组件 calibrateRows 后下一次写再次触发回退。Array.from 在本 realm 建新数组，展开把每行物化为普通对象。
   */
  function plainTiers(tiers: Tier[]): Tier[] {
    return Array.from(tiers, (t) => ({ ...t }))
  }

  function okView(tiers: Tier[]): ModelTiersView {
    return { status: 'ok', source: 'global', tiers: plainTiers(tiers), path: '/data/agent/config/model-tiers.json' }
  }

  function click(sel: string): void {
    const el = document.body.querySelector<HTMLElement>(sel)
    expect(el, `element ${sel}`).not.toBeNull()
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }

  const rowIds = (): string[] =>
    [...document.body.querySelectorAll('[data-testid="model-tier-row"]')].map((e) =>
      e.getAttribute('data-tier-id')!,
    )

  /** 首写挂起、后续写立即返回的保存桩：calls 记录每次载荷序，release/fail 释放首写。 */
  type HeldFirstSave = {
    setModelTiers: (tiers: Tier[]) => Promise<{ view: ModelTiersView }>
    release: (view: ModelTiersView) => void
    fail: (e: Error) => void
  }
  function heldFirstSave(calls: Tier[][]): HeldFirstSave {
    let releaseFirst!: (v: { view: ModelTiersView }) => void
    let failFirst!: (e: Error) => void
    const setModelTiers = vi.fn(async (tiers: Tier[]): Promise<{ view: ModelTiersView }> => {
      calls.push(plainTiers(tiers))
      if (calls.length === 1) {
        return new Promise<{ view: ModelTiersView }>((resolve, reject) => {
          releaseFirst = resolve
          failFirst = reject
        })
      }
      return { view: okView(tiers) }
    })
    return {
      setModelTiers,
      release: (view: ModelTiersView) => releaseFirst({ view }),
      fail: (e: Error) => failFirst(e),
    }
  }

  it('S1 逐行删光：首写在途期间删除其余两行 → 排队写以最新编辑集发出，终态空表不复活', async () => {
    const calls: Tier[][] = []
    const initial: Tier[] = ['a', 'b', 'c'].map((id) => ({ id, model: 'zhipu/glm-5-3' }))
    const { setModelTiers, release } = heldFirstSave(calls)
    mountTiersSection({ getModelTiers: async () => ({ view: okView(initial) }), setModelTiers })
    await flushPromises()
    seedCatalog()
    await flushPromises()
    expect(rowIds()).toEqual(['a', 'b', 'c'])

    click('[data-testid="tier-del-a"]') // persist#1 在途（载荷 [b,c]）
    await flushPromises()
    expect(setModelTiers).toHaveBeenCalledTimes(1)
    click('[data-testid="tier-del-b"]') // 在途编辑 → 入队
    click('[data-testid="tier-del-c"]') // 在途编辑 → 入队
    await flushPromises()
    expect(setModelTiers).toHaveBeenCalledTimes(1) // 单飞锁：在途写未返回前不并发

    release(okView(calls[0]!)) // 首写回包 = 陈旧终态 [b,c]
    await flushPromises()

    // 排队写以执行时最新编辑集（空表）发出，不以陈旧回包整表覆盖 → 三行删光终态
    expect(calls.map((c) => c.map((t) => t.id))).toEqual([['b', 'c'], [], []])
    expect(rowIds()).toEqual([])
  })

  it('S1B 在途新增：首写在途期间新增档位 → 回包后以最新编辑集重写，新行保留', async () => {
    const calls: Tier[][] = []
    const { setModelTiers, release } = heldFirstSave(calls)
    mountTiersSection({
      getModelTiers: async () => ({ view: okView([{ id: 'a', model: 'zhipu/glm-5-3' }]) }),
      setModelTiers,
    })
    await flushPromises()
    seedCatalog()
    await flushPromises()

    click('[data-testid="tier-del-a"]') // persist#1 在途（载荷 []）
    await flushPromises()
    click('[data-testid="model-tiers-add-btn"]')
    await flushPromises()
    const input = document.body.querySelector<HTMLInputElement>('[data-testid="model-tiers-add-input"]')
    expect(input).not.toBeNull()
    input!.value = 'deep'
    input!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    click('[data-testid="model-tiers-add-confirm"]') // 在途新增 → 入队
    await flushPromises()

    release(okView(calls[0]!)) // 首写回包 = 陈旧终态 []（缺 deep）
    await flushPromises()

    // 排队写携带在途新增（deep），陈旧回包校准不抹掉它
    expect(calls.map((c) => c.map((t) => t.id))).toEqual([[], ['deep']])
    expect(rowIds()).toContain('deep')
  })

  it('S2 失败回滚保在途：队尾写失败但存在排队编辑 → 不回滚抹编辑，后续写以最新编辑集发出', async () => {
    const calls: Tier[][] = []
    let failFirst!: (e: Error) => void
    const setModelTiers = vi.fn(async (tiers: Tier[]): Promise<{ view: ModelTiersView }> => {
      calls.push(plainTiers(tiers))
      if (calls.length === 1) return new Promise<{ view: ModelTiersView }>((_r, rej) => { failFirst = rej })
      return { view: okView(tiers) }
    })
    mountTiersSection({
      getModelTiers: async () => ({ view: okView([{ id: 'a', model: 'zhipu/glm-5-3' }, { id: 'b', model: 'zhipu/glm-5-3' }]) }),
      setModelTiers,
    })
    await flushPromises()
    seedCatalog()
    await flushPromises()

    click('[data-testid="tier-del-a"]') // persist#1 在途（载荷 [b]）
    await flushPromises()
    click('[data-testid="tier-del-b"]') // 在途编辑（rows = []）→ 入队
    await flushPromises()

    failFirst(new Error('runtime unavailable (disconnected)'))
    await flushPromises()

    // 失败显式上报 + 排队写以用户意图（空表）发出，不以回滚态 [a,b] 覆盖
    const { toasts } = useToast()
    expect(toasts.value.some((toast) => toast.type === 'error' && toast.message.includes('保存失败'))).toBe(true)
    expect(calls.map((c) => c.map((t) => t.id))).toEqual([['b'], []])
    expect(rowIds()).toEqual([])
  })

  it('S3 六行全删：首写在途期间五次删除 → 排队写逐个以最新编辑集发出，链排空后新写立即发出', async () => {
    const calls: Tier[][] = []
    const ids = ['a', 'b', 'c', 'd', 'e', 'f']
    const { setModelTiers, release } = heldFirstSave(calls)
    mountTiersSection({
      getModelTiers: async () => ({ view: okView(ids.map((id) => ({ id, model: 'zhipu/glm-5-3' }))) }),
      setModelTiers,
    })
    await flushPromises()
    seedCatalog()
    await flushPromises()

    click('[data-testid="tier-del-a"]')
    await flushPromises()
    for (const id of ['b', 'c', 'd', 'e', 'f']) {
      click(`[data-testid="tier-del-${id}"]`)
      await flushPromises()
    }
    expect(setModelTiers).toHaveBeenCalledTimes(1)

    release(okView(calls[0]!))
    await flushPromises()

    expect(setModelTiers).toHaveBeenCalledTimes(6) // 无合并：N+1 次整表写
    expect(calls[0]!.map((t) => t.id)).toEqual(['b', 'c', 'd', 'e', 'f'])
    expect(calls.slice(1).every((c) => c.length === 0)).toBe(true) // 首写后全部以最新编辑集（空表）发出，五行不复活
    expect(rowIds()).toEqual([])

    // 链排空：再次编辑立即发出（无挂起残留）
    click('[data-testid="model-tiers-add-btn"]')
    await flushPromises()
    const input = document.body.querySelector<HTMLInputElement>('[data-testid="model-tiers-add-input"]')!
    input.value = 'zz'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    click('[data-testid="model-tiers-add-confirm"]')
    await flushPromises()
    expect(setModelTiers).toHaveBeenCalledTimes(7)
    expect(calls[6]).toEqual([{ id: 'zz', model: 'zhipu/glm-5-3' }])
  })
})

describe('当前会话状态卡（F11：徽标二态 + 恢复继承）', () => {
  function seedActiveSession(id: string): void {
    useSessionStore().setActiveId(id)
  }

  it('source=session（覆盖态）：徽标「本会话覆盖」+ 恢复继承链接在场；点击调 session.clearModelTiers', async () => {
    seedActiveSession('s-active')
    vi.mocked(sessionApi.getModelTiers).mockResolvedValueOnce({
      sessionId: 's-active',
      view: { status: 'ok', source: 'session', tiers: [{ id: 'fast', model: 'zhipu/glm-5-3', thinkingLevel: 'medium' }], path: '/data/ext-sessions/s-active/model-tiers.json' },
    })
    vi.mocked(sessionApi.clearModelTiers).mockResolvedValueOnce({
      sessionId: 's-active',
      view: { status: 'empty', source: 'none', tiers: [], path: '/data/ext-sessions/s-active/model-tiers.json' },
    })
    mountTiersSection({ getModelTiers: async () => ({ view: oneTierView() }) })
    await flushPromises()
    seedCatalog()
    await flushPromises()

    expect(document.body.querySelector('[data-testid="model-tiers-session-card"]')).not.toBeNull()
    expect(document.body.querySelector('[data-testid="model-tiers-source-badge"]')!.textContent).toContain('本会话覆盖')
    const resetBtn = document.body.querySelector<HTMLElement>('[data-testid="model-tiers-reset-override"]')
    expect(resetBtn).not.toBeNull()
    resetBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(sessionApi.clearModelTiers).toHaveBeenCalledWith('s-active')
    // 清除后徽标回「继承全局默认」（session.modelTiers reply 读回终态校准，无乐观回显）
    expect(document.body.querySelector('[data-testid="model-tiers-source-badge"]')!.textContent).toContain('继承全局默认')
    expect(document.body.querySelector('[data-testid="model-tiers-reset-override"]')).toBeNull()
  })

  it('source=global（继承态）：徽标「继承全局默认」+ 恢复继承链接不在场', async () => {
    seedActiveSession('s-inherit')
    vi.mocked(sessionApi.getModelTiers).mockResolvedValueOnce({
      sessionId: 's-inherit',
      view: { status: 'ok', source: 'global', tiers: [{ id: 'fast', model: 'zhipu/glm-5-3' }], path: '/data/agent/config/model-tiers.json' },
    })
    mountTiersSection({ getModelTiers: async () => ({ view: oneTierView() }) })
    await flushPromises()
    seedCatalog()
    await flushPromises()
    expect(document.body.querySelector('[data-testid="model-tiers-source-badge"]')!.textContent).toContain('继承全局默认')
    expect(document.body.querySelector('[data-testid="model-tiers-reset-override"]')).toBeNull()
  })
})

describe('损坏态（F14：不回落、不显示空表）', () => {
  it('invalid view → 错误卡（path + 原因）在场，行编辑器与添加入口不渲染', async () => {
    mountTiersSection({ getModelTiers: async () => ({ view: oneTierView('invalid') }) })
    await flushPromises()
    expect(document.body.querySelector('[data-testid="model-tiers-corrupt"]')).not.toBeNull()
    expect(document.body.querySelector('[data-testid="model-tiers-corrupt-path"]')!.textContent).toContain('model-tiers.json')
    expect(document.body.querySelector('[data-testid="model-tiers-corrupt-error"]')!.textContent).toContain('unsupported version 2')
    expect(document.body.querySelector('[data-testid="model-tier-row"]')).toBeNull()
    expect(document.body.querySelector('[data-testid="model-tiers-add-btn"]')).toBeNull()
  })
})
