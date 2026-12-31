// src/index.ts
//
// @zhushanwen/pi-ext-kit/guards —— pi 运行环境检查共享库（不是 Pi extension，零依赖纯函数，
// 无 pi SDK peerDep——供任意 @zhushanwen/pi-* 包与子代理核心消费）。
//
// 背景与设计依据：docs/architecture/file-lock-unification-and-reaper-sink.md §2.2 P3 / §3.2 D3。
// pi 的 extension 缓存按 cwd 失效：switch_session 时 cwd 不变则 factory 被二次调用且
// handler 累积注册——session_start handler 的真实派发语义是「每 session × factory
// 调用次数」，不是「每 session 一次」。handler 体内的跨 session 副作用操作（写非本
// session 的文件 / 注册定时器 watcher / 扫描目录 / 进程操作）因此会被双跑（2026-09-01
// reaper 双跑即此形态）。本包把这类「pi 运行环境隐式坑」的检查集中一处，业务
// extension 引入即用，防线不再散落各包内联。

import { existsSync } from "node:fs";
import { join } from "node:path";

/** 一次执行的结果记录：只缓存成功结果；失败（同步抛错 / Promise rejection）不缓存，下次调用可重试。 */
interface GuardExecutionRecord {
	readonly value: unknown;
}

// 「按进程去重」的物理载体 = 模块级 Map。有效前提：同一进程内模块级状态跨 factory
// 二调持久——pi extension 缓存按 cwd 失效时 factory 重跑，但 jiti/Node 模块缓存同图
// 共享、模块 top-level 不重执行（handler 累积注册正是同一机制的另一面），故 Map 在
// 二调之间存活，去重成立。
const executions = new Map<string, GuardExecutionRecord>();

/**
 * 进程内按 key 去重地执行 fn：同一 key 至多执行一次**成功**，后续调用重放首次成功结果。
 *
 * 语义细节（设计 §3.2 D3 检查粒度段 + §3.3 D3 检查语义；失败语义按加固审查裁决修订
 * ——「恢复幂等，下次启动重试」承诺优先，见下方失败段）：
 *
 * - **结果缓存形态（非跳过）**：首次调用执行 fn 并缓存结果；后续同 key 调用不执行
 *   fn，返回首次的返回值——原样重放：对象返回严格同一引用（toBe 级，非重新求值）；
 *   fn 返回 Promise 时重放同一实例。
 * - **失败不缓存、可重试**：fn 同步抛错原样上抛（检查不捕获、不包装）且**不写缓存**；
 *   fn 返回的 Promise rejection 落定后释放 key（仅释放本条失败记录，期间同 key 重试
 *   成功的新记录不受影响）——下次同 key 调用重新执行 fn。检查不自动重试，重试节奏
 *   由调用方决定（宿主的其他触发点承接，如下一个 session_start）。代价（有意接受）：
 *   首次失败到重试成功之间，factory 二调的双跑窗口重新打开——重试的是**失败过**的
 *   操作，成功即缓存、窗口随即关闭；对幂等的进程级维护（recoverCrashedRuns「恢复
 *   幂等，下次启动重试」、配置迁移、索引重建等）这正是期望行为。验收条款「fn 抛错
 *   不阻断后续 handler」的准确语义仍是**检查不吞 fn 的错误**（调用方 catch 检查调用
 *   即可继续 handler 后续逻辑，先例：base-tool-enhance runSessionStartMaintenance
 *   的 try/catch 形态）。
 * - **粒度边界**：只包「跨 session 副作用操作」（进程级全局维护类，正确频率就是每
 *   进程至多一次）。session 级幂等操作（如 pending 对账——读当前 session 的 entries
 *   与 registry，appendEntry 幂等）必须保持每 session_start 执行，不要挂本检查；需要
 *   「每 session 一次」语义的 handler 属另一设计，本包明确不提供。
 * - **key 是进程内全局命名空间**：跨包共享一个 Map，调用方须用「包名:操作名」前缀
 *   （如 "base-tool-enhance:reap"）避免撞 key。
 *
 * @param key 去重键（进程内全局，建议带包名前缀）
 * @param fn 无参函数——首次调用时求值一次（直到成功），后续调用不再执行；需要上下文
 *   （pi/ctx）的调用方在闭包里捕获，被闭包捕获的是首次调用处的值（这正是「每进程
 *   至多一次成功」的字面语义）
 * @returns 首次执行的返回值（后续调用重放同一结果；async fn 重放同一 Promise 实例）
 */
