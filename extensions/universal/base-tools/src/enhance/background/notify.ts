/**
 * 完成通知入账与 pending-notifications 接入（M3 + unified-delivery 投递统一化设计的
 * 波 3 入账切换，D3 裁决 1 / 老能力映射 #4；投递统一化设计的现行登记处 = ADR-0074
 * 与 docs/CONTEXT.md「统一投递（unified delivery，v3）」段，语义由本文件头注释
 * 直接承载，见下）。
 *
 * 通道形态：
 *  - register/unregister 经 pi.events.emit（EventBus，pending 侧 pi.events.on 消费）
 *  - 完成通知经投递端口入账：port.deliver({id: taskId, timing: "steer",
 *    payload: {kind:"custom", customType:"background-bash", ...}})——受理前落
 *    session entry 投递日志（outbox）、受理即直达 pi 唯一队列（steer 档）、送达凭据
 *    = details.deliveryId（port 注入，业务 details 字段保持原样）、丢失由
 *    session_start 差集重放覆盖。幂等键 = taskId（bash 任务终态通知恰好一次语义）。
 *    C-ext-19 的 at-most-once 直发禁令由此在通道无关层面满足（结果语义 = at-least-once
 *    + 幂等）。
 *  - port 缺席（装配异常 / 版本混装窗口）= 直发兜底：pi.sendMessage steer + warn
 *    留痕（port 缺席语义；降级代价 = 无判重无耐久的 at-most-once，只覆盖装配
 *    异常窗口、不作为常态路径——warn 即修复信号）。
 *
 * D17 pi 引用刷新：直发兜底与 pending emit 通路持模块级「当前 pi 引用」——同进程
 * session 替换（/fork、选择器切换、RPC session.*）会重建 eventBus 并重新 load
 * extension，本模块引用由新实例 load 时 refreshPiReference 刷新，兜底投递新 session。
 * （exit-collector 的收尾回调链同样全模块级，exit 事件边沿由此跨替换可达——
 * ADR-0122 改造：原 2s 轮询器已删。）
 *
 * 投递端口按 session_start 重绑（dispose 旧实例 + 新实例 recover）：同进程 session
 * 替换毫秒窗口任务恰好完成时，getDeliveryPort() 指向的已是当前槽实例（旧实例已
 * dispose 时返回 undefined → 走直发兜底 + warn）——旧「落旧 bus 丢一条」竞态被
 * 槽语义 + 缺席兜底收窄为「兜底 at-most-once」已登记形态。
 *
 * 丢失覆盖对位（主路径补投退役，D3 裁决 1）：旧补投机制覆盖的「投递 throw」「投递
 * 受理后未落盘即崩溃」两形态由 port 的 outbox 差集重放覆盖（outbox 受理前落盘、
 * details-id 凭据未命中即差集、session_start 重放重投）；「进程死亡收殓终态通知」
 * （收殓时 pi API 不可用，无 outbox 条目，重放无从覆盖）改由对账路径承接
 * （pending-reconcile.ts——收殓终态通知的唯一生产者）。
 *
 * rejected 处置阶梯（completion-signal-delivery D1/D7，ADR-0122⑧ 边界精确化的落点）：
 * rejected（幂等键未登记、outbox 未落，重放结构性无从覆盖）不再等于丢失——瞬态成因
 * 当场单次重提（deliverTaskFinishedNotification rejected 分支内同步单次）；重提未
 * 恢复的形态由对账边沿的事实判据兜底（pending-reconcile 三入口：session_start /
 * __taiji_bg_reconcile__ 切回 / agent_settled——natural/timeout 终态已入补投候选，
 * payload 与本文件主路径同构造）。warn 文案相应从「丢失」改为「recovered by
 * reconcile fallback」+ 恢复指引（RL9 弱断言防回退）。
 *
 * kill 路径不入账（bash_kill 终态收尾的单点归属原则，老能力映射 #10 result 类
 * silent 声明）：reason:"killed" 只 emit unregister——kill 调用方就在当前 turn 等结果，
 * 双发是噪音。
 *
 * 处置事实写点（交付门禁 resultSettledAt，N1）：通知**送达即算结果已到模型手里**——
 * 通知本体含命令 / 退出码 / 尾部输出，模型据此就能交付，不必再调一次读取工具。
 * 三个写点：① port.deliver 返回 accepted 或 swallowed（同幂等键已受理 = 同一条通知
 * 已入队）；② port 缺席直发兜底的 sendMessage 成功返回；③ 既有两处模型动作
 * （bash_output 详情读取 / bash_kill 显式放弃）。rejected（persist-failed / disposed）
 * 与兜底 throw 一律不写——投递失败 = 结果没到手。这是事实记录而非时间窗判据
 * （ADR-0122）：只回答「这条通知发出去了没有」。
 *
 * peer 版本门槛（D16 独立安装场景）——运行时检测**降级为静态声明**：pi 0.84.1 的
 * ExtensionAPI/ExtensionContext 均无「枚举已加载 extensions」接口（types.d.ts 全文
 * 核实，LoadExtensionsResult 是 loader 内部结果不经 pi 暴露），EventBus 探针式握手
 * 属硬造检测机制（设计禁止）。登记落点：package.json peerDependencies（optional，
 * 未装则通知链路缺失但 bash 后台功能完整）+ extension-dependencies.json dependsOn。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { assertDetails, BACKGROUND_BASH_CONTRACT } from "@zhushanwen/extension-protocol/contracts";
import type { DeliveryDeliverOptions, DeliveryEnvelope } from "@zhushanwen/pi-notify/delivery-port";
import { getDeliveryPort } from "@zhushanwen/pi-notify/delivery-port";
import { toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";

import { flattenToSingleLine, truncateCommand } from "./command-display.ts";
import { redactSecrets } from "./redact.ts";
import { markResultSettled } from "./task-store.ts";
import type { BackgroundTask, BackgroundTaskEndReason } from "./types.ts";

const logger = getLogger("base-tool-enhance");

/**
 * 通知消息 customType：桌面 custom_message 通用渲染通道（subagent-bg-notify 先例，
 * 用户视角 = 完成通知在对话流中以 custom entry 形式出现）。
 */
