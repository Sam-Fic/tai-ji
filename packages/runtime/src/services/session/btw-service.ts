/**
 * BtwService —— btw 旁路提问线的会话生命周期服务（btw-question 设计 D1/D2/D3/D9⑤）。
 *
 * 职责边界（M1-b，SSOT = 实施计划 §2 单元表）：
 *   ✅ 线注册表（内存缓存 + 启动目录扫描重建 + surface 复原）
 *   ✅ pi 原生 fork 创建（`--fork` + `--session-dir` 双旗标，**不复用 session-fork.ts**
 *      ——后者 root→leaf 单路径截断丢分支，与「完整上下文」裁决冲突）
 *   ✅ 源状态三分支（正常 fork / 源缺失空文件 → 回落无 fork 新建 / 半截 turn 截断快照）
 *   ✅ 线进程生命周期（惰性 spawn / 存续至显式关线或 shutdown / 有待处理交互豁免）
 *   ✅ reattach spawn 形态（restore/getHistory 离线腿按 `sessions/` 解析不通用——
 *      findScannedSession 只扫 sessions/，btw 线不在其扫描面，故自建附着编排：
 *      spawn → switch_session → 附着断言 → registerSession）
 *   ✅ `surface: 'btw'` 注册（经既有 registerSession 汇聚点；不写 parentSession 血缘）
 *   ✅ 行为契约注入挂点（D9⑤：线会话建立时注入一次，载体 = spawn
 *      `--append-system-prompt` 组合；**子通道归属随 V6 核实钉固**，oracle =
 *      traceContractInjection 挂点 + spawn options 断言）
 *   ❌ 消息通路（message.send / message.* 复用）归 M2-b；❌ 删除级联 / 派生抑制归
 *      M4-a；❌ 重载回放归 M2-c。
 *
 * [session-store-layout-inversion] 布局反转（域 7）：线目录换根 `<root>/<mainSid>/btw/`
 * （<root> = `<dataDir>/ext-sessions/`，encodeCwd 层消除，pi 写入机制不变——taiji
 * 侧注入的目录值随 getBtwThreadDir 新公式变化）；线作为会话有自己的树，closeLine
 * 对称软删 `<root>/<线sid>/` 整树（trashDirectory）；旧启动孤儿补账随反转退役
 *（线 jsonl 随主树消亡；启动孤儿补账模块退役归删除编排收敛单元，本文件
 * 对其引用已全部解耦）。
 *
 * 设计前提核实结论（V2，2026-09-22，node_modules 实装 pi 0.84.4 dist 读源 + /tmp
 * fixture 实测探针，命令见实施计划偏差登记）：
 *   ① `--fork` + `--session-dir` 双旗标组合成立：forkFrom 落点吃 sessionDir 参数，
 *      实测 fork 文件落 --session-dir 目录、全树（含分支）逐字节等价、
 *      header.parentSession = 源绝对路径（P-fork-equivalence 实证，206ms）。
 *      forkFrom 写序/守卫断言已机器登记 docs/pi-semantics.json PS-51（锚点
 *      dist/core/session-manager.js forkFrom，逐 claim 行号与 verifiedWith 见该条目）。
 *   ② 单旗标与 RPC new 组合成立：`PI_CODING_AGENT_SESSION_DIR` env（main.js 与
 *      --session-dir 同优先级的等价通道）启动 → get_state/new_session 落点均在该目录
 *      （agent-session-runtime newSession 继承 getSessionDir）。
 *   ③ 回落/重附着 spawn 的 --session-dir 继承成立：env 启动 + switch_session 后
 *      目录语义保持（switch 后 new_session 仍落线目录）；源缺失/空文件 → pi
 *      exit 1「Cannot fork: source session file is empty or invalid」，不产空文件
 *      （P-fork-source 分支② 依据，回落由此在宿主侧显式编排）。
 *
 * V5（附着语义）同步核实：restore 腿 resolveRestoreTarget → findScannedSession 只扫
 * `sessions/`，btw 线目录不在其扫描面 ⇒ restoreSession/getHistory 离线腿对 btw 线不通用，
 * 必须走本文件 ensureProcess（附着编排实装）自建编排（spawn → switch_session → assertPiSessionFile）。
 * 悬空 tool-call 判「中断 turn」的失效支接线归 M3-c/M4-a（V5 残留项）。
 *
 * 关键红线呼应（AGENTS.md 关键规则）：
 *   #6 pi session 延迟写入：宿主从不创建/触碰线会话文件（fork 文件由 pi fork 链路写、
 *      回落线由 pi 首 flush 自建；本服务只读 header / 轮询目录 / 删除走显式关线）。
 *   #19 超时默认原则：fork bootstrap 属「控制面单请求」量级 → 秒级有界（10s）；
 *      线任务执行（prompt）不经本服务，无墙钟超时。
 *   #12 打包约束：fork bootstrap spawn 段已随拆分迁 btw-fork-exec.ts（约束同迁保持：
 *      只 spawn（经注入 piCommand）、不拼 ESM 模块元数据 URL 类路径——该属性在 CJS bundle
 *      下恒为 undefined，原文指回 AGENTS.md 关键规则 #12；出站 env 经 buildOutboundChildEnv）。
 *
 * sibling 模块拆分（max-lines 同目录内聚拆分，2026-09-22；导出面 / 行为 / 既有测试零变更）：
 *   · btw-error.ts —— BtwError / BtwErrorCode 词汇表（fork 腿与本体共抛，防反向依赖成环）
 *   · btw-contract-inject.ts —— D9⑤ 契约文本 + trace 类型 + append 段组合器
 *   · btw-fork-exec.ts —— session 文件 header 只读解析 + 源状态三分支判定 + fork bootstrap
 *   · 启动孤儿补账模块 —— [已退役] 随布局反转退役，文件本体由删除
 *     编排收敛单元统一删除；本文件对其引用（reconcileOrphanThreadDirs / isInsideBtwRoot）
 *     已解耦（换根后补账判据对线树必误判，设计 D3 附注显式裁决不做一层化扫描）
 *   迁出符号在下方「导出面保持」块原样 re-export，外部 import 路径零改动。
 */
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { isStrictlyUnder } from '../../utils/path-utils.js'
import { tryStatOrNull } from '../../utils/stat-or-null.js'
import type { SessionSurface } from '@taiji/shared'
import { getSessionBtwDir, getSessionStoreDir } from '@taiji/shared/paths'
// 临时 key 生成走 core 唯一入口（禁直调 crypto.randomUUID，secure context/Node 版本防御）
import { randomUuid } from '@taiji/core/utils/random-uuid'
import { assertPiSessionFile } from '../../infra/pi/session-attach-assert.js'
import { persistCreatedOrigin } from '../../infra/pi/session-file-utils.js'
import { getBtwThreadDir, isPiSessionId } from '../../infra/pi/pi-paths.js'
import type { IPiEngine, IProcessManager } from '../ports/pi-engine.js'
import { toErrorMessage } from '../../utils/errors.js'
import { BtwError } from './btw-error.js'
import { BTW_BEHAVIOR_CONTRACT, composeContractAppendPrompt } from './btw-contract-inject.js'
import type { BtwContractInjectionTrace } from './btw-contract-inject.js'
import { forkViaCliPi, inspectSourceState, readSessionHeader } from './btw-fork-exec.js'
import type { BtwSessionHeader, BtwSourceState } from './btw-fork-exec.js'

