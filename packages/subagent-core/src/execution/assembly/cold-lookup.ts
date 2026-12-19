// [D4-③ 冷路径查询职责轴 / H1 U6 改名] message action 冷查链（原 SubagentService
// 私有的 findColdLookupCandidate / assertReconnectAllowed / resurrectColdRecord /
// coldLookupForAction + isReconnectableClosed 判定，W3 后寄居 cold-resurrect.ts）。
// [H1 U6] cold-resurrect.ts 随 chat 域退役改名落位本文件：其中「跨重启磁盘重建无条件
// 置 chatMode=true」的升级语义已随 modeless 波1 删除（message 资格 = 引擎轴）
//（conversation-continuation.ts reviveOrThrow / subagent-actions-core messageHandler
// 双写点），本文件只保留冷查定位 / 准入检查 / 磁盘重建注册链——UF-1 跨重启续聊
// 绑定链（getRecordForAction → coldLookupForAction → 绑定重建 → Continuation）的
// 宿主侧解析承载。变化原因：改跨重启重建 / 透明重生回边 / 准入检查语义，只改本文件；
// Service 的 getRecordForAction 保留归属校验编排（内存未命中分支委托 coldLookupForAction）。
//
// [U4 / §3.2.3 准入判据单点] 复活资格从「形态枚举 gate」（closedReason ∈ 可重连集）
// 切换为物理三件套：锚可解析性（isAnchorResolvable）+ 异进程探针
//（findForeignLiveInstance）+ 归属匹配（rootSessionId / 直接父，编排层）。任何 idle
// record 都是候选（万物可续——closedReason/stopReason 只是展示位）；锚不可解析不在此
// 拒绝——降级处置 = 同 id 带历史重开（markReopened），编排归 Continuation 派发检查
//（磁盘重建源 = session 文件本身，冷查候选锚天然可解析；锚失效的现实触发范围 = 内存
// idle record 的 transcript 被回收，发生在派发时点）。

import * as fs from "node:fs";

import { getLogger } from "../../core/logger.ts";

import { findForeignLiveInstance } from "../persistence/alive-store.ts";
import { createSubagentSession } from "../persistence/execution-record.ts";
import type { StatusFilter } from "../persistence/record-store.ts";
import type { TranscriptRef } from "../domain/record-types.ts";
import type { SubagentSession } from "../domain/record-model.ts";
import type { SubagentRecordView } from "./types.ts";
import { ResurrectDeniedError } from "../domain/record-types.ts";
import { isZcodeTranscriptRef } from "../domain/record-model.ts";

const logger = getLogger("subagents");

/** SP-2 冷路径按 id 查 record 的 collectRecords 扫描上限（全扫兜底的容量 cap）。
 *  原定义于 subagent-service.ts，随冷查链搬移；Service.lookupRecordAnyState
 *  （全态查询）同样消费本常量。 */
export const COLD_LOOKUP_SCAN_LIMIT = 1000;

/** 冷查/复活的依赖注入（Service 侧供给，store 查询 + 归属上下文）。 */
export interface ColdLookupDeps {
  /** store 的 idToFile 索引直查（light 快照）。 */
  findLightById: (id: string) => SubagentRecordView | undefined;
  /** store 的磁盘全扫（内存未命中 / 索引未热时兜底）。rootFilter 恒 undefined
   *  （冷查不做 root 过滤——归属校验在候选定位之后，见 coldLookupForAction）。 */
  collectRecords: (limit: number, statusFilter: StatusFilter, rootFilter: undefined) => SubagentRecordView[];
  /** 重建 record 注册进内存 store。（[U2a/B4] register 已收编进 markResurrected
   *  ——生产链不调用（resurrect 回边经 markResurrected 幂等再注册）；保留供编排层
   *  显式性与测试断言。） */
  register: (record: SubagentSession) => void;
  /** 重建后的 transition entry 上报（live ≡ reload 等价性——纯投递副作用，留编排层）。 */
  reportSessionTransition: (record: SubagentSession) => void;
  /** [U2a/B4] 透明重生回边原语（store.markResurrected，D3c 规格）：acquire-first
   *  三件套（写 .alive 写权声明 → 删 .state → 删 .finalized legacy）+ resurrectClosed
   *  内存翻回 + register，单 try 域原子收敛；任一步失败响亮抛错中止主流程。 */
  markResurrected: (record: SubagentSession, wasClosed: boolean) => void;
  /** 当前所属根 session id（归属校验用，运行时可变——initSession 建立）。 */
  getSessionRootId: () => string | null;
  /** 本进程嵌套基线 recordId（直接父校验用；根进程 undefined）。 */
  getBaselineRecordId: () => string | undefined;
}

