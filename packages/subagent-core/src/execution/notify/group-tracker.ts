// src/execution/notify/group-tracker.ts
//
// [subagent-domain-redesign §6.3 M2] 组完成判定的跟踪面：成员事实表（按派发者 + groupId）
// + 账本读 + due 纯函数消费。组不是聚合根——本表是「边沿事实的累积缓存」（归档/出册
// 成员从内存消失后仍参与组判定），不是第二事实源：全部事实可从事件流 fold 重建
// （rebuildGroupMembers，session_start 对账消费）。
//
// 判定与交付全同步（G6 / ADR-0190）：边沿 → upsert → due 判定 → 交付，单同步链，
// 无队列无定时器无轮询。交付失败只留痕不抛（store 边沿链不中断）；未覆盖事实留在
// 表内，下一边沿 / session_start 对账自然重判（事实驱动：失败显式上报 + 幂等重判，
// 无补偿性猜测）。

import * as fs from "node:fs";
import { join as fsJoin } from "node:path";

import { getLogger } from "../../core/logger.ts";
import {
  coveredKeysOfMemberFact,
  groupDoneKey,
  groupFingerprint,
  isGroupDue,
  isMemberSettled,
  type MemberEdgeKind,
} from "../domain/group-types.ts";
import { SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";
import {
  foldRecordEvents,
  parseRecordEventFileLine,
  RECORD_EVENTS_SUFFIX,
  type RecordEvent,
  type RecordEventFoldState,
} from "../persistence/record-events.ts";
import type { GroupMemberFacts } from "../domain/group-types.ts";

const logger = getLogger("subagents");

/** 组边沿六原语词表（词汇与发射点归 domain/group-types；此处 re-export 供消费方同源引用）。 */
export type { MemberEdgeKind };

/** 边沿载荷：record 的判据子集（store 传 SubagentSession 本体，结构满足本形）。 */
export interface MemberEdgeRecord { // oe-exempt:20261214:framework:store 边沿载荷判据子集（SubagentSession 结构满足——域契约单实现合法）
  readonly id: string;
  readonly groupId?: string;
  readonly parentRecordId?: string;
  readonly executionPhase: "running" | "idle";
  readonly stopReason?: string;
  readonly reopenGeneration?: number;
  readonly roundIndex?: number;
}

/** 组成员的 tracker 表事实（GroupMemberFacts + 展示与交付面字段）。 */
export interface TrackedGroupMember extends GroupMemberFacts { // oe-exempt:20261214:framework:组成员表事实（边沿 upsert 与 fold 重建同形——域契约单实现合法）
  readonly status: "running" | "idle";
  readonly stopReason?: string;
  readonly slug: string;
  readonly agent: string;
  readonly startedAt: number;
}

/**
 * 组账本视图：covered 成员事实集 + 交付序号事实（组-作用域）。
 *
 * 交付序号事实以幂等键为主键（攻击轮 A1 归并）：outbox 条目与 notify 条目是同一次
 * 交付的两个介质形态（同 notifyId），各计 1 会让序号跳号（1,3,5…）——归并后
 * deliveryCount = 唯一交付数，序号连续。
 */
export interface GroupLedgerView { // oe-exempt:20261214:framework:账本视图窄接口（readGroupLedger 产出 + tracker 消费——deps 注入契约单实现合法）
  /** 该组已交付通知覆盖的成员事实键集（plain + 终局维度，coveredKeysOfMemberFact 同源）。 */
  covered(groupId: string): ReadonlySet<string>;
  /** 该组唯一交付数（同幂等键的 outbox/notify 双介质归并只计 1——新交付序号派生源）。 */
  deliveryCount(groupId: string): number;
  /** 幂等键的既有交付序号（undefined = 账本无此键——同键重放复用同 n = 同路径重写，设计 R2）。 */
  deliveryNumberOf(groupId: string, notifyId: string): number | undefined;
}

/**
 * 解析主 session entries → 组账本视图（同步、宽容读侧：坏条目跳过——与
 * notify-reconcile collectDeliveredNotifyGenerations 同款容错纪律）。
 *
 * 只认三类条目，同一次交付的两个介质形态（同幂等键归并，攻击轮 A1）：
 *   - subagent-group-notify 已落账通知（权威账本）：covered 事实 + 序号事实；
 *   - delivery-port-outbox 受理日志（崩溃窗：受理已落投递日志、通知条目未落账）：
 *     只补序号事实（交付序号不回退，防同键重放覆盖旧路径）+ 不进 covered（outbox
 *     事实由幂等键判重兜底——covered 缺席会让同指纹重判 due → 同键重放路径）；
 *   - delivery-port-ack outcome=collected（collect_results 收取终局，攻击轮 MF-2）：
 *     收取路径的通知不落账（不进 push 管线），covered 从 ack 匹配的 outbox 载荷补齐——
 *     缺席会让每次 session_start 对账把已收取交付重判 due → 重投 + 孤儿序号文件。
 *     covered 补记不计数（序号事实由 outbox 承载，收取无新序号）；outcome 缺席
 *     （push 内核终局，权威 covered 已由 notify 条目承载）与 "discarded"（forget
 *     丢弃，交付未发生，对账应重投）不补 covered。
 *
 * 归并规则：notifyId → delivery 序号，先见先记（outbox 恒先于其 notify 条目落盘）。
 * covered 键 = coveredKeysOfMemberFact（plain + 宿主中断/重开族终局维度，与
 * memberHasUncoveredFact 判侧同源——攻击轮 A3）。
 */
export function readGroupLedger(entries: readonly unknown[]): GroupLedgerView {
  const coveredByGroup = new Map<string, Set<string>>();
  const deliveriesByGroup = new Map<string, Map<string, number>>();
  const recordDelivery = (groupId: string, notifyId: string, delivery: unknown): void => {
    if (typeof notifyId !== "string" || notifyId === "" || typeof delivery !== "number" || delivery < 1) return;
    let ids = deliveriesByGroup.get(groupId);
    if (ids === undefined) {
      ids = new Map<string, number>();
      deliveriesByGroup.set(groupId, ids);
    }
    if (!ids.has(notifyId)) ids.set(notifyId, delivery);
  };
  /** outbox 条目 id → 组身份 + 成员事实（ack collected 回指 outbox 的匹配源）。 */
  const groupMembersByOutboxId = new Map<string, { groupId: string; members: unknown }>();
  const recordCovered = (groupId: string, members: unknown): void => {
    if (!Array.isArray(members)) return;
    const set = coveredByGroup.get(groupId) ?? new Set<string>();
    for (const m of members) {
      if (!m || typeof m !== "object") continue;
      const f = m as Record<string, unknown>;
      if (typeof f.subagentId !== "string" || typeof f.epoch !== "number" || typeof f.round !== "number") continue;
      const stopReason = typeof f.stopReason === "string" ? f.stopReason : undefined;
      for (const key of coveredKeysOfMemberFact({ id: f.subagentId, epoch: f.epoch, round: f.round, stopReason })) {
        set.add(key);
      }
    }
    coveredByGroup.set(groupId, set);
  };
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (entry.customType === SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE) {
      const details = entry.details;
      if (details === null || typeof details !== "object") continue;
      const fields = details as Record<string, unknown>;
      const groupId = fields.groupId;
      if (typeof groupId !== "string" || groupId === "") continue;
      recordDelivery(groupId, fields.notifyId as string, fields.delivery);
      recordCovered(groupId, fields.members);
      continue;
    }
    if (entry.customType === "delivery-port-outbox") {
      // 崩溃窗序号事实：受理已落投递日志但通知条目未落账 → 同幂等键归并计数（交付序号
      // 不回退；covered 缺席 → 同键重放走 R2 同路径重写，不产新序号文件）。
      const data = entry.data;
      if (data === null || typeof data !== "object") continue;
      const dataFields = data as Record<string, unknown>;
      const payload = dataFields.payload;
      if (payload === null || typeof payload !== "object") continue;
      const payloadFields = payload as Record<string, unknown>;
      // outbox 载荷 = envelope.payload 原样（customType 在 payload 层；details 是
      // SubagentGroupNotifyProducer 同构——customType 不在 details 内）。
      if (payloadFields.customType !== SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE) continue;
      const details = payloadFields.details;
      if (details === null || typeof details !== "object") continue;
      const detailFields = details as Record<string, unknown>;
      const groupId = detailFields.groupId;
      if (typeof groupId !== "string" || groupId === "") continue;
      const outboxId = dataFields.id;
      if (typeof outboxId !== "string" || outboxId === "") continue;
      recordDelivery(groupId, outboxId, detailFields.delivery);
      // ack 回指源（append-only 序：outbox 恒先于其 ack 落盘，ack 读到时必已登记）。
      groupMembersByOutboxId.set(outboxId, { groupId, members: detailFields.members });
      continue;
    }
    if (entry.customType === "delivery-port-ack") {
      // [MF-2] collect 收取终局 → covered 补齐（不计数）。customType 按值锚定（同
      // notify-reconcile 口径：本文件不 import port 包，词表漂移 = 退化为漏收，
      // 保守方向——对账重投由 port 幂等判重吞通知，不炸语义）。
      const data = entry.data;
      if (data === null || typeof data !== "object") continue;
      const dataFields = data as Record<string, unknown>;
      if (dataFields.outcome !== "collected") continue;
      const ackId = dataFields.id;
      if (typeof ackId !== "string" || ackId === "") continue;
      const outbox = groupMembersByOutboxId.get(ackId);
      if (outbox === undefined) continue; // 非组交付 / 畸形序（outbox 缺席）→ 不猜
      recordCovered(outbox.groupId, outbox.members);
    }
  }
  return {
    covered: (groupId) => coveredByGroup.get(groupId) ?? new Set<string>(),
    deliveryCount: (groupId) => deliveriesByGroup.get(groupId)?.size ?? 0,
    deliveryNumberOf: (groupId, notifyId) => deliveriesByGroup.get(groupId)?.get(notifyId),
  };
}

