/**
 * /no-ask 命令适配器 — 全托管模式入口（adapters 层）
 *
 * on 三分支（G3/C2）：
 * 1. goal active → 托管现有（置 noAsk = true）；
 * 2. goal paused/blocked → 先 resume（复用 command-adapter 的 resumeToActiveState
 *    核心序列；resume 撞预算终态则落入分支 3——终态语义）再托管；
 * 3. 无 goal 或终态 → 新建 goal（objective = 最近一条 user 消息，不经模型直调
 *    service.createGoal；新建继承既有 goal 的预算字段（C5——回落新建 / 终态后新建
 *    不丢用户设定的 tokenBudget，与 /goal resume 保预算语义对齐；无 goal 时缺省
 *    不设预算，见 design 显式不做）。
 * 三分支同收一个收尾动作：发一轮 continuation（F31——idle 立即开跑、streaming 排队，
 * 既有 sendContextMessage followUp 通道；continuationPrompt 已含 no-ask 提醒段）。
 *
 * off 只清 noAsk，goal 本体不动（F32；goal 处置走 /goal pause | /goal clear）。
 * bare / 未知参数 → notify 用法提示，零状态变更（宿主裁决补充）。
 *
 * slot 同步说明：noAsk 谓词 slot 闭包读 session 内存态（index.ts 装配单点），
 * 本命令的任何状态变更（置位 / 清位 / resume / 新建）无需显式同步 slot。
 * 回执统一 ctx.ui.notify（info；失败 warning）——命令回显唯一前台反馈通道。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { OBJECTIVE_DISPLAY_LIMIT, OBJECTIVE_TRUNCATE_KEEP } from "../constants";
import { isActiveStatus, isTerminalStatus } from "../engine/goal";
import type { BudgetConfig, GoalRuntimeState } from "../engine/types";
import type { SessionEntryLike } from "../ports";
import { continuationPrompt } from "../projection/prompts";
import { toSingleLine, updateWidget } from "../projection/widget";
import { resumeToActiveState } from "./command-adapter";
import { buildPorts } from "./ports";
import { maskSecrets } from "../secret-mask";
import { createGoal, persistState, type ServicePorts } from "../service";
import type { GoalSession } from "../session";

export async function handleNoAskCommand(
	pi: ExtensionAPI,
	session: GoalSession,
	args: string | undefined,
	ctx: ExtensionContext,
): Promise<void> {
	const arg = (args ?? "").trim().toLowerCase();
	if (arg === "on") {
		handleNoAskOn(pi, session, ctx);
		return;
	}
	if (arg === "off") {
		handleNoAskOff(pi, session, ctx);
		return;
	}
	// bare（pi 对无参命令传空串）与未知参数同走用法提示，零状态变更
	ctx.ui.notify("Usage: /no-ask on | /no-ask off", "warning");
}

// ── on（三分支）──────────────────────────────────────

function handleNoAskOn(pi: ExtensionAPI, session: GoalSession, ctx: ExtensionContext): void {
	const ports = buildPorts(pi, ctx);
	const state = session.state;

	// 分支 1：active → 托管现有
	if (state && isActiveStatus(state.status)) {
		enterManaged(session, ports);
		ctx.ui.notify(`No-ask ON — managing existing goal: ${objectiveTitle(state)}`, "info");
		triggerRound(ports, state);
		return;
	}

	// 分支 2：paused/blocked → resume + 托管（复用 /goal resume 核心序列）
	if (state && !isTerminalStatus(state.status)) {
		if (!resumeToActiveState(session, ports)) {
			// resume 撞预算终态：goal 已转 budget_limited（终态），落入新建分支（终态语义）；
			// 预算字段由新建分支继承（C5，与 /goal resume 的保预算语义对齐）
			handleNoAskCreate(pi, session, ctx, ports);
			return;
		}
		enterManaged(session, ports);
		ctx.ui.notify(`No-ask ON — resumed goal: ${objectiveTitle(session.state!)}`, "info");
		triggerRound(ports, session.state!);
		return;
	}

	// 分支 3：无 goal 或终态 → 新建（objective = 最近一条 user 消息）
	// objective 是派生副本且每轮回灌——密钥遮蔽只在派生点生效，原 user 消息 entry 不动（ADR-0141 事实源）。
	handleNoAskCreate(pi, session, ctx, ports);
}

/** 分支 3 主体：新建 goal（objective = 最近一条 user 消息）+ 托管 + 触发一轮。 */
function handleNoAskCreate(
	pi: ExtensionAPI,
	session: GoalSession,
	ctx: ExtensionContext,
	ports: ServicePorts,
): void {
	// entries 读取经 SessionPort 单通道（ports.session.getEntries —— adapters/ports.ts 一行委托）：
	// 包内 entries 读取语义归集单点，不再第二条直调 ctx.sessionManager 通道。
	const objective = lastUserMessageText(ports.session.getEntries());
	if (!objective) {
		ctx.ui.notify(
			"No-ask ON failed — no goal and no user message to derive an objective from.",
			"warning",
		);
		return;
	}
	// 继承既有 goal 的预算字段（C5）：resume 撞预算回落新建 / 终态后新建时，用户设定
	// 的 tokenBudget 不在入口命令处被静默丢弃——与 /goal resume 的保预算语义对齐
	// （resume 撞预算是显式拒绝且预算保留；新建回落同样保留预算字段，tokensUsed 从零重计）。
	// 无 goal（session.state 缺席）→ 空覆盖，缺省不设预算（design 显式不做）。
	const inheritedBudget: Partial<BudgetConfig> = session.state?.budget ?? {};
	// P5 单写：createGoal 以含 noAsk 的首条快照落盘（旧双写 = createGoal 无 noAsk 快照
	// + enterManaged 置位快照，半写回退落回无 noAsk 中间快照 → goal 存活、托管静默丢失）
	if (!createGoal(session, maskSecrets(objective), inheritedBudget, ports, undefined, undefined, true)) {
		ctx.ui.notify("No-ask ON failed — could not create goal.", "warning");
		return;
	}
	updateWidget(session, ports.ui);
	ctx.ui.notify(`No-ask ON — new goal created: ${objectiveTitle(session.state!)}`, "info");
	triggerRound(ports, session.state!);
}

