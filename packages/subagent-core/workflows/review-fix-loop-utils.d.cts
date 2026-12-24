// review-fix-loop-utils.cjs 的消费方类型声明（test-only 类型基建：src/__tests__/
// review-fix-loop-utils.test.ts 顶层 import 本模块；tsc 纳入测试后需要声明锚点）。
// 与 .cjs 同名同目录的 .d.cts 会被 TS 自动关联（相对路径导入解析）。
// 仅声明测试消费的导出——未来消费新导出时在编译期报缺并在此补充。
// 参数对象字段全可选（cjs 侧对缺省字段有兜底/容忍 undefined 的拼接语义）。

/** fail 回调（测试侧实现为抛错终止，签名兼容 (msg: string) => void）。 */
export type FailFn = (msg: string) => void;

/** 评分条目（landScores/backfillFixRegression 的 scores 元素形态）。 */
export interface ScoreEntry {
  round?: number;
  targetKind?: string;
  targetName?: string;
  batch?: number;
  dimensions: Record<string, unknown>;
  total?: number | null;
  note?: string;
  [key: string]: unknown;
}

/** workflow 跨轮状态（applyCleanRoundBackfill 的 state 形态）。 */
export interface AgentState {
  issues: Record<string, IssueEntry>;
  knownRemaining: string[];
  scores: ScoreEntry[];
  fixResults?: unknown[];
  dormant?: Array<{ id: string; reason?: string; detail?: string; round?: number; title?: string; [key: string]: unknown }>;
  idMap?: { round?: number; map?: Record<string, string> };
  [key: string]: unknown;
}

/** issue 记录（issues map 值形态，测试按用例裁剪字段）。 */
export interface IssueEntry {
  id?: string;
  issue_id?: string;
  title?: string;
  status?: string;
  severity?: string;
  description?: string;
  reason?: string;
  fixAttempts?: number;
  openStreak?: number;
  firstSeen?: number;
  history?: Array<{ round?: number; status?: string; [key: string]: unknown }>;
  deferredReason?: string;
  [key: string]: unknown;
}

export declare function parseBatches(args: Record<string, unknown>, fail: FailFn): string[][];
export declare function resolveBatchNames(
  rawBatchNames: string[] | undefined,
  batches: string[][],
  fail: FailFn,
): string[];
export declare function buildReviewInstruction(targetType: string, target: string): string;
export declare function lockReviewBase(
  targetType: string,
  target: string,
  run?: (args: string[]) => string | Promise<string>,
): Promise<{ base: string; hash: string }>;
export declare function buildScopedRecheckPrompt(args: {
  header?: string;
  round?: number;
  max?: number;
  roundDir?: string;
  reportFile?: string;
  modifiedFiles?: string[];
  affectedFiles?: string[];
  aggPath?: string;
  fixResult?: Record<string, unknown> | null;
  aggRound?: number;
  fixRound?: number;
  reviewPrompt?: string;
  reviewInstruction?: string;
}): string;
export declare function wrapUntrusted(content: string, tag: string): string;
export declare function buildFixPrompt(args: {
  header?: string;
  reportContent?: string;
  fixPrompt?: string;
  commitInstr?: string;
  caution?: string[];
  guidance?: Array<{ id?: string; guidance?: string; [key: string]: unknown }>;
}): string;
export declare function buildAggregatorPrompt(args: {
  header?: string;
  round?: number;
  max?: number;
  roundDir?: string;
  reviewResults?: unknown;
  prevFixResult?: unknown;
  prevTitles?: unknown;
}): string;
export declare function resolveReviewReportPath(
  parsed: { report_content?: string; report_file?: string; [key: string]: unknown },
  roundDir: string,
  reportName: string,
): { reportFile?: string; reportContent: string; [key: string]: unknown };
export declare function normalizeFixResult(raw: unknown): {
  fixed_count: number;
  fixes: Array<{ issue_id: string; description?: string; [key: string]: unknown }>;
  deferred: Array<{ issue_id: string; reason?: string; severity?: string; [key: string]: unknown }>;
  disputed: Array<{ issue_id: string; evidence?: string; [key: string]: unknown }>;
  [key: string]: unknown;
};
export declare function normIssueId(s: string | null | undefined): string;
export declare function findIssueKey(
  issues: Record<string, unknown> | null | undefined,
  issueId: string,
): string | undefined;
export declare function hasOpenResidue(issues: Record<string, unknown> | undefined): boolean;
export declare function normTitle(s: string | undefined): string;
export declare function matchByTitle(
  title: string,
  issues: Record<string, unknown>,
  dormant: unknown,
): { kind: string; id?: string; [key: string]: unknown };
export declare function nextFreeId(existingIds: string[]): string;
/** merge 三级身份对齐：为活跃聚合条目决定清单键（L1 编号恒等 / L2 标题唯一命中 /
 *  L3 避让分配）；mapped=true 表示表格号≠清单键，需记入 idMap。 */
