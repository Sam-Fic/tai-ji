/**
 * workflow-record 自描述 entry 的 schema 契约单源（W17 [D4]；词表/guard 收敛
 * 二轮复审候选 2；W1 [D1] v 升格 2）。
 *
 * 消费格局（core 写点 / 壳 loadAll v2 定界 / runtime 派生视图扫描）各自需要
 * customType 字面量与版本判定，独立演化即静默漂移——本模块收敛两件事：
 * 1. customType 与 entry schema 版本常量（版本 bump 单点，写点与读判定同源）；
 * 2. 纯判定函数 classifyWorkflowRecordEntryData——entry data 的 v1/v2 分类。
 *
 * 版本谱系：
 * - v1（W17 起）：全量快照形态 `{v:1, snapshot, updatedAt}`——兼容读侧保留
 *   （D7 惰性兼容读，旧会话行为完全不变；写侧停写归 U1）；
 * - v2（W1 起，当前版本）：注册 + 终态两条小条目（kind 判别）——运行态数据
 *   移出主 session JSONL，事实源 = run journal（run-events.ts）。
 *
 * 判定与策略分离：本函数无 IO、无日志。reason 词表是判定结果的结构化输出，
 * 日志策略（何时出声 / 去重键 / 静默）留消费方——壳 per-entry warn 留证与
 * runtime warnOnce 去重是两消费方各自的可观测性选择，收敛判定不收敛日志。
 *
 * 不在本模块的：
 * - v1 条目内 snapshot 的内部格式——v1 已冻结为兼容读侧（D7）不再演化，无
 *   独立格式版本常量需要单源（entry 层 v 只管 entry schema 自身的演化）；
 * - runtime 派生视图的 runId 存在性检查——派生视图键需求（record 需要 runId 做 Map 键），
 *   非 entry schema 面，runtime 解码链自有等价校验。
 */

import type { RunErrorCode, RunOutcome } from "../shared/run-vocabulary.ts";

/**
 * 自描述 workflow record entry 的 customType。命名对齐 `subagent-record`
 * （连字符风格）。写点字面量与常量的等值由壳
 * __tests__/jsonl-run-store-session-file.test.ts 断言钉住（消费方引用本常量，
 * 勿用裸字符串）。
 */
export const WORKFLOW_RECORD_CUSTOM_TYPE = "workflow-record";

/**
 * legacy workflow 指针条目（`workflow-state-link`）的 customType。W17 前写侧
 * 产物，写侧已停写——现役消费全在读侧兼容范围：runtime workflow-extractor /
 * session-file-extraction、壳 session-lifecycle 引用集三代解析（均经 barrel
 * import 本常量）。session-reader 生产依赖范围不引 core（包架构裁决），侧持本地
 * 字面量镜像、值等价由其 workflow.test.ts 常量等值断言锚定。命名对齐
 * {@link WORKFLOW_RECORD_CUSTOM_TYPE}。
 */
export const WORKFLOW_STATE_LINK_CUSTOM_TYPE = "workflow-state-link";

/**
 * `workflow-record` entry 的 data schema 版本（W1 起 v2）。消费方按 v 判别
 * 解析，不认识的版本跳过而非猜测。v1 全量快照形态随版本门保留为兼容读侧
 * （D7，冻结不演化）。
 *
 * （const 声明 + 字面量初始化使类型收窄为字面量 2，无需 `as const`。）
 */
export const WORKFLOW_RECORD_ENTRY_VERSION = 2;

/** v2 条目判别键词表（两族同构：subagent-record v2 同款 registered/settled）。 */
export const WORKFLOW_RECORD_ENTRY_KINDS = ["registered", "settled"] as const;

export type WorkflowRecordEntryKind = (typeof WORKFLOW_RECORD_ENTRY_KINDS)[number];

/**
 * v2 注册条目 data（设计 D1 条目契约表 workflow-record 行·注册列）。
 *
 * run 创建时写一条：身份 + journal 锚点。recordPath 是 session-reader workflow
 * 发现链的主源数据基础（v2 注册条目是 run 步骤级详情读侧的唯一发现锚点）。
 */
export interface WorkflowRecordRegisteredEntryData { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  v: typeof WORKFLOW_RECORD_ENTRY_VERSION;
  kind: "registered";
  runId: string;
  /** workflow 名（run journal run-created 帧的 workflowName 同源）。 */
  workflowName: string;
  /** 脚本身份名（RunSpec.scriptName——meta.name 或文件名 stem）。 */
  scriptName: string;
  /** run 级短标签（RunSpec.slug，≤20 字符；缺省回落 scriptName）。 */
  slug: string;
  /**
   * workflow 脚本绝对路径（RunSpec.scriptPath——GUI 详情层展示全路径的唯一
   * 派生视图来源）。可缺省：旧注册条目无该字段，读侧兜底空串；新写侧恒带。
   */
  scriptPath?: string;
  startedAt: number;
  /**
   * record 事件流绝对路径锚点（`<sessionDir>/workflow-state/<runId>.record.jsonl`
   * ——后缀经 core RUN_EVENTS_SUFFIX 单源常量，[D1] record 单源流命名；
   * 写侧锚点与实写侧同源见 terminal-actions.runEventJournalPathOf）——v2 条目
   * 的 recordPath 锚点字段（任务书 U0 职责 1）；保留窗口内 record 流在盘即可
   * 按锚点读步骤级家族链，窗口外回落 manifest 摘要级（session-reader 发现链
   * 三档，[D16③] 适配）。
   */
  recordPath: string;
}

