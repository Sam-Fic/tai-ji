/**
 * workflow-next 运行投影：per-session Map 分区的只读投影（redesign §3.1 读侧、§8.2 派生）。
 *
 * 职责边界：runtime 侧**只读**——投影只消费已提交的事件（extension WorkflowService 是唯一
 * 写权威），不自建第二套 fold：事件应用（applyEvent / replayRun）与视图派生（deriveRunView）
 * 全部复用 `@zhushanwen/subagent-core/workflow` barrel 同一实现（设计 §11「runtime 行」红线）。
 *
 * 「拉为主」读侧收敛（P1-1：内存 Map 只是加速缓存，磁盘 run log 才是真相）：
 * - `listViews` 每次调用先经 `io.listRunIds` 列磁盘 runId（区分枚举成功与枚举抛错/失败：
 *   仅枚举成功时清掉不在本次磁盘集合中的内存幽灵 run，枚举失败保留全部内存项防误删），
 *   并对每个磁盘 runId stat 一次 run log size（`io.statSize`）：凡「内存分区无此 run」或
 *   「当前 size !== 上次冷读缓存的 consumedBytes（含 consumedBytes/size 无效）」即调
 *   `replayRunCold` 全量冷读覆盖内存态（单 run 损坏/读取失败 warn 保留旧态或跳过）。
 * - 水位 `consumedBytes` = `readRunLogEventsWithBytes` 返回的最后换行符后已消费字节前缀长度，
 *   不含 EOF 未换行残余尾：残余尾补全/截断/等长重写都会使磁盘 size 偏离旧 consumedBytes 而触发
 *   冷读，绝不漏刷；残余尾未变期间 size > consumedBytes 只多一次幂等冷读。
 * - 因此推送完全丢失、已缓存 run 的后续事件帧丢失、applyEvent 异常作废内存态、外部进程写入，
 *   下一次拉列表都必按磁盘文件字节水位收敛。
 *
 * 事件帧增量策略（丢帧按 seq 补读的事件驱动实现，非轮询非定时——ADR-0190/ADR-0122）：
 * - `seq === 已知 seq+1` → barrel applyEvent 增量应用（保留上次记录的 consumedBytes 不伪造磁盘字节数，
 *   下次拉列表 stat 不一致时冷读一次对齐磁盘字节水位）；
 * - `seq <= 已知 seq` → 迟到/重复帧，seq 单调判据幂等丢弃（返回 true = 已覆盖）；
 * - `seq > 已知 seq+1`（丢帧缺口）或该 run 无内存态 → `replayRunCold` 全量冷读重放；冷读后
 *   磁盘水位 ≥ 帧 seq 才算覆盖（返回 true），否则保留重放态丢弃该帧并返回 false（warn 留痕），
 *   等下一帧或拉列表从磁盘收敛。applyEvent 抛不变量错 → 作废该 run 内存态并返回 false。
 *   返回值供 event-ingestion 决定能否回成功 LOG_REPORT_ACK（未应用/未覆盖不谎报送达）。
 *
 * 会话分区（ADR-0049 范式）：Map 按 sessionId 分区、按 runId 分条目；会话销毁由组合根经
 * setOnSessionDestroyed 挂 dropSession。
 *
 * resumable 三事实（P1-10，替代写死 true；判定顺序单源 = barrel inspectResumability §6.3）：
 * - 只在状态/归属步骤放行（`interrupted`，或 `running` 且 ownerLiveness === 'dead'）时才采集
 *   第 2-4 步 IO 事实——其余状态 inspectResumability 直接返回 already_terminal / run_already_running，
 *   后三事实不参与裁决，避免对终态 run 列表做无谓的 spill 磁盘读。
 * - settledReplayable：已落定步骤（done/failed）必有内联 result 或 spill 严格读回成功
 *   （readSpillEnvelope 含常规文件 / sha256 / JSON / 信封校验，与引擎 collectReplayEnvelopes 同口径）；
 * - frontierReleased：frontier（interrupted / running）中 kind='agent' 步骤无仍在运行的子代理
 *   （优先按 `step.subagentId` 经注入 `hasRunningSubagentIds` 查 isSubagentRunning 事实；无绑定
 *   subagentId 的 step 仅在 `name.length <= 35` 时按精确 slug 兜底，绝不按 `agent` 类型名或 >35
 *   截断 slug 误锁其它成员；不按 stepIndex 匹配）。effect frontier 无子代理记录按本地已释放处理；
 *   查询抛错按未释放 fail-closed。
 * - modelAvailable：frontier 生效候选模型（run.modelOverride ?? step.model，与引擎
 *   resume-facts 同口径）经注入 `isModelAvailable`（组合根接 isWorkflowModelAvailable 目录+凭据+scoped
 *   判定，每轮 listViews 加载一次快照）全部可用；查询抛错按不可用处理。
 * - settledReplayable 的 spill 校验结论按 (artifactsDir, ref, sha256) 内容寻址缓存至 dropSession；
 *   owner 活性探测在同一轮 listViews 内按 (pid, pidStartTimeSec) 去重（不跨轮缓存、无时间窗）。
 *
 * ops 非活跃与 ownerIsSelf 门控：
 * - 非活跃/归档会话（`isSessionActive(sessionId)` false，或探针异常 fail-closed）run 的 `ops`
 *   四项 `allowed` 全置 false（其余字段不动），runtime control.action 侧同时硬拒非活跃。
 * - `ownerIsSelf` 仅当 `ownerLiveness === 'alive'` 且 `run.owner.pid` 等于目标会话在线 pi
 *   子进程 pid（`getSessionPid`）时传 true；拿不到 pid 或 pid 不同（别的 pi 进程持有的活 run）
 *   一律传 false——防止跨进程活 owner 误放 stop / discard / setModel 按钮（fail-closed）。
 */
