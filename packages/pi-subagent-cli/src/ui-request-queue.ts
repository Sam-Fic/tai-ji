// src/ui-request-queue.ts
//
// 子进程 extension_ui_request 的 FIFO 串行队列 + 转发处理（W7 迁 pi 包，
// impl-plan §2.7 / R2 MF-X2——迁移边界裁决方案 (a)：
//
//   ui-request-queue 属「引擎侧发射逻辑」（ExtensionUiRequest → UiRequest 构造 +
//   respond stdin 回写 + FIFO 串行），随 pi 包迁移；core 侧原件过渡期保留
//   （engines/pi inproc 消费，W11 删）。core 壳侧应答端不消费本队列——它走
//   W6 host-ui-endpoint（host/askUser 反向请求 → SubagentService
//   init.uiRequestHandler 注入点 → dialog-queue 应答链路），两链互不相交。
//
// 与 core 版的差异（MF-X2 5 处依赖逐个去向的落地）：
//   - logger → SDK facade（经 host/log + stderr 兜底）；
//   - UiRequest/UiResponse/UiRequestHandler 类型 → SDK ui-types SSOT；
//   - dialogQueue（L2 壳侧全局串行队列）→ 不随迁：跨进程后 L2 在宿主侧
//     （host/askUser ack 两阶段语义已承载跨子进程串行），引擎侧只保本 child 的
//     L1 FIFO + close abort；
//   - notifyMissingHandlerGlobal（globalThis 观测桥）→ 引擎包内自持去重告警
//     （跨进程 globalThis 桥断裂，按 §2.7 既定裁决「本地实现 + host/log 上报」）；
//   - toErrorMessage → 包内 error-message 副本。

import type { ChildProcess } from "node:child_process";

import { getLogger, isDialogMethod, type UiRequest, type UiRequestHandler, type UiResponse } from "@zhushanwen/subagent-engine-sdk";

// 类型再导出（对齐 core 版惯例）：测试/消费方从本模块取契约类型，
// SSOT = SDK ui-types（core 反向再导出保壳侧消费方）。
export type { UiRequest, UiRequestHandler, UiResponse } from "@zhushanwen/subagent-engine-sdk";

import { toErrorMessage } from "./error-message.ts";
import type { ExtensionUiRequest } from "./spawn-event-adapter.ts";
import { respond } from "./stdin-writer.ts";
import { parseChannel } from "./ui-channels.ts";

const logger = getLogger("subagents");

/** UiResponse outcome 一词描述（日志用；不打印 value 内容——用户答案不入日志）。 */
function describeUiResponseOutcome(resp: UiResponse): string {
  if ("cancelled" in resp) return "cancelled";
  if ("value" in resp) return "value";
  if ("confirmed" in resp) return "confirmed";
  if ("ack" in resp) return "ack";
  return "unknown";
}

/** 队列依赖（引擎侧形态：host/askUser 反向请求的应答回调由 server 注入）。 */
export interface UiRequestQueueDeps {
  /**
   * UI 请求处理回调（= host/askUser 反向请求的两阶段等待体）。未设置时不再
   * 静默忽略——本地去重告警 + respond(cancelled)（子进程不永久挂起）。
   */
  uiRequestHandler?: UiRequestHandler;
}

/**
 * 创建 UI 请求队列。返回 enqueue 函数，调用方将 extension_ui_request 入队。
 *
 * 多个 extension_ui_request 并发到达时，队列保证 FIFO 串行处理。
 *
 * 设计：队列是 run 生命周期内的闭包状态（非模块级），每个子进程实例独立队列，
 * 无跨 session 泄漏。
 *
 * @param child 子进程（stdin 写入 extension_ui_response）
 * @param deps 队列依赖（含 uiRequestHandler 回调）
 * @returns enqueue 函数：(id, request) => void
 */
