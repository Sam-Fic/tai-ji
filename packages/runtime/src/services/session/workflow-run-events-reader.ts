/**
 * workflow run journal 读侧投影族（workflow-visualization U3，B11① 换源 workflow2 单文件
 * journal 后的终态读面）。
 *
 * 两个拉取 RPC 的 journal 文件读取面（SessionRecords 经 `workflow/runs/<runId>.jsonl`
 * 定位后委托到达；本模块只管「给路径读内容」，路径发现归 SessionRecords）：
 * - readRunEvents：单 run 事件流原文行（WorkflowRunEventEntry 判别联合）。行解析
 *   复用 events-projection-run2-line 的 parseWorkflow2EventFileLine（与活体投影 tailer
 *   同一解析原语 + 同一坏行宽容语义——禁新写解析，任务书红线）；大字段 2KB 截断
 *   （shared WORKFLOW_RUN_EVENT_TRUNCATE_BYTES 单源常量，五字段白名单）+ 每行
 *   truncatedFields 标注。截断载荷仅供展示（D12 防误用边界：resume 的 $ARGS 恢复
 *   与 args 一致性校验在引擎侧读 journal 原文全文字段，不经本通道）。journal 文件超
 *   READ_PRECHECK_MAX_BYTES（32MB，D5 预检族）时降级——不全文读取（worker-log 行数
 *   无上界 + workflowUpdate 信号 force 重拉会放大读面），events 恒空 + oversize
 *   标志（session.workflows RT-4#8 同款「不可用 ≠ 无数据」分形）。
 * - readDag：journal 首帧 run.created 的 scriptSource 原文（不截断——DAG 解析不经
 *   事件流截断通道）→ 共享 parseCallSiteSkeleton（零否决权）→ 骨架 + 兼容 WorkflowDag
 *   派生视图。runId 内存缓存仅缓存成功结果（含 parsed:false——解析结果确定性），
 *   LRU 上界 5（Map 插入序，命中刷序——对齐 renderer 侧事件流缓存
 *   WORKFLOW_RUN_EVENTS_LRU_LIMIT 量级，防进程级实例 runId 单调累积）。
 *
 * [裁决 2=A 旧格式一刀切] 旧 `<runId>.record.jsonl` 不再被本模块读取——旧 run 按 ID
 * 触达时由 SessionRecords 路由层显式返回结构化 `legacy_format_unsupported`（api.md
 * 「旧格式一刀切处置」；本模块零旧格式读臂，解析器方言族已随 E28 拆除）。
 *
 * 错误形态二分（两通道，renderer 侧归一）：
 * - 结构化错误臂（reply 正常返回 { sessionId, runId, code, message }，不走 error envelope）：
 *   事件流闭集 = record_not_found / legacy_format_unsupported；DAG 闭集 =
 *   record_not_found / legacy_format_unsupported / path_rejected / no_script_source。
 * - RPC 通道错误（throw → server 中央 catch → sendError）：非 ENOENT 的 fs 错误等
 *   暂时性失败（renderer 据此给重试按钮）。
 */
import { statSync } from 'node:fs'
import {
  READ_PRECHECK_MAX_BYTES,
  type WorkflowDagReply,
  type WorkflowRunEventsReply,
} from '@taiji/shared'
import {
  JournalCorruptedError,
  parseCallSiteSkeleton,
  readJournalText,
  type CallSiteSkeleton,
  type WorkflowRunEvent as Workflow2Event,
} from '@zhushanwen/subagent-core/workflow2'
import { isEnoent } from '../../utils/errors.js'
import { isStrictlyUnder } from '../../utils/path-utils.js'
import { getPiAgentDir } from '../../infra/pi/pi-paths.js'
// paths.ts 是 Node-only 模块，刻意不从 shared barrel 导出（shared/src/index.ts L32 注释），
// Node 端从子路径 import（先例 = attachment-store.ts）
import { getSessionStoreDir } from '@taiji/shared/paths'
import {
  projectWorkflow2EventEntry,
  workflow2FirstFrameSource,
  workflow2SkeletonOf,
  workflow2SkeletonToDag,
  type Workflow2DagPayload,
} from './workflow2-events-entry.js'