import { readdirSync, statSync } from 'node:fs'

import { getDataDir } from '@taiji/shared/paths'
import type { ModelSelection, WorkflowRunOps, WorkflowRunView } from '@taiji/shared/workflow-next'
import {
  applyEvent,
  deriveRunView,
  inspectResumability,
  isOwnerAlive,
  isWorkflowRunId,
  readRunLogEventsWithBytes,
  readSpillEnvelope,
  replayRun,
  RunLogStoreError,
  workflowRunLogPath,
  workflowRunSpillDir,
  workflowRunsDir,
  type OwnerLiveness,
  type SpillRef,
  type WorkflowRun,
  type WorkflowRunEvent,
} from '@zhushanwen/subagent-core/workflow'

import { logger } from '../../infra/logger.js'
import { isEnoent, toErrorMessage } from '../../utils/errors.js'
import type { WorkflowModelAvailabilitySnapshot } from '../session/session-model-guards.js'

/** 投影 IO 缝（C-comm-03：fs 直读沿用 workflow-run-events-reader 基线形态——services 层
 *  直读 node:fs 为登记过的基线债；真实文件路径构造只走 barrel workflowRunsDir /
 *  workflowRunLogPath，禁手拼）。测试注入内存替身，保持默认单测池。 */
export interface WorkflowNextProjectionIo { // oe-exempt:20261222:framework:投影 IO 端口（DI 缝；默认实现 = barrel 路径 + readRunLogEventsWithBytes 单源）
  /** run log 目录白名单枚举（实现必须过 isWorkflowRunId 过滤——wf2- 旧格式共存期拒入，裁决④）。非 ENOENT 失败抛错。 */
  listRunIds(sessionId: string): string[]
  /** 单 run 事件流全量冷读（含已消费换行字节前缀长度；缺失/损坏由实现抛 RunLogStoreError）。 */
  readEvents(sessionId: string, runId: string): { events: readonly WorkflowRunEvent[]; consumedBytes: number }
  /** run log 当前字节 size（文件不在场/不可 stat 返回 undefined；与缓存 consumedBytes 不等触发冷读）。 */
  statSize?(sessionId: string, runId: string): number | undefined
}

