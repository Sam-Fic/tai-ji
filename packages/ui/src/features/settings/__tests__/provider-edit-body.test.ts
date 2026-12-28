/**
 * ProviderEditBody 组件级单测（ui 包 · PR #187 Gate-1.6 增量覆盖）。
 *
 * 覆盖验收标准（B-1 凭证区条件化 + B-2 模型区混合列表 + save payload）：
 * ① oauth 型 catalog provider：已登录状态区（relogin / logout 按钮、logout 点击上抛），
 *    隐藏 API key 输入；未登录态渲染登录入口
 * ② api_key 型：渲染 API key 输入，不渲染 OAuth 状态区
 * ③ 形态切换确认弹窗：oauth→api_key 与 api_key→oauth 双向（确认执行切换、取消不动凭证）；
 *    oauth→api_key 空 key 保存被检查阻断
 * ④ 混合模型列表（catalog）：builtin 条目只读 + Built-in 徽章；override 条目可编辑/可删 +
 *    Custom 徽章；手动添加入口开放
 * ⑤ save payload：models 只含 override 条目（builtin id 不回传）+ authMethod 字段
 * ⑥ 添加模型表单 reasoning 思考开关（D4「GLM 思考等级被钳 off」事故修复范围）：
 *    aria-label 可定位 + aria-checked 随点击翻转 + 翻转结果透传进 save payload
 *
 * 与 renderer 端 provider-edit-body-phase-b.test.ts 的差异（mock 层全部换 injection stub）：
 *  - QUOTA_CONFIGURE_FACTORY_KEY provide 最小 QuotaConfigureModule 桩工厂（对齐 core
 *    quota-configure-module.ts 契约），零 renderer import（ui 包铁律）；quota 行为级覆盖
 *    （齐备性 / payload / carry-in 文案）归 renderer 端真实 module 集成测试
 *  - SETTINGS_TOAST_KEY provide vi.fn stub（save 成功 toast 断言）
 *  - provideSettingsTransport / providePlatform（@taiji/core 模块级单例注入，
 *    useProviderEdit 的 setProvider/discoverModels 经 transport spy 断言）
 *  - vue-i18n 经 vitest.setup mock（t() 返回 key）→ 全部文案断言用 i18n key / data-testid
 *
 * 测试模式：Dialog teleport 到 body，mount attachTo: document.body 后用
 * document.body.querySelector 查询（对齐 OAuthDialog.test.ts 模式）。
 * ModelListSection 不 stub（真实渲染）：B-2 徽章行 + 混合列表联动由本测试连带覆盖。
 *
 * 运行：cd packages/ui && TAIJI_TEST_DOMAIN=settings npx vitest run src/features/settings/__tests__/provider-edit-body.test.ts（本文件登记在 domain-map.json settings 域，默认档被排除）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import type { Ref } from 'vue'
import type {
  ProviderInfo,
  ProviderId,
  QuotaPreset,
  SetProviderData,
} from '@taiji/shared'
import {
  providePlatform,
  provideSettingsTransport,
  provideSettingsStore,
  createSettingsStore,
  getSettingsStore,
  __resetPlatformForTesting,
  type QuotaConfigureFactoryInputs,
  type SettingsTransport,
  type DiscoverModelsResponse,
} from '@taiji/core'
import { makeSettingsTransportStub } from '@taiji/core/testing'
import ProviderEditBody from '../provider/ProviderEditBody.vue'
import {
  SETTINGS_TOAST_KEY,
  QUOTA_CONFIGURE_FACTORY_KEY,
  type SettingsToast,
} from '../injection-keys'
import { inMemoryStorage, pickSelectOption, expectTestHints } from './helpers'
import { makeQuotaModuleStub } from '@taiji/core/testing'

// ── fixture ──

/** oauth 型 catalog provider（凭证区显示 OAuth 状态；混合列表 builtin×2 + override×1） */
const OAUTH_P: ProviderInfo = {
  id: 'kimi-coding' as ProviderId,
  name: 'Kimi Coding',
  api: 'openai-completions',
  apiKeySet: true,
  authMethod: 'oauth',
  status: 'connected',
  kind: 'catalog',
  models: [
    { id: 'kimi-k2', name: 'Kimi K2', source: 'builtin' },
    { id: 'kimi-k2-thinking', name: 'Kimi K2 Thinking', source: 'builtin' },
    { id: 'my-kimi-alias', name: 'My Kimi Alias', source: 'override' },
  ],
}

/**
 * 旧数据 OAuth provider（MF-1-2 回归）：auth.json 已有 oauth 凭据、models.json 无 apiKey
 * ⇒ runtime 聚合出 apiKeySet=true / authMethod=undefined（无显式标注可推断）。
 */
const LEGACY_OAUTH_P: ProviderInfo = {
  id: 'kimi-coding-legacy' as ProviderId,
  name: 'Kimi Coding (legacy)',
  api: 'openai-completions',
  apiKeySet: true,
  status: 'connected',
  kind: 'catalog',
  models: [{ id: 'kimi-k2', name: 'Kimi K2', source: 'builtin' }],
}

/** api_key 型 catalog provider（凭证区维持 API Key 输入；builtin×1 + override×1） */
const APIKEY_P: ProviderInfo = {
  id: 'zai-coding-cn' as ProviderId,
  name: 'Z.AI Coding CN',
  api: 'openai-completions',
  apiKeySet: true,
  authMethod: 'api_key',
  status: 'connected',
  kind: 'catalog',
  models: [
    { id: 'glm-5.3', name: 'GLM 5.3', source: 'builtin' },
    { id: 'my-glm-alias', name: 'My GLM Alias', source: 'override' },
  ],
}

/** custom provider（非 catalog：模型区走单一可编辑列表，无 builtin 只读区） */
const CUSTOM_P: ProviderInfo = {
  id: 'my-openai' as ProviderId,
  name: 'My OpenAI',
  api: 'openai-completions',
  apiKeySet: false,
  status: 'connected',
  kind: 'custom',
  models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
}

// ── M4 fixture：catalog 派生展示四态（设计 D5；runtime 已按合并模型集派生下发）──

