// src/execution/persistence/run-event-journal.ts
//
// [D1 拆边 Class B2] run 事件 journal 的**落盘实现**（IO 边）——从
// `orchestration/run-events.ts` 迁入持久化层。
//
// 为什么搬到这里：journal 是持久化原语（写/扫/行校验），而消费它的
// `execution/persistence/run-state-evidence.ts` 等本就在本层；实现留在 orchestration
// 会迫使持久化层反向 import 编排层（execution → orchestration 值边）。搬下来后
// 方向反转：orchestration 反过来 import 本模块。
//
// 依赖方向说明：本模块对事件**载荷接口**（`WorkflowRunEvent` 一族）只做 `import type`
// ——类型边在编译期擦除，值依赖环检查（C-data-27）不看它；词表值
// （`RUN_EVENT_TYPES` / `RUN_EVENTS_SUFFIX`）已在 shared，不构成反向值边。
//
// [D1 拆边 Class C 第 3 步] 本模块同时承接 **journal 目录解析集群 + record 读面**
// （`setRunEventJournalDirForTest` / `resolveRunEventJournal` / `runEventJournalPathOf`
// / `runEventJournalDirOf` / `scanRunEvents`）——自 `orchestration/terminal-actions.ts`
// 迁入，连同其 no-op 测试防线。为什么搬：目录解析是持久化策略（生产推导
// `resolvePiWorkflowRunsDir` + 测试注入 + vitest 防线），execution 侧读面
// （`service/workflow-dispatch`）由此直连本模块，不再反向依赖编排层的值。编排侧
// 写者（terminal-actions）反向 import 本节，并对既有消费点保留同名 re-export。
import { existsSync } from "node:fs";
import { join } from "node:path";

import { getLogger } from "../../core/logger.ts";
// wf2 兼容读层（长期方案 = workflow2 journal 为 wf2 run 唯一事实源，旧格式只给旧 id
// 兜底）：runId 形态判定 + journal 路径/读取来自 workflow2 域；两者均不 import 本模块，
// 无循环值边（journal-store 只依赖 journal-notify 叶子与 assembly/store-base）。
import { isWorkflowRunId } from "../../workflow2/domain/ids.ts";
import type { WorkflowRunEvent as Workflow2RunEvent } from "../../workflow2/domain/types.ts";
import { readJournalEvents, workflowRunJournalPathIn } from "../../workflow2/storage/journal-store.ts";
import { JsonlEventStream } from "../../shared/jsonl-event-stream.ts";
import { ALL_RUN_OUTCOMES, RUN_EVENTS_SUFFIX, RUN_EVENT_TYPES } from "../../shared/run-vocabulary.ts";
import type {
  ModelOverrideEvent,
  RunEventJournal,
  RunSettledEvent,
  WorkflowModelOverride,
  WorkflowRunEvent,
  WorkflowRunEventInput,
} from "../../shared/run-event-contracts.ts";
// 【D1 拆边 Class C 第 3 步】默认 journal 目录的模块锚推导（原 terminal-actions 依赖，
// 随目录解析集群一并迁入；assembly 叶子方向，persistence → assembly 既有先例）。
// [session-store-layout-inversion D2/D3] 模块锚 = 进程级当前 rootSessionId 绑定的
// session 存储树 runs 目录（`<root>/<rootSid>/workflow/runs/`）。
import { resolvePiWorkflowRunsDir, listWorkflowRunsDirs } from "../assembly/workflow-state-root.ts";

const journalLogger = getLogger("run-event-journal");
/** 目录解析面日志通道：与搬迁前 terminal-actions 同源（"run-event-dispatch"），
 *  日志读者不受搬迁影响。 */
const runEventDispatchLogger = getLogger("run-event-dispatch");



