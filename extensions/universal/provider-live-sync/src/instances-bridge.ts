/**
 * 实例注册桥（provider-instances 设计挂点，docs/provider-instances/api.md「挂点」节）
 * ——把 taiji 的 provider 实例定义（`<dataDir>/provider-instances.json`，runtime
 * ProviderInstancesStore 唯一写方，本桥零写路径）经 pi 官方注册点注入 pi 注册表，
 * 让「同一内置 provider 多账号共存」在 pi 执行侧真实可用。
 *
 * 注册点在 provider-live-sync 包的工厂期（包粒度白名单见 .githooks/check_register_allowlist.py：
 * 注册表注入只允许发生在本包内）。index.ts 工厂体调用 injectProviderInstances，
 * 共用 R1 门（TAIJI_AGENT_DATA_DIR）；session_start 对账重读文件做增量对齐。
 *
 * [HISTORICAL] 本文件曾与目录投喂（catalog-bridge）共用同一工厂期与同一 R1 门，且对账
 * 顺序「先实例后目录」；目录投喂删除后仅剩实例一条注册职责。
 *
 * 路径公式 = @zhushanwen/extension-protocol/provider-store-paths.getProviderInstancesPath
 * （跨进程 SSOT，runtime 写侧同源消费）；基址 = TAIJI_AGENT_DATA_DIR（缺失 = 原生 pi
 * 用户 → 零文件访问、零注册，不回退到家目录猜测）。
 *
 * 注册形态分型（api.md 挂点表 + K2/C1-1，含**实装探针修正**；2026-12-04 设计修订：
 * 实例 = 纯凭据身份——端点 baseUrl 与请求头 headers 移除出实例面，端点永远随 provider
 * 定义（pi 内置端点或 taijiExtra 模板值），实例差异 = 凭据 key / 实例 id / 模型启停）：
 * - **同 id 实例**（id === instanceOf，首实例常态）：注册 {name?, apiKey?}，省略 models
 *   ——pi 对「models 省略」的同 id 覆写原样继承既有组合定义：provider-composer 的
 *   getAllModels（实装锚点 dist/core/provider-composer.js:357-359）先取
 *   `applyModelsJson(getAllProviderModels(base), config)`，再经 applyExtension——后者本体
 *   :189-196，`!config.models` 分支（:192-193）原样透传该数组、有 baseUrl 时逐模型改写端点；
 *   而 base 在 model-runtime 里已套 withRemoteCatalog（dist/core/model-runtime.js:88-95）
 *   → 继承集 = 内置目录 ⊕ pi.dev 目录 ⊕ models.json（语义登记 PS-116，docs/pi-semantics.json）。
 *   实例只覆写凭据/展示名，端点随 base 定义的既有生效值（C1-1 官方注册
 *   先例的凭据覆写形态）。runtime 侧镜像同一事实（可执行集取数单点
 *   resolveInstanceExecutableModels 的同 id 分支取快照 ⊕ pi models-store overlay——只认 pi
 *   自己落盘的那份，不认 taiji 自刷缓存：后者 pi 不读、可领先，按它放行会让 set_model 报
 *   Model not found；展示侧 getInstanceVisibleModels 只是它的数组投影，unknown 时回落 base
 *   定义集，故不可拿投影的空数组当「无模型」证据）。
 * - **后缀实例**（id !== instanceOf，多账号常态）：applyExtension 对「无同 id 既有
 *   定义」的注册，models 省略 = **空模型集**（实装探针 2026-12-02：anthropic-2 注册
 *   {apiKey} 后 getModels = 0；C1-1 的「继承」只在同 id 覆写形态成立——设计文案把
 *   该形态外推到了后缀 id，实装不支持）。故本桥显式注册 **pi 内置快照里的 base 模型集**
 *   （getBuiltinModels，零 IO 零网络：进程内常量）⊕ 内置目录的图像 / 分类器模型，并挂
 *   refreshModels 钩子在 pi 每次注册表刷新时重发同一清单——G8「实例模型集跟随 base」
 *   在后缀形态下的力学可达实现（后缀 id 在 pi 里没有 base 定义，清单只能显式携带）。
 *   口径单一：runtime 侧 resolveInstanceExecutableModels 的后缀分支取同一份编译期快照（不并入
 *   pi.dev overlay——后缀实例在 pi 里没有 base 可继承，多算一个会让用户把 pi 侧未注册的
 *   模型选成实例默认），跨端一致性断言（本桥注册集 ⊇ runtime 派生集）在本目录
 *   __tests__/instances-bridge-pi-runtime.test.ts。
 *   base 的 provider 级操作能力（classify / generateImages）不随
 *   模型集继承——pi 组合时按 providerId 查内置 provider 作 base，后缀 id 查不到——按
 *   模型 api 把实现委托给内置 provider 显式携带（carryBaseOperations）。清单按
 *   「显式携带」力学透传：条目自带 base 定义端点，实例侧不做任何端点改写（端点随
 *   provider 定义，2026-12-04 修订撤除原实例网关模型级改写）。
 * - **显式 models override**（实例条目自带非空 models 数组，schema 预留位，宽容读
 *   「存在即整表覆盖」；空数组 / 非数组视同缺省走继承——零条目覆盖是无输入的退化形
 *   态）：逐条过最小形态守卫（非空 string id，拦住「组不出可用模型」的残缺条目；任一条目
 *   畸形 = 该实例跳过，R4）。条目为模型选择（id / enabled）+ 用户可覆盖的非端点字段，
 *   条目上的存量端点键（baseUrl / headers / authHeader）剥除（2026-12-04 修订；与 runtime
 *   读侧同一剥除）。解析与 runtime 的 resolveInstanceModels 是同一判定链的字面量镜像：
 *   条目 id 必须在 base 当前定义里解析到（对话模型 = pi 内置快照；[HISTORICAL] 原为
 *   「快照 ⊕ 目录投喂并集」，2026-12-13 删除目录投喂后回落内置快照；另含内置目录的
 *   图像 / 分类器模型），解析到的条目以 base 完整定义为底折叠（只带 {id}
 *   的选择也是完整模型，operation type 不丢），必填字段 api / baseUrl 随之成立；查无 id
 *   的条目丢弃 + warn，全部丢弃视同缺省走继承。折叠后透传注册（pi 官方语义「models
 *   provided: replaces all existing models」），不挂钩子——静态清单由 provider-instances.json
 *   承载，变更走 session_start 对账。runtime 不建模 pi 的图像 / 分类器操作模型：选择集里
 *   没有对话模型时（只选了操作模型或全部查无）同样视同缺省走继承，两侧的对话模型集才
 *   是同一集合。
 * - **附加段实例**（instanceOf 是 taijiExtra 快照成员，如 opendesign；同 id 与后缀同形）：
 *   pi 侧没有 base 定义可继承——不在 pi 内置目录，实例又零 models.json 写入，省略 models
 *   = 空集——注册一律显式携带清单 = taiji 模板快照 ⊕ 远程元数据（provider-model-metadata
 *   域补丁；非 getBuiltinModels 路。计算在 taiji-extra-models.ts，读侧在
 *   taiji-extra-model-source.ts）+ provider 级 api/baseUrl 回落模板值 + refreshModels 钩子
 *   在 pi 刷新时重算合并集。
 *
 * 其余注册字段：api 只对附加段实例透传（回落模板协议；pi 内置实例的模型级 api 由 base
 * 模型自带）；oauth / streamSimple 一期不进注册调用（api.md「ProviderConfigInput 字段域」
 * 行）；images / classifiers 只作后缀实例对 base 能力的委托携带，不接受实例自带值。
 * filterModels / fetchDeferred 不在 ProviderConfigInput 字段域、无从携带：内置目录里
 * filterModels 只在 github-copilot 且仅对 OAuth 凭据生效（实例凭据只有 apiKey 形态，
 * 对实例等于无操作），fetchDeferred 无内置 provider 定义。
 * apiKey 原样透传（明文 / `$ENV` 模板由 pi 原生解析，C1-7）；command 形态（`!` 前缀）
 * 读侧拒绝——开关表 R12 是注册面不变量而不只是 RPC 写侧的入参校验：文件是第二入口
 * （手改 / 同步 / 还原），原样透传等于向 pi 注入 shell 执行通道（pi 解析该凭据时会
 * 执行命令）。凭据缺失的实例照常注册（C1-3：compose 期呈现错误，不炸注册）；stored
 * credential（auth.json）优先于注册 apiKey 是 pi 侧解析序（R-a），残留清理归 runtime
 * 删除链，本桥不重复防御。
 *
 * 对账（session_start 一次读盘差集，无轮询无 watcher——ADR-0190/ADR-0122）：本桥持有
 * 「已注册实例 id → 注册面指纹」，对账时重读文件与上次加载比对：新增 → 注册；删除 /
 * 停用（enabled:false = 注册层过滤，开关表 R1）→ unregisterProvider；注册面字段变化
 * → unregister + register 重灌——registerProvider 的 merge 是 defined-over-undefined，
 * 撤不掉旧字段，重建是唯一能表达「字段删除」的注册动作。对账拍读到损坏 / 不可读时与
 * runtime 读侧同一裁决（实例整体不可见，开关表 R6）：撤销全部已注册实例 + error/warn
 * 日志，不保留上一份注册集（保留 = 新会话仍能选用实例模型并沿用上次读到的凭据，与设置页
 * 「修复前实例不可见」分裂）。文件在工厂期损坏/不可读或修复后，对账承担恢复路径
 * （修复后无需重装扩展，api.md 挂点表 session_start 行）。
 *
 * **工厂期注册是暂定的**（开关表 R5）：pi 加载期的 registerProvider 只把注册排进
 * pending 队列，结构校验与真实注册发生在装配链 flush（逐条 try/catch，失败进 pi
 * diagnostics），桥在那一刻拿不到成败——工厂期「调用成功」不等于「已注册」。故工厂期
 * 的登记只算「已排队」，要到 session_start 对账做 bind 后的确认注册才算已注册
 * （registerProvider 同步校验、失败抛错被本桥捕获）：flush 期失败的实例在对账时被重试，
 * 确认失败即从已注册集剔除并连同 flush 可能已注册的那份配置一并撤销（注册表与已注册
 * 集一致）；排队后注册面变化的实例先 unregister 再注册（flush 可能已把旧字段 merge 进
 * 注册表）。
 *
 * fail-safe（全部降级不抛错）：
 * - R1 无 TAIJI_AGENT_DATA_DIR → 入口返回 null，调用方整条跳过；
 * - R2 文件不存在 = 零实例（常态，安静）；损坏/不可读 = 跳过全部实例注册 + 日志可见
 *   （R2 变体：不静默清空、不抛错阻断扩展加载；损坏判定**镜像 runtime
 *   provider-instances-store 的 parseInstances**——非法 JSON / 顶层形态不符 / 任一条目
 *   缺 id 或 instanceOf / id 含控制字符 / id 撞保留字 aggregation / 可选字段类型错 /
 *   实例 id 重复（R2 唯一性）即整文件损坏，与本文件权威损坏信号 runtime
 *   instancesCorrupted 的判定保持一致；文件内容快照不进日志——明文凭据文件，
 *   打印内容即凭据泄漏）；
 * - R4 单条实例的字段级问题（command 形态凭据 / oauth 字段 / instanceOf 既不在 pi 内置
 *   目录也不是附加段模板 / registerProvider 抛错）= 跳过该条不影响其余；失败的实例不入
 *   已注册集，对账在其条目仍有效时自动重试；
 * - 重复 id 幂等：runtime add 拒重使撞名结构性不可达；手工构造的同 id 条目按顺序
 *   注册，registerProvider merge 语义天然幂等，不做特判。
 *
 * 文件读取用同步 API（readFileSync）：工厂期注册必须发生在同步的工厂函数体内（pi
 * pending 队列 flush 时机约束）；文件 KB 级小文本。读前先 lstat
 * 判常规文件：FIFO 的同步读会阻塞 pi 主线程且无日志可见，非常规文件（FIFO / 目录 /
 * socket / 设备 / symlink）读前即按不可读降级，不进入 readFileSync。
 *
 * 日志通道 = @zhushanwen/pi-extension-logger 的 provider-live-sync 具名 singleton
 * （与 src/index.ts 同一实例）；只记 id / 计数 / 失败原因，不记
 * apiKey 与文件内容。文件来源的字符串（id / baseId）与 pi 报错原文内插日志前经
 * flattenForLog 压平：文件日志是行式拼接，内容里的换行会伪造出独立行。
 */

