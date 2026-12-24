// src/execution/service/member-reuse-pool.ts
//
// [D1 拆边 Class C 第 4 步] 自 `orchestration/member-reuse-pool.ts` 整体下沉（同一批
// 消除 `service/workflow-dispatch` → 编排层的值反向边）。依赖范围核查结论 = 可下沉：
// 值依赖只有 `core/logger`（叶子），类型依赖只有 workflow/domain/events 的
// `WorkflowRunEvent`（run log 事件形状单源 = 契约包 `WorkflowEvent`，按类型导入，类型边编译期擦除）；模块本体是子代理流的 fold + runId 分区内存表，零编排状态机
// 语义、除 io 注入的子代理读外零 IO / 零时钟依赖，不把状态机语义带进下层。编排侧
// 消费方（terminal-actions / worker-message-pump / 成员复用池测试）直连本模块——
// 过渡期曾保留同名 re-export façade，收尾已删。
//
// [U4 pi-workflow-run-resource-model → D6 绑定消解]（workflow-run-resume-revision）
// workflow 成员会话 name 键复用绑定的查询辅助：同 run 内同名 agent() 调用 = 同一
// 子代理身份的续写轮（对齐 zcode 平台语义——name = run 内唯一身份），跨 run 串线
// 被挡（绑定按 runId 分区，run 收尾清空）。
//
// [D6] 概念消解后的形态：绑定不再是独立词表成员 + 独立池实体——绑定为 call 记录的
// 字段（agent-started 载荷的 memberSubagentId，随事件落子代理），复用路由按绑定字段查；
// 跨崩溃恢复从子代理折叠重建（foldMemberBindings）。机制保留（同名续写、按 runId
// 分区防串线、收尾清绑定的时序），实体取消（原 member-pool 词表事件随 [D6] 删除，
// 写入序红线由「绑定字段与 agent-started 事件同事件写入」构造性满足——字段与事件一体，
// 不存在「事件落了内存没改」或反之的窄窗）。
//
// 职责边界（收窄后）：
// - 内存绑定表 = run 级 Map<name, subagentId> 的活体缓存（本进程内 lookup 消费）；
// - 权威介质 = run log 的 step.bound.subagentId（派发拿到 subagentId 后即落盘）与
//   step.settled.subagentId（兜底），旧子代理事件流 agent-started.memberSubagentId 兼容保留——
//   run 中断/清池后的恢复 = fold 重建（foldMemberBindings），内存表不是第二真相源；
// - 收尾清空（clearMemberReusePool）只释放内存（无 clear 事件可发——词表成员已删；
//   恢复语义 = 新进程 fold 只见绑定事件流，run 已终局后无新增派发，重建结果
//   与清空后等价——原「clear 事件」的 fold 清空语义由「终局后无后续绑定事件」构造性承接）。
//
// 子代理读通道经 MemberReusePoolIo 注入（生产装配 = terminal-actions 的
// scanRunLog——运行日志读面单源，不自建运行日志实例）。
// 本模块不 import worker-message-pump / terminal-actions（消费方反向 import 本模块
// 做收尾清空接线，双向直依赖会成环；编排侧导入侧直连本模块）。
//
// 层归属：Engine。除 io 注入的子代理读外零 IO / 零时钟依赖（fold 纯函数可独立
// 测试）。

import { getLogger } from "../../core/logger.ts";
// run log 事件形状唯一来源（workflow/domain/events.ts → 契约包 WorkflowEvent；绑定事实落在
// step.bound.subagentId 与兜底 step.settled.subagentId，名字来自 step.started 的 stepIndex → name 映射）。
import type { WorkflowRunEvent } from "../../workflow/domain/events.ts";

const logger = getLogger("member-reuse-pool");

/**
 * 旧子代理事件流 `agent-started` 兼容形状（已退役 run 词表的唯一残留消费面）。
 * 为什么只立窄结构而不引整份旧词表：fold 只读 agent（名字）与 memberSubagentId（绑定）
 * 两个字段，引整份 legacy 联合会把它再带进构建面、与现行 `WorkflowRunEvent` 形成第二套词表。
 */
interface LegacyAgentStartedBindingEvent {
  type: "agent-started";
  agent: string;
  memberSubagentId?: string;
}

