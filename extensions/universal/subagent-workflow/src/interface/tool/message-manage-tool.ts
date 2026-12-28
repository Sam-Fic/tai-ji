// src/interface/tool/message-manage-tool.ts
//
// message_manage —— 撤回/编辑统一能力（unified-delivery-semantics v13.1 E 档）的
// agent 工具面（design §6「唯一对外入口（agent 工具面）」）。
//
// 落点依据（d5-tools-protocol-tests §2.1「波 6 终裁」）：session-manager 扩展被孙进程
// 剔除（pi-host GRANDCHILD_EXCLUDED_PKG_SEGMENTS），message_manage「任意目标」要求
// 子代理进程可达 → 注册落点 = subagent-workflow。执行链 = 工具 → 传输选路（仅调用前，
// MF-8 收口：session-manager executeTool 同款）——Host Bridge READY 且声明
// session-manager 特性直发 message.manage bridge 方法（幂等键 UUID）；否则 SESSION_MANAGER_MARKER
// select 通道 {action:'manage', params}（嵌套载荷契约 SSOT =
// @zhushanwen/extension-protocol session-manager 模块，watch action 先例）→ runtime
// SessionManagerHandler manage 路由 → MessageManageService（pending/landed 两层语义 +
// 六码回执闭集，api §2）。已发帧后失败不回退（禁止双发）。
//
// 失败纪律与 session-manager 工具族同款（execute throw → pi agent-loop catch 置
// isError:true；通道异常 / error envelope 均 throw，不伪装成功——extension-conventions
// 「禁止错误成功模式」）。不传 timeout（ADR-0122：无包内挂死兜底；handler 不回包时
// 长挂，任意晚的 respond 按 id 精确 resolve——session-manager callMarkerRpc 同款）。
//
// 目标域边界（runtime MessageManageService 既有语义，registered）：managed session
// 目标全语义可达；子代理目标 = 判层收窄（无进程目标返回 no-target，波 6 报告 §3.5
// 「由短命进程导航的形态显式不做」），子代理 pending 承诺集接线（R10 登记）后经本
// 工具面自动生效，schema 零改动。

import { StringEnum } from "@earendil-works/pi-ai";
import type { AgentToolResult, ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
	ChannelRpcError,
	callHostBridgeOrFallback,
} from "@zhushanwen/extension-protocol/host-bridge";
import {
	callMarkerRpc,
	formatChannelErrorText,
	isChannelErrorResult,
	SESSION_MANAGER_MARKER,
	type MarkerRpcResult,
} from "@zhushanwen/extension-protocol";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { Type, type Static } from "typebox";

// 模块级 logger（通道异常留痕；default export 首行 setPiHandle 注入后自动走
// appendEntry 持久化——extension-logger 三层通道设计，session-manager 同款）
const logger = getLogger("subagents");

// ── 参数 schema（协议 SessionManagerManageParams 的工具面镜像：字段一一对应，
// 语义门在 runtime MessageManageService；协议层只做类型范围检查） ──

export const MessageManageParams = Type.Object({
	target: Type.String({
		description:
			"Managed session to operate on (from list_sessions output). Unknown ids error — re-list instead of retrying.",
	}),
	action: StringEnum(["revoke", "edit"], {
		description:
			"revoke = recall the message (rewind if it already landed); edit = replace its text (rewrite + resend if landed).",
	}),
	entryId: Type.Optional(
		Type.String({
			description:
				"Locate by conversation-entry id (direct hit; works after the message landed). Optional — deliveryId or content may locate instead.",
		}),
	),
	deliveryId: Type.Optional(
		Type.String({
			description:
				"Locate by delivery-promise id (from a send receipt / delivery records). Optional — entryId or content may locate instead.",
		}),
	),
	content: Type.Optional(
		Type.String({
			description:
				"For revoke: fuzzy locate key matched against still-pending message text of THAT session; multiple matches fail with error 'ambiguous' (narrow the key and retry; the receipt echoes only your key, never the matched full text). For edit: REQUIRED — the full replacement text (edit locates by entryId or deliveryId, never by content).",
		}),
	),
});

type MessageManageInput = Static<typeof MessageManageParams>;

/** execute 回执形状（details.summary 一行摘要 + content raw JSON——session-manager 族同款）。 */
type MessageManageToolResult = { summary: string };

