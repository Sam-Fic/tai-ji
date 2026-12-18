/**
 * BackgroundTaskDetailPanel + FileView 真实 virtua 单文件合并
 * （round5-d 分区 4 簇 4-10 相容子集）。
 *
 * 为什么单文件：vitest 按测试文件隔离模块图——两文件共同装载 lucide-vue /
 * reka-ui-slim / vue / shared / zh-CN locale 等重模块，单文件共享一份装载。
 *
 * 来源文件（describe/it 块原样搬运，测试名零改动）：
 *  - background-task-detail-panel.test.ts（u-drawer 元信息/输出跟随/两段式终止，主体）
 *  - FileView-virtua.test.ts（P-D7-1 真实 virtua 虚拟滚动）
 *  - lib/background-task-output.test.ts（F22/G10 输出逐行分类 + ANSI 剥离纯函数，消费方即本面板，随面板并入）
 *
 * 冲突处理（试点模式）：
 *  - 主体的 fake timers hook（beforeEach useFakeTimers({now}) + afterEach
 *    useRealTimers）下沉到其三个 describe 节内——FileView 节的 flushVirtua 依赖
 *    真实 setTimeout(10ms) 链，fake timers 泄漏会让其永不触发；两节 timers 语义互不渗漏
 *  - 两节顶层 beforeEach 的幂等部分（pinia 重建 + clearAllMocks）与 afterEach
 *    （clearAllTimers + useRealTimers + wrapper 卸载语义归节内）取并集为文件级公共
 *  - FileView 节的 '@/api' 与 useSideDrawer mock、模块级 FakeResizeObserver
 *    stubGlobal + offsetParent patch 为文件级——已静态核实 BackgroundTaskDetailPanel
 *    不 import '@/api'/useSideDrawer、不消费 ResizeObserver，零泄漏
 *  - 主体的 vue-i18n mock（t(key,named) → key(k=v)）为文件级——FileView 节无任何
 *    文案断言（断言全部为 testid/类名/DOM 行数），无断言影响
 *
 * 簇注：同簇的 archive-summary-view / plan-comment-popover 不并入——两者有大量
 * 中文文案断言（「已归档」「用户摘要」「评论」「修订中」等），依赖真实 i18n setup，
 * 与主体的 vue-i18n mock 实质冲突。两文件保持原样。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/components/background-task-detail-panel.test.ts（默认档直接收集执行；不在 domain-map.json 排除清单内）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { computed, reactive, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { usePanelStore, ROOT_PANEL_ID } from '@/stores/panel'
import {
  backgroundTaskOutputLines,
  classifyBackgroundTaskOutputLine,
  stripAnsiSequences,
} from '@/lib/background-task-output'
import { bindDrawerSessionId, setBackgroundTaskView, _resetDrawerForTest } from '@taiji/core/domain/drawer'
import BackgroundTaskDetailPanel from '@/components/extension/BackgroundTaskDetailPanel.vue'
import * as backgroundTaskApi from '@taiji/core/transport/api/domains/background-task'
import { useToast } from '@/composables/useToast'
import type { BackgroundTaskEntry } from '@/lib/background-task-bucket'
import FileView from '@/components/sidebar/FileView.vue'
import { useFileTreeStore } from '@/stores/fileTree'
import { nextTick } from 'vue'
import type { FileNode } from '@taiji/shared'

// ── mock：任务分区状态根（测试直接 mutate 模拟 list reply / 广播 / 终态翻转）──
// 帧边沿（updated / outputChanged）由测试经 capturedEdgeHandlers 手动派发；
// outputWatch 订阅的 acquire / release 用 spy 记录（renderer 侧 refCount 记账在真实模块单测覆盖）
let partitionState: { tasks: BackgroundTaskEntry[]; loaded: boolean }
type TestFrameEdge = { kind: 'updated' } | { kind: 'outputChanged'; taskId: string }
const capturedEdgeHandlers: Array<(sid: string, edge: TestFrameEdge) => void> = []
const acquireOutputWatch = vi.fn()
const releaseOutputWatch = vi.fn()
const refreshTasks = vi.fn().mockResolvedValue(undefined)
vi.mock('@/composables/features/sidebar/useBackgroundTasks', () => ({
  useBackgroundTasks: () => ({
    current: computed(() => partitionState),
    refresh: refreshTasks,
    onFrameEdge: (handler: (sid: string, edge: TestFrameEdge) => void) => {
      capturedEdgeHandlers.push(handler)
    },
    acquireOutputWatch,
    releaseOutputWatch,
  }),
}))

/** 派发一帧边沿到本测试生命周期内注册的全部 handler（模拟 useBackgroundTasks 物理订阅分发） */
function emitEdge(edge: TestFrameEdge, sid: string = SID): void {
  for (const handler of capturedEdgeHandlers) handler(sid, edge)
}

// ── mock：output/kill/outputWatch RPC（domain 薄转发，回执形状 = shared protocol.ts SSOT）──
vi.mock('@taiji/core/transport/api/domains/background-task', () => ({
  output: vi.fn(),
  kill: vi.fn(),
  outputWatch: vi.fn(),
  outputUnwatch: vi.fn(),
}))

// ── i18n 文件内 override：t(key, named) → `key(k=v)`（key 引用 + 参数双断言范围）──
vi.mock('vue-i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-i18n')>()
  return {
    ...actual,
    useI18n: () => ({
      t: (key: string, named?: Record<string, unknown>) => {
        if (!named) return key
        const params = Object.entries(named)
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(',')
        return `${key}(${params})`
      },
      locale: { value: 'zh-CN' },
    }),
  }
})

const SID = 's-bash-detail'
const TASK_ID = 'bt-20260906-a1b2c3'
// fake timers 固定「现在」：startedAt 14:32:05 → 已运行 37s → 00:37（时长断言确定性）
const FIXED_NOW = new Date(2026, 8, 6, 14, 32, 42).getTime()
const STARTED_AT = new Date(2026, 8, 6, 14, 32, 5).getTime()