/**
 * v2 终态条目 data（设计 D1 条目契约表 workflow-record 行·终态列）。
 *
 * run 终局时写一条（[D2] 宿主派生视图裁决②：settled 终态条目仅 terminal 时写——
 * 现状收编补写 settled 条目的行为随 D2 终止）：终局 + 摘要。字段与
 * run-settled record 帧同源（条目是 record 的派生视图锚点，不是第二事实源）。
 */
export interface WorkflowRecordSettledEntryData { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  v: typeof WORKFLOW_RECORD_ENTRY_VERSION;
  kind: "settled";
  runId: string;
  /**
   * 收敛词（[D2] 宿主派生视图裁决②——schema 契约单源在本字段）：terminal 终局 =
   * 'done'（reason/outcome 必带）；interrupted 暂停态 = 'interrupted'（中断非终局
   * ——reason/outcome 缺省，细分语境由 errorCode 承载中断来源标记，可 resume，
   * runtime 读侧三态派生视图的消费方）。
   */
  status: "done" | "interrupted";
  /** 终态原因（reason 通道恒 string——DoneReason 词表已随 [cleanup-legacy] 退役）。 */
  reason?: string;
  /** 终局形态（run-settled 帧 outcome 同源，与 reason 正交维度；interrupted 形态缺省——中断非终局）。 */
  outcome?: RunOutcome;
  /** 失败终局的结构化编码（done/cancelled/time_limited 缺省；interrupted 形态 = 中断来源标记）。 */
  errorCode?: RunErrorCode;
  /** 收敛时刻（终局帧 ts / 中断转移帧 ts 同源）。 */
  settledAt: number;
  /** 摘要：call 计数（终局 trace 规模）。 */
  callCount: number;
  /** 摘要：token 消耗终值（state.budget.usedTokens 同源）。 */
  usedTokens: number;
  /** 摘要：脚本结果概要（截断文本——全文不进条目，事件流/manifest 可溯）。 */
  scriptResultSummary?: string;
}

/** v2 条目判别联合（判别键 = kind）。 */
export type WorkflowRecordEntryV2 =
  | WorkflowRecordRegisteredEntryData
  | WorkflowRecordSettledEntryData;

/**
 * 判定结果判别联合。
 *
 * ok = v1 且带 snapshot（snapshot 未经形状校验——truthy 即放行，解码归消费方，
 * 与收敛前壳 `!data.snapshot` / runtime `typeof snapshot !== 'object'` 双实现的
 * 最宽共同判定逻辑一致）。
 *
 * reason:"v2" = v2 合法形态（载荷已过 kind 判定，形状校验归消费方解码层）——
 * **归入 ok:false 是刻意裁决**：ok 的语义是「v1 快照契约可消费」（runtime
 * parseSelfDescribedWorkflowSnapshot 的 `!ok → 跳过` 分支即 v2 的版本门）；
 * v2 消费方（壳 loadAll 定界 / runtime 派生视图扫描）按 reason === "v2" 取载荷。
 */
export type WorkflowRecordEntryClassification =
  | { ok: true; snapshot: unknown }
  | { ok: false; reason: "v2"; entry: WorkflowRecordEntryV2 }
  | {
      ok: false;
      reason: "wrong-type" | "missing-v" | "future-v" | "no-snapshot" | "unknown-kind";
    };

/**
 * entry data → v1/v2 分类（纯函数，无 IO 无日志）。
 *
 * 分支语义（v1 分支与收敛前壳/runtime 双实现的判定侧逐分支对齐；v2 分支为
 * W1 新增）：
 * - wrong-type：data 非对象（截断/半写连对象都不是）；
 * - missing-v：对象但 v 缺失（写点恒定写 v，缺失即形态损坏）；
 * - future-v：v 有值但非 1/2（含类型漂移如 "1" 字符串——升级前旧版读取
 *   属正常降级）；
 * - no-snapshot：v1 但 snapshot falsy（v1 专属分支）；
 * - unknown-kind：v2 但 kind 不在词表内（v2 专属分支）；
 * - v2：v2 且 kind ∈ {registered, settled}；
 * - ok：v1 且 snapshot truthy。
 */
export function classifyWorkflowRecordEntryData(data: unknown): WorkflowRecordEntryClassification {
  if (typeof data !== "object" || data === null) {
    return { ok: false, reason: "wrong-type" };
  }
  const record = data as { v?: unknown; kind?: unknown; snapshot?: unknown };
  if (record.v === undefined) {
    return { ok: false, reason: "missing-v" };
  }
  if (record.v === WORKFLOW_RECORD_ENTRY_VERSION) {
    if (record.kind === "registered" || record.kind === "settled") {
      return { ok: false, reason: "v2", entry: data as WorkflowRecordEntryV2 };
    }
    return { ok: false, reason: "unknown-kind" };
  }
  if (record.v !== 1) {
    return { ok: false, reason: "future-v" };
  }
  if (!record.snapshot) {
    return { ok: false, reason: "no-snapshot" };
  }
  return { ok: true, snapshot: record.snapshot };
}
