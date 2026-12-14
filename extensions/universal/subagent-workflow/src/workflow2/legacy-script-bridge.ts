/**
 * legacy 脚本兼容桥（workflow-redesign B 波次；G6 兼容红线的收口件）。
 *
 * 背景：新引擎已删除内建 `registerAskSchemas` 与两字符串 `agent(name, persona).ask()`
 * 签名（用户 T004 附条件批准的删除项），但三条现役仓外产物（`.agents/workflows/` 的
 * `merge.js` / `dev-merge-gates.js` / `pr-lifecycle.js`）顶层仍调
 * `registerAskSchemas(SCHEMA_BY_KEY)` 且大量使用 `agent(name, persona).ask(key, prompt)`
 * 链式——在新引擎上加载即 `ReferenceError` / `TypeError`。引擎保持极简（不回填旧 API），
 * 桥放在扩展侧：装配期对引擎实例做单点包装，legacy 脚本在 `startRun` 前改写为注入 shim
 * 前导的等价源码，新 API 脚本零改动零开销。
 *
 * shim 语义（对齐旧 `.ask()` 直接返回值的契约）：
 * - `registerAskSchemas(table)`：捕获 schema 表（多次调用合并）。
 * - `agent(name, persona)`：返回 `{ ask(schemaKey, prompt) }`；`ask` 内部翻译为恒信封
 *   `agent({ name, prompt, schema: table[schemaKey] })`，`raw.ok === true` → 解包
 *   `raw.value`，否则 reject `Error(raw.error.message)`。
 * - `.ask(promptLines)` 无 schemaKey 形态（数组或多行 prompt 直发）同样承接（不带 schema）。
 * - 非 legacy 脚本（无标记）源码逐字节透传，零注入零开销。
 * - 无法翻译的调用形态（如 `agent(name, opts对象)` 二参对象形态）显式抛结构化错误
 *   `legacy_shim_untranslatable` 并指路新 API 迁移，禁止静默。
 *
 * 实现边界（纪律）：不改 `worker-script-builder` 的 7 形参沙箱与引擎（packages/subagent-core
 * 非本文件可触面）——注入通过「改写后的临时副本路径」进入引擎 `startRun`（引擎把副本源码
 * 冻结进首帧 `scriptSource`，resume 回放天然带上 shim）；`displayScriptPath` 因此在 legacy
 * run 的 journal 里指向临时副本（纯展示字段，绝不作加载锚——F20 语义不变）。三条产物迁移到
 * 新 API 后本文件整文件退役。
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import type { Workflow2Engine } from "@zhushanwen/subagent-core/workflow2";

/** shim 前导标记（检测已注入源码防双重注入；也是日志/扫面的锚点字面）。 */
const SHIM_MARKER = "[wf2-legacy-shim]";