/** 混合协议 + 混合端点（opencode-go 形态）：runtime 派生 api/baseUrl 均 undefined */
const CATALOG_MIXED_P: ProviderInfo = {
  id: 'opencode-go' as ProviderId,
  name: 'OpenCode Go',
  apiKeySet: true,
  authMethod: 'api_key',
  status: 'connected',
  kind: 'catalog',
  models: [
    { id: 'minimax-m3', name: 'MiniMax M3', api: 'anthropic-messages', baseUrl: 'https://opencode.ai/zen/go', source: 'builtin' },
    { id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', api: 'openai-completions', baseUrl: 'https://opencode.ai/zen/go/v1', source: 'builtin' },
    { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', api: 'openai-responses', baseUrl: 'https://opencode.ai/zen/go/v1', source: 'builtin' },
  ],
}

/** 单协议 + 单端点（deepseek 形态）：派生 api/baseUrl 均为该单值 */
const CATALOG_UNIFORM_P: ProviderInfo = {
  id: 'deepseek' as ProviderId,
  name: 'DeepSeek',
  api: 'openai-completions',
  baseUrl: 'https://api.deepseek.com',
  apiKeySet: true,
  authMethod: 'api_key',
  status: 'connected',
  kind: 'catalog',
  models: [
    { id: 'deepseek-chat', name: 'DeepSeek Chat', api: 'openai-completions', baseUrl: 'https://api.deepseek.com', source: 'builtin' },
  ],
}

/** 端点全空（azure-openai-responses 形态）：baseUrl 派生 undefined、api 单值 */
const CATALOG_NO_ENDPOINT_P: ProviderInfo = {
  id: 'azure-openai-responses' as ProviderId,
  name: 'Azure OpenAI (Responses)',
  api: 'azure-openai-responses',
  apiKeySet: false,
  status: 'not_configured',
  kind: 'catalog',
  models: [
    { id: 'gpt-5', name: 'GPT-5', api: 'azure-openai-responses', source: 'builtin' },
  ],
}

/** 用户网关态：provider 级 baseUrl = 网关（override 非空 baseUrl，覆盖全部模型端点） */
const CATALOG_GATEWAY_URL = 'https://gw.corp.example/opencode'
const CATALOG_GATEWAY_P: ProviderInfo = {
  ...CATALOG_MIXED_P,
  baseUrl: CATALOG_GATEWAY_URL,
}

// ── injection stub（零 renderer import：契约对齐 core quota-configure-module.ts）──

/** QUOTA_CONFIGURE_FACTORY_KEY stub 工厂（vi.fn 包装供「注入被真实消费」断言；契约门由
 *  makeQuotaModuleStub 的 QuotaConfigureModule 返回标注承担）。入参可选：preset 捕获用例
 *  经 mockImplementationOnce 收 QuotaConfigureFactoryInputs，其余用例零参兼容。 */
const quotaFactoryStub = vi.fn((_inputs?: QuotaConfigureFactoryInputs) => makeQuotaModuleStub({ state: 'ready' }))

const toastInfoSpy = vi.fn()
const toastErrorSpy = vi.fn()
const toastStub: SettingsToast = {
  error: toastErrorSpy,
  info: toastInfoSpy,
  warning: vi.fn(),
}

// ── transport / platform stub（core 模块级单例注入）──

const setProviderSpy = vi.fn(async (_id: string, _data: SetProviderData) => ({}))
/** provider-instances 设计：实例行保存走实例更新 RPC（字段域 = name / apiKey；2026-12-04 修订端点/请求头出实例面）。 */
const updateProviderInstanceSpy = vi.fn(async (_id: string, _patch: Record<string, unknown>) => ({ providerId: _id }))
/** 显式标注返回类型：M4 场景 ⑨ 需按用例注入 results / error（类型推断会把返回值收窄成 models: never[]） */
const discoverModelsSpy = vi.fn(async (): Promise<DiscoverModelsResponse> => ({ success: true, models: [] }))
/** 2026-10-18 回显：眼睛按钮拉取已存 API Key（默认无可回显凭据，用例按需 mockResolvedValue） */
const revealApiKeySpy = vi.fn(async (_providerId: string): Promise<{ available: boolean; apiKey?: string; source?: 'auth.json' | 'models.json' }> => ({ available: false }))

/** [C3] 共享 seam 桩工厂（@taiji/core/testing，全方法侧中性默认）+ 本文件两个 spy。 */
function makeTransport(): SettingsTransport {
  return makeSettingsTransportStub({
    setProvider: setProviderSpy,
    updateProviderInstance: updateProviderInstanceSpy,
    discoverModels: discoverModelsSpy,
    revealProviderApiKey: revealApiKeySpy,
  })
}

let wrapper: VueWrapper | null = null

beforeEach(() => {
  __resetPlatformForTesting()
  provideSettingsStore(createSettingsStore())
  providePlatform({
    kind: 'mock',
    storage: inMemoryStorage(),
    webSocket: { create: () => ({ readyState: 0, send: () => {}, close: () => {}, onopen: null, onclose: null, onmessage: null, onerror: null }) },
  })
  provideSettingsTransport(makeTransport())
  setProviderSpy.mockClear()
  updateProviderInstanceSpy.mockClear()
  discoverModelsSpy.mockClear()
  revealApiKeySpy.mockClear()
  revealApiKeySpy.mockResolvedValue({ available: false })
  quotaFactoryStub.mockClear()
  toastInfoSpy.mockClear()
  toastErrorSpy.mockClear()
})

afterEach(() => {
  wrapper?.unmount()
  document.body.innerHTML = ''
  wrapper = null
})

/** mount ProviderEditBody（provide injection stub；attachTo 供 Dialog teleport 查询） */
function mountBody(provider: ProviderInfo, props: Record<string, unknown> = {}): VueWrapper {
  return mount(ProviderEditBody, {
    props: { provider, oauthPresent: false, oauthSupported: true, ...props },
    attachTo: document.body,
    global: {
      provide: {
        [SETTINGS_TOAST_KEY]: toastStub,
        [QUOTA_CONFIGURE_FACTORY_KEY]: quotaFactoryStub,
      },
    },
  })
}

/** body 内元素点击（portal Dialog 内容触发 Vue @click） */
function clickBody(selector: string): void {
  const el = document.body.querySelector<HTMLElement>(selector)
  if (!el) throw new Error(`body 元素未找到: ${selector}`)
  el.click()
}

/** save payload（setProvider 第 2 参；spy 参数已类型化，无需断言收窄） */
function savePayload(index = 0): SetProviderData {
  expect(setProviderSpy.mock.calls.length).toBeGreaterThan(index)
  return setProviderSpy.mock.calls[index]![1]
}

// ══ 场景 ①：oauth 型凭证区 ═════════════════════════════════════════════════

describe('凭证区条件化：oauth 型 provider', () => {
  it('已登录态：渲染 OAuth 状态区（已登录 + relogin / logout 按钮），隐藏 API key 输入；quota 工厂经注入消费', async () => {
    wrapper = mountBody(OAUTH_P, { oauthPresent: true })
    await flushPromises()

    expect(wrapper.find('[data-testid="provider-credential-oauth"]').exists()).toBe(true)
    const status = wrapper.find('[data-testid="oauth-status-loggedin"]')
    expect(status.exists()).toBe(true)
    // t() 返回 key（vitest.setup mock）→ 断言 i18n key 而非中文文案
    expect(status.text()).toContain('settings.providerEdit.credentialOauthLoggedIn')
    const relogin = wrapper.find('[data-testid="oauth-relogin-btn"]')
    expect(relogin.exists()).toBe(true)
    expect(relogin.text().trim()).toBe('settings.providerEdit.credentialOauthRelogin')
    expect(wrapper.find('[data-testid="oauth-logout-btn"]').exists()).toBe(true)
    // oauth 形态不渲染 apiKey 输入
    expect(wrapper.find('[data-testid="provider-edit-apikey"]').exists()).toBe(false)
    // QUOTA_CONFIGURE_FACTORY_KEY 注入被真实消费（非 noop fallback）
    expect(quotaFactoryStub).toHaveBeenCalledTimes(1)
  })

  it('logout 按钮可点击（B-1 场景 C：config.oauthLogout RPC 已落地）→ 上抛 oauth-logout', async () => {
    wrapper = mountBody(OAUTH_P, { oauthPresent: true })
    await flushPromises()

    const logout = wrapper.find<HTMLButtonElement>('[data-testid="oauth-logout-btn"]')
    expect(logout.exists()).toBe(true)
    expect(logout.element.disabled).toBe(false)
    expect(logout.text().trim()).toBe('settings.providerEdit.credentialOauthLogout')

    await logout.trigger('click')
    expect(wrapper.emitted('oauthLogout')).toBeTruthy()
    expect(wrapper.emitted('oauthLogout')!.length).toBe(1)
  })

  it('未登录态（authMethod=oauth 但无凭据）：显示未登录状态 + 登录按钮（非 relogin）', async () => {
    wrapper = mountBody(OAUTH_P, { oauthPresent: false })
    await flushPromises()

    const status = wrapper.find('[data-testid="oauth-status-not-loggedin"]')
    expect(status.exists()).toBe(true)
    expect(status.text()).toContain('settings.providerEdit.credentialOauthNotLoggedIn')
    const loginBtn = wrapper.find('[data-testid="oauth-relogin-btn"]')
    expect(loginBtn.exists()).toBe(true)
    expect(loginBtn.text().trim()).toBe('settings.providerEdit.credentialOauthLogin')
  })

  it('quota preset 自动关联：baseUrl 命中基线 → 工厂收到的 preset 求值命中；无关 baseUrl → undefined', async () => {
    // matchedPreset computed 由 quota module 消费（preset.value）触发求值；工厂 stub 捕获
    // 注入引用并读值，覆盖 ProviderEditBody 的 preset 匹配链（命中与未命中两分支）。
    let captured: Ref<QuotaPreset | undefined> | undefined
    quotaFactoryStub.mockImplementationOnce((inputs?: QuotaConfigureFactoryInputs) => {
      captured = inputs?.preset
      return makeQuotaModuleStub({ state: 'ready' })
    })
    wrapper = mountBody({ ...OAUTH_P, baseUrl: 'https://open.bigmodel.cn/api/paas/v4' })
    await flushPromises()
    expect(captured).toBeDefined()
    expect(captured!.value?.fetcher).toBe('zhipu')
    // 第一段收尾后再挂第二段（双实例并存会让 afterEach 的 unmount 走已清 DOM 报错）
    wrapper.unmount()
    wrapper = null
    document.body.innerHTML = ''

    let capturedMiss: Ref<QuotaPreset | undefined> | undefined
    quotaFactoryStub.mockImplementationOnce((inputs?: QuotaConfigureFactoryInputs) => {
      capturedMiss = inputs?.preset
      return makeQuotaModuleStub({ state: 'ready' })
    })
    // CUSTOM_P（name 'My OpenAI'）无 preset 关键字，自建 baseUrl 也无 pattern 命中
    wrapper = mountBody({ ...CUSTOM_P, baseUrl: 'https://self-hosted.example.internal/v1' })
    await flushPromises()
    expect(capturedMiss).toBeDefined()
    expect(capturedMiss!.value).toBeUndefined()
  })

  it('quotaPresets 传空数组（store 初值 / RPC 拉取失败）→ 回落编译期基线，matchedPreset 不永久为空', async () => {
    // dmg-r3-1 回归：settings-store 的 quotaPresets 初值是 `[]`（非 undefined），`??` 只覆盖
    // undefined——空数组原样穿过回落表达式会让 matchedPreset 恒 undefined，额度区拿不到
    // 自动关联的 preset（C-proc-21：用户可见的辅助能力失败禁静默空值）。
    let captured: Ref<QuotaPreset | undefined> | undefined
    quotaFactoryStub.mockImplementationOnce((inputs?: QuotaConfigureFactoryInputs) => {
      captured = inputs?.preset
      return makeQuotaModuleStub({ state: 'ready' })
    })
    wrapper = mountBody({ ...OAUTH_P, baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }, { quotaPresets: [] })
    await flushPromises()
    expect(captured).toBeDefined()
    expect(captured!.value?.fetcher).toBe('zhipu')
  })

  it('点 relogin 按钮 → 上抛 oauth-login（OAuth 状态机在父组件，ui 零 renderer import）', async () => {
    wrapper = mountBody(OAUTH_P, { oauthPresent: true })
    await flushPromises()

    await wrapper.find('[data-testid="oauth-relogin-btn"]').trigger('click')
    expect(wrapper.emitted('oauthLogin')).toBeTruthy()
    expect(wrapper.emitted('oauthLogin')!.length).toBe(1)
  })
})

// ══ 场景 ②：api_key 型凭证区 ═══════════════════════════════════════════════

describe('凭证区条件化：api_key 型 provider', () => {
  it('渲染 API key 输入 + 「改用 OAuth」入口，不渲染 OAuth 状态区', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    expect(wrapper.find('[data-testid="provider-credential-apikey"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="provider-edit-apikey"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="auth-switch-to-oauth"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="provider-credential-oauth"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="oauth-status-loggedin"]').exists()).toBe(false)
  })

  it('oauth 能力未知（oauthSupported=false）→ 不渲染「改用 OAuth」入口', async () => {
    wrapper = mountBody(APIKEY_P, { oauthSupported: false })
    await flushPromises()

    expect(wrapper.find('[data-testid="auth-switch-to-oauth"]').exists()).toBe(false)
  })
})

// ══ 场景 ③：形态切换确认弹窗（I9 双凭据互斥）═══════════════════════════════

describe('形态切换：双向确认弹窗', () => {
  it('oauth→api_key：点「改用 API Key」→ 确认弹窗出现；取消 → 弹窗关闭且凭证区不变（取消不动凭证）', async () => {
    wrapper = mountBody(OAUTH_P, { oauthPresent: true })
    await flushPromises()

    await wrapper.find('[data-testid="auth-switch-to-apikey"]').trigger('click')
    await flushPromises()
    const dialog = document.body.querySelector('[data-testid="auth-switch-confirm-dialog"]')
    expect(dialog).toBeTruthy()
    // t() 返回 key → 弹窗标题/描述断言 i18n key
    expect(dialog!.textContent).toContain('settings.providerEdit.switchToApiKeyConfirmTitle')
    expect(dialog!.textContent).toContain('settings.providerEdit.switchToApiKeyConfirmDesc')

    clickBody('[data-testid="auth-switch-cancel-btn"]')
    await flushPromises()
    expect(document.body.querySelector('[data-testid="auth-switch-confirm-dialog"]')).toBeNull()
    // 取消不动凭证：仍 oauth 态（已登录 + 无 apiKey 输入），未触发保存
    expect(wrapper.find('[data-testid="oauth-status-loggedin"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="provider-edit-apikey"]').exists()).toBe(false)
    expect(setProviderSpy).not.toHaveBeenCalled()
  })

  it('确认 oauth→api_key：apiKey 输入 + save-bar 出现；空 key 保存被检查阻断；填 key 保存 → payload authMethod=api_key + apiKey 覆写', async () => {
    wrapper = mountBody(OAUTH_P, { oauthPresent: true })
    await flushPromises()

    await wrapper.find('[data-testid="auth-switch-to-apikey"]').trigger('click')
    await flushPromises()
    clickBody('[data-testid="auth-switch-confirm-btn"]')
    await flushPromises()

    // 切换后：apiKey 输入出现 + dirty（save-bar）
    expect(wrapper.find('[data-testid="provider-edit-apikey"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="provider-save-bar"]').exists()).toBe(true)

    // 空 key 保存 → 检查拦截（确认弹窗承诺退出 OAuth，空 key 会残留 OAuth 凭证）
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()
    expect(setProviderSpy).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="provider-save-bar"]').text()).toContain('composable.oauthSwitchNeedsKey')

    // 填 key 保存 → payload 正确 + toast 反馈 + 上抛 saved
    await wrapper.find('[data-testid="provider-edit-apikey"]').setValue('sk-new-key')
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()
    expect(setProviderSpy).toHaveBeenCalledTimes(1)
    const payload = savePayload()
    expect(payload.authMethod).toBe('api_key')
    expect(payload.apiKey).toBe('sk-new-key')
    expect(toastInfoSpy).toHaveBeenCalledWith('settings.saved')
    expect(wrapper.emitted('saved')).toBeTruthy()
  })

  it('api_key→oauth：确认后上抛 oauth-login，本地凭证形态不变（flow 由父完成后持久化回推）', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    await wrapper.find('[data-testid="auth-switch-to-oauth"]').trigger('click')
    await flushPromises()
    const dialog = document.body.querySelector('[data-testid="auth-switch-confirm-dialog"]')
    expect(dialog).toBeTruthy()
    expect(dialog!.textContent).toContain('settings.providerEdit.switchToOauthConfirmTitle')
    expect(dialog!.textContent).toContain('settings.providerEdit.switchToOauthConfirmDesc')
    clickBody('[data-testid="auth-switch-confirm-btn"]')
    await flushPromises()

    expect(wrapper.emitted('oauthLogin')).toBeTruthy()
    // 本地凭证形态未变（仍 apiKey 输入），且未触发保存
    expect(wrapper.find('[data-testid="provider-edit-apikey"]').exists()).toBe(true)
    expect(setProviderSpy).not.toHaveBeenCalled()
  })
})

