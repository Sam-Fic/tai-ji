/**
 * SessionLifecycle — 从 session-service 巨石拆出的会话生命周期职责。
 *
 * 负责:create / delete / renameSession / restoreSession + sessions Map 所有权与写点
 * （S3 写点归位,设计 D2②:Map 从 Facade 迁入本模块,写点 3 处 = registerSession.set /
 * removeEntry.delete / clear;Facade 残余域读点经 ISessionRegistry 只读查询）+
 * 注册事件 onSessionRegistered（同步直发,订阅者组装根接线）。
 *
 * registerSession（原 Facade.initializeManagedSession）:session 对象构造 + sessions.set
 * + onSessionRegistered 同步直发——直接方法调用扇出,禁异步 bus/microtask;订阅扇出
 * 不设异常隔离、异常直接传播（与迁移前 Facade 体内顺序调用等价）。S3 期订阅者是
 * Facade（组装根在 Facade 构造器,按迁移前体内顺序执行 registerReplicatedStates →
 * ensureRecordEntriesCache → reconciler）,S5/S6 后换成 projection/子代理模块自身。
 *
 * 其余 Facade 协作经 ILifecycleSessionOps 窄接口（10 方法,调用点实测,见
 * session-internal.ts）;adapterFactory/send 闭包经 ISessionRegisterDeps 窄依赖注入
 * （send 对 Facade 晚期注入状态的读经 getter 动态解析,语义与原内联闭包等价）。
 *
 * 依赖经构造注入:svc(lifecycle 窄接口)、pm(进程创建/销毁/rekey)、
 * registerDeps(注册装配依赖)。
 */
import { basename } from 'node:path'
import { existsSync, unlinkSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { SessionSummary, BatchDeleteResult, ServerMessage, SessionSurface } from '@taiji/shared'
import { BUILTIN_PRESET_IDS } from '@taiji/shared'
// 缺省 clientUuid 生成走 core 唯一入口（禁直调 crypto.randomUUID，secure context/Node 版本防御）
import { randomUuid } from '@taiji/core/utils/random-uuid'
// session 存储树根（`<dataDir>/ext-sessions`，D5 整树软删的目标树父目录）
import { getDataDir, getSessionStoreDir } from '@taiji/shared/paths'
import type { IProcessManager, IPiEngine } from '../ports/pi-engine.js'
import type { ILifecycleSessionOps, ISessionRegistry, ISessionRegisterDeps, IManagedSessionRecord, ManagedSession } from './session-internal.js'
import type { IManagedSessionView, ScannedSession } from './types.js'
import {
  buildPresetClientOptions,
  buildPresetFallbackEnv,
  resolveAppendSystemPrompt,
  resolveEffectiveSystemPrompt,
  warnLaunchEffectiveMismatch,
} from './launch-params.js'
import type { PresetClientOptions } from './launch-params.js'
// [M4-a / btw-question D5+V7④] registerSession 订阅者豁免（checkpoint 不为 btw 建档）。
import { getRuntimeCheckpointStore } from './runtime-checkpoint.js'
import { createOutputStallDetector } from './output-stall-detector.js'
import type { PresetResolution } from '../preset-service.js'
import type { IConfigStore } from '../ports/config.js'
import type { ISessionStore } from '../ports/session.js'
import type { WorkspaceService } from '../workspace/workspace-service.js'
import { toErrorMessage, errorCodeOf, errorWithCode, MODEL_NOT_CONFIGURED, SESSION_NOT_FOUND, CWD_NOT_FOUND } from '../../utils/errors.js'
// DR-1（card-03-2 收口）：deleteByCwd 聚合删除的逐项窗口守卫（同一单例事实源，见守卫模块文件头）。
import { sessionMutationGuard } from './session-mutation-guard.js'
import { createForkedSessionFile, resolveEntryIdByTimestamp } from './session-fork.js'
// session-dead-structural-fixes D2/D4：occupancy 宣告原语 + userStopped 门面
//（restore 标记检测 / delete 清理 / 收敛环）。event-interpreter 是唯一无环的兄弟依赖方向
//（session-service 值导入本文件与本文件引用的两者，反向 import 成环）。
import { announceSessionOccupancy, userStoppedGate } from './event-interpreter.js'
import { isGeneratingTurn } from './types.js'
import { listBlockingWorkflowRuns } from './workflow-run-facts.js'
// restore 附着辅助（F2/F3 归一化 + U2/D1 生效值播种 + get_state 共用解析）——
// 自本文件迁出（max-lines 行数合规），函数体逐字节等价，见 restore-seeding.ts。
import { normalizeInactiveSessionFileIfNeeded, readEffectiveModelFromState, seedRestoreMetaOverride } from './restore-seeding.js'
// 预热空 pi 单槽（session-cold-switch-perf §3.3-2/§3.3-5/§3.3-6）：槽状态机自包含模块，
// 本文件接线仅两处（构造器内实例组装 + restoreSession 的 acquireRestoreClient 单一取用
// 接线点），删除即整体摘除（P4 命中率持续偏低时的降级路径）。
import { WarmupPiSlot, WARMUP_SLOT_SESSION_ID } from './warmup-pi-slot.js'
import { isStartupReattachActive } from '../startup-reattach.js'

// ─── notify-once D5 死亡处置登记（组合根 index.ts 订阅消费）──────────────
// 汇聚点先于杀进程立 latch（设计检查点①：delete 在 pm.destroySession 之前），
// 防 delete→exit 双事件响应序竞态（exit 腿抢先 respond 则 'deleted' 不保证胜出）。
// - 'delete'：终局删除——组合根收到即 onSessionDeath('delete')+clearSession 发声销账，
//   随后 removeSessionEntry 的销毁回调查无记录自然静默（幂等空转）。
// - 'suppress'：非终局杀（restore 清场——同 id 随即重开）——组合根标记静默，
//   销毁回调据此跳过，不产生伪造死亡通知（respawn/restore 链静默同族）。
// - 'archive'：终局退场（归档 teardown，archive-service teardownForArchive）——组合根
//   收到即 onSessionDeath('exit')+clearSession 发声，收尾父 agent 挂起的 completion-watch
//   债权（GUI 侧栏归档与 agent 工具 archive_session 两入口同经本登记到达单一汇聚点，
//   不再依赖各入口自觉调用）；抑制标同 'delete' 形态照立，销毁回调查过即消。
// destroyAll 刻意不经本登记：
// 后者随进程内存消亡，均无销毁回调需抑制。
// detail.hasDestroySink（审查 unreasonable#3）：本次处置之后**是否必有 removeSessionEntry
// 销毁回调**——组合根的 suppressedDeaths 抑制标只在 true 时立（标由该回调消费）。
// 判据 = 目标 session 是否在册：在册（active 主删；btw 活线同在册——onLineTerminated
// 镜像 detach → removeSessionEntry 收尾序，同样消费标）⇒ 有消费点；scanned / 未找到
// throw / 冷线（从未注册，终结扇出早退）不在册 ⇒ 无销毁回调，无差别立标 = stale id
// 无界滞留。
export type SessionDeathDisposition = 'delete' | 'suppress' | 'archive'

/** 处置详情（fire 点按控制流判定，订阅方消费——判定归属在发起方，不靠订阅侧同图反推）。 */
export interface SessionDeathDispositionDetail {
  /** 随后必经 removeSessionEntry 销毁回调（抑制标必被消费；false = 立标必滞留）。 */
  hasDestroySink: boolean
}

const deathDispositionSubscribers = new Set<(sessionId: string, disposition: SessionDeathDisposition, detail: SessionDeathDispositionDetail) => void>()

/** 订阅死亡处置登记（返回退订函数；组合根接线，多订阅者隔离由扇出侧 try/catch 保证）。 */
export function subscribeSessionDeathDisposition(
  cb: (sessionId: string, disposition: SessionDeathDisposition, detail: SessionDeathDispositionDetail) => void,
): () => void {
  deathDispositionSubscribers.add(cb)
  return () => { deathDispositionSubscribers.delete(cb) }
}

export function fireDeathDisposition(sessionId: string, disposition: SessionDeathDisposition, detail: SessionDeathDispositionDetail): void {
  for (const cb of [...deathDispositionSubscribers]) {
    try {
      cb(sessionId, disposition, detail)
    } catch (e: unknown) {
      // 订阅者异常不得阻断删除/清场主链（best-effort 留痕，可回溯）
      console.error(`[session-lifecycle] death-disposition subscriber error (sessionId=${sessionId}, disposition=${disposition}):`, e)
    }
  }
}

// [arch 技术债登记，R3 ports 依赖倒置待收口] 下方四个 infra/pi 值 import（getSessionsDir /
// cleanupMigrateResidues / hydrateBindingMeta / assertPiSessionFile）
// 违反「services 禁止 import infra」三层规则（见 docs/architecture/runtime-layering.md 阶段 R3）。
// 同属本登记的衍生直引面：services/session/restore-seeding.ts（本文件拆出，直引
// session-file-utils 的 cleanupMigrateResidues / normalizeSessionFileInPlace——S2 追加登记，
// 随 R3 同批收口，中期经 services/ports 暴露）。
// 未在本轮直接 port 化的原因：restore/fork 归一化管线是 W1 高危区（tmp+rename 原子覆盖 +
// 附着断言），包一层 port 接口属于行为敏感重构，应随 R3 阶段统一落地（ISessionStore 等
// port 扩展 + 专项测试），不在 review 修复批混入。hydrateBindingMeta 是注册表 SSOT 的
// 统一回填入口（sidecar-binding-sync 设计文档拍板接线在此），同样随 R3 收口。新写
// services 代码不得再效仿此处直引 infra。
import { getPiAgentDir, getSessionsDir } from '../../infra/pi/pi-paths.js'
// B5 触发面收窄（memory-leak-remediation §3.1 + §3.2-B5，2026-09-15）：真删除路径的
// plugin sessionData 清理分发（tombstone + 分区摘除 + trash 软删除）。挂点从 removeSessionEntry
// 汇聚点收窄到本模块 delete——汇聚点四路收殓中三路（pi 崩溃 exit / forceQuit / restore 清场）
// session 存活，无条件清理会把存活 session 的插件数据 tombstone+trash。跨服务模块级分发
// 模式同 getCrashLog（plugin-service 与 session-service 互为依赖，构造注入成环）。
import { clearRemovedSessionData } from '../plugin-service/session-data-store.js'
// create 幂等化（发现 B）：clientUuid 去重登记表（in-flight 共用 Promise + 成功 TTL 保留）
import { CreateIdempotencyRegistry } from './create-idempotency.js'
// 画布绑定解绑（problem-solve-canvas U2）：session 真删除路径的解绑分发（模块级单例分发，
// 同 clearRemovedSessionData 形态——跨服务不构造注入）。挂点收窄到 delete 编排侧：三条
// session 存活路径（pi 崩溃 / forceQuit / restore 清场）刻意不清——绑定不随 pi 进程死亡
// 解绑（崩溃后 session 重开即恢复回推）；runtime 重启 = 绑定全清（内存态随进程消亡）。
import { unbindCanvasOnSessionDeleted } from '../canvas/canvas-service.js'
import { cleanupMigrateResidues, clearSessionOutcomeFields, persistCreatedOrigin } from '../../infra/pi/session-file-utils.js'
import { deriveCreateOrigin, type SessionOrigin } from '@zhushanwen/session-core'
// 绑定字段注册表模块（BINDING_FIELDS / hydrateBindingMeta / CREATE_DERIVED_CALLERS SSOT）
import { hydrateBindingMeta } from '../../infra/pi/session-binding-fields.js'
import { assertPiSessionFile } from '../../infra/pi/session-attach-assert.js'
// 删主会话的下挂内容级联（2026-10-12 裁决；D5 收敛后 = 收殓 + 引用并集/fork 回退 +
// 整树软删 + pi 树内本体清理的单一清单入口——旧逐域段随整树软删退役）。
import { cascadeDeleteSessionContent } from './session-content-cascade.js'
// 六类旁挂后缀词表 SSOT（archive-paths 单点常量）：归档搬移面 = delete 清理面，两侧
// 消费同一常量消除手抄漂移（漂移后果 = 归档漏迁新 sidecar 或 delete 漏删）。
import { SESSION_SIDECAR_EXTS } from '../archive/archive-paths.js'
// A23 级联前置收殓（幂等双跑收口在途收殓；removeSessionEntry 汇聚点的 fire-and-forget
// 挂点不动——本 import 只是级联内的 await 形态复用同一原语）。
import { reapSessionBackgroundTasks } from './background-task-reaper.js'
// 段 ⑤ scheduler 任务库分片清点（分片在 `<agentDir>/scheduler/` 树、不在 session 存储
// 树内，整树软删够不到；路径推导与扩展写方同源单实现）。
import { purgeSchedulerShard } from './scheduler-shard-purge.js'

// stripSessionEndEntries / applyHeaderCwdFallback / containsSessionEndLine /
// SESSION_END_RE / normalizeInactiveSessionFileIfNeeded / get_state 生效值解析与
// restore 播种已迁 './restore-seeding.ts'（本文件 max-lines 行数合规）。

// D8-3 迁移 promise gate（06 §3.3，perf W29）：provider 迁移（apiKey → auth.json +
// enabledModels 白名单）完成前禁止 spawn pi——迁移窗口内 spawn 的 session 会读到迁移前
// 配置（pi AuthStorage 无文件监听，旧 session 不感知新 auth.json）。
// 组合根（index.ts）后台初始化块经 setMigrationGate 注入；gate 必须自带 catch——
// 迁移失败也 resolve（best-effort 语义：失败不阻塞任何功能，下次启动重试）。
// 默认 resolved（未注入时无 gate 语义：单测/无迁移场景行为与旧版一致）。
let migrationGate: Promise<unknown> = Promise.resolve()

/** 组合根注入迁移完成 gate（D8-3）。传入的 promise 必须已 catch（失败同样 resolve，不阻塞 spawn）。 */
export function setMigrationGate(gate: Promise<unknown>): void {
  migrationGate = gate
}

/** 当前 gate（测试断言/重置用）。 */
export function getMigrationGate(): Promise<unknown> {
  return migrationGate
}

// ── create / forkSession 提取 helper（复杂度债务偿还，行为保持提取）──
// 以下类型与模块级纯函数是 create / forkSession 按处理阶段拆分的载体：
// 主函数只留编排，分支细节下沉。结构与原内联参数类型逐字段一致（公共签名不动）。

/** create options 形状（create() 公共签名与本文件 helper 签名共用，字段 doc 为权威）。 */
interface CreateOptions {
  /**
   * 展示归属（surface）：'sidebar'（缺省）= 进左侧边栏的主会话；'btw' = 进右侧抽屉的
   * 旁路提问线。经 registerCreateSession 透传到 registerSession 尾部参数（缺省
   * 'sidebar'），供 W5 工作区历史判据（本文件 createNew 内 registerSession 之后读
   * 注册后记录 lifecycle.get(id).surface）取值。生产 create 路径永不传（协议无
   * surface 入参），btw 线不经 createNew（走 BtwService 直注册）。
   */
  surface?: SessionSurface
  /** Launch preset id（设计文档 §5，绑定到新 session 并解析为 pi 启动参数）。 */
  presetId?: string
  /** 归属 project id（D14 语义修正，2026-08-04）：创建时归属当前 activeProject；空 = 默认项目兜底。 */
  projectId?: string
  /**
   * 模型覆盖。D5 契约快照化：landing 新建路径恒传 renderer resolveLaunchConfig 解析
   * 终值；fork/restore/agent-managed create 入口可缺省（走 `override > preset > 全局默认`
   * fallback 链，见 resolveCreateLaunch）。覆盖 preset.modelOverride（C-RL-6 优先级）。
   */
  modelOverride?: string
  /** thinkingLevel 覆盖，语义同 modelOverride（覆盖 preset.thinkingLevel，C-RL-6 优先级）。 */
  thinkingOverride?: string
  /**
   * create 幂等键（发现 B，session.create RPC 透传）：同 uuid 重复到达（网络重试）→
   * 返回已建 session，不重复 spawn/建号（去重在 create 入口，见 CreateIdempotencyRegistry）。
   * 缺省（undefined）逐次独立创建——fork/handoff/agent-managed 等内部入口旧行为不变。
   */
  clientUuid?: string
  /** 发起来源：'user' | 'agent'。agent-managed session 标记。 */
  spawnSource?: 'user' | 'agent'
  /**
   * R2：显式身份来源（缺省按 spawnSource 走 deriveCreateOrigin 派生）。
   * handoff 承接走 `{kind:'handoff', sourceSessionId}`（handoff 目标侧首个持久事实源）。
   */
  origin?: SessionOrigin
  /** 父 agent session id（spawnSource='agent' 时必填）。 */
  parentAgentSessionId?: string
  /**
   * label 是否为语义性命名（需持久化到 pi session_info 且防 auto-rename 覆盖）。
   * true：handoff 承接名 / agent-managed 显式命名。false（默认）：前端派生 prompt
   * 预览名 display-only（见 persistExplicitLabel docstring 的 A' 修正）。
   */
  persistLabel?: boolean
}

/** forkSession options 形状（原 forkSession 内联参数类型的具名别名，仅本文件 helper 签名复用）。 */
interface ForkOptions {
  fromMessageTimestamp?: number
  fromMessageRole?: string
  modelOverride?: string
  thinkingOverride?: string
}

/** get_state 读回的生效值播种形状（U2；registerSession metaOverride 参数的内联类型别名）。 */
interface EffectiveMetaOverride {
  modelId?: string
  thinkingLevel?: string
}

/**
 * create 入口 cwd 存在性解析（remote-host-parity F7/E18 重写原 INV-7 静默降级）：
 * - 未指定（undefined）= 内部入口缺省 → runtime 进程 cwd（原行为保持）；
 * - 空串 = landing 未选目录且无 defaultCwd 的 E7 两空场景 → homedir（宿主默认目录语义，
 *   前端 onCwdFallback 专属文案承接，非跨机回退拦截面）；
 * - 显式路径不命中 existsSync → 结构化错误 cwd_not_found，零创建、不回退 homedir——
 *   跨机同名巧合时静默建到无关目录比显式报错更糟（T002 配套必改 2；DB6）。
 */
function resolveCreateCwd(cwd: string | undefined): string {
  if (cwd === '') {
    console.warn('[session-lifecycle] create cwd is empty (no dir selected, no defaultCwd), using home')
    return homedir()
  }
  const requestedCwd = cwd ?? process.cwd()
  if (!existsSync(requestedCwd)) {
    throw errorWithCode(
      `Working directory does not exist on this host: ${requestedCwd}. Select an existing directory on the host and try again.`,
      CWD_NOT_FOUND,
    )
  }
  return requestedCwd
}

/**
 * 空串/非 string 归一 undefined（D6 源生效值读取用）：restore 播种在源不可知时写 '' 占位，
 * '' 属 nullish 检查不拦截的 falsy 值——直传 `override ?? preset` 链会以 '' 短路吞掉后续档。
 */
function nonEmptyStr(v: string | undefined): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined
}

