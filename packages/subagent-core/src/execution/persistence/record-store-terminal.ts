// src/execution/persistence/record-store-terminal.ts
//
// [H4 三轴拆分 / 终态原语轴] SubagentRecordStore 终态/settle/收尾动作原语的实现体：
//   - legacy 终态族（markFinalized / markCancelled——workflow D7 例外族专用，U5 退役）；
//   - settle / 收尾动作族（settleSession / markReopened / settleOut——
//     永久会话模型 §3.2.2/§3.2.5）；
//   - 磁盘终态位翻活（markResurrected）；[collect 退役] 原 sync 批终态
//     （markBatchFinalized）已随批机制删除；
//   - binding settle 快照族（settleSnapshotPatch / fullBindingPayload /
//     persistSettleSnapshot——U7 统计口径的写侧载荷）与写权 release 锚分派
//     （releaseWriteLeaseImpl）。
//
// 变化原因 = 「record 持久化终态/收尾写侧的编排规则」：写序（D8 v7）、锚分派
// （pi/zcode 双路径）、CAS 语义、词汇双写派生视图的选择集中在此文件。
//
// [D7 写侧约束] 本文件不 import 任何 `.alive`/manifest 写函数——
// 七名写函数的调用字面只留在 record-store.ts（检查 R1 与 eslint
// no-restricted-imports 的白名单物理边界），经 TerminalCtx 注入（ctx 字段名
// 刻意避开七名：persistFinalized / acquireLease / releaseLease）。
// 依赖方向单向：terminal → rebuild（派生视图），rebuild/rounds 不回 import 本文件。

import { getLogger } from "../../core/logger.ts";

import { resurrectClosed } from "./execution-record.ts";
import { updateRecordBinding, writeRecordBinding, readRecordBinding, zcodeAnchorBasePath } from "./state-marker.ts";
import type { RecordBinding } from "./state-marker.ts";
import type { SubagentManifest } from "./manifest-store.ts";
import { derivedManifestRecord, hydrateReviveBaseline, recordToSubagent, zcodeRefOf } from "./record-store-rebuild.ts";
import { findForeignLiveInstance } from "./alive-store.ts";
import { abandonedRoundMarkToDiskMark } from "./record-events.ts";
import type { RecordEventInput, RecordEventFoldState } from "./record-events.ts";
import { ResurrectDeniedError } from "../domain/record-types.ts";
import { permanentSessionStatusMachine } from "../domain/record-status-machine.ts";
import { isPiTranscriptRef } from "../domain/record-model.ts";
import type { SubagentClosedReason, SubagentStopReason, TranscriptRef } from "../domain/record-types.ts";
import type { SubagentSession } from "../domain/record-model.ts";

const logger = getLogger("subagents");

/**
 * 终态原语实现的 store 通道（D7 写侧注入）。record-store.ts 构造时绑定真实写函数
 * 与容器方法——注入名刻意避开 R1 七名（writeFinalizedState 等），保证本文件可被
 * check-record-write-surface 扫描而不命中（写侧唯一入口语义仍收敛在 store 家族）。
 */
export interface TerminalCtx {
  /** `.alive` 写权声明（writeAliveMarker 注入位）。 */
  acquireLease: (sessionFile: string, marker: { pid: number; id: string; startedAt: number }) => void;
  /** `.alive` 写权释放（removeAliveMarker 注入位）。 */
  releaseLease: (sessionFile: string) => void;
  /** [D8 v7] manifest 同步写目录（构造时快照；undefined = 纯内存测试形态）。 */
  /** manifest 目录晚绑定取值（rootSessionId 树内分区，写点现取——调用时解引用）。 */
  manifestDir: (() => string) | undefined;
  archive: (record: SubagentSession) => void;
  register: (record: SubagentSession) => void;
  reportSessionTransition: (record: SubagentSession) => void;
  /** manifest 落盘统一通道（record-store.ts 私有 writeManifestPersisted 注入位）。 */
  writeManifestPersisted: (id: string, manifest: SubagentManifest) => void;
  /** 终态 manifest 落盘（record-store.ts 私有 writeTerminalManifest 注入位）。 */
  writeTerminalManifest: (record: SubagentSession) => void;
  /**
   * [W1 / D3 表行 5] 终局事件 + v2 终态条目（record-settled 帧，settleSession 写点；
   * archive 真终局路径同款注入位）。幂等检查（fold 已 settled 跳过）在被调侧。
   */
  settleViaJournal: (record: SubagentSession, endedAt: number) => void;
  /** [W1 / D3] record 事件追加注入位（markReopened 的 record-reopened 帧）。 */
  appendJournalEvent: (record: SubagentSession, input: RecordEventInput) => void;
  /**
   * [② 读侧换源] fold 访问注入位（markResurrected 的 revive 基线水合消费——
   * record-store 构造点绑定 `this.eventStreamFace?.foldOf`；事件流未接线返回
   * undefined = 水合 no-op，与纯内存测试形态对齐）。
   */
  foldOf: (id: string) => RecordEventFoldState | undefined;
  notifyChange: () => void;
}

