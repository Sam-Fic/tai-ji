/**
 * btw fork 链路面：session 文件 header 只读解析 + fork 源状态三分支判定（D3）+
 * 一次性 fork bootstrap 执行（`--fork` + `--session-dir` 双旗标，RPC 握手交付）。
 *
 * 内聚段抽自 btw-service.ts（max-lines 同目录内聚拆分，2026-09-22，纯移动零行为变更）：
 * 三段同属 createLine 的 fork 分支一体（读源 → 判状态 → 执行 fork；readSessionHeader
 * 兼作 createLine 的 fork 文件验收与 rebuild 的线文件 header 读取）。全部为
 * fixture 可驱动的纯函数/一次性执行体，不触服务状态；btw-service 保持原样 re-export
 *（导出清单零变更），`from '.../btw-service.js'` 消费路径零改动
 *（inspectSourceState / forkViaCliPi 的既有测试同）。
 *
 * 关键红线呼应（AGENTS.md 关键规则）：
 *   #6 pi session 延迟写入：宿主只读源/线文件，fork 文件由 pi fork 链路写；宿主对线
 *      文件的唯一触碰面 = 失败引导的残留删除（边界论证见 removeForkResidue）；
 *   #12 打包约束：本模块只 spawn（经注入 piCommand），不拼 ESM 模块元数据 URL 类路径
 *      （该属性在 CJS bundle 下恒为 undefined——原文随段从 btw-service 迁入此处）；
 *      bootstrap 出站 env 经 buildOutboundChildEnv（C-proc-09）。
 *   [跨域登记 2026-10-31] fork bootstrap argv（forkViaCliPi 的 args 字面量）不带
 *      --no-extensions——runtime 孤儿收割判据②（services/reap-orphan-pi.ts 判据②
 *      主判别位）的已知例外：判据②不命中即不在收割射程（fail-safe 只漏收不误杀）；
 *      该 argv 是否收编 pi-rpc spawn 常量单源（PI_SPAWN_*，startup 设计 §7.2）待本域裁决。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFileSync, readdirSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { ensureDir } from '../../utils/fs-utils.js'
// RPC 传输机制原语单源（@zhushanwen/pi-rpc 跨包协议公共层）：LF-only 行分帧 /
// 请求-响应 pending 配对表 / 命令帧组装 / stdin 裸写策略——协议机制零独立副本
// （同 reap-orphan-pi spawn argv 常量单源先例；登记见 runtime-layering §3④
// btw-fork-exec 条目，主 agent rpc-client 同款消费形态）。
import {
  attachLfOnlyLineReader,
  buildGetStateCommandFrame,
  createPendingRegistry,
  tryWriteStdinLine,
} from '@zhushanwen/pi-rpc'
import { buildOutboundChildEnv } from '../../infra/spawn-env.js'
import { getPiAgentDir } from '../../infra/pi/pi-paths.js'
import { toErrorMessage } from '../../utils/errors.js'
import { BtwError } from './btw-error.js'

/** fork 失败诊断保留的 stderr 尾行数。 */
const STDERR_TAIL_LINES = 3

// ─────────────────────────────────────────────────────────────────────────────
// 纯函数 helper（fixture 可驱动，独立可测）
// ─────────────────────────────────────────────────────────────────────────────

/** session 文件 header（首行 type:"session"）。 */
export interface BtwSessionHeader {
  id: string
  cwd?: string
  timestamp?: string
}

/**
 * 读线/源会话文件 header（宿主只读——规则 #6 零直写；读侧容忍首 flush 前文件缺失）。
 * 非法/缺失 throw（调用方按分支处置：源 → 回落；线文件 → line_not_found 系错误）。
 */