// ══ 场景 ④：混合模型列表（catalog）═════════════════════════════════════════

describe('混合模型列表：builtin 只读 + override 可编辑', () => {
  it('builtin 条目紧凑 chip 渲染（方案 A 去内置徽章、无删除按钮）与 override 条目（Custom 小字、可删）同时显示', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    expect(wrapper.find('[data-testid="provider-models-mixed"]').exists()).toBe(true)
    // builtin 只读 chip：1 条（glm-5.3），默认内置不挂「内置」徽章（用户裁决方案 A 降噪）
    const builtinSection = wrapper.find('[data-testid="provider-models-builtin"]')
    expect(builtinSection.exists()).toBe(true)
    const builtinRows = builtinSection.findAll('[data-testid="builtin-model-row"]')
    expect(builtinRows.length).toBe(1)
    expect(builtinRows[0].text()).toContain('glm-5.3')
    expect(wrapper.find('[data-testid="model-badge-builtin"]').exists()).toBe(false)

    // 编辑区（ModelListSection 真实渲染）：仅 override 条目 + Custom 徽章 + 可删
    const customBadges = wrapper.findAll('[data-testid="model-badge-custom"]')
    expect(customBadges.length).toBe(1)
    expect(customBadges[0].text().trim()).toBe('settings.providerEdit.modelSourceOverride')
    const removeButtons = wrapper.findAll('button[aria-label="settings.providerEdit.removeModel"]')
    expect(removeButtons.length).toBe(1)
    // 手动添加入口开放
    const addToggle = wrapper.findAll('button').find((b) => b.text().includes('settings.providerEdit.manualAdd'))
    expect(addToggle).toBeTruthy()
  })

  it('oauth 型 catalog：builtin×2 只读展示 + override×1 在编辑区（OAUTH_P fixture 冒烟）', async () => {
    wrapper = mountBody(OAUTH_P, { oauthPresent: true })
    await flushPromises()

    const builtinSection = wrapper.find('[data-testid="provider-models-builtin"]')
    expect(builtinSection.findAll('[data-testid="builtin-model-row"]').length).toBe(2)
    expect(builtinSection.findAll('[data-testid="model-badge-builtin"]').length).toBe(0)
    // 编辑区只含 override 条目（my-kimi-alias）
    expect(wrapper.findAll('[data-testid="model-badge-custom"]').length).toBe(1)
    expect(wrapper.text()).toContain('my-kimi-alias')
    // builtin id 不出现在编辑区删除按钮旁的行（编辑区 1 行 = my-kimi-alias）
    const removeButtons = wrapper.findAll('button[aria-label="settings.providerEdit.removeModel"]')
    expect(removeButtons.length).toBe(1)
  })

  it('custom provider（非 catalog）：单一可编辑模型列表，无 builtin 只读区', async () => {
    wrapper = mountBody(CUSTOM_P)
    await flushPromises()

    // v-else 分支：provider-models-editable + 全量条目可编辑（无 builtin 只读区/徽章）
    expect(wrapper.find('[data-testid="provider-models-editable"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="provider-models-mixed"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="provider-models-builtin"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="model-badge-builtin"]').exists()).toBe(false)
    const removeButtons = wrapper.findAll('button[aria-label="settings.providerEdit.removeModel"]')
    expect(removeButtons.length).toBe(1)
    expect(wrapper.text()).toContain('gpt-4o')
  })

  it('空名添加模型 → 检查错误显示在 save-bar（addModel 抛错非静默）', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    // actionError 显示位在 save-bar 内（v-if="isDirty"），先改名称制造 dirty
    await wrapper.find('[data-testid="provider-edit-name"]').setValue('Renamed')
    await flushPromises()
    expect(wrapper.find('[data-testid="provider-save-bar"]').exists()).toBe(true)

    // 打开手动添加表单 + 直接点添加（空名）
    const addToggle = wrapper.findAll('button').find((b) => b.text().includes('settings.providerEdit.manualAdd'))
    expect(addToggle).toBeTruthy()
    await addToggle!.trigger('click')
    await flushPromises()
    const addBtn = wrapper.findAll('button').find((b) => b.text().trim() === 'settings.providerEdit.addBtn')
    expect(addBtn).toBeTruthy()
    await addBtn!.trigger('click')
    await flushPromises()

    // 错误显示在 save-bar（用户可见反馈，非静默吞）；编辑区行数不变（空名未入库）
    expect(wrapper.find('[data-testid="provider-save-bar"]').text()).toContain('composable.modelNameRequired')
    expect(wrapper.findAll('button[aria-label="settings.providerEdit.removeModel"]').length).toBe(1)
  })
})

// ══ 场景 ⑤：save payload（transport spy）═══════════════════════════════════