export function oncePerProcess<T>(key: string, fn: () => T): T {
	const hit = executions.get(key);
	if (hit !== undefined) {
		// 同 key 的值由首次调用的泛型参数化记录，模块级 Map 无法按 key 参数化类型，
		// 断言仅收窄回该泛型（构造点与重放点同函数，无跨来源混装）。
		return hit.value as T;
	}
	const result = fn();
	// 只缓存成功结果：同步抛错不经过本行（原样上抛 + 无缓存，下次调用可重试）；
	// Promise 的 rejection 在落定后经下方 handler 释放 key（同样可重试）。
	executions.set(key, { value: result });
	if (isPromiseLike(result)) {
		// 内部挂 rejection 释放 handler（同时消除本条 rejection 的 unhandled 面——
		// 调用方是否自行接 rejection 均安全）。仅当缓存里仍是本条失败记录时删除：
		// rejection 落定前同 key 已被重试成功覆盖的场景不误删新记录。
		void Promise.resolve(result).catch(() => {
			const record = executions.get(key);
			if (record !== undefined && record.value === result) executions.delete(key);
		});
	}
	return result;
}

/**
 * 测试专用：清空 oncePerProcess 的进程级检查 Map。供静态 import 形态的测试重置
 * 去重状态（无 resetModules 重建模块图时的等价手段）；生产代码禁止调用。
 */
export function _resetOncePerProcessForTest(): void {
	executions.clear();
}

/**
 * 从任意 thrown 值提取可读的错误信息字符串：Error → `.message`，其它 → `String(value)`。
 *
 * 收敛各 extension 包散落的 `e instanceof Error ? e.message : String(e)` 样板
 * （与 core/renderer/runtime/subagent-core/electron 各自持有的同名 helper 同实现——
 * 本包是 extensions 体系的共享归宿，业务包不再各自内联）。
 */
export function toErrorMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/**
 * 判断 value 是否为非 null、非数组的 object（`Record` 语义本义：可按字符串键安全取值）。
 *
 * canonical 来自 ext-simplify-17 D3（排数组严版，设计文档
 * docs/architecture/ext-simplify-17-shared-extraction.md §3.1）。
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 判断 err 是否为 Node fs 的 ENOENT 错误（`Error` 实例且 `code === "ENOENT"`）。
 *
 * canonical 来自 ext-simplify-17 D2（scheduler 严版，`"code" in err` 收窄避免
 * `as Record` 强转——taste/no-unsafe-cast）。
 */
export function isEnoentError(err: unknown): boolean {
	return err instanceof Error && "code" in err && err.code === "ENOENT";
}

/**
 * 判断 error 是否为带指定 errno code 的 Node 系统调用错误（`Error` 实例且
 * `code === 期望值`）。
 *
 * 与 isEnoentError 同一收窄纪律（`"code" in err` 零断言——taste/no-unsafe-cast），
 * code 参数化：isEnoentError = code 固定为 "ENOENT" 的特化形态。非 Error 对象即使带
 * 同名 code 也 false（与 isEnoentError 的严版口径一致——Node fs 抛错恒为 Error 实例）。
 */
export function isErrnoWithCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

