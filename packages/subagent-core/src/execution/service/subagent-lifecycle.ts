// [H3/R3] SubagentLifecycle 聚合（域 #4/#11/#17/#18：回收侧 + close 三路 + cancel +
// finalize 簇）——自 SubagentService 上帝类 strangler 抽取的第三个聚合的**终态迁移
// 写侧**（设计 docs/architecture/subagent-service-decomposition.md §2.1 / §3.3 D5；成员归属
// 以 r0-inventory.md 清单① + 域分区为准）。
//
// [计划变更 D-R3-1] G1「每聚合 ≤700 行」与 R0 八域体量（分区实测 833 物理行）冲突，
// 拆两文件（dev agent 停线报告、主 agent 核验追认）：本文件（终态写侧 #4/#11/#17/#18）
// + subagent-access.ts（读建两侧
// #3/#8/#10/#13）。两文件组间零互调（已验证——终态组方法只消费 deps + 组内互调），
// 各自独立 deps，壳分别装配——聚合间零 import（G2 / R1 打样模式 3）。
//
// 单一职责：子代理的**终态迁移**——dispose 批量回收（含否决记录 #3 的 onParentFork/
// onParentNew 编排性关闭 + GC timer）、close action 三路分流、cancel CAS 抢锁终态、
// finalize 簇（doFinalizeRecord 委托）。**本聚合 = store 与终态迁移入口的唯一宿主
// （D5，H4「意图级写操作」落点）**：H4 后续在本聚合接口侧上收敛持久化。
//
// [R1 打样模式——R3 落地]（模式权威定义见 session-baselines.ts 文件头）
// 1. 依赖注入形态：deps 全晚绑定闭包（构造期零求值）。pi/会话基线运行时可变
//   （initSession 注入 / 复活翻转），断言/调用时经壳 getter 现读；叶子模块实例（store/
//   manifestStore/worktreeManager/modelService/notifyHost）为 #1 留壳共享依赖，getter
//   现读同一实例——深绑测试的 FR 替换语义保持。
// 2. 转发壳写法：壳保留同名方法（含原可见性）单行转发（D3 壳终态保留范围：disposeAllRecords/
//   onParentFork/onParentNew/cancel/recoverManifestTmpFiles）；聚合内部
//   互调（cancelBackground/close 收起 settleOut——旧 closeChatIdle 已改优雅收尾
//   归档/finalizeRecord/promoteSessionFileFromEngineHandle）保持 private，不经壳。
// 3. 跨聚合边收敛（r0-inventory 清单① C-4/C-5/C-6）：
//    - C-5（onRecordFinalizedCleanup 跨域汇聚点，本体在壳 #14 Continuation 协作范围）：
//      deps.onRecordFinalizedCleanup 回调——disposeAllRecords/cancelBackground 直调点
//      与 doFinalizeRecord deps.onFinalized 钩子闭包统一经此回调（现状显式注入形态
//      天然兼容，清单①预判兑现）；R4 抽取 Continuation 协作范围时回调改指聚合显式接口。
//    - C-6（reconcile sweep 装配闭包的终态化委托面）：闭包经壳 late-bound 读取壳
//      转发方法——天然兼容聚合化，壳装配零改动（清单①预判兑现）。
//    - C-4（壳 dispose 直调 continuations.clear）：#14 Continuation 状态清理，壳 dispose
//      编排消费——R4 领地，本单元留置不动（壳直调壳字段，非跨聚合写）。
//    - close/cancel/dispose 对 Continuation 在途回合的打断（deps.abortContinuationTurn
//      回调，同 C-5 邻接面；v13.1 D1 后队列清空语义随内存队列删除退场）。
//    - [collect 退役] 原 cancelBackground 的 collectCoordinator.route 协作（#5
//      SyncCollect 显式 getter 派生视图）随批机制退役删除。
// 4. 只搬不改：方法体除依赖注入通道替换外逐字节保留——本聚合是 H4 落点宿主，写点
//    通道表（r0-inventory 清单②）中 #4 的 promoteSessionFileFromEngineHandle（A 通道
//    唯一 R3 迁移项）+ store.archive（B）+ manifest/sidecar（D/E）原样随迁。

import { toErrorMessage } from "../../core/error-message.ts";

import { getLogger } from "../../core/logger.ts";

