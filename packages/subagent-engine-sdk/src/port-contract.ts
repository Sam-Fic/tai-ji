// src/port-contract.ts
//
// 引擎进程内契约范围七符号 + parseCtxModel 单源（S4 簇 1 收编：pi/zcode 两包
// port-types.ts 的逐字等价本地镜像收编——两包原地改 re-export shim，18 个 import
// 点零改写；server.ts 的 parseCtxModel 模块级纯函数同批收编，实现以 pi 版为基线
// 逐字迁移）。
//
// 为什么现在能收（W5/W7 双轨合并后的收编，不翻「SDK 类型闭包只收跨进程协议范围」
// 的原始裁决）：两包过渡期镜像经 W10 conformance 套件验证字段逐字等价、双轨已
// 稳定，收编即消除克隆而非改变边界语义。EngineRunContext 含 AbortSignal/回调/EngineStream
// 等非序列化成员，跨进程侧经各包 server.ts 帧映射——故收主 barrel，不进 protocol/
// 子入口（protocol/ 是 semver 收窄的跨进程可序列化部分）。
//
// 命名：全量任务声明在 SDK 侧名 EngineAgentCallOpts（主 barrel 已有 protocol 的
// AgentCallOpts 引擎侧子集——16 字段协议 run.params.task 形态，两者是子集/全量
// 关系，不可同名共存；两包 shim 转名 re-export 保本包消费方 AgentCallOpts 不变）。
//
// onChildSpawned 统一采窄载荷形态（host/childSpawned 载荷形态；ChildProcess 句柄
// 不跨协议范围）——zcode 侧生产零调用（D6），形态统一无行为影响。
//
// 第三份镜像登记：core execution/engine/port.ts 的 EngineRunContext 是宿主侧独立契约
// （onChildSpawned 全 ChildProcess 句柄，业务含义 = 宿主进程内），不收编、不 import
// 本模块；漂移风险由 W10 conformance 套件继续覆盖。

import type {
  AgentCallOpts as SdkAgentCallOpts,
  AgentEvent,
  AgentOutcome,
  EngineCapabilities,
  EngineHandleData,
  ProbeReport,
  ResumeAnchor,
  SessionView,
} from "./protocol/contract-types.ts";
import type { SetModelParams, SetModelResult, SteerParams, SteerResult } from "./protocol/methods.ts";

/**
 * 引擎进程内全量任务声明 = SDK AgentCallOpts 引擎侧子集 + 协议 ctx 还原字段（model/
 * cwd——SDK 契约把它们从 task 移到 run.params.ctx，进程内接口合回单对象；
 * server.ts 做 ctx→task 还原，与 core RemoteEngine.toSdkTaskSubset 镜像）。
 */
export type EngineAgentCallOpts = SdkAgentCallOpts & {
  model?: string;
  cwd?: string;
};

/**
 * 引擎进程内的 ctxModel 形态（core ModelInfo 的结构等价镜像——仅 id/provider 被引擎
 * 消费，name/reasoning 等字段透传保留防测试/未来消费方漂移）。
 */
export interface EngineCtxModel {
  id: string;
  provider: string;
  name?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, unknown>;
  contextWindow?: number;
}

/** text_delta streaming 出口（协议 host/streamDelta 的本地承载）。 */
export interface EngineStream {
  onDelta(delta: string): void;
}

/**
 * 存量池时代分组 key（值锚定，**只承载、不透传**）：`<dataDir>/engines/<engineId>/<本值>/`
 * 的第二段，两引擎恒本值（pi / zcode 均无池化实现——pi = PI_CODING_AGENT_DIR 全局一份，
 * zcode = 共享宿主 HOME）。[池抽象降级 2026-09-13] poolKey 协议范围
 * （EngineRunContext/run.params.ctx/host/poolResolved 通道/EngineHandleData）已整体退役，
 * 本常量不再跨进程透传。[引擎运行日志退役] 写侧消费已删，现仅剩：① zcode read 旧
 * 相对 dbPath 的锚定分支（池时代存量子代理兼容）；② 引擎数据目录布局 SSOT paths.ts
 * 的签名参数。**值逐字不变**（存量记录含该值分段，改名不改值）。
 */