/** 置托管位 + persist + widget 刷新（分支 1 / 2 共用收尾前置；分支 3 由 createGoal 单写承载）。 */
function enterManaged(session: GoalSession, ports: ServicePorts): void {
	session.state!.noAsk = true;
	// 计数归零：进入托管开启新一轮计数 episode——存量计数（非托管期残留或上次托管
	// episode 遗留）不得让本轮无进展直接达硬阈值跳过升级文案。
	session.state!.noProgressTurns = 0;
	persistState(session, ports);
	updateWidget(session, ports.ui);
}

/** on 收尾动作：发一轮 continuation（followUp——idle 立即开跑、streaming 排队）。 */
function triggerRound(ports: ServicePorts, state: GoalRuntimeState): void {
	ports.messaging.sendContextMessage(continuationPrompt(state), "followUp");
}

// ── off（只清 noAsk，goal 不动）──────────────────────

function handleNoAskOff(pi: ExtensionAPI, session: GoalSession, ctx: ExtensionContext): void {
	if (!session.state) {
		ctx.ui.notify("No-ask OFF — no goal in this session.", "info");
		return;
	}
	session.state.noAsk = false;
	const ports = buildPorts(pi, ctx);
	persistState(session, ports);
	updateWidget(session, ports.ui);
	ctx.ui.notify(
		"No-ask OFF — goal unchanged (use /goal pause | /goal clear to manage the goal).",
		"info",
	);
}

// ── 辅助 ─────────────────────────────────────────────

/** 回执目标摘要：slug 优先，fallback objective 单行截断（widget 标题同款规则）。 */
function objectiveTitle(state: GoalRuntimeState): string {
	if (state.slug) return state.slug;
	const text = toSingleLine(state.objective);
	return text.length > OBJECTIVE_DISPLAY_LIMIT
		? `${text.slice(0, OBJECTIVE_TRUNCATE_KEEP)}...`
		: text;
}

/**
 * 最近一条 user 消息的文本（分支 3 新建 goal 的 objective 来源）。
 *
 * 畸形防御读取（D13① 同款，typeof + in 收窄替代结构断言）：message 缺失 /
 * role 非 user / content 非文本形态一律跳过；content 数组取首个非空 text 块；
 * 全部不可得返回 undefined（调用方 notify 失败并中止，零状态变更）。
 */
function lastUserMessageText(entries: SessionEntryLike[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry: unknown = entries[i];
		if (typeof entry !== "object" || entry === null) continue;
		if (!("type" in entry) || entry.type !== "message") continue;
		if (!("message" in entry)) continue;
		const message: unknown = entry.message;
		if (typeof message !== "object" || message === null) continue;
		if (!("role" in message) || message.role !== "user") continue;
		if (!("content" in message)) continue;
		const text = readUserMessageContent(message.content);
		if (text) return text;
	}
	return undefined;
}

/** user message content → 单行文本（string 直取；数组取首个非空 text 块）。 */
function readUserMessageContent(content: unknown): string | undefined {
	if (typeof content === "string") {
		const text = toSingleLine(content);
		return text.length > 0 ? text : undefined;
	}
	if (!Array.isArray(content)) return undefined;
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		if (!("type" in block) || block.type !== "text") continue;
		if (!("text" in block) || typeof block.text !== "string") continue;
		const text = toSingleLine(block.text);
		if (text.length > 0) return text;
	}
	return undefined;
}
