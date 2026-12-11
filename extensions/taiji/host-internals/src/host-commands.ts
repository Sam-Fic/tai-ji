/**
 * Host commands for the taiji runtime。
 *
 * Registers `/__taiji_get_system_prompt__` (Trace view fetch-current button),
 * `/__taiji_nav__` (session tree rewind for message revoke) and
 * `/__taiji_cross_session_send__` (card-09-2: custom_message bridge for send_to_session).
 *
 * [HISTORICAL] The session tree navigation command was removed 2026-08-31:
 * its bridge consumer on the runtime side had been deleted, leaving the
 * command with no reachable caller (ADR-0008). It returns as `__taiji_nav__`
 * under the message-revoke design (ADR-0076, decision D1) — the runtime
 * revoke orchestration is the new consumer.
 * [HISTORICAL] `/__taiji_reload__` was removed (2026-09-25): the W5
 * skill-change→pi-reload orchestration was retired — slash menu and composer
 * injection resolve skills from the taiji SkillRegistry (D7 source switch),
 * so a full pi reload (extension ctx invalidate + clearExtensionCache, which
 * broke background-task completion notifications in the stale module world)
 * bought nothing but stale-pi-side lists, accepted per ADR-0050 degradation.
 */

import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";
import {
  assertCrossSessionSendDetails,
  type CrossSessionSendProducer,
} from "@zhushanwen/extension-protocol/contracts";

/** 跨会话 custom_message 内部命令名（与 pi-rpc buildInternalCustomMessageParams 的帧串同源）。 */
const CROSS_SESSION_SEND_COMMAND = "__taiji_cross_session_send__";

/** pi sendCustomMessage 投递模式；nextTurn 不用（无用户下一条消息时永不 drain）。 */
type CrossSessionSendDeliverAs = "steer" | "followUp";

/** 内部命令载荷：base64(JSON(payload)) 单参解码后的形状。 */
interface CrossSessionSendPayload {
  content: string;
  details: unknown;
  deliverAs?: CrossSessionSendDeliverAs;
}

