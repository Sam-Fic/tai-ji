/**
 * run-model-thinking 纯派生函数单测（mock 型——零挂载、零真进程、零真 IO）。
 *
 * 覆盖（spec-v2 §4.7/§4.8 显示态语义）：
 * - authoritativeCallOf：首个非 pending 权威成员 / 全 pending 取首个 / 无成员 undefined；
 * - memberRunIdOf：memberRecordId > sessionId > call 序号串 优先序；
 * - runModelDisplayOf：四分支（回执生效值 / 回执覆盖意图 / 载荷最近生效值（仅 running）/
 *   载荷覆盖状态 / 盖章值兜底）+ canonicalizeModelRef 清单行归一；
 * - runThinkingStateOf：档位 value 回执优先 / 覆盖意图兜底 / 无事实不虚构（key=undefined）；
 *   currentThinkingLevelKey 反查（max→xhigh 映射回查）；选项集归一（缺失→默认五档、
 *   恒含 off、7 档全序）；
 * - thinkingLevelMapOf：provider/models 能力表直查 / 裸 id（无 '/'）→ undefined；
 * - getDisplayLabel on/off 体系 high 显示「开」（t 显式传入——useI18n mock 由
 *   vitest-i18n-setup 提供 zh-CN 真文案）。
 *
 * 运行：cd packages/renderer && npx vitest run src/components/panel/workflow-viz/overlay/model/__tests__/run-model-thinking.test.ts
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { ref, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useI18n } from 'vue-i18n'
import type { ModelInfo, ProviderId, ProviderInfo, WorkflowAgentCall, WorkflowRunRecord } from '@taiji/shared'
import { createSettingsStore, getSettingsStore, provideSettingsStore } from '@taiji/core'
import {
  beginModelSwitch,
  beginThinkingSwitch,
  getWorkspaceState,
  resetWorkspace,
} from '@taiji/core/domain/overlay'
import type { SubagentModelDisplayState } from '@/composables/features/subagent/useSubagentModel'
import { __testing as subagentModelTesting } from '@/composables/features/subagent/useSubagentModel'
import { useWorkflowStore } from '@/stores/workflow'
import {
  authoritativeCallOf,
  memberRunIdOf,
  runModelDisplayOf,
  runThinkingStateOf,
  thinkingLevelForModelSwitch,
  thinkingLevelMapOf,
  useRunModelThinking,
} from '../run-model-thinking'
import { availableThinkingLevelOptions, getDisplayLabel } from '@/components/panel/thinking-levels'

// ── 测试素材 ─────────────────────────────────────────────────────────────────

/** setModel spy（vi.hoisted——vi.mock 工厂内引用；载荷断言与挂起控制直驱）。 */
const { setModelMock, sessionWorkflows } = vi.hoisted(() => ({
  setModelMock: vi.fn(),
  sessionWorkflows: [] as unknown[],
}))

// transport 门面 mock（G8/F11 / P-B3 composable 级测试；纯函数测试不经此链）：
// - subagent.setModel → spy（捕获 selectModel/selectThinking 载荷 + 手动挂起控制）
// - session.getWorkflows → 返回 sessionWorkflows（loadWorkflows 写分区的注入点）
// - config → model-picker-data 的 ensureRouteViewWired 依赖（中性桩）
vi.mock('@/api', () => ({
  subagent: { setModel: setModelMock },
  session: { getWorkflows: async () => ({ workflows: sessionWorkflows, found: true }) },
  config: { getRouteView: async () => ({ cards: [] }), onRouteView: () => {} },
}))

/** 最小 run 记录（仅本测消费的字段实装，其余字段与本测无关）。 */
function runOf(
  agentCalls: Partial<WorkflowAgentCall>[],
  status: WorkflowRunRecord['status'] = 'running',
): WorkflowRunRecord {
  return {
    runId: 'wf-1',
    scriptName: 'demo-script',
    status,
    agentCalls: agentCalls as WorkflowAgentCall[],
    stateFilePath: '',
  } as WorkflowRunRecord
}

/** 成员回执态注册表 stub（键格式与 useSubagentModel.subagentMemberDisplayKey 对齐）。 */
function memberRegistryOf(
  entries: Array<[memberRunId: string, state: SubagentModelDisplayState]>,
): (runId: string, memberRunId: string) => SubagentModelDisplayState | undefined {
  const map = new Map(entries)
  return (_runId, memberRunId) => map.get(memberRunId)
}

const { t } = useI18n()

// ── 权威成员与成员键 ─────────────────────────────────────────────────────────