/**
 * legacy 终态族的共用写序编排（D8 v7；`.state` 落定随 ③ 退场后的现行形态）：
 * binding usage 快照 → archive → 终态 manifest → `.alive` 删除（release 出口①）。
 * markFinalized / markCancelled 差异仅 warn 标签，编排规则单源于此。
 *
 * 失败语义（§3.4）：binding 快照 best-effort 不阻断主流程；磁盘终态由事件流的
 * record-settled 帧判定（落定 sidecar 已退场），本编排不再有「先写落定失败即
 * 整体放弃」的前置失败路径，恒返回 true。
 */
function legacyTerminalWrite(
  record: SubagentSession,
  label: string,
  ctx: TerminalCtx,
): boolean {
  if (record.sessionFile !== undefined) {
    // 终态 usage 快照随 binding 落盘（维持 doFinalizeRecord Step3a 现状——light
    // 列表侧的唯一低成本 usage 源）。binding 内部 best-effort（缺失不造残缺身份）。
    updateRecordBinding(record.sessionFile, {
      totalTokens: record.totalTokens,
      turns: record.turnCount,
      endedAt: record.endedAt,
    });
  } else {
    logger.warn(`[subagents] ${label}: no sessionFile anchor, binding snapshot skipped`, {
      detail: { id: record.id },
    });
  }
  ctx.archive(record);
  ctx.writeTerminalManifest(record);
  if (record.sessionFile !== undefined) ctx.releaseLease(record.sessionFile);
  return true;
}

/**
 * 意图原语：正常终态（含 disposeAllRecords 编排性关闭，reason=parent-*，D8 矩阵）。
 * 只吸收**持久化写侧**——collectPatch / worktree cleanup / pending 注销① / onFinalized
 * 钩子留调用方编排（§3.1 副作用边界）。内存终态冻结（completeLegacyClosed/
 * trySettleLegacyClosed：置 idle + closedReason/stopReason 双写）亦留调用方——状态机操作非文件布局。
 *
 * [U2 桥接期] 永久会话模型下终态概念删除，本原语保留旧持久化编排直至 U5 收尾动作
 * 接线退役（正常收尾归 settleSession、close 终态写点归 settleOut、编排性关闭归新编排）；
 * 磁盘终态读侧 = 事件流折叠单规则（重建一律 idle，stopReason 取折叠落定）。
 *
 * [state-machine-infrastructure M2 机器管辖外登记] 本原语纯持久化收尾、无 status
 * 写点（内存翻边由调用方 trySettleLegacyClosed 先行完成，机器事件
 * settle-legacy-closed 承载）——显式排除，D6-M2 边界声明。
 *
 * @returns true = 持久化写侧完成（落定 sidecar 退场后本编排无前置失败路径）。
 * @deprecated U5 退役（归 settleSession / settleOut / 编排性关闭新编排承接）。
 */
export function markFinalizedImpl(record: SubagentSession, _closedReason: SubagentClosedReason | undefined, ctx: TerminalCtx): boolean {
  // closedReason 已随落定 sidecar 退场无处落盘（legacyTerminalWrite 不消费）——参数
  // 保留（调用方签名兼容），U5 退役时随本原语一并删除。
  return legacyTerminalWrite(record, "markFinalized", ctx);
}

/**
 * 意图原语：取消终态（tombstone）。写序与失败语义同 markFinalized（D8 v7）；差异
 * 仅 warn 标签与语义定位（落定 sidecar 退场后两者持久化编排完全同形）。
 * 统一写点：cancelBackground 终态写侧（record-lifecycle，U2a 迁移）。
 *
 * [state-machine-infrastructure M2 机器管辖外登记] 同 markFinalized——纯持久化
 * 收尾、无 status 写点（内存翻边归调用方 trySettleLegacyClosed），显式排除。
 *
 * [U2 桥接期] 新模型下 cancel = 中断当前回合回 idle（不终态化，stopReason=interrupted）
 * ——U5 意愿动作接线后本原语退役为 settleSession("interrupted") 路径。
 *
 * @deprecated U5 退役（cancel 语义归 settleSession("interrupted") + 放弃回合标记）。
 */