export function readSessionHeader(sessionFile: string): BtwSessionHeader {
  let raw: string
  try {
    raw = readFileSync(sessionFile, 'utf8')
  } catch (e) {
    throw new BtwError('spawn_state_invalid', `[btw] session file unreadable (${sessionFile}): ${toErrorMessage(e)}`)
  }
  const firstLine = raw.split('\n', 1)[0] ?? ''
  let parsed: unknown
  try {
    parsed = JSON.parse(firstLine)
  } catch {
    throw new BtwError('spawn_state_invalid', `[btw] session header unparsable: ${sessionFile}`)
  }
  const header = parsed as { type?: string; id?: unknown; cwd?: unknown; timestamp?: unknown }
  if (header.type !== 'session' || typeof header.id !== 'string' || header.id.length === 0) {
    throw new BtwError('spawn_state_invalid', `[btw] session header invalid (type/id): ${sessionFile}`)
  }
  return {
    id: header.id,
    cwd: typeof header.cwd === 'string' && header.cwd.length > 0 ? header.cwd : undefined,
    timestamp: typeof header.timestamp === 'string' ? header.timestamp : undefined,
  }
}

/** 源状态检查结果。 */
export type BtwSourceState =
  | { state: 'ok'; hasDanglingToolCall: boolean }
  | { state: 'unavailable'; reason: 'unresolved' | 'missing' | 'unparsable' | 'empty' | 'io' }

/**
 * 收集 entry 集中的悬空 tool-call（有 toolCall 无对应 toolResult）——分支③「源含
 * 进行中 turn 的已落盘部分」的文件级判定（P-fork-source）。形状容忍多代 pi 消息
 * 结构（content item `toolResult.toolCallId` / message role toolResult 的
 * `toolCallId` 字段），判定只影响 pill 标注不影响 fork 内容（fork 逐字节复制）。
 *
 * 分解件（metrics-gate 复杂度偿还）：单 entry 形状检查归 asPiMessageEntry、单
 * content item 判定归 collectContentItemIds，本函数只做两集合收集与差集判定。
 */
export function hasDanglingToolCall(entries: readonly unknown[]): boolean {
  const { callIds, resultIds } = collectToolCallIds(entries)
  return [...callIds].some(id => !resultIds.has(id))
}

/** 单个 pi message entry 的最小形状面（悬空判定的消费字段）。 */
interface DanglingCheckMessage {
  toolCallId?: unknown
  content?: unknown
}

/** entry 形状检查：非 message entry / message 非对象 → undefined（判定侧外，跳过）。 */
function asPiMessageEntry(raw: unknown): DanglingCheckMessage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const entry = raw as { type?: string; message?: DanglingCheckMessage | null }
  if (entry.type !== 'message' || typeof entry.message !== 'object' || entry.message === null) return undefined
  return entry.message
}

/** 单 content item 的 id 归集：toolCall 计入 callIds；toolResult（toolCallId 缺省回落 id）计入 resultIds。 */
function collectContentItemIds(item: unknown, callIds: Set<string>, resultIds: Set<string>): void {
  if (typeof item !== 'object' || item === null) return
  const part = item as { type?: string; id?: unknown; toolCallId?: unknown }
  if (part.type === 'toolCall' && typeof part.id === 'string') callIds.add(part.id)
  if (part.type === 'toolResult') {
    const tid = typeof part.toolCallId === 'string' ? part.toolCallId : part.id
    if (typeof tid === 'string') resultIds.add(tid)
  }
}

/** 单轮收集：逐 entry 取 message（含 role toolResult 的顶层 toolCallId 字段）+ 逐 content item 归集。 */
function collectToolCallIds(entries: readonly unknown[]): { callIds: Set<string>; resultIds: Set<string> } {
  const callIds = new Set<string>()
  const resultIds = new Set<string>()
  for (const raw of entries) {
    const message = asPiMessageEntry(raw)
    if (!message) continue
    if (typeof message.toolCallId === 'string') resultIds.add(message.toolCallId)
    if (!Array.isArray(message.content)) continue
    for (const item of message.content) {
      collectContentItemIds(item, callIds, resultIds)
    }
  }
  return { callIds, resultIds }
}

/**
 * 检查 fork 源状态（D3 分支② 判定；语义对齐 pi `forkFrom` 检查——缺失/空/无 header
 * 即不可 fork——并**更严**一档：header-only（零非 header entry）也判不可用，构造性
 * 杜绝「空上下文线」击穿 G2；pi 对 header-only 会产出空快照文件，宿主前置拦截）。
 * pi 检查与 header-only 行为断言登记 PS-51（verifiedWith 以 pi-semantics.json 为准，
 * 逐 claim 行号见该条目 piAnchor：forkFrom 检查 throw / append 循环
 * 对 header-only 源零 append 仍产出文件），durable 探针 = btw-pi-fork-semantics.test.ts。
 * 读侧容忍尾部半行（append 中读到未写完的行直接丢弃，不整文件判废）。
 */
