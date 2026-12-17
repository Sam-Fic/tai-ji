/**
 * defaultPorts 订阅端口参数透传锁定（T8 冷启空分区根因回归）。
 *
 * 起因（真机实测）：route-inbound 的 defaultPorts.subscribe / subscribeByOrdinal 两个
 * lambda 曾只转发 3 参 (sessionId, fromSeq/fromOrdinal, reason)，第 4 参 opts
 * （{includeSnapshot:false} = light 档位）在端口包装层被丢弃 → wire 层 payload 永远
 * 缺 includeSnapshot → runtime 按缺省 full 处理 → 冷启 N 个会话建 N 个空分区。
 * 上层修复（useChat light 帧早退 / subscription-state 意图条目档位）对该场景结构性
 * 无效，因为档位从未到达 runtime。
 *
 * 两条不变式：
 * 1. opts 在场 → 第 4 参必须原样到达 transport 组装层（否则 light 退化 full）；
 * 2. opts 缺席 → 保持 3 参调用（缺省路径 wire 字节不变的既有契约，由调用点参数个数
 *    结构性保证，不靠 transport 端兜底补 undefined）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import { configureRouteInbound } from './route-inbound'
import { subscribeSession, resetSubscriptionStates } from './subscription-state'
import * as sessionApi from '../transport/api/domains/session'

describe('defaultPorts 订阅端口 opts 透传', () => {
  let subscribeSpy: ReturnType<typeof vi.spyOn>
  let ordinalSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    resetSubscriptionStates()
    // 只替换 wire 组装层出口：断言的是「端口 lambda 把 opts 递到 transport 了吗」，
    // 不关心 reply 内容（网络层不在本测试射程）。
    subscribeSpy = vi
      .spyOn(sessionApi, 'subscribe')
      .mockResolvedValue({
        snapshot: [],
        stateSnapshot: [],
        entries: [],
      } as unknown as Awaited<ReturnType<typeof sessionApi.subscribe>>)
    ordinalSpy = vi
      .spyOn(sessionApi, 'subscribeByOrdinal')
      .mockResolvedValue({
        snapshot: [],
        stateSnapshot: [],
        entries: [],
      } as unknown as Awaited<ReturnType<typeof sessionApi.subscribeByOrdinal>>)
    // 缺省 ports = 生产 defaultPorts（内部 setSubscriptionPorts 注入 resolved 端口）
    configureRouteInbound()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('light 档位：subscribeSession 的第 4 参原样到达 transport（includeSnapshot:false）', async () => {
    void subscribeSession('sid-light', undefined, undefined, { includeSnapshot: false })
    await vi.waitFor(() => {
      expect(subscribeSpy).toHaveBeenCalledWith('sid-light', undefined, undefined, {
        includeSnapshot: false,
      })
    })
  })

  it('opts 缺席：保持 3 参调用（缺省 wire 字节不变）', async () => {
    void subscribeSession('sid-full')
    await vi.waitFor(() => {
      expect(subscribeSpy).toHaveBeenCalled()
    })
    expect(subscribeSpy.mock.calls[0]).toEqual(['sid-full', undefined, undefined])
  })

  it('ordinal 路径：opts 同样透传（轻量订阅带 watermark 走此通道）', async () => {
    void subscribeSessionFromOrdinalProbe()
    await vi.waitFor(() => {
      expect(ordinalSpy).toHaveBeenCalledWith('sid-ordinal', 7, undefined, {
        includeSnapshot: false,
      })
    })
  })

  async function subscribeSessionFromOrdinalProbe(): Promise<void> {
    const { subscribeSessionFromOrdinal } = await import('./subscription-state')
    void subscribeSessionFromOrdinal('sid-ordinal', 7, undefined, undefined, {
      includeSnapshot: false,
    })
  }

  // [prune P-01-1 / F-06-3] 真实链路：applySeqGap 的 reconcile 必须保档位。
  // 旧实现以 3 参调 subscribeSession(sid, reconcileFromSeq) → requestedFull=true →
  // snapshotMode 被抹成 full + 全量 snapshot 回放把未打开会话 hydrate 建分区。
  it('light 会话 seq gap reconcile 带 includeSnapshot:false（档位不被抹）', async () => {
    const { getSubscriptionState, isSubscribeReplaying, setSubscriptionPorts } = await import(
      './subscription-state'
    )
    // 显式端口注入（与生产 defaultPorts 同形）：configureRouteInbound 内部会 setSubscriptionPorts，
    // 故在其后再覆盖一次——applySeqGap 调 subscribeSession 时读 subscribeImpl = 本 spy。
    const gapCalls: unknown[][] = []
    const gapSubscribe = async (...args: unknown[]) => {
      gapCalls.push(args)
      return { snapshot: [], stateSnapshot: [], entries: [], lastSeq: 0 }
    }
    const dispatcher = configureRouteInbound()
    setSubscriptionPorts({
      subscribe: gapSubscribe as never,
      subscribeByOrdinal: gapSubscribe as never,
      replay: () => {},
    })
    await subscribeSession('s-gap-light', undefined, undefined, { includeSnapshot: false })
    expect(getSubscriptionState('s-gap-light')?.snapshotMode).toBe('light')
    expect(getSubscriptionState('s-gap-light')?.subscribed).toBe(true)
    gapCalls.length = 0
    // 构造 seq 跳号：基线 0（空 reply）→ seq 9 触发 reconcile
    dispatcher({
      type: 'session.occupancy',
      seq: 9,
      payload: { sessionId: 's-gap-light', activity: 'idle' },
    } as unknown as ServerMessage)
    await vi.waitFor(() => {
      expect(gapCalls.length).toBeGreaterThan(0)
    })
    // reconcile 的第 4 参必须带 light 档位；且档位在 reconcile 后仍是 light
    expect(gapCalls[0]).toEqual(['s-gap-light', 0, undefined, { includeSnapshot: false }])
    expect(getSubscriptionState('s-gap-light')?.snapshotMode).toBe('light')
    expect(isSubscribeReplaying()).toBe(false)
  })

  // [prune P-01-2] light→full 升级的落库通道必须放行：replay 同步窗内 session.snapshot
  // 属于订阅 reply，窗外同型帧（runtime pushSnapshot 的 transient 广播）在 light 档位被跳过。
  it('isSubscribeReplaying 在 reply 回放同步窗内为 true，结束后复位', async () => {
    const { setSubscriptionPorts, isSubscribeReplaying } = await import('./subscription-state')
    const seen: boolean[] = []
    setSubscriptionPorts({
      subscribe: subscribeSpy as never,
      subscribeByOrdinal: ordinalSpy as never,
      replay: () => {
        seen.push(isSubscribeReplaying())
      },
    })
    subscribeSpy.mockResolvedValue({
      snapshot: [
        { type: 'session.occupancy', seq: 1, payload: { sessionId: 's-rep', activity: 'idle' } },
      ],
      stateSnapshot: [],
      entries: [],
    } as never)
    await subscribeSession('s-rep')
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((v) => v === true)).toBe(true)
    expect(isSubscribeReplaying()).toBe(false)
  })
})
