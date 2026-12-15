// @vitest-environment node
import { session as sessionApi } from '@/api';
import { buildSessionApiPort } from '@/api/session-api-port';
import { createNotesAxis, extractLocalizedNotes } from '@/composables/features/settings/use-app-update-notes';
import { createUpdateState } from '@/composables/features/settings/use-app-update-state';
import { staleModelRef, useAuthedModelGroups } from '@/composables/features/settings/useAuthedModelGroups';
import { createSettingsStore, getSettingsStore, provideSettingsStore, type SessionApiPort } from '@taiji/core';
import * as events from '@taiji/core/transport/api';
import { send } from '@taiji/core/transport/api/domains/chat';
import type { ProviderInfo } from '@taiji/shared';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, beforeEach, vi } from 'vitest';

// wave3 簇 [renderer/node] 3 文件
/**
 * 合并产物（round6 Wave3 机械合并，环境/簇信息见来源横幅）。
 * 重名顶层标识符已加 _mN 后缀；相对 import 已按产物位置改写。
 * 来源文件：
 * - __tests__/api/chat-send-client-uuid.test.ts
 * - __tests__/api/session-api-port.test.ts
 * - composables/features/settings/__tests__/settings-composables-node.test.ts
 */

// ======================================================================
// ← __tests__/api/chat-send-client-uuid.test.ts
// ======================================================================

const commandMock = vi.fn()
vi.mock('@taiji/core/transport/api/request', () => ({
  command: (...args: unknown[]) => commandMock(...args),
}))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('chat.send clientUuid 透传（session-occupancy D2）', () => {
  it('带 options.clientUuid → payload 含 clientUuid（api-port → 实现 → ws 参数）', async () => {
    commandMock.mockResolvedValue(undefined)

    await send('s1', 'hi', undefined, { clientUuid: 'u-abc-123' })

    expect(commandMock).toHaveBeenCalledTimes(1)
    expect(commandMock).toHaveBeenCalledWith('message.send', {
      sessionId: 's1',
      content: 'hi',
      clientUuid: 'u-abc-123',
    })
  })

  it('不带 options → payload 不含 clientUuid 键（既有流量形态不变）', async () => {
    commandMock.mockResolvedValue(undefined)

    await send('s1', 'hi')

    const payload = commandMock.mock.calls[0]![1] as Record<string, unknown>
    expect('clientUuid' in payload).toBe(false)
  })

  it('images 与 clientUuid 并存 → 两键齐全（归一展开不互斥）', async () => {
    commandMock.mockResolvedValue(undefined)
    const images = [{ data: 'BASE64', mimeType: 'image/png' }]

    await send('s1', 'hi', images, { clientUuid: 'u-abc-123' })

    expect(commandMock).toHaveBeenCalledWith('message.send', {
      sessionId: 's1',
      content: 'hi',
      images: [{ data: 'BASE64', mimeType: 'image/png' }],
      clientUuid: 'u-abc-123',
    })
  })

  it('options 空对象（clientUuid undefined）→ payload 不含 clientUuid 键', async () => {
    commandMock.mockResolvedValue(undefined)

    await send('s1', 'hi', undefined, {})

    const payload = commandMock.mock.calls[0]![1] as Record<string, unknown>
    expect('clientUuid' in payload).toBe(false)
  })
})

// ======================================================================
// ← __tests__/api/session-api-port.test.ts
// ======================================================================