/** owner 活性探针缝（缺省 = barrel isOwnerAlive 真实探测；测试注入确定性三态）。 */
export type OwnerLivenessProbe = (owner: { pid: number; pidStartTimeSec?: number }) => OwnerLiveness

/** 投影装配依赖（dataDir 缺省回落 getDataDir()，io / ownerLiveness / 各探针可选注入）。 */
export interface WorkflowNextProjectionDeps { // oe-exempt:20261222:framework:投影装配依赖端口（组合根注入面，单实现常态）
  /** session 存储树数据根（组合根显式传 getDataDir()；缺省回落 getDataDir()）。 */
  dataDir?: string
  /** IO 缝（缺省 = defaultWorkflowNextProjectionIo）。 */
  io?: WorkflowNextProjectionIo
  /** owner 活性探针（缺省 = barrel isOwnerAlive）。 */
  ownerLiveness?: OwnerLivenessProbe
  /** 会话是否活跃（pi client 在线）；false 时视图 ops 四项 allowed 全 false。缺省恒 true（兼容旧测试）。 */
  isSessionActive?(sessionId: string): boolean
  /** 目标会话在线 pi 子进程 pid（ownerIsSelf 判定用）；缺省/返回 undefined → ownerIsSelf 恒 false（fail-closed）。 */
  getSessionPid?(sessionId: string): number | undefined
  /** 指定 subagentId 集合是否有运行中子代理（按 step.subagentId 精确判定，runtime 子代理缓存 isSubagentRunning）；查询异常 fail-closed。 */
  hasRunningSubagentIds?(sessionId: string, subagentIds: readonly string[]): boolean
  /** 无绑定 subagentId 的兜底：精确 slug（仅传 name.length <= 35 未截断的 step.name）在 run 下是否有运行中子代理；不匹配 agent 类型名。 */
  hasRunningWorkflowSlugs?(sessionId: string, runId: string, slugs: readonly string[]): boolean
  /** 每轮 listViews 模型可用性输入快照（providers/scopedModels/credentialIds 各读一次往下传，防逐 run 重读磁盘）；未注入不加载快照。 */
  loadModelAvailabilitySnapshot?(): WorkflowModelAvailabilitySnapshot
  /** 模型可用判据（组合根注入 isWorkflowModelAvailable，收本轮快照）；缺省恒 true（测试兼容）。 */
  isModelAvailable?(model: ModelSelection, snapshot?: WorkflowModelAvailabilitySnapshot): boolean
  /** spill 严格校验缝（缺省 = barrel readSpillEnvelope；抛错 = 不可回放），结果按 (artifactsDir, ref, sha256) 内容寻址缓存。 */
  verifySpill?(spill: SpillRef, artifactsDir: string): void
}

function resolveDataDir(dataDir?: string): string {
  return dataDir ?? getDataDir()
}

/** 子代理 slug 截断长度上限：step.name 不超过该长度时 slug 未被截断，可作精确 slug 兜底比对。 */
const SLUG_UNTRUNCATED_MAX_LENGTH = 35

/** run log 目录枚举（readdir + isWorkflowRunId 白名单过滤；目录不在场 ENOENT = 枚举成功且无 run；非 ENOENT 异常 warn 并抛出，不伪装空目录）。 */
function listRunIdsFromDisk(sessionId: string, dataDir?: string): string[] {
  try {
    const entries = readdirSync(workflowRunsDir(sessionId, resolveDataDir(dataDir)))
    return entries
      .filter((name) => name.endsWith('.jsonl') && isWorkflowRunId(name.slice(0, -'.jsonl'.length)))
      .map((name) => name.slice(0, -'.jsonl'.length))
  } catch (err) {
    if (isEnoent(err)) return []
    logger.warn('[workflow-next-projection] list runs dir failed', { sessionId, error: toErrorMessage(err) })
    throw err
  }
}