export function markCancelledImpl(record: SubagentSession, ctx: TerminalCtx): boolean {
  return legacyTerminalWrite(
    record,
    "markCancelled",
    ctx,
  );
}

// [collect 退役] 原 markBatchFinalizedImpl（sync 批终态统一写点）已随批机制整体删除。

/**
 * 意图原语：磁盘终态位翻回活态（透明重生回边整体收编，D3c 规格）。
 *
 * acquire-first 顺序（单 try 域原子收敛）：写 `.alive` 写权声明（acquire）→
 * resurrectClosed 内存翻回 + register——acquire 失败**响亮抛错**（禁止 best-effort
 * 吞错续跑：acquire 失败 = 双写风险敞口）。磁盘终态位已随落定 sidecar 退场（③）：
 * 磁盘终态由事件流折叠判定，重开不再需要清理磁盘终态位，`wasClosed` 的翻回由
 * record-reopened 帧表达。reportTransition（entry 上报）留编排层（纯投递副作用，
 * 失败不破坏状态一致性）。
 *
 * 两种接管形态统一（wasClosed 判别）：closed 候选与 running 候选（跨重启磁盘重建）
 * 均 **acquire marker**（「接管即声明」——现状此路径不写 marker 的双写窗随写点统一消灭）。
 * 中间形态推演（G3 单点论证）见设计 D3c (i)(ii)(iii)：三形态无卡死态、无双写窗。
 *
 * [U7 / §3.2.6 锚分派] zcode 锚不再被「no sessionFile anchor」硬拒：写权声明的
 * 物理对象 = 会话库条目（dbPath 单库共享，双宿主开同一 dataDir 时互斥语义与 pi
 * 同构），声明键 = transcriptRef 派生锚基底（zcodeAnchorBasePath）。zcode 无
 * 文件锚（settle 不写落定 sidecar——无文件锚），legacy 删位动作只对 pi 路径。
 * zcode 的异进程占用探针收编到 acquire 点（cold-lookup 探针侧只覆盖 sessionFile
 * 形态——findColdLookupCandidate 对无 sessionFile 候选不探）。
 *
 * [U7 / §3.2.7] revive 统计基线水合先于 acquire/register：冷复活链的 createSubagentSession
 * 产物 turnCount/totalTokens/round/epoch 全部归零，不水合则 register/reportSessionTransition
 * 的 entry 派生视图以归零值 last-writer-wins 覆盖磁盘原值（GUI 快修批次⑤根因）——
 * 事件流折叠（settle/回合落定帧，[② 读侧换源] 后的权威终值）恢复基线，新回合增量
 * 在其上累加（跨回合连续）。
 *
 * @param record 调用方重建的可变 record（createSubagentSession 产物）
 * @param wasClosed 磁盘候选是否为 closed 形态（cold-lookup 的 found.status 判定）
 * @throws Error acquire 或终态位删除失败（含双锚皆缺——无锚点无法声明写权）；
 *         zcode 锚被异进程持有时 ResurrectDeniedError（含 pid 与恢复指引）。
 */