/**
 * [U6 / §3.2.6] 锚派生的消费方形状（transcriptAnchorOf / isAnchorResolvable 入参）：
 * SubagentSession 与 SubagentRecordView（entry 重建）均结构满足。sessionFile = pi 锚的
 * 迁移期载体（写侧未收编前 pi 锚的现行形态）；engineHandle.sessionRef = zcode 锚的
 * 单源（run 应答 handle.data.sessionRef 回传 {sessionId, dbPath}，经主 session entry 持久化——
 * record.transcriptRef 显式字段优先）。
 */
export interface AnchorProbeShape {
  sessionFile?: string;
  transcriptRef?: TranscriptRef;
  engine?: string;
  engineHandle?: { sessionRef: Record<string, string>; eventsPath?: string; poolKey: string };
}

/**
 * [U6 / §3.2.6 要点 1/2] record → transcript 锚的派生单点（引擎中立判别联合）：
 *   - 显式 transcriptRef（markReopened 写侧 / 后续单元收编的 settle 写点）优先；
 *   - zcode：engineHandle.sessionRef {sessionId, dbPath} 双键齐 → zcode 锚（内存
 *     record 的引擎回填面即锚的单源，避免双写漂移——binding 快照收编归 U7）；
 *   - pi：sessionFile 在 → pi 锚（现行载体）。
 * 三处皆缺 = 无锚（从未开跑的 entry-born / spawn 窗口期）→ undefined。
 */
export function transcriptAnchorOf(record: AnchorProbeShape): TranscriptRef | undefined {
  if (record.transcriptRef !== undefined) return record.transcriptRef;
  const sessionRef = record.engineHandle?.sessionRef;
  if (
    record.engine === "zcode" &&
    typeof sessionRef?.["sessionId"] === "string" &&
    sessionRef["sessionId"] !== "" &&
    typeof sessionRef?.["dbPath"] === "string" &&
    sessionRef["dbPath"] !== ""
  ) {
    return { engine: "zcode", sessionId: sessionRef["sessionId"], dbPath: sessionRef["dbPath"] };
  }
  if (record.sessionFile !== undefined && record.sessionFile !== "") {
    return { engine: "pi", sessionFile: record.sessionFile };
  }
  return undefined;
}

/**
 * [U6 / §3.2.6 判据一] zcode 锚存在性：隔离库 session 条目在（内嵌只读查询——
 * node:sqlite 零依赖，与 zcode-subagent-cli reader 同选型；subagent-core 不开引擎
 * CLI 包的生产 import（仓内零生产 import 约定），任务书钦点的「内嵌只读查询」形态）。
 * 同步经 process.getBuiltinModule（Node ≥22.3，仓根 engines node>=22.19 满足）。
 * [U3] 非降级消费方：本函数是通用锚探测（isAnchorResolvable）的 zcode 判据单点，
 * fork 检查等消费点经后者取判据；续聊降级链已不消费它——zcode 库派生预检查退役
 *（app-server 入库滞后于 create 应答，分钟级窗 + 部分行永不入库，滞后窗内查询
 * 恒 false，会把完全有效的锚误降级 reopen，理由详见 conversation-continuation
 * reviveOrThrow 注）。fail-closed（运行时不支持 / db 缺失 / 查询异常 = false）的
 * 保守方向保留：误判可解析仍是有害方向，宁报失效不虚报在库。降级留痕分档——驱动
 * 缺席 / 库文件缺失 = 正常降级面（静默或既有 warn）；查询抛错 = warn（库不可读是
 * 故障，且下游按锚失效重开对话基线，代价大）。
 */