import { bestEffort } from "../assembly/best-effort.ts";
// [P1b-1] settle 链收尾单点（finalizeFailed/finalizeAborted workflow origin 分支的
// 终态收尾迁入）。[D1 拆边 Class C] 该单点下沉持久化层（记录级原语：CAS + 委托
// finalizeRecord，零编排语义）——消费点直连 persistence，不再反向 import 编排层。
import { settleWorkflowRecord } from "../persistence/subagent-execution.ts";
import { killRecordChildWithEscalation } from "../engine/host/spawned-children.ts";
import { doFinalizeRecord } from "../persistence/subagent-finalize.ts";
import { pendingBashTaskIdsForSessionFile, type SubagentTurnWriteGate } from "../persistence/subagent-store-turns.ts";
// [AB-01] 计数键派生单源（pi 会话文件名 → sessionId；与角色 sidecar 写点同源）。
import { subagentSessionIdOf } from "../domain/subagent-session-ref.ts";
import type { ModelConfigService } from "../assembly/model-config-service.ts";
import type { NotifyHost, PiLike } from "../notify/notify-host.ts";
import type { SubagentStore } from "../persistence/subagent-store.ts";
import type { WorktreeManager } from "../worktree/worktree-manager.ts";
import { collectWorktreePatch } from "../worktree/worktree-patch-collection.ts";
import type { SubagentClosedReason, SubagentStopReason } from "../domain/subagent-types.ts";
import type { SubagentResult, SubagentState } from "../domain/subagent-model.ts";
// close 分流的结果/提示单源在 assembly/types（工具面回执契约），聚合只消费。
import { CLOSE_BUSY_HINT, type CloseSubagentResult } from "../assembly/types.ts";

const logger = getLogger("subagents");

/**
 * [R1 打样模式 1] 聚合协作 deps——**全部晚绑定闭包，构造期零求值**。
 *
 * 窄结构类型只声明聚合真实消费的通道（不整实例注入）。跨域边两类：
 * - 断言范围（assertReady）：close/cancel 入口的就绪门（本体在 SessionBaselines，壳转发）。
 * - 跨域汇聚回调（onRecordFinalizedCleanup / abortContinuationTurn）：#14 Continuation
 *   协作范围的终态清理与在途回合打断（C-5），壳装配指向壳方法；R4 抽取后改指聚合显式接口。
 *   [collect 退役] 原显式接口协作 getCollectCoordinator（#5 SyncCollect route 投递）
 *   随批机制退役删除。
 */
export interface RecordLifecycleDeps {
  /** [D4 下沉] assertReady 断言（本体在 SessionBaselines，壳转发）。 */
  readonly assertReady: () => void;
  /** SubagentStore（#1 留壳共享依赖；本聚合消费方：批量回收/终态 archive/GC 数据源）。 */
  readonly getStore: () => SubagentStore;
  /** WorktreeManager（终态 worktree 绑定清理，fire-and-forget）。 */
  readonly getWorktreeManager: () => WorktreeManager;
  /** ModelConfigService（doFinalizeRecord FinalizeDeps 形参——独立模块签名要求具体类型）。 */
  readonly getModelService: () => ModelConfigService;
  /** NotifyHost（pending 注销 + close 收起终态通知——旧 closeChatIdle 已改优雅收尾）。 */
  readonly getNotifyHost: () => NotifyHost;
  /** subagent sessionDir（doFinalizeRecord FinalizeDeps.sessionDir——sessionFile 缺失时
   *  磁盘 identity 反查依据；壳构造期同源推导）。 */
  readonly getSessionsDir: () => string;
  /** pi 句柄（manifest 写失败事件 appendEntry；initSession 时点晚绑定，dispose 后 null）。 */
  readonly getPi: () => PiLike | null;
  /** [C-5 显式回调] 子代理终态化路径的宿主侧收尾汇聚点（#14 Continuation 实例清理，
   *  本体在壳）。disposeAllRecords/cancelBackground 直调点 + doFinalizeRecord
   *  deps.onFinalized 钩子统一经此回调。 */
  readonly onRecordFinalizedCleanup: (subagentId: string) => void;
  /** [C-5 邻接回调] Continuation 在途回合打断（#14 continuations Map 消费——cancel/
   *  disposeAllRecords 的立即打断路径：中止回合级 signal + 废弃回合身份）。 */
  readonly abortContinuationTurn: (subagentId: string) => void;
  /** [U5] 在途回合查询（close 忙时拒绝 vs 立即归档分流判据——activeRunId 权威）。 */
  readonly hasActiveContinuationTurn: (subagentId: string) => boolean;
  /**
   * [v13.1 D1a] 目标未结清投递承诺计数（close 回执 `pending:N` 的数据源）。
   * 返回 undefined = 本宿主未接承诺集（未知，不虚构 0——未知与确认为 0 语义不同）。
   */
  /**
   * [v13.1 D1a][AB-01] 目标未结清投递承诺计数（close 回执 `pending:N` 数据源）。参数 =
   * **目标会话 id**——投递记录文件的键空间 = 目标 sessionId（runtime
   * createDiskDeliveryStoreForSession 同键空间；docs/domain-model.md 收件箱聚合身份 =
   * 目标 sessionId）；record.id（sa-/bg-/run- 族）不是合法键，承诺不挂在子代理名下。
   * 缺席 = close 回执省略 pending（未知不虚构 0）。
   */
  readonly countUnsettledDeliveries?: (sessionId: string) => number | undefined;
  /**
   * [subagent-message-steer] chat 域投递承诺计数（close 回执 `pending:N` 的本通道分量）。
   * 键 = record.id（承诺队列文件键族）；缺席/undefined = 本分量省略，与主通道分量
   * 各自未知不虚构 0——两分量都在场时求和（同一 close 回执的两类未结清承诺）。
   */
  readonly countQueuedChatMessages?: (subagentId: string) => number | undefined;
}