/**
 * D5② tombstone 前置登记（删链第二段，delete 两分支 cascade 调用之前各一次）。
 *
 * 为什么前置：域 4 插件 KV 文件已随换根落 session 存储树（`<root>/<sid>/plugin-data.json`），
 * 整树软删把它一并带走——tombstone 若仍登记在树删之后（原尾段），插件 worker 在树删后
 * 到达的迟到 set 会重建树内文件成孤儿分区。故删除编排把登记前移到收殓之后、整树软删之前。
 *
 * 尾段的 clearRemovedSessionData 仍保留（文件级 trash 的后置收敛：树删失败时补上，
 * 树删成功时 existsSync 守卫自然 no-op）——两次调用对 tombstone（Set add）与缓存摘除
 * 均幂等。
 *
 * best-effort：同步抛出只 warn 不阻断删除主链（B5 清理是软增强非删除前置条件；异步腿
 * 的 rejection 在 session-data-store 分发器内部逐实例 catch+warn）。
 */
function clearRemovedSessionDataForDelete(sessionId: string): void {
  try {
    clearRemovedSessionData(sessionId)
  } catch (e: unknown) {
    // best-effort 降级（非吞错）：tombstone 登记失败仅留痕，不阻断删除主链——树删照常
    // 进行，代价是该会话的插件迟到写守卫缺席（分区文件仍随整树回收，无数据错乱）。
    console.warn(`[session-lifecycle] plugin sessionData tombstone failed before tree soft-delete (sessionId=${sessionId}):`, e)
  }
}

/**
 * D1 写点③ 生效值解析（create）：get_state 读回真值优先于请求值（C-pi-13 写点写生效值；
 * pattern 引擎静默换模时读回值才是真值）。U8a 后唯一消费点 = create 的 hydrate 播种
 * （model sidecar 写点已退役，持久层归 pi JSONL）。
 */
function resolveCreateEffectiveModelId(
  presetClientOptions: PresetClientOptions,
  createMetaOverride: EffectiveMetaOverride | undefined,
): string | undefined {
  return createMetaOverride?.modelId ?? presetClientOptions.model
}

function resolveCreateEffectiveThinkingLevel(
  presetClientOptions: PresetClientOptions,
  createMetaOverride: EffectiveMetaOverride | undefined,
): string | undefined {
  return createMetaOverride?.thinkingLevel
    ?? (typeof presetClientOptions.thinkingLevel === 'string' ? presetClientOptions.thinkingLevel : undefined)
}

/**
 * [M4-a / btw-question D4 消费面① + D9④] btw 级联操作注入面（组合根在 BtwService 构造后
 * 经 setBtwCascadeOps 注入；结构化窄依赖 = BtwService 的 closeLine / closeAllForMain /
 * getLine 三原语结构性满足，测试注入 fake / 置 null 复位）。
 *
 * 三路并发收敛单入口 = closeLine（本模块的 delete 对 btw 线直删、deleteByCwd 批内连带、
 * 主删级联经 closeAllForMain 逐线转调——三条路都落到同一原语，删除/abort 幂等由其保证）。
 *
 * W4a 键统一：入参全部为线 session id（= piSessionId，registry 键）；getLine 兼作
 * 「是否 btw 线」的成员查询判别器（替代 isBtwVirtualId 前缀判别，设计 §3.3.6 迁移表）。
 */
export interface BtwCascadeOps {
  /** 关单线（btw.remove 同一原语）：杀进程 + 注册表移除 +（可选）删线文件；未知线返 false。 */
  closeLine(sessionId: string, opts?: { deleteSessionFile?: boolean }): Promise<boolean>
  /**
   * 主删级联：关主会话名下全部线 + 删 `btw/<encodeCwd>/<mainSid>/` 线目录（best-effort）。
   * 返回本次快照枚举到的线 sessionId 清单（枚举先于逐线关闭）——delete 编排侧据此
   * 解绑各线画布绑定（解绑规则唯一化：级联真删除的线与主会话同一规则，F1-11）。
   */
  closeAllForMain(mainSid: string, cwd: string): Promise<string[]>
  /** 成员查询（键 = 线 session id；undefined = 非 btw 线）。W4a 判别器来源。 */
  getLine(sessionId: string): { mainSid: string } | undefined
}

/** 级联 ops 槽（模块级单例——对照 userStoppedGate 先例；null = 未接线零变更）。 */
let btwCascadeOps: BtwCascadeOps | null = null

/** 组合根注入 btw 级联 ops（测试可传 null 复位，防跨用例泄漏）。 */
export function setBtwCascadeOps(ops: BtwCascadeOps | null): void {
  btwCascadeOps = ops
}

export class SessionLifecycle implements ISessionRegistry {
  /**
   * sessions Map（S3 起 Map 所有权在本模块,单写者 = registerSession.set /
   * removeEntry.delete / clear 三处;其余全部经 ISessionRegistry 只读）。
   * 元素可变语义：消费者拿到记录引用直接读写字段（ADR-0049 分区范式既有约定）。
   */
  private readonly sessions = new Map<string, IManagedSessionRecord>()
  /**
   * onSessionRegistered 订阅者列表（组装根接线;S3 期订阅者 = Facade,见类头注释）。
   * 列表语义（对齐 Facade onSessionDestroyedHandlers 先例）：S5/S6 换订阅者时
   * 各域模块各自注册,互不挤占。
   */
  private readonly sessionRegisteredHandlers: Array<(sessionId: string) => void> = []
  /**
   * 预热空 pi 单槽（session-cold-switch-perf §3.3-2）。实例在本构造器内组装（组合根零
   * 改动）：spawn 侧闭包走 spawnPresetClient 同一构造链（§3.3-5 参数签名同源），让位检查
   * 直连 startup-reattach 活跃标记（§3.3-6）；补位候选 = 消费目标参数直传（switch 主路径
   * 与最新查看条目同一；本文件 acquireRestoreClient 承载的 restore RPC/startup-reattach/
   * respawn 等非 switch 消费点不写 markSessionViewed，直传消费目标更准，免跨模块读取器
   * ——完整边界见 warmup-pi-slot 模块头注释）。摘除 = 本组装 + acquireRestoreClient
   * 接线点两处（均在本文件）。
   */
  private readonly warmupSlot: WarmupPiSlot

  constructor(
    private readonly svc: ILifecycleSessionOps,
    private readonly pm: IProcessManager,
    private readonly configStore: IConfigStore,
    private readonly sessionStore: ISessionStore,
    private readonly workspaceService: WorkspaceService,
    /** registerSession 装配依赖（adapterFactory + send 闭包窄依赖,S3/D2② 随迁注入）。 */
    private readonly registerDeps: ISessionRegisterDeps,
    /**
     * D4（session-dead-structural-fixes）restore-abort 失败链的强杀收敛兜底（可选，组合根
     * 经 SessionService 构造注入 = dispatcher.forceQuit）。未注入时（存量测试）restore-abort
     * 失败仅记日志保留标记，下次 restore 重试。
     */
    private readonly userStoppedOps?: { forceQuitFallback: (sessionId: string) => Promise<void> },
  ) {
    this.warmupSlot = new WarmupPiSlot({
      // §3.3-5 参数签名同源：槽 spawn 与 restoreSession 现状 spawn 走同一构造链本体，
      // 禁止「预热用简化参数、取用后补挂」（pi 每次进程启动读扩展参数，后补挂与原生
      // 挂载不可证等价）。
      spawnSlotProcess: async (slotSessionId, target) => {
        const spawned = await this.spawnPresetClient(target.presetId, slotSessionId, target.cwd)
        return { client: spawned.client, allExtPaths: spawned.allExtPaths, fellBackFromPresetId: spawned.fellBackFromPresetId }
      },
      destroySlotProcess: () => this.pm.destroySession(WARMUP_SLOT_SESSION_ID),
      // §3.3-6 让位检查：补位 spawn 与 startup-reattach 编排期重叠时推迟。
      isReattachBusy: isStartupReattachActive,
    })
  }

  // ── ISessionRegistry：sessions Map 只读查询面（Facade 残余域读点的统一通道）──

  get(sessionId: string): IManagedSessionRecord | undefined { return this.sessions.get(sessionId) }
  has(sessionId: string): boolean { return this.sessions.has(sessionId) }
  keys(): IterableIterator<string> { return this.sessions.keys() }
  values(): IterableIterator<IManagedSessionRecord> { return this.sessions.values() }

  /**
   * 注册 session 事件订阅（组装根接线;同步直发,无异步 bus/microtask）。
   * S3 期由 Facade 构造器订阅（体内顺序 = 迁移前 initializeManagedSession 内联顺序）。
   */
  onSessionRegistered(handler: (sessionId: string) => void): void {
    this.sessionRegisteredHandlers.push(handler)
  }

  /**
   * onSessionRegistered 同步直发。**不设异常隔离、异常直接传播**——与迁移前
   * Facade initializeManagedSession 体内顺序调用等价（任一订阅者 throw →
   * registerSession reject → create/restore/fork 的 init catch 分支 safeDestroy
   * 后 rethrow,行为一致）。
   */
  private emitSessionRegistered(sessionId: string): void {
    for (const handler of this.sessionRegisteredHandlers) {
      handler(sessionId)
    }
  }

