/**
 * model-override-query — 覆盖记账的 runtime 侧磁盘投影查询（subagent-model-switch
 * §9 transport 行「详情载荷组装时经覆盖查询端口读取」的生产后端）。
 *
 * 权威源（shared SubagentModelOverrideStatus 注释锚定）：
 * chat 域：子代理事件文件（`<recordsDir>/<subagentId><SUBAGENT_EVENTS_SUFFIX>`）的
 * `subagent-model-override` 帧（core SubagentEventFoldState.modelOverride 槽位的盘上源）。
 * run 级覆盖查询已随 workflow 域重做移除（新域 run 模型覆盖在 run log 的
 * model.overridden 事件，读面归新域投影 WorkflowRunView.modelOverride）。
 *
 * 读取语义 = 尾向扫描首条命中即权威值（覆盖帧后写整替、无清除帧——最新一条覆盖帧
 * ≡ fold 槽位终值，构造性等价）。
 *
 * 读取形态 = 尾块倒序（subagent-model-switch U1 确立的成本口径：详情载荷组装路径的
 * 同步尾读；live 帧发布受水位 diff 门控非高频）。读目标是 session 存储树内独立文件
 * （非 pi session `.jsonl`），保留 services 层手写尾读形态（runtime-layering §3④
 * 基线债登记）。登记限制：覆盖帧小载荷（~200B），尾部被海量 worker-log 堆积淹没且
 * 覆盖帧早于窗口起点时漏读 = 载荷按无覆盖显示（字段缺席 = 无覆盖语义，不虚报）。
 *
 * 定位链：chat：sessionId → getSubagentRecordsDir(sessionId)（session 存储树根会话
 * 分区）→ subagentEventsPath（core 单源，含 subagentId 白名单防穿越）。
 *
 * 错误形态：查询是详情载荷组装路径的内嵌步骤，IO/解析失败降级返回 undefined
 * （best-effort 语义，与同族尾读派生一致）——ENOENT = 合法缺省静默返回，其余故障
 * warn 留痕后 undefined；载荷查询故障不得炸掉面板列表读 RPC；undefined = 字段缺席
 * = 无覆盖语义，不虚构。
 */
import { readSync, closeSync } from 'node:fs'
import type { SubagentModelOverrideStatus } from '@taiji/shared'
import {
  getSubagentRecordsDir,
  openRegularFileSync,
  parseSubagentEventFileLine,
  subagentEventsPath,
  type SubagentEvent,
} from '@zhushanwen/subagent-core'
import { isEnoent, toErrorMessage } from '../../utils/errors.js'

/** 覆盖帧尾读窗口（subagent-model-switch U1 尾读窗口成本口径）。 */
const OVERRIDE_TAIL_WINDOW_KB = 256
const BYTES_PER_KB = 1024
const OVERRIDE_TAIL_WINDOW_BYTES = OVERRIDE_TAIL_WINDOW_KB * BYTES_PER_KB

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

/** modelOverrideQuery 窄口（session-records deps 入参；覆盖状态查询的唯一入口——
 *  切换网关不承载查询，M1-3 收敛）。resolved 仅为透传链契约稳定保留（additive 可选
 *  参）：目录由 sessionId 直接派生，实装不消费该锚（形参忽略）。 */
export interface ModelOverrideQuery {
  getRecordOverride(sessionId: string, subagentId: string, resolved?: SessionMetaRef): SubagentModelOverrideStatus | undefined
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
      return undefined // 文件不存在（覆盖从未下达 / 运行日志未创建）= 合法缺省 = 无覆盖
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
        // core subagentEventsPath 单源（含子代理 id 白名单防穿越校验——非法 id 上抛，
        // 调用方 id 源 = 投影注册条目，throw 即编程错误，不静默吞）。读侧定档 D2：
        // 按当前会话过滤 = 分区键即入参 sessionId（根会话树内子代理目录）。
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

  }
}
