// [D4-① 通知簇职责轴] background 完成通知的 host 面——原 SubagentService 私有通知簇
// （notifyComplete / notifyClosed / piAdapter / toNotifyRecord / emitPendingRegister /
// emitPendingUnregister + notifier 实例持有）整体搬移至此（行为逐字节等价：搬移 +
// 依赖注入，不重写逻辑）。变化原因：改通知文案 / dedup 身份 / 放行检查 / pending 注册
// 注销协议，只改本文件；Service 只保留编排与依赖注入（getPi / isIdle）。
//
// 对账补投挂点（completion-signal-delivery D5/D7② 三入口，编排互调
// notify-reconcile.ts 的唯一对账函数）：
//   ① session_start——revive()（SubagentService.initSession 链内无条件调用，含
//      /new /resume /fork）；
//   ② agent_settled——revive() 内经 pi.on("agent_settled") 订阅（回合收尾兜底边沿；
//      受 pi 注入时点约束——构造期 pi 为 null，订阅只能在 initSession 注入 pi 之后
//      落位；per-pi 实例恰一次，session 替换随旧 pi 消亡、新实例重新注册——RL13
//      同款构造性防累积论证）；
//   ③ 切回补强（__taiji_bg_reconcile__）——pi 命令名全局唯一（base-tool-enhance 注册），
//      core 包内无触发源，生产接线 = 扩展侧经 Service 单例转发方法
//      （SubagentService.runNotifyReconcileMaintenance）调本 host 公开的 runReconcile
//      （reason="resume"；对账事实源与补投出口 notifier 均在本 host 内装配，扩展侧
//      无法直构 deps——包导出的编排函数供自装配 source 的宿主直调，非生产接线通道）。
// 对账事实源经 NotifyHostDeps.getReconcileSource 注入（可选——缺席 = 对账不挂，
// 既有构造方零改动行为不变；生产构造点恒注入，见 subagent-service.ts）。

import { displayAgentName } from "../../shared/agent-ref.ts";
import { isLegacyClosedSettled, snapshot } from "../persistence/execution-record.ts";
// [§1.4 (b)] pi 通知通道 best-effort 执行（stale 分诊 + 留痕不冒泡）。
import { bestEffortPiCall } from "../assembly/best-effort.ts";
import {
  runNotifyReconcileMaintenance,
  type NotifyReconcileSource,
} from "./notify-reconcile.ts";
import { getLogger } from "../../core/logger.ts";
import { NOTIFY_CUSTOM_TYPE, createNotifier } from "./notifier.ts";
import type { BgNotifier, BgNotifyRecord, NotifierHost } from "./notifier.ts";
import { PENDING_REGISTER_ENTRY_TYPE, PENDING_REVIVE_EPOCH_KEY } from "@zhushanwen/extension-protocol";
import { groupCollectId, isGroupMemberOfOwnBaseline } from "../domain/group-types.ts";
import type { SubagentSession } from "../domain/record-model.ts";

const logger = getLogger("subagents");

/** Pi ExtensionAPI 的最小接口（duck-typed）——原定义于 subagent-service.ts，随通知簇
 *  （piAdapter / emitPending* 的依赖）搬移至此并导出（Service 的 session 注入参数仍引用）。
 *  subagent-service 直接调 pi.sendMessage 发 background 完成通知（BgNotifier 边沿即投，
 *  判重由投递日志按 notifyId 承载），不委托 pending-notifications EventBus 中继——
 *  后者只管 registry 不参与通知发送。 */
export interface PiLike {
  appendEntry(customType: string, data?: unknown): void;
  events: { emit(channel: string, data: unknown): void };
  sendMessage(
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" }, // g4-allow: 类型注解——PiLike 接口形状（pi.sendMessage 签面子集），非投递调用
  ): void;
  /** 订阅 pi 事件（D8：notifier 的 settled 边沿订阅用 'agent_settled'）。
   *  0.84.4 的 on 返回 void 且无 off；pi 1.0.0 起 on 返回 unsubscribe
   *  （dist/core/extensions/loader.js createExtensionAPI.on）——本接口保持 void 签名，
   *  退订语义仍由调用侧 disposed 标志包装兑现（不依赖退订通路）。
   *  可选：旧测试 mock pi 可能未实现 on，缺省时 notifier 退化为内核退避路径。 */
  on?(event: "agent_settled", handler: () => void): void;
}

