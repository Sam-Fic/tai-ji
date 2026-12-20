// src/execution/domain/group-types.ts
//
// [subagent-domain-redesign §5.1/§6.2/§6.3 M2] 组（group）派生投影的常量与纯函数叶子。
//
// 组不是聚合根：成员集合 ← 事件流 subagent-created.groupId；落定态 ← 成员两态 status；
// 交付历史 ← 主 session entries 的 subagent-group-notify 账本。本文件只放「无 IO、
// 无时钟」的判据与键构造——tracker（notify/group-tracker.ts）与交付
// （notify/group-delivery.ts）消费，保持判定可表驱动单测。
//
// 不变量锚（设计 §5.1）：
//   G5 交付幂等键由事实派生不由序号派生——group-done:<groupId>:<指纹>，指纹 =
//      全体成员事实键（id:epoch:round；宿主中断/重开族停因加第 4 维 stopReason，
//      攻击轮 A3）排序后 canonical JSON 的 sha256；
//   G2 一个 subagent 至多属一组——groupId 单值字段（声明域机检 =
//      scripts/check-subagent-group-contract.mjs R2）。

import { createHash } from "node:crypto";

import { NEW_STOP_REASONS } from "./subagent-types.ts";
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

/**
 * 组员归属判据（G4 镜像单源）：record 是否属于「本进程派发者」的组。
 *
 * 三个消费方共用同一实现（防手写漂移——通知漏斗 / 对账候选 / tracker 边沿各写一遍
 * 判据会在词表演化时静默分叉）：
 *   - GroupTracker.handleEdge（边沿入表资格）；
 *   - notify-host toNotifyRecord（成员级通知静默漏斗——只有本派发者组员的成员级通知
 *     被组交付覆盖，静默才不丢通知）；
 *   - notify-reconcile 候选排除（组交付覆盖位的比对段）。
 *
 * 「非空」判据含空串拒绝：创建入口 assertValidGroupId 已拒空串（理论不可达），防御
 * 性拒绝使空串 groupId 恒按非组员处理——空串不是合法组身份，组交付不覆盖它，抑制
 * 即丢通知。
 *
 * @param record 判据子集（groupId / parentSubagentId；SubagentState、
 *               SubagentView、ReconcileNotifyRecord 结构均满足）
 * @param baselineSubagentId 本进程派发者身份（根层 undefined；嵌套 = 派发者 record id）
 */
export function isGroupMemberOfOwnBaseline<T extends { readonly groupId?: string; readonly parentSubagentId?: string }>(
  record: T,
  baselineSubagentId: string | undefined,
): record is T & { readonly groupId: string } {
  return (
    record.groupId !== undefined &&
    record.groupId !== "" &&
    record.parentSubagentId === baselineSubagentId
  );
}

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

/**
 * 成员事实的判据子集（tracker 表与 fold 重建同形）。
 * stopReason 只在宿主中断/重开族（NEW_STOP_REASONS）时参与事实维度（终局维度）；
 * 回合停因（stop/error/aborted）不参与——它已被 round 推进本身表达。
 */
export interface GroupMemberFacts { // oe-exempt:20261214:framework:G5 指纹输入值对象——tracker 表与 fold 重建共享同形（域契约单实现合法）
  readonly id: string;
  /** 世代（reopenGeneration ?? 0）。[Batch C-5 改名] 原字段名 epoch。 */
  readonly reopenGeneration: number;
  /** 已完成回合数（turnIndex ?? 0）。[Batch B-3 改名] 原字段名 round。 */
  readonly turn: number;
  /** 成员停因（展示值；仅终局族参与指纹与 covered 判据）。 */
  readonly stopReason?: string;
}

/**
 * 事实指纹（G5）：全体成员事实按 id 排序 → canonical JSON → sha256 hex。
 *
 * 为什么由事实派生：同一成员集合同一落定状态恒同键——port 账本按键判重构造性消除
 * 「崩溃重启后重复交付」「边沿双发」两个重复注入面（R3）；新事实（追加成员 / 续聊
 * 推进回合）必然改变指纹 = 新交付。排序保证成员集合同构时指纹稳定（成员表遍历序
 * 无关）。
 *
 * 终局维度（攻击轮 A3）：宿主中断/重开族停因（NEW_STOP_REASONS）不推进 turn，
 * 是 turn 之外的第二事实维度——进指纹（第 4 位）。不进则完成过回合的成员被
 * cancel / interrupted-by-restart 后指纹不变 → 同幂等键 → 本进程 deliveredKeys
 * 与 port 账本判重双双吞掉，终局事实永远无法交付（空转）。精确停因值入键：同成员
 * 先 cancel 后 restart 的两种终局是不同事实，各自交付一次，跨重启不重投。
 */