export function createUiRequestQueue(
  child: ChildProcess,
  deps: UiRequestQueueDeps,
): (id: string, request: ExtensionUiRequest) => void {
  // [R3] AbortController 取消 pending handler——子进程退出时队列不再阻塞
  const abortController = new AbortController();
  const queue: Array<{ id: string; request: ExtensionUiRequest; signal: AbortSignal }> = [];
  let processing = false;
  let closed = false;

  // 引擎包内自持去重告警（同 key 只告警一次——对齐 core notifyMissingHandlerGlobal
  // 的 per-session 去重语义，key 用 child.pid 稳定标识）
  const warnedKeys = new Set<string>();

  function dispatchOne(id: string, request: ExtensionUiRequest, signal: AbortSignal, release?: () => void): void {
    // [F2] .catch 在 .finally 之前：handleUiRequest 是 async 函数，任何同步异常
    // 都会变成 rejection；记 error 后吞掉，.finally 照常释放 processing 推进队列。
    handleUiRequest(child, id, request, deps, signal, warnedKeys)
      .catch((err: unknown) => {
        const m = toErrorMessage(err);
        logger.error(`[subagents] ui request ${id} (${request.method}) failed unexpectedly: ${m}`);
      })
      .finally(() => {
        release?.();
      });
  }

  function processNext(): void {
    if (processing || queue.length === 0 || closed) return;
    processing = true;
    const { id, request, signal } = queue.shift()!;
    dispatchOne(id, request, signal, () => {
      processing = false;
      processNext();
    });
  }

  // [R3] 子进程退出时 abort 所有 pending handler，队列不再阻塞（幂等检查：
  // close + error 可能都触发）
  const onClose = (): void => {
    if (closed) return;
    closed = true;
    abortController.abort();
    queue.length = 0;
  };
  child.on("close", onClose);
  child.on("error", onClose);

  return function enqueue(id: string, request: ExtensionUiRequest): void {
    if (closed) return;
    // 只有 dialog 类（占输入焦点、等用户响应）需要串行。fire-and-forget 类
    //（notify/setStatus/setWidget/setTitle/set_editor_text）子进程 output() 完即返回、
    // 不等响应（pi 1.8.0 实装锚点：node_modules/@earendil-works/pi-coding-agent/dist/
    // modes/rpc/rpc-mode.js:92-101 notify / :106-115 setStatus / :128-141 setWidget /
    // :148-156 setTitle / :165-173 set_editor_text 只 output()，不注册 pending；dialog 类
    // 走 createDialogPromise :52-84 注册 pending 等回包），不得占据串行队首：若它们的
    // host/askUser 往返挂住，后续 dialog（ask_user select）会被永久排队
    //（subagent ask_user 生产静默挂起安全网）。
    if (!isDialogMethod(request.method)) {
      dispatchOne(id, request, abortController.signal);
      return;
    }
    queue.push({ id, request, signal: abortController.signal });
    processNext();
  };
}

/**
 * 处理子进程发来的 extension_ui_request（ask_user 及其他 Pi UI method）。
 *
 * 流程：从 ExtensionUiRequest 构造 UiRequest（含 channel/channelPayload）
 *  → 调用 uiRequestHandler（host/askUser 反向请求的两阶段等待体）
 *  → 按 UiResponse 形状回写 stdin。
 *
 * handler 未设置时不再静默忽略——去重告警 + respond(cancelled)
 * （等价于用户主动取消的语义，子进程不永久挂起等 response）。
 */
function warnMissingHandler(child: ChildProcess, id: string, request: ExtensionUiRequest, warnedKeys: Set<string>): void {
  const key = child.pid?.toString() ?? id;
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  logger.warn(
    `[subagents] no ui request handler bound (host/askUser unsupported?); subsequent requests from this child will be auto-cancelled`,
    { pid: child.pid, method: request.method },
  );
}

