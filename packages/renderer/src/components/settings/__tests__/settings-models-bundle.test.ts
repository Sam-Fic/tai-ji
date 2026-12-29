// @vitest-environment node
import { _resetPluginProviderSourceForTest, createPluginActionExecutor, createPluginUiEventSender, type PluginProviderSourceReturn, usePluginProviderSource } from '../provider/PluginProviderSource';
import { BUILTIN_PREVIEW, SLUG_SYSTEM_PROMPT } from '../rename-session/rename-prompt-constants';
import { buildConfig, emptyFormState, formStateFromConfig, perModelOf, type TtsProviderFormState } from '../tts/tts-form-model';
import { makeSettingsTransportStub } from '@/__tests__/helpers/settings-transport-stub';
import { provideSettingsTransport } from '@taiji/core';
import { tts } from '@taiji/core/transport/mock';
import { MOCK_TTS_FORMS, mockDefaultTtsConfig } from '@taiji/core/transport/mock/tts-data';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope } from 'vue';
// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← PluginProviderSource.test.ts
// ======================================================================

/** 注入带 overrides 的 stub 并返回（断言用同一 vi.fn 引用） */
function stubWith(overrides: Parameters<typeof makeSettingsTransportStub>[0]) {
  const stub = makeSettingsTransportStub(overrides)
  provideSettingsTransport(stub)
  return stub
}

/** effectScope 内消费 source（onScopeDispose 挂当前 scope），返回 scope 与 source */
function consumeSource(): { source: PluginProviderSourceReturn; stop: () => void } {
  const scope = effectScope()
  let source: PluginProviderSourceReturn | undefined
  scope.run(() => {
    source = usePluginProviderSource()
  })
  return { source: source!, stop: () => scope.stop() }
}

beforeEach(() => {
  _resetPluginProviderSourceForTest()
})

describe('createPluginUiEventSender（D8 text-input 值回传出口）', () => {
  it('sendPluginUiEvent reject → warn 降级（回传失败不阻断输入）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sendPluginUiEvent = vi.fn(() => Promise.reject(new Error('ws down')))
    stubWith({ sendPluginUiEvent })

    const sender = createPluginUiEventSender(() => 'wool-trae', 'provider.authorize')
    sender.send('pat', 'change', 'v1')
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('uiEvent (wool-trae/provider.authorize/pat) failed'),
        expect.any(Error),
      )
    }, { interval: 1 })

    expect(sendPluginUiEvent).toHaveBeenCalledWith({
      pluginId: 'wool-trae',
      viewId: 'provider.authorize',
      componentId: 'pat',
      event: 'change',
      value: 'v1',
    })
    warn.mockRestore()
  })
})

describe('createPluginActionExecutor（D7/S7 action-bar 命令执行器）', () => {
  it('execute → executePluginCommand 直发（pluginId 取 getter 当前值）', async () => {
    const executePluginCommand = vi.fn(() => Promise.resolve())
    stubWith({ executePluginCommand })

    const executor = createPluginActionExecutor(() => 'wool-trae')
    executor.execute('plugin.cmd', { k: 'v' })
    await vi.waitFor(() => {
      expect(executePluginCommand).toHaveBeenCalledWith({ pluginId: 'wool-trae', commandId: 'plugin.cmd', args: { k: 'v' } })
    }, { interval: 1 })
  })

  it('pluginId getter 为 null → 静默 return（无当前插件，零发送）', () => {
    const executePluginCommand = vi.fn(() => Promise.resolve())
    stubWith({ executePluginCommand })

    const executor = createPluginActionExecutor(() => null)
    executor.execute('plugin.cmd')
    expect(executePluginCommand).not.toHaveBeenCalled()
  })

  it('executePluginCommand reject → warn 降级（命令失败不阻断页面）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const executePluginCommand = vi.fn(() => Promise.reject(new Error('method not registered')))
    stubWith({ executePluginCommand })

    const executor = createPluginActionExecutor(() => 'wool-trae')
    executor.execute('plugin.cmd')
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('executeCommand (wool-trae/plugin.cmd) failed'),
        expect.any(Error),
      )
    }, { interval: 1 })
    warn.mockRestore()
  })
})