vi.mock('@/api', () => ({
  session: {
    list: vi.fn(),
    switchSession: vi.fn(),
    create: vi.fn(),
    rename: vi.fn(),
    remove: vi.fn(),
    removeByCwd: vi.fn(),
    migrateImage: vi.fn(),
  },
}))
vi.mock('@taiji/core/transport/api', () => ({
  onGlobalType: vi.fn(() => () => {}),
  onCrossSession: vi.fn(() => () => {}),
  command: vi.fn(() => Promise.resolve({})),
}))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('桌面壳 SessionApiPort 适配器透传（rest 传播形态）', () => {
  it('create 7 参全透传：第 7 参 clientUuid 原样到达 api 实现（幂等键通道）', async () => {
    const port: SessionApiPort = buildSessionApiPort()

    await port.create('/w', '任务', 'preset-1', 'proj-1', 'model-x', 'high', 'u-abc-123')

    expect(sessionApi.create).toHaveBeenCalledTimes(1)
    // toHaveBeenCalledWith 逐参比对：适配器若吞掉第 7 参（6 参旧形态），此处必红
    expect(sessionApi.create).toHaveBeenCalledWith(
      '/w', '任务', 'preset-1', 'proj-1', 'model-x', 'high', 'u-abc-123',
    )
  })

  it('create 缺省可选参（2 参调用）→ 调用形态原样透传，不注入 undefined 占位', async () => {
    const port: SessionApiPort = buildSessionApiPort()

    await port.create('/w', '任务')

    expect(sessionApi.create).toHaveBeenCalledTimes(1)
    expect(sessionApi.create).toHaveBeenCalledWith('/w', '任务')
  })

  it('同族代理方法参数原样透传（list/switchSession/rename/remove/removeByCwd/migrateImage）', async () => {
    const port: SessionApiPort = buildSessionApiPort()

    await port.list()
    await port.switchSession('s1')
    await port.rename('s1', '新名')
    await port.remove('s1')
    await port.removeByCwd('/w')
    await port.migrateImage({ fromPath: '/tmp/a.png', sessionId: 's1', fileName: 'a.png' })

    expect(sessionApi.list).toHaveBeenCalledTimes(1)
    expect(sessionApi.switchSession).toHaveBeenCalledWith('s1')
    expect(sessionApi.rename).toHaveBeenCalledWith('s1', '新名')
    expect(sessionApi.remove).toHaveBeenCalledWith('s1')
    expect(sessionApi.removeByCwd).toHaveBeenCalledWith('/w')
    expect(sessionApi.migrateImage).toHaveBeenCalledWith({
      fromPath: '/tmp/a.png', sessionId: 's1', fileName: 'a.png',
    })
  })

  it('[E 程序 branch-client] onSessionUpsert/onSessionRemoved 适配：onCrossSession 收窄帧 type 后透传 payload', () => {
    const port: SessionApiPort = buildSessionApiPort()
    const upserts: Array<{ sessionId: string; session: { id: string } }> = []
    const removed: Array<{ sessionId: string; reason: string }> = []

    const unsubUpsert = port.onSessionUpsert!((p) => upserts.push(p))
    const unsubRemoved = port.onSessionRemoved!((p) => removed.push(p))

    expect(events.onCrossSession).toHaveBeenCalledTimes(2)
    const upsertAdapter = vi.mocked(events.onCrossSession).mock.calls[0]![0]
    const removedAdapter = vi.mocked(events.onCrossSession).mock.calls[1]![0]
    // session.summary 帧命中 → payload 透传；其他 type 静默滤除
    upsertAdapter({ type: 'session.summary', payload: { sessionId: 's1', session: { id: 's1' } } } as never)
    upsertAdapter({ type: 'message.complete', payload: {} } as never)
    expect(upserts).toEqual([{ sessionId: 's1', session: { id: 's1' } }])
    // session.removed 帧命中 → payload 透传
    removedAdapter({ type: 'session.removed', payload: { sessionId: 's2', reason: 'deleted' } } as never)
    expect(removed).toEqual([{ sessionId: 's2', reason: 'deleted' }])
    expect(typeof unsubUpsert).toBe('function')
    expect(typeof unsubRemoved).toBe('function')
  })

  it('onConfigSessions 改编：handler 收 msg.payload.groups，返回退订函数', () => {
    const port: SessionApiPort = buildSessionApiPort()
    const received: string[] = []

    const unsubscribe = port.onConfigSessions((groups) => {
      received.push(...groups.map((g) => g.cwd))
    })

    expect(events.onGlobalType).toHaveBeenCalledTimes(1)
    expect(events.onGlobalType).toHaveBeenCalledWith('config.sessions', expect.any(Function))
    const handler = vi.mocked(events.onGlobalType).mock.calls[0]![1]
    handler({ type: 'config.sessions', payload: { groups: [{ cwd: '/w', sessions: [] }] } })
    expect(received).toEqual(['/w'])
    expect(typeof unsubscribe).toBe('function')
  })
})

// ======================================================================
// ← composables/features/settings/__tests__/settings-composables-node.test.ts
// ======================================================================

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← useAuthedModelGroups.test.ts
// ======================================================================

/** 双 provider fixture：zai 已配凭证（2 模型）、xiaomi 已配凭证（1 模型）。 */
function mockProviders(extra: Partial<ProviderInfo> = {}): ProviderInfo[] {
  return [
    {
      id: 'zai',
      name: '智谱',
      apiKeySet: true,
      status: 'ok',
      models: [
        { id: 'glm-5.2', name: 'GLM-5.2' },
        { id: 'glm-5.2-air', name: 'GLM-5.2-Air' },
      ],
      ...extra,
    },
    {
      id: 'xiaomi',
      name: '小米',
      apiKeySet: true,
      status: 'ok',
      models: [{ id: 'mimo-v2.6-flash', name: 'MiMo v2.6 Flash' }],
      ...extra,
    },
  ] as ProviderInfo[]
}

