// src/index.ts
import { Box, Text, TruncatedText, truncateToWidth } from "@earendil-works/pi-tui";
import type { AgentToolResult, AgentToolUpdateCallback, ExtensionAPI, ExtensionContext, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { type Static } from "typebox";
import {
	type AskUserAnswers,
	getAskUserAnswer,
	getAskUserOther,
	isFormAnswers,
	isNoAskActive,
	NO_ASK_INTERCEPT_GUIDANCE,
	NO_ASK_INTERCEPT_TEXT,
	type UiFormInteractResult,
	uiFormInteract,
} from "@zhushanwen/extension-protocol";
import { ChannelRpcError, callHostBridgeOrFallback } from "@zhushanwen/extension-protocol/host-bridge";
import { toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";

import { createAskUserChannelHandler } from "./channel-handler";
import { internalToFormQuestions } from "./form-adapter";
import { registerAskUserChannelHandler } from "./channel-registry-register";
import { AskUserComponent } from "./component";
import { answerValueText } from "./submit-view";
import {
	type AnswerValue,
	type AskUserDetails,
	buildAskUserSummary,
	HEADER_MAX_CHARS,
	InputSchema,
	type Option,
	type Question,
	type Result,
	type ThemeLike,
} from "./types";
import { validateInput } from "./validate";

/**
 * execute 的返回形状：复用 SDK AgentToolResult<AskUserDetails>。
 * 错误语义（pi-agent-core 1.0.0 已核验）：execute throw → agent-loop catch 置
 * isError:true（agent-loop.js:581-588）；返回值 isError:true 也被尊重（同文件 :579
 * `isError: result.isError === true`，0.84.4 时返回值会被丢弃）。本工具取消（用户
 * 取消 / abort）不是错误，cancelled result 不带 isError，两版语义下均为正常返回。
 */
type ExecuteResult = AgentToolResult<AskUserDetails>;

/**
 * 禁用 ask_user 工具（headless / RPC 通道不可用时调用，防 LLM 反复重试）。
 *
 * 快照式（D4 tool-declaration-slimming 修订）：基底 = 当前激活集（getActiveTools），
 * 排除 ask_user 的动作叠加其上——不点任何原本未激活的工具。pi 语义
 * （setActiveTools 点名即声明给模型，agent-session _applyToolLoadout 只滤 hidden）：
 * 若按 getAllTools() 全量点名，defer 名单与未 opt-in 的 tool_search（实装
 * model-only 档 + defaultActive:false 注册）会被点名激活，击穿「未开启 tool_search
 * 时这些工具对模型不可见」的前提。
 */
function disableAskUser(pi: ExtensionAPI): void {
	pi.setActiveTools(pi.getActiveTools().filter((n: string) => n !== "ask_user"));
}

/** 构造 cancelled 结果（用户取消 / abort 共用；错误路径已改为 throw，不走此函数）。
 *  cancelled 同样携带 summary——「问过了」是事实，GUI ToolRow 收起态照样可显示。 */
function cancelledResult(questions: Question[], text: string): ExecuteResult {
	return {
		content: [{ type: "text" as const, text }],
		details: {
			questions,
			answers: {},
			cancelled: true,
			summary: buildAskUserSummary(questions),
		} satisfies Result,
	};
}

/** TUI 模式交互（自定义 Component 实时交互）。 */
async function runTuiInteraction(
	questions: Question[],
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
): Promise<Result | null> {
	return ctx.ui.custom<Result | null>(
		(tui: unknown, theme: unknown, _kb: unknown, done: (r: Result | null) => void) => {
			const comp = new AskUserComponent(
				questions,
				tui as { requestRender(): void },
				theme as ThemeLike,
				done,
			);
			// signal abort 监听（spec FR-10）：走组件 cancel() 复用 _resolved 检查，
			// 避免用户已 submit/cancel 后 signal 才 abort 二次调 done（FR-12 竞态）
			if (signal) {
				signal.addEventListener("abort", () => comp.cancel(), { once: true });
			}
			return comp;
		},
		// 不传 options → inline 渲染（spec FR-3）
	);
}

/**
 * expanded 渲染辅助：展开某问题的全部选项，用 ●/○ 标记是否被选中（spec FR-9）。
 * 选中判定：直接读结构化 AnswerValue.selected（Set 精确匹配，无文本解析）。
 * 返回 TruncatedText 数组供 box.addChild 展开。
 */
function renderExpandedOptions(
	q: Question,
	answer: AnswerValue | undefined,
	theme: ThemeLike,
): TruncatedText[] {
	const selectedSet = new Set(answer?.selected ?? []);
	const mark = (opt: Option): string =>
		selectedSet.has(opt.label)
			? theme.fg("success", "●")
			: theme.fg("dim", "○");
	// 只展开真实选项（不含自动追加的 Other）；Other 文本单独显示
	const out: TruncatedText[] = q.options.map(
		(opt: Option) =>
			new TruncatedText(
				theme.fg("dim", "   ") +
					mark(opt) +
					theme.fg("text", ` ${opt.label}`),
				0,
				0,
			),
	);
	return out;
}

/**
 * 把协议包 AskUserAnswers 转换为 ask-user 内部 Result.answers（结构化 AnswerValue）。
 *
 * 协议格式：key=header/question, 单选=string, 多选=JSON数组, Other=__other
 * ask-user 格式：key=question 全文, value=AnswerValue（selected=label 数组、other=自由文本）
 *
 * 解码直接以内部 Question 调协议包 helper（getAskUserAnswer/getAskUserOther，proto
 * 格式的唯一解码 SSOT）——internal Question 结构上就是 proto 视图（header/question/
 * multiSelect 同名同义），无需再构造一份 AskUserQuestion[] 副本；
 * selected 空 && other 无 → 该问题未答，跳过不写入。
 */
function protoAnswersToResult(
	questions: Question[],
	answers: AskUserAnswers,
): Record<string, AnswerValue> {
	const out: Record<string, AnswerValue> = {};
	for (let i = 0; i < questions.length; i++) {
		const q = questions[i]!;
		const selected = getAskUserAnswer(answers, q);
		const other = getAskUserOther(answers, q) ?? null;

		let selectedArr: string[];
		if (Array.isArray(selected)) {
			// 多选按 question.options 中的定义顺序排序（S#3），
			// 与 TUI 版 submit-view.ts 的 selectedIndices.sort() 语义一致，
			// 确保 RPC 和 TUI 产出相同顺序（"A, C" 而非前端回传顺序的 "C, A"）。
			const orderMap = new Map(q.options.map((o: Option, idx: number) => [o.label, idx]));
			const unknownOrder = q.options.length;
			selectedArr = [...selected].sort((a, b) => {
				const ai = orderMap.get(a) ?? unknownOrder;
				const bi = orderMap.get(b) ?? unknownOrder;
				return ai - bi;
			});
		} else if (selected) {
			selectedArr = [selected];
		} else {
			selectedArr = [];
		}

		// selected 空 && other 无 → 该问题未答，跳过不写入（与 TUI buildResult 一致）
		if (selectedArr.length === 0 && other === null) continue;
		out[q.question] = { selected: selectedArr, other };
	}
	return out;
}

/**
 * RPC 模式（taiji GUI）交互入口。
 *
 * 走 uiFormInteract（统一表单协议：select 通道 + UI_FORM_MARKER），问题经包内归一
 * adapter 转为 FormQuestion 家族（choice 形态），前端 FormOverlay 渲染表单。
 * 回包 FormAnswers 的 choice 部分与旧 AskUserAnswers 逐字兼容（键位规则 D2），
 * 解码复用 getAskUserAnswer/getAskUserOther 零改动。
 * 返回 Result（正常/取消），或抛错（通道契约破坏 / 非 RPC 模式调用了此函数）。
 *
 * 注意：从 ExtensionContext 构造 GuiContext 子集传入，而非直接传 ctx——
 * ExtensionContext.ui.custom 的泛型签名与 GuiContext.ui.custom 不兼容（前者复杂泛型，后者简化签名），
 * 直接传会导致类型不兼容。GuiContext 只需要 mode/hasUI/ui.select，构造最小子集避免签名冲突。
 */
async function runRpcInteraction(
	questions: Question[],
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
): Promise<Result> {
	const formQuestions = internalToFormQuestions(questions);
	// 空 questions 短路（uiFormInteract 同款，两链共用前置）：「用户 Submit 空表单」语义
	//（answers = {} 正常返回）；bridge 链不发空表单帧。
	if (formQuestions.length === 0) {
		return { questions, answers: {}, cancelled: false };
	}
	const guiCtx = {
		mode: ctx.mode,
		hasUI: ctx.hasUI,
		ui: { select: ctx.ui.select.bind(ctx.ui) },
	};
	// 通道失败留痕（select throw / echo 命中）：channel-error 折叠 throw 时透出根因
	let lastChannelLog = "";
	// 通道选路（仅调用前）：Host Bridge READY 且声明 ui-dialog → 直发 ui.form bridge 方法
	//（params = {questions, allowCancel}，runtime 摊平 formQuestions 进帧）；否则旧
	// uiFormInteract（UI_FORM_MARKER select）。已发帧后失败不回退（禁止双发）；signal
	// 透传两链。fallback 闭包保持旧链逐字（channel-error throw / 非 ok 折叠），产出与
	// bridge 同形状 raw：FormAnswers JSON 字符串 | null（取消语义）。
	let raw: unknown;
	try {
		raw = await callHostBridgeOrFallback(
			"ui-dialog",
			"ui.form",
			{ questions: formQuestions, allowCancel: true },
			async (): Promise<string | null> => {
				const interact = await uiFormInteract(guiCtx, formQuestions, {
					signal,
					allowCancel: true,
					log: (msg, detail) => {
						lastChannelLog = detail === undefined ? msg : `${msg} ${JSON.stringify(detail)}`;
					},
				});
				if (!interact.ok) {
					if (interact.reason === "channel-error") {
						// 通道契约破坏：echo 检测命中的旧宿主组合（D7 下三角，message 携带升级指引）
						// 或 select 抛错。throw 而非折叠 cancelled——「明确报错」让用户与 LLM 拿到
						// 恢复动作，误报「用户取消」会诱导 LLM 俊等用户。
						throw new Error(
							interact.message ?? `form channel error${lastChannelLog ? ` (${lastChannelLog})` : ""}`,
						);
					}
					// cancelled / timeout / non-json → 折叠为 raw null（取消语义，与尾段同一出口）
					return null;
				}
				return JSON.stringify(interact.answers);
			},
			{ signal },
		);
	} catch (error) {
		// signal abort（turn abort 级联）→ pi 本地取消帧 reject：旧链 select 同场景
		// resolve undefined → cancelled result（本工具取消不是错误），折叠 raw null 同出口。
		// 非 cancelled 通道错误（method_not_found 等）原样抛——与旧链 channel-error throw
		// 同语义（明确报错带恢复动作，不误报用户取消）。
		if (error instanceof ChannelRpcError && error.code === "cancelled") {
			raw = null;
		} else {
			throw error;
		}
	}
	// 两链统一尾段（同一 FormAnswers 解析契约）：bridge 应答 = renderer 应答原值
	//（FormAnswers JSON 字符串；null = runtime 终结回填取消），折叠与 uiFormInteract 同款
	//（echo 检测不适用 bridge——帧 payload 是结构化对象，无降级回显形态）。
	const interact = parseBridgeFormAnswers(raw);
	if (!interact.ok) {
		// cancelled / timeout / non-json → 用户未作答或回包不可解，与旧 askUserInteract
		// 的 null 语义一致，折叠 cancelled result
		return { questions, answers: {}, cancelled: true };
	}
	return {
		questions,
		answers: protoAnswersToResult(questions, interact.answers),
		cancelled: false,
	};
}

/** bridge ui.form raw 应答 → uiFormInteract 同一判别契约：null = 取消；字符串按
 * FormAnswers JSON 解析（parse 失败 / 形状非法 = non-json，协议版本错配同折叠）。 */
function parseBridgeFormAnswers(raw: unknown): UiFormInteractResult {
	if (typeof raw !== "string") return { ok: false, reason: "cancelled" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { ok: false, reason: "non-json" };
	}
	if (!isFormAnswers(parsed)) return { ok: false, reason: "non-json" };
	return { ok: true, answers: parsed };
}

export default function (pi: ExtensionAPI): void {
	// 注册 ask_user channel handler：把 subagent 子进程的 ask_user 请求透传到主进程 UI。
	//
	// 跨扩展握手协议（PR #85 #M4）：通过 globalThis Symbol.for 约定 slot 形状
	//（CHANNEL_HANDSHAKE_KEY，与 packages/subagent-core/src/execution/assembly/channel-registry-access.ts
	// 用同一字符串 key），不依赖 dynamic import npm 包名（两个扩展都通过
	// ~/.pi/agent/extensions/ symlink 加载，互相之间无法用 npm 包名 import）。
	//
	// 握手流程（registerAskUserChannelHandler 内部完成）：
	//   1. 读 slot；不存在或 version 不兼容 → 建 slot（仅 pending，**永不建 registry**）
	//   2. slot.registry 就绪（承载 packages/subagent-core 的 subagent-workflow 扩展先到）→ 直接调 registry.register
	//   3. slot.registry 未就绪 → handler 入 pending，等 subagent-core flush
	// ask-user 永不创建 registry 实例——canonical registry 仅 packages/subagent-core 创建
	//（execution/ui/ui-channels.ts 的 createUiChannelRegistry）。
	pi.on("session_start", (_event, ctx) => {
		registerAskUserChannelHandler(createAskUserChannelHandler(ctx));
	});

	pi.registerTool({
		name: "ask_user",
		label: "Ask User",
		// tool-declaration-slimming D1 终态：调用信号 + 一个正例 + 结构反例在 description
		// 一处；参数功能语义在 InputSchema 字段说明（types.ts）；promptGuidelines 层删除
		// （原 6 条与 description/schema 逐条重复）。锚词保留清单见 __tests__/prompt-quality.test.ts 头注。
		description: `Ask the user to resolve ambiguity you cannot resolve. Use ONLY when ALL hold: (1) ≥2 reasonable approaches exist, (2) you already gathered context (read/grep) and it is still genuinely ambiguous, (3) picking wrong means redoing real work.

Do NOT use this tool to outsource judgment you should make — if you can form a defensible recommendation from the codebase, proceed and state it. Not for trivia answerable by reading code/docs, simple confirmations (plain text suffices), or free-form input — it returns short selections only.

If you recommend an option, prefix its label with "(Recommended)" and list it first. One question = one decision with mutually exclusive options.

Example:
{"questions":[{"header":"DB","question":"Which database?","context":"Need ACID + JSON columns.","options":[{"label":"(Recommended) Postgres","description":"Mature, strong consistency."},{"label":"SQLite","description":"Zero-ops, embedded."}]},{"header":"Region","question":"Which region?","options":[{"label":"us-east-1","description":"..."},{"label":"eu-west-1","description":"..."}]}]}

Don't:
- Passing options as a string array ("options":["A","B"]) — each option must be {"label","description"}.
- Forgetting header when questions.length > 1.
- Flattening question/header/options to the top level — wrap them in questions:[...].
- Including an "Other" option — it is added automatically.`,
		promptSnippet:
			"Ask the user structured clarifying questions with options — only when you cannot resolve the ambiguity yourself",
		parameters: InputSchema,

		async execute(
			_toolCallId: string,
			params: Static<typeof InputSchema>,
			signal: AbortSignal | undefined,
			_onUpdate: AgentToolUpdateCallback<AskUserDetails> | undefined,
			ctx: ExtensionContext,
		): Promise<ExecuteResult> {
			const questions = params.questions as Question[];

			// 1. 参数校验（spec FR-2）。validateInput 接收宽松 InputQuestion[]：
			// options 可能含 string 误用（schema 已故意放宽以抵达这里的友好文案），
			// validateInput 会先拦截 string options 再跑其余校验。通过后 questions 已是干净 Question[]。
			const validationError = validateInput(questions);
			if (validationError) {
				// 错误路径 throw（W4）：pi 只对 execute throw 置 isError:true，
				// return {isError:true} 会被 agent-loop 丢弃（错误轮被标成功）。
				throw new Error(`Error: ${validationError}`);
			}

			// 1.5 no-ask 全托管拦截（F7/E13）：置位时在校验后、headless 前固定文案正常返回。
			// 形状约束（P2a）：非 throw、非 error 结果——软拦截不进工具报错审计；
			// 不新增 intercepted 字段（E12 删除：折叠态 summary 已承载固定文案）。
			// 激活谓词单源 = extension-protocol isNoAskActive（主进程 slot / 孙进程 env 快照同函数）。
			if (isNoAskActive()) {
				return {
					content: [{ type: "text" as const, text: `${NO_ASK_INTERCEPT_TEXT}\n${NO_ASK_INTERCEPT_GUIDANCE}` }],
					details: {
						questions: [],
						answers: {},
						cancelled: false,
						summary: NO_ASK_INTERCEPT_TEXT,
					} satisfies Result,
				};
			}

			// 2. Headless 检查（spec FR-8）：mode 非 tui 非 rpc = 无交互通道。
			// 先 disableAskUser 收尾（防 LLM 反复重试），再 throw——pi catch 后文案原样进 toolResult。
			if (ctx.mode !== "tui" && ctx.mode !== "rpc") {
				disableAskUser(pi);
				throw new Error(
					"Error: ask_user requires an interactive session. The tool has been disabled for this session. Do not retry — proceed without user input (make a defensible decision and state it) or wait for the user to reconnect.",
				);
			}

			// 3. Signal abort 入口检查（spec FR-10）。
			// abort 是 agent 被外部终止（goal 取消 / context compact / session 切换），
			// 不是用户意图——文案必须区别于 step 5 的用户取消，避免 LLM 俊等用户。
			if (signal?.aborted) {
				return cancelledResult(
					questions,
					"Agent aborted (goal cancelled, context compacted, or session switched). Do not assume an answer; do not retry ask_user — propagate the abort, or wait for new instructions if the decision is still required.",
				);
			}

			// 4. 交互执行：TUI 走 ctx.ui.custom，RPC（taiji GUI）走 uiFormInteract（统一表单协议）。
			// 注意：hasUI 在 TUI 和 RPC 模式都为 true（dialog-capable），不能用于区分——
			// 用 ctx.mode === 'rpc' 判定 GUI 渲染通道。
			const useRpc = ctx.mode === "rpc";
			let result: Result | null;
			try {
				result = useRpc
					? await runRpcInteraction(questions, signal, ctx)
					: await runTuiInteraction(questions, signal, ctx);
			} catch (err) {
				// RPC 通道不可用（真 headless / select 缺失）→ 禁用工具（spec FR-8）。
				// TUI 分支不禁用——custom 抛错通常是组件临时故障，允许 LLM 重试。
				// 禁用收尾先行，再 throw（W4）：pi catch 后文案原样成为 toolResult content。
				const message = toErrorMessage(err);
				if (useRpc) disableAskUser(pi);
				throw new Error(
					useRpc
						? `ask_user failed: ${message}. The tool has been disabled for this session. Do not retry — proceed without user input (make a defensible decision and state it) or wait for the user to reconnect.`
						: `ask_user failed: ${message}. Treat as cancelled — do not assume an answer; retry the call with corrected parameters, or proceed with a defensible decision if the user cannot be reached.`,
				);
			}

			// 5. 取消（null / cancelled）
			if (result === null || result.cancelled) {
				return cancelledResult(
					questions,
					"User cancelled. Do not assume an answer or continue the task — wait for new instructions or re-ask with refined options if the decision is still required.",
				);
			}

			// 6. 正常返回
			const summary = result.questions.map((q: Question) => {
				const av = result!.answers[q.question];
				return `"${q.question}" = "${av ? answerValueText(av) : "(no answer)"}"`;
			});
			return {
				content: [{ type: "text" as const, text: summary.join("\n") }],
				details: { ...result, summary: buildAskUserSummary(result.questions) } satisfies Result,
			};
		},

		renderCall(args: Static<typeof InputSchema>, theme: ThemeLike) {
			// args 来自 LLM 原始入参（options 可能是 string），只读 header/question 不碰 options。
			const questions = (args.questions ?? []) as Question[];
			const topics = questions.map((q) => q.header ?? truncateToWidth(q.question, HEADER_MAX_CHARS)).join(", ");
			return new TruncatedText(
				theme.fg("toolTitle", theme.bold("ask_user ")) + theme.fg("muted", topics),
				0,
				0,
			);
		},

		renderResult(
			result: AgentToolResult<AskUserDetails>,
			options: ToolRenderResultOptions,
			theme: ThemeLike,
		) {
			const details = result.details;
			// 错误路径已全部改 throw（W4）：pi 置 isError:true 后 details 为空对象，
			// 不存在 ErrorDetails 形态——这里 details 要么 undefined 要么 Result
			const d = details as Result | undefined;
			if (!d || d.cancelled) {
				return new Text(theme.fg("warning", "Cancelled"), 0, 0);
			}
			// 折叠态 + 有 summary → 一行摘要（details.summary 约定，见 extension-conventions.md）；
			// 旧 session details 无 summary → 落回原 Box 渲染（读写向后兼容）
			if (options?.expanded === false && typeof d.summary === "string" && d.summary) {
				return new Text(theme.fg("dim", d.summary), 0, 0);
			}
			const box = new Box(0, 0);
			for (const q of d.questions) {
				const header = q.header ?? truncateToWidth(q.question, HEADER_MAX_CHARS);
				const answer = d.answers[q.question];
				const answerText = answer ? answerValueText(answer) : "(no answer)";
				box.addChild(
					new TruncatedText(
						theme.fg("success", "✓ ") +
							theme.fg("accent", `${header}: `) +
							theme.fg("text", answerText),
						0,
						0,
					),
				);
				// options.expanded：展开显示该问题全部选项 + ●/○ 选中标记（spec FR-9）
				if (options?.expanded) {
					for (const child of renderExpandedOptions(q, answer, theme)) box.addChild(child);
				}
			}
			return box;
		},
	});
}