/**
 * 域 #4/#11/#17/#18 聚合：子代理终态迁移写侧（R3 自 SubagentService 抽取）。
 */
export class SubagentLifecycle {
  private readonly deps: RecordLifecycleDeps;

  constructor(deps: RecordLifecycleDeps) {
    this.deps = deps;
  }

  // ── 域 #4 回收侧 ──

  /**
   * SP-4: 关闭所有活跃子代理——[U5 / §3.2.5 编排性关闭] 改**自动收起**（设计事件表
   * running+active --编排性关闭--> idle+archived 行 / K10 决策）：
   *
   *   - **立即打断**在途回合（不挂起、不等收尾——主 session 已 fork/new，进程随宿主
   *     回收）：record.controller.abort（级联回合级 signal）+ kill 链记录 + disarm +
   *     Continuation 在途回合打断（deps.abortContinuationTurn）；
   *   - settle 回 idle：stopReason=interrupted-by-parent（parent-shutdown 走
   *     interrupted-by-restart——§3.2.2 host shutdown 行），**不终态化**（旧 CAS
   *     closed+parent-* 退役）；在途回合置放弃回合标记（gate ②判据——迟到回注按标记
   *     丢弃，v4 A-6 僵尸回执防御承接；归档静默 gate ①双重兜底）；
   *   - intent=archived（自动收起：旧 session 树内仍可 message 寻回——终态化会剥夺
   *     寻回，K10 不采用理由）；
   *   - worktree 按收起同款回收（patch 前移归档点 + cleanup，fire-and-forget——本
   *     函数同步签名保持，dispose 停机窗不 await；竞态丢失风险与旧实现一致，由 boot
   *     后 worktree 重建链承接）；
   *   - 归档点补发注销（承接原 emitUnregister 语义，发射点①挂载归档原语）。
   *
   *  [M1 sessionFile 锚点提升] 保留：先于 settle 原语——写侧随之携带真实锚点。
   *
   *  @param reason 关闭原因（parent-fork / parent-new / parent-shutdown——只作日志
   *         与 stopReason 映射输入）
   *  @returns 被收起的子代理数量
   */
  disposeAllRecords(reason: SubagentClosedReason): number {
    const stopReason: SubagentStopReason =
      reason === "parent-shutdown" ? "interrupted-by-restart" : "interrupted-by-parent";
    const runningRecords = this.deps.getStore().listRunningMutable();
    let count = 0;
    for (const record of runningRecords) {
      // [嵌套连带关闭留痕] 活跃的嵌套子（depth>0）随父回合末回收被连带关闭 = 其在跑
      // 工作丢失且宿主注册表无独立接管（U6「每回合=新进程」的结构性限制，2026-09-14
      // 嵌套载体实测：子 workflow 尚未跑完即被 parent-shutdown 关闭，父方对失败无感
      // ——sa-6619371b/sa-d0885b60 现场）。顶层子代理的连带关闭是编排常态不另作声
      // 张；嵌套子的连带关闭值得显式留痕供编排方排查。
      if (record.status === "running" && record.depth > 0) {
        logger.warn(
          `[subagents] disposeAllRecords (${reason}): active nested subagent ${record.id} ` +
            `(depth=${record.depth}, parent=${record.parentSubagentId ?? "?"}) is being torn down with its parent — ` +
            `its in-flight work is lost. Nested dispatch cannot outlive the parent's round (U6); ` +
            `the parent must await nested results within the same round; otherwise check ` +
            `subagent_manage action:'list' includeWorkflow:true to inspect it, then re-run the workflow via workflow_run.`,
        );
      }
      // 回收侧 i：abort 在途 controller（排队的 acquire / 在途 signal listener 立即
      // 感知打断）。幂等：已 aborted 的 controller.abort() 是 no-op。
      record.controller?.abort();
      // 回收侧 ii：杀链记录（SIGTERM + 立即 SIGKILL，收敛 T2④同款）。
      killRecordChildWithEscalation(record.id, `disposeAllRecords (${reason})`);
      // 在途回合打断（Continuation 打断编排的 dispose 侧触发——立即打断不挂起，
      // 在途执行随主 session 分叉作废）。
      this.deps.abortContinuationTurn(record.id);
      // [M1 sessionFile 锚点提升] 先于 settle 原语——写侧随之携带锚点。
      this.promoteSessionFileFromEngineHandle(record);
      if (record.status === "running") {
        // 放弃回合标记（通知 gate ②）：在途回合 {epoch, round}——迟到回注按两步判定
        // 丢弃；标记随 settle 的 binding 快照持久化（跨重启有效）。
        record.lastAbandonedTurn = { reopenGeneration: record.reopenGeneration ?? 0, turn: record.turnIndex ?? 0 };
        const settled = this.deps.getStore().settleSession(record, stopReason);
        if (!settled) {
          // CAS 拒绝 = 竞态抢先收尾（settle 已被其他路径执行）——不重复 settle，
          // 归档面继续（settleOut 幂等）。
          logger.warn(
            `[subagents] disposeAllRecords: settle rejected for ${record.id} (already settled) — archiving continues`,
          );
        }
      }
      // worktree 收起同款回收：patch 前移归档点（未提交改动快照先于 worktree 销毁）
      // + cleanup。fire-and-forget（本函数同步签名；停机窗 await 会阻塞退出）。
      // [S5 修复] 发起先于 settleOut——settleOut 现清 record.worktreeHandle
      //（归档即绑定消亡），async 闭包在首个 await 前的同步段已捕获 handle 局部量，
      // 但发起在前使两写侧的时序不依赖该执行细节。
      if (record.worktreeHandle) {
        void this.archiveWorktreeResources(record, `disposeAllRecords (${reason})`);
      }
      // 自动收起：intent 翻转 archived + `.alive` release + manifest（settleOut，
      // §3.2.4 release 出口①；含 worktreeHandle 清句——S5 修复）。
      this.deps.getStore().settleOut(record);
      // 终态写点补发注销（发射点①挂载收尾原语；reason 词值 = completed——
      // dev 线意图机制清除后的词值形态）。
      this.deps.getNotifyHost().emitPendingUnregister(record.id, "completed");
      count++;
    }
    return count;
  }

