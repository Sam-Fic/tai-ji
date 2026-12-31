/**
 * subagent raw mirror 读取侧（M3 relay-spawn-transport §3.3 D6 / §3.4.4）。
 *
 * 引擎进程 stdout 的原始字节经 fd3 pipe 以 NDJSON 帧 `{v, subagentId, seq, b64}` 到达
 * （引擎侧 writer = pi-subagent-cli/src/raw-mirror.ts）。本模块把镜像帧还原为字节行，
 * 按 `(mainSessionId, subagentId, channelId)` 找/建 SubagentTee（首个 mirror 帧登记；
 * engine_closed / control close → dispose 该通道全部子代理），并同步落盘磁盘镜像
 * `pi-subagent-<date>-<subagentId>.jsonl`。
 *
 * seq 连续性检查（D6；subagent-live-stream-resync 修订）：写侧 seq **per subagentId** 单调递增
 *（引擎进程级计数器，跨 run 接续、丢弃也递增），读取侧子代理生命周期 = 通道（= 引擎进程），
 * 两侧口径一致——workflow 成员复用使同 subagentId 第二轮 run 继续沿用同一 RecordMirror。因此首帧
 * `seq === 0`（该子代理在本引擎进程的首次镜像）、其后严格 `last+1`：严格前向跳号（真空洞）→
 * 磁盘镜像照落、tee 复位（resync，带 gap 区间）并跳到下一个 assistant message_start 继续
 * live，发一次 `session.subagentStreamResync` 帧——前端重拉历史补齐空洞（ADR-0122 ③：空洞
 * 经客户端补读收敛）；tee 退出 resync 的边界会再发一条同区间 resync 帧，让前端补拉空洞后
 * 才落盘的 entry。重复/倒退帧（seq <= lastSeq）只警告并丢弃，不触发 resync。`degraded`
 * 收窄为「tee 放弃」（连续翻译失败）真失败态：放弃后停发 live 并发一次
 * `session.subagentStreamDegraded`（observability，无前端消费；放弃态不再发 resync 帧）。
 * 磁盘镜像与 reload 腿不受影响：tee 只是可由权威数据（pi session 文件 + 运行日志）重建
 * 的派生视图。
 *
 * 帧解析容错：畸形行（非 JSON/字段缺失）丢弃 + 计数，不抛出不升连——单个坏帧不影响
 * 其他子代理/channel；attributable 的空洞语义仍由 seq 检查承担（坏帧同样消耗写侧 seq，
 * 其后的首个完整帧自然触发 resync 收敛）。
 *
 * 隔离边界：本模块不做 WS 帧内容翻译（SubagentTee 负责）；control server 只在
 * attachChildWiring 接线字节流、finalizeClosed 调 disposeChannel。
 */
import type { ServerMessage } from '@taiji/shared'

import { createPiSubagentLog, logger } from '../logger.js'
import { toErrorMessage } from '../../utils/errors.js'
import { SubagentTee, type SubagentTeeStreamState } from './subagent-tee.js'

/** 帧发布端口（组合根注入 messageBus.publish 的定向包装）。 */
export type MirrorPublish = (sessionId: string, msg: ServerMessage) => void

/** 磁盘镜像写入器端口（生产 = createPiSubagentLog；测试注入）。 */
export type MirrorLogSink = {
  write(bytes: Buffer): void
  end(): void
}

/** fd3 镜像帧 wire 形状（引擎侧 RawMirrorFrame 对偶；v 容错读取，不入返回值）。 */
/** raw mirror 帧 `m`（孙进程自报生效模型）的长度上界：合法 "provider/id" ref 的量级
 *  在百字节内；上界防不可信输入的无界字符串随帧透传（F04-2）。 */
const RAW_MIRROR_MODEL_MAX_LEN = 256

export type RawMirrorWireFrame = {
  subagentId: string
  seq: number
  b64: string
  /**
   * [quota-call-refresh §G2] 孙进程自报生效模型 canonical 词形 "provider/id"（additive
   * 可选；引擎侧 raw-mirror 帧 `m` 对偶）。容错解析：非字符串 / 空串 / 无 `/` 段一律
   * 视为缺席（帧不带本字段），不抛错不断链。
   */
  m?: string
}

