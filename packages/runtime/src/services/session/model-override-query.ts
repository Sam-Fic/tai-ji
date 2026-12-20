/**
 * model-override-query — 覆盖记账的 runtime 侧磁盘投影查询（subagent-model-switch
 * §9 transport 行「详情载荷组装时经覆盖查询端口读取」的生产后端）。
 *
 * 权威源（shared SubagentModelOverrideStatus 注释锚定）：
 * - chat 域：record 事件文件（`<recordsDir>/<subagentId><SUBAGENT_EVENTS_SUFFIX>`）的
 *   `subagent-model-override` 帧（core SubagentEventFoldState.modelOverride 槽位的盘上源）；
 * - run 域：workflow2 journal（`<root>/<sid>/workflow/runs/<runId>.jsonl`，
 *   resolvePiWorkflowRunsDir 派生，与下方定位链同源）的
 *   `model.overridden` 帧（折叠聚合的盘上源；[裁决 2=A/E28 收口] 旧 `.record.jsonl`
 *   回落读臂已拆除——旧 run 无新格式 journal 即无覆盖显示，字段缺席语义）。
 *
 * 读取语义 = 尾向扫描首条命中即权威值：两域 fold 对覆盖帧都是「后写整替、无清除帧」
 * （subagent-events.ts applySubagentEvent 的 modelOverride case / run-events.ts
 * latestModelOverride 单点注释）——最新一条覆盖帧 ≡ fold 槽位终值，构造性等价。
 *
 * 读取形态 = 尾块倒序（subagent-model-switch U1 确立的成本口径：详情载荷
 * 组装路径的同步尾读；live 帧发布受水位 diff 门控非高频）。pi session 侧的同款
 * 尾读已下沉 infra/pi 单点（extractLatestModelChangeFromJsonl 骨架）；本文件读
 * record 域独立文件（覆盖帧文件 / run journal，非 pi session `.jsonl`，无树结构
 * 无活跃路径需求）且读目标是 session 存储树内独立文件（非 pi session `.jsonl`），
 * 保留 services 层手写尾读形态
 * （runtime-layering §3④ 基线债登记）。登记限制：覆盖帧小载荷
 * （~200B），尾部被海量 worker-log 堆积淹没且覆盖帧早于窗口起点时漏读 = 载荷按无覆盖
 * 显示（字段缺席 = 无覆盖语义，不虚报）。
 *
 * 定位链（与 SessionRecords.ensureProjection 同源约定）：
 * - chat：sessionId → getSubagentRecordsDir(sessionId)（session 存储树根会话分区）
 *   → subagentEventsPath（core 单源，含 subagentId 白名单防穿越）；
 * - run：sessionId → resolvePiWorkflowRunsDir(sessionId)（session 存储树内
 *   `<root>/<sid>/workflow/runs/`，ensureProjection runJournalDir 同式派生）→
 *   `<runId>.jsonl`（workflow2 单文件格式）。[session-store-layout-inversion D2/D3]
 *   分区键即当前 sid——旧形态「scanSessions filePath → dirname/workflow-state」的 cwd 含
 *   `:`/`\` 错位限制随 cwd 分区布局退役。
 *
 * 错误形态：查询是详情载荷组装路径的内嵌步骤，IO/解析失败降级返回 undefined
 * （best-effort 语义，与同族尾读派生一致）——ENOENT = 合法缺省（覆盖从未下达 /
 * journal 未创建）静默返回，其余故障 warn 留痕后 undefined；载荷查询故障不得炸掉
 * 面板列表读 RPC；undefined = 字段缺席 = 无覆盖语义，不虚构。
 */
import { readSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import type { SubagentModelOverrideStatus } from '@taiji/shared'
import {
  getSubagentRecordsDir,
  openRegularFileSync,
  parseSubagentEventFileLine,
  subagentEventsPath,
  resolvePiWorkflowRunsDir,
  type SubagentEvent,
} from '@zhushanwen/subagent-core'
import { isEnoent, toErrorMessage } from '../../utils/errors.js'
import { parseWorkflow2EventFileLine } from './events-projection-run2-line.js'
import type { WorkflowRunEvent as Workflow2Event } from '@zhushanwen/subagent-core/workflow2'

/** 覆盖帧尾读窗口（subagent-model-switch U1 尾读窗口成本口径）。 */
const OVERRIDE_TAIL_WINDOW_KB = 256
const BYTES_PER_KB = 1024
const OVERRIDE_TAIL_WINDOW_BYTES = OVERRIDE_TAIL_WINDOW_KB * BYTES_PER_KB

/**
 * run id 白名单：`[\w-]{1,128}`（与 core record id 白名单 SUBAGENT_ID_PATTERN /
 * gateway TARGET_ID_PATTERN 同式，同式漂移由各处注释锚定）。workflow2 journal 文件名
 * = runId + '.jsonl' 直拼，防穿越校验归本查询读入口，与 getRecordOverride 经
 * subagentEventsPath 白名单防御对称；runId 生产源 = 投影内 core 生成 runId，字符集 ⊆ 白名单。
 */
const RUN_ID_PATTERN = /^[\w-]{1,128}$/

/**
 * session 定位锚透传形态（调用方已持有 session meta 时随查询传入）。布局反转后
 * 两域目录都由分区键（sessionId）直接派生（[session-store-layout-inversion D2/D3]），
 * 本锚不再是查询的定位必需项——保留形参 = 调用方透传链不变（窄口契约稳定）。
 * 退役时点与删除次序随下方 ModelOverrideQuery 窄口注释登记（随透传链同步波次
 * 编译器驱动删除）。
 */
export interface SessionMetaRef {
  cwd?: string
  filePath?: string
}

/** modelOverrideQuery 窄口（session-records deps / workflow-record-projection 入参同形；
 *  覆盖状态查询的唯一入口——切换网关不承载查询，M1-3 收敛）。resolved 仅为透传链
 *  契约稳定保留（additive 可选参）：两域目录均由 sessionId 直接派生（布局反转终态），
 *  实装不消费该锚——getRecordOverride 形参忽略（_resolved）、getRunOverride 无第三参。
 *  退役时点（过渡设计须有时点）：随透传链消费点（session-records 增强链 /
 *  workflow-record-projection 入参的 resolved 形参与锚构造）同步退役的波次删除——
 *  届时先删透传链侧形参与锚构造，TS 编译器按实装签名不匹配揪出本接口两方法第三参
 *  及 SessionMetaRef 残留 import，同波次编译器驱动一并清删；不单侧先行删参
 *  （透传链仍在传参 = 立即编译失败，必须消费点同步改动）。 */
export interface ModelOverrideQuery {
  getRecordOverride(sessionId: string, subagentId: string, resolved?: SessionMetaRef): SubagentModelOverrideStatus | undefined
  getRunOverride(sessionId: string, runId: string, resolved?: SessionMetaRef): SubagentModelOverrideStatus | undefined
}

export interface ModelOverrideQueryDeps { // oe-exempt:20261006:framework:查询工厂依赖注入面（SessionService 装配注入，单实现常态）
  /**
   * session 存储树数据根（[session-store-layout-inversion D2/D3] 记录域换根
   * `<dataDir>/ext-sessions/<sid>/subagents/`；缺省 shared getDataDir()，测试注入
   * tmp 数据根）。旧 agentDir 锚随布局反转退役。
   */
  dataDir?: string
}

function readTailFrame<T>(
  filePath: string,
  parseLine: (line: string) => T | undefined,
  isTarget: (frame: T) => boolean,
  warnTag: string,
): T | undefined {
  // 常规文件前置（shared regular-file 原语——O_NONBLOCK open + 同 fd fstat，替代
  // statSync + openSync 两步：TOCTOU 窗口消除，FIFO/socket 挂死面收口，ADR-0190）；
  // size 取 fstat 同 fd 值。窗口起点切在行中间时残行不可解析，解析器按坏行跳过
  //（两域 parse 均宽容语义）。
  let fd: number
  let size: number
  try {
    const opened = openRegularFileSync(filePath)
    fd = opened.fd
    size = opened.size
  } catch (e) {
    if (isEnoent(e)) {
      return undefined // 文件不存在（覆盖从未下达 / journal 未创建）= 合法缺省 = 无覆盖
    }
    console.warn(`[model-override-query] ${warnTag} open/stat failed (${toErrorMessage(e)}): ${filePath}`)
    return undefined
  }
  let text: string
  try {
    const readLen = Math.min(size, OVERRIDE_TAIL_WINDOW_BYTES)
    const start = size - readLen
    const buf = Buffer.alloc(readLen)
    readSync(fd, buf, 0, readLen, start)
    text = buf.toString('utf8')
  } catch (e) {
    console.warn(`[model-override-query] ${warnTag} tail read failed (${toErrorMessage(e)}): ${filePath}`)
    return undefined
  } finally {
    closeSync(fd)
  }
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const frame = parseLine(lines[i] ?? '')
    if (frame !== undefined && isTarget(frame)) return frame
  }
  return undefined
}