  /** SP-4: /fork 新 session 时清理旧子代理。
   *  调用 disposeAllRecords("parent-fork")。由 index.ts 的 session_before_fork handler 触发。 */
  onParentFork(): number {
    return this.disposeAllRecords("parent-fork");
  }

  /** SP-4: /new 创建全新 session 时清理旧子代理。
   *  调用 disposeAllRecords("parent-new")。由 index.ts 的 session_before_switch
   *  （reason==="new"）handler 触发。 */
  onParentNew(): number {
    return this.disposeAllRecords("parent-new");
  }

  /**
   * [M1 Gate B] sessionFile 锚点提升：record.sessionFile 未回填（run 应答未到）但 R4
   * 运行中句柄回填已把引擎上报的子 session 文件路径写进 engineHandle.sessionRef 时，
   * 提升为 record.sessionFile。提升源与 settle 回填（outcomeToAgentResult）同
   * authority（引擎 sessionRef.sessionFile）。
   *
   * 消费方：disposeAllRecords / cancelBackground 的终态化——让 archive entry 与
   * manifest 带真实锚点，重启后 revive/fork-from 可定位子文件。无 engineHandle 或
   * sessionRef 无 sessionFile（handle_ready 前就停机的残余形态）保持 undefined——
   * 该子形态无确定性恢复路径（子文件名 `<ts>_<sessionId>.jsonl` 由子进程生成，
   * 宿主无记录映射），恢复语义降级为「manifest 可见 + fork-from/start 指引」。
   */
  private promoteSessionFileFromEngineHandle(record: SubagentState): void {
    if (record.sessionFile !== undefined) return;
    const sessionFile = record.engineHandle?.sessionRef.sessionFile;
    if (typeof sessionFile !== "string" || sessionFile === "") return;
    record.sessionFile = sessionFile;
  }