/**
 * 组交付请求（tracker → deliver 注入面）。members = 全体成员最新事实（交付文件与
 * 通知都含全体成员，不只新增者——§6.2 合并语义）。
 */
export interface GroupDeliveryRequest { // oe-exempt:20261214:framework:tracker→deliver 注入面请求（域契约单实现合法）
  readonly groupId: string;
  /** 交付序号（账本派生：新键 = 唯一交付数 + 1；同键重放 = 账本既有 n，同路径重写）。 */
  readonly delivery: number;
  /** 幂等键（G5 事实指纹）。 */
  readonly notifyId: string;
  readonly members: readonly TrackedGroupMember[];
}

export interface GroupTrackerDeps { // oe-exempt:20261214:framework:tracker 依赖注入契约（service 装配单点 + 单测假体两消费）
  /** 本进程派发者身份（归属判据 = parentRecordId === baseline；根层 undefined）。 */
  baselineRecordId(): string | undefined;
  /** 主 session entries 同步读（账本 + 交付序号事实源）。 */
  readLedgerEntries(): unknown[];
  /** 一次组交付（文件 + 通知 + 组级 pending 注销，全同步）。失败 throw（本表留痕）。 */
  deliver(request: GroupDeliveryRequest): void;
}

/**
 * 组跟踪器：成员表（按 groupId）+ 边沿 upsert + due 判定 + 交付触发。
 *
 * 归属判据（G4）：parentRecordId === baselineRecordId——跨派发者 / 跨进程树的 record
 * 不进本派发者的组（组键 = (派发者, groupId)，不同派发者可同名）。
 */
