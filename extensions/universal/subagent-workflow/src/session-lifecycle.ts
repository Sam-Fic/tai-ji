/**
 * session-lifecycle — 会话生命周期装配 seam（bootstrap seam）。
 *
 * 随迁内容 = 原组合根 index.ts session_start handler（:336-613）的六职责，原样搬移
 * （D2 纪律：本文件不改行为；行为变更点——检查合一 / lazyDeps getter 化（10 成员
 * 检查触发对象，偏差 #10）——留在 index.ts，各自独立成条）：
 *   1. identity env→appendEntry 重建（类型 13 字段含 1 个 @deprecated，写入 12）
 *   2. notify ledger host 装配 + 重启恢复（unified-delivery 波 2 退役：投递归
 *      delivery-port 由 pi-notify session_start 恒装配（W 合包后装配义务自 base-tools 迁入 notify），本包零装配义务）
 *   3. 双 Service 装配 + initSession（createOrReuseServices 封装，单例语义 D8）
 *   4. GC / manifest tmp 清扫（[U4c/D6] promote 退役）/ 索引重建（[U4c/G1] boot 全量路径）/ worktree 恢复 / 保留维护回合兜底（[W1/D5] session_start 触发）
 *   6. SAR + engine 基线（经 SessionLifecycleResult 返回，sessionState 写入留在组合根）
 *
 * 测试入口：deps（SessionLifecycleDeps）注入 fake 即可验证装配行为，无需挂载整个
 * index.ts 整类打桩（设计 §3.1 使用者视角样例）。
 */

