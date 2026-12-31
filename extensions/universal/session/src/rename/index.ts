import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { getLogger, setPiHandle } from "@zhushanwen/pi-ext-kit/logger";
import { Type } from "typebox";

import { registerAutoRenameCommand } from "./commands.js";
import { landTitle } from "./landing.js";
import { debugLog as llmDebugLog, extractMessageText, isSubagentSession } from "./llm.js";
import {
	buildRenameSessionSummary,
	renderRenameSessionResult,
	type RenameSessionDetails,
} from "./render.js";
import {
	cleanTitle,
	countSuccessfulAssistantReplies,
	countUserMessages,
	loadRenameConfig,
} from "./pure.js";

const logger = getLogger("rename-session");

/**
 * turn_end 事件的宽松类型（参考 pi extensions/types.ts 的 TurnEndEvent）。
 * message 收紧为带 stopReason 的宽松结构（turn_end 快速路径读取），不依赖 pi 类型导出。
 * 注意交叉目标用 `& object` 而非 `& Record<string, unknown>`：pi 的 AgentMessage 联合成员是
 * interface（无隐式 index signature），后者会导致 handler 注册 on("turn_end") 时参数逆变校验
 * 失败（tsc 实测重载匹配崩掉）；`& object` 同样表达「是对象 + 可选 stopReason」且可编译。
 */
interface TurnEndLikeEvent {
	type: "turn_end";
	turnIndex: number;
	message: { stopReason?: string } & object;
	toolResults: unknown[];
}

/**
 * message_end 事件的宽松类型（first-prompt 入口）。同 TurnEndLikeEvent 的
 * `& object` 逆变技巧；message 只读 role（分派过滤）与 content（载荷取文本）。
 */
interface MessageEndLikeEvent {
	type: "message_end";
	message: { role?: string } & object;
}

/**
 * mode 切走后残留 rename_session 工具被调用的 execute 检查文案（isError 经 throw 产生）。
 * 与失败路径表「检查拒绝」行 / V10 通过标准三处对齐：含恢复动作指引。
 */
const RENAME_TOOL_MODE_GUARD_MESSAGE =
	"模式已切换，rename_session 仅在 agent-tool 模式可用；本会话可切回 agent-tool 立即恢复（live 读 mode），或手动改名（GUI rename / pi 原生 /name）。";

/**
 * subagent session 的 rename_session 工具 execute 检查文案（检查闭环，C-ext-21 三入口
 * 复用；isError 经 throw 产生）。不暴露内部路径细节——subagents 目录形态是跨包实现耦合，
 * 面向 agent 的报错只说结论与指引。
 */
const RENAME_TOOL_SUBAGENT_GUARD_MESSAGE =
	"当前会话是 subagent 子任务会话（临时产物，不参与会话命名体系），不支持重命名；请继续当前任务，无需重试。";

/**
 * 注册 rename_session 工具（agent-tool 模式）。
 *
 * 关键语义：
 * - subagent session 检查：isSubagentSession 命中即 throw isError——subagent
 *   子进程同样加载本 extension（全局 mode=agent-tool 时 subagent 也注册本工具），
 *   子会话是临时产物不参与 rename 体系，与 message_end / turn_end 两入口同语义。
 * - execute 内 live 读 config 检查：mode !== "agent-tool"（mode 切走后本工具残留在
 *   已存活 session 的工具清单——pi 无 unregisterTool）→ throw isError（pi 1.0.0 实装：
 *   execute 抛出经 pi-agent-core agent-loop.js executePreparedToolCall 外层 catch 统一转
 *   isError:true 的 error tool result〔:581-588 createErrorToolResult(message)〕；统一
 *   throw 为纪律选择（单一错误路径），非「返回值 isError 失效」——1.0.0 起返回值上的
 *   isError 标记同样被尊重〔:579〕）。
 * - cleanTitle 空值同样 throw isError（空白/纯标点标题不可写入）。
 * - 非空直接 pi.setSessionName，不走 getSessionName() 防覆盖检查——agent 显式调用
 *   是「代表用户的意图」，语义等同 GUI 手动 rename，允许覆盖任何既有名（含自动名/语义名）。
 */
function registerRenameSessionTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "rename_session",
		label: "Rename Session",
		// deferred（tool-declaration-slimming D4）：不常驻声明，tool_search 命中即激活；
		// 迁移写入的 +tool_search 条目（runtime pi-codemode-settings）承载检索入口
		exposure: "deferred",
		description:
			"Rename the current session. Call this proactively once the session's purpose is clear (typically after the first exchange), or whenever the user asks to name or rename the session. Replaces any existing session name.",
		parameters: Type.Object({
			title: Type.String({
				description:
					"New session title. A slug-style phrase — noun or gerund phrase, 3-6 words, same language as the conversation, no trailing punctuation, no full sentences (e.g. '修复登录超时', 'refactor-config-loader').",
			}),
		}),
		async execute(
			_toolCallId: string,
			params: { title: string },
			_signal: AbortSignal | undefined,
			_onUpdate: undefined,
			ctx: ExtensionContext,
		): Promise<AgentToolResult<RenameSessionDetails>> {
			// subagent session 检查先于 mode 检查：subagent 拒绝与 mode 无关（即便 mode 仍为
			// agent-tool 也不该命名临时子会话），且文案归因到 subagent 而非误导性的「模式已切换」
			if (isSubagentSession(ctx.sessionManager.getSessionDir())) {
				throw new Error(RENAME_TOOL_SUBAGENT_GUARD_MESSAGE);
			}
			const config = loadRenameConfig();
			if (config.mode !== "agent-tool") {
				throw new Error(RENAME_TOOL_MODE_GUARD_MESSAGE);
			}
			const title = cleanTitle(params.title, config.maxTitleLength);
			if (!title) {
				throw new Error(
					"title 清洗后为空（空白 / 纯标点 / 引号包裹），无法命名；请换一个有意义的标题文本。",
				);
			}
			pi.setSessionName(title);
			llmDebugLog(`tool renamed to "${title}"`);
			return {
				content: [{ type: "text", text: `已命名：${title}` }],
				details: { summary: buildRenameSessionSummary({ title }) },
			};
		},

		renderResult(result: unknown, options: { expanded: boolean }, theme: Theme) {
			return renderRenameSessionResult(result, options, theme);
		},
	});
}

/**
 * 合并包（@zhushanwen/pi-session）子开关投影：manual = 手动改名面（/auto-rename 命令 +
 * agent-tool 模式 rename_session 工具），autoTitle = 自动标题面（turn_end / message_end
 * 自动命名）。两者缺省全开（直接调用工厂的既有测试与独立使用形态行为不变）。
 */
export type RenameSessionFeatureSwitches = {
	manual: boolean;
	autoTitle: boolean;
};

/**
 * pi-session 改名子工厂（原 @zhushanwen/pi-rename-session）。
 * 三种触发模式（默认 first-stop）共用同一写入管道（callRenameLLM → 防覆盖重查 →
 * setSessionName）：
 * - first-stop（默认）：首个成功 round 末触发（turn_end 入口，现状行为）
 * - first-prompt：首条 user 消息发出即触发（message_end 入口，不等回复，标题只基于 prompt）
 * - agent-tool：不自动生成；load 时注册 rename_session 工具由 agent 在对话中自主改名
 *
 * 子开关（W5）：
 * - `manual:false` → 不注册 /auto-rename 命令与 rename_session 工具
 * - `autoTitle:false` → 不注册 turn_end / message_end 自动命名 handler
 * 两者全关时工厂直接返回（不接日志通道）。
 */
