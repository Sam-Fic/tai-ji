// src/execution/notify/group-delivery.ts
//
// [subagent-domain-redesign §6.2 M2] 组交付执行面：交付文件写 + 有界通知组装 +
// port.deliver（collectKey = group:<groupId>）+ 组级 pending 注销。全同步（G6 /
// ADR-0190）：无 await、无队列、无定时器——原子写 + 账本读 + deliver 三原语皆同步。
//
// 有界契约：content ≤4KB（组 id / 交付序号 / 成败统计 / 文件绝对路径 / 每成员一行
// 200 字预览，超预算降级预览长度——阶梯 200→64→0）；**不回显任务提示词原文**（成员
// task 是调用方输入，回显纯预算浪费）；正文全文只在交付文件（不截断）。

import { assertDetails, SUBAGENT_GROUP_NOTIFY_CONTRACT } from "@zhushanwen/extension-protocol/contracts";
import { SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";
import type { SubagentGroupNotifyProducer } from "@zhushanwen/extension-protocol/contracts";
import type {
  PortDeliverEnvelope,
} from "../../core/notify-ports.ts";
import { getNotifyDomainPorts } from "../../core/notify-ports.ts";

import { getLogger } from "../../core/logger.ts";
import {
  buildGroupResultFile,
  groupResultFilePath,
  writeGroupResultFile,
  type GroupResultFileMember,
  type GroupResultFileMemberRow,
} from "../persistence/group-result-file.ts";
import { groupCollectId } from "../domain/group-types.ts";
import { NEW_STOP_REASONS } from "../domain/subagent-types.ts";
import type { GroupDeliveryRequest, TrackedGroupMember } from "./group-tracker.ts";

const logger = getLogger("subagents");

/** 通知 content 字节上限（设计 §6.2：20 成员 ≈ 3KB，上限 4KB 留余量）。 */
export const GROUP_NOTIFY_CONTENT_MAX_BYTES = 4096;

/** 成员正文预览长度阶梯（超预算逐级收缩，0 = 只留索引行）。200 字 = 设计裁决
 *  （§6.2 每成员一行含 200 字预览）；64 字 = 一级降级；0 = 二级降级（病态成员清单）。 */
const PREVIEW_FULL_CHARS = 200;
const PREVIEW_SHORT_CHARS = 64;
const PREVIEW_NONE_CHARS = 0;
const PREVIEW_LADDER = [PREVIEW_FULL_CHARS, PREVIEW_SHORT_CHARS, PREVIEW_NONE_CHARS] as const;

/** 组交付的宿主注入面（subagent-service 装配；全部惰性闭包——session 级状态运行时可变）。 */
export interface GroupDeliveryDeps { // oe-exempt:20261214:framework:交付宿主注入契约（service 装配单点 + 单测假体两消费）
  /** 成员全文读取（单一入口 getFullRecord：内存直读 / 磁盘全量重建）。 */
  fullRecordOf(id: string): GroupMemberFullRecord | undefined;
  /** artifacts 目录（mainSessionId 树内分区，sessionArtifactsDir 同源闭包）。 */
  artifactsDir(): string;
  /** 派发者身份展示（根层 "root"，否则派发 record id）。 */
  dispatcherLabel(): string;
  /** 组级 pending 注销（交付兑现——collect_results 等待集释放）。 */
  unregisterGroupPending(groupId: string): void;
  /** port 缺席降级直发（装配异常窗兜底，同 notifier 降级语义——无判重无耐久）。 */
  sendDirectFallback(message: { customType: string; content: string; display: boolean; details?: unknown }): void;
}

/** 一次交付的结果（日志与测试断言面）。 */
export interface GroupDeliveryOutcome { // oe-exempt:20261214:framework:交付结果日志/断言面（域契约单实现合法）
  notifyId: string;
  resultFile: string;
  delivery: number;
  /** port 受理形态：accepted / swallowed（幂等命中）/ direct-fallback（端口缺席降级）。 */
  receipt: "accepted" | "swallowed" | "direct-fallback";
}

/** 成员全文记录视图（getFullRecord 判据子面；原内联形态具名化供装配 helper 引用）。 */
interface GroupMemberFullRecord {
  result?: string;
  error?: string;
  sessionFile?: string;
  startedAt?: number;
  endedAt?: number;
  model?: string;
  slug?: string;
  agent?: string;
  /**
   * [conformance MF-2] 上一回合落定事实快照（SubagentView.lastTurn 的判据
   * 子面——failure.raw 是成员失败文本的唯一磁盘可靠源，结构化最小面不拖入整个
   * FailureCause 词表）；settledAt 是两态模型的收终事实（D17 durationMs 源）。
   */
  lastTurn?: { failure?: { raw?: string } | undefined; settledAt?: number };
}

/** [deliverGroupResult 拆分] 单成员全文装配（派发序位 + fact 事实 + full 记录 → 文件成员行）。 */
function assembleGroupResultMember(
  fact: TrackedGroupMember,
  index: number,
  full: GroupMemberFullRecord | undefined,
): GroupResultFileMember {
  const body = full?.result ?? "";
  // [conformance MF-2] 失败事实只读本交付判定的回合：error = 当前回合失败文本
  // （startTurn 清空——内存源）；lastTurn.failure.raw = 收尾边沿一次产出的分类原文
  // （内存源与 fold 重建源都在场——磁盘源 error 不落盘时的可靠源）。不读 lastError：
  // 它是「最后一个非空回合失败、跨回合可见、成功落定不清」的只追加事实——回退到它
  // 会把「回合 1 失败 → 续聊回合 2 成功」的成员永远判 failed（文件 error 节 / 通知
  // status / GUI 红点三处连带），恰好打在组设计正面鼓励的续聊交付语义上。
  const error = full?.error ?? full?.lastTurn?.failure?.raw;
  return {
    index,
    subagentId: fact.id,
    slug: full?.slug ?? fact.slug,
    agent: full?.agent ?? fact.agent,
    model: full?.model,
    status: memberStatusOf(fact, error),
    ...memberLifecycleFieldsOf(fact, full, error),
    body,
  };
}

/** 生命周期 / 回联可选段字段集（reopenGeneration/turn 必填，其余可选透传）。 */
type GroupMemberLifecycleFields = Pick<
  GroupResultFileMember,
  "stopReason" | "reopenGeneration" | "turn" | "startedAt" | "endedAt" | "settledAt" | "sessionFile" | "error"
>;

/** [assembleGroupResultMember 拆分] 生命周期 / 回联段（fact 权威位次 + full 记录可选回联字段）。 */
function memberLifecycleFieldsOf(
  fact: TrackedGroupMember,
  full: GroupMemberFullRecord | undefined,
  error: string | undefined,
): GroupMemberLifecycleFields {
  return {
    ...(fact.stopReason !== undefined ? { stopReason: fact.stopReason } : {}),
    reopenGeneration: fact.reopenGeneration,
    turn: fact.turn,
    ...(full?.startedAt !== undefined ? { startedAt: full.startedAt } : {}),
    ...(full?.endedAt !== undefined ? { endedAt: full.endedAt } : {}),
    ...(full?.lastTurn?.settledAt !== undefined ? { settledAt: full.lastTurn.settledAt } : {}),
    ...(full?.sessionFile !== undefined ? { sessionFile: full.sessionFile } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

/** 成员三态判定（文件与通知同源同值）：error 在场 = failed；宿主中断/重开族停因 =
 *  cancelled（用户取消与宿主中断都属「非成员自身失败」——失败显式性由 error 承载）；
 *  其余 ok。 */
function memberStatusOf(member: TrackedGroupMember, error: string | undefined): "ok" | "failed" | "cancelled" {
  if (error !== undefined) return "failed";
  if (member.stopReason !== undefined && (NEW_STOP_REASONS as readonly string[]).includes(member.stopReason)) {
    return "cancelled";
  }
  return "ok";
}

/** 通知成员行预览：单行化（换行折叠为空格）+ 截断。 */
function previewOf(body: string, max: number): string {
  const singleLine = body.replaceAll(/\s+/g, " ").trim();
  return max <= 0 ? "" : singleLine.slice(0, max);
}

/**
 * 通知 content 组装（≤4KB 阶梯降级）。索引行永不降级（每成员一行，量级 = 成员数上限
 * 20 行的线性有界面）；只有预览行参与预算收缩。
 */
export function buildGroupNotifyContent(input: {
  groupId: string;
  delivery: number;
  resultFile: string;
  total: number;
  ok: number;
  failed: number;
  cancelled: number;
  members: GroupResultFileMemberRow[];
}): string {
  const build = (previewMax: number): string => {
    const lines: string[] = [
      `Subagent group "${input.groupId}" delivery #${input.delivery} — ${input.total} member(s): ok ${input.ok} / failed ${input.failed} / cancelled ${input.cancelled}.`,
      `Full result file (untruncated): ${input.resultFile}`,
      "Per-member (read body with read offset=lineStart limit=lineEnd-lineStart+1; lineStart 0 = empty body, nothing to read):",
    ];
    for (const m of input.members) {
      const stop = m.stopReason !== undefined ? ` (${m.stopReason})` : "";
      lines.push(
        `[${m.index}] ${m.slug} (${m.agent}) ${m.status}${stop} — ${m.chars} chars, lines ${m.lineStart}-${m.lineEnd} — ${m.subagentId}`,
      );
      const preview = previewOf(m.body, previewMax);
      if (preview !== "") lines.push(`    ${preview}`);
    }
    return lines.join("\n");
  };
  for (const previewMax of PREVIEW_LADDER) {
    const content = build(previewMax);
    if (Buffer.byteLength(content, "utf8") <= GROUP_NOTIFY_CONTENT_MAX_BYTES) return content;
  }
  // 阶梯末端仍超限（病态成员清单）→ 纯头部事实（成员清单丢失但成败统计与文件指针在）。
  return [
    `Subagent group "${input.groupId}" delivery #${input.delivery} — ${input.total} member(s): ok ${input.ok} / failed ${input.failed} / cancelled ${input.cancelled}.`,
    `Full result file (untruncated): ${input.resultFile}`,
  ].join("\n");
}

/**
 * 执行一次组交付（全同步）。步骤：交付序号（request.delivery，tracker 从账本派生——
 * 新键 = 唯一交付数 + 1，同键重放 = 既有 n 同路径重写）→ 成员全文
 * 装配 → 文件原子写 → 通知 content（≤4KB）→ assertDetails 契约自检 → port.deliver
 * （collectKey 申报）→ 组级 pending 注销（受理后）。
 *
 * 失败语义：任何一步 throw 原样上抛（tracker 留痕）——未覆盖事实留在成员表，下一
 * 边沿 / session_start 对账自然重判（无内联重试循环，ADR-0190）。
 */
export function deliverGroupResult(
  request: GroupDeliveryRequest,
  deps: GroupDeliveryDeps,
): GroupDeliveryOutcome {
  // ── 交付序号与路径（§8 判据 7 / 设计 R2）：n 由 tracker 从账本派生——新键 = 唯一
  // 交付数 + 1（追加必然新路径，旧文件字节不变，判据 6）；同键重放 = 账本既有 n →
  // 同路径重写（内容以最新事实为准——「文件已写、通知未投」崩溃窗对账不产新序号文件）。
  // 不做 existsSync 顺延：顺延会把重放变成新序号孤儿文件，正是 R2 要消除的形态。
  const delivery = request.delivery;
  const resultFile = groupResultFilePath(deps.artifactsDir(), request.groupId, delivery);

  // ── 成员全文装配（body 逐字不截断；result/error 单一入口 getFullRecord）。
  // 节序 = 派发序（startedAt 升序，id 同锚稳定序——uuid 随机序不承载任何语义，
  // 派发序才是读者对「成员清单」的自然预期，conformance D17）。
  const members: Array<GroupResultFileMember> = [];
  const sorted = [...request.members].sort(
    (a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  sorted.forEach((fact, index) => {
    members.push(assembleGroupResultMember(fact, index, deps.fullRecordOf(fact.id)));
  });

  // ── 文件（正文全文，不截断）。
  const build = buildGroupResultFile({
    groupId: request.groupId,
    delivery,
    dispatcher: deps.dispatcherLabel(),
    members,
  });
  writeGroupResultFile(resultFile, build.content);

  // ── 有界通知（details 与文件节同源：行范围来自装配产物，构造性一致）。
  const ok = members.filter((m) => m.status === "ok").length;
  const failed = members.filter((m) => m.status === "failed").length;
  const cancelled = members.filter((m) => m.status === "cancelled").length;
  const content = buildGroupNotifyContent({
    groupId: request.groupId,
    delivery,
    resultFile,
    total: members.length,
    ok,
    failed,
    cancelled,
    members: build.members,
  });

  const details: SubagentGroupNotifyProducer = {
    groupId: request.groupId,
    delivery,
    dispatcher: deps.dispatcherLabel(),
    resultFile,
    notifyId: request.notifyId,
    members: build.members.map((m) => ({
      index: m.index,
      subagentId: m.subagentId,
      slug: m.slug,
      agent: m.agent,
      status: m.status,
      ...(m.stopReason !== undefined ? { stopReason: m.stopReason } : {}),
      reopenGeneration: m.reopenGeneration,
      turn: m.turn,
      chars: m.chars,
      lineStart: m.lineStart,
      lineEnd: m.lineEnd,
      ...(m.sessionFile !== undefined ? { sessionFile: m.sessionFile } : {}),
      ...(m.error !== undefined ? { error: m.error } : {}),
    })),
  };
  assertDetails(SUBAGENT_GROUP_NOTIFY_CONTRACT.producerSchema, SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE, details);

  const envelope: PortDeliverEnvelope = {
    payload: {
      kind: "custom",
      customType: SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE,
      content,
      display: true,
      details,
    },
    id: request.notifyId,
  };
  const deliverOptions = { collectKey: [groupCollectId(request.groupId)] };
  const port = getNotifyDomainPorts().getDeliveryPort?.();

  let receipt: GroupDeliveryOutcome["receipt"];
  if (port === undefined) {
    // 端口缺席（装配异常窗 / 版本混装窗口）：直发兜底（无判重无耐久——降级代价与
    // notifier 同款登记，warn 即修复信号）。
    logger.warn(
      "group delivery port not bound - falling back to direct-send (no dedupe / no durability; " +
        "check base-tool-enhance session_start bindDeliveryPort wiring)",
      { detail: { groupId: request.groupId, notifyId: request.notifyId } },
    );
    deps.sendDirectFallback({
      customType: SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE,
      content,
      display: true,
      details,
    });
    receipt = "direct-fallback";
  } else {
    const first = port.deliver(envelope, deliverOptions);
    if (first.kind === "rejected") {
      // rejected（幂等键未登记，重提合法）→ 当场重取端口单次重提（notifier 同款处置
      // 阶梯——一次投递尝试的同步收尾，非重试循环；仍拒即交下一边沿 / 对账边沿）。
      logger.warn(
        "group delivery port rejected notification — retrying once via re-acquired port; " +
          "uncovered facts retried at next member edge or session_start reconcile",
        { detail: { groupId: request.groupId, notifyId: request.notifyId, reason: first.reason } },
      );
      const retryPort = getNotifyDomainPorts().getDeliveryPort?.();
      if (retryPort === undefined) {
        throw new Error("group delivery retry skipped: delivery port absent on re-acquire");
      }
      const second = retryPort.deliver(envelope, deliverOptions);
      if (second.kind === "rejected") {
        throw new Error(`group delivery rejected after single retry: ${second.reason}`);
      }
      receipt = second.kind === "swallowed" ? "swallowed" : "accepted";
    } else {
      receipt = first.kind === "swallowed" ? "swallowed" : "accepted";
    }
  }

  // ── 组级 pending 注销（受理即兑现——collect_results 等待集释放；重复注销被
  // pending-notifications 的「未知/已注销 id 忽略」前置判断吞掉，幂等无害）。
  deps.unregisterGroupPending(request.groupId);

  logger.debug("subagent group delivered", {
    detail: {
      groupId: request.groupId,
      delivery,
      notifyId: request.notifyId,
      members: members.length,
      resultFile,
      receipt,
    },
  });
  return { notifyId: request.notifyId, resultFile, delivery, receipt };
}