export type SubagentMirrorHubOptions = {
  /** WS 帧发布（缺省 no-op——单测形态：状态可查询、无帧副作用）。 */
  publish?: MirrorPublish
  /** 磁盘镜像工厂（缺省 createPiSubagentLog；测试注入）。 */
  createLog?: (subagentId: string) => MirrorLogSink
  /** 降级/畸形帧告警出口（缺省 logger.warn；测试注入）。 */
  warn?: (message: string) => void
}

/** 单子代理的镜像状态（tee + 磁盘日志 + seq 水位；数据形状用 type 别名）。 */
type RecordMirror = {
  mainSessionId: string
  subagentId: string
  channelId: string
  tee: SubagentTee
  log: MirrorLogSink
  /** 已处理帧的最大 seq（首个帧登记；其后必须 +1 连续）。跨 run 保留：写侧 seq 按
   * subagentId 进程级单调，子代理复用（workflow 成员第二轮）时必须接续而非重置。 */
  lastSeq: number | undefined
  /**
   * [quota-call-refresh §G2] 每子代理 last-seen 生效模型（引擎侧每子代理 stamp 的
   * 读取侧镜像）：每个带 `m` 的帧刷新，tees 组帧时经 getModel thunk 现读。无 `m` 帧
   * 保持 last-known（不因缺字段回退）。
   */
  lastModel: string | undefined
  /**
   * [subagent-live-stream-resync 修订] 「已通知放弃」标注：tee 放弃（连续翻译失败）后置位
   * + 发一次 `session.subagentStreamDegraded`。seq 空洞不再置位（resync 收敛）。幂等门。
   */
  degraded: boolean
}

/**
 * seq 连续性判定（纯函数，单测直构）：写侧 seq 按 subagentId 在引擎进程内单调递增
 *（每子代理计数器，跨 run 不重置）、丢弃也递增，因此该子代理在本引擎进程的
 * 首帧必为 seq 0（首帧被写侧丢弃时，读取侧首个到达帧 seq>0 = 空洞 → resync）；
 * 其后必须严格 last+1。
 */
export function isMirrorSeqContinuous(previous: number | undefined, next: number): boolean {
  return classifyMirrorSeq(previous, next) === 'continuous'
}

/** seq 关系判定：'gap' = 前向跳号（真空洞 → resync）；'stale' = 重复/倒退帧（写侧 seq
 *  单调递增，只可能来自读取侧重放/乱序 → 警告并丢弃，不得当作空洞触发 resync 或产出
 *  gapFromSeq > gapToSeq 的负区间帧）。 */
type MirrorSeqRelation = 'continuous' | 'gap' | 'stale'

function classifyMirrorSeq(previous: number | undefined, next: number): MirrorSeqRelation {
  if (previous === undefined) return next === 0 ? 'continuous' : 'gap'
  if (next === previous + 1) return 'continuous'
  if (next <= previous) return 'stale'
  return 'gap'
}

/**
 * 帧行解析（容错：任何形状问题 → null，调用方计数丢弃）。
 *
 * [quota-call-refresh §G2] `m` 字段容错取用：非字符串 / 空串 / 无 `/` 段一律视为缺席
 * （返回帧不带该字段）——畸形 `m` 与「引擎未播种 stamp」同形态，消费方按无自归因数据
 * 跳过计数（少计方向安全）。不得因 `m` 畸形丢弃整帧（entries 仍要送达）。
 */
export function parseRawMirrorLine(line: string): RawMirrorWireFrame | null {
  const frame = parseRawMirrorLineFields(line)
  return frame === null ? null : frame
}

/**
 * 帧字段解析体（parseRawMirrorLine 的拆分）：分支抽取辅助降圈复杂度（metrics-gate
 * maxCyclomatic=15 门），逻辑与拆分前逐句等价，行为不变。
 */
function parseRawMirrorLineFields(line: string): RawMirrorWireFrame | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  return rawMirrorFrameOf(parsed as Record<string, unknown>)
}

/**
 * 字段抽取体（parseRawMirrorLineFields 的拆分）：逐字段校验与装配辅助降圈复杂度
 * （metrics-gate maxCyclomatic=15 门），逻辑与拆分前逐句等价，行为不变。
 */
function rawMirrorFrameOf(raw: Record<string, unknown>): RawMirrorWireFrame | null {
  // [Batch A 兼容读] 旧引擎 fd3 帧键名 recordId（新写侧只写 subagentId）；新键非空串
  // 优先，否则回落旧键，两键皆缺/空串即丢弃。
  const subagentId = typeof raw.subagentId === 'string' && raw.subagentId.length > 0
    ? raw.subagentId
    : raw.recordId
  if (typeof subagentId !== 'string' || subagentId.length === 0) return null
  if (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 0) return null
  if (typeof raw.b64 !== 'string') return null
  const frame: RawMirrorWireFrame = { subagentId, seq: raw.seq, b64: raw.b64 }
  const modelStamp = rawMirrorModelStampOf(raw.m)
  if (modelStamp !== undefined) frame.m = modelStamp
  return frame
}