/** 缺省 IO：barrel 路径推导 + readRunLogEventsWithBytes 直读（常规文件前置/EOF 残余尾忽略语义在 barrel）。 */
export function defaultWorkflowNextProjectionIo(dataDir?: string): WorkflowNextProjectionIo {
  const base = resolveDataDir(dataDir)
  return {
    listRunIds: (sessionId) => listRunIdsFromDisk(sessionId, base),
    readEvents: (sessionId, runId) => {
      const { events, consumedBytes } = readRunLogEventsWithBytes(workflowRunLogPath(sessionId, runId, base))
      return { events, consumedBytes }
    },
    statSize: (sessionId, runId) => {
      try {
        return statSync(workflowRunLogPath(sessionId, runId, base)).size
      } catch (err) {
        if (!isEnoent(err)) {
          logger.warn('[workflow-next-projection] stat run log size failed', { sessionId, runId, error: toErrorMessage(err) })
        }
        return undefined
      }
    },
  }
}

/** 单 run 投影条目：重放实体 + 原始事件流 + 上次冷读实际消费的换行终止字节前缀长度（consumedBytes）。 */
interface ProjectedRun { // oe-exempt:20261222:framework:投影内部 per-run 状态形状（单实现常态）
  run: WorkflowRun
  events: WorkflowRunEvent[]
  consumedBytes?: number
}

/** per-session 投影。策略详见类头注释。 */
export class WorkflowNextProjection {
  private readonly sessions = new Map<string, Map<string, ProjectedRun>>()
  /** per-session spill 内容寻址校验缓存（key = [artifactsDir, ref, sha256] JSON → 校验布尔；同 sha256 内容结论不变，无时间窗）。 */
  private readonly spillVerifyCache = new Map<string, Map<string, boolean>>()
  private readonly dataDir: string
  private readonly io: WorkflowNextProjectionIo
  private readonly ownerLiveness: OwnerLivenessProbe
  private readonly isSessionActive: (sessionId: string) => boolean
  private readonly getSessionPid: ((sessionId: string) => number | undefined) | undefined
  private readonly hasRunningSubagentIds: (sessionId: string, subagentIds: readonly string[]) => boolean
  private readonly hasRunningWorkflowSlugs: (sessionId: string, runId: string, slugs: readonly string[]) => boolean
  private readonly loadModelAvailabilitySnapshot: (() => WorkflowModelAvailabilitySnapshot) | undefined
  private readonly isModelAvailable: (model: ModelSelection, snapshot?: WorkflowModelAvailabilitySnapshot) => boolean
  private readonly verifySpill: (spill: SpillRef, artifactsDir: string) => void

  constructor(deps: WorkflowNextProjectionDeps = {}) {
    this.dataDir = resolveDataDir(deps.dataDir)
    this.io = deps.io ?? defaultWorkflowNextProjectionIo(this.dataDir)
    this.ownerLiveness = deps.ownerLiveness ?? isOwnerAlive
    this.isSessionActive = deps.isSessionActive ?? (() => true)
    this.getSessionPid = deps.getSessionPid
    this.hasRunningSubagentIds = deps.hasRunningSubagentIds ?? (() => false)
    this.hasRunningWorkflowSlugs = deps.hasRunningWorkflowSlugs ?? (() => false)
    this.loadModelAvailabilitySnapshot = deps.loadModelAvailabilitySnapshot
    this.isModelAvailable = deps.isModelAvailable ?? (() => true)
    this.verifySpill = deps.verifySpill ?? ((spill, artifactsDir) => { readSpillEnvelope(spill, artifactsDir) })
  }