import { lstatSync, readFileSync, type Stats } from "node:fs";

import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import {
	builtinProviders,
	getBuiltinClassifierModels,
	getBuiltinImageModels,
	getBuiltinModels,
	getBuiltinProviders,
	type BuiltinProvider,
} from "@earendil-works/pi-ai/providers/all";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { AGGREGATION_PROVIDER_ID } from "@zhushanwen/extension-protocol/aggregation";
import { getProviderInstancesPath } from "@zhushanwen/extension-protocol/provider-store-paths";

import { resolveTaijiExtraModels } from "./taiji-extra-models.ts";
import { createTaijiExtraModelSource, type TaijiExtraModelSource } from "./taiji-extra-model-source.ts";
import { TAIJI_EXTRA_TEMPLATES, type TaijiExtraTemplate } from "./taiji-extra-templates.ts";

/**
 * pi 的 refreshModels 钩子形态。`| undefined` 是 pi 运行时的真实语义（`provider-composer.js`
 * 的 `if (refreshed)`：falsy 返回 = 保留当前清单），但 pi 的 .d.ts 契约只写 `ProviderModelConfig[]`
 * ——本别名按运行时行为放宽一档。当前唯一 falsy 分支 = 附加段钩子（远程元数据降级时不改
 * 可见集，R7）；pi 内置 base 的钩子恒返回数组（清单来源是进程内常量，无 IO 可失败）。
 */
type RefreshModelsFn = (
	context: Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0],
) => Promise<ProviderModelConfig[] | undefined>;

const logger = getLogger("provider-live-sync");

// ─────────────────── 实例文件 schema（字面量镜像）───────────────────

/**
 * 实例文件 schema 的**字面量镜像**（SSOT = packages/shared/src/provider.ts 的
 * ProviderInstance / ProviderInstancesFile，字段语义注释见该处与
 * docs/provider-instances/api.md 存储节）。为什么镜像而不 import：pi 子树禁
 * import @taiji/shared（包边界 + check-pi-subtree-shared-imports 源码级拦截——根出口
 * 的 paths 运行时副作用在打包态 pi 进程内必抛；extension 独立发布体系不依赖 private
 * 的 @taiji/shared，system-prompt-trace / host-internals 同款先例），而
 * extension-protocol 不承载该 schema（runtime 写侧经 @taiji/shared 消费）。单侧改名
 * 即断链：本镜像只覆盖读侧消费面（id/instanceOf 形态判定 + 可选字段宽容读，未知
 * 字段忽略），schema 演进纪律（只增不改名）+ 读侧宽容兑底字段漂移。
 */
export type ProviderInstance = {
	/** 全链身份键（首实例可 = base id；后缀形态 = 强制递增序号 baseId-<n>）。 */
	id: string;
	/** 必填，= 编译期快照内置 id（pi catalog ∪ taijiExtra），不允许指向另一实例 id。 */
	instanceOf: string;
	name?: string;
	apiKey?: string;
	/** 可选 override 预留位（一期添加流不产生）；读侧宽容支持（存在即整表覆盖）。 */
	models?: Record<string, unknown>[];
	/** 官网 /models 直拉落盘的实例增量完整模型定义（镜像 runtime ProviderInstance.discoveredModels）。 */
	discoveredModels?: Record<string, unknown>[];
	/** 缺省 true；false = 注册层过滤不注册进 pi。 */
	enabled?: boolean;
};

/** 文件结构（version 恒写 1、读侧不解读——镜像注释同上）。 */
export type ProviderInstancesFile = {
	version: 1;
	instances: ProviderInstance[];
};