export function markResurrectedImpl(record: SubagentSession, wasClosed: boolean, ctx: TerminalCtx): void {
  const { id, sessionFile } = record;
  const zcodeAnchor = sessionFile === undefined ? zcodeRefOf(record) : undefined;
  // 写权声明键：pi = 子 session 文件；zcode = transcriptRef 派生锚基底。双锚皆缺
  // （无任何可声明的物理锚点）→ 响亮抛错（现行语义保留）。
  const leaseBase =
    sessionFile !== undefined
      ? sessionFile
      : zcodeAnchor !== undefined
        ? zcodeAnchorBasePath(zcodeAnchor)
        : undefined;
  if (leaseBase === undefined) {
    throw new Error(
      `markResurrected(${id}): no sessionFile anchor — cannot acquire write lease; ` +
        `resurrect aborted without touching disk or memory (no half-state).`,
    );
  }
  // zcode 锚 acquire 前探针（pi 路径的探针在 cold-lookup 候选定位统一执行；zcode
  // 形态 cold-lookup 不探——此处收编，放在 try 域外保持「占用拒绝 ≠ acquire 失败」
  // 的错误语义分离）。
  if (sessionFile === undefined) {
    const foreign = findForeignLiveInstance(leaseBase);
    if (foreign) {
      throw new ResurrectDeniedError(
        `another process (pid ${foreign.pid}) is writing this session (${leaseBase}, ` +
          `startedAt=${new Date(foreign.startedAt).toISOString()}); ` +
          `close it or wait for it to exit, then retry.`,
      );
    }
  }
  // [U7 / §3.2.7] 统计基线水合（纯读 + 内存赋值，无副作用——折叠缺失/无落定时
  // 静默保持归零基线）：[② 读侧换源] 读源 = 事件流折叠（ctx.foldOf），原 binding
  // 快照读侧已退场（事件流是唯一事实源）。
  hydrateReviveBaseline(record, ctx.foldOf(record.id));
  try {
    // acquire-first：先声明写权——失败即中止，终态位未删（D3c (i)/(ii) 形态锚）。
    ctx.acquireLease(leaseBase, { pid: process.pid, id, startedAt: Date.now() });
    // 终态落定（`.state` 与旧名 sidecar）已退场（③）：磁盘终态由事件流折叠决定，
    // 重开不再需要清理磁盘终态位——`wasClosed` 的翻回由 record-reopened 帧表达。
    void wasClosed;
  } catch (err) {
    logger.error(
      `[subagents] markResurrected(${id}) failed to acquire/flip terminal position; ` +
        `resurrect aborted loudly (disk keeps a closed-readable shape (possibly via legacy filename), memory unregistered)`,
      { detail: { sessionFile: sessionFile ?? leaseBase, error: err instanceof Error ? err.message : String(err) } },
    );
    throw new Error(
      `markResurrected(${id}): write-lease acquire/terminal-position flip failed for ${sessionFile ?? leaseBase} ` +
        `(${err instanceof Error ? err.message : String(err)}). Recovery: inspect disk (permissions/full) and retry message; ` +
        `terminal state remains closed (possibly via legacy filename), the record stays resurrectable.`,
      { cause: err },
    );
  }
  resurrectClosed(record);
  ctx.register(record);
  // [复活登记 · 设计注] markResurrected 是一切冷查动作（message / close / setModel）
  // 共用的原语，**不在**这里发复活登记——close 与 model switch 对归档 record 的冷查
  // 不跑任何回合，没有配对注销，在此发射会留下永久活跃 pending（goal 永久 defer 的
  // 镜像卡死）。复活登记的发射缝 = 「确定会跑回合」的写点：chat 域 startRound
  // （回合结束注销配对）/ workflow 成员复用（tryReviveWorkflowMember，成员终局注销配对）
  // / run resume（resume-run，run 终局注销配对）。
}

/**
 * manifest 派生视图落盘（settle/收尾/回收共用的写侧单点；写序敏感，
 * 调用方负责决定其后是否接 entry 上报 + 通知——见 commitDerivedTransition）。
 */
function persistDerivedManifest(record: SubagentSession, ctx: TerminalCtx): void {
  ctx.writeManifestPersisted(record.id, derivedManifestRecord(recordToSubagent(record)));
}

/** persistDerivedManifest + entry 上报 + 通知重渲（settle/收尾的标准收尾三元组，写序固定）。 */
function commitDerivedTransition(record: SubagentSession, ctx: TerminalCtx): void {
  persistDerivedManifest(record, ctx);
  ctx.reportSessionTransition(record);
  ctx.notifyChange();
}

/**
 * [U7 / §3.2.4 release 出口] 写权声明 release 的锚分派：pi = 子 session 文件
 * （现行键）；zcode = transcriptRef 派生锚基底（markResurrected acquire 的对称
 * 反向）。双锚皆缺（spawn 窗口期未确立锚）无声明可释——静默跳过（acquire 同形态
 * 硬拒，对称成立）。
 */
export function releaseWriteLeaseImpl(record: SubagentSession, ctx: TerminalCtx): void {
  if (record.sessionFile !== undefined) {
    ctx.releaseLease(record.sessionFile);
    return;
  }
  const zcode = zcodeRefOf(record);
  if (zcode !== undefined) ctx.releaseLease(zcodeAnchorBasePath(zcode));
}

