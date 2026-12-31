/**
 * 等价性测试 fixture：spawn 真实 `pi --mode rpc` 子进程（W5 净新增基建）。
 *
 * skip-if-no-real-pi 约定（契约锁定，后续 W7-W12 / W20-W22 / W25 equivalence 用例唯一引用点）：
 * - 本模块顶层 `export const PI_PATH = detectPi()`——which/where pi 探测，命令形态与生产代码
 *   `src/infra/pi/process-manager.ts`（isWindows ? 'where pi' : 'which pi'）完全一致；
 *   探测失败返回 null。
 * - REAL 层（真实 LLM turn）门控在 `./real-pi-gate.ts`（binary + LLM 凭证双探测，凭证按 pi
 *   实际解析链：env API key / auth.json stored 条目 / models.json providers apiKey）。CI 无凭证
 *   环境若只判 PI_PATH 会 fail 而非 skip（pi binary 经 pnpm PATH 在 CI 可达）——这是等价性
 *   基线双轨的机制基础（见 TEST-STRATEGY.md §4）。
 * - 真实 spawn + 真实 LLM turn 用例一律 import real-pi-gate 并 `describe.skipIf(!REAL_PI_READY)`
 *   包裹——binary 或凭证缺席的环境（如 CI）skip 而非 fail；skip 理由注入 describe 名 + 模块
 *   加载时 console.warn（双通道显式可见）。
 * - 纯 mock / fixture 重放用例（不发起 LLM 调用）不 import real-pi-gate，无条件执行——
 *   CI 继续覆盖凭证无关子集。
 * - 禁止 mock pi 子进程（vi.mock('node:child_process') 形态）——本测试族的价值就在真实子进程。
 *
 * faux LLM 层（L2.5，凭证无关双轨的第二路）：spawnPiFixture 传 `fauxResponses` 即启用——
 * 真 pi 进程 + 真 extension 加载（../fixtures/faux-llm-ext.ts 注册 pi-ai fauxProvider）+
 * 假 LLM（--model faux/faux-1，auth 恒无凭据、零网络、cost 恒 0）。把「验证 runtime↔pi
 * 协议/编排而非模型智能」的用例变成凭证无关、CI 可跑：
 * - 门控是 `FAUX_PI_READY`（只判 pi binary，不判凭证、不受 TAIJI_SKIP_REAL_PI 影响），
 *   引用方 `describe.skipIf(!FAUX_PI_READY)` 包裹；
 * - 声明式响应步骤 `ScriptedStep`（SSOT 本文件，extension 侧同构翻译）；
 * - 不传 fauxResponses 的既有调用逐字节不变（真实 LLM 通道零迁移）。
 *
 * 协议事实（pi 0.84 实测探针 + pi-mono rpc-mode.ts / agent-session.ts 源码核实）：
 * - stdin 写 JSONL 命令 `{id, type, ...params}\n`；stdout 逐行回
 *   `{id, type:'response', command, success[, data][, error]}`（id 与请求配对）。
 * - pi rpc 模式启动时自动 `session.subscribe` 并把 session 事件原样转发到 stdout
 *   （message_start/message_update/message_end、agent_end 等），无需（也不存在）
 *   session.subscribe RPC 命令——collectEvents() 直接消费该事件流。
 * - `message_end.message` 与 `get_entries` 返回的 message entry `.message` 是同一对象
 *   （agent-session.ts `_handleAgentEvent`：先 emit message_end、随后 appendMessage(event.message)
 *   持久化）——这是 live ≡ reload 断言的协议层依据。
 * - pi 0.84 不为常规 entry append 发 entry 事件（entry_appended 仅 extension appendEntry 路径），
 *   故实时累积的 entry 快照以 message_end 流为等价源（断言对象 = 原始消息/entry 序列，W20-W21
 *   后升级 store 级快照）。
 *
 * agent dir 隔离（凭证可见、扩展不可见）：spawn 时注入 PI_CODING_AGENT_DIR 指向 mkdtemp 临时
 * agent dir，只原样拷贝凭证类文件（auth.json / models.json / models-store.json，清单以 pi 0.84.1
 * 实装读侧为准，见 real-pi-gate.ts 的 copyCredentialFiles 注释）。不拷 settings.json、不放
 * extensions/ 子目录——
 * 否则用户全局扩展集（settings.json packages/extensions 清单的 npm 扩展 + <agentDir>/extensions/
 * 自动发现）会随子进程加载，其 appendEntry 调用发射 entry_appended 事件，击穿
 * pi-protocol-contract D5 负向断言（全程 0 条 entry_appended）；且等价性基线不应随用户机器的
 * 全局扩展集漂移。探测与 spawn 同源不变量：探测读真实 agentDir（real-pi-gate 的 piAgentDir()），
 * spawn 把同一目录的凭证文件原样拷贝进临时 dir，pi 实际读到的凭证与探测判定内容逐字节一致。
 * settings.json 缺失安全（settings-manager loadFromStorage 空 content 返回 {}，不报错不创建）。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { afterAll } from 'vitest'

import { DEFAULT_MODEL, PI_PATH } from './pi-environment.js'
import { clearOwnLedger, harvestAdoptedResidue, registerEntry, unregisterEntry } from './pi-fixture-ledger.js'

export { DEFAULT_MODEL, PI_PATH }
/** 冷启动就绪等待上限（探针结论中位数 ~500ms，取 10 倍余量） */
const DEFAULT_COLD_START_TIMEOUT_MS = 5_000
/** faux 层冷启动就绪等待下限（jiti 冷编译 extension + 满并行负载余量；见 spawnPiFixture） */
const FAUX_COLD_START_TIMEOUT_MS = 15_000
/** 单条 RPC 命令默认超时 */
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000
/**
 * dispose 时 SIGTERM 后等优雅退出的上限，超时升级 SIGKILL。
 * [测试基建例外] 存量时间升级窗（只登记不扩大）：ADR-0190 白名单第⑦项（docs/adr/decisions.md
 * ADR-0190 例外登记段）——仅作用于测试自身 spawn 的账本内进程；新收割路径一律事件驱动
 * （收到 exit 事件即返回），本窗是全机制唯一的存量墙钟窗（双锚之二，另一锦在 ADR 登记段）。
 */