export declare function resolveIssueIdentity(
  entry: { id?: string; title?: string; [key: string]: unknown },
  ctx: { issues: Record<string, unknown>; dormant: unknown[] },
): { key: string; mapped: boolean };
export declare function translateId(
  idMap: Record<string, string> | null | undefined,
  id: string,
  issues: Record<string, unknown>,
): string;
export declare function translateReconSets(
  reconSeen: Set<unknown>,
  reconEscalate: Set<unknown>,
  reconFixed: Set<unknown>,
  idMap: Record<string, string>,
  issues: Record<string, unknown>,
): { seen: Set<string>; escalate: Set<string>; fixed: Set<string> };
export declare function validateFixResult(
  result: unknown,
  mustFixIds?: string[],
  trackedIssues?: Record<string, unknown>,
  idMap?: Record<string, string>,
  suggestionIds?: string[],
): Array<Record<string, unknown>>;
export declare function reconcileIssues(
  prevIssues: Record<string, unknown>,
  opts: {
    seenIds: Set<string> | string[];
    escalateIds?: Set<string> | string[];
    fixedIds?: Set<string> | string[];
    round: number;
    stuckThreshold: number;
  },
): { issues: Record<string, IssueEntry>; stuck: boolean; knownRemaining: string[]; [key: string]: unknown };
export declare function normalizeReviewResult(raw: unknown): {
  report_file?: string;
  report_content?: string;
  [key: string]: unknown;
};
export declare function checkConvergence(opts: {
  prevStreak?: number;
  newFindings?: number;
  newFindingsCritical?: number;
  convergeNewIssues?: number;
  convergeRounds?: number;
}): { converged: boolean; streak: number; [key: string]: unknown };
export declare function findNeedsRedesign(
  issues: Record<string, unknown>,
  maxFixAttempts: number,
): Array<{ issue_id: string; [key: string]: unknown }>;
export declare function parseResult(raw: unknown): Record<string, unknown>;
export declare function normalizeGroupEntry(
  x: unknown,
): { issueIds: string[]; id?: string; note?: string } | null;
export declare function reconcileGroups(
  rawGroups: Array<{ issueIds: string[]; id?: string; note?: string }> | undefined | null,
  activeEntries: Array<{ id: string; files?: string[]; [key: string]: unknown }>,
): Array<{ id: string; issueIds: string[]; files: string[]; note: string }>;
export declare function normalizeAggregatorResult(raw: unknown): {
  must_fix: number;
  suggestion: number;
  must_fix_ids: Array<AggMustFixEntry>;
  suggestion_ids?: Array<AggMustFixEntry>;
  scores?: ScoreEntry[];
  [key: string]: unknown;
};
/** aggregator 台账完整性（双通道计数-台账核对）：must_fix/suggestion > 0 但配套 ids
 *  键缺失或条目不足（must-fix 按 adjudication=evidence 活跃口径）→ 缺陷描述。 */
export declare function detectLedgerDefect(
  agg: { must_fix?: number; must_fix_ids?: unknown; suggestion?: number; suggestion_ids?: unknown; [key: string]: unknown } | null | undefined,
): { channel: "must-fix" | "suggestion"; reported: number; provided: number } | null;
export declare function resolveRunRoot(opts: {
  runId?: string;
  cwd?: string;
  homeDir?: string;
  tmpDir?: string;
  exec?: (args: string[]) => string | Promise<string>;
  mkdir?: (p: string) => void | Promise<void>;
  env?: Record<string, string | undefined>;
}): Promise<{ root: string; slug: string; degraded: boolean; [key: string]: unknown }>;
export declare function computeOrigin(
  entry: { [key: string]: unknown },
  opts: { lastModifiedFiles?: string[]; fixImpactFiles?: string[] },
): { origin: string; evidence?: unknown; [key: string]: unknown };
export declare function recordDormant(
  dormant: unknown[],
  entries: unknown[],
  round: number,
  excludeIds?: unknown[] | Set<unknown>,
): Array<{ id: string; [key: string]: unknown }>;
/** 聚合 must-fix 归一条目（normalizeMustFixEntry 产物，恒对象——消费层契约锚）。 */
export interface AggMustFixEntry {
  id: string;
  severity: string;
  title?: string;
  guidance?: string;
  evidence?: string;
  [key: string]: unknown;
}