function makeEntry(overrides: Partial<BackgroundTaskEntry> = {}): BackgroundTaskEntry {
  return {
    taskId: TASK_ID,
    pid: 53241,
    command: 'pnpm test --filter @taiji/frontend',
    outputFile: '/tmp/taiji/bg/bt.log',
    startedAt: STARTED_AT,
    state: 'running',
    ownerPiPid: 500,
    sessionId: SID,
    ...overrides,
  }
}

function outputReply(overrides: Partial<{ text: string; truncated: boolean; lost: boolean }> = {}) {
  return { sessionId: SID, taskId: TASK_ID, text: 'tail line', truncated: false, lost: false, ...overrides }
}

/** 选中任务（列表点击的写入动作，D5④；bashTask 内容域选中态 selection/bash-task.ts，
 *  display-containers §6.6① 迁出后落点；本组件读 useBashTaskSelection） */
function selectTask(taskId: string | undefined): void {
  setBackgroundTaskView(taskId)
}

function mountDetail() {
  return mount(BackgroundTaskDetailPanel)
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  capturedEdgeHandlers.length = 0
  _resetDrawerForTest()
  bindDrawerSessionId(ref(SID))
  usePanelStore().loadSession(ROOT_PANEL_ID, SID)
  partitionState = reactive({ tasks: [], loaded: true })
  vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
  // output 默认回执：非跟随用例（元信息/kill 组）挂载首次拉取不落 debug 噪音
  vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply())
  vi.mocked(backgroundTaskApi.outputWatch).mockResolvedValue({ sessionId: SID, taskId: TASK_ID, watching: true })
  useToast().toasts.value = []
})

afterEach(() => {
  vi.useRealTimers()
})

