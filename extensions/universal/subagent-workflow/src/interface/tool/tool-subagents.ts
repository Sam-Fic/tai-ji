/**
 * Subagent Workflow Extension — subagent_batch tool（批量派发入口，一跳扁平 schema）。
 *
 * 命名（2026-10-23 裁决，自 `subagents` 改名）：本文件是 **tool**（模型调用的批量
 * 派发面，名为 `subagent_batch`——与 start/manage/message 同族 `subagent_` 前缀，
 * 且消除与 `interface/command/subagents.ts` **slash 命令**壳（`/subagents`：TUI
 * list overlay + GUI 定向消息通道）的同名异空间混淆。两者无共享状态、无调用
 * 关系——改本文件不影响命令壳，反之亦然。
 *
 * 行为契约（subagent-tool-interface-refactor §3.1.2 批量终态 / §3.3.2）：
 * - 唯一批量入口：N 个已知独立任务一次派发；handler 按固定名解析内置 `batch`
 *   模板（BATCH_SCRIPT_NAME，不经 registry 之外的第二套批机制），组装
 *   `args = {tasks}`（成员对象数组）后交 runWorkflow 执行——**不生成脚本
 *   文本**，执行形态 = 内置模板 + 一跳扁平 args 透传。
 * - 成员对象形状：tasks 元素 = {task, agent?, model?, thinkingLevel?}（schema 权威
 *   定义在 ./subagent-tool-schema.ts，与 start/manage/message 同文件供跨包契约测试
 *   import）。运行级 `agent` 由 handler 填入未指定 agent 的成员；`model` /
 *   `thinkingLevel` 不复制进成员——留空给 $MODEL/$THINKING_LEVEL 继承（workerData
 *   通路）。旧 `agents`（逗号串位置映射）与 `aggregate` 已从工具删除：出现即迁移
 *   检查 throw（typebox Object 不产 additionalProperties，schema 拒不了未知字段）。
 * - 执行形态保留间接层的原因：模板经 worker 执行模型（脚本 eval + postMessage
 *   调用协议）运载，该形态同时承载 resume 重放（脚本确定性重跑 + 已 settled 调用
 *   走 record 回放）、注入安全（workerData.scriptPath 定位 _shared，不回退当前目录）
 *   与脚本可探索性（@pi-meta 进可用 workflow 清单）——走 workflow 管道使批量派发
 *   继承持久化、journal、GUI 派生视图与断点恢复全套能力。
 *
 * 执行体选型（2026-11 批量无归约化）：批量工具专用 `batch` 模板 = 通用 `fan-out` 模板
 * 去掉 aggregate 归约节点——批量契约是「把全部成员结果原样带回」，归约是主 agent 的
 * 职责（它看得见全局意图；额外的归约成员只是一次 LLM 往返 + 一层信息损耗）。两模板
 * 共用同一收集内核（workflows/_shared/batch-collect.cjs），fan-out 保留可选 aggregate
 * 供直跑场景按需使用。
 * - 无 action 分发：status/abort 不复制，直接指路 workflow_control（runId 同体系）。
 * - 无 args 嵌套：tasks/agent/... 全在顶层（弱模型信任 schema 结构信号，
 *   两跳转译是事故高发区——对照 workflow_run 的 name+args 形态）。
 * - 批量成员是一次性成员：不可 message/续聊（workflow-origin record 由 messageHandler
 *   拒绝），结果在 run 收尾时以一条通知（notifyDone）到达。
 * - GUI 协议（容器扩展点统一 §7.4 workflow 层 2）：RPC 模式下 execute 经 withGuiAttach
 *   为 details 附加 `__gui__` 成员清单树（构造单点 buildBatchGui）——撤销 D8「isWorkflow
 *   块分支不消费故不构造」裁决（该裁决随宿主 WorkflowRow 专属行组件删除、ToolRow 通用
 *   渲染路径承接而失效；本工具从未构造过 `__gui__`，此处是新增构造而非恢复被删分支）。
 *
 * 层归属：Interface。依赖 Pi SDK + core lifecycle/registry + reentry-guard。
 */

