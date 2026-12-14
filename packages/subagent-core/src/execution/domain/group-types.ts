// src/execution/domain/group-types.ts
//
// [subagent-domain-redesign §5.1/§6.2/§6.3 M2] 组（group）派生投影的常量与纯函数叶子。
//
// 组不是聚合根：成员集合 ← 事件流 record-created.groupId；落定态 ← 成员两态 status；
// 交付历史 ← 主 session entries 的 subagent-group-notify 账本。本文件只放「无 IO、
// 无时钟」的判据与键构造——tracker（notify/group-tracker.ts）与交付
// （notify/group-delivery.ts）消费，保持判定可表驱动单测。
//
// 不变量锚（设计 §5.1）：
//   G5 交付幂等键由事实派生不由序号派生——group-done:<groupId>:<指纹>，指纹 =
//      全体成员 id:epoch:round 排序后 canonical JSON 的 sha256；
//   G2 一个 subagent 至多属一组——groupId 单值字段（声明域机检 =
//      scripts/check-subagent-group-contract.mjs R2）。

import { createHash } from "node:crypto";

import { SLUG_MAX_LENGTH } from "../../shared/run-vocabulary.ts";

/**
 * groupId 长度上限（复用 SLUG_MAX_LENGTH 同值——两者同是「进模型可见文本 + 文件名」
 * 的短标签，单一量级锚不引入第二个数字）。
 */
export const GROUP_ID_MAX_LENGTH = SLUG_MAX_LENGTH;

/**
 * groupId 字符集（值域 1..GROUP_ID_MAX_LENGTH）：groupId 进交付文件名
 * （subagent-group-<groupId>-<n>.md），字符集收窄到文件名安全集防路径注入。
 * 与 shared session-store-paths 的 sessionId 校验同域精神（文件名段即身份），
 * 但 groupId 是模型自由命名不是 pi session id——不复用 isPiSessionId（那会拒绝
 * 下划线开头等合法命名并引入跨域耦合）。
 */
export const GROUP_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/** collectKey / pending id 前缀：防与 sa- 成员 id 碰撞（pending-notifications 的
 *  collect 显式 ids 按 id 精确匹配，前缀使组键与成员键恒不相交）。 */
export const GROUP_COLLECT_PREFIX = "group:";

/** 组级 collectKey / pending 登记 id（唯一构造点——散写即漂移）。 */
export function groupCollectId(groupId: string): string {
  return `${GROUP_COLLECT_PREFIX}${groupId}`;
}

/**
 * start 回执的交付规则一句话（§6.1 rule 字段——模型据此知道何时拿到结果、为何追加/
 * 续聊会产生下一次交付；R1 风险的缓解载体：自动交付可能早于模型预期，规则字段落
 * 回执让模型可继续追加）。
 */
export const GROUP_DELIVERY_RULE =
  "Delivery: when every member in this group is settled, results are merged into one file " +
  "and a single group notification arrives; adding a member or messaging a member (new round) " +
  "produces the next delivery.";

/** 组交付幂等键前缀（port 账本判重身份）。 */
export const GROUP_DONE_KEY_PREFIX = "group-done:";

/**
 * 交付幂等键 `group-done:<groupId>:<指纹>`（G5）。
 * @param groupId 组 id
 * @param fingerprint groupFingerprint 产物（64 hex）
 */
export function groupDoneKey(groupId: string, fingerprint: string): string {
  return `${GROUP_DONE_KEY_PREFIX}${groupId}:${fingerprint}`;
}

/** 组成员事实的判据子集（tracker 表与 fold 重建同形）。 */
export interface GroupMemberFacts { // oe-exempt:20261214:framework:G5 指纹输入值对象——tracker 表与 fold 重建共享同形（域契约单实现合法）
  readonly id: string;
  /** 世代（reopenGeneration ?? 0）。 */
  readonly epoch: number;
  /** 已完成回合数（roundIndex ?? 0）。 */
  readonly round: number;
}

/**
 * 事实指纹（G5）：全体成员 `id:epoch:round` 按 id 排序 → canonical JSON → sha256 hex。
 *
 * 为什么由事实派生：同一成员集合同一落定状态恒同键——port 账本按键判重构造性消除
 * 「崩溃重启后重复交付」「边沿双发」两个重复注入面（R3）；新事实（追加成员 / 续聊
 * 推进回合）必然改变指纹 = 新交付。排序保证成员集合同构时指纹稳定（成员表遍历序
 * 无关）。
 */
export function groupFingerprint(members: readonly GroupMemberFacts[]): string {
  const triples = [...members]
    .map((m) => [m.id, m.epoch, m.round] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const canonical = JSON.stringify(triples);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * 成员落定判据（纯函数）：两态模型下 idle ⟺ 无在途回合（record-status-machine
 * 机器保证——settleRound/settleSession/settleOut 全部翻 idle 才发射边沿）。
 */
export function isMemberSettled(status: "running" | "idle"): boolean {
  return status === "idle";
}

/**
 * 边沿跳过判据（设计 §6.3）：stopReason === "interrupted-by-parent"（父 fork/new
 * 拆树，无消费方）→ 跳过本次交付。restart 族（interrupted-by-restart）与用户 cancel
 * （interrupted）不跳——重启后必须显式上报（事实驱动⑧），取消后组仍交付（文件含
 * 该成员错误节）。
 */
export function isSkipStopReason(stopReason: string | undefined): boolean {
  return stopReason === "interrupted-by-parent";
}

/**
 * 组 due 判定（纯函数，设计 §6.3）：
 *   due := 成员非空 ∧ ∀m settled(m) ∧ ∃m: (m.epoch, m.round) ∉ covered
 *
 * covered = 账本已交付成员事实集（"id:epoch:round" 三元组串）。任一成员带未覆盖
 * 事实即 due——追加成员或续聊推进回合都产生新事实，下一次交付自然涌现；全员 covered
 * 则静默（无新事实不交付）。
 */
export function isGroupDue(
  members: readonly { id: string; epoch: number; round: number; status: "running" | "idle" }[],
  covered: ReadonlySet<string>,
): boolean {
  if (members.length === 0) return false;
  if (!members.every((m) => isMemberSettled(m.status))) return false;
  return members.some((m) => !covered.has(memberFactKey(m.id, m.epoch, m.round)));
}

/** 成员事实三元组键（账本覆盖集与指纹共享的 canonical 形态）。 */
export function memberFactKey(id: string, epoch: number, round: number): string {
  return `${id}:${epoch}:${round}`;
}

/**
 * 组边沿六原语词表（词汇归 domain 叶子——persistence 写面发射点引用它不产生
 * persistence → notify 依赖边；tracker 消费同词表）。
 *
 * 发射点 = record-store 六个原语各一行（register / startRound 回合重新在途 /
 * settleRound 回合落定 / settleSession 中断·收尾落定 / settleOut close 收尾 /
 * archive 内存出册），装配见 subagent-service。
 */
export type MemberEdgeKind =
  | "register"
  | "round-started"
  | "round-idle"
  | "settled"
  | "settled-out"
  | "archived";