export class GroupTracker {
  /** groupId → recordId → 成员事实（插入序 = 首见序；交付排序按 id）。 */
  private readonly groups = new Map<string, Map<string, TrackedGroupMember>>();
  /** 本进程已成功受理的幂等键（受理即投递日志在册——同键重边沿不再重写文件）。 */
  private readonly deliveredKeys = new Set<string>();

  constructor(private readonly deps: GroupTrackerDeps) {}

  /** 组内成员数（派发前上限校验的读数——含已归档/出册成员，组身份不随出册消失）。 */
  memberCount(groupId: string): number {
    return this.groups.get(groupId)?.size ?? 0;
  }

  /** 组快照（start 回执的 size / running 统计）。 */
  groupStats(groupId: string): { size: number; running: number } {
    const members = this.groups.get(groupId);
    let running = 0;
    if (members !== undefined) {
      for (const m of members.values()) if (m.status === "running") running += 1;
    }
    return { size: members?.size ?? 0, running };
  }

  /**
   * 组边沿入口（record-store 六原语各一行发射；本方法兜 try/catch——交付/判定失败
   * 只留痕，store 写链不中断）。
   */
  onMemberEdge(record: MemberEdgeRecord, edge: MemberEdgeKind): void {
    try {
      this.handleEdge(record, edge);
    } catch (err) {
      logger.error(
        "[subagents] group edge handling failed; uncovered facts retried at next member edge or session_start reconcile",
        {
          detail: {
            groupId: record.groupId,
            subagentId: record.id,
            edge,
            err: err instanceof Error ? err.message : String(err),
          },
        },
      );
    }
  }