import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Static } from "@earendil-works/pi-schema";
// GUI 协议（容器扩展点统一 §7.4 workflow 层 2：批量工具产成员清单树）。
import {
  guiComponent,
  type GuiComponent,
  type GuiRenderResult,
} from "@zhushanwen/extension-protocol";

import type { LauncherDeps } from "@zhushanwen/subagent-core";
// formatAvailableWorkflowRefs：拒单可用清单单源（core launcher，副本已并入）。
import {
  assertModelInCatalog,
  assertSlugWithinLimit,
  formatAvailableWorkflowRefs,
  getModelConfigService,
  runWorkflow,
} from "@zhushanwen/subagent-core";
import { SubagentsParams } from "./subagent-tool-schema.ts";
import {
  acquireReentryGuard,
  REENTRY_BUSY_MESSAGE,
  type ReentryGuardRef,
  releaseReentryGuard,
} from "./reentry-guard.ts";
import {
  assertNotAborted,
  buildRunSpecFromScript,
  optionSlugSuffix,
  renderTextResult,
  withGuiAttach,
} from "./tool-shared.ts";
// GUI 上下文最小子集构造（Pi ExtensionContext → 协议 GuiContext）。
import { toGuiCtx } from "../gui/gui-mappers.ts";
// 内置 workflow 资产根（core 包内置模板的布局锚定——固定执行体按路径解析的前提）。
import { builtinWorkflowsRoot } from "../../host/pi-host.ts";
import type { RunStartDetails, WorkflowToolResult } from "./tool-result.ts";

// ── Constants ────────────────────────────────────────────────

/**
 * 本工具的固定执行体（内置模板）脚本名。
 *
 * 常量而非参数：subagent_batch tool 的契约就是「把 tasks 透传给 batch 模板」——参数化会让
 * 工具的语义随脚本漂移（对照 D3「执行管道唯一」）。脚本按名经 registry 解析
 * （内置名优先链与 workflow_run actionRun 同一条，见 plan U2「复刻既有加载路径」）。
 *
 * 为什么是专用模板而非通用 fan-out：批量契约 = 纯收集（全部成员结果原样带回），无
 * aggregate 归约节点——归约由主 agent 自行完成。收集内核与 fan-out 共用
 * （workflows/_shared/batch-collect.cjs），此处只固定「哪个模板」这一个决策。
 *
 * 为什么按内置绝对路径解析而非按名（2026-11-24 合入点审查 MF-1）：发现序
 * project 级 > npm 槽（内置模板所在槽，resource-discovery 的 last-writer-wins 目标序），
 * 用户/项目里一个同名 `.pi/workflows/batch.js` 会**整体顶替**内置模板（已实证：合并结果里
 * 该名只剩 project 一条），`registry.get("batch")` 随即命中用户脚本 → 工具静默改跑它。
 * 固定执行体是 core 包资产，路径锚定才与「本工具不允许换脚本」的契约自洽——与
 * workflow_run 的「按名解析退役 → getPath 单通道」（D4-1）同方向。
 */
export const BATCH_SCRIPT_NAME = "batch";

/** 批量标签时间短码基数（Date.now() 的 36 进制形态：8 字符覆盖到 2059 年）。 */
const SLUG_TIME_RADIX = 36;

// ── Parameter schema：权威定义在 ./subagent-tool-schema.ts（成员对象形状）──

export type SubagentsToolParams = Static<typeof SubagentsParams>;

// ── Tool result types ────────────────────────────────────────

/**
 * `subagent_batch` tool 的 details。
 *
 * 单形态（无 action 判别式——本工具只有一个动作）。`__gui__`（容器扩展点统一 §7.4
 * workflow 层 2）：RPC 模式经 withGuiAttach 附加的成员清单树（构造单点 buildBatchGui），
 * 宿主 ToolRow 通用渲染路径消费；非 RPC 模式不构造。
 */
