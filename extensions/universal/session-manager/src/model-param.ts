// src/model-param.ts — create_managed_session 的 `model` 参数前置校验
//
// 分层定位：协议层（@zhushanwen/extension-protocol 的 SessionManagerCreateParams.model）
// 只做类型范围检查；**存在性校验在本文件**，因为权威清单不是静态词表而是「子进程实际
// 解析的模型目录」——与发起方 pi 进程同 agentDir 派生，运行时才可得。

/** 错误信息里列出的可用模型上限（防超长清单撑爆 LLM 上下文；超出以省略号截断）。
 *
 * 形参 source 的 duck 类型（与 pi SDK `ModelRegistry.getAvailable()` 返回元素结构兼容——
 * 只消费 provider/id 两字段）内联在函数签名上而非单立接口：本函数是唯一消费点，按
 * Rule of Three 不值得为先立的名字付抽象成本；测试传 `{ getAvailable: () => [...] }`
 * 对象字面量即满足结构，无需装配真 registry。
 */
const MODEL_LIST_LIMIT = 20

/**
 * `model` 参数前置校验：非空即须与可用目录**全等精确匹配**（provider 与 id 均区分
 * 大小写），否则同步 throw——调用方（agent）拿到可自纠的错误文本重发即可，不产生
 * runtime 往返、不创建会话。
 *
 * 为什么必须校验（而不是「pi 自己会报错」）：子会话由 runtime 以 `--model <provider/id>`
 * spawn，而 pi CLI 的模型解析是**模糊引擎**——`resolveCliModel` 先按 `provider/id`
 * 归一化全等找，找不到再子串匹配，provider 命中但 id 未命中时
 * `buildFallbackModel` 会**伪造一个自定义模型条目**让进程正常起来（pi 1.0.0 实装
 * dist/core/model-resolver.js resolveCliModel 末段 warning "Using custom model id"）。
 * 无校验就把「以为用了 X 实际用 Y」的静默错模会话送进侧栏，首条消息才在 provider 侧
 * 404——故障点离原因点隔了一整个会话创建流程。
 *
 * 为什么是全等而非模糊：与 subagent 派发同宗的裁决口径（shared/model-ref.ts
 * assertCanonicalModelRef「零宽容」原则）——模糊匹配只用于生成纠错候选，永不参与采纳；
 * 系统绝不代改输入。大小写敏感是因为 registry 自身大小写即契约（pi 的模糊分支会把
 * `DeepSeek/x` 解析到 `deepseek/x`，agent 侧放行等于把歧义留给引擎）。
 *
 * 数据源 = `ctx.modelRegistry.getAvailable()`（pi 进程内 auth 可用目录快照）：
 * - 与子进程同源——两者同 agentDir（PI_CODING_AGENT_DIR 隔离）读同一份
 *   models.json / auth.json，目录一致；
 * - 覆盖聚合路由条目——provider-aggregation 扩展在工厂期 `registerVirtualModel`，
 *   路由模型（`aggregation/<routeId>`）与物理模型同在清单内，不会被误判「不存在」；
 * - auth 可用语义——无凭据 provider 的模型不在清单内，此类请求在创建前即被拒
 *   （否则子进程起得来、首条消息才死于凭据缺失）。
 *
 * fail-open（宁漏不误杀，对齐 runtime isModelInRegistry 同款保守方向）：清单不可得
 * （source 缺席 / getAvailable 抛错 / 空目录）时**不阻断创建**——无法证明模型无效就
 * 不能把宿主故障升级成参数错误，交由子进程自己的模型错误 surfaced。
 */
export function assertModelAvailable(
	model: string | undefined,
	source: { getAvailable(): readonly { provider: string; id: string }[] } | undefined,
): void {
	if (model === undefined) return
	let available: readonly { provider: string; id: string }[]
	try {
		available = source?.getAvailable() ?? []
	} catch {
		// 清单读取失败 = 无法判定 → 放行（不把宿主故障包装成参数错误）
		return
	}
	if (available.length === 0) return
	const refs = available.map((m) => `${m.provider}/${m.id}`)
	if (refs.includes(model)) return
	const shown = refs.slice(0, MODEL_LIST_LIMIT).join(", ")
	throw new Error(
		`create_managed_session: model "${model}" is not an available model. `
		+ `The value must equal an available "provider/modelId" exactly (case-sensitive). `
		+ `Available models (${refs.length}): ${shown}${refs.length > MODEL_LIST_LIMIT ? ", …" : ""}. `
		+ `Omit "model" to inherit the caller's model.`,
	)
}