describe('save payload：models 只含 override + authMethod 字段', () => {
  it('添加自定义模型后保存 → models 含 override + 新条目、不含 builtin（builtin 不回传）；authMethod=api_key', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    // 打开手动添加表单 + 填名（placeholder = i18n key，t() mock 返回 key）+ 添加
    const addToggle = wrapper.findAll('button').find((b) => b.text().includes('settings.providerEdit.manualAdd'))
    await addToggle!.trigger('click')
    await flushPromises()
    const nameInput = wrapper.find('input[placeholder="settings.providerEdit.modelNamePlaceholder"]')
    expect(nameInput.exists()).toBe(true)
    await nameInput.setValue('glm-5.4-preview')
    const addBtn = wrapper.findAll('button').find((b) => b.text().trim() === 'settings.providerEdit.addBtn')
    await addBtn!.trigger('click')
    await flushPromises()

    // dirty → save-bar → 保存
    expect(wrapper.find('[data-testid="provider-save-bar"]').exists()).toBe(true)
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    const models = savePayload().models as Array<{ id: string }>
    const ids = models.map((m) => m.id)
    expect(ids).toContain('my-glm-alias') // 既有 override
    expect(ids).toContain('glm-5.4-preview') // 新增
    expect(ids).not.toContain('glm-5.3') // builtin 不回传
    expect(savePayload().authMethod).toBe('api_key')
    expect(toastInfoSpy).toHaveBeenCalledWith('settings.saved')
    expect(wrapper.emitted('saved')).toBeTruthy()
  })

  it('删除唯一 override 条目后保存 → payload models 为空数组（builtin 仍不回传）', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    const removeButtons = wrapper.findAll('button[aria-label="settings.providerEdit.removeModel"]')
    expect(removeButtons.length).toBe(1)
    await removeButtons[0].trigger('click')
    await flushPromises()

    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    const models = savePayload().models as Array<{ id: string }>
    expect(models.map((m) => m.id)).toEqual([])
  })
})

// ══ 附加：dirty 上抛 + 测试连接（编排链路）══════════════════════════════════

describe('编排链路：dirty 上抛与测试连接', () => {
  it('dirty 状态上抛父组件：mount 即 emit(false)，编辑名称后 emit(true) + save-bar 出现', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    const emitted = wrapper.emitted('dirtyChange')
    expect(emitted).toBeTruthy()
    expect(emitted![0]).toEqual([false])

    // A 方案（spec §4.3）：未改动无保存条；改动后出现
    expect(wrapper.find('[data-testid="provider-save-bar"]').exists()).toBe(false)

    await wrapper.find('[data-testid="provider-edit-name"]').setValue('Renamed Provider')
    await flushPromises()

    expect(wrapper.emitted('dirtyChange')!.at(-1)).toEqual([true])
    expect(wrapper.find('[data-testid="provider-save-bar"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="provider-save-bar"]').text()).toContain('settings.provider.unsavedBadge')

    // 取消按钮上抛 @cancel（父组件收起展开行）
    await wrapper.find('[data-testid="provider-cancel-btn"]').trigger('click')
    expect(wrapper.emitted('cancel')).toBeTruthy()
  })

  it('测试连接按钮已退役：编辑体内不渲染（入口下沉到模型行，provider 级一键全测移除）', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    // 2026-10-21 用户拍板：不再提供「所有模型都测试」的 provider 级入口
    const testBtn = wrapper.findAll('button').find((b) => b.text().includes('settings.providerEdit.testConnection'))
    expect(testBtn).toBeUndefined()
  })
})

// ══ 已存 API Key 回显（2026-10-18，眼睛按钮）═════════════════════════

describe('已存 API Key 回显（眼睛按钮）', () => {
  it('草稿为空 + 已存 key → 点击眼睛拉取回显：填入输入框、type=text、不出现未保存徽章', async () => {
    revealApiKeySpy.mockResolvedValue({ available: true, apiKey: 'sk-stored-secret', source: 'auth.json' })
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    const input = wrapper.find('[data-testid="provider-edit-apikey"]')
    expect((input.element as HTMLInputElement).value).toBe('')
    expect((input.element as HTMLInputElement).type).toBe('password')
    // SG-11：草稿为空时点击会先发回显 RPC，aria-label 必须表明是「读取已保存密钥」
    expect(wrapper.find('[data-testid="provider-reveal-apikey"]').attributes('aria-label')).toBe('settings.providerEdit.readStoredKey')

    await wrapper.find('[data-testid="provider-reveal-apikey"]').trigger('click')
    await flushPromises()

    expect(revealApiKeySpy).toHaveBeenCalledWith('zai-coding-cn')
    expect((input.element as HTMLInputElement).value).toBe('sk-stored-secret')
    expect((input.element as HTMLInputElement).type).toBe('text')
    // 回显后按钮回归纯显隐语义（hideKey）
    expect(wrapper.find('[data-testid="provider-reveal-apikey"]').attributes('aria-label')).toBe('settings.providerEdit.hideKey')
    // 回显不是改动：不出现保存条（A 方案：dirty 才出现），更不可「一打开就未保存」
    expect(wrapper.find('[data-testid="provider-save-bar"]').exists()).toBe(false)
  })

  it('回显后点清除 → 明文开关关闭（清除哨兵不以明文展示，SG-4）', async () => {
    revealApiKeySpy.mockResolvedValue({ available: true, apiKey: 'sk-stored-secret', source: 'auth.json' })
    wrapper = mountBody(APIKEY_P)
    await flushPromises()
    await wrapper.find('[data-testid="provider-reveal-apikey"]').trigger('click')
    await flushPromises()
    expect((wrapper.find('[data-testid="provider-edit-apikey"]').element as HTMLInputElement).type).toBe('text')

    const clearBtn = wrapper.findAll('button').find((b) => b.attributes('aria-label') === 'settings.providerEdit.clearKey')
    expect(clearBtn).toBeTruthy()
    await clearBtn!.trigger('click')
    await flushPromises()

    // 清除动作把草稿置为哨兵；明文开关必须同批关闭（否则哨兵字面量以 text 形态展示）
    expect((wrapper.find('[data-testid="provider-edit-apikey"]').element as HTMLInputElement).type).toBe('password')
  })

  it('无已存 key（apiKeySet=false）且草稿为空 → 不渲染眼睛按钮（消除「点了没反应」）', async () => {
    wrapper = mountBody(CUSTOM_P)
    await flushPromises()
    expect(wrapper.find('[data-testid="provider-reveal-apikey"]').exists()).toBe(false)
  })

  it('回显后再编辑 → 进入 dirty（未保存徽章 + 保存可用）', async () => {
    revealApiKeySpy.mockResolvedValue({ available: true, apiKey: 'sk-stored-secret', source: 'auth.json' })
    wrapper = mountBody(APIKEY_P)
    await flushPromises()
    await wrapper.find('[data-testid="provider-reveal-apikey"]').trigger('click')
    await flushPromises()

    await wrapper.find('[data-testid="provider-edit-apikey"]').setValue('sk-edited')
    await flushPromises()

    expect(wrapper.find('[data-testid="provider-save-bar"]').text()).toContain('settings.provider.unsavedBadge')
    expect(wrapper.find('[data-testid="provider-save-btn"]').attributes('disabled')).toBeUndefined()
  })

  it('回显失败（available:false）→ 输入框不变、不明文显示 + toast 可见反馈（C-proc-21）', async () => {
    revealApiKeySpy.mockResolvedValue({ available: false })
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    await wrapper.find('[data-testid="provider-reveal-apikey"]').trigger('click')
    await flushPromises()

    const input = wrapper.find('[data-testid="provider-edit-apikey"]')
    expect((input.element as HTMLInputElement).value).toBe('')
    expect((input.element as HTMLInputElement).type).toBe('password')
    // 保存条 dirty 才渲染 → 失败文案必须走 toast，否则用户看到的是「点了没反应」
    expect(toastErrorSpy).toHaveBeenCalledWith('composable.revealApiKeyUnavailable')
  })

  it('草稿已输入 → 眼睛只切换显隐，不发 RPC', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    await wrapper.find('[data-testid="provider-edit-apikey"]').setValue('sk-typed')
    await wrapper.find('[data-testid="provider-reveal-apikey"]').trigger('click')
    await flushPromises()

    expect(revealApiKeySpy).not.toHaveBeenCalled()
    expect((wrapper.find('[data-testid="provider-edit-apikey"]').element as HTMLInputElement).type).toBe('text')
  })

  it('回显失败不写进 actionError：之后一次无关编辑的保存条不带出滞后的回显失败文案（SG-1）', async () => {
    revealApiKeySpy.mockResolvedValue({ available: false })
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    await wrapper.find('[data-testid="provider-reveal-apikey"]').trigger('click')
    await flushPromises()
    expect(toastErrorSpy).toHaveBeenCalledWith('composable.revealApiKeyUnavailable')

    // 回显失败时表单不 dirty（无保存条）；随后一次无关编辑 → 保存条出现
    await wrapper.find('[data-testid="provider-edit-name"]').setValue('Z.AI renamed')
    await flushPromises()
    const bar = wrapper.find('[data-testid="provider-save-bar"]')
    expect(bar.exists()).toBe(true)
    expect(bar.text()).not.toContain('composable.revealApiKeyUnavailable')
  })

  it('同 id 广播刷新（store 列表元素替换 / 配额保存并测试）→ 回显值保留 + 其余字段重拍 + 不出现未保存徽章（MF-1-1/MF-1-2）', async () => {
    revealApiKeySpy.mockResolvedValue({ available: true, apiKey: 'sk-stored-secret', source: 'auth.json' })
    wrapper = mountBody(APIKEY_P)
    await flushPromises()
    await wrapper.find('[data-testid="provider-reveal-apikey"]').trigger('click')
    await flushPromises()
    expect((wrapper.find('[data-testid="provider-edit-apikey"]').element as HTMLInputElement).value).toBe('sk-stored-secret')

    // 广播整体替换 store.providers（同 id 新对象）→ ProviderPage v-for 把新元素作为 provider prop
    const refreshed: ProviderInfo = { ...APIKEY_P, name: 'Z.AI Coding CN Refreshed' }
    getSettingsStore().providers.value = [refreshed]
    await wrapper.setProps({ provider: refreshed })
    await flushPromises()

    const input = wrapper.find('[data-testid="provider-edit-apikey"]')
    // 回显态不因同 id 刷新被抹掉（不重置为 ''/password）
    expect((input.element as HTMLInputElement).value).toBe('sk-stored-secret')
    expect((input.element as HTMLInputElement).type).toBe('text')
    // 同 id 刷新仍经 reconcile 重拍其余字段
    expect((wrapper.find('[data-testid="provider-edit-name"]').element as HTMLInputElement).value).toBe('Z.AI Coding CN Refreshed')
    // 回显不构成 dirty：重拍后保存条不出现
    expect(wrapper.find('[data-testid="provider-save-bar"]').exists()).toBe(false)
  })

  it('OAuth 型 provider「改用 API Key」未保存（prop 仍是 oauth）→ 不渲染眼睛按钮（回显必然失败，SG-7）', async () => {
    wrapper = mountBody(OAUTH_P, { oauthPresent: true })
    await flushPromises()

    await wrapper.find('[data-testid="auth-switch-to-apikey"]').trigger('click')
    await flushPromises()
    clickBody('[data-testid="auth-switch-confirm-btn"]')
    await flushPromises()

    // apiKey 输入已出现（本地形态切到 api_key），但 props 仍标 oauth → 无可回显的 api_key 凭据
    expect(wrapper.find('[data-testid="provider-edit-apikey"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="provider-reveal-apikey"]').exists()).toBe(false)
  })

  it('旧数据 OAuth provider（authMethod 缺省 + apiKeySet=true）→ oauthPresent 兜底，不渲染眼睛按钮（MF-1-2）', async () => {
    wrapper = mountBody(LEGACY_OAUTH_P, { oauthPresent: true })
    await flushPromises()

    // 无 authMethod 标注 ⇒ 凭证区按 api_key 形态渲染；但 auth.json 只有 oauth 凭据，无 api_key 可回显
    expect(wrapper.find('[data-testid="provider-edit-apikey"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="provider-reveal-apikey"]').exists()).toBe(false)
  })

  it('presence 未查询（undefined = 异步刷新中/查询失败）→ 不渲染眼睛按钮（三态：未知 ≠ 无 OAuth 凭据，MF-1-2）', async () => {
    wrapper = mountBody(LEGACY_OAUTH_P, { oauthPresent: undefined })
    await flushPromises()

    // 遗留行照旧按 api_key 形态渲染（authMethod 缺省），但 presence 未知时不提供必然失败的回显入口
    expect(wrapper.find('[data-testid="provider-edit-apikey"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="provider-reveal-apikey"]').exists()).toBe(false)
  })

  it('presence 已查询且无 OAuth 凭据（false）→ 遗留行仍可回显（眼睛按钮渲染；false ≠ 未知）', async () => {
    wrapper = mountBody(LEGACY_OAUTH_P, { oauthPresent: false })
    await flushPromises()

    expect(wrapper.find('[data-testid="provider-edit-apikey"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="provider-reveal-apikey"]').exists()).toBe(true)
  })
})