export const BACKGROUND_BASH_CUSTOM_TYPE = "background-bash";

/** 模块级「当前 pi 引用」（D17 核心可变状态，见文件头）。 */
let currentPi: ExtensionAPI | undefined;

/**
 * 刷新当前 pi 引用：extension 实例 load 时调用（index.ts 接线）。
 * session 替换 → extension 重新 load → 引用指向新 pi → 完成通知投递新 session。
 */
export function refreshPiReference(pi: ExtensionAPI): void {
	currentPi = pi;
}

/** 测试专用：复位模块级 pi 引用（跨测试文件残留清理）。 */
export function resetNotifyForTest(): void {
	currentPi = undefined;
}

/**
 * 本包终态 reason → pending reason 字符串。
 * 映射值全部落在 pending-notifications mapReasonToStatus 的已知分支或其 fail-visible
 * 缺省，保证 emit 后 listener 算出的 status 与本包预期一致：
 *  - natural + exitCode 0 → "completed"（正常完成）
 *  - natural + 非零 → "failed"（失败路径：通知带 error 与末尾输出摘要）
 *  - natural + null/undefined（无退出码）→ "unknown"（结果未知——转后台任务退出码
 *    结构性不可得：命令 reparent 到 init、无父权 wait 不可用；被信号终止的显式后台
 *    任务同样无退出码。"unknown" 不在 mapReasonToStatus 词表内 → 经其 fail-visible
 *    缺省落 'unknown' status（protocol 零改动，foreground-idle-to-background §5
 *    部件 5），不再保守误报为失败引导）
 *  - timeout   → "time_limited"
 *  - killed    → "cancelled"
 *  - process-exit → "cancelled"（进程退出收殓终止，非任务自身成败）
 */
export function toPendingReason(
	reason: BackgroundTaskEndReason,
	exitCode: number | null | undefined,
): "completed" | "failed" | "unknown" | "time_limited" | "cancelled" {
	switch (reason) {
		case "timeout":
			return "time_limited";
		case "killed":
		case "process-exit":
			return "cancelled";
		default:
			// natural：exit 0 = 成功；非零 = 失败；无退出码 = 结果未知（如实上报，
			// 不谎报 failed——成功长任务曾恒被报为失败）
			if (exitCode === 0) return "completed";
			if (exitCode === null || exitCode === undefined) return "unknown";
			return "failed";
	}
}