/** m 字段校验装配（合法返回字符串，畸形返回 undefined 省略字段）。 */
function rawMirrorModelStampOf(m: unknown): string | undefined {
  if (typeof m !== 'string' || m.length === 0 || m.length > RAW_MIRROR_MODEL_MAX_LEN || m.indexOf('/') <= 0) return undefined
  return m
}

/**
 * 子代理身份键（含 channelId，S-8）：同一 (mainSessionId, subagentId) 在多 channel 场景
 * （换代重连窗口内新旧引擎进程并存、子代理复用）必须各持独立镜像——写侧 seq 是
 * per-subagentId **进程级**计数器，两个引擎进程各自从 0 递增，若共身份键会把两路帧序
 * 混进同一子代理（seq 断裂误降级 + 子代理生命周期绑定首个 channel、释放延后到
 * owner channel 关闭）。channel 入键后每通道一个镜像、随本通道关闭释放。
 */
function mirrorKey(mainSessionId: string, subagentId: string, channelId: string): string {
  return `${mainSessionId}\u0000${subagentId}\u0000${channelId}`
}

/** 换行帧界（镜像行载荷是 b64+JSON，全 ASCII；string 缓冲安全）。 */
const NEWLINE = '\n'

/** 每通道 fd3 行泵（control server 每引擎通道一个；dispose 幂等）。 */
class ChannelMirrorReader {
  private buffer = ''
  private malformed = 0
  private disposed = false

  constructor(
    private readonly channelId: string,
    private readonly mainSessionId: string,
    private readonly hub: SubagentMirrorHub,
  ) {}

  ingest(chunk: Buffer): void {
    if (this.disposed || chunk.length === 0) return
    this.buffer += chunk.toString('utf8')
    let nl = this.buffer.indexOf(NEWLINE)
    while (nl !== -1) {
      const line = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
      nl = this.buffer.indexOf(NEWLINE)
      if (line.trim().length === 0) continue
      const frame = parseRawMirrorLine(line)
      if (frame === null) {
        this.malformed += 1
        this.hub.noteMalformedFrame(this.channelId, this.malformed)
        continue
      }
      this.hub.routeFrame(this.channelId, this.mainSessionId, frame)
    }
  }

  dispose(): void {
    this.disposed = true
    this.buffer = ''
  }
}

/**
 * 镜像 hub：通道 → 行泵 + record → tee/日志 的双索引。组合根形态 = control server
 * 每实例一个（`SubagentControlServer` 私有字段）；查询入口
 * {@link getStreamStateByRecord} 供组合根 getSubagentStreamState 路由消费。
 */
export class SubagentMirrorHub {
  private readonly records = new Map<string, RecordMirror>()
  private readonly channelRecords = new Map<string, Set<string>>()
  private readonly readers = new Map<string, ChannelMirrorReader>()
  private readonly publish: MirrorPublish
  private readonly createLog: (subagentId: string) => MirrorLogSink
  private readonly warn: (message: string) => void

  constructor(opts: SubagentMirrorHubOptions = {}) {
    this.publish = opts.publish ?? (() => {})
    this.createLog = opts.createLog ?? ((subagentId) => createPiSubagentLog(subagentId))
    this.warn = opts.warn ?? ((message) => logger.warn(message))
  }

  /** 打开通道行泵（engine spawn 成功、wiring 挂载时；重复调用幂等）。 */
  openChannel(channelId: string, mainSessionId: string): void {
    if (this.readers.has(channelId)) return
    this.readers.set(channelId, new ChannelMirrorReader(channelId, mainSessionId, this))
  }

  /** fd3 原始字节入口（NDJSON 行；无该通道 = no-op——spawn 失败/未宣告形态）。 */
  ingestBytes(channelId: string, chunk: Buffer): void {
    this.readers.get(channelId)?.ingest(chunk)
  }