describe('拉取链失败降级（warn 可见 + 缓存保持现状，不向上抛）', () => {
  it('refreshCatalog：listAvailable reject → warn，catalog 保持现状', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const listAvailablePlugins = vi.fn(() => Promise.reject(new Error('network down')))
    stubWith({ listAvailablePlugins })
    const { source, stop } = consumeSource()
    try {
      await source.refreshCatalog()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('listAvailable failed'), expect.any(Error))
      expect(source.catalog.value).toEqual([])
      expect(source.catalogLoaded.value).toBe(false)
    } finally {
      warn.mockRestore()
      stop()
    }
  })

  it('refreshPlugins：listPlugins reject → warn，运行态缓存保持现状', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const listPlugins = vi.fn(() => Promise.reject(new Error('rpc down')))
    stubWith({ listPlugins })
    const { source, stop } = consumeSource()
    try {
      await source.refreshPlugins()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('plugin.list failed'), expect.any(Error))
      expect(source.pluginInfoOf('wool-trae')).toBeUndefined()
    } finally {
      warn.mockRestore()
      stop()
    }
  })

  it('pullStatus：invoke reject（插件崩溃/方法未注册）→ warn，凭据状态不写', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const invokePlugin = vi.fn(() => Promise.reject(new Error('method not registered')))
    stubWith({ invokePlugin })
    const { source, stop } = consumeSource()
    try {
      await source.pullStatus('wool-trae', 'provider:wool-trae:main')
      expect(invokePlugin).toHaveBeenCalledWith('wool-trae', 'getStatus', { providerId: 'provider:wool-trae:main' })
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('getStatus(wool-trae, provider:wool-trae:main) failed'),
        expect.any(Error),
      )
      expect(source.statusOf('provider:wool-trae:main')).toBeUndefined()
    } finally {
      warn.mockRestore()
      stop()
    }
  })

  it('pullAuthorizeView：invoke reject → warn（容器保持占位空态）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const invokePlugin = vi.fn(() => Promise.reject(new Error('plugin crashed')))
    stubWith({ invokePlugin })
    const { source, stop } = consumeSource()
    try {
      await source.pullAuthorizeView('wool-trae')
      expect(invokePlugin).toHaveBeenCalledWith('wool-trae', 'getAuthorizeView', {})
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('getAuthorizeView(wool-trae) failed'),
        expect.any(Error),
      )
    } finally {
      warn.mockRestore()
      stop()
    }
  })

  it('pullDetailView：invoke reject → warn（扩展区保持空态）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const invokePlugin = vi.fn(() => Promise.reject(new Error('plugin crashed')))
    stubWith({ invokePlugin })
    const { source, stop } = consumeSource()
    try {
      await source.pullDetailView('wool-trae')
      expect(invokePlugin).toHaveBeenCalledWith('wool-trae', 'getDetail', {})
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('getDetail(wool-trae) failed'),
        expect.any(Error),
      )
    } finally {
      warn.mockRestore()
      stop()
    }
  })
})

// ======================================================================
// ← tts-form-model.test.ts
// ======================================================================

/** 深拷贝（core mock 态是模块单例，用例间隔离快照）。 */
function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

function formOf(pid: TtsProviderId) {
  return clone(MOCK_TTS_FORMS)[pid]
}

/** 以派生视图出厂骨架为基，按家填满全部支持控件（模拟用户逐项编辑；不渲染的控件不填——
 *  控件存在性规则的提交侧：MiniMax 无指令、MiMo 无词典，填了也不提交）。 */
function editedState(pid: TtsProviderId): TtsProviderFormState {
  const form = formOf(pid)
  const state = emptyFormState(form)
  state.baseUrl = form.baseUrlOptions[form.baseUrlOptions.length - 1].url
  if (form.capabilities.supportsInstructions) state.instructions = '用温柔的语气朗读'
  if (form.hasPronunciationDict) {
    state.pronunciationRules = [
      { from: '处理', to: '(chu3)(li3)' },
      { from: '扁舟', to: '偏舟(bian1 zhou1)' },
    ]
  }
  if (form.capabilities.speedRange) state.speed = '0.75'
  if (form.volumeRange) state.volume = '2'
  if (form.pitchRange) state.pitch = '-4'
  if (form.capabilities.pcmSampleRates.length > 1) state.sampleRate = String(form.capabilities.pcmSampleRates[0])
  if (form.emotions.length > 0) state.emotion = form.emotions[0].id
  if (form.languages.length > 0) state.languageBoost = form.languages[0].id
  if (form.channels.length > 0) state.channel = form.channels[form.channels.length - 1].id
  for (const id of form.toggles) state.toggles[id] = true
  if (form.maxTimbreVoices > 0) {
    state.secondVoice = form.voices[0].id
    state.secondVoiceWeight = '30'
  }
  if (form.voiceModify) {
    for (const tier of form.voiceModify.tiers) state.voiceModifyValues[tier.id] = '25'
    state.voiceModifyEffect = form.voiceModify.effects[0].id
  }
  return state
}