function zcodeSessionEntryExists(dbPath: string, sessionId: string): boolean {
  try {
    if (!fs.existsSync(dbPath)) return false;
    const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getBuiltin !== "function") {
      logger.warn("[subagents] zcode 锚存在性检查不可用（process.getBuiltinModule 缺席，需 Node ≥22.3）——按锚失效降级");
      return false;
    }
    const mod = getBuiltin("node:sqlite") as { DatabaseSync?: unknown } | undefined;
    if (typeof mod?.DatabaseSync !== "function") return false;
    type DbLike = {
      prepare: (sql: string) => { get: (...a: unknown[]) => unknown };
      close: () => void;
    };
    const db = new (mod.DatabaseSync as new (path: string, opts: { readOnly: boolean }) => DbLike)(dbPath, {
      readOnly: true,
    });
    try {
      return db.prepare("SELECT id FROM session WHERE id = ? LIMIT 1").get(sessionId) !== undefined;
    } finally {
      db.close();
    }
  } catch (err) {
    // 查询异常（库不可读 / SQL 结构不符 / 驱动异常）≠「锚不存在」：消费方按 false 会把
    // 该 record 判为锚失效并重开对话基线（换基线，代价大）。warn 带定位面（库路径 +
    // sessionId）与恢复指向——排查方向是「会话库为何读不到」而非「会话被清了」。
    logger.warn(
      `[subagents] zcode 锚存在性查询异常（按锚失效降级 → 该 record 将重开对话基线；` +
        `请检查会话库可读性与 schema）: ${err instanceof Error ? err.message : String(err)}`,
      { dbPath, sessionId },
    );
    return false;
  }
}

/**
 * [U4 / §3.2.3 判据一单点 → U6 引擎分派] transcript 锚可解析性（通用锚探测侧——
 * fork 检查等非降级消费点经此取判据）：
 *   - pi：sessionFile 在盘可读（现行判据不变——`{sessionFile}` 字面量入参兼容）；
 *   - zcode：sessionId+dbPath 库中条目存在（TTL 清理/外部删除 = 锚失效）。
 *  「锚失效 ≠ 拒绝续聊」的降级语义（markReopened 同 id 带历史重开，编排归
 *  Continuation 派发检查）[U3] 收窄为 pi 锚专属：pi transcript 即时落盘、预检查
 *  可靠，锚失效的现实触发范围 = 文件被回收；zcode 锚不进预检查分流——库派生视图滞后
 *  于 create 应答属系统性误判（理由详见 conversation-continuation reviveOrThrow
 *  注），带锚正常派发、锚活性由引擎真实 resume 结果承担。zcode 分支保留：探测侧
 *  维持引擎中立完整，zcode 锚的判据不因降级收窄而失去单点归属。
 */
export function isAnchorResolvable(record: AnchorProbeShape): boolean {
  const anchor = transcriptAnchorOf(record);
  if (anchor === undefined) return false;
  if (isZcodeTranscriptRef(anchor)) return zcodeSessionEntryExists(anchor.dbPath, anchor.sessionId);
  return fs.existsSync(anchor.sessionFile);
}

/** [U4 / §3.2.3] 冷查候选谓词（findColdLookupCandidate 的候选形态判定，判据单点）。
 *
 *  两态状态机下任何 record 都是候选：running（内存接管形态）与 idle（回合收尾 /
 *  磁盘重建单规则产出——旧终态遗留位 closedReason 只是读侧兼容展示位，不参与
 *  资格判定）。形态枚举 gate（closedReason ∈ 可重连集）随「万物可续」消亡。
 *  准入检查（探针 / worktree / 归属）在候选定位之后统一执行。 */
function isColdLookupCandidate(r: SubagentRecordView): boolean {
  return r.status === "running" || r.status === "idle";
}

/** 冷查候选定位（coldLookupForAction 步骤 1）：idToFile 索引直查命中，未命中再
 *  全目录 collectRecords 兜底（谓词见 isColdLookupCandidate）。
 *
 *  [U4] 异进程活实例探针统一对**所有**候选执行（原「旧 closed 候选走
 *  assertReconnectAllowed / 其余候选在此探活」的双轨检查随准入单点收敛合并）：
 *  冷查候选（跨重启 / 内存重建）此前不经任何探针直接 resurrect + resume spawn——
 *  若其 .alive marker 仍指向活着的异进程实例（父进程重启后旧子进程尚存的窗口），
 *  resume 会 spawn 第二个 pi 子进程写同一 session JSONL（本代码最忌惮的双写者形态，
 *  v4 A-5/P7 事故模式）。marker 的 pid 是**宿主进程** pid（D3d 失实注释修正：写者 =
 *  宿主的写权声明 acquire——resurrect 回边 / 接管 / spawn 锚点确立，非子进程 pi
 *  自写），本进程持有的 running record 恒在内存（archive 才移出），可达本冷查分支的
 *  候选必然来自磁盘重建——探针命中即拒绝（ResurrectDeniedError，唯一拒绝形态，
 *  错误含 pid 与恢复指引）。 */
