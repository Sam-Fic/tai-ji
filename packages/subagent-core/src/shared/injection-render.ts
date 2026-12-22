// src/shared/injection-render.ts
//
// 三段 XML 注入渲染（<available_subagents> / <available_workflows> /
// <available_provider_models>）——从 pi-sw 插件层下沉的平台无关纯函数
// （convergence D-3）。渲染骨架 escapeXml/renderXmlSection 见同目录
// xml-injection.ts。pi 侧原函数曾内嵌于三 injector（基线 5557e109b，C5 起改调
// 本模块，逐字节等价证据见当时 probe a2 基线存档，已删，git 可追溯）。
//
// 与 pi-sw 原实现的差异（本模块定约）：
// - guide 文案必填注入：core 不内嵌任何平台文案，宿主（pi-sw / zsw）各自传入；
// - ModelEntry 并集口径：除 id/name 外全字段 optional（红线 5）——undefined
//   消费点显式检查（input 缺席不抛、contextWindow 缺席不渲染该元素、
//   provider 缺席/空串时 id 裸渲染），不是自然降级；
// - 分段条目预算：subagents/workflows 可传 maxEntries，超限按排序键码点序
//   截尾 + 追加宿主注入的兜底指引行（红线 7：内置条目无截断豁免，不做
//   「内置优先保留」两段式）；models 段无预算参数，完整渲染永不截（设计固定）；
// - format 内部先排后截：pi 调用链数据已排时重排幂等，不破坏「pi 现调用
//   形态下输出逐字节等价」（CA2 快照验收前提）。
// - 空态显式化（D4-2）：subagents/workflows 两段新增空发现态渲染
//   formatEmptyResourceList（(none discovered; roots: ...)）——条目 format
//   函数空列表仍返回空串（判据契约），空态接管在工厂层（resource-list-injector）；
//   空态段可携带宿主注入的纪律行（guide 可选参数——清单为零但工具可用时
//   跨工具调度纪律不随清单消失）。
// 设计锚点：红线 5（ModelEntry 检查）与红线 7（分段条目预算），见上方差异定约。

import { escapeXml, renderXmlSection } from "./xml-injection.ts";

/** 从 agent .md frontmatter 提取的最小 agent 信息（随 D-3 从 pi-sw 下沉） */
export interface AgentEntry {
	name: string;
	description: string;
	when?: string;
	examples?: Array<{ match: string; action: string; positive: boolean }>;
	/** agentRef：agent .md 文件的绝对路径（注入段 <location>，模型直接引用） */
	path: string;
}

/** 解析后的 workflow 条目（name + 摘要后的 description + 脚本路径） */
export interface WorkflowEntry {
	name: string;
	description: string;
	/** workflowRef：脚本 .js 文件的绝对路径（注入段 <location>，模型直接引用） */
	path: string;
}

/**
 * 发现失败但具名上报的资源条目（P5 D4-3 invalid 具名上报）——损坏文件不再静默
 * 跳过，字段形态对照 zcode ListSavedWorkflows 的 `invalid: [{path, reason}]`。
 * path = 发现层拿到的绝对路径（文件可能存在但 meta 无效，也可能 manifest 声明
 * 而实际缺失）；reason = 人类可读的失败原因（发现层/解析层填充）。
 */
export interface InvalidResource {
	path: string;
	reason: string;
}

/**
 * 注入段的最小模型派生视图——pi 数据派生视图（D-3 + 本仓 provider 补充）：
 * id/name 为条目最小必填（缺则无渲染意义），其余字段 optional（红线 5）。
 * provider/reasoning:boolean/input[]/contextWindow 全给（pi 派生视图形态）；
 * 渲染范围消费 provider/reasoning/input/contextWindow。
 */
export interface ModelEntry {
	id: string;
	name: string;
	provider?: string;
	contextWindow?: number;
	reasoning?: boolean;
	input?: string[];
}

/** 条目段（subagents/workflows）渲染选项：guide 宿主注入 + 可选条目预算 */
export interface ListFormatOptions {
	/** 注入段引导文案——必填，core 不内嵌平台文案（D-3 guide 参数化） */
	guide: string;
	/**
	 * 条目预算上限：超限按排序键码点序截尾（保留靠前条目）。缺省不限制
	 * （pi 现行为全量）。models 段无此参数（永不截，设计固定）。
	 */
	maxEntries?: number;
	/** 截断发生时在段末追加的兜底指引行（宿主注入，如查看全量的命令）；未提供则不追加 */
	truncationNotice?: string;
}

/** models 段渲染选项：仅 guide——无条目预算（完整渲染永不截，D-3 固定） */
export interface ModelListFormatOptions {
	guide: string;
}