describe('BackgroundTaskDetailPanel 元信息渲染（G2）', () => {
  // 本节专用 fake timers（原文件顶层，下沉节内——不渗漏到 FileView 节的真实 setTimeout 链）
  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED_NOW })
  })


  it('running：命令全文 + taskId + pid + 开始时间 + 已运行时长 DOM 可见，kill 按钮存在', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    const wrapper = mountDetail()
    await flushPromises()

    // 使用者黑盒：命令全文（可复制区）
    expect(wrapper.find('[data-testid="bash-task-command"]').text()).toBe(makeEntry().command)
    // 元信息：taskId / pid（纯值直渲染）
    expect(wrapper.find('[data-testid="bash-task-meta-taskid"]').text()).toBe(TASK_ID)
    expect(wrapper.find('[data-testid="bash-task-meta-pid"]').text()).toBe('pid 53241')
    // 开始时间（HH:MM:SS）
    expect(wrapper.find('[data-testid="bash-task-meta-started"]').text()).toBe('14:32:05')
    // 已运行 37s → 00:37（fake timers 固定 now）
    expect(wrapper.find('[data-testid="bash-task-meta-duration"]').text()).toBe('00:37')
    // 运行中退出码 / 终止原因单元格显示占位 —
    expect(wrapper.find('[data-testid="bash-task-meta-exit"]').text()).toBe('—')
    expect(wrapper.find('[data-testid="bash-task-meta-reason"]').text()).toBe('—')
    // running：两段式 kill 按钮存在
    expect(wrapper.find('[data-testid="bash-task-kill"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('exited（exitCode 0 / natural / durationMs）：exit + reason + 固定时长渲染，无 kill 按钮', async () => {
    partitionState.tasks = [
      makeEntry({ state: 'exited', exitCode: 0, reason: 'natural', endedAt: STARTED_AT + 61_000, durationMs: 61_000 }),
    ]
    selectTask(TASK_ID)
    const wrapper = mountDetail()
    await flushPromises()

    expect(wrapper.find('[data-testid="bash-task-meta-exit"]').text()).toBe(
      'panel.sideDrawer.bashTaskExitCode(code=0)',
    )
    expect(wrapper.find('[data-testid="bash-task-meta-reason"]').text()).toBe(
      'panel.sideDrawer.bashTaskReasonNatural',
    )
    expect(wrapper.find('[data-testid="bash-task-meta-duration"]').text()).toBe('01:01')
    // 终态任务无 kill 按钮（S6）
    expect(wrapper.find('[data-testid="bash-task-kill"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('exited（exitCode null / killed）：exit — 占位 + killed reason（SIGKILL 无退出码，D10⑤ 同语义）', async () => {
    partitionState.tasks = [
      makeEntry({ state: 'exited', exitCode: null, reason: 'killed', endedAt: STARTED_AT + 5_000, durationMs: 5_000 }),
    ]
    selectTask(TASK_ID)
    const wrapper = mountDetail()
    await flushPromises()

    expect(wrapper.find('[data-testid="bash-task-meta-exit"]').text()).toBe(
      '—',
    )
    expect(wrapper.find('[data-testid="bash-task-meta-reason"]').text()).toBe(
      'panel.sideDrawer.bashTaskReasonKilled',
    )
    wrapper.unmount()
  })

  it('orphaned（契约缺省 reason）：reason 行按 orphaned 状态单独承载', async () => {
    partitionState.tasks = [
      makeEntry({ state: 'orphaned', exitCode: null, endedAt: STARTED_AT + 3_000, durationMs: 3_000 }),
    ]
    selectTask(TASK_ID)
    const wrapper = mountDetail()
    await flushPromises()

    expect(wrapper.find('[data-testid="bash-task-meta-reason"]').text()).toBe(
      'panel.sideDrawer.bashTaskReasonOrphaned',
    )
    expect(wrapper.find('[data-testid="bash-task-kill"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('BackgroundTaskDetailPanel 输出跟随（realtime-file-refresh E15：事件驱动 + 1 跑 + 1 排，零 timer）', () => {
  // 本节专用 fake timers（原文件顶层，下沉节内——不渗漏到 FileView 节的真实 setTimeout 链）
  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED_NOW })
  })


  it('running：挂载拉取一次 + acquire outputWatch；时间推进不再触发拉取（零 timer）；卸载 release', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: 'tail-1' }))
    const wrapper = mountDetail()
    await flushPromises()
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(1)
    expect(backgroundTaskApi.output).toHaveBeenCalledWith(SID, TASK_ID)
    expect(acquireOutputWatch).toHaveBeenCalledWith(SID, TASK_ID)
    expect(wrapper.find('[data-testid="bash-task-output"]').text()).toBe('tail-1')

    await vi.advanceTimersByTimeAsync(6000)
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(1)

    wrapper.unmount()
    expect(releaseOutputWatch).toHaveBeenCalledWith(SID, TASK_ID)
  })

  it('outputChanged 帧（命中选中任务）：尾随重拉 output + 计时事件边沿重算（F6，无 timer）；drawer 不动', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: 'line-1' }))
    const wrapper = mountDetail()
    await flushPromises()
    expect(wrapper.find('[data-testid="bash-task-meta-duration"]').text()).toBe('00:37')

    // 零 timer：仅时间推进不触发拉取也不改写计时（running 计时不建独立 timer）
    await vi.advanceTimersByTimeAsync(4000)
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-testid="bash-task-meta-duration"]').text()).toBe('00:37')

    // 输出到达边沿（outputChanged）：重拉 output + now 重算 → 时长递增（事件驱动）
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: 'line-1\nline-2' }))
    emitEdge({ kind: 'outputChanged', taskId: TASK_ID })
    await flushPromises()
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="bash-task-output"]').text()).toContain('line-2')
    expect(wrapper.find('[data-testid="bash-task-meta-duration"]').text()).toBe('00:41')
    wrapper.unmount()
  })

  it('outputChanged 帧（非选中任务）/ 异 sid 帧：忽略，不重拉；updated 帧：重拉 + 计时重算', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    const wrapper = mountDetail()
    await flushPromises()
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(1)

    emitEdge({ kind: 'outputChanged', taskId: 'bt-other' })
    emitEdge({ kind: 'updated' }, 'sess-other')
    await flushPromises()
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(1)

    // updated 帧（registry 变更，含 exit 边沿）：到达也重拉
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: 'updated-tail' }))
    emitEdge({ kind: 'updated' })
    await flushPromises()
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="bash-task-output"]').text()).toBe('updated-tail')
    wrapper.unmount()
  })

  it('在途期间连续帧边沿：1 跑 + 1 排（尾随补拉合并为一次），终态 = 最新输出', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    let resolveFirst!: (reply: ReturnType<typeof outputReply>) => void
    vi.mocked(backgroundTaskApi.output).mockImplementationOnce(
      () => new Promise((resolve) => { resolveFirst = resolve }),
    )
    const wrapper = mountDetail()
    await flushPromises()
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(1) // 首次在途

    // 在途期间连续 3 次 outputChanged 帧 → 不并发重拉（同 key 复用）
    emitEdge({ kind: 'outputChanged', taskId: TASK_ID })
    emitEdge({ kind: 'outputChanged', taskId: TASK_ID })
    emitEdge({ kind: 'updated' })
    await flushPromises()
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(1)

    // 放行首轮 → 尾随补拉自动再跑一轮
    vi.mocked(backgroundTaskApi.output).mockResolvedValueOnce(outputReply({ text: 'latest-tail' }))
    resolveFirst(outputReply({ text: 'stale-tail' }))
    await flushPromises()
    await flushPromises()
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="bash-task-output"]').text()).toBe('latest-tail')
    wrapper.unmount()
  })

  it('任务终态（分区条目 state 翻转 = exit 边沿）：重拉一次呈现最终输出 + 释放 outputWatch；之后零拉取', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: 'line-28' }))
    const wrapper = mountDetail()
    await flushPromises()
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(1)

    // 终态翻转（exit 边沿）：至少重拉一次呈现最终输出 + outputUnwatch
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: 'line-28\nline-30' }))
    partitionState.tasks = [
      makeEntry({ state: 'exited', exitCode: 0, reason: 'natural', endedAt: FIXED_NOW, durationMs: 1000 }),
    ]
    await flushPromises()
    expect(releaseOutputWatch).toHaveBeenCalledWith(SID, TASK_ID)
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="bash-task-output"]').text()).toContain('line-30')

    await vi.advanceTimersByTimeAsync(6000)
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('切任务：释放旧任务 outputWatch + 获取新任务；旧回执迟到不写新视图', async () => {
    const TASK_ID_2 = 'bt-20260906-d4e5f6'
    partitionState.tasks = [makeEntry(), makeEntry({ taskId: TASK_ID_2, command: 'pnpm lint' })]
    selectTask(TASK_ID)
    let resolveOld!: (reply: ReturnType<typeof outputReply>) => void
    vi.mocked(backgroundTaskApi.output).mockImplementationOnce(
      () => new Promise((resolve) => { resolveOld = resolve }),
    )
    const wrapper = mountDetail()
    await flushPromises()
    expect(acquireOutputWatch).toHaveBeenCalledWith(SID, TASK_ID)

    vi.mocked(backgroundTaskApi.output).mockResolvedValueOnce(outputReply({ taskId: TASK_ID_2, text: 'new-task-tail' }))
    selectTask(TASK_ID_2)
    await flushPromises()
    expect(releaseOutputWatch).toHaveBeenCalledWith(SID, TASK_ID)
    expect(acquireOutputWatch).toHaveBeenCalledWith(SID, TASK_ID_2)
    expect(wrapper.find('[data-testid="bash-task-output"]').text()).toBe('new-task-tail')

    // 旧任务回执迟到 → seq 守卫丢弃
    resolveOld(outputReply({ text: 'old-task-tail' }))
    await flushPromises()
    expect(wrapper.find('[data-testid="bash-task-output"]').text()).toBe('new-task-tail')
    await expect(wrapper.find('[data-testid="bash-task-command"]').text()).toBe('pnpm lint')
    wrapper.unmount()
  })

  it('空输出（text=""）：渲染 bash-task-output-empty 占位，不渲染空白输出区', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: '' }))
    const wrapper = mountDetail()
    await flushPromises()
    expect(wrapper.find('[data-testid="bash-task-output"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="bash-task-output-empty"]').text()).toBe('panel.sideDrawer.bashTaskOutputEmpty')
    wrapper.unmount()
  })

  it('lost 态随帧边沿到达：outputChanged 重拉回 lost=true → 「输出不可用」文案，不保留旧内容（B6）', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: 'old-line-content' }))
    const wrapper = mountDetail()
    await flushPromises()
    expect(wrapper.find('[data-testid="bash-task-output"]').text()).toBe('old-line-content')

    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: '', lost: true }))
    emitEdge({ kind: 'outputChanged', taskId: TASK_ID })
    await flushPromises()
    expect(wrapper.find('[data-testid="bash-task-output-unavailable"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="bash-task-output"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('组件卸载（drawer 关闭同机制）：卸载后零拉取且 outputUnwatch 释放（无 interval 可清理）', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply())
    const wrapper = mountDetail()
    await flushPromises()
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(1)
    wrapper.unmount()
    expect(releaseOutputWatch).toHaveBeenCalledWith(SID, TASK_ID)

    await vi.advanceTimersByTimeAsync(6000)
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(1)
  })

  it('lost=true（输出文件已清理/丢失）：不可用文案渲染（§3.1 失败路径）', async () => {
    partitionState.tasks = [makeEntry({ state: 'exited', exitCode: 0, reason: 'natural', durationMs: 1000 })]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: '', lost: true }))
    const wrapper = mountDetail()
    await flushPromises()

    const unavailable = wrapper.find('[data-testid="bash-task-output-unavailable"]')
    expect(unavailable.exists()).toBe(true)
    expect(unavailable.text()).toBe('panel.sideDrawer.bashTaskOutputUnavailable')
    expect(wrapper.find('[data-testid="bash-task-output"]').exists()).toBe(false)
    // 元信息不受输出丢失影响（§3.1：元信息正常展示）
    expect(wrapper.find('[data-testid="bash-task-meta-pid"]').exists()).toBe(true)
    // 终态任务不 acquire outputWatch
    expect(acquireOutputWatch).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('truncated=true（D5 协议字段消费）：输出区顶部渲染「仅显示尾部」提示；false 不渲染（重挂再拉验证）', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: 'tail…', truncated: true }))
    const wrapper = mountDetail()
    await flushPromises()

    const hint = wrapper.find('[data-testid="bash-task-output-truncated"]')
    expect(hint.exists()).toBe(true)
    expect(hint.text()).toBe('panel.sideDrawer.bashTaskOutputTruncated')
    expect(wrapper.find('[data-testid="bash-task-output"]').text()).toBe('tail…')
    wrapper.unmount()

    // 回执翻回未截断（重开 drawer 重挂 = 重新拉取，无跟随下一拍）→ 提示消失
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: 'tail', truncated: false }))
    const remounted = mountDetail()
    await flushPromises()
    expect(remounted.find('[data-testid="bash-task-output-truncated"]').exists()).toBe(false)
    remounted.unmount()
  })

  it('元信息区 outputFile 路径展示 + 复制（D5：截断时的全量输出口）', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    const wrapper = mountDetail()
    await flushPromises()

    const pathRow = wrapper.find('[data-testid="bash-task-output-file-row"]')
    expect(pathRow.exists()).toBe(true)
    expect(wrapper.find('[data-testid="bash-task-output-file"]').text()).toBe('/tmp/taiji/bg/bt.log')

    await wrapper.find('[data-testid="bash-task-copy-output-file"]').trigger('click')
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('/tmp/taiji/bg/bt.log')
    wrapper.unmount()
  })

  it('条目从分区消失（快照冻结态，D6 #13/BG-6）：元信息快照兜底渲染 + output 轮询停止', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply())
    const wrapper = mountDetail()
    await flushPromises()
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(1)

    // 广播更新一拍（新数组新对象）填充快照基线——生产时序：registry 变更广播驱动
    // partition.tasks 整体替换，entrySnapshot 在 truthy 边沿记录
    partitionState.tasks = [makeEntry({ pid: 53242 })]
    await flushPromises()

    // registry LRU 淘汰 / 损坏自愈清表：条目从分区消失 → 快照兜底渲染元信息（不空白）
    partitionState.tasks = []
    await flushPromises()
    expect(wrapper.find('[data-testid="bash-task-command"]').text()).toBe(makeEntry().command)
    expect(wrapper.find('[data-testid="bash-task-meta-taskid"]').text()).toBe(TASK_ID)

    // 无自动跟随：时间推进零新拉取（原 BG-6「轮询停止」随轮询机制一并退役）
    await vi.advanceTimersByTimeAsync(6000)
    expect(backgroundTaskApi.output).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })
})