// ============================================================
// 思考档位（四象限规则，2026-12 用户裁决）
// ============================================================

/**
 * 合法档位全集（升序）——与 pi 的 VALID_THINKING_LEVELS 同值：
 * `@earendil-works/pi-coding-agent/dist/cli/args.js`（--thinking 校验）与
 * `@earendil-works/pi-ai/dist/models.js` 的 EXTENDED_THINKING_LEVELS 三处一致。
 * 同值由 model-param.test.ts 对拍锁定（改任一侧即红）。
 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const

export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

/** 档位判定所需的模型窄口（pi Model 的结构子集；测试可传对象字面量）。 */
export interface ThinkingCapableModel {
	readonly reasoning: boolean
	/** pi Model.thinkingLevelMap 的结构窄口：键 = 档位，值 = provider 映射串 / null（显式不支持）。 */
	readonly thinkingLevelMap?: object
}

/** 可用目录条目（provider/id 双字段是 wire 契约形状——provider id 自身可含 `/`）。 */
export interface AvailableModel extends ThinkingCapableModel {
	readonly provider: string
	readonly id: string
}

function thinkingMapOf(model: ThinkingCapableModel): Record<string, string | null> | undefined {
	// pi 的 ThinkingLevelMap 是 Partial<Record<ModelThinkingLevel, string|null>>，与索引签名
	// 结构不直接兼容；读取只需按键取值，此处窄化一次（形状由 pi 类型保证）。
	return model.thinkingLevelMap as Record<string, string | null> | undefined
}

/**
 * 模型支持的档位集合（升序）。语义逐字镜像 pi 的 `getSupportedThinkingLevels`
 * （`@earendil-works/pi-ai/dist/models.js`）：
 *
 *   - 非 reasoning → `["off"]`
 *   - reasoning 无 map → `off..high`（`xhigh` / `max` 必须由 map 显式声明）
 *   - 有 map → off..high 仅被显式 null 排除；xhigh/max 仅被显式非 undefined 启用
 *
 * 为什么照抄而不统一成 `map[lvl] != null`：pi 对两段值域的缺席语义相反，统一判定会
 * 让「最高可用档」与引擎实际生效值劈叉。
 */
export function availableThinkingLevels(model: ThinkingCapableModel): readonly string[] {
	if (!model.reasoning) return ["off"]
	const map = thinkingMapOf(model)
	if (!map) return ["off", "minimal", "low", "medium", "high"]
	return THINKING_LEVELS.filter((level) => {
		const mapped = map[level]
		if (mapped === null) return false
		if (level === "xhigh" || level === "max") return mapped !== undefined
		return true
	})
}

/** 模型最高可用档（恒有值：非 reasoning → "off"）。 */
export function maxThinkingForModel(model: ThinkingCapableModel): ThinkingLevel {
	const levels = availableThinkingLevels(model)
	return (levels[levels.length - 1] ?? "off") as ThinkingLevel
}

/**
 * 显式档位裁决：可用即原样，不可用（含非法枚举串）→ 该模型最高可用档。
 *
 * 与模型错误的分界：模型不存在 / 无凭据一律拒绝；档位不可用只钳制——同模型内换档
 * 不构成「用 X 实际用 Y」，且一次调用只提交一个模型选择（2026-12 四象限裁决）。
 */
export function resolveRequestedThinking(
	model: ThinkingCapableModel,
	requested: string,
): ThinkingLevel {
	const levels = availableThinkingLevels(model)
	return (levels.includes(requested) ? requested : maxThinkingForModel(model)) as ThinkingLevel
}

/** 从可用目录按 "provider/id" 全等取条目（provider id 可含 `/`，不做字符串切片）。 */
export function findAvailableModel(
	ref: string,
	source: { getAvailable(): readonly AvailableModel[] } | undefined,
): AvailableModel | undefined {
	try {
		return (source?.getAvailable() ?? []).find((m) => `${m.provider}/${m.id}` === ref)
	} catch {
		// 目录读取失败 = 无法判定（与 assertModelAvailable 同款 fail-open）
		return undefined
	}
}