/**
 * runId 白名单：字母数字开头 + [A-Za-z0-9_-]，长度 ≤ 128。
 *
 * 为什么白名单而非黑名单：journal 文件名由 runId 直接拼出（join(dir,
 * `<runId><RUN_EVENTS_SUFFIX>`)），黑名单漏一个形态就是一次路径穿越；白名单只放行
 * generateRunId 的产出字符集（wf-<ts>-<base36>），首字符约束同时排除 "."、
 * ".." 与隐藏文件形态，"/" "\" 根本不在字符集内。
 */
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function assertValidRunId(runId: string): void {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error(
      `非法 runId ${JSON.stringify(runId)}：journal 文件名只接受字母数字开头、字符集 [A-Za-z0-9_-]、长度 ≤128 的 runId（防路径穿越）。runId 应来自 lifecycle.ts 的 generateRunId（wf-<ts>-<rand>）；收到非法值时检查调用方的 runId 传递链。`,
    );
  }
}

const RUN_EVENT_TYPE_SET: ReadonlySet<string> = new Set(RUN_EVENT_TYPES);

/**
 * 坏行判定的最小形状校验：JSON 对象 + type 落在词表内 + ts 有限数值（EventEnvelope
 * 信封全词表必填——fold 投影的 startedAt/lastProgressAt 派生与注册表新鲜度判据都
 * 消费它，坏值防污染投影）+ outcome（agent-settled / run-settled 携带）落词表
 * （其余事件不携带，缺省自然放行）。任一不过 = 坏行。
 *
 * [W1 seq 契约] 携带 seq 的行按正整数校验（新写行信封必填）；seq 缺失放行——
 * W1 前的存量 journal 行无该字段（D7 惰性兼容读，旧 run 的 journal 直接进读源，
 * 行为完全不变）。运行时缺失与类型必填的张力由 foldRunEventFrames 的 typeof
 * 收窄承接（读取面单点声明）。
 */
function isWorkflowRunEventLine(value: unknown): value is WorkflowRunEvent {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as { type?: unknown; ts?: unknown; seq?: unknown; outcome?: unknown };
  if (typeof rec.type !== "string" || !RUN_EVENT_TYPE_SET.has(rec.type)) return false;
  if (typeof rec.ts !== "number" || !Number.isFinite(rec.ts)) return false;
  if (
    rec.seq !== undefined &&
    (typeof rec.seq !== "number" || !Number.isSafeInteger(rec.seq) || rec.seq < 1)
  ) {
    return false;
  }
  if (
    rec.outcome !== undefined &&
    !(ALL_RUN_OUTCOMES as readonly string[]).includes(rec.outcome as string)
  ) {
    return false;
  }
  return true;
}

/**
 * [§3.2 共享坏行判定原语] record 流单行校验的问题分类（**规则**在 core 单源，
 * **文案**由各调用方自持——core 恢复读面出 ResumeRejectionError 英文文案、壳
 * strict 读面出 RecordStreamCorruptionError 中文文案，两者措辞与恢复指引本就不同，
 * 共享的是「什么算坏行」）。
 */
export type RunEventLineIssueKind =
  | "invalid-json"
  | "not-object"
  | "type-envelope"
  | "type-outside-vocabulary"
  | "ts-envelope"
  | "seq-envelope"
  | "outcome-outside-vocabulary"
  | "agent-settled-missing-result";

/** 单行校验失败的结构化结果（含触发值，供调用方拼自己的文案）。 */
export interface RunEventLineIssue { // oe-exempt:20260930:framework:坏行结构化结果（D1 Class B2 搬迁，非新增抽象）
  kind: RunEventLineIssueKind;
  /** 触发值（type / ts / seq / outcome 等；not-object 无值）。 */
  value?: unknown;
}

/** 单行校验结果：合法事件 或 结构化问题（判别键 = ok）。 */
export type RunEventLineResult =
  | { ok: true; event: WorkflowRunEvent }
  | { ok: false; issue: RunEventLineIssue };

/**
 * 信封字段校验（parseRecordStreamLine 拆出）：type 存在性与词表 / ts 有限数值 /
 * seq（requireSeq 时必填正整数）/ outcome 词表。合法返回 null，问题以结构化
 * issue 返回（文案由调用方自持）。
 *
 * 信封存在性（type 为非空字符串）与词表成员资格分开报：两侧读面对「type 缺失」
 * 的文案不同（core 复原为「词表外」、壳为「缺事件信封」），规则同源、文案各异。
 */
