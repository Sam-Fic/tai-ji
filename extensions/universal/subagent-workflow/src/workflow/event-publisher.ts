/**
 * workflow-next 运行事件推送（extension → runtime，B5 收口接线）。
 *
 * 通道形态 = 既有 SUBAGENT_LOG_MARKER select 通道帧（与 subagent 域同族
 * 单 marker 载荷，`domain: "workflow-next"` 判别）：runtime event-adapter marker 路由
 * → log-report-router 入口短路 → `routeWorkflowNextReport`（domain 命中整帧归新域，
 * 不落旧 sink）→ 新投影 applyEvent + bus 发布 `workflowNext:event` 帧。
 *
 * 语义纪律（ADR-0097 推是性能提示 + 生效回执）：runtime 只在事件实际成功应用后回
 * LOG_REPORT_ACK（丢弃 / 未应用不回成功 ACK）。publisher 只在收到成功 ACK 时确认该批
 * 已送达；收到非成功 ACK / 超时 / 通道失败时保留未确认事件在待发缓冲并 warn（首败 warn、
 * 后续 debug 防刷屏），不原地循环重试、不加定时轮询——由下一次事件发布或 attach 边沿
 * 触发重发；磁盘 run log 仍是权威恢复源，消费方拉取冷读可收敛。
 * 跨 run 不互相饿死：单组未 ACK 时记入本轮失败清单并继续发送后续健康组，整轮结束后
 * 把失败组按原序回插缓冲队首并退出本轮（同 run 事件顺序保持、不原地循环重试）。
 * 串行化合并：同世代一次推送在途时后续事件入待推缓冲，成功 ACK 后继续逐批推（事件驱动，无 timer）。
 * 世代隔离：detach（或换成不同会话 ctx 的 attach）递增 epoch 并清空缓冲；旧世代在途
 * select 迟到返回后检查 epoch 已失效直接退出，绝不改写新会话的 pending 缓冲。
 * 环境门控：仅 `ctx.mode === "rpc"` 时挂 ctx（其余模式无 runtime 拦截方，marker select
 * 会弹真框）。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  SUBAGENT_LOG_MARKER,
  callMarkerRpc,
  isLogReportAck,
} from "@zhushanwen/extension-protocol";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import type { RunEventPublisherInput } from "@zhushanwen/subagent-core/workflow";

const logger = getLogger("workflow-next-event-publisher");

/** select 通道级超时（ log-reporter 同值同源：控制通道单请求秒级校准；失败不重试）。 */
const SELECT_TIMEOUT_MS = 2_000;

/** 单帧载荷的 domain 判别值（与 runtime event-ingestion `WORKFLOW_NEXT_LOG_DOMAIN` 同字面）。 */
export const WORKFLOW_NEXT_EVENT_DOMAIN = "workflow-next";

let activeCtx: ExtensionContext | null = null;
let epoch = 0;
let flushEpoch: number | null = null;
let firstFailureLogged = false;
const pending: RunEventPublisherInput[] = [];

/** session_start 挂 ctx（非 rpc 模式 no-op；换会话 ctx 视为新世代清旧缓冲；有留存待发则补推）。 */
export function attachWorkflowNextEventPublisher(ctx: ExtensionContext): void {
  if (ctx.mode !== "rpc") return;
  if (activeCtx !== null && activeCtx !== ctx) {
    epoch += 1;
    pending.length = 0;
  }
  activeCtx = ctx;
  firstFailureLogged = false;
  if (pending.length > 0) void flush();
}

/** session_shutdown 摘 ctx、递增世代并丢弃待推缓冲（未推事件由消费方拉取冷读收敛）。 */
export function detachWorkflowNextEventPublisher(): void {
  epoch += 1;
  activeCtx = null;
  pending.length = 0;
}

/**
 * 事件发布入口（assembly 的 publishEvent 缺省接线调用）。
 * 同步入缓冲（不阻塞落盘提交点）；无 ctx 时 debug 留痕后丢弃（推送是提示）。
 */
export function publishWorkflowNextEvent(input: RunEventPublisherInput): void {
  if (activeCtx === null) {
    logger.debug("[workflow-next] event publish skipped: no rpc ctx attached", {
      runId: input.runId,
      seq: input.event.seq,
      type: input.event.type,
    });
    return;
  }
  pending.push(input);
  void flush();
}