/** taiji 数据目录 env（runtime spawn pi 时注入；缺失 = 非 taiji 托管环境）。 */
const TAIJI_DATA_DIR_ENV = "TAIJI_AGENT_DATA_DIR";

/** 取非空字符串 env；空串与缺失一视同仁（pi runtime 同款口径）。 */
function nonEmptyDataDir(): string | null {
	const value = process.env[TAIJI_DATA_DIR_ENV];
	return value !== undefined && value !== "" ? value : null;
}

// ──────────────────────── 实例文件读取 ────────────────────────

/**
 * 单次读取态。absent 是合法态（未创建过实例的常态），不是失败。
 * unreadable 带定位原因（文件形态或 OS 错误码，不含文件内容）——日志据此指路。
 */
type InstancesRead =
	| { status: "ok"; instances: ProviderInstance[] }
	| { status: "absent" }
	| { status: "corrupt"; reason: string }
	| { status: "unreadable"; reason: string };

/** 纯对象守卫（数组不算——llm-shared isRecord 同型，避免为单一调用点引依赖）。 */
function isRecordObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 控制字符（C0 与 DEL）：身份键含控制字符按 schema 不符拒绝（镜像 runtime store 同名判据）。 */
const CONTROL_CHARACTERS_RE = /[\u0000-\u001F\u007F]/;

/** UTF-8 BOM 的码点：文件开头的 BOM 在解析前剥除（runtime parseInstances 同款）。 */
const BYTE_ORDER_MARK = 0xfeff;

/** 可选字段的声明类型：缺字段 = 默认值；字段出现则必须是声明类型（null 不算缺省）。 */
const OPTIONAL_FIELD_TYPES: ReadonlyArray<readonly [field: string, expected: string]> = [
	["name", "string"],
	["apiKey", "string"],
	["enabled", "boolean"],
];

/**
 * 存量端点字段的剥除清单（2026-12-04 设计修订的字面量镜像，与 runtime
 * provider-instances-store 的 stripLegacyEndpointFields 同一判定——改一侧必须同步另一侧）：
 * baseUrl / headers / authHeader 三键自修订起移除出实例面，读侧已知但忽略——不判损坏
 * （含类型错）、不进解析输出。
 */
const LEGACY_ENDPOINT_FIELDS: readonly string[] = ["baseUrl", "headers", "authHeader"];

/**
 * 剥除单条条目上的存量端点键（就地改写；调用方传入的是本次解析的新鲜对象）。实例条目
 * 与 models override 条目共用（override 条目的 models 键不存在，循环体自然跳过）——
 * override 条目为模型选择（id / enabled），条目上的 baseUrl 键同样剥除。
 */
function stripLegacyEndpointFields<T extends object>(entry: T): T {
	const record = entry as Record<string, unknown>;
	for (const field of LEGACY_ENDPOINT_FIELDS) delete record[field];
	const models = (entry as ProviderInstance).models;
	if (Array.isArray(models)) {
		for (const model of models) {
			if (isRecordObject(model)) delete model.baseUrl;
		}
	}
	return entry;
}

/**
 * 单条实例的 schema 形态判定——**字面量镜像 runtime provider-instances-store 的
 * describeInstanceShapeProblem**（任一条目不符 = 整文件损坏，与 runtime parseInstances 的
 * 判定一致，保证本桥的「跳过全部」与 runtime 的 instancesCorrupted 权威信号永不分叉；
 * 改一侧必须同步另一侧）。可选字段缺失走宽容读默认值，未知字段忽略——不构成损坏；
 * 存量端点三键（含类型错）不判损坏，交 stripLegacyEndpointFields 剥除；models 的非数组
 * 形态沿用既有宽容（视同缺省），不在类型判定表内。
 * 返回 null = 合法；返回 string = 定位原因，只含字段名与判定，不含条目值——原因进日志。
 */
function describeInstanceShapeProblem(entry: unknown): string | null {
	if (!isRecordObject(entry)) return "shape (expect { id, instanceOf })";
	const { id, instanceOf } = entry;
	if (typeof id !== "string" || id === "") return "shape (expect { id, instanceOf }): id must be a non-empty string";
	if (CONTROL_CHARACTERS_RE.test(id)) return "id contains control characters";
	if (id === AGGREGATION_PROVIDER_ID) return `id "${AGGREGATION_PROVIDER_ID}" is reserved for model routing`;
	if (typeof instanceOf !== "string" || instanceOf === "") return "shape (expect { id, instanceOf }): instanceOf must be a non-empty string";
	if (CONTROL_CHARACTERS_RE.test(instanceOf)) return "instanceOf contains control characters";
	for (const [field, expected] of OPTIONAL_FIELD_TYPES) {
		const value = entry[field];
		if (value !== undefined && typeof value !== expected) return `${field} must be a ${expected}`;
	}
	// 与 runtime provider-instances-store describeInstanceShapeProblem 字面量镜像（改一侧同步另一侧）
	if (entry.discoveredModels !== undefined && (
		!Array.isArray(entry.discoveredModels)
		|| entry.discoveredModels.some(m => !isRecordObject(m) || typeof m.id !== "string" || m.id === "")
	)) {
		return "discoveredModels must be an array of objects with a non-empty string id";
	}
	return null;
}

/**
 * 日志压平：控制字符替换为转义形态（换行 → 字面 `\n`）。文件来源的字符串（id / baseId）
 * 与 pi 报错原文内插日志前先过这里——extension-logger 的文件日志是行式拼接，内容里的
 * 换行会把一条日志拆成两条，第二条以内容指定的前缀开头。
 */
function flattenForLog(text: string): string {
	// 全局匹配的正则带 lastIndex 状态，不能与上面无 g 标志的判定正则共用实例
	return text.replace(/[\u0000-\u001F\u007F]/g, char => JSON.stringify(char).slice(1, -1));
}

/**
 * 非常规文件的形态词（lstat 不跟随 symlink：指向普通文件的链接同样按 symlink 计）。
 * 与 runtime provider-instances-store 的 describeFileKind 同一判定，改一侧必须同步另一侧。
 */
function describeFileKind(stats: Stats): string {
	if (stats.isSymbolicLink()) return "symlink";
	if (stats.isDirectory()) return "directory";
	if (stats.isFIFO()) return "FIFO";
	if (stats.isSocket()) return "socket";
	if (stats.isBlockDevice()) return "block device";
	if (stats.isCharacterDevice()) return "character device";
	return "unknown file type";
}

/**
 * 读 provider-instances.json 并按 R2 分级交由调用方记日志（absent 不记——常态安静）。
 *
 * 读之前先判常规文件：readFileSync 对 FIFO 不报错，而是阻塞到有写方打开为止——本函数
 * 跑在 pi 主线程的同步工厂期与 session_start 对账里，占位成 FIFO 即整进程挂起、无日志
 * 可见。lstat 不跟随符号链接：symlink 本身不是常规文件，按不可读降级（runtime store
 * 同款）。stat 与 read 之间文件被删按 absent。
 */
/** 读文件原文：不存在 = absent；非常规文件 / 读失败 = unreadable；成功 = raw 原文。 */
function readRawInstances(filePath: string): { raw: string } | { read: InstancesRead } {
	try {
		const stats = lstatSync(filePath, { throwIfNoEntry: false });
		if (stats === undefined) return { read: { status: "absent" } };
		if (!stats.isFile()) return { read: { status: "unreadable", reason: `path is not a regular file (${describeFileKind(stats)}); replace it with a regular file` } };
		return { raw: readFileSync(filePath, "utf8") };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === "ENOENT") return { read: { status: "absent" } };
		return { read: { status: "unreadable", reason: `read failed (${code ?? "unknown error"}); check that the path is a regular file readable by the current user` } };
	}
}

/** 逐条形态判定（describeInstanceShapeProblem），返回首个问题或 null。 */
function firstShapeProblem(instances: unknown[]): string | null {
	for (let index = 0; index < instances.length; index++) {
		const problem = describeInstanceShapeProblem(instances[index]);
		if (problem !== null) return `instances[${index}] ${problem}`;
	}
	return null;
}