  /**
   * 事件帧入口（ingestion 调用）：seq 缺口策略见类头注释。
   * @returns true = 事件已增量应用 / 已属已知幂等重复 / 冷读后已被覆盖；false = 未应用（
   * 非法 runId / 冷读后仍缺该 seq / 不变量违反作废内存态）。
   */
  applyEvent(sessionId: string, runId: string, event: WorkflowRunEvent): boolean {
    if (!isWorkflowRunId(runId)) return false
    const runs = this.partitionOf(sessionId)
    const current = runs.get(runId)
    if (current === undefined || event.seq > current.run.seq + 1) {
      // 首帧 / 丢帧缺口：冷读重放补齐（磁盘事件流 ≥ 推送水位，提交后推送契约）。
      this.replayRunCold(sessionId, runId)
      const after = this.sessions.get(sessionId)?.get(runId)
      if (after !== undefined && event.seq <= after.run.seq) return true
      logger.warn('[workflow-next-projection] event ahead of replayed log (frame dropped, next frame/list re-triggers cold read)', {
        runId,
        seq: event.seq,
        diskSeq: after?.run.seq ?? 0,
        sessionId,
      })
      return false
    }
    if (event.seq <= current.run.seq) return true // 迟到/重复帧：seq 单调判据幂等覆盖
    try {
      const next = applyEvent(current.run, event)
      // 增量 fold 不伪造磁盘字节数：保留上次冷读 consumedBytes，下次 listViews 比对磁盘 size 不等即冷读对齐。
      runs.set(runId, {
        run: next,
        events: [...current.events, event],
        ...(current.consumedBytes !== undefined ? { consumedBytes: current.consumedBytes } : {}),
      })
      return true
    } catch (err) {
      // 不变量违反的异常流：作废内存态（下次 listViews 访问按磁盘冷读收敛），warn 留痕。
      runs.delete(runId)
      logger.warn('[workflow-next-projection] apply failed — in-memory state dropped, next list cold-reads run log', {
        runId,
        seq: event.seq,
        sessionId,
        error: toErrorMessage(err),
      })
      return false
    }
  }

  /**
   * run 视图列表（session.workflowNextList 数据源）：每次先列磁盘 runId（枚举成功才清幽灵项；
   * 枚举失败保留内存视图防误删）并逐 run stat size，对「内存缺失」或「size 与缓存 consumedBytes
   * 不同 / 水位无效」的 run 全量冷读覆盖。读路径 peek 分区，磁盘零 run 时不永久建空 Map 分区。
   * 派生视图时同一轮内 owner 活性探测去重、模型可用性快照只加载一次、spill 校验走内容寻址缓存。
   * 输出按 createdAt 升序（同 ts 按 runId 稳定序）。
   */
  listViews(sessionId: string): WorkflowRunView[] {
    const disk = this.listDiskRunIds(sessionId)
    const existing = this.sessions.get(sessionId) // peek：无内存分区时先看磁盘结果，不为空分区永久建 Map
    if (existing === undefined && (!disk.ok || disk.ids.length === 0)) return []

    const runs = existing ?? this.partitionOf(sessionId)
    if (disk.ok) {
      const diskIds = new Set(disk.ids)
      for (const cachedId of [...runs.keys()]) {
        if (!diskIds.has(cachedId)) runs.delete(cachedId)
      }
      for (const runId of disk.ids) {
        const current = runs.get(runId)
        const logSize = this.logSizeOf(sessionId, runId)
        // 水位 = 已消费换行字节前缀 consumedBytes：size !== consumedBytes（含缓存缺失或 size undefined）
        // 保守冷读。EOF 残余尾在场时 size > consumedBytes 多一次幂等重读；残余尾补全或截断重写后
        // 磁盘 size 必偏离旧 consumedBytes 而触发冷读（等长重写残余尾也不会漏刷）。
        if (current === undefined || current.consumedBytes === undefined || logSize === undefined || logSize !== current.consumedBytes) {
          this.replayRunCold(sessionId, runId)
        }
      }
    }
    if (runs.size === 0) {
      if (existing === undefined) this.sessions.delete(sessionId)
      return []
    }
    const active = this.sessionActive(sessionId)
    const roundOwners = new Map<string, OwnerLiveness>()
    let snapshotLoaded = false
    let snapshotValue: WorkflowModelAvailabilitySnapshot | undefined
    const getModelSnapshot = (): WorkflowModelAvailabilitySnapshot | undefined => {
      if (!snapshotLoaded) {
        snapshotLoaded = true
        snapshotValue = this.loadModelAvailabilitySnapshot?.()
      }
      return snapshotValue
    }
    const views = [...runs.values()].map((state) => this.deriveView(sessionId, state, active, roundOwners, getModelSnapshot))
    views.sort((a, b) => (a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : (a.runId < b.runId ? -1 : 1)))
    return views
  }