describe('BackgroundTaskDetailPanel 两段式终止（G3/D10④）+ 分支④⑤ toast', () => {
  // 本节专用 fake timers（原文件顶层，下沉节内——不渗漏到 FileView 节的真实 setTimeout 链）
  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED_NOW })
  })


  it('两段式：第一次点击仅进确认态（不发 RPC），第二次点击才发 kill（参数 sessionId+taskId）', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.kill).mockResolvedValue({ sessionId: SID, taskId: TASK_ID, killed: true, reason: 'killed' })
    const wrapper = mountDetail()
    await flushPromises()
    const btn = wrapper.find('[data-testid="bash-task-kill"]')

    // 第一击：确认态（armed 形态 + 确认文案），零 RPC
    await btn.trigger('click')
    await flushPromises()
    expect(backgroundTaskApi.kill).not.toHaveBeenCalled()
    const armedBtn = wrapper.find('[data-testid="bash-task-kill"]')
    expect(armedBtn.attributes('data-armed')).toBe('true')
    expect(armedBtn.text()).toBe('panel.sideDrawer.bashTaskKillConfirm')

    // 第二击：真正发令
    await armedBtn.trigger('click')
    await flushPromises()
    expect(backgroundTaskApi.kill).toHaveBeenCalledTimes(1)
    expect(backgroundTaskApi.kill).toHaveBeenCalledWith(SID, TASK_ID)
    // 终止回执后按事实源同步最新状态（backgroundTask.list 拉取一次，非轮询）
    expect(refreshTasks).toHaveBeenCalledWith(SID)
    wrapper.unmount()
  })

  it('A 的 kill 在途切到 B：A 迟到回执不清 B 的确认态（两段式状态按发起任务隔离）', async () => {
    const TASK_ID_2 = 'bt-20260906-d4e5f6'
    partitionState.tasks = [makeEntry(), makeEntry({ taskId: TASK_ID_2, command: 'pnpm lint' })]
    let resolveKillA!: (value: unknown) => void
    vi.mocked(backgroundTaskApi.kill).mockImplementation((_sid: string, taskId: string) =>
      taskId === TASK_ID
        ? new Promise((resolve) => { resolveKillA = resolve })
        : Promise.resolve({ sessionId: SID, taskId: TASK_ID_2, killed: true, reason: 'killed' }),
    )
    selectTask(TASK_ID)
    const wrapper = mountDetail()
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()
    expect(backgroundTaskApi.kill).toHaveBeenCalledTimes(1)

    // 切到 B 并进入确认态（armed）
    selectTask(TASK_ID_2)
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="bash-task-kill"]').attributes('data-armed')).toBe('true')

    // A 的 kill 回执迟到落定：B 的确认态不被清掉
    resolveKillA({ sessionId: SID, taskId: TASK_ID, killed: true, reason: 'killed' })
    await flushPromises()
    expect(wrapper.find('[data-testid="bash-task-kill"]').attributes('data-armed')).toBe('true')
    wrapper.unmount()
  })

  it('A 的 kill 在途切到 B 再切回 A：A 的终止钮保持 disabled，不得重复派发 kill（R1-1）', async () => {
    const TASK_ID_2 = 'bt-20260906-d4e5f6'
    partitionState.tasks = [makeEntry(), makeEntry({ taskId: TASK_ID_2, command: 'pnpm lint' })]
    vi.mocked(backgroundTaskApi.kill).mockImplementation(() => new Promise(() => {}))
    selectTask(TASK_ID)
    const wrapper = mountDetail()
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()
    expect(backgroundTaskApi.kill).toHaveBeenCalledTimes(1)

    // A 的 kill RPC 仍在途：切到 B 再切回 A，A 的 killing 互斥应保持
    selectTask(TASK_ID_2)
    await flushPromises()
    selectTask(TASK_ID)
    await flushPromises()
    const btnA = wrapper.find('[data-testid="bash-task-kill"]')
    expect(btnA.attributes('disabled')).toBeDefined()
    await btnA.trigger('click')
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()
    expect(backgroundTaskApi.kill).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('already-exited：info toast「任务已结束」（killResult reason → toast 文案 key）', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.kill).mockResolvedValue({ sessionId: SID, taskId: TASK_ID, killed: false, reason: 'already-exited' })
    const wrapper = mountDetail()
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()

    const { toasts } = useToast()
    expect(toasts.value).toHaveLength(1)
    expect(toasts.value[0]?.type).toBe('info')
    expect(toasts.value[0]?.message).toBe('panel.sideDrawer.bashTaskAlreadyExited')
    wrapper.unmount()
  })

  it('identity-unverifiable（分支④）：warning toast 宁不杀勿误杀', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.kill).mockResolvedValue({ sessionId: SID, taskId: TASK_ID, killed: false, reason: 'identity-unverifiable' })
    const wrapper = mountDetail()
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()

    const { toasts } = useToast()
    expect(toasts.value).toHaveLength(1)
    expect(toasts.value[0]?.type).toBe('warning')
    expect(toasts.value[0]?.message).toBe('panel.sideDrawer.bashTaskIdentityUnverifiable')
    wrapper.unmount()
  })

  it('registry-write-failed（分支⑤）：warning toast 操作未生效', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.kill).mockResolvedValue({ sessionId: SID, taskId: TASK_ID, killed: false, reason: 'registry-write-failed' })
    const wrapper = mountDetail()
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()

    const { toasts } = useToast()
    expect(toasts.value).toHaveLength(1)
    expect(toasts.value[0]?.type).toBe('warning')
    expect(toasts.value[0]?.message).toBe('panel.sideDrawer.bashTaskWriteFailed')
    wrapper.unmount()
  })

  it('传输层失败（RPC reject，非 D6 矩阵回执）：warning toast 指令未送达 + 复位确认态可重试', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.kill).mockRejectedValue(new Error('ws closed'))
    const wrapper = mountDetail()
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()

    const { toasts } = useToast()
    expect(toasts.value).toHaveLength(1)
    expect(toasts.value[0]?.type).toBe('warning')
    expect(toasts.value[0]?.message).toBe('panel.sideDrawer.bashTaskKillNotDelivered')
    // 两段式状态复位：armed 清除 + killing 互斥释放，按钮回到首击形态可重新发起
    expect(wrapper.find('[data-testid="bash-task-kill"]').attributes('data-armed')).toBeUndefined()
    expect(wrapper.find('[data-testid="bash-task-kill"]').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('复制命令：点击复制按钮 → clipboard 写入命令全文', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply())
    const wrapper = mountDetail()
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-copy"]').trigger('click')
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(makeEntry().command)
    wrapper.unmount()
  })

  it('终止成功：toast 「已终止后台命令」+ 终态回执后状态/退出码 —/原因/底部状态行/按钮消失，输出不追写', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: 'tail-before-kill' }))
    vi.mocked(backgroundTaskApi.kill).mockResolvedValue({ sessionId: SID, taskId: TASK_ID, killed: true, reason: 'killed' })
    const wrapper = mountDetail()
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()

    const { toasts } = useToast()
    expect(toasts.value.at(-1)?.type).toBe('info')
    expect(toasts.value.at(-1)?.message).toBe('panel.sideDrawer.bashTaskKilledToast')

    // 终态回执（runtime SIGKILL → exitCode=null）到达：事实驱动展示
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: 'tail-before-kill' }))
    partitionState.tasks = [
      makeEntry({ state: 'exited', exitCode: null, reason: 'killed', endedAt: FIXED_NOW, durationMs: 37_000 }),
    ]
    await flushPromises()
    expect(wrapper.find('[data-testid="bash-task-status-pill"]').text()).toBe('panel.sideDrawer.bashTaskStatusEnded')
    expect(wrapper.find('[data-testid="bash-task-meta-exit"]').text()).toBe('—')
    expect(wrapper.find('[data-testid="bash-task-meta-reason"]').text()).toBe('panel.sideDrawer.bashTaskReasonKilled')
    expect(wrapper.find('[data-testid="bash-task-foot-text"]').text()).toBe(
      'panel.sideDrawer.bashTaskFootEnded(reason=panel.sideDrawer.bashTaskReasonKilled)',
    )
    expect(wrapper.find('[data-testid="bash-task-kill"]').exists()).toBe(false)
    // 不向输出追写任何 ^C/追加行：仍是原输出文本
    expect(wrapper.find('[data-testid="bash-task-output"]').text()).toBe('tail-before-kill')
    wrapper.unmount()
  })

  it('终止回执后以 backgroundTask.list 事实拉取收敛终态（无广播场景）：状态/退出码 —/原因/底部状态行/按钮消失', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: 'tail-before-kill' }))
    vi.mocked(backgroundTaskApi.kill).mockResolvedValue({ sessionId: SID, taskId: TASK_ID, killed: true, reason: 'killed' })
    // 模拟 runtime 未发 backgroundTask:updated 广播：refresh 拉取回执落分区即最新终态
    refreshTasks.mockImplementationOnce(async () => {
      partitionState.tasks = [
        makeEntry({ state: 'exited', exitCode: null, reason: 'killed', endedAt: FIXED_NOW, durationMs: 37_000 }),
      ]
    })
    const wrapper = mountDetail()
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-testid="bash-task-kill"]').trigger('click')
    await flushPromises()

    expect(refreshTasks).toHaveBeenCalledWith(SID)
    expect(wrapper.find('[data-testid="bash-task-status-pill"]').text()).toBe('panel.sideDrawer.bashTaskStatusEnded')
    expect(wrapper.find('[data-testid="bash-task-meta-exit"]').text()).toBe('—')
    expect(wrapper.find('[data-testid="bash-task-meta-reason"]').text()).toBe('panel.sideDrawer.bashTaskReasonKilled')
    expect(wrapper.find('[data-testid="bash-task-foot-text"]').text()).toBe(
      'panel.sideDrawer.bashTaskFootEnded(reason=panel.sideDrawer.bashTaskReasonKilled)',
    )
    expect(wrapper.find('[data-testid="bash-task-kill"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('BackgroundTaskDetailPanel 面板结构（F22）', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED_NOW })
  })

  it('phead：状态 pill + 任务 ID，不重复「后台命令」标题；命令卡 / 2×3 kv-grid / 输出终端卡 / 底部状态行', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    const wrapper = mountDetail()
    await flushPromises()

    const phead = wrapper.find('[data-testid="bash-task-phead"]')
    expect(phead.exists()).toBe(true)
    expect(phead.find('[data-testid="bash-task-meta-taskid"]').text()).toBe(TASK_ID)
    const pill = wrapper.find('[data-testid="bash-task-status-pill"]')
    expect(pill.text()).toBe('panel.sideDrawer.bashTaskStatusRunning')
    expect(pill.classes()).toEqual(expect.arrayContaining(['bg-accent-soft', 'text-accent']))
    expect(wrapper.find('[data-testid="bash-task-status-dot"]').classes()).toContain('animate-pulse-dot')
    expect(wrapper.find('[data-testid="bash-task-detail"]').text()).not.toContain('后台命令')

    // 命令卡：标题 + 复制按钮 + 命令全文
    expect(wrapper.find('[data-testid="bash-task-command-card"]').text()).toContain('panel.sideDrawer.bashTaskCommandTitle')
    expect(wrapper.find('[data-testid="bash-task-command"]').text()).toBe(makeEntry().command)
    expect(wrapper.find('[data-testid="bash-task-copy"]').exists()).toBe(true)

    // 2×3 kv-grid：六格都在（含缺失占位 — 与全量/尾部范围）
    const grid = wrapper.find('[data-testid="bash-task-kv-grid"]')
    expect(grid.classes()).toEqual(expect.arrayContaining(['grid', 'grid-cols-2']))
    for (const id of ['pid', 'started', 'duration', 'exit', 'reason', 'output-scope']) {
      const testid = id === 'output-scope' ? 'bash-task-output-scope' : `bash-task-meta-${id}`
      expect(grid.find(`[data-testid="${testid}"]`).exists()).toBe(true)
    }
    expect(wrapper.find('[data-testid="bash-task-output-scope"]').text()).toBe('panel.sideDrawer.bashTaskOutputFull')

    // 输出终端卡 + 底部状态行（运行中提示 + 终止按钮）
    expect(wrapper.find('[data-testid="bash-task-output-card"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="bash-task-foot-text"]').text()).toBe('panel.sideDrawer.bashTaskFootFollow')
    expect(wrapper.find('[data-testid="bash-task-kill"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('输出逐行着色：按行文本节点 + ANSI 剥离（✓ success / FAIL danger / $ accent / > dim / 汇总加粗 / ^C dim）', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    const raw = [
      '\u001b[32m\u2713 pass\u001b[0m',
      'FAIL suite',
      '$ pnpm test',
      '> hint',
      'RUN v3',
      '^C',
      '[terminated]',
      'plain line',
    ].join('\n')
    vi.mocked(backgroundTaskApi.output).mockResolvedValue(outputReply({ text: raw, truncated: true }))
    const wrapper = mountDetail()
    await flushPromises()

    const out = wrapper.find('[data-testid="bash-task-output"]')
    const lines = out.findAll('[data-testid="bash-task-output-line"]')
    expect(lines).toHaveLength(8)
    // ANSI 转义已剥离（文本节点显示纯文本）
    expect(lines[0]!.text()).toBe('\u2713 pass')
    expect(lines[0]!.classes()).toContain('text-success')
    expect(lines[1]!.classes()).toContain('text-danger')
    expect(lines[2]!.classes()).toContain('text-accent')
    expect(lines[3]!.classes()).toContain('text-neutral-dim')
    expect(lines[4]!.classes()).toEqual(expect.arrayContaining(['text-neutral-fg', '[font-weight:var(--fw-mid)]']))
    expect(lines[5]!.classes()).toContain('text-neutral-dim')
    expect(lines[6]!.classes()).toContain('text-neutral-dim')
    expect(lines[7]!.classes()).toContain('text-neutral-fg-2')
    expect(wrapper.find('[data-testid="bash-task-output-truncated"]').text()).toBe('panel.sideDrawer.bashTaskOutputTruncated')
    expect(wrapper.find('[data-testid="bash-task-output-scope"]').text()).toBe('panel.sideDrawer.bashTaskOutputTailOnly')
    wrapper.unmount()
  })

  it('首点终止 armed 后聚焦确认按钮（未发 RPC）', async () => {
    partitionState.tasks = [makeEntry()]
    selectTask(TASK_ID)
    const wrapper = mount(BackgroundTaskDetailPanel, { attachTo: document.body })
    await flushPromises()
    const btn = wrapper.find('[data-testid="bash-task-kill"]')
    await btn.trigger('click')
    await flushPromises()
    expect(backgroundTaskApi.kill).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(btn.element)
    expect(wrapper.find('[data-testid="bash-task-foot-text"]').text()).toBe(
      'panel.sideDrawer.bashTaskFootConfirmHint',
    )
    wrapper.unmount()
  })
})