// ── subagent 进程判据（isSubagentProcess，ext-simplify-17 D4）────────────
//
// 背景：extension 需要知道「当前 pi 进程是否引擎链上的 subagent 子进程」来决定降级
// （base-tool-enhance background 降级——bte background 生命周期设计的 D14 项，
// commit 8599abd0c，该设计未在现行 docs 留档 / smart-context R6 不注册工具，
// 规则定义见 smart-context src/index.ts R 规则族注释）。判据锚
// TAIJI_AGENT_SUBAGENT=1——subagent-engine-sdk env.ts 的 buildEngineChildEnv 对每个引擎
// 子进程恒注入（L0 层最后写入），再经引擎内二次 spawn（buildOutboundChildEnv 全量
// 继承）传到 subagent 内的 bash。旧判据（PI_SUBAGENT_MAIN_SESSION_ID /
// PI_SUBAGENT_SELF_SUBAGENT_ID 两键）在引擎协议化后已无写入方（20260914 探针证实，
// 报告 .tmp/dev-flow/ext-simplify-17-d4-probe.md），判据失效态由 D4 重锚收敛于此。

/** subagent 进程标记 env 键（引擎 spawn 链恒注入 "1"，subagent-engine-sdk env.ts L0）。 */
export const SUBAGENT_MARKER_ENV = "TAIJI_AGENT_SUBAGENT";

/**
 * 判断当前进程是否引擎链上的 subagent 子进程。
 *
 * 判据 = `env[SUBAGENT_MARKER_ENV] === "1"`（canonical 来自 ext-simplify-17 D4，
 * 设计文档 docs/architecture/ext-simplify-17-shared-extraction.md §3.1）。口径
 * 「宁缺勿污」：只有引擎 spawn 链上的真 subagent 才命中——人工 export 旧
 * PI_SUBAGENT_MAIN_SESSION_ID / PI_SUBAGENT_SELF_SUBAGENT_ID 身份键不再算（两键现
 * 无写入方，见分节注释）。
 *
 * @param env env 快照；缺省读 process.env，显式传入即与宿主进程环境完全隔离（测试注入用）
 */
export function isSubagentProcess(
	env: Record<string, string | undefined> = process.env,
): boolean {
	return env[SUBAGENT_MARKER_ENV] === "1";
}

// ── taiji GUI 宿主判据（isTaijiGuiHost，dmg-r1-7 跨包收敛）──────────────
//
// 背景：taiji runtime 对托管 pi 恒注入 TAIJI_AGENT_EXT_LOG=1（恒注入点
// packages/pi-rpc/src/env.ts 的 outboundExtras；名义语义是扩展日志开关，
// extension-logger 见之落盘 INFO），独立 pi 无此信号。env 只证明 taiji runtime
// 在上游，宿主没有 marker 路由的形态（TUI / json / print）select 会落终端 UI——
// 完整谓词必须再收紧 ctx.mode === "rpc"；单查 env 会在 env 泄漏到独立 pi 时误入
// select 挂起（禁超时探测，对齐时间平抑红线：不做「挂起后超时回退」类时间窗兜底）。
//
// [双语义耦合登记，SSOT 随谓词收敛单点化于此] 本 env 名义语义是扩展日志开关，
// 本谓词是第二消费方（宿主分流）——若日志开关走向可配置（值不再是恒 '1'），全部
// 宿主分流同帧静默失效，届时必须拆专用宿主信号 env 并纳入恒注入，不得沿用本名；
// 拆分时消费方（plan state.ts / canvas host.ts 的 re-export 调用点）一并随迁移。
//
// 收敛历史：plan 包内三处 `isTaijiHost() && ctx.mode === "rpc"` 复写先收敛为
// plan state.ts 单点（D-B1-7），canvas host.ts 此前持独立实现、一致性靠两侧注释
// 互指维持（dmg-r1-7 判其为无机器检查的双实现）——现整体收敛于本包，两包改
// re-export，一致性由构造保证。

/** taiji GUI 宿主判定 env 键（taiji runtime 恒注入 "1"；名义语义 = 扩展日志开关，见分节双语义耦合登记）。 */
export const TAIJI_GUI_HOST_ENV = "TAIJI_AGENT_EXT_LOG";

/**
 * taiji runtime 宿主 env 信号（isTaijiGuiHost 的 env 腿）：`TAIJI_GUI_HOST_ENV`
 * 严格等值 "1" 判定。每次调用时读（不可模块加载时缓存——测试与运行中 env 都可能
 * 变化）。
 */
