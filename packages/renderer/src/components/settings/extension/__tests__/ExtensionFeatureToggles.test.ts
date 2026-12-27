// trellis-case:case-b-extension-ui-01
// W0 ExtensionPage 子开关 UI：声明了 features 的 builtin 包渲染子开关行；infrastructure 整包开关隐藏、
// 子开关可见可关；切换走 transport toggleExtensionFeature（乐观 + 失败回滚 + 就近错误 + reply 刷新）。
import { extensionApiMock, extensionApiModule, setupExtensionPageTest, teardownExtensionPage } from '../../../../__tests__/helpers/extension-page-harness'
import ExtensionPage from '@/components/settings/extension/ExtensionPage.vue'
import { createSettingsStore, getSettingsStore, provideSettingsStore } from '@taiji/core'
import type { ExtensionInfo } from '@taiji/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/api', () => extensionApiModule())
vi.mock('@/api/domains/settings', () => ({
  getDataDir: vi.fn(() => Promise.resolve('~/.taiji-dev')),
  chooseDirectory: vi.fn(() => Promise.resolve(null)),
}))

setupExtensionPageTest()
;(
  globalThis as unknown as { ResizeObserver?: unknown }
).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const GOAL = '@zhushanwen/pi-goal'
const INFRA = '@zhushanwen/pi-system-prompt'
const CANVAS = '@zhushanwen/pi-canvas'

function goalExt(): ExtensionInfo {
  return {
    name: GOAL,
    displayName: GOAL,
    dirName: 'goal',
    version: '1.0.0',
    description: 'goal',
    path: '/ext/goal',
    enabled: true,
    source: 'built-in',
    layer: 'builtin',
    tier: 'feature',
    features: [
      { id: 'plan', label: 'Plan mode', enabled: true },
      { id: 'todo', label: 'Todo list', enabled: false },
    ],
  }
}

function infraExt(): ExtensionInfo {
  return {
    name: INFRA,
    displayName: INFRA,
    dirName: 'system-prompt',
    version: '1.0.0',
    description: 'system prompt',
    path: '/ext/system-prompt',
    enabled: true,
    source: 'built-in',
    layer: 'builtin',
    tier: 'infrastructure',
    features: [{ id: 'trace', label: 'Trace', enabled: true }],
  }
}

function canvasExt(): ExtensionInfo {
  return {
    name: CANVAS,
    displayName: CANVAS,
    dirName: 'canvas',
    version: '1.0.0',
    description: 'canvas',
    path: '/ext/canvas',
    enabled: true,
    source: 'built-in',
    layer: 'builtin',
    tier: 'feature',
  }
}

const ALL = [goalExt(), infraExt(), canvasExt()]

let wrapper: ReturnType<typeof mount> | null = null

beforeEach(() => {
  provideSettingsStore(createSettingsStore())
  getSettingsStore().extensions.value = ALL.map((e) => ({ ...e }))
})

afterEach(() => {
  teardownExtensionPage(wrapper)
  wrapper = null
})

async function mountPage(): Promise<void> {
  wrapper = mount(ExtensionPage, {
    props: { extensions: getSettingsStore().extensions.value },
    attachTo: document.body,
  })
  await flushPromises()
}

describe('ExtensionPage 子开关行', () => {
  it('声明了 features 的包渲染子开关行（label + Switch）；未声明不渲染', async () => {
    await mountPage()
    const goalRow = wrapper!.find(`[data-testid="extension-feature-${GOAL}-plan"]`)
    expect(goalRow.exists()).toBe(true)
    expect(goalRow.text()).toContain('Plan mode')
    expect(goalRow.find('[role="switch"]').exists()).toBe(true)

    const todoRow = wrapper!.find(`[data-testid="extension-feature-${GOAL}-todo"]`)
    expect(todoRow.text()).toContain('Todo list')

    // 未声明 features 的包不渲染子开关块
    const canvasCard = wrapper!.findAll('[data-testid="extension-features"]')
    expect(canvasCard.length).toBe(2) // goal + infra
    expect(wrapper!.html()).not.toContain(`extension-feature-${CANVAS}`)
  })

  it('infrastructure 整包开关仍隐藏、子开关可见可关', async () => {
    await mountPage()
    const traceRow = wrapper!.find(`[data-testid="extension-feature-${INFRA}-trace"]`)
    expect(traceRow.exists()).toBe(true)
    expect(traceRow.find('[role="switch"]').exists()).toBe(true)
    // 整包开关计数 = 2（goal + canvas 两个 feature tier 行）；infrastructure 行无整包开关
    const mainSwitches = wrapper!
      .findAll('[role="switch"]')
      .filter((s) => {
        const label = s.attributes('aria-label') ?? ''
        return label === '禁用扩展' || label === '启用扩展'
      })
    expect(mainSwitches.length).toBe(2)
    // infra 子开关的 aria-label 是 feature label（可操作）
    expect(traceRow.find('[role="switch"]').attributes('aria-label')).toBe('Trace')
  })

  it('切换子开关 → transport toggleExtensionFeature（乐观改 + reply 刷新）', async () => {
    await mountPage()
    const reply = {
      extensions: [
        {
          ...goalExt(),
          features: [
            { id: 'plan', label: 'Plan mode', enabled: false },
            { id: 'todo', label: 'Todo list', enabled: false },
          ],
        },
        infraExt(),
        canvasExt(),
      ],
    }
    extensionApiMock.toggleFeature.mockResolvedValueOnce(reply)

    const row = wrapper!.find(`[data-testid="extension-feature-${GOAL}-plan"]`)
    await row.find('[role="switch"]').trigger('click')
    await flushPromises()

    expect(extensionApiMock.toggleFeature).toHaveBeenCalledWith(GOAL, 'plan', false)
    expect(getSettingsStore().extensions.value.find((e) => e.name === GOAL)?.features?.[0]?.enabled).toBe(false)
  })

  it('失败回滚乐观值 + 就近错误显示', async () => {
    await mountPage()
    extensionApiMock.toggleFeature.mockRejectedValueOnce(new Error('boom'))

    const row = wrapper!.find(`[data-testid="extension-feature-${GOAL}-plan"]`)
    await row.find('[role="switch"]').trigger('click')
    await flushPromises()

    // 乐观值已回滚（store 仍为 enabled=true）
    expect(getSettingsStore().extensions.value.find((e) => e.name === GOAL)?.features?.[0]?.enabled).toBe(true)
    expect(wrapper!.text()).toContain('boom')
  })
})