  /** 会话销毁清理（组合根 setOnSessionDestroyed 增量挂载；幂等，含 spill 校验缓存一并释放）。 */
  dropSession(sessionId: string): void {
    this.sessions.delete(sessionId)
    this.spillVerifyCache.delete(sessionId)
  }

  // ── 内部 ────────────────────────────────────────────────────────────────────

  /** 分区取用（get-or-create；只在写路径调用——查询路径 peek）。 */
  private partitionOf(sessionId: string): Map<string, ProjectedRun> {
    let runs = this.sessions.get(sessionId)
    if (runs === undefined) {
      runs = new Map()
      this.sessions.set(sessionId, runs)
    }
    return runs
  }

  /** 磁盘 runId 枚举结果（区分枚举成功含空数组 vs 枚举失败；失败时调用方不清内存项）。 */
  private listDiskRunIds(sessionId: string): { ok: true; ids: string[] } | { ok: false } {
    try {
      return { ok: true, ids: this.io.listRunIds(sessionId).filter((runId) => isWorkflowRunId(runId)) }
    } catch (err) {
      logger.warn('[workflow-next-projection] listRunIds failed — keeping in-memory views for this read', {
        sessionId,
        error: toErrorMessage(err),
      })
      return { ok: false }
    }
  }

  /** run log size 读取（IO 缝未实现或抛错返回 undefined，warn 留痕，不阻塞读路径）。 */
  private logSizeOf(sessionId: string, runId: string): number | undefined {
    if (this.io.statSize === undefined) return undefined
    try {
      return this.io.statSize(sessionId, runId)
    } catch (err) {
      logger.warn('[workflow-next-projection] statSize failed', { sessionId, runId, error: toErrorMessage(err) })
      return undefined
    }
  }

  /** 单 run 冷读重放（listViews 水位收敛 / applyEvent 缺口补读共用；记录本次实际消费的换行字节前缀 consumedBytes）。 */
  private replayRunCold(sessionId: string, runId: string): void {
    if (!isWorkflowRunId(runId)) return
    const runs = this.partitionOf(sessionId)
    let readResult: { events: readonly WorkflowRunEvent[]; consumedBytes: number }
    try {
      readResult = this.io.readEvents(sessionId, runId)
    } catch (err) {
      if (err instanceof RunLogStoreError && err.kind === 'missing') {
        // run log 不在场（尚未落盘 / 已随会话删除）：内存态一并移除（磁盘是事实源）。
        runs.delete(runId)
        return
      }
      // 损坏 / 非常规文件 / IO：保留既有内存态（若有），warn 留痕。
      logger.warn('[workflow-next-projection] cold read failed — keeping previous in-memory state (if any)', {
        runId,
        sessionId,
        error: toErrorMessage(err),
      })
      return
    }
    try {
      const run = replayRun([...readResult.events])
      runs.set(runId, {
        run,
        events: [...readResult.events],
        ...(typeof readResult.consumedBytes === 'number' ? { consumedBytes: readResult.consumedBytes } : {}),
      })
    } catch (err) {
      // 损坏流（I2 首帧缺失/seq 断档等）：不产内存态；warn 留痕（fail-visible）。
      logger.warn('[workflow-next-projection] replay failed — run skipped in projection', {
        runId,
        sessionId,
        error: toErrorMessage(err),
      })
    }
  }

  private sessionActive(sessionId: string): boolean {
    try {
      return this.isSessionActive(sessionId)
    } catch (err) {
      logger.warn('[workflow-next-projection] isSessionActive probe failed — ops gated closed', {
        sessionId,
        error: toErrorMessage(err),
      })
      return false
    }
  }

  /** 目标会话在线 pi pid 探针（未注入/异常 fail-closed 返回 undefined）。 */
  private sessionPidOf(sessionId: string): number | undefined {
    if (this.getSessionPid === undefined) return undefined
    try {
      return this.getSessionPid(sessionId)
    } catch (err) {
      logger.warn('[workflow-next-projection] getSessionPid probe failed — ownerIsSelf=false (fail-closed)', {
        sessionId,
        error: toErrorMessage(err),
      })
      return undefined
    }
  }