// ══ 场景 ⑥：添加模型表单 reasoning 思考开关（D4 事故修复范围）══════════════════

/**
 * ModelListSection 真实渲染（非 stub）中的 reasoning Switch（reka SwitchRoot →
 * button[role="switch"]）。三视角说明：
 * - 黑盒用户视角（主）：aria-label 可定位（AT accessible name）、aria-checked /
 *   data-state 随点击翻转（用户可见形态）、翻转结果经 addModel 落进 save payload
 *   （用户最终持久化数据，证明开关真实生效而非装饰）。
 * - 构建者白盒（佐证）：aria-checked 是 :model-value="deps.newModel.reasoning" 受控
 *   回流的渲染结果，断言它即等价断言 newModel.reasoning 翻转，未窥组件私有状态。
 * - 观察者形态：switch 的存在与状态变化全部经由 DOM 属性断言，无组件内部 spy。
 */
describe('添加模型表单：reasoning 思考开关（D4）', () => {
  /** i18n mock t() 返回 key 本身 → aria-label 即 key（switch 唯一，可全局定位） */
  const SW_SELECTOR = 'button[role="switch"][aria-label="settings.providerEdit.reasoningLabel"]'

  async function openAddForm(): Promise<void> {
    const addToggle = wrapper!.findAll('button').find((b) => b.text().includes('settings.providerEdit.manualAdd'))
    expect(addToggle).toBeTruthy()
    await addToggle!.trigger('click')
    await flushPromises()
  }

  it('表单渲染 reasoning 开关（accessible name 定位），点击后 aria-checked 翻转且可逆向', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()
    await openAddForm()

    // (a) 用户可见：开关渲染，出厂显式 boolean（newModel.reasoning 初始 true）
    const sw = wrapper.find(SW_SELECTOR)
    expect(sw.exists()).toBe(true)
    expect(sw.attributes('aria-checked')).toBe('true')
    expect(sw.attributes('data-state')).toBe('checked')

    // (b) 点击翻转：aria-checked 变 false（DOM 可见形态，非仅内部状态）
    await sw.trigger('click')
    await flushPromises()
    expect(wrapper.find(SW_SELECTOR).attributes('aria-checked')).toBe('false')
    expect(wrapper.find(SW_SELECTOR).attributes('data-state')).toBe('unchecked')

    // 逆向再点击翻回 true（用户可显式关/开）
    await wrapper.find(SW_SELECTOR).trigger('click')
    await flushPromises()
    expect(wrapper.find(SW_SELECTOR).attributes('aria-checked')).toBe('true')
  })

  it('关掉 reasoning 后添加模型并保存 → payload 新条目 reasoning=false（开关真实生效）', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()
    await openAddForm()

    // 关掉开关（出厂 true → false）
    const sw = wrapper.find(SW_SELECTOR)
    expect(sw.attributes('aria-checked')).toBe('true')
    await sw.trigger('click')
    await flushPromises()
    expect(wrapper.find(SW_SELECTOR).attributes('aria-checked')).toBe('false')

    // 填名 + 添加 + 保存（payload 链路对齐场景 ⑤ 既有模式）
    await wrapper.find('input[placeholder="settings.providerEdit.modelNamePlaceholder"]').setValue('glm-5.4-preview')
    const addBtn = wrapper.findAll('button').find((b) => b.text().trim() === 'settings.providerEdit.addBtn')
    await addBtn!.trigger('click')
    await flushPromises()
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    // D4 契约：reasoning 显式 boolean 落盘（false 不被吞）——缺失会让 pi 把思考档钳回 off
    const models = savePayload().models as Array<{ id: string; reasoning?: boolean }>
    const added = models.find((m) => m.id === 'glm-5.4-preview')
    expect(added).toBeTruthy()
    expect(added!.reasoning).toBe(false)
  })
})

// ══ 场景 ⑧：M4 catalog 展示对齐 pi 真实语义（设计 D5/D7）════════════════════

/**
 * M4：catalog provider 的 provider 级字段展示改为「网关优先 + 模型集派生兜底」。
 *
 * 三视角：
 * - 黑盒用户视角（主）：类型不再是输入框而是只读派生文案（含协议分布）；端点是「自定义
 *   网关」可选框、框下标注当前派生端点态；custom 照旧可编辑。
 * - 构建者白盒（佐证）：保存 payload 的 baseUrl 语义（留空 = 显式空串 = 清除网关 / 非空 =
 *   设置网关）与 runtime 防线③ 一致——这是「展示 = 生效」的落盘侧证据。
 * - 观察者形态：全部经 DOM 与 payload 断言，无组件内部 spy。
 */