function findColdLookupCandidate(deps: ColdLookupDeps, id: string): SubagentRecordView | undefined {
  const direct = deps.findLightById(id);
  const found =
    (direct !== undefined && isColdLookupCandidate(direct) ? direct : undefined) ??
    deps
      .collectRecords(COLD_LOOKUP_SCAN_LIMIT, "all", undefined)
      .find((r) => r.id === id && isColdLookupCandidate(r));
  if (found !== undefined && found.sessionFile) {
    const foreign = findForeignLiveInstance(found.sessionFile);
    if (foreign) {
      throw new ResurrectDeniedError(
        `another process (pid ${foreign.pid}) is writing this session (${found.sessionFile}, ` +
          `startedAt=${new Date(foreign.startedAt).toISOString()}); ` +
          `close it or wait for it to exit, then retry.`,
      );
    }
  }
  return found;
}

/** [U4 / §3.2.3] 准入检查（coldLookupForAction 步骤 2，原 assertReconnectAllowed
 *  单点化）：先于任何状态突变与注册。拒绝形态只剩两种——worktree 绑定丢失（[U5
 *  接管] 设计 §3.2.5：拒绝动作将改为 worktree 自动重建 + patch 恢复；重建链归 U5
 *  意愿动作单元，本单元保留拒绝语义防 spawn cwd 静默回落主 repo）与异进程活实例
 *  （已在候选定位统一探针拒绝，此处防御性复检 running 重建形态——findColdLookupCandidate
 *  探针后磁盘态不可变窗口内 marker 被异进程重写的极端竞态）。拒绝时内存不得残留
 *  该记录（findRecord 契约）。 */
function assertAdmissionAllowed(found: SubagentRecordView, id: string): void {
  if (found.worktree === true) {
    // [R5] 历史保全占位按锚形态分流：pi 锚 = session 文件路径，直接指出处；
    // zcode record 无 sessionFile（历史由隔离会话库经 engineHandle.sessionRef 承载、
    // 不随 worktree checkout 丢失），硬渲染 `${sessionFile}` 会产出 "at undefined"。
    // 拒绝语义本身不变，仅修文案占位的锚准确性。
    const historyNote =
      found.sessionFile !== undefined
        ? `its conversation history remains intact at ${found.sessionFile}.`
        : `its conversation history lives in the engine's isolated session db (carried by its session ref) and is not affected by the lost checkout.`;
    throw new ResurrectDeniedError(
      `subagent ${id} cannot be transparently resumed: it was created with worktree isolation, ` +
        `and its worktree checkout no longer exists after restart (resuming in place would make spawn cwd fall back to the main repo). ` +
        `Recovery: action:'start' a fresh subagent (with a new worktree if isolation is still needed); ` +
        historyNote,
    );
  }
  const foreign = found.sessionFile ? findForeignLiveInstance(found.sessionFile) : undefined;
  if (foreign) {
    throw new ResurrectDeniedError(
      `another process (pid ${foreign.pid}) is writing this session (${found.sessionFile}, ` +
        `startedAt=${new Date(foreign.startedAt).toISOString()}); ` +
        `close it or wait for it to exit, then retry.`,
    );
  }
}