  // ── 域 #11 close 三路 ──

  /**
   * close action 的统一行为分流（[v13.1 D1 / design §6 D1] 行三路——忙拒 /abort+归档 /
   * 立即归档，**无第三态挂起**）：
   *
   *   running + !force 且有在途执行
   *                         → **忙时拒绝** `{closed:false, running:true, hint}`（**零副作用**：
   *                           不置收尾意愿、不清队列、不 abort；父重试或改 force:true）
   *   running + force:true  → cancel 语义立即打断（abort + settle interrupted + 放弃回合标记）
   *                           + 随即归档
   *   running + !force 且无在途执行
   *                         → 立即归档收尾（archiveIdleRecord）
   *   idle                  → 立即归档收尾（幂等——已 archived 时 settleOut no-op）
   *
   * 归档=资源收尾（子代理留内存 idle + archived，可寻回续聊），不自动取消未结清投递
   * （承诺保持原状，回执附 `pending:N`；重放对已归档 target 跳过并上报）。
   *
   * @param 子代理目标子代理（getRecordForAction 已校验归属）
   * @param force true=立即终止（中断在途执行）/ false=空闲才归档
   */
  async closeSubagent(record: SubagentState, force: boolean): Promise<CloseSubagentResult> {
    this.deps.assertReady();
    if (record.status === "running" && force) {
      // 立即终止 = cancel 语义（不终态化）+ 归档。cancelBackground 的返回值只反映
      // 「是否有在途执行被中断」，归档幂等恒执行。
      this.cancelBackground(record);
    } else if (record.status === "running" && this.deps.hasActiveContinuationTurn(record.id)) {
      // D1b 忙时拒绝：零副作用（设计裁决“忙时拒绝 + 父重试”取代“记住意愿自动收”）。
      return { closed: false, running: true, hint: CLOSE_BUSY_HINT };
    }
    await this.archiveIdleRecord(record);
    // [AB-01] 计数键 = 目标会话 id（record.sessionFile 派生，sessionIdOfPiSessionFile
    // 单源）：投递记录文件按目标 sessionId 命名，record.id 键永远读不到真实文件（把
    // 「未知」谎报成 0）。无 sessionFile（zcode record / pi spawn 窗未回填）= pending
    // 不可知 → 省略（不回落 record.id——回落即重犯键空间错位）。
    // [subagent-message-steer] 本通道分量（record.id 键承诺队列）与主通道分量各自
    // 未知不虚构 0，都在场时求和（两类未结清承诺同报）。
    const sessionId = subagentSessionIdOf(record);
    const mainChannel = sessionId === undefined ? undefined : this.deps.countUnsettledDeliveries?.(sessionId);
    const chatChannel = this.deps.countQueuedChatMessages?.(record.id);
    const parts: number[] = [];
    if (mainChannel !== undefined) parts.push(mainChannel);
    if (chatChannel !== undefined) parts.push(chatChannel);
    const pending = parts.length === 0 ? undefined : parts.reduce((sum, n) => sum + n, 0);
    return pending === undefined ? { closed: true } : { closed: true, pending };
  }

  /**
   * [U5 / §3.2.5] 归档资源编排（close 意愿动作的资源收尾单点）：
   *   collectPatch 前移（未提交改动快照先于 worktree 销毁——原 doFinalizeRecord
   *   Step 0 机制挂载归档点）→ worktree 立即回收 → store.settleOut（intent 翻转
   *   + `.alive` release + manifest，§3.2.4 release 出口①）→ 归档点补发注销（承接
   *   原 emitUnregister 语义，发射点①挂载归档原语）→ notifyClosed「已收起」提示
   *   （归档提示载体，载荷判据经 toNotifyRecord
   *   的 archived 分支落 closed+completed）。
   *
   * 顺序约束 [v13.1 D1]：close 忙时拒绝后不存在「收尾回合归档」路径——本方法只由
   * 立即路径调用（idle / 无在途执行 / force abort 收敛后）。归档即 gate ①静默，故
   * 调用时必须已在途执行落定（force 路径由 cancelBackground 的 settle 先行保证）。
   */
  async archiveSubagent(record: SubagentState, source: string): Promise<void> {
    if (record.worktreeHandle) {
      await this.archiveWorktreeResources(record, source);
    }
    this.deps.getStore().settleOut(record);
    // 归档点补发注销（pending-notifications registry 记录——通知由通知链自有路径）。
    this.deps.getNotifyHost().emitPendingUnregister(record.id, "completed");
    // 「已收起」提示（[modeless 波1] 全子代理——万物可续下归档提示对任何子代理
    // 都有信息：子代理仍在、可寻回复活）。归档后调用：toNotifyRecord 的 archived
    // 分支放行 closed 载荷。
    this.deps.getNotifyHost().notifyClosed(record, true);
  }