describe('M4 catalog 展示：类型只读派生 + 端点（自定义网关）', () => {
  /** 端点输入框（catalog 分支） */
  const ENDPOINT = '[data-testid="provider-edit-endpoint"]'
  const ENDPOINT_HINT = '[data-testid="provider-edit-endpoint-hint"]'

  it('混合协议 catalog：不渲染类型输入框，展示「按模型分发」+ 协议分布', async () => {
    wrapper = mountBody(CATALOG_MIXED_P)
    await flushPromises()

    // 用户可见：只读派生文案（非输入控件）
    const derived = wrapper.find('[data-testid="provider-edit-api-derived"]')
    expect(derived.exists()).toBe(true)
    const typeField = wrapper.find('[data-testid="provider-edit-type-field"]')
    expect(typeField.exists()).toBe(true)
    expect(typeField.find('input').exists()).toBe(false)
    expect(typeField.find('[role="combobox"]').exists()).toBe(false)

    // 文案：按模型分发（{distribution}）+ 三种协议各自出现
    expect(derived.text()).toContain('settings.providerEdit.apiMixedDetail')
    expect(derived.text()).toContain('settings.providerEdit.apiDistributionItem')
    expect(derived.text()).toContain('anthropic-messages')
    expect(derived.text()).toContain('openai-completions')
    expect(derived.text()).toContain('openai-responses')
  })

  it('单协议 catalog：展示该协议名（仍无类型输入框）', async () => {
    wrapper = mountBody(CATALOG_UNIFORM_P)
    await flushPromises()

    const derived = wrapper.find('[data-testid="provider-edit-api-derived"]')
    expect(derived.exists()).toBe(true)
    expect(derived.text()).toBe('openai-completions')
    expect(wrapper.find('[data-testid="provider-edit-type-field"] [role="combobox"]').exists()).toBe(false)
  })

  it('端点框留空：单端点 → 「内置端点」+ 派生 URL；混合 → 「内置端点（按模型分发）」；全空 → 「内置目录未提供」', async () => {
    wrapper = mountBody(CATALOG_UNIFORM_P)
    await flushPromises()
    // 单端点：标注内置端点并展示当前派生端点值（输入框本身留空）
    expect(wrapper.find(ENDPOINT_HINT).text()).toContain('settings.providerEdit.endpointBuiltin')
    expect(wrapper.find(ENDPOINT_HINT).text()).toContain('https://api.deepseek.com')
    expect((wrapper.find(ENDPOINT).element as HTMLInputElement).value).toBe('')

    wrapper.unmount()
    wrapper = mountBody(CATALOG_MIXED_P)
    await flushPromises()
    // 混合端点：按模型分发（无单值可展示）
    expect(wrapper.find(ENDPOINT_HINT).text()).toBe('settings.providerEdit.endpointBuiltinMixed')

    wrapper.unmount()
    wrapper = mountBody(CATALOG_NO_ENDPOINT_P)
    await flushPromises()
    // 全空：内置目录未提供
    expect(wrapper.find(ENDPOINT_HINT).text()).toBe('settings.providerEdit.endpointNotProvided')
  })

  it('端点框填值：标注「自定义网关：{url}（覆盖全部模型）」', async () => {
    wrapper = mountBody(CATALOG_MIXED_P)
    await flushPromises()

    await wrapper.find(ENDPOINT).setValue('https://mirror.example/opencode')
    await flushPromises()

    const hint = wrapper.find(ENDPOINT_HINT).text()
    expect(hint).toContain('settings.providerEdit.endpointGateway')
    expect(hint).toContain('https://mirror.example/opencode')
    expect(hint).toContain('settings.providerEdit.endpointGatewayCovers')
  })

  it('已设网关的 catalog：端点框回填网关值 + 网关标注；保存不改写该值', async () => {
    wrapper = mountBody(CATALOG_GATEWAY_P)
    await flushPromises()

    expect((wrapper.find(ENDPOINT).element as HTMLInputElement).value).toBe(CATALOG_GATEWAY_URL)
    expect(wrapper.find(ENDPOINT_HINT).text()).toContain('settings.providerEdit.endpointGateway')

    // 改一个无关字段（名称）后保存 → payload 仍带网关照旧下发
    await wrapper.find('[data-testid="provider-edit-name"]').setValue('OpenCode Go (corp)')
    await flushPromises()
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    expect(savePayload().baseUrl).toBe(CATALOG_GATEWAY_URL)
    // catalog 不带 type 键（防线①：协议是模型级属性）
    expect('type' in savePayload()).toBe(false)
  })

  it('端点无网关且未改动 → 保存 payload baseUrl 为空串（不回写 runtime 派生值，防线③ 清除语义）', async () => {
    wrapper = mountBody(CATALOG_UNIFORM_P)
    await flushPromises()

    // 改名称制造 dirty（端点框保持留空）
    await wrapper.find('[data-testid="provider-edit-name"]').setValue('DeepSeek 2')
    await flushPromises()
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    // 派生值 https://api.deepseek.com 不是用户网关——绝不能当网关写回（artifact 冻结）
    expect(savePayload().baseUrl).toBe('')
  })

  it('填网关后保存 → payload baseUrl = 用户输入（设置网关）', async () => {
    wrapper = mountBody(CATALOG_MIXED_P)
    await flushPromises()

    await wrapper.find(ENDPOINT).setValue('https://mirror.example/opencode')
    await flushPromises()
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    expect(savePayload().baseUrl).toBe('https://mirror.example/opencode')
  })

  it('清空已设网关 → 保存 payload baseUrl 为空串（清除网关，回退内置端点）', async () => {
    wrapper = mountBody(CATALOG_GATEWAY_P)
    await flushPromises()

    await wrapper.find(ENDPOINT).setValue('')
    await flushPromises()
    expect(wrapper.find(ENDPOINT_HINT).text()).toBe('settings.providerEdit.endpointBuiltinMixed')

    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    expect(savePayload().baseUrl).toBe('')
  })

  it('custom 回归：类型 Select 与 Base URL 输入框照旧可编辑，保存 payload 带 type 与 baseUrl', async () => {
    wrapper = mountBody(CUSTOM_P)
    await flushPromises()

    // 类型输入框存在（非 catalog 派生文案）、无端点框
    expect(wrapper.find('[data-testid="provider-edit-api-derived"]').exists()).toBe(false)
    expect(wrapper.find(ENDPOINT).exists()).toBe(false)
    const baseUrlInput = wrapper.find('input[placeholder="https://api.anthropic.com"]')
    expect(baseUrlInput.exists()).toBe(true)
    expect(wrapper.text()).toContain('settings.providerEdit.baseUrlKeepHint')

    await baseUrlInput.setValue('https://api.example.com/v1')
    await flushPromises()
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    expect(savePayload().type).toBe('openai-completions')
    expect(savePayload().baseUrl).toBe('https://api.example.com/v1')
  })

  it('切换 provider（网关 → 无网关）：端点框重置为空且不产生虚假 dirty', async () => {
    wrapper = mountBody(CATALOG_GATEWAY_P)
    await flushPromises()
    expect((wrapper.find(ENDPOINT).element as HTMLInputElement).value).toBe(CATALOG_GATEWAY_URL)
    // A 方案：未改动无保存条（无虚假 dirty = 保存条不出现）
    expect(wrapper.find('[data-testid="provider-save-bar"]').exists()).toBe(false)

    await wrapper.setProps({ provider: CATALOG_MIXED_P })
    await flushPromises()

    // 无网关 provider 的派生值（undefined）不回填输入框；草稿重置不得改写 form.baseUrl（否则假 dirty）
    expect((wrapper.find(ENDPOINT).element as HTMLInputElement).value).toBe('')
    expect(wrapper.find(ENDPOINT_HINT).text()).toBe('settings.providerEdit.endpointBuiltinMixed')
    expect(wrapper.find('[data-testid="provider-save-bar"]').exists()).toBe(false)
    expect(wrapper.emitted('dirtyChange')!.at(-1)).toEqual([false])
  })

  it('同 id 刷新（广播整体替换列表元素）不抹掉用户输入的端点：输入框保留 + 保存 payload = 用户输入（MF-1-3）', async () => {
    wrapper = mountBody(CATALOG_GATEWAY_P)
    await flushPromises()

    await wrapper.find(ENDPOINT).setValue('https://typed.example/gw')
    await flushPromises()

    // ProviderPage 直接把数组元素作 :provider；setProviders 整体替换数组 → 同 id 新对象
    const refreshed: ProviderInfo = { ...CATALOG_GATEWAY_P, name: 'OpenCode Go (refreshed)' }
    getSettingsStore().providers.value = [refreshed]
    await wrapper.setProps({ provider: refreshed })
    await flushPromises()

    // 显示值 = 用户输入（不得回退回已存网关）
    expect((wrapper.find(ENDPOINT).element as HTMLInputElement).value).toBe('https://typed.example/gw')

    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    // 保存值 = 显示值（syncBeforeSave 不得把回退的草稿写进 payload）
    expect(savePayload().baseUrl).toBe('https://typed.example/gw')
  })

  it('同 id 刷新 + 用户只改其它字段 → 外部网关变更仍重拍端点框，保存写新网关（不因 dirty 弃刷新）', async () => {
    wrapper = mountBody(CATALOG_GATEWAY_P)
    await flushPromises()

    // 只改名称（form dirty，但端点无用户输入）
    await wrapper.find('[data-testid="provider-edit-name"]').setValue('OpenCode Go (renamed)')
    await flushPromises()

    const NEW_GATEWAY = 'https://gw2.corp.example/opencode'
    const refreshed: ProviderInfo = {
      ...CATALOG_GATEWAY_P,
      name: 'OpenCode Go (renamed)',
      baseUrl: NEW_GATEWAY,
    }
    getSettingsStore().providers.value = [refreshed]
    await wrapper.setProps({ provider: refreshed })
    await flushPromises()

    // 外部网关变更重拍输入框（端点无待保存输入 → 刷新事实优先）
    expect((wrapper.find(ENDPOINT).element as HTMLInputElement).value).toBe(NEW_GATEWAY)

    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    // 不把旧网关写回（否则会静默覆盖外部变更）
    expect(savePayload().baseUrl).toBe(NEW_GATEWAY)
  })
})

// ══ 场景 ⑨：per-model 行内测试接线（2026-10-21 测试入口下沉）════════════════════

/**
 * 2026-10-21（用户拍板）：「测试连接」provider 级入口退役，测试入口下沉到每个模型行
 * （ModelTestButton，编排经 MODEL_LIST_DEPS_KEY.modelTest 注入 = core discover module 状态切片）。
 * 本组断言**应用级**行为：mount 宿主组件、点宿主内的行内按钮、断言宿主 DOM 与 transport spy，
 * 证明编排真由 useProviderEdit 的 discover module 接上，而非组件空壳。
 *
 * 三视角：
 * - 黑盒用户视角（主）：catalog/custom 编辑体内均无「测试连接」按钮；行内测试按钮出现在
 *   builtin 行与自定义行；点击后结果条出现在该行下（成功带耗时、失败带真实原因）。
 * - 构建者白盒（佐证）：点击经 transport.discoverModels 发出 mode=test + modelId 单模型请求。
 * - 观察者形态：全部为 DOM 断言 + transport spy，不窥探组件内部状态。
 */