const KILL_TIMEOUT_MS = 2_000
const STDERR_BUFFER_MAX_LINES = 50
const STDERR_TAIL_LINES = 10
const UNPARSEABLE_BUFFER_MAX_LINES = 20

/** pi AgentMessage 的宽形态（等价性断言做整体 deep equal，只声明消费到的字段） */
export interface PiAgentMessage {
  role: string
  [key: string]: unknown
}

/** pi RPC 响应（stdout 上 type === 'response' 的行，id 与请求配对） */
export interface PiRpcResponse {
  id?: string
  type: 'response'
  command: string
  success: boolean
  data?: Record<string, unknown>
  error?: string
}

/** pi session 事件（stdout 上非 response 的行；message_* / agent_end 等携带业务字段） */
export interface PiStreamEvent {
  type: string
  message?: PiAgentMessage
  [key: string]: unknown
}

export interface PiFixtureOptions {
  /**
   * spawn 模型（默认 DEFAULT_MODEL）。显式 null = 不拼 --model——P1（final gate）附着
   * 恢复用例专用：pi CLI model 恒优先于 session entry 恢复，不拼才能让 model_change
   * entry 终态生效（生产对应 RpcClientOptions.inheritSessionModel）。空 agentDir 下
   * pi 无模型仍可冷启动（get_state 应答 model=unknown 占位，附着后 entry 恢复真值）。
   *
   * faux 层的 model 值域（L2.5 二批放宽）：undefined = FAUX_MODEL；null = 不拼
   * --model（同上语义）；字符串 = 必须以 'faux/' 开头（如 'faux/faux-1-reasoning'，
   * thinking-level 契约用例的 reasoning 演员），传真实模型 id 直接 throw——「faux 层
   * 结构上排除误指定真实模型」的红线从「静默忽略」升级为「显式报错」。
   */
  model?: string | null
  coldStartTimeoutMs?: number
  commandTimeoutMs?: number
  /**
   * 显式注入的 extension 路径（生产 RpcClientOptions.extensionPaths 同款）：
   * 每个路径一个 --extension 参数。省略 = 不注入。
   */
  extensions?: string[]
  /**
   * 显式 session-dir（默认 mkdtemp 临时目录）。U9 全链路 e2e 用：session-dir 须落在
   * TAIJI_AGENT_DATA_DIR 下 agent/sessions（名字带 u9-smoke）供 scanPiSessions 复扫断言；
   * dispose 仍会删除该目录（含自定义路径）。
   */
  sessionDir?: string
  /**
   * 显式打开既有 session（`--session <path|id>`）：崩溃重启用例用它续写同一会话文件
   * （缺省 = pi 按 session-dir 新建/挑选，重启语义不成立）。
   */
  session?: string
  /**
   * 写入临时 agentDir 全局 settings.json 的 defaultTools 字段（pi settings 语义：
   * `+name` 增量条目 = 默认工具集之上追加激活）。驱动 exposure=deferred 的 extension
   * 工具时必需——deferred 工具不进模型声明侧，脚本化 toolCall 会被 pi 判
   * "Tool not found"（extension_ui_request 不发出，全链路断流）；预激活与生产 spawn
   * 经 settings 激活工具（pi-codemode-settings）同一通道。省略 = 不写 settings.json
   * （既有 agentDir 隔离语义不变）。
   */
  agentDefaultTools?: string[]
  /**
   * faux LLM 层（L2.5）：提供该字段（含空数组——用例全程无 LLM turn 的场景）即启用
   * 凭证无关装配，与真实 LLM 通道的差异（其余行为逐字节一致）：
   * - 凭证门不要求 REAL 门（FAUX_PI_READY 即可）；跳过凭证文件拷贝（空临时
   *   agentDir——faux auth 恒无凭据，空目录是凭证无关的直接证明）；
   * - model 强制 FAUX_MODEL（'faux/faux-1'，覆盖 options.model——结构上排除误指定真实模型）；
   * - 步骤 JSON 写入临时 agentDir，--extension 注入 ../fixtures/faux-llm-ext.ts，
   *   spawn env 增 TAIJI_FAUX_SCRIPT 与 TAIJI_FAUX_LATCH_DIR（门闩释放目录 = 同
   *   agentDir；TAIJI_FAUX_TPS 流控经 process.env 透传）；
   * - 冷启动默认上限提高到 15s（jiti 冷编译 extension + 满并行负载；显式传值则取 max）。
   * 引用方以 describe.skipIf(!FAUX_PI_READY) 包裹。
   */
  fauxResponses?: ScriptedStep[]
}

