/**
 * subagent-workflow Extension — Factory（extension 装配点）
 *
 * 合并 @zhushanwen/pi-subagents + @zhushanwen/pi-workflow 为统一包。
 * [cleanup-legacy] workflow 域合入切换：正式入口直接装配 workflow2 引擎域
 * （workflow_run / workflow_control 两工具 + /workflows /subagent-model
 * 两命令 + workflow2 生命周期挂点），旧 LauncherDeps 编排域（runWorkflow 旧引擎链、
 * workflow_script 工具、旧 subagent_batch/workflow_run/workflow_control 工具、
 * workflow_script 工具）已整体退役——注册项现为 7 tool（subagent_start /
 * subagent_manage / subagent_message / subagent_set_model + workflow_run / workflow_control
 * + message_manage）+ 3 command（subagents + workflows + subagent-model）+
 * messageRenderer（subagent-bg-notify）+ session 事件。
 *
 * 包内结构（执行运行时已迁 packages/subagent-core，本包只留注册点与宿主适配）：
 *   interface/           → 注册胶水（tools / commands / GUI mappers）
 *   host/                → pi 宿主端口实现（HostServices / NotifyDomain 的 pi 侧兑现）
 *   injectors/           → 提示注入器（engine-awareness / model-list / resource-list …）
 *   session-lifecycle.ts → 会话生命周期装配 seam（测试可注入 fake 依赖）
 *   workflow2/           → workflow2 域（引擎装配 / 三工具 / 命令 / 生命周期挂点）
 *
 * 本文件 = 组合根：只留注册（tools / commands / renderer）与装配接线。
 *
 * 架构导航见 docs/extensions/subagents/architecture.md。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { setPiHandle } from "@zhushanwen/pi-extension-logger";

// ═══ core 宿主端口接线（subagent-core 包抽离 u0-wire；实现见 src/host/pi-host.ts） ═══
import { configureCore } from "@zhushanwen/subagent-core";
import { configureNotifyDomain } from "@zhushanwen/subagent-core";
import { createPiHostServices, createPiNotifyDomainPorts } from "./host/pi-host.ts";

// ═══ 经 core barrel 消费执行域（执行运行时住 packages/subagent-core） ═══
// [U7] 引擎列表状态文件（registry → engines.json，GUI 引擎选择器数据源）
import { syncEnginesFile } from "@zhushanwen/subagent-core";
// [W11/DoD#5] registerPiEngine（inproc 'pi' 注册）已随内建引擎删除：registry 'pi'
// 由下方 syncEnginesFile 的三级发现装载 cli descriptor（engines/zcode 同理由
// registerZcodeEngine D8 薄壳承载）。
// [P3 引擎接线] 组合根登记 'zcode' 引擎（D8 薄壳：vendored 定位 cli descriptor；
// engineDataDir 默认走 common/data-dir SSOT）
import { registerZcodeEngine } from "@zhushanwen/subagent-core";
// bg-notify 送达通道 customType（notify 词表单源，与 shared/runtime/core 消费侧同源）
import { SUBAGENT_BG_NOTIFY_CUSTOM_TYPE, SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";
// [engine-awareness U3/D7-④] per-turn 引擎检测编排 + before_agent_start 链尾接线
import { setupEngineAwarenessInjector } from "./injectors/engine-awareness.ts";
// [subagent-domain-redesign §6.6 U1] fork 会话一次性提示（before_agent_start 返回 message）
import { setupForkNoticeInjector } from "./injectors/fork-notice.ts";
import { setupModelListInjector } from "./injectors/model-list-injector.ts";
import { setupModelTierListInjector } from "./injectors/model-tiers-injector.ts";
import { setupSubagentListInjector } from "./injectors/subagent-list-injector.ts";
import { setupSubagentsCascadeEvents } from "./subagents-events.ts";
import { setupWorkflowListInjector } from "./injectors/workflow-list-injector.ts";
import { setupModelEvents } from "./model-events.ts";
import { renderBgNotifyMessage } from "./interface/gui/bg-notify-render.ts";
import { renderGroupNotifyMessage } from "./interface/gui/group-notify-render.ts";
import { registerSubagentTool } from "./interface/tool/subagent-tool.ts";
import { registerMessageManageTool } from "./interface/tool/message-manage-tool.ts";
// ═══ interface/ 层（tools/commands/tui 合并） ═══
import { registerSubagentsCommand } from "./interface/command/subagents.ts";
// [subagent-model-switch U6] /subagent-model 的 RPC 通道消费实现在
// workflow2/commands.ts 注册（runId 与 subagentId 两分支同一 handler，见该文件）；
// interface/command/subagent-model.ts 的 runSubagentModelRpc 是其 subagentId 域单实现。
// 此处不得再 registerSubagentModelCommand——pi loader 的 commands.set 是后写覆盖，
// 双注册会让 subagentId 分支（聊天域热切）静默失效。
// ═══ workflow2 域（合入——引擎装配 + 注册面 + 生命周期挂点） ═══
import { mountWorkflow2Domain } from "./workflow2/index.ts";
// ═══ workflow next 域（B5/G5-2 开关分支）：TAIJI_WORKFLOW_ENGINE==="next" 时替代
// workflow2 挂载——G5-1 装配槽（assembly/bind/lifecycle/model-params）+ 本组
// tools/commands/tray。判定纯函数 shouldMountWorkflowNextDomain 在 workflow/tools.ts。
// G5-1 barrel 冻结签名：assembleWorkflowNext(deps?) → WorkflowEngine（幂等经槽）·
// bindWorkflowNextFactory(pi, engine) · getWorkflowNextAssembly(): { engine, mainSessionId? } ·
// requireMainSessionId() · resolveWorkflowModelParams(params) → WorkflowModelParams ·
// setupWorkflowNextLifecycle(pi, deps?)（deps.hooks = 托盘边沿束 scheduleTrayPush——
// G5-1 端口包装层在 dispatch/pending/deliver/publishEvent 边沿经槽调用）。
import {
  assembleWorkflowNext,
  bindWorkflowNextFactory,
  getWorkflowNextAssembly,
  requireMainSessionId,
  resolveWorkflowModelParams,
  setupWorkflowNextLifecycle,
} from "./workflow/index.ts";
import { registerWorkflowNextCommands } from "./workflow/commands.ts";
import {
  registerWorkflowNextTools,
  shouldMountWorkflowNextDomain,
  type WorkflowNextDomainDeps,
} from "./workflow/tools.ts";
import { attachWorkflowNextTrayLifecycle, scheduleWorkflowNextTrayPush } from "./workflow/tray.ts";
// ═══ 会话生命周期装配 seam（测试可注入 fake 依赖）═══
import { isDispatchedChildProcess, setupChildProcessLifecycle } from "./session-lifecycle.ts";
import { getLastEngineBaseline, setLastEngineBaseline } from "./workflow2/engine-baseline-state.ts";

// ── Factory ──────────────────────────────────────────────────

export default function subagentsWorkflowExtension(pi: ExtensionAPI): void {
  // 注入 pi handle 给全局 extension-logger，让深层代码（best-effort / error-recovery）
  // 的 getLogger("subagents") 也能走 appendEntry。两种进程形态（宿主 / 被派发子进程）
  // 都先注入——子进程形态的 identity 写入失败告警也走该通道。
  setPiHandle(pi);

  // 被派发子进程形态（禁嵌套派发）：只装配 identity 写入支撑，派发工具 / 命令 /
  // 注入器 / workflow 域不进入子进程——嵌套从能力上不存在。判据与装配件清单见
  // session-lifecycle.ts 的 isDispatchedChildProcess / setupChildProcessLifecycle。
  if (isDispatchedChildProcess()) {
    setupChildProcessLifecycle(pi);
    return;
  }

  // [u0-wire] core 宿主端口接线：core log 桥接走 pi-extension-logger。缺省态若被消费，
  // dataRoot 抛 core_host_not_configured（§3.4），接线后不再可达。
  configureCore(createPiHostServices());
  // [F1] 通知域端口无 factory 基准参数：跨 session 残留过滤基准由 core 读侧 per-call 提供。
  configureNotifyDomain(createPiNotifyDomainPorts());

  // [P3 引擎接线] 登记 'zcode'（幂等；D8 薄壳：vendored 定位 cli descriptor）。
  registerZcodeEngine();

  // ═══ model 域挂点：主 agent 模型切换 → ModelConfigService 主模型缓存 ═══
  // 事件驱动、零轮询（ADR-0122）：pi 每次用户切模型发 model_select，handler 只覆盖
  // ctxModel 一层；漏注册会让中途切模型的会话继续按 session_start 时的 ctxModel
  // 兜底（未显式传 model 的派发全部吃到旧模型）。历史：旧装配点 setupWorkflowDomain
  // 随旧 workflow 域退役后本挂点一度零注册，故生产入口在此显式接回。
  setupModelEvents(pi);

  // [U7b] 引擎列表在 extension 模块加载时即同步 engines.json（session_start 处保留
  // 幂等重写兜底 jiti 双路径/模块重载场景的刷新）。
  syncEnginesFile(getAgentDir());

  // ════════════════════════════════════════════════════════════
  //  subagents 域：tool + command + messageRenderer
  // ════════════════════════════════════════════════════════════
  registerSubagentTool(pi);
  // [v13.1 E 档] message_manage 工具面（design §6 唯一对外入口；marker 通道 manage
  // action 转发 runtime MessageManageService）。
  registerMessageManageTool(pi);
  registerSubagentsCommand(pi);
  // /fork 与 /new 的父级联关闭 handler（子代理池 CAS 转终态 + archive + worktree
  // 清理）。历史：旧装配点 setupWorkflowDomain 随旧 workflow 域退役后本挂点一度零
  // importer（/new、/fork 后旧子代理与子进程不再级联关闭），生产入口在此显式接回；
  // 与 setupModelEvents 同理——事件 handler 必须在 factory 期一次性注册，不要挪进按
  // session 装配的模块。
  setupSubagentsCascadeEvents(pi);
  pi.registerMessageRenderer(SUBAGENT_BG_NOTIFY_CUSTOM_TYPE, renderBgNotifyMessage);
  // [conformance D21] 组交付通知同族注册——pi 独立形态不再走缺省 custom 渲染。
  pi.registerMessageRenderer(SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE, renderGroupNotifyMessage);

  // ════════════════════════════════════════════════════════════
  //  injectors：before_agent_start 注入 <available_subagents> + <available_workflows>
  //  + <available_provider_models>。
  // ════════════════════════════════════════════════════════════
  setupSubagentListInjector(pi);
  setupWorkflowListInjector(pi);
  setupModelListInjector(pi);
  // 派发模型档位段（E15）：与 available_provider_models 同注入点同刷新语义；
  // 读结果发布 run 级快照（ModelConfigService），注入段与派发解析同源。主进程装配
  // 块内注册——上方 isDispatchedChildProcess 早返回保证被派发子进程天然不装（B19）。
  setupModelTierListInjector(pi);
  // [subagent-domain-redesign §6.6 U1] fork 会话一次性提示：fork 判据 = header
  // parentSession/forkEntryId，「只注入一次」靠注入 entry 自身（details.sessionId 去重）。
  // 返回 message 不碰 systemPrompt（C-pi-09）；本段其余 injector 改 systemPrompt 尾部，
  // 本 injector 与 systemPrompt 无交集（返回值只含 message 或 undefined），链序无敏感。
  setupForkNoticeInjector(pi);

  // ════════════════════════════════════════════════════════════
  //  workflow2 域（合入切换）：引擎装配 + workflow_run /
  //  workflow_control 两工具 + /workflows /subagent-model 命令 + 5 个生命周期挂点
  //  （session_start / session_shutdown / session_tree / agent_settled /
  //  before_agent_start——session_start 内部经 session-lifecycle.ts 双 Service 装配）。
  // ════════════════════════════════════════════════════════════
  //  workflow 域（B5 开关分支）：TAIJI_WORKFLOW_ENGINE==="next" → next 域，
  //  其余一切值（含未设）保持 workflow2 既有装配——flag 关闭行为不变。
  // ════════════════════════════════════════════════════════════
  if (shouldMountWorkflowNextDomain(process.env.TAIJI_WORKFLOW_ENGINE)) {
    mountWorkflowNextDomain(pi);
  } else {
    mountWorkflow2Domain(pi);
  }

  // ════════════════════════════════════════════════════════════
  //  [U7 + engine-awareness U3] before_agent_start：引擎感知注入（链尾注册，D7——
  //  段内容变化只断 system prompt 尾部 cache 前缀）。per-session lastEngine 存取
  //  收敛到 engine-baseline-state（session_start 由 SessionLifecycleResult.lastEngine
  //  播种；undefined = 未基线化，首 turn 静默基线化不发通知——D1b 语义不变）。
  // ════════════════════════════════════════════════════════════
  setupEngineAwarenessInjector(pi, {
    getLastEngine: (sid) => getLastEngineBaseline(sid),
    setLastEngine: (sid, engine) => {
      setLastEngineBaseline(sid, engine);
    },
  });
}

// ============================================================
// workflow next 域挂载（B5/G5-2）：G5-1 装配槽 + 本组 tools/commands/tray/lifecycle
// ============================================================

/**
 * 挂载 workflow next 域（TAIJI_WORKFLOW_ENGINE==="next" 分支）。注册面：2 工具
 * （workflow_run / workflow_control）+ 2 命令（/workflows / /subagent-model）+ 托盘
 * attach/detach 挂点 + G5-1 生命周期（session_start 探活/补投；shutdown/tree 中断）。
 * 宿主访问（装配槽 / model-params）经 WorkflowNextDomainDeps 注入，工具/命令/托盘
 * 面不直接依赖 G5-1 模块（单测可 fake）。
 */
