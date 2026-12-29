/**
 * @zhushanwen/pi-smart-context 入口：事件接线 + 门控。
 *
 * - session_start：session 级闭包状态重建（规范 Session 隔离：熔断计数不跨 session）
 *   + fired 档位从 session entries 重建（D15：reload/进程重启同 session 不重复提醒）
 *   + 会话替换类启动取消进行中后台压缩任务（D3 第一层，new/resume/fork）
 * - subagent 进程（R6）：不注册工具、不提醒（宁缺勿污）
 * - session_before_compact：双模式接管（compact-handler）
 * - session_compact：重置提醒 fired（D3，与后台落盘成功回调共用 resetFiredThresholds）
 *   + 后台任务被抢先取消（D3 第一层——后台路径自身落盘不发该事件，收到即代表其他压缩
 *   抢先落盘）
 * - session_shutdown：后台任务取消（D3 第一层）
 * - session_tree：仅观测告警（不取消在途任务；回退分叉切走快照末端时由落盘前 branch-diverged 校验拒绝）
 * - turn_end：后台压缩自动触发（D4：触发线/互斥/门控/独立熔断判定内聚 manager）——
 *   挂在每个模型回合边界而非 agent_settled：pi 1.8 主循环先排空 followUp 队列再
 *   `_emitAgentSettled()`（agent-session.js `_handlePostAgentRun` → `agent.continue()`），
 *   goal 连续 followUp 自跑期间 agent_settled 不发生，挂那里会被饿死；turn_end 每个
 *   模型回合都触发（含连续自跑）
 * - turn_end（同一边界）：越档检查 + marker 持久化（D15）+ 双通道一次性投放（user 即时行 /
 *   agent 记 pending）
 * - before_agent_start：agent 通道投递点（checklist / 模型切换 / downshift 三类都在投递
 *   那一刻用实时事实复核，不成立即丢弃——见该 handler 注释）
 * - registerCompactContextTool：注入 background 契约（U5——工具路径与自动触发共享
 *   互斥容器；工具纯触发化后无异步回调，isCtxStale 过渡字段退役）
 * - 后台压缩落盘段 stale ctx 防线（C-pi-17）：manager 的 isCtxStale 注入位由本文件的
 *   稳定间接层供给，经续段钩子转交 persistBackgroundCompaction——落盘段跨 await 持有
 *   ctx，session 替换窗口内放弃落盘回报 dropped（会话态失效类放弃，不递增熔断计数）
 * - 后台任务终局：分通道投递（U5/D6——validated 完成走 nextTurn 的模型侧回执（用户侧由
 *   分界行承担）、失败走 user 通道即时行不静默，熔断达到阈值并入该条通知；cancelled 事件
 *   取消不发）；通知投递失败由 compact-handler 的 settle 内吞留痕，不改写压缩成败事实
 * - 后台压缩落盘信号（C1 分界行实时化）：persistBackgroundCompaction 成功的事实点
 *   （onPersisted 回调）经 sendCompactionPersistSignal 发 custom message（display:false、
 *   {triggerTurn:false} 无 deliverAs，空闲时立即 append）——taiji runtime 分诊命中后取
 *   compaction entry 合成对话流分界行帧，分界行不再只能重开可见
 * - model_select：跨界通知 + downshift 提醒（D5/D4①）
 *
 * 通知投递路径（D4①，delivery-ownership-kernel，2026-11-29 通道三分重构）：
 *   - **user 通道**（sendSmartContextUserNotice / …UserText）：触发即达（无 deliverAs 的
 *     即时形态），对话流立刻出现；只交结构化事实或短语，细则由 ui 组装进悬停详情
 *     （另有一句独立 pi TUI 兜底正文，见 notices.ts 的 STANDALONE_FALLBACK_TEXT）。
 *     覆盖：阈值提醒、压缩失败、/compact 回执（busy / start-failed）。
 *   - **agent 通道**：display:false，不进对话流。两条投递路径按内容性质分：
 *     ① 常驻上下文注入（三条件自查 / 模型跨界 / downshift）→ **投递点 = before_agent_start**
 *        （记 pending + 投递那一刻用实时事实复核，不成立即丢弃：这是 2026-11-29 二次收紧，
 *        原 nextTurn 队列会把压缩前的「已越阈值」原样投出去）；
 *     ② 一次性事实回执（压缩完成）→ sendSmartContextAgentNotice（nextTurn，内容为终局事实，
 *        不随后续状态变化而失真；用户侧由分界行承担，见 notices.ts 头注 C 条）。
 * 历史形态是「四类全走 nextTurn + display:true」，导致用户在压缩完成后才收到「到阈值了」
 * 的过期判断并与分界行重复——通道按受众拆开即结构性消除。后台压缩全程不掐 turn
 * （C2 后手动压缩不经 pi 同步 compact 链，进行中回合不受影响），无「被压缩掐断的 turn」
 * 需续跑兜底。
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerDeferredMethod } from "@zhushanwen/extension-protocol/host-bridge";
import { filterActivePath } from "@zhushanwen/extension-protocol/session-path";
import { guardStaleCtx, isSubagentProcess, toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";
import { setPiHandle } from "@zhushanwen/pi-ext-kit/logger";

import {
	createBackgroundCompactionManager,
	createBackgroundCompactionState,
	createBeforeCompactHandler,
	createTakeoverState,
	debugLog,
	persistBackgroundCompaction,
	type AfterGenerationHook,
	type BackgroundCompactionState,
	type TakeoverState,
} from "./compact-handler.js";
import {
	sendSmartContextAgentNotice,
	sendSmartContextUserNotice,
	sendSmartContextUserText,
	buildCompactBusyNotice,
	buildCompactBusyDetails,
	buildCompactCompleteNotice,
	buildCompactFailureDetails,
	buildCompactFailureNotice,
	buildCompactStartFailureNotice,
	buildUserThresholdNotice,
	sendCompactionPersistSignal,
	SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
} from "./notices.js";
import { buildDownshiftNotice, buildSwitchNotice, buildThresholdReminder, compactionTriggerLine } from "./reminder.js";
import { registerCompactContextTool } from "./tool.js";
import {
	countCompactions,
	deriveFiredThresholds,
	estimateTextTokens,
	findCrossedThresholds,
	FIRED_ENTRY_CUSTOM_TYPE,
	getCurrentModelId,
	isGatingActive,
	loadSmartContextConfig,
	type EntryLike,
	type SmartContextConfig,
} from "./pure.js";
import type { BackgroundTaskSettlement } from "./compact-handler.js";

/** session 级闭包状态（规范：模块级仅工厂函数，状态在 session_start 重建）。 */
interface SessionState {
	takeover: TakeoverState;
	/** 后台压缩任务状态（U2：进行中互斥 + 独立熔断计数）。 */
	background: BackgroundCompactionState;
	/** 已提醒档位（token 值为键；session_compact 清空，D3）。 */
	firedThresholds: Set<number>;
	/** fired 是否已从 session entries seed 过（D15：每次状态重建恰好 seed 一次）。 */
	firedSeeded: boolean;
	/**
	 * 待投给 **agent 通道** 的档位（越档检查时记下，下一次 prompt 开头复核后注入）。
	 *
	 * 为什么不在 settle 当场投：agent 通道的内容只有在下一次 prompt 才被模型读到，
	 * 中间可能隔着一次压缩——那时「已越阈值」可能已经不成立。记下意图、在投递那一刻
	 * 用实时用量复核，投出去的每一句都成立（判据见 before_agent_start handler）。
	 */
	agentPendingTiers: Set<number>;
	/**
	 * 待投给 agent 通道的**离散事件**通知（模型切换 / downshift），投递时逐条复核。
	 *
	 * 与 pendingTiers 分开存的原因与条目契约见 AgentPendingNotice。
	 */
	agentPendingNotices: Array<AgentPendingNotice>;
}