export const SHARED_POOL_KEY = "shared";

/** run 的运行期上下文（core EngineRunContext 结构等价镜像；resume? = 会话形态参数，缺省一次性任务）。 */
export interface EngineRunContext {
  subagentId: string;
  /**
   * 本次 run 的协议 runId（wire EngineRunParams.runId，由引擎 server 帧入口注入）。
   * Host Bridge 主体 runId 权威源；缺省（直调引擎）undefined，pi 引擎侧 fail-fast。
   * additive：旧宿主不上 wire，zcode 等引擎忽略。（core port.ts 同形字段镜像。）
   */
  runId?: string;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  ctxModel?: EngineCtxModel;
  stream?: EngineStream;
  /**
   * [F6] 根 session id（协议 run.params.ctx.mainSessionId 的进程内还原）——pi 引擎
   * engine_open 归属键的权威来源。additive 可选：宿主缺省不传。
   */
  mainSessionId?: string;
  /**
   * [Option C 协议化] 权威 subagent session 目录（协议 run.params.ctx.sessionDir 的
   * 进程内还原）——pi 引擎组装 `--session-dir` 的唯一权威值（宿主
   * getSubagentSessionDir 推导，引擎不自推导）。additive 可选：缺省走引擎内
   * [LEGACY] fallback（独立运行/测试形态）。
   */
  sessionDir?: string;
  /**
   * 宿主派发时已确定的 subagent session 文件绝对路径（协议 run.params.ctx.sessionFile
   * 的进程内还原）——pi 引擎在 fresh run（无 resume 锚）时据此组装
   * `--session <path>`：路径不存在时 pi 按该路径新建并保留显式路径（sessionFile 发起
   * 即已知，无需回合末回填）。resume 回合仍以 resume 锚的 sessionRef.sessionFile 为准。
   * additive 可选：宿主缺省不传（旧宿主形态），引擎退回仅 `--session-dir` 自生成。
   */
  sessionFile?: string;
  /**
   * [D2 扩展加载显式化] 孙进程显式加载的扩展路径集（协议 run.params.ctx.extensionPaths
   * 的进程内还原）——pi 引擎侧逐项拼 `--extension` argv，取代已废弃的 argv 镜像
   * 机制（镜像前提「引擎进程从主 pi 进程 spawn」已不存在，协议化后引擎进程 argv
   * 恒无扩展 flag）。additive 可选：宿主缺省不传。
   */
  extensionPaths?: string[];
  /**
   * [D4 子代理身份信封] 协议 `run.params.ctx.identity` 的进程内还原——引擎把它整封
   * 写进任务子进程的身份 env（`SUBAGENT_IDENTITY_ENV` 的 slug / startedAt）。
   * additive 可选：宿主缺省不传时引擎不写这两个键，读者按回落语义工作。
   * [Batch B-4 删除] mode 随 ExecutionMode 退役（wire identity.mode 同批删除）。
   */
  identity?: {
    slug?: string;
    startedAt?: number;
  };
  /**
   * [no-ask 孙进程快照] 协议 `run.params.ctx.noAsk` 的进程内还原——引擎据此写
   * 任务子进程 env `TAIJI_AGENT_NO_ASK=1`（派发时刻快照，宿主侧已现读）。additive
   * 可选：宿主缺省不传时引擎不写该键，读者按 fail-open 语义工作。
   */
  noAsk?: boolean;
  /** [Host Bridge 全量迁移] required 模式：孙 pi 未 READY 不发任务 prompt（协议 ctx.hostBridgeRequired 还原）。 */
  hostBridgeRequired?: boolean;
  /** 一次性子进程 pid 上报（host/childSpawned 载荷形态；ChildProcess 句柄不跨协议范围）。 */
  onChildSpawned?: (child: { pid: number | undefined; killed: boolean }) => void;
  /**
   * 子进程退出态上报（host/childStateChanged 载荷形态；SR-4 接线：宿主镜像据此取消
   * 该 pid 的挂起 dialog）。引擎侧只在 exited 相位上报——running 由 onChildSpawned 覆盖。
   */
  onChildStateChanged?: (p: {
    pid: number;
    subagentId: string;
    state: "running" | "exited";
    killed: boolean;
    exitCode?: number;
    signal?: string;
  }) => void;
  /**
   * [H1 U6 终态] resume 续聊参数（协议 run.params.resume 的进程内还原；唯一会话形态
   * 键——原 v1.x `chat` 字段已随键切换退役）。subagentId = 回合关联键与镜像帧锚定键；
   * resume 锚点存在 = 冷续（--session 续写原文件），不存在 = 首回合新建。缺省 =
   * 一次性任务形态。
   */
  resume?: { subagentId: string; resume?: ResumeAnchor };
}

