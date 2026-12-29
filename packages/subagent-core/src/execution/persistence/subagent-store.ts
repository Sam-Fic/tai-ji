// src/execution/persistence/subagent-store.ts
//
// 子代理的统一容器 + 意图原语立面。内存只留 running 子代理；磁盘子代理从
// session.jsonl + 事件流折叠按 §3.2.4 重建单规则重建（一律 idle + stopReason 单源）。
//
// [H4 三轴拆分（2026-09-13）] 本文件保留容器职责（构造/字段/依赖注入/生命周期）+
// 意图原语立面（public 签名不变，实现转发）+ 有状态扫描编排（fileCache/dirStamp/
// 索引/孤儿恢复）；三轴实现拆至同级文件（D7 写面约束：`.state`/`.alive`/manifest
// 写函数的调用与 import 只留在本文件，轴文件经 ctx 注入，守卫零改动）：
//   - subagent-store-terminal.ts —— 终态原语轴（终态/settle/意愿动作原语实现）
//   - subagent-store-turns.ts —— 回合簿记轴（回合开始/回合末收口 + binding settle 快照）
//   - subagent-store-rebuild.ts —— 重建与投影轴（buildRecord 单规则/entry 重建/
//     manifest 投影/缓存戳类型——纯读纯投影，无写面）
//
// 职责：
//   - 持有 running 子代理（终态/回收子代理在 archive 时立即从内存移除）
//   - onChange 订阅（TUI widget/list 据此重渲）
//   - collectRecords：内存(running) ∪ 磁盘(sessions/*.jsonl 重建) ∪ 主 session entry 源
//     （[U7/B-restart] zcode 子代理专用缺员补源）∪ manifest（manifest 目录 <id>.json 补充）四源合并
//   - 提供 snapshot() 只读视图给 TUI（永不返回可变引用）
//
// ════════════════════════════════════════════════════════════════════
// [U1 / 子代理持久化收敛 §3.1] 意图级操作 API 立面（store 唯一写入口）
// ════════════════════════════════════════════════════════════════════
// 调用方说「发生了什么」，不说「写哪个文件」——文件布局知识收在本类内部。
// 迁移已完成：全部写点经本 API，旧直写路径已删除（守卫见 D7）。
//
// [state-machine-infrastructure M2] running/idle 翻边判定权威 =
// execution/domain/subagent-status-machine.ts（permanentSessionStatusMachine，
// errorPolicy:'result'——表外拒绝经 Impl 转 return false 保形）。本立面转发的
// 全部翻边写点 Impl 已改走机器判定；机器管辖外原语（不写 status 的持久化收尾/
// 重建直写/endedAt 冻结门/出生构造）的排除登记见该声明文件头注释。
//
// | 意图原语 | 语义 | 内部写面 |
// |---------|------|---------|
// | register(record) | 创建入册（既有方法，意图语义补齐） | entry（best-effort）+ 缓存一致性（stat 戳自校验承接） |
// | appendEvent(id, event) | 事件追加（过程；turns 归约） | entry 变迁（best-effort） |
// | startTurn(id) | 回合开始重置（status=running + result 清除） | entry（best-effort） |
// | settleTurn(id, outcome) | 回合末收口（[two-state-convergence U4/D3] 回合结束翻边写 idle；簿记全集①-⑫见方法注释；簿记⑦ `.alive` 保留——写权声明跨回合延续，D3a；⑩⑪ [subagent-observability §3.3.3] 回合结束停因事实化（引擎原值经派生展示词进旧展示位，迁移期双写）+ rec.lastTurn 事实快照 + binding 快照（回合结束停因由 subagent-turn-ended 事件承载）；⑫ [B2] 回合结束派生 manifest 投影） | binding 快照（A-lite）+ 派生 manifest 投影（[B2]，session-reader 直读主路径数据源）+ entry + 结清发射点②（[§3.3.6] completed/failed/no_result 按回合结束事实） |
// | [collect 退役] markBatchFinalized 原语行已随 sync 批机制删除 |
// | [subagent-observability u3 退役] adoptEngineDeath 原语行已随判定事实化删除（引擎死亡走正常回合结束 error 停因，W4 死亡纳管态退役） |
// | markResumed(子代理, wasClosed) | 磁盘终态位翻回活态（acquire-first + 内存翻回 + register，单 try 域原子收敛，任一步失败响亮抛错，D3c） | `.alive` 写（writeSync）先 → 内存翻回 + register（无磁盘终态位清理——磁盘终态由事件流折叠判定，翻回由 subagent-reopened 事件表达） |
// | acquireWriteLease(sessionFile, id) | store 内部 acquire 动作（writeAliveMarker 唯一包装；spawn 侧 sessionFile 回填挂钩用，D3a 时机①，U2b 消费） | `.alive` 写（失败响亮抛错） |
//
// ── legacy 例外原语（workflow D7 例外族专用；新调用面禁用）──
// | markFinalized(子代理, reason) | closed 终态化（仅 workflow D7 例外族消费——引擎死亡走正常回合结束 error 停因，无独立死亡写点；副作用编排 abort/kill/disarm/CAS/promote 留调用方） | binding 快照（updateBinding，best-effort）→ entry/archive → 终态 manifest writeSync → `.alive` 删（`.state` 落定已退场——磁盘终态由事件流 subagent-settled 事件判定） |
// | markCancelled(record) | cancelled 终态化（仅 workflow D7 例外族 abort 路径；tombstone endedAt） | 同 markFinalized 写序（legacyTerminalWrite 共用编排，恒返回 true） |
//
// ── [永久会话模型 / u-foundation 骨架] 新意图原语（设计 subagent-permanent-session-model.md
//    §3.2.2 事件表 / §3.2.3 reopen / §3.2.5 收口动作表；签名已定，实现 U2 填肉）──
// | settleSession(record, stopReason) | 回合收口（settle：成功/失败/中断统一落 idle + stopReason；替代 markFinalized/markCancelled 的回合收口角色） | U2 定（usage 快照落 binding + manifest 投影；`.alive` 跨回合保留） |
// | markReopened(record, transcriptRef) | 带历史重开（新 transcriptRef + round 归零 + epoch+1 + stopReason=reopened，§3.2.3） | U2 定（binding 持久化 epoch/锚） |
// | settleOut(record) | close 收口写入记录（worktreeHandle 清句 + `.alive` release，§3.2.4 release 出口①） | U2 定（worktree/patch/注销编排留调用方） |
//
// ── 字段级写点全集 → 操作映射（设计 §3.1 v4 十字段逐一归口）──
//   ① status      —— 回合开始重置→startTurn；回合结束翻边 idle（U4/D3）→settleTurn；
//                    终态→markFinalized/markCancelled（内存冻结由调用方 completeLegacyClosed/
//                    trySettleLegacyClosed 先行，store 收口持久化面）
//   ② result      —— 回合开始清→startTurn；回合结束写→settleTurn(outcome)；终态→
//                    markFinalized 序言（completeLegacyClosed 冻结后随 entry/manifest 投影）
//   ③ round       —— 回合结束 +1→settleTurn
//   ④ closedReason—— 终态→markFinalized/markCancelled；回合结束清除→settleTurn（[S10]）
//   ⑤ resumable   —— 字段已退役（[U5/D4] idle 即 resumable，字段从子代理/entry
//                    契约删除，无写点）
//   ⑥ idleSince   —— 已退役（30 天空闲回收判据锚，ADR-0081；字段与写点删除）
//   ⑦ sessionFile —— 回填族（run 应答/promote）归调用方内存回填 + register/
//                    markFinalized 序言随投影持久化；acquireWriteLease 在锚点确立时
//                    声明写权（D3a 时机①）
//   ⑧ turns       —— 事件累积族→appendEvent（subagent-execution.updateFromEvent 归约）
//   ⑨ lastError   —— 回合结束失败→settleTurn failed 载荷（[u3] 经 appendErrorFact 单点——errors 只追加 + lastError 派生）
//   ⑩ error       —— 回合结束失败→settleTurn（[u3 退役] adoptEngineDeath 写点已删）
//   ⑪ stopReason  —— 回合结束写（[subagent-observability §3.3.3] 事实优先——引擎原值派生
//                    展示词 completed/failed 迁移期双写；被接管回合不写——status
//                    已翻 idle，U4/D3）→settleTurn；settle 写（中断族）→settleSession
//
// [perf] 两级读写设计（修复 /subagents 打开慢）：
//   1. 列表扫描 = light：只读文件头部 identity（readIdentityHeader，64KB）+ sidecar
//      状态矩阵，不解析 message entries。列表/补全/hasRunning 只需身份与状态，
//      586MB 级 sessions 目录的全量 JSON.parse（秒级）从列表路径上消失。
//   2. 详情 = getFullRecord(id) 懒加载：选中/单独查询时才对该文件全量重建
//      （reconstructFromFile），turns/eventLog/result 等重数据仅按需解析。
//   3. per-file 缓存 + stat 戳校验（mtime+size）：register/archive 等内存事件
//      不再整体失效缓存；任何磁盘写入（jsonl append / sidecar 覆盖）只重建对应
//      单文件，其余 N-1 个文件复用缓存（stat 校验毫秒级）。
//   4. [perf L-1] sessions-index.json（sessionsDir 兄弟位置）：identity 探测结果的
//      磁盘种子——冷启动首扫读一次（惰性装载），dirty 扫描后按 60s 节流落盘
//      （fileCache 投影，fire-and-forget）；运行期 L0/L1 语义不变，损坏/低版本
//      静默回退全扫，高版本忽略不重写。见 sessions-index.ts。
//   5. [U4c / D5 缓存降级] manifest 与 sessions-index 均为可丢缓存（权威 = 事件流
//      折叠的 subagent-settled 落定）：
//      重建双通道 = boot resume 完成后全量（rebuildIndexes，宿主 boot 钩子接线）+
//      查询面惰性（mergedRecords 对 manifest 缺员的磁盘重建子代理单点补建，每 id
//      每进程一次）；重建失败静默降级（子 session 已 GC/损坏 → 该条跳过，整回合不抛）。

import * as fs from "node:fs";
import * as path from "node:path";

import { toErrorMessage } from "../../core/error-message.ts";
import { getLogger } from "../../core/logger.ts";
// [§1.4 (b)] 条目上报通道 best-effort 执行（stale pi 抛错留痕不冒泡）。
import { bestEffortPiCall } from "../assembly/best-effort.ts";

import { snapshot as toSnapshot } from "./subagent-execution.ts";
import { SUBAGENT_EVENTS_SUFFIX, subagentEventsPath } from "./subagent-events.ts";
// [U7 / §3.2.7 统计口径] zcodeAnchorBasePath 供 zcode 锚的 binding/写权声明键派生
// （U6-D2 交接：binding 键 = 锚基底 + 扩展名，pi 锚基底 = 子 session 文件路径）；
// [身份换源第二步] scanFile 的身份/统计读侧已全部换源事件流折叠——本文件对
// .binding 只剩戳职责（写面覆盖写变 mtime，击穿缓存），读函数零调用。
import type { BindingMarker } from "./state-marker.ts";
import { BINDING_SIDECAR_EXT, writeBinding } from "./state-marker.ts";
// [B2 identity 反查回填] fork 派发不预写 sessionFile（pi fork 分支忽略 --session），
// 回合中空窗由读侧惰性反查闭合（原语与终态链序言同源共享）。
import { findSessionFileBySubagentIdentity } from "./session-file-lookup.ts";
import { getSubagentSessionDir } from "../assembly/path-encoding.ts";
import { SUBAGENT_RECORD_CUSTOM_TYPE } from "./subagent-entry.ts";
// [W1 / U2a] v2 条目构造 / v2 定界扫描 / 收编组装 / 事件载荷构造（纯函数族，
// 变化轴 = v2 条目与事件载荷构造规则）——终局写点载荷构造单源在终态原语轴。
import {
  buildAdoptedManifestProjection,
  buildAdoptedSettledEntry,
  buildAdoptedSettledEvent,
  buildEntryOnlyOrphanSettledEntry,
  collectV2EntryState,
  isNonInterruptedSettledEvidence,
  settledEntrySourceOf,
  toRegisteredEntryData,
  toSettledEntryData,
  type V2EntryState,
} from "./subagent-entry-write.ts";
// [W1 / U2a] 子代理事件文件写面接线层（fold 缓存 + 写点幂等判定 + 落盘编排）——
// 回合簿记轴承载（事件写入记录调用面主体 = TurnsCtx/TerminalCtx 注入位）。SubagentStore
// 是子代理域事件的唯一合法写者（单写者纪律，face 是容器的单点封装）。
import { SubagentEventsWriteFace } from "./subagent-store-turns.ts";
import { parentAgentSessionIdOf, writeSubagentRoleBinding } from "./agent-binding-sidecar.ts";
// [W1 / U7·D5] 统一保留维护回合入口（子代理域触发点）：同域 run-state-evidence
// 直取（barrel 面只约束壳生产消费）。
import { runRetentionMaintenanceSweep } from "./run-state-evidence.ts";
import { MANIFEST_INDENT_SPACES, materializeBoundRecordManifest, withEventsWatermark } from "./manifest-store.ts";
import type { SubagentManifest, ManifestStore } from "./manifest-store.ts";
import { INDEX_WRITE_MIN_INTERVAL_MS, loadIndex, saveIndex } from "./sessions-index.ts";
import type { SessionsIndexEntry, SessionsIndexNegativeEntry } from "./sessions-index.ts";
// [H4 三轴拆分] 重建与投影轴（subagent-store-rebuild.ts）：buildRecord 重建单规则 /
// entry 重建族 / manifest 读写投影 / 缓存戳类型——纯读纯投影纯函数（无写面，
// D7 七名写函数零 import），容器扫描与原语实现共同消费。依赖方向单向：
// store → rebuild（rebuild 不回 import store，无环）。
import {
  buildFileCacheEntry,
  buildRecord,
  collectV2EntryPairs,
  compareRecords,
  derivedManifestRecord,
  detectIdentity,
  identityFromFold,
  identityFromFoldSource,
  isFreshCache,
  manifestToSubagent,
  projectFoldToLight,
  recordToSubagent,
  sameNullableStamp,
  sameStamp,
  stateMarkerFromFold,
  statStamp,
  terminalManifestRecord,
  v2PairToRecord,
} from "./subagent-store-rebuild.ts";
import type { FileCacheEntry, FileCacheValue, FileStamps, Stamp } from "./subagent-store-rebuild.ts";
// [H4 三轴拆分] 终态原语轴（subagent-store-terminal.ts）：markFinalized/markCancelled/
// settleSession/settleOut 等终态/settle/收口动作原语实现 + binding settle 快照族——
// 经 TerminalCtx 注入本类写面（七名写函数调用字面只留在本文件，D7 守卫零改动）。
// 依赖方向单向：store → terminal → {rebuild}（terminal 不回 import store，无环）。
import { writeAtomicFileSync } from "../../shared/atomic-write.ts";
import {
  markCancelledImpl,
  markFinalizedImpl,
  markReopenedImpl,
  markResumedImpl,
  settleSessionImpl,
  settleOutImpl,
  identityBindingPayload,
} from "./subagent-store-terminal.ts";
import type { TerminalCtx } from "./subagent-store-terminal.ts";
// [H4 三轴拆分] 回合簿记轴（subagent-store-turns.ts）：appendEvent/startTurn/
// settleTurn 实现——回合过程簿记（回合开始重置/回合末收口/事件归约）。经 TurnsCtx
// 注入（子代理共享 Map + manifest/事件写面注入；binding settle 快照由 rounds 轴
// 直接 import persistSettleSnapshot——定义在 terminal 轴，H4 依赖方向允许）。
// [subagent-observability u3] adoptEngineDeath 意图原语已退役删除（写点随判定
// 事实化退役——引擎死亡走正常回合结束，见 subagent-store-turns.ts 退役注释）。
// 依赖方向单向：store → rounds → {terminal, rebuild}（不回 import store，无环）。
import {
  appendEventImpl,
  settleTurnImpl,
  startTurnImpl,
} from "./subagent-store-turns.ts";
import type { TurnsCtx, SubagentTurnWriteGate } from "./subagent-store-turns.ts";
import { reconstructFromFile } from "./session-reconstructor.ts";
import type { MemberEdgeKind } from "../domain/group-types.ts";
import type { IdentityHeaderRecon } from "./session-reconstructor.ts";
import type { SubagentClosedReason, SubagentStopReason, TranscriptRef } from "../domain/subagent-types.ts";
import type { SubagentState, ModelOverride } from "../domain/subagent-model.ts";
import type { AgentEvent, RecordSnapshot, SubagentListEvidence, SubagentView } from "../assembly/types.ts";
// [U4a / D3b (a″)] findForeignLiveInstance：孤儿恢复的活实例跳过判据——现查探针
// 替代重建时 externalInstance 缓存（pid 单判据 + self-pid 排除，比缓存更新鲜）。
import { writeAliveMarker, removeAliveMarker, findForeignLiveInstance } from "./alive-store.ts";
import { isMissingFsError } from "./fs-error.ts";
import type { SubagentTurnSettlementOutcome } from "./subagent-finalize.ts";

const logger = getLogger("subagents");

// ============================================================
// 常量
// ============================================================
// [D8 v7] manifest JSON 缩进常量单源 = manifest-store.ts（manifest 字节形态定义处，
// 本文件与 subagent-store-terminal.ts 经 import 消费——两处巧合同值的双定义已删）。

/** store 变更监听器（返回取消订阅函数）。 */
export type ChangeListener = () => void;

/** [W1 / D4] adoptInterruptedRecord 的判定结果分类。 */
export type AdoptInterruptedRecordOutcome =
  /** 已追加 subagent-settled 事件 + 补写 v2 终态条目 + 落盘 manifest。 */
  | "adopted"
  /** 双面证据任一命中（fold settled / 终态条目在）——幂等跳过。 */
  | "skippedTerminal"
  /** 活跃保护跳过（内存持有——在途实体不收编）。 */
  | "skippedActive"
  /** 坏链（fold 停在无 created 事件——事件文件损坏/残文件形态）。 */
  | "skippedNoIdentity"
  /** 空运行日志（无事件证据——从未写入记录 / 已过保留期清理 / 运行日志未接线）。 */
  | "skippedMissing";

