/**
 * Workflow List Injector（B2 / P1；C5① 渲染改接 core）
 *
 * 发现所有可用 workflow（.js/.mjs）并通过 before_agent_start 每 turn 注入
 * `<available_workflows>` 段（name + description），与 subagent 注入段对称。
 *
 * 背景：此前只有 `<available_subagents>`，自定义 workflow 只能靠 list 发现，
 * 与 subagent 不对称。补全后模型可直接 `run` 已列出的 workflow，无需先 list。
 *
 * 实现要点：
 * - D7-②（dual-track convergence）：同构骨架（缓存对/唯一写点/三 handler）收敛到
 *   同目录 resource-list-injector.ts 工厂，本文件只保留 workflow 侧真差异：
 * - parseWorkflowMeta：.js @pi-meta 块 → WorkflowEntry（m2 收敛改调 shared/meta-parser
 *   parseResourceMeta，仅认 @pi-meta 新格式；description 截断用 core summarizeDescription
 *   ——builtin 的 review-fix-loop 描述超长，全量注入每 turn 会膨胀 prompt）
 * - includeTmp：发现覆盖 .pi/workflows/.tmp/（workflow-script generate 的产物）
 * - C5①（convergence D-3）：formatWorkflowList/summarizeDescription/sortByCodepoint
 *   下沉 core，本文件经 barrel 消费（渲染骨架与条目模板逐字节同 pi 旧本地实现——
 *   CA2 快照验收前提）；guide 文案是 pi 宿主注入（core 不内嵌平台文案）
 */



import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	formatWorkflowList,
	parseResourceMeta,
	summarizeDescription,
	type InvalidResource,
	type WorkflowEntry,
} from "@zhushanwen/subagent-core";

import { collapseToSingleLine } from "../workflow2/untrusted-text.ts";
import { createResourceListInjector } from "./resource-list-injector.ts";

/**
 * pi 版注入引导文案（C5① guide 参数化——core 渲染函数不内嵌平台文案，宿主注入；
 * 文案与改造前本地实现逐字一致——workflow 段 guide 无过期问题）。
 *
 * 引导语与具体 workflow 解耦：不写死内置名（列表本身已含全部 workflow，名字/描述
 * 每 turn 由 @pi-meta 动态注入），只给通用路由指引 + read location 参数指针。
 *
 * 末句 = pi 壳附加句（D5③）：条目侧 when/notFor 走模板 @pi-meta
 * （宿主中立、双宿主共享，注入点只渲染 name/description/location，元数据经 read
 * <location> 取）；末句的并行路由指引是 pi 壳专属表述，故放这里
 * 而不进模板 meta——zsw 宿主清单注入不会照搬本句。
 */
export const WORKFLOW_LIST_GUIDE =
	"The following workflows are available. Do NOT call list to discover available workflows — they are listed below; use list only for running state. All listed workflows run directly via the workflow_run tool. For parameter details, read the <location> script file (script header has @pi-meta parameters + usage). For 2+ independent tasks dispatched together, use the subagent_start tool with a shared \"group\" label — results merge into one artifact with a single group notification.";

/**
 * 解析 workflow .js 文件的 meta（name + description），经 IF1 parseResourceMeta。
 * 映射到 WorkflowEntry {name, description(summarized)} 注入用。
 *
 * 项目级 `.pi/workflows/` 是仓库内容 = 不可信输入。core 渲染层会转义 XML 实体
 * （`</available_workflows>` 无法提前闭合段），但不会压平换行——YAML 字面块
 * （`description: |`）可在段内造出顶格指令行，模型按行读时与真实指令同形。
 * 故条目文本在这里先压平成单行再截断（压平在截断前：预算按可见内容算），
 * 转义仍归 core formatWorkflowList 单点（重复转义会变成 `&amp;lt;`）。
 * 仅空白 name 视为无效 meta（渲染空 `<name>` 无意义），走 invalids 具名上报。
 */
export function parseWorkflowMeta(content: string): WorkflowEntry | null {
	const meta = parseResourceMeta(content, "workflow");
	if (!meta || meta.kind !== "workflow") return null;
	const name = collapseToSingleLine(meta.name);
	if (name === "") return null;
	// path 由工厂 discover 从 DiscoveredResource.path 填充
	return { name, description: summarizeDescription(collapseToSingleLine(meta.description)), path: "" };
}

/** workflow 清单实例：缓存生命周期 / 发现 / 三 handler 全部经工厂骨架。 */
const injector = createResourceListInjector<WorkflowEntry>({
	kind: "workflows",
	logTag: "[workflow-list-injector]",
	parse: parseWorkflowMeta,
	// invalids 透传 core 渲染（P5 D4-3 具名上报：条目段内 invalid 行；条目为零时
	// 随工厂空态段呈现）。空数组不渲染（core 侧零字节变更）。
	format: (workflows, invalids: readonly InvalidResource[]) =>
		formatWorkflowList(workflows, {
			guide: WORKFLOW_LIST_GUIDE,
			...(invalids.length > 0 ? { invalids } : {}),
		}),
	includeTmp: true,
});

/**
 * 已装过本 injector 的 pi 实例（`WeakSet` 而非布尔：pi extension reload 会换新
 * ExtensionAPI 对象并要求 handler 重新注册，全局布尔会把 reload 后的会话锁成「不注入」；
 * 同一实例内重复调 = 双注入两段同名清单，必须结构上不可能）。
 */
const installedOn = new WeakSet<ExtensionAPI>();

/**
 * 注册 session 生命周期 handler，注入 `<available_workflows>` 段（与 subagent 注入
 * handler 链式）。幂等：同一 pi 实例只装一次——入口组合有两种形态（`src/index.ts`
 * 全量装配 / `TAIJI_WORKFLOW2=1` 的 `src/workflow2/index.ts` 独立装配），两边都调
 * 本函数，后调方拿 no-op（清单只能有一个写者：双段同名块会重复列同一批脚本）。
 */
export function setupWorkflowListInjector(pi: ExtensionAPI): void {
	if (installedOn.has(pi)) return;
	installedOn.add(pi);
	injector.setup(pi);
}