beforeEach(() => {
  setActivePinia(createPinia())
  provideSettingsStore(createSettingsStore())
})

describe('useAuthedModelGroups', () => {
  it('检查：scopedModels 非空时候选仍为全量（不受白名单过滤）', () => {
    const store = getSettingsStore()
    store.providers.value = mockProviders()
    // 模拟旧 bug 场景：settingsStore.models 已被 scoped 过滤为仅 1 项
    store.models.value = [
      { providerId: 'zai', providerName: '智谱', id: 'glm-5.2', name: 'GLM-5.2' },
    ] as never
    store.scopedModels.value = ['zai/glm-5.2']

    const { modelGroups, availableValues } = useAuthedModelGroups()

    // 候选 = providers 全量 3 模型，而非 models 的 1 模型
    expect(availableValues.value).toEqual(
      new Set(['zai/glm-5.2', 'zai/glm-5.2-air', 'xiaomi/mimo-v2.6-flash']),
    )
    expect(modelGroups.value.map((g) => g.providerId)).toEqual(['zai', 'xiaomi'])
    expect(modelGroups.value[1].models[0]).toEqual({
      value: 'xiaomi/mimo-v2.6-flash',
      label: 'MiMo v2.6 Flash',
    })
  })

  it('scopedModels 为空时候选与修复前行为一致（全量）', () => {
    const store = getSettingsStore()
    store.providers.value = mockProviders()
    store.scopedModels.value = []

    const { availableValues } = useAuthedModelGroups()
    expect(availableValues.value.size).toBe(3)
  })

  it('D1 过滤：未配凭证 / 禁用 provider 的模型不列', () => {
    const store = getSettingsStore()
    store.providers.value = [
      ...mockProviders(),
      {
        id: 'nokey',
        name: '无凭证',
        apiKeySet: false,
        status: 'ok',
        models: [{ id: 'm1', name: 'M1' }],
      },
      {
        id: 'disabled-p',
        name: '禁用 Provider',
        apiKeySet: true,
        enabled: false,
        status: 'ok',
        models: [{ id: 'm2', name: 'M2' }],
      },
    ] as ProviderInfo[]

    const { availableValues } = useAuthedModelGroups()
    expect(availableValues.value.has('nokey/m1')).toBe(false)
    expect(availableValues.value.has('disabled-p/m2')).toBe(false)
    expect(availableValues.value.size).toBe(3)
  })

  it('D1 过滤：model.enabled === false 的模型不列（禁用口径与 Composer 一致）', () => {
    const store = getSettingsStore()
    store.providers.value = mockProviders()
    store.providers.value[0] = {
      ...store.providers.value[0],
      models: [
        { id: 'glm-5.2', name: 'GLM-5.2' },
        { id: 'glm-5.2-air', name: 'GLM-5.2-Air', enabled: false },
      ],
    }

    const { availableValues } = useAuthedModelGroups()
    expect(availableValues.value.has('zai/glm-5.2-air')).toBe(false)
    expect(availableValues.value.size).toBe(2)
  })

  it('空分组不渲染：有凭证但全部模型禁用的 provider 不占分组', () => {
    const store = getSettingsStore()
    store.providers.value = [
      {
        id: 'all-disabled',
        name: '全禁用',
        apiKeySet: true,
        status: 'ok',
        models: [{ id: 'm1', name: 'M1', enabled: false }],
      },
    ] as ProviderInfo[]

    const { modelGroups } = useAuthedModelGroups()
    expect(modelGroups.value).toEqual([])
  })

  it('label 回退：model.name 缺省时用 id', () => {
    const store = getSettingsStore()
    store.providers.value = [
      {
        id: 'p1',
        name: 'P1',
        apiKeySet: true,
        status: 'ok',
        models: [{ id: 'bare-id' }],
      },
    ] as ProviderInfo[]

    const { modelGroups } = useAuthedModelGroups()
    expect(modelGroups.value[0].models[0].label).toBe('bare-id')
  })

  it('staleModelRef：scoped 外 ref 在全量候选内不再误报 stale（D2 语义修正）', () => {
    const store = getSettingsStore()
    store.providers.value = mockProviders()
    store.scopedModels.value = ['zai/glm-5.2']
    const { availableValues } = useAuthedModelGroups()

    // 旧实现：xiaomi/mimo-v2.6-flash 不在 scoped 过滤列表 → 误报「不可用」
    expect(staleModelRef('xiaomi/mimo-v2.6-flash', availableValues.value)).toBeNull()
    // 真实不可用（模型被删）仍报 stale
    expect(staleModelRef('zai/deleted', availableValues.value)).toBe('zai/deleted')
    // 空串（未设置语义）恒不 stale
    expect(staleModelRef('', availableValues.value)).toBeNull()
  })
})