export interface PiFixture {
  readonly piPath: string
  /** 临时 session-dir（dispose 后被删除；测试可对其做 existsSync 清理断言） */
  readonly sessionDir: string
  readonly exited: boolean
  /** stdin 写 JSONL 命令并等待配对 id 的响应；success === false 时 reject */
  sendCommand(type: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<PiRpcResponse>
  /** stdin 写原始 JSONL 行（extension_ui_response 等 sendCommand 不覆盖的命令形态）。 */
  writeLine(line: string): void
  /** 收集至今的事件流快照（可选谓词过滤）；实时累积快照的唯一来源 */
  collectEvents(predicate?: (event: PiStreamEvent) => boolean): PiStreamEvent[]
  /** 事件到达回调（同步派发，返回取消订阅函数）——消费方以事件驱动替代轮询。 */
  onEvent(cb: (event: PiStreamEvent) => void): () => void
  /** 等待首条命中谓词的事件（订阅式，无轮询；进程提前退出时 reject）。第二参数为选项对象：
   * since 为事件数组下标，只匹配下标之后的事件（事件游标/新鲜度语义，设计 D3）；
   * 缺省（undefined）保持全量历史匹配语义——刻意不翻转默认：快 turn 可能在
   * sendCommand resolve 与 waitForEvent 调用之间的毫秒级窗口内完成，默认语义翻转会让
   * agent_end 先于调用到达 → 永久等不到。签名由数字改为对象是 break 真正意图：
   * TS 编译期抓出全部漏改调用点（无静默回归通道）。 */
  waitForEvent(
    predicate: (event: PiStreamEvent) => boolean,
    opts?: { timeoutMs?: number; since?: number },
  ): Promise<PiStreamEvent>
  /** 返回当前事件数组下标，供调用方在触发动作前打点（配合 waitForEvent 的 since 使用）。
   * 替代手工 collectEvents().length 计数防御写法——打点动作与等待动作之间只隔一个表达式。 */
  markEvents(): number
  /** 原子化 turn 原语（设计 D4）：markEvents → 护栏放行后发 prompt → 只等本轮 agent_end（since 打点）。
   * 消除「ack 与注册等待之间的完成竞态」+「上一轮旧 agent_end 假命中」两类缺陷；
   * 新文件的最短路径即正确路径（by construction 而非靠纪律）。
   * 仅覆盖「空闲起步 prompt + 等 agent_end」形态：steer/follow_up/streamingBehavior 转发
   * 属流中投递（语义前提就是 busy 时入队），不经本原语也不经护栏。 */
  runTurn(params: { message: string }, timeoutMs?: number): Promise<PiStreamEvent>
  /** 失败兜底（设计 D2）：busy 时 abort 在途 turn 并 drain 至清态；非 busy 零操作幂等返回。
   * 共享 fixture 文件应在 afterEach 调用，防上一用例失败后在途 turn 毒死后续用例
   * （pi 会拒绝并发 prompt：Agent is already processing）。 */
  recover(): Promise<void>
  /** kill 子进程（SIGTERM → 2s 上限 → SIGKILL）+ 删除临时目录；幂等 */
  dispose(): Promise<void>
  /** 硬崩（SIGKILL，无收尾）：崩溃重启用例的「kill -9」形态；幂等 */
  kill9(): void
  /** 等进程退出（kill9 后；超时抛错） */
  waitForExit(timeoutMs?: number): Promise<void>
  /** 释放脚本步骤上的确定性门闩（ScriptedStep.latch 同名）：该步的 faux 流此前停在
   * done 之前，释放后继续收尾（正常 done 或 abort 合成）。幂等；仅 faux 层可用。 */
  releaseLatch(name: string): void
}

// PI_PATH / detectPi 已下沉 ./pi-environment.ts（叶子模块，解与 real-pi-gate 的循环依赖；
// 本文件 re-export 维持既有消费方 import 路径不变）

// ==================== 真实 LLM 凭证探测（等价性基线双轨，goal-audit 问题 1 修复） ====================
// REAL 层门控与凭证拷贝通道已整体迁至 ./real-pi-gate.ts（独立模块——探测读本机真实
// ~/.pi/agent 凭证文件，拆出后只有显式 import real-pi-gate 的加载链才触发读取，
// faux 层（本文件全部现役消费方）运行零真实凭证接触）。pi-fixture 仅在 spawnPiFixture
// 的 real 分支按需动态 import 该模块；新增真实 LLM 文件的门控引用约定见 real-pi-gate.ts 头注。

// ==================== faux LLM 层（凭证无关：真 pi 进程 + 真 extension 加载 + 假 LLM） ====================

/**
 * faux 层 spawn 的固定模型：provider `faux` 由测试专用 extension（../fixtures/faux-llm-ext.ts，
 * 经 --extension 注入）在 pi 子进程内注册，faux 实装 auth 恒 `{auth:{}}` 无需凭据、零网络、
 * cost 恒 0——凭证探测在此轨道既不可能通过也无需通过。
 */
const FAUX_MODEL = 'faux/faux-1'

/**
 * faux 层用例可用性探测：只判 pi binary（复用 PI_PATH 探测结果），不判凭证。
 * 刻意不受 TAIJI_SKIP_REAL_PI 影响——该开关语义是「本环境只跑凭证无关子集」，而 faux 用例
 * 正是凭证无关子集（L2.5 faux 层的目标：验证 runtime↔pi 协议/编排的用例凭证无关、CI 可跑）。
 */
export const FAUX_PI_SKIP_REASON: string | null = PI_PATH === null ? 'pi binary not found（which/where pi 未命中）' : null

/** faux 层用例可运行（pi binary 在位即可）。引用方一律 `describe.skipIf(!FAUX_PI_READY)` 包裹。 */
export const FAUX_PI_READY: boolean = FAUX_PI_SKIP_REASON === null

/**
 * faux 层声明式响应步骤（SSOT 本类型；跨进程序列化契约的另一端是
 * ../fixtures/faux-llm-ext.ts 的同构类型——fixture 写 JSON 文件，extension 侧读并翻译成
 * faux 响应队列，两侧字段语义须同步）。步骤逐轮 shift 消费；队列耗尽 pi 报
 * "No more faux responses queued"（意外 turn 的天然 fail-fast 信号）。
 * 探针通道扩展（不经本类型；探针脚本已随 collect 退役删除、git 可追溯）：直接写 model-keyed
 * 对象形态 { "provider/id": ScriptedStep[] }（主/子进程共享脚本，按 --model 选队，
 * 见 faux-llm-ext.ts loadScript）——PiFixtureOptions.fauxResponses 恒为数组形态。
 */
export interface ScriptedStep {
  /** 确定性门闩名（[A-Za-z0-9_-]+）：声明后本步 faux 流在内容事件全部产出后、done 之前
   * 停住，直到测试调 PiFixture.releaseLatch(name)。用于制造「turn 在跑」的确定性前提，
   * 替代 TAIJI_FAUX_TPS 固定速率窗口；未声明 = 行为与既有步骤逐字节一致。 */
  latch?: string
  /** thinking content block（fauxThinking）；与 text 可共存 */
  thinking?: string
  /** text content block；undefined = 不产出 text block（纯 toolCall 步骤） */
  text?: string
  /** 工具调用块（fauxToolCall）；--approve 下自动批准并真实执行（bash 等真工具） */
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>
  /** 缺省推导：error 存在 → 'error'；toolCalls 非空 → 'toolUse'；否则 'stop' */
  stopReason?: 'stop' | 'toolUse' | 'error' | 'aborted'
  /** 错误消息（存在时 stopReason 缺省 'error'，经 errorMessage 传入 fauxAssistantMessage） */
  error?: string
}

/** faux-llm-ext.ts 的绝对路径（spawn --extension 参数；与本文件同仓同 commit，存在性静态成立） */
const FAUX_LLM_EXT_PATH = fileURLToPath(new URL('../fixtures/faux-llm-ext.ts', import.meta.url))

interface PendingEntry {
  resolve: (msg: PiRpcResponse) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function isRpcResponse(msg: unknown): msg is PiRpcResponse {
  if (typeof msg !== 'object' || msg === null) return false
  return (msg as Record<string, unknown>).type === 'response'
}

function asStreamEvent(msg: unknown): PiStreamEvent | null {
  if (typeof msg !== 'object' || msg === null) return null
  if (typeof (msg as Record<string, unknown>).type !== 'string') return null
  return msg as PiStreamEvent
}

/** 本 worker 在册存活 fixture 句柄（spawn 入册 / dispose 销册 / afterAll 兜底收割） */
const liveFixtures = new Map<number, ChildProcess>()

// 文件结束收割（通道 2 账本加固，设计源 = gates-concurrency-three-channels-analysis §2.3 B）：
// ① 本 worker 在册仍存活的 fixture（测试忘记 dispose 的兜底，补上旧态「靠约定调用、没有强制」
//    缺口）SIGTERM → await exit 事件 → 2s 升级 SIGKILL（存量时间升级窗，测试基建例外
//    ADR-0190 白名单⑦，双锚见 KILL_TIMEOUT_MS 注释与 ADR 登记段）；SIGKILL 后 exit 事件
//    必然到达（内核保证），事件驱动等待不设窗。
// ② 被过继残留（拉起 worker 被强杀）按 ppid 事实 + sessionDir 身份凭据收割（pi-fixture-ledger）。
// ③ 收割完成 clear 本 worker 账本。
afterAll(async () => {
  for (const [pid, proc] of liveFixtures) {
    liveFixtures.delete(pid)
    unregisterEntry(process.pid, pid)
    if (proc.exitCode !== null || proc.signalCode !== null) continue
    await new Promise<void>((resolve) => {
      const upgrade = setTimeout(() => {
        proc.kill('SIGKILL')
        proc.once('exit', () => resolve())
      }, KILL_TIMEOUT_MS)
      proc.once('exit', () => {
        clearTimeout(upgrade)
        resolve()
      })
      proc.kill('SIGTERM')
    })
  }
  harvestAdoptedResidue()
  clearOwnLedger()
})

/**
 * spawn 一个真实 pi rpc 子进程，等冷启动就绪后返回操作句柄。
 *
 * spawn 命令形态（验收契约锁定）：`pi --mode rpc --session-dir <tmp> --model <model> --approve`。
 * cwd 设为临时 session-dir：隔离项目上下文（tmp 内无 AGENTS.md / .pi），不污染真实项目。
 */
export async function spawnPiFixture(options: PiFixtureOptions = {}): Promise<PiFixture> {
  const fauxMode = options.fauxResponses !== undefined
  if (!PI_PATH) {
    throw new Error(
      `pi binary not found (which/where pi) —— equivalence 用例必须以 describe.skipIf(${fauxMode ? '!FAUX_PI_READY' : '!REAL_PI_READY'}) 包裹`,
    )
  }
  // 真实进程层门控与凭证拷贝按需加载（见文件头 REAL 迁移说明）：faux 层不 import real-pi-gate，
  // 零真实凭证读取；真实进程层在此显式加载，探测产物仅此分支消费。
  const realGate = fauxMode ? null : await import('./real-pi-gate.js')
  if (realGate && !realGate.REAL_PI_READY) {
    // describe.skipIf 已挡住正常路径；此处兜底防新用例漏包 skip 条件时以含理由的错误暴露
    throw new Error(
      `real pi unavailable：${realGate.REAL_PI_SKIP_REASON} —— 真实 pi 用例必须以 describe.skipIf(!REAL_PI_READY) 包裹`,
    )
  }
  // faux 层 model 值域检查（PiFixtureOptions.model 注释）：undefined = FAUX_MODEL；
  // null = 不拼 --model（entry 恢复用例）；字符串必须 'faux/' 前缀——真实模型 id 直接
  // throw（faux 零网络、cost 恒 0 是本组红线，误指定从静默忽略升级为显式报错）。
  if (fauxMode && typeof options.model === 'string' && !options.model.startsWith('faux/')) {
    throw new Error(`faux 层禁用真实模型（options.model="${options.model}"）——只能省略 / null / "faux/<id>"（faux-llm-ext 注册的演员）`)
  }
  const model = fauxMode
    ? options.model === null
      ? null
      : options.model === undefined
        ? FAUX_MODEL
        : options.model
    : options.model === undefined
      ? DEFAULT_MODEL
      : options.model
  // faux 层冷启动下限 15s：jiti 冷编译 extension + 满并行负载（真实层参照
  // thinking-level-effective-e2e 的 15s 余量口径）；显式传值取 max 不降级
  const coldStartTimeoutMs = fauxMode
    ? Math.max(options.coldStartTimeoutMs ?? 0, FAUX_COLD_START_TIMEOUT_MS)
    : options.coldStartTimeoutMs ?? DEFAULT_COLD_START_TIMEOUT_MS
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS

  const sessionDir = options.sessionDir ?? mkdtempSync(join(tmpdir(), 'pi-equiv-'))
  // agent dir 隔离（见文件头）：与 sessionDir 分开建目录，dispose 各自清理。
  // 真实层 = 凭证文件拷贝（扩展不可见）；faux 层 = 空目录 + 响应脚本 JSON（凭证无关）。
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-equiv-agent-'))
  let fauxScriptEnv: { TAIJI_FAUX_SCRIPT?: string; TAIJI_FAUX_LATCH_DIR?: string } = {}
  if (fauxMode) {
    for (const step of options.fauxResponses ?? []) {
      if (step.latch !== undefined && !/^[A-Za-z0-9_-]+$/.test(step.latch)) {
        throw new Error(`ScriptedStep.latch 名称非法：${JSON.stringify(step.latch)}（只允许 [A-Za-z0-9_-]+）`)
      }
    }
    // 脚本落 agentDir：pi 对该目录只读特定文件名（auth/models/settings），faux-responses.json
    // 不在读侧，无扫描副作用；dispose 随 agentDir 一并清理。
    // 门闩释放信号 = 同目录下 latch-<name> 文件（extension 用 fs.watch 事件监听，无轮询）。
    const scriptPath = join(agentDir, 'faux-responses.json')
    writeFileSync(scriptPath, JSON.stringify(options.fauxResponses))
    fauxScriptEnv = { TAIJI_FAUX_SCRIPT: scriptPath, TAIJI_FAUX_LATCH_DIR: agentDir }
  } else if (realGate) {
    realGate.copyCredentialFiles(realGate.piAgentDir(), agentDir)
  }
  if (options.agentDefaultTools) {
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultTools: options.agentDefaultTools }))
  }
  const args = ['--mode', 'rpc', '--session-dir', sessionDir]
  if (options.session !== undefined) args.push('--session', options.session)
  if (model) args.push('--model', model)
  args.push('--approve')
  if (fauxMode) args.push('--extension', FAUX_LLM_EXT_PATH)
  for (const extPath of options.extensions ?? []) {
    args.push('--extension', extPath)
  }
  const proc: ChildProcess = spawn(PI_PATH, args, {
    cwd: sessionDir,
    // 夹具本身是 taiji GUI 宿主模拟（--mode rpc + 测试侧 marker responder）：显式声明宿主
    // env 腿 TAIJI_AGENT_EXT_LOG=1（isTaijiGuiHost 判据，taiji runtime spawn pi 时恒注入），
    // 不依赖外层 shell 是否带该变量——否则干净环境（CI / env -u）下 W5 宿主门会拦掉
    // session 9 工具与 marker 通道，集成测试假红。
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      TAIJI_AGENT_EXT_LOG: '1',
      ...fauxScriptEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    // posix 下 pi 自成进程组（detached → pgid = pid）：账本收割可按登记 pgid 组杀，连带 pi
    // 自拉起的子进程；win32 无此语义，不设 detached（会另开控制台组改变行为）。
    detached: process.platform !== 'win32',
  })
  // spawn 事实即入账（不轮询）：pid+pgid+ownerPid+sessionDir（身份凭据，见 pi-fixture-ledger）。
  if (proc.pid !== undefined) {
    registerEntry({
      pid: proc.pid,
      pgid: process.platform !== 'win32' ? proc.pid : 0,
      ownerPid: process.pid,
      sessionDir,
    })
    liveFixtures.set(proc.pid, proc)
  }

  const pending = new Map<string, PendingEntry>()
  const events: PiStreamEvent[] = []
  const eventSubs = new Set<(event: PiStreamEvent) => void>()
  const busyWaiters = new Set<() => void>()
  const exitSubs = new Set<() => void>()
  const notifyExit = (): void => {
    for (const cb of [...exitSubs]) cb()
  }
  // turn 生命周期状态（设计 D1）：busy 状态机——prompt 的 ack 到达置位，本轮 agent_end 清态。
  // 用事件游标推导而非 get_state 轮询 isStreaming：ack 与 streaming 翻真正先后是未实测时序断言，
  // 且每 prompt 多一轮 RPC 往返；fixture 本就全量收事件，游标判定零额外 IPC。
  let busy = false
  let turnStartIdx = -1
  const isPromptWithoutStreamingBehavior = (params: Record<string, unknown>): boolean =>
    !('streamingBehavior' in params)
  const stderrLines: string[] = []
  const unparseableLines: string[] = []
  let msgCounter = 0
  let exited = false

  const stderrTail = (): string =>
    stderrLines.length === 0
      ? ''
      : `\npi stderr (last ${STDERR_TAIL_LINES} lines):\n${stderrLines.slice(-STDERR_TAIL_LINES).join('\n')}`

  const rejectAll = (err: Error): void => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
    pending.clear()
  }

  proc.on('error', (err) => {
    exited = true
    rejectAll(new Error(`pi spawn error: ${err.message}`))
    notifyExit()
  })
  proc.on('exit', (code) => {
    exited = true
    rejectAll(new Error(`pi process exited with code ${code}${stderrTail()}`))
    notifyExit()
  })
  proc.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trimEnd()
    if (!text) return
    stderrLines.push(text)
    if (stderrLines.length > STDERR_BUFFER_MAX_LINES) stderrLines.shift()
  })

  const rl = createInterface({ input: proc.stdout! })
  rl.on('line', (line: string) => {
    if (!line.trim()) return
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      // stdout 非 JSONL 行：截留供诊断（正常协议流不应出现）
      unparseableLines.push(line)
      if (unparseableLines.length > UNPARSEABLE_BUFFER_MAX_LINES) unparseableLines.shift()
      return
    }
    if (isRpcResponse(msg)) {
      const entry = msg.id ? pending.get(msg.id) : undefined
      if (!entry) return // 迟到的超时响应，丢弃
      clearTimeout(entry.timer)
      pending.delete(msg.id!)
      if (msg.success === false) {
        entry.reject(new Error(`RPC "${msg.command}" failed: ${msg.error ?? '(no error message)'}`))
      } else {
        entry.resolve(msg)
      }
      return
    }
    const event = asStreamEvent(msg)
    if (event) {
      const idx = events.length
      events.push(event)
      // busy 清态：agent_end 出现在本轮起点下标之后才有效——上一轮遗留的旧 agent_end
      // 不清本轮（事件新鲜度语义）。followUp 接续多轮期间 pi 只在队列 drain 后发最终
      // agent_end（broadcast-getstate :146 注释口径），故首个中间 agent_end 根本不会到达。
      if (busy && idx >= turnStartIdx && event.type === 'agent_end') {
        busy = false
        turnStartIdx = -1
        for (const waiter of [...busyWaiters]) waiter()
      }
      for (const cb of [...eventSubs]) cb(event)
    }
  })

  // 内层原始发送（id 配对响应）；外层检查版 sendCommand 对 prompt 入口套 busy 护栏
  const rawSendCommand = (
    type: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = commandTimeoutMs,
  ): Promise<PiRpcResponse> =>
    new Promise((resolve, reject) => {
      if (exited) {
        reject(new Error(`pi process not running (RPC "${type}")${stderrTail()}`))
        return
      }
      const id = `fixture_${++msgCounter}_${Date.now()}`
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`RPC "${type}" timed out after ${timeoutMs}ms${stderrTail()}`))
      }, timeoutMs)
      pending.set(id, {
        resolve: (msg) => {
          // ack 到达即置 busy（P-ack-order 已核实：ack 先于该轮 agent_end）；
          // 带 streamingBehavior 的 prompt 是流中投递语义，不进护栏状态机
          if (type === 'prompt' && isPromptWithoutStreamingBehavior(params)) {
            busy = true
            turnStartIdx = events.length
          }
          resolve(msg)
        },
        reject,
        timer,
      })
      proc.stdin!.write(JSON.stringify({ id, type, ...params }) + '\n', (err) => {
        if (err) {
          clearTimeout(timer)
          pending.delete(id)
          reject(new Error(`stdin write failed (RPC "${type}"): ${err.message}`))
        }
      })
    })

  /** 等 busy 清态（agent_end 事件驱动；deadline 仅作失败兜底上限）。 */
  const waitBusyClear = (deadline: number): Promise<void> => {
    if (!busy) return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        busyWaiters.delete(waiter)
        resolve()
      }
      const waiter = (): void => finish()
      const timer = setTimeout(finish, Math.max(0, deadline - Date.now()))
      busyWaiters.add(waiter)
    })
  }

  /** abort 在途 turn 并等待 drain 至清态（护栏超时与 recover 共用的兜底层）。 */
  const abortDrain = async (drainTimeoutMs: number): Promise<void> => {
    try {
      await rawSendCommand('abort')
    } catch {
      // 进程可能已退出/abort 已被处理：尽力而为，drain 循环会给出最终判定
    }
    await waitBusyClear(Date.now() + drainTimeoutMs)
  }

  /** busy 护栏（G1 本体）：busy=false 直接放行零开销（P-guard-noop by construction）；
   * busy 超预算先 abort 再重试一次（D2），仍 busy 则抛带证据与恢复指引的错误。 */
  const waitIdleGuard = async (): Promise<void> => {
    if (!busy) return
    await waitBusyClear(Date.now() + commandTimeoutMs)
    if (!busy) return
    await abortDrain(commandTimeoutMs)
    if (busy) {
      throw new Error(
        `pi fixture busy guard: in-flight turn 未在预算内终结（abort+drain 各 ${commandTimeoutMs}ms 后仍 busy）${stderrTail()}\n` +
          `👉 建议：对该 fixture 调 recover() 兜底，或单跑定位占用来源：npx vitest run <文件路径>`,
      )
    }
  }

  const sendCommand = (
    type: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = commandTimeoutMs,
  ): Promise<PiRpcResponse> =>
    type === 'prompt' && isPromptWithoutStreamingBehavior(params)
      ? waitIdleGuard().then(() => rawSendCommand(type, params, timeoutMs))
      : rawSendCommand(type, params, timeoutMs)

  const collectEvents = (predicate?: (event: PiStreamEvent) => boolean): PiStreamEvent[] =>
    predicate ? events.filter(predicate) : [...events]

  const writeLine = (line: string): void => {
    proc.stdin!.write(line + '\n')
  }

  const waitForEvent = (
    predicate: (event: PiStreamEvent) => boolean,
    opts: { timeoutMs?: number; since?: number } = {},
  ): Promise<PiStreamEvent> => {
    const timeoutMs = opts.timeoutMs ?? commandTimeoutMs
    const since = opts.since ?? 0
    // since 游标：只匹配下标之后的事件（D3 新鲜度语义）；缺省 0 = 既有全量匹配语义不变
    const scanFrom = (from: number): PiStreamEvent | undefined => {
      for (let i = from; i < events.length; i++) {
        if (predicate(events[i]!)) return events[i]
      }
      return undefined
    }
    const pre = scanFrom(since)
    if (pre !== undefined) return Promise.resolve(pre)
    if (exited) return Promise.reject(new Error(`pi exited while waiting for event${stderrTail()}`))
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer)
        eventSubs.delete(onEvent)
        exitSubs.delete(onExit)
      }
      const onEvent = (event: PiStreamEvent): void => {
        if (!predicate(event)) return
        cleanup()
        resolve(event)
      }
      const onExit = (): void => {
        cleanup()
        reject(new Error(`pi exited while waiting for event${stderrTail()}`))
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`timed out after ${timeoutMs}ms waiting for event; seen types: ${[...new Set(events.map((e) => e.type))].join(', ') || '(none)'}`))
      }, timeoutMs)
      eventSubs.add(onEvent)
      exitSubs.add(onExit)
    })
  }

  const onEvent = (cb: (event: PiStreamEvent) => void): (() => void) => {
    eventSubs.add(cb)
    return () => {
      eventSubs.delete(cb)
    }
  }

  /** 当前事件下标打点：markEvents() 触发动作 … waitForEvent(…, { since: 打点 }) 三步组合的游标原语 */
  const markEvents = (): number => events.length

  const recover = async (): Promise<void> => {
    if (!busy) return
    await abortDrain(commandTimeoutMs)
    if (busy) {
      throw new Error(`pi fixture recover failed: abort+drain ${commandTimeoutMs}ms 后仍 busy${stderrTail()}`)
    }
  }

  const runTurn = async (params: { message: string }, timeoutMs?: number): Promise<PiStreamEvent> => {
    const mark = markEvents()
    await sendCommand('prompt', params)
    return waitForEvent((e) => e.type === 'agent_end', {
      since: mark,
      timeoutMs: timeoutMs ?? commandTimeoutMs * 4,
    })
  }

  const kill9 = (): void => {
    if (exited) return
    proc.kill('SIGKILL')
  }

  const waitForExit = async (timeoutMs = KILL_TIMEOUT_MS): Promise<void> => {
    if (exited) return
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`pi process did not exit within ${timeoutMs}ms`)), timeoutMs)
      proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  let disposed = false
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    if (!exited) {
      // pi rpc-mode 注册了 SIGTERM 优雅退出（flush 后 exit）。事件驱动：收到 exit 即返回；
      // 2s 上限升级 SIGKILL 是存量时间升级窗（测试基建例外，ADR-0190 白名单⑦，双锚见
      // KILL_TIMEOUT_MS 注释与 ADR 登记段），只登记不扩大。
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => resolve(), KILL_TIMEOUT_MS)
        proc.once('exit', () => {
          clearTimeout(killTimer)
          resolve()
        })
        proc.kill('SIGTERM')
      })
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL')
      }
    }
    rejectAll(new Error('pi fixture disposed'))
    rl.close()
    rmSync(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    if (proc.pid !== undefined) {
      liveFixtures.delete(proc.pid)
      unregisterEntry(process.pid, proc.pid)
    }
  }

  // 冷启动就绪探针：get_state 是毫秒级只读 RPC；stdin 是管道，早写的数据缓冲到 pi
  // 开始读取为止，不会丢失，故单发探针即可。失败即 dispose + 抛错（带 stderr 证据）。
  try {
    await sendCommand('get_state', {}, coldStartTimeoutMs)
  } catch (e) {
    await dispose()
    const unparseableNote = unparseableLines.length > 0 ? `；stdout 非 JSONL 行 ${unparseableLines.length} 条` : ''
    throw new Error(`pi 冷启动就绪等待失败（上限 ${coldStartTimeoutMs}ms${unparseableNote}）：${e instanceof Error ? e.message : String(e)}`)
  }

  const releaseLatch = (name: string): void => {
    if (!fauxMode) throw new Error('releaseLatch 仅 faux 层可用（spawnPiFixture 未传 fauxResponses）')
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      throw new Error(`releaseLatch 名称非法：${JSON.stringify(name)}（只允许 [A-Za-z0-9_-]+）`)
    }
    writeFileSync(join(agentDir, `latch-${name}`), 'released')
  }

  return {
    piPath: PI_PATH,
    sessionDir,
    get exited() {
      return exited
    },
    sendCommand,
    writeLine,
    collectEvents,
    onEvent,
    waitForEvent,
    markEvents,
    runTurn,
    recover,
    dispose,
    kill9,
    waitForExit,
    releaseLatch,
  }
}