// ─ 导出面保持（sibling 拆分前由本模块导出的符号原样 re-export；消费方 import 路径零改动）──
export { BTW_BEHAVIOR_CONTRACT, BtwError, composeContractAppendPrompt, forkViaCliPi, inspectSourceState, readSessionHeader }
export type { BtwContractInjectionTrace, BtwSessionHeader }
export { hasDanglingToolCall } from './btw-fork-exec.js'
export type { BtwSourceState, ForkViaCliRequest } from './btw-fork-exec.js'
export type { BtwErrorCode } from './btw-error.js'

// ─────────────────────────────────────────────────────────────────────────────
// 常量（闲置回收节拍；D9⑤ 行为契约文本已迁 btw-contract-inject.ts、fork 常量迁 btw-fork-exec.ts）
// ─────────────────────────────────────────────────────────────────────────────

// ADR-0122 退役登记（2026-10-05 整体删除，2026-10-24 W5 残留收尾）：btw 线闲置回收
// （BTW_IDLE_RECLAIM_MS 30min 阈值 + BTW_IDLE_TICK_MS 1min 扫描节拍 + 回收前提醒
// 挂点）已整体删除——线进程存续至显式关线（closeLine）或 runtime shutdown destroyAll。
// W5 同批删除其余残留：BtwLineRecord.reclaimImminent 字段、BtwServiceDeps.onWillReclaim
// 挂点、btw.list 载荷的 reclaimImminent 映射；协议字段 BtwThreadInfo.reclaimImminent
// 与 renderer reclaimReminderVids 表已由 u-w5b 协议收缩单元删除（shared/protocol.ts
// BtwThreadInfo 整体随 W4b 线枚举帧退役，见 btw-message-handler.ts）。

// ─────────────────────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 线快照态（D3 源状态三分支 + 重建态）：
 * - `forked`    分支①：源已落盘 → 正常 fork，全树快照。
 * - `no-source` 分支②：源不存在/为空/不可解析（首 flush 前）或 fork bootstrap 失败
 *                 → 回落「无 fork 新建 spawn」（落点 = 线目录，pi 首 flush 自建文件，
 *                 宿主不写空文件），pill「无快照」不静默。
 * - `truncated` 分支③：源含进行中 turn 的已落盘部分（悬空 tool-call / 调用方标注
 *                 mainTurnActive）→ 快照为 entry 级截断，pill 注明，该 turn 不续跑。
 * - `unknown`   启动扫描重建态：快照元信息不持久化（pill 仅创建时显示一次，跨重启不回填）。
 */
export type BtwSnapshotKind = 'forked' | 'no-source' | 'truncated' | 'unknown'

/** 线注册表条目（内存缓存；持久载体 = 目录布局，D2/D5）。 */
export interface BtwLineRecord {
  /** 线的真实 pi 会话 id（W4a 键统一后 = runtime/前端唯一键：注册表键、registerSession
   *  入参、bus 发布键、chatStore 分区键、磁盘文件主干全部同一 id；旧 `btw:<piSessionId>`
   *  两段式虚拟 id 已退役，不保留 alias）。 */
  piSessionId: string
  /** 归属主会话 id（关联 = 目录布局，本注册表是其内存投影）。 */
  mainSid: string
  /** 线进程 cwd（= 主会话 cwd；spawn 与 registerSession 用）。 */
  cwd: string
  /** 线注册 label（registerSession 透传；reattach 轮复用）。 */
  label: string
  /** `<root>/<mainSid>/btw/` 线目录（--session-dir / env 落点值；<root> = ext-sessions 存储树）。 */
  threadDir: string
  /** 线会话文件绝对路径（分支② 首 flush 前为 pi 推导路径，文件可能尚不存在——规则 #6）。 */
  sessionFilePath: string
  snapshotKind: BtwSnapshotKind
  /**
   * surface:'btw'（W3 双写）：线的展示归属恒为抽屉。三条写路径必须齐——
   * createLine / ensureProcess（reattach）/ rebuildFromDisk（重启重建），漏一条会
   * 让重启后的线 surface 缺失（W5 切判据后 undefined !== 'sidebar' 落向安全一侧，
   * 但属偶然，不能依赖）。
   */
  surface: 'btw'
  createdAt: number
  /** 有待处理交互（豁免计闲置；豁免随任一终态解除——派生通道见 deps.hasPendingUiRequests / setPendingInteraction）。 */
  pendingInteraction: boolean
  /** 行为契约注入轮数（= 会话建立次数：create 1 轮 + 每次 reattach +1）。 */
  contractRounds: number
  /** 活跃线进程（undefined = 已被闲置回收/进程亡——文件在，续问走 reattach）。 */
  client?: IPiEngine
}