/** workflow2 journal 全量读（journal 原文只读入口 readJournalText——常规文件前置，
 *  无 heal 写副作用：撕裂尾原样上呈，不在锁外改文件；逐行复用投影解析器——坏行宽容
 *  跳过计 warn，与 tailer 同语义）。 */
function readWorkflow2JournalFile(journalPath: string): Workflow2Event[] {
  const content = readJournalText(journalPath)
  const events: Workflow2Event[] = []
  let skipped = 0
  for (const line of content.split('\n')) {
    const event = parseWorkflow2EventFileLine(line)
    if (event === undefined) {
      if (line.trim().length > 0) skipped += 1
      continue
    }
    events.push(event)
  }
  if (skipped > 0) {
    console.warn(`[workflow-run-events-reader] workflow2 journal skipped ${skipped} line(s) (bad lines): ${journalPath}`)
  }
  return events
}

import { parseWorkflow2EventFileLine } from './events-projection-run2-line.js'

/**
 * record 读侧投影服务（SessionRecords 单实例持有——DAG 成功缓存随服务实例生命周期、
 * LRU 上界 5，runId → 骨架+兼容 dag 仅缓存成功结果）。sessionId 经参数透传进 reply 两臂
 * （协议恒带——C-comm-05 会话隔离），会话定界本身归 SessionRecords 的路径发现。
 */
export class WorkflowRunEventsReader {
  /**
   * runId → 成功 DAG（错误不缓存——record_not_found 等结构化错误重读恒同值或随文件
 * 在场性变化）。LRU 上界 5（Map 插入序实现：命中重插刷序、插入后超界逐出最旧键）
 * ——随服务实例存活、无会话定界清理点，上界防 runId 单调累积；量级对齐 renderer
   * 侧同数据缓存 WORKFLOW_RUN_EVENTS_LRU_LIMIT = 5。
   */
  // eslint-disable-next-line no-magic-numbers -- LRU 上界是对齐 renderer 侧 WORKFLOW_RUN_EVENTS_LRU_LIMIT 的缓存容量定值，非可调魔数
  private static readonly DAG_CACHE_LIMIT = 5

  private readonly dagCache = new Map<string, Workflow2DagPayload>()

  /** 缓存命中刷 LRU 序（重插到插入序末尾 = 最近使用）。 */
  private touchDagCache(runId: string, payload: Workflow2DagPayload): void {
    this.dagCache.delete(runId)
    this.dagCache.set(runId, payload)
  }

  /** 缓存插入 + 超界逐出（Map 首键 = 最旧插入且未被命中刷序的条目）。 */
  private setDagCache(runId: string, payload: Workflow2DagPayload): void {
    this.dagCache.set(runId, payload)
    while (this.dagCache.size > WorkflowRunEventsReader.DAG_CACHE_LIMIT) {
      const oldest = this.dagCache.keys().next().value
      if (oldest === undefined) break
      this.dagCache.delete(oldest)
    }
  }

  /**
   * 路径白名单守卫（复用 isStrictlyUnder 先例——journalPath 是路由层派生物，
   * 不可信）。双域放行 = pi 宿主树（getPiAgentDir，会话 jsonl 本体域）+ session 存储
   * 树（getSessionStoreDir，run journal `<dataDir>/ext-sessions/<sid>/workflow/runs/`
   * 在此）——各自数据的物理域。这是安全边界的放行域枚举，不是数据读取的双根回退
   * （读取本身单新根，D6 旧布局不读）。
   */
  private isPathAllowed(journalPath: string): boolean {
    return (
      isStrictlyUnder(getPiAgentDir(), journalPath) ||
      isStrictlyUnder(getSessionStoreDir(), journalPath)
    )
  }