/**
 * 待投 agent 通道的离散事件通知（模型切换 / downshift）。
 *
 * 与 agentPendingTiers 分开存的原因：两者的复核谓词不同（档位看「tokens ≥ 档位」，切换看
 * 「当前模型仍是触发时的那个」、downshift 看「仍越触线」），混在一起会逼复核逻辑按类型
 * 分支。每条自带 stillTrue(usage, modelId)，投递点只负责执行谓词并丢弃不再成立的项。
 */
interface AgentPendingNotice {
	kinds: readonly string[];
	content: string;
	/** 投递时刻的复核谓词（返回 false = 这条此刻不成立，丢弃）。 */
	stillTrue: (usage: { tokens: number | null; contextWindow: number }, modelId: string) => boolean;
}

/** session 级状态唯一构造点（初始态与 session_start 重建同源，新增字段不落两处）。 */
function createSessionState(): SessionState {
	return {
		takeover: createTakeoverState(),
		background: createBackgroundCompactionState(),
		firedThresholds: new Set(),
		firedSeeded: false,
		agentPendingTiers: new Set(),
		agentPendingNotices: [],
	};
}

/**
 * 阈值档位复核（agent 通道）：只保留投递时刻仍成立的档位，产出提醒行；
 * 返回 undefined = 本轮不投（门控未开 / 用量未知 / 全部回落），调用方不带该行。
 *
 * 门控只约束「阈值提醒」（它劝人调 compact_context，工具不可用时这句是误导）。
 * 模型切换 / downshift 通知不走这里——它们描述的正是门控状态与窗口大小：当前模型被
 * 排除、正因为被排除才要告诉模型；用门控拦它们会把这两条永远卡死（被排除的模型永远
 * gating-inactive ⇒ 永远投不出「当前不可用」）。
 */
function buildTierReminderLine(params: {
	pendingTiers: readonly number[];
	gatingActive: boolean;
	usageView: { tokens: number | null; contextWindow: number };
	ctx: ExtensionContext;
	config: SmartContextConfig;
	readCompactionCount: (ctx: ExtensionContext) => number;
}): string | undefined {
	const { pendingTiers, gatingActive, usageView, ctx, config, readCompactionCount } = params;
	if (pendingTiers.length === 0) return undefined;
	if (!gatingActive) {
		debugLog("agent threshold reminder dropped at delivery: gating inactive");
		return undefined;
	}
	if (typeof usageView.tokens !== "number") {
		debugLog("agent reminder dropped at delivery: usage unknown");
		return undefined;
	}
	const stillTrue = pendingTiers.filter((tier) => usageView.tokens! >= tier).sort((a, b) => a - b);
	if (stillTrue.length === 0) {
		debugLog(`agent reminder dropped at delivery: tokens=${usageView.tokens} below pending tiers=${pendingTiers.join(",")}`);
		return undefined;
	}
	const line = buildThresholdReminder(
		stillTrue,
		readCompactionCount(ctx),
		config.reminderThresholds,
	);
	debugLog(`agent reminder delivered at turn start: tiers=${stillTrue.join(",")} tokens=${usageView.tokens}`);
	return line;
}