function envelopeIssueOf(
  rec: { type?: unknown; ts?: unknown; seq?: unknown; outcome?: unknown },
  opts: { requireSeq: boolean },
): RunEventLineIssue | null {
  if (typeof rec.type !== "string" || rec.type === "") {
    return { kind: "type-envelope", value: rec.type };
  }
  if (!RUN_EVENT_TYPE_SET.has(rec.type)) {
    return { kind: "type-outside-vocabulary", value: rec.type };
  }
  if (typeof rec.ts !== "number" || !Number.isFinite(rec.ts)) {
    return { kind: "ts-envelope", value: rec.ts };
  }
  if (opts.requireSeq && (typeof rec.seq !== "number" || !Number.isSafeInteger(rec.seq) || rec.seq < 1)) {
    return { kind: "seq-envelope", value: rec.seq };
  }
  if (rec.outcome !== undefined && !(ALL_RUN_OUTCOMES as readonly string[]).includes(rec.outcome as string)) {
    return { kind: "outcome-outside-vocabulary", value: rec.outcome };
  }
  return null;
}

/**
 * record 流单行校验原语（[§3.2] core 恢复读面与壳 strict 读面共用单源）。
 *
 * 规则集（两读面原先各写一份，规则漂移即「同一个坏行一边拒绝一边放行」）：
 *   非对象 → type 落词表 → ts 有限数值 → seq（可选要求）→ outcome 落词表（携带时）
 *   → agent-settled 必须携带 result 全文。（信封段拆见 envelopeIssueOf。）
 *
 * @param opts.requireSeq true = seq 信封必填且为正整数（core 恢复读面：坏 seq 是截断
 *        证据）；false = 缺省放行（壳兼容档：W1 前存量行无该字段，D7 惰性兼容读）。
 *        seq 断档（逐行 +1）不属单行规则，由需要它的读面自行累计判定。
 */
export function parseRecordStreamLine(
  line: string,
  opts: { requireSeq: boolean },
): RunEventLineResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, issue: { kind: "invalid-json" } };
  }
  if (typeof parsed !== "object" || parsed === null) return { ok: false, issue: { kind: "not-object" } };
  const rec = parsed as { type?: unknown; ts?: unknown; seq?: unknown; outcome?: unknown; result?: unknown };
  const issue = envelopeIssueOf(rec, opts);
  if (issue !== null) return { ok: false, issue };
  if (rec.type === "agent-settled" && rec.result === undefined) {
    return { ok: false, issue: { kind: "agent-settled-missing-result" } };
  }
  return { ok: true, event: parsed as WorkflowRunEvent };
}

/**
 * [§3.2 共享原语] legacy run-created 事件的 argsSummary 尽力恢复（旧格式帧回落通道）。
 *
 * 现行写入面 run-created 携带 args 全文，本原语只服务旧格式帧（无 args 字段）：
 * 未截断摘要可完整恢复；截断/不可解析/非对象回落空对象。**规则**在此单源，
 * 日志文案由调用方自持（core 恢复链与壳 fold 链各用自己的 logger 与措辞）。
 */
export type LegacyArgsSummaryIssue = "truncated-summary" | "not-parseable" | "not-object";

export interface LegacyArgsSummaryResult { // oe-exempt:20260930:framework:argsSummary 解析结果（D1 Class B2 搬迁，非新增抽象）
  args: Record<string, unknown>;
  /** 非致命问题（恢复结果恒为尽力而为；调用方据此自行 warn 留证）。 */
  issue?: LegacyArgsSummaryIssue;
}

export function parseLegacyArgsSummary(argsSummary: string | undefined): LegacyArgsSummaryResult {
  if (argsSummary === undefined || argsSummary === "") return { args: {} };
  if (argsSummary.endsWith("…")) return { args: {}, issue: "truncated-summary" };
  try {
    const parsed: unknown = JSON.parse(argsSummary);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown> };
    }
    return { args: {}, issue: "not-object" };
  } catch {
    return { args: {}, issue: "not-parseable" };
  }
}

