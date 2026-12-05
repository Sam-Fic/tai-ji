/**
 * mock 流式回复序列 —— 从 mock/index.ts 抽出（行为零改变；deps 由 index.ts 注入）。
 * 生命周期：message_start → [auto_retry] → thinking → tool_call → widget/status → text → complete，
 * 全程检查 cancelled。extension:widget/status 走 session 通道，与 streamSubscribe 独立。
 * tool_call + widget 分支序列拆在 run-send-stream-branches.ts（同本文件从 index.ts 抽出先例）；
 * 下方各生命周期阶段块同理拆为模块内 helper（取消检查点位 / sleep / emit 调用序列逐条保持）。
 */
import type { ServerMessageUnion } from "@taiji/shared";
import {
  detectBranch,
  emitReadBranch,
  emitTodoBranch,
  emitGoalBranch,
} from "./run-send-stream-branches";

/** 流式时序（ms）—— 仅用于视觉演示节奏，不影响契约。index.ts 的 TIMING 实现此接口；
 *  bashDelay 由 index.ts 的 bash 分流消费（同族 mock 节奏，统一进时序表便于 setMockTiming 注入） */
export interface Timing {
  ack: number;
  startGap: number;
  chunk: number;
  done: number;
  switchCmd: number;
  thinkingGap: number;
  toolGap: number;
  fileChangesGap: number;
  retryGap: number;
  /** bashStart→bashResult 间隔（loading 态可见）；timeout 分支在此之上 +1s 强调到期节奏 */
  bashDelay: number;
}

/** index.ts 注入的模块私有依赖（行为与抽离前完全一致） */
export interface SendStreamDeps {
  nextId(prefix: string): string;
  /** ServerMessageUnion（非宽 ServerMessage）：mock 帧构造点（本文件 + branches）受
   *  type↔payload 配对编译校验，缺字段即编译错（对齐 mock/index.ts 的 emit/pushSession） */
  emit(sessionId: string, msg: ServerMessageUnion): void;
  sleep(ms: number): Promise<void>;
  pushSession(sessionId: string, msg: ServerMessageUnion): void;
  isCancelled(sessionId: string): boolean;
  TIMING: Timing;
}

/** mock 固定回复前缀（不模拟失败，D7）—— 仅 runSendStream 使用 */
const CANNED_REPLY = "好的，我来处理这个请求。（mock 模拟回复）";

/** markdown 宽表回复（关键词 'md-table' 触发）—— 复刻真实对话流里的 CJK 短标签列 +
 *  长 inline code token 组合（auto table layout 在 max-content/max-width 夹紧下会把短中文列
 *  压向 min-content 的形态），供 e2e/markdown-table-layout.spec.ts 的列宽地板回归检查取数。
 *  哨兵词取 ASCII 形态，避免自然语言误触发（同 emitUiRequest 的 'ui-select' 哨兵纪律）。 */
const TABLE_REPLY = [
  "| 维度 | pi | zcode | 风险 |",
  "| --- | --- | --- | --- |",
  "| 报告目录 | `~/.review-fix-loop/<repo-slug>/<runId>/`（含时间戳） | `.tmp/review-fix-loop/rfl-<short-HEAD>/` | 同 HEAD 二次发起复用同目录、产物覆盖写——两次独立 run 的报告互覆，失去事后对账能力 |",
  "| 参数面 | `reviewPrompt` / `fixPrompt` / `fixAgent` / `recheckAfterFix` / `convergeNewIssues` / `fallbackScan` / `batchNames` / `aggregatorModel` | 全无 | zcode 定制能力弱 |",
].join("\n");

/** 'md-table' 哨兵词判定（大小写不敏感，容许 md_table / md table 分隔变体） */
const TABLE_TRIGGER_RE = /md[-_ ]?table/i;

/** mermaid 图表回复（关键词 'md-mermaid' 触发）—— 供 e2e/font-custom-mermaid.spec.ts
 *  的字体跟随断言取数。哨兵词同样是 ASCII 形态，避免自然语言误触发。 */
const MERMAID_REPLY = ["```mermaid", "graph TD", "  A[起点] --> B[终点]", "```"].join("\n");

/** 'md-mermaid' 哨兵词判定（与 md-table 判定互不重叠——两正则尾部字面量不同，防御性先判） */
const MERMAID_TRIGGER_RE = /md[-_ ]?mermaid/i;

/** 按字符/词切分，证明逐块推送 —— 仅本文件流式阶段 helper 使用 */
function splitChunks(text: string): string[] {
  return (
    text.match(/[\u4e00-\u9fa5]|[A-Za-z]+|\s+|[^\sA-Za-z\u4e00-\u9fa5]/g) ?? [
      text,
    ]
  );
}

// ── 阶段 helper（runSendStream 生命周期切块）──────────────────────────
// 统一约定：返回 false = 已取消，调用方立即 return——取消检查点位与抽离前逐条一致。