/** 按 runId 分组（单帧覆盖一个 fileKey——协议约束）；同 run 事件保持提交序。 */
function groupEventsByRun(batch: RunEventPublisherInput[]): Array<[string, RunEventPublisherInput[]]> {
  const byRun = new Map<string, RunEventPublisherInput[]>();
  for (const item of batch) {
    const group = byRun.get(item.runId);
    if (group === undefined) byRun.set(item.runId, [item]);
    else group.push(item);
  }
  return [...byRun.entries()];
}

type GroupSendOutcome = "ack" | "failed" | "aborted";

/** 发送一个 run 的事件组（marker rpc + ack 判定 + 世代守卫）。 */
async function sendEventGroup(
  ctx: ExtensionContext,
  myEpoch: number,
  runId: string,
  items: RunEventPublisherInput[],
  first: RunEventPublisherInput,
): Promise<GroupSendOutcome> {
  const payload = JSON.stringify({
    domain: WORKFLOW_NEXT_EVENT_DOMAIN,
    fileKey: runId,
    events: items.map((item) => item.event),
    sessionId: first.mainSessionId,
    emittedAt: Date.now(),
  });
  const guiCtx = {
    mode: ctx.mode,
    hasUI: ctx.hasUI,
    ui: { select: ctx.ui.select.bind(ctx.ui) },
  };
  const result = await callMarkerRpc(guiCtx, SUBAGENT_LOG_MARKER, payload, {
    timeout: SELECT_TIMEOUT_MS,
    log: (msg, detail) => logFailure(detail === undefined ? msg : `${msg} ${JSON.stringify(detail)}`),
  });
  if (myEpoch !== epoch || activeCtx !== ctx) return "aborted"; // 在途期间已 detach/换 ctx：迟到结果绝不写回 pending
  if (result.ok && isLogReportAck(result.value)) return "ack";
  logFailure(result.ok ? "no ack (non-ack response)" : `no ack (${result.reason})`);
  return "failed";
}

/**
 * 消费一轮缓冲（一个批次）：成功 ACK 才确认送达；未 ACK 组记入本轮失败清单后继续发后续
 * 健康组（不互相饿死）；有失败组则按原序放回缓冲头部并结束本轮（防紧循环重试风暴）。
 * 返回 "stop" = 本轮终止（aborted 或已回填失败组）。
 */
async function flushPendingBatch(myEpoch: number): Promise<"continue" | "stop"> {
  const batch = pending.splice(0, pending.length);
  const failedItems: RunEventPublisherInput[] = [];
  for (const [runId, items] of groupEventsByRun(batch)) {
    const ctx: ExtensionContext | null = activeCtx;
    if (ctx === null || myEpoch !== epoch) return "stop"; // detach / 换会话后旧世代立即停（缓冲已归新世代）
    const first = items[0];
    if (first === undefined) continue;
    const outcome = await sendEventGroup(ctx, myEpoch, runId, items, first);
    if (outcome === "aborted") return "stop";
    if (outcome === "failed") failedItems.push(...items);
  }
  if (failedItems.length > 0) {
    // 失败组按原序放回缓冲头部（保持同 run 相对顺序）并结束本轮——不在本循环原地
    // 重试（防紧循环重试风暴），交下一事件发布 / attach 边沿再触发 flush。
    pending.unshift(...failedItems);
    return "stop";
  }
  return "continue";
}

async function flush(): Promise<void> {
  const myEpoch = epoch;
  if (flushEpoch === myEpoch) return;
  flushEpoch = myEpoch;
  try {
    while (activeCtx !== null && myEpoch === epoch && pending.length > 0) {
      if ((await flushPendingBatch(myEpoch)) === "stop") return;
    }
  } finally {
    if (flushEpoch === myEpoch) flushEpoch = null;
  }
}

function logFailure(reason: string): void {
  if (!firstFailureLogged) {
    firstFailureLogged = true;
    logger.warn(
      `[workflow-next] run event report failed (${reason}); unacked events kept in pending buffer (resend on next event edge, no timer retry)`,
    );
    return;
  }
  logger.debug(`[workflow-next] run event report failed again (${reason}; buffer retained)`);
}