/** status 过滤模式（collectRecords 的核心能力参数）。 */
export type StatusFilter = "running" | "all";

/** Pi ExtensionAPI 的最小子集（仅 collectRecords 跳过损坏 manifest 时上报用）。
 *  解构为局部类型，避免与 subagent-service 的 PiLike 循环依赖。 */
export type RecordStorePi = {
    appendEntry?: (customType: string, data: unknown) => void;
} | null | undefined;

// ============================================================
// SubagentStore
// ============================================================

/**
 * 子代理容器。进程单例（随 SubagentService 重建）。
 *
 * 内存只留 running 子代理——终态子代理在 archive 时立即移除，collectRecords
 * 读时从 sessions/*.jsonl 重建（[perf] light 头部扫描 + per-file 缓存）。
 *
 * 任何 mutate → notifyChange()（仅通知监听器；磁盘缓存靠 stat 戳自校验，不清空）。
 *
 * 子代理状态查询面（U10① D6）：按状态枚举 listRunning/collectRecords(statusFilter)、
 * 按 id 查询 getMutable/findLightById/getFullRecord——方法签名即导出形态，本类零改动。
 *
 * @experimental execution 运行时面（设计 docs/design/subagent-core-sink-design.md（已删，git 可追溯） §3.3 D6）：
 * 一个 minor 周期内允许签名微调，稳定后转常规 semver 承诺。
 */
/**
 * 事件目录扫描（best-effort）：目录项逐个折叠取锚字段（sessionFile → 子代理 id）并入
 * byFile。容错口径与重建链同向——目录不可读 / 文件名非法（subagentEventsPath 的 id
 * 白名单）/ 折叠内部异常一律跳过该条，不得让一个坏名把整回合扫描炸掉；无 `.events`
 * 后缀的目录项直接忽略。 */
function scanEventAnchorsInto(
  dir: string,
  face: SubagentEventsWriteFace,
  byFile: Map<string, string>,
): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return; // 目录不可读：保留上一次装载（或空），本回合折叠腿空转 → 退 binding
  }
  for (const name of names) {
    if (!name.endsWith(SUBAGENT_EVENTS_SUFFIX)) continue;
    const id = name.slice(0, -SUBAGENT_EVENTS_SUFFIX.length);
    let sessionFile: string | undefined;
    try {
      sessionFile = face.foldOf(id).anchor?.sessionFile;
    } catch {
      continue; // 非法文件名 / 折叠内部异常：跳过该条
    }
    if (sessionFile !== undefined && sessionFile !== "") byFile.set(sessionFile, id);
  }
}

export class SubagentStore {
  private readonly records = new Map<string, SubagentState>();
  /** 在途 doFinalizeRecord promise 表：覆盖 trySettleLegacyClosed 置 idle 后到终态收尾完成的窗口。 */
  private readonly inFlightFinalize = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<ChangeListener>();
  private _disposed = false;
  /** 孤儿终态恢复的已判定缓存（residual-fixes）：running 残留形态无 sidecar 锚，同进程重复调用跳过。 */
  private orphanJudged = new Set<string>();
  /** Pi handle（用于 appendEntry 上报损坏 manifest）。构造时可空，setPi() 后续注入。
   *  显式存为字段而非构造参数 readonly：setPi 需要写权限。 */
  private pi: RecordStorePi = null;

  /** [perf] per-file 缓存（key = sessionFile 绝对路径）。不再整体失效——stat 戳精准校验。
   *  值含负缓存（确认无 identity 的文件），防每回合全文 fallback 重读。 */
  private readonly fileCache = new Map<string, FileCacheValue>();
  /** record id → sessionFile 索引（getFullRecord 按 id 定位文件）。随 fileCache 同步维护。 */
  private readonly idToFile = new Map<string, string>();
  /**
   * [身份换源第一步] 事件文件面「sessionFile → record id」反查索引（fold 身份腿的
   * id 入口——折叠需要子代理 id，而子文件无 identity entry 时 id 不能从身份来）。
   *
   * 结构性入口 = 事件目录本身：文件名主名即 id，文件内锚字段（`subagent-created`
   * 事件携带 sessionFile——[bound 事件退役] 锚并进 created / turn-ended / settled）
   * 携带子会话文件路径，两者对上即「这个子文件属于哪个子代理」——不依赖 binding（绑定写点
   * 退场后本索引是身份腿的唯一 id 入口）。装载 = readdir + 折叠缓存查询（每个 id
   * 至多一次全量读，重复折叠零 IO——与 scanFile 的 stateMarkerFromFold 共用同一
   * fold 缓存），按 recordsDir mtime 惰性重建（目录项增删才变 mtime；锚写入落在
   * 文件内不触发重建，对应 mapping 由 reportSessionTransition 写入点增量维护）。
   *
   * null = 未装载；recordsDir 未接线（纯内存测试形态）时恒 null → 折叠腿空转，
   * 调用方退 binding。
   */
  private fileToSubagentId: { dirMtimeMs: number; byFile: Map<string, string> } | null = null;
  /** [perf] sessionsDir 最近一次全量扫描的 mtime（快路径判变，见 reconstructAll）。
   *  null = 未扫过 / 已 dispose。 */
  private dirStamp: { mtimeMs: number } | null = null;

  /** [perf L-1] 首扫惰性装载的磁盘索引只读映像（key = jsonl basename）。
   *  扫描尾（flushIndexAfterScan）与 readdir 失败路径释放——运行期索引不再被读（L1 接管）。 */
  private indexEntries: Map<string, SessionsIndexEntry | SessionsIndexNegativeEntry> | null = null;
  /** [perf L-1] 本回合起未落盘的探测标志：scanFile 走过探测分支即置位。发起写时消费
   *  （置 false）、写失败恢复；未写路径不清位——未落盘的探测成果跨回合携带直至真正写入。 */
  private indexDirty = false;
  /** [perf L-1] 上次成功落盘墙钟（节流基准）。0 = 从未写过 → 首扫 dirty 必写；
   *  仅成功分支推进（写失败不推进节流窗，下回合过窗重试）。 */
  private lastIndexWriteAt = 0;
  /** [perf L-1] loadIndex 高版本标志的进程级持久态：true 时本进程所有后续扫描均不
   *  落盘（防 v1/v2 last-writer-wins 覆盖振荡），直至下次 loadIndex 重新评估。 */
  private indexHigherVersion = false;

  /** [U4c / G1] manifest 惰性重建的每 id 尝试守卫（mergedRecords 高频路径防磁盘写
   *  放大：每 id 每进程至多一次；dispose/resume 随其余缓存态一并重置）。 */
  private manifestRebuildTried = new Set<string>();

  /** [U7 / B-restart store 面] 主 session 文件路径（entry 源读取锚——经
   *  recoverOrphanRecords / recoverEntryOnlyOrphans 入参记忆，subagent-access
   *  initSession 恢复段供给；undefined = 未初始化（测试/纯内存形态），entry 源空转）。 */
  private mainSessionFile: string | undefined;
  /** [U7] entry 源缓存 + stat 戳（主 session append 频繁——戳同零读复用，稳态成本
   *  1×statSync；变化重读「每 id 末条」全量行，collectLastRecordEntries 快过滤承担）。 */
  private mainEntryStamp: Stamp | null = null;
  private mainEntryCache: SubagentView[] = [];

  /**
   * [D8 v7] manifest 同步写目录（与 manifestStore 同一子代理目录，由构造方提供——
   * manifestStore.dir 私有，本类不经反射访问）。提供时终态原语（markFinalized /
   * markCancelled）走 writeAtomicFileSync 同步落盘——停机窗
   * fire-and-forget 竞态构造性消灭（disposeAllRecords 同步链全链同步段内完成）；
   * 已接线（subagent-service.ts 构造点 recordsDir）；缺省分支仅纯内存测试形态。
   */

  /**
   * [W1 / D3] 子代理事件文件接线层（`<manifestDir>/<sa-id>.events`——与 manifest
   * 同目录同主名，D3 落点裁决）。undefined（无 manifestDir 的纯内存测试形态）时
   * 事件面空转（写点跳过、收编不可用），条目面（v2 两条登记条目）独立于本字段照常经
   * pi appendEntry 通道工作（register/archive 的 face 缺省分支）。fold 缓存与写点
   * 幂等判定封装在 face 内部，容器只做薄转发。
   */
  private readonly eventStreamFace: SubagentEventsWriteFace | undefined;

  /**
   * [§3.1 settleTurn 簿记⑧] pending-notifications 回合结束注销（发射点②）的注入面。
   * store 不直接依赖 pending 注册表（「零副作用编排」边界——文件布局收口 ≠ 通知
   * 注册表依赖）；由 SubagentService 构造点注入 emitPendingUnregister 闭包（U5 收口
   * 接线），缺省 no-op（纯内存测试形态不发射）。
   */
  private pendingUnregister: ((id: string, status: string) => void) | undefined;

  /**
   * [resume 登记] 回合开始（startTurn）的 pending:register 补发（resumed 申报）。
   * 装配点 = SubagentService 构造器（setPendingResumeRegister），缺省 no-op（纯内存
   * 测试形态不发射）。发射缝选择依据见 TerminalCtx 的「resume 登记 · 设计注」——
   * 回合开始与回合结束注销同点成对，close / model-switch 冷查（不跑回合）不产生幻影登记。
   */
  private pendingResumeRegister: ((record: SubagentState) => void) | undefined;

  /**
   * [subagent-domain-redesign §6.3 M2] 组成员边沿观察者（六原语各一行发射，唯一注入点
   * ——与 setPendingUnregister / setPendingResumeRegister 同款单点注入；不挂 service 层
   * 调用点，10 处漏改风险不引入）。装配点 = SubagentService 构造器（组交付面接线），
   * 缺省 no-op（纯内存测试形态不发射）。回调自身兜错（GroupTracker.onMemberEdge 内
   * try/catch），发射侧零包装——边沿语义 = 状态已落定后的同步通知。
   */
  private memberEdgeObserver: ((record: SubagentState, edge: MemberEdgeKind) => void) | undefined;

  /**
   * [v13.1 波 7] 角色标记 sidecar 已落定集合（maybeWriteRoleBinding 的停试守卫——
   * 成功后热路径零 fs；archive 时随子代理退场清理）。
   */
  private roleBindingSettled = new Set<string>();

  /**
   * [H4 三轴拆分] 终态原语轴（subagent-store-terminal.ts）的写面通道：D7 七名写函数
   * 的调用字面与 manifest/entry 写面收口在本类（守卫白名单物理边界 = 本文件），轴
   * 实现经注入消费——注入名避开七名（persistFinalized / acquireLease 等，见
   * TerminalCtx 注释）。构造时一次性绑定（this 闭包，运行时读字段——pi 等 setPi
   * 注入的通道随调用时点取值）。
   */
  private readonly terminalCtx: TerminalCtx;

  /**
   * [H4 三轴拆分] 回合簿记轴（subagent-store-turns.ts）的通道：子代理传共享 Map
   * 引用（零拷贝）；回合结束派生 manifest 投影经 writeDerivedManifest 注入（[B2/簿记⑫]，
   * D7 写面约束——manifest 写函数调用字面只留本文件）；binding settle 快照由
   * rounds 轴直接 import persistSettleSnapshot（定义在 terminal 轴）；pending
   * 注销经 emitPendingUnregister 闭包（调用时读 this.pendingUnregister——
   * setPendingUnregister 注入后生效）。
   */
  private readonly turnsCtx: TurnsCtx;

  /**
   * sessions 目录晚绑定取值（mainSessionId 树内分区——目录绑定 session 生命周期，
   * 宿主进程 initSession 后才定位；/new /resume 换 session 后现取新目录，旧 session
   * 的记录随旧树保留、切回时重新可见）。全部消费点调用时点求值，不缓存目录串。
   */
  private readonly getSessionsDir: () => string;
  /**
   * [D8 v7] manifest 同步写目录晚绑定取值（与 getSessionsDir 同一棵 session 树）。
   * 提供时终态原语（markFinalized / markCancelled）走 writeAtomicFileSync 同步落盘
   * ——停机窗 fire-and-forget 竞态构造性消灭；已接线（subagent-service.ts 构造点）；
   * 缺省分支仅纯内存测试形态。
   */
  private readonly getManifestDir: (() => string) | undefined;

  /** sessions 目录现取（消费点统一经本方法，字段直接引用只留本方法一处）。 */
  private sessionsDir(): string {
    return this.getSessionsDir();
  }

  constructor(
    getSessionsDir: () => string,
    private readonly manifestStore?: ManifestStore,
    /** Pi 入口（注入 appendEntry 用于上报损坏 manifest）。
     *  SubagentService 构造时 this.pi 尚未注入（session_start 之前），传 undefined 兜底；
     *  后续通过 setPi() 注入（见下）。允许 null = 兼容 PiLike 字段类型。 */
    pi?: RecordStorePi,
    /** [D8 v7] manifest 同步写目录晚绑定取值（见 getManifestDir 字段注释）。 */
    getManifestDir?: () => string,
  ) {
    this.pi = pi ?? null;
    this.getSessionsDir = getSessionsDir;
    this.getManifestDir = getManifestDir;
    // [W1 / D3] 事件运行日志与 manifest 同目录接线（recordsDir = manifestDir，
    // subagent-service 构造点同语句保证不漂移）。缺省分支（纯内存测试形态）= 事件
    // 面空转，条目面独立工作（register/archive 的 face 缺省分支）。
    this.eventStreamFace =
      getManifestDir !== undefined
        ? new SubagentEventsWriteFace(getManifestDir, (customType, data) => {
          // [§1.4 (b)] best-effort：stale pi 抛错留痕不冒泡（可选链只防 null 不防
          // stale——PS-30 assertActive，登记 §1.4）。
          bestEffortPiCall(this.pi, `record event entry (${customType})`, (active) => {
            active.appendEntry?.(customType, data);
          });
        }, (rec) => {
          // [D2 决策 9] bound 落盘写面（锚定就绪守卫与写失败降级在被调函数内）——
          // 与回合结束派生投影同款「manifest 是落盘投影不是条目」语义。调用字面只留本
          // 文件（R1 豁免面），轴文件经构造参数注入消费。
          materializeBoundRecordManifest(getManifestDir(), derivedManifestRecord(recordToSubagent(rec)));
        })
        : undefined;
    // 终态轴通道绑定：写函数经箭头闭包**调用时解引用**（与原方法体内联调用同款
    // 懒访问形态——vi.mock 部分模拟 alive-store 等场景下，未触达的写面不因构造期
    // 顶层解引用而报 mock 缺 key）；容器方法经 this 闭包（pi 通道在调用时点取值，
    // setPi 后生效）。
    this.terminalCtx = {
      acquireLease: (file, marker) => writeAliveMarker(file, marker),
      releaseLease: (file) => removeAliveMarker(file),
      manifestDir: getManifestDir,
      archive: (r) => this.archive(r),
      register: (r) => this.register(r),
      reportSessionTransition: (r) => this.reportSessionTransition(r),
      writeManifestPersisted: (id, m) => this.writeManifestPersisted(id, m),
      writeTerminalManifest: (r) => this.writeTerminalManifest(r),
      // [W1 / D3] 终局事件 + v2 终态条目（settleSession 写点；archive 真终局路径同款）。
      settleViaRunLog: (r, endedAt) => {
        this.eventStreamFace?.settleViaRunLog(r, endedAt);
        this.verifyStatusProjectionAtRunLogWrite(r);
      },
      // [W1 / D3] 事件追加注入位（markReopened 的 subagent-reopened 事件）。
      appendRunLogEvent: (r, input) => {
        this.eventStreamFace?.appendRunLog(r.id, input);
        this.verifyStatusProjectionAtRunLogWrite(r);
      },
      // [② 读侧换源] fold 访问注入位（markResumed 的 resume 基线水合读事件面
      // 折叠——调用时解引用，事件面未接线（纯内存形态）返回 undefined = 水合 no-op）。
      foldOf: (id) => this.eventStreamFace?.foldOf(id),
      notifyChange: () => this.notifyChange(),
    };
    // 回合轴通道绑定：子代理共享引用；写函数调用时解引用（同上——懒访问形态）。
    this.turnsCtx = {
      records: this.records,
      // [B2 / 簿记⑫] 回合结束派生 manifest 投影——session-reader manifest 直读主路径的
      // 数据源（回合结束留内存 idle 的子代理不经任何终态/回收写点）。D7 写面约束：
      // manifest 写函数调用字面只留本文件，轴文件经 ctx 注入。
      writeDerivedManifest: (rec) => this.writeManifestPersisted(rec.id, derivedManifestRecord(recordToSubagent(rec))),
      emitPendingUnregister: (id, status) => this.pendingUnregister?.(id, status),
      // [resume 登记] 回合开始 = 该 id 重新进入运行态（resume 回合 / 续回合 / reopen 后首回合）——
      // 此处补发resume 登记与簿记⑧的回合结束注销**同点成对**（回合开始在册、回合结束注销，差集
      // 「回合在飞」期间恒计入该子代理）。闭包调用时读 this.pendingResumeRegister。
      emitPendingResumeRegister: (r) => this.pendingResumeRegister?.(r),
      reportSessionTransition: (r) => this.reportSessionTransition(r),
      // [W1 / D3] 事件追加注入位（startTurn/settleTurn 的回合粒度事件——
      // 子代理回合事件进运行日志是 D5 增量裁决：不进则 .state 仍是事实源）。
      appendRunLogEvent: (r, input) => {
        this.eventStreamFace?.appendRunLog(r.id, input);
        this.verifyStatusProjectionAtRunLogWrite(r);
      },
      notifyChange: () => this.notifyChange(),
    };
  }

