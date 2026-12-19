// src/injectors/fork-notice.ts
//
// [subagent-domain-redesign §6.6 U1] fork 会话一次性提示。设计权威源：裁决 U1
// （机制登记 docs/CONTEXT.md「fork 一次性提示（fork-notice）」词条 + registry.ts
// subagent-fork-notice 行）。
//
// 问题：taiji 的 fork 是两个 pi 进程，主会话在跑的 subagent record 归主进程所有，
// fork 侧永远收不到它们的完成通知（跳交付只管 record 拆树，不告诉 fork 侧模型
// 「别等了」）。本 injector 在 fork 会话的每个 run 起手检查一次：是 fork 且还没注入过
// → 经 before_agent_start 返回 message 注入一条 display:false 上下文提示。
//
// 硬边界（三条，全部来自设计裁决）：
// - 返回形态只能是 message，禁止 systemPrompt——那是本轮整段替换语义（C-pi-09）；
// - fork 判据 = session header 的 parentSession / forkEntryId 两个同步事实（只判存在，
//   不解析值；禁止 session_start.reason——taiji fork 走 switch_session，reason 恒 resume，
//   与普通 resume 不可区分）；forkEntryId 不在 pi 的 SessionHeader 类型声明里，读侧收窄；
// - 「只注入一次」的标记 = 注入的那条 custom_message entry 本身（消息即标记，无第二份
//   marker 写点——双写在崩溃窗会分叉成永久静默）；判重 =
//   customType 匹配 ∧ details.sessionId === 当前 sessionId（fork 链继承源 session 的
//   entries，作用域过滤挡继承误判）。永不清（append-only）。
//
// 执行形态：handler 同步执行，只做 header 读 + entries 扫描 + 字符串拼接（对齐
// stale-ctx-audit 排除判例——无 timer、无轮询、无跨 session 存活回调，ADR-0190）。
// 失败必须可见：header/entries 读取抛错时 log error + 本回合不注入（不阻塞 run），
// 不静默吞——静默的代价是模型按「通知还在路上」的错误前提行动，比失败贵。
//
// [攻击轮 A6] 扫描顺序：header 判定在前（同步便宜），非 fork 直接返回——零 entries
// 读（getEntries 全量 O(n) 数组不再发生在每个 session 的每回合）；fork 会话才全量
// 扫描（fork 会话稀少且生命周期短；entry 增量水位会引入第二份状态，仍全量但仅在
// fork 会话内的取舍见设计 §6.6「本方案唯一新增的每回合钩子」）。

import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { getLogger } from "@zhushanwen/pi-extension-logger";

import { SUBAGENT_FORK_NOTICE_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";

const logger = getLogger("subagents");

/** pi SessionHeader 未声明 forkEntryId（runtime fork 写侧私有补充字段），读侧自行收窄。 */
type ForkAwareHeader = SessionHeader & { forkEntryId?: string };

/** 提示正文四要素（设计裁决原文，缺一不可）：你是 fork / 任务在主会话 / 收不到结果 /
 *  不用关心（末句把「不要等、不要找」写实——否则模型会去 list 或 session_read 里找）。
 *  语言用英文（与工具描述、注入段一致）；不提主会话 record 目录（record 树按
 *  mainSessionId 分区，fork 读不到，写了只会诱导一次必败读取）。 */
export const FORK_NOTICE_CONTENT = [
  "[fork] You are a forked session. Subagent tasks dispatched earlier run in the main session, which owns them.",
  "This fork will never receive their completions or results, and it does not need them — do not wait for,",
  "poll for, or try to locate them. Work from this conversation's own context.",
].join("\n");

/** fork 判定（只判存在，不解析——parentSession 可能是源 sessionId 而非路径，属合法形态）。 */
export function isForkHeader(header: SessionHeader | null): boolean {
  if (header === null) return false;
  const forkAware = header as ForkAwareHeader;
  return (
    (forkAware.parentSession !== undefined && forkAware.parentSession !== "") ||
    (forkAware.forkEntryId !== undefined && forkAware.forkEntryId !== "")
  );
}

/** 读侧判重：entries 里是否存在本 sessionId 的标记 entry（作用域过滤挡 fork 链继承）。
 *  details 形状经 `in` 收窄逐层验证，不信任落盘数据（历史/外来源 session 的 entry 可能畸形）。 */
export function hasForkNoticeMarker(entries: readonly SessionEntry[], sessionId: string): boolean {
  return entries.some((entry) => {
    if (entry.type !== "custom_message") return false;
    if (entry.customType !== SUBAGENT_FORK_NOTICE_CUSTOM_TYPE) return false;
    const details: unknown = entry.details;
    if (typeof details !== "object" || details === null || !("sessionId" in details)) return false;
    return details.sessionId === sessionId;
  });
}

/** 单次 per-turn 判定的事实输入（生产 = ctx.sessionManager 三读；测试 = mock）。
 *  数据形态非 port（无 implementer），type alias 非 interface。 */
export type ForkNoticeTurnFacts = {
  header: SessionHeader | null;
  entries: readonly SessionEntry[];
  sessionId: string;
}

/** 判定结果（测试断言用区分 not-fork / already-injected；injected 携带返回值 message）。 */
export type ForkNoticeOutcome =
  | {
      outcome: "injected";
      message: NonNullable<BeforeAgentStartEventResult["message"]>;
    }
  | { outcome: "not-fork" }
  | { outcome: "already-injected" };

/**
 * 单个 session 的 per-turn fork 提示判定（纯同步，无副作用——注入由 setup 层返回值承载）。
 * - 非 fork（header 无 parentSession 也无 forkEntryId）→ not-fork，不注入（正常路径，非失败）；
 * - 已注入（本 sessionId 标记 entry 在）→ already-injected，不重复（不靠时间窗、不靠进程内缓存）。
 */
export function runForkNoticeTurn(facts: ForkNoticeTurnFacts): ForkNoticeOutcome {
  if (!isForkHeader(facts.header)) return { outcome: "not-fork" };
  if (hasForkNoticeMarker(facts.entries, facts.sessionId)) return { outcome: "already-injected" };
  return {
    outcome: "injected",
    message: {
      customType: SUBAGENT_FORK_NOTICE_CUSTOM_TYPE,
      content: FORK_NOTICE_CONTENT,
      display: false,
      details: { sessionId: facts.sessionId },
    },
  };
}

/**
 * 注册 fork 会话一次性提示 before_agent_start handler（injectors 链内注册；被派发
 * 子进程在 index.ts 组合根早退，到不了注入链——与「嵌套结构性不可能」一致）。
 *
 * 失败必须可见（原则⑧同族）：读取抛错 → logger.error 留痕 + 本回合不注入（返回
 * undefined 不阻塞 run）——错误对用户可见（日志），不降级为静默吞。
 *
 * 扫描顺序（攻击轮 A6）：header 先判（同步便宜）——非 fork 直接返回，零 entries 读；
 * fork 会话才读 entries 做判重。
 */
export function setupForkNoticeInjector(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (_event: BeforeAgentStartEvent, ctx: ExtensionContext) => {
    try {
      const header = ctx.sessionManager.getHeader();
      if (!isForkHeader(header)) return undefined; // 非 fork：正常路径，零 entries 读
      const result = runForkNoticeTurn({
        header,
        entries: ctx.sessionManager.getEntries(), // 仅 fork 会话到达此处
        sessionId: ctx.sessionManager.getSessionId(),
      });
      return result.outcome === "injected" ? { message: result.message } : undefined;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.error(`[fork-notice] fork notice evaluation failed; skipped this turn: ${reason}`);
      return undefined;
    }
  });
}