export function inspectSourceState(sourceFile: string | undefined): BtwSourceState {
  if (!sourceFile) return { state: 'unavailable', reason: 'unresolved' }
  let raw: string
  try {
    raw = readFileSync(sourceFile, 'utf8')
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { state: 'unavailable', reason: 'missing' }
    console.warn(`[btw] fork source read failed (${sourceFile}): ${toErrorMessage(e)}`)
    return { state: 'unavailable', reason: 'io' }
  }
  const entries: unknown[] = []
  let header: unknown
  const lines = raw.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line || !line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      if ((parsed as { type?: string }).type === 'session' && header === undefined) header = parsed
      else entries.push(parsed)
    } catch {
      // 尾部半行（并发 append 中）容忍丢弃；非尾部坏行不阻断（pi fork 自会整读复判）。
      const isLastNonEmpty = lines.slice(i + 1).every(l => !l || !l.trim())
      if (!isLastNonEmpty) console.warn(`[btw] fork source corrupt line ${i + 1} (${sourceFile}) — tolerated for inspection`)
    }
  }
  if (header === undefined) return { state: 'unavailable', reason: 'unparsable' }
  if (entries.length === 0) return { state: 'unavailable', reason: 'empty' }
  return { state: 'ok', hasDanglingToolCall: hasDanglingToolCall(entries) }
}

// ─────────────────────────────────────────────────────────────────────────────
// fork bootstrap（`--fork` + `--session-dir` 双旗标；导出供组合根/测试复用）
// ─────────────────────────────────────────────────────────────────────────────

export interface ForkViaCliRequest {
  piCommand: string
  sourceFile: string
  threadDir: string
  cwd: string
}

/**
 * 握手命令：引导进程生命周期内 taiji 发出的唯一一条 RPC。回应即 pi 的交付声明。
 * 命令帧组装单源 = pi-rpc buildGetStateCommandFrame（字面量与 pi 协议对齐），本常量
 * 只进诊断文案（拒绝原因 / 测试断言），不参与帧组装。
 */
const HANDSHAKE_COMMAND = 'get_state'

/** 握手请求 id（回应按 id 配对）。每个引导进程只处理这一条命令，常量即可。 */
const HANDSHAKE_REQUEST_ID = 'btw-fork-bootstrap'

/** 引导进程的退出事实：exit 事件的退出码（被信号终止时 code 为 null，记 -1）或 spawn 侧 error。 */
interface BootstrapExit {
  code: number
  spawnError: Error | undefined
}

/** 握手结果：ok = pi 声明的交付物路径；否则为拒绝原因（进 fork_failed 文案）。 */
type HandshakeOutcome = { ok: true; sessionFile: string } | { ok: false; reason: string }

/**
 * 握手回应帧的消费侧协议收窄别名（trace-sync EntriesSinceResult 同型：只列消费字段，
 * 帧本体协议 = pi-rpc 帧协议对端，本文件不镜像 pi 帧构造器、不承载传输机制——分帧与
 * 配对走 pi-rpc 原语，见 waitForHandshake）。sessionFile 校验归 toHandshakeOutcome。
 */
interface HandshakeFrame {
  type?: unknown
  id?: unknown
  success?: unknown
  error?: unknown
  data?: { sessionFile?: unknown } | null
}

/**
 * 线目录内直接的 .jsonl 文件名清单；目录不可读返回 undefined（读失败 ≠ 空目录——
 * undefined 表示「内容未知」，不冒充空集：基线点空集 = 保护集清空，清理点空集 =
 * 残留静默不清，两处都不得在未知态下继续，见 forkViaCliPi 两使用点）。
 */
function listThreadJsonl(threadDir: string): string[] | undefined {
  try {
    return readdirSync(threadDir).filter(f => f.endsWith('.jsonl'))
  } catch {
    return undefined
  }
}