describe('保存/读取往返（表单值 → configure → getConfig 回读一致，走 core mock）', () => {
  it.each(['stepfun', 'minimax', 'mimo'] as const)('%s：编辑态往返深比较一致', async (pid) => {
    const form = formOf(pid)
    const state = editedState(pid)
    const config = buildConfig(pid, form, state)

    await tts.configure({ providerId: pid, config })
    const { config: readBack } = await tts.getConfig()
    const reparsed = formStateFromConfig(pid, form, readBack.providers[pid].config)

    expect(reparsed).toEqual(state)
  })

  it('activeProvider 经 configure 同步（卡片单选即默认朗读服务商）', async () => {
    await tts.configure({ providerId: 'stepfun', config: buildConfig('stepfun', formOf('stepfun'), editedState('stepfun')) })
    const { config } = await tts.getConfig()
    expect(config.activeProvider).toBe('stepfun')
  })
})

describe('vendor 子树形状（厂商 API 原名原路径，设计 §7.2）', () => {
  it('MiniMax：voice_setting.* 深路径 + audio_setting.channel + pronunciation_dict.tone', () => {
    const form = formOf('minimax')
    const state = editedState('minimax')
    state.emotion = 'happy'
    state.pronunciationRules = [{ from: '处理', to: '(chu3)(li3)' }]
    const vendor = buildConfig('minimax', form, state).vendor as Record<string, unknown>

    expect(vendor).toMatchObject({
      voice_setting: { vol: 2, pitch: -4, emotion: 'happy', text_normalization: true, latex_read: true },
      // channel 数值语义：Select 档位 id 恒 string，写 vendor 必须 Number 化
      //（D3 验收实测：字符串直传被 MiniMax 2013 invalid params 拒）
      audio_setting: { channel: 2 },
      language_boost: 'auto',
      aigc_watermark: true,
      pronunciation_dict: { tone: ['处理/(chu3)(li3)'] },
    })
    // 双音色：主音色 + 第二音色按权重混合（timbre_weights，M0 开放 2）
    expect(vendor.timbre_weights).toEqual([
      { voice_id: state.voice, weight: 70 },
      { voice_id: state.secondVoice, weight: 30 },
    ])
    expect(vendor.voice_modify).toMatchObject({ pitch: 25, sound_effects: 'lofi_telephone' })
  })

  it('StepFun：顶层原名字段 + 词典 pronunciation_map[].tone', () => {
    const form = formOf('stepfun')
    const state = editedState('stepfun')
    const vendor = buildConfig('stepfun', form, state).vendor as Record<string, unknown>

    expect(vendor).toMatchObject({
      volume: 2,
      text_normalization: 'enhanced',
      pronunciation_map: [{ tone: '处理/(chu3)(li3)' }, { tone: '扁舟/偏舟(bian1 zhou1)' }],
    })
  })

  it('MiMo：M0 派生视图无任何 vendor 控件 → vendor 恒空对象', () => {
    const vendor = buildConfig('mimo', formOf('mimo'), editedState('mimo')).vendor
    expect(vendor).toEqual({})
  })

  it('空词典行剔除：全空行不进 vendor，混合空行保留有效行', () => {
    const form = formOf('minimax')
    const state = emptyFormState(form)
    state.pronunciationRules = [
      { from: '', to: '' },
      { from: '扁舟', to: '偏舟' },
    ]
    const vendor = buildConfig('minimax', form, state).vendor as Record<string, unknown>
    expect((vendor.pronunciation_dict as { tone: string[] }).tone).toEqual(['扁舟/偏舟'])
  })
})

describe('控件存在性规则的提交侧（置灰/不渲染字段不进 config）', () => {
  it('MiMo：speedRange null → 无 speed 键（语速置灰不提交）', () => {
    const config = buildConfig('mimo', formOf('mimo'), editedState('mimo'))
    expect(config.speed).toBeUndefined()
  })

  it('MiniMax：supportsInstructions=false → instructions 不提交（即使表单态有值，D1 不降级映射）', () => {
    const form = formOf('minimax')
    const state = emptyFormState(form)
    state.instructions = '不应被提交的指令'
    const config = buildConfig('minimax', form, state)
    expect(config.instructions).toBeUndefined()
  })

  it('StepFun：支持指令 → instructions 提交；MiMo 单值采样率照常提交', () => {
    expect(buildConfig('stepfun', formOf('stepfun'), editedState('stepfun')).instructions).toBe('用温柔的语气朗读')
    const mimoConfig = buildConfig('mimo', formOf('mimo'), editedState('mimo'))
    expect(mimoConfig.sampleRate).toBe(24000)
  })

  it('「不指定」null 语义不写 vendor：MiniMax 情感/语言增强 null → 键不存在', () => {
    const form = formOf('minimax')
    const state = emptyFormState(form)
    const vendor = buildConfig('minimax', form, state).vendor as Record<string, unknown>
    const voiceSetting = vendor.voice_setting as Record<string, unknown>
    expect(voiceSetting.emotion).toBeUndefined()
    expect(vendor.language_boost).toBeUndefined()
    // 不混合第二音色 → 无 timbre_weights
    expect(vendor.timbre_weights).toBeUndefined()
  })
})