/** base64(JSON) 单参解码；解码/解析失败抛带原因的显式错误。 */
function decodePayloadJson(encoded: string): unknown {
  try {
    return JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  } catch (error) {
    throw new Error(
      `${CROSS_SESSION_SEND_COMMAND} payload must be base64(JSON): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** payload 顶层形状 fail-closed：只收非数组普通对象（有运行时 guard，断言安全）。 */
function assertPayloadObject(decoded: unknown): Record<string, unknown> {
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    throw new Error(`${CROSS_SESSION_SEND_COMMAND} payload must be a JSON object`);
  }
  return decoded as Record<string, unknown>;
}

/** deliverAs 闭集解析：undefined 直通，闭集外抛显式错误。 */
function parseDeliverAs(value: unknown): CrossSessionSendDeliverAs | undefined {
  if (value === undefined) return undefined;
  if (value !== "steer" && value !== "followUp") {
    throw new Error(
      `${CROSS_SESSION_SEND_COMMAND} payload.deliverAs must be "steer" or "followUp" (got ${String(value)})`,
    );
  }
  return value;
}

/**
 * base64(JSON(payload)) 单参解码 + fail-closed 形状校验。
 * base64 避免内容换行/空白破坏 pi 命令的 args 解析（参数原样余串不 trim、不折叠）。
 * 抛错显式：pi 对 handler 抛错只发 extension error，prompt 仍 resolve，
 * 调用方按 details.deliveryId 复核（设计 §6）。
 */
function parseCrossSessionSendArgs(args: string): CrossSessionSendPayload {
  const encoded = args.trim();
  if (encoded === "") {
    throw new Error(`${CROSS_SESSION_SEND_COMMAND} requires a base64(JSON(payload)) argument`);
  }
  const payload = assertPayloadObject(decodePayloadJson(encoded));
  if (typeof payload.content !== "string") {
    throw new Error(`${CROSS_SESSION_SEND_COMMAND} payload.content must be a string`);
  }
  const deliverAs = parseDeliverAs(payload.deliverAs);
  return {
    content: payload.content,
    details: payload.details,
    ...(deliverAs !== undefined ? { deliverAs } : {}),
  };
}

/** 来源 session id 缺失 sourceLabel 时的短 id 截断长度。 */
const SOURCE_SESSION_ID_PREFIX_LEN = 8;

/** 来源显示串最大长度（压平空白后截断，防 TUI 标题行过长）。 */
const SOURCE_LABEL_MAX_CHARS = 200;

/** 来源显示串：details.sourceLabel 优先，缺失/空白回退短 id；压平换行防 TUI 行注入。 */
function crossSessionSourceLabel(details: CrossSessionSendProducer): string {
  const raw =
    typeof details.sourceLabel === "string" && details.sourceLabel.trim() !== ""
      ? details.sourceLabel
      : details.sourceSessionId.slice(0, SOURCE_SESSION_ID_PREFIX_LEN);
  return raw.replace(/\s+/g, " ").slice(0, SOURCE_LABEL_MAX_CHARS);
}

/** custom message content 防御性转文本（写侧恒 string；数组形态按 text 块拼回）。 */
function crossSessionMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        const text = (part as { text?: unknown } | null)?.text;
        return typeof text === "string" ? text : "";
      })
      .join("");
  }
  return "";
}

/**
 * pi TUI 的 custom_message renderer（U2 默认实现）：来源 + 原文，纯文本节点（非 HTML）。
 * details 不合法 → undefined 走 pi 默认渲染（原文仍可见，不白屏）。
 */
export function renderCrossSessionSendMessage(
  message: { content?: unknown; details?: unknown },
  _options: unknown,
  theme: Theme,
): Text | undefined {
  let details: CrossSessionSendProducer;
  try {
    details = assertCrossSessionSendDetails(message.details);
  } catch {
    return undefined;
  }
  const source = crossSessionSourceLabel(details);
  const head = theme.fg("accent", `[来自会话 ${source} 的 agent 消息]`);
  const body = theme.fg("dim", crossSessionMessageText(message.content));
  return new Text(`${head}\n${body}`, 0, 0);
}

/**
 * label 闭集（edit-resend api.md 共享常量节）：与 packages/shared/src/protocol.ts 的
 * TAIJI_NAV_LABEL_EDITED（及撤回缺省 'taiji:revoked'）同构手抄——本包不可 import
 * @taiji/shared，双侧同步纪律同 TAIJI_NAV_COMMAND；跨进程字面量一致性由
 * scripts/check-cross-process-literals.mjs GROUPS 对拍机检（两串各登记本文件与
 * shared / runtime 侧定义点，edit-resend Q1）。
 */
const NAV_LABEL_REVOKED = 'taiji:revoked';
const NAV_LABEL_EDITED = 'taiji:edited';
const NAV_LABEL_CLOSED_SET: readonly string[] = [NAV_LABEL_REVOKED, NAV_LABEL_EDITED];

export function registerHostCommands(pi: ExtensionAPI): void {
  // [fetch-current-system-prompt] Trace 视图「现取当前值」通道（session-trace design §3.1
  // 失败路径 / D2）：pi RPC 无 get_system_prompt 命令、getSystemPrompt() 只在 extension
  // API，且现取不能依赖可禁的留痕包（system-prompt-trace 是 feature tier）——挂本
  // infrastructure 包（builtin 不可禁）。host 经 client.prompt 发 /__taiji_get_system_prompt__
  // （双下划线 = 内部命令，前端过滤 /__ 前缀不显示），handler 取当前 system prompt 写
  // taiji:current-system-prompt custom entry（不进 LLM context，零模型侧影响——pi
  // sessionEntryToContextMessages 对 type=custom 落入末尾 return []，session-manager.ts:383-413），
  // runtime 轮询 get_entries(since) 拉到后返回前端（同条 entry 也会作为 DATA 行出现在 trace
  // 登记清单里，留下取值痕迹）。
  pi.registerCommand("__taiji_get_system_prompt__", {
    description:
      "Internal: append a custom entry with the current system prompt (host-initiated for the Trace view fetch-current button)",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const fullText = ctx.getSystemPrompt();
      pi.appendEntry("taiji:current-system-prompt", {
        fullText,
        charCount: fullText.length,
        fetchedAt: new Date().toISOString(),
      });
    },
  });

  // [message-revoke D1] 已消费层（消息已注入模型上下文）撤回信令：runtime 撤回编排经
  // 系统信令入口直达 client.prompt('/__taiji_nav__ <entryId>')——command 同步执行、
  // 不进模型、无 turn（pi agent-session _tryExecuteExtensionCommand）。
  // [edit-resend] 参数化 `<entryId> [label]`（设计表 3 N1）：第二个 token 是可选 label，
  // 缺省 = 'taiji:revoked'（撤回调用点单参形态字节不变）；编辑重发编排传 'taiji:edited'
  // （LabelEntry 落盘审计锚，区分撤回与编辑重发——生产代码无按 label 值分流的消费方，
  // E-24）。args 解析规范（E-02）：pi 把命令名后首个空格起的原样余串传入，不 trim、
  // 不折叠多空格，handler 必须 args.trim().split(/\s+/) 切分（尾随空格经 trim 消化）；
  // entryId（8 位 hex）不含空白，首 token 恒 entryId。
  // label 闭集 fail-closed（设计非功能表）：label 是命令通道唯一能写入 session 文件
  // LabelEntry 的自由文本面，闭集外值在 handler 抛错且不调 navigateTree（任意文本不落
  // 盘；pi 对 handler 抛错只发 extension error 事件、prompt 照常 resolve，由调用方
  // get_entries 复核兜 nav-failed）。
  // 双下划线前缀 = 内部命令（前端 internal-command-filter 过滤 `/__` 前缀不显示）。
  // summarize:false = 不触发 tree summary；label 非空 = pi 追加 LabelEntry 落盘（树重放
  // 规则 leaf=文件尾，重启/空闲回收后回退不复活——pi-semantics PS-60 实锚：dist/core/
  // session-manager.js:673 _buildIndex 文件序循环置 leafId=entry.id、:616 _setSessionFile
  // 加载路径重放；navigateTree 回退 = branch() 移指针 + appendLabelChange 落锚文件尾两步，
  // dist/core/agent-session.js:2464）。
  // 写法契约（D1 硬要求）：handler 必须把 navigateTree 的 promise 纳入自身返回链——
  // pi `await command.handler(...)` 接住返回值是「revokeMessage reply 前树变更+落盘
  // 完成」的保证链。取 D1 许可形态「显式 await」而非「直接 return」：SDK（1.0.0 复核）
  // RegisteredCommand.handler 固定为 `(args, ctx) => Promise<void>`，直接 return
  // navigateTree 的 `Promise<{cancelled}>` 编译不过（TS2322，as 断言亦被拒/禁）。
  // fire-and-forget（去掉 await）会使 reply 先于树变更，产生偶发假阴性 nav-failed——
  // 禁止。
  pi.registerCommand('__taiji_nav__', {
    description:
      'Internal: rewind the session tree to before the target entry (host-triggered for message revoke / edit-and-resend)',
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const tokens = args.trim().split(/\s+/).filter((t) => t.length > 0);
      const entryId = tokens[0] ?? '';
      if (entryId === '') {
        throw new Error('__taiji_nav__ requires an entryId argument');
      }
      // 缺省（无第二参）= taiji:revoked：撤回调用点单参形态字节不变（设计表 3 N1）。
      const label = tokens[1] ?? NAV_LABEL_REVOKED;
      if (!NAV_LABEL_CLOSED_SET.includes(label)) {
        throw new Error(
          `__taiji_nav__ label must be one of [${NAV_LABEL_CLOSED_SET.join(', ')}], got "${label}" (navigateTree not called)`,
        );
      }
      await ctx.navigateTree(entryId, { summarize: false, label });
    },
  });

  // [card-09-2 §3.5] send_to_session 跨会话投递桥：pi 1.8.0 RPC 无 custom message 命令，
  // runtime 经 client.prompt 发 /__taiji_cross_session_send__ <base64(JSON(payload))>；
  // 扩展命令在 AgentSession.prompt() 内先于 streaming/模型/压缩检查执行（dist/core/
  // agent-session.js:1718-1734），handler 直接调 pi.sendMessage 落 custom_message，
  // 不二次起轮。details 经契约断言 fail-closed（畸形不写 session）。
  // 出站不传 streamingBehavior：忙时由 pi sendCustomMessage 的 deliverAs 分支处理
  // （dist/core/agent-session.js:1985-2023；steer / followUp，不用 nextTurn）。
  pi.registerCommand(CROSS_SESSION_SEND_COMMAND, {
    description:
      "Internal: deliver a cross-session agent text as a labeled custom_message (host-triggered by send_to_session)",
    handler: async (args: string) => {
      const payload = parseCrossSessionSendArgs(args);
      let details: CrossSessionSendProducer;
      try {
        details = assertCrossSessionSendDetails(payload.details);
      } catch (error) {
        throw new Error(
          `${CROSS_SESSION_SEND_COMMAND} rejected details: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      pi.sendMessage(
        {
          customType: SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
          content: payload.content,
          display: true,
          details,
        },
        { triggerTurn: true, deliverAs: payload.deliverAs },
      );
    },
  });

  // [card-09-2 §3.3 / U2] TUI 可见性增强：来源标注只进 details，不进 content/LLM。
  // 能力守卫：pi 1.8.0 必有 registerMessageRenderer；缺该方法的旧版/测试替身直接跳过，
  // 原文仍按 display:true 走默认渲染（不崩扩展装配）。
  if (typeof pi.registerMessageRenderer === "function") {
    pi.registerMessageRenderer(SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE, renderCrossSessionSendMessage);
  }
}