export function groupFingerprint(members: readonly GroupMemberFacts[]): string {
  const triples = [...members]
    .map((m) => {
      const stop = m.stopReason;
      return stop !== undefined && isTerminalFactStopReason(stop)
        ? [m.id, m.reopenGeneration, m.turn, stop]
        : [m.id, m.reopenGeneration, m.turn];
    })
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const canonical = JSON.stringify(triples);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * 成员落定判据（纯函数）：两态模型下 idle ⟺ 无在途回合（subagent-status-machine
 * 机器保证——settleTurn/settleSession/settleOut 全部翻 idle 才发射边沿）。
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
 * 组 due 判定（纯函数，设计 §6.3 + 攻击轮修正）：
 *   due := 成员非空 ∧ ∀m settled(m) ∧ ∃m: memberUncovered(m, covered)
 *
 * covered = 账本已交付成员事实集。成员事实两个维度：
 *   ① 回合维度 = "id:epoch:round" 三元组串（追加成员 / 续聊推进回合的新事实；
 *      数字段格式不变——字段改名不改变键）；
 *   ② 终局维度 = 宿主中断/重开族停因（NEW_STOP_REASONS）落定不推进回合，落定本身
 *      即新事实——键 = "id:epoch:round:<stopReason>"。没有 ② 时，有 ≥1 完成回合的
 *      成员被 cancel / interrupted-by-restart 后 (generation, turn) 无新事实 → 永不 due，
 *      「restart 族不跳过」对这类形态失效（攻击轮 A3）。
 *
 * skip 豁免（攻击轮 A5）：interrupted-by-parent（父 fork/new 拆树）成员不贡献事实——
 * 只豁免该成员的 ∃ 判定贡献，不中断其余成员的 due 判定。
 */
export function isGroupDue(
  members: readonly { id: string; reopenGeneration: number; turn: number; status: "running" | "idle"; stopReason?: string }[],
  covered: ReadonlySet<string>,
): boolean {
  if (members.length === 0) return false;
  if (!members.every((m) => isMemberSettled(m.status))) return false;
  return members.some((m) => memberHasUncoveredFact(m, covered));
}

/**
 * 成员是否携带未覆盖事实（due 判定的单成员子判据）。
 * 终局维度成员（宿主中断/重开族停因）：plain 或 terminal 任一键未覆盖即未覆盖；
 * 其余成员只看 plain 键。
 */
export function memberHasUncoveredFact(
  member: { id: string; reopenGeneration: number; turn: number; stopReason?: string },
  covered: ReadonlySet<string>,
): boolean {
  if (isSkipStopReason(member.stopReason)) return false;
  const plain = memberFactKey(member.id, member.reopenGeneration, member.turn);
  const terminal = terminalFactKeyOf(member);
  if (terminal === undefined) return !covered.has(plain);
  return !covered.has(plain) || !covered.has(terminal);
}

/**
 * 成员事实三元组键（账本覆盖集与指纹共享的 canonical 形态）。
 * [Batch B/C 改名] 数字元组格式 `${id}:${epoch}:${round}` 字节不变——字段改名
 * （epoch→reopenGeneration、round→turn）不改变键，账本判重跨改名边界稳定。
 */
export function memberFactKey(id: string, reopenGeneration: number, turn: number): string {
  return `${id}:${reopenGeneration}:${turn}`;
}

/**
 * 终局停因判据：宿主中断/重开族（NEW_STOP_REASONS）落定是回合推进之外的第二事实
 * 维度。回合停因（stop/error/aborted）不算——它已被 round 推进本身表达，不产生
 * 第二键。
 */
function isTerminalFactStopReason(stopReason: string | undefined): boolean {
  return stopReason !== undefined && (NEW_STOP_REASONS as readonly string[]).includes(stopReason);
}

/** 终局维度键（非终局停因 → undefined）。covered 写侧（账本行解析）与判侧共享。 */
function terminalFactKeyOf(member: { id: string; reopenGeneration: number; turn: number; stopReason?: string }): string | undefined {
  if (!isTerminalFactStopReason(member.stopReason)) return undefined;
  return `${memberFactKey(member.id, member.reopenGeneration, member.turn)}:${member.stopReason}`;
}

/**
 * 账本成员行 → covered 键集（readGroupLedger 与 memberHasUncoveredFact 的共享映射：
 * 一次交付同时覆盖 plain 与 terminal 两键，防「terminal 键 covered 而 plain 未覆盖」
 * 的残余 due 空转）。
 */
export function coveredKeysOfMemberFact(member: { id: string; reopenGeneration: number; turn: number; stopReason?: string }): string[] {
  const keys = [memberFactKey(member.id, member.reopenGeneration, member.turn)];
  const terminal = terminalFactKeyOf(member);
  if (terminal !== undefined) keys.push(terminal);
  return keys;
}

/**
 * 组边沿六原语词表（词汇归 domain 叶子——persistence 写面发射点引用它不产生
 * persistence → notify 依赖边；tracker 消费同词表）。
 *
 * 发射点 = subagent-store 六个原语各一行（register / startTurn 回合重新在途 /
 * settleTurn 回合落定 / settleSession 中断·收尾落定 / settleOut close 收尾 /
 * archive 内存出册），装配见 subagent-service。
 */
export type MemberEdgeKind =
  | "register"
  | "turn-started"
  | "turn-ended"
  | "settled"
  | "settled-out"
  | "archived";