export function isTaijiHost(): boolean {
	return process.env[TAIJI_GUI_HOST_ENV] === "1";
}

/** 宿主形态判别的最小结构面（pi ExtensionContext 的 mode 字段结构化投影——零 pi SDK 依赖）。 */
// oe-exempt:20261016:framework:宿主形态判别的数据形状契约（pi ctx 的结构化投影，非抽象接口单实现）
export interface GuiHostContextLike {
	mode: string;
}

/**
 * taiji GUI 宿主完整谓词：env 信号 + rpc 模式（marker select 只在 rpc 宿主有路由）。
 * 消费方 = plan 的 submit-review marker select / complete 执行方式 form / E3 恢复
 * 分流（state.ts re-export）与 canvas 六工具的 select 前置门（host.ts re-export）。
 */
export function isTaijiGuiHost(ctx: GuiHostContextLike): boolean {
	return isTaijiHost() && ctx.mode === "rpc";
}

// ── stale ctx 检查（guardStaleCtx，崩溃韧性 D1）────────────────────────
//
// 背景：pi 的 extension API
// 对象（pi / ctx）在 session 替换（newSession/fork/switchSession/reload）后被 runner
// 标记 stale，再调用其方法会**同步抛错**（loader.js/runner.js 的 assertActive，错误文案
// 含 STALE_CTX_MARKER）。跨 session 生命周期存活的异步回调（compact 的 onComplete/onError、
// timer tick、延迟回调）在该窗口触碰 pi/ctx = pi 进程被无人接的同步 throw 炸死（9/3 E1
// 实锤：smart-context compact onError → sendUserMessage → assertActive → exit 1）。
// GUI 的每次切 session/新建/重载都在制造失效窗口——这是「pi 单独用不崩、套 GUI 就崩」
// 的核心机制差异。本检查把 scheduler 已验证的防御范式（代际前置检查 + catch 文案
// 分诊）泛化成共享原语，接入方不再各自内联。

/**
 * pi ExtensionRunner 在 session 替换后标记 stale ctx 的错误文案片段。
 *
 * pi 语义断言（语义登记 docs/pi-semantics.json PS-30，verifiedWith 以该登记为准：
 * runner.js `invalidate()` 默认 message + `assertActive()`
 * `throw new Error(this.staleMessage)`；
 * 探针：extensions/shared/ext-kit/src/guards/__tests__/pi-semantics-stale-ctx-wording.test.ts），
 * 随 C-proc-08 pi 版本门禁自动重验。文案变更时检查退化为「全部上抛」（回到现状崩溃链路，
 * 有 pi-crash log 取证，不更危险），门禁报红提示更新分诊词。
 */
export const STALE_CTX_MARKER = "stale after session replacement";

/** guardStaleCtx 的可选项。全部可选——最简接入 = 只传 fn（纯文案兜底分诊）。 */
export interface GuardStaleCtxOptions {
	/** 观测标签（默认降级日志的前缀，建议 "包名:场景" 形态）。 */
	label?: string;
	/**
	 * 前置代际检查（主判）：返回 true 表示本回调所属的 session 已被替换，
	 * 检查完全不执行 fn、直接走 stale 降级。调用方注入，同 scheduler 的模块级代数
	 * 计数器模式（session_start 递增模块级代数，旧代闭包捕获值 < 模块值即 stale）。
	 * 缺省（不注入）恒视为非 stale——前置检查关闭，完全依赖错误文案兜底分诊
	 * （D1 降级语义声明：无代际计数器的接入方合法形态，文案由 PS-30 门禁检查）。
	 */
	isCtxStale?: () => boolean;
	/**
	 * stale 降级通知（静默降级的观测点）：前置检查命中时无参调用；fn 抛错被分诊为
	 * stale 时以捕获的错误为参调用。缺省 = 仅 TAIJI_AGENT_DEBUG=1 时写一行 stderr
	 * debug（本包零依赖、无 pi handle，不能走 extension-logger；需要落盘日志的
	 * 接入方传入自己的 debugLog/logger.warn）。
	 */
	onStale?: (error?: unknown) => void;
}

