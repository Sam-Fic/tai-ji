/**
 * workflow-next 运行投影：per-session Map 分区的只读投影（redesign §3.1 读侧、§8.2 派生）。
 *
 * 职责边界：runtime 侧**只读**——投影只消费已提交的事件（extension WorkflowService 是唯一
 * 写权威），不自建第二套 fold：事件应用（applyEvent / replayRun）与视图派生（deriveRunView）
 * 全部复用 `@zhushanwen/subagent-core/workflow` barrel 同一实现（设计 §11「runtime 行」红线）。
 *
 * 投影策略（丢帧按 seq 补读的构造性实现，非轮询非定时——ADR-0190/ADR-0122 时间纪律）：
 * - 事件帧到达（ingestion 调 applyEvent）：`seq === 已知 seq+1` → barrel applyEvent 增量应用；
 *   `seq <= 已知 seq` → 迟到/重复帧，seq 单调判据幂等丢弃；`seq > 已知 seq+1`（丢帧缺口）
 *   或该 run 无内存态（首帧/进程重启）→ 触发该 run 冷读重放补齐（readRunLogEvents 全量 +
 *   barrel replayRun 重建，事件流即磁盘真相；提交后推送契约保证冷读 ≥ 推送水位）。
 * - 冷读后残缺口（推送早于落盘可见的窄窗口）：保留重放结果并丢弃该帧（warn 留痕），该 run
 *   下一帧再次触发缺口冷读——事件驱动收敛，无任何时间窗。
 * - 增量应用抛错（不变量违反的异常流）：作废该 run 内存态（下次访问冷读收敛），warn 留痕
 *   fail-visible，不让单 run 异常流污染投影整体。
 *
 * 会话分区（ADR-0049 范式）：Map 按 sessionId 分区、按 runId 分条目；分区只在本类内读写，
 * 对外只暴露查询与事件入口（query + transition 形态）。会话销毁由组合根经
 * setOnSessionDestroyed 挂 dropSession（增量注册，不挤占既有 handler）。
 *
 * 视图派生的读侧事实近似（redesign §6.3/§8.2）：inspectResumability / deriveOps 的
 * settledReplayable / frontierReleased / modelAvailable 三事实在本进程不可查（归引擎侧
 * WorkflowService 终判）——读侧投影传 true 乐观占位，UI 按视图 ops 渲染按钮，实际执行由
 * extension 服务侧真实裁决拒绝（WorkflowOpError 显式上报）。ops 取控制面视角
 * （ownerIsSelf=true）：renderer 的变更操作经控制面薄转发到目标 session 所属 pi 进程内
 * 执行（control.ts），活 owner 进程内即 owner 自身视角；非 owner 进程的最终拒绝仍由
 * 执行侧 WorkflowService 事务裁决。owner 活性经注入探针查询（缺省 barrel isOwnerAlive）。
 */
import { readdirSync } from 'node:fs'

import type { WorkflowRunView } from '@taiji/shared/workflow-next'
import {
  applyEvent,
  deriveRunView,
  inspectResumability,
  isOwnerAlive,
  isWorkflowRunId,
  readRunLogEvents,
  replayRun,
  RunLogStoreError,
  workflowRunLogPath,
  workflowRunsDir,
  type OwnerLiveness,
  type WorkflowRun,
  type WorkflowRunEvent,
} from '@zhushanwen/subagent-core/workflow'

/** 投影 IO 缝（C-comm-03：fs 直读沿用 workflow-run-events-reader 基线形态——services 层
 *  直读 node:fs 为登记过的基线债；真实文件路径构造只走 barrel workflowRunsDir /
 *  workflowRunLogPath，禁手拼）。测试注入内存替身，保持默认单测池（不进集成门控）。 */
export interface WorkflowNextProjectionIo { // oe-exempt:20261222:framework:投影 IO 端口（DI 缝；默认实现 = barrel 路径 + readRunLogEvents 单源）
  /** run log 目录白名单枚举（实现必须过 isWorkflowRunId 过滤——wf2- 旧格式共存期拒入，裁决④）。 */
  listRunIds(sessionId: string): string[]
  /** 单 run 事件流全量冷读（缺失/损坏由实现抛 RunLogStoreError）。 */
  readEvents(sessionId: string, runId: string): readonly WorkflowRunEvent[]
}