/** @deprecated B5 改名（EngineRunContext），旧名类型别名保留一个发布周期供第三方引擎迁移，下个 major 删除。 */
export type RunContext = EngineRunContext;

export interface EngineHandle {
  readonly data: EngineHandleData;
}

export interface EngineRunResult {
  handle: EngineHandle;
  outcome: AgentOutcome;
}

/** 引擎进程内的引擎契约点（core EnginePort 的结构等价镜像）。 */
export interface EnginePort {
  readonly id: string;
  capabilities(): EngineCapabilities;
  probe(opts?: { force?: boolean }): Promise<ProbeReport>;
  run(task: EngineAgentCallOpts, ctx: EngineRunContext): Promise<EngineRunResult>;
  read(handle: EngineHandle): Promise<SessionView>;
  listModels?(): Array<{ id: string; name?: string }> | null;
  validateModel?(modelRef: string | undefined): { canonicalRef: string };
  /**
   * [subagent-model-switch §7.3] 可选能力：执行中模型热切换（协议 setModel 正向方法的
   * 进程内承载）。实现引擎须 capabilities.setModel = 'native' 同批声明（位与方法
   * 成对进出——capabilities 注释的消费点登记）；server 分发行在位非 native 时回
   * engineSetModelUnsupportedError 结构化错误（契约行为 = 明确错误而非崩）。
   * 实现语义 = 定位活跃子进程 → 命令写入 → 读应答 → 状态回读 → 应答生效值
   * （SetModelResult），竞态窗口处置见设计 §7.3。
   */
  setModel?(params: SetModelParams): Promise<SetModelResult>;
  /**
   * [subagent-message-steer] 可选能力：运行中消息插播（协议 steer 正向方法的进程内
   * 承载）。实现引擎须 capabilities.steer = 'native' 同批声明（位与方法成对进出

   * ——capabilities 注释的消费点登记）；宿主发送前预检位非 native 不发调用（承诺
   * 留守，回合边界送达）。实现语义 = 定位活跃子进程 → prompt 命令
   * （streamingBehavior:'steer'）写入 stdin → 写入级事实应答；消费事实由宿主在
   * 回合落定边沿以会话记录裁决，本方法不等待 pi 消费回执。
   */
  steer?(params: SteerParams): Promise<SteerResult>;
  dispose?(): Promise<void>;
}

/** ctx.ctxModel（"provider/id" canonical 词形）→ EngineCtxModel。 */
export function parseCtxModel(ref: string | undefined): EngineCtxModel | undefined {
  if (ref === undefined || ref.trim() === "") return undefined;
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return undefined;
  return { provider: ref.slice(0, slash), id: ref.slice(slash + 1) };
}