/**
 * 意图原语：回合收尾（settle）。§3.2.2 事件表 settle 行——「回合完成 / 失败 / 中断
 * 收尾」统一落 idle + stopReason 展示值写入；承接 markFinalized / markCancelled
 * 的回合收尾角色（两旧原语 U5 退役）。**不终态化**：record 留内存 idle（随时可接
 * 下一条 message），closedReason 不写（桥接不变量的新侧——settle 产出的 idle 不
 * 携带旧终态遗留位）。
 *
 * CAS：仅 running 可收尾（对 idle record 重复 settle = 非法迁移，拒绝返回 false
 * + warn 留痕——与 trySettleLegacyClosed 抢锁语义同族）。
 *
 * 写序（D8；`.state` 落定随 ③ 退场后的现行形态）：
 *   ① 终态停因/时间由 record-settled 事件帧承载（下方 ④，幂等检查在被调侧）；
 *   ② usage 快照落 binding（§3.2.7 统计口径——binding 快照为基准；含 round 推进）；
 *   ③ manifest 派生视图（settle 非终态 → legacy "running"——session-reader 视角
 *      的活跃成员，§3.2.8 下行映射）。
 *
 * **`.alive` 跨回合保留**（§3.2.4——settle 不释放写权声明，idle record 随时可能
 * 续写同一 transcript）；副作用编排（进程按 idle timer 回收等）留调用方。
 * record.endedAt 不写（非终态，duration 语义保持 running 起算）。
 *
 * @param stopReason 展示值（成功/失败回合用旧值族、中断回合用 interrupted 族——
 *        值域见 types.ts SubagentStopReason；展示 + 排障，U6 起参与 isOccupied 判定）。
 * @returns true = 收尾完成；false = CAS 拒绝（record 非 running）。
 */
export function settleSessionImpl(record: SubagentSession, stopReason: SubagentStopReason, ctx: TerminalCtx): boolean {
  // [state-machine-infrastructure M2 迁移] CAS 前置判定走机器（settle：仅 running 源
  // 合法）——表外拒绝经 result 策略转 warn + return false 保形。
  if (!permanentSessionStatusMachine.transition(record.executionPhase, "settle").ok) {
    logger.warn("[subagents] settleSession: CAS rejected (record not running)", {
      detail: { id: record.id, status: record.executionPhase, stopReason },
    });
    return false;
  }
  record.executionPhase = "idle";
  record.stopReason = stopReason;
  const settledAt = Date.now();
  // [U7 / §3.2.7 统计口径单基准] settle 快照锚分派（U6-D2 交接收编）：
  //   - pi：子 session 文件锚（现行——binding 快照；落定由 record-settled 帧承载）；
  //   - zcode：transcriptRef 派生锚键承载 binding 快照（zcode 无 pi 文件锚是常态
  //     形态非异常，不 warn）；
  //   - 双锚皆缺（spawn 窗口期 / 从未开跑）：warn 留痕（现行）。
  const zcodeAnchor = record.sessionFile === undefined ? zcodeRefOf(record) : undefined;
  if (record.sessionFile !== undefined) {
    // binding 快照。[U5 / §3.2.7] epoch 与放弃回合标记同批落盘（cancel/编排性
    // 关闭的中断回合 settle 是标记的置位点——gate ②判据跨重启有效是硬要求，丢标记
    // = 中断回合迟到回注防双发失效）。[U7] 写点统一为 merge-or-create：binding
    // 缺失（spawn 回填点 best-effort 写失败的窗口）时以 settle 时点的完整身份域
    // 造全载荷（对齐 markReopened 创建先例）——统计基准不因回填点失败而永久丢失。
    persistSettleSnapshot(record.sessionFile, record);
  } else if (zcodeAnchor !== undefined) {
    // [U7 / U6-D2] zcode 锚 settle 快照：锚键基底承载（readRecordBinding/
    // writeRecordBinding 的键形态对 pi/zcode 同构，见 state-marker 注释）。
    // transcriptRef 显式落位（锚键是派生形态，显式字段让 markResurrected 水合
    // 与重启恢复的读侧单源）。
    persistSettleSnapshot(zcodeAnchorBasePath(zcodeAnchor), record, zcodeAnchor);
  } else {
    logger.warn("[subagents] settleSession: no sessionFile anchor, binding snapshot skipped", {
      detail: { id: record.id },
    });
  }
  // ③ [W1 / D3 表行 5] record-settled 帧 + v2 终态条目（settleSession 是终局写点
  // 之一——D3 映射表「archive / settleSession / legacy 终态」；幂等检查在被调侧）。
  // endedAt 取收尾时点（settle 非终态不写 record.endedAt——事件帧的终局时间戳）。
  // **先事件后派生**（[④ 纯索引水位] 写序约束）：manifest 物化嵌 `<id>.events`
  // 水位，事件追加必须在物化之前，水位在写点才构造性新鲜。
  ctx.settleViaJournal(record, settledAt);
  // ④ manifest 派生视图（非终态如实 legacy running）。
  commitDerivedTransition(record, ctx);
  return true;
}

