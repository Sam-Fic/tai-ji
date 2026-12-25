/**
 * [投递所有权内核 u3c / D10] useSidebarSessionActions.onForceQuitSession 队列回收编排测试。
 *
 * 设计 §3.4+ 接管归属表 + D10：forceQuit = 全量回收（abort **不**取消队列，仅 forceQuit
 * 触发 drain；用户逐条撤销走 ×/delivery.cancel）——成功后：
 *  - 行为 1（全量回收）：delivery.drain RPC 回收内核全部未送达条目（queued + 投递中），
 *    返回值即回收条目集（条目清空由 runtime 内核 + session.delivery 快照帧收敛）
 *  - 行为 2（草稿回收）：回收文本经 composer injection 一次性通道写回（target='current' +
 *    text 通道——消费端 insertTextAtCursor 光标插入，不覆盖既有草稿；多条按序 '\n\n' 拼接）
 *  - 行为 3（追加/不覆盖）：消费端组件层断言见 __tests__/panel/force-quit-draft-recovery-dom.test.ts
 *  - [F-U2] 累积追加（写入侧）：槽位是单值覆盖通道，回收写入前读槽位现状 '\n\n' 追加，
 *    防「forceQuit 后、restore 前」窗口内其他注入（drawer / 另一 session forceQuit）覆盖
 *    丢失已宣称收回的文本；槽位无 text 时行为不变（FQ-1 锁定）
 *  - 提示：toast「N 条排队消息已收回草稿」（N=0 不提示）；drain 失败必须出声（FQ-7）
 *  - [u5a] 前身配套 [session-dead G1] 的 core clearQueueState（清 pi queue_update 快照）已退役：
 *    queueStates 分区与读写 API 随投递所有权内核删除，forceQuit 不再有快照可清——pi 槽位滞留
 *    由下方 drain 回收，队列区展示随 session.delivery 快照帧收敛
 *  - 挂点分型（设计 D4）：仅用户显式强制退出入口编排回收；forceQuit RPC 失败（error envelope）
 *    不回收不提示（保持既有 toastError）
 *
 * [HISTORICAL] 前身（session-dead D3）：本地 compactQueue.drain + clearDeferFlushRetryTimer
 * （1s 重投 timer + 熔断计数）——本地队列与重投 timer 已随投递所有权内核整体退役，回收对象
 * 改为内核条目（drain RPC）。
 *
 * 环境：真 composerInjectionStore 单例（断言范围），mock useChat（编排接线）+ '@/api/domains/delivery'
 * （drain RPC）+ '@/api'（forceQuit RPC）+ toast（捕获提示）
 * + 侧栏外围 store（对齐 __tests__/helpers/sidebar-mount.ts 封装的 Sidebar 挂载范式降级，
 * 载体 sidebar-mount-bundle.test.ts）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/sidebar/force-quit-queue-recovery.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

const apiMock = vi.hoisted(() => ({
  forceQuit: vi.fn().mockResolvedValue(undefined),
}))
const deliveryMock = vi.hoisted(() => ({
  drainDelivery: vi.fn(),
}))
const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}))

vi.mock('@/api', () => ({
  session: { forceQuit: apiMock.forceQuit },
}))
vi.mock('@/api/domains/delivery', () => ({
  delivery: deliveryMock,
}))
vi.mock('@/composables/features/chat/useChat', () => ({
  useChat: () => ({ abort: vi.fn() }),
}))
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ error: toastMocks.error, info: toastMocks.info, warning: toastMocks.warning }),
}))
vi.mock('@/composables/features/search/useSearchModalDeps', () => ({
  useSearchModalDeps: () => ({}),
}))
vi.mock('@/composables/features/drawer/useSideDrawer', () => ({
  useSideDrawer: () => ({ open: vi.fn() }),
}))
vi.mock('@/stores/session', () => ({
  useSessionStore: () => ({ list: [], active: undefined, applySnapshot: vi.fn() }),
}))
vi.mock('@/stores/subagent', () => ({
  useSubagentStore: () => ({ loadSubagents: vi.fn() }),
}))
vi.mock('@/stores/workflow-next', () => ({
  useWorkflowNextStore: () => ({ refresh: vi.fn(), runsOf: () => ({ value: [] }), clearSession: vi.fn() }),
}))

import { useSidebarSessionActions } from '@/composables/features/sidebar/useSidebarSessionActions'
import { composerInjectionStore } from '@/composables/panel/composer-injection-store'

/** Host 组件：setup 内实例化被测 composable（useI18n 需组件上下文） */
function mountActionsHost(): { actions: ReturnType<typeof useSidebarSessionActions>; unmount: () => void } {
  let captured: ReturnType<typeof useSidebarSessionActions> | undefined
  const Host = defineComponent({
    setup() {
      captured = useSidebarSessionActions({
        selectSession: vi.fn().mockResolvedValue(undefined),
        restoreSession: vi.fn().mockResolvedValue(undefined),
        newSession: vi.fn().mockResolvedValue(null),
        loadSessions: vi.fn(),
        renameSession: vi.fn().mockResolvedValue(undefined),
        deleteSession: vi.fn().mockResolvedValue(undefined),
        deleteFolder: vi.fn().mockResolvedValue({ failed: [] }),
        assignSessionToProject: vi.fn().mockResolvedValue(undefined),
        renameOpen: ref(false),
        targetSessionId: ref(''),
      })
      return () => null
    },
  })
  const wrapper = mount(Host)
  return { actions: captured!, unmount: () => wrapper.unmount() }
}

