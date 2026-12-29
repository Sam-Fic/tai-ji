// trellis-case:case-b-extension-ui-01
// W0 ExtensionPage 子开关 UI：声明了 features 的 builtin 包渲染子开关行；infrastructure 整包开关隐藏、
// 子开关可见可关；切换走 transport toggleExtensionFeature（乐观 + 失败回滚 + 就近错误 + reply 刷新）。
import { extensionApiMock, extensionApiModule, setupExtensionPageTest, teardownExtensionPage } from '../../../../__tests__/helpers/extension-page-harness'
import ExtensionPage from '@/components/settings/extension/ExtensionPage.vue'
import { createSettingsStore, getSettingsStore, provideSettingsStore } from '@taiji/core'
import { extensionFeatureDeclarationsOf, extensionFeatureLabelKey } from '@taiji/shared'
import type { ExtensionInfo } from '@taiji/shared'
import enSettings from '@taiji/ui/locale/en-US/settings'
import zhSettings from '@taiji/ui/locale/zh-CN/settings'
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
const INFRA = '@zhushanwen/pi-host-bridge'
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
      // locale 无键的声明：UI 应回落 manifest label 原文（回落语义锁定用）
      { id: 'customFeature', label: 'Fallback Label', enabled: true },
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
    expect(goalRow.text()).toContain('计划模式')
    expect(goalRow.find('[role="switch"]').exists()).toBe(true)

    const todoRow = wrapper!.find(`[data-testid="extension-feature-${GOAL}-todo"]`)
    expect(todoRow.text()).toContain('任务列表')

    // locale 无键的声明回落 manifest label 原文
    const fallbackRow = wrapper!.find(`[data-testid="extension-feature-${GOAL}-customFeature"]`)
    expect(fallbackRow.exists()).toBe(true)
    expect(fallbackRow.text()).toContain('Fallback Label')
    expect(fallbackRow.find('[role="switch"]').attributes('aria-label')).toBe('Fallback Label')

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
    // infra 子开关的 aria-label 是 locale 化的 feature 文案（可操作）
    expect(traceRow.find('[role="switch"]').attributes('aria-label')).toBe('系统提示留痕')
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

// ── 子开关文案 locale 全量锁：声明（mandatory-extensions.json）与双侧 locale 键的对账 ──
// 新包/新子开关声明进来时：计数断言先红（提醒补键），补键后逐键解析断言锁定 zh/en 均非空。
describe('子开关文案 locale 全量锁', () => {
  /** 声明了子开关的全部 builtin 包（与 shared extension-features.ts 头部清单同源） */
  const DECLARED_PACKAGES = [
    '@zhushanwen/pi-goal',
    '@zhushanwen/pi-session',
    '@zhushanwen/pi-permission',
    '@zhushanwen/pi-host-bridge',
    '@zhushanwen/pi-provider',
    '@zhushanwen/pi-base-tools',
  ] as const

  function resolvePath(root: unknown, path: string): unknown {
    let cur: unknown = root
    for (const part of path.split('.')) {
      if (cur == null || typeof cur !== 'object') return undefined
      cur = (cur as Record<string, unknown>)[part]
    }
    return cur
  }

  it('6 个声明包的子开关声明总数为 15（新增声明须同步补双侧 locale 键）', () => {
    const total = DECLARED_PACKAGES.reduce(
      (n, pkg) => n + extensionFeatureDeclarationsOf(pkg).length,
      0,
    )
    expect(total).toBe(15)
  })

  it('每条声明的 label 键在 zh-CN / en-US locale 树均能解析出非空字符串', () => {
    for (const pkg of DECLARED_PACKAGES) {
      for (const decl of extensionFeatureDeclarationsOf(pkg)) {
        const key = extensionFeatureLabelKey(pkg, decl.id)
        // settings locale 模块默认导出即 settings 命名空间内容，按真实 i18n 消息树包一层再解析完整键
        for (const [localeName, tree] of [
          ['zh-CN', { settings: zhSettings }],
          ['en-US', { settings: enSettings }],
        ] as const) {
          const resolved = resolvePath(tree, key)
          expect(resolved, `${localeName} 缺键: ${key}`).toBeTypeOf('string')
          expect(String(resolved).length, `${localeName} 空串: ${key}`).toBeGreaterThan(0)
        }
      }
    }
  })
})
