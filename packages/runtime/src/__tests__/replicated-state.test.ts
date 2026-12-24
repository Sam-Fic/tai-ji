/**
 * ReplicatedState<T> 单元测试（data-source-governance W6；message-domain 单快照改造随改）。
 *
 * 验收对照（data-source-governance w6-acceptance + message-domain l6-replicated-state）：
 * - 用例 1 失效不直接写值：markDirty 后 get() 返回旧值，拉取完成后应用新值
 *   → describe「失效与在途合并」it 1（含设计约束断言：事件到达后立即读值为旧快照）
 * - 用例 3 空值覆盖语义（sessionName undefined 覆盖旧名，D1b 反例回归）
 *   → describe「D1b 合并规则」it 1（含设计约束断言：快照含显式空值覆盖非空旧值）
 * - 用例 4 wire 归一（key 缺失按登记语义处理）→ describe「D1b 合并规则」it 2 / it 3
 * - 用例 7 refetch 全量重新拉取语义 → describe「refetch / dispose」it 1
 * - 补充：在途失效不丢（epoch 检查）、在途合并聚合、onApplied 同步回调、dispose 生命周期
 *
 * [message-domain 改造] 防抖定时器已删：markDirty 立即发起拉取，失效风暴靠在途合并
 * （chainedRefetch）聚合——「窗口内只拉一次」的旧断言随机制退场，改为「在途期间合并为
 * 结束后一次补充拉取」。
 *
 * 项目规范：fake timers（vi.useFakeTimers + advanceTimersByTimeAsync flush 微任务链），禁真实 sleep。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  ReplicatedState,
  ownerSnapshotMerge,
  normalizeWireSnapshot,
  WireSnapshotSchemaError,
  type FieldsNullSemantics,
} from '../services/session/replicated-state.js'

/** 测试用标量 session 状态形态（label / thinkingLevel / modelId 三类目标实例的最小派生视图）。 */
interface SessionState {
  sessionName?: string
  thinkingLevel?: string
  modelId?: string
}

type FetchMock = ReturnType<typeof vi.fn<() => Promise<SessionState>>>

/**
 * 模拟 JSON wire 序列化：值为 undefined 的 key 被丢弃。
 * 真实 RPC 链路（pi get_state 等）经 JSON 序列化后「显式空值」即退化为「key 缺失」。
 */
function toWire(value: SessionState): SessionState {
  const wire: SessionState = JSON.parse(JSON.stringify(value))
  return wire
}

function createState(
  options: {
    fieldsNullSemantics?: FieldsNullSemantics
    diagnosticLabel?: string
    onApplied?: (snapshot: SessionState) => void
  } = {},
): { rs: ReplicatedState<SessionState>; fetch: FetchMock } {
  const fetch = vi.fn<() => Promise<SessionState>>()
  const rs = new ReplicatedState<SessionState>({
    fetchSnapshot: fetch,
    diagnosticLabel: options.diagnosticLabel,
    onApplied: options.onApplied,
    merge: ownerSnapshotMerge,
    fieldsNullSemantics: options.fieldsNullSemantics ?? { sessionName: 'explicit-null' },
  })
  return { rs, fetch }
}

/** 播种初始快照：refetch 立即拉取一次并应用（flush 微任务链）。 */
async function seedSnapshot(
  rs: ReplicatedState<SessionState>,
  fetch: FetchMock,
  value: SessionState,
): Promise<void> {
  fetch.mockResolvedValue(value)
  rs.refetch()
  await vi.advanceTimersByTimeAsync(1)
}