/** 实例 id 全局互异（R2 唯一性，镜像 runtime parseInstances）：重复 id = 整文件损坏原因。 */
function duplicateIdReason(typed: ProviderInstance[]): string | null {
	const seenIds = new Set<string>();
	for (let index = 0; index < typed.length; index++) {
		const id = typed[index].id;
		// 走到这里 id 已逐条通过字符集判定，原因里内插 id 不会把控制字符带进日志。
		if (seenIds.has(id)) return `instances[${index}].id duplicates "${id}" (ids must be globally unique)`;
		seenIds.add(id);
	}
	return null;
}

/** 解析并校验文件内容（BOM 剥除 / 空文件宽容 / 顶层与条目形态 / 唯一性）。 */
function parseInstancesPayload(raw: string): InstancesRead {
	let parsed: unknown;
	// 开头的 BOM 剥除后再解析（runtime parseInstances 同款）：编辑器保存 UTF-8 时写入 BOM 是常见
	// 默认，文件内容是合法 JSON，按损坏处理会让 pi 侧撤掉注册而用户看到的文件没有问题。
	const text = raw.charCodeAt(0) === BYTE_ORDER_MARK ? raw.slice(1) : raw;
	try {
		// 空文件按空结构宽容（runtime parseInstances 同款）
		parsed = text.trim() === "" ? { version: 1, instances: [] } : JSON.parse(text);
	} catch {
		return { status: "corrupt", reason: "invalid JSON" };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { status: "corrupt", reason: "top-level shape (expect { version, instances: [] })" };
	}
	const instances = (parsed as ProviderInstancesFile).instances ?? [];
	if (!Array.isArray(instances)) {
		return { status: "corrupt", reason: "instances must be an array" };
	}
	const shapeProblem = firstShapeProblem(instances);
	if (shapeProblem !== null) return { status: "corrupt", reason: shapeProblem };
	// 存量端点三键读侧剥除（2026-12-04 设计修订，与 runtime 读侧同一剥除）：不判损坏、
	// 不进解析输出。逐条就地改写，parsed 对象是本次解析的新鲜产物。
	for (const entry of instances) stripLegacyEndpointFields(entry as ProviderInstance);
	// 实例 id 全局互异（R2 唯一性，镜像 runtime parseInstances）：重复 id = 整文件损坏，
	// 不静默后写覆盖——与 runtime instancesCorrupted 权威信号保持同一判定。
	const typed = instances as ProviderInstance[];
	const dupReason = duplicateIdReason(typed);
	if (dupReason !== null) return { status: "corrupt", reason: dupReason };
	return { status: "ok", instances: typed };
}

function readInstancesFile(filePath: string): InstancesRead {
	const outcome = readRawInstances(filePath);
	if ("read" in outcome) return outcome.read;
	return parseInstancesPayload(outcome.raw);
}

/**
 * 损坏 / 不可读的统一日志收口（工厂期与对账共用；内容快照不进日志，见头注释 R2）。
 * 两个时点的注册面动作不同：工厂期 = 零注册（跳过），对账 = 撤销已注册实例；用户可见的
 * 损坏信号（路径 + 原因 + 恢复指引）由 runtime 的 instancesCorrupted / instancesCorruption
 * 经设置页呈现，本日志是扩展层出口。
 */
function logReadFailure(read: Extract<InstancesRead, { status: "corrupt" | "unreadable" }>, filePath: string): void {
	if (read.status === "corrupt") {
		logger.error(
			`provider-instances file corrupt, instance registrations skipped at load time and withdrawn at the session-start reconcile: ${filePath} (${read.reason}) `
			+ "— fix the file in place (it holds credentials in plain text and is never rewritten or "
			+ "quarantined); the session-start reconcile retries automatically. The user-facing "
			+ "corrupted signal is runtime's instancesCorrupted flag",
		);
	} else {
		logger.warn(`provider-instances file unreadable, instance registrations skipped or withdrawn: ${filePath} — ${read.reason}`);
	}
}

// ──────────────────────── base 模型集与操作能力（后缀实例的显式携带源）────────────────────────

/**
 * base 的模型集 = pi 内置快照（后缀实例显式携带的源）。
 *
 * [HISTORICAL] 曾取目录投喂的当拍并集；目录投喂删除后回落到 pi 内置快照——pi.dev 目录
 * 模型由 pi 自己的 `withRemoteCatalog` 合并在内置 provider 上，后缀实例不再另行补投。
 * models.json 的自定义模型不在本清单内（后缀 id 在 pi 里没有 base 定义可继承，见头注释）。
 * runtime 侧 resolveInstanceExecutableModels 的后缀分支对 pi 内置 base 取同一份编译期快照——两侧同一口径是
 * 「实例可见集 ⊆ pi 侧注册集」的前提；单侧擅自扩集就会造出 pi 侧未注册的可选模型。
 * （同 id 形态不取本清单：pi 侧省略 models = 真继承 base 组合定义，runtime 侧取快照 ⊕
 * pi 自己落盘的 models-store overlay——只认 pi 可见源，不认 taiji 自刷缓存。）
 */
function currentBaseModels(baseId: string): ProviderModelConfig[] {
	// 未知 provider id → 空数组（getBuiltinModels 实装语义）；本函数只在 base 通过
	// 内置目录成员判定后调用，正常恒非空。
	return getBuiltinModels(baseId as BuiltinProvider) as ProviderModelConfig[];
}

/**
 * base 在内置目录里的非 chat 模型（图像 / 分类器）。显式清单会整体替换该 provider 的模型
 * （pi applyExtension 对 config.models 的语义），不带它们，实例只剩对话模型——图像 /
 * 分类器实现即使携带也无模型可用。
 */
function builtinOperationModels(baseId: string): ProviderModelConfig[] {
	return [
		...getBuiltinImageModels(baseId as BuiltinProvider),
		...getBuiltinClassifierModels(baseId as BuiltinProvider),
	] as ProviderModelConfig[];
}

/**
 * 后缀实例的显式清单：base 当前对话模型集 ⊕ 内置目录的图像 / 分类器模型，按
 * 「显式携带」力学透传（条目自带 base 定义端点，实例侧不做端点改写——2026-12-04
 * 设计修订撤除原实例网关模型级改写）。注册与 refreshModels 钩子发布都经本函数，
 * 两处清单同形。
 */
function suffixModelSet(baseId: string, baseChatModels: ProviderModelConfig[]): ProviderModelConfig[] {
	return [...baseChatModels, ...builtinOperationModels(baseId)];
}

/**
 * 后缀实例的 refreshModels 钩子：pi 每次注册表刷新时重发同一份 base 模型集（G8 动态
 * 跟随的力学等价形态——清单是进程内常量，零 IO 零网络零 falsy 分支；base 定义变化要等
 * 下一次 session_start 对账才重算，与实例文件本身同一生效时机）。
 */
function makeBaseModelsHook(baseId: string): RefreshModelsFn {
	return async () => suffixModelSet(baseId, currentBaseModels(baseId));
}

/**
 * base 的 provider 级操作能力显式携带：把内置 provider 的 classify / generateImages 按
 * 模型 api 委托出去。实例以新 id 注册，pi 组合 provider 时按 providerId 查内置 provider
 * 作 base（provider-composer.js composeModelProvider），后缀 id 查不到——stream 走通用
 * api 实现不受影响，classify / generateImages / filterModels / fetchDeferred 却只在 base
 * 上。凭据仍按实例 id 解析、端点随 base 定义的模型级 / provider 级值（实例侧无端点覆盖
 * ——2026-12-04 设计修订）：运行期请求 prepared 后再进这里的委托，实现只是内置
 * provider 那一份。
 */