/**
 * 残留清理集 = 调用期间新增的 .jsonl（基线快照之外）的绝对路径。线目录读失败返回
 * undefined（残留状态未知）——调用方按「无法枚举、不清、留痕」处置，不得视作无残留。
 */
function collectFreshResidue(threadDir: string, existing: ReadonlySet<string>): string[] | undefined {
  const current = listThreadJsonl(threadDir)
  if (current === undefined) return undefined
  return current.filter(f => !existing.has(f)).map(f => join(threadDir, f))
}

/** 单行 → 握手帧；非 JSON 行返回 undefined（扩展直写 stdout 的噪声与握手无关）。 */
function parseHandshakeFrame(line: string): HandshakeFrame | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  return parsed as HandshakeFrame
}

/**
 * 握手帧 → 握手结果。success 必须为 true，sessionFile 必须是线目录内直接的 .jsonl 且
 * 不是调用前已存在的线文件：声明路径同时是回应后异常退出时的删除对象，声明范围必须
 * 落在本调用拥有的目录内、删除对象必须满足 removeForkResidue 边界条件①（调用前已有
 * 的线文件从不触碰）——越界或指向既有文件的声明一律按拒绝处理（不可信的路径不删、
 * 不登记）。
 */
function toHandshakeOutcome(frame: HandshakeFrame, threadDir: string, existing: ReadonlySet<string>): HandshakeOutcome {
  if (frame.success !== true) {
    const detail = typeof frame.error === 'string' ? frame.error : '<no error text>'
    return { ok: false, reason: `handshake ${HANDSHAKE_COMMAND} rejected (${detail})` }
  }
  const file = frame.data?.sessionFile
  if (typeof file !== 'string' || !file.endsWith('.jsonl') || dirname(resolve(file)) !== resolve(threadDir)) {
    return { ok: false, reason: `handshake ${HANDSHAKE_COMMAND} declared a session file outside the thread dir (${typeof file === 'string' ? file : 'missing'})` }
  }
  if (existing.has(basename(file))) {
    return { ok: false, reason: `handshake ${HANDSHAKE_COMMAND} declared a pre-existing thread file (${file})` }
  }
  return { ok: true, sessionFile: file }
}

/**
 * 等握手回应：LF-only 行分帧（attachLfOnlyLineReader，StringDecoder 处理跨 chunk 的
 * 多字节字符，路径含非 ASCII 字符时不被切断）+ 请求-响应配对表（createPendingRegistry）
 * ——两者均为 @zhushanwen/pi-rpc 单源原语（主 agent rpc-client 同款消费形态），本文件
 * 不手写分帧缓冲与配对表。id/type 判定与 rpc-client handleMessage 同构：type 收窄 +
 * id 查表（pending 命中才 resolve）。回应到达前的其余行（pi 启动期事件、扩展 UI 请求）
 * 与非 JSON 行一律跳过。回应到达后分帧监听不摘——引导进程退出前还会往 stdout 写
 * （session_shutdown 事件流），管道必须持续排空，否则 pi 写阻塞、进程退不出。
 * 无定时器（ADR-0190：等待不设墙钟，失败信号归 exit/error race）。
 */
function waitForHandshake(stdout: Readable, threadDir: string, existing: ReadonlySet<string>): Promise<HandshakeOutcome> {
  return new Promise(resolveHandshake => {
    let settled = false
    const pending = createPendingRegistry<HandshakeFrame>()
    pending.register(HANDSHAKE_REQUEST_ID, {
      resolve: frame => {
        settled = true
        resolveHandshake(toHandshakeOutcome(frame, threadDir, existing))
      },
      // 本调用无 reject 路径：pi 既不回应也不退出时等待悬挂，失败信号由 exit/error
      // 事件经 Promise.race 兜住（与 rpc-client 的 rejectAll 收敛同因，无墙钟猜测）。
      reject: () => {},
    })
    attachLfOnlyLineReader(stdout, line => {
      if (settled) return
      const frame = parseHandshakeFrame(line)
      if (frame === undefined || frame.type !== 'response' || frame.id !== HANDSHAKE_REQUEST_ID) return
      pending.resolveResponse(frame.id as string, frame)
    })
  })
}