// ══════════ 来源：FileView-virtua.test.ts（真实 virtua 虚拟滚动；顶层 hook 已并入文件级
//             公共 hook，FakeResizeObserver/offsetParent patch 为模块级原样保留） ══════════

const mockFileTree = vi.fn()
const mockGitStatus = vi.fn()
vi.mock('@/api', () => ({
  project: {
    load: vi.fn().mockResolvedValue({ projects: [], activeProjectId: '' }),
  },
  file: {
    tree: (...args: unknown[]) => mockFileTree(...args),
    expand: (...args: unknown[]) => vi.fn()(...args),
  },
  git: { status: (...args: unknown[]) => mockGitStatus(...args) },
}))

vi.mock('@/composables/features/drawer/useSideDrawer', () => ({
  useSideDrawer: () => ({ open: vi.fn() }),
}))

/**
 * fake ResizeObserver：happy-dom 无布局引擎，virtua 依赖 RO 回调拿视口/条目尺寸。
 * 同步回填：滚动容器（scroll-stub，无 item 语义）报告 400px 视口，其余（条目）报告 24px。
 * 与真实浏览器行为等价的部分：窗口化计算（视口大小 / 条目尺寸）由真实 virtua 执行。
 * 两个 happy-dom 缺口需显式补齐（实测）：
 * - offsetParent 恒 undefined → virtua RO 回调 `if (i.offsetParent)` 全跳过（视口尺寸永远不更新）
 * - RO 本身存在但回调不触发 → 用同步回填的 fake RO
 */