function carryBaseOperations(config: ProviderConfig, baseId: string): void {
	const base = builtinProviders().find(provider => provider.id === baseId);
	if (base === undefined) return;
	const classify = base.classify;
	if (classify !== undefined) {
		const classifiers: NonNullable<ProviderConfig["classifiers"]> = {};
		for (const api of new Set(getBuiltinClassifierModels(baseId as BuiltinProvider).map(model => model.api))) {
			classifiers[api] = { classify: (model, context, options) => classify(model, context, options) };
		}
		config.classifiers = classifiers;
	}
	const generateImages = base.generateImages;
	if (generateImages !== undefined) {
		const images: NonNullable<ProviderConfig["images"]> = {};
		for (const api of new Set(getBuiltinImageModels(baseId as BuiltinProvider).map(model => model.api))) {
			images[api] = { generateImages: (model, context, options) => generateImages(model, context, options) };
		}
		config.images = images;
	}
}

// ──────────────────────── 注册面映射 ────────────────────────

/** 单条实例的注册计划：pi 注册入参 + 注册面指纹（对账差集的比较基准）。 */
type RegistrationPlan = {
	id: string;
	/** base id（= instanceOf，日志与钩子闭包用）。 */
	baseId: string;
	config: ProviderConfig;
	/** 注册面的稳定序列化（config 字面量按固定键序构造 → JSON.stringify 确定性）。 */
	fingerprint: string;
};

type PlanResult =
	| { status: "ok"; plan: RegistrationPlan }
	| { status: "skipped"; reason: string; level: "warn" | "error" };

/** 字段级跳过：安全边界命中（command 形态凭据）记 error，其余记 warn（调用方按 level 落日志）。 */
function skippedPlan(level: "warn" | "error", reason: string): PlanResult {
	return { status: "skipped", reason, level };
}

/**
 * command 形态凭据判定（`!` 前缀）——pi 配置值语法的字面量镜像
 * （dist/core/resolve-config-value.js isCommandConfigValue = `startsWith("!")`）。本包
 * 依赖面不含 @zhushanwen/pi-rpc，与 runtime 读侧 isCommandCredentialValue（委托 pi-rpc
 * 同名单源）是同一判定的两份镜像；三处对拍用例在 __tests__/instances-bridge-invariants.test.ts。
 */
function isCommandCredential(apiKey: string): boolean {
	return apiKey.startsWith("!");
}

/** command 形态凭据的跳过原因（进 error 日志；只含判定与恢复动作，不含条目值）。 */
const COMMAND_CREDENTIAL_REASON =
	"apiKey is a command form (`!` prefix) — not registered: pi would execute it as a shell command; "
	+ "replace the entry's apiKey with a literal key or a $ENV template, the session-start reconcile retries";

/**
 * 显式 override 条目的最小形态守卫（models 数组元素 → pi 模型定义）：非空字符串 id。
 * 只挡「组不出可用模型」的残缺条目，字段完整性归 pi 注册期校验（R4）。
 */
function isModelOverrideEntry(entry: unknown): entry is ProviderModelConfig {
	return isRecordObject(entry) && typeof entry.id === "string" && entry.id !== "";
}

/** 附加段模板查找（instanceOf 命中 taijiExtra 快照成员 = pi 内置目录之外的唯一合法 base）。 */
function findTaijiExtraTemplate(baseId: string): TaijiExtraTemplate | undefined {
	return TAIJI_EXTRA_TEMPLATES.find((template) => template.id === baseId);
}

/**
 * 附加段实例的 refreshModels 钩子：pi 每次注册表刷新时重算「模板 ⊕ 远程元数据」合并集
 * （G8 动态跟随；源侧带 mtime 短路，零网络）。远程元数据不可读 → undefined = 本次不发布
 * 新列表（R7 同款：不因瞬时读失败把可见集合改掉；pi 实装语义下保留的是注册期清单，
 * 见 taiji-extra-model-source 头注释）。
 */
function makeTaijiExtraModelsHook(
	template: TaijiExtraTemplate,
	taijiExtra: TaijiExtraModelSource,
): RefreshModelsFn {
	return async () => {
		const read = taijiExtra.currentModels(template);
		return read.status === "degraded" ? undefined : read.models;
	};
}

/**
 * base 目录定义索引（模型 id → 该模型的目录定义）：override 条目的折叠源——pi 内置 base
 * 的对话模型 = pi 内置快照（currentBaseModels；[HISTORICAL] 原为「快照 ⊕ 目录投喂并集」，
 * 目录投喂 2026-12-13 删除后回落到内置快照；pi.dev 目录模型由 pi 自身 withRemoteCatalog
 * 提供，但后缀实例 id 在 pi 侧没有 base 可继承，故本清单只含内置快照），另含内置目录的
 * 图像 / 分类器模型（pi 的操作模型，runtime 不建模，只在本侧解析）；附加段 base = 模板 ⊕
 * 远程元数据合并集（taijiExtra 缺席时退纯模板）。查无该 id 的条目不可折叠（见
 * toRegistrationPlan override 支）。
 */
function baseModelDefinitionIndex(
	baseId: string,
	extraTemplate: TaijiExtraTemplate | undefined,
	taijiExtra: TaijiExtraModelSource | null,
): Map<string, ProviderModelConfig> {
	const chatModels: ProviderModelConfig[] = extraTemplate === undefined
		? currentBaseModels(baseId)
		: taijiExtra === null
			? resolveTaijiExtraModels(extraTemplate, undefined)
			: taijiExtra.currentModels(extraTemplate).models;
	const models = extraTemplate === undefined ? suffixModelSet(baseId, chatModels) : chatModels;
	return new Map(models.map((model) => [model.id, model]));
}

/**
 * 条目折叠到 base 完整定义上：base 定义打底，条目自带且非 undefined 的键覆盖（模型选择
 * id / enabled 与用户可覆盖的非端点字段），条目没带的字段随 base 定义——operation type、
 * context / cost 等元数据全量保留，只带 { id } 的选择也是一条完整模型。
 */
function foldSelectionEntry(base: ProviderModelConfig, entry: Record<string, unknown>): ProviderModelConfig {
	const folded: ProviderModelConfig = { ...base };
	for (const [field, value] of Object.entries(entry)) {
		if (value !== undefined) Object.assign(folded, { [field]: value });
	}
	return folded;
}

/**
 * 对话模型判定：pi 内置目录的对话模型带 type "chat"；pi-ai 对对话模型的 type 可省
 * （models.json 手写条目 / 目录合并条目常见），故 undefined 同样算对话模型。带 image /
 * classifier 的是操作模型。
 */
function isChatModel(model: ProviderModelConfig): boolean {
	return model.type === undefined || model.type === "chat";
}

/**
 * 实例 `discoveredModels` 并入注册模型清单：同 id 已有 base/selection 条目优先，只追加新 id。
 * 条目是 runtime 写入的完整模型定义（含 api / baseUrl），不经 stripLegacyEndpointFields
 * 剥 baseUrl（pi extensionModelFromDefinition 允许模型级 baseUrl，后缀实例无 provider 级
 * baseUrl 时必须靠模型级 baseUrl 自足）。非 pi 模型字段（userLocked / discoveredFromCatalog）不携带。
 */
const DISCOVERED_FALLBACK_CONTEXT_WINDOW = 128_000;
const DISCOVERED_FALLBACK_MAX_TOKENS = 16_384;

function nonEmptyStr(v: unknown): string | undefined {
	return typeof v === "string" && v !== "" ? v : undefined;
}

function positiveNumberOr(v: unknown, fallback: number): number {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
}

function normalizeDiscoveredInput(rawInput: unknown): Array<"text" | "image"> {
	const filtered = Array.isArray(rawInput)
		? rawInput.filter((v): v is "text" | "image" => v === "text" || v === "image")
		: [];
	return filtered.length > 0 ? filtered : ["text"];
}

function normalizeDiscoveredCost(rawCost: unknown): ProviderModelConfig["cost"] {
	const rec = isRecordObject(rawCost) ? rawCost : undefined;
	const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
	return {
		input: rec ? num(rec.input) : 0,
		output: rec ? num(rec.output) : 0,
		cacheRead: rec ? num(rec.cacheRead) : 0,
		cacheWrite: rec ? num(rec.cacheWrite) : 0,
	};
}

