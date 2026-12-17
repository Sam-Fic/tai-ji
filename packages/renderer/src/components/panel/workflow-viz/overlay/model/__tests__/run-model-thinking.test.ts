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
import { describe, expect, it } from 'vitest'
import { useI18n } from 'vue-i18n'
import type { ModelInfo, ProviderInfo, WorkflowAgentCall, WorkflowRunRecord } from '@taiji/shared'
import type { SubagentModelDisplayState } from '@/composables/features/subagent/useSubagentModel'
import {
  authoritativeCallOf,
  memberRunIdOf,
  runModelDisplayOf,
  runThinkingStateOf,
  thinkingLevelMapOf,
} from '../run-model-thinking'
import { getDisplayLabel } from '@/components/panel/thinking-levels'

// ── 测试素材 ─────────────────────────────────────────────────────────────────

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