  /** 同一轮 listViews 内 owner 活性按 (pid, pidStartTimeSec) 去重（跨轮仍现查保证死亡感知，无时间窗缓存）。 */
  private ownerLivenessOf(owner: { pid: number; pidStartTimeSec?: number }, roundCache: Map<string, OwnerLiveness>): OwnerLiveness {
    const key = `${owner.pid}:${owner.pidStartTimeSec ?? ''}`
    const hit = roundCache.get(key)
    if (hit !== undefined) return hit
    const value = this.ownerLiveness(owner)
    roundCache.set(key, value)
    return value
  }

  /** 内容寻址 spill 校验（同 sha256 校验结论不变；未命中才读盘/sha256，结论缓存至 dropSession）。 */
  private spillReplayable(sessionId: string, spill: SpillRef, artifactsDir: string, runId: string, stepIndex: number): boolean {
    const cacheKey = JSON.stringify([artifactsDir, spill.ref, spill.sha256])
    const cached = this.spillVerifyCache.get(sessionId)?.get(cacheKey)
    if (cached !== undefined) return cached
    let ok = true
    try {
      this.verifySpill(spill, artifactsDir)
    } catch (err) {
      ok = false
      logger.warn('[workflow-next-projection] settled step spill unreadable — replay unavailable', {
        sessionId,
        runId,
        stepIndex,
        error: toErrorMessage(err),
      })
    }
    let sessionCache = this.spillVerifyCache.get(sessionId)
    if (sessionCache === undefined) {
      sessionCache = new Map()
      this.spillVerifyCache.set(sessionId, sessionCache)
    }
    sessionCache.set(cacheKey, ok)
    return ok
  }

  /** 视图派生（barrel deriveRunView 单源 + 本地可续事实 + 非活跃与 ownerIsSelf 门控）。 */
  private deriveView(
    sessionId: string,
    state: ProjectedRun,
    active: boolean,
    roundOwners: Map<string, OwnerLiveness>,
    getModelSnapshot: () => WorkflowModelAvailabilitySnapshot | undefined,
  ): WorkflowRunView {
    const ownerLiveness = state.run.owner === undefined ? undefined : this.ownerLivenessOf(state.run.owner, roundOwners)
    const facts = this.collectResumabilityFacts(sessionId, state.run, ownerLiveness, getModelSnapshot)
    const resumability = inspectResumability({
      status: state.run.status,
      ...(ownerLiveness !== undefined ? { ownerLiveness } : {}),
      ...facts,
    })
    const sessionPid = ownerLiveness === 'alive' ? this.sessionPidOf(sessionId) : undefined
    const ownerIsSelf =
      ownerLiveness === 'alive'
      && state.run.owner !== undefined
      && sessionPid !== undefined
      && state.run.owner.pid === sessionPid
    const view = deriveRunView({
      run: state.run,
      events: state.events,
      ownerLiveness,
      ownerIsSelf,
      resumability,
      artifactsDir: workflowRunSpillDir(sessionId, this.dataDir),
      runLogPath: workflowRunLogPath(sessionId, state.run.runId, this.dataDir),
    })
    if (!active) {
      view.ops = closedOps(view.ops)
    }
    return view
  }

  /** settled 步的 result / spill 是否可重放（缺二者 warn 不可重放，spill 不可读亦不可重放）。 */
  private settledStepsReplayable(sessionId: string, run: WorkflowRun, artifactsDir: string): boolean {
    for (const step of run.steps) {
      if (step.status !== 'done' && step.status !== 'failed') continue
      if (step.result !== undefined) continue
      if (step.spill === undefined) {
        logger.warn('[workflow-next-projection] settled step missing both result and spill', {
          sessionId,
          runId: run.runId,
          stepIndex: step.stepIndex,
        })
        return false
      }
      if (!this.spillReplayable(sessionId, step.spill, artifactsDir, run.runId, step.stepIndex)) return false
    }
    return true
  }