const ITEM_H = 24
const VIEWPORT_H = 400
class FakeResizeObserver {
  private cb: ResizeObserverCallback
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb
  }
  observe(el: Element): void {
    queueMicrotask(() => {
      const isContainer = el.hasAttribute('data-reka-scroll-area-viewport')
      this.cb(
        [
          {
            target: el,
            contentRect: {
              height: isContainer ? VIEWPORT_H : ITEM_H,
              width: 300,
            } as DOMRectReadOnly,
          } as ResizeObserverEntry,
        ],
        this as unknown as ResizeObserver,
      )
    })
  }
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal('ResizeObserver', FakeResizeObserver)
// happy-dom offsetParent 恒 undefined（实测）——virtua RO 回调要求 truthy 才处理
Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
  get(this: HTMLElement) {
    return this.parentElement ?? document.body
  },
  configurable: true,
})

/** 大文件目录 fixture：big/ 下 1000 个文件（万级缩量：1000 行下窗口化逻辑等价可证，
 *  TEST-STRATEGY「新写测试判据」类型码 d——fixture 缩量，断言强度不变） */
function buildBigTree(): FileNode[] {
  return [
    {
      path: 'big',
      name: 'big',
      type: 'dir',
      children: Array.from({ length: 1000 }, (_, i) => ({
        path: `big/f${i}.ts`,
        name: `f${i}.ts`,
        type: 'file' as const,
      })),
    },
  ]
}