export interface SubagentsToolDetails extends RunStartDetails {
  /** 启动即返回（后台运行），恒 "running"。 */
  status: "running";
  /** 执行体模板名（恒 BATCH_SCRIPT_NAME，供程序化消费方核对）。 */
  scriptName: string;
  /** 生效标签（模型提供的 slug，或 handler 生成的 batch-<时间短码>）。 */
  slug: string;
  taskCount: number;
  __gui__?: GuiRenderResult;
}

/** Result returned by the `subagent_batch` tool's execute（公共骨架见 tool-result.ts）。 */
type SubagentsExecuteResult = WorkflowToolResult<SubagentsToolDetails>;

// ── GUI 协议构造（容器扩展点统一 §7.4 workflow 层 2）────────────────────────

/** 成员行 task 摘要截断长度（对话流树行单行可读量级；全文在 LLM 文本面与 record）。 */
const BATCH_TASK_LABEL_MAX = 80;

/**
 * 批量启动回执的成员清单树：每成员一行（label = `执行者 · task 摘要`，running/circle
 * ——启动即返回，全部成员在途）。启动时刻无成员级状态分化（成员一次性、结果经
 * notifyDone 汇总通知），树是「派发了什么」的可见清单，不是进度面。
 */
export function buildBatchGui(details: SubagentsToolDetails, tasks: SubagentsToolParams["tasks"]): GuiComponent {
  return guiComponent("list-tree", {
    items: tasks.map((member) => {
      const task = typeof member.task === "string" ? member.task.trim() : "";
      const taskLabel = task.length > BATCH_TASK_LABEL_MAX ? `${task.slice(0, BATCH_TASK_LABEL_MAX)}…` : task;
      const agent = member.agent ?? "(default)";
      return {
        label: `${agent} · ${taskLabel}`,
        status: "running" as const,
        icon: "circle" as const,
        depth: 0,
      };
    }),
  });
}

// ── helpers ──────────────────────────────────────────────────

/**
 * 生成缺省批量标签 `batch-<时间短码>`（时间短码 = Date.now() 的 36 进制形态）。
 *
 * 长度：`batch-` (6) + 8 = 14 ≤ SLUG_MAX_LENGTH (35)，数十年内形态稳定
 * （36^8 = 2.8e12 ms ≈ 2059 年）——测试锁定该不变量。
 * 空串与空白串按「未提供」处理（避免状态侧出现空标签）。
 */
export function generateBatchSlug(now: number = Date.now()): string {
  return `${BATCH_SCRIPT_NAME}-${now.toString(SLUG_TIME_RADIX)}`;
}

/** 启动返回文案（subagent-tool-interface-refactor §3.1.4 样例原文：一条通知 + 成员一次性 + 单次恢复查询出口（then stop again）+ abort 指引）。 */
function subagentsStartupText(
  slug: string,
  runId: string,
  taskCount: number,
): string {
  return [
    `Started batch '${slug}' (${runId}) — ${taskCount} members, allSettled.`,
    "Results arrive as ONE notification when the run settles. Members are one-shot; to continue a member's work, dispatch a new task.",
    `If the notification has not arrived, make ONE query: workflow_control {"action":"status","runId":"${runId}"} (then stop again).`,
    `To abort: workflow_control {"action":"abort","runId":"${runId}"}`,
  ].join("\n");
}

/**
 * 旧字段迁移检查（§3.1.2「一个版本后删除」）：`agents`（逗号串位置映射）与
 * `aggregate` 已从工具删除。pi 参数校验对未知字段静默放行（typebox Object 不产
 * additionalProperties），而旧字段出现 = 模型记忆残留的混合形状，静默忽略会丢失
 * 用户意图（失败显式上报）——显式 throw 给成员对象 / 自行归约的 Correct 形状。
 * （注：`aggregate` 在通用 fan-out 模板上仍存在，只是批量工具不再透传——批量结果
 * 由主 agent 归约，见 batch 模板头说明。）
 */