/** FR-1：auto_retry 演示（关键词触发，让 RetryIndicator 渲染可验证）。
 *  默认不触发（不污染每条消息）；用户输入含 'retry' 时模拟一次瞬态失败→重试→恢复。 */
async function emitAutoRetryDemo(
  sessionId: string,
  text: string,
  deps: SendStreamDeps
): Promise<boolean> {
  const { emit, sleep, isCancelled, TIMING } = deps;
  if (!/retry/i.test(text)) return true;
  if (isCancelled(sessionId)) return false;
  emit(sessionId, {
    type: "message.auto_retry_start",
    payload: {
      sessionId,
      attempt: 1,
      maxAttempts: 3,
      delayMs: TIMING.retryGap,
      errorMessage: "upstream 503 (mock)",
    },
  });
  await sleep(TIMING.retryGap);
  if (isCancelled(sessionId)) return false;
  emit(sessionId, {
    type: "message.auto_retry_end",
    payload: { sessionId, success: true, attempt: 1 },
  });
  return true;
}

/** thinking 块（thinking_start → delta×N → end） */
async function emitThinking(
  sessionId: string,
  deps: SendStreamDeps
): Promise<boolean> {
  const { nextId, emit, sleep, isCancelled, TIMING } = deps;
  if (isCancelled(sessionId)) return false;
  await sleep(TIMING.startGap);
  const thinkingId = nextId("th");
  emit(sessionId, {
    type: "message.thinking_start",
    payload: { sessionId, thinkingId },
  });
  for (const chunk of splitChunks("让我分析一下这个请求……")) {
    if (isCancelled(sessionId)) return false;
    await sleep(TIMING.chunk);
    emit(sessionId, {
      type: "message.thinking_delta",
      payload: { sessionId, delta: chunk },
    });
  }
  if (isCancelled(sessionId)) return false;
  emit(sessionId, { type: "message.thinking_end", payload: { sessionId } });
  return true;
}

/** tool_call 块 + extension widget 块：按用户输入 text 分支，让不同 E2E 场景各取所需序列。
 *  默认（read）：tool_call_start/update/end（card 嵌套 GUI）+ terminal widget + widgetGui × 2 + status
 *    → 覆盖 gui-components.spec.ts 的路径 A/B 验证（零回归）
 *  含 'todo'/'任务'：todo tool_call 序列（details.todos + __gui__ list-tree），不推 extension widget
 *    → 验证 todo tool 结构化渲染（list-tree）
 *  含 'goal'/'目标'：goal_control tool_call 序列（details.slug + __gui__ card）+ goal ANSI widget
 *    → 验证 goal_control tool 结构化渲染（card/stats-line） */
async function emitToolBranch(
  sessionId: string,
  text: string,
  deps: SendStreamDeps
): Promise<boolean> {
  const { nextId, emit, sleep, pushSession, isCancelled, TIMING } = deps;
  if (isCancelled(sessionId)) return false;
  await sleep(TIMING.toolGap);
  const branch = detectBranch(text);
  if (branch === "todo") {
    await emitTodoBranch(sessionId, {
      nextId,
      emit,
      sleep,
      isCancelled,
      TIMING,
    });
  } else if (branch === "goal") {
    await emitGoalBranch(sessionId, {
      nextId,
      emit,
      sleep,
      pushSession,
      isCancelled,
      TIMING,
    });
  } else {
    await emitReadBranch(sessionId, {
      nextId,
      emit,
      sleep,
      pushSession,
      isCancelled,
      TIMING,
    });
  }
  return true;
}

/** 文本流式（text_delta×N，reply 按字符/词分块逐块推送） */
async function emitTextStream(
  sessionId: string,
  reply: string,
  messageId: string,
  deps: SendStreamDeps
): Promise<boolean> {
  const { emit, sleep, isCancelled, TIMING } = deps;
  for (const chunk of splitChunks(reply)) {
    if (isCancelled(sessionId)) return false;
    await sleep(TIMING.chunk);
    emit(sessionId, {
      type: "message.text_delta",
      id: messageId,
      payload: { sessionId, messageId, delta: chunk },
    });
  }
  return true;
}

/** file_changes（accumulating → ready），证明 ChangeSetCard/FileView 渲染。
 *  ADR-0024 D5 重构：baseline diff，isFullSet 恒 true（每次 diff 都是全量结果，全集替换不增量合并）。
 *  任务4：ready 帧加 unmerged 样本，让 FileView U 标注在 mock 下可验。 */
