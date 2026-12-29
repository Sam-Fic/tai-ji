import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MockSchedulerBackend } from './mock-backend.js'
import {
  abortPendingScheduleForms,
  buildDraft,
  collectModelIds,
  openScheduleFormAsync,
  type ScheduleDraftSeed,
} from '../interaction.js'
import { SchedulerRuntime } from '../runtime.js'
import { SchedulerService } from '../service.js'
import { handleSchedule, handleScheduleControl } from '../tool.js'

// handleSchedule 直建流签名（触发反转 D1）：(service, params, signal)——不再有交互分支，
// 会话模式不参与。交互/表单路径覆盖见 commands-form.test.ts 与 本文件末段（interaction 段）。
describe('schedule tool', () => {
  let service: SchedulerService

  beforeEach(() => {
    vi.clearAllMocks()
    const backend = new MockSchedulerBackend()
    service = new SchedulerService(new SchedulerRuntime(backend), () => backend.now())
  })

  it('creates task with duration', async () => {
    const result = await handleSchedule(service, { prompt: 'check build', schedule: '5m' }, undefined)
    expect(result.content[0]!.text).toContain('Task "check build"')
    const details = result.details as { task: { schedule: { mode: string; intervalMs: number } } }
    expect(details.task.schedule).toEqual({ mode: 'interval', intervalMs: 300000 })
  })

  // W4：业务失败 throw（pi 只对 execute throw 置 isError:true，返回值里的 isError
  // 被 agent-loop 丢弃——错误轮曾被标成功）。预校验文案见 §3.5（可自修复重试）。
  it('invalid schedule throws with message (W4: pi 采信 throw)', async () => {
    await expect(
      handleSchedule(service, { prompt: 'test', schedule: 'invalid' }, undefined),
    ).rejects.toThrow('unrecognized schedule')
  })
})

describe('schedule_control tool', () => {
  let service: SchedulerService

  beforeEach(() => {
    vi.clearAllMocks()
    const backend = new MockSchedulerBackend()
    service = new SchedulerService(new SchedulerRuntime(backend), () => backend.now())
  })

  it('lists tasks', async () => {
    await service.create('test', '5m')
    const result = await handleScheduleControl(service, { action: 'list' })
    expect(result.content[0]!.text).toContain('test')
  })

  it('returns empty message when no tasks', async () => {
    const result = await handleScheduleControl(service, { action: 'list' })
    expect(result.content[0]!.text).toBe('No scheduled tasks.')
  })

  it('toggles task', async () => {
    const created = await service.create('test', '5m')
    const result = await handleScheduleControl(service, { action: 'toggle', id: created.data!.task.id, enabled: false })
    expect(result.content[0]!.text).toContain('disabled')
  })

  it('missing id on toggle throws (W4)', async () => {
    await expect(handleScheduleControl(service, { action: 'toggle', enabled: true })).rejects.toThrow(
      'id is required',
    )
  })

  // TC5 tool 侧：toggle 不存在 id → throw（service message 原文即 not found 文案）
  it('TC5: toggle unknown id throws with not-found message (W4)', async () => {
    await expect(handleScheduleControl(service, { action: 'toggle', id: 'deadbeef', enabled: false })).rejects.toThrow(
      'Task deadbeef not found.',
    )
  })

  it('deletes task', async () => {
    const created = await service.create('test', '5m')
    const result = await handleScheduleControl(service, { action: 'delete', id: created.data!.task.id })
    expect(result.content[0]!.text).toContain('deleted')
  })

  it('runs task now', async () => {
    const created = await service.create('test', '5m')
    const result = await handleScheduleControl(service, { action: 'run', id: created.data!.task.id })
    expect(result.content[0]!.text).toContain('executed')
  })
})

// ═══════════════════════════════════════════════════════
// 并入自 interaction.test.ts（test-growth cpuSeconds 棘轮，2026-12-14）
// interaction.ts：表单预填草稿构造（models 注入 P-SCOPED）+ 模块级 AbortController
// 注册表（session_shutdown 接线）中止挂起表单。交互四态 / 协议错配 / 答案解析的
// 命令路径覆盖见 commands-form.test.ts。
// ═══════════════════════════════════════════════════════

/** model stub：仅消费点字段（modelRef 读 provider/id） */
function stubModel(provider: string, id: string): { provider: string; id: string } {
  return { provider, id }
}

interface CtxOverrides {
  mode?: string
  custom?: (factory: unknown) => Promise<unknown>
  scopedModels?: { model: { provider: string; id: string } }[]
  model?: { provider: string; id: string } | undefined
  getAvailable?: () => { provider: string; id: string }[]
}