/** owner 活性探针缝（缺省 = barrel isOwnerAlive 真实探测；测试注入确定性三态）。 */
export type OwnerLivenessProbe = (owner: { pid: number; pidStartTimeSec?: number }) => OwnerLiveness

/** 投影装配依赖（全部可选——缺省 = 环境解析数据根 + barrel IO + 真实 owner 探测）。 */
export interface WorkflowNextProjectionDeps { // oe-exempt:20261222:framework:投影装配依赖端口（组合根注入面，单实现常态）
  /** session 存储树数据根（缺省 = core 存储基座 env 解析，与 runtime 数据目录同源）。 */
  dataDir?: string
  /** IO 缝（缺省 = defaultWorkflowNextProjectionIo）。 */
  io?: WorkflowNextProjectionIo
  /** owner 活性探针（缺省 = barrel isOwnerAlive）。 */
  ownerLiveness?: OwnerLivenessProbe
}

/** run log 目录枚举（readdir + isWorkflowRunId 白名单过滤；目录不在场 = 无 run）。 */
function listRunIdsFromDisk(sessionId: string, dataDir?: string): string[] {
  let entries: string[]
  try {
    entries = readdirSync(workflowRunsDir(sessionId, dataDir))
  } catch {
    return []
  }
  return entries.filter((name) => name.endsWith('.jsonl') && isWorkflowRunId(name.slice(0, -'.jsonl'.length))).map((name) => name.slice(0, -'.jsonl'.length))
}

/** 缺省 IO：barrel 路径推导 + readRunLogEvents 直读（常规文件前置/EOF 残余尾忽略语义在 barrel）。 */
export function defaultWorkflowNextProjectionIo(dataDir?: string): WorkflowNextProjectionIo {
  return {
    listRunIds: (sessionId) => listRunIdsFromDisk(sessionId, dataDir),
    readEvents: (sessionId, runId) => readRunLogEvents(workflowRunLogPath(sessionId, runId, dataDir)),
  }
}

/** 单 run 投影条目：重放实体 + 原始事件流（视图派生 createdAt / usageTotal 的事件事实源）。 */
interface ProjectedRun { // oe-exempt:20261222:framework:投影内部 per-run 状态形状（单实现常态）
  run: WorkflowRun
  events: WorkflowRunEvent[]
}

/** per-session 投影（B5/G5-3）。策略详见类头注释。 */
export class WorkflowNextProjection {
  private readonly sessions = new Map<string, Map<string, ProjectedRun>>()
  private readonly io: WorkflowNextProjectionIo
  private readonly ownerLiveness: OwnerLivenessProbe

  constructor(deps: WorkflowNextProjectionDeps = {}) {
    this.io = deps.io ?? defaultWorkflowNextProjectionIo(deps.dataDir)
    this.ownerLiveness = deps.ownerLiveness ?? isOwnerAlive
  }

  /**
   * 事件帧入口（ingestion 调用）：seq 缺口策略见类头注释。非法 runId（含 wf2- 旧格式）
   * 直接拒入（裁决④：wf2- 共存期合法存在但不入新投影）。
   */
  applyEvent(sessionId: string, runId: string, event: WorkflowRunEvent): void {
    if (!isWorkflowRunId(runId)) return
    const runs = this.partitionOf(sessionId)
    const current = runs.get(runId)
    if (current === undefined || event.seq > current.run.seq + 1) {
      // 首帧 / 丢帧缺口：冷读重放补齐（磁盘事件流 ≥ 推送水位，提交后推送契约）。
      this.replayRunCold(sessionId, runId)
      const after = this.sessions.get(sessionId)?.get(runId)
      if (after !== undefined && event.seq > after.run.seq + 1) {
        // 冷读后仍缺帧（推送早于落盘可见的窄窗口）：保留重放态并丢弃该帧，warn 留痕；
        // 该 run 下一帧再次触发缺口冷读——事件驱动收敛，无任何时间窗。
        console.warn(
          `[workflow-next-projection] event seq=${event.seq} ahead of replayed log (run=${runId} disk seq=${after.run.seq}, session=${sessionId}) — frame dropped, next frame re-triggers cold read`,
        )
      }
      return
    }
    if (event.seq <= current.run.seq) return // 迟到/重复帧：seq 单调判据幂等丢弃
    try {
      const next = applyEvent(current.run, event)
      runs.set(runId, { run: next, events: [...current.events, event] })
    } catch (err) {
      // 不变量违反的异常流：作废内存态（下次访问冷读收敛），warn 留痕 fail-visible。
      runs.delete(runId)
      console.warn(
        `[workflow-next-projection] apply failed (run=${runId} seq=${event.seq} session=${sessionId}): ${errorMessage(err)} — in-memory state dropped, next access cold-reads the run log`,
      )
    }
  }