/** NotifyHost 的依赖注入（Service 侧供给，全部惰性求值——pi/session 级状态运行时可变）。 */
export interface NotifyHostDeps {
  /** 当前 pi session handle（session_start 注入 / shutdown 置 null）。 */
  getPi: () => PiLike | null;
  /** 主 agent isIdle 查询（ctx.isIdle，initSession 注入；未注入时 undefined）。 */
  getIsIdle: () => (() => boolean) | undefined;
  /**
   * 本进程派发者身份（组员抑制判据的 baseline 段——isGroupMemberOfOwnBaseline 的
   * G4 比对段，与 GroupTracker / 对账候选同源）。可选：未注入按 undefined（根层
   * 形态）判定——生产构造点恒注入（subagent-service：execNesting.baseline()?.recordId，
   * 与 groupTracker 的 baselineRecordId 装配同式）。
   */
  getBaselineRecordId?: () => string | undefined;
  /**
   * 对账补投事实源（completion-signal-delivery D5/D7② 可选注入——缺席 = 对账不挂，
   * 既有构造方零改动）。生产构造点供给：records 全量（终态态）+ 主 session entries
   * 读取（notify-reconcile.readSessionEntriesFromFile 同源闭包）。
   */
  getReconcileSource?: () => NotifyReconcileSource | undefined;
}

/** 通知簇 host 面（Service 经此消费；notifier 实例封装在内部不外露）。 */
export interface NotifyHost {
  /** background 完成回注（原 Service.notifyComplete）。 */
  notifyComplete(record: SubagentSession): void;
  /** [C-1] close 归档提示通知（原 Service.notifyClosed；[modeless 波1] 全 record）。 */
  notifyClosed(record: SubagentSession, emptyBody?: boolean): void;
  /**
   * pending-notifications 注册（原模块函数 emitPendingRegister，pi 经 deps 取）。
   * 只覆盖「id 首次出生」的登记（新建 record / 新 run）。
   */
  emitPendingRegister(id: string, name?: string, collectRootId?: string): void;
  /**
   * [M2] record 维度的 pending 登记路由（组成员改走组级——单漏斗）：record.groupId 在场
   * → 登记 `group:<groupId>`（revive 申报形——组可在交付后经新成员重新激活，listener
   * 对「id 仍活跃」的同世申报去重，重复派发不产生第二条 entry）；缺席 → 既有成员登记。
   * 消费方 = run-orchestration 两处派发落点。
   */
  emitPendingRegisterForRecord(record: SubagentSession): void;
  /**
   * [复活登记] 终态翻活续跑的 pending:register 补发（reviveEpoch 申报）——revive 是
   * 「同一 id 重新进入运行态」，差集按世代抵消判定，早世代注销不再永久抵消本世
   * （否则运行中实体在 pending 差集里结构性缺席，goal 防线据此放行 continuation）。
   *
   * 载荷装配单点（collectRootId = record.parentRunId 的归并约定只在此一处）。
   * 发射缝与配对注销（判据 = 「确定会跑」的写点）：
   *   - chat 域 startRound（SubagentRecordStore 注入位）——回合结束 settleRound 注销配对；
   *   - workflow 成员复用 tryReviveWorkflowMember——成员终局注销配对；
   *   - run resume（resume-run）——run 终局注销配对。
   * close / model-switch 对归档 record 的冷查（markResurrected）**不发**——不跑回合、
   * 无配对注销，发了就是永久活跃幻影（goal 永久 defer）。
   */
  emitPendingReviveRegister(record: SubagentSession): void;
  /** pending-notifications 注销（原模块函数 emitPendingUnregister）。 */
  emitPendingUnregister(id: string, reason: string): void;
  /** record → BgNotifyRecord 映射（notifyComplete/notifyClosed 与 Continuation
   *  成功回合直发通道共用；检查放行逻辑单一权威在本文件）。 */
  toNotifyRecord(record: SubagentSession): BgNotifyRecord | undefined;
  /** 单条直发——已越过 toNotifyRecord 检查的成品通知（Continuation 失败回合直投）。 */
  notify(record: BgNotifyRecord): void;
  /** dispose 的逆操作（initSession 复活，原 notifier.revive 委托）。 */
  revive(): void;
  /**
   * 对账补投维护链的外部触发通道（completion-signal-delivery V4b 入口③切回补强的
   * 生产接线面——扩展侧经 SubagentService 单例转发方法调用，reason="resume"）。
   * 入口① session_start（revive 内自挂）与入口② agent_settled（订阅自挂）不经本
   * 方法（服务内已自挂，扩展侧重复转发会造成同边沿双派发）；三入口经同一编排函数
   * （RL12 判据单一），事实源缺席语义与失败吞掉纪律同内部通道。
   */
  runReconcile(reason: string): void;
  /** dispose 前冲刷待发通知（原 notifier.flushPendingNotifications 委托）。 */
  flushPendingNotifications(): void;
  /** 丢弃 pending 通知（原 notifier.dispose 委托）。 */
  dispose(): void;
}