import * as fs from "node:fs";
import * as path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { setCanvasReviewerDispatcher } from "@zhushanwen/extension-protocol";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { oncePerProcess, toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";
// ═══ core 宿主端口消费（随迁块的依赖；production 默认实现住本文件） ═══
import { getOrCreateChannelRegistry } from "@zhushanwen/subagent-core";
import { DialogGlobalQueue } from "@zhushanwen/subagent-core";
import { syncEnginesFile } from "@zhushanwen/subagent-core";
import { createUiRequestHandlerForMode } from "@zhushanwen/subagent-core";
import {
  getModelConfigService,
  ModelConfigService,
  setModelConfigService,
} from "@zhushanwen/subagent-core";
import { IDENTITY_CUSTOM_TYPE, type SubagentIdentityData } from "@zhushanwen/subagent-core";
import { startEngineArtifactGcTimer } from "@zhushanwen/subagent-core";
// [W1 / D5] session_start 兜底触发点的统一保留维护回合：入口 + 目录锚——record 域 =
// getSubagentRecordsDir（分区键 mainSessionId，布局单源在 core）；run 域清理随旧
// record 形态退役（orphan-run-reap 对账段随 [cleanup-legacy] 一并拆除）。
import { runRetentionMaintenanceSweep } from "@zhushanwen/subagent-core";
import { getSubagentRecordsDir } from "@zhushanwen/subagent-core";
// [branch-sandbox-resume B7②] 树导航门的折叠事实单源（workflow 域 barrel：
// isWorkflowRunId 只认 wf-<uuid> 新格式；readRunLogEvents + replayRun 与引擎/读侧
// 同一折叠；目录经 workflowRunsDir 推导）。
import { deriveWorkflowName, isOwnerAlive, isWorkflowRunId, readRunLogEvents, replayRun, workflowRunsDir } from "@zhushanwen/subagent-core/workflow";
import { ENV_MAIN_SESSION_ID } from "@zhushanwen/subagent-core";
import {
  getSubagentService,
  setSubagentService,
  SubagentService,
} from "@zhushanwen/subagent-core";
import { SubprocessAgentRunner } from "@zhushanwen/subagent-core";
import { WorktreeManager } from "@zhushanwen/subagent-core";
// [engine-awareness D1b] lastEngine 基线归一（随迁块 6 消费）——normalizeEngineId
// 单一权威源在 core，直连 barrel（engine-awareness 的历史再导出范围已删，dev 侧
// 「导入侧折叠直连」语义）
import { normalizeEngineId } from "@zhushanwen/subagent-core";
import { countUnsettledDeliveriesFor } from "./delivery-records-count.ts";
// [subagent-message-steer] busy 受理承诺存储（SubagentServiceInit.createChatDeliveryStore
// 端口的宿主实现）+ 启动重放触发点（service 创建后 fire-and-forget 补投扫描）。
import { createChatDeliveryStoreFor } from "./chat-delivery-store.ts";
import { GLOBAL_SLOT_KEYS } from "@zhushanwen/subagent-core";

// 模块级 logger（与原 index.ts 同 component 名；setPiHandle 注入后自动走 appendEntry）
const logger = getLogger("subagents");

// ── 主 session 文件解析（随迁为 module 私有，唯一消费方是随迁块） ─────────────────

// 模块级缓存：主 session 的 sessionFile（fork source 解析用）。
// [搬移注] 原为 index.ts factory 闭包状态，随 createOrReuseServices 域整体随迁为
// module 级：生产形态 extension factory 每进程实例化一次，闭包与 module 级等价；
// 每次 session_start 都无条件刷新此缓存（见下方搬移块），/resume /fork 复用实例时
// getter 读到的恒为最新值（SR-3 语义不变）。
let cachedMainSessionFile: string | undefined;

function getCachedMainSessionFile(): string | undefined {
  return cachedMainSessionFile;
}

/**
 * 按 sessionId 解析主 session 文件路径（文件名约定 `<ISO 时间戳>_<sessionId>.jsonl`）。
 * [E2E 实测] attach 场景下 ctx.sessionManager.getSessionFile() 会返回前一 session 的
 * 文件（session_start(root=01a01bf5) 时仍返回刚新建 session 的路径）——恢复逻辑
 * 读错文件会整段漏判。此处按 id 从 sessions 目录解析为准；新 session 文件未 flush
 * 时（AGENTS.md 规则 6：首条 assistant 消息前可能不存在）返回 undefined，调用方
 * （fork 解析 / 孤儿恢复）对该场景本就无 entry 可读。
 *
 * 布局对齐 pi 实装 getSessionsDir（config.js）：session 文件落
 * `<agentDir>/sessions/<encoded-cwd>/` 子目录（session-manager.js——`--<cwd 编码>--`
 * 目录内 `<ts>_<sessionId>.jsonl`；与 collectAliveWorkflowRunReferences 同一布局
 * 锚点）。子目录枚举 + 文件名后缀段 `<ts>_<sessionId>.jsonl` 匹配，slug 目录名不
 * 解析（pi 编码规则演进不影响按 id 命中）。任一层 readdir 失败（sessions 根不存在
 * 等）返回 undefined，调用方回落 getSessionFile()。
 *
 * [pi 锚点 ADR-0063 I4] getSessionFile attach 语义：返回 `this.sessionFile` 字段
 * （pi-mono coding-agent/src/core/session-manager.ts :1011-1013），该字段仅在
 * _setSessionFile（:884/:895-896，constructor 显式路径或 setSessionFile）与
 * newSession（:953 生成 `<ts>_<sessionId>.jsonl`）时写入——session_start 事件时点
 * extension ctx 持有的 sessionManager 若尚未重绑到 root session，getSessionFile
 * 仍回旧值（与 E2E 实测一致）。clone v0.84.2 核对，实装 0.84.4。
 */
/** sessions 根下的 encoded-cwd slug 子目录绝对路径列表（布局锚点 = `<agentDir>/sessions`
 *  对齐 pi 实装 getSessionsDir，详注见 resolveMainSessionFileById 与
 *  collectAliveWorkflowRunReferences）。readdir 失败原样上抛——错误分通道
 *  （catch-all 回落 / ENOENT 空态分流）归各调用方。 */
function listSessionSlugDirs(agentDir: string): string[] {
  const sessionsRoot = path.join(agentDir, "sessions");
  return fs
    .readdirSync(sessionsRoot, { withFileTypes: true })
    .filter((ent) => ent.isDirectory())
    .map((ent) => path.join(sessionsRoot, ent.name));
}

function resolveMainSessionFileById(sessionId: string): string | undefined {
  let slugDirs: string[];
  try {
    slugDirs = listSessionSlugDirs(getAgentDir());
  } catch {
    return undefined;
  }
  const suffix = `_${sessionId}.jsonl`;
  for (const dir of slugDirs) {
    try {
      const match = fs.readdirSync(dir).find((f) => f.endsWith(suffix));
      if (match !== undefined) return path.join(dir, match);
    } catch {
      continue; // 单子目录读失败继续其余（宁回落 getSessionFile，不中断装配）
    }
  }
  return undefined;
}

/**
 * [session-store-layout-inversion D2/D3] workflow 域 run 状态目录（session 存储树内
 * `<root>/<mainSessionId>/workflow/runs/`）——分区键 = mainSessionId，目录绑定 session
 * 生命周期（/new /resume 换 sid 须跟切，record 随整树回收）。
 *
 * 旧形态（slug 探测 `<agentDir>/sessions/<cwd-slug>/workflow-state/`，已知限制 =
 * slug 锚 process.cwd() 而非 session cwd）随布局反转退役——cwd 分区键消除后
 * 「跨目录 resume 读写错位」的限制一并消失，登记的限制无需再保留。
 *
 * 分区键取值与 core SessionBaselines.initSession 同式（env 贯穿优先 → 本 session id
 * 兜底）：子进程经 PI_SUBAGENT_MAIN_SESSION_ID 落到 ROOT 树，根进程 = 自己的 sid。
 */
export function resolveMainSessionId(ctx: ExtensionContext): string {
  const envRoot = process.env[ENV_MAIN_SESSION_ID];
  return envRoot !== undefined && envRoot !== "" ? envRoot : ctx.sessionManager.getSessionId();
}

/**
 * session 存储树根的 state 目录触发点（孤儿对账 / 保留维护回合的枚举对象）。
 *
 * [session-store-layout-inversion D3] 旧形态枚举 `<agentDir>/sessions/<slug>/workflow-state/`
 * 全目录 + agentDir 根回退；新形态枚举 `<root>/` 一级 sid 目录的 workflow/runs/。
 * 枚举实装单源在 core listWorkflowRunsDirs（extension 不 import @taiji/shared——
 * 包边界，布局公式经 core barrel 消费）。
 */

// ── [裁决点 7] 存活 session 引用集采集（壳侧注入点，core 不 import pi SDK）──────
//
// 全池 session 文件流式扫描（sessions 根 + 全 slug 子目录的 *.jsonl），逐文件
// 提 workflow run 的注册引用并集——v2-only：只认 v2 注册条目（workflow-record
// custom entry，data.kind === "registered" → data.runId）。v1 全量快照条目 /
// pre-W17 link 指针条目不再解析（用户 2026-10-30 裁决：无 v1/link 存量数据，
// 旧格式条目按不存在处理——两侧读侧语义一致，均与 jsonl-run-store loadAll
// 的 v2-only 发现域对齐）。
//
// 行预过滤（customType 子串）+ 逐行 JSON.parse 的宽容扫描：单文件解析失败跳过
// （坏文件不阻断整回合——引用集缺侧 = 宁保留方向：少采集到的 run 引用会使其
// 进观察期而非直接删除，宽限窗兜底）。成本量级 = 全池文件流式扫描，秒级～
// 十秒级（设计「实现落点」登记的实测预期——每 session_start 一次，oncePerProcess
// 检查下进程内单跑）。

// ── 进程级单例（dialog queue；原 index.ts module 级随域搬移） ────────────────────
//
// channel registry 经 channel-registry-access.ts 公开访问（跨扩展 API），不在此列。
// dialog queue 仍为本模块私有单例——消费方 = 本文件 createOrReuseServices +
// index.ts session_shutdown（flush L2 pending dialog）。

const DIALOG_QUEUE_KEY = Symbol.for(GLOBAL_SLOT_KEYS.dialogQueue);

/** 获取或创建进程级 dialog queue 单例。
 *  L2 跨子进程串行队列——所有子进程的 dialog 类请求共享同一队列实例。 */
export function getOrCreateDialogQueue(): DialogGlobalQueue {
  let queue = Reflect.get(globalThis, DIALOG_QUEUE_KEY) as DialogGlobalQueue | undefined;
  if (!queue) {
    queue = new DialogGlobalQueue();
    Reflect.set(globalThis, DIALOG_QUEUE_KEY, queue);
  }
  return queue;
}

// ── deps 契约（SessionLifecycleDeps）与装配结果 ─────────────────────────────────

/** createOrReuseServices 返回值。reused 标志仅供测试断言与日志——禁止据其跳过
 *  initModel/initSession（D8：reused=true 跳过 init 会让上一 session 的
 *  uiRequestHandler/sessionId 残留）。 */
export interface ServicesBundle {
  service: SubagentService;
  modelService: ModelConfigService;
  reused: boolean;
}

/** 组合根可注入的装配依赖。全部可选：undefined 时走生产默认实现（住本文件）；
 *  测试传 fake 逐项覆盖。 */
export interface SessionLifecycleDeps {
  /**
   * 双 Service 装配工厂（随迁块 3）。默认 = createOrReuseServices：完整保留
   * existing-??-new + 仅 !existing 时 set 的单例语义（D8——jiti 多实例分裂靠
   * globalThis Symbol 单例防护，/resume /fork 复用既有实例）。裸 new 禁止绕过
   * 单例检查出现在默认实现里（否则每个 session_start 新建实例，GC timer 翻倍、
   * record store 状态分裂）。
   */
  createServices?: (pi: ExtensionAPI, ctx: ExtensionContext) => ServicesBundle;
  /**
   * worktree reaper（随迁块 4 的 ADR-035 启动恢复扫描）。默认 = 每次扫描新建
   * WorktreeManager（现状语义：无状态扫描器，无单例诉求）。测试注入 fake
   * （如 scanCalls 计数）观察扫描行为，见设计 §3.1 使用者视角样例。
   */
  worktreeManager?: Pick<WorktreeManager, "scan">;
}

/** setupSessionLifecycle 的入参（session_start 事件 reason 承载）。 */
export interface SessionStartOptions {
  /**
   * session_start 事件 reason（pi SessionStartEvent.reason，SDK 锚定）。缺省视为
   * 非 reload。
   */
  reason?: string;
}

/** setupSessionLifecycle 装配结果——组合根据此写入 per-session sessionState。 */
export interface SessionLifecycleResult {
  sessionId: string;
  /** per-session SAR（subagentService 委托目标）。 */
  runner: SubprocessAgentRunner;
  /** session 上下文（notifyDone 需要 GuiContext） */
  ctx: ExtensionContext;
  /** [engine-awareness D1b] 上一次已知默认引擎（session_start 初始化，per-turn 检测
   *  diff 基准）。undefined = 初始化时 config 读失败——首 turn 检测遇 undefined
   *  静默基线化，不算变更、不发通知（防首 turn 伪通知）。 */
  lastEngine?: string;
}

// ── 双 Service 装配（随迁块 3 封装；D8 单例语义关键不变量） ───────────────────────

/**
 * 双 Service 装配：getSubagentService() ?? new + 仅 !existing 时 set 的整段原样保留
 * （jiti 多实例分裂靠 globalThis Symbol 单例防护，/resume /fork 复用既有实例——
 * SR-3/SR-4）。initModel/initSession 对 new 与 reused 均无条件执行：
 * - SR-3：/resume /fork 复用实例时注入 handler 覆盖旧值、更新 sessionId；
 * - SR-4：dialogQueue 注入（session-runner child close 时清 L2 pending dialog）。
 * reused 返回标志仅供测试断言与日志，不存在任何「reused=true 跳过 init」分支。
 */
function createOrReuseServices(pi: ExtensionAPI, ctx: ExtensionContext): ServicesBundle {
  const agentDir = getAgentDir();
  const cwd = ctx.cwd;
  const existingService = getSubagentService();
  const existingModelService = getModelConfigService();
  const modelService = existingModelService ?? new ModelConfigService({ agentDir, cwd });
  // [v13.1 D1a] countUnsettledDeliveries 宿主注入（波 3 报告 §3.2 登记的接线项）：
  // close 回执 pending:N 的数据源 = 磁盘投递记录（delivery-records/<subagentId>.jsonl，
  // 口径/路径单源在 session-delivery；读失败/裸 pi 缺 dataDir → undefined = 回执省略
  // pending 字段不虚构 0）。实现见 ./delivery-records-count.ts。
  // [subagent-message-steer] busy 受理承诺存储端口同批注入（同目录不同键族：本工厂
  // 键 = record.id；实现 ./chat-delivery-store.ts）。缺席端口 = 裸 pi 宿主 → busy
  // 回落忙时拒绝（core 侧语义，不静默丢）。
  const service = existingService ?? new SubagentService({ cwd, modelService, getMainSessionFile: getCachedMainSessionFile, countUnsettledDeliveries: countUnsettledDeliveriesFor, createChatDeliveryStore: createChatDeliveryStoreFor });

  modelService.initModel({
    modelRegistry: ctx.modelRegistry,
    sessionId: ctx.sessionManager.getSessionId(),
    ctxModel: ctx.model ?? undefined,
    // 四象限「都不指定」的档位继承源——主 agent 跑什么档，派发的子代理就继承什么档。
    ctxThinking: ctx.thinkingLevel,
  });

  // ── W3: handler 注入链路接通 ──
  // 进程级单例：channel registry + dialog queue 跨 session 复用
  //（与 SubagentService 单例模式一致，globalThis Symbol 持有避免 jiti 多实例分裂）。
  const channelRegistry = getOrCreateChannelRegistry();
  const dialogQueue = getOrCreateDialogQueue();
  const uiRequestHandler = createUiRequestHandlerForMode(ctx, channelRegistry, dialogQueue);

  // 主 session 文件：按 sessionId 解析（getSessionFile() 在 attach 场景会返回前一
  // session 的文件，E2E 实测），未 flush 的新 session 回退 getSessionFile()。
  // 值直传 initSession——jiti 多实例分裂下闭包缓存（cachedMainSessionFile）不跨
  // 实例共享，恢复逻辑经缓存读会拿到滞后一个事件的值（E2E 实测 ENOENT 漏判）；
  // 缓存本身保留给既有 getter 消费者（fork source 解析）。
  cachedMainSessionFile =
    resolveMainSessionFileById(ctx.sessionManager.getSessionId()) ??
    ctx.sessionManager.getSessionFile() ??
    undefined;

  service.initSession({
    pi,
    sessionId: ctx.sessionManager.getSessionId(),
    mainSessionFile: cachedMainSessionFile,
    // 注入 ctx.ui.setWidget 作为 streaming sink（只绑方法，不持有整个 ctx）。
    // background subagent 执行期间，text_delta 经 SubagentStream 合并后由此通道转发。
    // [W1 修复] ctx.mode === 'rpc' 检查：TUI/json/print 下 streamSink = undefined（无 widget 噪音），
    // rpc mode（GUI/taiji）下保持原行为（ctx.ui.setWidget → sidecar → chatStore）。
    // streamSink API 不变（SubagentStream.onDelta 仍可调，只是 TUI 下 stream 不会被创建）。
    streamSink: ctx.mode === "rpc"
      ? { setWidget: (key, lines) => ctx.ui.setWidget(key, lines) }
      : undefined,
    // [#24][D4-④] uiRequestHandler 单一注入入口 = initSession 参数（原
    // setUiRequestHandler 方法已随 D4 拆分删除）。SR-3 语义保留：无论 new 还是
    // existing（/resume /fork 复用），session_start 都注入 handler 覆盖旧值；
    // headless 下工厂返回 undefined → 传 null（显式清空语义，防上一个 session 的
    // handler 残留——与原 setUiRequestHandler(undefined) 行为等价）。
    uiRequestHandler: uiRequestHandler ?? null,
    mode: ctx.mode,
    // SR-4：注入 L2 dialog 队列——session-runner child close 时调 rejectChildDialogs
    // 清理该 child 在 L2 的 pending dialog，防全局死锁（C1 修复：清理路径接通）。
    dialogQueue,
    // [竞态修复] 注入 ctx.isIdle：notifier flush 在主 agent busy 时退避，idle 后再
    // sendMessage(triggerTurn)，规避 agent_end→finishRun 窗口里走 steer 分支丢失通知。
    isIdle: () => ctx.isIdle(),
  });

  const reused = existingService !== null;
  if (!existingService) {
    setModelConfigService(modelService);
    setSubagentService(service);
    // canvas 审查编排的 reviewer 派发槽（A4：pi-canvas 不 import subagent-core，
    // 端口由本域装配后注入；重复装配幂等覆盖）
    setCanvasReviewerDispatcher(service);
  }

  // [subagent-message-steer] 启动重放：上次进程生命周期内受理未结清的 busy 消息承诺
  // 在本边沿补投（drainQueuedForReplay 收窄闸内：archived/workflow/在途回合跳过）。
  // fire-and-forget（无人在场的承诺持久在盘，不轮询不自杀——ADR-0190）；fresh 与
  // reused 实例都跑（/resume /fork 也会带出上一 session 周期的未结清承诺）。首启
  //（进程刚 spawn）时承诺集通常为空，扫描零成本。
  try {
    service.replayQueuedChatDeliveries();
  } catch (e) {
    logger.warn(`[subagents] chat delivery replay failed at session_start: ${e instanceof Error ? e.message : String(e)}`);
  }

  return { service, modelService, reused };
}

// ── 装配分组 helper（复杂度消减提取；调用序 = 原内联序，行为不变） ────────────────

/**
 * [M4] identity 子进程写入（V2 决策 5）。
 *
 * 子进程经 env（PI_SUBAGENT_*）接收自己的 identity，在 session_start 用 pi.appendEntry
 * 写 subagent-identity custom entry。pi 自动生成 id/parentId → message tree 连续。
 * 旧实现父进程 fs.appendFileSync 补写的 custom entry 缺 id/parentId → 污染 _buildIndex
 * leafId 指针 → message tree 断成两棵 → 多回合对话丢上下文（bug 根因）。
 * 主/子进程判定：PI_SUBAGENT_SELF_SUBAGENT_ID 仅 session-runner spawn 子进程时注入，
 * 主进程无此 env → 跳过（identity 只在子进程写一次）。失败记日志不阻断（设计 §3.4）。
 */
function appendSubagentIdentityEntry(pi: ExtensionAPI): void {
  const selfSubagentId = process.env.PI_SUBAGENT_SELF_SUBAGENT_ID;
  if (!selfSubagentId) return;
  try {
    // [Batch B-4] mode（PI_SUBAGENT_MODE）随 ExecutionMode 退役停写：identity entry
    // 不再携 mode 键（存量 identity entry 的 mode 键读侧自然忽略）。
    const identity: SubagentIdentityData = {
      id: selfSubagentId,
      agent: process.env.PI_SUBAGENT_AGENT ?? "",
      task: process.env.PI_SUBAGENT_TASK ?? "",
      slug: process.env.PI_SUBAGENT_SLUG,
      startedAt: Number(process.env.PI_SUBAGENT_STARTED_AT ?? Date.now()),
      mainSessionId: process.env.PI_SUBAGENT_MAIN_SESSION_ID,
      parentSubagentId: process.env.PI_SUBAGENT_PARENT_SUBAGENT_ID,
      depth:
        process.env.PI_SUBAGENT_DEPTH !== undefined
          ? Number(process.env.PI_SUBAGENT_DEPTH)
          : undefined,
      forkDepth:
        process.env.PI_SUBAGENT_FORK_DEPTH !== undefined
          ? Number(process.env.PI_SUBAGENT_FORK_DEPTH)
          : undefined,
      // [review round2] worktree 隔离标志（session-runner 注入）：跨重启重建路径据此
      // 拒绝续聊（handle 不可序列化，reattach 不可行）。
      worktree: process.env.PI_SUBAGENT_WORKTREE === "true",
    };
    pi.appendEntry(IDENTITY_CUSTOM_TYPE, identity);
  } catch (err) {
    logger.warn("[subagents] identity appendEntry failed in session_start", {
      reason: toErrorMessage(err),
    });
  }
}

/**
 * 当前进程是否「被派发的 subagent 子进程」。
 *
 * 判据 = PI_SUBAGENT_SELF_SUBAGENT_ID 非空（引擎 spawn 链 child-env 的
 * applyLinkageIdentityKeys 每次派发注入的自身 record id；主进程与人工 export
 * 空值均不命中）——与 appendSubagentIdentityEntry 的身份写入判据同一 env 键。
 * 显式传 env 供测试注入。
 */
export function isDispatchedChildProcess(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(env.PI_SUBAGENT_SELF_SUBAGENT_ID);
}

/**
 * 被派发子进程的精简生命周期装配（禁嵌套派发）。
 *
 * 子进程内本扩展只保留支撑件：session_start 写 subagent-identity entry（消费方
 * session-reader 家族判定 + session-reconstructor 跨重启重建）。派发件（7 工具 /
 * 3 命令 / 4 注入器 / workflow 域事件族 / 引擎注册 / engines.json 同步）一概不装
 * ——嵌套派发从能力上不存在；宿主进程形态见 index.ts 全量装配。
 */
export function setupChildProcessLifecycle(pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    appendSubagentIdentityEntry(pi);
  });
}