/** createLine 入参。 */
export interface BtwCreateRequest {
  mainSid: string
  cwd: string
  /** registerSession label；缺省 basename(cwd)（与主 create 同构）。 */
  label?: string
  /**
   * 调用方已知「主 turn 进行中」信号（分支③ pill 判定的可选增强——纯文本流式中
   * 文件级不可判，M2-b btw.create handler 可传入；缺省按文件级悬空 tool-call 判定）。
   */
  mainTurnActive?: boolean
}

/** createLine 结果（pill 口径：仅创建时返回一次，快照元信息不持久化）。 */
export interface BtwCreateResult {
  /** 新线 session id（= 线 pi 真实会话 id；W4a 键统一后协议 reply 字段名 sessionId）。 */
  sessionId: string
  mainSid: string
  snapshotKind: Exclude<BtwSnapshotKind, 'unknown'>
  sessionFilePath: string
}

/**
 * 线进程 spawn options 的最小结构面（runtime-layering C-comm-02 / check_pi_type_leak：
 * PiXxx 类型只许 infra/pi 内部——本服务只消费以下三键，故本地定义、不 import
 * ports 面 PiXxx 类型）。组合根 buildLineSpawnOptions 返回的 ports 面完整类型
 * 结构性满足本接口（多余字段协变放行），消费出口 = deps.processes.createSession
 *（Pick<IProcessManager> 类型契约），pi 侧类型翻译归 ports/infra，不泄漏进本文件。
 */
export interface BtwLineSpawnOptions {
  /** 进程工作目录（= 线 cwd）。 */
  cwd?: string
  /** 组合根基础 env（launch-params 面）；本服务强制覆写 PI_CODING_AGENT_SESSION_DIR。 */
  env?: Record<string, string>
  /** 模式 append 段（系统提示词追加）；本服务在其上 ⊕ 行为契约（D9⑤）。 */
  appendSystemPrompt?: string
}

/** 组合根注入的依赖（全部窄接口；测试注入 fake）。 */
export interface BtwServiceDeps {
  /**
   * 线进程 spawn（组合根接 IProcessManager.createSession；key 见 ensureProcess
   * 的 tempKey 编排——日志文件名避冒号，rekey 后 pm 键 ≡ 注册 id = 线 piSessionId）。
   */
  processes: Pick<IProcessManager, 'createSession' | 'destroySession' | 'rekey' | 'getClient'>
  /**
   * 基础 launch options（skills/extensions/preset/model 解析——组合根接 launch-params
   * 面）。本服务在其上**强制覆写**两键（不可协商不变量）：env.PI_CODING_AGENT_SESSION_DIR
   * = 线目录（V2②③ 落点保证）、appendSystemPrompt ⊕ 行为契约（D9⑤）。
   */
  buildLineSpawnOptions(ctx: BtwLineSpawnContext): Promise<BtwLineSpawnOptions>
  /** 既有 registerSession 汇聚点（surface:'btw' 经此透传；本服务不传 parentSession 血缘）。 */
  registerSession(id: string, client: IPiEngine, cwd: string, label: string, sessionFilePath?: string, surface?: SessionSurface): Promise<unknown>
  /** 主会话文件解析（组合根接 scanner/findScannedSession；undefined = 源不可用）。 */
  resolveMainSessionFile(mainSid: string): string | undefined
  /**
   * 目录级软删（D5 对称挂树：closeLine 软删 `<root>/<线sid>/` 整树）。C-comm-03：
   * services 层不得 value import infra/system/trash——经本依赖注入（组合根接
   * infra trashDirectory；测试注入 spy 包装真实函数保持非 mac 降级真跑语义）。
   * 失败 = 结构化错误上抛不吞（树保留原地，可重试）。
   */
  trashDirectory(dirPath: string): Promise<void>
  /** pi 可执行文件（fork bootstrap spawn 用；组合根接 findPiExecutable）。 */
  resolvePiCommand(): string
  /** fork bootstrap 覆写口（缺省 = forkViaCliPi；测试注入 fake）。 */
  forkSession?(req: { sourceFile: string; threadDir: string; cwd: string }): Promise<string>
  /** 行为契约注入 trace（D9⑤；缺省 no-op）。 */
  traceContractInjection?(trace: BtwContractInjectionTrace): void
  /**
   * 交互中转 pending 快照：respond / expired / 失效三终态的共同落点 =
   * ExtensionTimeoutManager 的 per-session pending 表（respond → removeRequest、失效 →
   * invalidatePendingForSession），组合根经 server.getPendingUiRequests 薄委托注入。
   * 缺省缺席 = 纯推送形态（解除走结构腿/显式调用）。入参 = 线 session id。
   */
  hasPendingUiRequests?(sessionId: string): boolean
  /**
   * [M4-a / D9④ 单入口终结扇出] 线终结（三路：deleteSession 级联 / deleteByCwd 批内直删 /
   * btw.remove）后的 lifecycle 收尾：摘 sessions Map 条目 + detach adapter + 插件 sessionData
   * 真删清理（组合根注入，镜像主会话 delete 的收尾序）。必要性：planned kill（destroySession
   * 先删进程表）抑制 exit 回调——条目/总线分区/插件数据不自清。回调自身幂等（无条目零动作）；
   * closeLine 对已出册线也补发一次（防注册表先摘、条目后存在的残留形态）。
   * 入参 = 线 session id（W4a 键统一后 = piSessionId）。
   */
  onLineTerminated?(sessionId: string): void
  /**
   * [turn-boundary-index D5] 真删除专属挂点（线树软删前）：closeLine 是三路删除收敛
   * 单入口（btw.remove 直调 / delete 对 btw 线直删 / 主删级联 closeAllForMain 逐线转调），
   * 本挂点在 resolveLineTreeDir 的整树 trashDirectory 之前取消在途索引构建 + 清内存
   * 索引 LRU（线用线 sessionId 的独立索引）。可选成员：既有测试 deps 不注入 = no-op；
   * 组合根注入 = 经 SessionService 的 historyReader 转发到 reader 自持的 TurnIndexStore。
   */
  onSessionDeleted?(sessionId: string): void
  /** 时钟注入（测试）。 */
  now?(): number
}

/** spawn 落点上下文（buildLineSpawnOptions 入参）。 */
export interface BtwLineSpawnContext {
  mainSid: string
  cwd: string
  threadDir: string
  snapshotKind: Exclude<BtwSnapshotKind, 'unknown'>
}