describe('authoritativeCallOf / memberRunIdOf', () => {
  it('首个非 pending 成员为权威（首 pending 被跳过）', () => {
    const run = runOf([
      { id: 0, agent: 'a', status: 'pending', model: 'p/pending' },
      { id: 1, agent: 'b', status: 'running', model: 'p/second' },
      { id: 2, agent: 'c', status: 'done', model: 'p/third' },
    ])
    expect(authoritativeCallOf(run)?.model).toBe('p/second')
  })

  it('全 pending 取首个成员（run 刚创建态）', () => {
    const run = runOf([
      { id: 0, agent: 'a', status: 'pending', model: 'p/first' },
      { id: 1, agent: 'b', status: 'pending', model: 'p/second' },
    ])
    expect(authoritativeCallOf(run)?.model).toBe('p/first')
  })

  it('无成员 = undefined（label 未就绪态）', () => {
    expect(authoritativeCallOf(runOf([]))).toBeUndefined()
  })

  it('memberRunIdOf 优先序：memberRecordId > sessionId > String(id)', () => {
    expect(memberRunIdOf({ id: 3, agent: 'a', status: 'running', memberRecordId: 'rec-1', sessionId: 'sid-9' } as WorkflowAgentCall)).toBe('rec-1')
    expect(memberRunIdOf({ id: 3, agent: 'a', status: 'running', sessionId: 'sid-9' } as WorkflowAgentCall)).toBe('sid-9')
    expect(memberRunIdOf({ id: 3, agent: 'a', status: 'running' } as WorkflowAgentCall)).toBe('3')
  })
})

// ── 模型显示态四分支 ─────────────────────────────────────────────────────────