function assertNoLegacyBatchFields(params: SubagentsToolParams): void {
  if (!("agents" in params || "aggregate" in params)) return;
  throw new Error(
    "subagent_batch no longer accepts 'agents'/'aggregate' — batch members are objects now.\n" +
    'Correct (per-member executor): {"tasks":[{"task":"...","agent":"/abs/a.md"},{"task":"...","agent":"/abs/b.md"}]}\n' +
    'Correct (one executor for every member): {"tasks":[{"task":"..."}],"agent":"/abs/a.md"}\n' +
    "'aggregate' is removed: reduce the results into one conclusion yourself after the batch returns.",
  );
}

/**
 * 批量入口模型校验（§3.1.2 三层中的两层）：运行级 `model` 校验一次；成员显式
 * `model` 逐个校验并带成员下标（错误首行 source 标签 = member[i] model，模型可
 * 直接定位到第几个成员）。catalog 不可用时 fail-closed（§3.1.2：给出可操作错误，
 * 不静默跳过）——与 tool-workflow run action 的 warn+skip 降级是有意差异：成员级
 * 模型隔离是批量工具的核心契约，未校验的成员模型放行 = 契约失效。
 * `thinkingLevel` 无需入口校验：与运行级同一 StringEnum(THINKING_ORDER)（schema
 * 层即白名单），pi 参数校验拒绝非法档位。
 */
function assertBatchModelsInCatalog(params: SubagentsToolParams): void {
  const explicit: Array<{ source: string; model: string }> = [];
  if (params.model !== undefined) {
    explicit.push({ source: "run-level model override", model: params.model });
  }
  params.tasks.forEach((member, index) => {
    if (member.model !== undefined) {
      explicit.push({ source: `member[${index}] model`, model: member.model });
    }
  });
  if (explicit.length === 0) return;

  const modelService = getModelConfigService();
  if (modelService === null) {
    throw new Error(
      "Model catalog unavailable (model service not initialized) — subagent_batch cannot verify explicit member models (fail-closed). " +
      "Recovery: retry after the session has fully started (session_start injects the model registry), " +
      "or omit the model params to inherit defaults.",
    );
  }
  for (const { source, model } of explicit) {
    assertModelInCatalog(model, modelService.getModelRegistry(), { source });
  }
}

/**
 * 批量运行体（execute 主体；导出供契约测试直接调用）。
 *
 * 失败形态与恢复动作见设计 §3.1.5（本函数只做入口级 fail-fast：旧字段迁移检查、
 * tasks 缺失/空、成员 task 空白、slug 超长、显式模型目录校验；
 * batch 模板入口另有成员形状/trim 检查——run 即失败，两条路径不重复实现同一约束）。
 */