async function emitFileChanges(
  sessionId: string,
  messageId: string,
  deps: SendStreamDeps
): Promise<boolean> {
  const { emit, sleep, isCancelled, TIMING } = deps;
  if (isCancelled(sessionId)) return false;
  await sleep(TIMING.fileChangesGap);
  emit(sessionId, {
    type: "message.file_changes",
    payload: {
      sessionId,
      messageId,
      fileChanges: [
        {
          filePath: "src/mock-feature.ts",
          status: "modified",
          addLines: 10,
          delLines: 2,
        },
      ],
      changeSetStatus: "accumulating",
      isFullSet: true,
    },
  });
  await sleep(TIMING.fileChangesGap);
  if (isCancelled(sessionId)) return false;
  emit(sessionId, {
    type: "message.file_changes",
    payload: {
      sessionId,
      messageId,
      fileChanges: [
        {
          filePath: "src/mock-feature.ts",
          status: "modified",
          addLines: 10,
          delLines: 2,
        },
        { filePath: "src/new-file.ts", status: "added", addLines: 24 },
        {
          filePath: "src/merge-conflict.ts",
          status: "unmerged",
          addLines: 5,
          delLines: 3,
        },
      ],
      changeSetStatus: "ready",
      isFullSet: true,
    },
  });
  return true;
}

/** Extension UI 交互请求（extension.dialog，pi1-disposition-chat-flow D6）：pi extension
 *  调 ctx.ui.select/confirm/input 时，runtime 经 event-adapter 翻译后推此帧。
 *  useExtensionUI composable 经 events.on(sessionId) 订阅，mock 走 pushSession(dispatchSession)
 *  同构透传，让 dialog 在 mock 下可验证。仅关键词触发（不污染所有消息，避免 modal 弹窗挡住
 *  后续 E2E 交互——如 ST-1 的 complete 后输入）。用 'ui-select' 哨兵词 + '部署' 中文，
 *  避免 /select/i 匹配自然语言中含 "select" 的普通输入。 */
async function emitUiRequest(
  sessionId: string,
  text: string,
  deps: SendStreamDeps
): Promise<boolean> {
  const { nextId, sleep, pushSession, isCancelled, TIMING } = deps;
  if (!/ui[-_ ]?select|部署/i.test(text)) return true;
  if (isCancelled(sessionId)) return false;
  await sleep(TIMING.done);
  pushSession(sessionId, {
    type: "extension.dialog",
    id: nextId("uir"),
    payload: {
      sessionId,
      requestId: `mock-ui-${Date.now()}`,
      dialogKind: "select",
      title: "Mock: 选择部署目标",
      message: "选择部署环境",
      options: ["生产环境", "预发环境", "测试环境"],
    },
  });
  return true;
}

export async function runSendStream(
  sessionId: string,
  text: string,
  deps: SendStreamDeps
): Promise<void> {
  const { nextId, emit, sleep, isCancelled, TIMING } = deps;
  // [P-07-8 wave-1] 已收回/已取消条目零回合：cancelDelivery 收回（或 session abort）后不再
  // 开流——真内核 queued 条目收回后永不投递，首帧前检查与各阶段 helper 的取消检查点同口径。
  if (isCancelled(sessionId)) return;
  const messageId = nextId("m");
  // 哨兵词 'md-table' → markdown 宽表回复（列宽地板 e2e 检查数据源，见 TABLE_REPLY）；
  // 其余走固定回复。表格前留空行：段落到表格显式分块，避免依赖 GFM 的段落中断行为。
  const reply = MERMAID_TRIGGER_RE.test(text)
    ? `已处理："${text}"。\n\n${MERMAID_REPLY}`
    : TABLE_TRIGGER_RE.test(text)
      ? `已处理："${text}"。\n\n${TABLE_REPLY}`
      : `已处理："${text}"。\n${CANNED_REPLY}`;

  emit(sessionId, {
    type: "message.message_start",
    id: messageId,
    payload: { sessionId, messageId },
  });

  // 阶段序（各块实现见上方阶段 helper，返回 false = 已取消立即 return）：
  // [auto_retry] → thinking → tool_call 分支 → 文本流式 → file_changes → [ui_request] → complete
  if (!(await emitAutoRetryDemo(sessionId, text, deps))) return;
  if (!(await emitThinking(sessionId, deps))) return;
  if (!(await emitToolBranch(sessionId, text, deps))) return;
  if (!(await emitTextStream(sessionId, reply, messageId, deps))) return;
  if (!(await emitFileChanges(sessionId, messageId, deps))) return;
  if (!(await emitUiRequest(sessionId, text, deps))) return;

  // complete。[HISTORICAL] payload.usage 为 W05-A 时期回填通路残留：chat-flow-consistency D3
  // 规则 5 定稿后 usage/endedAt 由 message_end(assistant) 逐条载荷唯一承担（real 通道经
  // apply-entry-convert usageField 消费），message.complete 回合级覆写已退役——本 mock 流序
  // 不 emit message.message_end，定稿重建链在 mock 模式不可达，此 usage 无消费方仅留存字段
  // 形状（registry.ts 退役登记同口径）。
  if (isCancelled(sessionId)) return;
  await sleep(TIMING.done);
  emit(sessionId, {
    type: "message.complete",
    id: messageId,
    payload: {
      sessionId,
      messageId,
      stopReason: "complete",
      usage: { inputTokens: 1280, outputTokens: 642, totalTokens: 1922 },
    },
  });
}