  /**
   * worktree 资源收尾（patch 前移 + cleanup，串行 async 链）。archiveSubagent 与
   * disposeAllRecords（同步链 fire-and-forget）共用——失败 best-effort 留痕不阻断
   * 归档写侧（patch 失败 = 续聊重建时无备份可恢复，形态①降级承接；cleanup 失败
   * = reaper 兜底）。
   */
  private async archiveWorktreeResources(record: SubagentState, source: string): Promise<void> {
    const handle = record.worktreeHandle;
    if (!handle) return;
    const manager = this.deps.getWorktreeManager();
    // patch 前移经单源原语（collectWorktreePatch——与终态收尾 Step 0 同实现，登记
    // §3.1.6；sessionsDir/<branch>.patch，written 才回填防悬空路径）。try 边界与
    // best-effort 标签收敛在原语内（此前 manager 在 try 外取，getter 抛错会外抛）。
    await collectWorktreePatch({
      record,
      getWorktreeManager: () => manager,
      label: `collectPatch (archive ${source})`,
    });
    try {
      // [S5 修复] keepBranch：归档回收释放 checkout（并发写隔离语义达成）但保留
      // 分支——分支是续聊重建依据（reconstruct 按 `pi-sub-<subagentId>` 命名约定 +
      // rev-parse --verify 重建；删了分支 = 重建依据消亡，续聊恒降级 reopen）。
      await manager.cleanup(handle, { keepBranch: true });
    } catch (err) {
      bestEffort(err, `worktree cleanup (archive ${source})`);
    }
  }

  /**
   * 无在跑回合子代理的手动收起（close action 的 idle / 无活进程分支）。
   *
   * 显式回收保活进程（归档后无人再杀它）。随后走 {@link archiveSubagent} 归档编排
   * （不终态化——子代理留内存 idle + archived，message 寻回可续聊）。
   */
  async archiveIdleRecord(record: SubagentState): Promise<void> {
    // [W3] 实际终止在引擎进程内（kill 链记录 + abort 驱动）。
    killRecordChildWithEscalation(record.id, "archiveIdleRecord");
    await this.archiveSubagent(record, "close(idle)");
  }

  // [collect 退役] 原 archiveBatchMembers（批完成自动 close——flush 投递后对成员
  // 静默归档）已随 sync 批机制整体删除。

  // [U5 资源组] idleTimeoutRecycle（idle timer 超时的进程回收）已随 idle timer
  // 机制删除：保活进程无超时回收，归档（close）与 dispose 是仅存的进程回收入口。

  // [v13.1 D1] closeAfterRound 挂起机制已整体退役：close 在途执行 = 忙时拒绝
  // （父重试 / force:true），无「回合结束再归档」消费点（chat 域与 one-shot 域同删）。

  // ── 域 #17 取消 ──

  /** 取消 background record（[U5] cancel = 暂停这一回合：中断 + settle + 放弃回合标记，
   *  不终态化）。false = 子代理非 running（无在途回合可中断——idle/已收尾态）。 */
  cancel(id: string): boolean {
    this.deps.assertReady();
    const record = this.deps.getStore().getMutable(id);
    if (!record) return false;
    return this.cancelBackground(record);
  }