const wrappers: Array<{ unmount: () => void }> = []

/** drain reply 工厂（发送序条目） */
function drainReply(sessionId: string, contents: string[]): {
  sessionId: string
  entries: Array<{ messageId: string; content: string }>
} {
  return {
    sessionId,
    entries: contents.map((content, i) => ({ messageId: `u-${i}`, content })),
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  apiMock.forceQuit.mockResolvedValue(undefined)
  deliveryMock.drainDelivery.mockResolvedValue(drainReply('s1', []))
  composerInjectionStore.clearInjection()
})

afterEach(() => {
  wrappers.splice(0).forEach((w) => w.unmount())
})

describe('onForceQuitSession 队列回收编排（投递所有权内核 u3c / D10）', () => {
  it('FQ-1: 成功后 drain 全量回收 + 草稿回收（按序拼接）+ 清 pi 快照 + 提示 N 条', async () => {
    deliveryMock.drainDelivery.mockResolvedValue(drainReply('s1', ['第一条排队消息', '第二条排队消息']))
    const { actions, unmount } = mountActionsHost()
    wrappers.push({ unmount })

    await actions.onForceQuitSession('s1')

    expect(apiMock.forceQuit).toHaveBeenCalledWith('s1')
    // 行为 1：内核全量回收（forceQuit 后调用，条目文本来自 reply）
    expect(deliveryMock.drainDelivery).toHaveBeenCalledWith('s1')
    // 行为 2：草稿回收——注入槽位按序拼接文本（消费端光标插入 = 追加语义，见 DOM 测试）
    expect(composerInjectionStore.pendingInjection.value).toMatchObject({
      target: 'current',
      sessionId: 's1',
      text: '第一条排队消息\n\n第二条排队消息',
    })
    // 提示：「N 条排队消息已收回草稿」（全局 i18n setup 按 zh-CN 渲染）
    expect(toastMocks.info).toHaveBeenCalledTimes(1)
    expect(toastMocks.info).toHaveBeenCalledWith('2 条排队消息已收回草稿')
  })

  it('FQ-2: forceQuit RPC 失败 → toastError、不 drain 不回收（挂点分型：失败保持现状语义）', async () => {
    apiMock.forceQuit.mockRejectedValueOnce(new Error('rpc down'))
    const { actions, unmount } = mountActionsHost()
    wrappers.push({ unmount })

    await actions.onForceQuitSession('s1')

    expect(toastMocks.error).toHaveBeenCalledWith('强制退出失败：rpc down')
    expect(deliveryMock.drainDelivery).not.toHaveBeenCalled()
    expect(composerInjectionStore.pendingInjection.value).toBeNull()
    expect(toastMocks.info).not.toHaveBeenCalled()
  })

  it('FQ-3: 空队列成功 → drain 照常执行，无注入无提示（N=0 不提示）', async () => {
    const { actions, unmount } = mountActionsHost()
    wrappers.push({ unmount })

    await actions.onForceQuitSession('s1')

    expect(apiMock.forceQuit).toHaveBeenCalledWith('s1')
    expect(deliveryMock.drainDelivery).toHaveBeenCalledWith('s1')
    expect(composerInjectionStore.pendingInjection.value).toBeNull()
    expect(toastMocks.info).not.toHaveBeenCalled()
  })

  it('FQ-4: 条目全为空白文本 → toastError(空内容未能收回)，不注入空串、不发成功提示', async () => {
    deliveryMock.drainDelivery.mockResolvedValue(drainReply('s1', ['   ']))
    const { actions, unmount } = mountActionsHost()
    wrappers.push({ unmount })

    await actions.onForceQuitSession('s1')

    expect(deliveryMock.drainDelivery).toHaveBeenCalledWith('s1')
    expect(composerInjectionStore.pendingInjection.value).toBeNull()
    // 空内容条目计入失败出声（forceQuitQueueRecoverEmpty = '{count} 条排队条目内容为空，
    // 未能收回草稿'）：内核条目已 drain 不可再生，静默 = 消息丢失形态
    expect(toastMocks.error).toHaveBeenCalledWith('1 条排队条目内容为空，未能收回草稿')
    expect(toastMocks.info).not.toHaveBeenCalled()
  })

  it('FQ-5 [F-U2]: 连续两次 forceQuit（不同 session）→ 槽位两批文本 \\n\\n 连接，前一批不丢失', async () => {
    deliveryMock.drainDelivery.mockResolvedValueOnce(drainReply('s1', ['第一批回收文本']))
    const { actions, unmount } = mountActionsHost()
    wrappers.push({ unmount })

    await actions.onForceQuitSession('s1')
    expect(composerInjectionStore.pendingInjection.value).toMatchObject({
      target: 'current',
      sessionId: 's1',
      text: '第一批回收文本',
    })

    // 第一批尚未被消费（槽位滞留）时，另一 session 也 forceQuit——覆盖语义下第一批会丢失
    deliveryMock.drainDelivery.mockResolvedValueOnce(drainReply('s2', ['第二批回收文本']))
    await actions.onForceQuitSession('s2')

    // 累积追加：两批文本 '\n\n' 连接，无丢失（目标路由 sessionId 随最后一批写入）
    expect(composerInjectionStore.pendingInjection.value).toMatchObject({
      target: 'current',
      sessionId: 's2',
      text: '第一批回收文本\n\n第二批回收文本',
    })
  })

  it('FQ-6 [F-U2]: 槽位已有未消费 text 注入时单次 forceQuit → 追加而非覆盖；槽位为空时行为不变（FQ-1）', async () => {
    // 预置一笔未消费注入（模拟其他来源的纯文本注入滞留槽位）
    composerInjectionStore.requestInjection({ target: 'current', sessionId: 's1', text: '槽位既有文本' })
    deliveryMock.drainDelivery.mockResolvedValue(drainReply('s1', ['回收文本']))
    const { actions, unmount } = mountActionsHost()
    wrappers.push({ unmount })

    await actions.onForceQuitSession('s1')

    expect(composerInjectionStore.pendingInjection.value).toMatchObject({
      target: 'current',
      sessionId: 's1',
      text: '槽位既有文本\n\n回收文本',
    })
  })

  it('FQ-7: drain RPC 失败 → toastError 出声（回收文本不可再生，不静默丢）', async () => {
    deliveryMock.drainDelivery.mockRejectedValueOnce(new Error('pi dead'))
    const { actions, unmount } = mountActionsHost()
    wrappers.push({ unmount })

    await actions.onForceQuitSession('s1')

    // forceQuit 本体已成功（pi 已退出），但回收失败必须可见（§3.4 错误可操作原则）
    expect(apiMock.forceQuit).toHaveBeenCalledWith('s1')
    expect(deliveryMock.drainDelivery).toHaveBeenCalledWith('s1')
    expect(toastMocks.error).toHaveBeenCalledWith('排队消息回收失败：pi dead')
    expect(toastMocks.info).not.toHaveBeenCalled()
  })
})