/**
 * 随迁块 4 的进程级维护三连（各 try-catch「失败记日志不阻断」，设计 §3.4）：
 * 引擎运行日志 TTL 回收 / ADR-035 manifest tmp 恢复 / ADR-035 worktree reaper 扫描。
 * （[modeless 波5] 原 [E1] sync 批崩溃恢复接线已摘除；[collect 退役] core 侧
 * recoverSyncCollectBatch 方法本体已删——sync 批机制不存在，无恢复侧可接线。）
 */
async function runProcessLevelMaintenance(
  agentDir: string,
  ctx: ExtensionContext,
  service: SubagentService,
  deps: SessionLifecycleDeps,
): Promise<void> {
  try {
    // 引擎运行日志 TTL 回收（30 天 mtime）+ worktree .patch 孤儿清扫（同 TTL，仅
    // *.patch 两层枚举——按 branch 命名无会话锚，级联引用并集无锚可达，唯一 mtime
    // 兜底通道）属进程级维护——oncePerProcess 检查防双跑（u-audit-fix）。接线即扫
    // 一次 + 24h 定时复扫（unref 不 hold 进程退出，对齐 main 侧 log-retention 形态）。
    // 子代理会话文件（*.jsonl / sidecar / manifest / *.events）不在本维护面——回收归
    // 删主会话级联（runtime session-content-cascade，2026-10-12 裁决）。
    oncePerProcess("subagent-workflow:engine-artifact-gc", () =>
      startEngineArtifactGcTimer());
  } catch (err) {
    logger.warn("[subagents] engine event log gc failed", {
      reason: toErrorMessage(err),
    });
  }

  // ADR-035 启动清扫：manifest tmp 残留（崩溃打断的 writeManifest 留下）。
  // [U4c / D6] tmp 恢复退役为静默删除——manifest 已是可丢可重建缓存（权威 =
  // `.state`，重建走下方 rebuildIndexes 钩子），promote 半写 tmp 的恢复语义失效。
  // 扫描属进程级维护——oncePerProcess 检查防双跑（u-audit-fix）；第二派发重放首次
  // Promise（结果缓存语义），deleted 计数日志可能重打，无文件副作用。
  try {
    const swept = await oncePerProcess("subagent-workflow:sweep-manifest-tmp-files", () =>
      service.recoverManifestTmpFiles());
    if (swept.deleted > 0) {
      logger.warn(`[subagents] manifest tmp sweep: ${swept.deleted} stale tmp file(s) removed (manifest is rebuildable cache)`);
    }
  } catch (err) {
    logger.warn("[subagents] manifest tmp sweep failed", {
      reason: toErrorMessage(err),
    });
  }

  // [U4c / G1] 缓存降级重建（boot 全量路径）：boot revive 已完成（createOrReuseServices
  // 内 initSession 的孤儿恢复/可重连 entry 重建落盘先于本 helper），此处全量重建可丢
  // 缓存——manifest 幂等补缺 + sessions-index 经首扫自愈重写。进程级维护（磁盘域
  // 全量），oncePerProcess 检查防双跑；/resume /fork 同进程复用实例时跳过（惰性查询
  // 兜底，且终态写点本身维持 manifest 就位）。
  try {
    oncePerProcess("subagent-workflow:rebuild-record-indexes", () =>
      service.rebuildIndexes());
  } catch (err) {
    logger.warn("[subagents] record index rebuild failed", {
      reason: toErrorMessage(err),
    });
  }

  try {
    // ADR-035：worktree reaper 扫描（git/rm 进程操作 + 注册表/目录扫描）属进程级
    // 维护——oncePerProcess 检查防双跑（u-audit-fix）。默认每次扫描新建
    // WorktreeManager（现状语义）；deps.worktreeManager 供测试注入 fake（scanCalls 计数）。
    await oncePerProcess("subagent-workflow:worktree-scan", async () => {
      const wtm = deps.worktreeManager ?? new WorktreeManager(agentDir);
      await wtm.scan();
    });
  } catch (err) {
    logger.warn("[subagents] worktree reaper scan failed", {
      reason: toErrorMessage(err),
    });
  }

  // [W1 / D5] session_start 兜底触发：统一保留维护回合（冷启动即清——进程首启
  // 无任何新写时的清理机会，覆盖「崩溃后重开的会话」历史遗留）。目录锚 =
  // mainSessionId 分区（[session-store-layout-inversion D2/D3]）：
  // getSubagentRecordsDir(rootSid)（`<root>/<rootSid>/subagents/records/`）；
  // 旧 run 域锚（.record.jsonl 形态）随 [cleanup-legacy] 退役。
  // 进程级维护幂等，oncePerProcess 检查防双跑；/resume /fork 同进程复用时跳过
  // （record-only 会话的持续累积由 record 首写触发点 SubagentStore.register 覆盖）。
  try {
    await oncePerProcess("subagent-workflow:retention-maintenance-round", async () => {
      const mainSessionId = resolveMainSessionId(ctx);
      await runRetentionMaintenanceSweep(
        {
          recordsDir: getSubagentRecordsDir(mainSessionId),
        },
        {},
        {
          warn: (msg: string) => logger.warn(`[subagent-workflow] ${msg}`),
          debug: (msg: string) => logger.debug(`[subagent-workflow] ${msg}`),
          toMsg: (err: unknown) => toErrorMessage(err),
        },
      );
    });
  } catch (err) {
    logger.warn("[subagents] retention maintenance round failed", {
      reason: toErrorMessage(err),
    });
  }
}