  /**
   * [unified-delivery-semantics D2] 写入即派生核对：生命周期事件记录写入点（turn-started /
   * turn-ended / settled / reopened）校验内存 status 与事件流派生值一致（派生值 =
   * fold.status，唯一派生点在 subagent-events 的 applySubagentEvent）。
   *
   * 为何不覆盖 all status 写点：tryEnterRunning / resumeClosed 是尚未落事件的占用
   * 声明（claim window）——该窗口内 running 与派生 idle 的差异合法，不参与核对；
   * subagent-created 是出生构造（唯一一次，写侧同点）——判别依据见
   * subagent-status-projection 模块头。
   *
   * 不一致 = 写点漂移（代码回归）；只 error 留痕不抛——诊断面不阻断执行链，漂移
   * 事实留在日志供定位（恢复动作：同一写点同时更新 status 与生命周期事件）。
   */
  private verifyStatusProjectionAtRunLogWrite(record: SubagentState): void {
    const fold = this.eventStreamFace?.foldOf(record.id);
    if (fold === undefined || fold.status === record.status) return;
    logger.error(
      "[subagents] record status projection mismatch at run log write point — status cache drifted from the event stream",
      {
        detail: {
          id: record.id,
          status: record.status,
          foldedStatus: fold.status,
          lastEvent: fold.lastEvent?.type,
          recovery: "update record.status and the lifecycle frame at the same write point",
        },
      },
    );
  }

  /** session_start 后由 SubagentService.initSession 调，注入真实 Pi handle；session
   *  结束（service.dispose 尾部 invalidatePiBinding）传 null 作废——pi 官方契约：
   *  session 替换/重载后旧 handle 全方法抛 stale 错，dispose 后任何迟到的写面
   *  （register 的 appendEntry 等）不得触达它。设计为独立方法而非要求构造时必传——
   *  SubagentStore 在 SubagentService 构造时即建（与 sessionsDir/manifestStore 一同
   *  初始化），但 this.pi 此时尚未注入。后续构造期外的 appendEntry 上报才有意义。 */
  setPi(pi: RecordStorePi | null): void {
    this.pi = pi ?? null;
  }

  /** 注册新子代理。触发 onChange。
   *  [W1 / D1·D3] v1 全量快照 entry 停写——子代理诞生（→ running）经事件文件
   *  落 subagent-created 事件（唯一事实写）+ 主 session 一条 v2 注册条目（身份与锚点，
   *  经 pi appendEntry 通道；custom entry 不进 LLM context）。幂等：事件文件已有
   *  创建事件（resume / 重启后重注册）时跳过两面。事件面未接线（无 recordsDir 的
   *  纯内存测试形态）时条目面独立工作（无幂等面——无运行日志证据源可判）。
   *  [W1 / D5] 子代理事件文件首写 = 统一保留维护回合的子代理域触发点
   *  （record-only 会话的清理入口——run 域触发点在 pi 壳，本点只传 recordsDir）。
   *  [U5] 返回首事件落盘 promise：首事件路径落盘成功后才入内存索引——不变量
   *  「内存有 ⟺ 磁盘有创建事件」，创建事件写失败 = register 失败（调用链响亮）。
   *  冷路径（磁盘已有创建事件：resume / 重启后重注册 / 冷查重建）与纯内存形态
   *  零磁盘写入，保持同步入索引——调用链内紧随的子代理索引现读（
   *  reportSessionTransition / 回合写点的 in-memory 判定）依赖同步可见性。 */
  register(record: SubagentState): Promise<void> {
    const face = this.eventStreamFace;
    if (face === undefined) {
      // 纯内存测试形态：无磁盘事实源（无落盘语义），同步入索引。
      this.records.set(record.id, record);
      // [§1.4 (b)] best-effort：stale pi 抛错留痕不冒泡（PS-30，登记 §1.4）。
      bestEffortPiCall(this.pi, `record registered entry (${record.id})`, (active) => {
        active.appendEntry?.(SUBAGENT_RECORD_CUSTOM_TYPE, toRegisteredEntryData(record));
      });
      this.notifyChange();
      // [组边沿① register] 纯内存形态同发射（边沿语义与磁盘形态一致）。
      this.emitMemberEdge(record, "register");
      return Promise.resolve();
    }
    // 冷路径判定先于任何 await：磁盘已有创建事件 = syncCreation 幂等早退零写入，
    // 同步入索引（U5 不变量平凡成立——磁盘侧已在）。
    if (face.foldOf(record.id).identity !== undefined) {
      this.records.set(record.id, record);
      this.notifyChange();
      return Promise.resolve();
    }
    // 首事件路径：落盘成功后才入内存索引（失败原样抛出——调用方拿不到 promise
    //  resolve 即无内存登记；v2 条目 / 推送 / 缓存推进在 syncCreation 成功段内）。
    return face.syncCreation(record).then(() => {
      this.records.set(record.id, record);
      this.triggerRecordRetentionSweep();
      this.notifyChange();
      // [组边沿① register] 成员出生（subagent-domain-redesign §6.3；观察者缺省 no-op）。
      this.emitMemberEdge(record, "register");
    });
  }