/**
 * 按显式目录取 run record 事件流文件路径（`<dir>/<runId><RUN_EVENTS_SUFFIX>`）。
 *
 * 「文件名 = runId + RUN_EVENTS_SUFFIX」策略的单源：createRunEventJournal.pathFor
 * 与 runEventJournalPathOf（及编排侧 resume 读面的 journalDir 注入分支）共用；
 * record 路径的下游派生（如 resume 锁名剥后缀）一律以 RUN_EVENTS_SUFFIX /
 * 本函数为锚，禁止 `.record.jsonl` 字面量再源——后缀改名时这里改一处即全链跟随。
 * 不夹带 runId 白名单校验：校验是创建入口（createRunEventJournal.pathFor）的
 * 写侧防穿越策略，纯派生读面（读不到即 ENOENT 拒绝）不加写侧约束。
 */
export function runEventJournalPathIn(dir: string, runId: string): string {
  return join(dir, `${runId}${RUN_EVENTS_SUFFIX}`);
}

/**
 * 创建文件形态的 run 事件 journal（唯一创建入口）。
 *
 * 实装体 = shared 泛型基座（JsonlEventStream，与 record 事件 journal 单源）；本函数
 * 只提供 run 域策略：路径（runId 白名单校验 + runEventJournalPathIn 单源文件名）、
 * 行校验器（存量无 seq 行容忍）、warn 标签。无首行头行契约（run 侧文件自带后缀，
 * 无需自描述行）。
 *
 * @param dir journal 目录（布局决策归调用方：taiji 布局传 session 存储树内的
 *        `<root>/<rootSid>/workflow/runs/`，测试传 mkdtemp 临时目录）。
 */
export function createRunEventJournal(dir: string): RunEventJournal {
  return new JsonlEventStream<WorkflowRunEventInput, WorkflowRunEvent>({
    pathFor: (runId) => {
      assertValidRunId(runId);
      return runEventJournalPathIn(dir, runId);
    },
    parseLine: (value) => (isWorkflowRunEventLine(value) ? (value as WorkflowRunEvent) : undefined),
    withSeq: (event, seq) => ({ ...event, seq }) as WorkflowRunEvent,
    scanWarn: (filePath, malformed) => `run-event journal scan：跳过 ${malformed} 个坏行（文件=${filePath}）`,
    warn: (message, detail) => journalLogger.warn(message, detail),
  });
}

// ══════════════════════════════════════════════════════════════
// [D1 拆边 Class C 第 3 步] journal 目录解析集群 + record 读面
// ——自 `orchestration/terminal-actions.ts` 原样迁入（行为零变更）。
//
// 归位理由：目录解析（生产推导 / 测试注入 / vitest 防线）是持久化层策略，读面
// （scanRunEvents）与写面 journal 实例同源；留在编排层会迫使 execution 侧消费者
// 反向值导入编排层（`service/workflow-dispatch` 即此形态）。编排侧
// （terminal-actions）反向 import 本节，并对既有消费点保留同名 re-export
// （`setRunEventJournalDirForTest` 由编排侧同名包装转调——包装额外清编排侧两族进程内
// 状态，本模块不反向依赖编排层）。
// ══════════════════════════════════════════════════════════════

/** journal 实例缓存（按目录 keyed）与测试注入点（生产目录 = 进程级当前
 *  rootSessionId 绑定的 runs 目录，惰性解析）。keyed 缓存（ADR-0081）：per-call
 *  目录参数化后同进程可并存多个目录的 journal 实例（runtime 启动扫描收编 ≠ pi 壳
 *  模块锚目录），单值缓存会让两目录互相踢缓存——Map 按目录各持一份，单写者纪律
 *  不受影响（同一 run 恒同目录）。 */
const journalCache = new Map<string, RunEventJournal>();
let runEventJournalDirForTest: string | undefined;
let noopJournalWarned = false;

/** 测试钩子（注入面 door；目录解析面随 [D1 拆边 Class C] 迁本模块）：注入 journal
 *  目录 + 清空按目录 keyed 的 journal 缓存（换目录注入即换实例）。
 *
 *  调用面：编排侧（terminal-actions）保留同名包装转调本函数，包装另清编排侧两族
 *  进程内状态（活体态缓存 / 终局记录注册表）——那两族归编排层，本模块不反向依赖。 */
export function setRunEventJournalDirForTest(dir: string | undefined): void {
  runEventJournalDirForTest = dir;
  journalCache.clear();
}