async function mountView(nodes: FileNode[]): Promise<ReturnType<typeof mount>> {
  mockFileTree.mockResolvedValueOnce(nodes)
  mockGitStatus.mockResolvedValueOnce({
    sessionId: 's1',
    isRepo: false,
    files: [],
    stagedCount: 0,
    unstagedCount: 0,
    stats: { add: 0, del: 0 },
    hasConflict: false,
  })
  const wrapper = mount(FileView, {
    props: { sessionId: 's1' },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}

/**
 * 等 virtua 窗口化链稳定：onMounted rAF（容器 RO 注册）→ fake RO queueMicrotask 回填
 * 尺寸 → 窗口计算 → item 挂载 → item RO 回填。happy-dom 下 nextTick 不冲刷 rAF/
 * microtask 链，需真实 macrotask 延时（实测 3×nextTick + 2×setTimeout(10ms) 足够）。
 */
async function flushVirtua(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await nextTick()
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** big/ 千行目录 mount + 展开单源（loaded 置位 → addExpanded → flush virtua）。 */
async function mountExpandedBigTree() {
  const wrapper = await mountView(buildBigTree())
  const store = useFileTreeStore()
  store.setNodeState('s1', 'big', { status: 'loaded' })
  store.addExpanded('s1', 'big')
  await flushVirtua()
  return { wrapper, store }
}

describe('FileView 真实 virtua 虚拟滚动（P-D7-1：千级可见行 DOM 行数远小于总行数）', () => {
  it('展开 1000 文件目录 → DOM 只挂载视口 ± 缓冲的行（< 200），远小于 1001 总行', async () => {
    const wrapper = await mountView(buildBigTree())
    // 展开 big/（useFileTree.expandNode：loaded 早退 → addExpanded → 派生视图产出 1001 行）
    const store = useFileTreeStore()
    store.setNodeState('s1', 'big', { status: 'loaded' })
    store.addExpanded('s1', 'big')
    await flushVirtua()

    // 真实 FileTreeRow 渲染（未 stub）——断言 DOM 中的实际行节点数。
    // 目录徽章（file-tree-dir-badge-*）2026-10-10 起目录恒渲染，前缀 ^="file-tree-dir-" 会同时
    // 命中徽章节点，行计数必须排除徽章。
    const dirRows = wrapper.findAll('[data-testid^="file-tree-dir-"]:not([data-testid*="-badge-"])')
    const fileRows = wrapper.findAll('[data-testid^="file-tree-file-"]')
    expect(dirRows.length).toBe(1) // big 目录行在 DOM
    expect(wrapper.findAll('[data-testid="file-tree-dir-badge-big"]').length).toBe(1) // 徽章恒渲染
    expect(fileRows.length).toBeGreaterThan(0) // 视口内至少渲染了若干文件行
    // P-D7-1 量化 bound：DOM 行数 < 200（总可见行 1001）
    expect(fileRows.length + dirRows.length).toBeLessThan(200)
    expect(fileRows.length + dirRows.length).toBeLessThan(1001)

    wrapper.unmount()
  })

  it('scrollRef 显式绑定生效：滚动 reka viewport → 窗口跟随移动（绑定错误时窗口不动，全量渲染形态）', async () => {
    const { wrapper, store } = await mountExpandedBigTree()

    // 绑定正确时 virtua 监听 reka viewport：滚动驱动窗口移动；曾因 parentElement 探测
    // 被 reka 内部 wrapper 隔断而监听落空——虚拟化静默失效（全量渲染）
    const viewport = wrapper.find('[data-reka-scroll-area-viewport]').element as HTMLElement
    const firstFileBefore = wrapper.find('[data-testid^="file-tree-file-"]').attributes('data-testid')

    viewport.scrollTop = 100 * ITEM_H
    viewport.dispatchEvent(new Event('scroll'))
    await flushVirtua()

    const firstFileAfter = wrapper.find('[data-testid^="file-tree-file-"]').attributes('data-testid')
    expect(firstFileAfter).toBeTruthy()
    expect(firstFileAfter).not.toBe(firstFileBefore) // 窗口已移过 ~100 行

    wrapper.unmount()
  })

  it('大数据量派生视图 + 虚拟滚动下过滤仍工作（命中后派生视图重算，DOM 行随派生视图收缩）', async () => {
    const { wrapper, store } = await mountExpandedBigTree()

    // 无匹配过滤 → 空态（派生视图 [] → file-empty）
    store.setFilter('zzz_no_match')
    await flushVirtua()
    expect(wrapper.find('[data-testid="file-empty"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid^="file-tree-file-"]').length).toBe(0)

    wrapper.unmount()
  })

  it('折叠后派生视图收缩（可见行 10001 → 1），DOM 行数跟随', async () => {
    const { wrapper, store } = await mountExpandedBigTree()
    expect(wrapper.findAll('[data-testid^="file-tree-file-"]').length).toBeGreaterThan(0)

    store.removeExpanded('s1', 'big')
    await flushVirtua()
    expect(wrapper.findAll('[data-testid^="file-tree-file-"]').length).toBe(0)
    expect(wrapper.find('[data-testid="file-tree-dir-big"]').exists()).toBe(true)

    wrapper.unmount()
  })
})

// ══════════ 来源节：lib/background-task-output（F22/G10 纯函数，消费方 = BackgroundTaskDetailPanel）══════════

describe('background-task-output', () => {
  it('剥离线内/跨类 ANSI CSI 与 OSC 序列（含 8-bit CSI \u009b / 8-bit OSC \u009d）', () => {
    expect(stripAnsiSequences('\u001b[32mok\u001b[0m')).toBe('ok')
    expect(stripAnsiSequences('a\u001b]0;title\u0007b')).toBe('ab')
    expect(stripAnsiSequences('\u009b31mred\u009b0m')).toBe('red')
    expect(stripAnsiSequences('a\u009d0;title\u0007b')).toBe('ab')
  })

  it('行分档：✓ success / FAIL·✗ danger / $ cmd / > dim / 汇总 sum / ^C·[ dim / 其余 plain', () => {
    expect(classifyBackgroundTaskOutputLine('\u2713 pass')).toBe('ok')
    expect(classifyBackgroundTaskOutputLine('  FAIL suite')).toBe('err')
    expect(classifyBackgroundTaskOutputLine('\u2717 bad')).toBe('err')
    expect(classifyBackgroundTaskOutputLine('$ pnpm test')).toBe('cmd')
    expect(classifyBackgroundTaskOutputLine('> hint')).toBe('dim')
    expect(classifyBackgroundTaskOutputLine('RUN v3')).toBe('sum')
    expect(classifyBackgroundTaskOutputLine('Test Files 1 passed')).toBe('sum')
    expect(classifyBackgroundTaskOutputLine('^C')).toBe('dim')
    expect(classifyBackgroundTaskOutputLine('[terminated]')).toBe('dim')
    expect(classifyBackgroundTaskOutputLine('plain')).toBe('plain')
  })

  it('逐行输出：先剥 ANSI 再按行分类，末尾换行保留空行', () => {
    const lines = backgroundTaskOutputLines('\u001b[32m\u2713 a\u001b[0m\nFAIL b\n')
    expect(lines).toEqual([
      { text: '\u2713 a', tone: 'ok' },
      { text: 'FAIL b', tone: 'err' },
      { text: '', tone: 'plain' },
    ])
  })

  it('空输出返回零行（面板空态占位可达）；非空含末尾无换行末行保留', () => {
    expect(backgroundTaskOutputLines('')).toEqual([])
    expect(backgroundTaskOutputLines('ok\nlast-no-newline').map((l) => l.text)).toEqual(['ok', 'last-no-newline'])
  })
})