export async function runSubagentsBatch(
  params: SubagentsToolParams,
  deps: LauncherDeps,
  signal: AbortSignal | undefined,
): Promise<SubagentsExecuteResult> {
  // 旧字段迁移检查最前：旧混合形态（对象 tasks + agents/aggregate 残留）直接拿
  // 迁移指引，不被后续形状检查的通用错误遮蔽。
  assertNoLegacyBatchFields(params);

  // tasks 缺失/空数组 → 入口 throw（pi 只对 execute throw 置 isError:true；真实
  // typebox 的 minItems:1 已拦空数组，此检查是 mock/纵深防御层）。文案与其他 tool
  // 的必填参数拒单同模板（Correct: <最小正确调用例>）。
  const tasks = params.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error(
      'subagent_batch requires \'tasks\' parameter (non-empty array of member objects). Correct: {"tasks":[{"task":"..."}]}',
    );
  }

  // 成员 task 非空白（三道防线：schema minLength:1 拦空串 → 本层 trim 检查拦纯空白串
  // （带成员下标，模型可直接定位修正，先行 fail-fast）→ batch 模板入口 trim（run 侧兜底））。
  for (const [index, member] of tasks.entries()) {
    if (typeof member.task !== "string" || member.task.trim() === "") {
      throw new Error(
        `subagent_batch member[${index}] 'task' must be a non-empty prompt. ` +
        'Correct: {"tasks":[{"task":"<complete self-contained prompt>"}]}',
      );
    }
  }

  // slug 运行时护栏（与 workflow_run actionRun 对称的纵深防御；schema maxLength 是第一道关卡）
  const providedSlug = params.slug?.trim();
  assertSlugWithinLimit(providedSlug, ["tri-review", "scan-docs"]);
  // 缺省（或空白）时 handler 生成 batch-<时间短码>：受益面 = 状态侧（drawer run header /
  // run 派生视图名）；对话流块面显示的是模型 input.slug（无 input 回写通路——D8 分面声明）。
  const slug = providedSlug ? providedSlug : generateBatchSlug();

  // 显式模型入口校验（运行级一次 + 成员逐个带下标；catalog 不可用 fail-closed，§3.1.2）。
  assertBatchModelsInCatalog(params);

  // 执行体脚本按 core 内置绝对路径解析（registry.getPath——不经按名发现，project 级
  // 同名 workflow 遮蔽不到它；布局锚定见 builtinWorkflowsRoot 注释）。解析不到内置根
  // = 两种布局都定位失败（此时发现层同样扫不到内置模板），与「脚本不可用」同一 fail-fast。
  const builtinRoot = builtinWorkflowsRoot();
  const script = builtinRoot === undefined
    ? undefined
    : await deps.registry.getPath(join(builtinRoot, `${BATCH_SCRIPT_NAME}.js`));
  if (!script || !script.available) {
    const all = await deps.registry.loadAll();
    const available = formatAvailableWorkflowRefs(all);
    throw new Error(
      `Built-in workflow '${BATCH_SCRIPT_NAME}' is not available — the subagent_batch tool runs it as its batch body. ` +
      `Recovery: verify the @zhushanwen/subagent-core package ships workflows/${BATCH_SCRIPT_NAME}.js (reinstall/repair it), then retry. ` +
      `Workflows currently available:\n${available || "  (none)"}`,
    );
  }

  // D3 确定性 args 组装：成员对象数组进 args（模板参数侧，$ARGS）。运行级 `agent`
  // 填入未指定 agent 的成员（§3.1.2：成员级值优先，运行级是缺省执行者）；model /
  // thinkingLevel 不复制进成员——留空给 $MODEL / $THINKING_LEVEL 继承（经
  // buildRunSpecFromScript 的 run 级字段 → workerData 流动）。
  const runLevelAgent = params.agent;
  const args: Record<string, unknown> = {
    tasks: tasks.map((member) =>
      member.agent === undefined && runLevelAgent !== undefined
        ? { ...member, agent: runLevelAgent }
        : member,
    ),
  };

  const runId = await runWorkflow(
    buildRunSpecFromScript(script, {
      args,
      budgetTokens: params.tokens,
      slug,
      model: params.model,
      thinkingLevel: params.thinkingLevel,
    }),
    deps,
    signal,
  );

  return {
    content: [{ type: "text", text: subagentsStartupText(slug, runId, tasks.length) }],
    details: {
      runId,
      status: "running",
      scriptName: script.name,
      slug,
      taskCount: tasks.length,
      stateFile: deps.store.stateFilePath(runId),
    },
  };
}

// ── Tool registration ────────────────────────────────────────

/**
 * 注册 `subagent_batch` tool（唯一批量派发入口）。
 *
 * @param pi ExtensionAPI
 * @param deps LauncherDeps（LifecycleDeps + registry）
 * @param reentryRef reentry guard。**与 workflow_run/workflow_control 共用同一实例**（index.ts
 *   factory 内创建的单例）——三者是同一条 runWorkflow 管道的入口，共用检查避免
 *   双 guard 语义漂移；workflow-script tool 的 isScriptRunning 是另一套 flag，
 *   与本 guard 无关。
 */