/**
 * 测试防线的 no-op journal：scan 恒空、append 零写（vitest 未显式注入目录时启用）。
 * append 仍返回含 seq 的完整事件（内存计数分配——接口契约「返回值 = 落盘事件」
 * 在零写形态下保持形状，调用链不需要感知防线）。
 */
class NoopRunEventJournal implements RunEventJournal {
  private seqCounter = 0;

  async append(_runId: string, event: WorkflowRunEventInput): Promise<WorkflowRunEvent> {
    this.seqCounter += 1;
    return { ...event, seq: this.seqCounter } as WorkflowRunEvent;
  }

  async scan(): Promise<readonly WorkflowRunEvent[]> {
    return [];
  }
}

/** 按目录取（惰性创建）journal 实例（keyed 缓存单点）。 */
function journalForDir(dir: string): RunEventJournal {
  let journal = journalCache.get(dir);
  if (journal === undefined) {
    journal = createRunEventJournal(dir);
    journalCache.set(dir, journal);
  }
  return journal;
}

/**
 * journal 目录解析（ADR-0081 目录参数化）：显式 `journalDir`
 * 优先（runtime 侧收编链注入——调用进程 cwd/env 与落盘目录不相交的形态，目录
 * 即权威）；缺省 = 模块锚三层解析（测试注入 / vitest 防线 / 生产推导），pi 壳
 * 既有调用点零改动。显式目录不受 VITEST 防线拦截（与 setRunEventJournalDirForTest
 * 同信任级——显式注入即显式落点，红线护的是「未注入却落到真实推导路径」）。
 *
 * [包内] 导出供编排侧写者（terminal-actions 的 appendTransition / journalEventOf /
 * appendRunDiagnosticEvent）复用同源解析；非公共 barrel 面。
 */
export function resolveRunEventJournal(journalDir?: string): { dir: string; journal: RunEventJournal } {
  if (journalDir !== undefined) {
    return { dir: journalDir, journal: journalForDir(journalDir) };
  }
  if (runEventJournalDirForTest !== undefined) {
    return { dir: runEventJournalDirForTest, journal: journalForDir(runEventJournalDirForTest) };
  }
  // 测试防线（「测试禁止触碰真实数据目录」红线）：vitest 环境未显式注入目录时禁写
  // 真实推导路径——落 no-op journal + 一次性 warn 留痕。生产（无 VITEST env）不受
  // 影响；断言 record 流的测试必须显式 setRunEventJournalDirForTest(mkdtemp 目录)。
  if (process.env.VITEST === "true") {
    if (!noopJournalWarned) {
      noopJournalWarned = true;
      runEventDispatchLogger.warn(
        "run-event journal disabled: vitest env without setRunEventJournalDirForTest(dir) — " +
          "no-op journal active (prevents writes to the real workflow runs dir)",
      );
    }
    return { dir: "", journal: new NoopRunEventJournal() };
  }
  const dir = resolvePiWorkflowRunsDir();
  return { dir, journal: journalForDir(dir) };
}

/**
 * run record 事件流文件绝对路径（record/manifest 同一解析源：生产推导
 * resolvePiWorkflowRunsDir，测试经 setRunEventJournalDirForTest 注入）。
 *
 * [W1 / D1] v2 注册条目的 recordPath 锚点字段经本函数寻址（lifecycle.runWorkflow
 * 写注册条目时消费）——锚点与 record 实写面同源，防条目指向漂移。vitest 无注入
 * 防线（dir=""）下返回 undefined = 锚点不可寻址，调用方据此跳过条目写（禁触真实
 * 数据目录红线，与 no-op journal 同一防线语义）。
 *
 * 消费面：编排侧 terminal-actions 保留同名 re-export（本函数原定义处），既有调用点
 * 与导入路径零改动。
 */
export function runEventJournalPathOf(runId: string): string | undefined {
  const { dir } = resolveRunEventJournal();
  if (dir === "") return undefined;
  return runEventJournalPathIn(dir, runId);
}

/**
 * run record 事件流 / manifest 同目录锚（[W2/V1] 收编原语的 manifest 证据面读点；
 * `journalDir` = per-call 目录（决策 2 收编链注入，缺省模块锚）；测试防线
 * （NoopJournal 形态 dir=""）返回 undefined——零写域不做真目录读）。
 *
 * 消费面：编排侧 terminal-actions 保留同名 re-export（本函数原定义处）。
 */