/**
 * 意图原语：带历史重开（reopen，锚失效降级路径 §3.2.3）。同 id 不换——新
 * transcriptRef（pi 新 sessionFile / zcode 新 sessionId）+ round 归零 + epoch+1 +
 * stopReason=reopened；首回合 prompt 的历史摘要注入编排留调用方（U4 reopen 降级
 * 路径接线）。触发方式：仅用户显式 message（不自动重开）。
 *
 * CAS：仅 idle 可重开（running = 一回合在途，非法迁移拒绝）。
 *
 * epoch 持久化（跨重启单调是硬要求，丢 epoch 会被二次 reopen 击穿）：pi 锚经
 * writeRecordBinding 在新 sessionFile 旁落盘完整 binding（新锚旁无存量 binding 可
 * merge——updateRecordBinding 不造新，reopen 的新文件锚必须走创建入口）；
 * [U7 / U6-D2 收编] zcode 锚同款落盘（锚键基底派生，见 zcodeAnchorBasePath）。
 * **binding 写失败 = 拒绝重开**（§3.4 失败语义）：epoch 未落盘时推进内存世代会让
 * 二次 reopen 防撞击穿——内存侧回滚（transcriptRef/round/epoch/stopReason 还原，
 * record 保持原 idle 形态可重试）并返回 false，走调用方既有拒绝路径（reviveOrThrow
 * 响亮报错 + Recovery 指引，不崩进程）。残留 lastAbandonedRound 不迁移（跨 epoch
 * 自然失效，§3.2.7——判定第一步以 record 当前 epoch 为基准丢弃旧世代回注）。
 * `.alive` 写权声明迁移归调用方编排（acquireWriteLease 于新锚确立时）。
 *
 * @returns true = 重开完成；false = CAS 拒绝（record 非 idle）或 binding 持久化
 *          失败（内存侧已回滚，record 保持重开前形态）。
 */
export function markReopenedImpl(record: SubagentSession, transcriptRef: TranscriptRef, ctx: TerminalCtx): boolean {
  // [state-machine-infrastructure M2 迁移] 准入判定走机器自环行（reopened：仅 idle
  // 源合法——不翻边，成功后 record 仍 idle，翻边归调用链紧随的 tryEnterRunning；
  // 不发翻边事件、与翻边判定同词表同构，留域内 CAS 即双轨）。binding 写盘失败 →
  // 逐字段回滚 + return false 契约留域内（D2 事务语义裁决：M2 维持域内实现）。
  if (!permanentSessionStatusMachine.transition(record.executionPhase, "reopened").ok) {
    logger.warn("[subagents] markReopened: CAS rejected (record not idle)", {
      detail: { id: record.id, status: record.executionPhase, engine: transcriptRef.engine },
    });
    return false;
  }
  // 重开前形态快照（binding 写失败时回滚锚点——回滚必须逐字段还原，含 undefined
  // 字段：epoch/stopReason 重开前可能是 undefined，展开 spread 会把 undefined 变成
  // 自有属性，直接逐字段赋值）。
  const prevTranscriptRef = record.transcriptRef;
  const prevRound = record.roundIndex;
  const prevEpoch = record.reopenGeneration;
  const prevStopReason = record.stopReason;
  record.transcriptRef = transcriptRef;
  record.roundIndex = 0;
  record.reopenGeneration = (record.reopenGeneration ?? 0) + 1;
  record.stopReason = "reopened";
  // 锚分派（U7 / U6-D2）：pi = 子 session 文件锚；zcode = transcriptRef 派生锚键
  // 基底（state-marker.writeRecordBinding 键形态对 pi/zcode 同构）。epoch/统计基线
  // 随新锚落盘——旧锚下 binding 保留（历史锚回溯，与 pi 侧旧文件 binding 同族）。
  const anchorBase = isPiTranscriptRef(transcriptRef)
    ? transcriptRef.sessionFile
    : zcodeAnchorBasePath(transcriptRef);
  if (!writeRecordBinding(anchorBase, fullBindingPayload(record, transcriptRef))) {
    // epoch 随 binding 持久化是硬要求（types.ts SubagentEpoch：防撞依赖跨重启单调，丢
    // epoch 会被二次 reopen 击穿）——拒绝重开 + 回滚（错误详情已由 writeRecordBinding
    // warn 留痕，此处补充拒绝语境）。
    record.transcriptRef = prevTranscriptRef;
    record.roundIndex = prevRound;
    record.reopenGeneration = prevEpoch;
    record.stopReason = prevStopReason;
    logger.warn(
      "[subagents] markReopened: binding persistence failed — reopen rejected, record rolled back (retry the message after fixing disk state)",
      { detail: { id: record.id, anchor: anchorBase } },
    );
    return false;
  }
  // [W1 / D3 表行 6] record-reopened 帧（epoch 递增 + round 归零——binding 持久化
  // 成功后写入：事件文件与 binding 的 epoch 同源单点，写失败拒绝重开时事件不落）。
  ctx.appendJournalEvent(record, {
    type: "record-reopened",
    ts: Date.now(),
    epoch: record.reopenGeneration ?? 0,
    round: 0,
    // 事件流自承载绑定侧独有字段（.record-binding 退场的前置）：谱系引用。
    ...(record.transcriptRef !== undefined ? { transcriptRef: record.transcriptRef } : {}),
  });
  ctx.reportSessionTransition(record);
  ctx.notifyChange();
  return true;
}

