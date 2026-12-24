// 机械合并产物（源文件见节横幅）；源 = test/domains-bundle.test.ts（occupancy-runtime 节）。

import { createEmptyOutboxState, type OutboxState } from '@zhushanwen/session-delivery'
import type { ServerMessage } from '@taiji/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushDelivery } from '../../../../test/helpers/flush-delivery.js'
import type { IEventAdapter } from '../../../interfaces.js'
import { RpcTimeoutError } from '../../../utils/errors.js'
import { MessageBus, type IMessageBus } from '../../message-bus/message-bus.js'
import type { IConfigStore } from '../../ports/config.js'
import { type IPiEngine, type IProcessManager } from '../../ports/pi-engine.js'
import type { ISessionStore } from '../../ports/session.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import { EventInterpreter, applySessionOccupancyTransition } from '../event-interpreter.js'
import { MessageDispatcher } from '../message-dispatcher.js'
import type { SyncOutboxStorage } from '../outbox-store.js'
import { createSessionDeliveryRegistry } from '../session-delivery-registry.js'
import { type IDispatcherSessionOps, type ILifecycleSessionOps, type ISessionRegisterDeps } from '../session-internal.js'
import { SessionLifecycle } from '../session-lifecycle.js'
import { SessionOccupancyTransition, type IManagedSessionView, type SessionOccupancy } from '../types.js'

/** 有状态内存 outbox store 替身（SessionDeliveryDeps 必需项；save 后 load 回读同态）。 */
function memOutboxStore(): SyncOutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}

function makeMockSession(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: 's1',
    cwd: '/test',
    label: 'test',
    modelId: 'm1',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    inputTokens: 0,
        bashRunToken: undefined,
    ...overrides,
  }
}


/** 测试视图占用写一律经转移原语（fixture 直写禁令；publish 传 null 不广播）。范式先例：src/transport/session-manager-send-queue.test.ts setBusy。 */
function driveOccupancy(
  session: IManagedSessionView,
  ...transitions: SessionOccupancyTransition[]
): IManagedSessionView {
  for (const t of transitions) applySessionOccupancyTransition(session, null, t)
  return session
}


/** 从 publish 调用记录里抽取全部 occupancy 帧的 payload（帧序）。 */
function occupancyFrames(publish: ReturnType<typeof vi.fn>): Array<SessionOccupancy & { sessionId: string }> {
  return publish.mock.calls
    .map((c: unknown[]) => (c[1] as ServerMessage))
    .filter((m) => m.type === 'session.occupancy')
    .map((m) => m.payload as SessionOccupancy & { sessionId: string })
}


function frameTypes(publish: ReturnType<typeof vi.fn>): string[] {
  return publish.mock.calls.map((c: unknown[]) => (c[1] as ServerMessage).type)
}