  /**
   * 单 run 事件流原文（大字段截断形态）。journalPath 缺席/白名单拒绝由 SessionRecords
   * 路由层在读取前归一（record_not_found / legacy_format_unsupported）；本方法只接
   * 已定位的新格式 journal。
   */
  readRunEvents(sessionId: string, runId: string, journalPath: string): WorkflowRunEventsReply {
    if (!this.isPathAllowed(journalPath)) {
      console.warn(`[workflow-run-events-reader] journal path rejected by allowlist (runId=${runId}): ${journalPath}`)
      return { sessionId, runId, code: 'record_not_found', message: 'workflow journal path rejected by allowlist' }
    }
    // oversize 预检（D5 预检族 / RT-4#8 降级形态）：statSync ENOENT 不在此判——继续
    // 走读取路径归 record_not_found；非 ENOENT stat 错误按通道错误上抛。
    let oversize = false
    try {
      oversize = statSync(journalPath).size > READ_PRECHECK_MAX_BYTES
    } catch (e) {
      if (!isEnoent(e)) throw e
    }
    if (oversize) {
      console.warn(`[workflow-run-events-reader] journal oversize (runId=${runId}), skip full read: ${journalPath}`)
      return { sessionId, runId, events: [], oversize: true }
    }
    let events: Workflow2Event[]
    try {
      events = readWorkflow2JournalFile(journalPath)
    } catch (e) {
      // 只读入口的三段式领域错误（文件缺失 / 非常规文件——该 journal 不可读）归
      // record_not_found 结构化错误臂（含 message 全文）；存储根真故障
      // （data_dir_unhealthy 等）按通道错误上抛（renderer 给重试按钮）。
      if (e instanceof JournalCorruptedError) {
        return { sessionId, runId, code: 'record_not_found', message: `workflow journal unreadable: ${e.message}` }
      }
      throw e
    }
    const skeleton = workflow2SkeletonOf(events)
    return { sessionId, runId, events: events.map((event) => projectWorkflow2EventEntry(event, skeleton)) }
  }

  /**
   * 单 run 静态骨架拉取（session.getWorkflowDag 后端）：读首帧 scriptSource → 共享
   * parseCallSiteSkeleton（零否决权——parsed:false 随骨架透出，画布降级纯运行态，
   * 不产错误臂）。reply 成功臂含 dag（骨架的兼容派生视图，老消费面不破）与 additive
   * `skeleton` 字段（双层画布新渲染路径的数据源——shared 类型未声明的附加 wire 字段，
   * 消费方经 unknown + 形状守卫窄化，禁 as）。
   */
  readDag(sessionId: string, runId: string, journalPath: string): WorkflowDagReply {
    // additive wire 字段扩展（shared 类型未声明）：骨架随成功臂透出，消费方经形状守卫窄化。
    type WorkflowDagReplyWithSkeleton = WorkflowDagReply & { skeleton?: CallSiteSkeleton }
    if (!this.isPathAllowed(journalPath)) {
      return { sessionId, runId, code: 'path_rejected', message: `workflow journal path rejected by allowlist: ${journalPath}` }
    }
    const cached = this.dagCache.get(runId)
    if (cached !== undefined) {
      this.touchDagCache(runId, cached)
      const reply: WorkflowDagReplyWithSkeleton = { sessionId, runId, dag: cached.dag, skeleton: cached.skeleton }
      return reply
    }
    let events: Workflow2Event[]
    try {
      events = readWorkflow2JournalFile(journalPath)
    } catch (e) {
      // 同 readRunEvents：领域错误（缺失 / 非常规文件）归 record_not_found 结构化臂。
      if (e instanceof JournalCorruptedError) {
        return { sessionId, runId, code: 'record_not_found', message: `workflow journal unreadable: ${e.message}` }
      }
      throw e
    }
    const source = workflow2FirstFrameSource(events)
    if (source === undefined) {
      return { sessionId, runId, code: 'no_script_source', message: 'run journal first frame has no frozen scriptSource' }
    }
    const skeleton = parseCallSiteSkeleton(source)
    const dag = workflow2SkeletonToDag(skeleton)
    this.setDagCache(runId, { dag, skeleton })
    const reply: WorkflowDagReplyWithSkeleton = { sessionId, runId, dag, skeleton }
    return reply
  }
}