describe('per-model 行内测试接线（应用级）', () => {
  const DISCOVER_TEXT = 'settings.providerEdit.autoDiscover'
  const TEST_TEXT = 'settings.providerEdit.testConnection'

  /** 宿主编辑体内按文案（i18n key；t() mock 返回 key）查找按钮 */
  function findButton(text: string) {
    return wrapper!.findAll('button').find((b) => b.text().includes(text))
  }

  it('catalog provider：无「测试连接」、无「模型发现」按钮；builtin 行有行内测试按钮', async () => {
    wrapper = mountBody(CATALOG_MIXED_P)
    await flushPromises()

    expect(findButton(TEST_TEXT)).toBeUndefined()
    expect(findButton(DISCOVER_TEXT)).toBeUndefined()
    // builtin 行内测试按钮（data-testid = model-test-<modelId>，三个 builtin 模型各一）
    for (const id of ['minimax-m3', 'qwen3.8-flash', 'gpt-5.6-luna']) {
      expect(wrapper.find(`[data-testid="model-test-${id}"]`).exists()).toBe(true)
    }
  })

  it('custom provider：有「模型发现」、无「测试连接」按钮；自定义行有行内测试按钮', async () => {
    wrapper = mountBody(CUSTOM_P)
    await flushPromises()

    expect(findButton(TEST_TEXT)).toBeUndefined()
    expect(findButton(DISCOVER_TEXT)).toBeTruthy()
    expect(wrapper.find('[data-testid="model-test-gpt-4o"]').exists()).toBe(true)
  })

  it('点击行内测试按钮 → transport.discoverModels 收到 mode=test + modelId；成功结果条渲染在该行下', async () => {
    discoverModelsSpy.mockResolvedValueOnce({
      success: true,
      results: [{ api: 'anthropic-messages', modelId: 'minimax-m3', ok: true, durationMs: 812 }],
    })
    wrapper = mountBody(CATALOG_MIXED_P)
    await flushPromises()

    await wrapper.find('[data-testid="model-test-minimax-m3"]').trigger('click')
    await flushPromises()

    // 白盒佐证：单模型请求形状（provider 级分组测试不再被 UI 触发）
    expect(discoverModelsSpy).toHaveBeenCalledWith({
      mode: 'test',
      baseUrl: '',
      providerId: 'opencode-go',
      modelId: 'minimax-m3',
    })
    // 用户可见结果条：成功 + 耗时（t mock 对 {seconds} 命名参数追加值）
    const result = wrapper.find('[data-testid="model-test-result-minimax-m3"]')
    expect(result.exists()).toBe(true)
    expect(result.text()).toContain('settings.providerEdit.modelTestOk')
    expect(result.text()).toContain('0.8')
  })

  it('行级失败如实展示（HTTP 状态 + 响应原因），失败按钮态可辨识', async () => {
    discoverModelsSpy.mockResolvedValueOnce({
      success: true,
      results: [{ api: 'openai-completions', modelId: 'qwen3.8-flash', ok: false, error: 'http_error|503|Upstream request failed' }],
    })
    wrapper = mountBody(CATALOG_MIXED_P)
    await flushPromises()

    await wrapper.find('[data-testid="model-test-qwen3.8-flash"]').trigger('click')
    await flushPromises()

    const result = wrapper.find('[data-testid="model-test-result-qwen3.8-flash"]')
    expect(result.exists()).toBe(true)
    expect(result.text()).toContain('settings.providerEdit.modelTestHttpError')
    expect(result.text()).toContain('503')
    expect(result.text()).toContain('Upstream request failed')
  })
})

// ══ 场景 ⑩：R4 review 增量补口（coverage Gate 复跑实测 4 行未覆盖）════════════════════

/**
 * R4 补口（实测 uncovered 行）：custom 类型 Select 的 v-model handler、quota seam 消费
 * （module 实例经注入提供给 CodingPlanSection）、providerApi computed
 * （compat 编辑器展开时经 ModelListSection.resolveApi 惰性求值，isCatalog=false 走 form.api 分支）。
 * 三视角：黑盒 = 交互后用户可见状态 / payload；白盒 = 注入 state ref 回写断言（不窥组件内部）；
 * 观察者 = 全部 DOM / payload / 注入 stub 断言，无组件内部 spy。
 */
describe('R4 补口：类型 Select / compat providerApi', () => {
  it('custom 类型 Select 可改：选 openai-responses → dirty → payload.type 跟随', async () => {
    wrapper = mountBody(CUSTOM_P)
    await flushPromises()

    const trigger = wrapper
      .find('[data-testid="provider-edit-type-field"] [role="combobox"]')
      .element as HTMLElement
    await pickSelectOption(trigger, 'settings.providerEdit.apiOpenaiResponses')

    // form.api 变更 → dirty（save-bar 出现）→ 保存 payload 携带新类型
    expect(wrapper.find('[data-testid="provider-save-bar"]').exists()).toBe(true)
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()
    expect(savePayload().type).toBe('openai-responses')
  })

  it('compat 展开触发 providerApi 求值（custom：form.api 分支）→ CompatEditor 渲染', async () => {
    wrapper = mountBody(CUSTOM_P)
    await flushPromises()

    // 未展开时 compat 编辑器不渲染
    expect(wrapper.find('.compat-editor').exists()).toBe(false)

    const toggle = wrapper.find('button[aria-label="settings.compat.title"]')
    expect(toggle.exists()).toBe(true)
    await toggle.trigger('click')
    await flushPromises()

    // 用户可见：编辑器块 + 关键字段分组标签（字段集来自 resolveApi(m.api) →
    // providerApi（custom 走 form.api='openai-completions'）回落链）
    expect(wrapper.find('.compat-editor').exists()).toBe(true)
    expect(wrapper.find('.compat-editor').text()).toContain('settings.compat.essential')
  })
})

// ══ 场景 ⑪：行级模型 Select 检查透传（onCtxSelect / onStrategySelect）════════

/**
 * ModelListSection 行级 Select 的 update:modelValue payload 是 reka 宽联合，组件以运行时
 * 检查收窄后才进 core module（ModelListSection onCtxSelect / onStrategySelect，typeof 收窄
 * + 成员校验）。本组断言**组件级**透传：真实用户交互（开下拉 → 点选项）后检查把合法值
 * 放行进 module → 行视图显示更新 → save payload 落盘。检查早退分支（非 number / 非法策略
 * key）属 reka 内部不变量——Select 只会 emit 已注册 option 的 value，正常交互不可达，
 * 不强行锁（core 层 updateCtx/pickStrategy 行为已由 provider-edit-models.test.ts 直接单测）。
 *
 * 三视角：
 * - 黑盒用户视角（主）：点选后行内 Select trigger 显示更新（128K / 策略文案），保存后
 *   payload 携带新值（用户最终持久化数据）。
 * - 构建者白盒（佐证）：payload 的 contextWindow / thinkingLevelMap 是 updateCtx/pickStrategy
 *   写入 localModels 后经 buildModelsPayload 回传的结果，透传链路端到端可证。
 * - 观察者形态：全部 DOM / payload 断言，无组件内部 spy。
 */
describe('行级模型 Select：ctx / 策略检查透传', () => {
  it('行内 ctx Select 选 128K → trigger 显示更新；策略 Select 选 On/Off → payload 双字段落盘', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()

    // 方案 A：override 参数 Select 收进按需展开的单模型参数抽屉——先点「编辑模型参数」打开抽屉
    expect(wrapper.find('[data-testid="model-param-selects"]').exists()).toBe(false)
    await wrapper.find('[data-testid="model-params-toggle"]').trigger('click')
    const paramPanel = wrapper.find('[data-testid="model-param-selects"]')
    expect(paramPanel.exists()).toBe(true)
    const rowCombos = paramPanel.findAll('button[role="combobox"]')
    expect(rowCombos.length).toBe(2)
    expect(rowCombos.length).toBe(2)
    const ctxTrigger = rowCombos[0]!
    const strategyTrigger = rowCombos[1]!

    // ctx：override 条目出厂未设 contextWindow → trigger 显示占位符
    expect(ctxTrigger.text()).toBe('—')

    // 点选 128K → 行视图显示更新（用户可见）
    await pickSelectOption(ctxTrigger.element as HTMLElement, '128K')
    expect(ctxTrigger.text()).toBe('128K')

    // 策略：t() mock 返回 key → 选项与 trigger 文案即 i18n key
    await pickSelectOption(strategyTrigger.element as HTMLElement, 'composable.thinkingStrategy.onOff')
    expect(strategyTrigger.text()).toBe('composable.thinkingStrategy.onOff')

    // 改名称制造 dirty → 保存 → payload 携带检查放行后的双字段（透传进 module 的落盘证据）
    await wrapper.find('[data-testid="provider-edit-name"]').setValue('Renamed')
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    const models = savePayload().models as Array<{
      id: string
      contextWindow?: number
      thinkingLevelMap?: Record<string, string | null>
    }>
    const row = models.find((m) => m.id === 'my-glm-alias')
    expect(row).toBeTruthy()
    expect(row!.contextWindow).toBe(128000)
    expect(row!.thinkingLevelMap).toEqual({ off: 'off', high: 'high', minimal: null, low: null, medium: null, xhigh: null, max: null })
  })
})

// ══ provider-instances 设计：实例行编辑体（kind='instance'）═════════════════════════════
// 实例行与 catalog 同为「继承型」展示（类型只读），保存走实例更新 RPC；2026-12-04 设计修订：
// 实例 = 纯凭据身份，端点 / authHeader / headers 输入整块缺席（随 provider 定义）；
// OAuth 切换 / 模型发现 / override 编辑不提供（实例凭据只支持 API 密钥、模型清单跟随 base）。