// ─────────────────────────────────────────────────────────────────────────────
// 纯函数 helper（createLine 分解件，fixture 可驱动）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 快照 kind 判定（D3 三分支投影，metrics-gate 复杂度偿还分解件）：无 fork 文件 =
 * no-source（分支②）；有 fork 文件时源含进行中 turn（悬空 tool-call 或调用方标注
 * mainTurnActive）= truncated（分支③），否则 forked（分支①）。纯映射零副作用。
 */
function resolveSnapshotKind(
  forkFile: string | undefined,
  source: BtwSourceState,
  mainTurnActive: boolean | undefined,
): Exclude<BtwSnapshotKind, 'unknown'> {
  if (!forkFile) return 'no-source'
  if (source.state !== 'ok') return 'forked'
  return source.hasDanglingToolCall || mainTurnActive === true ? 'truncated' : 'forked'
}

/**
 * spawn 后 get_state 提取 + 完备性守卫（fail-fast）：缺 sessionId/sessionFile 即
 * spawn_state_invalid（不注册半截条目）。
 */
async function requireSpawnState(
  client: IPiEngine,
  forkFile: string | undefined,
): Promise<{ piSessionId: string; sessionFilePath: string }> {
  const state = await client.getState()
  const piSessionId = typeof state?.sessionId === 'string' ? state.sessionId : undefined
  const sessionFilePath = typeof state?.sessionFile === 'string' ? state.sessionFile : undefined
  if (!piSessionId || !sessionFilePath) {
    // 文案避开 `spawn (` 形态：守卫 check_spawn_env_boundary 的 spawn\s*\( 模式按行
    // 文本匹配（不剥模板字符串），原「after spawn (fork=" 会被误判为进程创建调用点
    //（本行是错误消息 prose，非 spawn；本文件真实 spawn = forkViaCliPi 已武装构建器）。
    throw new BtwError('spawn_state_invalid', `[btw] get_state missing sessionId/sessionFile after spawn; fork=${forkFile ?? 'none'}`)
  }
  return { piSessionId, sessionFilePath }
}

/**
 * 线树根目录（[session-store-layout-inversion] D5 对称挂树软删的删除单元）：
 * `<root>/<线sid>/`——线作为会话有自己的树（线派生的 subagent 记录、workflow 运行
 * 状态等以线的 id 为 mainSessionId 挂树）。分区键过 isPiSessionId fail-fast（与
 * createLine 创建面同款防线；注册表条目理论已校验，删除面复读一道防注入）。
 */
function resolveLineTreeDir(piSessionId: string): string {
  if (!isPiSessionId(piSessionId)) {
    throw new Error(`[btw] resolveLineTreeDir: piSessionId 非法（路径注入防线），收到 "${piSessionId}"`)
  }
  return join(getSessionStoreDir(), piSessionId)
}

/**
 * 线会话文件守卫：删除面必须位于该线自己的线目录（`<root>/<mainSid>/btw/`）内
 * （防误删面——pi get_state 报告的 sessionFilePath 异常时拦截 rm）。
 * 原为启动孤儿补账模块的 isInsideBtwRoot（旧 btw 根谓词），换根后随布局
 * 本地化为本形态（补账文件退役归删除编排收敛单元，本文件不再 import 它）。
 */
function isInsideSessionBtwDir(target: string, mainSid: string): boolean {
  return isStrictlyUnder(getSessionBtwDir(mainSid), target)
}

// ─────────────────────────────────────────────────────────────────────────────
// BtwService
// ─────────────────────────────────────────────────────────────────────────────

export class BtwService {
  /**
   * 线注册表（键 = 线 pi 真实会话 id，W4a 键统一；消费方 listLines(mainSid) 过滤，
   * 注册表即 D4 关联投影）。与 SessionLifecycle.sessions 同一键空间（未物理合并）：线既在本表
   * 持线自身运行态（threadDir/snapshotKind/client/contractRounds 等），又以同一 piId
   * 经 registerSession 进 lifecycle 活跃注册表（通用会话记录）。
   */
  private readonly registry = new Map<string, BtwLineRecord>()

  /**
   * 同主会话 createLine 的串行闸门链尾（键 = mainSid）。线目录按主会话共享
   * （getBtwThreadDir(mainSid) 单目录），fork 引导的失败清理以「调用前快照之外」为
   * 删除集——并发两次创建时，晚失败方的清理集会包含先完成方已登记的 sessionFile
   * （rmSync 删活跃线文件 = 线进程续写已 unlink 的 inode，重启扫描消失、线不 restore，
   * 静默数据丢失）。串行化使「快照之外」与已登记集构造性不相交（btw-fork-exec
   * removeForkResidue 边界③的代码保证，非时序声称）。跨 mainSid 无共享目录，不排队。
   */
  private readonly createChainTails = new Map<string, Promise<void>>()