export default function renameSessionExtension(
	pi: ExtensionAPI,
	switches: Partial<RenameSessionFeatureSwitches> = {},
): void {
	const manual = switches.manual ?? true;
	const autoTitle = switches.autoTitle ?? true;
	if (!manual && !autoTitle) return;

	// 日志通道注入（extension-logger 两阶段初始化：工厂拿 pi → setPiHandle，最早期调用）。
	// 不注入则 logger.warn/error 只有文件日志通道（TAIJI_AGENT_DEBUG=1），appendEntry
	// （session entry，README「debug 证据链」的 E2E 断言数据源）不生效。
	setPiHandle(pi);

	// 惯性组合提示（评审 N-4）：manual=false 不注册 rename_session 工具，autoTitle=true
	// 注册的自动命名 handler 在 agent-tool 模式下按 mode 跳过——设置页显示 agent-tool
	// 模式但零改名通道且无任何反馈，load 期 warn 一次留痕（工厂每次进程只执行一次，
	// appendEntry 持久化可归因）。manual=false × autoTitle=false 的显式全关不提示
	// （已上方 return，显式全关无歧义）。
	if (!manual && autoTitle && loadRenameConfig().mode === "agent-tool") {
		logger.warn(
			"rename-session inert combo: no rename channel in this host (manual=false skips the rename_session tool registration; mode=agent-tool skips auto-rename handlers). Recover: enable the rename switch, or switch mode back to first-stop/first-prompt.",
			{ manual, autoTitle, mode: "agent-tool" },
		);
	}

	if (manual) {
		registerAutoRenameCommand(pi);

		// 工具注册点（求值时点边界）：只在 extension load 时求值一次——pi 无 unregisterTool，
		// 切 mode 后已存活 session 的工具清单不回溯（切到 agent-tool 当前 session 无工具、切走则
		// 工具残留），残留工具由 execute 内 live mode 检查兜底（RENAME_TOOL_MODE_GUARD_MESSAGE）。
		if (loadRenameConfig().mode === "agent-tool") {
			registerRenameSessionTool(pi);
		}
	}

	if (!autoTitle) return;

	// message_end 入口（first-prompt 模式）：首条 user 消息发出即命名，不等回复完成。
	pi.on("message_end", async (event: MessageEndLikeEvent, ctx: ExtensionContext) => {
		// handler 侧 debug 日志（C3 同款契约）：firstPrompt 前缀区分触发入口（与 turn_end 路径
		// 共享 skip: name exists / renamed to 契约文案，harness 断言可归因到本入口）
		const debugLog = (message: string): void => {
			llmDebugLog(`firstPrompt ${message}`);
		};
		try {
			// 1. role 过滤：assistant / toolResult 的 message_end 不是 prompt 信号
			if (event.message.role !== "user") return;

			// 2. 开关检查（loadRenameConfig：flag 文件 live 覆盖 + config.enabled 回落，见 pure.ts [COMPAT] 契约）
			const config = loadRenameConfig();
			if (!config.enabled) return;

			// 3. mode 分派（事件路径 live 读：GUI 切 mode 对活跃 session 的自动命名即时生效——
			//    first-stop / agent-tool 模式下本入口静默返回，V10 A 段「切走即停」）
			if (config.mode !== "first-prompt") {
				debugLog(`skip: mode=${config.mode}`);
				return;
			}

			// 4. 排除 subagent 子进程 session（检查链复用，C-ext-21 覆盖范围含本新入口）
			if (isSubagentSession(ctx.sessionManager.getSessionDir())) return;

			// 5. 首条 user 判定：extension handler 先于本条 message 的 entries append 执行
			//    （探针 P1 实测：user message_end 时 getEntries() 的 user 计数为 0，assistant
			//    message_end 时已变 1），计数 === 0 ⇔ 本条即 session 首条 user——steering/follow-up
			//    队列消息到达时首条已入 entries（计数 ≥1），天然不重复触发
			const userCount = countUserMessages(ctx.sessionManager.getEntries());
			if (userCount !== 0) {
				debugLog(`skip: userCount=${userCount}`);
				return;
			}

			// 6. prompt 文本从 event 载荷取（entries 此时不含本条，只能从载荷取；探针 P1 实测
			//    content 为 text blocks 数组，extractMessageText → joinTextBlocks 拼出完整 prompt）
			const promptText = extractMessageText(event.message);
			if (promptText === "") {
				debugLog("skip: empty prompt");
				return;
			}

			// 7. fire-and-forget（同 turn_end 契约）：handler 立即 resolve，LLM 调用与 setSessionName
			//    在后台异步完成。finalMessage 传空 content——first-prompt 语义即「不等回复」，
			//    finalText 为空串走 buildTitleMessages 两条降级（标题只基于 prompt）。
			//    重复触发由步 5 计数拦截（pi 事件链 emit await 先于 append，第二条 user 到达
			//    时首条已入 entries，计数 ≥1）；旧 firstPromptInFlight 在途标志已删——pi 单进程
			//    事件模型下「首条未 append 且第二条 message_end 已到」不可达。
			void landTitle(pi, ctx, config, { content: [] }, { debugLog, promptText });
			// rename 是 best-effort，任何 LLM 失败（网络/提取/auth/model 不可用）都静默跳过保留原 label，
			// 不进 session history。
		} catch (e) {
			// best-effort 降级：message_end handler 同步部分（检查判定）抛错时记录但不阻断
			// 事件链——rename 是非关键副作用，任何失败不得干扰主对话。
			logger.error("failed", { error: String(e) });
		}
	});

	// turn_end 入口（first-stop 模式，现状行为）：首个成功 round 末触发。
	pi.on("turn_end", async (event: TurnEndLikeEvent, ctx: ExtensionContext) => {
		// handler 侧 debug 日志（C3）：skip 文案 + t=<ISO> + turnIndex=<n>
		// （turnIndex 只在此侧输出——该字段只在 handler 作用域可达，不为日志字段扩 callRenameLLM 签名；
		// 复用 llm.ts 的 debugLog，前缀 turnIndex 后输出格式与旧实现逐字节一致）
		const debugLog = (message: string): void => {
			llmDebugLog(`turnIndex=${event.turnIndex} ${message}`);
		};
		try {
			// 1. 开关检查（loadRenameConfig：flag 文件 live 覆盖 + config.enabled 回落，见 pure.ts [COMPAT] 契约）
			const config = loadRenameConfig();
			if (!config.enabled) return;

			// 2. mode 分派（事件路径 live 读）：first-stop 才走 turn_end 自动命名——
			//    first-prompt / agent-tool 模式下本入口静默返回（V10 A 段「切走即停」；
			//    切回 first-stop 后 live 恢复分派，但已跑过成功 round 的 session 受一次性窗口约束）
			if (config.mode !== "first-stop") {
				debugLog(`skip: mode=${config.mode}`);
				return;
			}

			// 3. 排除 subagent 子进程 session（子 session 是临时产物，rename 产生噪音）
			if (isSubagentSession(ctx.sessionManager.getSessionDir())) return;

			// 4. O(1) 快速路径：turn_end 每个 iteration 发一次，只有 stopReason==='stop' 的
			// 最终 turn 才触发（过滤 toolUse 中间轮与 error/aborted/length 异常轮）
			if (event.message.stopReason !== "stop") {
				debugLog(`skip: stopReason=${event.message.stopReason}`);
				return;
			}

			// 5. 首 turn 判定：成功（stop）assistant 回复数 === 1。触发时刻的 turn_end 必然是
			// round 的最终 turn，其 event.message 即最终 assistant message（final text 零遍历可得）
			const entries = ctx.sessionManager.getEntries();
			const successCount = countSuccessfulAssistantReplies(entries);
			if (successCount !== 1) {
				debugLog(`skip: count=${successCount}`);
				return;
			}

			// 6. LLM 生成标题并写入。pi 运行时的事件链是 await 的（runner.emit → await handler），
			// 若 await callRenameLLM 会阻塞 agent 进入下一次迭代。这里用 detached promise 脱离 await 链，
			// 真正实现 fire-and-forget：handler 立即 resolve，LLM 调用与 setSessionName 在后台异步完成。
			// 写入管道（起 LLM → 防覆盖重查 → setSessionName → renamed to 日志）见 landing.ts：
			// 与 first-prompt 入口共用同一段，usage 记录回调 / skip / renamed to 契约由该处单点保证
			void landTitle(pi, ctx, config, event.message, { debugLog });
			// rename 是 best-effort，任何 LLM 失败（网络/提取/auth/model 不可用）都静默跳过保留原 label，
			// 不进 session history。
		} catch (e) {
			// best-effort 降级：turn_end handler 同步部分（开关/subagent/判定）抛错时记录但不阻断
			// agent 循环——rename 是非关键副作用，任何失败不得干扰主对话。
			logger.error("failed", { error: String(e) });
		}
	});
}