/**
 * ⑤ 登记成功后 emit pending:register（后台任务生命周期数据流步骤 ⑤）。
 * 形态对齐 pending-notifications parseRegisterEvent 期望：{id, type, name}——
 * type:"bash" 经 D16 直通（process 档），**不携带 expiresAt**（该字段由 pending 侧
 * listener 按分档决定，process 档落盘省略）。引用未注入或 emit throw（旧 bus）时
 * 静默降级——pending 差集只影响通知链路，不影响任务本体。
 *
 * [pending-hold] detached 任务（blocking === false）不进 pending 体系、直接返回：
 * 完成无人等的任务（dev server / watch）没有通知消费者，注册只会让引擎收割门
 * （pi-subagent-cli bashPendingTaskIds）把子代理回合永久挂起。不注册 = 无完成通知
 * + 引擎不计数，bash_output 管理面照常（模型侧指引见 bash 工具 detached 参数文案）。
 */
export function emitPendingRegister(task: BackgroundTask): void {
	if (task.blocking === false) return;
	const pi = currentPi;
	if (pi === undefined) return;
	const name = redactSecrets(truncateCommand(task.command));
	try {
		pi.events.emit("pending:register", { id: task.taskId, type: "bash", name });
	} catch (err) {
		logger.warn("pending:register emit failed (stale bus?); task unaffected", {
			detail: { taskId: task.taskId, err: toErrorMessage(err) },
		});
	}
}

/**
 * ⑧ emit pending:unregister（后台任务生命周期数据流步骤 ⑧）。
 * data 形态对齐 pending-notifications parseUnregisterEvent 期望：{id, reason}——
 * status 不在 emit data 里（listener 用 mapReasonToStatus(reason) 自行计算）；
 * appendEntry 侧（对账/收殓）的落盘形态 {id, reason, status} 见 pending-reconcile.ts。
 * exit 事件边沿与进程退出收殓两条路径共用。
 */
export function emitPendingUnregister(
	taskId: string,
	reason: BackgroundTaskEndReason,
	exitCode: number | null | undefined,
): void {
	const pi = currentPi;
	if (pi === undefined) return;
	try {
		pi.events.emit("pending:unregister", { id: taskId, reason: toPendingReason(reason, exitCode) });
	} catch (err) {
		logger.warn("pending:unregister emit failed (stale bus?); reconcile covers on next session_start", {
			detail: { taskId, err: toErrorMessage(err) },
		});
	}
}

/**
 * ⑧⑨ exit 事件边沿的完成通知入口（exit-collector setOnTaskExit 接线，index.ts load 时挂）。
 * 入参是 finalizeTask 之后的终态条目（state=exited）。kill 路径不入账（文件头）；
 * process-exit 不经过这里（收殓路径直接 finalizeTask + 只 emit，终态通知由对账路径
 * 补投——pending-reconcile.ts）。
 */
export function handleTaskExit(task: BackgroundTask): void {
	// [pending-hold] detached 任务全程不进 pending 体系（register 侧未登记），
	// unregister 无意义、完成通知无消费者——直接返回
	if (task.blocking === false) return;
	emitPendingUnregister(task.taskId, task.reason ?? "natural", task.exitCode ?? null);
	if (task.reason === "killed") return;
	deliverTaskFinishedNotification(task);
}

/**
 * ⑨ 完成通知入账（port.deliver，id = taskId 幂等键）：受理前落 outbox（丢失由差集
 * 重放覆盖）→ 受理即直达 pi 唯一队列（steer 档，注入形态与直发一致）。deliver 同步
 * 返回受理结果，本通路 fire-and-forget：accepted / swallowed（幂等命中）静默；
 * rejected（persist-failed / disposed）= 幂等键未登记、outbox 未落——处置阶梯①
 * （completion-signal-delivery D1/D7①）：当场 getDeliveryPort() 重取当前实例单次
 * 重提原 envelope（一次投递尝试的同步收尾动作，非重试循环非定时器——ADR-0122 红线
 * 不越界，RL10）；重提仍 rejected 或重取缺席即停止，恢复责任移交对账边沿的事实
 * 判据兜底（pending-reconcile 三入口，warn 文案带恢复指引——RL9/RL11）。
 */