/**
 * [U7 / §3.2.7] settle 快照的统计域 patch（turns/tokens 终值 + round/epoch/放弃回合
 * 标记——binding 为统计单基准的写侧载荷）。endedAt 取 record 终值（非终态 settle
 * 恒 undefined，与 settleSession「不写 endedAt」语义一致——快照槽位保留供
 * markFinalized/markCancelled 终态路径 merge 复用）。
 */
export function settleSnapshotPatch(
  record: SubagentSession,
): Pick<RecordBinding, "totalTokens" | "turns" | "endedAt" | "round" | "epoch" | "lastAbandonedRound"> {
  return {
    totalTokens: record.totalTokens,
    turns: record.turnCount,
    endedAt: record.endedAt,
    round: record.roundIndex ?? 0,
    epoch: record.reopenGeneration,
    // [B5 泛词消歧 A7] 内存 mark（reopenGeneration）→ binding 磁盘形状（冻结键 epoch）。
    lastAbandonedRound: abandonedRoundMarkToDiskMark(record.lastAbandonedRound),
  };
}

/** binding 身份域子载荷的字段集合（spawn 回填点与 settle/reopen 全载荷共用的那一段）。 */
export type BindingIdentityPayload = Pick<
  RecordBinding,
  | "v"
  | "recordId"
  | "rootSessionId"
  | "parentRecordId"
  | "depth"
  | "agent"
  | "task"
  | "slug"
  | "mode"
  | "startedAt"
  | "round"
  | "model"
  | "thinkingLevel"
  | "worktree"
  | "origin"
  | "parentRunId"
  | "stepIndex"
>;

/**
 * binding 身份域载荷（单源）——写 binding 的两条路径共用：spawn 回填点
 * （run-orchestration.writeBindingForRecord，落地 id→file 身份映射）与
 * settle/reopen 全载荷（fullBindingPayload 的第 1 段）。
 *
 * 为什么必须单源（登记 §3.1.5，两处事故先例 H2 S3 / W0 D1）：载荷是显式逐字段拷贝，
 * schema 补键不会让字段落盘——两处手写时新增身份字段只能靠人肉同步，漏一处即静默
 * 丢字段（origin/parentRunId/stepIndex 都因此出过事故）。差异部分（统计快照与
 * transcriptRef）由 fullBindingPayload 追加。
 */
export function identityBindingPayload(record: SubagentSession): BindingIdentityPayload {
  return {
    v: 1,
    recordId: record.id,
    rootSessionId: record.rootSessionId,
    parentRecordId: record.parentRecordId,
    depth: record.depth,
    agent: record.agent,
    task: record.taskPrompt,
    slug: record.slug,
    mode: record.mode,
    startedAt: record.startedAt,
    // 回填点早于回合结束 +1（恢复值可滞后一拍，RecordBinding.round 注释）；全载荷路径的
    // settle 快照段会用 `record.round ?? 0` 覆盖本值（两路径语义各自保持原样）。
    round: record.roundIndex,
    model: record.model,
    thinkingLevel: record.thinkingLevel,
    worktree: record.worktreeHandle !== undefined || record.hadWorktree === true,
    // [H2 S3 / W0 D1] 来源身份三字段：引擎子文件身份侧在本 sidecar 上，漏写则重启后
    // workflow record 逃过 D1 派生视图过滤 / run 视图步骤索引静默缺失。
    origin: record.origin,
    parentRunId: record.parentRunId,
    stepIndex: record.stepIndex,
  };
}