/** 覆盖帧 → wire 状态形状（canonical ref 串 'provider/id'；shared SubagentModelOverrideStatus）。 */
function toOverrideStatus(model: { provider: string; modelId: string }, thinkingLevel?: string): SubagentModelOverrideStatus {
  return { model: `${model.provider}/${model.modelId}`, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) }
}

/**
 * 覆盖查询生产实装（session 域装配点构造注入；测试经 deps.modelOverrideQuery 显式
 * 传 mock 覆盖——U1「端口缺席 = 载荷不造键」测试语义不受本实装影响）。
 */
export function createModelOverrideQuery(deps: ModelOverrideQueryDeps): ModelOverrideQuery {
  return {
    getRecordOverride(sessionId, subagentId, _resolved) {
      let filePath: string
      try {
        // core subagentEventsPath 单源（含 record id 白名单防穿越校验——非法 id 上抛，
        // 调用方 id 源 = 投影注册条目，throw 即编程错误，不静默吞）。读侧定档 D2：
        // 按当前会话过滤 = 分区键即入参 sessionId（根会话树内 records 目录）。
        filePath = subagentEventsPath(getSubagentRecordsDir(sessionId, deps.dataDir), subagentId)
      } catch (e) {
        console.warn(`[model-override-query] record id rejected (${toErrorMessage(e)}): ${subagentId}`)
        return undefined
      }
      const frame = readTailFrame<SubagentEvent>(
        filePath,
        parseSubagentEventFileLine,
        (event) => event.type === 'subagent-model-override',
        'record override',
      )
      if (frame === undefined || frame.type !== 'subagent-model-override') return undefined
      return toOverrideStatus(frame.ref, frame.thinkingLevel)
    },

    // [session-store-layout-inversion D2/D3] run journal 目录由分区键（当前 sid）直接
    // 派生，不再经会话文件路径反推——cwd 分区布局退役后「scanSessions filePath →
    // dirname/workflow-state」反推链整体消失，窄口第三参（resolved 定位锚）对 run 域
    // 不再有用（保留形参 = 调用方透传链不变）。
    getRunOverride(sessionId, runId) {
      // 非法 runId：warn 留痕后按无覆盖降级（对齐 record id rejected 先例）；
      // wire 入口侧的输入校验归 gateway TARGET_ID_PATTERN，本处为路径直拼前的
      // 读侧防穿越（同 id 三处防御对称）。
      if (!RUN_ID_PATTERN.test(runId)) {
        console.warn(`[model-override-query] run id rejected: ${runId}`)
        return undefined
      }
      const runsDir = resolvePiWorkflowRunsDir(sessionId, deps.dataDir)
      // [B11②] workflow2 journal 单源（`<runId>.jsonl` 的 model.overridden 帧——
      // 三参 setModel 的落盘形态，尾向扫描首条命中即权威值）；[裁决 2=A/E28 收口]
      // 旧 `.record.jsonl` 回落读臂已拆除——旧 run 无新格式 journal 即按无覆盖显示
      // （字段缺席 = 无覆盖语义，不虚构）。
      const wf2JournalPath = join(runsDir, `${runId}.jsonl`)
      const wf2Frame = readTailFrame<Workflow2Event>(
        wf2JournalPath,
        parseWorkflow2EventFileLine,
        (event) => event.type === 'model.overridden',
        'run override (wf2)',
      )
      if (wf2Frame !== undefined && wf2Frame.type === 'model.overridden') {
        return toOverrideStatus({ provider: wf2Frame.provider, modelId: wf2Frame.modelId }, wf2Frame.thinkingLevel)
      }
      return undefined
    },
  }
}