export declare function normalizeMustFixEntry(x: unknown): AggMustFixEntry | null;
/** suggestion_ids 单条归一：severity 归一为 minor；显式 critical/major 保留（按 must-fix 处理）。 */
export declare function normalizeSuggestionEntry(x: unknown): AggMustFixEntry | null;
/** must-fix ∪ suggestion 合并（保序，同 id must-fix 优先）。 */
export declare function combineIssueEntries(
  mustFixIds?: Array<{ id?: string; severity?: string; [key: string]: unknown } | null> | null,
  suggestionIds?: Array<{ id?: string; severity?: string; [key: string]: unknown } | null> | null,
): Array<{ id: string; severity?: string; [key: string]: unknown }>;
// inheritCarryoverFields 已随实装迁出 utils.cjs（单源化：workflows/src/review-fix-loop.shared.ts，
// 双平台产物共用）——类型载体随迁，不在本声明文件登记。
export declare function dormantRevivalTitle(
  dormantHit: { title?: string; [key: string]: unknown } | undefined | null,
  entry: AggMustFixEntry,
): string | undefined;
export declare function buildIssueEntry(
  entry: AggMustFixEntry,
  opts?: { round: number; openStreak?: number; origin?: string; revivedTitle?: string },
): IssueEntry;
export declare function filterActiveIds(
  entries: Array<{ id?: string; adjudication?: string; [key: string]: unknown }>,
): string[];
export declare function filterDormantFromRecon(
  reconSeen: Set<string>,
  reconEscalate: Set<string>,
  dormant: Array<{ id?: string; [key: string]: unknown }>,
): { seen: Set<string>; escalate: Set<string> };
export declare function landScores(
  existingScores?: ScoreEntry[] | null,
  rawScores?: Array<Record<string, unknown> | null> | null,
  batchIndex?: number,
): { scores: ScoreEntry[]; landed: number; malformed: number };
export declare function countMissingFields(entries: unknown[]): {
  active: number;
  missingGuidance: number;
  missingEvidence: number;
};
export declare function backfillFixRegression(opts: {
  scores?: ScoreEntry[];
  fixResult?: Record<string, unknown> | null;
  issues?: Record<string, unknown>;
  round?: number;
  batch?: number;
  cleanRound?: boolean;
  mode?: string;
}): ScoreEntry[];
export declare function applyCleanRoundBackfill(
  state: Omit<AgentState, "issues"> & { issues: Record<string, unknown> | Record<string, IssueEntry> },
  opts: {
    reconSeen: Set<string> | string[];
    reconEscalate: Set<string> | string[];
    reconFixed?: Set<string> | string[];
    round: number;
    stuckThreshold: number;
    batch?: number;
  },
): { state: AgentState; stuck: boolean; [key: string]: unknown };
export declare function resolveAggregatorModel(raw: string | undefined, fallback: string | string | undefined): string;
export declare function resolveAgentDefs(batchNames: string[]): Array<Record<string, unknown>>;
export declare function recordAgentClean(
  state: { agentStatus: Record<string, unknown>; fixCount?: number },
  agentName: string,
  batchIndex: number,
): void;
export declare function recordAgentDirty(
  state: { agentStatus: Record<string, unknown>; fixCount?: number },
  agentName: string,
  mustFix: number,
  batchIndex: number,
): void;
export declare function shouldSkipAgent(status: unknown, fixCount: number, batchIndex: number): boolean;
export declare function updateStuckState(
  prevMustFix: number,
  stuckCount: number,
  mustFix: number,
  stuckThreshold: number,
): { prevMustFix: number; stuckCount: number; [key: string]: unknown };
export declare function resolveBatchTerminated(
  batchClean: boolean,
  terminated: string | undefined,
): string | undefined;
export declare function collectAffectedFiles(
  fixes?: Array<{ affected_files?: unknown; [key: string]: unknown } | null> | null,
): string[];
export declare function planUnifiedCommit(
  fixes?: Array<{ affected_files?: unknown; [key: string]: unknown } | null> | null,
  counters: { batchIndex: number; round: number; mustFix: number; suggestion: number },
  exists: (p: string) => boolean,
): {
  stagePaths: string[];
  skippedPaths: string[];
  addArgs: string[];
  commitArgs: string[];
  commitMsg: string;
};