/**
 * 离散事件通知复核（模型切换 / downshift）：逐条执行投递时刻谓词，
 * 返回仍成立的条目（丢弃项只留日志，不上行）。
 */
function collectDeliveredNotices(
	pendingNotices: readonly AgentPendingNotice[],
	usageView: { tokens: number | null; contextWindow: number },
	modelId: string,
): AgentPendingNotice[] {
	const delivered: AgentPendingNotice[] = [];
	for (const notice of pendingNotices) {
		if (!notice.stillTrue(usageView, modelId)) {
			debugLog(`agent notice dropped at delivery: ${notice.kinds.join("/")}`);
			continue;
		}
		delivered.push(notice);
		debugLog(`agent notice delivered at turn start: ${notice.kinds.join("/")}`);
	}
	return delivered;
}

/**
 * agent 通道投递点的装配逻辑（before_agent_start 用，见调用处注释里的复核三规则）。
 *
 * 为什么抽到工厂外：它是「读待投集合 → 复核 → 拼文案」的纯装配，不含 session 状态所有权
 * （state 由调用方传入并被本函数就地消费）；留一行 `pi.on(...)` 反应在工厂里，工厂主体
 * 也就守住了行数上限。
 */
function collectAgentNotices(
	state: SessionState,
	ctx: ExtensionContext,
	readCompactionCount: (ctx: ExtensionContext) => number,
): { message: { customType: string; content: string; display: boolean; details: unknown } } | undefined {
	const hasTiers = state.agentPendingTiers.size > 0;
	if (!hasTiers && state.agentPendingNotices.length === 0) return undefined;
	const config = loadSmartContextConfig();
	const modelId = getCurrentModelId(ctx.model);
	const usage = ctx.getContextUsage();
	const usageView = { tokens: usage?.tokens ?? null, contextWindow: usage?.contextWindow ?? 0 };
	const pendingTiers = hasTiers ? [...state.agentPendingTiers] : [];
	const pendingNotices = state.agentPendingNotices;
	// 先清两组待投（本次处理即消费；复核不通过的项也一起丢，避免无限累积）
	state.agentPendingTiers.clear();
	state.agentPendingNotices = [];

	const lines: string[] = [];
	let detailSource: "agent-threshold-reminder" | "model-switch" | "model-downshift" | undefined;
	// 多行合并时 details.source 只记首条（排障定位取舍，S-5）：本条是 display:false 的
	// agent 上下文注入，details.source 不进用户视野、也不参与任何分诊判定（runtime 分诊
	// 只认落盘信号词 compaction-entry-appended），它唯一的用途是排障时定位「这行长自哪类
	// 触发」。合并行本身已在 content 里逐行可读，source 记首条即可定位主因；为每行各记一个
	// source 要么把字段改成数组（读侧全部要跟着改），要么丢信息——两者都不值。
	const tierLine = buildTierReminderLine({
		pendingTiers,
		gatingActive: isGatingActive(config, modelId),
		usageView,
		ctx,
		config,
		readCompactionCount,
	});
	if (tierLine) {
		lines.push(tierLine);
		detailSource = "agent-threshold-reminder";
	}
	for (const notice of collectDeliveredNotices(pendingNotices, usageView, modelId)) {
		lines.push(notice.content);
		detailSource = detailSource ?? (notice.kinds[0] === "model-switch" ? "model-switch" : "model-downshift");
	}
	if (lines.length === 0) return undefined;
	return {
		message: {
			customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
			content: lines.join("\n"),
			display: false,
			details: { source: detailSource },
		},
	};
}

/**
 * 记一条 model-switch pending（跨越排除边界的可用性变化）。
 *
 * 不在此刻投递：这条内容断言的是「当前模型与配置的关系」，只有在下一次 prompt 才
 * 被模型读到——中间若再切一次模型，那句话就反了。记 pending + 投递时复核
 * （谓词 = 投递时刻的模型仍是触发时的那个），见 before_agent_start handler。
 */
function queueSwitchNotice(state: SessionState, unavailable: boolean, modelId: string): void {
	const notice = buildSwitchNotice(unavailable ? "unavailable" : "available", modelId);
	state.agentPendingNotices.push({
		kinds: ["model-switch"],
		content: notice,
		stillTrue: (_usage, currentModelId) => currentModelId === modelId,
	});
	// 入队后只留一条日志：记「已入队」这一事实（上面那条同语义的先行日志是重复的，S-12）
	debugLog(`switch notice pending: ${unavailable ? "unavailable" : "available"} (${modelId})`);
}

/**
 * 记一条 model-downshift pending（切到更小窗口模型且将触线）。
 *
 * 同款复核：断言的是「已越过当前模型窗口的触线」，投递时按实时用量重算触线。
 */
function queueDownshiftNotice(state: SessionState, modelId: string, downshift: string, triggerLine: number): void {
	state.agentPendingNotices.push({
		kinds: ["model-downshift"],
		content: downshift,
		stillTrue: (currentUsage, currentModelId) =>
			currentModelId === modelId &&
			typeof currentUsage.tokens === "number" &&
			currentUsage.tokens >= triggerLine,
	});
	debugLog("downshift notice pending");
}

// G1 代际检测（crash-resilience D1，同 scheduler/src/index.ts 的模块级代数计数器范式）：
// 必须声明在模块级而非 factory 体内——pi 每次 session 替换（newSession/fork/switchSession）
// 都重跑 extension factory 函数体（extensionCache 只缓存 factory 函数对象），闭包级声明
// 每次重跑即重置，各代的 isCtxStale 恒 false。模块级声明下 extensionCache 命中期间共享
// 同一模块绑定，计数器跨 factory 重跑保留递增：新代 session_start 递增后，旧代闭包捕获
// 的代数从此小于模块值 → isCtxStale 生效。残余盲区（显式 reload 触发 jiti 重新 import
// 产生全新模块环境）由 guardStaleCtx 的 STALE_CTX_MARKER 文案兜底分诊覆盖（PS-30 门禁）。
let sessionGeneration = 0;