export function registerSubagentsTool(
  pi: ExtensionAPI,
  deps: LauncherDeps,
  reentryRef: ReentryGuardRef,
): void {
  pi.registerTool({
    // 常驻（2026-10-23 用户裁决，ADR-0136 补记）：同日内先收起后转回常驻——
    // 批量派发是高频入口，成员对象形状首调可见性恢复 ADR-0156 决策 3 的论证
    name: "subagent_batch",
    label: "Subagent Batch",
    description:
      "Spawn multiple subagents in ONE call, collect all results together — for N INDEPENDENT tasks.\n" +
      "Each member is a one-shot batch member: you cannot message or continue it (re-dispatch instead). Results arrive as ONE notification when the whole batch settles (not per member).\n" +
      "Single subagent you can message later: `subagent_message` tool. Dependent tasks (step 2 needs step 1's result): `workflow_run` tool — batch members never see each other's results.",
    promptSnippet: "Dispatch N independent subagent tasks in one batch",
    promptGuidelines: [
      "PRIORITY: 2+ independent tasks in one dispatch (results combined by you afterwards) → call `subagent_batch` ONCE with the tasks array — do NOT issue N separate subagent_start calls and do NOT hand-build a workflow.",
      "One-shot batch members: message/fork-from is not supported; to redo or extend a member's work, dispatch a new task in a second batch.",
      // 勿等待条 / 预算纪律条 / 模型缺省继承条 三条已删（tool-declaration-slimming D1
      // 单源化→<available_subagents> 注入段 SUBAGENT_DISPATCH_SHARED_RULES 说一次，
      // 原文见 git 历史；零残留由 tool-subagents.test.ts 单源化终态断言锁定）。
      `Call shape (JSON): {"tasks":[{"task":"<task 1>","agent":"/abs/a.md"},{"task":"<task 2>"}],"slug":"<label>"} — tasks required, every element a member object (task + optional agent/model/thinkingLevel); "agent" also accepts a run-level default executor.`,
      "Anti-patterns: nesting tasks under an 'args' key (top-level); the removed 'agents' comma-string / 'aggregate' params (per-member 'agent' / run-level 'agent' / reduce results yourself instead); dispatching dependent steps in one batch (chain across messages or use the `workflow_run` tool); treating batch results as verified without checking.",
      "Run control (status/abort) lives in the `workflow_control` tool — use the runId printed in this tool's output.",
    ],
    parameters: SubagentsParams,

    async execute(
      _toolCallId: string,
      params: SubagentsToolParams,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      _ctx: ExtensionContext,
    ): Promise<SubagentsExecuteResult> {
      // throw（W4b 契约）：pi 只对 execute throw 置 isError:true，返回值里的 isError
      // 被 agent-loop 丢弃——错误一律 throw（abort 前置判定收敛在 tool-shared）。
      assertNotAborted(signal);
      // reentry guard：与 workflow_run/workflow_control 共用（acquire 失败时尚未持有 guard，throw 前无需 release）
      if (!acquireReentryGuard(reentryRef)) {
        throw new Error(REENTRY_BUSY_MESSAGE);
      }
      try {
        // [容器扩展点统一 §7.4 workflow 层 2] RPC 模式附加 __gui__ 成员清单树（attach
        // 入参 = result.details——workflow_run 同款结构兼容陷阱；构造需要 tasks 原文，
        // details 只携带 taskCount，经闭包捕获入参传入）。
        const started = await runSubagentsBatch(params, deps, signal);
        return {
          ...started,
          details: withGuiAttach(started.details, toGuiCtx(_ctx), (details) =>
            buildBatchGui(details, params.tasks),
          ),
        };
      } finally {
        releaseReentryGuard(reentryRef);
      }
    },

    renderCall(args: Record<string, unknown>, theme: Theme, _context?: unknown) {
      // 单行标题：subagent_batch <N tasks> · <slug>（TUI 惯例同 workflow_run 的 renderCall）
      const count = Array.isArray(args.tasks) ? args.tasks.length : 0;
      const bulk = count > 0 ? ` ${count} tasks` : "";
      const slug = optionSlugSuffix(args.slug, theme);
      return new Text(
        theme.fg("toolTitle", theme.bold("subagent_batch ")) +
          theme.fg("muted", bulk) +
          slug,
        0,
        0,
      );
    },

    renderResult: renderTextResult,
  });
}