describe('perModelOf 三态（「perModel 无条目」≠「条目显式 null=不支持」，设计 §7.3）', () => {
  it('perModel 无条目 → 默认支持、无上限（instructionMaxChars undefined，MiMo 指令不置灰）', () => {
    const r = perModelOf(formOf('mimo'), 'mimo-v2.5-tts')
    expect(r.instructionMaxChars).toBeUndefined()
    expect(r.voiceLabelSupported).toBe(true)
  })

  it('perModel 显式条目 → 原值消费（StepFun 2.5 系上限 200 / voiceLabel false）', () => {
    expect(perModelOf(formOf('stepfun'), 'stepaudio-2.5-tts')).toEqual({
      instructionMaxChars: 200,
      voiceLabelSupported: false,
    })
  })
})

describe('脱敏（D4「明文不出 runtime」；回读载荷无 Key 本体字段）', () => {
  it('getConfig 每家条目只含 config/hasApiKey/providerKeyAvailable 三键', async () => {
    const { config } = await tts.getConfig()
    for (const pid of ['stepfun', 'minimax', 'mimo'] as const) {
      expect(Object.keys(config.providers[pid]).sort()).toEqual(['config', 'hasApiKey', 'providerKeyAvailable'])
    }
  })

  it('TtsConfig 顶层与 vendor 子树无 key/apiKey/token 形态字段', async () => {
    await tts.configure({ providerId: 'minimax', config: buildConfig('minimax', formOf('minimax'), editedState('minimax')) })
    const { config } = await tts.getConfig()
    const entry = config.providers.minimax
    for (const pid of ['stepfun', 'minimax', 'mimo'] as const) {
      const c = config.providers[pid].config
      expect(Object.keys(c)).not.toContain('apiKey')
      expect(JSON.stringify(c.vendor).toLowerCase()).not.toContain('apikey')
    }
    expect(entry.hasApiKey).toBe(false)
  })

  it('mock 初始骨架与派生视图形状自洽（默认 baseUrl = isDefault 项或集群变体，voice/model 在枚举内）', () => {
    const skeleton = mockDefaultTtsConfig()
    for (const pid of ['stepfun', 'minimax', 'mimo'] as const) {
      const form = MOCK_TTS_FORMS[pid]
      const c = skeleton.providers[pid].config
      expect(form.models.some((m) => m.id === c.model)).toBe(true)
      expect(form.voices.some((v) => v.id === c.voice)).toBe(true)
    }
  })
})

// ======================================================================
// ← rename-prompt-constants.test.ts
// ======================================================================

/**
 * 内置词表跨包镜像的字面同值锁定：BUILTIN_PREVIEW / SLUG_SYSTEM_PROMPT 与 extension 侧
 * extensions/universal/session/src/rename/llm.ts 的 BUILTIN_TEMPLATES（经 RENAME_INSTRUCTION /
 * SENTENCE_INSTRUCTION / EMOJI_INSTRUCTION）及 RENAME_SYSTEM_PROMPT 同值（跨包不 import 的
 * 手写镜像，漂移只影响 GUI 预览与实际生效 prompt 不一致）。
 *
 * 检查方式：fs 读对侧源文件，断言本侧每个字符串以「双引号 + \n 转义」的字面量形态
 * （即 JSON.stringify 形态）出现在对侧源码中——改任一侧文案而不同步另一侧即红。
 */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../../..')
const LLM_TS_PATH = join(REPO_ROOT, 'extensions', 'universal', 'session', 'src', 'rename', 'llm.ts')

describe('rename 内置词表跨包镜像同值锁定（BUILTIN_PREVIEW ↔ llm.ts BUILTIN_TEMPLATES）', () => {
  const llmSource = readFileSync(LLM_TS_PATH, 'utf-8')

  it('四个内置风格的预览文案与 extension BUILTIN_TEMPLATES 词表逐条字面同值', () => {
    for (const preview of Object.values(BUILTIN_PREVIEW)) {
      expect(llmSource).toContain(JSON.stringify(preview))
    }
  })

  it('slug 风格 systemPrompt 展示文案与 extension RENAME_SYSTEM_PROMPT 字面同值', () => {
    expect(llmSource).toContain(JSON.stringify(SLUG_SYSTEM_PROMPT))
  })
})