describe('event-adapter-bundle', () => {
describe('occupancy-runtime', () => {
// ── Part A：occupancy 写原语（幂等合并 + 去重，经转移原语驱动） ────
// [u3b 挂点迁移] 原直调 updateSessionOccupancy（现为原语内部机制）的用例等价改写为经
// applySessionOccupancyTransition 驱动——合并/去重/兜底/null-safe 语义由原语内部复用同一
// 机制，断言点不变；细粒度逐行派生断言见 test/session-occupancy-transition.test.ts（u2）。

describe('occupancy 写原语（经转移原语驱动）', () => {
  let publish: ReturnType<typeof vi.fn<(sessionId: string, msg: ServerMessage) => void>>
  let session: IManagedSessionView

  beforeEach(() => {
    publish = vi.fn<(sessionId: string, msg: ServerMessage) => void>()
    session = makeMockSession()
  })

  it('写入目标值并广播全量四维帧（payload 与 shared protocol 形状一致）', () => {
    applySessionOccupancyTransition(session, { publish }, 'dispatching')
    expect(session.occupancy).toEqual({ turn: 'dispatching', compacting: false, bash: false, handingOff: false })
    expect(publish).toHaveBeenCalledTimes(1)
    const msg = publish.mock.calls[0][1] as ServerMessage
    expect(msg.type).toBe('session.occupancy')
    expect(msg.payload).toEqual({ sessionId: 's1', turn: 'dispatching', compacting: false, bash: false, handingOff: false })
  })

  it('值未变化时不重复广播（④）：重复写同值零帧，跨维度变化才发帧', () => {
    applySessionOccupancyTransition(session, { publish }, 'generating')
    applySessionOccupancyTransition(session, { publish }, 'generating') // 重复
    expect(occupancyFrames(publish)).toHaveLength(1)
    applySessionOccupancyTransition(session, { publish }, 'bash-start') // 跨维度（bash）
    applySessionOccupancyTransition(session, { publish }, 'bash-start') // 重复
    const frames = occupancyFrames(publish)
    expect(frames).toHaveLength(2)
    expect(frames[1]).toMatchObject({ turn: 'generating', bash: true }) // 全量四维合并
  })

  it('幂等写（②）：乱序/回退事件直写目标值不产生中间态', () => {
    // settling 中再收 turn-end（乱序重复）→ 仍 settling；agent-settled 迟到 → idle
    applySessionOccupancyTransition(session, { publish }, 'settling')
    applySessionOccupancyTransition(session, { publish }, 'settling')
    applySessionOccupancyTransition(session, { publish }, 'idle')
    expect(session.occupancy?.turn).toBe('idle')
    // retry/followUp 续跑：settling 中收到 turn-start（正常应不可能，幂等写直接落 generating）
    applySessionOccupancyTransition(session, { publish }, 'generating')
    expect(session.occupancy?.turn).toBe('generating')
  })

  it('occupancy 字段缺省（undefined）按 idle 兜底合并（存量 mock/构造点零改动）', () => {
    expect(session.occupancy).toBeUndefined()
    applySessionOccupancyTransition(session, { publish }, 'compacting-start')
    expect(session.occupancy).toEqual({ turn: 'idle', compacting: true, bash: false, handingOff: false })
  })

  it('publish 未注入（null/undefined）时状态照写、广播跳过（null-safe）', () => {
    expect(() => applySessionOccupancyTransition(session, undefined, 'dispatching')).not.toThrow()
    expect(session.occupancy?.turn).toBe('dispatching')
    expect(() => applySessionOccupancyTransition(session, null, 'generating')).not.toThrow()
    expect(session.occupancy?.turn).toBe('generating')
  })
})
// ── Part B：interpreter 挂点 #2-#6（成功路径）────────────────────

describe('EventInterpreter occupancy 挂点（#2-#6）', () => {
  let sent: ServerMessage[]
  let send: (msg: ServerMessage) => void
  // [u3b 挂点迁移] 回调传封闭转移枚举值（D2），合并/派生在原语内——断言转移类型而非 patch。
  let onOccupancyTransition: ReturnType<typeof vi.fn<(transition: SessionOccupancyTransition) => void>>

  beforeEach(() => {
    sent = []
    send = (msg) => { sent.push(msg) }
    onOccupancyTransition = vi.fn<(transition: SessionOccupancyTransition) => void>()
  })

  const makeInterpreter = () => new EventInterpreter('s1', { send, onOccupancyTransition })

  it('#2 turn-start → generating', () => {
    makeInterpreter().interpret([{ kind: 'turn-start', messageId: 'm1' }])
    expect(onOccupancyTransition).toHaveBeenCalledWith('generating')
  })

  it('#3 turn-end → settling（onTurnFinalize 同点）', () => {
    makeInterpreter().interpret([{
      kind: 'turn-end',
      message: { type: 'message.complete', payload: { sessionId: 's1', stopReason: 'end_turn' } } as ServerMessage,
      stopReason: 'end_turn',
    }])
    expect(onOccupancyTransition).toHaveBeenCalledWith('settling')
  })

  it('#3 兜底：turn-end handler 早段抛错（send 抛）仍写 settling（interpret per-event catch）', () => {
    const throwingSend = vi.fn(() => { throw new Error('ws down') })
    const onTurnFinalize = vi.fn()
    const interpreter = new EventInterpreter('s1', {
      send: throwingSend,
      onTurnFinalize,
      onOccupancyTransition,
    })
    expect(() => interpreter.interpret([{
      kind: 'turn-end',
      message: { type: 'message.complete', payload: { sessionId: 's1' } } as ServerMessage,
    }])).not.toThrow()
    expect(onTurnFinalize).toHaveBeenCalledTimes(1)
    expect(onOccupancyTransition).toHaveBeenCalledWith('settling')
  })

  it('#4 agent-settled → idle', () => {
    makeInterpreter().interpret([{ kind: 'agent-settled' }])
    expect(onOccupancyTransition).toHaveBeenCalledWith('idle')
  })

  it('#5 compaction-start → compacting-start；⑤ session.compacting 帧保留', () => {
    makeInterpreter().interpret([{ kind: 'compaction-start', reason: 'manual' }])
    expect(onOccupancyTransition).toHaveBeenCalledWith('compacting-start')
    expect(sent.map((m) => m.type)).toContain('session.compacting')
  })

  it('#6 compaction-end 三路复位 → compacting-end；⑤ session.compacted 帧保留', () => {
    const interpreter = makeInterpreter()
    // aborted 路（无 errorMessage 真值）
    interpreter.interpret([{ kind: 'compaction-end', reason: 'manual', aborted: true }])
    expect(onOccupancyTransition).toHaveBeenCalledWith('compacting-end')
    expect(sent.map((m) => m.type)).toContain('session.compacted')
    // failed 路（errorMessage 真值）同样复位
    sent = []
    onOccupancyTransition.mockClear()
    interpreter.interpret([{ kind: 'compaction-end', reason: 'manual', aborted: false, errorMessage: 'boom' }])
    expect(onOccupancyTransition).toHaveBeenCalledWith('compacting-end')
    expect(sent.map((m) => m.type)).toContain('session.compacted')
  })

  it('真实接线形态：onOccupancyTransition → applySessionOccupancyTransition，端到端帧序与最终四维正确（含乱序重复）', () => {
    const publish = vi.fn()
    const session = makeMockSession()
    const interpreter = new EventInterpreter('s1', {
      send,
      onOccupancyTransition: (transition) => applySessionOccupancyTransition(session, { publish }, transition),
    })
    const complete = { type: 'message.complete', payload: { sessionId: 's1' } } as ServerMessage
    interpreter.interpret([
      { kind: 'turn-start', messageId: 'm1' },
      { kind: 'turn-end', message: complete, stopReason: 'end_turn' },
      { kind: 'turn-end', message: complete, stopReason: 'end_turn' }, // 重复 turn-end（乱序）
      { kind: 'agent-settled' },
    ])
    const frames = occupancyFrames(publish)
    expect(frames.map((f) => f.turn)).toEqual(['generating', 'settling', 'idle']) // 重复 settling 去重为一帧
    expect(session.occupancy).toEqual({ turn: 'idle', compacting: false, bash: false, handingOff: false })
  })
})
// ── Part C：dispatcher 挂点 #1/#7/#8/#9/#10/#11（含失败路径）─────

describe('MessageDispatcher occupancy 挂点', () => {
  // [u2 投递所有权内核] 出厂交接 async 链持有的 500ms 持有轮询 timer 在用例间清理
  let cleanupRegistry: (() => void) | undefined

  afterEach(() => {
    cleanupRegistry?.()
    cleanupRegistry = undefined
  })

  function makeDispatcher(opts: {
    session?: IManagedSessionView
    promptError?: Error
    abortBehavior?: 'ok' | 'error' | 'rpc-timeout'
    bashBehavior?: 'ok' | 'error'
  } = {}) {
    const session = opts.session ?? makeMockSession()
    /** 时序记录（D-18：受理先于置位的帧序断言用）。 */
    const seq: string[] = []
    const promptFn = opts.promptError
      ? vi.fn(async () => { seq.push('prompt'); throw opts.promptError! })
      : vi.fn(async () => { seq.push('prompt'); return {} as unknown as Awaited<ReturnType<IPiEngine['prompt']>> })
    const bashFn = opts.bashBehavior === 'error'
      ? vi.fn(async () => { throw new Error('bash transport exploded') })
      : vi.fn(async () => ({ output: 'ok', exitCode: 0, cancelled: false, truncated: false }))
    const abortFn = opts.abortBehavior === 'rpc-timeout'
      ? vi.fn(async () => { throw new RpcTimeoutError('abort', 60000) })
      : opts.abortBehavior === 'error'
        ? vi.fn(async () => { throw new Error('EPIPE') })
        : vi.fn(async () => {})
    const client = {
      prompt: promptFn, bash: bashFn, abort: abortFn,
      abortBash: vi.fn(async () => {}), steer: vi.fn(async () => {}), followUp: vi.fn(async () => {}),
      // touchActivity：sendPrompt 入口同步 touch（idle-pi-reclamation D6-1）——fake 补齐接口成员
      touchActivity: vi.fn(),
    } as unknown as IPiEngine

    const svc: IDispatcherSessionOps = {
      ensureActive: vi.fn(async () => client),
      getSessionByClient: vi.fn(() => session),
      persistSessionOutcome: vi.fn(),
      clearSessionOutcome: vi.fn(),
      getSession: vi.fn(() => session),
      removeSessionEntry: vi.fn(),
      detachSession: vi.fn(),
    }
    const pm = {
      getClient: vi.fn(() => client),
      destroySession: vi.fn(async () => {}),
    } as unknown as IProcessManager
    const workspace = { record: vi.fn() } as unknown as WorkspaceService
    const publish = vi.fn((_sid: string, msg: ServerMessage) => { seq.push(`frame:${msg.type}`) })
    // [u2 投递所有权内核] 出站交接经内核适配层（dispatcher 只提交；交接异步）——fixture 按真实
    // 装配接内核（session 视图 / ensureActive / workspace.record与组合根同源）
    const registry = createSessionDeliveryRegistry({
      getSession: (sid) => svc.getSession(sid),
      ensureActive: svc.ensureActive as (sid: string) => Promise<IPiEngine>,
      subscribeAgentSettled: () => () => {},
      recordWorkspace: (cwd) => workspace.record(cwd),
      getMessageBus: () => ({ publish } as unknown as IMessageBus),
      outboxStore: memOutboxStore(),
    })
    cleanupRegistry = () => registry.disposeAll()
    const dispatcher = new MessageDispatcher(svc, pm, workspace, { publish } as unknown as IMessageBus)
    dispatcher.setDeliveryRegistry(registry)
    return { dispatcher, session, svc, pm, publish, promptFn, bashFn, abortFn, client, seq, registry }
  }

  it('#1 sendMessage 受理后 → turn=dispatching（[RT-4#10] occupancy 置位先于 prompt）', async () => {
    const { dispatcher, publish, promptFn, seq } = makeDispatcher()
    await dispatcher.sendMessage('s1', 'hello')
    await flushDelivery()
    expect(promptFn).toHaveBeenCalled()
    const frames = occupancyFrames(publish)
    expect(frames).toEqual([{ sessionId: 's1', turn: 'dispatching', compacting: false, bash: false, handingOff: false }])
    // 帧序（[RT-4#10] 合并收尾）：occupancy 置位先于 prompt——RPC 往返窗内对预检/回收豁免
    // 不再呈 idle；lastActiveAt/子代理记账侧（D-18「成功才显示 working」）仍在 prompt
    // 受理成功后（markSessionActive 尾置，occupancy 同值转移去重不二播）
    expect(seq.indexOf('prompt')).toBeGreaterThanOrEqual(0)
    expect(seq.indexOf('frame:session.occupancy')).toBeLessThan(seq.indexOf('prompt'))
  })

  it('#1 busy（generating）不再预检拒绝：零 send.rejected + 按 lane=steer 承接投递（D5 排队取代拒绝）', async () => {
    const { dispatcher, publish, promptFn, registry } = makeDispatcher({
      session: driveOccupancy(makeMockSession(), 'generating'),
    })
    await dispatcher.sendMessage('s1', 'hello')
    await flushDelivery()
    // 退役路径：原「预检拒绝（busy）不写 dispatching + 广播 send.rejected」——排队取代拒绝（D5）
    expect(frameTypes(publish)).not.toContain('send.rejected')
    // 迁移侧：内核按 lane=steer 即时投递（turn 边界注入 pi 队列），条目不丢
    expect(promptFn).toHaveBeenCalledTimes(1)
    expect((promptFn.mock.calls[0] as unknown[])[2]).toBe('steer')
    expect(registry.entries('s1')?.active[0]).toMatchObject({ lane: 'steer' })
    // [D3① pi1-disposition-chat-flow] 生成中出站不写 occupancy：置位前置 idle 门（保持
    // generating 不覆盖，原回合脉冲全程不错乱）——旧「受理后 dispatching 帧取代零帧」
    // 断言随 idle 门退役；occupancy 归 turn-start / agent_settled 事件驱动
    expect(occupancyFrames(publish)).toEqual([])
  })

  it('#8a prompt 撞 compacting 拒绝（TOCTOU）→ 零拒绝帧/零错误气泡 + 条目留守 queued（D6 持有等 compaction_end）', async () => {
    const { dispatcher, publish, registry, session } = makeDispatcher({
      promptError: new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.'),
    })
    const result = await dispatcher.sendMessage('s1', 'hello')
    await flushDelivery()
    expect(result.blocked).toBe(false)
    // 退役路径：send.rejected 广播（排队取代拒绝，D5）
    expect(frameTypes(publish)).not.toContain('send.rejected')
    expect(frameTypes(publish)).not.toContain('message.error') // busy 类拒绝不进错误气泡
    // 迁移侧（§3.4 错误规格表「压缩中 direct 投递撞 Cannot submit...」行）：条目留守
    // （compaction_end 后再投——持有而非失败/丢弃，D6 适配器 catch 面处置）；条目状态
    // 词表 = outbox pending（消息域收敛口径）
    expect(registry.entries('s1')?.active[0]).toMatchObject({ state: 'pending' })
    // 帧序（[RT-4#10] 合并收尾）：投递路径起始写 dispatching → busy 类拒绝在 registry
    // promptAwaitingCompaction（classifyBusyRejection 分型）内复位 idle + 置
    // piCompactingBlocked（持有等 compaction_end）——显式收尾帧序列，而非旧的「零帧」
    expect(occupancyFrames(publish)).toEqual([
      { sessionId: 's1', turn: 'dispatching', compacting: false, bash: false, handingOff: false },
      { sessionId: 's1', turn: 'idle', compacting: false, bash: false, handingOff: false },
    ])
    // 原断言意图保留（防卡 dispatching）：终态 turn 不得停留 dispatching
    expect(session.occupancy?.turn ?? 'idle').not.toBe('dispatching')
  })

  it('#8b prompt 抛非 busy 错（auth 失败）→ 零 message.error（首败上报改道 send envelope）+ 零 dispatching 置位（D-18）', async () => {
    const { dispatcher, publish, session } = makeDispatcher({ promptError: new Error('auth failed') })
    const result = await dispatcher.sendMessage('s1', 'hello')
    await flushDelivery()
    // 受理口径（D9⑤）：提交成功返回；消息域收敛后出站首败 = 承诺保留 outbox（lastError
    // 落档）+ 启动校验同 id 重投，上报面 = send RPC envelope，不走 message.error 广播
    expect(result.blocked).toBe(false)
    expect(frameTypes(publish)).not.toContain('message.error')
    // 帧序（[RT-4#10] 合并收尾）：投递路径起始写 dispatching → 非 busy 真失败由投递路径 catch 面
    // 收敛回 idle（不卡 dispatching）；原断言意图保留：终态不得停留 dispatching
    expect(occupancyFrames(publish)).toEqual([
      { sessionId: 's1', turn: 'dispatching', compacting: false, bash: false, handingOff: false },
      { sessionId: 's1', turn: 'idle', compacting: false, bash: false, handingOff: false },
    ])
    expect(session.occupancy?.turn ?? 'idle').not.toBe('dispatching')
  })

  it('#9a abort 成功 → turn=idle；重复 abort 第二次零 occupancy 帧（④ 无变化不重复广播）', async () => {
    // 真实 abort 场景 = 生成中（occupancy generating）；pi 卡死时 agent_settled 不到达，
    // abort 是唯一复位来源（#9 失败路径语义）。
    const { dispatcher, publish } = makeDispatcher({
      session: driveOccupancy(makeMockSession(), 'generating'),
    })
    await dispatcher.abort('s1')
    expect(frameTypes(publish)).toContain('message.complete')
    expect(occupancyFrames(publish)).toEqual([{ sessionId: 's1', turn: 'idle', compacting: false, bash: false, handingOff: false }])
    await dispatcher.abort('s1') // 重复 abort：idle→idle 幂等，零帧
    expect(occupancyFrames(publish)).toHaveLength(1)
  })

  it('#9b abort RPC 失败（非超时）→ 兜底复位 turn=idle（pi 卡死 agent_settled 不到达）', async () => {
    const { dispatcher, publish } = makeDispatcher({
      session: driveOccupancy(makeMockSession(), 'generating'),
      abortBehavior: 'error',
    })
    await dispatcher.abort('s1')
    expect(frameTypes(publish)).toContain('message.error')
    expect(occupancyFrames(publish)).toEqual([{ sessionId: 's1', turn: 'idle', compacting: false, bash: false, handingOff: false }])
  })

  it('#10 forceQuit → 全复位帧 + session.exited 保留（占用中 pi 死亡链路）', async () => {
    const { dispatcher, publish } = makeDispatcher({
      // settling + compacting=true 双维前置：settling 归 turn 机器，compacting 归布尔维 patch。
      session: driveOccupancy(makeMockSession(), 'settling', 'compacting-start'),
    })
    await dispatcher.forceQuit('s1')
    const frames = occupancyFrames(publish)
    expect(frames).toEqual([{ sessionId: 's1', turn: 'idle', compacting: false, bash: false, handingOff: false }])
    expect(frameTypes(publish)).toContain('session.exited')
  })

  it('#7 sendBash 置位/复位：bash=true 帧 → bash=false 帧（finally 全路径）', async () => {
    const { dispatcher, publish } = makeDispatcher()
    await dispatcher.sendBash('s1', 'ls')
    const frames = occupancyFrames(publish)
    expect(frames).toEqual([
      { sessionId: 's1', turn: 'idle', compacting: false, bash: true, handingOff: false },
      { sessionId: 's1', turn: 'idle', compacting: false, bash: false, handingOff: false },
    ])
  })

  it('#7 失败路径：bash transport 抛错 → finally 仍复位 bash=false（⑤ bashResult/message.error 保留）', async () => {
    const { dispatcher, publish } = makeDispatcher({ bashBehavior: 'error' })
    const result = await dispatcher.sendBash('s1', 'bad')
    expect(result.status).toBe('settled') // 已执行并收尾（回执携带执行状态）
    const frames = occupancyFrames(publish)
    expect(frames.at(-1)).toMatchObject({ bash: false })
    expect(frameTypes(publish)).toContain('message.bashResult')
    expect(frameTypes(publish)).toContain('message.error')
  })

  it('#7 streaming 并存：isGenerating 期间 bash 结果入待落列，occupancy 仍 bash=true→false（turn 不受影响）', async () => {
    const { dispatcher, publish, session } = makeDispatcher({
      session: driveOccupancy(makeMockSession(), 'generating'),
    })
    await dispatcher.sendBash('s1', 'ls')
    expect(session.pendingBashResults).toHaveLength(1) // 双分支延迟保留（存量）
    const frames = occupancyFrames(publish)
    expect(frames.map((f) => f.bash)).toEqual([true, false])
    expect(frames.every((f) => f.turn === 'generating')).toBe(true) // turn 维度不被 bash 挂点改写
  })

  it('#11 abortBash → bash=false（成败皆兜底，bashAborted 兜底终态帧保留）', async () => {
    const { dispatcher, publish } = makeDispatcher({
      // bash=true 前置：布尔维 patch（'bash-start' 不动 turn 维，turn 保持 idle）。
      session: driveOccupancy(makeMockSession({ bashRunToken: 'bash_1_abc' }), 'bash-start'),
    })
    await dispatcher.abortBash('s1')
    const frames = occupancyFrames(publish)
    expect(frames).toEqual([{ sessionId: 's1', turn: 'idle', compacting: false, bash: false, handingOff: false }])
    expect(frameTypes(publish)).toContain('message.bashAborted')
  })

  // [C2 /compact 后台化] #6 兜底用例随 dispatcher.compact 同步链退役：compacting 置位/复位
  // 的预检原子化与 finally 兜底复位编排已删，occupancy.compacting 由 interpreter 从 pi
  // compaction_start/end 事件唯一驱动（#5/#6 挂点）。

  it('messageBus 未注入 → 挂点 no-op 不抛（null-safety，存量语义：状态照写、广播跳过）', async () => {
    const session = makeMockSession()
    const client = {
      prompt: vi.fn(async () => ({})),
      abort: vi.fn(async () => {}),
      // touchActivity：sendPrompt 入口同步 touch（idle-pi-reclamation D6-1）——fake 补齐接口成员
      touchActivity: vi.fn(),
    } as unknown as IPiEngine
    const svc: IDispatcherSessionOps = {
      ensureActive: vi.fn(async () => client),
      getSessionByClient: vi.fn(() => session),
      persistSessionOutcome: vi.fn(),
      clearSessionOutcome: vi.fn(),
      getSession: vi.fn(() => session),
      removeSessionEntry: vi.fn(),
      detachSession: vi.fn(),
    }
    const workspace = { record: vi.fn() } as unknown as WorkspaceService
    // [u2] 内核装配（bus 缺省 → 广播跳过、occupancy 状态照写——原语 publish=null 分支）
    const registry = createSessionDeliveryRegistry({
      getSession: (sid) => svc.getSession(sid),
      ensureActive: svc.ensureActive as (sid: string) => Promise<IPiEngine>,
      subscribeAgentSettled: () => () => {},
      recordWorkspace: (cwd) => workspace.record(cwd),
      getMessageBus: () => null,
      outboxStore: memOutboxStore(),
    })
    cleanupRegistry = () => registry.disposeAll()
    const dispatcher = new MessageDispatcher(svc, { getClient: vi.fn(() => client) } as unknown as IProcessManager, workspace, undefined)
    dispatcher.setDeliveryRegistry(registry)
    await dispatcher.sendMessage('s1', 'hello')
    await flushDelivery()
    await dispatcher.abort('s1')
    expect(session.occupancy).toEqual({ turn: 'idle', compacting: false, bash: false, handingOff: false }) // 状态照写
  })
})
// ── Part D：lifecycle registerSession 初值（#10 respawn 衔接）────

describe('SessionLifecycle.registerSession occupancy 初值（respawn 衔接）', () => {
  function makeLifecycle(bus: IMessageBus | null = null) {
    const svc: ILifecycleSessionOps = {
      getExtensionPaths: vi.fn(async () => []),
      getSkillPaths: vi.fn(() => []),
      getReplaceSystemPrompt: vi.fn(() => undefined),
      getLaunchPresetOptions: vi.fn(async () => undefined),
      toSummary: vi.fn(),
      notifySessionCreated: vi.fn(),
      findScannedSession: vi.fn(() => undefined),
      fetchAndBroadcastContext: vi.fn(async () => undefined),
      removeSessionEntry: vi.fn(),
      getActiveSummaries: vi.fn(() => []),
    }
    const registerDeps: ISessionRegisterDeps = {
      adapterFactory: vi.fn(() => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter),
      getMessageBus: () => bus,
      broadcastGlobal: vi.fn(),
    }
    const lifecycle = new SessionLifecycle(
      svc, {} as unknown as IProcessManager,
      { getDefaultModel: vi.fn(() => undefined) } as unknown as IConfigStore,
      {} as unknown as ISessionStore,
      {} as unknown as WorkspaceService,
      registerDeps,
    )
    return lifecycle
  }

  function makeWs() {
    return { readyState: 1, send: vi.fn() }
  }

  it('respawn（restore）/create/fork 共用注册汇聚点：occupancy 从 idle 起步', async () => {
    const lifecycle = makeLifecycle()
    const session = await lifecycle.registerSession('s1', {} as unknown as IPiEngine, '/repo', 'r')
    // pi 重 spawn 后无活跃 run → idle 起步（与四维全 false 同语义）；renderer 可观测性
    // 由宣告帧保证（下方用例），bus 未注入（null）时状态照写不抛（null-safe）。
    expect(session.occupancy).toEqual({ turn: 'idle', compacting: false, bash: false, handingOff: false })
  })

  it('Gate B V6b 回归：注册即写 occupancy idle 快照——restore 后重订阅回放 idle 帧修正 stale 分区', async () => {
    const bus = new MessageBus()
    // 复现 restore 前置态：压缩中死亡（compacting=true 曾写快照），onSessionExit 的
    // clearSession 清场（转移 #10 的 idle 帧在 renderer 侧被 exited-unsub 抢先丢弃——
    // renderer 分区 stale 只能靠 respawn 后的快照回放修正）。
    bus.publish('s1', {
      type: 'session.occupancy',
      payload: { sessionId: 's1', turn: 'generating', compacting: true, bash: false, handingOff: false },
    } as ServerMessage)
    bus.clearSession('s1')

    const lifecycle = makeLifecycle(bus)
    await lifecycle.registerSession('s1', {} as unknown as IPiEngine, '/repo', 'r')

    // renderer respawn 后 subscribeSession → stateSnapshot 回放必含 idle 帧：
    // setOccupancy(idle) 修正 stale + flush 触发条件（收到全 idle 帧）成立，队列可续投。
    const replay = bus.subscribe('s1', makeWs())
    const occ = replay.stateSnapshot.find((m) => m.type === 'session.occupancy')
    expect(occ?.payload).toEqual({ sessionId: 's1', turn: 'idle', compacting: false, bash: false, handingOff: false })
  })

  it('create（全新 sid）同样落 idle 快照：三入口汇聚点语义一致（renderer 缺省分区本就 idle，无行为变化）', async () => {
    const bus = new MessageBus()
    const lifecycle = makeLifecycle(bus)
    await lifecycle.registerSession('fresh', {} as unknown as IPiEngine, '/repo', 'r')

    const replay = bus.subscribe('fresh', makeWs())
    const occ = replay.stateSnapshot.find((m) => m.type === 'session.occupancy')
    expect(occ?.payload).toEqual({ sessionId: 'fresh', turn: 'idle', compacting: false, bash: false, handingOff: false })
  })

  it('宣告帧经 IMessageBus.publish 下发（payload 形状与 shared protocol 一致）', async () => {
    const publish = vi.fn()
    const lifecycle = makeLifecycle({ publish } as unknown as IMessageBus)
    await lifecycle.registerSession('s1', {} as unknown as IPiEngine, '/repo', 'r')

    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish.mock.calls[0][0]).toBe('s1')
    expect(publish.mock.calls[0][1]).toMatchObject({
      type: 'session.occupancy',
      payload: { sessionId: 's1', turn: 'idle', compacting: false, bash: false },
    })
  })
})
});
})