/**
 * pi-smart-context extension 工厂函数。
 *
 * agent 自决上下文压缩：compact_context 工具 + 双模式接管生成（same-model kv-cache /
 * cross-model 廉价模型）+ 3 档阈值提醒 + 排除模型门控与切换通知。
 */
export default function smartContextExtension(pi: ExtensionAPI): void {
	// 日志通道注入（extension-logger 两阶段初始化：工厂拿 pi → setPiHandle）
	setPiHandle(pi);

	// R6：subagent 子进程不注册工具、不提醒（宁缺勿污；TAIJI_AGENT_SUBAGENT 标记——
	// ext-guards isSubagentProcess，ext-simplify-17 D4 重锚）
	if (isSubagentProcess()) {
		debugLog("subagent process detected, staying inert");
		return;
	}

	// session 级状态（session_start 重建闭包；模块级引用仅指向当前 session 的容器）
	let state: SessionState = createSessionState();

	// G1 代际比对闭包（isCtxStale）：session_start 装配本代比对（读实时模块级代数），
	// 供下方事件回调的 guardStaleCtx 前置检查使用（工具侧消费已随 U4 纯触发化退役——
	// 见工具注册点注释）——stale 分诊不依赖 pi 错误文案。首个 session_start 前无
	// session，恒 false 为安全默认。
	let isCtxStale: () => boolean = () => false;

	// Host Bridge context.compact 延迟方法的 ctx 源：延迟 handler 无 ctx 入参，读最近一次
	// session_start 的 ctx（同 host-bridge currentSession 范式，session 替换即覆盖）；首个
	// session_start 前为 undefined，handler 以 method_unavailable 明确失败（不静默吞）。
	let latestCompactCtx: ExtensionContext | undefined;

	/**
	 * fired 档位 seed（D15）：从 session entries 重建已提醒档位。
	 *
	 * reload 会重跑 factory（+ jiti 重新 import）清零闭包/模块态，且 pi 发的 session_start
	 * reason 是 `startup`（见 pure.ts FIRED_ENTRY_CUSTOM_TYPE 注释）——只能从 session 自身
	 * 的 marker entry 恢复。`firedSeeded` 保证每次状态重建只 seed 一次（settle 热路径不重复扫 entries）。
	 *
	 * ctx 可能缺 sessionManager（测试 / 极早期窗口）→ 逐层降级为空集，不阻断提醒链路。
	 */
	const seedFiredThresholds = (ctx: ExtensionContext): void => {
		if (state.firedSeeded) return;
		state.firedSeeded = true;
		try {
			// 重建输入先经活跃路径过滤（被撤子树的提醒标记不参与重建——领域对齐 S8）
			const entries = filterActivePath(ctx.sessionManager) as ReadonlyArray<EntryLike>;
			state.firedThresholds = deriveFiredThresholds(entries);
			if (state.firedThresholds.size > 0) {
				debugLog(`fired thresholds restored from session entries: ${[...state.firedThresholds].join(",")}`);
			}
		} catch (error) {
			// 恢复失败降级为空集（最坏结果 = 同档多提醒一次，不阻断主流程）
			debugLog(`fired thresholds restore failed: ${toErrorMessage(error)}`);
		}
	};

	/**
	 * compaction 计数读取（D13-12 降智提示判据）：entries 读取异常 → 0。
	 * 拆函数是为了不走同一条 try：提醒投递本身不依赖 entries（marker 写入 / 静默注入都能成），
	 * 降智提示只是附加行——读失败不得把整条提醒一起拆掉。
	 */
	const readCompactionCount = (ctx: ExtensionContext): number => {
		try {
			return countCompactions(filterActivePath(ctx.sessionManager) as ReadonlyArray<EntryLike>);
		} catch (error) {
			debugLog(`compaction count read failed: ${toErrorMessage(error)}`);
			return 0;
		}
	};

	// ── 后台压缩任务管理（U2：触发判定/互斥/独立熔断/事件取消；U3：续段落盘 + 膨胀段共享读取）──
	// getState 读当前代容器（state.background），manager 自身跨代存活无需重建。
	// 落盘续段（U3/D3 第二层/D2/D6）：活跃路径裁剪 + 落盘兜底校验 + appendCompaction 直调，落盘成功回调
	// 清 firedThresholds（D6 档位重置补偿，与 session_compact 监听共用 resetFiredThresholds），
	// 收缩校验失败回调写共享膨胀段集合（与同步路径同段不重试同源）。续段跨 await 持有 ctx，
	// 经下方 isCurrentCtxStale 注入位接 C-pi-17 stale 防线（落盘段内 guardStaleCtx 分诊）。
	const resetFiredThresholds = (): void => {
		state.firedThresholds.clear();
		// 压缩已改变用量事实：待投给 agent 的阈值档位随之作废（否则压缩后仍会告诉模型
		// 「已越阈值」）。离散事件类的 pending（model-switch / downshift）由各自谓词复核，
		// 不在这里清——它们的有效性判据是「当前模型/触线状态」，不是用量档位。
		state.agentPendingTiers.clear();
	};
	const backgroundAfterGeneration: AfterGenerationHook = (result, snapshot, ctx, isCtxStale) =>
		persistBackgroundCompaction(
			ctx,
			result,
			snapshot,
			{
				onPersisted: (entryId, tokensAfter) => {
					resetFiredThresholds();
					debugLog(`fired thresholds reset after background compaction (sessionId=${snapshot.sessionId})`);
					// C1 分界行实时化：落盘信号挂在「落盘成功」事实点（本回调在 appendCompaction
					// 成功后的同一同步帧内、guardStaleCtx 之中，非 stale 由外层保证），不在终局
					// 回调点（settle 已跨 await 且不带 entryId）。发送失败由 sendCompactionPersistSignal
					// 内吞留痕（上抛会把已落盘的压缩改记失败，见该函数注释）。
					// tokensAfter 同帧并入信号：runtime 在「压缩后无新 turn」窗口内用它服务
					// context.update 估算帧（否则前端「已用」显示 0）。
					sendCompactionPersistSignal(pi, entryId, tokensAfter);
				},
				onInflated: (firstKeptEntryId) => {
					state.takeover.inflatedSegments.add(firstKeptEntryId);
				},
			},
			isCtxStale,
		);

	// ── 后台压缩终局通知（U5：D6 补偿的呈现半边）──
	// 每个终局点恰一条通知（cancelled 事件取消不发——D3 取消非失败）：validated → 完成
	// 通知（压缩前后 token 数与模式）；inflated/dropped/empty/error → 失败通知不静默，
	// 熔断达到阈值时文案附加「自动触发已暂停」。压缩后 token 口径：落盘现场的 pi 同款估算
	// （settlement.tokensAfter，与 runtime context.update 估算帧同源同值）优先，缺省依次回退
	// pi 原生 estimatedTokensAfter、「压缩前 − 被压段 + 摘要」粗算（chars/4 口径与收缩校验同源）。异步收尾时 session 可能已替换——guardStaleCtx 分诊，stale 静默降级。本回调
	// 抛错（非 stale 的上抛语义）由 compact-handler 的 settle 内吞留痕：通知失败不得把已
	// validated 的压缩改记失败并无谓递增熔断计数。
	const onBackgroundSettled = (settlement: BackgroundTaskSettlement): void => {
		if (settlement.outcome === "validated") {
			const result = settlement.result;
			if (!result) {
				debugLog(`compact complete settlement missing result (sessionId=${settlement.sessionId})`);
				return;
			}
			const shadowed = settlement.shadowedTokens ?? 0;
			// 压缩后 token 口径：落盘现场的 pi 同款估算（settlement.tokensAfter，与 runtime
			// context.update 估算帧同源同值）优先；缺省（读不到投影）依次回退 pi 原生
			// estimatedTokensAfter、「压缩前 − 被压段 + 摘要」粗算（chars/4 口径与收缩校验同源）。
			const tokensAfter =
				settlement.tokensAfter
				?? result.estimatedTokensAfter
				?? Math.max(0, result.tokensBefore - shadowed + estimateTextTokens(result.summary));
			const text = buildCompactCompleteNotice({
				mode: settlement.mode,
				tokensBefore: result.tokensBefore,
				tokensAfter,
			});
			debugLog(`compact complete receipt queued (sessionId=${settlement.sessionId} tokens=${result.tokensBefore}->${tokensAfter})`);
			guardStaleCtx(() => {
				// 结果语义：用户侧的可见形态由 runtime 合成的分界行承担（compactionSummary
				// entry → ui「已压缩上下文」）。本条只留模型侧事实回执，display:false。
				sendSmartContextAgentNotice(pi, text, "compact-complete");
			}, {
				isCtxStale,
				label: "smart-context:compact-complete-notice",
				onStale: (error) => debugLog(`compact complete notice skipped (stale ctx): ${toErrorMessage(error)}`),
			});
			return;
		}
		const failureInput = {
			outcome: settlement.outcome,
			droppedReason: settlement.droppedReason,
			error: settlement.error,
			failureStreak: settlement.failureStreak,
			circuitBreakerOpen: settlement.circuitBreakerOpen,
		} as const;
		const text = buildCompactFailureNotice(failureInput);
		const details = buildCompactFailureDetails(failureInput);
		debugLog(`compact failure notice queued (sessionId=${settlement.sessionId} outcome=${settlement.outcome})`);
		guardStaleCtx(() => {
			sendSmartContextUserText(pi, text, "compact-failed", details);
		}, {
			isCtxStale,
			label: "smart-context:compact-failed-notice",
			onStale: (error) => debugLog(`compact failure notice skipped (stale ctx): ${toErrorMessage(error)}`),
		});
	};

	// 代际检查的稳定间接层（C-pi-17 注入位）：isCtxStale 在 session_start 被重赋值（本代
	// 比对），而 manager 在 factory 体内创建、早于首个 session_start——直接传引用会把初始
	// 的 () => false 冻结成永不 stale，故经箭头读实时绑定（与事件回调内 isCtxStale 的 live
	// 读取同语义）。
	const isCurrentCtxStale = (): boolean => isCtxStale();

	const background = createBackgroundCompactionManager(
		pi,
		() => state.background,
		loadSmartContextConfig,
		backgroundAfterGeneration,
		() => state.takeover.inflatedSegments,
		onBackgroundSettled,
		isCurrentCtxStale,
	);

	// 手动压缩唯一执行体（`__taiji_compact__` 内部命令与 Host Bridge `context.compact` 延迟
	// 方法共用——禁止第二套逻辑）：startForTool(manual) 启动 + 失败/busy 即时通知回执链。
	// 三分回执与命令 handler 逐字一致：启动成功不投通知（GUI 提示由 runtime reply → renderer
	// toast 承载，不双投）；false = 任务进行中（幂等 busy 回执）；抛错 = 非互斥失败（门控
	// 拒绝/探测失败/无可压内容），失败文案经即时通知通道投递后不再重抛。
	const runManualCompact = (ctx: ExtensionContext, customInstructions: string | undefined): { started: boolean } => {
		let started = false;
		try {
			started = background.startForTool(ctx, customInstructions, "manual");
		} catch (error) {
			debugLog(`__taiji_compact__ start failed: ${toErrorMessage(error)}`);
			sendSmartContextUserText(pi, buildCompactStartFailureNotice(), "compact-start-failed", {
				reason: toErrorMessage(error),
			});
			return { started: false };
		}
		if (!started) {
			debugLog("__taiji_compact__ busy: background compaction already running (idempotent receipt)");
			sendSmartContextUserText(pi, buildCompactBusyNotice(), "compact-busy", buildCompactBusyDetails());
		}
		return { started };
	};

	pi.on("session_start", (event, ctx) => {
		// Host Bridge context.compact 延迟方法的 ctx 源（见 latestCompactCtx 注释）
		latestCompactCtx = ctx;
		// D3 第一层（SI4）：new/resume/fork = 会话替换，进行中后台任务立即取消放弃结果
		// （必须在重建 state 前 abort——否则旧任务失控跑完白花生成费用）；startup/reload
		// 不取消（startup 时任务不存在；reload 使扩展工厂重跑、内存态自清）
		if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
			background.cancelActive(`session_start(${event.reason})`);
		}
		// 先递增模块级代数再装配：自此同模块环境内所有前代闭包的 isCtxStale 返回 true
		sessionGeneration += 1;
		const myGeneration = sessionGeneration;
		isCtxStale = () => sessionGeneration !== myGeneration;
		state = createSessionState();
		seedFiredThresholds(ctx);
	});

	// session_shutdown（D3 第一层）：扩展运行时因退出/reload/会话替换被拆除前到达——有任务即取消
	pi.on("session_shutdown", (event) => {
		background.cancelActive(`session_shutdown(${event.reason})`);
	});

	// session_tree：不取消在途任务（避免浪费生成费用；同分支内移动快照末端仍是祖先可正常落盘），
	// 回退分叉切走快照末端时由 persistBackgroundCompaction 的 branch-diverged 校验拒绝落盘
	pi.on("session_tree", () => {
		if (state.background.active) {
			debugLog("session_tree during background compaction: keeping task (diverged snapshot checked at persist)");
		}
	});

	// ── 压缩生成接管（D1/D12）──
	const beforeCompact = createBeforeCompactHandler(
		pi,
		() => state.takeover,
		loadSmartContextConfig,
	);
	pi.on("session_before_compact", beforeCompact);

	// ── 压缩完成：重置提醒档位（D3）+ 后台任务被抢先取消（D3 第一层）──
	// 后台路径自身落盘不发 session_compact（UD6：appendCompaction 纯追加无事件），
	// 收到该事件必是其他压缩（同步接管/手动/原生兜底）抢先落盘；档位清空与后台落盘成功
	// 回调共用 resetFiredThresholds（D6 补偿共用化）
	pi.on("session_compact", (_event, _ctx) => {
		background.cancelActive("session_compact");
		resetFiredThresholds();
	});

	// ── 工具注册（常驻，不可用态由 execute 运行时校验拒绝，D5）──
	// background 注入（U5 接线残项落地）：isActive/startForTool 与 turn_end 自动触发
	// 共享同一 session 级互斥容器（RL1），工具路径跳过触发线与独立熔断（SI5）。
	// 工具已无异步回调（U4 纯触发化），旧 isCtxStale 过渡字段随注入一并退役——代际
	// 分诊仅剩事件回调内的 guardStaleCtx 消费（闭包内读变量绑定，天然 live）。
	registerCompactContextTool(pi, {
		background: { isActive: background.isActive, start: background.startForTool },
	});

	// ── 手动触发入口（C2 /compact 后台化）：GUI 手动 /compact 的扩展侧命令 ──
	// taiji runtime 收到 session.compactBackground RPC 后经 client.prompt fire-and-forget
	// 发 `/__taiji_compact__ <encoded>`（先例 __taiji_bg_reconcile__，session-service）。
	// `__` 双下划线前缀 = 内部命令（前端 internal-command-filter 过滤不显示）；命令同步
	// 执行、不进模型、无 turn（pi agent-session _tryExecuteExtensionCommand）。
	// args 编码契约（与 runtime 发送侧成对）：runtime 侧 encodeURIComponent(customInstructions)
	// 后拼在命令名后（percent 编码无空格/换行，args = 首空格后原样余串可逆还原；空串 =
	// 未携带，pi 切分语义 PS-63 实锚 agent-session.js:1604-1608）。
	// 回执路径三分：启动成功不发通知（GUI 提示由 runtime reply → renderer toast 承载，
	// 不双投）；false = 后台任务进行中，幂等回执经即时通知通道投递（口径与 compact_context
	// 工具 busy 回执一致）；抛错 = 非互斥失败（门控拒绝/探测失败/无可压内容），失败文案经
	// 即时通知通道投递后不再重抛——重抛只进 pi emitError 日志、用户不可见，通知才是用户
	// 可达的失败呈现（发送失败由投递函数内吞留痕，与其他通知同语义）。两条回执走即时
	// 形态（sendSmartContextUserText）：承载的是用户刚敲的 /compact 的即时失败
	// 事实，nextTurn 的 pending 队列会把它推迟到用户下一条消息后才可见——失败提示与
	// 触发动作脱钩，且 renderer 受理 toast（「后台压缩已启动」）已先行，延迟到达 = 假成功
	// 观感；即时形态空闲即达，与受理 toast 形成「受理≠成功、失败独立可见」的完整回执链。
	pi.registerCommand("__taiji_compact__", {
		description:
			"Internal: start a background compaction on demand (taiji runtime manual /compact trigger; args = encodeURIComponent(customInstructions), empty = none)",
		handler: async (args: string, _ctx: ExtensionCommandContext) => {
			let customInstructions: string | undefined;
			if (args.trim() !== "") {
				try {
					customInstructions = decodeURIComponent(args.trim());
				} catch (error) {
					debugLog(`__taiji_compact__ args decode failed: ${toErrorMessage(error)}`);
					sendSmartContextUserText(
						pi,
						buildCompactStartFailureNotice(),
						"compact-start-failed",
						{ reason: `压缩指引参数解码失败（预期百分号编码）：${toErrorMessage(error)}` },
					);
					return;
				}
			}
			runManualCompact(_ctx, customInstructions);
		},
	});

	// Host Bridge `context.compact` 方法提供者（延迟登记）：与上方内部命令同一执行体
	// （runManualCompact——回执链逐字一致，禁止第二套逻辑），host-bridge 扩展在通道 READY
	// 后经 installDeferredMethods 消费本登记。桥接 params 直传解码后原文（percent 编码是
	// 命令 args 通道的传输形态，桥接 params 无此环节——handler 不再 decode）。handler 无
	// ctx 入参，读最近一次 session_start 的 ctx（latestCompactCtx）；首个 session_start
	// 前到达 = method_unavailable 明确失败（不静默吞，runtime 侧作为明确失败上抛）。
	registerDeferredMethod("smart-context", "context.compact", (params) => {
		const record =
			typeof params === "object" && params !== null && !Array.isArray(params)
				? (params as Record<string, unknown>)
				: {};
		if (record.customInstructions !== undefined && typeof record.customInstructions !== "string") {
			throw Object.assign(new Error("context.compact: customInstructions must be a string"), {
				code: "invalid_params",
			});
		}
		const ctx = latestCompactCtx;
		if (ctx === undefined) {
			throw Object.assign(
				new Error("context.compact: no session context yet (session_start has not fired)"),
				{ code: "method_unavailable" },
			);
		}
		return runManualCompact(ctx, record.customInstructions as string | undefined);
	});

	// ── 回合边界（领域对齐 S2/S3/S12）：越档提醒 + 后台压缩自动触发同挂 turn_end ──
	// pi 1.8 主循环（agent-session.js `_handlePostAgentRun` 的 while 循环）在排空 followUp
	// 队列后才在 finally 里 `_emitAgentSettled()`——goal 连续 followUp 自跑时 agent_settled
	// 永不发生（85%→98% 提示真空段实证）。turn_end 是每个 assistant 回合结束都会 emit 的
	// 边界事件（_dispatchTurnEndBoundary → finishTurn），连续自跑下同样逐轮触发；此时本轮
	// assistant 消息已落盘，getContextUsage 读到的是最新上下文用量。
	// 守卫（S3）：仅 outcome==='completed' 回合检查（aborted/error 不发早提醒不早压——
	// pi 原生阈值压缩对这些回合仍兜底硬底线）。门控/互斥/独立熔断/触发线/准备数据组装
	// 判定全部内聚 maybeStart；触发即后台执行、不阻塞本回调；互斥容器保证多轮重复触发
	// 只启一个任务。
	pi.on("turn_end", (event, ctx) => {
		if (event.outcome !== "completed") return;
		checkThresholdCrossings(ctx);
		background.maybeStart(ctx);
	});

	// ── 阈值越档检查（原 agent_settled 主体，随触发点一并迁 turn_end）：
	//    marker 持久化 + 双通道投放（user 即时行 / agent 记 pending 待 before_agent_start 复核投递）──
	const checkThresholdCrossings = (ctx: ExtensionContext): void => {
		const config = loadSmartContextConfig();
		const modelId = getCurrentModelId(ctx.model);
		if (!isGatingActive(config, modelId)) return;

		// D15 兜底 seed：session_start 未送达本代实例（reload 后先 settle 后 start 的窗口）时补上
		seedFiredThresholds(ctx);

		const usage = ctx.getContextUsage();
		if (!usage) return; // pi 观察级 R7（旧编号，见 compact-handler.ts 头注消歧）：tokens 可能 null（压缩后首响应前）——findCrossedThresholds 容错
		const crossed = findCrossedThresholds(config.reminderThresholds, usage.tokens, state.firedThresholds);
		if (crossed.length === 0) return;

		for (const t of crossed) state.firedThresholds.add(t);
		// 降智提示行（D13-12）判据的 compaction 计数**不在这里读**：这条 agent 文案的投递点
		// 已迁到 before_agent_start（见下表 handler），在那里按投递时刻的 entries 现读——
		// 提前读等于把触发时的计数带进延迟投递的内容。
		debugLog(`reminder fired: tiers=${crossed.join(",")} tokens=${usage.tokens}`);
		// D15：marker 落 session entries（先写，fire-once 语义优先于投递）——下次
		// reload/进程重启从这里重建 fired，同一档不再重复提醒。
		guardStaleCtx(() => {
			pi.appendEntry(FIRED_ENTRY_CUSTOM_TYPE, { tiers: crossed, tokens: usage.tokens ?? 0 });
		}, {
			isCtxStale,
			label: "smart-context:fired-marker",
			onStale: (error) => debugLog(`fired marker skipped (stale ctx): ${toErrorMessage(error)}`),
		});
		// 同一越档事实投两条，受众不同（登记表 system-notices/registry.ts 的 smart-context 两行）：
		//
		// ① user 通道（触发即达）：走无 deliverAs 的即时形态，pi 空闲时同帧 append + emit，
		//    对话流立刻出现；只交结构化事实（tokens/percent/档位/触发时刻），短语与 meta 由 ui
		//    组装。**为什么不再走 nextTurn**：队列要等用户下一条消息才 drain（2026-11-29 实测
		//    23:10 的提醒 04:25 才送达，携带的 613.5K 早已被压缩成 235.9K——用户看到的是一条
		//    过期判断，且与被压缩的事实重复）。
		//
		// ② agent 通道（display:false，投递点在 before_agent_start）：三条件自查清单随下一次
		//    prompt 作为 custom role 上下文注入，不进对话流；文案不含会过期的用量数字（档位是
		//    配置常量）。**投递时用实时用量复核**——见下方 handler（仓储式的 nextTurn 队列在
		//    压缩后仍会把「已越阈值」投出去，正是本次二次收紧要消灭的形态）。
		//
		// 防循环：crossed 全部已标记 fired，marker 与提醒触发的 settled 不会重复发。
		// 事件回调内直接调用捕获的 pi——session 替换窗口可能 stale（crash-resilience D1
		// 普查接入点），检查 stale 静默降级（不杀 pi 进程），非 stale 错误原样上抛。
		const userDetails = buildUserThresholdNotice({
			tokens: usage.tokens ?? 0,
			contextWindow: usage.contextWindow,
			crossedTiers: crossed,
			allThresholds: config.reminderThresholds,
			firedAt: Date.now(),
		});
		guardStaleCtx(() => {
			sendSmartContextUserNotice(pi, userDetails, "threshold-reminder");
		}, {
			isCtxStale,
			label: "smart-context:threshold-reminder-user",
			onStale: (error) => debugLog(`threshold reminder (user) delivery skipped (stale ctx): ${toErrorMessage(error)}`),
		});
		// ② agent 通道：此处只登记「有话说」，真正投递在 before_agent_start（投递那一刻用
		//    实时用量复核）。为什么不在这里 nextTurn 入队：队列要等下一次 prompt 才 drain，
		//    中间若发生压缩，「已越阈值」就变成假话——入队等于把判断钉死在触发时点。
		for (const t of crossed) state.agentPendingTiers.add(t);
		debugLog(`agent reminder pending: tiers=${[...state.agentPendingTiers].join(",")}`);
	};

	// ── agent 通道投递点：下一次 prompt 开头，实时复核后注入（display:false，不进对话流）──
	// 复核规则（全部读投递时刻的事实，不读触发时刻的快照）：
	//   ① 用量未知（压缩后首响应前）→ 销毁待投档位，本轮不注入（宁缺勿污）；
	//   ② 用量已低于最低待投档位（期间发生压缩/回退）→ 销毁，不注入（这句话此刻是假的）；
	//   ③ 仍越部分档位 → 只注入此刻仍成立的档位，注入后销毁待投集合。
	// 投递形态：before_agent_start 返回 { message } —— pi 把它作为 custom role 消息挂在本轮
	// prompt 之后（agent-session.js 的 before_agent_start 分支），display:false 使对话流不渲染，
	// 与 todo-context 同款范式；不走 nextTurn 队列，因此不存在「排队期间事实已变」的窗口。
	pi.on("before_agent_start", (_event, ctx) => collectAgentNotices(state, ctx, readCompactionCount));

	// ── 模型切换：跨界通知 + downshift 提醒（D5，仅跨界时注入一次）──
	// event 类型由 on() 重载上下文推导为 SDK ModelSelectEvent（不在包根导出，省略标注）
	pi.on("model_select", (event, ctx) => {
		const config = loadSmartContextConfig();
		const modelId = getCurrentModelId(event.model);
		const previousModelId = getCurrentModelId(event.previousModel);
		if (modelId === "" || modelId === previousModelId) return;

		const nowExcluded = config.excludedModels.includes(modelId);
		const wasExcluded = config.excludedModels.includes(previousModelId);

		// 跨越排除边界：注入一条可用性变化通知（同边界内切换静默）
		if (config.enabled && nowExcluded !== wasExcluded) {
			queueSwitchNotice(state, nowExcluded, modelId);
			return;
		}

		// downshift 检测：切到更小窗口模型且将触线 → 建议先压缩（不阻止切换）
		const usage = ctx.getContextUsage();
		const downshift = buildDownshiftNotice(
			usage?.tokens ?? null,
			event.previousModel?.contextWindow,
			event.model?.contextWindow,
		);
		// 入队判据 = buildDownshiftNotice 的输出本身：它非 null 就已证明新窗口是 number
		// （非 number 的 newWindow 在它首行就 return null），因此这里不需要
		// `event.model?.contextWindow ?? 0` 这类必然落不到的死兜底（S-4）
		const newWindow = event.model?.contextWindow;
		if (downshift !== null && newWindow !== undefined && isGatingActive(config, modelId)) {
			queueDownshiftNotice(state, modelId, downshift, compactionTriggerLine(newWindow));
		}
	});
}