export function runEventJournalDirOf(journalDir?: string): string | undefined {
  const { dir } = resolveRunEventJournal(journalDir);
  return dir === "" ? undefined : dir;
}

/** [U4] run record 事件流只读访问器（成员复用绑定 fold 重建的读通道，决策 9 →
 *  [D6] 绑定字段查询辅助）——池侧不自建 journal 实例，读面统一走本模块解析，防绕过
 *  terminal-actions 的单写者纪律（写面唯一 = terminal-actions 转移写点 + U4b 宿主
 *  切换编排的 model-override 记账直写 + resume 显式 model 参数的 model-override
 *  记账直写（resume-run.ts appendResumeModelOverride）三处合法写点，登记见
 *  run-events.ts RunEventJournal.append 单写者约束）与 no-op 测试防线。`journalDir` = per-call
 *  目录（runtime 侧收编扫描注入，缺省模块锚）。
 *
 *  [D1 拆边 Class C] execution 侧读面（`service/workflow-dispatch` 的成员复用绑定
 *  装配）直连本模块——这是本类搬迁消掉的那条 execution → orchestration 值边。 */
/** 模块内私有读面：唯一消费 = 下方 scanRunJournal 家族分流，无包外 import。
 *  读失败语义 = journal.scan 上抛（ENOENT = 合法空流，不抛）。 */
async function scanRunEvents(runId: string, journalDir?: string): Promise<readonly WorkflowRunEvent[]> {
  const { journal } = resolveRunEventJournal(journalDir);
  return journal.scan(runId);
}

// ── wf2 兼容读层（按 runId 形态分流；wf2 读 workflow2 journal，旧 id 走旧 scanRunEvents）──

/** 统一读面结果（format 判别键 = 事件形状单点分流）。 */
export type RunJournalScan =
  | { format: "legacy"; events: readonly WorkflowRunEvent[] }
  | { format: "wf2"; events: readonly Workflow2RunEvent[] };

/** wf2 读面失败留痕（每 runId/失败面至多一条 warn——不抛派发主链也不刷屏）。 */
const wf2ReadWarned = new Set<string>();

function warnWf2ReadOnce(key: string, message: string): void {
  if (wf2ReadWarned.has(key)) return;
  wf2ReadWarned.add(key);
  journalLogger.warn(message);
}

/**
 * wf2 run journal 路径解析：显式 runsDir 优先，缺省经进程锚 resolvePiWorkflowRunsDir()
 *（SessionBaselines.initSession 绑定 rootSessionId）。非 wf2 runId 或锚未绑定 → undefined
 *（调用方按保守空读处理，不向派发主链抛错）。
 */