function deliverTaskFinishedNotification(task: BackgroundTask): void {
	const port = getDeliveryPort();
	if (port !== undefined) {
		const envelope = buildFinishedNotifyEnvelope(task);
		const receipt = port.deliver(envelope, collectKeyOption(task));
		if (receipt.kind === "rejected") {
			// 首败留痕（修复信号）+ 处置阶梯①接线：立即单次重提（D1 采用段①）。
			logger.warn(
				"background task notify rejected by delivery port; retrying once via re-acquired port, recovered by reconcile fallback if the retry fails too",
				{ detail: { taskId: task.taskId, reason: receipt.reason } },
			);
			retryDeliverOnce(task, envelope);
			return;
		}
		// 送达即处置事实（swallowed = 同幂等键此前已受理过一次，同一条通知已入队）
		markResultSettled(task.taskId);
		return;
	}
	// port 缺席（装配异常窗口）：直发兜底（at-most-once 降级代价见文件头）。
	sendDirectFallback(task);
}

/**
 * 立即单次重提（D7①）：getDeliveryPort() 重取当前实例（session_start 重绑后即新
 * 实例）、重提原 envelope（同幂等键——rejected 条目幂等键未登记，重提合法，
 * delivery-port types 既有契约）。单次不循环：重提 rejected 或重取 undefined 均
 * 直接返回（RL10 检查点的两处停止位），无定时器、无重试队列、无第三次投递。
 */
function retryDeliverOnce(task: BackgroundTask, envelope: DeliveryEnvelope): void {
	const retryPort = getDeliveryPort();
	if (retryPort === undefined) {
		// 重取到 undefined（装配缺席窗）：停止转兜底——缺席直发兜底只属主路径缺席
		// 形态，重提路径不扩该降级；恢复通道 = 对账边沿事实判据。
		logger.warn(
			"background task notify retry skipped: delivery port absent on re-acquire; recovered by reconcile fallback",
			{ detail: { taskId: task.taskId } },
		);
		return;
	}
	const retryReceipt = retryPort.deliver(envelope, collectKeyOption(task));
	if (retryReceipt.kind === "rejected") {
		// 单次重提仍 rejected（转换窗旧实例在位 / 持久写失败）：即停报警（RL11——
		// 持久成因不静默重试，warn 留痕交环境修复；环境修复后的送达由对账边沿的
		// 事实判据自动承接，判据不区分成因）。
		logger.warn(
			"background task notify retry rejected after the single re-acquire attempt; single retry spent, recovered by reconcile fallback (session_start / resume / agent_settled edge)",
			{ detail: { taskId: task.taskId, reason: retryReceipt.reason } },
		);
	}
}

/** 完成通知 envelope（主投递与单次重提共用同一构造——重提原 payload 语义）。 */
function buildFinishedNotifyEnvelope(task: BackgroundTask): DeliveryEnvelope {
	return {
		id: task.taskId,
		timing: "steer",
		payload: {
			kind: "custom",
			customType: BACKGROUND_BASH_CUSTOM_TYPE,
			content: buildNotificationContent(task),
			display: true,
			details: buildNotifyDetails(task),
		},
	};
}

function collectKeyOption(task: BackgroundTask): DeliveryDeliverOptions {
	// collectKey 债权申报（result-collect 域，现行登记处 = ADR-0146）：
	// 单债权条目 = 其 pending:register 的 id（bash 域幂等键与债权键同 id），
	// 对账补投路径（pending-reconcile deliverReapNotifications）同款申报。
	return { collectKey: [task.taskId] };
}

/** 缺席兜底：pi.sendMessage steer 驱动新 turn（旧 bus 已 dispose 时降级日志不断链）。 */
function sendDirectFallback(task: BackgroundTask): void {
	const pi = currentPi;
	if (pi === undefined) return;
	try {
		pi.sendMessage(
			{
				customType: BACKGROUND_BASH_CUSTOM_TYPE,
				content: buildNotificationContent(task),
				display: true,
				details: buildNotifyDetails(task),
			},
			{ deliverAs: "steer", triggerTurn: true },
		);
		// 直达入队成功 = 通知已交给模型；throw 分支不写（发送失败即结果没到手）
		markResultSettled(task.taskId);
	} catch (err) {
		// 旧 bus 已 dispose（session 替换毫秒窗口）——降级日志，不中断后续收尾（文件头 D17）
		logger.warn("background task notify direct fallback sendMessage failed (stale bus?); notification skipped, later tasks unaffected", {
			detail: {
				taskId: task.taskId,
				err: toErrorMessage(err),
			},
		});
	}
}