  /**
   * 取消 background record——[U5 / §3.2.5 cancel 行] 新语义：abort 当前回合（Continuation
   * D2 打断编排）→ settle 为 idle + stopReason=interrupted → **置放弃回合标记**
   * lastAbandonedTurn={reopenGeneration, turn}（通知 gate ②判据，随 settle 的 binding 快照
   * 持久化）。**不再终态化**（旧 CAS closed+cancelled + `.state` cancelled tombstone +
   * worktree cleanup + manifest cancelled 全部退役）——子代理留内存 idle 随时可续聊
   * （G4：cancel 不是处决）；取消回合不产生完成通知（settle 簿记既有承接——旧
   * route(子代理) 完成回注删除，中断回合的迟到引擎事件由 gate ②标记判定丢弃）。
   *
   * stop 手段（abort/kill/disarm/在途回合打断）无条件先执行：对 idle 子代理幂等无害，
   * 且保证 cancel 语义 = 进程必死（[M6/T2④] kill 链 + escalation 保留——abort 回合级
   * signal 驱动引擎停回合，kill 链对已退出子进程是幂等记录）。
   *
   * CAS：仅 running 放行（settleSession 内部判定）。没抢到（竞态已 settle）返回 false，
   * 不重复置标记（竞态赢家的 settle 语义优先——[A2-1] 防双收尾精神保留）。
   *
   * @returns true = 中断完成；false = 子代理非 running（无在途回合，cancel 无对象）。
   */
  private cancelBackground(record: SubagentState): boolean {
    record.controller?.abort();
    // [M6/T2④] 显式 kill：abort 回合级 signal 驱动引擎停回合（cancel 帧 → 收敛），
    // killRecordChildWithEscalation 保证镜像/残留进程必死。
    killRecordChildWithEscalation(record.id, "cancelBackground");
    // 在途回合打断（cancel 语义 = 停下这一回合；Continuation 实例保留：子代理未消亡，
    // 续聊经 continuationFor 复用）。
    this.deps.abortContinuationTurn(record.id);
    // [M1 sessionFile 锚点提升] 先于 settle 原语——写侧随之携带锚点（spawn 窗口期
    // cancel 的子代理经 engineHandle 提升后落真实子文件）。
    this.promoteSessionFileFromEngineHandle(record);
    if (record.status !== "running") {
      return false; // 无在途回合可中断（idle / 竞态已 settle）
    }
    // 置放弃回合标记（通知 gate ②判据）：在途回合 {epoch, round}。随 settleSession 的
    // binding 快照持久化（跨重启有效——丢标记 = 中断回合迟到回注防双发失效）。
    record.lastAbandonedTurn = { reopenGeneration: record.reopenGeneration ?? 0, turn: record.turnIndex ?? 0 };
    const persisted = this.deps.getStore().settleSession(record, "interrupted");
    if (!persisted) {
      // settleSession CAS 拒绝 = 竞态抢先收尾（同 [A2-1]——对方收尾语义优先，闭嘴
      // 返回 false）。settleSession 对 .state 写失败 warn 后仍返回 true（回合收尾非终态，
      // 内存态已收尾，磁盘侧滞后由下次收尾/接管补写）。
      return false;
    }
    // pending-notifications：取消回合注销（进程已死从活跃差集移除；reason=interrupted——
    // 词表映射 aborted）。取消回合不产生完成通知（设计 cancel 行——无需额外注销）。
    this.deps.getNotifyHost().emitPendingUnregister(record.id, "interrupted");
    return true;
  }

  // ── 域 #18 finalize 簇（H4 落点 D5）──

  /**
   * D-017 时序收尾：委托 doFinalizeRecord（提取到 subagent-finalize.ts，降低本文件行数）。
   * [Critical #1] cleanup 不因写失败被跳过（写失败在 Step 2 已响亮上报，cleanup 继续；
   * 详见 subagent-finalize.ts）。 */
  async finalizeRecord(
    record: SubagentState,
    result: SubagentResult,
    status: "closed",
    closedReason?: SubagentClosedReason,
  ): Promise<void> {
    // 所有 doFinalizeRecord 生产入口汇聚于本方法：doFinalizeRecord 同步启动并返回在途 promise，
    // 同一同步 turn 内完成登记，后续任一 await 恢复前跟踪已生效，覆盖 idle 翻边到收尾完成的窗口。
    const store = this.deps.getStore();
    const task = doFinalizeRecord(
      {
        worktreeManager: this.deps.getWorktreeManager(),
        store,
        modelService: this.deps.getModelService(),
        pi: this.deps.getPi(),
        emitUnregister: (id, st) => this.deps.getNotifyHost().emitPendingUnregister(id, st),
        // [F-5 修复] 同 closeChatIdle——chat 回合路由注销单一汇聚点钩子
        //（[H1 U2] 汇聚点扩为 onRecordFinalizedCleanup：路由注销 + Continuation 清理）。
        onFinalized: (id) => this.deps.onRecordFinalizedCleanup(id),
        sessionDir: this.deps.getSessionsDir(),
      },
      record,
      result,
      status,
      closedReason,
    );
    store.trackInFlightFinalize(record.id, task);
    await task;
  }