// ======================================================================
// ← use-app-update-notes.test.ts
// ======================================================================

const i18nMock = vi.hoisted(() => ({ locale: 'zh-CN' }))

vi.mock('@/i18n', () => ({
  getLocale: vi.fn(() => i18nMock.locale),
}))

vi.mock('@taiji/ui/features/chat/markdown', () => ({
  renderMarkdown: vi.fn(async (md: string) => `<p>${md}</p>`),
}))

const BILINGUAL_BODY = '<!-- LANG:en -->\n- Fix bug X\n\n<!-- LANG:zh -->\n- 修复 bug X\n'

describe('extractLocalizedNotes', () => {
  beforeEach(() => {
    i18nMock.locale = 'zh-CN'
  })

  it('带标记：zh locale 提取 zh 段（en 段在标记序中靠前不干扰）', () => {
    expect(extractLocalizedNotes(BILINGUAL_BODY)).toBe('- 修复 bug X')
  })

  it('带标记：en locale 提取 en 段', () => {
    i18nMock.locale = 'en-US'
    expect(extractLocalizedNotes(BILINGUAL_BODY)).toBe('- Fix bug X')
  })

  it('无标记：原文透传（向后兼容旧 release）', () => {
    const plain = '- Fix bug X\n- 修复 bug X\n'
    expect(extractLocalizedNotes(plain)).toBe(plain)
  })

  it('非 LANG 的 HTML 注释不触发解析模式，原文透传', () => {
    const body = '- notes\n<!-- generated-by-ci -->\n- more notes\n'
    expect(extractLocalizedNotes(body)).toBe(body)
  })

  it('目标语言缺失：回退英文段', () => {
    i18nMock.locale = 'zh-CN'
    const body = '<!-- LANG:fr -->Bonjour\n\n<!-- LANG:en -->Hello'
    expect(extractLocalizedNotes(body)).toBe('Hello')
  })

  it('目标语言与英文均缺失：回退第一段', () => {
    i18nMock.locale = 'zh-CN'
    const body = '<!-- LANG:fr -->Bonjour\n\n<!-- LANG:de -->Hallo'
    expect(extractLocalizedNotes(body)).toBe('Bonjour')
  })

  it('标记存在但解析不出任何段落（标记位于末尾无内容）：兜底返回原文', () => {
    i18nMock.locale = 'zh-CN'
    const body = '<!-- LANG:en -->'
    expect(extractLocalizedNotes(body)).toBe(body)
  })

  it('标记值大小写与多余空格归一：LANG:ZH + 尾随空格命中 zh 段', () => {
    const body = '<!-- LANG:ZH  -->中文内容\n\n<!-- LANG:en -->English'
    expect(extractLocalizedNotes(body)).toBe('中文内容')
  })

  it('段内容经 trim（标记后的空白行与首尾空白不进结果）', () => {
    const body = '<!-- LANG:zh -->\n\n  内容  \n\n<!-- LANG:en -->x'
    expect(extractLocalizedNotes(body)).toBe('内容')
  })

  it('首个标记之前的前导内容不归入任何段（标记即分段起点）', () => {
    i18nMock.locale = 'en-US'
    const body = '前言说明（不属任何语言段）\n<!-- LANG:en -->Hello'
    expect(extractLocalizedNotes(body)).toBe('Hello')
  })
})

describe('renderReleaseNotes — 传值矩阵「更新日志」行（设计 markdown-html-sanitize-render D4）', () => {
  beforeEach(() => {
    i18nMock.locale = 'zh-CN'
  })

  it('renderMarkdown 不携带 env（resourceBaseDir 恒 undefined——release notes 无相对资源语义，不回归）', async () => {
    const markdown = await import('@taiji/ui/features/chat/markdown')
    // 容器化后渲染轴经工厂持有 state（C5）：测试建独立容器实例，无需单例复位
    const { renderReleaseNotes } = createNotesAxis(createUpdateState())
    renderReleaseNotes(BILINGUAL_BODY)
    // 既有行为回归断言：UpdateButton 渲染范围调 renderMarkdown 只传内容不传 env（env 缺省 →
    // 净化 hook 的 resourceBaseDir undefined → 相对 src 不重写、④路 preventDefault 无动作）
    expect(markdown.renderMarkdown).toHaveBeenCalledOnce()
    const [notes, env] = vi.mocked(markdown.renderMarkdown).mock.calls[0] ?? []
    expect(notes).toBe('- 修复 bug X')
    expect(env).toBeUndefined()
  })
})