describe('ReplicatedState', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('失效与在途合并', () => {
    it('失效不直接写值：事件到达后立即读值为旧快照，markDirty 即发起拉取，完成后应用新值', async () => {
      const { rs, fetch } = createState()
      await seedSnapshot(rs, fetch, { sessionName: '旧名', thinkingLevel: 'high' })
      fetch.mockResolvedValue({ sessionName: '新名', thinkingLevel: 'high' }) // 底层权威值已变更

      rs.markDirty() // 失效事件到达（唯一允许的动作：置 dirty + 立即拉取，不写数据）
      // 设计约束断言（验收 3）：事件到达后立即读值 = 旧快照——防退化为「事件直写」
      expect(rs.get()).toEqual({ sessionName: '旧名', thinkingLevel: 'high' })
      expect(fetch).toHaveBeenCalledTimes(2) // markDirty 即发起（无防抖窗口）
      expect(rs.isDirty()).toBe(true)

      await vi.advanceTimersByTimeAsync(1)
      expect(rs.get()).toEqual({ sessionName: '新名', thinkingLevel: 'high' }) // 唯一写路径
      expect(rs.isDirty()).toBe(false)
    })

    it('在途合并：fetch 在途期间的重复 markDirty 不并发第二次拉取，结束后补充拉取一次', async () => {
      const { rs, fetch } = createState()
      let resolveFirst!: (value: SessionState) => void
      fetch.mockImplementationOnce(
        () =>
          new Promise<SessionState>((resolve) => {
            resolveFirst = resolve
          }),
      )
      rs.refetch() // 首次拉取在途（未决）

      fetch.mockResolvedValue({ sessionName: 'B' })
      rs.markDirty() // 在途失效 1：挂起 chainedRefetch
      rs.markDirty() // 在途失效 2：同样合并
      expect(fetch).toHaveBeenCalledTimes(1) // 在途期间不并发

      resolveFirst({ sessionName: 'A' })
      await vi.advanceTimersByTimeAsync(1)
      expect(fetch).toHaveBeenCalledTimes(2) // 在途失效合并为结束后一次补充拉取
      expect(rs.get()).toEqual({ sessionName: 'B' })
      expect(rs.isDirty()).toBe(false)
    })
  })

  describe('D1b 合并规则（空值语义）', () => {
    it('空值覆盖：wire 快照 sessionName undefined（key 缺失）覆盖非空旧名（D1b 反例回归）', async () => {
      const { rs, fetch } = createState({ fieldsNullSemantics: { sessionName: 'explicit-null' } })
      await seedSnapshot(rs, fetch, { sessionName: '旧名', thinkingLevel: 'high' })
      // 权威源 sessionName 变为 undefined（未命名 session 是合法态），JSON wire 丢 key
      fetch.mockResolvedValue(toWire({ sessionName: undefined, thinkingLevel: 'high' }))

      rs.markDirty()
      await vi.advanceTimersByTimeAsync(1)

      // 设计约束断言（验收 3）：快照含显式空值覆盖非空旧值——若 wire 归一缺失，
      // key 缺失会被当「字段不动」，旧名永久残留 = 影子状态复活
      expect(rs.get()?.sessionName).toBeUndefined()
      expect(rs.get()).toEqual({ thinkingLevel: 'high' })
      expect(rs.isDirty()).toBe(false)
    })

    it('未登记字段 key 缺失 = 不在本快照域内，保持当前值', async () => {
      const { rs, fetch } = createState({ fieldsNullSemantics: { sessionName: 'explicit-null' } })
      await seedSnapshot(rs, fetch, { sessionName: '名', thinkingLevel: 'high', modelId: 'm-1' })

      fetch.mockResolvedValue({ sessionName: '新名' }) // thinkingLevel / modelId key 缺失且未登记
      rs.markDirty()
      await vi.advanceTimersByTimeAsync(1)
      expect(rs.get()).toEqual({ sessionName: '新名', thinkingLevel: 'high', modelId: 'm-1' })
    })
  })

  describe('refetch / dispose', () => {
    it('refetch 全量重新拉取：立即发起，应用完整快照', async () => {
      const { rs, fetch } = createState()
      await seedSnapshot(rs, fetch, { sessionName: 'A', modelId: 'm-1' })
      fetch.mockResolvedValue({ sessionName: 'B', modelId: 'm-2' })

      rs.refetch()
      expect(fetch).toHaveBeenCalledTimes(2) // 同步立即发起
      await vi.advanceTimersByTimeAsync(1)
      expect(rs.get()).toEqual({ sessionName: 'B', modelId: 'm-2' }) // 整快照覆盖
      expect(rs.isDirty()).toBe(false)
      expect(vi.getTimerCount()).toBe(0) // 无任何定时器（无防抖 / 无退避）
    })

    it('dispose：实例退役，此后失效/重连均不再拉取', async () => {
      const { rs, fetch } = createState()
      await seedSnapshot(rs, fetch, { sessionName: 'A' })
      expect(fetch).toHaveBeenCalledTimes(1)

      rs.dispose()

      rs.markDirty()
      expect(rs.isDirty()).toBe(false) // 实例已退役：markDirty 全 no-op（不置 dirty）

      rs.refetch()
      expect(fetch).toHaveBeenCalledTimes(1) // 重连兜底不再拉取
      await vi.advanceTimersByTimeAsync(120_000)
      expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('dispose 后在途 fetch 的迟到失败：静默丢弃（无失败 warn、不排退避定时器）', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const { rs, fetch } = createState({ diagnosticLabel: 'usage(sx)' })
        let rejectFetch!: (e: unknown) => void
        fetch.mockImplementationOnce(
          () =>
            new Promise<SessionState>((_, reject) => {
              rejectFetch = reject
            }),
        )

        rs.refetch() // fetch 在途（挂起未决，dispose 无法取消）
        rs.dispose()
        expect(vi.getTimerCount()).toBe(0)

        rejectFetch(new Error('late rpc down')) // dispose 之后在途 promise 才失败
        await vi.advanceTimersByTimeAsync(60_000)

        expect(warn).not.toHaveBeenCalled() // 迟到失败不落 warn（防 vitest worker 关闭窗口竞争）
        expect(vi.getTimerCount()).toBe(0) // 也不排退避重试定时器
      } finally {
        warn.mockRestore()
      }
    })

    it('dispose 后在途 fetch 的迟到成功：静默丢弃（不应用快照、不触发 onApplied）', async () => {
      const onApplied = vi.fn()
      const { rs, fetch } = createState({ onApplied })
      await seedSnapshot(rs, fetch, { sessionName: 'A' })
      expect(onApplied).toHaveBeenCalledTimes(1)
      onApplied.mockClear()

      let resolveFetch!: (value: SessionState) => void
      fetch.mockImplementationOnce(
        () =>
          new Promise<SessionState>((resolve) => {
            resolveFetch = resolve
          }),
      )
      rs.refetch() // fetch 在途（挂起未决，dispose 无法取消）
      rs.dispose()

      resolveFetch({ sessionName: 'late' }) // dispose 之后在途 promise 才成功
      await vi.advanceTimersByTimeAsync(1)

      expect(onApplied).not.toHaveBeenCalled()
      expect(rs.get()).toEqual({ sessionName: 'A' })
    })
  })

  describe('在途失效不丢（epoch 检查）', () => {
    it('fetch 在途期间 markDirty：本次成功快照不清 dirty，补充拉取收敛到新值', async () => {
      const { rs, fetch } = createState()
      let resolveFetch!: (value: SessionState) => void
      fetch.mockImplementationOnce(
        () =>
          new Promise<SessionState>((resolve) => {
            resolveFetch = resolve
          }),
      )

      rs.refetch() // 拉取发起（在途，未决）
      rs.markDirty() // 失效事件在在途期间到达
      resolveFetch({ sessionName: 'stale' }) // 在途快照是失效前的旧数据
      // 补充拉取（chainedRefetch）在本次应用的同一微任务链上同步发起——先把第二次 fetch
      // 也变为受控 promise，才能断言「stale 已应用、补充拉取在途」的中间态
      let resolveSecond!: (value: SessionState) => void
      fetch.mockImplementationOnce(
        () =>
          new Promise<SessionState>((resolve) => {
            resolveSecond = resolve
          }),
      )
      await vi.advanceTimersByTimeAsync(1)

      expect(rs.get()).toEqual({ sessionName: 'stale' }) // 在途快照仍应用（优于无快照）
      expect(rs.isDirty()).toBe(true) // 但 dirty 不被吞：在途失效仍待补充拉取
      expect(fetch).toHaveBeenCalledTimes(2) // 补充拉取已发起（无定时器等待）

      resolveSecond({ sessionName: 'fresh' })
      await vi.advanceTimersByTimeAsync(1)
      expect(rs.get()).toEqual({ sessionName: 'fresh' })
      expect(rs.isDirty()).toBe(false)
    })
  })

  describe('onApplied 同步回调（message-domain 改造）', () => {
    it('快照应用后同步回调一次，参数 = 合并后快照；失败路径不回调', async () => {
      const applied: SessionState[] = []
      const { rs, fetch } = createState({ onApplied: (s) => applied.push(s) })
      await seedSnapshot(rs, fetch, { sessionName: 'A' })
      expect(applied).toEqual([{ sessionName: 'A' }])

      fetch.mockResolvedValue({ sessionName: 'B', modelId: 'm-2' })
      rs.markDirty()
      await vi.advanceTimersByTimeAsync(1)
      // 参数 = 本次应用的归一快照（merge 前形态）；合并视图 = ownerSnapshotMerge 整字段覆盖
      expect(applied).toEqual([
        { sessionName: 'A' },
        { sessionName: 'B', modelId: 'm-2' },
      ])
      expect(rs.get()).toEqual({ sessionName: 'B', modelId: 'm-2' })

      fetch.mockRejectedValue(new Error('rpc down'))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        rs.markDirty()
        await vi.advanceTimersByTimeAsync(1)
        expect(applied).toHaveLength(2) // 失败路径不回调（快照未变）
      } finally {
        warn.mockRestore()
      }
    })
  })
})

describe('normalizeWireSnapshot（纯函数）', () => {
  it('声明了字段空值语义但快照非对象 = 协议异常', () => {
    expect(() =>
      normalizeWireSnapshot<string>('scalar', { sessionName: 'explicit-null' }),
    ).toThrow(WireSnapshotSchemaError)
  })
})