/**
 * 删除失败引导留下的 fork 残留文件；返回删不掉的路径（调用方并入错误文案，不静默）。
 *
 * 与「宿主不写线会话文件」规则（AGENTS.md 关键规则 #6）的边界：该规则禁止的是宿主
 * 在 pi 首次 flush 前**创建或改写**会话文件（预置文件让 pi 的排他建文件失败，会话永久
 * 卡死）。本函数不创建、不改写任何文件，删除对象同时满足三个条件——
 *   ① 本次 forkViaCliPi 调用期间才出现在线目录里的 .jsonl（调用开始时的快照之外）或
 *      pi 在握手中亲口声明的路径，从不触碰调用前已存在的线文件与源文件；
 *   ② 写入方（引导进程）已经退出，不存在与 pi 并发写同一文件的窗口；
 *   ③ 从未登记为任何一条线（登记只发生在 forkViaCliPi 成功返回之后）。串行化代码保证：
 *      BtwService.createLine 按主会话串行执行（createChainTails），同一线目录上登记方
 *      与清理方不可能并发——基线快照之外的文件只可能来自本次引导进程，与已登记集
 *      构造性不相交（不再只是时序声称）。
 * 它是 taiji 自己编排的 fork 操作留下的孤儿产物。不删的后果不是「多一个文件」而是
 * 数据错误：残留文件文件头完整、内容不完整，下次启动的目录扫描（btw-service
 * rebuildFromDisk）只认文件头，会把它登记成一条「带主对话上下文」的线（issue #80 的
 * 第二条登记路径）。
 */
function removeForkResidue(files: readonly string[]): string[] {
  const left: string[] = []
  for (const file of files) {
    try {
      rmSync(file, { force: true }) // force 吞 ENOENT：pi 自己回滚掉的目标态已达成
    } catch (e) {
      console.warn(`[btw] fork bootstrap residue removal failed (${file}): ${toErrorMessage(e)}`)
      left.push(file)
    }
  }
  return left
}

/**
 * fork_failed 文案：残留未清净时附恢复指引（残留文件头完整，下次启动会被登记成线）；
 * undefined = 线目录读失败、残留状态未知（无法枚举，指引手工核对目录）。
 */
function describeResidue(left: readonly string[] | undefined): string {
  if (left === undefined) {
    return '; residue state unknown: thread dir unreadable — inspect it manually, or the next startup scan registers leftovers as lines'
  }
  return left.length === 0
    ? ''
    : `; residue left: ${left.join(', ')} — delete it manually, or the next startup scan registers it as a line`
}

function bootstrapFailure(exit: BootstrapExit, req: ForkViaCliRequest, stderr: string, residueLeft: readonly string[] | undefined): BtwError {
  const residue = describeResidue(residueLeft)
  if (exit.spawnError) {
    return new BtwError('fork_failed', `[btw] pi fork bootstrap spawn failed: ${exit.spawnError.message} — source=${req.sourceFile}${residue}`)
  }
  const tail = stderr.trim().split('\n').slice(-STDERR_TAIL_LINES).join(' | ')
  return new BtwError('fork_failed', `[btw] pi fork bootstrap exited (code ${exit.code}) — source=${req.sourceFile} stderr=${tail}${residue}`)
}