/** execute 回调别名（registerTool(unknown) 桩的 TS2307 规避形态，subagent-tool 同款）。 */
type MessageManageExecuteCb = (
	toolCallId: string,
	params: MessageManageInput,
	signal: AbortSignal | undefined,
	onUpdate: unknown,
	ctx: ExtensionToolContext,
) => Promise<AgentToolResult<MessageManageToolResult>>;

// ── select 通道（session-manager callSessionManager 同构：嵌套 {action, params} 载荷，
// runtime event-adapter 的 marker 分支按 data.params 提取——扁平化展开会丢 params） ──

function callMessageManage(
	ctx: ExtensionContext,
	params: MessageManageInput,
): Promise<MarkerRpcResult> {
	const payload = JSON.stringify({
		action: "manage",
		params: {
			target: params.target,
			action: params.action,
			...(params.entryId !== undefined ? { entryId: params.entryId } : {}),
			...(params.deliveryId !== undefined ? { deliveryId: params.deliveryId } : {}),
			...(params.content !== undefined ? { content: params.content } : {}),
		},
	});
	// 从 ExtensionContext 构造 GuiContext 最小子集（session-manager callSessionManager
	// 同款：ExtensionContext.ui.custom 泛型签名与协议 GuiContext 静态不兼容，直接传过不了 tsc）
	const guiCtx = {
		mode: ctx.mode,
		hasUI: ctx.hasUI,
		ui: { select: ctx.ui.select.bind(ctx.ui) },
	};
	return callMarkerRpc(guiCtx, SESSION_MANAGER_MARKER, payload, {
		log: (msg, detail) => logger.error(`[message-manage] ${msg}`, detail),
	});
}

/**
 * 传输选路（仅调用前，session-manager executeTool 同款）：Host Bridge READY 且声明
 * session-manager 特性 → 直发 message.manage bridge 方法（幂等键每次新 UUID，
 * MethodRouter required 门只校验键存在性）；否则旧 SESSION_MANAGER_MARKER select。
 * 已发帧后的失败不回退（禁止双发）。两链返回统一为字符串 JSON（marker value 恒 raw
 * 字符串；bridge value 为对象，序列化对齐，execute 消费端单形状）。
 */
async function callMessageManageOverTransport(
	ctx: ExtensionContext,
	params: MessageManageInput,
): Promise<string> {
	const bridgeParams = {
		target: params.target,
		action: params.action,
		...(params.entryId !== undefined ? { entryId: params.entryId } : {}),
		...(params.deliveryId !== undefined ? { deliveryId: params.deliveryId } : {}),
		...(params.content !== undefined ? { content: params.content } : {}),
	};
	let raw: unknown;
	try {
		raw = await callHostBridgeOrFallback(
			"session-manager",
			"message.manage",
			bridgeParams,
			async () => {
				const result = await callMessageManage(ctx, params);
				if (!result.ok) {
					// cancelled / channel-error / timeout / non-json 统一 throw（session-manager
					// executeTool 同款文案纪律；error envelope 走调用方 isChannelErrorResult 分支）
					throw new Error(
						result.reason === "non-json"
							? `message_manage: non-JSON response from runtime (protocol mismatch — redeploy same-version runtime + extension; see extension logs).`
							: `message_manage: cancelled or channel error — check the taiji runtime connection first; if it is up, retrying the call is safe.`,
					);
				}
				return result.value;
			},
			{ idempotencyKey: crypto.randomUUID() },
		);
	} catch (error) {
		// bridge 直发后的 ChannelRpcError 是明确失败（不回退旧通道），文案与 marker 通道
		// 异常同族（session-manager bridge 分支同款）：错误码 + 恢复动作可操作。
		if (error instanceof ChannelRpcError) {
			throw new Error(
				`message_manage: ${params.action} 被拒绝 [${error.code}] ${error.message}` +
					(error.hint !== undefined && error.hint !== "" ? ` 恢复动作：${error.hint}` : ""),
			);
		}
		throw error;
	}
	return typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
}