function normalizeDiscoveredTierMap(rawMap: unknown): Extract<ProviderModelConfig, { type?: "chat" }>["thinkingLevelMap"] | undefined {
	if (!isRecordObject(rawMap)) return undefined;
	const entries = Object.entries(rawMap).filter((kv): kv is [string, string | null] => kv[1] === null || typeof kv[1] === "string");
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function toDiscoveredModelEntry(raw: Record<string, unknown>): ProviderModelConfig | undefined {
	if (!isModelOverrideEntry(raw)) return undefined;
	const api = nonEmptyStr(raw.api);
	const baseUrl = nonEmptyStr(raw.baseUrl);
	const tierMap = normalizeDiscoveredTierMap(raw.thinkingLevelMap);
	return {
		id: raw.id,
		name: nonEmptyStr(raw.name) ?? raw.id,
		...(api !== undefined ? { api: api as Extract<ProviderModelConfig, { type?: "chat" }>["api"] } : {}),
		...(baseUrl !== undefined ? { baseUrl } : {}),
		input: normalizeDiscoveredInput(raw.input),
		contextWindow: positiveNumberOr(raw.contextWindow, DISCOVERED_FALLBACK_CONTEXT_WINDOW),
		maxTokens: positiveNumberOr(raw.maxTokens, DISCOVERED_FALLBACK_MAX_TOKENS),
		reasoning: typeof raw.reasoning === "boolean" ? raw.reasoning : true,
		cost: normalizeDiscoveredCost(raw.cost),
		...(tierMap !== undefined ? { thinkingLevelMap: tierMap } : {}),
		...(isRecordObject(raw.compat) ? { compat: raw.compat as Extract<ProviderModelConfig, { type?: "chat" }>["compat"] } : {}),
	};
}

function appendDiscoveredModels(
	baseModels: ProviderModelConfig[],
	discovered: Array<Record<string, unknown>> | undefined,
): ProviderModelConfig[] {
	if (!Array.isArray(discovered) || discovered.length === 0) return baseModels;
	const ids = new Set(baseModels.map(m => m.id));
	const out = [...baseModels];
	for (const raw of discovered) {
		const entry = toDiscoveredModelEntry(raw);
		if (!entry || ids.has(entry.id)) continue;
		ids.add(entry.id);
		out.push(entry);
	}
	return out;
}

/**
 * 把实例 `discoveredModels` 合并进 `config.models` 与 `refreshModels` 钩子返回值：
 * 后缀 / 附加段钩子原本只发 base 清单，若只改初始 `config.models`，pi 下一次 `refresh()`
 * 会把直拉新模型冲掉——故钩子返回值同步包装合并。同 id 无 override 的继承形态一旦携带
 * `discoveredModels` 则转显式 `config.models`（base 快照清单 + 增量），保证实例注册清单自洽。
 */
function applyInstanceDiscoveredModels(config: ProviderConfig, instance: ProviderInstance, baseId: string): void {
	if (!Array.isArray(instance.discoveredModels) || instance.discoveredModels.length === 0) return;
	if (config.models === undefined) {
		config.models = suffixModelSet(baseId, currentBaseModels(baseId));
		carryBaseOperations(config, baseId);
	}
	config.models = appendDiscoveredModels(config.models, instance.discoveredModels);
	if (config.refreshModels) {
		const prevHook: RefreshModelsFn = config.refreshModels;
		const wrapped: RefreshModelsFn = async (context) => {
			const refreshed = await prevHook(context);
			return refreshed ? appendDiscoveredModels(refreshed, instance.discoveredModels) : refreshed;
		};
		config.refreshModels = wrapped as ProviderConfig["refreshModels"];
	}
}

/**
 * 实例条目 → 注册计划。字段级问题走 skipped（R4：跳过该条不影响其余）。
 * 导出供真机组合测试（instances-bridge-pi-runtime.test.ts）复用同一映射单源。
 *
 * 入参前提：经 readInstancesFile 的形态判定（describeInstanceShapeProblem）——可选字段
 * 类型错在那一步判整文件损坏，本函数不再逐字段守卫。taijiExtra = 附加段模型源（模板
 * 快照 ⊕ 远程元数据的读侧）。null = 按无补丁的纯模板注册且不挂钩子——生产入口
 * （injectProviderInstances）恒注入，null 只服务直接调用本函数的测试与工具路径。
 */
/** 条目级前置守卫：oauth 残留 / command 凭据 → skipped。返回 null = 通过。 */
function entryLevelRejection(instance: ProviderInstance): PlanResult | null {
	// 防御性 oauth 跳过：一期实例凭据只有 apiKey 形态（runtime create 已拒绝 oauth——
	// api.md 明确不做表），手工编辑残留的 oauth 字段条目不注册不炸。in 判定 = 键存在
	// 即跳过（文件里出现的 oauth 键只有残贸编辑一种来历）。
	if ("oauth" in instance) {
		return skippedPlan(
			"warn",
			"has an oauth field — oauth instances do not exist in phase 1 (runtime create rejects them); fix or remove the entry",
		);
	}
	// command 形态（`!` 前缀）凭据读侧拒绝（开关表 R12 是注册面不变量，不只是 RPC 写侧的
	// 入参校验——文件是第二入口：手改 / 同步 / 还原都可写入）。原样透传等于向 pi 注入
	// shell 执行通道：pi 解析该凭据时会真的执行这条命令。
	if (instance.apiKey !== undefined && isCommandCredential(instance.apiKey)) return skippedPlan("error", COMMAND_CREDENTIAL_REASON);
	return null;
}

/** base 模型源判定：pi 内置目录成员或 taijiExtra 模板；都不是 = 无源可注册（skipped 原因）。 */
function resolveBaseSource(baseId: string): { extraTemplate: TaijiExtraTemplate | undefined } | { skip: PlanResult } {
	const inPiCatalog = (getBuiltinProviders() as string[]).includes(baseId);
	// 附加段模板：instanceOf 不在 pi 内置目录时，只有命中 taijiExtra 快照成员才有模型源可注册
	const extraTemplate = inPiCatalog ? undefined : findTaijiExtraTemplate(baseId);
	if (!inPiCatalog && extraTemplate === undefined) {
		return { skip: skippedPlan(
			"warn",
			`instanceOf "${baseId}" is neither a pi builtin catalog member nor a taijiExtra template — `
			+ "there is no base model set to register",
		) };
	}
	return { extraTemplate };
}

/** 注册 config 的身份与端点面：展示名 / 端点 / 协议 / apiKey。 */
function buildConfigIdentity(instance: ProviderInstance, baseId: string, extraTemplate: TaijiExtraTemplate | undefined): ProviderConfig {
	const config: ProviderConfig = {};
	// 展示名仅展示不参与身份判定；缺省不传 = pi merge 继承 base 名（后缀新 id 落回
	// providerId 兜底）——不发明「base 名 + 后缀」派生（那是 runtime 读侧的展示派生域）。
	// 附加段同 id 实例例外：pi 侧没有 base 名可继承，显式继承模板名（与「同 id 继承 base」同构）。
	if (instance.name !== undefined) config.name = instance.name;
	else if (extraTemplate !== undefined && instance.id === baseId) config.name = extraTemplate.name;
	// 端点不进实例注册面（2026-12-04 设计修订）：pi 内置实例端点随 base 定义（继承内置
	// 定义时 provider 级值自行生效）；附加段回落模板 provider 级端点——pi 侧没有 base
	// 端点可继承，远程追加的模型省略 baseUrl 时 pi 取 provider 级值。
	if (extraTemplate !== undefined) config.baseUrl = extraTemplate.baseUrl;
	// 附加段：provider 级协议回落模板值（远程追加的模型省略 api 时 pi 取 provider 级值）
	if (extraTemplate !== undefined) config.api = extraTemplate.api;
	// apiKey 原样透传（明文 / $ENV 由 pi 原生解析；缺失照常注册 = C1-3 base 形态在册）。
	// headers / authHeader 随 2026-12-04 设计修订移除出实例面，不进注册调用。
	if (instance.apiKey !== undefined) config.apiKey = instance.apiKey;
	return config;
}

/** 显式 override 条目折叠：非法条目 = skipped 原因；base 查无 = 丢弃计数。 */
function foldOverrideEntries(
	instance: ProviderInstance,
	baseDefinitions: Map<string, ProviderModelConfig>,
): { models: ProviderModelConfig[] } | { skip: PlanResult } {
	const overrideModels: ProviderModelConfig[] = [];
	let dropped = 0;
	for (const entry of instance.models ?? []) {
		if (!isModelOverrideEntry(entry)) {
			return { skip: skippedPlan(
				"warn",
				"models override contains an entry without a non-empty string id — fix or remove the entry",
			) };
		}
		const stripped = stripLegacyEndpointFields(entry);
		const base = baseDefinitions.get(stripped.id);
		if (base === undefined) {
			dropped += 1;
			logger.warn(
				`models override entry dropped: ${flattenForLog(instance.id)}/${flattenForLog(stripped.id)} — `
				+ "the id is not in the base catalog definition, and required fields (api/baseUrl) fold from "
				+ "that definition; fix or remove the entry",
			);
			continue;
		}
		overrideModels.push(foldSelectionEntry(base, stripped as Record<string, unknown>));
	}
	if (dropped > 0) {
		logger.warn(
			`models override for instance ${flattenForLog(instance.id)}: ${dropped} of ${instance.models?.length ?? 0} `
			+ "entries dropped (ids not in the base catalog definition)",
		);
	}
	return { models: overrideModels };
}

/** models 显式 override 分支（整表覆盖语义透传，不挂钩子）。 */
function applyModelsOverride(
	instance: ProviderInstance,
	config: ProviderConfig,
	baseId: string,
	extraTemplate: TaijiExtraTemplate | undefined,
	taijiExtra: TaijiExtraModelSource | null,
): PlanResult | null {
	// 显式 override（schema 预留位，宽容读）：整表覆盖语义透传，不挂钩子。条目为模型
	// 选择（id / enabled）+ 用户可覆盖的非端点字段；pi 注册路要求模型条目 api/baseUrl
	// 必达（validateExtensionProvider 的 throw 面），而存量端点键（baseUrl）已随
	// 2026-12-04 设计修订剥除——条目按模型 id 折叠到 base 目录的完整定义上（条目自带值
	// 优先，没带的字段随 base 定义）。base 目录查不到的模型 id 丢弃该条 + warn（不
	// throw、不静默当有效）。非数组形态宽容读为缺省。
	const baseDefinitions = baseModelDefinitionIndex(baseId, extraTemplate, taijiExtra);
	const folded = foldOverrideEntries(instance, baseDefinitions);
	if ("skip" in folded) return folded.skip;
	// 对话模型选择集为空（只选到操作模型，或全部查无）= 与空数组同一退化形态：视同缺省
	// 走继承。runtime 读侧不建模操作模型，它的选择集此时为空并回落继承；本侧若照注册，
	// 同一份清单在两个视图的可见模型不同（runtime = base 全量，pi = 仅操作模型）。
	if (folded.models.some(isChatModel)) {
		config.models = folded.models;
	}
	return null;
}

/** models 缺省分支：附加段显式清单（⊕ refreshModels 钩子）或后缀形态携带 base 当前集。 */
function applyInheritedModels(
	instance: ProviderInstance,
	config: ProviderConfig,
	baseId: string,
	extraTemplate: TaijiExtraTemplate | undefined,
	taijiExtra: TaijiExtraModelSource | null,
): void {
	if (extraTemplate !== undefined) {
		// 附加段：同 id 与后缀一律显式清单——pi 侧没有 base 定义可继承（不在内置目录、实例
		// 零 models.json 写入），省略 models = 空集。清单 = 模板 ⊕ 远程元数据（模型级端点
		// 缺省回落模板 provider 级值，实例侧无端点改写）；读侧不可用时降级为纯模板（快照
		// 好于不注册）。挂 refreshModels 钩子在 pi 刷新时重算合并集——远程元数据变化在
		// 下次刷新即生效，无需重开会话。
		config.models = taijiExtra === null
			? resolveTaijiExtraModels(extraTemplate, undefined)
			: taijiExtra.currentModels(extraTemplate).models;
		if (taijiExtra !== null) {
			config.refreshModels = makeTaijiExtraModelsHook(extraTemplate, taijiExtra) as ProviderConfig["refreshModels"];
		}
	} else if (instance.id !== baseId) {
		// 后缀形态：models 省略 = 空集（实装探针修正，见头注释）——显式携带 pi 内置快照里的
		// base 模型集 + refreshModels 钩子（钩子重发同一清单；后缀 id 在 pi 里没有 base 定义
		// 可继承）。同 id 形态省略 models = 真继承，不进此支。
		config.models = suffixModelSet(baseId, currentBaseModels(baseId));
		config.refreshModels = makeBaseModelsHook(baseId) as ProviderConfig["refreshModels"];
		carryBaseOperations(config, baseId);
	}
}

export function toRegistrationPlan(
	instance: ProviderInstance,
	taijiExtra: TaijiExtraModelSource | null = null,
): PlanResult {
	const rejection = entryLevelRejection(instance);
	if (rejection !== null) return rejection;
	const baseId = instance.instanceOf;
	const source = resolveBaseSource(baseId);
	if ("skip" in source) return source.skip;
	const extraTemplate = source.extraTemplate;

	const config = buildConfigIdentity(instance, baseId, extraTemplate);
	if (Array.isArray(instance.models) && instance.models.length > 0) {
		const overrideResult = applyModelsOverride(instance, config, baseId, extraTemplate, taijiExtra);
		if (overrideResult !== null) return overrideResult;
	}
	if (config.models === undefined) {
		applyInheritedModels(instance, config, baseId, extraTemplate, taijiExtra);
	}
	applyInstanceDiscoveredModels(config, instance, baseId);

	return {
		status: "ok",
		plan: { id: instance.id, baseId, config, fingerprint: JSON.stringify(config) },
	};
}

/** 一批实例 → 期望注册集（id → plan）。跳过 / 停用在此记日志并排除。 */
function computeDesired(
	instances: ProviderInstance[],
	taijiExtra: TaijiExtraModelSource,
): { desired: Map<string, RegistrationPlan>; skipped: number; disabled: number } {
	const desired = new Map<string, RegistrationPlan>();
	let skipped = 0;
	let disabled = 0;
	for (const instance of instances) {
		if (instance.enabled === false) {
			// 开关表 R1：enabled:false = 注册层过滤，定义与凭据保留
			logger.debug(`instance not registered: ${flattenForLog(instance.id)} (enabled=false)`);
			disabled += 1;
			continue;
		}
		const result = toRegistrationPlan(instance, taijiExtra);
		if (result.status === "skipped") {
			const line = `instance skipped: ${flattenForLog(instance.id)} — ${flattenForLog(result.reason)}`;
			if (result.level === "error") logger.error(line);
			else logger.warn(line);
			skipped += 1;
			continue;
		}
		// 重复 id 不特判（merge 天然幂等，见头注释）；Map 同键后写覆盖前写 = 注册面以
		// 文件中后一条目为准
		desired.set(result.plan.id, result.plan);
	}
	return { desired, skipped, disabled };
}

// ──────────────────────── 注册执行 ────────────────────────

/**
 * 已注册表条目（指纹 = 对账差集的比较基准）；工厂期登记的条目另在 queued 集合里
 * （见头注释「工厂期注册是暂定的」），对账时据此做 bind 后的确认注册。
 */
type RegisteredEntry = { fingerprint: string };

/**
 * 注册单个实例。phase = "factory"：pi 加载期只排队不校验，调用成功只说明已排队；
 * phase = "reconcile"：bind 后同步校验，成功即确认。两 phase 的抛错都在此捕获（R4）。
 * 该函数无返回值：成败只落在 registered / queued 两集与日志上，调用方无需（也无法）据返回值
 * 分歧——重建 / 重试全由对账差集驱动。
 */
function registerInstance(
	pi: ExtensionAPI,
	registered: Map<string, RegisteredEntry>,
	queued: Set<string>,
	plan: RegistrationPlan,
	phase: "factory" | "reconcile",
): void {
	const modelSummary = plan.config.models === undefined ? "inherited model set" : `${plan.config.models.length} models`;
	try {
		pi.registerProvider(plan.id, plan.config);
		registered.set(plan.id, { fingerprint: plan.fingerprint });
		if (phase === "factory") queued.add(plan.id);
		const line = `instance ${phase === "factory" ? "queued" : "registered"}: ${flattenForLog(plan.id)} `
			+ `(base ${flattenForLog(plan.baseId)}, ${modelSummary})`;
		if (phase === "factory") logger.debug(`${line} — provisional until the session-start reconcile confirms it`);
		else logger.debug(line);
	} catch (err) {
		// R4：结构校验失败等——不阻断其他实例的注册；失败者不入已注册集，对账自动重试
		const message = err instanceof Error ? err.message : String(err);
		logger.error(
			`registerProvider failed for instance ${flattenForLog(plan.id)}: ${flattenForLog(message)} — skipped, the entry stays in `
			+ "provider-instances.json and the session-start reconcile retries it",
		);
		registered.delete(plan.id);
		queued.delete(plan.id);
		// 对账期失败：flush 可能已把这份配置注册进表（排队到对账之间 pi 侧条件变化），撤销
		// 让注册表与已注册集一致；对不在表内的 id 是无副作用的空操作。
		if (phase === "reconcile") unregisterInstance(pi, registered, plan.id);
	}
}

/**
 * 撤销单个实例的注册（删除 / 停用 / 重建前半程共用）。
 */
function unregisterInstance(pi: ExtensionAPI, registered: Map<string, RegisteredEntry>, id: string): void {
	try {
		pi.unregisterProvider(id);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logger.error(`unregisterProvider failed for instance ${flattenForLog(id)}: ${flattenForLog(message)} — the pi-side entry may linger until the next reconcile`);
	}
	registered.delete(id);
}

/**
 * 把已注册集对齐到期望集（对账核心）：消失 / 停用 → unregister；新增 → register；
 * 指纹变化 → unregister + register 重灌（merge 撤不掉旧字段，见头注释）；工厂期排队的
 * 实例在此做 bind 后的确认注册（成败此时才可见）。返回是否有注册面变化。
 */
function reconcileTo(
	pi: ExtensionAPI,
	registered: Map<string, RegisteredEntry>,
	queued: Set<string>,
	desired: Map<string, RegistrationPlan>,
): boolean {
	let removed = 0;
	let rebuilt = 0;
	let added = 0;
	let confirmed = 0;
	for (const id of [...registered.keys()]) {
		if (desired.has(id)) continue;
		unregisterInstance(pi, registered, id)
		removed += 1;
	}
	for (const [id, plan] of desired) {
		const previous = registered.get(id);
		if (previous === undefined) {
			added += 1;
		} else if (previous.fingerprint !== plan.fingerprint) {
			unregisterInstance(pi, registered, id)
			rebuilt += 1;
		} else if (queued.has(id)) {
			confirmed += 1;
		} else {
			continue;
		}
		registerInstance(pi, registered, queued, plan, "reconcile");
	}
	// 排队态只活到首次对账：确认成功的已入表，失败的留待下次对账按新增重试
	queued.clear();
	if (removed + rebuilt + added + confirmed > 0) {
		logger.debug(
			`instances reconcile: ${added} registered, ${rebuilt} rebuilt, ${removed} unregistered, `
			+ `${confirmed} confirmed after load-time queueing (${registered.size} active)`,
		);
	}
	return removed + rebuilt + added + confirmed > 0;
}

/**
 * 期望集为空的对账（对账拍读到 absent / corrupt / unreadable）：差集语义撤销全部已注册实例
 * （pro-02 损坏收敛）。返回是否有注册面变化。
 */
function reconcileToEmpty(
	pi: ExtensionAPI,
	registered: Map<string, RegisteredEntry>,
	queued: Set<string>,
): boolean {
	const desired = new Map<string, RegistrationPlan>();
	return reconcileTo(pi, registered, queued, desired);
}

// ──────────────────────── 入口 ────────────────────────

/** 工厂期入口的返回值：session_start 注册对账入口（index.ts 接线用）。 */
export type ProviderInstancesBridge = {
	/**
	 * 注册对账（session_start 同步调用一次）：先确认工厂期排队的实例（bind 后的注册成败此时才可见，失败者留待下次
	 * 重试），再重读 provider-instances.json 与上次加载差集 → 增量 register /
	 * unregister。损坏 / 不可读 → 与 runtime 读侧同一裁决（实例整体不可见，开关表
	 * R6）：撤销全部已注册实例 + error/warn 日志；恢复路径 = 文件修复后的下一次
	 * session_start。返回是否有注册面变化。
	 */
	reconcile(): boolean;
};

/**
 * 工厂期实例注册入口（R1 门 = TAIJI_AGENT_DATA_DIR）。
 *
 * 返回值 = session_start 注册对账入口；R1（TAIJI_AGENT_DATA_DIR 缺失 = 非 taiji 托管
 * 环境）返回 null——调用方整条跳过，零文件访问、零注册。工厂期文件损坏 / 不可读不
 * 阻断扩展加载（R2 变体）：零注册 + error/warn 日志，对账入口照常返回，文件修复后
 * 下一次 session_start 重建注册。
 */
export function injectProviderInstances(
	pi: ExtensionAPI,
): ProviderInstancesBridge | null {
	const dataDir = nonEmptyDataDir();
	if (dataDir === null) return null; // R1：原生 pi 用户的 pass-through 设计态
	const filePath = getProviderInstancesPath(dataDir);
	/** 附加段模型源（模板 ⊕ 远程元数据读侧）：构造零 IO，只在有附加段实例时才读域缓存。 */
	const taijiExtra = createTaijiExtraModelSource(dataDir);
	/** 已注册实例 id → 指纹（对账差集的比较基准）。 */
	const registered = new Map<string, RegisteredEntry>();
	/** 工厂期排队、尚未经对账确认的实例 id（见头注释「工厂期注册是暂定的」）。 */
	const queued = new Set<string>();

	const read = readInstancesFile(filePath);
	if (read.status === "corrupt" || read.status === "unreadable") {
		logReadFailure(read, filePath);
	} else if (read.status === "ok") {
		const { desired, skipped, disabled } = computeDesired(read.instances, taijiExtra);
		for (const plan of desired.values()) registerInstance(pi, registered, queued, plan, "factory");
		logger.debug(
			`instances bridge loaded from ${filePath}: ${registered.size} queued, `
			+ `${skipped} skipped, ${disabled} disabled, ${read.instances.length} entries`,
		);
	}
	// absent：零实例常态，安静（R2）

	return {
		reconcile: (): boolean => {
			const pass = readInstancesFile(filePath);
			// 损坏 / 不可读 = 实例整体不可见（开关表 R6：runtime 读侧对同一事实降级为空实例集，
			// 设置页提示「修复前实例不可见」）。新会话加载时若保留上一份注册集，pi 侧会继续暴露
			// 实例模型并沿用上次读到的凭据——与 runtime 的裁决分裂（设置页说不可见、新会话照常
			// 可用）。故与「文件不存在」同一转移：收敛到空期望集，撤销全部已注册实例；错误日志照落
			// （不静默消失），文件修复后的下一次 session_start 按新增重灌（恢复路径不变）。已运行
			// 会话的快照保持（R11）指会话存续期间文件后来损坏且没有新的会话加载——那时没有对账。
			if (pass.status === "corrupt" || pass.status === "unreadable") logReadFailure(pass, filePath);
			// absent / corrupt / unreadable：期望集为空，差集语义照常撤销（把 registered 清空）
			if (pass.status !== "ok") return reconcileToEmpty(pi, registered, queued);
			const { desired } = computeDesired(pass.instances, taijiExtra);
			return reconcileTo(pi, registered, queued, desired);
		},
	};
}