/** create / set_session_model 共用的启动参数解析结果。 */
export interface ModelLaunch {
	model?: string
	thinkingLevel?: ThinkingLevel
}

/**
 * create 的模型 / 档位解析（四象限 A 形态）：
 *
 *   1. model + thinking → 按指定；档位不可用 → 该模型最高可用档
 *   2. 仅 thinking     → 报错（推断不出它属于哪个模型）
 *   3. 仅 model        → 该模型最高可用档
 *   4. 都不给          → 继承发起会话的 model + thinking
 *
 * `ctxModel/ctxThinking` = 发起会话的当前模型与档位（pi ExtensionContext 的实时值）。
 * 目录不可得时（fail-open）：无法判定档位则透传请求值 / 完全不带，交给 pi 二层钳制。
 */
export function resolveCreateLaunch(input: {
	model?: string
	thinkingLevel?: string
	ctxModel?: AvailableModel
	ctxThinking?: string
}, available: readonly AvailableModel[]): ModelLaunch {
	if (input.model === undefined) {
		if (input.thinkingLevel !== undefined) {
			throw new Error(
				`create_managed_session: thinkingLevel "${input.thinkingLevel}" requires an explicit model. `
				+ `Pass model together with thinkingLevel, or omit both to inherit the caller's model and thinking level.`,
			)
		}
		if (input.ctxModel === undefined) {
			// 无模型上下文（裸跑）→ 保持既有全局默认落点，不虚构继承值
			return {}
		}
		const inherited = `${input.ctxModel.provider}/${input.ctxModel.id}`
		return {
			model: inherited,
			...(input.ctxThinking !== undefined
				? { thinkingLevel: resolveRequestedThinking(input.ctxModel, input.ctxThinking) }
				: {}),
		}
	}

	const info = available.find((m) => `${m.provider}/${m.id}` === input.model)
	if (info === undefined) {
		// 目录不可得（validate 已 fail-open）→ 档位无法判定：请求值透传，缺省不带
		return {
			model: input.model,
			...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel as ThinkingLevel } : {}),
		}
	}
	return {
		model: input.model,
		thinkingLevel: input.thinkingLevel !== undefined
			? resolveRequestedThinking(info, input.thinkingLevel)
			: maxThinkingForModel(info),
	}
}

/**
 * set_session_model 的解析（四象限 C 形态）：model 必填（"仅 thinking" 无目标），
 * 档位缺省 → 新模型最高可用档；显式档位不可用 → 钳到最高可用档。
 */
export function resolveSwitchLaunch(input: {
	model: string
	thinkingLevel?: string
}, available: readonly AvailableModel[]): { provider: string; id: string; thinkingLevel: string } {
	const info = available.find((m) => `${m.provider}/${m.id}` === input.model)
	if (info === undefined) {
		// validate 阶段已按同一目录全等校验；走到这里 = 目录在两次读取间变化（fail-open 形态）
		throw new Error(
			`set_session_model: model "${input.model}" is not an available model. `
			+ `Omit nothing and retry with an exact "provider/modelId" entry.`,
		)
	}
	return {
		provider: info.provider,
		id: info.id,
		thinkingLevel: input.thinkingLevel !== undefined
			? resolveRequestedThinking(info, input.thinkingLevel)
			: maxThinkingForModel(info),
	}
}

// ============================================================
// 档位展开接线守卫（E14 单一钩子；进程级槽消费 = extension-protocol expandTierParam）
// ============================================================

/**
 * 档位参数载体守卫：registerSessionTool execute 骨架对九工具共用，仅
 * create_managed_session / set_session_model 携带 model 位——运行时字段判别承担
 * Static&lt;S&gt; 泛型到结构体形入口的窄化（in + Reflect 读，无裸结构断言——
 * taste/no-unsafe-cast：全可选 as 等于无校验）。
 */
export function hasTierParam(params: object): params is { model?: string; thinkingLevel?: string } {
	return typeof Reflect.get(params, 'model') === 'string'
		|| typeof Reflect.get(params, 'thinkingLevel') === 'string'
}