/** 绑定折叠可消费的事件形状（run log 流 + 旧子代理流 agent-started 的窄兼容形）。 */
export type MemberReuseScanEvent = WorkflowRunEvent | LegacyAgentStartedBindingEvent;

/**
 * 子代理读注入点（[D6] 收窄：原 appendEvent 通道随 member-pool 词表成员删除——
 * 绑定写入归 agent-started 事件，由 pump dispatchAgentCall 链承载，不经本注入点）。
 * 生产装配在消费方（workflow-dispatch 的 scanRunLog 组装）。
 */
export interface MemberReusePoolIo { // oe-exempt:20260927:framework:复用绑定 ports IO 契约（子代理读侧）——生产实现经 terminal-actions 单源，测试 fake 为第二变体
  /** 顺序扫描某 run 的全部事件（fold 重建的读通道；run log 读面返回新域事件形状）。 */
  readonly scanEvents: (runId: string) => Promise<readonly MemberReuseScanEvent[]>;
}

// ── fold 重建（[D6]：子代理事件流 → 绑定映射，纯函数）──────────

/**
 * 事件流 → 绑定映射（fold 重放）：消费 agent-started（旧流兼容）与 run log 的
 * step.bound / step.settled 绑定字段（其余事件类型跳过——fold 与 run 状态机派生视图
 * reduce 各取所需，互不干扰）。绑定语义 = 最后一次绑定事件生效（pool.set 覆盖，与
 * registerMemberRecord 覆盖换绑一致）：同名成员换绑后按最新绑定查；未落定 frontier
 * 步靠 step.bound 已落盘的绑定在重派前恢复。重放幂等：同一事件序列重复 fold 产出一致。
 */
export function foldMemberBindings(events: readonly MemberReuseScanEvent[]): Map<string, string> {
  const pool = new Map<string, string>();
  /** run log step.started 的 stepIndex → name（step.bound / step.settled 只带 stepIndex，关联回名字）。 */
  const stepNames = new Map<number, string>();
  const bind = (name: string, subagentId: string | undefined): void => {
    if (subagentId === undefined) return;
    pool.set(name, subagentId);
  };
  for (const event of events) {
    switch (event.type) {
      case "agent-started":
        bind(event.agent, event.memberSubagentId);
        break;
      case "step.started":
        stepNames.set(event.stepIndex, event.name);
        break;
      case "step.bound":
      case "step.settled": {
        const name = stepNames.get(event.stepIndex);
        if (name !== undefined) bind(name, event.subagentId);
        break;
      }
      default:
        break;
    }
  }
  return pool;
}

// ── 活体绑定表（runId 分区的进程内缓存；first access 惰性 fold 重建）────────

/** runId → 绑定映射（本进程活体缓存；clear 随 run 收尾删除条目）。 */
const pools = new Map<string, Map<string, string>>();
/** 已做过首载（fold 重建或空载登记）的 runId——每个 run 只扫一次子代理流，之后
 *  内存即权威快照（活体运行期 lookup/register 全走内存，无逐次 scan 开销）。 */
const loadedRuns = new Set<string>();
/** runId → 在途首扫 promise：并发 lookup/register 共享同一 scan+fold，不重复扫描互相覆盖。 */
const loadingRuns = new Map<string, Promise<Map<string, string>>>();

/** 事件流扫描失败（IO 异常）的降级留痕：按空表继续（后续同名调用按未命中
 *  新建——行为不一致可由本 warn 追查），不炸派发主链。 */
function warnScanFailure(runId: string, err: unknown): void {
  logger.warn(
    `[subagents] member binding fold rebuild failed for run ${runId}: ` +
      `${err instanceof Error ? err.message : String(err)} — proceeding with an empty table; ` +
      `same-name agent() calls will dispatch as new members until the record stream is readable.`,
  );
}

