/**
 * SettingsModal 懒加载错误态的 Esc 退出通道（provider-aggregation 验收登记实证 + 回归锁定）。
 *
 * 背景：SettingsModal 经 defineAsyncComponent 懒加载（AppShell，v-if 门控），装载失败时
 * errorComponent（AsyncErrorFallback overlay，模态表面 'async-error-fallback-overlay'）
 * 替换其挂载——SettingsModal 自身的 window 级 Esc 兜底监听随组件消失，而占位表面在
 * modal-surface-registry 登记 yieldsEsc ⇒ 编排器 Esc 分支让位后无人消费。文案
 * （common.loadFailedHint「Esc / ⌘W 可退出」）承诺的退出通道在此态是否真实可用，由本文件
 * 以组件级真实事件驱动判定。
 *
 * 装配复刻（与 AppShell.vue 同构）：useKeyOrchestrator（AppShell setup 首位注册）+
 * defineAsyncComponent（loader 失败 / errorComponent = overlay 包装）+ v-if settingsOpen
 * 宿主。组件件全部用实装（createLazyChunkRetry / AsyncErrorFallback / 编排器 / 登记表），
 * 仅宿主装配为最小复刻。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/settings/settings-error-esc.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineAsyncComponent, defineComponent, h, ref } from 'vue'
import type { Component } from 'vue'
import AsyncErrorFallback from '@/components/ui/AsyncErrorFallback.vue'
import { createLazyChunkRetry } from '@/components/ui/lazy-chunk-retry'
import {
  registerModalSurface,
  resetModalSurfaceRegistry,
  isModalSurfaceOpen,
} from '@/composables/features/app/modal-surface-registry'
import {
  useKeyOrchestrator,
  _resetKeyOrchestratorForTest,
} from '@/composables/features/app/key-orchestrator'
import { useSettingsErrorEsc } from '@/composables/shell/useSettingsErrorEsc'

/** overlay 包装（复刻 AppShell 的 SettingsModalFallback：defineAsyncComponent 的
 *  errorComponent 只收 error prop，overlay 由包装固定传入） */
const OverlayFallbackShell = defineComponent({
  name: 'OverlayFallbackShell',
  props: { error: null },
  setup: (fallbackProps) => () => h(AsyncErrorFallback, { error: fallbackProps.error, overlay: true }),
})

function escEvent(): KeyboardEvent {
  return new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
}

/**
 * 挂载懒加载宿主（复刻 AppShell 装配全量：编排器首位注册 + 错误态 Esc 兜底 + v-if 门控 +
 * v-model:open 形态）。loader 由调用方给定（恒失败 / 两态切换）。
 */
function mountHost(loader: () => Promise<Component>) {
  const settingsOpen = ref(true)
  const retry = createLazyChunkRetry(loader)
  const LazySettings = defineAsyncComponent({
    loader: retry.loader,
    loadingComponent: OverlayFallbackShell,
    errorComponent: OverlayFallbackShell,
    delay: 0,
    onError: retry.onError,
  })
  const Host = defineComponent({
    setup() {
      useKeyOrchestrator()
      useSettingsErrorEsc(
        () => settingsOpen.value,
        () => retry.failed.value,
        () => { settingsOpen.value = false },
      )
      return () => (settingsOpen.value ? h(LazySettings) : null)
    },
  })
  const host = mount(Host, { attachTo: document.body })
  return { host, settingsOpen, retry }
}

/** 正常态设置页 stub（loader 成功分支的 resolved 组件；自身无任何 Esc 通道） */
const LoadedSettingsStub = defineComponent({
  name: 'LoadedSettingsStub',
  setup: () => () => h('div', { 'data-testid': 'settings-loaded' }),
})

beforeEach(() => {
  setActivePinia(createPinia())
  resetModalSurfaceRegistry()
})

enableAutoUnmount(afterEach)

afterEach(() => {
  _resetKeyOrchestratorForTest()
  resetModalSurfaceRegistry()
})