  /**
   * [W1 / D5] 子代理域保留维护回合触发（子代理事件文件首写时）：fire-and-forget
   * ——不阻塞 register 返回链（U5 后 register 首事件路径返回落盘 promise，调用方可
   * await；本触发点在其成功段内执行，自身不向调用链回传错误）；维护回合内部全降级
   * 不抛，此处 catch 兜底防接线面意外。只传 recordsDir（子代理域精确
   * 锚 = manifestDir）；run 域目录锚在 pi 壳触发点（新 run 首写 / session_start
   * 兜底），core 侧无从精确推导 pi sessionDir 布局（见 RetentionMaintenanceInput
   * 的可选域说明）。
   */
  private triggerRecordRetentionSweep(): void {
    const manifestDir = this.getManifestDir?.();
    if (manifestDir === undefined) return; // 纯内存测试形态无子代理域
    runRetentionMaintenanceSweep({ recordsDir: manifestDir }).catch((err: unknown) => {
      logger.warn(
        `[subagents] record retention maintenance round failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  /**
   * 出册：子代理已被 completeLegacyClosed 设置了终态 status。
   * 立即从内存移除（终态子代理下次读时从 session.jsonl 重建）。
   * cancelled 子代理由调用方先写终态 sidecar（cancel 路径），此处只负责移除。
   *
   * [W1 / D1·D2] v1 全量快照 entry 停写。真终局（completeLegacyClosed 已冻结 endedAt）
   * 时经 settleViaRunLog 落 subagent-settled 事件 + v2 终态条目（终态冻结字段在
   * completeLegacyClosed 已就绪——与 v1「archive 即完整终态记录」同点）；事件面未接线
   * 时条目面独立工作（终态条目照常，零事件）。
   */
  archive(record: SubagentState): void {
    this.records.delete(record.id);
    this.roleBindingSettled.delete(record.id);
    if (record.endedAt !== undefined) {
      if (this.eventStreamFace !== undefined) {
        this.eventStreamFace.settleViaRunLog(record, record.endedAt);
        this.verifyStatusProjectionAtRunLogWrite(record);
      }
      // [§1.4 (b)] best-effort：stale pi 抛错留痕不冒泡（PS-30，登记 §1.4）。
      else {
        const endedAt = record.endedAt; // 闭包内收窄保持（属性访问不跨函数保留窄化）
        bestEffortPiCall(this.pi, `record settled entry (${record.id})`, (active) => {
          active.appendEntry?.(SUBAGENT_RECORD_CUSTOM_TYPE, toSettledEntryData(settledEntrySourceOf(record), endedAt));
        });
      }
    }
    this.notifyChange();
    // [组边沿⑥ archive] 内存出册（出册成员事实留在组表——组身份不随出册消失）。
    this.emitMemberEdge(record, "archived");
  }

  /**
   * 类外状态写点上报（subagent-store 内的迁移点 register/archive 已内置）。
   *
   * [W1 / D2 停写写点] 本方法原承载的 v1 全量快照 entry（engineHandle / turns
   * 过程投影——D2 明文停写面）退役：可观测面改走事件文件——锚字段随 created
   *（创建即知）与 turn-ended / settled（晚知）事件落盘；本写点只负责锚定 manifest
   * 派生视图物化（zcode 运行窗口锚定，D2 决策 9）。锚未变（高频 turns 归约后的
   * 过渡调用）时零写入。pi 未注入（session_start 前）语义不变——不阻断主流程。
   */
  reportSessionTransition(record: SubagentState): void {
    this.eventStreamFace?.syncAnchor(record);
    // [身份换源第一步] 锚定写点增量维护反查索引：锚（sessionFile）写入后反查
    // 索引需立即可用（同进程增量，见 noteFileToSubagentId）。
    this.noteFileToSubagentId(record.id, record.sessionFile);
    this.maybeWriteRoleBinding(record);
  }

  /**
   * [v13.1 波 7 前置] spawn 链角色标记 sidecar 补写（design.md「会话角色」推导视图
   * 的数据源缺口）：sessionFile 已回填且角色标记未落定时每次 transition 尝试，
   * 成功（已落盘/已确认在场）后内存停试（Set 守卫，热路径零 fs）。pi 延迟写入
   * 窗口内 JSONL 未落盘 → false → 下一 transition 自然重试（outcome 回填时点文件
   * 必在）。zcode 子代理无 sessionFile 恒 false——不标记停试，代价仅参数检查。
   */
  private maybeWriteRoleBinding(record: SubagentState): void {
    if (record.sessionFile === undefined) return;
    if (this.roleBindingSettled.has(record.id)) return;
    const parentSessionId = parentAgentSessionIdOf(record, (id) => this.records.get(id)?.sessionFile);
    if (writeSubagentRoleBinding(record, parentSessionId)) {
      this.roleBindingSettled.add(record.id);
    }
  }

  // ════════════════════════════════════════════════════════════
  // [U1 / §3.1] 意图级操作 API 立面（store 唯一写入口；映射表见模块头）
  // ════════════════════════════════════════════════════════════

  /**
   * 注入 pending-notifications 回合结束注销闭包（settleTurn 簿记⑧发射点②，见字段
   * pendingUnregister 注释）。装配点 = SubagentService 构造器（U5 收口接线）。
   */
  setPendingUnregister(fn: ((id: string, status: string) => void) | undefined): void {
    this.pendingUnregister = fn;
  }

  /**
   * 注入resume 登记闭包（startTurn 回合开始的 pending:register 补发，resumed
   * 申报——发射缝选择依据见字段注释）。
   * 装配点 = SubagentService 构造器（与 setPendingUnregister 同点、同一宿主通道）。
   */
  setPendingResumeRegister(fn: ((record: SubagentState) => void) | undefined): void {
    this.pendingResumeRegister = fn;
  }

  /**
   * [subagent-domain-redesign §6.3 M2] 注入组成员边沿观察者（六原语：register /
   * startTurn（回合重新在途）/ settleTurn（回合落定）/ settleSession（中断/收尾落定）/
   * settleOut（close 收尾）/ archive（内存出册）——各实现点一行发射）。装配点 =
   * SubagentService 构造器（与 setPending* 同点同款）。
   */
  setMemberEdgeObserver(fn: ((record: SubagentState, edge: MemberEdgeKind) => void) | undefined): void {
    this.memberEdgeObserver = fn;
  }

  /** 组边沿发射（同步单行；观察者缺省 no-op）。 */
  private emitMemberEdge(record: SubagentState, edge: MemberEdgeKind): void {
    this.memberEdgeObserver?.(record, edge);
  }

  /**
   * 意图原语：事件追加（过程记录）。turns/eventLog/totalTokens 经 subagent-execution
   * 事件归约累积（字段⑧），随后 entry 变迁上报（best-effort——过程面可丢，重建由
   * 子 session 文件承接）。调用方按事件粒度决定调用频率（高频 delta 逐事件上报会
   * 放大 entry 写面，编排粒度属调用方职责）。
   *
   * @returns false = id 不在内存（未注册/已回收）——事件丢弃并 debug 留痕。
   */
  appendEvent(id: string, event: AgentEvent): boolean {
    return appendEventImpl(id, event, this.turnsCtx);
  }

  /**
   * 意图原语：回合开始重置（字段①②⑤）。status=running + result 清除——
   * §5.4 isStreaming 公式要求 result undefined 才显示 streaming，不清则续轮流仍显示
   * waiting。归口写点：热路径回合开始与冷启动 resume 续回合（subagent-service，U3 迁移）。
   *
   * @returns false = id 不在内存（debug 留痕，无副作用）。
   */
  startTurn(id: string, gate?: SubagentTurnWriteGate): boolean {
    const started = startTurnImpl(id, this.turnsCtx, gate);
    // [组边沿② turn-started] 成员重新在途（续聊翻边——新事实经下一落定边沿进组交付）。
    if (started) {
      const record = this.records.get(id);
      if (record !== undefined) this.emitMemberEdge(record, "turn-started");
    }
    return started;
  }

  /**
   * 意图原语：回合末收口——**写 idle**（[two-state-convergence U4/D3] A-lite 桥接退役：
   * 收口权威词对齐 §3.2.2 事件表；SP-5 升级链兼容性依据见 subagent-store-turns
   * 方法头）。簿记全集（①-⑫）：
   *   ① status 写 idle；② result 按 outcome 写入（成功=content / 失败=前值??
   *      失败摘要 + lastError）；③ round+1；④ closedReason 清除（[S10]）；⑤ resumable
   *      字段已退役（[U5/D4] idle 即 resumable，无簿记动作）；⑥
   *      idleSince 已退役（30 天空闲回收判据锚，ADR-0081，无簿记动作）；⑦ **`.alive` 保留**
   *      （D3a 跨回合延续——写权声明至 release 单出口[终态原语 settleOut]，回合结束
   *      子代理随时续聊 spawn 写同一 sessionFile，删则回合后跨进程防御
   *      空窗）；⑧ pending 注销发射点②（进程已死，从活跃后代差集移除——经
   *      setPendingUnregister 注入，未注入时跳过）；⑨ reportSessionTransition（entry
   *      携带新 round 与本回合 result）；
   *      ⑩ [subagent-observability §3.3.3 停因事实化] stopReason 写引擎原值（stop/
   *      error/aborted 优先；旧引擎无停因上报回落推断值 failed/completed——迁移期
   *      回落，被接管回合不写——status 已 idle，endedAt 不写）+ rec.lastTurn 回合落定
   *      事实快照（SubagentTurnFacts：停因/失败分类/接管三态/落定回合数 turns/usage/重试计数/
   *      观察项/诊断 tee 路径——下回合开始不清）；结清发射按回合结束事实产 SettlementReason
   *      （completed/failed/cancelled/no_result，turnSettlementReasonOf——簿记⑧同点）；
   *      ⑪ [A-lite / U7] 回合结束磁盘面（锚分派对齐 settleSession：
   *      pi 腿 binding 快照 / zcode 腿锚键 binding 快照——回合结束停因由 subagent-turn-ended
   *      事件承载，正常回合结束后
   *      宿主崩溃 resume 水合 turns/tokens 不归零）；⑫ [B2] 回合结束派生 manifest 投影
   *      （writeDerivedManifest——session-reader manifest 直读主路径的数据源，
   *      idle 派生投影 = legacy "running" + executionStatus "idle"；缓存性质重复写
   *      幂等无害）。
   * worktree/通知等副作用编排留调用方。
   *
   * @param outcome 回合结束结果（kind 判别：success=content / failed=reason）
   * @returns false = id 不在内存（debug 留痕，无副作用）。
   * @throws Error 子代理终态簿记已冻结（endedAt 已设——翻活终态的调用即 bug，
   *         fail-fast，对齐 settleTurnToIdle A3 断言）。
   */
  settleTurn(id: string, outcome: SubagentTurnSettlementOutcome, gate?: SubagentTurnWriteGate): boolean {
    const settled = settleTurnImpl(id, outcome, this.turnsCtx, gate);
    // [组边沿③ turn-ended] 回合落定（idle ⟺ 无在途回合——组 due 判据的落定位）。
    if (settled) {
      const record = this.records.get(id);
      if (record !== undefined) this.emitMemberEdge(record, "turn-ended");
    }
    return settled;
  }

  /**
   * 意图原语：正常终态（含 disposeAllRecords 编排性关闭，reason=parent-*，D8 矩阵）。
   * 只吸收**持久化面**——collectPatch / worktree cleanup / pending 注销① / onFinalized
   * 钩子留调用方编排（§3.1 副作用边界）。内存终态冻结（completeLegacyClosed/
   * trySettleLegacyClosed：置 idle + closedReason/stopReason 双写）亦留调用方——状态机操作非文件布局。
   *
   * 内部写序（legacyTerminalWrite 现行形态；`.state` 落定已退场）：binding usage
   * 快照（best-effort）→ entry/archive → 终态 manifest writeSync → `.alive` 删除
   * （release 出口①）。
   *
   * 失败语义（§3.4）：落定 sidecar 退场后本编排无「先写落定失败即整体放弃」的前置
   * 失败路径，恒返回 true——binding 快照 best-effort 不阻断主流程；磁盘终态由事件流
   * subagent-settled 事件判定（错误已在 state-marker 层 error 级响亮暴露）。
   *
 * [U2 桥接期] 永久会话模型下终态概念删除，本原语保留旧持久化编排直至 U5 收口动作
 * 接线退役（正常收口归 settleSession、close 收口归 settleOut、编排性关闭归新编排）；
 * `.state` 旧格式由 U3 读侧单规则上行映射（finalized → idle + stopReason=reason）。
   *
   * @returns true = 持久化面完成（恒 true——落定 sidecar 退场后无前置失败路径）。
   * @deprecated U5 退役（归 settleSession / settleOut / 编排性关闭新编排承接）。
   */
  markFinalized(record: SubagentState, closedReason?: SubagentClosedReason): boolean {
    return markFinalizedImpl(record, closedReason, this.terminalCtx);
  }

  /**
   * 意图原语：取消终态（tombstone）。写序与失败语义同 markFinalized
   * （legacyTerminalWrite 共用编排——落定 sidecar 退场后两者持久化编排完全同形，
   * 差异仅 warn 标签；endedAt 精确结束时间随 binding 快照载荷）。
   * 归口写点：cancelBackground 终态写面（subagent-lifecycle，U2a 迁移）。
   *
   * [U2 桥接期] 新模型下 cancel = 中断当前回合回 idle（不终态化，stopReason=interrupted）
   * ——U5 意愿动作接线后本原语退役为 settleSession("interrupted") 路径。
   *
   * @deprecated U5 退役（cancel 语义归 settleSession("interrupted") + 放弃回合标记）。
   */
  markCancelled(record: SubagentState): boolean {
    return markCancelledImpl(record, this.terminalCtx);
  }

  // [collect 退役] 原 markBatchFinalized（sync 批终态统一写点——manifest 屏障 +
  // batchFinalized 落标 entry）已随批机制整体删除。
  // [subagent-observability u3] 原 adoptEngineDeath 意图原语已退役删除（W4 死亡
  // 纳管态写点随判定事实化退役——引擎死亡走正常回合结束 error 停因，纳管语义被吸收）。

  /**
   * 意图原语：磁盘终态位翻回活态（透明重生回边整体收编，D3c 规格）。
   *
   * acquire-first 顺序（单 try 域原子收敛）：写 `.alive` 写权声明（acquire）→
   * resumeClosed 内存翻回 + register——acquire 后无磁盘终态位清理（磁盘终态由
   * 事件流折叠判定，closed→活态翻回由 subagent-reopened 事件表达）——
   * 任一步失败**响亮抛错**（禁止 best-effort 吞错续跑：acquire 失败 = 双写风险敞口；
   * acquire-first 顺序保证失败时磁盘保持 closed 可读形态——读侧从事件流折叠仍读出
   * 终态，见 catch 文案）。reportTransition（entry 上报）留编排层
   * （纯投递副作用，失败不破坏状态一致性）。
   *
   * 两种接管形态统一（wasClosed 判别）：closed / running 候选接管同形（终态位清理
   * 已随落定 sidecar 退场消亡，wasClosed 不驱动磁盘动作——翻回语义由 subagent-reopened
   * 事件承载），一律 **acquire marker**（「接管即声明」——此路径不写 marker 的双写窗
   * 随归口消灭）。中间形态推演（G3 单点论证）见设计 D3c (i)(ii)(iii)：三形态无卡死态、
   * 无双写窗。
   *
   * [U7 / §3.2.6 锚分派] zcode 锚不再被「no sessionFile anchor」硬拒：写权声明的
   * 物理对象 = 会话库条目（dbPath 单库共享，双宿主开同一 dataDir 时互斥语义与 pi
   * 同构），声明键 = transcriptRef 派生锚基底（zcodeAnchorBasePath）。zcode 无 pi
   * 文件锚（binding 快照走派生锚键基底）。
   * zcode 的异进程占用探针收编到 acquire 点（cold-lookup 探针面只覆盖 sessionFile
   * 形态——findColdLookupCandidate 对无 sessionFile 候选不探）。
   *
   * [U7 / §3.2.7] resume 统计基线水合先于 acquire/register：冷 resume 链的 createSubagentState
   * 产物 turnCount/totalTokens/round/epoch 全部归零，不水合则 register/reportSessionTransition
   * 的 entry 投影以归零值 last-writer-wins 覆盖磁盘原值（GUI 快修批次⑤根因）——
   * binding 快照（settle 权威终值）恢复基线，新回合增量在其上累加（跨回合连续）。
   *
   * @param 子代理调用方重建的可变子代理（createSubagentState 产物）
   * @param wasClosed 磁盘候选是否为 closed 形态（cold-lookup 的 found.status 判定；
   *        翻回语义由 subagent-reopened 事件承载，不驱动磁盘动作）
   * @throws Error acquire 失败（含双锚皆缺——无锚点无法声明写权）；
   *         zcode 锚被异进程持有时 ReopenDeniedError（含 pid 与恢复指引）。
   */
  markResumed(record: SubagentState, wasClosed: boolean): void {
    markResumedImpl(record, wasClosed, this.terminalCtx);
  }

  /**
   * [A6 / D3a 时机①] store 内部 acquire 动作——writeAliveMarker 的唯一包装（G1 口径
   * = store 内部写面；非新意图原语）。spawn 侧 sessionFile 锚点确立（run 应答回填 /
   * 冷启动 resume 续回合）时由调用方挂钩（U2b），宿主开始往 session 文件写即声明写权。
   *
   * @throws Error 写失败原样上抛（acquire 失败 = 双写风险敞口，调用方响亮处理——
   *         禁止 best-effort 吞错续跑，D3c 失败语义）。
   */
  acquireWriteLease(sessionFile: string, subagentId: string): void {
    writeAliveMarker(sessionFile, { pid: process.pid, id: subagentId, startedAt: Date.now() });
  }

  // ════════════════════════════════════════════════════════════
  // [永久会话模型 / U2] 新意图原语（设计 subagent-permanent-session-model.md
  // §3.2.2 事件表 / §3.2.3 reopen / §3.2.5 意愿动作表；u-foundation 骨架填肉）。
  // 实现收在 store 内即满足 C-data-20 写面唯一入口约束（不外泄到类外）。
  // ════════════════════════════════════════════════════════════

  /**
   * 意图原语：回合收口（settle）。§3.2.2 事件表 settle 行——「回合完成 / 失败 / 中断
   * 收口」统一落 idle + stopReason 展示值写入；承接 markFinalized / markCancelled
   * 的回合收口角色（两旧原语 U5 退役）。**不终态化**：子代理留内存 idle（随时可接
   * 下一条 message），closedReason 不写（桥接不变量的新侧——settle 产出的 idle 不
   * 携带旧终态遗留位）。
   *
   * CAS：仅 running 可收口（对 idle 子代理重复 settle = 非法迁移，拒绝返回 false
   * + warn 留痕——与 trySettleLegacyClosed 抢锁语义同族）。
   *
   * 写序（事件流形态；`.state` 落定已退场，终局落定由事件承载）：
   *   ① usage 快照落 binding（§3.2.7 统计口径——binding 快照为基准；含 round 推进；
   *      锚分派 pi sessionFile / zcode 派生锚键）；
   *   ② subagent-settled 事件（settleViaRunLog——**先事件后派生**：manifest 落盘嵌
   *      events 水位，事件追加必须在落盘之前）；
   *   ③ manifest 派生投影（settle 非终态 → legacy "running"——session-reader 视角
   *      的活跃成员，§3.2.8 下行映射）。
   *
   * **`.alive` 跨回合保留**（§3.2.4——settle 不释放写权声明，idle 子代理随时可能
   * 续写同一 transcript）；副作用编排（进程按 idle timer 回收等）留调用方。
   * record.endedAt 不写（非终态，duration 语义保持 running 起算）。
   *
   * @param stopReason 展示值（成功/失败回合用旧值族、中断回合用 interrupted 族——
   *        值域见 types.ts SubagentStopReason；展示 + 排障，U6 起参与 isOccupied 判定）。
   * @returns true = 收口完成；false = CAS 拒绝（子代理非 running）。
   */
  settleSession(record: SubagentState, stopReason: SubagentStopReason): boolean {
    const settled = settleSessionImpl(record, stopReason, this.terminalCtx);
    // [组边沿④ settled] 中断/收尾落定（cancel=interrupted 与 restart 族不跳——
    // 组仍交付；父 fork/new 的 interrupted-by-parent 由观察者侧 skip 判据跳过）。
    if (settled) this.emitMemberEdge(record, "settled");
    return settled;
  }

  /**
   * 意图原语：带历史重开（reopen，锚失效降级路径 §3.2.3）。同 id 不换——新
   * transcriptRef（pi 新 sessionFile / zcode 新 sessionId）+ round 归零 + epoch+1 +
   * stopReason=reopened；首回合 prompt 的历史摘要注入编排留调用方（U4 reopen 降级
   * 路径接线）。触发方式：仅用户显式 message（不自动重开）。
   *
   * CAS：仅 idle 可重开（running = 一回合在飞，非法迁移拒绝）。
   *
   * epoch 持久化（跨重启单调是硬要求，丢 epoch 会被二次 reopen 击穿）：pi 锚经
   * writeBinding 在新 sessionFile 旁落盘完整 binding（新锚旁无存量 binding 可
   * merge——updateBinding 不造新，reopen 的新文件锚必须走创建入口）；
   * [U7 / U6-D2 收编] zcode 锚同款落盘（锚键基底派生，见 zcodeAnchorBasePath）。
   * 宿主闭包 reopenRecord 的 engine 分派（run-orchestration 领地，U6b 接线）只构造
   * pi 锚——zcode 腿接线前本分支经内存 idle 子代理的显式 transcriptRef 可达，写面
   * 就位即 U6b 的依赖锚点。残留 lastAbandonedTurn 不迁移（跨 epoch 自然失效，
   * §3.2.7——判定第一步以子代理当前 epoch 为基准丢弃旧世代回注）。`.alive` 写权
   * 声明迁移归调用方编排（acquireWriteLease 于新锚确立时）。
   *
   * @returns true = 重开完成；false = CAS 拒绝（子代理非 idle）。
   */
  markReopened(record: SubagentState, transcriptRef: TranscriptRef): boolean {
    return markReopenedImpl(record, transcriptRef, this.terminalCtx);
  }

  /**
   * 意图原语：用户覆盖记录写入记录（[subagent-model-switch §6.2]，setModel 编排步骤③
   * 的 chat 域持久化写点）。两面写：
   *   ① 内存子代理的 `modelOverride` 字段（readonly 身份域之外的可变意图域——经
   *      MutableRecord 映射写，先例 = conversation-continuation worktreeHandle 回填）；
   *   ② 子代理事件文件追加 `subagent-model-override` 事件（运行态唯一事实源——v2 条目
   *      registered 诞生时写 / settled 终态时写，均不覆盖运行中窗口；fold 后写覆盖
   *      语义构造性满足「至多一个覆盖值」）。事件面未接线（纯内存测试形态）时内存
   *      面单独生效（与 register/archive 缺省分支同款取舍）。
   *
   * 历史事实零触碰：本原语不改写 `record.model` 盖章值、不追加任何回写历史的事件
   * （不变量 5——覆盖是「未来意图」，model 是「该回合启动事实」，两字段并存）。
   *
   * @returns true = 记录完成；false = id 不在内存表（未注册/已回收）——调用方校验
   *          型失败路径不会到达此处（子代理由调用方从 store 取出），防御留痕。
   */
  markModelOverride(record: SubagentState, override: ModelOverride): boolean {
    const existing = this.records.get(record.id);
    if (existing === undefined || existing !== record) {
      logger.debug("[subagents] markModelOverride: record not the in-memory instance, skipping", {
        detail: { id: record.id },
      });
      return false;
    }
    type MutableRecord = { -readonly [K in keyof SubagentState]: SubagentState[K] };
    (record as MutableRecord).modelOverride = override;
    this.eventStreamFace?.appendRunLog(record.id, {
      type: "subagent-model-override",
      ref: { ...override.ref },
      ...(override.thinkingLevel !== undefined ? { thinkingLevel: override.thinkingLevel } : {}),
      setAt: override.setAt,
      ts: Date.now(),
    });
    // [顺带发现 4 / D3 缺陷五] 派生 manifest 投影随覆盖写点同步刷新（写序 = 事件先、
    // manifest 后——水位构造性新鲜）：磁盘快照在该写点不再停留陈旧值；zcode 成员的
    // manifest 兜底载体对 run 级查询（parentRunId 反查）保持新鲜可见（缺陷六可见性
    // 窗口的收窄面）。与回合结束 writeDerivedManifest 同款写面（D7：manifest 写函数调用
    // 字面只留本文件）。
    this.writeManifestPersisted(record.id, derivedManifestRecord(recordToSubagent(record)));
    this.notifyChange();
    return true;
  }

  // [H4 三轴拆分] settleSnapshotPatch / fullBindingPayload / persistSettleSnapshot
  // （binding settle 快照族，[U7 / §3.2.7] 统计单基准的写侧载荷）已迁
  // subagent-store-terminal.ts——settleTurn 经 persistSettleSnapshot import 消费。

  /**
   * 意图原语：close 收口写入记录（收口动作 §3.2.5 close 行）——会话收口的记录落定：
   * worktreeHandle 清句 + `.alive` release（§3.2.4 release 出口①——收口即放弃
   * 写权）+ manifest 投影 + entry 上报。
   *
   * 顺序约束 [写死]：收口回合 settle → 回合通知送达 → 收口写入记录 + 注销补发（收口
   * 写入记录必须在通知链之后，提前调用会丢收口回合通知）。worktree 回收（patch 落盘
   * 前移到收口点）与 pending 注销补发的编排留调用方；本原语只吸收写权声明 +
   * worktreeHandle 清句（S5 修复——收口即绑定消亡，重建守卫据 hadWorktree 触发）
   * 两写面。
   *
   * 幂等：release 对缺失 marker 静默、worktree 清句对无 handle no-op（重复 close /
   * dispose 重复调用无害）。子代理留内存 idle（收口 ≠ 内存回收——占用位不动，
   * message 随时可续聊重开）。
   *
   * session-reader 下行投影（§3.2.8）：收口写入记录子代理（idle、无 closedReason）经
   * derivedManifestRecord 投影 legacy status="running" + executionStatus="idle"
   * （两态权威词）双写。对外契约只有 running/ended 两态，旧版 session-reader 视其
   * 为活跃成员（行为变化登记：原「归入已完成分区」的 archived→closed 下行随
   * intent 概念删除退役）。
   *
   * @returns true = 收口记录写面完成（幂等，恒 true）。
   */
  settleOut(record: SubagentState): boolean {
    const settledOut = settleOutImpl(record, this.terminalCtx);
    // [组边沿⑤ settled-out] close 收尾落定（close 收口不产新事实——同指纹幂等
    // 由交付面 port 账本判重承接）。
    if (settledOut) this.emitMemberEdge(record, "settled-out");
    return settledOut;
  }

  // [H4 三轴拆分] releaseWriteLease（写权 release 锚分派）已迁 subagent-store-terminal.ts
  // （releaseWriteLeaseImpl）——settleOut 实现内部消费。

  // [H4 三轴拆分] terminalManifestRecord / legacyManifestStatusFields /
  // derivedManifestRecord（manifest 投影族）已迁
  // subagent-store-rebuild.ts（投影轴）——本类经 import 调用，投影单点语义不变。

  /**
   * [D8 v7] manifest 落盘统一通道：manifestDir 提供时 writeAtomicFileSync 同步写
   * （停机竞态构造性消灭；与 ManifestStore.writeManifest 字节形态一致——2 空格缩进
   * JSON，读侧/外部 session-reader 不感知差异）；缺省 fire-and-forget 异步写（仅纯
   * 内存测试形态）。写失败响亮（error 日志 + 用户可见 entry，对齐 writeManifestBestEffort）。
   */
  private writeManifestPersisted(id: string, manifest: SubagentManifest): void {
    const manifestDir = this.getManifestDir?.();
    if (manifestDir !== undefined) {
      try {
        // [④ 纯索引水位] 各原语写序（先追加事件后写 manifest）保证水位构造性新鲜。
        const stamped = withEventsWatermark(manifestDir, manifest);
        writeAtomicFileSync(
          path.join(manifestDir, `${id}.json`),
          JSON.stringify(stamped, null, MANIFEST_INDENT_SPACES),
        );
      } catch (err) {
        SubagentStore.reportManifestWriteFailure(id, err, this.pi);
      }
      return;
    }
    if (this.manifestStore !== undefined) {
      void this.manifestStore.writeManifest(manifest).catch((err: unknown) => {
        SubagentStore.reportManifestWriteFailure(id, err, this.pi);
      });
    }
  }

  /**
   * [W4 收敛] v2 收编子代理的终局停因查询（sweep 判据第三级同步只读面）。
   * 读收编 manifest 落盘（manifestDir/<id>.json——收编写面是同步原子写，读侧
   * 恒一致）：executionStatus==="idle" 且 stopReason 在场 = 收编终局，返回停因
   * （interrupted 族——注销条目经 mapReasonToStatus 落 aborted）；其余形态
   * （回合结束/终态原语投影无 stopReason、文件缺失、解析失败）返回 undefined，判据
   * 保守维持现状分支。manifestStore 异步写形态（纯内存测试）读不到 = undefined，
   * 与保守侧一致。v2 收编产物不在 findLightById 读取面——本方法是 sweep 对账
   * 不把收编子代理误注销为 expired 的唯一判据源。
   */
  findAdoptedStopReasonSync(id: string): string | undefined {
    const manifestDir = this.getManifestDir?.();
    if (manifestDir === undefined) return undefined;
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(manifestDir, `${id}.json`), "utf8");
    } catch {
      return undefined; // 文件缺失/不可读 = 非收编终局形态（保守）
    }
    try {
      const manifest = JSON.parse(raw) as { executionStatus?: string; stopReason?: string };
      if (manifest.executionStatus === "idle" && typeof manifest.stopReason === "string") {
        return manifest.stopReason;
      }
      return undefined;
    } catch {
      return undefined; // 解析失败 = 保守（与 sweep 判据矩阵的坏链保守侧同款）
    }
  }

  /**
   * [D8 v7] 终态 manifest 落盘（markFinalized/markCancelled 共用，投影 status 恒
   * closed）。同步性与失败语义见 writeManifestPersisted。
   */
  private writeTerminalManifest(record: SubagentState): void {
    this.writeManifestPersisted(record.id, terminalManifestRecord(record));
  }

  // ── [U4c / D5] 缓存降级重建通道 ──────────────────────────────

  /**
   * [U4c / G1] 全量重建可丢缓存（boot 通道：boot resume 完成后由宿主调用）。
   *
   * manifest 与 sessions-index 均为可丢缓存（D5）：权威 = 事件流折叠的落定，
   * 重建源 = 事件流 + entry 尽力。本方法：
   *   1. 触发全量扫描（reconstructAll）——sessions-index 的重建隐式完成于既有机制
   *      （loadIndex 空/损坏 → 探测 → dirty → saveIndex，「损坏静默回退全扫」同款
   *      先例），不另设第二条索引写路径；
   *   2. 对扫描重建出的每个子代理，manifest 缺失时补写（幂等补缺，不覆写幸存
   *      manifest——幸存者可能比重建源新鲜，覆写 = 用尽力数据降级权威快照）。
   *
   * 失败降级（D5 三要素）：单子代理重建源不可用（子 session 已 GC/损坏 → 不在
   * 扫描集）或 manifest 写失败 → debug 留痕跳过该条，整回合不抛（S5「重建照常无错
   * 误静默吞」）——缓存补缺失败不构成宿主错误。
   *
   * @returns 补写的 manifest 数（诊断/日志用）。
   */
  rebuildIndexes(): number {
    const records = this.reconstructAll(undefined);
    let rebuilt = 0;
    for (const rec of records) {
      if (this.rebuildManifestIfMissing(rec)) rebuilt++;
    }
    return rebuilt;
  }

  /**
   * [U4c / G1] 单子代理的 manifest 惰性补建（rebuildIndexes 全量回合 + mergedRecords
   * 惰性通道共用）。manifest 已存在 → 跳过；无 manifest 落点（manifestDir/manifestStore
   * 均缺省，纯内存测试形态）→ 跳过；每 id 每进程至多尝试一次（manifestRebuildTried
   * 守卫——boot 全量回合与惰性通道共享，防重复磁盘写）。写失败 debug 留痕不抛
   * （缓存面，§3.4「缓存损坏」行——无需动作）。
   *
   * @returns true = 本次实际补写。
   */
  private rebuildManifestIfMissing(rec: SubagentView): boolean {
    const manifestDir = this.getManifestDir?.();
    if (manifestDir === undefined && this.manifestStore === undefined) return false;
    if (this.manifestRebuildTried.has(rec.id)) return false;
    this.manifestRebuildTried.add(rec.id);
    if (manifestDir !== undefined) {
      const manifestPath = path.join(manifestDir, `${rec.id}.json`);
      try {
        if (fs.existsSync(manifestPath)) return false;
        // [④ 纯索引水位] 重建补写同样嵌水位（写点统一收口 withEventsWatermark）。
        writeAtomicFileSync(
          manifestPath,
          JSON.stringify(withEventsWatermark(manifestDir, derivedManifestRecord(rec)), null, MANIFEST_INDENT_SPACES),
        );
        return true;
      } catch (err) {
        logger.debug("[subagents] rebuildIndexes: manifest rebuild skipped (write failed)", {
          detail: { id: rec.id, error: err instanceof Error ? err.message : String(err) },
        });
        return false;
      }
    }
    // 缺省降级形态（manifestDir 缺省、manifestStore 在，纯内存测试形态外的测试分支）：
    // 异步写，失败同样静默降级。
    void this.manifestStore!.writeManifest(derivedManifestRecord(rec)).catch((err: unknown) => {
      logger.debug("[subagents] rebuildIndexes: manifest rebuild skipped (write failed)", {
        detail: { id: rec.id, error: err instanceof Error ? err.message : String(err) },
      });
    });
    return true;
  }

  /** manifest 写失败的双通道上报（error 日志给开发者 + entry 给用户，对齐
   *  writeManifestBestEffort 现状）。[§1.4 (b)] entry 腿 best-effort：stale pi 抛错
   *  留痕不冒泡（PS-30，登记 §1.4）。 */
  private static reportManifestWriteFailure(
    id: string,
    err: unknown,
    pi: RecordStorePi,
  ): void {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(`[subagents] manifest write failed (record=${id}): ${msg}`);
    bestEffortPiCall(pi, `manifest-write-failed entry (${id})`, (active) => {
      active.appendEntry?.("subagent:manifest-write-failed", { id, error: msg });
    });
  }

  /** 该子代理是否有未完成的 doFinalizeRecord（内存窗口内为真，完成后清除）。 */
  hasInFlightFinalize(subagentId: string): boolean {
    return this.inFlightFinalize.has(subagentId);
  }

  /** 登记在途 finalize promise，settle 时按 promise 身份删除（不误删后到的同 id 新条目）。 */
  trackInFlightFinalize(subagentId: string, promise: Promise<unknown>): void {
    this.inFlightFinalize.set(subagentId, promise);
    const cleanup = (): void => {
      if (this.inFlightFinalize.get(subagentId) === promise) this.inFlightFinalize.delete(subagentId);
    };
    void promise.then(cleanup, cleanup);
  }

  /** 按 id 查找。返回可变子代理（仅 runtime 内部用）。 */
  getMutable(id: string): SubagentState | undefined {
    const record = this.records.get(id);
    // [B2 identity 反查回填] 读取链惰性补全：fork 派发子代理无预写锚（pi fork 分支
    // 先 return、--session 被忽略——预写路径 pi 永不写），回合中空窗在此闭合。命中即
    // write-back（回填 + binding 快照 + manifest 锚定），与创建点预写链同构——
    // runtime 抽屉的磁盘派生视图（entry tail 合并投影）即见 sessionFile，回合中可读
    //（事件面锚字段随回合落定事件落盘——bound 事件已退役）。
    // 守卫 O(1)：有锚 / 非 pi 引擎 / 无分区键直接短路；write-back 后 sessionFile 有值
    // 同样短路——二次读取零扫盘。未命中保持 undefined 诚实未知（不重试不轮询；每次
    // 读取是一次独立按需探测，无后台机制）。
    if (record !== undefined) this.ensureSessionFileForPiRecord(record);
    return record;
  }

  /**
   * [B2] pi 子代理的 sessionFile 惰性反查回填（fork 空窗闭合）。
   *
   * 触发面 = getMutable（回合编排 startTurn/settleTurn 与 cancel/message 等意图原语
   * 的必经读取点——fork 子代理派发后回合边界即触发，事件驱动无轮询）。反查目录 =
   * getSubagentSessionDir(record.mainSessionId)（与创建点路径公式同源）。回填副作用
   * 链复用 sessionFile 回填族同款（acquireWriteLease 写权声明 + binding 快照 +
   * reportSessionTransition 物化锚定 manifest；事件面晚知锚随 turn-ended / settled 落盘）；
   * 终态链另有 resolveMissingSessionFile 序言（收尾 best-effort），两者同源原语互不依赖。
   */
  private ensureSessionFileForPiRecord(record: SubagentState): void {
    if (record.sessionFile !== undefined) return;
    // 引擎判据与创建点 isPiEngine 同口径：缺省 = pi（历史调用方零感知）。
    if (record.engine !== undefined && record.engine !== "pi") return;
    const mainSessionId = record.mainSessionId;
    if (mainSessionId === undefined || mainSessionId === "") return;
    const resolved = findSessionFileBySubagentIdentity(
      getSubagentSessionDir(mainSessionId),
      record.id,
    );
    if (resolved === undefined) return;
    record.sessionFile = resolved;
    // 锚点确立即声明跨进程写权（D3a 时机①同款）；绑定写 best-effort（记录侧——
    // writeBinding 原语内部容错，与 run 应答回填族的绑定面一致）。
    this.acquireWriteLease(resolved, record.id);
    writeBinding(resolved, identityBindingPayload(record));
    this.reportSessionTransition(record);
    getLogger("subagents").warn(
      `[subagents] sessionFile resolved via identity lookup (fork lazy backfill): ${resolved}`,
    );
  }

  /**
   * abort 所有 running 子代理的 controller（background 子进程 SIGTERM）。
   *
   * 仅在 SubagentService.dispose（进程退出路径）调用。不做 CAS/终态标记——dispose
   * 是终局，状态机收尾无意义；目的是让 background 子进程的 AbortSignal 触发 →
   * runSpawn 的 signal listener → child.kill("SIGTERM")，防止主进程退出后子进程成孤儿。
   *
   * sync 子代理无 controller（undefined），跳过——sync 是阻塞调用，主进程不会先于
   * sync subagent 退出（除非 SIGKILL/崩溃，此时任何清理都无效）。
   *
   * 返回被 abort 的子代理数（诊断用）。
   */
  abortRunningControllers(): number {
    let n = 0;
    for (const r of this.records.values()) {
      if (r.status === "running" && r.controller) {
        r.controller.abort();
        n++;
      }
    }
    return n;
  }

  /** 列出所有 running 子代理的只读快照（widget 计数、诊断用）。 */
  listRunning(): RecordSnapshot[] {
    return [...this.records.values()]
      .filter((r) => r.status === "running")
      .map((r) => toSnapshot(r));
  }

  /** 列出全部 running 子代理的可变引用（disposeAllRecords 级联关闭等编排消费；只读快照走 listRunning）。 */
  listRunningMutable(): SubagentState[] {
    return [...this.records.values()]
      .filter((r) => r.status === "running");
  }

  /**
   * 合并内存(running) + 磁盘(sessions/*.jsonl 重建) → SubagentView[]。
   *
   *   ╔══════════════════════════════════════════════════════════════════╗
   *   ║  1. 磁盘源：扫 sessionsDir 的 .jsonl，逐个 scanFile（[perf] 头部    ║
   *   ║     identity 轻量重建 + stat 戳缓存命中零读取）。cancelled          ║
   *   ║     终态 sidecar override status。详情字段（eventLog/result/turns）    ║
   *   ║     缺省，由 getFullRecord(id) 懒加载                              ║
   *   ║  2. 内存源覆盖（同 id 内存优先——running 子代理更新鲜）          ║
   *   ║  3. session 过滤：只留 mainSessionId === mainSessionFilter 的       ║
   *   ║     子代理。mainSessionId 缺失（旧文件）的子代理一律排除        ║
   *   ║     （无法判定归属，隔离优先）。mainSessionFilter 为 undefined       ║
   *   ║     时不过滤（向后兼容）。                                          ║
   *   ║  4. statusFilter："running" → 只留 running（内存源）；            ║
   *   ║                   "all"（默认）→ 内存 + 磁盘                       ║
   *   ║  5. 排序：STATUS_PRIORITY + startedAt desc                        ║
   *   ║  6. slice(limit)                                                  ║
   *   ╚══════════════════════════════════════════════════════════════════╝
   *
   * statusFilter="running" 时仍先取够多再过滤（防 limit 截断把 running 滤没），
   * 与旧 listHandler 的防截断逻辑一致，下沉到此。
   *
   * session 隔离：同一 cwd 下多个 Pi session 共享 sessionsDir，靠 mainSessionId
   * 区分。内存与磁盘源都按 mainSessionFilter 过滤后再 merge/sort/slice。
   *
   * [H2 W1] includeWorkflow（设计 subagent-workflow-record-unification §3.3 D1）：
   * 缺省 false = 过滤 origin==="workflow" 的子代理（subagent_manage action:'list' / TUI
   * /subagents 等消费面默认不展示 workflow 派发的子代理）；true = 全量（排查通道）。
   * 过滤只在查询消费面——治理路径（recoverOrphanRecords / recoverEntryOnlyOrphans /
   * resume）与本参数无关，永远全量可见（D1 ⑥ 负向规格）。
   */
  collectRecords(
    limit: number,
    statusFilter: StatusFilter = "all",
    mainSessionFilter?: string,
    includeWorkflow: boolean = false,
  ): SubagentView[] {
    let result = [...this.mergedRecords(mainSessionFilter).values()];

    if (statusFilter === "running") {
      result = result.filter((r) => r.status === "running");
    }

    // 3.5 [H2 W1] origin 过滤（缺省排除 workflow 来源）。负向判定：origin 缺省
    // （undefined = "tool" 语义）与显式 "tool" 均保留。
    if (!includeWorkflow) {
      result = result.filter((r) => r.origin !== "workflow");
    }

    return result
      .sort(compareRecords)
      .slice(0, limit);
  }

  /**
   * [H2 W1] 按 workflow run id 列子代理（parentRunId 查询入口，W2 run 视图进度 /
   * W3 下钻消费）。查询域 = collectRecords 现状口径（内存 ∪ 磁盘重建 ∪ manifest 补充，
   * 设计 D2「查询域显式」）。不过滤 origin——按 parentRunId 显式查询即下钻/治理语义
   * （tool 来源子代理 parentRunId 恒 undefined，不会被误中）。
   *
   * 返回排序与 slice 口径同 collectRecords（STATUS_PRIORITY + startedAt desc + limit）。
   */
  collectRecordsByParentRunId(
    parentRunId: string,
    limit: number,
    mainSessionFilter?: string,
  ): SubagentView[] {
    return [...this.mergedRecords(mainSessionFilter).values()]
      .filter((r) => r.parentRunId === parentRunId)
      .sort(compareRecords)
      .slice(0, limit);
  }

  /**
   * collectRecords / collectRecordsByParentRunId 共用的四源合并（磁盘重建 ∪ 主
   * session entry 源 ∪ manifest 补充 ∪ 内存覆盖；entry 源 [U7 / B-restart] 只补
   * zcode 子代理，见 1.7 段注）。返回 byId Map（内存优先——running 子代理是活态
   * 比磁盘重建新）。
   * [D1 ⑤] 磁盘重建投影本身不做任何 origin 过滤——子代理全量重建，过滤只在上层
   * 查询消费面按参数生效。
   */
  private mergedRecords(mainSessionFilter?: string): Map<string, SubagentView> {
    const byId = new Map<string, SubagentView>();

    // 1. 磁盘源（重建终态子代理）。 reconstructAll 已按 mainSessionFilter 过滤。
    for (const rec of this.reconstructAll(mainSessionFilter)) {
      byId.set(rec.id, rec);
    }

    // [metrics-gate cyclo 偿还] 四源合并按源拆私有 helper（行为保持：合并次序 / 判据 /
    // 逐字段投影逐字节等价，各 helper 共享 byId 引用原地写入）。
    this.mergeEntrySourceRecords(byId, mainSessionFilter);
    this.mergeManifestRecords(byId, mainSessionFilter);
    this.mergeMemoryRecords(byId, mainSessionFilter);
    this.rebuildMissingManifests(byId);
    // [subagent-observability §3.3.6] evidence 取证指针附加（查询漏斗单点——list
    // 与 run 下钻两条查询路径同源）。
    this.attachListEvidence(byId);

    return byId;
  }

  /**
   * [subagent-observability §3.3.6] list 条目 evidence 取证指针附加（mergedRecords
   * 查询漏斗单点）：eventsFile = `<recordsDir>/<id>.events`（D3 落点推导——recordsDir
   * 与 manifest 同目录接线，subagent-events.subagentEventsPath）；lastSeq = fold 水位
   * （eventStreamFace.foldOf——已接受事件最高 seq；运行日志 seq 区间 = [1, lastSeq]，
   * append-only 单流下界恒 1）；stderrTeePath = 最近回合落定携带的引擎诊断 tee 路径
   * （rec.lastTurn 事实透传——仅诊断引用，文件受引擎侧轮转清理管辖，读侧不假设
   * 其永存）。附加在浅拷贝上（磁盘源 light 是 scanFile 缓存条目，原地写会污染缓存
   * 复用对象）。
   * 缺席语义（类型注释同步）：事件面未接线（无 manifestDir 的纯内存测试形态）或
   * 无事件流事实（fold lastSeq = 0——entry-only / manifest-only 存量）= evidence
   * 缺省，不产指向不存在文件的指针。
   */
  private attachListEvidence(byId: Map<string, SubagentView>): void {
    const recordsDir = this.getManifestDir?.();
    if (recordsDir === undefined) return;
    for (const [id, rec] of byId) {
      const lastSeq = this.eventStreamFace?.foldOf(id).lastSeq ?? 0;
      if (lastSeq <= 0) continue;
      const evidence: SubagentListEvidence = {
        eventsFile: subagentEventsPath(recordsDir, id),
        lastSeq,
        ...(rec.lastTurn?.stderrTeePath !== undefined ? { stderrTeePath: rec.lastTurn.stderrTeePath } : {}),
      };
      byId.set(id, { ...rec, evidence });
    }
  }

  /** mergedRecords 源 1.7（主 session entry 源，[U7 / B-restart store 面]）。行为保持：
   *  自 mergedRecords 原样提取，判据与投影零变化。 */
  private mergeEntrySourceRecords(byId: Map<string, SubagentView>, mainSessionFilter: string | undefined): void {
    // 主 session entry 源：补「磁盘扫描缺员」的 **zcode record**（无子 session 文件
    // 不在扫描集，重启后唯一 store 侧可见面）。锚恢复 = entry 的
    // engineHandle.sessionRef（zcode 锚单源，冷查链 resumeColdRecord 经
    // transcriptAnchorOf 派生消费）；统计/round 随 entry 投影（best-effort 过程面，
    // settle 权威值在 binding——markResumed 水合覆盖）。刻意收窄到
    // engine==='zcode'：pi entry-only record（spawn 窗口 entry-born / 旧终态 entry）
    // 的 store 可见性语义是 U8 投影面决策域（H4 M1「不重落盘」守护），不随 zcode
    // 锚恢复顺带变更。manifest 投影契约扩展（engineHandle 下行）归 U8。
    for (const rec of this.entrySourceRecords()) {
      if (byId.has(rec.id)) continue;
      if (rec.engine !== "zcode") continue;
      if (mainSessionFilter !== undefined && rec.mainSessionId !== mainSessionFilter) continue;
      byId.set(rec.id, rec);
    }
  }

  /** mergedRecords 源 1.5（manifest 源补充 orphan 记录，FR-8）。行为保持：自
   *  mergedRecords 原样提取，优先级（内存 > 磁盘重建 > manifest）与损坏处置零变化。 */
  private mergeManifestRecords(byId: Map<string, SubagentView>, mainSessionFilter: string | undefined): void {
    // manifest 仅补充 session.jsonl 重建失败的记录。
    if (this.manifestStore) {
      for (const manifest of this.readManifestsSync()) {
        if (byId.has(manifest.id)) continue; // 已被磁盘/内存源覆盖
        if (mainSessionFilter !== undefined && manifest.mainSessionId !== mainSessionFilter) continue;
        // [④ 纯索引水位] 水位校验：eventsStamp 与当前事件文件戳不符 = 投影过期
        // （写点与事件追加之间崩溃的半更新窗）→ 跳过该条（磁盘/内存源在则已被覆盖，
        // 不在则如实缺席——陈旧快照不得顶替事实源）。无水位（存量 manifest / 纯内存
        // 形态）或本 store 无 manifestDir（manifestStore 降级形态，无事件路径可 stat）
        // → 无法证伪，按现状接受——宽容存量，行为零变化。
        if (manifest.eventsStamp !== undefined && this.getManifestDir !== undefined) {
          const events = this.eventsStampOfId(manifest.id);
          const fresh =
            events !== null &&
            events.mtimeMs === manifest.eventsStamp.mtimeMs &&
            events.size === manifest.eventsStamp.size;
          if (!fresh) continue;
        }
        const rec = manifestToSubagent(manifest);
        if (!rec) {
          // manifest status 越界=数据损坏（含历史 "error"、意外 crashed 值）：跳过而非降级 failed，
          // 避免损坏子代理被误显示为 failed（触发错误重试/告警）。
          // 双通道上报：logger.warn 给开发者（事后排查，appendEntry 持久化，不显 TUI）；
          // pi.appendEntry 给用户（session 内可见，即使退出后也能从 session.jsonl 复盘事故原因）。
          // SubagentService 构造时 pi 未注入（session_start 之前），appendEntry 走可选链安全降级。
          logger.warn("[subagents] skip manifest with invalid status", {
            detail: { id: manifest.id, status: manifest.status },
          });
          // [§1.4 (b)] best-effort：stale pi 抛错留痕不冒泡（PS-30，登记 §1.4）。
          bestEffortPiCall(this.pi, `manifest-invalid-status entry (${manifest.id})`, (active) => {
            active.appendEntry?.("subagent:manifest-invalid-status", {
              id: manifest.id,
              status: manifest.status,
              mainSessionId: manifest.mainSessionId,
              agent: manifest.agent,
            });
          });
          continue;
        }
        byId.set(rec.id, rec);
      }
    }
  }

  /** mergedRecords 源 2（内存源覆盖，running 子代理优先——它是活态，比磁盘重建
   *  更新鲜）。行为保持：自 mergedRecords 原样提取，同样按 session 过滤。 */
  private mergeMemoryRecords(byId: Map<string, SubagentView>, mainSessionFilter: string | undefined): void {
    for (const r of this.records.values()) {
      if (mainSessionFilter !== undefined && r.mainSessionId !== mainSessionFilter) continue;
      byId.set(r.id, recordToSubagent(r));
    }
  }

  /** mergedRecords 源 3（[U4c / G1 惰性通道] manifest 反查 miss 的惰性重建，D5 双通道
   *  的惰性腿）。行为保持：自 mergedRecords 原样提取。磁盘源已重建的子代理若在
   *  manifest 索引缺员（缓存被删/boot 全量回合漏扫），此处补建——manifest 是外部
   *  session-reader 的 identity 富字段主路径与指针行反查索引，缺员窗口不应等到下次
   *  boot。在途子代理（内存持有，本 host 的终态写点会落 manifest——「创建时不写」
   *  契约保持）不在补建集；每 id 每进程只尝试一次（rebuildManifestIfMissing 内
   *  manifestRebuildTried 守卫，防高频 collectRecords 放大磁盘写）。 */
  private rebuildMissingManifests(byId: Map<string, SubagentView>): void {
    for (const rec of byId.values()) {
      if (this.records.has(rec.id)) continue;
      this.rebuildManifestIfMissing(rec);
    }
  }

  /**
   * [U7 / B-restart] 主 session entry 源的缓存读（stat 戳校验）。mainSessionFile
   * 未初始化 / 已消失 → 空集（entry 源空转，行为与无该源等价）；戳变化（entry
   * append）触发一次「每 id 末条」重读。缓存结果为浅共享数组——消费方只读遍历
   * （mergedRecords 拷贝进 byId 后不 mutate 源元素），无逃逸别名写风险。
   */
  private entrySourceRecords(): SubagentView[] {
    if (this.mainSessionFile === undefined) return [];
    const stamp = statStamp(this.mainSessionFile);
    if (stamp === null) {
      this.mainEntryStamp = null;
      this.mainEntryCache = [];
      return [];
    }
    if (this.mainEntryStamp !== null && sameStamp(this.mainEntryStamp, stamp)) {
      return this.mainEntryCache;
    }
    this.mainEntryStamp = stamp;
    this.mainEntryCache = this.scanLastRecordEntries(this.mainSessionFile);
    return this.mainEntryCache;
  }

  // ── 孤儿终态恢复（residual-fixes 设计 §6.1.2）──────────────────

  /**
   * [W1 / D4] 子代理侧收编入口（「有注册、无终态」实体的统一终局化路径，与 run
   * 侧 adoptInterruptedRun 同构——u1 落定语义的子代理侧镜像）。
   *
   * 幂等机制（双重启不重复追加的构造性保证）：
   * 1. 追加前查双面证据（D4 章程双规则的写侧先行形态）——事件文件 fold 已
   *    settled / 主 session **非 interrupted** 终态条目已存在（hasSettledEntry 注入
   *    面，isNonInterruptedSettledEvidence 判别），任一命中即跳过（宁保留不重复：
   *    子代理侧 manifest 非终局专用——回合结束/回收/锚定均写 running 投影，manifest
   *    在场不构成终态证据，与 run 侧三面证据的差异点）。interrupted 族条目不构成
   *    跳过证据——它是「条目面先行写、运行日志事件缺失」不对称窗口的残留，放行收编
   *    以追加 settled 事件修复运行日志（运行日志唯一事实源承诺的自愈通道）。
   * 2. 幂等性由「fold 出的当前态是否已终态」判定——收编产物本身是 subagent-settled
   *    事件，下次重入被第 1 条拦截，事件文件重放不随重启追加增长。
   *
   * 收编动作链（adopted 返回值的完整面）：append subagent-settled 事件（stopReason
   * 缺省 interrupted-by-restart；统计终值取 fold 的回合结束快照，缺事件诚实 0）→ 幂等补写
   * v2 终态条目（engine/engineHandle/sessionFile 取 fold.anchor——「运行日志
   * 整文件损坏但终态条目完好」的反向组合，条目缺则补）→ 落盘 manifest（投影：
   * session-reader 与查询面的重启可见性恢复通道——验收⑤的 v2 新路径）。
   */
  adoptInterruptedRecord(
    id: string,
    opts?: {
      /** 主 session 终态条目证据面（双面证据第二条，D4）：true = 已给出非 interrupted 终态 → 跳过。 */
      hasSettledEntry?: (id: string) => boolean;
      /** 时钟注入（epoch ms）；缺省 Date.now()。 */
      now?: number;
      /** 收编停因；缺省 interrupted-by-restart。 */
      stopReason?: SubagentStopReason;
    },
  ): AdoptInterruptedRecordOutcome {
    if (this.eventStreamFace === undefined) return "skippedMissing";
    if (this.records.has(id)) return "skippedActive";
    const state = this.eventStreamFace.foldOf(id);
    if (state.lastSeq === 0) return "skippedMissing";
    if (state.settled !== undefined) return "skippedTerminal";
    if (opts?.hasSettledEntry?.(id)) return "skippedTerminal";
    const identity = state.identity;
    if (identity === undefined) return "skippedNoIdentity"; // 坏链：created 事件损坏/缺失
    const now = opts?.now ?? Date.now();
    const stopReason = opts?.stopReason ?? "interrupted-by-restart";
    this.eventStreamFace.appendRunLog(id, buildAdoptedSettledEvent(state, id, stopReason, now));
    // 载荷构造半边在终态原语轴（v2 条目与事件载荷构造规则）；判定半边（fold 缓存
    // 与活跃保护）留在容器。
    // [§1.4 (b)] best-effort：stale pi 抛错留痕不冒泡（PS-30，登记 §1.4）。
    bestEffortPiCall(this.pi, `adopted settled entry (${id})`, (active) => {
      active.appendEntry?.(SUBAGENT_RECORD_CUSTOM_TYPE, buildAdoptedSettledEntry(state, id, stopReason, now));
    });
    const manifest = buildAdoptedManifestProjection(state, id, stopReason, now);
    if (manifest !== undefined) this.writeManifestPersisted(id, manifest);
    logger.warn(`[subagents] interrupted record adopted (id=${id}, stopReason=${stopReason}, lastSeq=${state.lastSeq}) — subagent-settled appended, manifest materialized`);
    return "adopted";
  }

  /** v2 孤儿收编共用守卫（root 过滤 + 异宿主活体保护 + 定界判定）。 */
  private adoptV2Orphans(v2State: Map<string, V2EntryState>, mainSessionFilter: string | undefined): void {
    if (this.eventStreamFace === undefined) return; // 事件面未接线：收编不可用（与调用方守卫同判）
    for (const [id, st] of v2State) {
      // 定界 = registered ∧ 无「非 interrupted 终态」条目（interrupted 族条目不构成
      // 跳过证据——运行日志事件缺失的不对称窗口残留，放行收编修复运行日志，D4）。
      if (!st.registered || isNonInterruptedSettledEvidence(st)) continue;
      if (mainSessionFilter !== undefined && st.mainSessionId !== mainSessionFilter) continue;
      if (this.records.has(id)) continue; // 内存活子代理：在途，不得误杀
      // 活体保护：pi 锚在且异宿主在持（与 v1 段 findForeignLiveInstance 同判）——
      // zcode 锚（sessionFile 缺席 / 空串形态）零探查（cold-lookup 探针面只覆盖 sessionFile
      // 形态，对齐 markResumed 的 zcode 分支语义）。锚取自 fold.anchor（created /
      // turn-ended / settled 锚字段归并，旧 bound 事件读侧折算同槽位）。
      const anchor = this.eventStreamFace.foldOf(id).anchor;
      if (
        anchor?.sessionFile !== undefined &&
        anchor.sessionFile !== "" &&
        findForeignLiveInstance(anchor.sessionFile) !== undefined
      ) {
        continue;
      }
      this.adoptInterruptedRecord(id, { hasSettledEntry: (checkId) => isNonInterruptedSettledEvidence(v2State.get(checkId)) });
    }
  }

  /**
   * 孤儿恢复（§3.2.4 降权后的残职责：entry 面纠偏）。重建单规则下磁盘重建恒 idle
   * （§3.2.4：两态下 running 只在回合在飞时有意义，崩溃后必然空闲），磁盘面已无
   * 「终态化」职责；本方法只纠一处残留——**主 session 末条 entry 仍停在 running**
   * （父扩展死在回合中，再无人写收口 entry → runtime 侧栏 spinner 永久）时，落一条
   * idle entry 纠偏（一律保留 idle——锚在，等 resume 续聊，不直断不终态化）。
   *
   * 判据链：entry 末条 running（磁盘重建 idle 的 entry 面投影滞后）→ 无异宿主在持
   * （[U4a / D3b (a″)] findForeignLiveInstance 现查探针：pid 活 = 子代理可能在真跑，
   * 持有宿主的回合结束链会写 entry，本宿主不代写）→ 未判过（orphanJudged 防重，appendEntry
   * 失败时的次级防线——纠正 entry 落盘后末条变 idle，判据自然不再命中）。
   *
   * [v2 D3] mainSessionFile = merge 数据源（主 session 每 id 末条 entry）：崩溃前的批域
   * 标记（batchFinalized）与回合结束 result/model 只活在主文件 entry，覆写前
   * 不 merge 就会被抹掉。缺省（undefined）时扫描空集，方法空转（与既有 best-effort
   * 语义一致）。调用方：subagent-access initSession 恢复段（一次）。
   */
  recoverOrphanRecords(mainSessionFilter?: string, mainSessionFile?: string): void {
    // [U7 / B-restart] 主 session 路径记忆（entry 源读取锚——initSession 恢复段每
    // session 供给一次；/resume /fork 后新主文件随下次调用覆盖）。
    if (mainSessionFile !== undefined) this.mainSessionFile = mainSessionFile;
    // [登记 §3.3] v1 快照纠偏循环已随兼容层删除（无 v1 数据、旧形态不进解析路径）——
    // 本方法只做「注册条目定界（registered ∧ ¬settled）→ 收编」：事件文件在场的实体
    // 归一入口。事件文件缺席的 entry-only 形态归 recoverEntryOnlyOrphans（另一入口）。
    if (this.eventStreamFace !== undefined && mainSessionFile !== undefined) {
      let content: string;
      try {
        content = fs.readFileSync(mainSessionFile, "utf-8");
      } catch {
        content = ""; // 主文件不可读（新 session 未 flush 的 ENOENT）：v2 段空转（best-effort）
      }
      this.adoptV2Orphans(collectV2EntryState(content), mainSessionFilter);
    }
  }

  /**
   * [E2E 实测缺口 / 登记 §3.3 改 v2 读面] entry-born 孤儿恢复：v2 注册条目已落主 session、
   * 但子 session 文件从未创建（父进程死在 spawn 窗口期——register 写点与子进程首笔写入
   * 之间的窗口；外部删除子文件的已知边界同形）。
   *
   * 目录扫描（reconstructAll）看不见这类子代理（无文件即无扫描集），recoverOrphanRecords
   * 的收编入口也够不着（它要求事件文件在场，见 adoptInterruptedRecord 的 lastSeq 判定），
   * 不纠偏则侧栏（runtime entry 扫描源）永久 spinner。
   *
   * 判定（v2 形态）：每 id 有注册条目 ∧ 无「非 interrupted 终态」条目 ∧ 无子文件锚
   *（不在 reconstructAll 结果中）∧ 不在内存活子代理（防误杀刚 register 的在途 spawn）
   * ∧ 事件文件缺席（事件文件在场的实体归 adoptV2Orphans——那里有 fold 统计与锚）
   * → 补写 v2 终态条目（一律 idle + interrupted-by-restart，不直断）。
   *
   * 调用点：initSession 的 recoverOrphanRecords 之后（session_start，内存恒空）。
   */
  /**
   * entry-only 孤儿候选判定（recoverEntryOnlyOrphans 拆出）：定界与 adoptV2Orphans
   * 同款（registered ∧ 无非 interrupted 终态条目）+ 排除链——根过滤 / 子文件锚
   * （磁盘/收编面已判）/ 内存活子代理（在途 spawn 不得误杀）/ 防重（同 init 内
   * 两个恢复入口共用）/ 事件文件在场（归收编入口）。
   */
  private isEntryOnlyOrphanCandidate(
    id: string,
    st: V2EntryState,
    mainSessionFilter: string | undefined,
    anchoredIds: Set<string>,
  ): boolean {
    if (!st.registered || isNonInterruptedSettledEvidence(st)) return false;
    if (mainSessionFilter !== undefined && st.mainSessionId !== mainSessionFilter) return false;
    if (anchoredIds.has(id)) return false;
    if (this.records.has(id)) return false;
    if (this.orphanJudged.has(id)) return false;
    if (this.eventStreamFace !== undefined && this.eventStreamFace.foldOf(id).lastSeq > 0) return false;
    return true;
  }

  recoverEntryOnlyOrphans(mainSessionFile: string | undefined, mainSessionFilter?: string): void {
    if (mainSessionFile === undefined) return;
    // [U7 / B-restart] 同 recoverOrphanRecords 的记忆点（两个 initSession 恢复入口
    // 任一先达即锚定 entry 源）。
    this.mainSessionFile = mainSessionFile;
    let content: string;
    try {
      content = fs.readFileSync(mainSessionFile, "utf-8");
    } catch {
      return; // 主文件不可读（含新 session 未 flush 的 ENOENT）：静默跳过（best-effort 恢复）
    }
    const pairs = collectV2EntryPairs(content);
    if (pairs.size === 0) return;
    const anchoredIds = new Set(this.reconstructAll(mainSessionFilter).map((r) => r.id));
    for (const [id, pair] of pairs) {
      const st: V2EntryState = {
        registered: pair.registered !== undefined,
        settled: pair.settled !== undefined,
        settledStopReason: pair.settled?.stopReason,
        mainSessionId: pair.registered?.mainSessionId,
      };
      if (!this.isEntryOnlyOrphanCandidate(id, st, mainSessionFilter, anchoredIds)) continue;
      if (v2PairToRecord(id, pair, this.eventStreamFace?.foldOf(id).anchor) === null) {
        // 损坏身份域：纠偏产物会是无身份的幻影终态条目。跳过但必须留痕——静默
        // continue 会把「身份域损坏」伪装成「无孤儿可判」，排障无从下手。
        this.orphanJudged.add(id); // 防重：不重复 warn / 不重复判
        logger.warn(
          `[subagents] recoverEntryOnlyOrphans: corrupt v2 registered entry for ${id} — skipped (not recoverable, will not be re-judged)`,
        );
        continue;
      }
      this.orphanJudged.add(id);
      // [§1.4 (b)] stale pi 抛错留痕降级不冒泡（PS-30）；非 stale 原样重抛——本写点的
      // 失败传播是设计契约（生产由 subagent-access try/catch 吸收，orphanJudged 防重
      // 缓存语义与重判测试锁定传播面），不得吞真实异常。
      bestEffortPiCall(this.pi, `entry-only orphan settled entry (${id})`, (active) => {
        active.appendEntry?.(
          SUBAGENT_RECORD_CUSTOM_TYPE,
          buildEntryOnlyOrphanSettledEntry(id, "interrupted-by-restart", Date.now()),
        );
      }, { rethrowNonStale: true });
      logger.warn(
        `[subagents] entry-only orphan adopted (id=${id}) — settled entry appended (no run log, no child session file)`,
      );
    }
  }

  /**
   * 主 session 全文 → 每 id 末态 v2 记录（entry 面读源；引擎域回落运行日志锚）。
   * 旧名保留（消费方 = entrySourceRecords 缓存读 + subagent-access 的 manifest 重落盘
   * 可见性判定）：语义仍是「每 id 末态 entry 重建的子代理」，形态从 v1 快照换成 v2
   * 注册/终态条目对（登记 §3.3）。
   */
  scanLastRecordEntries(mainSessionFile: string | undefined): SubagentView[] {
    if (mainSessionFile === undefined) return [];
    let content: string;
    try {
      content = fs.readFileSync(mainSessionFile, "utf-8");
    } catch {
      return []; // 与 recoverEntryOnlyOrphans 同判：best-effort 恢复，不可读静默跳过
    }
    const out: SubagentView[] = [];
    for (const [id, pair] of collectV2EntryPairs(content)) {
      const anchor = this.eventStreamFace?.foldOf(id).anchor;
      const rec = v2PairToRecord(id, pair, anchor);
      if (rec !== null) out.push(rec);
    }
    return out;
  }

  /** 订阅变更。返回取消订阅函数。 */
  onChange(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 触发所有监听器（TUI widget/list requestRender）。dispose 后短路。
   *  [perf] 不清空磁盘缓存：per-file stat 戳自校验（任何磁盘写入改变戳 → 单文件重建），
   *  内存事件（register/archive）不改变磁盘文件——旧实现整体失效是全量重扫的根因。 */
  notifyChange(): void {
    if (this._disposed) return;
    for (const listener of this.listeners) {
      listener();
    }
  }

  /** session 结束清理。 */
  dispose(): void {
    this._disposed = true;
    this.listeners.clear();
    this.fileCache.clear();
    this.idToFile.clear();
    this.dirStamp = null;
    this.orphanJudged.clear();
    // [perf L-1] 索引状态重置为初始值（「清内存」语义完备）。不取消挂起的 fire-and-forget
    // 写——in-flight 写的丢失显式接受（resume 后 dirStamp===null 重扫会重新装载/重写）。
    this.indexEntries = null;
    this.indexDirty = false;
    this.lastIndexWriteAt = 0;
    this.indexHigherVersion = false;
    this.manifestRebuildTried.clear();
    // [U7 / B-restart] entry 源随 session 结束释放（主 session 文件属 session 状态）。
    this.mainSessionFile = undefined;
    this.mainEntryStamp = null;
    this.mainEntryCache = [];
    // [W1 / D3] 事件 fold 缓存随 session 结束释放（resume 后按需重装载——磁盘事件
    // 文件可能已被外部/清理通道改变）。[身份换源第一步] 反查索引同源释放（它由
    // fold 派生——fold 缓存复位后旧索引可能指向已变的锚）。
    this.eventStreamFace?.resetFoldCache();
    this.fileToSubagentId = null;
  }

  /**
   * /resume /fork /new 后复位（dispose 的逆操作）。[Batch C-6 改名] 原名 revive。
   *
   * [PS-10/T6④] 同步复位 orphanJudged 防重缓存：纠偏 entry 写失败（appendEntry 异常）
   * 时判据（末条 running）不会自愈，重判资格完全由本缓存承载——dispose 时有 clear
   *（session 结束），resume 此前不复位会让「写失败子代理永久停留未纠偏」。
   * /new 复位正是「重开」语义：下次 recoverOrphanRecords 对仍残留 running entry 的
   * 子代理重新纠偏（幂等——已落盘的 idle entry 使判据不再命中）。
   */
  resume(): void {
    this._disposed = false;
    this.orphanJudged.clear();
    // [U4c / G1] /new /resume 重开后 manifest 态可能已变（外部删除/异宿主写入），
    // 惰性重建守卫随缓存态一并复位（对齐 orphanJudged 的「重开重判」语义）。
    this.manifestRebuildTried.clear();
    // [U7 / B-restart] entry 源缓存戳复位（/resume /fork 后主文件可能已换——
    // initSession 恢复段的 recover* 调用会重设 mainSessionFile 并触发重读；复位
    // 保证复位前窗口内的首次读取不命中旧 session 的缓存）。
    this.mainEntryStamp = null;
    this.mainEntryCache = [];
    // [W1 / D3] 事件 fold 缓存同款复位（/resume 后事件文件可能已被上代宿主续写）。
    this.eventStreamFace?.resetFoldCache();
  }

  // ── 内部 ──────────────────────────────────────────────────

  /**
   * 状态矩阵重建（终态落定 / 兜底；[perf] light 版）。
   *
   * 判定规则（落定自事件流折叠派生——scanFile 内 stateMarkerFromFold；
   * `.state` sidecar 读已退场，写面族随事件流改造不再产出）：
   *   1. 落定在场（subagent-settled，或末位 subagent-turn-ended）→ idle +
   *      stopReason=落定 reason（subagent-store-rebuild.stateMarkerFromFold）
   *   2. 无落定 → 兜底 idle + interrupted-by-restart（v4 B-1 可续聊语义）
   *
   * [U4a / D3b (a)] 原探活分支（.alive + pid 活 → externalInstance 投影）已
   * 移除：探活缓存的读面角色由 (a′)(a″) 的 findForeignLiveInstance 现查探针替代，
   * status 判定与 .alive 解耦（终态判定由落定分支承接）。
   *
   * [perf]：逐文件 scanFile（stat 戳校验 + 头部 identity 轻量重建）。命中缓存的
   * 文件零文件读取；变化的文件只重建自身，其余 N-1 个复用缓存。
   *
   * session 隔离：mainSessionFilter 非空时，只保留 mainSessionId 匹配的子代理。
   * mainSessionId 缺失（旧文件，未带身份字段）一律排除（无法判定归属）。
   */
  private reconstructAll(mainSessionFilter?: string): SubagentView[] {
    // [perf] 目录 mtime 快路径：sessionsDir mtime 未变 ⇒ 文件集合与 sidecar 集合都未变
    //（任何文件新建/删除/重命名都改目录 mtime），且 jsonl append 不影响 light 态
    //（identity/status 由首行与 sidecar 决定，进度重数据走 getFullRecord 的独立 stat
    //校验）→ 跳过 readdir + N×3 statSync，直接复用缓存 light。/subagents overlay 打开
    //期间 250ms 动画 timer + 120ms debounce 双驱动高频扫描，快路径把 ~N×3 stat 降到
    // 1 次（目录本身）。
    // 已知局限（与 mtime 缓存同族）：目录 mtime 粒度粗糙的文件系统（NFS/2s FAT）
    // 可能漏判——APFS 微秒级可靠。
    const dirMtimeMs = this.statSessionsDirMtime();
    if (dirMtimeMs === null) return [];
    // [perf L-1] 首扫（dirStamp===null）惰性装载磁盘索引。必须位于 statSync 之后：
    // sessionsDir 不存在的 early-return 不装载映像（防解析产物滞留内存）；首扫时
    // 下方快路径条件必不成立，插在快路径 if 前后等价。
    if (this.dirStamp === null) {
      const loaded = loadIndex(path.dirname(this.sessionsDir()));
      this.indexEntries = loaded.entries;
      this.indexHigherVersion = loaded.higherVersion;
    }
    if (this.dirStamp !== null && this.dirStamp.mtimeMs === dirMtimeMs) {
      const out: SubagentView[] = [];
      let negativeBroken = false;
      for (const [file, entry] of this.fileCache) {
        if (entry.negative) {
          // [②B 负缓存事件侧信号] 锚字段（created / 落定事件携带）落盘不改 sessionsDir mtime
          // （事件文件在 recordsDir）——快路径跳过负条目前必须做同一反查：命中 =
          // 负条目过期，落全量扫描重建；miss = 维持快路径零读取语义。跨进程残余
          // 形态由生产绑定路径覆盖（锚回填站点必写 binding，binding 戳变化先
          // 一步改 jsonl 侧戳、快路径条件本就不成立）。
          if (this.identityFromFoldByFile(file) !== undefined) {
            negativeBroken = true;
            break;
          }
          continue;
        }
        out.push(entry.light);
      }
      if (!negativeBroken) return this.filterByRoot(out, mainSessionFilter);
    }

    const files = this.readSessionsDirFiles();
    if (files === null) return [];

    // 修剪：磁盘上已消失的文件（GC/手动删）同步移出缓存与索引。删了条目必须置
    // indexDirty——否则纯修剪回合（无其他探测）flush 第一道门 !dirty return，磁盘索引的
    // 陈旧条目永不清除（fileCache 已删仅影响内存投影，落盘快照不会自发跟随）。
    const disk = new Set(files);
    for (const [file, entry] of this.fileCache) {
      if (!disk.has(file)) {
        this.fileCache.delete(file);
        if (!entry.negative) this.idToFile.delete(entry.light.id);
        this.indexDirty = true;
      }
    }

    const out: SubagentView[] = [];
    for (const file of files) {
      const entry = this.scanFile(file);
      if (entry) out.push(entry.light);
    }
    this.dirStamp = { mtimeMs: dirMtimeMs };
    this.flushIndexAfterScan();
    return this.filterByRoot(out, mainSessionFilter);
  }

  /**
   * sessionsDir 的 mtime；目录不存在/不可读返回 null。
   * ENOENT = 无 session 文件（boot 早期/目录被清的合法缺省，静默空表）；其余读失败
   * warn 留痕——冷查链把空表当 not-found 消费，IO 故障静默伪装成「无子代理」会掩盖
   * 持续故障。调用方必须「先 stat（本方法）后装载索引」：目录不存在时不装映像。
   */
  private statSessionsDirMtime(): number | null {
    try {
      return fs.statSync(this.sessionsDir()).mtimeMs;
    } catch (err) {
      if (!isMissingFsError(err)) {
        logger.warn(`[subagents] reconstructAll: sessions dir stat failed (falling back to empty) at ${this.sessionsDir()}: ${toErrorMessage(err)}`);
      }
      return null;
    }
  }

  /**
   * sessionsDir 下全部 .jsonl 绝对路径；读失败返回 null。
   * 与 statSessionsDirMtime 同判：ENOENT = 合法缺省静默；其余读失败 warn 留痕
   * （空表不得伪装 not-found），并释放索引映像（内存卫生）。
   */
  private readSessionsDirFiles(): string[] | null {
    try {
      const sessionsDir = this.sessionsDir();
      return fs.readdirSync(sessionsDir)
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => path.join(sessionsDir, f));
    } catch (err) {
      this.indexEntries = null; // [perf L-1] 该 early-return 路径同样释放映像（内存卫生）
      if (!isMissingFsError(err)) {
        logger.warn(`[subagents] reconstructAll: sessions dir read failed (falling back to empty) at ${this.sessionsDir()}: ${toErrorMessage(err)}`);
      }
      return null;
    }
  }

  /** mainSessionFilter 非空时只保留 mainSessionId 匹配的子代理（缺省 = 原数组） */
  private filterByRoot(records: SubagentView[], mainSessionFilter?: string): SubagentView[] {
    return mainSessionFilter === undefined
      ? records
      : records.filter((r) => r.mainSessionId === mainSessionFilter);
  }

  /**
   * 扫描单文件：stat 戳（jsonl + 子代理绑定写面戳）校验，全同 →
   * 复用缓存（零文件读取，含负缓存直接返回 null）；否则重建 light。
   * identity 定位两级：头部 64KB（首回合会话）→ 全文 fallback（续聊场景 identity
   * append 在尾部）；两级都找不到 → [身份换源] 事件流折叠（`foldOf(id)`，
   * id 经事件目录反查——见 fileToSubagentId 字段注释）→ 两级皆空 → 写负缓存
   * （防每回合全文重读）。[身份换源第二步] 旧 binding 兜底腿已退场（事件流是唯一
   * 身份权威，无存量数据不留兼容读）。
   * 返回 null：文件消失/读失败/无 identity → 跳过。
   */
  private scanFile(file: string): FileCacheEntry | null {
    const jsonl = statStamp(file);
    if (!jsonl) {
      this.fileCache.delete(file);
      return null;
    }
    const stamps: FileStamps = {
      jsonl,
      binding: statStamp(`${file}${BINDING_SIDECAR_EXT}`),
    };

    const fresh = this.freshCacheEntryOrProbe(file, stamps);
    if (fresh !== undefined) return fresh;

    // [perf L-1] 磁盘索引查询（首扫惰性装载，miss/空索引时 get 恒 undefined = 无索引）。
    // 条目戳匹配 jsonl 当前 stat → 零内容读取构造缓存条目。undefined = 未命中
    // （落到下方探测），null = 负条目命中（零探测跳过）。
    // [UF-1] 绑定 sidecar 存在的文件跳过索引投影：SessionsIndexEntry 不含
    // round（身份域子集），索引命中会把绑定承载的回合域抹成 undefined。本 guard
    // 随绑定写点退场自然消失（写点仍在——run 应答回填 / settle 快照），读侧不消费
    // 载荷、只剩戳职责。
    if (stamps.binding === null) {
      const fromIndex = this.buildEntryFromIndex(file, stamps);
      if (fromIndex !== undefined) return fromIndex;
    }
    return this.probeAndCache(file, stamps, jsonl.size);
  }

  /**
   * 戳校验命中内存缓存时的复用判定（scanFile 拆出；返回约定同 buildEntryFromIndex：
   * undefined = 落探测重建；null = 负缓存命中跳过；条目 = 直接复用）。
   */
  private freshCacheEntryOrProbe(file: string, stamps: FileStamps): FileCacheEntry | null | undefined {
    const cached = this.fileCache.get(file);
    if (cached === undefined || !isFreshCache(cached, stamps, this.eventsStampOf(cached))) return undefined;
    if (!cached.negative) return cached;
    // [②B 负缓存事件侧信号] 锚字段（created / turn-ended / settled 携带）可能已
    // 落进既有事件文件（无 .binding 写时 jsonl 戳也不变——负缓存的三维比对看不到它，
    // 按戳判新鲜会永久不可见）。返回 null 前先经事件目录反查：命中（锚已在
    // ——同进程经 noteFileToSubagentId 增量维护，跨进程新事件文件经 dir mtime 重装
    // 载）即打破负缓存，穿透到下方正常探测。跨进程「追加进既有事件文件且无
    // binding 写」的残余形态由生产绑定路径覆盖：锚回填站点
    // （run-orchestration.writeBindingForRecord）必写 binding，binding 戳变化
    // 先一步打破负缓存——本反查只兜「binding 写缺席」的窗口。
    if (this.identityFromFoldByFile(file) === undefined) return null;
    return undefined;
  }

  /**
   * 两级探测重建（scanFile 拆出）：[perf L-1] 索引 miss/戳不匹配落到原两级探测——
   * 本回合探测结果必须进索引（含负探测）。覆盖两种形态：首扫（映像已装载但 miss/不匹配）
   * 与后续回合（映像已释放，凡进重建分支必是戳变化）。
   * 返回 null：无 identity → 写负缓存（防每回合全文重读；后续扫描 stat 命中直接跳过，
   * 戳变化——文件补写 / 绑定后到落盘——自动重试）。
   */
  private probeAndCache(file: string, stamps: FileStamps, jsonlSize: number): FileCacheEntry | null {
    this.indexDirty = true;

    const header = detectIdentity(file, jsonlSize);
    // [身份换源] 身份源两级：子文件 identity entry（历史权威，命中时其余不参与）
    // → 事件流折叠（事件流是唯一事实源：id 经事件目录反查，身份域 + model/
    // thinkingLevel/worktree 取 subagent-created 载荷）。两级皆缺 → 负缓存。
    const base = header ?? this.identityFromFoldByFile(file);
    if (!base) {
      this.fileCache.set(file, { negative: true, ...stamps });
      return null;
    }
    // 终态落定与统计域 = 折叠结果（事件流是唯一事实源；`.state` / binding 读侧
    // 均已退场）。fold 取一次，落定（stopReason/endedAt）与统计（round/turns/
    // totalTokens/endedAt）共用同一折叠态。
    const fold = this.eventStreamFace?.foldOf(base.id);
    // [S3b origin 补齐] identity entry 命中时 origin/parentRunId 两域从 fold 补齐：
    // identity entry 写点（subagent-workflow appendSubagentIdentityEntry，载荷源 =
    // SUBAGENT_IDENTITY_ENV）不携带 origin/parentRunId（env 键表无此二键），而身份
    // 基底命中即权威（上方两级判据）——workflow 成员收尾出内存后冷查重建会拿到
    // origin=undefined，D7 域边界检查（messageHandler record.origin === "workflow"）
    // 不命中，成员被误续聊（S3b 真机实证）。fold 的 subagent-created 事件由宿主 register
    // 恒写 origin（buildCreatedEventPayload 二值载荷），是这两域唯一可靠重建源；
    // 归一复用 identityFromFoldSource 单源（JSON 值不裸收）。补齐谓词收窄为
    // "workflow"：tool 来源 undefined 与 "tool" 读侧同义（缺省语义），保持 undefined
    // 即零行为变化；workflow 是唯一被 origin 门槛消费的值（D7 检查 + D1 过滤）。
    // [conformance MF-1] groupId 同款补齐（G1 跨重启）：identity entry 本体也不承载
    // groupId（subagent-created 事件是唯一写源）——header 命中路径不补则组身份跨重启丢失
    // （list {group} 查空 / 冷 resume 成员退化成员级通知）。与 origin 不同：groupId 无
    // 值域收窄（任意合法组标签），缺席 = 不成组（无安全消费面），直接 ??= 透传。
    if (base.origin === undefined) {
      const foldIdentity = identityFromFoldSource(fold);
      if (foldIdentity?.origin === "workflow") {
        base.origin = "workflow";
        base.parentRunId = base.parentRunId ?? foldIdentity.parentRunId;
      }
    }
    base.groupId = base.groupId ?? identityFromFoldSource(fold)?.groupId;
    const state = stateMarkerFromFold(fold);
    const entry = buildFileCacheEntry(base, file, stamps, state, this.eventsStampOfId(base.id));
    // [U7 / §3.2.7 统计口径单基准] 统计域换源折叠 + [subagent-model-switch §6.2]
    // 覆盖记录补投影——投影单规则收拢在 projectFoldToLight（rebuild 轴），快照可滞后
    // 于在飞回合时子代理在内存由 mergedRecords 内存源覆盖（内存增量覆盖磁盘终值），
    // 详情走 getFullRecord 从 jsonl 全量重放——三面优先级衔接无跳变。
    projectFoldToLight(entry.light, fold);
    this.fileCache.set(file, entry);
    this.idToFile.set(base.id, file);
    return entry;
  }

  /**
   * [perf L-1] 磁盘索引查询（首扫惰性装载，miss/空索引时 get 恒 undefined = 无索引）。
   * 条目戳匹配 jsonl 当前 stat → 零内容读取构造缓存条目。终态落定是活态数据的快照
   * （stopReason/endedAt/turns/totalTokens 随事件戳第四维校验——戳不匹配即过期重探）。
   *
   * 返回 undefined = 索引未命中/戳不匹配（调用方落到探测分支）；null = 负条目命中
   * （「确认无 identity」跨实例持久，零探测跳过，与内存负缓存同款形态）。
   */
  private buildEntryFromIndex(file: string, stamps: FileStamps): FileCacheEntry | null | undefined {
    if (this.indexEntries === null) return undefined;
    const hit = this.indexEntries.get(path.basename(file));
    if (hit === undefined || hit.mtimeMs !== stamps.jsonl.mtimeMs || hit.size !== stamps.jsonl.size) {
      return undefined;
    }
    if (hit.negative === true) {
      // [②B 负缓存事件侧信号] 同 scanFile 内存负缓存分支：锚字段落进既有事件文件
      // （无 binding 写、jsonl 戳不变）时，反查命中即负条目过期——返回 undefined 落回
      // 探测重建；反查 miss 才落负缓存（零探测跳过）。跨进程残余形态由生产绑定路径
      // 覆盖（锚回填站点必写 binding，binding 戳变化打破负缓存）。
      if (this.identityFromFoldByFile(file) === undefined) {
        this.fileCache.set(file, { negative: true, ...stamps });
        return null;
      }
      return undefined;
    }
    // 事件戳校验（缓存键第四维）：索引里的事件文件戳与当前不符 → 该条目过期（终态
    // 落定可能已变），落回探测重建；负条目无此维度。
    const events = this.eventsStampOfId(hit.id);
    const hitEvents: Stamp | null =
      hit.eventsMtimeMs !== undefined && hit.eventsSize !== undefined
        ? { mtimeMs: hit.eventsMtimeMs, size: hit.eventsSize }
        : null;
    if (!sameNullableStamp(hitEvents, events)) return undefined;
    // 终态落定自索引读出（快路径换源：不再读 `.state` sidecar，也不读 binding）；
    // 统计域同源（v3：turns/totalTokens 随落定入索引——快路径零内容读取即可回答
    // 「为什么停/何时停/停时多少量」）。无落定条目（无落定事件 = 在途中断）不投影。
    const state: BindingMarker | undefined =
      hit.receipt !== undefined
        ? { status: "idle", reason: hit.receipt.stopReason, endedAt: hit.receipt.endedAt }
        : undefined;
    const entry = buildFileCacheEntry(
      identityBaseFromIndexEntry(hit, file),
      file,
      stamps,
      state,
      events,
    );
    // 统计域补投影（与探测分支 receiptStatisticsFromFold 同形）：落定在场的条目
    // turns/totalTokens 取索引自承值；round 索引不承载（既有缺口——round 只在
    // turn-started/reopened 事件与 binding，索引命中路径 round 缺席，下回合戳变化
    // 重探补齐），登记于此。
    if (hit.receipt !== undefined) {
      if (hit.totalTokens !== undefined) entry.light.totalTokens = hit.totalTokens;
      if (hit.turns !== undefined) entry.light.turns = hit.turns;
      if (hit.receipt.endedAt !== undefined) entry.light.endedAt = hit.receipt.endedAt;
    }
    this.fileCache.set(file, entry);
    this.idToFile.set(hit.id, file);
    return entry;
  }

  /**
   * [perf L-1] 扫描尾索引落盘（节流）：释放映像 → dirty/高版本/60s 节流窗三重门 →
   * fire-and-forget saveIndex（fileCache 全量投影）。写决策与发起在同步栈（collectRecords
   * 返回后不会再有本回合写）；仅写完成的回调（推进节流窗）是异步的。所有 return 路径均
   * 不清 dirty——未落盘的探测成果跨回合携带，直至真正写入。
   *
   * 并发安全：节流基准只在写成功后推进，W1 在途时新一回合过窗扫描可再 dispatch W2（不做
   * 进程内排队——fire-and-forget 语义保持）。安全性由 saveIndex 的 tmp 唯一性
   * （pid+单调序号）保证：交错 rename 的终态必为某一次的完整快照（last-writer-wins，
   * 陈旧快照胜出时下回合戳不匹配自愈），不依赖本方法串行化。
   */
  private flushIndexAfterScan(): void {
    this.indexEntries = null; // 释放映像：运行期索引不再被读（L1 接管）
    if (!this.indexDirty) return; // 纯命中回合零探测，不写
    if (this.indexHigherVersion) return; // 磁盘是更高版本：只忽略不重写（防 v1/v2 互相覆盖）
    if (Date.now() - this.lastIndexWriteAt < INDEX_WRITE_MIN_INTERVAL_MS) return; // 60s 节流窗内
    const entries = this.projectIndexEntries();
    this.indexDirty = false; // 发起时消费（写失败在 .catch 恢复）
    const subagentsTreeDir = path.dirname(this.sessionsDir());
    saveIndex(subagentsTreeDir, { entries })
      .then(() => {
        this.lastIndexWriteAt = Date.now(); // 仅成功分支推进节流窗
      })
      .catch((err: unknown) => {
        this.indexDirty = true; // 失败恢复 dirty，下回合过窗重试
        // [PS-14/T7③] 升 warn：索引反复写失败（权限/磁盘满）曾仅 debug 级，排障时
        // 无线索。失败会跨回合重试（dirty 恢复），warn 每次过窗写失败都会出现——
        // 正是「反复写失败需要可见」的信号面。
        logger.warn("[subagents] sessions-index write failed", {
          detail: { dir: subagentsTreeDir, error: err instanceof Error ? err.message : String(err) },
        });
      });
  }

  /**
   * [perf L-1] fileCache 全量投影 → 索引快照（basename → 正/负条目）。
   * 投影式单一 SSOT：不维护第二份可变索引映像（防双轨漂移）；fileCache 已被
   * reconstructAll 修剪掉消失文件（修剪时置 indexDirty），下次过窗写时快照清除
   * 磁盘上的陈旧条目。
   */
  /** 事件文件戳（缓存键第四维）——按子代理 id 取 `<recordsDir>/<id>.events`。 */
  private eventsStampOfId(id: string): Stamp | null {
    const manifestDir = this.getManifestDir?.();
    return manifestDir === undefined ? null : statStamp(subagentEventsPath(manifestDir, id));
  }

  /**
   * [身份换源第一步] 事件目录反查索引惰性装载（锚字段的 sessionFile → id）。
   *
   * 重建时机 = 未装载 / recordsDir mtime 变化。锚写入落在既有文件内不改目录 mtime，
   * 这一形态由记录写入点增量维护覆盖（reportSessionTransition → noteFileToSubagentId），
   * mtime 判据只兜「目录项增删 / 冷启动 / 跨进程写入」。重建时保留内存已有映射
   *（同进程锚回填的增量事实——[bound 事件退役] 晚知锚到回合落定才进事件流，
   * 本窗口内新建 manifest 会改 recordsDir mtime 触发重载，不保留则同进程反查会丢）。
   * best-effort：目录不可读 / 文件名非法（非子代理 id 形态）一律跳过该条，不得让
   * 一个坏名把整回合扫描炸掉（与重建链其余容错同向）。
   */
  private ensureFileToSubagentId(): void {
    const dir = this.getManifestDir?.();
    if (dir === undefined || this.eventStreamFace === undefined) return; // 事件面未接线：折叠腿不可用
    const dirMtimeMs = statStamp(dir)?.mtimeMs ?? null;
    if (dirMtimeMs === null) return;
    if (this.fileToSubagentId !== null && this.fileToSubagentId.dirMtimeMs === dirMtimeMs) return;
    // 增量合并语义：保留内存已有映射（同进程锚回填的增量事实——[bound 事件退役] 晚知锚
    // 到回合落定才进事件流，本窗口内新建 manifest 会改 recordsDir mtime 触发重载，不保留
    // 则同进程反查会丢）。
    const byFile = this.fileToSubagentId === null
      ? new Map<string, string>()
      : new Map<string, string>(this.fileToSubagentId.byFile);
    scanEventAnchorsInto(dir, this.eventStreamFace, byFile);
    this.fileToSubagentId = { dirMtimeMs, byFile };
  }

  /** 事件面记录写入点增量维护（同进程锚写入不触发目录 mtime 变化，见字段注释）。 */
  private noteFileToSubagentId(id: string, sessionFile: string | undefined): void {
    if (sessionFile === undefined || sessionFile === "" || this.fileToSubagentId === null) return;
    this.fileToSubagentId.byFile.set(sessionFile, id);
  }

  /**
   * [身份换源第一步] 折叠身份腿：事件目录反查 id → fold → light 身份基底。
   * 无事件面 / 反查 miss（无锚字段）/ 无创建事件 → undefined（调用方退 binding）。
   */
  private identityFromFoldByFile(file: string): IdentityHeaderRecon | undefined {
    if (this.eventStreamFace === undefined) return undefined;
    this.ensureFileToSubagentId();
    const id = this.fileToSubagentId?.byFile.get(file);
    if (id === undefined) return undefined;
    return identityFromFold(this.eventStreamFace.foldOf(id), file);
  }

  /** 缓存条目的事件文件戳：负条目无 id → null。 */
  private eventsStampOf(cached: FileCacheValue): Stamp | null {
    return cached.negative === true ? null : this.eventsStampOfId(cached.light.id);
  }

  private projectIndexEntries(): Map<string, SessionsIndexEntry | SessionsIndexNegativeEntry> {
    const entries = new Map<string, SessionsIndexEntry | SessionsIndexNegativeEntry>();
    for (const [file, cached] of this.fileCache) {
      const base = path.basename(file);
      if (cached.negative) {
        entries.set(base, { negative: true, mtimeMs: cached.jsonl.mtimeMs, size: cached.jsonl.size });
      } else {
        entries.set(base, {
          mtimeMs: cached.jsonl.mtimeMs,
          size: cached.jsonl.size,
          id: cached.light.id,
          agent: cached.light.agent,
          task: cached.light.task,
          slug: cached.light.slug,
          startedAt: cached.light.startedAt,
          mainSessionId: cached.light.mainSessionId,
          parentSubagentId: cached.light.parentSubagentId,
          depth: cached.light.depth,
          model: cached.light.model,
          thinkingLevel: cached.light.thinkingLevel,
          // [H2 S3] 来源域随投影入索引：light→索引→重建往返闭合（origin 丢失面与
          // binding 缺失面互补，索引命中路径不再静默抹掉 workflow 身份）。
          origin: cached.light.origin,
          parentRunId: cached.light.parentRunId,
          // [conformance MF-1 / G1] 组身份随投影入索引（v5）：重启后 list {group} 与
          // 冷 resume续聊的组交付依赖本维度在索引命中路径可读；写侧不投影则升版重探
          // 也拿不到值（v5 升版理由见 SessionsIndexEntry.groupId 注释）。
          groupId: cached.light.groupId,
          // v2：事件文件戳（缓存键第四维）与终态落定（索引自承终态域——快路径零内容
          // 读取即可回答「为什么停/何时停」）。
          ...(cached.events !== null
            ? { eventsMtimeMs: cached.events.mtimeMs, eventsSize: cached.events.size }
            : {}),
          // v3：落定统计域随落定入索引（turns/totalTokens——[② 读侧换源] 后 light
          // 统计来自折叠落定，索引自承后快路径不必读事件文件）。round 不入索引
          //（既有缺口，见 buildEntryFromIndex 消费侧登记）。
          ...(cached.stateMarker !== undefined &&
          cached.stateMarker.status === "idle" &&
          cached.stateMarker.reason !== undefined &&
          cached.stateMarker.endedAt !== undefined
            ? {
              receipt: {
                stopReason: cached.stateMarker.reason,
                endedAt: cached.stateMarker.endedAt,
              },
              turns: cached.light.turns,
              totalTokens: cached.light.totalTokens,
            }
            : {}),
        });
      }
    }
    return entries;
  }

  /**
   * [perf] byId 索引直查 light record（单文件 stat 校验，不触发 getFullRecord 的
   * 全量重建）。idToFile 未热（进程重启后尚未扫描过）时返回 undefined，调用方
   * 自行兜底全目录扫描——用于把「跨重启后每条 message 一次 collectRecords 全扫」
   * 降为 O(1) 索引命中。（反查 miss 的索引自愈不在此层——miss 契约被 cold-lookup
   * 链与 binding 测试钉死；manifest 惰性重建挂 mergedRecords，见其注释。）
   */
  findLightById(id: string): SubagentView | undefined {
    const file = this.idToFile.get(id);
    if (!file) return undefined;
    return this.scanFile(file)?.light;
  }

  /**
   * [D3 缺陷五] manifest 兜底的单 id 读取（getMutable / findLightById 双 miss 后的
   * 第三源）：zcode 成员无子 session 文件（不在文件扫描集）、settle 后出内存——
   * 锚定 manifest（锚回填 / 回合落定时物化）是其磁盘唯一载体，run 级全切的成员引擎转发面对它不可达
   * = 无码 plain Error 误入聚合失败名单（分型 readback 失败）。只服务引擎路由解析：
   * 消费的 identity 域字段（origin/parentRunId/engine/engineHandle）在创建/绑定后
   * 不变，陈旧 manifest 的身份域仍可信——不做水位校验（状态域消费方禁用本方法，
   * 状态读取走 mergedRecords 四源合并）。读不到/损坏/状态越界 → undefined。
   */
  findByIdManifestFallback(id: string): SubagentView | undefined {
    const manifestDir = this.getManifestDir?.();
    if (manifestDir === undefined) return undefined;
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(manifestDir, `${id}.json`), "utf8");
    } catch {
      return undefined; // 文件缺失/不可读 = 无兜底形态
    }
    try {
      return manifestToSubagent(JSON.parse(raw) as SubagentManifest) ?? undefined;
    } catch {
      return undefined; // 解析失败 = 保守（与 mergeManifestRecords 坏链侧同款）
    }
  }

  /**
   * [perf] 单子代理详情懒加载：内存 running 子代理投影全量；磁盘子代理全量重建
   * （reconstructFromFile）并套用同一 sidecar 状态矩阵。结果缓存在 FileCacheEntry.full，
   * stat 戳变化时随 light 一起失效。列表 collectRecords 返回 light（无 eventLog/
   * result/turns 等重数据），详情面板/工具 list 按需调本方法补齐。
   *
   * 返回 undefined：id 不存在（内存与磁盘均无）。reconstructFromFile 失败（无
   * assistant message 等）→ 返回 light（无详情可补，缓存哨兵防重复全文重读）。
   */
  getFullRecord(id: string): SubagentView | undefined {
    // 内存 running record 天然全量（recordToSubagent 投影完整活态数据）。
    const mem = this.records.get(id);
    if (mem) return recordToSubagent(mem);

    const file = this.idToFile.get(id);
    if (!file) return undefined;
    const entry = this.scanFile(file);
    if (!entry) return undefined;
    if (entry.full === undefined) {
      const recon = reconstructFromFile(file);
      if (recon) {
        entry.full = buildRecord(recon, {
          state: entry.stateMarker,
          jsonlMtimeMs: entry.jsonl.mtimeMs,
          fullEndedAt: recon.endedAt,
        });
        // [conformance MF-1 / G1] full 重建的组身份补齐：reconstructFromFile 从子文件
        // identity entry 读身份，不承载 groupId（唯一权威 = subagent-created 事件，只进
        // light 探测/fold）；listHandler 富化合并 full 优先——缺齐会在富化时把 light
        // 已恢复的组身份抹掉（list {group} 条目退化为无组，G1 展示面破防）。
        if (entry.full.groupId === undefined && entry.light.groupId !== undefined) {
          entry.full.groupId = entry.light.groupId;
        }
      } else {
        entry.full = entry.light; // 哨兵：无详情可补，后续直取 light（戳变化时重置重试）
      }
    }
    return entry.full;
  }

  // [H4 三轴拆分] buildFileCacheEntry / buildRecord（重建单规则）/ compareRecords /
  // manifestToSubagent / recordToSubagent 已迁 subagent-store-rebuild.ts（投影轴）。

  // [PS-15/T7⑤] 「从缓存与索引移除单文件」的旧私有方法已整体删除：全仓无调用方
  // 的死代码（设计 §4.3 PS-15 实锤，顺手清理，无行为影响）。「文件删除时移除缓存」
  // 的职责实际由 reconstructAll 的消失文件修剪路径承担。

  /** FR-8: 同步读取所有 manifest 记录（封装 ManifestStore.listAllSync，消除反射访问）。 */
  private readManifestsSync(): readonly SubagentManifest[] {
    return this.manifestStore?.listAllSync() ?? [];
  }
}

// ============================================================
// 模块级 helper（buildEntryFromIndex 的索引条目装配）
// ============================================================

/**
 * [crash 回归] 索引命中条目 → 身份基底（IdentityHeaderRecon 显式逐字段装配）。
 *
 * 纪律：禁止改回对象展开——`{ ...hit }` 会把索引统计域字段（number 型 turns/
 * totalTokens、receipt）连同戳字段（mtimeMs/size/events*）整体漏进身份基底：TS 对
 * 展开属性不做多余属性检查，number 型 turns 使 buildRecord 的 "turns" in base
 * 判别误命中全量分支，getDisplayItems 迭代 number 抛 TypeError（生产冷启动扫描
 * 崩溃的根因）。返回类型显式标注 IdentityHeaderRecon = 让 TS 多余属性检查对对象
 * 字面量生效（helper 内混入身份域之外的字段会被编译器拒绝）。
 *
 * 身份域未来新增必填字段时漏拷会被编译器抓到（TS2741）；可选字段漏拷是静默
 * undefined——新增身份字段时必须同步补进本 helper 的拷贝清单。
 *
 * 固定覆盖语义（与展开写法时代一致）：forkDepth 恒 undefined（索引不承载，见
 * SessionsIndexEntry 头注）；stepIndex 恒 undefined（[W0 / D1] 索引命中腿只在无
 * binding 文件时走——scanFile 的 stamps.binding === null 分支，而 binding 是
 * stepIndex 的唯一磁盘载体，索引不承载本字段）；sessionFile 取调用方传入路径
 * （绝对路径不落索引，加载侧由 sessionsDir + basename 重构）；worktree 索引不承载
 * （缺席 = 未启用），不拷贝保持 undefined。origin/parentRunId/groupId 值已过
 * loadIndex 守卫（undefined/string 形态），直传即安全。
 */
function identityBaseFromIndexEntry(hit: SessionsIndexEntry, file: string): IdentityHeaderRecon {
  return {
    id: hit.id,
    agent: hit.agent,
    task: hit.task,
    slug: hit.slug,
    startedAt: hit.startedAt,
    mainSessionId: hit.mainSessionId,
    parentSubagentId: hit.parentSubagentId,
    depth: hit.depth,
    forkDepth: undefined,
    origin: hit.origin,
    parentRunId: hit.parentRunId,
    stepIndex: undefined,
    // [conformance MF-1 / G1] 组身份随 v5 索引入位：漏拷则索引命中路径组身份静默
    // undefined（可选字段漏拷是静默 undefined——本 helper 头注纪律的执行面）。
    ...(hit.groupId !== undefined ? { groupId: hit.groupId } : {}),
    model: hit.model,
    thinkingLevel: hit.thinkingLevel,
    sessionFile: file,
  };
}