/** PromiseLike 判定（in 收窄，无 cast）：检查据此为 async fn 的 rejection 挂同一分诊。 */
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		"then" in value &&
		typeof value.then === "function"
	);
}

/** 缺省降级通知：TAIJI_AGENT_DEBUG=1 时 stderr 一行（对齐 extensions 包 TAIJI_AGENT_DEBUG 惯例）。 */
function defaultOnStale(label: string, error?: unknown): void {
	if (process.env.TAIJI_AGENT_DEBUG !== "1") return;
	const detail =
		error === undefined
			? "generation check (isCtxStale)"
			: error instanceof Error
				? error.message
				: String(error);
	const prefix = label === "" ? "" : ` (${label})`;
	process.stderr.write(`[ext-guards] stale ctx degraded${prefix}: ${detail}\n`);
}

/**
 * 包裹「跨 session 生命周期存活的异步回调」：stale ctx 错误静默降级，非 stale 错误
 * 原样上抛（检查不吞真实 bug）。消灭 E1 型崩溃源（crash-resilience D1）。
 *
 * 语义三段（与 scheduler 范式逐条对应，scheduler/runtime.ts startScheduler 是迁移先例）：
 *
 * 1. **前置代际检查（主判）**：`opts.isCtxStale?.()` 为 true → 不执行 fn
 *    （完全不触碰捕获的 stale pi/ctx）、调 `opts.onStale?.()`（无参）、返回 undefined。
 * 2. **fn 同步执行 + 同步抛错分诊（catch 分诊的同步侧）**：错误文案含
 *    `STALE_CTX_MARKER`（或抛错后 isCtxStale 翻转）→ 调 `opts.onStale?.(error)`、
 *    返回 undefined；**非 stale 类错误原样上抛**——检查不吞真实 bug（上抛的崩溃链路
 *    与 E1 相同，有 pi-crash log 取证 + 错误规格表走 T4 恢复链路）。
 * 3. **Promise 透传分诊（catch 分诊的异步侧）**：fn 返回 Promise 时检查对 rejection
 *    挂同一分诊——stale → resolve 为 undefined，非 stale → 原样 reject 给调用方的
 *    `.catch`。返回的是新 Promise 实例（原实例的 rejection 已被检查接管，调用方不得
 *    再对原实例挂 then/catch，否则非 stale 错误会走原实例 rejection）。
 *
 * 分诊谓词 = `isCtxStale?.() || message.includes(STALE_CTX_MARKER)`，与 scheduler
 * 迁移前字面一致：代际为主判（不依赖 pi 文案），文案为兜底（覆盖 reload 产生全新
 * 模块环境后旧闭包代数冻结、isCtxStale 恒 false 的盲区）。
 *
 * @param fn 无参回调（闭包捕获业务所需的 pi/ctx——被捕获的是注册时的引用，这正是
 *   stale 风险的来源，也是检查存在的理由）
 * @returns fn 的返回值；stale 降级路径返回 undefined（前置检查命中时 fn 未执行、无
 *   Promise 可言，故 async 重载的返回类型是 `Promise<R | undefined> | undefined`——
 *   前置命中即 undefined）。fire-and-forget 调用方直接 `void`；需要接非 stale 错误的
 *   调用方（scheduler tick 形态）用 `?.catch`——前置命中返回 undefined 时无 rejection
 *   可接（retireStaleTimer 已由 onStale 执行），非 stale rejection 才会流到 `.catch`。
 *
 * @example fire-and-forget 回调（smart-context compact onError）
 * ```ts
 * onError: (err) => guardStaleCtx(() => pi.sendUserMessage(...), { label: "smart-context:compact" })
 * ```
 * @example timer tick（scheduler 迁移形态：非 stale 错误外层 warn 不终止调度）
 * ```ts
 * void guardStaleCtx(() => this.tickScheduler(), { isCtxStale, onStale: () => this.retireStaleTimer() })
 *   ?.catch((err) => logger.warn("tick error", { error: toErrorMessage(err) }));
 * ```
 */