/** 磁盘候选重建为可变 record 并 register + 上报（coldLookupForAction 步骤 4）。 */
function resurrectColdRecord(
  deps: ColdLookupDeps,
  found: SubagentRecordView,
  id: string,
): SubagentSession {
  const record = createSubagentSession(id, {
    agent: found.agent,
    model: found.model,
    thinkingLevel: found.thinkingLevel,
    mode: found.mode,
    taskPrompt: found.task,
    slug: found.slug,
    startedAt: found.startedAt,
    rootSessionId: found.rootSessionId,
    parentRecordId: found.parentRecordId,
    depth: found.depth,
    // [modeless 波1] chatMode 水合丢弃：磁盘残留值不进内存 record（万物可续，
    // message 资格只看引擎 conversation 能力轴，与 record 无关）。
    // [round2-notify-fix 合并注] 分支侧的 chatMode/collectMode 冷水合不再适用：
    // [collect 退役] 原 sync 批成员身份迁登记态机制已整体删除，collectMode 字段
    // 出 record，分支针对的「冷水合缺失绕过 messageHandler 硬拒」面结构性消亡。
    // [A3/S3 修复] 引擎域透传：跨重启重建不透传 engine 时 record.engine=undefined，
    // resolveRoundEnginePort 按 record.engine ?? DEFAULT_ENGINE_ID 把 zcode record
    // 错投 pi 引擎（engine_not_found）。engine 属 identity 域经 createSubagentSession 重建；
    // engineHandle 是可变回填域（run resolve 后回填的形态，不在 createSubagentSession 签名），
    // 与 sessionFile 同列水合。
    engine: found.engine,
    // [A3/S3 修复] 来源身份透传（同 engine 惯例走 createSubagentSession 而非水合）：workflow 批
    // 成员收尾归档出内存后，message 冷复活漏传 origin 会让检查读 undefined 放行，
    // 成员真的收到消息并回话（违反 one-shot 批成员契约，S3 反向断言）。tool 来源
    // record 两字段本就 undefined，透传无害。
    origin: found.origin,
    parentRunId: found.parentRunId,
    // [conformance MF-1 / G1] 组身份透传（同 origin 惯例）：漏传则冷复活成员
    // record.groupId === undefined——GroupTracker.handleEdge 直接忽略（续聊新回合不触发
    // 交付）、四道单漏斗按成员级放行（成员级通知 + 成员级 pending 回潮，正是 §6.2 要
    // 消灭的形态）。前置：found 的磁盘重建源（索引 v5 / probeAndCache fold 补齐）已
    // 携带 groupId——本透传只是把重建链已有的身份送进内存 record。
    ...(found.groupId !== undefined ? { groupId: found.groupId } : {}),
    controller: new AbortController(),
  });
  record.sessionFile = found.sessionFile;
  record.engineHandle = found.engineHandle;
  record.roundIndex = found.round;
  // [U6 / §3.2.6] transcript 锚水合：SubagentRecordView（entry engineHandle.sessionRef）
  // → SubagentSession.transcriptRef（zcode 锚经 transcriptAnchorOf 派生单点——与
  // isAnchorResolvable / Continuation resumeAnchor 同源，防三处判据漂移）。pi 锚
  // 同批水合（显式字段与 sessionFile 载体并存，消费方经 transcriptAnchorOf 单点
  // 读——先到先得无冲突）。
  const anchor = transcriptAnchorOf(found);
  if (anchor !== undefined) record.transcriptRef = anchor;
  // [review round2] 跨重启 worktree 绑定丢失防护：原 record 创建时启用了 worktree 隔离
  //（session entry 的 worktree 标志），但 WorktreeHandle 不可序列化、重建后恒缺失。
  // 标记 hadWorktree，冷路径续回合检查据此拒绝续聊（防 spawn cwd 静默回落主 repo 破坏
  // 隔离——正是 worktree 要防的并发写冲突场景）。close 不受影响（close 收尾写入 journal 记录
  // settleOut 不触本检查；旧 closeChatIdle 语义已改优雅收尾，泄漏的 worktree
  // 由 reaper 兜底回收）。
  // [U5 接管] 拒绝动作将改为自动重建 + patch 恢复（§3.2.5），检查语义届时重写。
  record.hadWorktree = found.worktree === true;
  // [subagent-model-switch §6.2/P7] 用户覆盖记录水合：磁盘候选（fold 派生视图 / 内存源
  // 派生视图）携带的 modelOverride 随冷复活进内存 record——主 agent 重启后解析第 0 层
  // 的恢复源（新 record 产物恒无覆盖，直接赋值即缺省回填语义）。
  type MutableOverrideRecord = { -readonly [K in keyof SubagentSession]: SubagentSession[K] };
  if (found.modelOverride !== undefined) {
    (record as MutableOverrideRecord).modelOverride = found.modelOverride;
  }
  // [U2a/B4 → D3c] 透明重生回边整体收编 store.markResurrected：acquire-first 顺序
  // （写 .alive 写权声明 → 删 .state → 删 .finalized legacy）+ resurrectClosed 内存
  // 翻回 + register，单 try 域原子收敛。准入唯一依据 = §3.2.3 物理三件套（检查已在
  // 上方跑完）；reportTransition（entry 上报）留本编排层（纯投递副作用，失败不破坏
  // 状态一致性）。
  // 两种接管形态统一 acquire（D3c）：idle 候选（wasClosed=true）三件套全量；running
  // 候选接管（跨重启磁盘重建，wasClosed=false）跳过删终态位（无 .state 可删）**仍
  // acquire marker**——「接管即声明」，现状此路径不写 marker 的 B/C 双写窗随收敛消灭。
  // 失败语义 = 响亮抛错中止主流程（§3.4）：acquire 失败 = 双写风险敞口，禁止
  // best-effort 吞错续跑（旧「单 try 吞错后继续 resurrectClosed + register」形态随
  // 收敛消灭）；acquire-first 顺序保证失败时终态位未删、磁盘保持旧形态（可重试）。
  const wasClosed = found.status !== "running";
  deps.markResurrected(record, wasClosed);
  if (wasClosed) {
    // 重生后立刻上报 transition entry（live/reload 视图同步翻回 running，等价性由
    // applyEntry reducer 保证，对齐 SP-2 重建即报告先例）。
    deps.reportSessionTransition(record);
  }
  return record;
}