  /** 通道关闭（engine_closed / control close / server destroy）：行泵 + 该通道子代理全释放。 */
  disposeChannel(channelId: string): void {
    this.readers.get(channelId)?.dispose()
    this.readers.delete(channelId)
    const keys = this.channelRecords.get(channelId)
    if (keys !== undefined) {
      // [S-8] 身份键含 channelId：keys 集合内的子代理全归本通道，逐一释放即可。
      for (const key of keys) {
        this.disposeRecord(key)
      }
      this.channelRecords.delete(channelId)
    }
  }

  /** 全量释放（server destroy 兜底）。 */
  disposeAll(): void {
    for (const channelId of [...this.readers.keys()]) {
      this.disposeChannel(channelId)
    }
    for (const key of [...this.records.keys()]) {
      this.disposeRecord(key)
    }
  }

  /**
   * RPC 路由：流状态查询（session.getSubagentStreamState 的 control 侧数据源）。
   * 跨 session 查询（无匹配）返回 undefined——组合根按缺省形态处理。
   * [S-8] 键含 channelId 后同一 (session, record) 可有多通道镜像（换代重连窗口）；
   * 查询面无 channel 维度，取最近登记的一个（Map 迭代序 = 插入序，新 channel 的
   * 镜像后建 = 当前活跃流；旧 channel 的镜像随其关闭释放）。
   */
  getStreamStateByRecord(sessionId: string, subagentId: string): SubagentTeeStreamState | undefined {
    let latest: RecordMirror | undefined
    for (const rec of this.records.values()) {
      if (rec.mainSessionId === sessionId && rec.subagentId === subagentId) latest = rec
    }
    return latest?.tee.getStreamState()
  }

  /** 在册子代理数（仅测试/诊断消费）。 */
  get recordCount(): number {
    return this.records.size
  }

  // ── 内部（ChannelMirrorReader 调用；模块外不直接调用）────────────────────────

  /** 畸形帧计数告警（每通道首次上报；不升连其它通道）。 */
  noteMalformedFrame(channelId: string, count: number): void {
    if (count === 1) {
      this.warn(
        `[subagent-mirror] malformed mirror frame dropped channelId=${channelId}; ` +
          `seq continuity check will trigger a resync for the affected record on the next complete frame`,
      )
    }
  }