export declare const TARGET_TYPES: string[];
export declare const VALID_ARG_KEYS: Set<string>;
export declare const REVIEWER_BATCH: number;
export interface DiffStats {
  files: string[];
  churnLines: number;
  pkgCount: number;
}
export declare function planReviewerOrder<T extends { name: string }>(
  items: T[],
  diffStats: { pkgCount: number; churnLines: number } | null,
): { order: T[]; slowBatch: T[]; fastBatch: T[]; note: string };
export declare function parseDiffStats(numstatOut: string | null | undefined): DiffStats;
export declare function countDiffPackages(files?: string[] | null): number;
export declare const ROUND_CONTEXT_MARKER: string;
export declare function buildR1ReviewPrompt(args: {
  header?: string;
  roundDir?: string;
  reportFile?: string;
  prevBatchesHint?: string;
  reviewPrompt?: string;
  reviewInstruction?: string;
}): string;
export declare function buildR2ReviewPrompt(args: {
  header?: string;
  round?: number;
  max?: number;
  roundDir?: string;
  reportFile?: string;
  aggPath?: string;
  fixResult?: Record<string, unknown> | null;
  aggRound?: number;
  fixRound?: number;
  knownRemaining?: string[];
  dormant?: unknown[];
  openIssues?: unknown[];
  reviewPrompt?: string;
  reviewInstruction?: string;
}): string;

// ── W2 分析产物落盘（skill-data-redesign 设计 §5.1-§5.4） ──────────────

/** reviewer problems 申报归一条目（normalizeReviewerProblems 产物 / problems.json 元素）。 */
export interface ReviewerProblemEntry {
  ref: string;
  level: string;
  title: string;
}

/** result.json 逐问题对账条目（buildRoundReconciliation 产物，§5.2 词表）。 */
export interface RoundReconciliationEntry {
  issueId: string;
  disposition: "fixed" | "not-fixed" | "disputed" | "regressed";
  evidence?: string;
}

/** run.json 统一 manifest（buildRunManifest 产物，§5.1 schema 字段集）。 */
export interface RunManifest {
  workflow: string;
  segment: string;
  host: string;
  projectRoot: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  headCommit: string;
  attempt: number;
  model: string | null;
  startedAt: string;
  endedAt: string;
  terminated: string;
  rounds: number;
  mustFixTrajectory: Array<number | null>;
}

export declare function countLedgerCritical(issues: Record<string, unknown> | null | undefined): number;
export declare function buildRoundReconciliation(
  fixResult: unknown,
  issues: Record<string, unknown> | null | undefined,
  idMap: Record<string, string> | null | undefined,
): RoundReconciliationEntry[];
export declare function buildAggregatedDoc(
  agg: unknown,
  ctx?: { round?: number; batch?: number },
): {
  round: number | null;
  batch: number | null;
  report_file?: string;
  must_fix: number;
  suggestion: number;
  issues: Array<AggMustFixEntry & { sourceRefs: Array<{ round?: number; ref: string }> }>;
  groups: Array<{ issueIds: string[]; id?: string; note?: string }>;
  fixes_caution: string[];
  scores?: ScoreEntry[];
};
export declare function normalizeReviewerProblems(raw: unknown): ReviewerProblemEntry[];
export declare function buildProblemsDoc(
  round: number | undefined,
  problems: unknown,
): { round: number | null; problems: ReviewerProblemEntry[] };
export declare function buildRunManifest(ctx: unknown): RunManifest;
export declare function rotateRunJson(opts: {
  runJsonPath: string;
  startedAt: string;
  read: (p: string) => string;
  rename: (src: string, dst: string) => void | Promise<void>;
}): Promise<{ archived: boolean; archivePath?: string }>;
export declare function buildFinalDoc(
  result: Record<string, unknown>,
  extras: { issues?: Record<string, unknown>; mustFixTrajectory?: Array<number | null> },
): Record<string, unknown>;
export declare function computeFixAttemptsMax(issues: Record<string, unknown> | null | undefined): number;