function buildUiRequest(child: ChildProcess, id: string, request: ExtensionUiRequest, channel: string | undefined, channelPayload: unknown): UiRequest {
  return {
    id,
    method: request.method,
    ...(child.pid !== undefined ? { _childPid: child.pid } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(channelPayload !== undefined ? { channelPayload } : {}),
    ...extractMethodFields(request),
  };
}

/** [观测] dialog 类请求到达/回写各记一条 info（生产排障断点：subagent ask_user 曾在「孙进程
 *  已发 select 请求、宿主无任何留痕」的区段静默挂起）。只记 id/method/channel/pid + outcome
 *  形状，不打印 title/options 或 value；fire-and-forget（notify/setStatus 等）高频展示类
 *  维持 debug 不刷 INFO 观测档。 */
function logDialogReceived(id: string, request: ExtensionUiRequest, channel: string | undefined, childPid: number | undefined): void {
  if (!isDialogMethod(request.method)) return;
  logger.info(`[subagents] ui request received`, {
    detail: {
      id,
      method: request.method,
      ...(channel !== undefined ? { channel } : {}),
      childPid,
    },
  });
}

function logDialogResponded(id: string, request: ExtensionUiRequest, outcome: string): void {
  if (!isDialogMethod(request.method)) return;
  logger.info(`[subagents] ui request respond`, {
    detail: { id, method: request.method, outcome },
  });
}

async function handleUiRequest(
  child: ChildProcess,
  id: string,
  request: ExtensionUiRequest,
  deps: UiRequestQueueDeps,
  signal: AbortSignal | undefined,
  warnedKeys: Set<string>,
): Promise<void> {
  const handler = deps.uiRequestHandler;
  if (!handler) {
    warnMissingHandler(child, id, request, warnedKeys);
    respond(child, id, { cancelled: true }, signal);
    return;
  }

  // 从 ExtensionUiRequest 构造 UiRequest（含 channel/channelPayload）
  const { channel, channelPayload } = parseChannel(request);
  const uiReq = buildUiRequest(child, id, request, channel, channelPayload);
  logDialogReceived(id, request, channel, child.pid);

  try {
    const result: UiResponse = await handler(uiReq);
    // [R3] 子进程已退出，跳过写入
    if (signal?.aborted) {
      logDialogResponded(id, request, "skipped-child-closed");
      return;
    }
    logDialogResponded(id, request, describeUiResponseOutcome(result));
    respond(child, id, result, signal);
  } catch (err) {
    if (signal?.aborted) return;
    logger.error("[subagents] uiRequestHandler threw", {
      detail: toErrorMessage(err),
    });
    respond(child, id, { cancelled: true }, signal);
  }
}

/** method-specific 字段值检查（与原 inline 判定 1:1）。 */
function isStringValue(value: unknown): boolean {
  return typeof value === "string";
}

function isNumberValue(value: unknown): boolean {
  return typeof value === "number";
}

function isArrayValue(value: unknown): boolean {
  return Array.isArray(value);
}

/** extractMethodFields 字段复制规格表（与 Pi rpc-types.ts 1:1，序 = 原复制序）。
 *  guard = in 命中后的值类型检查（验不过不复制）；null = 仅 in 检查直赋。 */
const METHOD_FIELD_COPY_SPECS: ReadonlyArray<{
  key: string;
  guard: ((value: unknown) => boolean) | null;
}> = [
  { key: "title", guard: isStringValue },
  { key: "options", guard: isArrayValue },
  { key: "message", guard: isStringValue },
  { key: "placeholder", guard: isStringValue },
  { key: "prefill", guard: isStringValue },
  { key: "notifyType", guard: isStringValue },
  { key: "statusKey", guard: isStringValue },
  { key: "statusText", guard: null },
  { key: "widgetKey", guard: isStringValue },
  { key: "widgetLines", guard: null },
  { key: "widgetPlacement", guard: null },
  { key: "text", guard: isStringValue },
  { key: "timeout", guard: isNumberValue },
];

/** 从 ExtensionUiRequest 提取 method-specific 字段到 UiRequest（与 Pi rpc-types.ts 1:1）。
 *  按 method 变体类型安全地复制对应字段；缺失字段不复制（保持 UiRequest 可选）。 */
function extractMethodFields(req: ExtensionUiRequest): Partial<UiRequest> {
  const out: Partial<UiRequest> = {};
  const source: Record<string, unknown> = req;
  for (const { key, guard } of METHOD_FIELD_COPY_SPECS) {
    if (!(key in source)) continue;
    const value = source[key];
    if (guard !== null && !guard(value)) continue;
    (out as Record<string, unknown>)[key] = value;
  }
  return out;
}