/** legacy 标记 A：顶层 `registerAskSchemas(...)` 调用（schema 表注册面）。 */
const REGISTER_ASK_SCHEMAS_RE = /\bregisterAskSchemas\s*\(/;

/**
 * legacy 标记 B：`agent(` 后紧跟字符串字面量的调用（两字符串形态的全部现役写法：
 * `agent("name", "persona")` / `` agent(`tpl-${x}`, "persona") ``）。新 API 恒为单对象实参
 * （`agent({ ... })`），不会被本标记命中；误命中无害（shim 对新 API 形态原样透传）。
 */
const AGENT_TWO_STRING_RE = /\bagent\s*\(\s*['"`]/;

/** 结构化迁移错误码（引擎/沙箱零此词表，本桥专用）。 */
const UNSUPPORTED_CODE = "legacy_shim_untranslatable";

/** 迁移指引（错误消息尾部，指向新 API 形态）。 */
const MIGRATION_HINT =
	'Migration: rewrite to the new API `agent({ name, prompt, schema })` (constant envelope { ok, value | error }) and drop registerAskSchemas.';

/**
 * 判定脚本源是否需要 legacy 桥（含已注入标记的源码判为已桥接，防止二次注入）。
 */
export function isLegacyScriptSource(source: string): boolean {
	if (source.includes(SHIM_MARKER)) return false;
	return REGISTER_ASK_SCHEMAS_RE.test(source) || AGENT_TWO_STRING_RE.test(source);
}

/**
 * shim 前导源码。以 `var agent` 遮蔽沙箱 7 形参里的 `agent`（AsyncFunction 参数——
 * var 与形参共享函数作用域绑定，合法覆写；let/const 与形参同名是 SyntaxError），
 * `registerAskSchemas` 以顶层函数声明提供。仅对 legacy 源码注入。
 */
export function buildLegacyShimPreamble(): string {
	return `/* ${SHIM_MARKER} auto-injected legacy compat preamble (registerAskSchemas + agent(name, persona).ask) */
const __wf2LegacySchemas = {};
function registerAskSchemas(table) {
	if (table !== null && typeof table === "object") Object.assign(__wf2LegacySchemas, table);
}
const __wf2LegacyRawAgent = agent;
var agent = ((__raw) => {
	const fail = (message) => {
		const err = new Error("${SHIM_MARKER} " + message + " ${MIGRATION_HINT}");
		err.code = "${UNSUPPORTED_CODE}";
		throw err;
	};
	const joinPrompt = (p) => (Array.isArray(p) ? p.map(String).join("\\n") : String(p));
	const runAsk = async (name, schemaKey, promptArg, withSchema) => {
		const opts = { name: String(name), prompt: joinPrompt(promptArg) };
		if (withSchema) {
			const schema = __wf2LegacySchemas[String(schemaKey)];
			if (schema === undefined || schema === null) {
				return fail('ask("' + String(schemaKey) + '") has no registered schema (registerAskSchemas table misses this key).');
			}
			opts.schema = schema;
		}
		const raw = await __raw(opts);
		if (raw !== null && typeof raw === "object" && raw.ok === true) return raw.value;
		const code = raw !== null && typeof raw === "object" && raw.error && typeof raw.error.code === "string" ? raw.error.code : "step_failed";
		const message = raw !== null && typeof raw === "object" && raw.error && typeof raw.error.message === "string" ? raw.error.message : "step failed without an error message";
		throw new Error("${SHIM_MARKER} step failed (" + code + "): " + message);
	};
	return (...args) => {
		if (args.length === 1 && args[0] !== null && typeof args[0] === "object") return __raw(args[0]);
		if (args.length === 2 && typeof args[0] === "string" && typeof args[1] === "string") {
			return {
				// .ask 形态分派：字符串首参 = schemaKey（现役产物全部 "Key", prompt 形态）；
				// 数组/undefined 首参 = 无 schema 的多行 prompt 直发（pr-lifecycle 的 .ask([lines]) 形态）。
				ask: (schemaKey, prompt) => (typeof schemaKey === "string"
					? runAsk(args[0], schemaKey, prompt, true)
					: runAsk(args[0], undefined, schemaKey === undefined ? prompt : schemaKey, false)),
			};
		}
		return fail("agent(" + args.map((a) => typeof a).join(", ") + ") is not a translatable legacy shape (expected agent(name, persona) or agent({ name, ... })).");
	};
})(agent);
/* ${SHIM_MARKER} end */
`;
}

/** 注入 shim 前导（仅 legacy 源；否则逐字节返回原源）。 */
export function injectLegacyShim(source: string): string {
	if (!isLegacyScriptSource(source)) return source;
	return buildLegacyShimPreamble() + source;
}

/** startRun 入参结构（与 Workflow2Engine.startRun 签名同形；本文件零引擎运行时依赖）。 */
type StartRunInputLike = {
	rootSessionId: string;
	scriptPath: string;
	args: Record<string, unknown>;
	slug?: string;
	model?: string;
	thinkingLevel?: string;
};

/** 实例级桥接标记（重复装配幂等：extension reload 复用同一引擎实例）。 */
const BRIDGE_FLAG = "__wf2LegacyScriptBridgeInstalled";

/**
 * 装配期单点包装：对引擎实例的 `startRun` 做 legacy 检测改写（幂等）。
 *
 * 为什么包装实例方法而不是换引擎对象：装配槽（engine-assembly 的 Symbol.for 进程槽）
 * 以实例身份判 reload 复用与 rootSessionId 重绑，换对象会破坏该身份契约；实例方法
 * 遮蔽对全部消费方（tools/commands 经 getWorkflow2Assembly().engine 取用）透明。
 * resume 不经本桥：续跑只认首帧冻结 `scriptSource`（首帧写盘时已含 shim），零文件 IO。
 */
export function installLegacyScriptBridge(engine: Workflow2Engine): void { // oe-exempt:20261212:framework:旧 API 产物兼容桥（T004 附条件批准删除引擎内建 .ask/registerAskSchemas 后，三条现役仓外产物的扩展侧收口件；迁移新 API 后整文件退役）
	// StartRunInputLike 与引擎 startRun 入参结构同形，单次直接断言叠加幂等标记可选属性
	// （零双重断言；跨结构重写点收敛在 startRun 一处）。
	const target = engine as Workflow2Engine & { [BRIDGE_FLAG]?: boolean };
	if (target[BRIDGE_FLAG] === true) return;
	const original = target.startRun.bind(engine);
	target.startRun = async (input: StartRunInputLike) => {
		let source: string | undefined;
		try {
			source = (await import("node:fs")).readFileSync(input.scriptPath, "utf8");
		} catch {
			source = undefined; // 读取失败交引擎原路径报结构化错误（workflow_not_found / script_read_failed）
		}
		if (source === undefined || !isLegacyScriptSource(source)) {
			return original(input);
		}
		const dir = mkdtempSync(join(tmpdir(), "wf2-legacy-"));
		try {
			const bridgedPath = join(dir, basename(input.scriptPath));
			writeFileSync(bridgedPath, injectLegacyShim(source), "utf8");
			return await original({ ...input, scriptPath: bridgedPath });
		} finally {
			// 引擎在首个 await 前同步读毕源码并冻结进首帧（launchWorker 消费内存副本），
			// startRun 返回后临时副本即可回收。
			rmSync(dir, { recursive: true, force: true });
		}
	};
	target[BRIDGE_FLAG] = true;
}