/** 运行时检查（读侧不信任外部格式）：回包是否 JSON object——摘要分流前的类型 guard。 */
function asResultRecord(v: unknown): Record<string, unknown> | undefined {
	return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/**
 * details.summary 一行摘要（工具收起态展示；session-manager toSummary 同职责）：
 * 输入 = 调用参数 + 成功回包；纯函数、缺数据省略对应段不抛错（摘要只是展示辅助，
 * 不得反过来影响工具成功路径）。
 */
function summarize(params: MessageManageInput, result: unknown): string {
	const rec = asResultRecord(result);
	if (rec === undefined) return `${params.action} on ${params.target}`;
	if (rec.unsupported === "tree-navigation") {
		return `${params.action} on ${params.target}: unsupported (target engine has no tree navigation)`;
	}
	if (rec.revoked === false && typeof rec.error === "string") {
		return `${params.action} on ${params.target}: failed (${rec.error})`;
	}
	const layer = typeof rec.layer === "string" ? rec.layer : undefined;
	const head = `${params.action} on ${params.target}${layer !== undefined ? ` [${layer}]` : ""}: ok`;
	// edited(pending) 回执带 rev；revoke/landed 回执带 content——摘要截首行防长正文刷屏
	const rev = typeof rec.rev === "number" ? ` rev:${rec.rev}` : "";
	return `${head}${rev}`;
}

// ── 注册 ──

/** 注册 message_manage 工具（组合根 index.ts factory 期调用，subagent 工具族旁）。 */
export function registerMessageManageTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "message_manage",
		label: "Message Manage",
		// deferred（tool-declaration-slimming，ADR-0136 名单句——session-manager 工具族
		// 同款）：不常驻声明，tool_search 命中即激活；promptSnippet 保留——激活后进系统
		// 提示词工具文字清单（pi@1.0.0 实装锚见 subagent-tool.ts 同段注释）。
		exposure: "deferred",
		promptSnippet: "Revoke (recall) or edit (rewrite + resend) a message sent to a managed session",
		description: `Revoke or rewrite a message you sent to a managed session (unified recall/edit entry point; operates on the delivery promise while pending, or rewinds the session tree once the message landed).

- {"target":"<sessionId>","action":"revoke","entryId":"<entryId>"}
- {"target":"<sessionId>","action":"edit","deliveryId":"<deliveryId>","content":"replacement text"}

Locate the message by ONE key: entryId (conversation entry, works after landing) → deliveryId (promise id from the send path) → content (pending-layer fuzzy match, revoke only). "edit" requires "content" (the replacement text).`,
		promptGuidelines: [
			// 使用纪律单点（D1 拆分：字段语义在 schema 字段说明，这里只留调用纪律）
			'Only "edit" needs "content" (the replacement text); "revoke" needs a locate key or content to match. On busy/no-target errors fix the locate key or retry after the target settles — do not spam retries.',
		],
		executionMode: "sequential",
		parameters: MessageManageParams,
		execute: (async (
			_toolCallId: string,
			params: MessageManageInput,
			_signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: ExtensionToolContext,
		): Promise<AgentToolResult<MessageManageToolResult>> => {
			// [F2/E1] edit 空正文前置校验（先于通道往返，唯一对外入口最省一层）：schema 上
			// content 可选合法（Type.Optional），edit 缺省/空串若照传，runtime 只能回结构化
			// content-blocked——直接 throw（pi agent-loop catch 置 isError，错误纪律与通道
			// 异常同族），模型立即补参重试。
			if (params.action === "edit" && (params.content === undefined || params.content === "")) {
				throw new Error(
					`message_manage: edit requires non-empty "content" (the replacement text). Provide the full replacement text and retry with the same locate key.`,
				);
			}
			const valueText = await callMessageManageOverTransport(ctx, params);
			const parsed: unknown = JSON.parse(valueText);
			// error envelope（runtime 异常闭环 {error,hint?,code?}）→ throw（session-manager
			// 同款「禁止错误成功模式」）；manage 服务回执内嵌失败闭集（{revoked:false,
			// error:<六码>}，api §2 回执表）→ 结构化透传——两类形状都含 error 键，以
			// revoked:false 判别（MessageManageReply 失败臂恒带该标记；envelope 无字段）。
			// 模型需区分 busy/no-target/unsupported 决定重试策略，吞成 throw 会丢结构。
			const parsedRec = asResultRecord(parsed);
			const isManageFailureReceipt = parsedRec !== undefined && parsedRec.revoked === false;
			if (isChannelErrorResult(parsed) && !isManageFailureReceipt) {
				throw new Error(formatChannelErrorText(parsed));
			}
			return {
				content: [{ type: "text" as const, text: valueText }],
				details: { summary: summarize(params, parsed) },
			};
		}) as MessageManageExecuteCb,
	});
}