/**
 * 通知文案函数的参数侧：只依赖终态渲染所需字段。收窄为结构子集（而非完整
 * BackgroundTask）使补投路径可直接传 registry 终态条目（RegistryEntry——无
 * registryPath 等运行时字段），文案组装逻辑主路径与补投路径共用一份。完整
 * BackgroundTask 满足该子集，既有调用方不受影响。
 */
export type NotificationTaskLike = Pick<
	BackgroundTask,
	"taskId" | "command" | "outputFile" | "durationMs" | "exitCode" | "reason" | "tailSummary"
>;

/**
 * 通知文案（终态样例）：
 *
 *   [background-bash] bt-x finished (exit 0, 3m12s): pnpm test
 *   Last lines: ... Tests: 42 passed ...
 *   Full output: <path>; use bash_output {task_id:"bt-x"} for details.
 *
 * 失败任务 head 行标 failed（exit code 即 error 摘要，尾部输出佐证）；timeout 标
 * timed out；natural + 无退出码标「结果未知」形态 `finished (exit code unknown, …)`
 * （foreground-idle-to-background §5 部件 5：转后台任务退出码结构性不可得，被信号
 * 终止的显式后台任务同样无退出码——无退出码即如实报未知，措辞沿用
 * buildTerminatedNotificationLine 的 exit code unknown 先例；渲染层对 exitCode null
 * 已归中性档）；tailSummary 为空（无输出/文件丢失）时省略 Last lines 行。
 */
export function buildNotificationContent(task: NotificationTaskLike): string {
	const duration = formatDurationMs(task.durationMs ?? 0);
	const command = redactSecrets(truncateCommand(task.command));
	let head: string;
	if (task.reason === "timeout") {
		head = `[background-bash] ${task.taskId} timed out (${duration}): ${command}`;
	} else if (task.exitCode === 0) {
		head = `[background-bash] ${task.taskId} finished (exit 0, ${duration}): ${command}`;
	} else if (task.exitCode === null || task.exitCode === undefined) {
		head = `[background-bash] ${task.taskId} finished (exit code unknown, ${duration}): ${command}`;
	} else {
		head = `[background-bash] ${task.taskId} failed (exit ${task.exitCode}, ${duration}): ${command}`;
	}
	const lines = [head];
	if (task.tailSummary !== undefined && task.tailSummary.length > 0) {
		// C04-F2：输出 tail 原文压平——Last lines 行是单行协议文案，tail 多行原文不压平
		// 时命令输出可拆行混排伪造协议行（与 spawn 返回文本的命令压平同一防线）
		// F09-1：压平后过脱敏——registry 的 tailSummary 仍是原文（取证源），只遮通知面
		lines.push(`Last lines: ${redactSecrets(flattenToSingleLine(task.tailSummary))}`);
	}
	lines.push(`Full output: ${task.outputFile}; use bash_output {task_id:"${task.taskId}"} for details.`);
	return lines.join("\n");
}

/**
 * sendMessage details 载荷（D1 schema）。
 *
 * 为什么另立 details 而非让上层解析 content：content 是本模块内部模板字符串、写给
 * LLM 接力的日志行，格式漂移即静默打破解析；details 经既有透传管道（event-adapter
 * → registry → reducer → Message.details）结构化到达渲染层，content 原文对 LLM 逐
 * 字节不变。
 *
 * 字面量镜像：消费侧解析器 `packages/shared/src/message.ts` 的
 * `parseBackgroundBashDetails`（本包是独立 npm 包，不 import taiji 内部 shared）——
 * 字段名、可空性、枚举值三处必须逐字对齐，改动须同步另一侧。本接口与契约
 * `BACKGROUND_BASH_CONTRACT.producerSchema` 的机器锚点 = buildNotifyDetails 写点的
 * assertDetails（漂移即显式失败，不靠人眼对齐）。
 *
 * 枚举收敛：`endReason` 只落 natural | timeout——killed 在 handleTaskExit 提前返回、
 * process-exit 走收殓路径（只 emit 不发消息、根本不进本函数），两者均不可达（D1
 * 源码核实），不为不可达形态造死值。
 */
