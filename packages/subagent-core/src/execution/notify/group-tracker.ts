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
  groupDoneKey,
  groupFingerprint,
  isGroupDue,
  isSkipStopReason,
  memberFactKey,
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

/** 组账本视图：covered 成员事实集 + 已交付条数（组-作用域）。 */
export interface GroupLedgerView { // oe-exempt:20261214:framework:账本视图窄接口（readGroupLedger 产出 + tracker 消费——deps 注入契约单实现合法）
  /** 该组已交付通知覆盖的成员事实三元组集（"id:epoch:round"）。 */
  covered(groupId: string): ReadonlySet<string>;
  /** 该组已投递条数（交付序号 n 的派生源——账本条数 + 1）。 */
  deliveryCount(groupId: string): number;
}

/**
 * 解析主 session entries → 组账本视图（同步、宽容读侧：坏条目跳过——与
 * notify-reconcile collectDeliveredNotifyGenerations 同款容错纪律）。
 *
 * 只认两类条目：subagent-group-notify 的已落账通知（权威账本）； delivery-port-outbox
 * 中 group 载荷（受理已发生、通知条目未落账的崩溃窗——序号不重用同路径，防追加交付
 * 覆盖旧文件）。covered 只取已落账通知的成员事实（outbox 事实由幂等键判重兜底，
 * 双计会让同指纹重判 due → 重写同路径文件，无实害但不必要）。
 */
export function readGroupLedger(entries: readonly unknown[]): GroupLedgerView {
  const coveredByGroup = new Map<string, Set<string>>();
  const countByGroup = new Map<string, number>();
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (entry.customType === SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE) {
      const details = entry.details;
      if (details === null || typeof details !== "object") continue;
      const fields = details as Record<string, unknown>;
      const groupId = fields.groupId;
      if (typeof groupId !== "string" || groupId === "") continue;
      countByGroup.set(groupId, (countByGroup.get(groupId) ?? 0) + 1);
      const set = coveredByGroup.get(groupId) ?? new Set<string>();
      const members = fields.members;
      if (Array.isArray(members)) {
        for (const m of members) {
          if (!m || typeof m !== "object") continue;
          const f = m as Record<string, unknown>;
          if (typeof f.subagentId !== "string" || typeof f.epoch !== "number" || typeof f.round !== "number") continue;
          set.add(memberFactKey(f.subagentId, f.epoch, f.round));
        }
      }
      coveredByGroup.set(groupId, set);
      continue;
    }
    if (entry.customType === "delivery-port-outbox") {
      // 崩溃窗序号保护：受理已落投递日志但通知条目未落账 → 计数 +1，交付序号不回退
      // （同路径重写只允许「同 n 幂等重写」——见设计 R2；新交付不得覆盖旧文件）。
      const data = entry.data;
      if (data === null || typeof data !== "object") continue;
      const payload = (data as Record<string, unknown>).payload;
      if (payload === null || typeof payload !== "object") continue;
      const payloadFields = payload as Record<string, unknown>;
      // outbox 载荷 = envelope.payload 原样（customType 在 payload 层；details 是
      // SubagentGroupNotifyProducer 同构——customType 不在 details 内）。
      if (payloadFields.customType !== SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE) continue;
      const details = payloadFields.details;
      if (details === null || typeof details !== "object") continue;
      const groupId = (details as Record<string, unknown>).groupId;
      if (typeof groupId !== "string" || groupId === "") continue;
      countByGroup.set(groupId, (countByGroup.get(groupId) ?? 0) + 1);
    }
  }
  return {
    covered: (groupId) => coveredByGroup.get(groupId) ?? new Set<string>(),
    deliveryCount: (groupId) => countByGroup.get(groupId) ?? 0,
  };
}

/**
 * 组交付请求（tracker → deliver 注入面）。members = 全体成员最新事实（交付文件与
 * 通知都含全体成员，不只新增者——§6.2 合并语义）。
 */
export interface GroupDeliveryRequest { // oe-exempt:20261214:framework:tracker→deliver 注入面请求（域契约单实现合法）
  readonly groupId: string;
  /** 交付序号（账本条数派生，1 起）。 */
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

    // skip 判据：父 fork/new 拆树（stopReason=interrupted-by-parent）无消费方，不交付；
    // restart 族与用户 cancel 不跳（设计 §6.3——重启显式上报 / 取消组仍交付）。
    if ((edge === "settled" || edge === "settled-out" || edge === "archived") && isSkipStopReason(record.stopReason)) {
      return;
    }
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
    const ledger = readGroupLedger(this.deps.readLedgerEntries());
    const members = [...table.values()];
    if (!isGroupDue(members, ledger.covered(groupId))) return;
    const fingerprint = groupFingerprint(members);
    const notifyId = groupDoneKey(groupId, fingerprint);
    if (this.deliveredKeys.has(notifyId)) return; // 本进程已受理同指纹（port 账本在册）
    this.deps.deliver({
      groupId,
      delivery: ledger.deliveryCount(groupId) + 1,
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
    const crashedRunning = foldState.status === "running";
    const stopReason = crashedRunning
      ? "interrupted-by-restart"
      : (foldState.roundIdle?.stopReason ?? foldState.settled?.stopReason);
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