/** pending-notifications 注册/注销 helper（避免重复代码）。
 *  name 是 GUI pending 通知的显示名——取 basename 短名（displayAgentName），
 *  完整路径仍走 record.agent（env 注入 / 持久化）。
 *  [§1.4 (b)] emit 经 bestEffortPiCall 包装：可选链只防 null 不防 stale（会话替换窗内
 *  旧句柄每个方法 assertActive 抛错，PS-30）——stale 抛错留痕（warn 一次）不冒泡，
 *  不得升格为未处理 promise 拒绝（pi rpc 模式无未处理拒绝处理器，Node 默认 exit 1）。 */
function emitPendingRegister(
  pi: PiLike | null,
  id: string,
  name?: string,
  collectRootId?: string,
): void {
  bestEffortPiCall(pi, "pending:register emit", (active) => {
    active.events.emit(PENDING_REGISTER_ENTRY_TYPE, {
      id,
      type: "subagent",
      name: name ? displayAgentName(name) : id,
      ...(collectRootId !== undefined ? { collectRootId } : {}),
    });
  });
}

/** 复活登记载荷装配单点（语义见接口 emitPendingReviveRegister）——单条事件承载
 *  reviveEpoch 申报（申报必须在登记事件自身上，差集世代判据按「该 id 第 n 条
 *  register」计数，拆两条会被 listener 的重复注册门吞掉）。 */
function emitPendingReviveRegister(pi: PiLike | null, record: SubagentSession): void {
  bestEffortPiCall(pi, "pending:revive-register emit", (active) => {
    active.events.emit(PENDING_REGISTER_ENTRY_TYPE, {
      id: record.id,
      type: "subagent",
      name: displayAgentName(record.agent),
      ...(record.parentRunId !== undefined ? { collectRootId: record.parentRunId } : {}),
      [PENDING_REVIVE_EPOCH_KEY]: true,
    });
  });
}

function emitPendingUnregister(
  pi: PiLike | null,
  id: string,
  reason: string,
): void {
  bestEffortPiCall(pi, `pending:unregister emit (id=${id})`, (active) => {
    active.events.emit("pending:unregister", {
      id,
      reason,
    });
  });
}

/** [M2] 组级 pending 登记（revive 申报形——见 emitPendingRegisterForRecord 注释）。
 *  name = groupId（组键无路径，displayAgentName 归一不需要）。 */