  private handleEdge(record: MemberEdgeRecord, edge: MemberEdgeKind): void {
    const groupId = record.groupId;
    if (groupId === undefined || groupId === "") return;
    if (record.parentRecordId !== this.deps.baselineRecordId()) return;
    const member: TrackedGroupMember = {
      id: record.id,
      epoch: record.reopenGeneration ?? 0,
      round: record.roundIndex ?? 0,
      status: record.executionPhase,
      ...(record.stopReason !== undefined ? { stopReason: record.stopReason } : {}),
      slug: this.slugOf(record),
      agent: this.agentOf(record),
      startedAt: this.startedAtOf(record),
    };
    let table = this.groups.get(groupId);
    if (table === undefined) {
      table = new Map();
      this.groups.set(groupId, table);
    }
    table.set(member.id, member);

    // [攻击轮 A4] register / round-started 时该成员必然 running（store 机器保证）→
    // 全 idle 判据恒 false → 不可能触发 due：零账本读（R4「每次交付读一次」——账本读
    // 收敛到可能落定的边沿与 session_start 对账时点，不在必然 running 的边沿付 O(账本)）。
    if (edge === "register" || edge === "round-started") return;

    // [攻击轮 A5] interrupted-by-parent（父 fork/new 拆树）的 skip 在 isGroupDue 内
    // 按成员豁免事实贡献，不在此提前 return——同组其余成员的未覆盖事实仍要在本边沿
    // 得到判定（restart 族与用户 cancel 不跳：设计 §6.3——重启显式上报 / 取消组仍交付）。
    this.evaluateAndDeliver(groupId);
  }

  /**
   * session_start 对账入口（唯一非边沿入口）：fold 重建的本派发者成员表**整表替换**，
   * 逐组跑同一 due 判定。替换语义承接 /new 换树——旧 session 树的组不污染新树
   * （重建源 = 当前 rootSid 的 recordsDir，跨树不可达）。
   */
  reconcileGroups(membersByGroup: ReadonlyMap<string, readonly TrackedGroupMember[]>): void {
    this.groups.clear();
    for (const [groupId, members] of membersByGroup) {
      const table = new Map<string, TrackedGroupMember>();
      for (const m of members) table.set(m.id, m);
      this.groups.set(groupId, table);
    }
    for (const groupId of this.groups.keys()) {
      try {
        this.evaluateAndDeliver(groupId);
      } catch (err) {
        logger.error("[subagents] group reconcile delivery failed; retried at next member edge", {
          detail: { groupId, err: err instanceof Error ? err.message : String(err) },
        });
      }
    }
  }

  /** due 判定 + 交付触发（due 纯函数单一落点——边沿与对账两入口共用）。 */
  private evaluateAndDeliver(groupId: string): void {
    const table = this.groups.get(groupId);
    if (table === undefined || table.size === 0) return;
    const members = [...table.values()];
    // [conformance D18 时序] 全成员未落定 → 不可能 due：存在性廉价判定
    // （isMemberSettled，零 IO）挡在账本读之前——他人仍在跑、根本不可能交付的落定
    // 边沿不再全量读 + 逐行 parse 主 session 文件；账本读收敛到「全员落定」的边沿与
    // session_start 对账时点（R4「每次交付读一次」的字面形态）。
    if (!members.every((m) => isMemberSettled(m.status))) return;
    const ledger = readGroupLedger(this.deps.readLedgerEntries());
    if (!isGroupDue(members, ledger.covered(groupId))) return;
    const fingerprint = groupFingerprint(members);
    const notifyId = groupDoneKey(groupId, fingerprint);
    if (this.deliveredKeys.has(notifyId)) return; // 本进程已受理同指纹（port 账本在册）
    // 交付序号（攻击轮 C / 设计 R2）：同键重放复用账本既有 n → 同路径重写（内容以
    // 最新事实为准——「文件已写、通知未投」崩溃窗不产新序号文件）；新键 = 唯一交付数
    // +1（outbox/notify 双介质归并后连续，不跳号——攻击轮 A1）。
    const replayDelivery = ledger.deliveryNumberOf(groupId, notifyId);
    this.deps.deliver({
      groupId,
      delivery: replayDelivery ?? ledger.deliveryCount(groupId) + 1,
      notifyId,
      members,
    });
    this.deliveredKeys.add(notifyId);
  }