// ── 单一装配入口 ─────────────────────────────────────────────────────────────────

/**
 * 会话生命周期装配单一入口（bootstrap seam，D1）。index.ts 的 session_start 退为
 * `await setupSessionLifecycle(pi, ctx, makeLifecycleDeps())`。
 *
 * 错误处理语义原样保留（设计 §3.4）：identity/cleanup 各 try-catch
 * 「失败记日志不阻断」；kill-9 恢复 save 失败 error 日志不阻断其余 run（下次
 * session_start 幂等重试）。
 */
// ── [branch-sandbox-resume B7②] 树导航运行态门（主会话撤回/编辑拦截的 pi 侧背面）──

/** session_before_tree 门是否已在本 extension runner 上注册（module 级；jiti reload 后归零 → 新 runner 重注册）。 */
let treeGateRegistered = false;

/** 树导航事件的 pi handler 签名（只消费 ctx；事件载荷含 preparation/signal 不需；ui 可选防非 GUI 上下文缺席）。 */
type TreeGateCtx = {
  sessionManager: { getSessionId(): string };
  ui?: { notify?: (message: string, level?: "info" | "warning" | "error") => void };
};

type BlockingWorkflowRun = { runId: string; workflowName: string };

/**
 * 本会话阻断树导航的运行中 workflow run 集合（磁盘折叠事实单源：扫描 workflow/runs/*.jsonl，
 * 折叠 status === running）。排除 owner 已死的残留 run（`isOwnerAlive(run.owner) === "dead"`，
 * 无 owner 按 unknown 保守阻断）——与删除门 `listBlockingWorkflowRuns` 的 `ownerAlive !== 'dead'`
 * 排除判据一致，避免进程崩溃留下的 stale running 记录永久卡死撤回/回退。
 * 读错单文件保守跳过（门是撤回背壑不是恢复侧，不可读 ≠ 在途，不阻断导航）。
 */
