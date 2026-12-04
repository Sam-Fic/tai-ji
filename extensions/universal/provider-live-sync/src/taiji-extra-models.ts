/**
 * 附加段 provider 实例的模型源计算（纯函数叶子：零 IO、零日志、零进程状态）。
 *
 * 模型源 = 模板快照 ⊕ 远程元数据（provider-instances 设计 G5/K2；acceptance B1 的
 * 「非 pi catalog getBuiltinModels 路」）。模板 = taiji-extra-templates.ts 的编译期快照
 * 镜像；远程元数据 = taiji 远程配置域 provider-model-metadata 的补丁（runtime
 * remote-config-fetch 落盘的域缓存，读侧在 taiji-extra-model-source.ts）。
 *
 * 本文件的域形状、guard 与合并语义是 runtime 两处实现的**镜像**：
 * - 域形状 + guard ← packages/runtime/src/services/remote-config/remote-provider-metadata.ts
 *   （isProviderModelMetadataConfig：未知键 / 坏 cost / 重复 id / 版本不符一律整域拒）；
 * - 合并 + 剥 null + 空 id 过滤 ← applyProviderModelMetadata（同文件）+
 *   templateModelToDefinition（provider-extra-model-sync.ts）。
 * 为什么镜像而不 import：pi 子树不能 import runtime 模块（包边界；runtime 模块经
 * @taiji/shared/paths 读数据目录，打包态 pi 进程内 import 即抛——C-ext-31）。镜像的
 * 一致性不靠注释互指：runtime 侧 remote-provider-metadata.test.ts 的对拍用例把两侧
 * 实现逐输入比对，单侧漂移即红灯。
 *
 * 为什么两侧必须吃同一份合并结果：远程补丁是免发版修正附加段模型元数据的唯一通道；
 * base 走 models.json 播种路径吃「模板 ⊕ 补丁」，实例若只吃纯模板，同一 provider 的
 * base 与实例会在同一次会话里呈现不同的模型元数据（contextWindow / thinkingLevelMap /
 * cost 各说各话）——「展示可见 ≠ 执行可用」的同族漂移。
 *
 * 缺省值填充：远程追加的新模型只要求给 id，其余字段可省略（补丁字段全可选）。pi 的
 * models.json 路径对省略字段有缺省值填充，扩展注册路没有（定义原样透传）——所以缺省值
 * 在这里补齐，取值与 pi models.json 路径逐项一致（provider-composer.js modelFromJson：
 * name ← id、reasoning ← false、input ← ["text"]、cost ← 全 0、contextWindow ← 128000、
 * maxTokens ← 16384），同一条远程定义在 base 与实例上行为一致。
 */

import type {
	ProviderChatModelConfig,
	TaijiExtraTemplate,
	TaijiExtraTemplateModel,
} from "./taiji-extra-templates.ts";

// ──────────────── 远程元数据域形状（镜像 runtime remote-provider-metadata.ts）────────────────

/** 远程配置域 5 的文件名主体（`<dataDir>/remote-config/provider-model-metadata.json`）。 */
export const PROVIDER_MODEL_METADATA_DOMAIN = "provider-model-metadata";

/** 单模型字段补丁：字段全部可选，省略 = 保留模板值。 */
export type ProviderModelPatch = {
	id: string;
	name?: string;
	api?: string;
	baseUrl?: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	input?: Array<"text" | "image">;
	/** value = null 表示该档不支持（pi 语义）。 */
	thinkingLevelMap?: Record<string, string | null>;
	compat?: ProviderChatModelConfig["compat"];
	/** 出现即四字段齐全（pi ModelCostSchema 缺字段会拒载整个 models.json）。 */
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	headers?: Record<string, string>;
};

/** 单 provider 的模型补丁段。 */
export type ProviderModelMetadataEntry = {
	id: string;
	models: ProviderModelPatch[];
	/** 显式删除清单（只删模板来源的模型）。 */
	removeModels?: string[];
};