describe('runModelDisplayOf 四分支', () => {
  it('run 未就绪 → label undefined + 无 badge', () => {
    expect(runModelDisplayOf(null, () => undefined, [])).toEqual({ label: undefined, overridden: false })
  })

  it('① 回执生效值在场 → 显示生效值（同族替换时 ≠ 覆盖意图，如实显示）', () => {
    const run = runOf([{ id: 0, agent: 'a', status: 'running', model: 'p/stamped', memberRecordId: 'm-0' }])
    const members = memberRegistryOf([['m-0', { effectiveModel: 'pi/effective', overrideIntent: 'other/intent' }]])
    const display = runModelDisplayOf(run, members, [])
    expect(display.label).toBe('pi/effective')
    expect(display.overridden).toBe(true)
  })

  it('② 已记账型回执 → 显示覆盖意图 + badge', () => {
    const run = runOf([{ id: 0, agent: 'a', status: 'pending', model: 'p/stamped', memberRecordId: 'm-0' }])
    const members = memberRegistryOf([['m-0', { overrideIntent: 'ov/intent' }]])
    const display = runModelDisplayOf(run, members, [])
    expect(display.label).toBe('ov/intent')
    expect(display.overridden).toBe(true)
  })

  it('④ 分叉态重载（回执缺席 + running + recentEffectiveModel）→ 最近生效值承接', () => {
    const run = runOf([
      {
        id: 0,
        agent: 'a',
        status: 'running',
        model: 'p/stamped',
        recentEffectiveModel: { provider: 'pi', modelId: 'recent' },
      },
    ])
    const display = runModelDisplayOf(run, () => undefined, [])
    expect(display.label).toBe('pi/recent')
    expect(display.overridden).toBe(false)
  })

  it('④ 门控：非 running 成员不吃 recentEffectiveModel → 落覆盖状态载荷（②\'）', () => {
    const run = runOf([
      {
        id: 0,
        agent: 'a',
        status: 'done',
        model: 'p/stamped',
        modelOverride: { model: 'ov/from-payload' },
        recentEffectiveModel: { provider: 'pi', modelId: 'recent' },
      },
    ])
    const display = runModelDisplayOf(run, () => undefined, [])
    expect(display.label).toBe('ov/from-payload')
    expect(display.overridden).toBe(true)
  })

  it('兜底盖章值（从未切换 → 现状语义）', () => {
    const run = runOf([{ id: 0, agent: 'a', status: 'running', model: 'p/stamped' }])
    const display = runModelDisplayOf(run, () => undefined, [])
    expect(display.label).toBe('p/stamped')
    expect(display.overridden).toBe(false)
  })

  it('canonicalizeModelRef：引擎目录拼写按清单行归一到 pi 行原生 id', () => {
    const run = runOf([{ id: 0, agent: 'a', status: 'running', model: 'provider/GLM-5.3-Flash' }])
    const models = [
      { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', providerId: 'provider', providerName: 'Provider A' },
    ] as ModelInfo[]
    const display = runModelDisplayOf(run, () => undefined, models)
    expect(display.label).toBe('provider/glm-5.3-flash')
  })

  it('无成员 run → label 未就绪（undefined，无 badge）', () => {
    expect(runModelDisplayOf(runOf([]), () => undefined, [])).toEqual({ label: undefined, overridden: false })
  })
})

// ── 思考显示态 ───────────────────────────────────────────────────────────────

describe('runThinkingStateOf', () => {
  it('回执生效档位优先，value 经 map 反查出 UI key（xhigh → max）', () => {
    const state = runThinkingStateOf(
      { id: 0, agent: 'a', status: 'running' } as WorkflowAgentCall,
      { effectiveModel: 'p/m', overrideIntent: 'p/m', thinkingLevel: 'xhigh' },
      { off: 'off', max: 'xhigh' },
      ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    )
    expect(state.value).toBe('xhigh')
    expect(state.key).toBe('max')
  })

  it('回执缺档位 → 覆盖意图档位兜底（modelOverride.thinkingLevel）', () => {
    const state = runThinkingStateOf(
      { id: 0, agent: 'a', status: 'done', modelOverride: { model: 'p/m', thinkingLevel: 'high' } } as WorkflowAgentCall,
      { overrideIntent: 'p/m' },
      undefined,
      undefined,
    )
    expect(state.value).toBe('high')
    expect(state.key).toBe('high')
  })

  it('无任何事实 → value/key 双 undefined（UI 显示 placeholder，不虚构档位）', () => {
    const state = runThinkingStateOf(
      { id: 0, agent: 'a', status: 'running' } as WorkflowAgentCall,
      undefined,
      undefined,
      undefined,
    )
    expect(state.value).toBeUndefined()
    expect(state.key).toBeUndefined()
  })

  it('选项集归一：supportedLevels 缺失 → 默认五档 off..high', () => {
    const state = runThinkingStateOf(undefined, undefined, undefined, undefined)
    expect(state.options.map((o) => o.level)).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
  })

  it('选项集归一：非法值过滤 + 恒含 off + 按 pi 全序', () => {
    const state = runThinkingStateOf(undefined, undefined, undefined, ['max', 'bogus', 'high', 'off'])
    expect(state.options.map((o) => o.level)).toEqual(['off', 'high', 'max'])
  })

  it('选项集归一：7 档全序（off..max，勿改序）', () => {
    const state = runThinkingStateOf(undefined, undefined, undefined, [
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(state.options.map((o) => o.level)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
  })
})

describe('thinkingLevelMapOf', () => {
  const providers = [
    {
      id: 'provider-a',
      models: [{ id: 'model-a', thinkingLevelMap: { off: 'off', max: 'xhigh' } }, { id: 'model-b' }],
    },
    { id: 'provider-b', models: [] },
  ] as unknown as ProviderInfo[]

  it('provider/model 直查命中 thinkingLevelMap', () => {
    expect(thinkingLevelMapOf('provider-a/model-a', providers)).toEqual({ off: 'off', max: 'xhigh' })
  })

  it('模型无 map / provider 不在表 / 裸 id（无 /）→ undefined', () => {
    expect(thinkingLevelMapOf('provider-a/model-b', providers)).toBeUndefined()
    expect(thinkingLevelMapOf('provider-z/model-a', providers)).toBeUndefined()
    expect(thinkingLevelMapOf('bare-model-id', providers)).toBeUndefined()
    expect(thinkingLevelMapOf(undefined, providers)).toBeUndefined()
  })
})

// ── on/off 体系显示（getDisplayLabel 单点） ──────────────────────────────────

describe('getDisplayLabel on/off 体系', () => {
  it('on/off 体系（map 仅 off+high）high 显示「开」', () => {
    expect(getDisplayLabel('high', { off: 'off', high: 'xhigh' }, t)).toBe('开')
  })

  it('非 on/off 体系 high 显示「高」', () => {
    expect(getDisplayLabel('high', { off: 'off', low: 'low', high: 'xhigh' }, t)).toBe('高')
    expect(getDisplayLabel('high', undefined, t)).toBe('高')
  })
})

// ── 切模型档位同步裁决（thinkingLevelForModelSwitch，G8/F11 / 验收 B10 真源）───

describe('thinkingLevelForModelSwitch', () => {
  const FIVE = ['off', 'minimal', 'low', 'medium', 'high']
  const SEVEN = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

  it('同体系保留当前档', () => {
    expect(thinkingLevelForModelSwitch(FIVE, 'medium', FIVE)).toBe('medium')
  })

  it('同体系（归一后等集的异序输入）保留', () => {
    expect(thinkingLevelForModelSwitch(['high', 'off', 'low', 'medium', 'minimal'], 'low', FIVE)).toBe('low')
  })

  it('同体系但当前档不在目标可用集 → 回落最高可用档', () => {
    // 当前档 'max' 不在归一五档（与目标等集）——显示态漂移自愈路径
    expect(thinkingLevelForModelSwitch(FIVE, 'max', FIVE)).toBe('high')
  })

  it('跨体系重置最高可用档（7→5 取 high、5→7 取 max）', () => {
    expect(thinkingLevelForModelSwitch(SEVEN, 'max', FIVE)).toBe('high')
    expect(thinkingLevelForModelSwitch(FIVE, 'high', SEVEN)).toBe('max')
  })

  it('当前档无事实（undefined）→ 目标最高可用档', () => {
    expect(thinkingLevelForModelSwitch(FIVE, undefined, FIVE)).toBe('high')
  })

  it('目标 supportedLevels 缺失 → 归一默认五档参与判定', () => {
    // 同体系（默认五档等集）保留可用档
    expect(thinkingLevelForModelSwitch(FIVE, 'medium', undefined)).toBe('medium')
    // 7 档 → 缺省（默认五档）跨体系重置
    expect(thinkingLevelForModelSwitch(SEVEN, 'max', undefined)).toBe('high')
  })
})

// ── composable 编排（selectModel / selectThinking 载荷与单飞锁）──────────────

/** providers fixture：model-a/b 7 档体系（max→xhigh 映射）、model-c 5 档、model-d 无能力表。 */
const SEVEN_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const FIVE_LEVELS = ['off', 'minimal', 'low', 'medium', 'high']
const SEVEN_MAP = {
  off: 'off',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
}
const FIVE_MAP = { off: 'off', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' }

const providersFixture = [
  {
    id: 'provider-a',
    name: 'Provider A',
    enabled: true,
    models: [
      { id: 'model-a', supportedLevels: SEVEN_LEVELS, thinkingLevelMap: SEVEN_MAP },
      { id: 'model-b', supportedLevels: SEVEN_LEVELS, thinkingLevelMap: SEVEN_MAP },
      { id: 'model-c', supportedLevels: FIVE_LEVELS, thinkingLevelMap: FIVE_MAP },
      { id: 'model-d', thinkingLevelMap: undefined },
    ],
  },
] as unknown as ProviderInfo[]

const modelsFixture = [
  { id: 'model-a', name: 'Model A', providerId: 'provider-a' },
  { id: 'model-b', name: 'Model B', providerId: 'provider-a' },
  { id: 'model-c', name: 'Model C', providerId: 'provider-a' },
  { id: 'model-d', name: 'Model D', providerId: 'provider-a' },
] as ModelInfo[]

/** 手动挂起门（selectModel/selectThinking 的 await 控制点）。 */
function deferred(): { promise: Promise<unknown>; resolve: (v: unknown) => void } {
  let resolve!: (v: unknown) => void
  const promise = new Promise<unknown>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** composable 级用例装配：pinia + 独立 settingsStore + providers/models 注入 + 锁清场。 */
function setupHarness(): void {
  setActivePinia(createPinia())
  provideSettingsStore(createSettingsStore())
  const settings = getSettingsStore()
  settings.providers.value = providersFixture
  settings.models.value = modelsFixture
  resetWorkspace('')
  subagentModelTesting.resetSubagentModelDisplayForTests()
  setModelMock.mockReset()
  setModelMock.mockResolvedValue({ members: [], failures: [] })
}

describe('selectModel 载荷（G8/F11 档位同步随载荷下发）', () => {
  beforeEach(setupHarness)

  function runWithOverride(model: string, thinkingLevel: string): WorkflowRunRecord {
    return runOf([{ id: 0, agent: 'a', status: 'running', model, modelOverride: { model, thinkingLevel } }])
  }

  it('同体系切模型保留当前档并随载荷映射（max → xhigh）', async () => {
    const ctrl = useRunModelThinking({ runId: () => 'wf-1', sessionId: () => 'sess-1' })
    // 权威成员盖章档 max（当前 7 档体系）——同 model-b（同 7 档体系）应保留 max 档
    sessionWorkflows.length = 0
    sessionWorkflows.push(runWithOverride('provider-a/model-a', 'max'))
    await useWorkflowStore().loadWorkflows('sess-1')

    await ctrl.selectModel({ id: 'model-b', providerId: 'provider-a' as ProviderId })

    expect(setModelMock).toHaveBeenCalledTimes(1)
    expect(setModelMock.mock.calls[0]?.[0]).toEqual({
      runId: 'wf-1',
      provider: 'provider-a',
      modelId: 'model-b',
      thinkingLevel: 'xhigh',
    })
  })

  it('跨体系切模型重置目标最高可用档（7 档 max → 5 档 high）', async () => {
    const ctrl = useRunModelThinking({ runId: () => 'wf-1', sessionId: () => 'sess-1' })
    sessionWorkflows.length = 0
    sessionWorkflows.push(runWithOverride('provider-a/model-a', 'max'))
    await useWorkflowStore().loadWorkflows('sess-1')

    await ctrl.selectModel({ id: 'model-c', providerId: 'provider-a' as ProviderId })

    expect(setModelMock.mock.calls[0]?.[0]).toMatchObject({
      runId: 'wf-1',
      provider: 'provider-a',
      modelId: 'model-c',
      thinkingLevel: 'high',
    })
  })

  it('能力表缺失的目标模型按默认五档裁决（跨体系 → high）', async () => {
    const ctrl = useRunModelThinking({ runId: () => 'wf-1', sessionId: () => 'sess-1' })
    sessionWorkflows.length = 0
    sessionWorkflows.push(runWithOverride('provider-a/model-a', 'max'))
    await useWorkflowStore().loadWorkflows('sess-1')

    await ctrl.selectModel({ id: 'model-d', providerId: 'provider-a' as ProviderId })

    expect(setModelMock.mock.calls[0]?.[0]).toMatchObject({
      modelId: 'model-d',
      thinkingLevel: 'high',
    })
  })
})

describe('单飞锁 runId 捕获（P-B3：await 期间切 run 不串锁）', () => {
  beforeEach(setupHarness)

  it('selectModel：run-1 挂起时切 run-2 再发切换，run-1 回执只解 run-1 锁', async () => {
    const currentRunId = ref('wf-1')
    const ctrl = useRunModelThinking({ runId: () => currentRunId.value, sessionId: () => 'sess-1' })
    const gate = deferred()
    setModelMock.mockImplementationOnce(() => gate.promise)

    const switching = ctrl.selectModel({ id: 'model-b', providerId: 'provider-a' as ProviderId })
    await nextTick()

    // 挂起中用户切到 run-2 tab（组件实例复用，getter 跟随新 props）并在 run-2 发起切换
    currentRunId.value = 'wf-2'
    beginModelSwitch('wf-2')
    expect(getWorkspaceState().modelSwitchingByRun['wf-1']).toBe(true)

    gate.resolve({ members: [], failures: [] })
    await switching

    // run-1 的 finally 只解 run-1；run-2 的在途锁不被误解（旧实现重读 getter 会解错锁，
    // 同时 run-1 永久锁死）
    expect(getWorkspaceState().modelSwitchingByRun['wf-1']).toBe(false)
    expect(getWorkspaceState().modelSwitchingByRun['wf-2']).toBe(true)
    // RPC 目标 runId 也是入口捕获值，不随 props 漂移
    expect(setModelMock.mock.calls[0]?.[0]).toMatchObject({ runId: 'wf-1' })
  })

  it('selectThinking：同场景锁与载荷钉在原 run', async () => {
    sessionWorkflows.length = 0
    sessionWorkflows.push(runOf([{ id: 0, agent: 'a', status: 'running', model: 'provider-a/model-a' }]))
    await useWorkflowStore().loadWorkflows('sess-1')

    const currentRunId = ref('wf-1')
    const ctrl = useRunModelThinking({ runId: () => currentRunId.value, sessionId: () => 'sess-1' })
    const gate = deferred()
    setModelMock.mockImplementationOnce(() => gate.promise)
    const opt = availableThinkingLevelOptions(SEVEN_LEVELS).find((o) => o.level === 'medium')
    if (opt === undefined) throw new Error('fixture 缺 medium 档')

    const switching = ctrl.selectThinking(opt)
    await nextTick()

    currentRunId.value = 'wf-2'
    beginThinkingSwitch('wf-2')
    expect(getWorkspaceState().thinkingSwitchingByRun['wf-1']).toBe(true)

    gate.resolve({ members: [], failures: [] })
    await switching

    expect(getWorkspaceState().thinkingSwitchingByRun['wf-1']).toBe(false)
    expect(getWorkspaceState().thinkingSwitchingByRun['wf-2']).toBe(true)
    expect(setModelMock.mock.calls[0]?.[0]).toMatchObject({
      runId: 'wf-1',
      provider: 'provider-a',
      modelId: 'model-a',
      thinkingLevel: 'medium',
    })
  })
})