  /** 已解析帧路由（子代理查找/登记 + seq 检查 + 落盘 + live feed）。 */
  routeFrame(channelId: string, mainSessionId: string, frame: RawMirrorWireFrame): void {
    const key = mirrorKey(mainSessionId, frame.subagentId, channelId)
    let rec = this.records.get(key)
    if (rec === undefined) {
      rec = {
        mainSessionId,
        subagentId: frame.subagentId,
        channelId,
        tee: new SubagentTee({
          mainSessionId: mainSessionId,
          subagentId: frame.subagentId,
          publish: this.publish,
          // [quota-call-refresh §G2] 帧 model 来源 = 每子代理 last-seen thunk（每帧现读，
          // 热切后下一帧即带新生效模型）。
          getModel: () => rec?.lastModel,
        }),
        log: this.createLog(frame.subagentId),
        lastSeq: undefined,
        lastModel: frame.m,
        degraded: false,
      }
      this.records.set(key, rec)
      let keys = this.channelRecords.get(channelId)
      if (keys === undefined) {
        keys = new Set()
        this.channelRecords.set(channelId, keys)
      }
      keys.add(key)
    }
    const bytes = Buffer.from(frame.b64, 'base64')
    const previous = rec.lastSeq
    const relation = classifyMirrorSeq(previous, frame.seq)
    if (relation === 'stale') {
      // 重复/倒退序号：不落盘、不 feed、不 resync（保持 lastSeq 不回退），只警告——把它当
      // 空洞会产负区间帧并复位 tee，丢掉正在进行的 live 流。
      this.warn(
        `[subagent-mirror] stale mirror frame dropped mainSessionId=${rec.mainSessionId} `
          + `subagentId=${rec.subagentId} channelId=${rec.channelId} `
          + `seq=${frame.seq} after ${previous}`,
      )
      return
    }
    // [quota-call-refresh §G2] last-seen 生效模型刷新（带 m 的帧才更新；缺席保持 last-known）。
    if (frame.m !== undefined) rec.lastModel = frame.m
    rec.lastSeq = frame.seq
    // 磁盘镜像先落（降级后同样写——帧字节本身仍是真实证据；write 是 best-effort）。
    try {
      rec.log.write(Buffer.concat([bytes, Buffer.from(NEWLINE, 'utf8')]))
    } catch (err) {
      this.warn(
        `[subagent-mirror] disk mirror write failed subagentId=${frame.subagentId}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (relation === 'gap') {
      // [subagent-live-stream-resync] 前向空洞 → resync 收敛（不降级、不 return）：磁盘镜像
      // 已照落，tee 复位（带 gap 区间）后当前帧照常 feed（resyncing 态自行跳过非边界事件），
      // live 在下一个 assistant message_start 恢复；前端收 resync 帧后重拉历史补齐空洞
      // （ADR-0122 ③），tee 退出 resync 的边界还会再发一条同区间帧补拉落盘后的 entry。
      const gapFromSeq = previous === undefined ? 0 : previous + 1
      const gapToSeq = frame.seq - 1
      if (rec.degraded) {
        // tee 已放弃（真失败态）时 resync/feed 皆 no-op：发 resync 帧只会让前端清态并
        // 反复重拉一支死流——只警告不 publish。
        this.warn(
          `[subagent-mirror] seq gap after tee abandoned mainSessionId=${rec.mainSessionId} `
            + `subagentId=${rec.subagentId} channelId=${rec.channelId} gap=${gapFromSeq}..${gapToSeq}: `
            + `live stream already abandoned; resync frame suppressed`,
        )
      } else {
        rec.tee.resync(gapFromSeq, gapToSeq)
        this.publish(rec.mainSessionId, {
          type: 'session.subagentStreamResync',
          payload: { sessionId: rec.mainSessionId, subagentId: rec.subagentId, gapFromSeq, gapToSeq },
        })
        this.warn(
          `[subagent-mirror] seq gap mainSessionId=${rec.mainSessionId} subagentId=${rec.subagentId} `
            + `channelId=${rec.channelId} gap=${gapFromSeq}..${gapToSeq}: `
            + `${previous === undefined ? `first frame seq mismatch (got ${frame.seq}, writer starts at 0)` : `seq discontinuity (got ${frame.seq} after ${previous})`}; `
            + `resyncing: live resumes at next assistant message_start, gap filled by client re-pull`,
        )
      }
    }
    rec.tee.feed(Buffer.concat([bytes, Buffer.from(NEWLINE, 'utf8')]))
    // [subagent-live-stream-resync] 放弃态收窄为真失败：feed 内部（含当前帧）可能触发 abandon，
    // feed 后复查——首次为真 → rec.degraded 置位 + 发一次 degraded 帧 + mirror 侧补一条 warn
    //（tee 侧已有 abandoned warn，此处是「live 流已停、重拉见全史」的 mirror 归属信号）。
    this.notifyTeeAbandoned(rec)
  }

  /**
   * tee 放弃态的通知出口（幂等由 rec.degraded 承担）：abandoned 首次为真时发一次
   * `session.subagentStreamDegraded`（帧形状不变，保留为 observability——无前端消费；权威
   * 状态读 session.getSubagentStreamState 的 degraded 字段）+ 补一条 mirror 侧 warn。放弃态
   * tee.feed 为 no-op，后续帧不重发（rec.degraded 早退）；此后 seq 空洞也不再发 resync 帧
   * （见 routeFrame）。
   */
  private notifyTeeAbandoned(rec: RecordMirror): void {
    if (!rec.tee.abandoned || rec.degraded) return
    rec.degraded = true
    // 放弃即时广播（observability）：payload 与 session.subagentEntriesAppended 同约定
    //（sessionId = 主 session id，subagentId 即 subagent 实例键）。前端横幅与其消费 handler
    // 已删，本帧仅留日志/抓包可观测面——权威状态读拉取快照的 degraded 字段。
    this.publish(rec.mainSessionId, {
      type: 'session.subagentStreamDegraded',
      payload: { sessionId: rec.mainSessionId, subagentId: rec.subagentId },
    })
    this.warn(
      `[subagent-mirror] degraded mainSessionId=${rec.mainSessionId} subagentId=${rec.subagentId} `
        + `channelId=${rec.channelId}: tee abandoned (consecutive translation failures); `
        + `live stream stopped, reload shows full history`,
    )
  }

  private disposeRecord(key: string): void {
    const rec = this.records.get(key)
    if (rec === undefined) return
    rec.tee.dispose()
    try {
      rec.log.end()
    } catch (e) {
      // 磁盘镜像关闭 best-effort：失败只 debug 留痕，不阻塞通道清理
      logger.debug(`[subagent-mirror] disk mirror close failed: ${toErrorMessage(e)}`)
    }
    this.records.delete(key)
  }
}