/**
 * 码点序排序（显式契约，禁 localeCompare——宿主 locale 差异会破坏跨环境
 * 字节一致；注入段进每 turn system prompt，顺序必须与枚举序解耦）。
 * 非变异：返回排序副本，入参数组不动（core 纯函数定位；截尾语义依赖此序）。
 */
export function sortByCodepoint<T>(
  items: readonly T[],
  key: (item: T) => string,
): T[] {
  return [...items].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

/** 注入段中单个 workflow 的最大描述长度（控制每 turn prompt 体积） */
const MAX_DESC_LEN = 160;

/** 断句阈值比例：句末标点位置须 >= maxLen 的 40% 才采用，否则硬截断保留更多信息 */
const DESC_BOUNDARY_MIN_RATIO = 0.4;

/**
 * 将 workflow description 截断为 prompt 友好的摘要。
 * 优先在 limit 内的最后一个句末标点处断句；无合适断点则硬截断 + 省略号。
 */
export function summarizeDescription(
  desc: string,
  maxLen = MAX_DESC_LEN,
): string {
  const trimmed = desc.trim();
  if (trimmed.length <= maxLen) return trimmed;
  const slice = trimmed.slice(0, maxLen);
  const boundary = Math.max(
    slice.lastIndexOf("。"),
    slice.lastIndexOf("；"),
    slice.lastIndexOf(";"),
    slice.lastIndexOf(". "),
  );
  // 断点过靠前（< 阈值比例）时不采用，改硬截断保留更多信息
  if (boundary > maxLen * DESC_BOUNDARY_MIN_RATIO) return slice.slice(0, boundary + 1);
  return `${slice}…`;
}

/**
 * 排序后应用条目预算：超限截尾（保留码点序靠前条目）。返回保留条目与是否截断。
 * 红线 7：内置条目无截断豁免——不做「内置优先保留」两段式。
 */
function applyEntryBudget<T>(
  sorted: T[],
  maxEntries: number | undefined,
): { kept: T[]; truncated: boolean } {
  if (maxEntries === undefined || sorted.length <= maxEntries) {
    return { kept: sorted, truncated: false };
  }
  return { kept: sorted.slice(0, maxEntries), truncated: true };
}

/**
 * invalid 具名上报行（P5 D4-3）：每条渲染为段内 XML 元素（与条目元素形态一致，
 * 两空格缩进对齐），path/reason 逐字段 escapeXml（路径与错误消息含 XML 特殊字符
 * 会破坏注入段结构）。条目段与空态段共用本原语（两处的 invalid 行形态逐字一致）。
 */
function invalidResourceLines(invalids: readonly InvalidResource[]): string[] {
  return invalids.map(
    (inv) =>
      `  <invalid><path>${escapeXml(inv.path)}</path><reason>${escapeXml(inv.reason)}</reason></invalid>`,
  );
}

/**
 * 将 agent 列表格式化为 XML 注入段。
 *
 * 内部先按 name 码点序排序再渲染截断（超预算截尾语义依赖码点序；pi 调用链
 * 数据已排时重排幂等，不破坏与 pi 现输出的逐字节等价）。空列表返回空串
 * （不注入）；预算截断发生时在段末追加宿主注入的兜底指引行（缺省不追加）。
 */
export function formatAgentList(
  agents: AgentEntry[],
  opts: ListFormatOptions,
): string {
  if (agents.length === 0) return "";

  const sorted = sortByCodepoint(agents, (a) => a.name);
  const { kept, truncated } = applyEntryBudget(sorted, opts.maxEntries);

  const items = kept.map((agent) => {
    let block = `  <agent><name>${escapeXml(agent.name)}</name><description>${escapeXml(agent.description)}</description>`;
    // 路由样本（when + examples 正反原样渲染——negative 的 action 由作者写
    // 「不调用（原因）」，渲染器不硬编码；全部内容 escapeXml 防 XML 注入段破坏）
    if (agent.when) {
      block += `<when>${escapeXml(agent.when)}</when>`;
    }
    if (agent.examples && agent.examples.length > 0) {
      const exampleLines = agent.examples.map(
        (e) => `      - "${escapeXml(e.match)}" → ${escapeXml(e.action)}`,
      );
      block += `\n    <examples>\n${exampleLines.join("\n")}\n    </examples>`;
    }
    block += `<location>${escapeXml(agent.path)}</location></agent>`;
    return block;
  });
  if (truncated && opts.truncationNotice !== undefined) {
    items.push(opts.truncationNotice);
  }
  return renderXmlSection({
    tag: "available_subagents",
    guide: opts.guide,
    items,
  });
}

/** workflow 段渲染选项：通用条目段选项 + invalid 具名上报（P5 D4-3，workflow 域职责——
 *  agents 段装配链无 invalid 产出侧，不引入死参数）。 */
export interface WorkflowListFormatOptions extends ListFormatOptions {
	/**
	 * 损坏 workflow 具名上报：非空时在条目行后、结束标签前渲染 invalid 元素行
	 * （escapeXml，形态 `invalid: [{path, reason}]` 的注入段派生视图）。缺省/空数组
	 * 零渲染（CA2 字节锚定不受影响——不传即与既有输出逐字节一致）。条目为空时
	 * 本参数不消费（返回空串，invalid 随空态段渲染——见 formatEmptyResourceList）。
	 */
	invalids?: readonly InvalidResource[];
}

/**
 * 将 workflow 列表格式化为 XML 注入段。
 *
 * 与 formatAgentList 同约：先按 name 码点序排序再渲染截尾；空列表返回空串
 * （空态接管见 formatEmptyResourceList——调用方以空串为判据切换空态渲染）；
 * 截断时追加宿主注入的兜底指引行（缺省不追加）；invalids 非空时段内追加
 * invalid 具名上报行（P5 D4-3，损坏文件不静默）。
 */
export function formatWorkflowList(
  workflows: WorkflowEntry[],
  opts: WorkflowListFormatOptions,
): string {
  if (workflows.length === 0) return "";

  const sorted = sortByCodepoint(workflows, (w) => w.name);
  const { kept, truncated } = applyEntryBudget(sorted, opts.maxEntries);

  const items = kept.map((wf) =>
    `  <workflow><name>${escapeXml(wf.name)}</name><description>${escapeXml(wf.description)}</description><location>${escapeXml(wf.path)}</location></workflow>`,
  );
  if (truncated && opts.truncationNotice !== undefined) {
    items.push(opts.truncationNotice);
  }
  if (opts.invalids !== undefined && opts.invalids.length > 0) {
    items.push(...invalidResourceLines(opts.invalids));
  }
  return renderXmlSection({
    tag: "available_workflows",
    guide: opts.guide,
    items,
  });
}

/** 码点序比较（显式契约，禁 localeCompare——同 sortByCodepoint 注释） */
function compareByCodepoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 空发现态注入段（D4-2 空注入显式化）：零条目时渲染
 * `(none discovered; roots: ...)`——注入段不再整段消失，agent 可区分
 * 「功能关闭」（注入段缺席）与「确实没有」（空态段在场），并拿根清单自救。
 *
 * - kind → tag 映射与 formatAgentList/formatWorkflowList 的段标签一致
 *   （本函数是 subagents/workflows 两段共用的空态形态，供工厂层在
 *   format 返回空串时接管；models 段无文件发现根概念，不参与）；
 * - roots 每项 escapeXml（路径含 XML 特殊字符会破坏注入段结构），
 *   保序去重（同 turn 重建字节稳定，KV-cache 契约）；
 * - invalids（P5 D4-3）：非空时在空态行后追加 invalid 具名上报行——
 *   「条目为零」与「存在损坏文件」两个事实同段呈现（衔接点：空态文本
 *   附近，与条目段的 invalid 行形态逐字一致，共用 invalidResourceLines）；
 * - guide（可选，宿主注入）：空态段在 roots 行后渲染的纪律行——承载与
 *   清单在场与否无关、但工具仍可用就必须注入的跨工具调度纪律（如勿
 *   poll 等待/预算缺省），零条目环境下不随清单消失。原样渲染不
 *   escapeXml（与 renderXmlSection 的 guide 同信任级：宿主注入文案，
 *   条目段的 guide 即此处理）；缺省不渲染（无纪律注入点的宿主保持
 *   纯「没有 + 去哪找」形态）；
 * - 空 roots 返回空串（不注入）：无清单可渲染时不输出 "roots: )" 空括号
 *   （约定根恒在生产不可达，纯防御分支——invalid 与 guide 同随不渲染）。
 */
export function formatEmptyResourceList(
  kind: "agents" | "workflows",
  roots: string[],
  invalids: readonly InvalidResource[] = [],
  guide?: string,
): string {
  const unique = [...new Set(roots)];
  if (unique.length === 0) return "";
  const tag = kind === "agents" ? "available_subagents" : "available_workflows";
  // 骨架手写不走 renderXmlSection：其 guide 必填，而空态段无路由引导语——
  // 「以下条目可用」式引导在零条目下是假话，guide 参数只承载与清单在场
  // 与否无关的纪律行（见上方 doc 注释 guide 条目）。
  const line = `  (none discovered; roots: ${unique.map(escapeXml).join(", ")})`;
  const lines = [`\n\n<${tag}>`, line];
  if (guide !== undefined) lines.push(`  ${guide}`);
  lines.push(...invalidResourceLines(invalids), `</${tag}>`);
  return lines.join("\n");
}

/**
 * models 段排序：provider 归一为非空串参与比较（缺席/空串 → ""）——
 * pi 派生视图（provider 全给且非空）下与 pi 现实现 (provider, id) 两段码点序一致；
 * zsw 派生视图（provider 缺席）整体退化为 id 码点序；混合形态下无 provider 条目
 * 排最前（空串码点最小），口径确定可复现。
 */
function compareModelEntries(a: ModelEntry, b: ModelEntry): number {
  const pa = a.provider ?? "";
  const pb = b.provider ?? "";
  return pa === pb
    ? compareByCodepoint(a.id, b.id)
    : compareByCodepoint(pa, pb);
}

/**
 * 能力标记：reasoning true → "reasoning"；input 含 image → "vision"。空则省略 caps 段。
 * 红线 5 检查：input 缺席经 optional chaining 不抛（pi 版此处对 undefined 抛
 * TypeError，本仓 L73 已核实）。
 */
function formatCaps(entry: ModelEntry): string {
  const caps: string[] = [];
  if (entry.reasoning) caps.push("reasoning");
  if (entry.input?.includes("image") ?? false) caps.push("vision");
  return caps.join(",");
}

/**
 * 将模型列表格式化为 XML 注入段。
 *
 * 输入按归一 (provider, id) 码点序排序（见 compareModelEntries）——同一数据集
 * 输出字节稳定（KV-cache 契约）。空列表返回空串（不注入）。
 * models 段无条目预算（完整渲染永不截，D-3 固定）。
 * 红线 5 检查：contextWindow 缺席不渲染该元素（不输出 "undefined" 垃圾）；
 * provider 缺席/空串时 id 裸渲染。
 */
export function formatModelList(
  models: ModelEntry[],
  opts: ModelListFormatOptions,
): string {
  if (models.length === 0) return "";

  const sorted = [...models].sort(compareModelEntries);

  const items = sorted.map((m) => {
    const caps = formatCaps(m);
    const idText = m.provider ? `${m.provider}/${m.id}` : m.id;
    return (
      `  <model><id>${escapeXml(idText)}</id>`
				+ `<name>${escapeXml(m.name)}</name>`
				+ (caps ? `<caps>${caps}</caps>` : "")
				+ (m.contextWindow !== undefined
				  ? `<contextWindow>${m.contextWindow}</contextWindow>`
				  : "")
				+ `</model>`
    );
  });
  return renderXmlSection({
    tag: "available_provider_models",
    guide: opts.guide,
    items,
  });
}

/** 档位段渲染选项：仅 guide——同 models 段（无条目预算，完整渲染永不截）。 */
export interface ModelTierListFormatOptions {
	guide: string;
}

/**
 * 注入段的最小档位派生视图——extension-protocol ModelTier 结构兼容（id/model 必填，
 * thinkingLevel 可选）。core 零 extension-protocol 运行时依赖的既有口径下，本地最小
 * 视图（同 ModelEntry 先例），调用方直传 extension-protocol 解析产物（结构类型兼容）。
 */
export interface ModelTierEntry {
	id: string;
	model: string;
	thinkingLevel?: string;
}

/**
 * 将档位列表格式化为 XML 注入段（<available_model_tiers>，E15）。
 *
 * 条目按 id 码点序排序（与 formatModelList 同款跨环境字节稳定契约——同表输出逐字节
 * 一致 = KV cache 前缀稳定；禁 localeCompare）。空列表返回空串（不注入，判据契约与
 * 三个 format 同构）；thinkingLevel 缺席不渲染该元素（不输出 "undefined" 垃圾）。
 * 全字段 escapeXml 防 XML 注入段破碎（用户自定义 id/model 是不可信输入）。
 */
export function formatModelTierList(
  tiers: ModelTierEntry[],
  opts: ModelTierListFormatOptions,
): string {
  if (tiers.length === 0) return "";

  const sorted = sortByCodepoint(tiers, (t) => t.id);

  const items = sorted.map(
    (t) =>
      `  <tier><id>${escapeXml(t.id)}</id><model>${escapeXml(t.model)}</model>`
			+ (t.thinkingLevel !== undefined && t.thinkingLevel !== ""
			  ? `<thinkingLevel>${escapeXml(t.thinkingLevel)}</thinkingLevel>`
			  : "")
			+ `</tier>`,
  );
  return renderXmlSection({
    tag: "available_model_tiers",
    guide: opts.guide,
    items,
  });
}