/** [D4-③] 冷查编排（原 Service.coldLookupForAction）：getRecordForAction 内存未命中
 *  分支——候选定位 → 准入检查 → 归属/直接父校验 → 重建注册。
 *
 *  [U4] allowReconnect 参数退役保留：两态下 idle 全候选（万物可续），message 专属的
 *  「可重连集把门」语义消亡——close/cancel 等其余 action 的冷查可见部分随之统一为
 *  「占用位可见即可操作」（对已收尾 record 操作 = 幂等收尾写入 journal 记录，符合新语义）。
 *  参数保留是因调用方 record-access.ts 的签名面（领地外）不做破坏性变更。
 *
 *  @returns 重建的 record；磁盘也无则 undefined
 *  @throws ResurrectDeniedError 候选被 worktree 绑定丢失 / 异进程活实例检查拦截
 *  @throws Error parentRecordId 跨层不匹配（direct parent 错误，与外层校验同文案） */
export function coldLookupForAction(
  deps: ColdLookupDeps,
  id: string,
  // 参数退役保留（_ 前缀 = TS/eslint 未用惯例豁免）：两态下 idle 全候选，见 docstring。
  _allowReconnect: boolean,
): SubagentSession | undefined {
  const found = findColdLookupCandidate(deps, id);
  if (!found) return undefined;
  // [v8.5 D] 准入检查先于任何状态突变与注册（细节见 assertAdmissionAllowed）
  assertAdmissionAllowed(found, id);
  // [review MF-9] 归属校验先于任何持久化副作用：coldLookup 是 getRecordForAction 的
  // 内存未命中分支，若先 resurrect/register/report 再由调用方抛归属错误，会在磁盘/
  // 内存留下幽灵 running record + running transition entry（跨进程双 resurrect 窗口）。
  // rootSessionId 不匹配 → 返回 undefined，由 getRecordForAction 抛统一「not found or
  // not owned」（不区分失败形态，防跨 session 探测）；parentRecordId 跨层不匹配 →
  // 原样抛 direct parent 错误（与外层校验同文案，保留跨层导航指引）。
  if (found.rootSessionId !== deps.getSessionRootId()) {
    return undefined;
  }
  const baselineRecordId = deps.getBaselineRecordId();
  if (found.parentRecordId !== baselineRecordId) {
    throw new Error(
      `subagent ${id} is owned by its direct parent; message it through that parent ` +
        `(see /subagents list, parent=${found.parentRecordId ?? "(root layer)"}). [v4 A-5] cross-layer ` +
        `ownership guard: this process's baseline=${baselineRecordId ?? "(root)"} is not the direct parent of ${id}; ` +
        `operating here would race the owning child process's handle and double-write the session file.`,
    );
  }
  return resurrectColdRecord(deps, found, id);
}