function createMockCtx(overrides: CtxOverrides = {}): ExtensionCommandContext {
  const ctx: Record<string, unknown> = {
    mode: 'rpc',
    hasUI: true,
    ui: { custom: overrides.custom, notify: vi.fn() },
    scopedModels: overrides.scopedModels ?? [],
    model: overrides.model,
    modelRegistry: { getAvailable: overrides.getAvailable ?? (() => []) },
    ...overrides,
  }
  return ctx as unknown as ExtensionCommandContext
}

function makeService(): SchedulerService {
  const backend = new MockSchedulerBackend()
  return new SchedulerService(new SchedulerRuntime(backend), () => backend.now())
}

const SEED: ScheduleDraftSeed = { schedule: '5m', prompt: 'agent draft' }

describe('buildDraft / collectModelIds（Draft.models 注入 P-SCOPED）', () => {
  it('models 回退：scopedModels 恒空（S12 taiji 形态）→ getAvailable() 映射 provider/id 列表 + currentModel', () => {
    const getAvailable = vi.fn(() => [stubModel('prov-a', 'm1'), stubModel('prov-b', 'm2')])
    const ctx = createMockCtx({ getAvailable, model: stubModel('prov-a', 'm1') })

    const draft = buildDraft(SEED, ctx)

    expect(getAvailable).toHaveBeenCalled()
    expect(draft.models).toEqual(['prov-a/m1', 'prov-b/m2'])
    expect(draft.currentModel).toBe('prov-a/m1')
  })

  it('models 优先：scopedModels 非空 → scoped 映射，getAvailable 不被调用', () => {
    const getAvailable = vi.fn(() => [stubModel('prov-a', 'm1')])
    const ctx = createMockCtx({
      getAvailable,
      scopedModels: [{ model: stubModel('prov-s', 'scoped-m') }],
      model: stubModel('prov-s', 'scoped-m'),
    })

    const draft = buildDraft(SEED, ctx)

    expect(getAvailable).not.toHaveBeenCalled()
    expect(draft.models).toEqual(['prov-s/scoped-m'])
    expect(draft.currentModel).toBe('prov-s/scoped-m')
  })

  it('buildDraft：seed 的 kind 缺省 once（默认单次裁决）、可选字段按存在性透传（缺省不写键）', () => {
    const ctx = createMockCtx()

    expect(buildDraft(SEED, ctx)).toEqual({
      kind: 'once',
      schedule: '5m',
      prompt: 'agent draft',
      models: [],
    })

    const full = buildDraft(
      { ...SEED, kind: 'recurring', name: 'n', expires: 'never', model: 'prov-a/m1' },
      ctx,
    )
    expect(full).toMatchObject({ kind: 'recurring', name: 'n', expires: 'never', model: 'prov-a/m1' })
  })

  it('collectModelIds：无 scoped 且无可用模型 → 空列表（表单跟随会话当前模型）', () => {
    expect(collectModelIds(createMockCtx())).toEqual([])
  })
})

describe('模块级 AbortController 注册表（session_shutdown 接线）', () => {
  it('abortPendingScheduleForms()：中止挂起中表单的 AbortController（tui 分支 await 收尾）', async () => {
    const stubTui = { requestRender() {} }
    const stubTheme = {
      fg: (_token: string, text: string) => text,
      bg: (_token: string, text: string) => text,
      bold: (text: string) => text,
      inverse: (text: string) => text,
    }
    // custom 工厂接收 done；abort 后组件 cancel() → done(null) → custom 的 promise 解出，run() 收尾
    const custom = vi.fn((factory: (
      tui: unknown, theme: unknown, kb: unknown, done: (r: unknown) => void,
    ) => unknown) => new Promise<unknown>((resolve) => {
      factory(stubTui, stubTheme, {}, r => resolve(r ?? null))
    }))
    const ctx = createMockCtx({ mode: 'tui', custom })
    const abortSpy = vi.spyOn(AbortController.prototype, 'abort')

    try {
      // tui 分支：openScheduleFormAsync 会 await run()，abort 后由 comp.cancel() 解出
      const pending = openScheduleFormAsync(ctx, makeService(), SEED, { unavailable: false })
      await Promise.resolve() // 让 run() 跑到 factory（abort listener 注册）
      abortPendingScheduleForms()
      const resolved = await pending

      // abort 被恰好无参调一次；表单 promise 被 cancel 收尾（openScheduleFormAsync 解出 undefined）
      expect(resolved).toBeUndefined()
      expect(abortSpy).toHaveBeenCalledTimes(1)
      expect(abortSpy).toHaveBeenCalledWith()
    } finally {
      abortSpy.mockRestore()
    }
  })

  it('abortPendingScheduleForms()：无挂起表单时 no-op（不抛）', () => {
    expect(() => abortPendingScheduleForms()).not.toThrow()
  })
})
