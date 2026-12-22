/**
 * workflow-next 运行投影：per-session Map 分区的只读投影（redesign §3.1 读侧、§8.2 派生）。
 *
 * 职责边界：runtime 侧**只读**——投影只消费已提交的事件（extension WorkflowService 是唯一
 * 写权威），不自建第二套 fold：事件应用（applyEvent / replayRun）与视图派生（deriveRunView）
 * 全部复用 `@zhushanwen/subagent-core/workflow` barrel 同一实现（设计 §11「runtime 行」红线）。
 *
 * 「拉为主」读侧收敛（P1-1：内存 Map 只是加速缓存，磁盘 run log 才是真相）：
 * - `listViews` 每次调用先经 `io.listRunIds` 列磁盘 runId，并对每个磁盘 runId stat 一次
 *   run log size（`io.statSize`）：凡「内存分区无此 run」或「当前 size 与上次重放记录不一致」
 *   即调 `replayRunCold` 全量冷读覆盖内存态（单 run 损坏/读取失败 warn 保留旧态或跳过，不拖垮
 *   整表）。`replayRunCold` 先 stat size 再 readEvents——若读期间文件继续追加，记录的 size ≤
 *   已读字节数，下一次 listViews 的 stat 必再次不一致而补冷读，绝不把未读增量误判为已同步。
 * - 因此推送完全丢失、已缓存 run 的后续事件帧丢失、applyEvent 异常作废内存态、外部进程写入，
 *   下一次拉列表都必按磁盘文件 size 水位收敛（正常增量推送后 size 未同步也只多一次幂等冷读）。
 *
 * 事件帧增量策略（丢帧按 seq 补读的事件驱动实现，非轮询非定时——ADR-0190/ADR-0122）：
 * - `seq === 已知 seq+1` → barrel applyEvent 增量应用（保留上次记录的 logSize，下次拉列表
 *   stat 不一致时冷读一次对齐磁盘字节水位）；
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
 *   （注入 `frontierMemberActive` 查 runtime 子代理投影的 isSubagentRunning 事实，按
 *   (runId, step.name) 匹配——对应扩展成员名 `opts.description ?? opts.agent`；不按 stepIndex
 *   匹配：子代理记录的 stepIndex 只在首次创建写入，跨 step revive 后仍是旧 stepIndex）。effect
 *   frontier 无子代理记录，按本地已释放处理；查询抛错按未释放 fail-closed。
 * - modelAvailable：frontier 生效候选模型（run.modelOverride ?? step.model，与引擎
 *   resume-facts 同口径）经注入 `isModelAvailable`（组合根接 configService 目录+凭据判定）
 *   全部可用；查询抛错按不可用处理。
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
  readRunLogEvents,
  readSpillEnvelope,
  replayRun,
  RunLogStoreError,
  workflowRunLogPath,
  workflowRunSpillDir,
  workflowRunsDir,
  type OwnerLiveness,
  type WorkflowRun,
  type WorkflowRunEvent,
} from '@zhushanwen/subagent-core/workflow'

import { logger } from '../../infra/logger.js'
import { isEnoent, toErrorMessage } from '../../utils/errors.js'

/** 投影 IO 缝（C-comm-03：fs 直读沿用 workflow-run-events-reader 基线形态——services 层
 *  直读 node:fs 为登记过的基线债；真实文件路径构造只走 barrel workflowRunsDir /
 *  workflowRunLogPath，禁手拼）。测试注入内存替身，保持默认单测池。 */
export interface WorkflowNextProjectionIo { // oe-exempt:20261222:framework:投影 IO 端口（DI 缝；默认实现 = barrel 路径 + readRunLogEvents 单源）
  /** run log 目录白名单枚举（实现必须过 isWorkflowRunId 过滤——wf2- 旧格式共存期拒入，裁决④）。 */
  listRunIds(sessionId: string): string[]
  /** 单 run 事件流全量冷读（缺失/损坏由实现抛 RunLogStoreError）。 */
  readEvents(sessionId: string, runId: string): readonly WorkflowRunEvent[]
  /** run log 当前字节 size（文件不在场/不可 stat 返回 undefined；缺省实现时 listViews 只对内存缺失冷读）。 */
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
  /** 指定 frontier 成员名（step.name）是否仍有运行中子代理（runtime 子代理投影事实）；查询异常由投影 fail-closed。 */
  frontierMemberActive?(sessionId: string, runId: string, name: string): boolean
  /** 模型在当前目录/凭据下是否可用（组合根注入 configService 查询）；缺省恒 true（测试兼容）。 */
  isModelAvailable?(model: ModelSelection): boolean
}