  // ── 边沿记录的展示字段读取（record 本体经边沿传入时是 SubagentSession；
  // fold 重建路径在 rebuildGroupMembers 内组装同形事实——两处字段语义一致）。──
  private slugOf(record: MemberEdgeRecord): string {
    const slug = (record as { slug?: unknown }).slug;
    return typeof slug === "string" ? slug : "";
  }

  private agentOf(record: MemberEdgeRecord): string {
    const agent = (record as { agent?: unknown }).agent;
    return typeof agent === "string" ? agent : "";
  }

  private startedAtOf(record: MemberEdgeRecord): number {
    const startedAt = (record as { startedAt?: unknown }).startedAt;
    return typeof startedAt === "number" ? startedAt : 0;
  }
}

/**
 * 从事件流 fold 重建本派发者的组成员表（session_start 对账的事实重建源）。
 *
 * 扫描 recordsDir 全部 `.events` 文件 → fold → 首帧 identity.groupId 在场且
 * parentRecordId === baseline 的 record 入表。崩溃即空闲恢复规则与 store 磁盘重建
 * 单规则同源（MF-1）：fold 仍 running 的成员 = 本世代在途回合已死（进程生死二态）→
 * 按 idle + interrupted-by-restart 建表（restart 族不跳过——设计 §6.3，重启后显式上报）。
 * 读失败（ENOENT / 权限）跳过该文件——宽容读侧，漏员不炸对账。
 */
export function rebuildGroupMembers(
  recordsDir: string | undefined,
  baselineRecordId: string | undefined,
): Map<string, TrackedGroupMember[]> {
  const result = new Map<string, TrackedGroupMember[]>();
  if (recordsDir === undefined) return result;
  let names: string[];
  try {
    names = fs.readdirSync(recordsDir);
  } catch {
    return result;
  }
  for (const name of names) {
    if (!name.endsWith(RECORD_EVENTS_SUFFIX)) continue;
    const id = name.slice(0, -RECORD_EVENTS_SUFFIX.length);
    let content: string;
    try {
      content = fs.readFileSync(fsJoin(recordsDir, name), "utf-8");
    } catch {
      continue;
    }
    const events: RecordEvent[] = [];
    for (const line of content.split("\n")) {
      if (line === "") continue;
      const event = parseRecordEventFileLine(line);
      if (event !== undefined) events.push(event); // 空行/头行/坏行跳过（u0 行解析器内消化）
    }
    const foldState: RecordEventFoldState = foldRecordEvents(events);
    const identity = foldState.identity;
    if (identity === undefined || identity.groupId === undefined) continue;
    if (identity.parentRecordId !== baselineRecordId) continue;
    // 崩溃即空闲（与 store 磁盘重建单规则同源）：fold running = 本世代在途回合已死。
    // 停因优先级（攻击轮 A2）：settled（收终事实）优先于 roundIdle（过程事实）——
    // 完成过回合后被中断的成员（fold 同持两帧）必须报中断停因，报成回合停因会把
    // 中断伪装成 ok。
    const crashedRunning = foldState.status === "running";
    const stopReason = crashedRunning
      ? "interrupted-by-restart"
      : (foldState.settled?.stopReason ?? foldState.roundIdle?.stopReason);
    const member: TrackedGroupMember = {
      id,
      epoch: foldState.epoch ?? 0,
      round: foldState.round ?? 0,
      status: "idle",
      ...(stopReason !== undefined ? { stopReason } : {}),
      slug: identity.slug,
      agent: identity.agent,
      startedAt: identity.startedAt,
    };
    const list = result.get(identity.groupId) ?? [];
    list.push(member);
    result.set(identity.groupId, list);
  }
  return result;
}