  /** 全分区冷读重建（读侧拉取通道的磁盘兜底；逐 run 独立——单 run 失败不拖垮整表）。 */
  rebuildCold(sessionId: string): void {
    const runs = this.partitionOf(sessionId)
    runs.clear()
    for (const runId of this.io.listRunIds(sessionId)) {
      this.replayRunCold(sessionId, runId)
    }
  }

  /**
   * run 视图列表（session.workflowNextList 数据源）：分区缺席（冷会话首拉）先冷读重建，
   * 再由重放实体 + 事件流派生视图（barrel deriveRunView，读侧事实近似见类头注释）。
   * 输出按 createdAt 升序（同 ts 按 runId 稳定序）——Map 迭代序是 readdir 序，不构成契约。
   */
  listViews(sessionId: string): WorkflowRunView[] {
    if (!this.sessions.has(sessionId)) this.rebuildCold(sessionId)
    const runs = this.sessions.get(sessionId)
    if (runs === undefined) return []
    const views = [...runs.values()].map((state) => this.deriveView(state))
    views.sort((a, b) => (a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : (a.runId < b.runId ? -1 : 1)))
    return views
  }

  /** 单 run 视图（详情/增量消费；分区缺席返回 undefined——调用方按需冷读）。 */
  viewOf(sessionId: string, runId: string): WorkflowRunView | undefined {
    const state = this.sessions.get(sessionId)?.get(runId)
    return state === undefined ? undefined : this.deriveView(state)
  }

  /** 会话销毁清理（组合根 setOnSessionDestroyed 增量挂载；幂等）。 */
  dropSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  // ── 内部 ────────────────────────────────────────────────────────────────────

  /** 分区取用（get-or-create；只在写路径调用——查询路径 peek，避免空查询造分区）。 */
  private partitionOf(sessionId: string): Map<string, ProjectedRun> {
    let runs = this.sessions.get(sessionId)
    if (runs === undefined) {
      runs = new Map()
      this.sessions.set(sessionId, runs)
    }
    return runs
  }

  /** 单 run 冷读重放（缺口/首帧补齐与 rebuildCold 共用；读失败保留既有内存态）。 */
  private replayRunCold(sessionId: string, runId: string): void {
    const runs = this.partitionOf(sessionId)
    let events: readonly WorkflowRunEvent[]
    try {
      events = this.io.readEvents(sessionId, runId)
    } catch (err) {
      if (err instanceof RunLogStoreError && err.kind === 'missing') {
        // run log 不在场（尚未落盘 / 已随会话删除）：内存态一并移除（磁盘是事实源）。
        runs.delete(runId)
        return
      }
      // 其余（损坏/非常规文件/IO）：保留既有内存态（可能是瞬时故障），warn 留痕。
      console.warn(
        `[workflow-next-projection] cold read failed (run=${runId} session=${sessionId}): ${errorMessage(err)} — previous in-memory state kept`,
      )
      return
    }
    try {
      const run = replayRun([...events])
      runs.set(runId, { run, events: [...events] })
    } catch (err) {
      // 损坏流（I2 首帧缺失/seq 断档等）：不产内存态；warn 留痕（fail-visible），
      // 列表查询按该 run 缺席呈现——结构化错误面归 run log 读通道（run-queries）。
      console.warn(
        `[workflow-next-projection] replay failed (run=${runId} session=${sessionId}): ${errorMessage(err)}`,
      )
    }
  }

  /** 视图派生（barrel deriveRunView 单源；读侧事实近似见类头注释）。 */
  private deriveView(state: ProjectedRun): WorkflowRunView {
    const ownerLiveness = state.run.owner === undefined ? undefined : this.ownerLiveness(state.run.owner)
    const resumability = inspectResumability({
      status: state.run.status,
      ownerLiveness,
      settledReplayable: true,
      frontierReleased: true,
      modelAvailable: true,
    })
    return deriveRunView({
      run: state.run,
      events: state.events,
      ownerLiveness,
      ownerIsSelf: true,
      resumability,
    })
  }
}

/** 错误消息提取（无 message 对象兜底 String 化；runtime 结构化 warn 惯例同款）。 */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