function mountWorkflowNextDomain(pi: ExtensionAPI): void {
  const engine = assembleWorkflowNext();
  bindWorkflowNextFactory(pi, engine);
  const deps: WorkflowNextDomainDeps = {
    getService: () => getWorkflowNextAssembly().engine,
    getMainSessionId: requireMainSessionId,
    resolveModel: resolveWorkflowModelParams,
  };
  registerWorkflowNextTools(pi, deps);
  registerWorkflowNextCommands(pi, deps);
  attachWorkflowNextTrayLifecycle(pi, deps);
  // G5-1 lifecycle：session_start 探活/补投对账 + shutdown/tree 中断；hooks = 托盘
  // 边沿束（G5-1 端口包装层经槽调 scheduleTrayPush → 本组托盘微任务合并重推）。
  setupWorkflowNextLifecycle(pi, { hooks: { scheduleTrayPush: scheduleWorkflowNextTrayPush } });
}

// ============================================================
// 进程级单例（channel registry + dialog queue）
// ============================================================

// channel registry 经 channel-registry-access.ts 公开访问（跨扩展 API）。
// dialog queue 单例随 session_start 装配域迁居 session-lifecycle.ts
// （getOrCreateDialogQueue；消费方 = 该文件 createOrReuseServices），Symbol key
// 单定义点随迁，避免双份定义漂移。

// 跨扩展 channel handler 注册入口已收敛到 core 深路径
// `@zhushanwen/subagent-core/execution/assembly/channel-registry-access.ts`
// （getOrCreateChannelRegistry / UiChannelRegistry / ChannelHandler）。
