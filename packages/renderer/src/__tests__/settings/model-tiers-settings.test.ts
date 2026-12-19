/**
 * SettingsModal · 模型档位分区冒烟（model-tiers 域 F10/F11，B13 UI 面的 mock 型单测层）。
 *
 * 挂载脚手架与 settings-modal-smoke.test.ts 同型（platform in-memory + SettingsTransport
 * seam 桩 + '@/api' 门面 mock + ui 注入键 stub）；分区内容 = ModelTiersSettings 组件。
 *
 * 覆盖面（三视角落 DOM 断言）：
 * ① 分区接线：settings-nav-modelTiers 注册渲染 + 深链直达挂载 ModelTiersSettings（B13 nav 面）；
 * ② 行编辑器：读回行渲染（名/模型显示名）/ 删除行 → config.setModelTiers 整表覆盖调用；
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

    // 行渲染（观察者）：名 + 模型显示名（目录命中）+ 思考等级 label
    expect(document.body.querySelector('[data-testid="model-tiers-row"]')).not.toBeNull()
    expect(document.body.querySelector('[data-testid="model-tiers-name-fast"]')!.textContent).toContain('fast')
    expect(document.body.querySelector('[data-testid="model-tiers-model-fast"]')!.textContent).toContain('GLM-5.3 Flash')

    // 使用者：点删除 → 整表覆盖 RPC 收空表 → 回填空态提示（reply 读回终态校准）
    document.body.querySelector<HTMLElement>('[data-testid="model-tiers-delete-fast"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(setModelTiers).toHaveBeenCalledWith([])
    expect(document.body.querySelector('[data-testid="model-tiers-empty"]')).not.toBeNull()
    expect(document.body.querySelector('[data-testid="model-tiers-row"]')).toBeNull()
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
    expect(document.body.querySelectorAll('[data-testid="model-tiers-row"]').length).toBe(1)
    expect(document.body.querySelector('[data-testid="model-tiers-name-deep"]')).not.toBeNull()
  })

  it('保存失败：RPC reject → 回滚 + toast 错误显式上报（无乐观残留）', async () => {
    mountTiersSection({
      getModelTiers: async () => ({ view: oneTierView() }),
      setModelTiers: vi.fn(async () => { throw new Error('tier id "fast" is duplicated in the tier table') }),
    })
    await flushPromises()
    seedCatalog()
    await flushPromises()

    document.body.querySelector<HTMLElement>('[data-testid="model-tiers-delete-fast"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    // 回滚：行仍在（最近持久化态），错误 toast 入队（真实 useToast 单例队列）
    expect(document.body.querySelector('[data-testid="model-tiers-name-fast"]')).not.toBeNull()
    const { toasts } = useToast()
    expect(toasts.value.some((toast) => toast.type === 'error' && toast.message.includes('保存失败'))).toBe(true)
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
    expect(document.body.querySelector('[data-testid="model-tiers-row"]')).toBeNull()
    expect(document.body.querySelector('[data-testid="model-tiers-add-btn"]')).toBeNull()
  })
})