  constructor(private readonly deps: BtwServiceDeps) {
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  // ── 注册表读 ──

  /** 成员查询（键 = 线 session id = piSessionId；W4a 后判别器来源，见 §3.3.6 迁移表）。 */
  getLine(sessionId: string): BtwLineRecord | undefined {
    return this.registry.get(sessionId)
  }

  /** 线列表枚举（按主会话过滤；session.list {surface:'btw', mainSessionId} 通用查询的
   *  注册表数据源，W4b 起 drawer BtwPanel 与 badge 通道均经该查询消费——原 btw.list
   *  {mainSid} 聚合消息已退役；关联展示面枚举读，D4）。 */
  listLines(mainSid: string): BtwLineRecord[] {
    const out: BtwLineRecord[] = []
    for (const rec of this.registry.values()) {
      if (rec.mainSid === mainSid) out.push(rec)
    }
    out.sort((a, b) => a.createdAt - b.createdAt)
    return out
  }

  /** 全量快照（级联/对账用；返回副本不暴露可变引用——registry 写者唯一）。 */
  listAllLines(): BtwLineRecord[] {
    return [...this.registry.values()]
  }

  // ── 注册表重建（D5：启动目录扫描重建 + surface 复原）──

  /**
   * 启动扫描 `<root>/<mainSid>/btw/*.jsonl` 重建注册表（裁决⑧：持久化 + 重启可复原；
   * [session-store-layout-inversion] 换根后遍历 = ext-sessions 存储树一级 sessionId
   * 分区 → 各分区 btw/ 域目录）。
   *
   * - surface 复原：每条重建条目 `surface: 'btw'`（三条写路径 createLine /
   *   ensureProcess / 本方法必须齐，漏此条 = 重启后的线 surface 缺失）。
   * - 不 spawn（惰性）：进程在 ensureProcess（续问/重开）时自建附着编排拉起。
   * - 幂等：已有活跃条目（by session id）不覆盖；无法解析的文件 warn 跳过（登记不静默）。
   * - 树内遍历规约（设计 D7）：一级目录名非合法 sessionId 形态一律跳过（isPiSessionId
   *   结构性拦截，防外部 junk 目录混入；junk 目录不代删不代清）。
   * - 无孤儿补账前置（补账已随布局反转退役——线 jsonl 挂主树内域，主会话删除整树回收
   *   自动覆盖，外部删除残留与删除失败残留按域 9 同口径接受且 warn 出声）。
   */
  rebuildFromDisk(): BtwLineRecord[] {
    const root = getSessionStoreDir()
    const rebuilt: BtwLineRecord[] = []
    if (!existsSync(root)) return rebuilt
    let sidDirs: string[]
    try {
      sidDirs = readdirSync(root).filter(name => tryStatOrNull(join(root, name))?.isDirectory() ?? false)
    } catch (e) {
      // best-effort 降级：存储树根不可读 = 无历史线可建（首启形态），警告后返回空表；
      // 不抛——启动链不应因 btw 重建失败挂掉（P2 降级隔离不拖垮核心）。
      console.warn(`[btw] rebuild: cannot read session store root (${root}): ${toErrorMessage(e)}`)
      return rebuilt
    }
    for (const mainSid of sidDirs) {
      // 一级目录名非合法 sessionId 形态一律跳过（树内遍历规约；junk 归外部，不代删）。
      if (!isPiSessionId(mainSid)) {
        console.warn(`[btw] rebuild: skip non-session dir name "${mainSid}" under ${root}`)
        continue
      }
      const threadDir = getSessionBtwDir(mainSid)
      let files: string[]
      try {
        files = readdirSync(threadDir).filter(f => f.endsWith('.jsonl'))
      } catch { continue } // 无 btw 域目录的会话分区（常态）→ 跳过
      for (const f of files) {
        const file = join(threadDir, f)
        let header: BtwSessionHeader
        try {
          header = readSessionHeader(file)
        } catch (e) {
          console.warn(`[btw] rebuild: skip unparsable session file: ${toErrorMessage(e)}`)
          continue
        }
        if (!header.cwd) {
          console.warn(`[btw] rebuild: skip session file without cwd header: ${file}`)
          continue
        }
        // W4a 键统一：注册键 = 线 header.id（pi 真实会话 id）——旧 `btw:<id>` 两段式已退役。
        // 值域守卫（对齐旧 btwVirtualId 断言）：header.id 须过 isPiSessionId（防冒号等
        // 非法形态入册——注册键同时是 pm 键 / bus 键 / 目录层键，非法值会穿透到路径）。
        const sessionId = header.id
        if (!isPiSessionId(sessionId)) {
          console.warn(`[btw] rebuild: skip file with invalid session id "${sessionId}": ${file}`)
          continue
        }
        if (this.registry.has(sessionId)) continue // 活跃条目优先（live ≡ reload 不覆盖运行态）
        const createdAt = tryStatOrNull(file)?.mtimeMs ?? this.now()
        const rec: BtwLineRecord = {
          piSessionId: sessionId,
          mainSid,
          cwd: header.cwd,
          label: basename(header.cwd),
          threadDir,
          sessionFilePath: file,
          snapshotKind: 'unknown',
          surface: 'btw',
          createdAt,
          pendingInteraction: false,
          contractRounds: 0,
        }
        this.registry.set(sessionId, rec)
        rebuilt.push(rec)
      }
    }
    return rebuilt
  }

  // ── 创建（D3 三分支）──

  /**
   * 创建 btw 线（同主会话串行闸门）：源检查 →（分支①）pi 原生 fork 或（分支②）回落
   * 无 fork 新建 → 惰性 spawn 线进程 → 附着/读回 → registerSession(surface:'btw') →
   * 注册表登记。
   *
   * 串行化（createChainTails）：同 mainSid 的调用按到达序排队——前驱完成（成功或失败）
   * 后才进入创建编排。排队只排序不传播失败（前驱异常不阻断后续创建）；调用方各拿
   * 各的结果/异常。线目录按主会话共享，fork 失败清理的删除集（基线快照之外）依赖
   * 「调用期间无并发写者」才与已登记集不相交（removeForkResidue 边界③的代码保证）。
   *
   * 全程零触碰主会话进程与主会话文件（P-no-abort 结构面：主 turn 不可能被本路径
   * 打断——真机断言归 S7 真实进程层）；零直写线会话文件（fork 文件由 pi 写、
   * 回落文件由 pi 首 flush 自建）。
   *
   * 分解件（metrics-gate 复杂度偿还，编排序不变）：fork 编排归 forkSnapshotForLine、
   * 快照 kind 纯判定归 resolveSnapshotKind、spawn/附着/登记归 spawnAndRegisterLine。
   */
  async createLine(req: BtwCreateRequest): Promise<BtwCreateResult> {
    const { mainSid } = req
    const prevTail = this.createChainTails.get(mainSid) ?? Promise.resolve()
    let releaseNext!: () => void
    const myTail = new Promise<void>(resolve => { releaseNext = resolve })
    this.createChainTails.set(mainSid, myTail)
    try {
      await prevTail
      return await this.createLineEnqueued(req)
    } finally {
      // 本调用（成功或失败）完成才放行下一个；链尾仍指向自己才回收（被后续调用
      // 接链后不清除他人登记，防 Map 条目泄漏的幂等收尾）。
      releaseNext()
      if (this.createChainTails.get(mainSid) === myTail) this.createChainTails.delete(mainSid)
    }
  }

  /** createLine 排队后的创建编排（原实现体；串行闸门见 createLine）。 */
  private async createLineEnqueued(req: BtwCreateRequest): Promise<BtwCreateResult> {
    const { mainSid, cwd } = req
    const threadDir = getBtwThreadDir(mainSid)
    const label = req.label ?? basename(cwd)
    const sourceFile = this.deps.resolveMainSessionFile(mainSid)
    const source = inspectSourceState(sourceFile)
    const forkFile = await this.forkSnapshotForLine(source, sourceFile, threadDir, cwd)
    const snapshotKind = resolveSnapshotKind(forkFile, source, req.mainTurnActive)
    const ctx: BtwLineSpawnContext = { mainSid, cwd, threadDir, snapshotKind }
    const options = await this.buildEstablishOptions(ctx)
    return await this.spawnAndRegisterLine(ctx, label, forkFile, options)
  }

  /**
   * createLine 的 fork 编排（D3 分支①/②）：源可用 → 执行 fork（deps.forkSession
   * 覆写口优先，缺省 forkViaCliPi）+ fail-fast 验收 fork 文件；源不可用或 bootstrap
   * 失败 → warn 后回落（返回 undefined = 分支② 无快照新建，pill 不静默）。
   */
  private async forkSnapshotForLine(
    source: BtwSourceState,
    sourceFile: string | undefined,
    threadDir: string,
    cwd: string,
  ): Promise<string | undefined> {
    if (source.state !== 'ok' || !sourceFile) {
      // 分支② 预期路径（首 flush 前源不存在）：警告含不可用原因，不构成 IO 故障伪装（规则 #11.2）。
      console.warn(`[btw] fork source unavailable (${source.state === 'unavailable' ? source.reason : 'n/a'}), creating no-snapshot line (source=${sourceFile ?? '<unresolved>'})`)
      return undefined
    }
    // 分支①：源可用 → pi 原生 fork（--fork + --session-dir，V2①）。
    try {
      const fork = this.deps.forkSession
        ? await this.deps.forkSession({ sourceFile, threadDir, cwd })
        : await forkViaCliPi({ piCommand: this.deps.resolvePiCommand(), sourceFile, threadDir, cwd })
      readSessionHeader(fork) // fail-fast：fork 文件不可解析 → 回落（不产半截态登记）
      return fork
    } catch (e) {
      // best-effort 降级：fork bootstrap 失败（源消失/超时/异因）→ 回落无 fork 分支，
      // 不静默——pill 标 no-source + 警告日志（D3 分支② 编排，原始错误已进日志）。
      console.warn(`[btw] fork bootstrap failed, falling back to no-snapshot line: ${toErrorMessage(e)}`)
      return undefined
    }
  }

  /**
   * createLine 的 spawn/附着/登记编排：临时 key spawn →（fork 时）switch_session +
   * 附着断言（I1：登记路径 ≡ pi 写路径）→ get_state 守卫 → rekey →
   * registerSession(piSessionId, surface:'btw') → 注册表登记 + 契约注入留痕。
   * 任一步失败 → 双键收尸（不留半截条目）。
   *
   * W4a 键统一：rekey 目标 = piSessionId（合法 pi id，过 isPiSessionId——旧 vid 含冒号
   * 使 migratePiSessionLogTree early-return 留 `btw-create-*` 孤儿目录，E-21 族①②随
   * 本切换自然消失）；注册键与 pm 键 ≡ lifecycle.sessions 键 ≡ 派生分区键，全部同一 id。
   */
  private async spawnAndRegisterLine(
    ctx: BtwLineSpawnContext,
    label: string,
    forkFile: string | undefined,
    options: BtwLineSpawnOptions,
  ): Promise<BtwCreateResult> {
    const { mainSid, cwd, snapshotKind } = ctx
    const tempKey = `btw-create-${randomUuid()}`
    let registeredKey = tempKey
    try {
      const client = await this.deps.processes.createSession(tempKey, cwd, options)
      if (forkFile) {
        await client.switchSession(forkFile)
        await assertPiSessionFile(client, forkFile, `btw.createLine(${mainSid})`)
      }
      const { piSessionId, sessionFilePath } = await requireSpawnState(client, forkFile)
      if (forkFile && piSessionId !== readSessionHeader(forkFile).id) {
        // 附着一致性守卫：switch 后活跃会话必须是 fork 目标（进程绑错 = 实现 bug，fail-fast）。
        throw new BtwError('state_mismatch', `[btw] attached session id ${piSessionId} !== fork header id — refusing to register`)
      }
      if (piSessionId !== tempKey) {
        this.deps.processes.rekey(tempKey, piSessionId)
        registeredKey = piSessionId
      }
      // R2：btw 线创建期 origin 一次写死（{kind:'btw'}；同原语、零新增文件）。
      persistCreatedOrigin(sessionFilePath, { kind: 'btw' })
      // W3 双写：registerSession 尾部 surface 显式传 'btw'（只改 registerSession 尾部
      // 传不到 btw 线——线不经 create 链路，走本直注册链；三处签名同批扩参）。
      // W4a：注册 id = piSessionId（线的唯一键；lifecycle.sessions 与本 registry 同一键空间）。
      await this.deps.registerSession(piSessionId, client, cwd, label, sessionFilePath, 'btw')
      const rec: BtwLineRecord = {
        piSessionId,
        mainSid,
        cwd,
        label,
        threadDir: ctx.threadDir,
        sessionFilePath,
        snapshotKind,
        surface: 'btw',
        createdAt: this.now(),
        pendingInteraction: false,
        contractRounds: 1,
        client,
      }
      this.registry.set(piSessionId, rec)
      this.deps.traceContractInjection?.({ sessionId: piSessionId, round: 1, carrier: 'append-system-prompt', contract: BTW_BEHAVIOR_CONTRACT })
      return { sessionId: piSessionId, mainSid, snapshotKind, sessionFilePath }
    } catch (e) {
      // 与 create/restore 的 init catch 同构：注册半途失败 → 收尸进程，不留半截条目。
      // 两处 destroy 均 best-effort：收尸失败不掩盖原始错误（进程表退出回调兜底）。
      await this.deps.processes.destroySession(registeredKey).catch(() => {})
      if (registeredKey !== tempKey) await this.deps.processes.destroySession(tempKey).catch(() => {})
      throw e
    }
  }

  // ── reattach（自建附着编排，V5：restore/getHistory 离线腿不通用）──

  /**
   * 确保线进程存活（惰性 spawn / 闲置回收后续问、drawer 重开走此口）。
   *
   * 编排 = spawn（env session-dir 线目录）→ switch_session（线文件）→ 附着断言 →
   * get_state 一致性守卫 → rekey → registerSession(surface:'btw')。不走 restoreSession
   * （其 resolveRestoreTarget/findScannedSession 只扫 sessions/，btw 线目录不在其
   * 扫描面——V5 核实结论）。
   *
   * 行为契约每轮重注入（D9⑤「含重附着轮」）。
   * 线会话文件缺失（分支② 首 flush 前即被回收/删除）→ BtwError('thread_file_missing')：
   * 该线无任何持久化内容，策略（报错可见 / 引导新建）由调用方 M2-b 决定，宿主不代造文件。
   *
   * 入参 = 线 session id（W4a 键统一后 = piSessionId，registry 键）。
   */
  async ensureProcess(sessionId: string): Promise<IPiEngine> {
    const rec = this.registry.get(sessionId)
    if (!rec) throw new BtwError('line_not_found', `[btw] no such line: ${sessionId}`)
    const alive = rec.client
    if (alive && !alive.exited) return alive
    if (!rec.sessionFilePath || !existsSync(rec.sessionFilePath)) {
      throw new BtwError('thread_file_missing', `[btw] thread session file missing (line had never flushed) — rebuild from scratch: ${rec.sessionFilePath ?? sessionId}`)
    }
    const ctx: BtwLineSpawnContext = { mainSid: rec.mainSid, cwd: rec.cwd, threadDir: rec.threadDir, snapshotKind: rec.snapshotKind === 'unknown' ? 'forked' : rec.snapshotKind }
    const options = await this.buildEstablishOptions(ctx)
    const tempKey = `btw-attach-${randomUuid()}`
    try {
      const client = await this.deps.processes.createSession(tempKey, rec.cwd, options)
      await client.switchSession(rec.sessionFilePath)
      await assertPiSessionFile(client, rec.sessionFilePath, `btw.ensureProcess(${sessionId})`)
      const state = await client.getState()
      const stateSid = typeof state?.sessionId === 'string' ? state.sessionId : undefined
      if (stateSid !== rec.piSessionId) {
        throw new BtwError('state_mismatch', `[btw] reattach landed on session ${stateSid ?? '<none>'}, expected ${rec.piSessionId}`)
      }
      this.deps.processes.rekey(tempKey, sessionId)
      // W3 双写：reattach 注册同样显式传 surface 'btw'（与 createLine 对称），
      // 记录对象侧 rec.surface 幂等重写（条目由 createLine/rebuildFromDisk 建立，
      // 此处补齐三条写路径的最后一条）。
      await this.deps.registerSession(sessionId, client, rec.cwd, rec.label, rec.sessionFilePath, 'btw')
      rec.surface = 'btw'
      rec.client = client
      rec.contractRounds += 1
      this.deps.traceContractInjection?.({ sessionId, round: rec.contractRounds, carrier: 'append-system-prompt', contract: BTW_BEHAVIOR_CONTRACT })
      // [D1 豁免随请求失效] 重附着 = 旧轮挂起请求的失效终态（中断 turn / 进程亡同一切面）
      // → 结构解除。
      rec.pendingInteraction = false
      return client
    } catch (e) {
      // best-effort 收尸：两键都试（rekey 前后），失败不掩盖原始附着错误（退出回调兜底）。
      await this.deps.processes.destroySession(tempKey).catch(() => {})
      await this.deps.processes.destroySession(sessionId).catch(() => {})
      throw e
    }
  }

  // ── 生命周期信号（交互豁免）──

  /**
   * 有待处理交互登记（豁免随任一终态解除——终态机触发点归 M3-c，本方法是其解除口）。
   * 登记本身即提醒态的一部分（badge 待处理 = M3-c 消费）。
   * 入参 = 线 session id（W4a 后 = piSessionId）。
   */
  setPendingInteraction(sessionId: string, pending: boolean): void {
    const rec = this.registry.get(sessionId)
    if (!rec) return
    rec.pendingInteraction = pending
  }

  /**
   * 关线（btw.remove 原语，单线销毁；**三路并发收敛的单入口**——btw.remove 直调、
   * delete 对 btw 线直删、主删级联 closeAllForMain 逐线转调，均落本方法）：
   * 杀进程（派生 subagent/workflow 任务随 pi 进程亡——abort 幂等由 pm.destroySession
   * 「Map 无条目静默跳过」保证）+ 注册表移除 +（可选）删线会话文件 + 软删线树
   * `<root>/<线sid>/` 整树（D5 对称挂树软删：线作为会话有自己的树——线派生的
   * subagent 记录等；trashDirectory 整树入废纸篓，误删可恢复）。未知线/并发双删返
   * false（调用方映射 line_not_found，幂等语义：线已不在即视为删成）。
   * **失效腿（闲置回收/进程亡）不走本方法**——不清注册表、不删文件、不软删线树、
   * 不清派生键（线可重开，D9④）。
   *
   * 入参 = 线 session id（W4a 键统一后 = piSessionId，registry 键）。
   *
   * 删除段失败语义（[session-store-layout-inversion]）：结构化报错上抛不静默——
   * 启动孤儿补账已随布局反转退役，删除失败残留无兜底面；错误含路径与恢复指引
   *（trashDirectory 原生结构化错误）。注意：报错时注册表条目与线进程已终结，
   * 残留 = 磁盘文件/树待后续重试或按错误指引手动清理。
   */
  async closeLine(sessionId: string, opts?: { deleteSessionFile?: boolean }): Promise<boolean> {
    const rec = this.registry.get(sessionId)
    if (!rec) {
      // 幂等完成面（M4-a）：注册表已无此线（并发双删 / 级联先行）仍补发一次终结扇出——
      // lifecycle 条目可能残留（planned kill 不走 exit 链），回调自身幂等（无条目零动作）。
      this.fireLineTerminated(sessionId)
      return false
    }
    this.registry.delete(sessionId)
    if (rec.client) await this.deps.processes.destroySession(sessionId).catch((e: unknown) => console.warn(`[btw] closeLine destroy failed (${sessionId}): ${toErrorMessage(e)}`))
    // 终结扇出（M4-a 单入口）：lifecycle 条目 / 总线分区 / 插件数据收尾——三路终结合一挂点。
    this.fireLineTerminated(sessionId)
    if (opts?.deleteSessionFile && rec.sessionFilePath && isInsideSessionBtwDir(rec.sessionFilePath, rec.mainSid)) {
      // force:true 吞 ENOENT：首 flush 前文件可能尚未落盘（规则 #6）——目标态已达成不算失败；
      // 其余 IO 失败（EACCES/EBUSY 等）仍原生抛出，走下方包装上抛。
      try {
        rmSync(rec.sessionFilePath, { force: true })
      } catch (e) {
        // 失败上抛不静默：线已出册，jsonl 残留会在重启后被 rebuild 重新登记（幽灵线复活），
        // 必须让调用方看到真实失败（btw.remove → 错误回执；级联 → closeAllForMain warn 面）。
        throw new Error(`[btw] closeLine: 线会话文件删除失败（线已关闭，文件残留在磁盘）：${rec.sessionFilePath}。👉 重试关线或按路径手动删除。底层错误：${toErrorMessage(e)}`)
      }
    }
    // D5 对称挂树软删：删线同时软删线树（<root>/<线sid>/ 整树，线派生的 subagent
    // 记录等随树入废纸篓）。三路删除（直删/直删级联/主删级联）都落本段；树不存在
    // （线从未派生数据——常态）= 目标态已达成零动作（trashDirectory 对缺失路径按
    // 契约 ENOENT 上抛，调用方负责判存在）。mac 走 trashDirectory 废纸篓通道（可
    // 恢复），失败原生结构化错误上抛不吞。线 jsonl 的 .meta.json sidecar 不随关线
    // 清理（随主树整删回收；rebuild 只扫 *.jsonl，残留无幽灵复活面）。
    const lineTree = resolveLineTreeDir(rec.piSessionId)
    // [turn-boundary-index D5] 真删除专属挂点：线树软删（trashDirectory）之前取消在途
    // 索引构建 + 清内存索引 LRU。三路删除（直删 / 直删级联 / 主删级联）都收敛到本方法，
    // 挂点单点覆盖；未注入（存量测试 deps）= no-op。
    this.deps.onSessionDeleted?.(sessionId)
    if (existsSync(lineTree)) {
      await this.deps.trashDirectory(lineTree)
    }
    return true
  }

  /**
   * 主删 / deleteByCwd 级联（D4 消费面① + D9④ 线终结）：关闭主会话名下全部线并软删各线树。
   *
   * 两步序即并发收敛语义（D9④）：①**枚举先于注册表移除**（listLines 快照在循环前——
   * 快照后并发关线只会让后续 closeLine 幂等返 false，不漏杀不重杀）→ ②逐线转调 closeLine
   * （单入口；线树软删随其触发）。
   * [session-store-layout-inversion] 线 jsonl 目录（<root>/<mainSid>/btw/）不再由本方法
   * 删除——挂主树内域，随主会话删除的整树回收（删除编排）自动消亡；btw 侧独立删除会在
   * 主树软删（废纸篓可恢复）前硬删线内容，违背整树软删语义。
   * best-effort：逐线失败 warn 不上抛（调用方是删除主链，P2 降级隔离；失败已出声，
   * 残留无补账兜底——按错误日志路径人工/重试处置）。
   *
   * @returns 本次快照枚举到的线 session id 清单（先于逐线关闭捕获）——delete 编排侧
   *   据此解绑各线画布绑定（F1-11：级联真删除的线与主会话同一解绑规则）。并发双删
   *   形态（closeLine 返 false）同样在清单内——线已不在，解绑幂等无副作用。
   *   （cwd 参数保留：调用方 BtwCascadeOps 窄接口（session-lifecycle）两参形态不动，
   *   换根后线目录推导不再依赖 cwd，仅签名兼容消费。）
   */
  async closeAllForMain(mainSid: string, _cwd: string): Promise<string[]> {
    const lines = this.listLines(mainSid)
    for (const rec of lines) {
      try {
        await this.closeLine(rec.piSessionId)
      } catch (e) {
        // best-effort：删线失败不上抛（主删链 P2 降级隔离），warn 留痕出声（残留按
        // 错误内路径人工处置——补账兜底已退役，此处不再有自动重试面）
        console.warn(`[btw] closeAllForMain line close failed (${rec.piSessionId}): ${toErrorMessage(e)}`)
      }
    }
    return lines.map((rec) => rec.piSessionId)
  }

  // ── 内部 ──

  /** 终结扇出（best-effort：扇出失败不阻断关线主链；回调内部各步自身隔离/幂等）。
   *  入参 = 线 session id（W4a 后 = piSessionId）。 */
  private fireLineTerminated(sessionId: string): void {
    try {
      this.deps.onLineTerminated?.(sessionId)
    } catch (e) {
      // best-effort：终结扇出异常不阻断关线主链（回调内各步自身隔离/幂等），留痕可归因
      console.warn(`[btw] onLineTerminated hook failed (${sessionId}): ${toErrorMessage(e)}`)
    }
  }

  /**
   * 收尾口（shutdown / 测试收尾调用）。闲置扫描定时器已随 ADR-0122 退役，现为 no-op
   * 形态保留（公共收尾调用面不破坏）。
   */
  dispose(): void {}

  /** 会话建立期 spawn options（不可协商不变量的唯一施加点）。 */
  private async buildEstablishOptions(ctx: BtwLineSpawnContext): Promise<BtwLineSpawnOptions> {
    const base = await this.deps.buildLineSpawnOptions(ctx)
    return {
      ...base,
      cwd: ctx.cwd,
      env: { ...base.env, PI_CODING_AGENT_SESSION_DIR: ctx.threadDir },
      appendSystemPrompt: composeContractAppendPrompt(base.appendSystemPrompt),
    }
  }
}