/** 域根形状（envelope 的 data 字段）。 */
export type ProviderModelMetadataConfig = {
	version: 1;
	providers: ProviderModelMetadataEntry[];
};

/** 单模型补丁的合法键集（未知键 = 拒绝，防拼写错误静默失效）。 */
const PATCH_KEYS: ReadonlySet<string> = new Set([
	"id", "name", "api", "baseUrl", "contextWindow", "maxTokens", "reasoning",
	"input", "thinkingLevelMap", "compat", "cost", "headers",
]);

const ENTRY_KEYS: ReadonlySet<string> = new Set(["id", "models", "removeModels"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

function isOptionalField(value: unknown, kind: "string" | "boolean"): boolean {
	return value === undefined || typeof value === kind;
}

function isPositiveInt(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return isRecord(value) && !Array.isArray(value);
}

function isOptionalInputValid(value: unknown): boolean {
	return value === undefined || (Array.isArray(value) && value.every((s) => s === "text" || s === "image"));
}

/** thinkingLevelMap：Record<string, string | null>，value 允许 null（pi 档位不支持语义）。 */
function isOptionalThinkingLevelMapValid(value: unknown): boolean {
	if (value === undefined) return true;
	if (!isPlainObject(value)) return false;
	return Object.values(value).every((x) => x === null || typeof x === "string");
}

/** cost：出现即四字段齐全且为有限非负数。 */
function isOptionalCostValid(value: unknown): boolean {
	if (value === undefined) return true;
	if (!isPlainObject(value)) return false;
	const keys = Object.keys(value);
	if (keys.some((k) => k !== "input" && k !== "output" && k !== "cacheRead" && k !== "cacheWrite")) return false;
	return (["input", "output", "cacheRead", "cacheWrite"] as const).every((k) => {
		const n = value[k];
		return typeof n === "number" && Number.isFinite(n) && n >= 0;
	});
}

function isOptionalHeadersValid(value: unknown): boolean {
	if (value === undefined) return true;
	if (!isPlainObject(value)) return false;
	return Object.values(value).every((x) => typeof x === "string");
}

/** 补丁形状与字符串面字段：对象 + 非空 id + 无未知键 + 各 string 可选字段。 */
function isModelPatchShapeValid(model: Record<string, unknown>): boolean {
	if (!isNonEmptyString(model.id)) return false;
	if (Object.keys(model).some((k) => !PATCH_KEYS.has(k))) return false;
	return (
		isOptionalField(model.name, "string")
		&& isOptionalField(model.api, "string")
		&& isOptionalField(model.baseUrl, "string")
		&& isOptionalField(model.reasoning, "boolean")
	);
}

/** 补丁数值与结构面字段：窗口 / token 上限 / 输入形态 / thinking 映射 / compat / cost / headers。 */
function isModelPatchFieldsValid(model: Record<string, unknown>): boolean {
	return (
		(model.contextWindow === undefined || isPositiveInt(model.contextWindow))
		&& (model.maxTokens === undefined || isPositiveInt(model.maxTokens))
		&& isOptionalInputValid(model.input)
		&& isOptionalThinkingLevelMapValid(model.thinkingLevelMap)
		&& (model.compat === undefined || isPlainObject(model.compat))
		&& isOptionalCostValid(model.cost)
		&& isOptionalHeadersValid(model.headers)
	);
}

/** 单模型补丁校验：未知键 / 空 id / 各字段类型。 */
function isModelPatchValid(model: unknown): model is ProviderModelPatch {
	if (!isPlainObject(model)) return false;
	return isModelPatchShapeValid(model) && isModelPatchFieldsValid(model);
}

/** provider 段校验：键集 / 非空 id / models 数组逐条 / 模型 id 不重复 / removeModels 形状。 */
function isProviderEntryValid(entry: unknown): entry is ProviderModelMetadataEntry {
	if (!isPlainObject(entry)) return false;
	if (Object.keys(entry).some((k) => !ENTRY_KEYS.has(k))) return false;
	if (!isNonEmptyString(entry.id)) return false;
	const models = entry.models;
	if (!Array.isArray(models)) return false;
	const seenModels = new Set<string>();
	for (const m of models) {
		if (!isModelPatchValid(m)) return false;
		if (seenModels.has(m.id)) return false;
		seenModels.add(m.id);
	}
	const removeModels = entry.removeModels;
	if (removeModels !== undefined) {
		if (!Array.isArray(removeModels) || !removeModels.every(isNonEmptyString)) return false;
	}
	return true;
}

/**
 * 域级 guard（整域拒用，不部分采纳）：坏配置的最坏后果是停留在纯模板，绝不产出半份
 * 元数据。未知 provider id **不**在 guard 层拒绝（远程清单跟随 main、模板跟随发版，
 * 两者时点必然错位——某次发版删掉附加段 provider 而远程还留着条目时，整域拒绝会让其余
 * provider 一起失效）；结构/字段级非法才整域拒。
 */
export function isProviderModelMetadataConfig(value: unknown): value is ProviderModelMetadataConfig {
	if (!isPlainObject(value)) return false;
	if (value.version !== 1) return false;
	const providers = value.providers;
	if (!Array.isArray(providers)) return false;
	const seenProviders = new Set<string>();
	for (const p of providers) {
		if (!isProviderEntryValid(p)) return false;
		if (seenProviders.has(p.id)) return false;
		seenProviders.add(p.id);
	}
	return true;
}

/** 取某 provider 的元数据段（无该 provider / 无数据 → undefined）。 */
export function getProviderMetadataEntry(
	config: ProviderModelMetadataConfig | undefined,
	providerId: string,
): ProviderModelMetadataEntry | undefined {
	return config?.providers.find((p) => p.id === providerId);
}

// ──────────────── 合并（镜像 applyProviderModelMetadata + templateModelToDefinition）────────────────

/**
 * 合并后的单条模型：模板条目全字段；远程追加的新条目只有补丁给出的字段。
 * 可选字段允许 null（模板对未声明字段写 null），归一为完整定义时再剥。
 */
export type MergedTaijiExtraModel = Partial<TaijiExtraTemplateModel>
	& Pick<ProviderModelPatch, "headers">
	& { id: string };

/**
 * 模板 ⊕ 远程补丁 → 剥 null → 滤空 id。
 *
 * - 同 id：字段级浅覆盖（补丁显式给出的键覆盖模板值；cost / compat 整对象替换——半合并会让
 *   「远程只改 output 价格」意外保留旧 input，语义比整对象替换更难预测）；
 * - 新 id：追加在末尾（远程可在不发版时上新模型）；
 * - removeModels：从结果中剔除（模板条目与被同段追加的新条目都受影响）。
 *
 * @returns 合并后的模型列表（顺序 = 模板顺序，新 id 追加在末尾）
 */
export function mergeTemplateModels(
	models: ReadonlyArray<TaijiExtraTemplateModel>,
	entry: ProviderModelMetadataEntry | undefined,
): MergedTaijiExtraModel[] {
	const removed = new Set(entry?.removeModels ?? []);
	const patches = new Map<string, ProviderModelPatch>((entry?.models ?? []).map((m) => [m.id, m]));
	const out: MergedTaijiExtraModel[] = [];
	for (const t of models) {
		const id = String(t.id);
		if (removed.has(id)) continue;
		const patch = patches.get(id);
		out.push(patch ? { ...t, ...patch, id } : { ...t });
		patches.delete(id);
	}
	// 模板里没有的新 id：以补丁为条目追加（缺的字段交给 toModelDefinition 的缺省值填充）
	for (const extra of patches.values()) {
		if (removed.has(String(extra.id))) continue;
		out.push({ ...extra });
	}
	// 剥 null 键（pi 可选字段不接受 null：缺键 = 未声明）+ 滤空 id（空 id 条目无意义且组不出可用模型）
	return out
		.map((m) => stripNullFields(m))
		.filter((m) => typeof m.id === "string" && m.id.trim() !== "");
}

function stripNullFields(model: MergedTaijiExtraModel): MergedTaijiExtraModel {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(model)) {
		if (v === null) continue;
		out[k] = v;
	}
	return out as MergedTaijiExtraModel;
}

// ──────────────── 归一为 pi 注册定义 ────────────────

/** pi models.json 路径的缺省值（provider-composer.js modelFromJson；扩展注册路不填充，故在此补齐）。 */
const DEFAULT_REASONING = false;
const DEFAULT_INPUT: Array<"text" | "image"> = ["text"];
const DEFAULT_COST: ProviderChatModelConfig["cost"] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 16384;

/**
 * 合并条目 → pi 扩展注册用的完整模型定义。
 *
 * api / baseUrl：模型级优先，缺省回落模板 provider 级值（pi 对扩展注册的定义只在模型级与
 * provider 级之间取值，没有第三层）。实例网关参数随 2026-12-04 设计修订撤除——实例
 * 不携带端点覆盖，端点永远随 provider 定义（模板 provider 级值 / 模型级值）。
 */
export function toModelDefinition(
	model: MergedTaijiExtraModel,
	template: TaijiExtraTemplate,
): ProviderChatModelConfig {
	const thinkingLevelMap = model.thinkingLevelMap ?? undefined;
	const compat = model.compat ?? undefined;
	const headers = model.headers;
	return {
		id: model.id,
		name: model.name ?? model.id,
		api: model.api ?? template.api,
		baseUrl: model.baseUrl ?? template.baseUrl,
		reasoning: model.reasoning ?? DEFAULT_REASONING,
		input: model.input ?? DEFAULT_INPUT,
		cost: model.cost ?? DEFAULT_COST,
		contextWindow: model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
		maxTokens: model.maxTokens ?? DEFAULT_MAX_TOKENS,
		...(thinkingLevelMap !== undefined ? { thinkingLevelMap } : {}),
		...(compat !== undefined ? { compat } : {}),
		...(headers !== undefined ? { headers } : {}),
	};
}

/**
 * 附加段实例的当前模型集（模板快照 ⊕ 远程元数据，已归一为完整定义）。
 */
export function resolveTaijiExtraModels(
	template: TaijiExtraTemplate,
	entry: ProviderModelMetadataEntry | undefined,
): ProviderChatModelConfig[] {
	return mergeTemplateModels(template.models, entry)
		.map((m) => toModelDefinition(m, template));
}

// ──────────────── 域缓存 envelope 解析（镜像 runtime remote-config-fetch 的落盘 envelope）────────────────

export type ProviderModelMetadataEnvelopeRead =
	| { status: "ok"; config: ProviderModelMetadataConfig | undefined; rejected: boolean }
	| { status: "corrupt"; reason: string };

/**
 * 域缓存文件正文 → 域数据。envelope 由 runtime remote-config-fetch 落盘
 * （`{ version, checkedAt, etags?, source?, data }`，data = 域根形状）。
 *
 * - `ok.config === undefined`：envelope 合法但 `data` 未过域 guard（`rejected: true`）——与
 *   runtime 读侧同语义（guard 拒 = 无数据，退化为纯模板，不部分采纳）；
 * - `corrupt`：非法 JSON / 顶层或 envelope 形状不符——与 runtime 读侧「视为缺失」同向，但
 *   调用方据此决定是否保留当前注入（R7 形态），故与 guard 拒分列。
 */
export function parseProviderModelMetadataEnvelope(raw: string): ProviderModelMetadataEnvelopeRead {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { status: "corrupt", reason: "invalid JSON" };
	}
	if (!isPlainObject(parsed)) {
		return { status: "corrupt", reason: "top-level shape (expect an envelope object)" };
	}
	if (typeof parsed.checkedAt !== "number" || !("data" in parsed)) {
		return { status: "corrupt", reason: "envelope shape (expect { checkedAt, data })" };
	}
	if (!isProviderModelMetadataConfig(parsed.data)) {
		return { status: "ok", config: undefined, rejected: true };
	}
	return { status: "ok", config: parsed.data, rejected: false };
}
