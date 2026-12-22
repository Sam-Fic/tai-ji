// src/execution/__tests__/group-tracker-fixtures.ts
//
// GroupTracker 测试共享假体（纯逻辑，零文件系统——本文件被默认池与门控池两侧测试
// 文件同时消费，命中 FS 判据会把默认侧文件整文件连坐进集成池，禁引入 mkdtemp）。

import { GroupTracker, type TrackedGroupMember } from "../notify/group-tracker.ts";
import type { MemberEdgeRecord } from "../notify/group-tracker.ts";

/** 边沿记录便捷构造（SubagentState 判据子集）。 */
export function edgeRec(over: Partial<MemberEdgeRecord> & { id: string; groupId?: string }): MemberEdgeRecord {
  return {
    parentSubagentId: undefined,
    status: "idle",
    turnIndex: 0,
    reopenGeneration: 0,
    ...over,
  } as MemberEdgeRecord;
}

/** tracker + 交付记录假体装配（deliver 回调同步写回账本——模拟 port 受理 + notify
 *  条目落账的生产形态：details 含 notifyId/delivery/members，账本归并与序号派生的
 *  判据子集与 producer 同源）。同时记录账本读次棱（攻击轮 A4：必然 running 的边沿
 *  零账本读）。 */
export function makeTracker(entries: unknown[] = [], baseline: string | undefined = undefined) {
  const deliveries: Array<{ groupId: string; delivery: number; notifyId: string; members: readonly TrackedGroupMember[] }> = [];
  let ledgerReads = 0;
  const tracker = new GroupTracker({
    baselineSubagentId: () => baseline,
    readLedgerEntries: () => {
      ledgerReads += 1;
      return entries;
    },
    deliver: (request) => {
      deliveries.push(request);
      entries.push({
        customType: "subagent-group-notify",
        details: {
          groupId: request.groupId,
          notifyId: request.notifyId,
          delivery: request.delivery,
          members: request.members.map((m) => ({
            subagentId: m.id,
            reopenGeneration: m.reopenGeneration,
            turn: m.turn,
            ...(m.stopReason !== undefined ? { stopReason: m.stopReason } : {}),
          })),
        },
      });
    },
  });
  return { tracker, deliveries, entries, readsOf: () => ledgerReads };
}