export interface BackgroundBashDetails {
	taskId: string;
	command: string;
	/** 存活时长（毫秒），与 content 中的耗时同源同口径。 */
	durationMs: number;
	endReason: "natural" | "timeout";
	/** 无退出码时为 null（timeout / 被信号终止 / 转后台任务自然完成——无父权不可得，D1 可空字段）。 */
	exitCode: number | null;
}

/**
 * 完成通知 details（D1）：终态字段与 buildNotificationContent 同源——durationMs
 * 同用 `?? 0` 归一（终态条目必已落盘，缺省仅防御）。
 *
 * command 取原始终态值不截断：截断（COMMAND_DISPLAY_LIMIT）是 content 行宽约束，结构化
 * 消费方的行宽由渲染层自己决定（旧数据无 details 时仍走 content 原文兜底）。
 */
export function buildNotifyDetails(task: NotificationTaskLike): BackgroundBashDetails {
	const details: BackgroundBashDetails = {
		taskId: task.taskId,
		// F09-1：details 经 event-adapter → reducer → GUI 悬停详情渲染（用户可见面），
		// 与 content 同行业须脱敏；registry 原文不受影响
		command: redactSecrets(task.command),
		durationMs: task.durationMs ?? 0,
		endReason: task.reason === "timeout" ? "timeout" : "natural",
		exitCode: task.exitCode ?? null,
	};
	// C-ext-33 产出点断言（对齐 workflow-notify notifyDone / subagent-core notifier 同款）：
	// 本函数是通知 details 的唯一构造单点，主路径 port.deliver（端口侧 assertContractPayload
	// 再兜一层）、直发兜底 pi.sendMessage、对账补投（pending-reconcile buildReapNotifyEnvelope）
	// 三路共用，断言放这里即三路全覆盖——载荷漂移显式失败，不静默写 transcript。
	assertDetails(BACKGROUND_BASH_CONTRACT.producerSchema, BACKGROUND_BASH_CUSTOM_TYPE, details);
	return details;
}

/**
 * 收殓终态（exited process-exit / orphaned）的补投文案行（unified-delivery D3 裁决 1：
 * 对账路径 = 收殓终态通知的唯一生产者）——主路径不产这类消息（process-exit 收殓不经
 * handleTaskExit、无 outbox 条目，重放无从覆盖），仅供对账补投（pending-reconcile.ts
 * 经 port.deliver）：
 *
 *   [background-bash] bt-x was terminated when the session went down (exit code unknown): <command>. Output file: <path>; use bash_output to check the output before rerunning.
 *
 * 措辞统一为「结果未知、先查输出再决定是否重跑」：不区分被补杀/自行退出（orphaned
 * 的成因不在 reason 枚举内，二分须补 registry 字段，与零格式变更矛盾）；省略时长
 * （orphaned 的 durationMs 含属主死后滞留时长，展示误导）；不谎报完成/失败。
 */
export function buildTerminatedNotificationLine(task: Pick<NotificationTaskLike, "taskId" | "command" | "outputFile">): string {
	const command = redactSecrets(truncateCommand(task.command));
	return `[background-bash] ${task.taskId} was terminated when the session went down (exit code unknown): ${command}. Output file: ${task.outputFile}; use bash_output to check the output before rerunning.`;
}

/** 耗时换算常量（毫秒/秒/分/时 + 时分两位补零宽度）。 */
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const TWO_DIGIT_WIDTH = 2;

/** 耗时格式：秒内 "45s" → 分 "3m12s" → 时 "1h02m03s"（时/分段补零两位）。 */
function formatDurationMs(ms: number): string {
	const totalSec = Math.max(0, Math.round(ms / MS_PER_SECOND));
	const sec = totalSec % SECONDS_PER_MINUTE;
	const min = Math.floor(totalSec / SECONDS_PER_MINUTE) % MINUTES_PER_HOUR;
	const hour = Math.floor(totalSec / (SECONDS_PER_MINUTE * MINUTES_PER_HOUR));
	if (hour > 0) {
		return `${hour}h${String(min).padStart(TWO_DIGIT_WIDTH, "0")}m${String(sec).padStart(TWO_DIGIT_WIDTH, "0")}s`;
	}
	if (min > 0) return `${min}m${sec}s`;
	return `${totalSec}s`;
}