describe('SettingsModal 懒加载错误态 Esc 退出（AsyncErrorFallback overlay 占位）', () => {
  const failLoader = (): Promise<never> => Promise.reject(new Error('chunk load failed'))

  it('错误态按 Esc 关闭设置弹层（defaultPrevented + 占位卸载）', async () => {
    const { settingsOpen } = mountHost(failLoader)
    await flushPromises()

    // 前提锁定：错误态呈现（无重试按钮）+ 占位表面已注册（编排器让位的判定来源）
    expect(document.body.querySelector('[data-testid="async-error-fallback"]')).not.toBeNull()
    expect(isModalSurfaceOpen('async-error-fallback-overlay')).toBe(true)

    // 真实事件驱动：window keydown Escape（焦点任意位置，bubble 相位）
    const evt = escEvent()
    window.dispatchEvent(evt)
    await flushPromises()

    expect(evt.defaultPrevented, 'Esc 被消费（preventDefault）').toBe(true)
    expect(settingsOpen.value, 'settingsOpen 已关（关闭路径生效）').toBe(false)
    expect(
      document.body.querySelector('[data-testid="async-error-fallback"]'),
      '占位随宿主关闭卸载',
    ).toBeNull()
  })

  it('其他让位成员开着 → Esc 归内层（错误态不自关，内层让位口径同 SettingsModal 兜底）', async () => {
    const { settingsOpen } = mountHost(failLoader)
    await flushPromises()

    // 模拟占位上叠着另一让位成员（search-modal 族 yieldsEsc）
    const dispose = registerModalSurface({ surface: 'search-modal', key: 'esc-yield-stub', isOpen: () => true })
    const evt = escEvent()
    window.dispatchEvent(evt)
    await flushPromises()

    // 让位口径（同 SettingsModal window 兜底）：不动作、不消费（defaultPrevented=false，
    // 事件留给真实内层消费者），错误态不自关
    expect(evt.defaultPrevented, '让位不消费事件').toBe(false)
    expect(settingsOpen.value, '错误态不自关').toBe(true)
    expect(document.body.querySelector('[data-testid="async-error-fallback"]')).not.toBeNull()
    dispose()
  })

  it('正常态零介入：加载成功后宿主兜底退出，Esc 不被宿主抢消费', async () => {
    const { settingsOpen, retry } = mountHost(() => Promise.resolve(LoadedSettingsStub))
    await flushPromises()

    // 正常态呈现（SettingsModal 本体在位），failed 已随成功复位
    expect(document.body.querySelector('[data-testid="settings-loaded"]')).not.toBeNull()
    expect(document.body.querySelector('[data-testid="async-error-fallback"]')).toBeNull()
    expect(retry.failed.value, 'loader 成功复位 failed').toBe(false)

    // Esc：编排器全关态不动作，宿主兜底已随 failed=false 卸载 → 关闭路径不触发
    // （正常态 Esc 归 SettingsModal 自身通道，其内层弹层让位语义不被宿主干扰）
    const evt = escEvent()
    window.dispatchEvent(evt)
    await flushPromises()

    expect(evt.defaultPrevented, '正常态无消费者（编排器全关 + 宿主兜底已卸载）').toBe(false)
    expect(settingsOpen.value, '正常态弹层不被宿主兜底关闭').toBe(true)
    expect(document.body.querySelector('[data-testid="settings-loaded"]')).not.toBeNull()
  })

  it('失败 → Esc 关闭 → 重开加载成功：failed 复位，正常态 Esc 不再走错误兜底', async () => {
    let failFirst = true
    const { settingsOpen, retry } = mountHost(() =>
      failFirst ? Promise.reject(new Error('chunk load failed')) : Promise.resolve(LoadedSettingsStub),
    )
    await flushPromises()

    // 第一轮失败：错误态 Esc 关闭（文案承诺的「关闭后重新打开」出路真实可用）
    expect(document.body.querySelector('[data-testid="async-error-fallback"]')).not.toBeNull()
    window.dispatchEvent(escEvent())
    await flushPromises()
    expect(settingsOpen.value).toBe(false)
    expect(document.body.querySelector('[data-testid="async-error-fallback"]')).toBeNull()

    // 重开（v-if 重挂 = 全新一轮 fresh load）：第二轮成功 → 正常态，failed 复位
    failFirst = false
    settingsOpen.value = true
    await flushPromises()
    expect(document.body.querySelector('[data-testid="settings-loaded"]')).not.toBeNull()
    expect(retry.failed.value, '重开成功后 failed 复位（宿主兜底退出）').toBe(false)

    // 正常态 Esc 不被宿主兜底关闭（消费权归 SettingsModal 自身通道）
    window.dispatchEvent(escEvent())
    await flushPromises()
    expect(settingsOpen.value, '正常态弹层保持开着').toBe(true)
  })
})

// ======== 来源：settings-i18n.test.ts（U10 settings 文案 i18n 渲染——同目录零 mock
// settings 回归面归并；本节原 node 环境纯 locale 结构断言，DOM 环境下断言语义不变。
// 隔离契约保持：宿主零 vi.mock/vi.doMock('@/i18n')，真实 i18n 实例不被遮蔽）========
import i18n, { setLocale } from '@/i18n'