/**
 * 一次性 fork bootstrap：`pi --mode rpc --fork <源> --session-dir <线目录>` 起进程，
 * 经 RPC 握手取得 pi 的交付声明后让其自行退出。该进程不承载线——线进程由
 * ensureProcess 另行惰性 spawn（spawnAndRegisterLine），不污染进程表。
 *
 * 交付序列（全程无信号、无定时器、无文件监听）：
 *   1. 启动后立即向 stdin 写一条 get_state；
 *   2. 等两件事中最先发生的一件：id 配对的回应，或进程退出；
 *   3. 收到成功回应（sessionFile 在线目录内）→ 关闭 stdin → 等退出 → 退出码 0 才返回
 *      声明的路径；其余情形删除残留并抛 fork_failed（调用方 warn 后回落 no-source）。
 *
 * 为什么「回应 = 写完」：pi 的 forkFrom 是同步调用，发生在启动流程里 RPC 命令循环
 * 开始之前；能回应 get_state 说明 forkFrom 已返回、全部 append 已完成，且回应里的
 * sessionFile 就是 pi 自己写的 fork 文件（pi-semantics PS-51，锚点 dist/main.js
 * createSessionManager → SessionManager.forkFrom、dist/modes/rpc/rpc-mode.js runRpcMode）。
 * 交付与否由 pi 声明，宿主不再从目录里猜，也就不存在「文件头刚写出就被当成交付物」
 * 的窗口——这正是 issue #80 的根因（文件可见先于内容写完）。
 *
 * 为什么不再发信号：原实现在文件出现时向引导进程发 SIGTERM。SIGTERM 落在同步复制
 * 循环中间时进程是否立刻死，取决于 pi 当时有没有 JS 信号监听——实装 pi 1.0.0 恰好经
 * 第三方库注册了监听并把信号推迟到循环结束后重发，macOS 上因此没有截断；这是第三方
 * 库的副作用，不是 pi 的契约。Windows 上 child.kill 直接终止进程，没有这层推迟。
 * 现在全程不发任何信号：平台安全由构造保证，不依赖任何平台的信号语义（Windows 实机
 * 核实是后续项，不影响本实现的正确性论证）。pi 的退出走它自己的 RPC 关停流程
 * （stdin 读到结束符 → shutdown → exit 0）。
 *
 * 不做运行时内容比对（裁决点③）：「fork 文件以源的全部记录为前缀」不在每次 fork 时
 * 读文件复核。它防的是「pi 改成异步/流式落盘」这一种漂移，而这类漂移归 pi 升级时的
 * 探针负责（btw-lifecycle.test.ts 的真实 pi 握手探针 + PS-51 登记）；旁路线之后每条
 * 消息的落盘依赖同一前提，宿主也不对它们做运行时比对——只给 fork 一处加比对，保护
 * 范围对不上每次多读一遍文件的成本。
 *
 * 并发边界（BtwService.createLine 已按主会话串行化——createChainTails 到达序闸门）：
 * 线目录按主会话共享，同主会话的两次创建按到达序串行执行，任一方的 fork 引导与失败
 * 清理期间不存在同目录的另一调用——基线快照（existing）之外的文件只可能来自本次
 * 引导进程，「快照之外」的删除集构造性不触及他方（已登记线或进行中引导）的文件。
 * 绕过 createLine 直接消费 forkViaCliPi 的调用方（测试 / 未来新编排）须自行保证
 * 同一线目录不并发调用（串行化是 BtwService 的编排职责，本模块不自带锁）。
 *
 * 无墙钟（ADR-0190）：死亡只由 exit/error 事件判定；pi 既不回应也不退出时本调用
 * 一直等，不做超时放弃。
 * 出站 env 经 buildOutboundChildEnv（C-proc-09），PI_CODING_AGENT_DIR 与线进程同源隔离。
 */