export function workflow2JournalPathFor(runId: string, runsDir?: string): string | undefined {
  if (!isWorkflowRunId(runId)) return undefined;
  if (runsDir !== undefined && runsDir !== "") return workflowRunJournalPathIn(runsDir, runId);
  try {
    return workflowRunJournalPathIn(resolvePiWorkflowRunsDir(), runId);
  } catch (err) {
    warnWf2ReadOnce(
      `path:${runId}`,
      `workflow2 journal path not resolvable for ${runId} (rootSessionId anchor unbound) — treating as empty: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

/**
 * wf2 run journal 读结果：readOk 判别「合法空」与「读失败」——readOk=true 时 events
 * 为真实读取产物（文件缺失 / 非 wf2 runId / 锚未绑定 = 合法空流）；readOk=false =
 * 读失败（损坏/断档/IO，events 恒空）。负缓存类决策必须只对 readOk=true 的空流
 * 登记，读失败不得与真空流同判（同判会把该 run 的后续重建查询永久短路）。
 */
type Workflow2RunEventsRead =
  | { readOk: true; events: readonly Workflow2RunEvent[] }
  | { readOk: false; events: readonly Workflow2RunEvent[] };

/**
 * wf2 run journal 保守读（非 wf2 runId 恒空）：路径不可解/读失败（损坏/断档/IO）
 * → warn-once 留痕，不向派发主链抛错；读失败经 readOk=false 显式暴露给负缓存决策
 * 方（scanRunJournal 对外仍只回事件流，保守读语义不变）。读取沿用 journal-store
 * 严格读（撕裂尾自愈、中段损坏/断档硬拒）。
 */
function readWorkflow2RunEventsDetailed(runId: string, runsDir?: string): Workflow2RunEventsRead {
  if (!isWorkflowRunId(runId)) return { readOk: true, events: [] };
  const path = workflow2JournalPathFor(runId, runsDir);
  if (path === undefined) return { readOk: true, events: [] };
  if (!existsSync(path)) return { readOk: true, events: [] };
  try {
    return { readOk: true, events: readJournalEvents(path) };
  } catch (err) {
    warnWf2ReadOnce(
      `read:${runId}`,
      `workflow2 journal read failed for ${runId} (${path}) — treating as empty: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { readOk: false, events: [] };
  }
}

/**
 * [C-P8 成员派发锚定] wf2 run 归属会话 id 解析（deps.getRunRootSessionId 装配本体）：
 * run.created 首帧的 rootSessionId（run 归属的权威记录字段）。两级解析：① 进程锚
 * 目录（常态命中——run 与进程同会话时代）；② 锚目录未命中再扫 session 存储树一级
 * 各 runs 目录（同进程切会话 /new|/resume 换锚后，在途 run 的 journal 仍在原归属
 * 会话树——枚举与启动收编链同源 listWorkflowRunsDirs）。
 *
 * 非 wf2 runId / 两级皆未命中 / 读失败（损坏、IO）→ undefined：调用方回落无 sid
 * 解析（既有行为），不向派发主链抛错；读失败 warn-once 留痕（与 wf2 保守读同通道）。
 */
export async function wf2RunRootSessionId(runId: string): Promise<string | undefined> {
  if (!isWorkflowRunId(runId)) return undefined;
  const anchored = readRunRootSessionIdFrom(workflow2JournalPathFor(runId));
  if (anchored !== undefined) return anchored;
  for (const dir of await listWorkflowRunsDirs()) {
    const found = readRunRootSessionIdFrom(workflowRunJournalPathIn(dir, runId));
    if (found !== undefined) return found;
  }
  return undefined;
}

/** 单 journal 文件 → run.created 首帧 rootSessionId（文件缺位/读失败归 undefined，warn-once 留痕）。 */
function readRunRootSessionIdFrom(path: string | undefined): string | undefined {
  if (path === undefined || !existsSync(path)) return undefined;
  try {
    for (const event of readJournalEvents(path)) {
      if (event.type === "run.created") return event.rootSessionId;
    }
  } catch (err) {
    warnWf2ReadOnce(
      `owner:${path}`,
      `workflow2 run owner lookup failed (${path}) — treating as unknown: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return undefined;
}

/**
 * run journal 统一读面（按 runId 形态分流）：isWorkflowRunId → wf2 journal 保守读
 *（events 为 workflow2 事件形状）；其余 runId → 既有 scanRunEvents 旧 record 流行为
 *（不改变既有单测与旧 run 语义）。对外签名与保守读语义不变；需要区分「合法空」与
 *「读失败」的消费方（覆盖重建负缓存）走 scanRunJournalWithReadStatus。
 */
export async function scanRunJournal(runId: string, journalDir?: string): Promise<RunJournalScan> {
  const scan = await scanRunJournalWithReadStatus(runId, journalDir);
  return scan.format === "wf2"
    ? { format: "wf2", events: scan.events }
    : { format: "legacy", events: scan.events };
}

/**
 * run journal 读状态扩展读面（覆盖重建负缓存的专用消费方）：wf2 分支携带 readOk
 *（合法空 true / 读失败 false——读失败跳过负缓存登记，下次重扫自然重试）；legacy
 * 分支读失败由 scanRunEvents 上抛（异常路径本就不进负缓存），readOk 恒 true。
 */
export async function scanRunJournalWithReadStatus(
  runId: string,
  journalDir?: string,
): Promise<RunJournalScan & { readOk: boolean }> {
  if (isWorkflowRunId(runId)) {
    const read = readWorkflow2RunEventsDetailed(runId, journalDir);
    return { format: "wf2", events: read.events, readOk: read.readOk };
  }
  return { format: "legacy", events: await scanRunEvents(runId, journalDir), readOk: true };
}

/**
 * wf2 事件流 → 最新模型覆盖记账值（与 latestModelOverride 同形同语义：最新一条
 * `model.overridden` 生效，无覆盖 undefined；尾向首条命中即返回）。
 */
export function latestWorkflow2ModelOverride(
  events: readonly Workflow2RunEvent[],
): WorkflowModelOverride | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.type !== "model.overridden") continue;
    return {
      model: { provider: event.provider, modelId: event.modelId },
      ...(event.thinkingLevel !== undefined ? { thinkingLevel: event.thinkingLevel } : {}),
      ts: event.ts,
    };
  }
  return undefined;
}

/**
 * wf2 事件流 → 终局帧（`run.settled` 存在即终局；单终局不变量下至多一帧）。
 */
export function findWorkflow2RunSettledEvent(
  events: readonly Workflow2RunEvent[],
): Extract<Workflow2RunEvent, { type: "run.settled" }> | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.type === "run.settled") return event;
  }
  return undefined;
}

// ── 读侧折叠原语（纯函数，消费已 scan 的事件流；无 IO 无时钟）──

/**
 * 事件流 → 最新模型覆盖记账值（subagent-model-switch §6.2 折叠语义：生效覆盖值 =
 * 最新一条，覆盖旧覆盖值不叠加——设计不变量 2；无覆盖 undefined）。
 *
 * 单点辅助，直接调用面枚举（消费面扩大时同步本清单，锚 grep
 * `latestModelOverride(` 生产调用点）：① 壳侧 foldRecordStreamToRun 挂
 * WorkflowRunMeta.modelOverride（重启重建的派生视图）；② core resume-run 生效
 * 模型三档回落的中档（决策七，resume-run.ts）；③ U4b 派发侧内存表 miss 重建
 * （subagent-service.ts rebuildRunOverride 闭包，workflow-dispatch 派发链消费）；
 * 另有 runtime 侧等价尾读第四面（model-override-query.ts 的独立实装，自注释
 * 「构造性等价」——不调用本函数、按尾块倒序读同源 journal 文件）。
 * 尾向扫描首条命中即返回（与 findLatestRunResumed 同款手写循环——findLast 属
 * ES2023 lib，本包 target ES2022）。
 */
/** 尾向扫描首条指定类型事件（下方两读侧函数共用的机械循环；findLast 属 ES2023 lib，本包 target ES2022）。 */
function lastEventOfType<T extends WorkflowRunEvent>(
  events: readonly WorkflowRunEvent[],
  type: T["type"],
): T | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    // 判别联合按运行时 type 收窄到 T：TS 无法对泛型 type 参数做字面量收窄，此转型安全。
    if (event.type === type) return event as T;
  }
  return undefined;
}

export function latestModelOverride(
  events: readonly WorkflowRunEvent[],
): WorkflowModelOverride | undefined {
  const event = lastEventOfType<ModelOverrideEvent>(events, "model-override");
  if (!event) return undefined;
  return { model: event.model, ...(event.thinkingLevel !== undefined ? { thinkingLevel: event.thinkingLevel } : {}), ts: event.ts };
}

/**
 * 事件流 → 终局帧（不变量「终局 ⟺ 事件流存在 run-settled 帧」的具名单点——该
 * 不变量由状态机转移表构造性保证：terminal 必经 run-settled 转移写入；无命中 =
 * 未终局）。判终局消费方（model-switch-wiring 的切换前检查、run-state-evidence 的
 * 终态证据判读、run-registry fold 的 terminal 判定源）经本函数共享同一判据，防
 * 各写一份扫描循环漂移。tail 向扫描（单终局不变量下至多一帧，任一方向等价；
 * 与 latestModelOverride 同款手写循环——findLast 属 ES2023 lib，本包 target
 * ES2022）。
 */
export function findRunSettledEvent(
  events: readonly WorkflowRunEvent[],
): RunSettledEvent | undefined {
  return lastEventOfType<RunSettledEvent>(events, "run-settled");
}