async function collectBlockingWorkflowRuns(mainSessionId: string): Promise<BlockingWorkflowRun[]> {
  let runsDir: string;
  try {
    runsDir = workflowRunsDir(mainSessionId);
  } catch {
    return [];
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(runsDir);
  } catch {
    return [];
  }
  const running: BlockingWorkflowRun[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".jsonl")) continue;
    const runId = entry.slice(0, -".jsonl".length);
    if (!isWorkflowRunId(runId)) continue;
    try {
      const run = replayRun(readRunLogEvents(path.join(runsDir, entry)));
      if (run.status !== "running") continue;
      const ownerAlive = run.owner === undefined ? "unknown" : isOwnerAlive(run.owner);
      if (ownerAlive === "dead") continue;
      running.push({ runId: run.runId, workflowName: deriveWorkflowName(run.spec.scriptSource, run.runId) });
    } catch (err) {
      logger.warn("[subagent-workflow] tree gate skipped unreadable workflow run log", {
        detail: { runId, reason: err instanceof Error ? err.message : String(err) },
      });
    }
  }
  return running;
}

/**
 * 注册 session_before_tree 门（幂等：同一 runner 只注册一次）。
 *
 * 拦截面：本会话存在仍在运行（owner 非 dead）的 workflow run 时，树导航被取消并弹通知——
 * 与桌面撤回/编辑重发的前置门「有活 run 禁撤回/回退，先完成或停止再操作」口径一致；
 * 对应地 `workflow/lifecycle.ts` 不再挂 session_tree 中断（导航被拦在 before 门，
 * 不存在导航成功后静默打断在途 run 的路径）。owner 已死残留 run 不拦截。
 * 中止/中断后磁盘折叠非 running → 放行（确定性事实，无时间窗）。
 */