export function guardStaleCtx<R>(
	fn: () => Promise<R>,
	opts?: GuardStaleCtxOptions,
): Promise<R | undefined> | undefined;
export function guardStaleCtx<R>(fn: () => R, opts?: GuardStaleCtxOptions): R | undefined;
export function guardStaleCtx(fn: () => unknown, opts?: GuardStaleCtxOptions): unknown {
	const label = opts?.label ?? "";
	const isCtxStale = opts?.isCtxStale;
	const onStale = opts?.onStale;
	const isStale = (): boolean => isCtxStale?.() ?? false;
	// 与 scheduler 迁移前字面一致的分诊谓词：代际主判 || 文案兜底
	const triage = (error: unknown): boolean =>
		isStale() || toErrorMessage(error).includes(STALE_CTX_MARKER);
	const reportStale = (error?: unknown): void => {
		if (onStale !== undefined) {
			// 前置命中（无捕获错误）无参调用；文案分诊命中携带错误——保持 JSDoc 契约
			if (error === undefined) onStale();
			else onStale(error);
		} else {
			defaultOnStale(label, error);
		}
	};

	// 1. 前置代际检查：stale 则完全不触碰捕获的 pi/ctx（P-guard-holds 的检查第一道）
	if (isStale()) {
		reportStale();
		return undefined;
	}

	// 2. fn 同步执行 + 同步抛错分诊
	let result: unknown;
	try {
		result = fn();
	} catch (error) {
		if (triage(error)) {
			reportStale(error);
			return undefined;
		}
		throw error;
	}

	// 3. async fn：rejection 走同一分诊（stale → resolve undefined；非 stale → 原样 reject）
	if (isPromiseLike(result)) {
		return result.then(undefined, (error: unknown) => {
			if (triage(error)) {
				reportStale(error);
				return undefined;
			}
			throw error;
		});
	}
	return result;
}

// ── staged 扩展资源根 env（EXTENSIONS_ROOT_ENV，Pi-Bolt AOT 资源 override）────────
//
// 背景：Pi-Bolt 扩展级 AOT 把 import.meta.url / __dirname 烘焙为构建时路径，编译后的
// 扩展在运行时无法再从自身模块位置推导资源目录（wasm / templates / bin 脚本 / 内置
// workflows 等）。taiji 宿主对编译后的扩展注入本 env（指向 staged 扩展 scope 根，
// 如 …/extensions/@zhushanwen），扩展优先从该根解析自身资源；env 缺失（独立 pi /
// 源码形态）回退现有路径逻辑——消费方一律「env 命中优先，缺失保持现路径」，本包
// 只提供读取与包目录拼接的单一实现。

/** staged 扩展 scope 根 env 键（taiji runtime 对编译后扩展注入；Pi-Bolt AOT 场景）。 */
export const EXTENSIONS_ROOT_ENV = "TAIJI_EXTENSIONS_ROOT";

/**
 * 读取 staged 扩展 scope 根：env 值 trim 后非空才返回（缺失 / 空白 → undefined）。
 * 每次调用现读 process.env（运行中 env 与测试注入都可能变化，不缓存）。
 */
export function getExtensionsRootEnv(): string | undefined {
	const raw = process.env[EXTENSIONS_ROOT_ENV];
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	return trimmed === "" ? undefined : trimmed;
}

/**
 * env scope 根下的扩展包目录（join(root, packageName)，目录存在才返回）。
 *
 * @param packageName scope 内包名（不含 @scope 前缀，如 "pi-plan"）。
 * @returns 包目录绝对路径；env 缺失或目录不存在 → undefined（消费方回退现路径逻辑）。
 */
export function extensionPackageDirFromEnv(packageName: string): string | undefined {
	const root = getExtensionsRootEnv();
	if (root === undefined) return undefined;
	const dir = join(root, packageName);
	return existsSync(dir) ? dir : undefined;
}