/** 首载：内存无该 run 的绑定表时经子代理 fold 重建（每 run 至多一次在途 scan，并发共享）。 */
async function ensureLoaded(runId: string, io: MemberReusePoolIo): Promise<Map<string, string>> {
  const cached = pools.get(runId);
  if (cached !== undefined) return cached;
  const inFlight = loadingRuns.get(runId);
  if (inFlight !== undefined) return inFlight;
  const load = (async (): Promise<Map<string, string>> => {
    let pool: Map<string, string>;
    try {
      pool = foldMemberBindings(await io.scanEvents(runId));
    } catch (err) {
      warnScanFailure(runId, err);
      pool = new Map<string, string>();
    }
    pools.set(runId, pool);
    loadedRuns.add(runId);
    return pool;
  })();
  loadingRuns.set(runId, load);
  try {
    return await load;
  } finally {
    if (loadingRuns.get(runId) === load) loadingRuns.delete(runId);
  }
}

/**
 * 按 name 查绑定子代理 id（executeWorkflowAgent 入口分岔的命中判定）。
 * 命中返回 subagentId；未命中（含 fold 重建后仍无——首派名或降级空表）返回
 * undefined，调用方走现状新建路径 + 登记。
 */
export async function lookupMemberSubagentId(
  runId: string,
  name: string,
  io: MemberReusePoolIo,
): Promise<string | undefined> {
  const pool = await ensureLoaded(runId, io);
  return pool.get(name);
}

/**
 * [D6] 绑定表活体缓存的同步读取（agent-started 载荷 memberSubagentId 的供源——
 * pump dispatchAgentCall 主链无 await 点）：命中返回绑定 id；miss（首派 / 未首载）
 * 返回 undefined。miss 不触发 fold 重建（重建是 async 语义，派发主链不等待——
 * 崩溃重启后的首个同名续写调用经 ensureLoaded 的 ensure 已在生产装配侧先行
 * （lookupMemberSubagentId 入口分岔先于 dispatchAgentCall），本读取只服务活体窗口）。
 */
export function peekMemberSubagentId(runId: string, name: string, _io: MemberReusePoolIo): string | undefined {
  return pools.get(runId)?.get(name);
}

/**
 * 登记绑定（现状新建路径的收尾步）。[D6] 后无独立事件可发——绑定随 agent-started
 * 事件落子代理（dispatchAgentCall 的 dispatchAgentStarted 调用，字段与事件一体），
 * 本函数只改内存表（fold 重放从事件恢复，无「事件落了内存没改」窄窗可虑）。
 *
 * 同名换绑 warn（「行为不一致可追查」的留痕点）：命中检查与登记之间同名已映射到
 * 不同子代理（并行同名派发 / fold 重建竞窗）时 warn 后覆盖——zcode 语义下 run 内
 * 名唯一，此形态只该由脚本并行同名调用触发，留痕不阻断。
 */
export async function registerMemberRecord(
  runId: string,
  name: string,
  subagentId: string,
  io: MemberReusePoolIo,
): Promise<void> {
  const pool = await ensureLoaded(runId, io);
  const existing = pool.get(name);
  if (existing !== undefined && existing !== subagentId) {
    logger.warn(
      `[subagents] member binding rebind for run ${runId}: name "${name}" was mapped to ` +
        `record ${existing} and is now rebound to ${subagentId} — concurrent same-name agent() ` +
        `calls or a stale snapshot; the workflow member identity diverges (recovery: avoid ` +
        `dispatching two agent() calls with the same name in flight).`,
    );
  }
  pool.set(name, subagentId);
}

/**
 * run 收尾绑定清空（terminal-actions.finalizeRun 唯一生产调用点）。[D6] 后无
 * clear 事件（词表成员已删）——只释放内存条目（run 已终局，内存表是必回收的垃圾；
 * 恢复语义 = 新进程 fold 只见 agent-started 事件，终局后无新增派发，重建结果与本清空
 * 后等价——原 clear 事件的 fold 清空语义由「终局后无后续 agent-started 事件」构造性
 * 承接）。
 *
 * @returns 恒 false（原「是否发出了 clear 事件」的诊断范围——无事件可发，保留返回
 * 形状兼容既有测试断言）。
 */
export async function clearMemberReusePool(runId: string, _io: MemberReusePoolIo): Promise<boolean> {
  pools.delete(runId);
  loadedRuns.delete(runId);
  return false;
}

/** 测试辅助：清空全部活体绑定状态（仅 __tests__ 导入，生产勿用）。 */
export function resetMemberReusePoolsForTest(): void {
  pools.clear();
  loadedRuns.clear();
  loadingRuns.clear();
}