  /**
   * run() 创建期异常的收尾（H1 修复）：createAndConfigureSession 失败会抛，本方法合成
   * failed SubagentResult。返回合成 result 供 runAndFinalize 继续返回（不 re-throw，
   * swallow 策略）。
   *
   * [U5 / §3.2.2 事件表 settle 行] 失败回合**不终态化**（旧 closed+gc 一次性销毁退役）：
   * settleTurn failed（落 idle——与成功 SP-5 同形态 [two-state-convergence U4/D3]，
   * 失败回合同样万物可续 G1；stopReason/批次派生视图归回合结束记录）。CAS 前置检查防
   * cancel/dispose 抢先 settle 后 double bookkeeping（与簿记之间无 await——单线程
   * 同步段原子）。
   *
   * [W3 契约变更⑤退役] 旧 worktree cleanup 随终态化退役：失败回合子代理留内存，
   * worktree 随续聊保留 / 随归档（close）回收。
   */
  async finalizeFailed(record: SubagentState, err: unknown): Promise<SubagentResult> {
    const errMsg = toErrorMessage(err);
    // [R3 写点 CAS] 派发期捕获回合期望元组 + pending 投影（调用方必传口径，读盘现算）。
    const writeGate: SubagentTurnWriteGate = {
      expect: { reopenGeneration: record.reopenGeneration ?? 0, turn: record.turnIndex ?? 0 },
      pendingBashTaskIds: pendingBashTaskIdsForSessionFile(record.sessionFile),
    };
    // durationMs 用真实耗时（startedAt → now），避免失败统计恒为 0 失真。
    const failedResult: SubagentResult = { text: "", turns: record.turnCount, durationMs: Date.now() - record.startedAt, success: false, error: errMsg, sessionId: record.id, toolCalls: [] };
    // [D7 例外族] workflow origin 失败 = 立即终态化（维持现状——workflow agent 结果
    // 由脚本返回值承载，留内存 idle 会绑架 hasRunning / 被误升级 /
    // goal defer 恒挂，设计 D7 连带理由；§1.4 out-of-scope）。
    // [P1b-1] 直写通道删除：closed/gc 终态判定收敛至 worker-message-pump 的
    // settleWorkflowRecord 单点（与 settleOneShotTurn 同款；agent-settled/run-settled
    // 事件流由 pump 状态机接线段承载——静默吞失败路径（workflow-dispatch catch 等
    // 多调用方）经本方法自动接入同一收尾）。
    if (record.origin === "workflow") {
      await settleWorkflowRecord(record, failedResult, "gc", {
        finalizeRecord: (r, closedReason) => this.finalizeRecord(record, r, "closed", closedReason),
      });
      return failedResult;
    }
    // CAS 前置：cancel/dispose 抢先 settle（status 已离 running）则跳过簿记。
    if (record.status === "running") {
      this.deps.getStore().settleTurn(record.id, { kind: "failed", reason: errMsg }, writeGate);
    }
    return failedResult;
  }

  /**
   * S1: 排队中被 abort（[U5] 非 workflow 对齐 cancelBackground 新语义：settle
   * interrupted + 放弃回合标记，不终态化——排队窗 abort 与在途 abort 同为「用户取消」
   * 语义；workflow origin 维持 cancelled 终态化，D7 例外族）。
   */
  async finalizeAborted(record: SubagentState): Promise<SubagentResult> {
    const cancelledResult: SubagentResult = { text: "", turns: record.turnCount, durationMs: Date.now() - record.startedAt, success: false, error: "cancelled by user", sessionId: record.id, toolCalls: [] };
    // [P1b-1] 直写通道删除：workflow origin 的 cancelled 终态化收敛至
    // settleWorkflowRecord 单点（run 域 cancel 语义的运行日志写入 =
    // cancel-requested → 合成 run-settled(cancelled)，由 finalizeRun 单写点承载）。
    if (record.origin === "workflow") {
      await settleWorkflowRecord(record, cancelledResult, "cancelled", {
        finalizeRecord: (r, closedReason) => this.finalizeRecord(record, r, "closed", closedReason),
      });
      return cancelledResult;
    }
    this.cancelBackground(record);
    return cancelledResult;
  }
}