function resolveDataDir(dataDir?: string): string {
  return dataDir ?? getDataDir()
}

/** run log 目录枚举（readdir + isWorkflowRunId 白名单过滤；目录不在场 = 无 run；非 ENOENT 异常 warn）。 */
function listRunIdsFromDisk(sessionId: string, dataDir?: string): string[] {
  try {
    const entries = readdirSync(workflowRunsDir(sessionId, resolveDataDir(dataDir)))
    return entries
      .filter((name) => name.endsWith('.jsonl') && isWorkflowRunId(name.slice(0, -'.jsonl'.length)))
      .map((name) => name.slice(0, -'.jsonl'.length))
  } catch (err) {
    if (!isEnoent(err)) {
      logger.warn('[workflow-next-projection] list runs dir failed', { sessionId, error: toErrorMessage(err) })
    }
    return []
  }
}

/** 缺省 IO：barrel 路径推导 + readRunLogEvents 直读（常规文件前置/EOF 残余尾忽略语义在 barrel）。 */
export function defaultWorkflowNextProjectionIo(dataDir?: string): WorkflowNextProjectionIo {
  const base = resolveDataDir(dataDir)
  return {
    listRunIds: (sessionId) => listRunIdsFromDisk(sessionId, base),
    readEvents: (sessionId, runId) => readRunLogEvents(workflowRunLogPath(sessionId, runId, base)),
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

/** 单 run 投影条目：重放实体 + 原始事件流（视图派生 createdAt / usageTotal 的事件事实源）+ 上次重放同步的 run log size。 */
interface ProjectedRun { // oe-exempt:20261222:framework:投影内部 per-run 状态形状（单实现常态）
  run: WorkflowRun
  events: WorkflowRunEvent[]
  logSize?: number
}

/** per-session 投影。策略详见类头注释。 */
export class WorkflowNextProjection {
  private readonly sessions = new Map<string, Map<string, ProjectedRun>>()
  private readonly dataDir: string
  private readonly io: WorkflowNextProjectionIo
  private readonly ownerLiveness: OwnerLivenessProbe
  private readonly isSessionActive: (sessionId: string) => boolean
  private readonly getSessionPid: ((sessionId: string) => number | undefined) | undefined
  private readonly frontierMemberActive: (sessionId: string, runId: string, name: string) => boolean
  private readonly isModelAvailable: (model: ModelSelection) => boolean

  constructor(deps: WorkflowNextProjectionDeps = {}) {
    this.dataDir = resolveDataDir(deps.dataDir)
    this.io = deps.io ?? defaultWorkflowNextProjectionIo(this.dataDir)
    this.ownerLiveness = deps.ownerLiveness ?? isOwnerAlive
    this.isSessionActive = deps.isSessionActive ?? (() => true)
    this.getSessionPid = deps.getSessionPid
    this.frontierMemberActive = deps.frontierMemberActive ?? (() => false)
    this.isModelAvailable = deps.isModelAvailable ?? (() => true)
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
      // 保留重放时的 logSize：推送帧不一定等于磁盘最新尾部，下次 listViews stat 比对触发一次幂等冷读对齐。
      runs.set(runId, {
        run: next,
        events: [...current.events, event],
        ...(current.logSize !== undefined ? { logSize: current.logSize } : {}),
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
   * run 视图列表（session.workflowNextList 数据源）：每次先列磁盘 runId 并逐 run stat size，
   * 对「内存缺失」或「size 与上次同步记录不同」的 run 全量冷读覆盖（推送丢失 / 已缓存 run
   * 磁盘追加 / 内存态被作废后的「拉为主」收敛点），再由重放实体 + 事件流派生视图（非活跃
   * 会话 ops 四项 allowed 全 false）。输出按 createdAt 升序（同 ts 按 runId 稳定序）。
   */
  listViews(sessionId: string): WorkflowRunView[] {
    const runs = this.partitionOf(sessionId)
    for (const runId of this.listDiskRunIds(sessionId)) {
      const current = runs.get(runId)
      const logSize = this.logSizeOf(sessionId, runId)
      if (current === undefined || logSize !== current.logSize) {
        this.replayRunCold(sessionId, runId)
      }
    }
    const active = this.sessionActive(sessionId)
    const views = [...runs.values()].map((state) => this.deriveView(sessionId, state, active))
    views.sort((a, b) => (a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : (a.runId < b.runId ? -1 : 1)))
    return views
  }

  /** 会话销毁清理（组合根 setOnSessionDestroyed 增量挂载；幂等）。 */
  dropSession(sessionId: string): void {
    this.sessions.delete(sessionId)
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

  /** 磁盘 runId 枚举（过滤非白名单形态；IO 枚举抛错 warn 并回空列表，不拖垮已有内存视图）。 */
  private listDiskRunIds(sessionId: string): string[] {
    try {
      return this.io.listRunIds(sessionId).filter((runId) => isWorkflowRunId(runId))
    } catch (err) {
      logger.warn('[workflow-next-projection] listRunIds failed — keeping in-memory views for this read', {
        sessionId,
        error: toErrorMessage(err),
      })
      return []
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

  /** 单 run 冷读重放（listViews 水位收敛 / applyEvent 缺口补读共用；先 stat 后 read，重放后覆盖内存分区）。 */
  private replayRunCold(sessionId: string, runId: string): void {
    if (!isWorkflowRunId(runId)) return
    const runs = this.partitionOf(sessionId)
    // 先 stat 再 read：读期间文件若继续追加，记录 size 只会偏小（下次 listViews 再补一次幂等冷读），不会虚高漏读。
    const logSize = this.logSizeOf(sessionId, runId)
    let events: readonly WorkflowRunEvent[]
    try {
      events = this.io.readEvents(sessionId, runId)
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
      const run = replayRun([...events])
      runs.set(runId, {
        run,
        events: [...events],
        ...(logSize !== undefined ? { logSize } : {}),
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

  /** 视图派生（barrel deriveRunView 单源 + 本地可续事实 + 非活跃与 ownerIsSelf 门控）。 */
  private deriveView(sessionId: string, state: ProjectedRun, active: boolean): WorkflowRunView {
    const ownerLiveness = state.run.owner === undefined ? undefined : this.ownerLiveness(state.run.owner)
    const facts = this.collectResumabilityFacts(sessionId, state.run, ownerLiveness)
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

  /** 采集 inspectResumability 第 2-4 步三事实（仅在前两步可过的状态下做 IO，见类头注释）。 */
  private collectResumabilityFacts(
    sessionId: string,
    run: WorkflowRun,
    ownerLiveness: OwnerLiveness | undefined,
  ): { settledReplayable: boolean; frontierReleased: boolean; modelAvailable: boolean } {
    const needsFacts = run.status === 'interrupted' || (run.status === 'running' && ownerLiveness === 'dead')
    if (!needsFacts) return { settledReplayable: true, frontierReleased: true, modelAvailable: true }

    let settledReplayable = true
    const artifactsDir = workflowRunSpillDir(sessionId, this.dataDir)
    for (const step of run.steps) {
      if (step.status !== 'done' && step.status !== 'failed') continue
      if (step.result !== undefined) continue
      if (step.spill === undefined) {
        logger.warn('[workflow-next-projection] settled step missing both result and spill', {
          sessionId,
          runId: run.runId,
          stepIndex: step.stepIndex,
        })
        settledReplayable = false
        break
      }
      try {
        readSpillEnvelope(step.spill, artifactsDir)
      } catch (err) {
        logger.warn('[workflow-next-projection] settled step spill unreadable — replay unavailable', {
          sessionId,
          runId: run.runId,
          stepIndex: step.stepIndex,
          error: toErrorMessage(err),
        })
        settledReplayable = false
        break
      }
    }

    const frontier = run.steps.filter((step) => step.status === 'interrupted' || step.status === 'running')
    let frontierReleased = true
    for (const step of frontier) {
      if (step.kind !== 'agent') continue
      try {
        if (this.frontierMemberActive(sessionId, run.runId, step.name)) {
          frontierReleased = false
          break
        }
      } catch (err) {
        logger.warn('[workflow-next-projection] frontier subagent query failed — treated as NOT released (fail-closed)', {
          sessionId,
          runId: run.runId,
          stepIndex: step.stepIndex,
          error: toErrorMessage(err),
        })
        frontierReleased = false
        break
      }
    }

    let modelAvailable = true
    for (const step of frontier) {
      const selection = run.modelOverride ?? step.model
      try {
        if (!this.isModelAvailable(selection)) {
          modelAvailable = false
          break
        }
      } catch (err) {
        logger.warn('[workflow-next-projection] model availability query failed — treated as unavailable', {
          sessionId,
          runId: run.runId,
          model: `${selection.provider}/${selection.modelId}`,
          error: toErrorMessage(err),
        })
        modelAvailable = false
        break
      }
    }

    return { settledReplayable, frontierReleased, modelAvailable }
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