describe('U10: settings UI 文案经 i18n 渲染', () => {
  it('zh-CN locale 含完整 settings namespace 且 t() 返回中文', async () => {
    await setLocale('zh-CN')
    // 菜单标题/描述
    expect(i18n.global.t('settings.title')).toBe('设置')
    expect(i18n.global.t('settings.dialogDescription')).toBe('配置供应商 / 技能 / 子代理 / Pi 扩展 / 系统提示词 / 系统')
    expect(i18n.global.t('settings.menu.providerDesc')).toBe('配置模型供应商与 API Key')
    expect(i18n.global.t('settings.menu.systemDesc')).toBe('语言、提示音与快捷键偏好')
    // 菜单 tab 名（中文化）
    expect(i18n.global.t('settings.menu.provider')).toBe('供应商')
    expect(i18n.global.t('settings.menu.skill')).toBe('技能')
    expect(i18n.global.t('settings.menu.agent')).toBe('子代理')
    expect(i18n.global.t('settings.menu.extension')).toBe('扩展')
    expect(i18n.global.t('settings.menu.system')).toBe('系统')
    // provider 页
    expect(i18n.global.t('settings.provider.add')).toBe('添加供应商')
    expect(i18n.global.t('settings.provider.modelsCount', { count: 5 })).toBe('5 模型')
    expect(i18n.global.t('settings.provider.deleteConfirmTitle', { name: 'OpenAI' })).toBe('删除 OpenAI？')
    // providerEdit（2026-10-21 provider 级一键测试退役为 per-model 行内测试，断言现行 modelTestOk 具名插值键）
    expect(i18n.global.t('settings.providerEdit.modelTestOk', { seconds: 2 })).toBe('连接成功 · 2s')
    // extension
    expect(i18n.global.t('settings.extension.recommendedTitle')).toBe('推荐扩展')
    expect(i18n.global.t('settings.extension.discoverResultTitle', 2, { named: { count: 2 } })).toBe('发现 2 个候选')
    expect(i18n.global.t('settings.extension.contributionsEntry')).toBe('插件贡献')
    expect(i18n.global.t('settings.extension.contributionsDesc')).toBe('查看插件挂载点贡献与可用性')
    // system 页（含字体大小新增 key）
    expect(i18n.global.t('settings.system.fontLarge')).toBe('大')
    expect(i18n.global.t('settings.system.shortcutTitle')).toBe('快捷键')
    // resource
    expect(i18n.global.t('settings.resource.discovered', { label: 'Skill' })).toBe('已发现的 Skill')
    // loadPaths
    expect(i18n.global.t('settings.loadPaths.title')).toBe('加载路径')
    // 命令名（快捷键展示用）
    expect(i18n.global.t('settings.command.new-session')).toBe('新建任务')
    expect(i18n.global.t('settings.command.toggle-sidebar')).toBe('收起侧栏')
    // 网络代理页（llm-network-proxy U4：menu 项 + network 命名空间三卡文案）
    expect(i18n.global.t('settings.menu.networkProxy')).toBe('网络代理')
    expect(i18n.global.t('settings.menu.networkProxyDesc')).toBe('配置 LLM 出站代理服务器与分流规则')
    expect(i18n.global.t('settings.network.serverCard')).toBe('代理服务器')
    expect(i18n.global.t('settings.network.enabled')).toBe('启用网络代理')
    expect(i18n.global.t('settings.network.authPairHint')).toBe('用户名与密码须成对填写，或同时留空')
    expect(i18n.global.t('settings.network.savedToast')).toBe('已保存，自下一轮对话起生效')
    expect(i18n.global.t('settings.network.providerCard')).toBe('按服务商配置')
    expect(i18n.global.t('settings.network.colProxy')).toBe('走代理')
    expect(i18n.global.t('settings.network.colIpv4')).toBe('强制 IPv4')
    expect(i18n.global.t('settings.network.noBaseUrl')).toBe('未配置 baseURL')
    expect(i18n.global.t('settings.network.rangeAll')).toBe('累计')
    expect(i18n.global.t('settings.network.truncatedNote')).toBe('累计数据基于保留的历史窗口，更早的记录已清理')
    expect(i18n.global.t('settings.network.testElapsed', { ms: 42 })).toBe('耗时 42 ms')
  })

  it('en-US locale 含完整 settings namespace 且 t() 返回英文', async () => {
    await setLocale('en-US')
    expect(i18n.global.t('settings.title')).toBe('Settings')
    expect(i18n.global.t('settings.dialogDescription')).toBe('Configure Provider / Skill / Agent / Pi Extension / System Prompt / System')
    expect(i18n.global.t('settings.menu.providerDesc')).toBe('Configure model providers and API keys')
    expect(i18n.global.t('settings.menu.systemDesc')).toBe('Language, sounds and shortcut preferences')
    // 注：tab 名曾为 Pi Extension（b416f8cdb），后改回 Extension（dialogDescription 仍保留 Pi Extension 措辞）
    expect(i18n.global.t('settings.menu.extension')).toBe('Extension')
    expect(i18n.global.t('settings.provider.add')).toBe('Add Provider')
    expect(i18n.global.t('settings.provider.modelsCount', { count: 5 })).toBe('5 models')
    expect(i18n.global.t('settings.provider.deleteConfirmTitle', { name: 'OpenAI' })).toBe('Delete OpenAI?')
    expect(i18n.global.t('settings.providerEdit.modelTestOk', { seconds: 2 })).toBe('Connected · 2s')
    expect(i18n.global.t('settings.extension.recommendedTitle')).toBe('Recommended')
    // 复数键（pipe 语法，t(key, count, { named })，对齐 sidebar.deleteFolderPartialFailed 先例）
    expect(i18n.global.t('settings.extension.discoverResultTitle', 2, { named: { count: 2 } })).toBe('Found 2 candidates')
    expect(i18n.global.t('settings.extension.discoverResultTitle', 1, { named: { count: 1 } })).toBe('Found 1 candidate')
    expect(i18n.global.t('settings.extension.contributionsEntry')).toBe('Plugin Contributions')
    expect(i18n.global.t('settings.extension.contributionsDesc')).toBe('View plugin mount point contributions and availability')
    expect(i18n.global.t('settings.system.fontLarge')).toBe('Large')
    expect(i18n.global.t('settings.system.shortcutTitle')).toBe('Shortcuts')
    expect(i18n.global.t('settings.resource.discovered', { label: 'Skill' })).toBe('Discovered Skill')
    expect(i18n.global.t('settings.loadPaths.title')).toBe('Load paths')
    expect(i18n.global.t('settings.command.new-session')).toBe('New session')
    expect(i18n.global.t('settings.command.toggle-sidebar')).toBe('Toggle sidebar')
    // 网络代理页（llm-network-proxy U4：menu 项 + network 命名空间三卡文案，en-US 侧完整）
    expect(i18n.global.t('settings.menu.networkProxy')).toBe('Network Proxy')
    expect(i18n.global.t('settings.menu.networkProxyDesc')).toBe('Configure LLM outbound proxy server and routing rules')
    expect(i18n.global.t('settings.network.serverCard')).toBe('Proxy Server')
    expect(i18n.global.t('settings.network.enabled')).toBe('Enable network proxy')
    expect(i18n.global.t('settings.network.authPairHint')).toBe('Username and password must be filled as a pair, or both left empty')
    expect(i18n.global.t('settings.network.savedToast')).toBe('Saved. Takes effect from the next conversation turn')
    expect(i18n.global.t('settings.network.providerCard')).toBe('Per-provider Routing')
    expect(i18n.global.t('settings.network.colProxy')).toBe('Via proxy')
    expect(i18n.global.t('settings.network.colIpv4')).toBe('Force IPv4')
    expect(i18n.global.t('settings.network.noBaseUrl')).toBe('No baseURL configured')
    expect(i18n.global.t('settings.network.rangeAll')).toBe('All time')
    expect(i18n.global.t('settings.network.truncatedNote')).toBe('All-time stats cover the retained history window; older records have been trimmed')
    expect(i18n.global.t('settings.network.testElapsed', { ms: 42 })).toBe('took 42 ms')
  })

  it('切换 locale 后同一 key 返回不同文案（响应式切换生效）', async () => {
    await setLocale('zh-CN')
    expect(i18n.global.t('settings.title')).toBe('设置')
    await setLocale('en-US')
    expect(i18n.global.t('settings.title')).toBe('Settings')
  })

  it('missing key 回退到 key 本身（非 undefined，便于发现遗漏）', async () => {
    await setLocale('en-US')
    // 用一个不存在的 key 验证 fallback 行为（vue-i18n 默认返回 key 字符串）
    expect(i18n.global.t('settings.nonexistent.key')).toBe('settings.nonexistent.key')
  })
})