function emitPendingGroupRegister(pi: PiLike | null, groupId: string): void {
  bestEffortPiCall(pi, `pending:register emit (group=${groupId})`, (active) => {
    active.events.emit(PENDING_REGISTER_ENTRY_TYPE, {
      id: groupCollectId(groupId),
      type: "subagent",
      name: groupId,
      [PENDING_REVIVE_EPOCH_KEY]: true,
    });
  });
}

/** 通知簇工厂：notifier 实例随本函数创建并封装（原 Service 构造器
 *  `createNotifier(this.piAdapter())` 的等价形态）。 */
export function createNotifyHost(deps: NotifyHostDeps): NotifyHost {
  /** notifier 的 NotifierHost 适配器（绑定到 pi.sendMessage + store 查询）。 */
  const piAdapter = (): NotifierHost => {
    return {
      sendMessage: (message, options) => {
        // [§1.4 (b)] best-effort：stale pi 抛错留痕不冒泡（§1.4 (b) 同款理由）。
        bestEffortPiCall(deps.getPi(), "notifier sendMessage", (active) => {
          active.sendMessage(message, options);
        });
      },
      isIdle: () => deps.getIsIdle()?.() ?? true,
      // [must-fix #4 / D8] settled 边沿订阅，与 isIdle 同源（session_start 注入的 pi）。
      // 只注入原生订阅能力；disposed 标志包装（退订语义）在 notifier 的 port 装配完成。
      // [§1.4 (b)] best-effort：stale pi 抛错留痕不冒泡。
      onAgentSettled: (handler) => {
        bestEffortPiCall(deps.getPi(), "agent_settled subscribe", (active) => {
          active.on?.("agent_settled", handler);
        });
      },
    };
  };

  const notifier: BgNotifier = createNotifier(piAdapter());

  // ── 对账补投编排闭包（completion-signal-delivery D5/D7② 三入口唯一编排）──
  //
  // source 缺席（deps.getReconcileSource 未注入 / 装配异常窗）= 对账不挂（返回空
  // 结果形态）——与端口缺席降级同款缺席语义，留 debug 痕（缺席是装配级状态而非逐
  // 条通知事件，不逐边沿 warn 刷屏）。
  let reconcileSourceAbsentWarned = false;
  const runReconcile = (reason: string): void => {
    const source = deps.getReconcileSource?.();
    if (!source) {
      if (!reconcileSourceAbsentWarned) {
        reconcileSourceAbsentWarned = true;
        logger.debug(
          "notify reconcile skipped: reconcile source not wired (check NotifyHostDeps.getReconcileSource at construction)",
        );
      }
      return;
    }
    // 编排内部自捕获失败记 warn（对账失败无害，下一边沿幂等重查）——async fire 型
    // 调用防 unhandled rejection（bash 域编排同款论证）。
    void runNotifyReconcileMaintenance({
      reason,
      source,
      notifyCustomType: NOTIFY_CUSTOM_TYPE,
      submitNotify: (record) => notifier.notify(record),
      // 组交付覆盖位的 G4 比对段（与 toNotifyRecord 漏斗同一来源——候选排除与
      // 漏斗静默判据单源，防「漏斗拦了、对账复活」的通道间漂移）。
      baselineRecordId: deps.getBaselineRecordId,
    }).catch(() => {});
  };

  // agent_settled 订阅（②入口）：订阅时点受 pi 注入约束——构造期 pi 为 null，在
  // revive()（initSession 注入 pi 之后）落位。per-pi 实例恰一次（boundPi 防重——
  // 同一 pi 实例上重复 initSession 不重复注册）；session 替换随旧 pi 消亡（pi 侧
  // eventBus 重建，RL13 同款构造性防累积），新实例经下次 revive 重新注册。
  let boundPiForSettled: PiLike | null = null;
  const ensureSettledSubscription = (): void => {
    const pi = deps.getPi();
    if (pi === null || pi === boundPiForSettled) return;
    boundPiForSettled = pi;
    pi.on?.("agent_settled", () => runReconcile("agent_settled"));
  };

  /** record → BgNotifyRecord（notifier.notify 入参映射，内部不外露）。
   *  v4 B-1：检查放行 closed（终态，含 cancelled）、idle（对话模式回合完成，notify 主 agent G1）
   *  或 isResumable（running + 无活进程——SP-5 one-shot 成功完成 / MF-6 失败回合回退）。
   *  正在执行（running + 活进程 + 非 timer-armed）返回 undefined（调用方 notifyComplete 跳过）。
   *  SP-1: closed 统一终态，closedReason 由 BgNotifyRecord 携带。
   *  [U5] archived 放行：归档编排的 notifyClosed「已收起」提示载体——归档后 record
   *  idle 且无 closedReason（新 settle 语义），旧三判据全 false 会吞掉提示；archived
   *  → closed 载荷（completed 文案族）。 */
  const toNotifyRecord = (
    record: SubagentSession,
  ): BgNotifyRecord | undefined => {
    // [H2 W2 / D6] workflow origin 回注全静默（单漏斗 origin gate）：完成/关闭/失败
    // 回注经此全部拒绝——workflow agent 结果由脚本返回值承载（无 message 对端），
    // 回注只会把已隐藏的 record 通知主 agent（设计 D6 出口枚举化；失败回注同静默，
    // v3 扩）。单漏斗盖住全部调用点（notifyComplete/notifyClosed/Continuation 成功
    // 回合直发通道全经此，禁止散改调用点）；监督器 steer 通知族不经本漏斗——随
    // adopt 豁免对 workflow record 零触发。
    if (record.origin === "workflow") return undefined;
    // [subagent-domain-redesign §6.2 M2 / G4 单源细化] 本派发者组员的成员级通知静默，
    // 组交付（group-delivery）是唯一出口（含续聊回合——GROUP_DELIVERY_RULE 承诺
    // "messaging a member produces the next delivery"，回合应答若另投即与下一轮组
    // 交付双投）。判据消费谓词单源 isGroupMemberOfOwnBaseline（与 tracker 边沿 /
    // 对账候选共用）：groupId 非空且 parentRecordId === 本进程 baseline。groupId
    // 非空但非本派发者的 record 不静默——它的组交付不存在（tracker G4 不跟踪、组
    // 账本不覆盖），静默即丢通知（旧版无 baseline 段的全拒正是该缺口）。
    if (isGroupMemberOfOwnBaseline(record, deps.getBaselineRecordId?.())) return undefined;
    const snap = snapshot(record);
    // [W2/V3 D5 桥接判据收敛] 旧「closed 终态」读形态 ⟺ isLegacyClosedSettled（唯一
    // 权威谓词，execution-record.ts）。[U5] 新 settle 路径（settleSession/settleRound）产的 idle/resumable
    // 不携带 closedReason——gate 三元组（notifier.notifyGateAllowsDelivery）在消费点
    // 承担归档静默/放弃回合标记阻断，本映射只管载荷形态。
    const legacyClosed = isLegacyClosedSettled(record);
    // [N1] 放行谓词（[D1c] isResumable 退役后直读 status）：旧终态遗留形态放行；回合结束
    // 收尾 idle 放行（失败回合 settle 同形态——[U5] 万物可续，失败通知可达）；在跑回合
    // （running）静默。载荷派生视图分支不受影响：回合结束收尾 idle 统一走 running 载荷
    //（[modeless 波1·SP-5]）。拦截集不变：running 仍静默。
    if (!legacyClosed && record.executionPhase !== "idle") {
      return undefined;
    }
    // legacyClosed → BgNotifyRecord.closed（旧终态遗留文案族）；回合结束收尾
    // idle（含失败回合回退）→ running（回合完成，等待 message 续）。
    // [modeless 波1·SP-5 统一] one-shot 成功回合不再折 closed——统一 idle 留守 +
    // 回合结束通知带 result（closed 载荷只留给 legacy 终态遗留 / 归档提示；
    // record 的 closed 终态通知延到 idle GC 到期归档后的需要时点）。worktree patchFile
    // 的 git apply 提示仍在 closed+completed 分支文案——one-shot worktree 回合结束通知
    // 随 SP-5 统一迁移 running 形态，patch 回收指针改由 result 回合通知后的
    // fork/close 流程承接（GUI 波 4 收尾）。
    const notifyStatus: BgNotifyRecord["status"] = legacyClosed ? "closed" : "running";
    return {
      id: snap.id,
      status: notifyStatus,
      agent: snap.agent,
      model: snap.model,
      result: snap.result,
      error: snap.error,
      startedAt: snap.startedAt,
      // [U8 / 设计 §3.3 D5 耗时来源] endedAt 物化域 = running 回合结束——在派生视图边界一次
      // 合成固定值（进返回对象的数值不随调用方读取时刻增长）。根因：回合结束收尾
      // settleRound 不写内存 endedAt（「终态冻结信号」不变量），running 回合结束载荷的
      // endedAt 恒缺失 → bg-notify 边界行的耗时恒不显。域外分支不合成新值（原值
      // 透传：legacyClosed 有则透传、无则保持 undefined）；收尾提示经 notifyClosed
      // 复用本映射 → 物化判定必须落在派生视图边界而非各调用点。快照已有值优先
      // （settleRoundFailed / drain-drop 两条自带 endedAt 的既有构造路径保真）；
      // record 内存零触碰——本函数只读快照，不回写 record.endedAt。
      // [collect 退役 merge] 原批成员物化维度（batchMember 折 closed 同缺内存值）
      // 随批机制删除移除。
      endedAt: notifyStatus === "running" ? (snap.endedAt ?? Date.now()) : snap.endedAt,
      patchFile: record.patchFile,
      // round 透传给 notifier 的 dedup key（对话模式按回合去重，G1 决策 9）。
      round: record.roundIndex,
      // [U5 / §3.2.3] 世代透传（notifyId 的 epoch 防撞段——reopen 后 round 归零不与
      // 历史回合撞键）。
      epoch: record.reopenGeneration,
      // SP-1: closedReason 透传给 notifier（L2 原因，供通知文案按需展示）。
      closedReason: record.closedReason,
      // [subagent-observability §3.3.7①] 回合落定事实透传（回合应答文案五分支判定输入
      // ——failure/停因/接管三态；缺省 = 回合落定缺席的迁移期回落帧，文案回落旧形态）。
      ...(record.lastRound?.failure !== undefined ? { lastRoundFailure: record.lastRound.failure } : {}),
      ...(record.lastRound?.engineStopReason !== undefined
        ? { lastRoundStopReason: record.lastRound.engineStopReason }
        : {}),
      ...(record.lastRound?.promptDisposition !== undefined
        ? { lastRoundDisposition: record.lastRound.promptDisposition }
        : {}),
      // [modeless 波1] sessionFile 全体透传：通知末尾追加 Full transcript 指针行
      //（全文恢复通道，见 notifier.buildLlmContent）。万物可续——每个 record 都要
      // 能被 message/fork 定位（旧「仅 chatMode 透传」随 chatMode 消亡）。
      sessionFile: record.sessionFile,
    };
  };

  return {
    /** background 完成回注（record → BgNotifyRecord 映射 + notifier.notify）。
     *  正在执行（running + 活进程 + 非 timer-armed）静默跳过——notify 只对 closed
     *  （legacy 终态遗留）或回合结束收尾 idle（[modeless 波1] 全 record：回合完成 /
     *  失败回合回退）有意义。SP-1: closed 统一终态（done/failed/crashed 合并），
     *  closedReason 携带 L2 原因。 */
    notifyComplete(record: SubagentSession): void {
      const notify = toNotifyRecord(record);
      if (notify) notifier.notify(notify);
    },

    /** [C-1] close 归档提示通知（设计 D2：正文空/本回合增量 + sessionFile 指针行）。
     *
     *  与 notifyComplete 的差异只在 dedup 身份与回合统计：归档提示必须与最后一回合的
     *  回合通知区分（回合通知 key=`id:round`），否则同 key 被投递日志按 notifyId 永久
     *  判重吞——close 后父 agent 永远收不到带指针行的归档提示（审查 C-1）。故 round 置
     *  undefined（key 回退为裸 id），回合数改经 totalRounds 进文案
     *  "completed after N rounds."（C-2）。
     *
     *  close 归档语义调用（archiveSubagent——markArchived 成功后；[modeless 波1] 全
     *  record 归档均提示，旧 chatMode 门随字段消亡删除——万物可续下「已收起」对
     *  任何 record 都是有信息的：record 仍在，可寻回复活）。cancel 走 cancelBackground
     *  自己的注销发射，不经本方法。幂等性：两条 close 路径均由 closeSubagent 的
     *  status 分流检查（幂等 no-op）/ CAS 抢锁保证只执行一次，本方法自身不重复发送；
     *  迟到的回合收尾 .then 通知与回合通知同 key=`id:round`，被投递日志按同 key 永久
     *  判重吞，不构成第三条。 */
    /** @param emptyBody true = 归档提示正文置空串（D2 路径②）。W16 P-1 修复后
     *  close 终态的 doneResult.text 改用 record.result 保真（close 终态
     *  subagent-record entry 的 result 不抹空回合结束真实值），「正文空」不再由合成空
     *  text 的副作用承载，改为显式参数——持久化 result 与通知正文两个关注点解耦。 */
    notifyClosed(record: SubagentSession, emptyBody = false): void {
      const notify = toNotifyRecord(record);
      if (!notify) return;
      notify.round = undefined;
      notify.status = "closed";
      if (emptyBody) notify.result = "";
      if (record.roundIndex != null) notify.totalRounds = record.roundIndex;
      notifier.notify(notify);
    },

    emitPendingRegister(id: string, name?: string, collectRootId?: string): void {
      emitPendingRegister(deps.getPi(), id, name, collectRootId);
    },

    emitPendingRegisterForRecord(record: SubagentSession): void {
      // [M2] 组成员改走组级登记（单漏斗——§6.2 成员级 pending 不登记）；无组路径逐字节等价。
      if (record.groupId !== undefined) {
        emitPendingGroupRegister(deps.getPi(), record.groupId);
        return;
      }
      emitPendingRegister(deps.getPi(), record.id, record.agent);
    },

    emitPendingReviveRegister(record: SubagentSession): void {
      // [M2] 组成员的复活登记同样改走组级（组交付注销后经续聊/新成员重新激活；
      // 组级 entry 跨重启持久——差集按世代抵消，同世重复申报被 listener 去重）。
      if (record.groupId !== undefined) {
        emitPendingGroupRegister(deps.getPi(), record.groupId);
        return;
      }
      emitPendingReviveRegister(deps.getPi(), record);
    },

    emitPendingUnregister(id: string, reason: string): void {
      emitPendingUnregister(deps.getPi(), id, reason);
    },

    toNotifyRecord(record: SubagentSession): BgNotifyRecord | undefined {
      return toNotifyRecord(record);
    },

    notify(record: BgNotifyRecord): void {
      notifier.notify(record);
    },

    revive(): void {
      notifier.revive();
      // [对账补投入口①②] session_start 边沿（initSession 链内无条件到达——含
      // /new /resume /fork）对账一次；pi 注入就绪后落位 agent_settled 订阅（回合
      // 收尾兜底边沿，②入口）。顺序无敏感：订阅只挂 handler 不触发对账。
      ensureSettledSubscription();
      runReconcile("session_start");
    },

    // 入口③外部触发通道（见接口 runReconcile 注释）——与内部两入口同一闭包，
    // 缺席/失败语义单点。
    runReconcile,

    flushPendingNotifications(): void {
      notifier.flushPendingNotifications();
    },

    dispose(): void {
      notifier.dispose();
    },
  };
}