/**
 * [U7] record → 完整 binding 载荷（merge-or-create 的 create 路径与 markReopened
 * 新锚旁落盘共用——身份域取 settle/reopen 时点的内存 record（齐全非残缺），对齐
 * 「binding 缺失不造残缺身份」原则的合法例外：调用时点 record 身份已定型）。
 *
 * 结构 = 身份域子载荷（identityBindingPayload 单源）+ 统计快照 + 可选 transcriptRef。
 */
export function fullBindingPayload(record: SubagentSession, transcriptRef: TranscriptRef | undefined): RecordBinding {
  return {
    ...identityBindingPayload(record),
    ...settleSnapshotPatch(record),
    ...(transcriptRef !== undefined ? { transcriptRef } : {}),
  };
}

/**
 * [U7 / §3.2.7] settle 统计快照落 binding（merge-or-create）：现有 binding merge
 * patch（updateRecordBinding 既有语义）；缺失时全载荷创建（spawn 回填点 best-effort
 * 写失败的窗口下统计基准不丢——「binding 为单基准」的写侧可靠性收尾）。best-effort
 * 语义同写侧（state-marker.writeRecordBinding 内部 warn 不抛）。
 */
export function persistSettleSnapshot(basePath: string, record: SubagentSession, transcriptRef?: TranscriptRef): void {
  const existing = readRecordBinding(basePath);
  if (existing === undefined) {
    writeRecordBinding(basePath, fullBindingPayload(record, transcriptRef));
    return;
  }
  updateRecordBinding(basePath, {
    ...settleSnapshotPatch(record),
    ...(transcriptRef !== undefined ? { transcriptRef } : {}),
  });
}

/**
 * 意图原语：close 终态写点（动作语义 §3.2.5 close 行）——会话收尾的落定：
 * `.alive` release（§3.2.4 release 出口①——收尾即放弃写权）+ worktreeHandle 清句
 * + manifest 派生视图 + entry 上报。
 *
 * 顺序约束 [写死]：收尾回合 settle → 回合通知送达 → 终态写点 + 注销补发（终态写点
 * 必须在通知链之后，提前调用会丢收尾回合通知）。worktree 回收（patch 落盘前移到
 * 收尾点）与 pending 注销补发的编排留调用方；本原语只吸收写权声明 + worktreeHandle
 * 清句（S5 修复——收尾即绑定消亡，重建检查据 hadWorktree 触发）两写侧。
 *
 * 幂等：release 对缺失 marker 静默、worktree 清句对无 handle no-op（重复 close /
 * dispose 重复调用无害）。record 留内存 idle（收尾 ≠ 内存回收——占用位不动，
 * message 随时可续聊复活）。
 *
 * session-reader 下行映射（§3.2.8）：本原语经 derivedManifestRecord 映射——
 * 收尾 record（idle、无 closedReason）legacy status="running" +
 * executionStatus="idle"（两态权威词）双写。对外契约只有 running/ended 两态，
 * 旧版 session-reader 视其为活跃成员（行为变化登记：原「归入已完成分区」的
 * archived→closed 下行随 intent 概念删除而退役，§3.4 方案 A 裁决）。
 *
 * [state-machine-infrastructure M2 机器管辖外登记] close 收尾写入 journal 记录
 * 清句（写权 release + worktreeHandle 清句），无 status 写点——显式排除。
 *
 * @returns true = 终态写点完成（幂等，恒 true）。
 */
export function settleOutImpl(record: SubagentSession, ctx: TerminalCtx): boolean {
  // [S5 修复] worktree 绑定随收尾消亡：调用方（archiveSubagent / disposeAllRecords）
  // 已在收尾前完成 patch 前移 + worktree 回收，handle 指向已删目录——残留会让
  // Continuation 重建检查（!record.worktreeHandle 判「绑定丢失」）永不触发，续聊
  // spawn cwd 回落已删目录。清句前先置 hadWorktree（此后 entry/binding 的 worktree
  // 派生视图与重建检查判据均由本标志承载——与 execute 创建点置位呼应）。幂等：无
  // handle 时 no-op（重复收尾零影响）。
  if (record.worktreeHandle !== undefined) {
    record.hadWorktree = true;
    record.worktreeHandle = undefined;
  }
  releaseWriteLeaseImpl(record, ctx);
  commitDerivedTransition(record, ctx);
  return true;
}