  /**
   * 初始化 ManagedSession 并写入 sessions Map（原 Facade.initializeManagedSession,
   * S3/D2② 迁入;内部名 registerSession）。create / restoreSession / forkSession
   * 三入口的注册汇聚点：session 对象构造 + sessions.set + onSessionRegistered
   * 同步直发。
   *
   * parentSession/forkEntryId 透传 fork 血缘（FR-2 active 路径回传），存入 session
   * 对象后经 toSummary 输出到 SessionSummary。
   *
   * modelOverride：新 session 实际启动模型（"provider/modelId" 格式，已含 C-RL-6
   * 优先级解析）。传入时写入 session.modelId 元数据，让前端 composer chip 正确显示
   * （Staging Mode ADR-0056）；不传时 fallback configStore.getDefaultModel()。
   * 注意 pi 进程的模型在 createSession 时已由 pi client options 的 model 字段设定，
   * 此参数只补齐 session 元数据层的缺口。
   *
   * spawnExtensionPaths：本次 spawn 实际注入 pi 的 extension 路径列表（getExtensionPaths
   * / preset 解析结果，D5 ① per-session 可用性判定的输入）。缺省 = 未注入（测试/历史
   * 注册点）。五 spawn 形态（新 session / respawn / reattach / lazy restore / fork）全部
   * 经本汇聚点，injected 随之天然覆盖。
   *
   * surface：展示归属（W3 surface 落地）。**尾部追加的可选参数，不动既有 11 个位置
   * 参数顺序**；缺省 `'sidebar'`（主会话）。btw 直注册链（BtwService → deps.registerSession
   * → 组合根 adapter → initializeManagedSession → 本方法）三处签名同批扩参，两条注册
   * 路径显式传 `'btw'`——只改本方法尾部传不到 btw 线。restore / fork 传 undefined
   * （主会话缺省态）。
   */
  async registerSession(
    id: string, client: IPiEngine, cwd: string, label: string, sessionFilePath?: string,
    parentSession?: string, forkEntryId?: string, modelOverride?: string,
    /** U2: restore/create get_state 读回的生效值播种，优先级高于 modelOverride/全局默认。 */
    metaOverride?: { modelId?: string; thinkingLevel?: string },
    /** D5 ①：本次 spawn 的 extension 注入列表（见方法 docstring）。 */
    spawnExtensionPaths?: readonly string[],
    /** W3：展示归属（缺省 'sidebar'；btw 线显式 'btw'）。 */
    surface?: SessionSurface,
    /** R2：身份来源（缺省按 surface 派生；surface 反向由 origin 单源派生）。 */
    origin?: SessionOrigin,
  ): Promise<IManagedSessionRecord> {
    const send = (msg: ServerMessage) => {
      // wave:perf-w09（02 文档 D1-2）：session 级消息单通道——payload 带 sessionId 的消息
      // 只走 bus.publish（per-session 单调 seq + ring/snapshot + 定向推给订阅该 sid 的 ws），
      // 盲广播腿已删除。broker.broadcast 退化为纯全局通道：只承接无 sessionId 的消息
      // （理论上 pi 事件流转发的消息恒带 sid，此分支是防御兜底，丢了比静默好）。
      // R8 验证结论（W09）：subagent.stream_delta 的 payload.sessionId 实为主 session id
      // （EventAdapter 以主 session 绑定翻译，extension setWidget 从主进程上报），
      // publish 目标即主 session，renderer 全量订阅（useSessionStreamSync）覆盖，无需 R-04。
      // S3 迁移注：messageBus / onMessageComplete 是 Facade setter 晚期注入状态，
      // 经 registerDeps getter 每次调用动态读（与原闭包捕获 this 动态查找等价）。
      const sid = (msg.payload as { sessionId?: string } | null)?.sessionId
      // PR #185 MF2：queue_update 帧不再对 queue 实例 markDirty（实例已撤销——.get() 生产
      // 零消费，防抖重拉 get_state 属无效 RPC）。深度真值 = 帧内 pendingMessageCount
      //（pi 队列深度的推送投影，与 get_state 快照同公式同源），renderer 对账直读帧值。
      if (sid) {
        this.registerDeps.getMessageBus()?.publish(sid, msg)
      } else {
        this.registerDeps.broadcastGlobal(msg)
      }
    }
    // #8 G1：传 cwd 给 EventAdapter（write added/modified 判定 + agent_end git 对账用）
    const adapter = this.registerDeps.adapterFactory(id, send, cwd)
    adapter.attach(client)
    // output-stall-guard：输出速率判卡检测器接线（纯测量件，动作经 Facade 转发
    // dispatcher 编排）。与 event-adapter 并行的独立 onEvent listener——纯只读旁路，不触碰
    // 事件流翻译。onEvent 存在性防御与 session-delivery-registry 同款先例：测试 fake
    // client 可能缺 onEvent（IPiEngine 部分实现），缺位 = 留痕降级不接线（生产 client 恒有）。
    // detector 随 client 生命周期（client 死即静止，无需显式 detach；多播 Set 不覆盖先注册者）。
    const stallDetector = createOutputStallDetector({
      handlers: {
        onStall: (info) => {
          // 判卡动作链在 pi 事件分发 listener 内触发——fire-and-forget，失败已在
          // dispatcher 内部吞错留痕，不侵入 rpc-client 分发循环；.catch 防 unhandled
          // rejection（publish 等 sync 段之外的异步路径）。
          this.svc
            .abortForOutputStall?.(id, { stallCount: info.stallCount })
            ?.catch((err: unknown) => {
              console.warn(`[session-lifecycle] output-stall action failed: sid=${id}:`, err)
            })
        },
      },
    })
    if (typeof client.onEvent === 'function') {
      client.onEvent(stallDetector.feedEvent)
    } else {
      console.warn(`[session-lifecycle] output-stall guard not wired: client.onEvent missing, sid=${id}`)
    }
    // Staging Mode（ADR-0056）：modelOverride 优先写入 session 元数据，让前端 composer chip
    // 正确显示用户选定的模型（create/fork/handoff 路径透传 effectiveModel）。pi 进程的模型
    // 已由 createSession 时 client options.model 设定，此处只补齐元数据层缺口。
    // 无 override 时 fallback 全局默认（与原行为一致）。
    // U2 播种优先级：metaOverride > modelOverride > 全局默认（hydrateBindingMeta 后续回填按矩阵语义）。
    const defaultModelRef = this.configStore.getDefaultModel()
    const fallbackModelId = defaultModelRef ? `${defaultModelRef.provider}/${defaultModelRef.modelId}` : ''
    // R2：origin 单源——surface 由 origin 派生（btw 线 = origin.kind==='btw'）。
    const resolvedOrigin: SessionOrigin = origin ?? deriveCreateOrigin({ btw: surface === 'btw' })
    const session: IManagedSessionRecord = {
      id, cwd, label,
      modelId: metaOverride?.modelId ?? modelOverride ?? fallbackModelId,
      thinkingLevel: metaOverride?.thinkingLevel,
      createdAt: Date.now(), lastActiveAt: Date.now(),
      // W10：inputTokens/tokenCount 退化为恒 0 派生基线（types 必填字段保留）——真值由
      // usage 实例快照持有，读点（getInputTokens / toSummary.tokenCount）从实例派生，
      // 任何路径不再直写这两个字段（旧外部 setter / applyContextUpdate 直写已删）。
      // [chat-flow-consistency D1] 派生三布尔已删（读口 = occupancy 派生），构造点同步收缩。
      tokenCount: 0, inputTokens: 0, bashRunToken: undefined,
      // occupancy 初值 = 全 idle（session-occupancy-send-closure D3 转移 #10 respawn 衔接）：
      // create/fork/restore（respawn）三入口共用本注册汇聚点，pi 重 spawn 后无活跃 run，
      // idle 起步成立。idle 的 renderer 可观测性由下方
      // 显式宣告帧保证（写 state 快照 + 重订阅回放），不依赖「无帧 = idle 缺省」假设。
      occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false },
      adapter, sessionFilePath,
      // R2：surface 由 origin 单源派生（origin.kind==='btw' → 'btw'，其余 'sidebar'）。
      surface: resolvedOrigin.kind === 'btw' ? 'btw' : 'sidebar',
      origin: resolvedOrigin,
      parentSession,
      forkEntryId,
    }
    this.sessions.set(id, session)
    // occupancy idle 宣告帧（session-dead-structural-fixes D2 收编、chat-flow-consistency D1 起归广播层
    // 行，Gate B V6b 反例修复）：原语对该行合并/派生均为 no-op、跳过全等去重强制广播当前
    // 投影（对象初值即 idle，「转移」的全等去重会短路广播，而本帧职责恰恰是「宣告」），
    // 广播走原语既有 state-topic 通路（实时广播 + 快照写入/重订阅回放双腿随通路保留，
    // 不绕过 state topic 裸 publish）：
    // 1. 写 bus state 快照：restore（respawn）后 renderer 重订阅时 stateSnapshot 回放必含
    //    idle 帧。旧假设「重订阅无帧 = idle 缺省」被帧丢失击穿——占用中 pi 死亡时 renderer
    //    的 session.exited 兜底 handler 同步失效本地订阅（invalidateStreamSubscription），
    //    随后到达的转移 #10 idle 帧被丢弃，occupancy 分区残留 stale compacting=true；dead
    //    占位吞掉消息流使其暂不可见，重新打开（restore）后 stale 显形且永无帧修正，flush
    //   （触发条件 = 收到全 idle 帧）永不触发，defer 队列滞留至 runtime 重启。
    // 2. 广播腿：create/fork 场景此刻订阅集合为空（renderer 收到 summary 后才订阅），
    //    restore 场景旧订阅集合已随 onSessionExit 的 bus.clearSession 清除——两腿实际都只
    //    落快照，由重订阅回放消费，时序上 subscribe 必然晚于本 publish（postLoadSession 在
    //    restore RPC resolve 之后），无竞态。
    // [合并修正 2026-09] 删除此处我方 crash-resilience 的裸 publish 残留——对方
    // session-dead-structural-fixes D2 已将其收编为下方 applySessionOccupancyTransition
    // 宣告原语（state-topic 通路双腿：实时广播 + 快照回放），两份并存
    // 会双发同一宣告帧（occupancy-runtime registerSession 用例的 publish 次数哨兵拦截）。
    // [chat-flow-consistency D1] 宣告事件退出转移词表（宣告语义归广播层原语，不进机器）
    announceSessionOccupancy(session, this.registerDeps.getMessageBus())
    // 注册事件同步直发（sessions.set 之后——订阅者可经 Registry 读到条目）：S3 期订阅者
    // = Facade（组装根接线），按迁移前体内顺序执行 registerReplicatedStates →
    // ensureRecordEntriesCache → reconciler 对账（fire-and-forget）。
    this.emitSessionRegistered(id)
    // [M4-a / btw-question D5 + V7④] registerSession 订阅者豁免清单（crash-forensics 侧，
    // 「不为 btw 建档 → 重启不误 reattach」）。emit 内四个订阅者的逐项判定：
    //   ① checkpoint 建档（session-service 的 upsert 挂点）→ **豁免**：本点采用「写-撤销」
    //      等价形态——upsert 在上方 emit 内同步发生，随后 removeSession 即达「从未建档」的
    //      post-condition（单线程同步序；崩溃恰落两调用之间的最坏后果 = 维持豁免前行为：
    //      重启 reattach 白跑一趟）。撤销后无回写路径：checkpoint 条目只在注册汇聚点整条
    //      写入（crash-forensics-hooks upsertSession），removeSession 摘除后无任何回写/
    //      新增路径——周期刷新已随 ADR-0122 reaper 退役；保留的 refreshSessions 搭车接口
    //      （当前无生产调用方，见 runtime-checkpoint.ts）语义上也只更**已存在**条目、
    //      不新增。不豁免的后果：btw 线目录不在 sessions/ 扫描面，
    //      reattach 编排按 checkpoint 对线走 restore → resolveRestoreTarget 构造性
    //      SESSION_NOT_FOUND → 台账噪音 + 无效恢复尝试。
    //      判别器 = registry 成员查询（W4a：btwCascadeOps.getLine，键 = 线 session id；
    //      旧 isBtwVirtualId 前缀判别随键切换同批替换，设计 §3.3.6 迁移表）。
    //   ② projection / records / capability-reconciler → **保留**
    //      （D6：btw 线是一等会话，消息通路与状态投影白得）。
    //   ③ spawn marker（pi-spawn-markers.json）→ **不豁免**（非本点订阅者，结论一并登记）：
    //      reap 判据③按「任一 --extension/--skill 与清单精确相等」匹配，btw spawn 与主
    //      spawn 共享 mandatory staged 段、判别力不变；且崩溃遗留的 btw 线孤儿 pi 与主 pi
    //      同样烧 token，正是 reap 要收殓的对象——建档正确而非泄漏。
    if (btwCascadeOps?.getLine(id) !== undefined) {
      try {
        getRuntimeCheckpointStore().removeSession(id)
      } catch (e: unknown) {
        // best-effort：撤销失败仅留痕（残留形态 = 豁免前行为，非数据损坏），不打断注册主链。
        console.error(`[session-lifecycle] checkpoint btw exemption failed (sessionId=${id}):`, e)
      }
    }
    // [W4b 收编] 原 session.surfaces 注册事实派生视图广播（W4a 判别器通道）已按协议收缩
    // 删除：renderer 抑制类判别改读 session.list {surface:'btw'} 拉取缓存
    // （设计 §5-W4b 四步之③——surfaceBySessionId 零读取方后广播帧删除），注册/rekey 后
    // 不再全量重发该帧。
    return session
  }

  /**
   * 从 Map 删除条目（销毁 9 步编排的第 ② 步,设计 D2②：所有者执行,纯删除不发事件——
   * onSessionDelete/didDestroy 扇出等其余 8 步编排权留 Facade.removeSessionEntry wrapper）。
   */
  removeEntry(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  /**
   * 清空 sessions Map（destroyAll shutdown 路径专用）。保持迁移前行为：只清 Map,
   * 不触发 dispose/销毁通知（进程将亡,缓存随进程同灭——G3 行为等价）。
   */
  clear(): void {
    this.sessions.clear()
  }

  /** Detach adapter（按 id 查 Map;Map 所有者自查）。pi 事件订阅经 EventAdapter 唯一持有,detach 即收口。 */
  detachSession(sessionId: string): void {
    this.sessions.get(sessionId)?.adapter.detach()
  }

  /**
   * 静默销毁 session 进程：吞掉 destroy 自身的异常（用于错误清理路径，
   * 避免清理失败掩盖原始错误）。调用方的控制流不变。
   */
  private async safeDestroy(id: string): Promise<void> {
    await this.pm.destroySession(id).catch(() => {})
  }

  /**
   * W1（数据源治理）→ A' 修正（2026-08-24 rename-session 回归）：**语义性命名**的初始 label
   * 经 pi set_session_name RPC 持久化（取代原 turn_end/agent_end 兜底直写机制），调用点在
   * client 就绪后（create 流程 getState 成功即证 RPC 可用）。
   *
   * 「语义性命名」= 调用方明确期望跨重启保留且**不该被 auto-rename 覆盖**的名字，
   * 现有三处：handoff 承接名（"handoff from X"）、agent-managed session 的 agent 显式
   * 命名、fork 显式 label（当前前端恒不传，协议保留）——均经 options.persistLabel=true
   * 显式声明。
   *
   * 派生 label **不调 RPC**——display-only：含 basename(cwd) 与前端 prompt 预览名
   *（createSessionFlow 派生的首条 prompt 前 10 码点，2026-08-24 前曾被误当显式名持久化，
   * 踩死 pi-session 改名子扩展防覆盖守卫 getSessionName() 非空即 skip → auto-rename 全量
   * 失效，v0.9.3 起）。显示由内存 session.label + 既有 scanner fallback（extractSessionName
   * 返回 null → basename(cwd)）承担；pi 内存 sessionName 保持空，auto-rename 守卫照常通过。
   * 代价：auto-rename 未跑（禁用/失败）时重启，侧边栏从预览名回退 basename（窗口极小）。
   *
   * RPC 失败**不阻断** create/fork：label 留内存显示 + console.error 上报，
   * 恢复动作 = 手动 rename（renameSession 的 RPC 路径）重试。
   */
  private async persistExplicitLabel(client: IPiEngine, sessionId: string, label: string | undefined, source: string): Promise<void> {
    if (label === undefined) return
    try {
      await client.setSessionName(label)
    // eslint-disable-next-line taste/no-silent-catch -- best-effort 降级（docstring：RPC 失败不阻断 create/fork，label 留内存显示 + console.error 上报，恢复动作 = 手动 rename 重试）
    } catch (e) {
      console.error(`[session-lifecycle] ${source}: setSessionName RPC failed for ${sessionId} (label kept in memory only):`, e)
    }
  }

  /** create 幂等登记表（发现 B）：随本实例生命周期，回收策略见 CreateIdempotencyRegistry。 */
  private readonly createIdempotency = new CreateIdempotencyRegistry()

  /**
   * create 入口（发现 B 修复：clientUuid 幂等化）。
   *
   * **客户端放弃 ≠ 服务端放弃**：create 请求已发出、runtime 正在 spawn pi（冷启动可达分钟级）
   * 时，客户端可能提前放弃（用户取消 / WS 断连 reject 并提示「创建失败」），但 runtime 不受
   * 影响照常建号——若不去重，用户重试会产生重复 session +
   * config.sessions 幻影空壳。按 clientUuid 去重后：同 uuid 重试（含 in-flight 中到达）复用
   * 同一 Promise，返回已建 session，不重复 spawn/建号。
   *
   * 缺省 clientUuid（fork/handoff/agent-managed 等内部入口）→ 直走 createNew，逐次独立
   * 创建（与旧版行为一致）。登记面回收（TTL/失败即清/容量上限）见 CreateIdempotencyRegistry。
   */
  async create(cwd?: string, label?: string, options?: CreateOptions): Promise<SessionSummary> {
    const clientUuid = options?.clientUuid
    if (clientUuid === undefined) {
      return this.createNew(cwd, label, options)
    }
    return this.createIdempotency.run(clientUuid, () => this.createNew(cwd, label, options))
  }

  /** create 的单次创建体（原 create 全体，行为保持；幂等登记在 create 入口收口）。 */
  private async createNew(cwd?: string, label?: string, options?: CreateOptions): Promise<SessionSummary> {
    const tempId = randomUuid()
    const sessionCwd = resolveCreateCwd(cwd)

    this.requireConfiguredDefaultModel()

    const { presetId, resolution, allExtPaths, presetClientOptions } = await this.resolveCreateLaunch(sessionCwd, options)
    // D8-3（perf W29）：迁移完成前 spawn pi 会读到未迁移配置——gate 等待。
    // gate 恒 resolve（迁移失败已 catch），正常迁移 <10ms 不可感知。
    await migrationGate
    const client = await this.spawnCreateClient(tempId, sessionCwd, resolution, allExtPaths, presetClientOptions)

    // 从 pi 获取真实 session ID + U2: 顺带读回生效 model+thinkingLevel（D2 设计）。
    // （getState / piSessionId 空值门禁 / 失败 safeDestroy 清理细节见 readBackCreateState；
    // L2 对账探针以 create 入参 override 为 requested 侧，见 readBackCreateState docstring。）
    const { piSessionId: id, sessionFilePath, createMetaOverride } = await this.readBackCreateState(client, tempId, {
      model: options?.modelOverride,
      thinkingLevel: options?.thinkingOverride,
    })

    if (id !== tempId) {
      this.pm.rekey(tempId, id)
    }

    const createOrigin = this.createOriginOf(options)
    await this.persistCreateOriginSafely(id, sessionFilePath, createOrigin)

    const session = await this.registerCreateSession(
      id, client, sessionCwd, label, sessionFilePath, options, presetClientOptions, createMetaOverride, allExtPaths, createOrigin,
    )

    await this.persistLabelIfRequested(client, id, label, options)

    this.persistCreateBindings(session, presetId, options, presetClientOptions, createMetaOverride)

    // 工作区历史判据（切换随 W3 `e57d1ada9` 落地、登记随 W5 `b2775435b` 的 hidden 停写同批建立）：读注册后记录的 surface，**不读
    // options?.surface**——生产 create 路径永不传 surface（协议无 surface 入参、
    // btw 线不经 createNew），读 options 会使全部生产 create 停记工作区历史。
    // 仅 sidebar 会话记录（btw 线的 cwd = 主会话 cwd，记录会污染最近工作区列表）。
    // 谓词取正向（=== 'sidebar'）：未知枚举值不落工作区历史。
    this.recordWorkspaceHistoryIfSidebar(id, sessionCwd)
    const createdSummary = this.svc.toSummary(session)
    // S3-W2：创建入口收敛点（create 路径）——触发插件 didCreateSession 定向投递。
    this.svc.notifySessionCreated(createdSummary)
    return createdSummary
  }

  /** 启动 pi 前检查 model 配置（无 model 时 pi 直接 exit(1)，提前 fail-fast）。 */
  private requireConfiguredDefaultModel(): void {
    if (!this.configStore.getDefaultModel()) {
      throw errorWithCode('No model configured. Please configure a provider and model in Settings before starting a session.', MODEL_NOT_CONFIGURED)
    }
  }

  /** pi 进程 spawn：模式提示词两通道（设计 §7.2）+ F1b env 披露 + preset 客户端选项。 */
  private async spawnCreateClient(
    tempId: string,
    sessionCwd: string,
    resolution: PresetResolution | undefined,
    allExtPaths: string[],
    presetClientOptions: PresetClientOptions,
  ): Promise<IPiEngine> {
    return this.pm.createSession(tempId, sessionCwd, {
      skillPaths: resolution?.skillPaths ?? this.svc.getSkillPaths(sessionCwd),
      extensionPaths: allExtPaths,
      // 模式提示词两通道（设计 §7.2）——replace 走 D3 优先级（模式 > 全局 > pi 默认），
      // append 只有模式一段（全局追加归 pi-system-prompt 扩展）。
      systemPrompt: resolveEffectiveSystemPrompt(resolution, this.svc.getReplaceSystemPrompt()),
      appendSystemPrompt: resolveAppendSystemPrompt(resolution),
      // F1b（设计 §7.5 E4 trace 披露面）：模式回落事实现随 spawn 出站 env 到达 pi 子进程。
      env: buildPresetFallbackEnv(resolution),
      ...presetClientOptions,
    })
  }

  /** 创建 origin 派生：显式 origin 优先；spawnSource + btw surface 派生（R2 一次写死）。 */
  private createOriginOf(options: CreateOptions | undefined): SessionOrigin {
    return options?.origin ?? deriveCreateOrigin({ spawnSource: options?.spawnSource, btw: options?.surface === 'btw' })
  }

  /** R2：创建期 origin 一次写死（PR-R2-1 扩权 / PR-R2-2 硬失败：写失败收尸上抛）。
   * JSONL 未 flush 也写 sidecar（不触碰 .jsonl 本体，规则 #6 不受影响）。 */
  private async persistCreateOriginSafely(id: string, sessionFilePath: string | undefined, createOrigin: SessionOrigin): Promise<void> {
    if (!sessionFilePath) return
    try {
      persistCreatedOrigin(sessionFilePath, createOrigin)
    } catch (e) {
      await this.safeDestroy(id)
      throw e
    }
  }

  /** W1 → A'：仅语义性命名（options.persistLabel=true：handoff/agent-managed）持久化；
   * 前端派生 prompt 预览名 display-only（防覆盖守卫恢复，详见 persistExplicitLabel docstring）。 */
  private async persistLabelIfRequested(
    client: IPiEngine,
    id: string,
    label: string | undefined,
    options: CreateOptions | undefined,
  ): Promise<void> {
    if (options?.persistLabel) {
      await this.persistExplicitLabel(client, id, label, 'create')
    }
  }

  /** 工作区历史登记：仅注册后 surface === 'sidebar' 的会话记录（btw 线不落）。 */
  private recordWorkspaceHistoryIfSidebar(id: string, sessionCwd: string): void {
    if (this.get(id)?.surface === 'sidebar') {
      this.workspaceService.record(sessionCwd)
    }
  }

  /**
   * create 的 launch 参数解析（preset + extension/skill/systemPrompt 求值，spawn 前）。
   *
   * 求值时序与提取前一致：getLaunchPresetOptions → getExtensionPaths →
   * buildPresetClientOptions 均在 migrationGate 等待之前；getSkillPaths 仍在主流程
   * createSession options 构造时（gate 之后）求值。
   *
   * Preset 解析（设计文档 §5/§8.1）：presetId 存在时委托 PresetService.resolve，
   * 返回 PresetResolution 供 options 映射；undefined（presetService 未注入/preset 被删）
   * 时 fallback 现有 svc.getExtensionPaths/getSkillPaths 逻辑。
   *
   * D5 契约快照化：options.modelOverride/thinkingOverride 在 landing 新建路径恒为
   * renderer resolveLaunchConfig 的解析终值（透传即生效，preset 同名字段档不可达）；
   * 本函数的 `override > preset > 全局默认` fallback 链保留，服务不经 landing 解析层的
   * 入口（fork/restore/agent-managed create——session-manager-handler.ts 的 create，
   * override 可缺省）。分层不变：renderer 管用户可见配置选择（model/thinking/presetId），
   * runtime 管 preset 内部展开（tools/extensions/skills/noSkills）。
   */
  private async resolveCreateLaunch(
    sessionCwd: string,
    options: CreateOptions | undefined,
  ): Promise<{
    presetId: string | undefined
    resolution: PresetResolution | undefined
    allExtPaths: string[]
    presetClientOptions: PresetClientOptions
  }> {
    const presetId = options?.presetId
    const resolution = presetId ? await this.svc.getLaunchPresetOptions(presetId, sessionCwd) : undefined
    const allExtPaths = resolution?.extensionPaths ?? await this.svc.getExtensionPaths(sessionCwd)
    // preset + override 字段经 buildPresetClientOptions 统一构建（S-RT-4 消除三处重复），
    // 含 C-RL-6 优先级（Landing 传入 > preset 字段）与 thinkingLevel 合法值校验（S-RT-5）。
    const presetClientOptions = buildPresetClientOptions(
      resolution, options?.modelOverride, options?.thinkingOverride,
    )
    return { presetId, resolution, allExtPaths, presetClientOptions }
  }

  /**
   * create 的 get_state 读回段：真实 session ID + session 文件路径 + U2 生效值播种
   * + L2 对账探针。
   *
   * U2: 从同一 get_state 读回 pi 生效 model + thinkingLevel，通过 metaOverride 播种。
   * create 路径：pattern 引擎可能静默换模，读回值是真值（而非请求值）。
   * 解析与 restore 播种共用 readEffectiveModelFromState（restore-seeding）。
   *
   * L2 对账探针（D7/E6）：requested = create 入参 override（有传才比，undefined 跳过
   * 该字段——agent-managed create 不传 override 即无对账面），与读回生效值不一致时
   * warn 单行（≤1 行/create，readBackCreateState 每 create 恰一次）——landing create 与
   * agent-managed create 共用本段，比对逻辑统一无入口区分。不设断言不抛错（pi 钳制/
   * 静默换模是合法行为，漂移只做可观测）。
   *
   * 两条失败分支都在本段收口（与提取前同序）：getState 抛错 → safeDestroy(tempId) +
   * 「Failed to get session state from pi」；pi 无 session id → safeDestroy(tempId) +
   * 「pi did not return a session ID」。
   */
  private async readBackCreateState(
    client: IPiEngine,
    tempId: string,
    requested?: { model?: string; thinkingLevel?: string },
  ): Promise<{
    piSessionId: string
    sessionFilePath: string | undefined
    createMetaOverride: EffectiveMetaOverride | undefined
  }> {
    let piSessionId: string
    let sessionFilePath: string | undefined
    let createMetaOverride: EffectiveMetaOverride | undefined
    try {
      const stateData = await client.getState()
      piSessionId = (stateData?.sessionId as string) ?? ''
      sessionFilePath = stateData?.sessionFile as string | undefined
      const readback = readEffectiveModelFromState(stateData)
      warnLaunchEffectiveMismatch(requested ?? {}, readback)
      if (readback.modelId || readback.thinkingLevel) {
        createMetaOverride = {
          modelId: readback.modelId,
          thinkingLevel: readback.thinkingLevel,
        }
      }
    } catch (e) {
      await this.safeDestroy(tempId)
      throw new Error(`Failed to get session state from pi: ${toErrorMessage(e)}`)
    }

    if (!piSessionId) {
      await this.safeDestroy(tempId)
      throw new Error('pi did not return a session ID')
    }
    return { piSessionId, sessionFilePath, createMetaOverride }
  }

  /**
   * create 的 registerSession 注册段（M3）：registerSession 失败时（adapterFactory/attach
   * 可能抛错），pi 进程已 spawn 但未进 sessions Map → 不可见不可销毁的僵尸进程。
   * try-catch + safeDestroy 保证异常时清理 pi 进程。
   */
  private async registerCreateSession(
    id: string,
    client: IPiEngine,
    sessionCwd: string,
    label: string | undefined,
    sessionFilePath: string | undefined,
    options: CreateOptions | undefined,
    presetClientOptions: PresetClientOptions,
    createMetaOverride: EffectiveMetaOverride | undefined,
    spawnExtensionPaths: readonly string[],
    origin: SessionOrigin,
  ): Promise<IManagedSessionView> {
    try {
      // Staging Mode（ADR-0056）：透传 effectiveModel（presetClientOptions.model，已含 C-RL-6 优先级解析）
      // 让 session 元数据 modelId 反映实际启动模型，前端 composer chip 正确显示。
      // U2: metaOverride（get_state 读回值）优先级高于 presetClientOptions.model。
      // W3: surface 经 options 透传到 registerSession 尾部参数（缺省 'sidebar'）——
      // 生产 create 路径不传（协议无 surface 入参），btw 线不经 createNew。
      return await this.registerSession(
        id, client, sessionCwd, label ?? basename(sessionCwd), sessionFilePath,
        undefined, undefined, presetClientOptions.model, createMetaOverride, spawnExtensionPaths, options?.surface, origin,
      )
    } catch (initErr) {
      await this.safeDestroy(id)
      throw initErr
    }
  }

  /**
   * create 的绑定落盘段（refreshAll → hydrate → sidecar persist 家族）。
   *
   * 文件操作时序与提取前一致：只写 sidecar（*.preset.json / *.project.json / *.agent.json），
   * 不创建/触碰 pi session 文件本体。preset/project/agent 三绑定经
   * skipJsonlExistsGuard 放行 existsSync 守卫（V9-④ 根修，理由见 persistCreateSidecars
   * docstring）。[缓存治理 U8 W4/W6] model 写点已整体退役（create 写点 + turn-end 补偿
   * 均删除）：模型信息的持久层 = pi JSONL（assistant entry / model_change）+ 扫描反向读，
   * 本段只负责 hydrate 内存播种。
   */
  private persistCreateBindings(
    session: IManagedSessionView,
    presetId: string | undefined,
    options: CreateOptions | undefined,
    presetClientOptions: PresetClientOptions,
    createMetaOverride: EffectiveMetaOverride | undefined,
  ): void {
    // [HISTORICAL] 不再调 ensureSessionFile 提前创建 session 文件。
    // 之前的实现在此处用 openSync(wx) 创建含 session+session_info 两行的最小文件，理由是
    // 「pi 延迟写入期间 scanPiSessions 找不到该 session」。但这与 pi SessionManager._persist
    // 的写入策略冲突：_persist 首次 flush（pi 0.80.3 收到 assistant 消息时；pi 1.0.0 起
    // _hasConversation 判 user OR assistant——用户首条消息即建文件）也用 openSync("wx")，
    // 撞上已存在文件 → EEXIST → pi 抛 message_start{stopReason:"error"} → 整个 session 永久卡死。
    // 现在依赖 SessionScanner.listAll 的合并机制：active session 从内存 Map（this.sessions）读，
    // 即使磁盘无文件也显示（restart 后内存清空，但此时未 flush 的 session 本就无内容，丢失合理）。
    this.sessionStore.refreshAll()
    // sidecar-binding-sync：绑定字段统一回填（BINDING_FIELDS 注册表驱动，create 列 = options）。
    // 内存 patch 收敛为 hydrateBindingMeta 单入口（undefined 字段 skip，与原逐字段 `if (x)`
    // 条件 patch 等价——presetId = options?.presetId 可为 undefined）；下方各 persist* 只管
    // sidecar 落盘，磁盘形态与内存解耦。fork 在 active 期经 getSession(srcId)?.launchPresetId
    // 读到（W-RT-5）；toSummary 透传绑定字段到 SessionSummary（含 session-manager list
    // 过滤所需的 spawnSource / parentAgentSessionId）。
    hydrateBindingMeta(session, {
      launchPresetId: presetId,
      projectId: options?.projectId,
      spawnSource: options?.spawnSource,
      parentAgentSessionId: options?.parentAgentSessionId,
      // D1 写点③（一致性修复）：hydrate 值与 registerSession 播种同源——createMetaOverride
      //（get_state 读回生效值）优先于请求值 presetClientOptions，消除「请求值覆写读回真值」
      //（C-pi-13 写点写生效值；pattern 引擎静默换模时读回值才是真值）。
      modelId: resolveCreateEffectiveModelId(presetClientOptions, createMetaOverride),
      thinkingLevel: resolveCreateEffectiveThinkingLevel(presetClientOptions, createMetaOverride),
    }, 'create')
    this.persistCreateSidecars(session, presetId, options)
    // [缓存治理 U8a W4] D1 写点③（model sidecar 落盘）已退役：create 瞬间 pi 尚未首
    // flush、该写点本就被内部 existsSync 守卫跳过；初始模型信息由 pi 对话落 JSONL
    //（assistant entry / model_change）+ 扫描反向读提供，此处不再写持久层。
  }

  /**
   * create 的 sidecar 落盘（preset / project / agent 三绑定，创建语义）。
   *
   * [V9-④ 根修，2026-09-09] 三个 persist* 调用传 skipJsonlExistsGuard 放行 existsSync
   * 守卫：create 路径 session 必然真实（getState 成功 + registerSession 成功后才到达
   * 本段），.jsonl 未 flush 只是 pi 延迟写入窗口（pi 实装（1.0.0 已核对）：SessionManager
   * 构造即确定性生成 sessionFile 路径，get_state 透传——路径有值、文件不存在；首次落盘
   * 条件 = 存在 user 或 assistant 消息，即用户首条消息发出即建文件），不再以文件
   * 存在性当 session 有效性判据。规则 #6 禁止的是创建/触碰 pi session .jsonl 本体
   *（openSync('wx') EEXIST 卡死），sidecar 是 taiji 自有文件经 atomicWrite 落盘、不触碰
   * .jsonl，放行不违反规则 #6。此前守卫恒跳过且无补偿写点（model 面经 turn-end 补偿，
   * 该写点族已于缓存治理批 3 U8 整体退役）→ landing 新建 session 重启后
   * preset 绑定永久回退 builtin:full / 项目归属丢失 / agent badge 丢失。fork 路径
   * （:persistForkBindings）不传 flag——forkedFilePath 是已写出的新文件，守卫自然通过。
   * session.sessionFilePath 第一层守卫保留：路径 undefined（pi 异常未返回）无法定位
   * sidecar 落点。空 projectId（默认项目创建）不写 sidecar——等价于未归类。
   */
  private persistCreateSidecars(
    session: IManagedSessionView,
    presetId: string | undefined,
    options: CreateOptions | undefined,
  ): void {
    // 持久化 preset 绑定到 .preset.json sidecar（设计文档 §4），供 fork/restore 继承。
    const sidecarOpts = { skipJsonlExistsGuard: true }
    if (presetId && session.sessionFilePath) {
      this.sessionStore.persistPresetBinding(session.sessionFilePath, presetId, sidecarOpts)
    }
    // 持久化归属 project 到 .project.json sidecar（D14 语义修正，2026-08-04）。
    // 空 projectId（默认项目创建）不写 sidecar——等价于未归类，读取侧一致兜底默认项目。
    if (options?.projectId && session.sessionFilePath) {
      this.sessionStore.persistProjectBinding(session.sessionFilePath, options.projectId, sidecarOpts)
    }
    // .agent.json sidecar 落盘（重启恢复链路，G-1）——与 preset/project 同模式：
    // parentAgentSessionId 可选（#15）：spawnSource 单独成立即持久化，防异常路径下 badge 重启丢失
    if (options?.spawnSource && session.sessionFilePath) {
      this.sessionStore.persistAgentBinding(session.sessionFilePath, options.spawnSource, options.parentAgentSessionId, sidecarOpts)
    }
  }

  async renameSession(sessionId: string, newName: string): Promise<void> {
    const session = this.get(sessionId)
    if (session) {
      // W1（数据源治理）：活跃 session 的 label 持久化唯一写入口 = pi set_session_name RPC
      //（pi 内部 appendSessionInfo 落盘 + 广播 session_info_changed）。taiji 不再直写 session
      // JSONL，消除「用户手动命名被 pi rename-session 扩展 auto-rename 直写竞争覆盖」的
      // last-write-wins bug。
      // client undefined（pi 崩溃窗口）或 RPC 失败（success:false / 超时）一律 throw 走上层
      // toast——静默 no-op 会造成 UI 显示新名、零持久化、无提示的静默丢写。先 RPC 后改内存：
      // 失败时旧名保留可重试。
      const client = this.pm.getClient(sessionId)
      if (!client) {
        throw new Error(`Cannot rename session ${sessionId}: pi process is not available (try again after the session is reactivated)`)
      }
      await client.setSessionName(newName)
      // 内存态同步（toSummary/config.sessions 的即时数据源；session.label 的写方全集 =
      // 此处 RPC 成功后直写 + 事件路径 setLabelCache，两写点同源 pi 权威——label 的
      // ReplicatedState 实例已撤销，PR #185 MF1，label 不再有第三份状态）。
      session.label = newName
    } else {
      // 非 active session：W11（绝对写规则）改经短命 pi——withEphemeralPi 附着该文件
      // 后调 set_session_name RPC，session JSONL 仍由 pi 写（pi 对已 flush 文件的
      // appendSessionInfo 立即落盘，尾部出现改名 session_info entry）。taiji 直写
      // （persistSessionName openSync('a')）已随 W11 删除。探针 ~600ms 端到端
      // （冷启动 ~500ms + RPC <1ms），逐次冷起（D2 裁决，无 warm pi）。
      // 失败（spawn 失败 / 附着超时 / RPC 失败）rethrow 走上层 toast——旧名保留可重试
      // （与活跃分支同语义）。
      const target = this.svc.findScannedSession(sessionId)
      // D3（p1p4-closure W1）：未命中必须 throw——旧形态 if (target) 无 else 静默
      // return，UI 改名静默不生效（无持久化、无提示）。错误信息含 sessionId 与恢复
      // 动作（全局规则 16），上层 toast 路径既有。
      if (!target) {
        throw new Error(
          `Cannot rename session ${sessionId}: not found in active sessions or persisted files `
          + `(refresh the sidebar and verify the session still exists, then retry the rename)`,
        )
      }
      // findings #4（p1p4-closure W1）：header cwd 死路径（如 worktree 清理后）时
      // pi 0.84.1 switchSession 内 assertSessionCwdExists 直接拒绝附着（pi-mono
      // coding-agent/src/core/agent-session-runtime.ts switchSession；binary strings
      // 实证，findings §4.1；RPC switch_session 不透传 cwdOverride，无法绕过）——
      // 附着前按 restoreSession 同款 F3 形态归一化（cwd fallback 落回原文件；
      // 判定含 session_end 时一并 strip），然后附着原文件。cwd 检测源 = scanner
      // 从 header 读出的 target.cwd（与 restoreSession 一致）；正常文件（cwd 活
      // 且无 session_end）判定不命中，零变换直附着（探针 ~600ms 预期不变）。
      const cwdFellBack = !existsSync(target.cwd)
      if (cwdFellBack) {
        console.warn(`[session-lifecycle] rename target cwd does not exist: ${target.cwd}, normalizing header cwd to home before attach`)
      }
      // 扫描 stale（文件已消失）时跳过预读归一化——「文件不存在」的报错分工归
      // withEphemeralPi 内 switchSession（pi 报错，见其 docstring 的 @param 语义），
      // 预读 ENOENT 会短路该分工。restoreSession 无此守卫（既有行为保持，不动）。
      if (existsSync(target.filePath)) {
        normalizeInactiveSessionFileIfNeeded(target.filePath, cwdFellBack, this.sessionStore)
      }
      await this.pm.withEphemeralPi(target.filePath, (c) => c.setSessionName(newName))
    }

    // wave:perf-w26（D9-1 rename 失效点）：写路径改变 name（活跃分支 RPC 更新 pi 内存
    // + 内存 label；非活跃分支短命 pi 落盘 session_info 改变文件 mtime/size），
    // 但目录列举 TTL 快照 1s 内仍返回旧 name——rename 后侧栏刷新立即显示新名，显式失效目录缓存。
    this.sessionStore.invalidateScanCache()
    this.sessionStore.refreshAll()
  }

  /**
   * 删除路径的下挂内容级联 + 主文件清理（2026-10-12 裁决扩展，delete 两分支共用）。
   *
   * 清单与执行顺序的权威在 session-content-cascade.ts（单一清单入口）。D5 删除链
   * 四段在本方法与其调用方 delete 之间的分工：
   *   ① 收殓（cascade 内 await reapBackgroundTasks）→
   *   ② tombstone 登记（delete 编排侧 clearRemovedSessionData，先于③——域 4 插件 KV
   *      已入树，迟到写必须在树删前被守卫丢弃，否则软删后重建树内文件成孤儿）→
   *   ③ 整树 trash（cascade 内 trashSessionTree = infra trashDirectory，`<root>/<sid>/`
   *      目录级软删；fork 回退暂存/回迁也在 cascade 内收口）→
   *   ④ pi sidecar 清理（cascade 内 purgeMainSidecars 回调回本类 purgeSessionSidecars）。
   *   ⑤ scheduler 任务库分片清点（cascade 内 purgeSchedulerShard 回调——分片在
   *      `<agentDir>/scheduler/` 树、不在 session 存储树内，整树软删够不到；键 = 被删
   *      sessionId，路径 = schedulerStoreFilePath(agentDir, cwd, sessionId)）。
   * skipIfMainFileMissing 承载两分支的既有语义差异：active 分支 true = 主文件不存在
   * （外部已删）时**整体零动作**（原 purgeActiveSessionFile 守卫）；scanned 分支 false =
   * 仍收殓 + 整树软删 + 清孤儿 sidecar（树与 sidecar 不依赖主文件内容）。
   * cwd = owner session 工作目录（段 ⑤ 分片路径的 workspace 隔离键）——由调用方经
   * session meta 取真值后传入（active = session.cwd，scanned = scanner 的 target.cwd）。
   * trash / trashSessionTree 的 rejection 原样上抛（G4/P4-1：trash 失败必须经
   * session-lifecycle 传播——此时树与本体都还在 = 可恢复形态，重试删除即达终态）。
   */
  private async cascadeDeletedSessionContent(sessionId: string, filePath: string, cwd: string, skipIfMainFileMissing: boolean): Promise<void> {
    await cascadeDeleteSessionContent(
      {
        sessionId,
        sessionFilePath: filePath,
        agentDir: getPiAgentDir(),
        sessionsRoot: getSessionsDir(),
        sessionStoreRoot: getSessionStoreDir(),
        cwd,
        skipIfMainFileMissing,
      },
      {
        trash: (path) => this.sessionStore.trash(path),
        trashSessionTree: (dirPath) => this.sessionStore.trashDirectory(dirPath),
        purgeMainSidecars: (path) => { this.purgeSessionSidecars(path) },
        reapBackgroundTasks: reapSessionBackgroundTasks,
        purgeSchedulerShard: purgeSchedulerShard,
        warn: (message) => console.warn(message),
      },
    )
  }

  /**
   * 清理 session 主文件的 pi 树内 sidecar（delete 是唯一清理点）。
   *
   * [session-store-layout-inversion D5] 职责收窄到 pi 宿主树内 6 段：原三段衍生
   * 数据 rm（toolResult 图片缓存 / 会话产物 / 粘贴附件）随**整树软删**退役——三域
   * 换根后落在 `<root>/<sid>/{image-cache,artifacts,attachments}/`（shared paths
   * 公式），由 session-content-cascade 的 trashSessionTree 一并进废纸篓，此处再删
   * 即双删且会把树内数据排除在可恢复的整树快照之外。旧布局残留不回收 = D6 显式取舍。
   *
   * active / scanned 两分支共用：原先两处各内联一份完全相同的清理序列，
   * 是 delete 圈复杂度超阈的主要来源。
   *
   * best-effort 语义：sidecar unlink 失败不阻塞主流程（孤儿 sidecar 无害，
   * 强失败会掩盖删除本身的成功）。
   */
  private purgeSessionSidecars(filePath: string): void {
    // 清理 sidecar 六后缀（词表 SSOT = SESSION_SIDECAR_EXTS，与归档搬移同源；删除失败
    // 不阻塞主流程——best-effort 同族语义）
    for (const ext of SESSION_SIDECAR_EXTS) {
      try { unlinkSync(filePath + ext) } catch { void 0 }
    }
    // 清理归一化残留 .tmp-migrate-*.jsonl（差距复审 suggestion 6，与 sidecar 同点 best-effort）
    cleanupMigrateResidues(filePath)
    // W-Runtime4：清理 session 文件头解析缓存（infra session-file-utils 的 filePath 键
    // 派生缓存，非已删的 label 影子缓存）中的 stale 条目（避免无界增长）
    this.sessionStore.invalidateMetaCache(filePath)
  }

  /**
   * scheduler 任务库分片 best-effort 清点（删除链辅助，btw 线直删与级联两处共用候选）：
   * 线 jsonl 已落盘 → 分片键取线自身 sessionId；失败仅留痕不阻断删除主链（线本体已删，
   * 残留分片仅占盘，重试删除即补清——与级联段 ⑤ 的 failed 收敛同口径）；冷线不在册
   * （session meta 取不到真值）→ cwd 缺失，分片路径不可推导，按 skipped 留痕不猜路径。
   * 独立成方法 = best-effort 降级细节不掺入 delete 主链控制流（复杂度门禁同步受益）。
   */
  private purgeSchedulerShardForDeletedSession(sessionId: string, session: IManagedSessionRecord | undefined): void {
    if (session === undefined || session.cwd === undefined) {
      console.warn(`[session-lifecycle] scheduler task-store shard purge skipped for btw line ${sessionId}: cwd unavailable (cold line not in registry)`)
      return
    }
    try {
      purgeSchedulerShard(getPiAgentDir(), session.cwd, sessionId)
    } catch (e: unknown) {
      // best-effort：分片清理失败不阻断删除主链——线本体已删，残留分片仅占盘无害，
      // 重试删除即补清（降级语义见方法 JSDoc），留痕后放行
      console.warn(`[session-lifecycle] scheduler task-store shard purge failed for btw line ${sessionId} (residual shard only occupies disk; retry the delete to clear it): ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /**
   * 删除会话（D5 删除链四段，2026-10-17 收敛）：
   *   ① 收殓——cascade 内 await reapBackgroundTasks（杀在途后台进程 + 写 orphaned
   *      终态），先于一切删除动作；
   *   ② tombstone 登记——本方法两分支内 clearRemovedSessionDataForDelete（插件 KV
   *      迟到写守卫），先于③（域 4 文件已入树）；
   *   ③ 整树 trash——cascade 内 trashSessionTree（`<root>/<sid>/` 目录级软删，全部
   *      session 维度衍生数据随树进废纸篓）；
   *   ④ pi sidecar 清理——cascade 内 purgeMainSidecars 回调 purgeSessionSidecars
   *      （pi 宿主树内 6 段硬删；主 jsonl 走文件级 trash）。
   * 段间顺序与失败语义的权威在 session-content-cascade.ts 文件头。
   */
  async delete(sessionId: string): Promise<void> {
    // [U8 生成中拒绝门] 与归档门同款（archive-service 门 1）：isGenerating = turn ∈
    // {dispatching, generating}（不含 settling——settling 定稿 entry 已落盘，杀 pi 无内容
    // 损失），判定读口与归档门同源（[chat-flow-consistency D1] 派生布尔读口迁移 =
    // isGeneratingTurn(occupancy.turn)，唯一权威 = applySessionOccupancyTransition 原语）。
    // 杀 pi 会丢尾部未落盘 entry；不采用自动 abort
    // （删除语义 = 数据全弃，显式拒绝 + 可操作文案优于静默多步编排）。位置 = 在册判定
    // 之前、disposeForDelete 之后：门拒绝时不留 userStopped 清理副作用，btw 分支在门后
    // 不受影响（虚拟线无独立 pi 生成态语义，isGenerating 读不到 → 门短路放行）。
    if (isGeneratingTurn(this.get(sessionId)?.occupancy?.turn)) {
      throw errorWithCode(
        `会话正在生成中，无法删除；请先停止生成或等待完成 (sessionId=${sessionId})`,
        'delete_generating',
      )
    }
    // [workflow 域重做 B6] 运行中 workflow run 拒绝门（设计 §10「删除会话（存在 live writer）
    // → 拒绝并提示（先停 run）」）：新域 run log 磁盘事实源（status==='running' 且 owner
    // 非 dead）。与生成中门同位（先于一切删除副作用）。
    const blockingRuns = listBlockingWorkflowRuns(sessionId, getDataDir())
    if (blockingRuns.length > 0) {
      const runIds = blockingRuns.map((r) => r.runId).join(', ')
      throw errorWithCode(
        `会话存在运行中的 workflow run，无法删除；请先停止 run（/workflows stop <runId>）后重试 (sessionId=${sessionId}, runs=${runIds})`,
        'delete_workflow_running',
      )
    }
    // D4 清理路径：delete = 彻底删除，userStopped 标记随 session 一起清理（收敛环定时器
    // 一并停——active 分支的 removeSessionEntry 只停环不清标记，本调用补齐标记清理）。
    // 两分支共用（非 active 分支不经过 removeSessionEntry 也必须清）。
    userStoppedGate.disposeForDelete(sessionId)
    // 在册先行只读判定（hasDestroySink 判据，见 fireDeathDisposition 处登记）：抑制标只能
    // 立在随后必经 removeSessionEntry 销毁回调的处置上——判据 = session 是否在册：scanned /
    // 未找到 throw 不在册无消费点，无差别立标 = stale id 无界滞留（审查 unreasonable#3；
    //「delete 失败提前 throw」同型滞留由本判定收口：not-found throw 天然不立标）；btw 活线
    // 在册（onLineTerminated → removeSessionEntry 同样消费标）、冷线不在册且终结扇出早退，
    // 均按在册判据如实取值。
    // btwOps 本地 const 捕获：供 isBtwLine 别名判定在 if 处收窄（模块级 let 不走别名收窄）。
    // W4a：判别器 = registry 成员查询（btwOps.getLine，键 = 线 session id = piSessionId）——
    // 旧 isBtwVirtualId 前缀判别对 piId 形态恒 false，随键切换同批替换（设计 §3.3.6 迁移表）。
    const btwOps = btwCascadeOps
    const isBtwLine = btwOps !== null && btwOps.getLine(sessionId) !== undefined
    const session = this.get(sessionId)
    // [notify-once D5] 死亡汇聚点立 latch（先于任何杀进程/文件处置，覆盖 active 与
    // scanned 两分支——检查点①：pm.destroySession 之前）：'delete' 发声销账 + clearSession，
    // 随后 active 分支的 pm.destroySession 即便漏出 exit 事件也查无记录（'deleted' 必胜出）。
    // 发声两分支恒执行（检查点①语义不动）；抑制标仅在册立——主会话在册分支 destroySession
    //（内部全 catch）与 removeSessionEntry（步隔离扇出）均不抛，btw 活线分支的销毁回调
    //（closeLine → onLineTerminated → removeSessionEntry）被 fireLineTerminated 步隔离，
    // 标必被销毁回调消费。唯一例外 = adapter.detach 抛错，两形态落点不同：主会话在 delete
    // 主链直接传播（删除整体失败）；btw 活线在 onLineTerminated 内先于 removeSessionEntry
    // 发生、被 fireLineTerminated 捕获（删除不整体失败但销毁回调被跳过）——两形态标滞留
    // 同为单条 bounded，净风险不变。
    fireDeathDisposition(sessionId, 'delete', { hasDestroySink: session !== undefined })
    // [M4-a / btw-question D4+D9④] btw 线直删分支（下一段）：deleteByCwd 收集面「按 cwd
    // 彻底删除、与被删会话的 surface 无关」的既有不变量保留（活跃线 session id 进批内
    // cwdSessions），本分支让直删与级联/btw.remove
    // **三路收敛单入口 closeLine**——杀进程 + 注册表移除 + 线文件删除（路径限定 btw 根内）
    // 全在 btw 侧完成，不落主会话 trash/sidecar 清理面；线已不在（并发双删 / 主删级联先行 /
    // 重复调用）= 幂等 no-op 不抛——deleteByCwd 批内不得因重复处置记 failed。
    // 未注入 ops（存量测试装配）→ fall through 既有两分支，行为零变更。
    if (isBtwLine) {
      await btwOps.closeLine(sessionId, { deleteSessionFile: true })
      // 画布绑定解绑（problem-solve-canvas F1-11）：btw 线直删 = 该线 session 真删除——
      // 解绑规则唯一化（「解绑 = 仅 session 真删除」无条件覆盖 btw 线，不因直删分支
      // 早退而漏解绑）。与主删路径同一点位形态（模块级分发，纯同步 Map 摘除）。
      unbindCanvasOnSessionDeleted(sessionId)
      // scheduler 任务库分片清点（段 ⑤ 的 btw 线半边）：scheduler 是 mandatory 扩展，
      // btw 线 spawn 经 btw-line-spawn-options 装载全部扩展，线 jsonl 已落盘 → 分片键
      // 取线自身 sessionId（不走 no-session 归一），故 btw 线有自有分片、且键与 delete()
      // 入参 sessionId 同值。本分支先于级联 cwd 解析与 cascadeDeletedSessionContent
      // return，段 ⑤ 整体够不到——不在此处补清点则分片孤儿留盘（#88「可按会话回收
      // 部分已消解」对该路径不成立）。best-effort 细节（失败留痕 / 冷线 skipped）在
      // purgeSchedulerShardForDeletedSession 单点。
      this.purgeSchedulerShardForDeletedSession(sessionId, session)
      return
    }
    // [turn-boundary-index D5] 真删除专属挂点（主会话分支，active + scanned 两分支共用
    // 前置）：整树 trash（下方两分支的 cascadeDeletedSessionContent）之前取消在途索引
    // 构建 + 清内存索引 LRU。btw 直删分支已在上方 return——线的挂点在 btw closeLine 内
    // （三路删除收敛单入口覆盖），不经本调用。经 svc 可选成员转发 SessionService 的
    // historyReader 引用（不在本文件实例化 store）；未注入（存量测试 svc fake）= no-op。
    // 普通销毁路径（pi 进程退出 / 强杀 / restore 清场）不经本挂点——那四路在
    // removeSessionEntry 第 12 步走 onSessionDisposed（只清内存索引，不取消文件读取）。
    this.svc.onSessionDeleted?.(sessionId)
    // [M4-a] 级联 cwd 解析（两分支各取真值；分支抛出则级联随之跳过——btw 线目录由
    // closeAllForMain 同步软删线树（主树内 btw/ 域随整树回收），无外部补账兜底）。
    let cascadeCwd: string | undefined
    if (session) {
      cascadeCwd = session.cwd
      // D5①（session-dead-structural-fixes）：kill 路径全量日志 K5——活跃 session 被删除时
      // 其 pi 进程被杀，含调用源与信号链（仅 active 分支有 kill；非 active 分支无进程可杀）。
      console.warn(`[session-lifecycle] deleting active session, killing pi, session ${sessionId} (kill_source=delete | who: user delete session action | chain: detach -> pm destroy -> trash session file)`)
      this.detachSession(sessionId)
      await this.pm.destroySession(sessionId)
      this.svc.removeSessionEntry(sessionId)
      // B5/D5② tombstone 登记（删链第二段，先于整树软删）：插件 KV 文件域 4 已入
      // session 存储树（`<root>/<sid>/plugin-data.json`），迟到写必须在树删前被守卫
      // 丢弃——树删后（mac 目录已移出原位置）插件 worker 的迟到 set 会重建树内文件
      // 成孤儿分区。顺序约束（设计 §3.2-B5）保持：在 removeSessionEntry 之后——
      // didDestroy 投递（fire-and-forget）先行，迟到的 set/delete 由 tombstone 丢弃。
      clearRemovedSessionDataForDelete(sessionId)
      if (session.sessionFilePath) {
        await this.cascadeDeletedSessionContent(sessionId, session.sessionFilePath, session.cwd, true)
      }
    } else {
      const target = this.svc.findScannedSession(sessionId)
      if (!target) throw new Error(`Session ${sessionId} not found`)
      cascadeCwd = target.cwd
      // 与 active 分支的行为差异（既有语义，保持）：主文件不存在（扫描 stale）时仅跳过
      // 主文件 trash，收殓 + 整树软删 + 孤儿 sidecar 清理仍无条件执行——两分支差异
      // 经 cascadeDeletedSessionContent 的 skipIfMainFileMissing 显式承载（false =
      // scanned 语义），清单与顺序仍在 cascade 模块单点。
      clearRemovedSessionDataForDelete(sessionId)
      await this.cascadeDeletedSessionContent(sessionId, target.filePath, target.cwd, false)
    }
    // [M4-a / btw-question D4 消费面① + D9④ 线终结] deleteSession 级联支线：删主 →
    // 杀名下全部 btw 线进程 + 删 `btw/<encodeCwd>/<mainSid>/` 线目录（前端虚拟分区清理经
    // cleanupSessionState 的 evictVirtualKeys 腿，本处只管 runtime
    // 半边）。单入口收敛：closeAllForMain 内部逐线转调 closeLine（与 btw.remove / 批内直删
    // 同一原语），三路并发处置幂等不重复；abort 幂等 = pm.destroySession 无条目静默跳过。
    // best-effort：级联失败只 warn 不阻断主删除（P2 降级隔离）。线树回收 = closeLine
    // 内 trashDirectory 软删 `<root>/<线sid>/` 整树（u-btw 交付），主树内 `btw/` 域随
    // 主会话整树回收；删除失败已 warn 出声，残留与域 9 同口径接受（启动孤儿补账随
    // 布局反转退役，无外部兜底扫描）。
    if (btwCascadeOps && cascadeCwd !== undefined) {
      try {
        const closedLines = await btwCascadeOps.closeAllForMain(sessionId, cascadeCwd)
        // 画布绑定解绑（problem-solve-canvas F1-11）：随主删被级联真删除的名下 btw 线
        // 与主会话同一解绑规则——closeAllForMain 返回快照枚举到的线 sessionId 清单，
        // 逐线解绑（级联失败不上抛：清单拿不到时维持 best-effort 原语义，漏解绑的线
        // 绑定由活跃交集在回推派发侧排除，不留错误状态）。
        for (const lineSessionId of closedLines) {
          unbindCanvasOnSessionDeleted(lineSessionId)
        }
      } catch (e: unknown) {
        // best-effort 降级（非吞错）：走到本级联时主 session 本体已 trash/purge 完成，
        // closeAllForMain 是删后辅助腿——上抛只会让已成功的 delete 报成失败返回，还连带跳过
        // 后续扫描缓存失效（侧栏残留更久），故错误不传播。可观测性：console.warn 级留痕
        // （sessionId + 原始错误串，runtime 日志落盘可查）。本处不重试——漏删的线树
        // 残留按域 9 同口径接受（设计 D3 附注：应用内删除总是整树回收，补账原服务场景
        // 只剩「外部删除 / 删除失败残留」）。
        console.warn(`[session-lifecycle] btw cascade failed (sessionId=${sessionId}):`, toErrorMessage(e))
      }
    }
    // B5 触发面收窄（memory-leak-remediation §3.1 + §3.2-B5）：plugin sessionData（内存分区
    // + 磁盘文件）与 session 本体一同进废纸篓——trash 绑定**真删除**，active / scanned 两
    // 分支共用本点（用户删除非活跃 session 的插件数据同样随本体清理）。三条 session 存活
    // 路径刻意**不清**：pi 崩溃（session-service onSessionExit）/ forceQuit（dispatcher
    // 强杀，restore 重开历史完整）/ restore 清场（clearExistingSessionForRestore，同链随后
    // notifySessionCreated 摘碑复活）——它们随后 respawn / restore 复活同 id，插件数据必须
    // 原样存活供继续读写（tombstone 也不能打：迟到写守卫只属真删除）。
    // [D5 ②] tombstone 登记已前移至两分支的 cascade 调用之前（域 4 文件入树后必须先
    // 登记再整树软删）；此处是**文件 trash 的后置收敛**——树删先行的形态下
    // `<root>/<sid>/plugin-data.json` 多数已被整树带走，clearSession 的 existsSync
    // 守卫自然 no-op（树删失败时本段补上文件级 trash，双通道不冲突）。best-effort：
    // 清理失败只 warn，不阻断删除主流程（异步腿 rejection 在分发器内部逐实例 catch+warn）。
    try {
      clearRemovedSessionData(sessionId)
    } catch (e: unknown) {
      // best-effort 降级：清理失败仅留痕，不阻断删除主流程（B5 清理是软增强非删除前置条件）
      console.warn(`[session-lifecycle] plugin sessionData clear failed (sessionId=${sessionId}):`, e)
    }
    // 画布绑定解绑（problem-solve-canvas U2）：active / scanned 两分支共用的真删除点——
    // 与 B5 同款挂点形态（模块级分发 + delete 主链段）。纯同步 Map 摘除，无失败形态。
    unbindCanvasOnSessionDeleted(sessionId)
    // seq 高水位回收（dmg-r1-6）：真删除 = 该 session id 永不复用，MessageBus 的
    // seqHighWater 登记（removeSessionEntry 内 clearSession 写入 / 早期崩溃退出残留）随之
    // 回收——防长驻 runtime 随会话建删循环无界增长。与三条存活销毁路径（pi 崩溃 / forceQuit /
    // restore 清场，respawn·restore 同 id 复活需高水位延续，TC6c）及归档（簿记保留同 id、
    // 恢复即复活）刻意区分，故不挂 removeSessionEntry 汇聚点。btw 直删分支不经本点——
    // 线侧高水位在 onLineTerminated 终结合一挂点回收（组合根接线）。挂点在 cascade 之后：
    // 整树 trash 失败上抛时 session 仍在盘（可恢复形态），id 存续则高水位保留语义不变。
    this.registerDeps.getMessageBus()?.forgetSession(sessionId)
    // wave:perf-w26（D9-1 delete 失效点）：session 文件已 trash，目录 TTL 快照 1s 内仍含
    // 已删条目——显式失效，删除后立即从侧栏列表消失（05 文档 V5 验收）。
    this.sessionStore.invalidateScanCache()
    this.sessionStore.refreshAll()
  }

  /**
   * 批量删除指定 cwd（folder）下所有 session。
   *
   * best-effort 策略：单个 session 删除失败不中断循环，聚合 deleted/failed 返回。
   * 查询合并 active（getActiveSummaries）+ persisted（scanSessions）去重，
   * 覆盖 active 但 JSONL 未 flush 的边界场景（AGENTS.md 关键规则 #6）。
   * 不调广播——广播由 caller（session-message-handler）控制。
   *
   * cwd 匹配用字面 === ：依赖 caller 传入与 summary.cwd 一致的字符串
   *（前端 folder 删除按钮传的是 listPersistedSessions 返回的原始 cwd，不经规范化）。
   *
   * 按 cwd 彻底删除，与被删会话的 surface 无关（btw 线同属该 cwd，随批内直删分支
   * 收敛到 closeLine 单入口）：
   * folder 删除是按 cwd 的彻底清理，任何 surface 的会话都属于该 cwd。
   * [M4-a / D4] 批内 btw 连带处置：活跃 btw 线 session id 经 getActiveSummaries 进批 → 逐线走
   * delete 的 btw 直删分支（单入口 closeLine，幂等）；名下线目录由主会话的级联支线删除
   *（与 session.delete 同路径）——批内主/线任意顺序处置均不重复、不互抛（单入口幂等）。
   *
   * wave:perf-w26 修正（审查）：scanSessions 传 { force: true } 旁路目录 TTL 快照——
   * deleteByCwd 是写语义的彻底清理：走快照会漏删（TTL 窗口内刚落盘的 session 不在快照里）
   * 且误报失败（快照含已删条目时 delete 内 findScannedSession 找不到 → Session not found
   * → failed 数组 → 前端误报）。该调用点低频（用户点 folder 删除按钮），无性能顾虑。
   */
  async deleteByCwd(cwd: string): Promise<BatchDeleteResult> {
    const cwdSessions = new Set<string>()
    for (const s of this.svc.getActiveSummaries()) {
      if (s.cwd === cwd) cwdSessions.add(s.id)
    }
    for (const s of this.sessionStore.scanSessions({ force: true })) {
      if (s.cwd === cwd) cwdSessions.add(s.id)
    }
    const deleted: string[] = []
    const failed: Array<{ sessionId: string; error: string; code?: string }> = []
    for (const id of cwdSessions) {
      // DR-1：聚合删除的逐项窗口守卫——批内 this.delete(id) 在 lifecycle 内部、不经门面
      // delete（门面守卫不触发），在循环内直接登记；同 id 与并发单删二次 acquire 由守卫
      // 引用计数对称释放（SessionMutationGuard 文件头）。
      sessionMutationGuard.acquire(id)
      try {
        await this.delete(id)
        deleted.push(id)
      } catch (e) {
        // 批内幂等（M4-a 设计意图「批内主/线任意顺序处置均不重复、不互抛」）：主删级联
        // （closeAllForMain → closeLine → onLineTerminated → removeSessionEntry）先关线后，
        // 批内后续 delete(线 id) 面对「已不在册」形态。旧 isBtwVirtualId 前缀判别对该形态
        // 恒真（幂等 no-op 不抛）；W4a 成员查询判别下会落 not-found throw。判据 = 错误是
        // 「Session <id> not found」（delete 的两分支双 miss 抛点）且现已不在册（Registry +
        // 扫描面双无）= 批内已被删，记 deleted 不记 failed——与旧行为等价（force:true 扫描
        // 已排除快照陈旧假红，见上方 wave:perf-w26 修正）。其余错误（EPERM 等真实失败）
        // 照常记 failed，不吞。
        const isNotFound = e instanceof Error && e.message === `Session ${id} not found`
        const alreadyGone = isNotFound && this.get(id) === undefined && this.svc.findScannedSession(id) === undefined
        if (alreadyGone) {
          deleted.push(id)
          continue
        }
        console.warn(`[session-lifecycle] deleteByCwd: failed to delete ${id}`, toErrorMessage(e))
        // code 透传（errorWithCode 载体 = Error.code 属性，errorCodeOf 结构化提取）：门级
        // 拒绝（如 delete_generating）带码给 renderer 查本地化词条；意外错误无码，字段
        // undefined 经 JSON 序列化自然省略，wire 形态对存量消费方零变化。
        failed.push({ sessionId: id, error: toErrorMessage(e), code: errorCodeOf(e) })
      } finally {
        sessionMutationGuard.release(id)
      }
    }
    return { cwd, deleted, failed }
  }

  /** 从持久化文件恢复 session。 */
  async restoreSession(sessionId: string): Promise<SessionSummary> {
    const restoreStartedAt = Date.now()
    // D5②（session-dead-structural-fixes）：幂等短路复用——client 已活跃且未退出时直接
    // 返回现有 summary（等价 ensureActive 的既有短路分支），不再无条件清场重开。
    //
    // 背景（设计 §2.2 附带缺陷①）：restoreSession 无幂等保护——本事故中 restore #2（用户
    // 点击 dead session 的 session.restore RPC，直连本方法不经 ensureActive）把 restore #1
    // 0.6 秒前刚拉起的 pi 杀了重开（14:14:03.104 的「幽灵 exit 143」，K3 撞车实证）。
    // 短路条件取 ensureActive 同款判定（existing && !existing.exited）+ sessions Map 条目
    // 存在（toSummary 需要；缺条目 = registerSession 未完成的半截态，走全流程重开安全）。
    // 短路命中不产生 kill 日志、不重开进程（错误规格 §3.4「session.restore 短路命中」行）。
    const reused = this.reuseRestoreSessionSummary(sessionId)
    if (reused) return reused

    // 前置校验 + 旧进程清场 + cwd 解析（顺序即语义，勿调换，与拆分前同序）：
    // findScannedSession → SESSION_NOT_FOUND → model 门禁 → 旧 pi 清场（detach →
    // safeDestroy → 移 Map 条目）→ cwd 降级判定。
    const preludeT0 = Date.now()
    const target = this.resolveRestoreTarget(sessionId)
    await this.clearExistingSessionForRestore(sessionId)
    const { sessionCwd, cwdFellBack } = this.resolveRestoreCwd(target)
    const preludeMs = Date.now() - preludeT0
    const attachT0 = Date.now()
    const { client, presetId, allExtPaths, fellBackFromPresetId } = await this.attachRestoredClient(target, sessionId, sessionCwd, cwdFellBack)
    const attachMs = Date.now() - attachT0

    // U2: get_state 读回 pi 生效 model + thinkingLevel（D2 设计）。
    // switchSession 成功后 pi 已附着会话文件，get_state 返回当前生效值
    //（pi 行为锚点 = 登记 ⑩：switch_session 永久重绑读写目标，agent-session-runtime.ts:193-209 /
    // session-manager.ts:815-816）。
    // r3 校准：metaOverride 恒提供（读回成功/失败两路径同构），每字段独立走
    // 「读回值 → 扫描 meta 值 → ''」兜底链。restore 从不播种全局默认：空串经
    // registerSession 的 ?? 短路阻断 modelOverride/fallbackModelId，composer 按 D3
    // 显示占位而非假值，快照收敛自愈。
    // hydrateBindingMeta restore='none' 不覆写播种值（D1 裁决），所以兜底链在此完成不经过 hydrate。
    const metaT0 = Date.now()
    const restoreMetaOverride = await seedRestoreMetaOverride(client, sessionId, target)
    const metaMs = Date.now() - metaT0

    // M3: registerSession 失败时清理 pi 进程（与 create 同模式，收口在 registerRestoredSession）
    const regT0 = Date.now()
    const session = await this.registerRestoredSession(sessionId, client, sessionCwd, target, restoreMetaOverride, allExtPaths)
    const regMs = Date.now() - regT0
    // 恢复后兜底广播一次上下文用量（pi 从历史估算 contextUsage）。
    // 注意：此广播可能早于前端订阅新 sessionId 通道（时序竞争，见架构约定 #7），
    // 前端 useContextUsage composable 的恢复腿（每次切入视图拉 session.getContext）保证到达。
    // fire-and-forget：拉取失败不阻塞 session 恢复。
    void this.svc.fetchAndBroadcastContext(sessionId)
    // sidecar-binding-sync：restore 全量回填（矩阵 restore 列）——修复缺陷 A-1：原来只回填
    // launchPresetId，projectId/spawnSource/parentAgentSessionId/handedOffTo 不回填导致
    // 重开后归属/徽标丢失、广播回退默认项目。期望值来自 findScannedSession 全字段 meta。
    // D1 裁决：restore 列 = 'none'，modelId/thinkingLevel 不经 hydrate 回填（播种由上方 metaOverride 完成）。
    hydrateBindingMeta(session, {
      launchPresetId: presetId, // 已含 BUILTIN_PRESET_IDS.FULL 兜底的解析值（resolved-in-entry）
      projectId: target.projectId,
      spawnSource: target.spawnSource,
      parentAgentSessionId: target.parentAgentSessionId,
      handedOffTo: target.handedOffTo,
    }, 'restore')
    // F1 披露（设计 `mode-system-composer-density` §7.5 E4）：模式定义不可得
    // （fellBackFromPresetId 非空）时，本次 pi 确以 builtin:full 启动——把回落事实写到内存态，
    // 经 toSummary（buildSessionSummary 透传）随 session summary 到达 renderer，chip/声明行据此
    // 区分「已回落」（本次以全工具模式启动）与「未回落」（仅预告重启后回落）。
    // 事实只在真发生回落时置位（避免「模式刚删、会话未重启」窗口内的假陈述）；不写 sidecar——
    // 回落是「本进程本次运行」的内存态事实，进程重开未 restore 时不成立（详见 SessionSummary 字段注释）。
    if (fellBackFromPresetId !== undefined) {
      (session as ManagedSession).launchPresetFallbackTo = BUILTIN_PRESET_IDS.FULL
    }
    const restoredSummary = this.svc.toSummary(session)
    // D4（session-dead-structural-fixes）：restore-abort——返回前检测 userStopped 标记。判定
    // 保持在主流程（位置同拆分前：toSummary 之后、notifySessionCreated 之前）：无标记时本行
    // 不产生任何 await 边界，await 时序与拆分前逐点相同。标记命中 → applyRestoreAbortConvergence
    //（abort + 收敛环；失败链与「标记不在此清」的理由见该函数 docstring）。
    if (userStoppedGate.hasUserStoppedMark(sessionId)) {
      await this.applyRestoreAbortConvergence(client, sessionId)
    }
    // S3-W2：创建入口收敛点（restoreSession 路径）——session 复活进 Map，插件 didCreate 投递。
    this.svc.notifySessionCreated(restoredSummary)
    // D5：恢复耗时一行日志（典型 ~600ms；大 session 数秒——P8 观测数据源）。
    // 分段字段：prelude=扫描/清场/cwd，attach=acquire(pi 冷启动)+attach(文件附着)，
    // meta=get_state 回读，register=登记（attach 内部细分见 acquire/attach 各自一行）。
    console.log(`[session-lifecycle] restore ${sessionId} elapsed=${Date.now() - restoreStartedAt}ms (prelude=${preludeMs}ms attach=${attachMs}ms meta=${metaMs}ms register=${regMs}ms)`)
    return restoredSummary
  }

  /**
   * restore 幂等短路（D5②）：client 已活跃且未退出 + sessions Map 有该条目时，返回现有
   * summary 供 restoreSession 直接短路。
   *
   * 与拆分前逐点等价（含求值顺序）：getClient 无论命中与否都求值（首行）；命中候选才查
   * sessions Map（缺条目 = registerSession 未完成的半截态 → 返回 undefined 走全流程重开）；
   * 命中先 console.log 再 toSummary（短路命中不产生 kill 日志、不重开进程——错误规格 §3.4）。
   * 同步函数，不引入 await 边界。
   */
  private reuseRestoreSessionSummary(sessionId: string): SessionSummary | undefined {
    const existingClient = this.pm.getClient(sessionId)
    if (!existingClient || existingClient.exited) return undefined
    const active = this.get(sessionId)
    if (!active) return undefined
    console.log(`[session-lifecycle] restoreSession: client already active for ${sessionId}, short-circuiting to existing summary (D5②)`)
    return this.svc.toSummary(active)
  }

  /**
   * restore 前置校验：定位已落盘 session + model 门禁（顺序同拆分前：findScannedSession →
   * 未找到抛 SESSION_NOT_FOUND → getDefaultModel 门禁——错误优先级不可调换）。
   *
   * 文案是追加（非替换）：既有测试用 toThrow 子串匹配「Persisted session X not found」
   *（test/session-service.test.ts / test/session-pool-restoresession.test.ts），见设计文档 §7.3。
   */
  private resolveRestoreTarget(sessionId: string): ScannedSession {
    const target = this.svc.findScannedSession(sessionId)
    if (!target) {
      throw errorWithCode(
        `Persisted session ${sessionId} not found — 该会话无已保存内容（进程在首次保存前退出），请新建会话`,
        SESSION_NOT_FOUND,
      )
    }
    if (!this.configStore.getDefaultModel()) {
      throw errorWithCode('No model configured. Please configure a provider and model in Settings before restoring a session.', MODEL_NOT_CONFIGURED)
    }
    return target
  }

  /**
   * restore 清场：旧 client 仍活跃时 kill 后重开（D5①）。副作用顺序同拆分前：
   * 判定 → K3 日志 → detach → **await** safeDestroy → 移 Map 条目。
   *
   * D5①（session-dead-structural-fixes）：kill 路径全量日志 K3——旧 pi 被清场重开时
   * 必须留「谁发起、为什么」痕迹（2026-09-10 事故 14:14:03.104 exit 143 无 kill 日志
   * 排查一整晚的直接教训；K3 撞车实证：restore #2 杀掉 restore #1 刚拉起的 pi）。
   */
  private async clearExistingSessionForRestore(sessionId: string): Promise<void> {
    const existing = this.get(sessionId)
    if (!existing) return
    // [notify-once D5] 非终局杀立 'suppress' latch（先于 kill）：同 id 随即重开（restore
    // 清场），销毁回调据此静默——不产生伪造死亡通知（respawn/restore 链静默同族）。
    // hasDestroySink 恒 true：本方法仅从 active 在册发起（上方 existing 守卫），随后
    // detach → safeDestroy（内部 catch）→ removeSessionEntry 必经，标必被销毁回调消费
    //——除 adapter.detach 抛错致清场整体失败外（此时标滞留为单条 bounded，与父提交同暴露面）。
    fireDeathDisposition(sessionId, 'suppress', { hasDestroySink: true })
    console.warn(`[session-lifecycle] killing active pi before restore, session ${sessionId} (kill_source=restore_clear | who: restore request while old pi still active (session.restore RPC / ensureActive) | chain: detach -> safeDestroy old pi -> respawn + switch_session)`)
    this.detachSession(sessionId)
    await this.safeDestroy(sessionId)
    this.svc.removeSessionEntry(sessionId)
  }

  /**
   * restore spawn cwd 解析：session cwd 可能已被删除(如 worktree 清理后),降级到 home。
   *
   * W1（restore-fork-attach-fix）：cwd 死路径时两处都要兜底——spawn 侧 = 本函数返回的
   * sessionCwd 降级（cwdFellBack 标记）；会话文件 header 侧 = F3 归一化时
   * applyHeaderCwdFallback 落回原文件（归一化后 header cwd 持久化为 homedir——W11「源文件
   * header 永久保持旧 cwd」的声明已被本设计取代，登记表 §4 例外③已更新）。
   * 副作用顺序同拆分前：existsSync → 判定失败才 warn → homedir()。
   */
  private resolveRestoreCwd(target: ScannedSession): { sessionCwd: string; cwdFellBack: boolean } {
    if (existsSync(target.cwd)) return { sessionCwd: target.cwd, cwdFellBack: false }
    console.warn(`[session-lifecycle] session cwd does not exist: ${target.cwd}, falling back to home`)
    return { sessionCwd: homedir(), cwdFellBack: true }
  }

  /**
   * restore 进程获取（预热槽唯一接线点，session-cold-switch-perf §3.3-2）：优先取预热槽；
   * 槽未命中（槽空/参数签名不匹配/探活失败）回退 spawnRestoreClient 现状链（三道检查
   * 与补位时机全在槽模块内，本方法只裁决「命中与否」）。命中时先 rekey 把槽进程改挂到
   * 目标 sessionId（tee 树随迁 + exit 回调反查正确，create 路径 tempId → piSessionId
   * 同款既有语义），随后按现状链的附着段继续（attachRestoreFile 的 switchSession 对空
   * pi 进程附着 = 设计 F5 已验证形态）。fromWarmupSlot 随返回值上抛：附着失败的回退
   * 裁决（设计 §3.1 失败路径「附着失败 → 回退现状 spawn 链」）由 attachRestoredClient
   * 按此标记执行——spawn 链来源的附着失败无回退语义（已是最坏 = 现状）。
   */
  private async acquireRestoreClient(
    target: ScannedSession,
    sessionId: string,
    sessionCwd: string,
  ): Promise<{ client: IPiEngine; presetId: string; allExtPaths: string[]; fellBackFromPresetId?: string; fromWarmupSlot: boolean }> {
    const presetId = target.launchPresetId ?? BUILTIN_PRESET_IDS.FULL
    const taken = this.warmupSlot.take({ presetId, cwd: sessionCwd })
    if (taken.kind === 'hit') {
      this.pm.rekey(WARMUP_SLOT_SESSION_ID, sessionId)
      return {
        client: taken.client,
        presetId,
        allExtPaths: taken.allExtPaths,
        fellBackFromPresetId: taken.fellBackFromPresetId,
        fromWarmupSlot: true,
      }
    }
    const spawned = await this.spawnRestoreClient(target, sessionId, sessionCwd)
    return { ...spawned, fromWarmupSlot: false }
  }

  /**
   * restore 进程获取 + 附着编排（session-cold-switch-perf §3.1 失败路径）：槽命中但
   * 附着失败（探活通过、switch_session/附着断言抛错的半死形态）→ 回退现状 spawn 链
   * 重试全链（目标 3「最坏体验 = 现状，不更糟」——槽半死时体验劣化为「多等一次 spawn
   * 后成功」而非「切换失败报错」）。首次附着失败后 safeDestroy 已由 attachRestoreFile
   * 的 catch 段执行（半死槽进程清册，子进程/监听器不泄漏）；回退 spawn 再失败按原失败
   * 语义上抛（与现状 spawn 链附着失败同语义）。spawn 链来源（fromWarmupSlot=false）的
   * 附着失败无回退——已是最坏 = 现状。
   */
  private async attachRestoredClient(
    target: ScannedSession,
    sessionId: string,
    sessionCwd: string,
    cwdFellBack: boolean,
  ): Promise<{ client: IPiEngine; presetId: string; allExtPaths: string[]; fellBackFromPresetId?: string }> {
    const acquireT0 = Date.now()
    const acquired = await this.acquireRestoreClient(target, sessionId, sessionCwd)
    console.log(`[session-lifecycle] restore-timing acquire(pi 冷启动/handshake) ${Date.now() - acquireT0}ms (fromWarmupSlot=${acquired.fromWarmupSlot})`)
    const attachT0 = Date.now()
    if (!acquired.fromWarmupSlot) {
      await this.attachRestoreFile(acquired.client, target, sessionId, cwdFellBack)
      console.log(`[session-lifecycle] restore-timing attach(归一化+switchSession+断言) ${Date.now() - attachT0}ms`)
      return acquired
    }
    try {
      await this.attachRestoreFile(acquired.client, target, sessionId, cwdFellBack)
      console.log(`[session-lifecycle] restore-timing attach(归一化+switchSession+断言) ${Date.now() - attachT0}ms`)
      return acquired
    } catch (e) {
      console.warn(`[session-lifecycle] warmup slot client attach failed for ${sessionId}, falling back to spawn chain: ${toErrorMessage(e)}`)
      const respawnT0 = Date.now()
      const respawned = await this.spawnRestoreClient(target, sessionId, sessionCwd)
      console.log(`[session-lifecycle] restore-timing respawn(pi 冷启动/handshake) ${Date.now() - respawnT0}ms`)
      const attach2T0 = Date.now()
      await this.attachRestoreFile(respawned.client, target, sessionId, cwdFellBack)
      console.log(`[session-lifecycle] restore-timing attach(归一化+switchSession+断言) ${Date.now() - attach2T0}ms`)
      return respawned
    }
  }

  /**
   * restore spawn 段：preset 解析 → migrationGate 等待 → createSession（gate 等待使启动时
   * 恢复路径与 create 一致，D8-3/perf W29）。
   *
   * preset 是 launch 配置不是终态（设计文档 §4.5），restore 后仍属同一 preset，.preset.json
   * sidecar 不清理。target.launchPresetId undefined 时（历史 session 无 sidecar）用
   * 'builtin:full' 兜底（FR-10）。
   *
   * F1（设计 `mode-system-composer-density` §7.5 E4）：target.launchPresetId
   * 存在但定义不可得时，`getLaunchPresetOptions` 回落 builtin:full 并在 resolution 上附
   * `fellBackFromPresetId`——本函数原样上抛给 restoreSession 置披露位（不在此处写 summary，
   * 与 hydrateBindingMeta 回填同点）。
   */
  private async spawnRestoreClient(
    target: ScannedSession,
    sessionId: string,
    sessionCwd: string,
  ): Promise<{ client: IPiEngine; presetId: string; allExtPaths: string[]; fellBackFromPresetId?: string }> {
    const presetId = target.launchPresetId ?? BUILTIN_PRESET_IDS.FULL
    return this.spawnPresetClient(presetId, sessionId, sessionCwd)
  }

  /**
   * spawn 构造链本体（session-cold-switch-perf §3.3-5「参数签名与真实 spawn 逐项一致」
   * 的同源落点）：restore 现状 spawn 与预热槽 spawn 共用本函数，杜绝「预热简化参数」。
   *
   * 求值顺序硬约束（同拆分前，勿把 options 字面量提到 gate 之前）：getLaunchPresetOptions →
   * extensionPaths 兜底 → buildPresetClientOptions → **await migrationGate** → createSession
   *（skillPaths / systemPrompt 在 options 字面量内求值 = gate 之后）。
   */
  private async spawnPresetClient(
    presetId: string,
    sessionId: string,
    sessionCwd: string,
  ): Promise<{ client: IPiEngine; presetId: string; allExtPaths: string[]; fellBackFromPresetId?: string }> {
    const resolution = await this.svc.getLaunchPresetOptions(presetId, sessionCwd)
    const allExtPaths = resolution?.extensionPaths ?? await this.svc.getExtensionPaths(sessionCwd)
    // restore 不接收 Landing Chip override（无用户交互）。preset 的 model 是 launch 配置
    // 只在创建时生效——附着路径的模型终态由 pi 从 model_change entry 恢复（见下方
    // inheritSessionModel），presetClientOptions.model 在此处被显式清空；thinking 仍透传
    // preset（launch 档位；session 内切档由 thinking_level_change entry 承载）。
    const presetClientOptions = buildPresetClientOptions(resolution, undefined, undefined)
    await migrationGate
    const client = await this.pm.createSession(sessionId, sessionCwd, {
      skillPaths: resolution?.skillPaths ?? this.svc.getSkillPaths(sessionCwd),
      extensionPaths: allExtPaths,
      // 模式提示词两通道（设计 §7.2）——restore 用本次 resolve 的 resolution。
      systemPrompt: resolveEffectiveSystemPrompt(resolution, this.svc.getReplaceSystemPrompt()),
      appendSystemPrompt: resolveAppendSystemPrompt(resolution),
      // F1b（设计 §7.5 E4 trace 披露面）：回落事实现随 spawn 出站 env 到达 pi 子进程。
      env: buildPresetFallbackEnv(resolution),
      ...presetClientOptions,
      // P1（pi-assumption final gate V1⑤）：pi CLI --model 恒优先于 session entry 恢复
      //（main.js buildSessionOptions），restore 路径曾因全局默认兜底把 --model 拼进 spawn
      // args，用户切换过的模型在重启重开时被静默压回默认。模型终态改由 pi 从
      // model_change entry 恢复（每次创建/切换都会写该 entry，W1a 实证）。
      model: undefined,
      inheritSessionModel: true,
    })
    return { client, presetId, allExtPaths, fellBackFromPresetId: resolution?.fellBackFromPresetId }
  }

  /**
   * restore 附着段：F2/F3 归一化 → switchSession → 附着断言 → 清 .meta.json 旧 sidecar；
   * 任一失败 → **await** safeDestroy 已建进程后原样重抛（子进程/监听器不泄漏）。
   *
   * 失败语义按进程来源分轨（session-cold-switch-perf §3.1 失败路径）：spawn 链来源 =
   * 重抛（现状语义）；槽命中来源的回退（spawn 重试全链）由调用方 attachRestoredClient
   * 承载——本方法只负责清册 + 上抛，不感知来源。
   *
   * W1（restore-fork-attach-fix）F2/F3 分流：pi 的 switch_session 是「永久重绑读写目标」
   *（pi-mono session-manager.ts setSessionFile 把传入路径存为永久 sessionFile，_persist
   * 每轮 appendFileSync 该路径——文件被删后 append 按路径重建），必须直接附着 sessions
   * 目录内的正式文件。旧「拷贝 $TMPDIR → 附着 tmp → 立即 unlink」管线使 pi 终身写 tmp
   * 孤儿文件、原会话文件永不更新（P0 数据丢失），已整体删除。
   * 判定/变换逻辑抽至 normalizeInactiveSessionFileIfNeeded（renameSession 非活跃分支共用，
   * p1p4-closure W1），行为不变（F2 直附着 = 归一化判定未命中：零拷贝零改写，pi 的读写
   * 目标 = 登记路径 = 原文件）。
   *
   * W2（restore-fork-attach-fix F4）：附着必断言（I1「登记路径 ≡ pi 写路径」）——
   * get_state().sessionFile 与登记路径 resolve 归一后必须一致，不一致即 throw
   *（D3 fail loud；catch 分支 safeDestroy + rethrow 保证进程不泄漏）。W2-4：清理旧
   * sidecar 移到 switchSession 成功之后——原顺序是 switchSession 之前 unlink，若
   * switchSession 抛错，原 session 的终态 sidecar（done/stopped）已被删 → 原会话终态永久
   * 丢失。现在只在切换成功后才删，失败时保留旧终态。
   */
  private async attachRestoreFile(
    client: IPiEngine,
    target: ScannedSession,
    sessionId: string,
    cwdFellBack: boolean,
  ): Promise<void> {
    try {
      const normT0 = Date.now()
      normalizeInactiveSessionFileIfNeeded(target.filePath, cwdFellBack, this.sessionStore)
      const normMs = Date.now() - normT0
      const swT0 = Date.now()
      await client.switchSession(target.filePath)
      const swMs = Date.now() - swT0
      const asT0 = Date.now()
      await assertPiSessionFile(client, target.filePath, `restoreSession(${sessionId})`)
      console.log(`[session-lifecycle] restore-timing attach-detail normalize=${normMs}ms switchSession=${swMs}ms assert=${Date.now() - asT0}ms`)
      // R2 W6：清终态保 origin（只删 type/outcome/reason/timestamp；origin/未知键保留）。
      clearSessionOutcomeFields(target.filePath)
    } catch (e) {
      // switch_session 失败时清理已创建的资源,避免子进程/监听器泄漏
      await this.safeDestroy(sessionId)
      throw e
    }
  }

  /**
   * restore 注册段：registerSession + 失败清理（M3：registerSession 失败时清理 pi 进程，
   * 与 create 同模式）。失败原样重抛（不吞错），清理失败不掩盖原始错误（safeDestroy 自身吞错）。
   */
  private async registerRestoredSession(
    sessionId: string, client: IPiEngine, sessionCwd: string, target: ScannedSession,
    restoreMetaOverride: { modelId: string; thinkingLevel: string },
    spawnExtensionPaths: readonly string[],
  ): Promise<IManagedSessionRecord> {
    try {
      return await this.registerSession(
        sessionId, client, sessionCwd, target.name ?? basename(sessionCwd), target.filePath,
        undefined, undefined, undefined, restoreMetaOverride, spawnExtensionPaths, undefined, target.origin,
      )
    } catch (initErr) {
      await this.safeDestroy(sessionId)
      throw initErr
    }
  }

  /**
   * D4（session-dead-structural-fixes）：restore-abort——userStopped 标记命中时 `await
   * client.abort()`（对 idle pi 是无害 no-op——锚点核实 pi@1.0.0 实装：abort RPC 分支
   * `dist/modes/rpc/rpc-mode.js:327-329` → `AgentSession.abort()`（`dist/core/agent-session.js:1873-1884`，
   * abortRetry/abortCompaction/abortBranchSummary 三处可选链掐点 + agent.abort + waitForIdle）
   * → `pi-agent-core/dist/agent.js:218-220`
   * `abort() { this.activeRun?.abortController.abort(); }` 可选链——无活跃 run 时零副作用；
   * waitForIdle 对 isIdle（`agent-session.js:1038-1040`，`!_isAgentRunActive && !isCompacting`）
   * 立即返回（`:1885-1889` 早退分支）——幂等无副作用；对 session_start 钩子补投（notify
   * replay / scheduler）已起跑的 replay turn 是精准中止；锚点语义登记 PS-74）。
   * 调用方已判定标记存在（判定点与拆分前同位置），本函数不重复判定。
   *
   * 标记不在此清（ADR-0122 事件顺序契约）：标记存活期 = 旁路 turn 拦截存续期，清除只由
   * 显式意图事件驱动（显式投递 / 会话删除 / shutdown）。restore-abort 掐掉的 replay turn
   * 的 settled 边沿正是 notify-ledger 补投触发点——此处清标记会被同边沿补投击穿（R1 审查
   * 反例）；标记存续期间 interpreter 的 agent_start 挂点持续拦截旁路 turn（挂点与契约见
   * event-interpreter.ts UserStoppedGate）。显式投递（sendPrompt 等）在 dispatcher 投递前
   * 清标记放行。
   *
   * 失败链顺序同拆分前：abort 抛错 → warn → **await** forceQuitFallback → 再抛错 → warn
   *（两层 try/catch 都在本函数内，吞错边界与拆分前一致）。
   */
  private async applyRestoreAbortConvergence(client: IPiEngine, sessionId: string): Promise<void> {
    try {
      await client.abort()
    } catch (abortErr) {
      // 既有 abort 失败链收口（错误规格 §3.4）：超时/断链 → forceQuit 强杀收敛（幂等：
      // 进程已死时成功返回）。经注入的 dispatcher.forceQuit（构造注入，避免双倍 abort
      // RPC 超时等待直达强杀）。强杀失败（极端）→ 标记保留，用户再点
      // 「强制退出」即达终态（设计恢复指引）。
      console.warn(`[session-lifecycle] restore-abort failed for ${sessionId}, falling back to force-quit convergence:`, toErrorMessage(abortErr))
      try {
        await this.userStoppedOps?.forceQuitFallback?.(sessionId)
      } catch (fallbackErr) {
        // 强杀收敛吞错（降级策略）：走到此处时 abort RPC 已超时，fallback 走 forceQuitSession
        // 完整链（含自己的日志与广播），此处异常不改变收敛路径——标记保留（见上），
        // 下次 restore 重试；restore 主体不可回滚（session 已复活进 Map），向上传播只会把
        // 收敛细节泄漏成 restore 失败。极端兜底再失败的用户出口：再点「强制退出」即达终态。
        console.warn(`[session-lifecycle] restore-abort force-quit fallback also failed for ${sessionId}, mark kept for next restore:`, toErrorMessage(fallbackErr))
      }
    }
  }

  /**
   * Fork session（路径 A：runtime 读 JSONL 截断 + 新进程 switch_session）。
   *
   * 与 restoreSession 的差异：restore 切到已存在的完整文件；fork 先按 fromPiEntryId 截断
   * 源 JSONL 写新文件，再 switch_session 到截断后的文件。源 session 的 pi 进程不动。
   *
   * fork 后的新 session 独立运行（独立 pi 进程），原 session 保持不变。
   * 这符合 UI 语义（fork 到另一 panel，原 panel 继续）。
   *
   * @param srcSessionId   源 session id
   * @param fromPiEntryId  fork 点的 pi entryId（前端 Message.piEntryId）
   * @param includeFrom    true: 保留到该 entry（含）；false: 保留到该 entry 前（不含）
   * @param label          可选 session 名
   */
  async forkSession(
    srcSessionId: string,
    fromPiEntryId: string | undefined,
    includeFrom: boolean,
    label?: string,
    options?: {
      /** RPC 路径加载的 session 无 piEntryId 时，按前端消息 timestamp 匹配 fork 点（S6 随 Facade 编排迁入）。 */
      fromMessageTimestamp?: number
      /** timestamp 匹配的 role 限定（用户/助手侧消息消歧）。 */
      fromMessageRole?: string
      /**
       * Staging Mode（ADR-0056）：composer 暂存的模型覆盖，优先于源 session 当前生效值与
       * 源 preset.modelOverride（D6 继承链：staging override > 源生效值 > 源 preset > 全局默认）。
       * undefined 时 fork 继承源 session 当前生效值（不可读回落源 preset，E9）。
       */
      modelOverride?: string
      /** Staging Mode（ADR-0056）：composer 暂存的思考等级覆盖，继承链同 modelOverride（D6）。 */
      thinkingOverride?: string
    },
  ): Promise<SessionSummary> {
    // 【S6 迁入的 Facade 编排半截】wave:perf-w26（微项 12 find 合并）：整个 fork 只扫一次磁盘。
    // 原链路 resolveEntryIdByTimestamp 与本方法各自 scanSessions().find()（同 handler 两次
    // 全量扫描），合并为单次解析后贯穿使用。findScannedSession 内部 force：路径解析消费方
    //（fork 源文件定位，正确性敏感，plan M-3）。
    // model 门禁提前到函数首（r5-S2）：与 create/restore 的错误优先级一致（model 未配置时
    // 先于 source/entryId 解析失败报出，避免「先修 source 再撞 model 门禁」两段式报错）。
    if (!this.configStore.getDefaultModel()) {
      throw errorWithCode('No model configured. Please configure a provider and model in Settings before forking a session.', MODEL_NOT_CONFIGURED)
    }
    const source = this.svc.findScannedSession(srcSessionId)
    if (!source) {
      throw new Error(`fork: source session not found: ${srcSessionId}`)
    }
    const resolvedEntryId = await this.resolveForkEntryId(source, fromPiEntryId, options)

    // FR-20 parentSession fallback：源 session 可能尚未落盘（pi 延迟写入窗口，
    // 内存 active session 的 sessionFilePath=undefined）。fork 时若用未落盘的临时路径
    // 作 parentSession 会断裂血缘链，故用源 sessionId 作 fallback 键。
    // 仅当源 sessionFilePath 缺失时才传 fallbackParentId（落盘则用真实路径，更可读）。
    const sourceActive = this.get(srcSessionId)
    const fallbackParentId = sourceActive?.sessionFilePath ? undefined : srcSessionId

    // 2. 截断源 JSONL → 写新文件（parentSession 指回源文件/源 sessionId，形成父子链）
    // forkEntryId 字段写入新 header（= 截断锚点 fromPiEntryId），供后续 merge 定位 fork 点
    let forked: { filePath: string; sessionId: string }
    try {
      forked = await createForkedSessionFile(
        source.filePath,
        resolvedEntryId,
        includeFrom,
        getSessionsDir(),
        resolvedEntryId,
        fallbackParentId,
      )
    } catch (e) {
      // wave:perf-w26（D9-1，审查修正）：createForkedSessionFile 写文件半程失败时可能留下
      // 残缺 fork 文件——失效目录 TTL 缓存避免快照收录残缺条目（与 switchSession/initialize
      // 失败分支的失效对称，见下）。
      this.sessionStore.invalidateScanCache()
      throw e
    }
    const { filePath: forkedFilePath, sessionId: forkedId } = forked
    // wave:perf-w26（D9-1 fork 失效点）：fork 新文件由 runtime 直接写出（非 pi 延迟落盘），
    // 显式失效目录 TTL 缓存让下一次列表构建立即包含新 session（不依赖 active 内存合并兜底）。
    this.sessionStore.invalidateScanCache()

    // fork 继承源 session 的 preset（设计文档 §4.5）。spawn cwd / 继承绑定 / launch 参数
    // 解析细节见各 resolve helper（求值时序与提取前一致，均在 migrationGate 等待之前）。
    const sessionCwd = this.resolveForkSpawnCwd(source)
    const { forkPresetId, forkProjectId } = this.resolveForkInheritedBindings(srcSessionId, source)
    // D6（state-truth-sync C5）：源 session 当前生效 model+thinkingLevel 作为 fork 继承档
    //（插在 staging override 与源 preset 之间），读取链见 resolveForkSourceEffectiveBinding。
    const sourceEffective = this.resolveForkSourceEffectiveBinding(srcSessionId, source)
    const { forkResolution, allExtPaths, presetClientOptions } = await this.resolveForkLaunch(
      sessionCwd, forkPresetId, sourceEffective, options,
    )
    // D8-3（perf W29）：fork 同样 spawn pi——gate 等待（06 审查修正：fork 是第三处 spawn 点）。
    await migrationGate
    const client = await this.pm.createSession(forkedId, sessionCwd, {
      skillPaths: forkResolution?.skillPaths ?? this.svc.getSkillPaths(sessionCwd),
      extensionPaths: allExtPaths,
      // 模式提示词两通道（设计 §7.2）——fork 继承源 session 的 preset，用 forkResolution。
      systemPrompt: resolveEffectiveSystemPrompt(forkResolution, this.svc.getReplaceSystemPrompt()),
      appendSystemPrompt: resolveAppendSystemPrompt(forkResolution),
      // F1b（设计 §7.5 E4 trace 披露面）：fork 继承的 preset 若已悬空，回落事实现随 env 出站。
      env: buildPresetFallbackEnv(forkResolution),
      ...presetClientOptions,
    })

    // 4. switch_session 附着 fork 产物正式文件 + sidecar 写入（失败清理见 attachForkedFile）
    await this.attachForkedFile(client, srcSessionId, forkedId, forkedFilePath, forkPresetId, forkProjectId)

    // FR-2 active 路径回传血缘：parentSession + forkEntryId 透传到 IManagedSessionView，
    // toSummary 输出到 SessionSummary，前端据此渲染 fork 父子关系。
    // （registerSession 失败的孤儿清理见 registerForkedSession。）
    const session = await this.registerForkedSession(
      forkedId, client, sessionCwd, label, forkedFilePath, sourceActive, srcSessionId, resolvedEntryId, presetClientOptions, allExtPaths,
    )

    // W1 → A'：fork 显式 label（用户显式命名，语义性）持久化；当前前端恒不传 label
    //（undefined no-op），WS 协议保留该字段，传入时持久化（见 persistExplicitLabel docstring）
    await this.persistExplicitLabel(client, forkedId, label, 'forkSession')

    void this.svc.fetchAndBroadcastContext(forkedId)
    // sidecar-binding-sync：fork 选择性继承回填（矩阵 fork 列）——修复缺陷 A-2：原来只写
    // .project.json sidecar 不 patch 内存，fork 产物活跃期广播 projectId 恒 undefined、
    // 重启才恢复。spawnSource/parentAgentSessionId/handedOffTo 刻意不传（fork none 语义，
    // 与防御性 unlink .agent.json 并存）。forkProjectId 无归属时 undefined → skip → 现状等价。
    hydrateBindingMeta(session, {
      launchPresetId: forkPresetId,
      projectId: forkProjectId,
      modelId: presetClientOptions.model,
      thinkingLevel: typeof presetClientOptions.thinkingLevel === 'string' ? presetClientOptions.thinkingLevel : undefined,
    }, 'fork')
    const forkedSummary = this.svc.toSummary(session)
    // S3-W2：创建入口收敛点（forkSession 路径）——新 session 诞生，插件 didCreate 投递。
    this.svc.notifySessionCreated(forkedSummary)
    return forkedSummary
  }

  /**
   * fork 的 fork 点 entryId 解析：piEntryId 缺失（RPC 路径读取的 session）时，
   * 读 JSONL 按 timestamp + role 匹配 entryId（S6 随 Facade 编排迁入）。
   */
  private async resolveForkEntryId(
    source: ScannedSession,
    fromPiEntryId: string | undefined,
    options: ForkOptions | undefined,
  ): Promise<string> {
    let resolvedEntryId = fromPiEntryId
    if (!resolvedEntryId) {
      resolvedEntryId = await resolveEntryIdByTimestamp(
        source.filePath,
        options?.fromMessageTimestamp,
        options?.fromMessageRole,
      )
    }
    return resolvedEntryId
  }

  /**
   * fork 的 spawn cwd 兜底（existsSync 存在性判定）。
   *
   * existsSync 兜底的**spawn cwd 参数**（pi 进程工作目录）；会话文件 header.cwd 的兜底
   * 在 createForkedSessionFile 生成 newHeader 时完成（W1 F1/MF2——fork 文件是创建型
   * 新文件，生成时兜底是最早、最便宜的拦截点）。
   */
  private resolveForkSpawnCwd(source: ScannedSession): string {
    return existsSync(source.cwd) ? source.cwd : homedir()
  }

  /**
   * fork 的继承绑定解析（preset + 归属 project）。
   *
   * W-RT-5：优先读 active 源 session 的内存态 launchPresetId（pi 延迟写入窗口下
   * sidecar 未写时，内存态兜底——launchPresetId 已收编进 IManagedSessionView，直接读），
   * 再 fallback 到扫描结果的 sidecar 值（source.launchPresetId），
   * 最后兜底 'builtin:full'（FR-10，历史 session 无 sidecar）。
   *
   * fork 继承源 session 的归属 project（D14 语义修正，2026-08-04）：
   * 与 preset 同模式——active 内存态兜底（延迟写入窗口），fallback 扫描 sidecar 值。
   * 无归属（undefined）= 默认项目，不写 fork sidecar。
   */
  private resolveForkInheritedBindings(srcSessionId: string, source: ScannedSession): {
    forkPresetId: string
    forkProjectId: string | undefined
  } {
    // launchPresetId/projectId 已收编进 IManagedSessionView（照 handedOffTo 先例），
    // Registry 记录直接读，无需 as-cast。
    const active = this.get(srcSessionId)
    return {
      forkPresetId: active?.launchPresetId ?? source.launchPresetId ?? BUILTIN_PRESET_IDS.FULL,
      forkProjectId: active?.projectId ?? source.projectId,
    }
  }

  /**
   * fork 的源 session 当前生效值读取（D6 / state-truth-sync C5）：modelId + thinkingLevel 两字段
   * （model binding 家族同源两字段，字段范围刻意不含 projectId/label 等
   * ——各有既有继承通道）。
   *
   * 读取链与 resolveForkInheritedBindings 同构（W-RT-5 双源模式）：
   * 1. 活跃源读 runtime 内存实例 meta（switchModel/setThinkingLevel 的 session.modelId/
   *    thinkingLevel 直写 + ReplicatedState 收敛保证它是当前生效值）；
   * 2. pi 已退出/未恢复源回落扫描 meta 值（source 来自 findScannedSession，缓存治理 U7 起
   *    反向读 JSONL 真源，与 restore-seeding seedRestoreMetaOverride 的兜底同源）。
   *
   * 空串归一 undefined（restore 播种在源不可知时写 '' 占位，'' 传入 override 档会以
   * `'' ?? preset` 短路吞掉 preset 档）。两档皆缺（E9：源 path 上无任何模型 entry 且实例
   * 不在内存）→ undefined，调用方回落源 preset 档（现行为，不劣化）。
   *
   * [U8a 后] 原「切模 → pi 死（未 restore）→ 直接 fork」读到旧 sidecar 值的已接受代价
   * （设计 D6 / 残留风险 P4）随 sidecar 读侧退役消除——pi 切模时 model_change 已 append
   * JSONL，扫描反向读按 (mtimeMs,size) 失效重扫即得真值。
   */
  private resolveForkSourceEffectiveBinding(
    srcSessionId: string,
    source: ScannedSession,
  ): { modelId?: string; thinkingLevel?: string } {
    const active = this.get(srcSessionId) as { modelId?: string; thinkingLevel?: string } | undefined
    return {
      modelId: nonEmptyStr(active?.modelId) ?? nonEmptyStr(source.modelId),
      thinkingLevel: nonEmptyStr(active?.thinkingLevel) ?? nonEmptyStr(source.thinkingLevel),
    }
  }

  /**
   * fork 的 launch 参数解析（preset 解析 + extension 求值 + presetClientOptions 构建）。
   *
   * 继承链（D6，state-truth-sync C5）：
   * `staging override > 源 session 当前生效值 > 源 preset > 全局默认`
   * ——sourceEffective（源生效值档）经 `options?.* ?? sourceEffective.*` 插在 override 与
   * preset 之间；staging 路径（fork-ask）行为不变（override 优先）。sourceEffective 两字段
   * undefined（E9 源真值不可读）时整档跳过，回落 buildPresetClientOptions 的
   * `override > preset > 默认` 既有链（旧行为）。字段级独立走链（与 restore 播种的每字段
   * 独立兜底同构）：仅传 model override 不传 thinking 时 thinking 仍继承源生效值。
   */
  private async resolveForkLaunch(
    sessionCwd: string,
    forkPresetId: string,
    sourceEffective: { modelId?: string; thinkingLevel?: string },
    options: ForkOptions | undefined,
  ): Promise<{
    forkResolution: PresetResolution | undefined
    allExtPaths: string[]
    presetClientOptions: PresetClientOptions
  }> {
    const forkResolution = await this.svc.getLaunchPresetOptions(forkPresetId, sessionCwd)
    const allExtPaths = forkResolution?.extensionPaths ?? await this.svc.getExtensionPaths(sessionCwd)
    const presetClientOptions = buildPresetClientOptions(
      forkResolution,
      options?.modelOverride ?? sourceEffective.modelId,
      options?.thinkingOverride ?? sourceEffective.thinkingLevel,
    )
    return { forkResolution, allExtPaths, presetClientOptions }
  }

  /**
   * fork 的 switch_session 附着段（W1 直附着 + W2 附着断言 + sidecar 写入家族）。
   * 失败（L5）时清理孤儿 fork 文件（已写出但 pi 未能加载）+ 失效目录 TTL 缓存 + rethrow。
   */
  private async attachForkedFile(
    client: IPiEngine,
    srcSessionId: string,
    forkedId: string,
    forkedFilePath: string,
    forkPresetId: string,
    forkProjectId: string | undefined,
  ): Promise<void> {
    try {
      // 4. W1（restore-fork-attach-fix F1）：pi 的 switch_session 永久重绑读写目标
      //（pi-mono session-manager.ts setSessionFile 把传入路径存为永久 sessionFile，_persist
      // 每轮 appendFileSync 该路径），直接附着 sessions 目录内的 fork 产物正式文件——
      // 此后每轮对话落 forkedFilePath。旧「拷贝 $TMPDIR → 附着 tmp → 立即 unlink」管线
      // 已删（pi 终身写按路径重建的 tmp 孤儿文件，fork 后对话全部丢失）。
      // 无需 strip：fork 产物由 createForkedSessionFile 按树过滤生成（登记表 §4 ⑥ 创建型
      // 合法形态），游离的 legacy session_end 行（无 id 不在树内）天然不进产物。
      await client.switchSession(forkedFilePath)
      // W2（restore-fork-attach-fix F4）：附着必断言（I1「登记路径 ≡ pi 写路径」）——
      // 登记的 forkedFilePath 必须就是 pi 的终身写目标，不一致即 throw（D3 fail loud）。
      await assertPiSessionFile(client, forkedFilePath, `forkSession(${srcSessionId})`)
      // W2-4：清理旧 sidecar 移到 switchSession 成功之后。
      // 原顺序是 switchSession 之前 unlink，若 switchSession 抛错，session 的终态 sidecar
      //（done/stopped）已被删 → 终态永久丢失。现在只在切换成功后才删，失败时保留旧终态。
      // R2 W6：清终态保 origin；fork 目标写 fork origin（必须在清之后——写点落在清终态之后）。
      clearSessionOutcomeFields(forkedFilePath)
      persistCreatedOrigin(forkedFilePath, { kind: 'fork', sourceSessionId: srcSessionId })
      // fork 不继承 agent binding（binding 是创建时语义）——防御性清理同名残留 sidecar
      try { unlinkSync(forkedFilePath + '.agent.json') } catch { void 0 }
      // 写 preset 绑定到 forkedFilePath 的 sidecar（设计文档 §4.5）。
      // fork 继承源 preset，forkedFilePath 是新文件（已写出），existsSync 守卫会通过。
      this.sessionStore.persistPresetBinding(forkedFilePath, forkPresetId)
      // 写归属 project 到 forkedFilePath 的 sidecar（D14 语义修正）：fork 继承源归属。
      if (forkProjectId) {
        this.sessionStore.persistProjectBinding(forkedFilePath, forkProjectId)
      }
      // [缓存治理 U8a W5] model binding sidecar 写点已退役：fork 产物由
      // createForkedSessionFile 按当前分支 path 过滤生成，源上生效的 model_change /
      // assistant entry 随产物进入新文件，fork 继承经扫描反向读 JSONL 自动获得，
      // 此处不再写持久层（已知退化裁决见 cache-governance §3.3.3 边界 2/3）。
    } catch (e) {
      // L5: switchSession 失败时清理孤儿 fork 文件（已写出但 pi 未能加载）
      await this.safeDestroy(forkedId)
      await unlink(forkedFilePath).catch(() => {})
      // wave:perf-w26（D9-1）：fork 文件已删，失效目录 TTL 缓存（步骤 2 的失效到此刻的
      // 窗口内可能已被其他消费方扫进快照）。
      this.sessionStore.invalidateScanCache()
      throw e
    }
  }

  /**
   * fork 的 managed session 注册段（M3 + FR-2 血缘透传）。
   * parentSession 键与 createForkedSessionFile 写入 header 的 resolvedParentSession 一致
   *（源 sessionFilePath 落盘→用文件路径；未落盘→用源 sessionId）。
   * 失败（L5）时清理孤儿 fork 文件（已写出但 session 未进 Map）+ 失效目录 TTL 缓存 + rethrow。
   */
  private async registerForkedSession(
    forkedId: string,
    client: IPiEngine,
    sessionCwd: string,
    label: string | undefined,
    forkedFilePath: string,
    sourceActive: IManagedSessionRecord | undefined,
    srcSessionId: string,
    resolvedEntryId: string,
    presetClientOptions: PresetClientOptions,
    spawnExtensionPaths: readonly string[],
  ): Promise<IManagedSessionView> {
    const parentSessionKey = sourceActive?.sessionFilePath ?? srcSessionId
    try {
      // Staging Mode（ADR-0056）：透传 effectiveModel（presetClientOptions.model）让 fork 新 session
      // 元数据 modelId 反映实际启动模型（override > 源 preset.modelOverride）。
      return await this.registerSession(
        forkedId, client, sessionCwd, label ?? basename(sessionCwd), forkedFilePath,
        parentSessionKey, resolvedEntryId, presetClientOptions.model, undefined, spawnExtensionPaths,
        undefined, { kind: 'fork', sourceSessionId: srcSessionId },
      )
    } catch (initErr) {
      // L5: registerSession 失败时清理孤儿 fork 文件（已写出但 session 未进 Map）
      await this.safeDestroy(forkedId)
      await unlink(forkedFilePath).catch(() => {})
      // wave:perf-w26（D9-1）：同 switchSession 失败分支——孤儿文件已删，失效目录 TTL 缓存。
      this.sessionStore.invalidateScanCache()
      throw initErr
    }
  }

}