/** 实例行 fixture：后缀实例（id ≠ instanceOf），模型清单 = base 快照（无 source 标注） */
const INSTANCE_P: ProviderInfo = {
  id: 'anthropic-2' as ProviderId,
  name: 'Anthropic-2',
  apiKeySet: true,
  authMethod: 'api_key',
  status: 'connected',
  kind: 'instance',
  instanceOf: 'anthropic' as ProviderId,
  models: [
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
    { id: 'claude-fable-5', name: 'Claude Fable 5' },
  ],
}

describe('实例行编辑体（provider-instances 设计）：保存走 updateProviderInstance', () => {
  it('继承型展示：类型只读；端点 / authHeader / headers 输入整块缺席；模型清单只读（无添加入口、无 OAuth 切换、无模型发现）', async () => {
    wrapper = mountBody(INSTANCE_P)
    await flushPromises()

    expect(wrapper.find('[data-testid="provider-edit-api-derived"]').exists()).toBe(true)
    // 2026-12-04 设计修订：端点随 provider 定义，实例编辑体无端点 / 请求头输入面
    expect(wrapper.find('[data-testid="provider-edit-endpoint"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="headers-editor"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="auth-header-switch"]').exists()).toBe(false)
    // 模型区：实例的全部模型只读呈现，徽章行数 = 模型数
    expect(wrapper.find('[data-testid="provider-models-instance"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid="builtin-model-row"]')).toHaveLength(2)
    // 不提供 OAuth 切换 / 模型发现；精简展开体不再挂「实例只支持 API Key」解释段（无切换入口即自明）
    expect(wrapper.find('[data-testid="auth-switch-to-oauth"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="provider-instance-oauth-hint"]').exists()).toBe(false)
  })

  it('改 API Key → 保存调 updateProviderInstance（只带 name / apiKey），setProvider 不被调用', async () => {
    wrapper = mountBody(INSTANCE_P)
    await flushPromises()

    await wrapper.find('[data-testid="provider-edit-apikey"]').setValue('sk-new-key')
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    expect(updateProviderInstanceSpy).toHaveBeenCalledTimes(1)
    const [id, patch] = updateProviderInstanceSpy.mock.calls[0]!
    expect(id).toBe('anthropic-2')
    expect(patch).toEqual({
      name: 'Anthropic-2',
      apiKey: 'sk-new-key',
    })
    expect(setProviderSpy).not.toHaveBeenCalled()
    // 保存成功上抛 saved（wroteApiKey → 父组件走「配置完即自动启用」）
    expect(wrapper.emitted('saved')?.[0]).toEqual([{ wroteApiKey: true, quotaAutoEnabled: undefined }])
  })

  it('仅改名称保存 → apiKey undefined（不变），载荷无端点键（端点不随实例保存）', async () => {
    wrapper = mountBody(INSTANCE_P)
    await flushPromises()

    await wrapper.find('[data-testid="provider-edit-name"]').setValue('Anthropic 工作号')
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    const [, patch] = updateProviderInstanceSpy.mock.calls[0]!
    expect(patch.name).toBe('Anthropic 工作号')
    // 未动凭据：apiKey 为 undefined（线上 JSON 序列化后键不出现 = 不变）
    expect(patch.apiKey).toBeUndefined()
    expect(patch.baseUrl).toBeUndefined()
    expect(patch.headers).toBeUndefined()
    expect(patch.authHeader).toBeUndefined()
  })

  it('runtime 拒绝（如 `!` 前缀凭据）→ 保存条内显示原因，不 emit saved', async () => {
    updateProviderInstanceSpy.mockRejectedValueOnce(new Error('实例凭据不支持 ! 前缀（command 形态）'))
    wrapper = mountBody(INSTANCE_P)
    await flushPromises()

    await wrapper.find('[data-testid="provider-edit-apikey"]').setValue('!cat key.txt')
    await wrapper.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-testid="provider-save-bar"]').text()).toContain('实例凭据不支持 ! 前缀')
    expect(wrapper.emitted('saved')).toBeUndefined()
  })
})

describe('builtin 行锁定入口（BL-7 缺口 1 / F10）', () => {
  it('catalog builtin 只读行渲染锁按钮；点击暂存锁定并随保存写入 payload', async () => {
    const w = mountBody(APIKEY_P)
    const rows = w.findAll('[data-testid="builtin-model-row"]')
    const row = rows.find(r => r.text().includes('glm-5.3'))
    if (!row) throw new Error('builtin row glm-5.3 not found')
    const toggle = row.find('[data-testid="builtin-model-lock-toggle"]')
    expect(toggle.exists()).toBe(true)
    await toggle.trigger('click')
    await w.find('[data-testid="provider-save-btn"]').trigger('click')
    await flushPromises()
    expect(setProviderSpy).toHaveBeenCalled()
    const payload = setProviderSpy.mock.calls[0][1]
    const models = payload.models as Array<{ id: string; userLocked?: boolean }>
    expect(models.map(m => m.id).sort()).toEqual(['glm-5.3', 'my-glm-alias'])
    expect(models.find(m => m.id === 'glm-5.3')?.userLocked).toBe(true)
  })

  it('discoveredFromCatalog 展示条目与 instance 行不渲染 builtin 锁按钮', () => {
    const w = mountBody({
      ...APIKEY_P,
      models: [{ id: 'od-disc', name: 'Disc', source: 'builtin', discoveredFromCatalog: true }],
    })
    expect(w.find('[data-testid="builtin-model-lock-toggle"]').exists()).toBe(false)
  })
})

describe('发现条目单条添加入口（onAddDiscovered）', () => {
  it('点击添加按钮预填 id 到手动表单并展开表单', async () => {
    const w = mountBody({
      ...APIKEY_P,
      models: [{ id: 'od-disc-1', name: 'Disc 1', source: 'builtin', discoveredFromCatalog: true }],
    })
    const btn = w.find('[data-testid="model-add-discovered-btn"]')
    expect(btn.exists()).toBe(true)
    await btn.trigger('click')
    const input = w.find('input[placeholder="settings.providerEdit.modelNamePlaceholder"]')
    expect(input.exists()).toBe(true)
    expect((input.element as HTMLInputElement).value).toBe('od-disc-1')
  })
})

describe('方案 A 精简展开体：折叠分层、额度 Q1 与紧凑模型网格', () => {
  it('高级设置默认折叠（authHeader/headers 不显示），点击切换按钮后展开可见', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()
    const toggle = wrapper.get('[data-testid="provider-advanced-toggle"]')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(wrapper.get('[data-testid="provider-advanced-panel"]').isVisible()).toBe(false)
    await toggle.trigger('click')
    expect(wrapper.get('[data-testid="provider-advanced-toggle"]').attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('[data-testid="provider-advanced-panel"]').isVisible()).toBe(true)
    expect(wrapper.get('[data-testid="auth-header-switch"]').isVisible()).toBe(true)
    expect(wrapper.get('[data-testid="headers-editor"]').isVisible()).toBe(true)
  })

  it('额度查询 Q1：面板默认收起（38px 折叠条形态），点击折叠条展开类型下拉，开关在折叠条上', async () => {
    wrapper = mountBody(APIKEY_P)
    await flushPromises()
    const panel = wrapper.get('[data-testid="quota-compact-panel"]')
    expect(panel.isVisible()).toBe(false)
    expect(wrapper.get('[data-testid="quota-compact-bar"]').attributes('aria-expanded')).toBe('false')
    await wrapper.get('[data-testid="quota-compact-bar"]').trigger('click')
    expect(wrapper.get('[data-testid="quota-compact-panel"]').isVisible()).toBe(true)
    expect(wrapper.get('[data-testid="quota-compact-bar"]').attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('[data-testid="quota-type-select"]').isVisible()).toBe(true)
  })

  it('模型网格：默认前 9 个预览 + 展开全部；搜索实时过滤且不显示「更多」截断钮；catalogFetched 标新、内置无徽章', async () => {
    const base = CATALOG_UNIFORM_P
    const manyModels: ProviderInfo['models'] = Array.from({ length: 14 }, (_, i) => ({
      id: `m-${i + 1}`,
      name: `Model ${i + 1}`,
      source: 'builtin',
      catalogFetched: i === 12 ? true : undefined,
    })) as ProviderInfo['models']
    const p: ProviderInfo = { ...base, models: manyModels }
    wrapper = mountBody(p)
    await flushPromises()

    expect(wrapper.findAll('[data-testid="builtin-model-row"]')).toHaveLength(9)
    expect(wrapper.find('[data-testid="model-badge-builtin"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="models-show-more"]').exists()).toBe(true)
    await wrapper.get('[data-testid="models-show-more"]').trigger('click')
    expect(wrapper.findAll('[data-testid="builtin-model-row"]')).toHaveLength(14)
    expect(wrapper.get('[data-testid="model-badge-catalog-fetched"]').text()).toBe('settings.providerEdit.modelNewTag')

    // 收起预览后搜索：命中第 13 条（第 9 预览之外）也能直接搜出，不受预览上限截断
    await wrapper.get('[data-testid="models-show-less"]').trigger('click')
    await wrapper.get('[data-testid="model-search-input"]').setValue('m-13')
    const hits = wrapper.findAll('[data-testid="builtin-model-row"]')
    expect(hits).toHaveLength(1)
    expect(hits[0].text()).toContain('m-13')
    expect(wrapper.find('[data-testid="models-show-more"]').exists()).toBe(false)
  })
})
