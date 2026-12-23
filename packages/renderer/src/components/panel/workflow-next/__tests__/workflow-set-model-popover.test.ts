/**
 * WorkflowSetModelPopover / 薄命令接管 / Host 挂载 单测。
 *
 * 分层：mock 型组件 + store 集成（'@/api' 与 useToast 门面 mock；真实 pinia store、真实
 * host-thin-commands 与 Host Teleport）。所有异步经 flushPromises 收敛，零真实 timer 等待。
 *
 * 运行：cd packages/renderer && npx vitest run src/components/panel/workflow-next/__tests__/workflow-set-model-popover.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { nextTick, ref } from 'vue'
import { bindDrawerSessionId } from '@taiji/core/domain/drawer'
import { __clearSessionCleanupRegistryForTest } from '@taiji/core/foundation/use-session-scoped-state'
import type { ProviderId, ProviderInfo } from '@taiji/shared'
import type { WorkflowRunView } from '@taiji/shared/workflow-next'
import WorkflowSetModelPopoverHost from '../WorkflowSetModelPopoverHost.vue'
import WorkflowNextActionBar from '../WorkflowNextActionBar.vue'
import { OPS_RUNNING, makeRunView } from './workflow-next-fixtures'
import { useWorkflowNextStore } from '@/stores/workflow-next'
import { filterModelCandidates } from '@/lib/model-candidates'
import { useWorkflowSetModelStore } from '@/stores/workflow-set-model'
import { executeHostThinCommand } from '@/composables/shell/host-thin-commands'
import { resetModalSurfaceRegistry } from '@/composables/features/app/modal-surface-registry'

const api = vi.hoisted(() => ({
  session: {
    workflowNextList: vi.fn(),
    workflowAction: vi.fn(),
    subagentAction: vi.fn(),
  },
  config: {
    listProviders: vi.fn(),
  },
}))

const toast = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}))

vi.mock('@/api', () => ({ session: api.session, config: api.config }))
vi.mock('@/composables/useToast', () => ({
  useToast: () => toast,
}))

const SID = 'sess-pop-1'
const RUN_ID = 'wf-00000000-0000-4000-8000-00000000ab01'
const POPOVER_SELECTOR = '[data-testid="wf-set-model-popover"]'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let pinia: Pinia
let wrappers: VueWrapper[] = []

const PROVIDERS_FIXTURE = {
  providers: [
    {
      id: 'p-alpha',
      name: 'Alpha',
      apiKeySet: true,
      status: 'connected',
      enabled: true,
      models: [
        {
          id: 'm-all',
          supportedLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        },
        { id: 'm-mid', supportedLevels: ['off', 'low', 'medium', 'high'] },
        { id: 'm-none', supportedLevels: [] },
      ],
    },
    {
      id: 'p-beta',
      name: 'Beta',
      apiKeySet: true,
      status: 'connected',
      enabled: true,
      models: [{ id: 'm-two', supportedLevels: ['off', 'high'] }],
    },
  ],
  scopedModels: undefined as string[] | undefined,
}

function allByTestId(testid: string): HTMLElement[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>('[data-testid]')).filter(
    (el) => el.getAttribute('data-testid') === testid,
  )
}

function maybeEl(testid: string): HTMLElement | null {
  return allByTestId(testid)[0] ?? null
}

function el(testid: string): HTMLElement {
  const found = maybeEl(testid)
  if (!found) throw new Error(`Missing element with data-testid=${testid}`)
  return found
}

function isDisabled(testid: string): boolean {
  const node = el(testid)
  if (!(node instanceof HTMLButtonElement)) throw new Error(`${testid} is not a button`)
  return node.disabled
}

async function clickEl(testid: string): Promise<void> {
  el(testid).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  await flushPromises()
}

async function seedRuns(runs: WorkflowRunView[]): Promise<void> {
  api.session.workflowNextList.mockResolvedValue({ runs })
  await useWorkflowNextStore().refresh(SID)
}

async function mountHostAndOpen(sessionId = SID, runId = RUN_ID): Promise<VueWrapper> {
  const wrapper = mount(WorkflowSetModelPopoverHost, {
    global: { plugins: [pinia] },
  })
  wrappers.push(wrapper)
  await executeHostThinCommand('taiji.workflowSetModel', { sessionId, runId })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  wrappers = []
  vi.clearAllMocks()
  bindDrawerSessionId(ref<string | null>(SID))
  api.session.workflowNextList.mockResolvedValue({ runs: [] })
  api.session.workflowAction.mockResolvedValue(undefined)
  api.session.subagentAction.mockResolvedValue(undefined)
  api.config.listProviders.mockResolvedValue(PROVIDERS_FIXTURE)
})

afterEach(async () => {
  for (const wrapper of wrappers) wrapper.unmount()
  wrappers = []
  document.body.innerHTML = ''
  resetModalSurfaceRegistry()
  bindDrawerSessionId(ref<string | null>(null))
  __clearSessionCleanupRegistryForTest()
})

describe('薄命令接管与浮卡挂载/定位', () => {
  it('taiji.workflowSetModel 不发 RPC、不弹成功 toast，打开 Popover 并锚定 tray 内聚焦按钮', async () => {
    await seedRuns([makeRunView({ runId: RUN_ID, modelOverride: { provider: 'p-alpha', modelId: 'm-all', thinkingLevel: 'high' } })])

    const panel = document.createElement('div')
    panel.setAttribute('data-testid', 'tray-panel')
    const triggerButton = document.createElement('button')
    triggerButton.textContent = '改模型'
    panel.appendChild(triggerButton)
    document.body.appendChild(panel)
    triggerButton.getBoundingClientRect = () => ({
      x: 500, y: 100, top: 100, left: 500, right: 560, bottom: 126, width: 60, height: 26,
      toJSON: () => ({}),
    })
    triggerButton.focus()

    const ok = await executeHostThinCommand('taiji.workflowSetModel', { runId: RUN_ID })
    expect(ok).toBe(true)
    const wrapper = mount(WorkflowSetModelPopoverHost, { global: { plugins: [pinia] } })
    wrappers.push(wrapper)
    await flushPromises()
    await nextTick()

    expect(api.session.workflowAction).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
    expect(el('wf-set-model-popover').textContent).toContain('切换模型与思考等级')
    expect(el('wf-set-model-current').textContent).toContain('p-alpha/m-all (high)')
    expect(el('wf-set-model-popover').style.left).toBe(`${560 - 352}px`)
    expect(el('wf-set-model-popover').style.top).toBe(`${126 + 6}px`)
  })

  it('args.sessionId 显式给定且 drawer 未绑定会话时仍按目标 sessionId 打开；同时只开一个浮卡', async () => {
    bindDrawerSessionId(ref<string | null>(null))
    await mountHostAndOpen('sess-explicit', 'run-a')
    expect(document.body.querySelectorAll(POPOVER_SELECTOR)).toHaveLength(1)
    expect(useWorkflowSetModelStore().sessionId).toBe('sess-explicit')

    useWorkflowSetModelStore().openForRun('sess-explicit', 'run-b', { rect: null, element: null })
    await flushPromises()
    expect(document.body.querySelectorAll(POPOVER_SELECTOR)).toHaveLength(1)
    expect(useWorkflowSetModelStore().runId).toBe('run-b')
  })

  it('workflow 四薄命令 preferArgsSessionId：bound 为 A、args.sessionId 为 B 时 RPC/popover 与 toast 全部归 B', async () => {
    const boundA = 'sess-bound-A'
    const targetB = 'sess-btw-B'
    bindDrawerSessionId(ref<string | null>(boundA))

    await expect(executeHostThinCommand('taiji.workflowAbort', { sessionId: targetB, runId: 'run-abort' })).resolves.toBe(true)
    expect(api.session.workflowAction).toHaveBeenLastCalledWith(targetB, 'stop', 'run-abort')
    expect(toast.info).toHaveBeenLastCalledWith(expect.any(String), { sessionId: targetB })

    await expect(executeHostThinCommand('taiji.workflowResume', { sessionId: targetB, runId: 'run-resume' })).resolves.toBe(true)
    expect(api.session.workflowAction).toHaveBeenLastCalledWith(targetB, 'resume', 'run-resume')
    expect(toast.info).toHaveBeenLastCalledWith(expect.any(String), { sessionId: targetB })

    await expect(executeHostThinCommand('taiji.workflowDiscard', { sessionId: targetB, runId: 'run-discard' })).resolves.toBe(true)
    expect(api.session.workflowAction).toHaveBeenLastCalledWith(targetB, 'discard', 'run-discard', undefined)
    expect(toast.info).toHaveBeenLastCalledWith(expect.any(String), { sessionId: targetB })

    expect(api.session.workflowAction).toHaveBeenCalledTimes(3)
    await expect(executeHostThinCommand('taiji.workflowSetModel', { sessionId: targetB, runId: 'run-setm' })).resolves.toBe(true)
    const popStore = useWorkflowSetModelStore()
    expect(popStore.isOpen).toBe(true)
    expect(popStore.sessionId).toBe(targetB)
    expect(popStore.runId).toBe('run-setm')
    expect(api.session.workflowAction).toHaveBeenCalledTimes(3)

    // 失败 toast 同样归 B，且原错重抛
    api.session.workflowAction.mockRejectedValueOnce(new Error('lock_held'))
    await expect(executeHostThinCommand('taiji.workflowAbort', { sessionId: targetB, runId: 'run-fail' })).rejects.toThrow('lock_held')
    expect(toast.error).toHaveBeenLastCalledWith(expect.stringContaining('lock_held'), { sessionId: targetB })
  })

  it('workflow 薄命令 args 无 sessionId 时回落 bound A；bound 为 null 但 args.sessionId 存在时仍定位 B', async () => {
    const boundA = 'sess-bound-A'
    bindDrawerSessionId(ref<string | null>(boundA))

    await executeHostThinCommand('taiji.workflowAbort', { runId: 'r1' })
    expect(api.session.workflowAction).toHaveBeenLastCalledWith(boundA, 'stop', 'r1')
    expect(toast.info).toHaveBeenLastCalledWith(expect.any(String), { sessionId: boundA })

    await executeHostThinCommand('taiji.workflowResume', { runId: 'r2' })
    expect(api.session.workflowAction).toHaveBeenLastCalledWith(boundA, 'resume', 'r2')

    await executeHostThinCommand('taiji.workflowDiscard', { runId: 'r3' })
    expect(api.session.workflowAction).toHaveBeenLastCalledWith(boundA, 'discard', 'r3', undefined)

    await executeHostThinCommand('taiji.workflowSetModel', { runId: 'r4' })
    expect(useWorkflowSetModelStore().sessionId).toBe(boundA)

    // bound 为 null：显式 args.sessionId 仍直达（abort/resume/discard 与 setModel 一致）
    bindDrawerSessionId(ref<string | null>(null))
    await executeHostThinCommand('taiji.workflowAbort', { sessionId: 'sess-only-args', runId: 'r5' })
    expect(api.session.workflowAction).toHaveBeenLastCalledWith('sess-only-args', 'stop', 'r5')
    expect(toast.info).toHaveBeenLastCalledWith(expect.any(String), { sessionId: 'sess-only-args' })

    await executeHostThinCommand('taiji.workflowSetModel', { sessionId: 'sess-only-args', runId: 'r6' })
    expect(useWorkflowSetModelStore().sessionId).toBe('sess-only-args')

    // 两侧都缺失：不发 RPC，弹 noTargetSession 错误
    vi.clearAllMocks()
    await executeHostThinCommand('taiji.workflowAbort', { runId: 'r7' })
    expect(api.session.workflowAction).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('非 workflow 薄命令（subagentCancel）不受 preferArgsSessionId 影响：仍只认 boundSessionId', async () => {
    const boundA = 'sess-bound-A'
    const targetB = 'sess-btw-B'
    bindDrawerSessionId(ref<string | null>(boundA))

    await executeHostThinCommand('taiji.subagentCancel', { subagentId: 'sub-9', sessionId: targetB })
    expect(api.session.subagentAction).toHaveBeenCalledTimes(1)
    expect(api.session.subagentAction).toHaveBeenCalledWith(boundA, 'cancel', { subagentId: 'sub-9' })
    expect(toast.info).toHaveBeenCalledWith(expect.any(String), { sessionId: boundA })

    bindDrawerSessionId(ref<string | null>(null))
    await executeHostThinCommand('taiji.subagentCancel', { subagentId: 'sub-10', sessionId: targetB })
    expect(api.session.subagentAction).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('非 setModel 薄命令不打开 Popover；ops.setModel.allowed=false 时操作条不渲染 setModel 按钮', async () => {
    const ok = await executeHostThinCommand('taiji.workflowAbort', { runId: RUN_ID })
    expect(ok).toBe(true)
    expect(api.session.workflowAction).toHaveBeenCalledWith(SID, 'stop', RUN_ID)
    expect(useWorkflowSetModelStore().isOpen).toBe(false)

    const runningView = makeRunView({
      status: 'running',
      ops: {
        ...OPS_RUNNING,
        setModel: { allowed: false, code: 'run_already_running', reason: 'owner_alive' },
      },
    })
    expect(runningView.ops.setModel.allowed).toBe(false)
    const bar = mount(WorkflowNextActionBar, {
      props: { sessionId: SID, run: runningView },
      global: { plugins: [pinia] },
    })
    wrappers.push(bar)
    expect(bar.find('[data-testid="wf-next-op-setModel"]').exists()).toBe(false)
    expect(document.body.querySelector(POPOVER_SELECTOR)).toBeNull()
  })
})

describe('草稿选择、确认载荷与确认后回执', () => {
  it('初始确认禁用；选模型/档位只改草稿不发 RPC；确认带显式 thinkingLevel 并成功后关闭+toast 一次', async () => {
    await seedRuns([makeRunView({ runId: RUN_ID, modelOverride: { provider: 'p-alpha', modelId: 'm-all', thinkingLevel: 'high' } })])
    await mountHostAndOpen()

    expect(isDisabled('wf-set-model-confirm')).toBe(true)
    expect(el('wf-set-model-hint').textContent).toContain('尚未改动选择')
    expect(toast.info).not.toHaveBeenCalled()

    await clickEl('wf-set-model-trigger')
    expect(api.config.listProviders).toHaveBeenCalledTimes(1)
    await clickEl('wf-set-model-option-p-alpha/m-mid')
    expect(el('wf-set-model-trigger').textContent).toContain('m-mid')
    expect(el('wf-set-model-provider').textContent).toBe('p-alpha')
    expect(maybeEl('wf-set-model-menu')).toBeNull()

    await clickEl('wf-set-model-level-trigger')
    await clickEl('wf-set-model-level-option-medium')
    expect(el('wf-set-model-level-trigger').textContent).toContain('中 (medium)')
    expect(maybeEl('wf-set-model-level-menu')).toBeNull()
    expect(isDisabled('wf-set-model-confirm')).toBe(false)
    expect(el('wf-set-model-hint').textContent).toContain('确认后立即生效')
    expect(api.session.workflowAction).not.toHaveBeenCalled()

    await clickEl('wf-set-model-confirm')
    expect(api.session.workflowAction).toHaveBeenCalledTimes(1)
    expect(api.session.workflowAction).toHaveBeenCalledWith(SID, 'setModel', RUN_ID, {
      provider: 'p-alpha',
      modelId: 'm-mid',
      thinkingLevel: 'medium',
    })
    expect(maybeEl('wf-set-model-popover')).toBeNull()
    expect(toast.info).toHaveBeenCalledTimes(1)
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining(RUN_ID), { sessionId: SID })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('选择默认档时确认载荷不带 thinkingLevel 字段', async () => {
    await seedRuns([makeRunView({ runId: RUN_ID, modelOverride: { provider: 'p-alpha', modelId: 'm-all', thinkingLevel: 'high' } })])
    await mountHostAndOpen()

    await clickEl('wf-set-model-level-trigger')
    await clickEl('wf-set-model-level-default')
    expect(el('wf-set-model-level-trigger').textContent).toContain('默认')
    expect(isDisabled('wf-set-model-confirm')).toBe(false)
    await clickEl('wf-set-model-confirm')

    expect(api.session.workflowAction).toHaveBeenCalledTimes(1)
    expect(api.session.workflowAction.mock.calls[0]).toStrictEqual([
      SID,
      'setModel',
      RUN_ID,
      { provider: 'p-alpha', modelId: 'm-all' },
    ])
    expect(maybeEl('wf-set-model-popover')).toBeNull()
    expect(toast.info).toHaveBeenCalledTimes(1)
  })

  it('RPC 失败：不弹成功 toast、浮卡保留、草稿保留并显示 inline 错误；改选后可重试成功', async () => {
    await seedRuns([makeRunView({ runId: RUN_ID, modelOverride: { provider: 'p-alpha', modelId: 'm-all', thinkingLevel: 'high' } })])
    await mountHostAndOpen()

    api.session.workflowAction.mockRejectedValueOnce(new Error('lock_held: owner alive'))
    await clickEl('wf-set-model-level-trigger')
    await clickEl('wf-set-model-level-option-low')
    await clickEl('wf-set-model-confirm')

    expect(maybeEl('wf-set-model-popover')).not.toBeNull()
    expect(el('wf-set-model-error').textContent).toContain('操作失败：')
    expect(el('wf-set-model-error').textContent).toContain('lock_held: owner alive')
    expect(el('wf-set-model-level-trigger').textContent).toContain('低 (low)')
    expect(toast.info).not.toHaveBeenCalled()
    expect(isDisabled('wf-set-model-trigger')).toBe(false)
    expect(isDisabled('wf-set-model-level-trigger')).toBe(false)
    expect(isDisabled('wf-set-model-confirm')).toBe(false)

    await clickEl('wf-set-model-level-trigger')
    await clickEl('wf-set-model-level-option-medium')
    await clickEl('wf-set-model-confirm')
    expect(api.session.workflowAction).toHaveBeenCalledTimes(2)
    expect(maybeEl('wf-set-model-popover')).toBeNull()
    expect(toast.info).toHaveBeenCalledTimes(1)
  })
})

describe('冷启动 refresh 与草稿回填', () => {
  it('store 分区未预填时 onMounted 触发 refresh，拉到 run 后回填当前模型与档位；用户改选后确认可用且不被后续 refresh 覆盖', async () => {
    const coldView = makeRunView({
      runId: RUN_ID,
      modelOverride: { provider: 'p-alpha', modelId: 'm-all', thinkingLevel: 'high' },
    })
    expect(useWorkflowNextStore().isLoadedOf(SID).value).toBe(false)
    api.session.workflowNextList.mockResolvedValue({ runs: [coldView] })

    await mountHostAndOpen()

    expect(api.session.workflowNextList).toHaveBeenCalledWith(SID)
    expect(useWorkflowNextStore().isLoadedOf(SID).value).toBe(true)
    expect(el('wf-set-model-provider').textContent).toBe('p-alpha')
    expect(el('wf-set-model-trigger').textContent).toContain('m-all')
    expect(el('wf-set-model-level-trigger').textContent).toContain('高 (high)')
    expect(isDisabled('wf-set-model-confirm')).toBe(true)

    await clickEl('wf-set-model-trigger')
    await clickEl('wf-set-model-option-p-beta/m-two')
    expect(el('wf-set-model-trigger').textContent).toContain('m-two')
    expect(el('wf-set-model-provider').textContent).toBe('p-beta')
    expect(isDisabled('wf-set-model-confirm')).toBe(false)

    await useWorkflowNextStore().refresh(SID)
    await flushPromises()
    expect(el('wf-set-model-trigger').textContent).toContain('m-two')
    expect(el('wf-set-model-provider').textContent).toBe('p-beta')
    expect(isDisabled('wf-set-model-confirm')).toBe(false)
  })

  it('冷启动回落 spec.initialModel（含 thinkingLevel）回填草稿', async () => {
    const coldView = makeRunView({
      runId: RUN_ID,
      modelOverride: undefined,
      spec: {
        args: {},
        workspace: '/tmp/workspace',
        initialModel: { provider: 'p-alpha', modelId: 'm-mid', thinkingLevel: 'medium' },
      },
    })
    api.session.workflowNextList.mockResolvedValue({ runs: [coldView] })

    await mountHostAndOpen()

    expect(el('wf-set-model-provider').textContent).toBe('p-alpha')
    expect(el('wf-set-model-trigger').textContent).toContain('m-mid')
    expect(el('wf-set-model-level-trigger').textContent).toContain('中 (medium)')
    expect(isDisabled('wf-set-model-confirm')).toBe(true)
  })
})

describe('思考等级支持集与档位约束', () => {
  it('不支持档位置灰；切模型不支持当前档自动回默认并提示，手动选档清提示；空支持集仅默认可选', async () => {
    await seedRuns([makeRunView({ runId: RUN_ID, modelOverride: { provider: 'p-alpha', modelId: 'm-all', thinkingLevel: 'xhigh' } })])
    await mountHostAndOpen()

    await clickEl('wf-set-model-trigger')
    await clickEl('wf-set-model-option-p-alpha/m-mid')
    expect(el('wf-set-model-warn').textContent).toContain('新模型不支持「极高」思考等级，已自动切回默认')
    expect(el('wf-set-model-level-trigger').textContent).toContain('默认')

    await clickEl('wf-set-model-level-trigger')
    expect(isDisabled('wf-set-model-level-option-minimal')).toBe(true)
    expect(isDisabled('wf-set-model-level-option-xhigh')).toBe(true)
    expect(isDisabled('wf-set-model-level-option-max')).toBe(true)
    expect(el('wf-set-model-level-option-minimal').textContent).toContain('该模型不支持')
    expect(isDisabled('wf-set-model-level-option-high')).toBe(false)
    expect(isDisabled('wf-set-model-level-default')).toBe(false)

    await clickEl('wf-set-model-level-option-medium')
    expect(maybeEl('wf-set-model-warn')).toBeNull()
    expect(el('wf-set-model-level-trigger').textContent).toContain('中 (medium)')

    await clickEl('wf-set-model-trigger')
    await clickEl('wf-set-model-option-p-alpha/m-none')
    await clickEl('wf-set-model-level-trigger')
    for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      expect(isDisabled(`wf-set-model-level-option-${level}`)).toBe(true)
    }
    expect(isDisabled('wf-set-model-level-default')).toBe(false)
  })

  it('listProviders 拉取失败 inline 显示错误并可显式重试', async () => {
    await seedRuns([makeRunView({ runId: RUN_ID, modelOverride: { provider: 'p-alpha', modelId: 'm-all' } })])
    api.config.listProviders.mockRejectedValueOnce(new Error('config offline'))
    await mountHostAndOpen()

    await clickEl('wf-set-model-trigger')
    expect(el('wf-set-model-providers-error').textContent).toContain('config offline')
    expect(el('wf-set-model-menu').textContent).not.toContain('m-all')

    await clickEl('wf-set-model-providers-retry')
    expect(api.config.listProviders).toHaveBeenCalledTimes(2)
    expect(maybeEl('wf-set-model-providers-error')).toBeNull()
    expect(maybeEl('wf-set-model-option-p-alpha/m-all')).not.toBeNull()
  })
})

describe('pending 门禁与关闭规则', () => {
  it('pending 中触发器/取消/确认全禁用且 Esc 与外点不关浮卡；未 pending 时 Esc 与外点可关', async () => {
    await seedRuns([makeRunView({ runId: RUN_ID, modelOverride: { provider: 'p-alpha', modelId: 'm-all', thinkingLevel: 'high' } })])
    const actionBox: { resolve?: () => void } = {}
    api.session.workflowAction.mockImplementationOnce(() => new Promise<void>((resolve) => {
      actionBox.resolve = resolve
    }))
    await mountHostAndOpen()

    await clickEl('wf-set-model-level-trigger')
    await clickEl('wf-set-model-level-option-medium')
    await clickEl('wf-set-model-confirm')
    // 确认点击后微任务已推进到 runAction 挂起点，pending 为 true
    expect(isDisabled('wf-set-model-trigger')).toBe(true)
    expect(isDisabled('wf-set-model-level-trigger')).toBe(true)
    expect(isDisabled('wf-set-model-cancel')).toBe(true)
    expect(isDisabled('wf-set-model-confirm')).toBe(true)
    expect(el('wf-set-model-confirm').textContent).toContain('正在修改...')

    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushPromises()
    expect(maybeEl('wf-set-model-popover')).not.toBeNull()

    expect(actionBox.resolve).toBeDefined()
    actionBox.resolve?.()
    await flushPromises()
    expect(maybeEl('wf-set-model-popover')).toBeNull()

    // 重新打开后（非 pending）：Esc 关闭
    await executeHostThinCommand('taiji.workflowSetModel', { runId: RUN_ID })
    await flushPromises()
    expect(maybeEl('wf-set-model-popover')).not.toBeNull()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushPromises()
    expect(maybeEl('wf-set-model-popover')).toBeNull()

    // 再次打开：浮卡外部 pointerdown 关闭
    await executeHostThinCommand('taiji.workflowSetModel', { runId: RUN_ID })
    await flushPromises()
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }))
    await flushPromises()
    expect(maybeEl('wf-set-model-popover')).toBeNull()
  })
})

describe('草稿快照同步、档位冷拉取与模型候选过滤（第二轮修复）', () => {
  it('refresh 返回前先开档位菜单点「默认」：草稿不锁空，refresh 返回后正常回填且可改档确认', async () => {
    const listDeferred = deferred<{ runs: WorkflowRunView[] }>()
    const coldView = makeRunView({
      runId: RUN_ID,
      modelOverride: { provider: 'p-alpha', modelId: 'm-all', thinkingLevel: 'high' },
    })
    api.session.workflowNextList.mockImplementationOnce(() => listDeferred.promise)

    await mountHostAndOpen()
    expect(el('wf-set-model-provider').textContent).toBe('')
    expect(isDisabled('wf-set-model-confirm')).toBe(true)

    await clickEl('wf-set-model-level-trigger')
    expect(api.config.listProviders).toHaveBeenCalledTimes(1)
    // 草稿模型未回填时非默认档不假可点，「默认」可点
    expect(isDisabled('wf-set-model-level-option-high')).toBe(true)
    expect(isDisabled('wf-set-model-level-default')).toBe(false)
    await clickEl('wf-set-model-level-default')

    listDeferred.resolve({ runs: [coldView] })
    await flushPromises()
    expect(el('wf-set-model-provider').textContent).toBe('p-alpha')
    expect(el('wf-set-model-trigger').textContent).toContain('m-all')
    expect(el('wf-set-model-level-trigger').textContent).toContain('高 (high)')
    expect(isDisabled('wf-set-model-confirm')).toBe(true)

    // 回填后改选支持档可正常确认（未永久锁空/假脏）
    await clickEl('wf-set-model-level-trigger')
    await clickEl('wf-set-model-level-option-low')
    expect(isDisabled('wf-set-model-confirm')).toBe(false)
    await clickEl('wf-set-model-confirm')
    expect(api.session.workflowAction).toHaveBeenCalledWith(SID, 'setModel', RUN_ID, {
      provider: 'p-alpha',
      modelId: 'm-all',
      thinkingLevel: 'low',
    })
  })

  it('预填缓存 A、refresh 拉回新 B：draft 跟随更新为 B 且不假脏（确认钮不误开）', async () => {
    const viewA = makeRunView({
      runId: RUN_ID,
      modelOverride: { provider: 'p-alpha', modelId: 'm-all', thinkingLevel: 'high' },
    })
    const viewB = makeRunView({
      runId: RUN_ID,
      modelOverride: { provider: 'p-beta', modelId: 'm-two', thinkingLevel: 'off' },
    })
    await seedRuns([viewA])
    api.session.workflowNextList.mockResolvedValue({ runs: [viewB] })

    await mountHostAndOpen()
    expect(el('wf-set-model-provider').textContent).toBe('p-beta')
    expect(el('wf-set-model-trigger').textContent).toContain('m-two')
    expect(el('wf-set-model-level-trigger').textContent).toContain('关 (off)')
    expect(el('wf-set-model-current').textContent).toContain('p-beta/m-two')
    expect(el('wf-set-model-hint').textContent).toContain('尚未改动选择')
    expect(isDisabled('wf-set-model-confirm')).toBe(true)
  })

  it('用户手动改草稿后偏离上次同步快照：外部 currentModel 再变不覆盖用户草稿', async () => {
    const viewA = makeRunView({
      runId: RUN_ID,
      modelOverride: { provider: 'p-alpha', modelId: 'm-all', thinkingLevel: 'high' },
    })
    const viewC = makeRunView({
      runId: RUN_ID,
      modelOverride: { provider: 'p-alpha', modelId: 'm-mid', thinkingLevel: 'low' },
    })
    await seedRuns([viewA])
    await mountHostAndOpen()

    await clickEl('wf-set-model-trigger')
    await clickEl('wf-set-model-option-p-beta/m-two')
    expect(el('wf-set-model-provider').textContent).toBe('p-beta')

    api.session.workflowNextList.mockResolvedValue({ runs: [viewC] })
    await useWorkflowNextStore().refresh(SID)
    await flushPromises()

    expect(el('wf-set-model-provider').textContent).toBe('p-beta')
    expect(el('wf-set-model-trigger').textContent).toContain('m-two')
    expect(isDisabled('wf-set-model-confirm')).toBe(false)
  })

  it('currentModel 缺 modelOverride 与 initialModel 时回落末步执行模型展示并回填', async () => {
    const view = makeRunView({
      runId: RUN_ID,
      modelOverride: undefined,
      spec: { args: {}, workspace: '/tmp/workspace' },
      steps: [
        {
          stepIndex: 0, kind: 'agent', attempt: 1, name: 's0', inputHash: 'h0',
          status: 'done', startedAt: 1, model: { provider: 'p-alpha', modelId: 'm-all' },
        },
        {
          stepIndex: 1, kind: 'agent', attempt: 1, name: 's1', inputHash: 'h1',
          status: 'running', startedAt: 2, model: { provider: 'p-beta', modelId: 'm-two', thinkingLevel: 'high' },
        },
      ],
    })
    api.session.workflowNextList.mockResolvedValue({ runs: [view] })
    await mountHostAndOpen()

    expect(el('wf-set-model-current').textContent).toContain('p-beta/m-two (high)')
    expect(el('wf-set-model-provider').textContent).toBe('p-beta')
    expect(el('wf-set-model-trigger').textContent).toContain('m-two')
  })

  it('不先开模型菜单直接开档位菜单：触发 loadProviders，目录在途与未知模型下非默认档不假可点', async () => {
    const providersDeferred = deferred<typeof PROVIDERS_FIXTURE>()
    api.config.listProviders.mockImplementationOnce(() => providersDeferred.promise)
    await seedRuns([makeRunView({
      runId: RUN_ID,
      modelOverride: { provider: 'p-alpha', modelId: 'm-mid', thinkingLevel: 'medium' },
    })])
    await mountHostAndOpen()

    await clickEl('wf-set-model-level-trigger')
    expect(api.config.listProviders).toHaveBeenCalledTimes(1)
    expect(maybeEl('wf-set-model-level-loading')).not.toBeNull()
    expect(isDisabled('wf-set-model-level-option-high')).toBe(true)
    expect(isDisabled('wf-set-model-level-option-off')).toBe(true)
    expect(isDisabled('wf-set-model-level-default')).toBe(false)

    providersDeferred.resolve(PROVIDERS_FIXTURE)
    await flushPromises()
    expect(maybeEl('wf-set-model-level-loading')).toBeNull()
    expect(isDisabled('wf-set-model-level-option-high')).toBe(false)
    expect(isDisabled('wf-set-model-level-option-xhigh')).toBe(true)

    // 草稿模型不在已加载目录中（option === null）：非默认档不盲返 true，默认仍可选
    useWorkflowSetModelStore().close()
    const ghostView = makeRunView({
      runId: RUN_ID,
      modelOverride: { provider: 'p-ghost', modelId: 'm-ghost', thinkingLevel: 'high' },
    })
    await seedRuns([ghostView])
    await mountHostAndOpen()
    await clickEl('wf-set-model-level-trigger')
    expect(api.config.listProviders).toHaveBeenCalledTimes(2)
    expect(isDisabled('wf-set-model-level-option-high')).toBe(true)
    expect(isDisabled('wf-set-model-level-option-off')).toBe(true)
    expect(isDisabled('wf-set-model-level-default')).toBe(false)
  })

  it('Popover 模型候选按 provider.enabled + model.enabled + scopedModels 过滤', async () => {
    api.config.listProviders.mockResolvedValueOnce({
      providers: [
        {
          id: 'p-on',
          name: 'On',
          apiKeySet: true,
          status: 'connected',
          enabled: true,
          models: [
            { id: 'm1', name: 'M1', supportedLevels: ['off', 'high'] },
            { id: 'm2', name: 'M2', enabled: false, supportedLevels: ['off', 'high'] },
            { id: 'm3', name: 'M3', supportedLevels: ['off', 'high'] },
          ],
        },
        {
          id: 'p-off',
          name: 'Off',
          apiKeySet: true,
          status: 'connected',
          enabled: false,
          models: [{ id: 'm9', name: 'M9', supportedLevels: ['off', 'high'] }],
        },
      ],
      scopedModels: ['p-on/m1:high', 'p-on/m2', 'p-off/m9'],
    })
    await seedRuns([makeRunView({ runId: RUN_ID, modelOverride: { provider: 'p-on', modelId: 'm1' } })])
    await mountHostAndOpen()

    await clickEl('wf-set-model-trigger')
    expect(maybeEl('wf-set-model-option-p-on/m1')).not.toBeNull()
    expect(maybeEl('wf-set-model-option-p-on/m2')).toBeNull()
    expect(maybeEl('wf-set-model-option-p-on/m3')).toBeNull()
    expect(maybeEl('wf-set-model-option-p-off/m9')).toBeNull()
  })

  it('filterModelCandidates：scopedModels undefined/空数组全放行；带档位后缀白名单精确归一匹配（非子串）', () => {
    const providers: ProviderInfo[] = [
      {
        id: 'p-a' as ProviderId,
        name: 'A',
        apiKeySet: true,
        status: 'connected',
        enabled: true,
        models: [
          { id: 'm1', enabled: true },
          { id: 'm2', enabled: false },
          { id: 'm1-sub', enabled: true },
        ],
      },
      {
        id: 'p-b' as ProviderId,
        name: 'B',
        apiKeySet: true,
        status: 'connected',
        enabled: false,
        models: [{ id: 'm1', enabled: true }],
      },
    ]
    expect(filterModelCandidates(providers, undefined).map((c) => c.key)).toEqual(['p-a/m1', 'p-a/m1-sub'])
    expect(filterModelCandidates(providers, []).map((c) => c.key)).toEqual(['p-a/m1', 'p-a/m1-sub'])
    expect(filterModelCandidates(providers, ['p-a/m1:high', 'p-b/m1']).map((c) => c.key)).toEqual(['p-a/m1'])
  })
})