  /**
   * frontierReleased：优先按各 frontier step 绑定 subagentId 精确判在跑；无绑定 id 时仅在
   * step.name.length <= 35（slug 截断上限内未截断）按 parentRunId + 精确 slug 兜底。长 name
   * slug 截断不可靠、agent 是类型名（general-purpose 等）会误锁其它同名类型成员——两者均不参与
   * 匹配；绑定 id 缺失时不据此误锁，由引擎权威预检裁决并 fail-visible。
   */
  private frontierReleasedFact(sessionId: string, run: WorkflowRun, frontier: WorkflowRun["steps"][number][]): boolean {
    const agentFrontier = frontier.filter((step) => step.kind === 'agent')
    const subagentIds = agentFrontier
      .map((step) => step.subagentId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
    const slugs = agentFrontier
      .filter((step) => step.subagentId === undefined || step.subagentId === '')
      .filter((step) => step.name.length <= SLUG_UNTRUNCATED_MAX_LENGTH)
      .map((step) => step.name)
    try {
      if (subagentIds.length > 0 && this.hasRunningSubagentIds(sessionId, subagentIds)) return false
      if (slugs.length > 0 && this.hasRunningWorkflowSlugs(sessionId, run.runId, slugs)) return false
      return true
    } catch (err) {
      logger.warn('[workflow-next-projection] frontier subagent query failed — treated as NOT released (fail-closed)', {
        sessionId,
        runId: run.runId,
        error: toErrorMessage(err),
      })
      return false
    }
  }

  /** frontier 步的 effective model（run.modelOverride ?? step.model）是否仍可用（查询异常按不可用）。 */
  private frontierModelsAvailable(
    sessionId: string,
    run: WorkflowRun,
    frontier: WorkflowRun["steps"][number][],
    getModelSnapshot: () => WorkflowModelAvailabilitySnapshot | undefined,
  ): boolean {
    for (const step of frontier) {
      const selection = run.modelOverride ?? step.model
      try {
        if (!this.isModelAvailable(selection, getModelSnapshot())) return false
      } catch (err) {
        logger.warn('[workflow-next-projection] model availability query failed — treated as unavailable', {
          sessionId,
          runId: run.runId,
          model: `${selection.provider}/${selection.modelId}`,
          error: toErrorMessage(err),
        })
        return false
      }
    }
    return true
  }

  /** 采集 inspectResumability 第 2-4 步三事实（仅在前两步可过的状态下做 IO，见类头注释）。 */
  private collectResumabilityFacts(
    sessionId: string,
    run: WorkflowRun,
    ownerLiveness: OwnerLiveness | undefined,
    getModelSnapshot: () => WorkflowModelAvailabilitySnapshot | undefined,
  ): { settledReplayable: boolean; frontierReleased: boolean; modelAvailable: boolean } {
    const needsFacts = run.status === 'interrupted' || (run.status === 'running' && ownerLiveness === 'dead')
    if (!needsFacts) return { settledReplayable: true, frontierReleased: true, modelAvailable: true }
    const artifactsDir = workflowRunSpillDir(sessionId, this.dataDir)
    const frontier = run.steps.filter((step) => step.status === 'interrupted' || step.status === 'running')
    return {
      settledReplayable: this.settledStepsReplayable(sessionId, run, artifactsDir),
      frontierReleased: this.frontierReleasedFact(sessionId, run, frontier),
      modelAvailable: this.frontierModelsAvailable(sessionId, run, frontier, getModelSnapshot),
    }
  }
}

/** 非活跃会话 ops 收敛：四项 allowed 全 false，保留各自其余字段（不破坏原有 code/reason 结构）。 */
function closedOps(ops: WorkflowRunOps): WorkflowRunOps {
  return {
    stop: { ...ops.stop, allowed: false },
    discard: { ...ops.discard, allowed: false },
    resume: { ...ops.resume, allowed: false },
    setModel: { ...ops.setModel, allowed: false },
  }
}