function registerTreeNavigationGate(pi: ExtensionAPI): void {
  if (treeGateRegistered) return;
  treeGateRegistered = true;
  pi.on("session_before_tree", async (_event: unknown, ctx: TreeGateCtx) => {
    const sid = ctx.sessionManager.getSessionId();
    const running = await collectBlockingWorkflowRuns(sid);
    if (running.length === 0) return undefined;
    logger.warn(`[subagent-workflow] tree navigation blocked (workflow-running): ${running.length} running run(s); finish or stop them before rewinding`, {
      detail: { sessionId: sid, runningRuns: running.map((item) => item.runId) },
    });
    const runList = running.map((item) => `${item.workflowName} (${item.runId})`).join(", ");
    try {
      ctx.ui?.notify?.(
        `Cannot rewind or edit while workflow runs are still running: ${runList}. Wait for them to complete or stop them first, then retry.`,
        "warning",
      );
    } catch (err) {
      logger.warn("[subagent-workflow] tree gate notify failed", { detail: { reason: toErrorMessage(err) } });
    }
    return { cancel: true };
  });
}

export async function setupSessionLifecycle(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  deps: SessionLifecycleDeps,
  _options?: SessionStartOptions,
): Promise<SessionLifecycleResult> {
  const agentDir = getAgentDir();
  const sessionId = ctx.sessionManager.getSessionId();

  // [branch-sandbox-resume B7②] 树导航运行态门：注册先于装配（门独立于 Service
  // 装配成败——装配失败也得拦住会打断后台 run 的树导航）。
  registerTreeNavigationGate(pi);

  // [U7] 引擎列表同步 engines.json（幂等零写 + fail-safe；组合根注册已在
  // extension 工厂体完成，此处 registry 已含全部引擎）。写 agentDir 全局文件属
  // 跨 session 副作用——oncePerProcess 检查防 factory 二调/handler 累积双跑（u-audit-fix）。
  oncePerProcess("subagent-workflow:sync-engines-file", () => syncEnginesFile(agentDir));

  // ── [M4] identity 子进程写入（随迁块 1）──
  appendSubagentIdentityEntry(pi);

  // ── subagents 域：双 Service 装配（随迁块 3，经 deps 可注入）──
  // [skill-reload D4] 两分支都保留：initSession 复活链 + 新 ctx 注入（SubagentService
  // 跨 reload 存活，其 stale 面 _pi/_streamSink/_isIdleFn 由 initSession 重注入覆盖）。
  const { service, modelService } = deps.createServices
    ? deps.createServices(pi, ctx)
    : createOrReuseServices(pi, ctx);

  // ── GC / manifest tmp / worktree 恢复（随迁块 4）──
  // [skill-reload D4] 两分支都保留：进程级维护幂等重跑无害（oncePerProcess 检查 Map
  // 是模块级状态，reload 后归零属预期——D9）。
  await runProcessLevelMaintenance(agentDir, ctx, service, deps);

  // [engine-awareness D1b] lastEngine 基线重算（构造性同源——单次 reloadGlobalConfig
  // 读取同时刷新 Service 路由缓存与 lastEngine 基准，消灭 initModel 与本处两次独立
  // 读取间的分叉窗口）。ok/absent → 归一后的当前引擎；failed → undefined（首 turn
  // 检测静默基线化兜底）。
  const engineRead = modelService.reloadGlobalConfig();
  const lastEngine =
    engineRead.status === "failed" ? undefined : normalizeEngineId(engineRead.config.defaultEngine);

  // D-008: per-session SAR（subagentService 委托目标）——per-session session_start
  // 时创建，经 SessionLifecycleResult 传给组合根。
  const runner = new SubprocessAgentRunner({
    subagentService: service,
  });

  return {
    sessionId,
    runner,
    ctx,
    lastEngine,
  };
}