export async function forkViaCliPi(req: ForkViaCliRequest): Promise<string> {
  // 线目录预创建：残留清理的「调用前已有文件」基线需要目录已存在（幂等）。
  ensureDir(req.threadDir)
  const existingNames = listThreadJsonl(req.threadDir)
  if (existingNames === undefined) {
    // 基线不可知 = 删除边界①（从不触碰调用前已有的线文件）无从保证：空保护集会把
    // 既有线文件当 fresh 清掉——fail-fast 上抛（调用方回落 no-source），不以空集继续。
    throw new BtwError('fork_failed', `[btw] fork bootstrap thread dir unreadable (${req.threadDir}) — pre-existing line files unknown, refusing to bootstrap (cleanup boundary cannot be guaranteed)`)
  }
  const existing = new Set(existingNames)
  const env = buildOutboundChildEnv({ parentEnv: process.env, extras: { PI_CODING_AGENT_DIR: getPiAgentDir() } })
  const args = ['--mode', 'rpc', '--fork', req.sourceFile, '--session-dir', req.threadDir]
  let child: ChildProcessWithoutNullStreams
  try {
    child = spawn(req.piCommand, args, { cwd: req.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (e) {
    // spawn 同步抛（参数侧异常）：进程未起、无残留，包成 fork_failed（调用方回落分支②）。
    throw new BtwError('fork_failed', `[btw] pi fork bootstrap spawn failed: ${toErrorMessage(e)}`)
  }
  // stdin 写端的错误必须监听：引导进程先退（源不可 fork / 启动期崩溃）后管道读端关闭，
  // 之后的 write/end 以 EPIPE 报在 stdin 流上——漏听会 uncaughtException 崩 runtime。
  // 错误本身不携裁决权，真因由退出事实（退出码 + stderr）给出。
  child.stdin.on('error', () => {})
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => { stderr += chunk })
  // 'error' 必须监听并入 exited 汇合口：spawn 失败（ENOENT：pi 缺失 / cwd 死路径）只发
  // error 不发 exit——漏听会 uncaughtException 崩 runtime。
  const exited = new Promise<BootstrapExit>(resolveExit => {
    child.on('exit', code => resolveExit({ code: code ?? -1, spawnError: undefined }))
    child.on('error', (e: Error) => resolveExit({ code: -1, spawnError: e }))
  })
  const handshake = waitForHandshake(child.stdout, req.threadDir, existing)
  // 握手命令帧组装与裸写走 pi-rpc 单源（buildGetStateCommandFrame → serializeCommandFrame
  // 自动补 \n；tryWriteStdinLine 自带 stdin 缺失/已销毁 guard 与同步抛捕获，同
  // pi-subagent-cli stdin-writer 的 get_state 握手形态）。写入是 best-effort 唤醒，
  // 不携裁决权——结构化结果（含 error 分支）直接弃用，进程退出事实经 race 兜住结果。
  tryWriteStdinLine(child.stdin, buildGetStateCommandFrame(HANDSHAKE_REQUEST_ID))

  const first: HandshakeOutcome | { exit: BootstrapExit } = await Promise.race([
    handshake,
    exited.then(facts => ({ exit: facts })),
  ])
  if ('exit' in first) {
    // 回应前退出：pi 在 forkFrom 之后的启动流程里失败（源不可 fork 的 exit 1、扩展
    // 加载失败、未知参数），文件可能已写出半个——删除本次新增的全部 .jsonl 再上抛；
    // 线目录读失败 → 残留状态未知：不清、文案留痕（未知态不得冒充「无残留」）。
    const fresh = collectFreshResidue(req.threadDir, existing)
    throw bootstrapFailure(first.exit, req, stderr, fresh === undefined ? undefined : removeForkResidue(fresh))
  }
  // 收到回应（成功或拒绝）：forkFrom 已返回、命令循环已启动——关闭 stdin，pi 读到
  // 结束符走自身关停流程退出（rpc-mode.js 的 end 事件 → shutdown → exit 0）。
  try {
    child.stdin.end()
  } catch (e) {
    // 已毁管道上的同步抛（极端窄窗口）不掩蔽回应后的退出事实裁决：warn 留痕后继续
    // 等 exit（best-effort 关停，失败可见不阻断）。
    console.warn(`[btw] fork bootstrap stdin end failed: ${toErrorMessage(e)}`)
  }
  const exit = await exited
  if (!first.ok) {
    // 拒绝回应：没有可信的声明路径，按「回应前退出」同口径清理本次新增文件（线目录
    // 读失败 → 残留状态未知，同口径不清、文案留痕）。
    const fresh = collectFreshResidue(req.threadDir, existing)
    const residue = describeResidue(fresh === undefined ? undefined : removeForkResidue(fresh))
    throw new BtwError('fork_failed', `[btw] pi fork bootstrap ${first.reason} (exit code ${exit.code}) — source=${req.sourceFile}${residue}`)
  }
  if (exit.code !== 0) {
    // 回应后异常退出：交付声明在场，但进程没有干净收尾（关停钩子抛错后 exit 1 / 被
    // 信号终止）——只删声明的那一个文件，并发引导写出的其他文件不碰。
    throw bootstrapFailure(exit, req, stderr, removeForkResidue([first.sessionFile]))
  }
  // 进程已退出 = 写入方已封闭，此后读到的 fork 文件不再变化（构造性保证，非时序依赖）。
  return first.sessionFile
}
