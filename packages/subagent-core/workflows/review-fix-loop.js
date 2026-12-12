// review-fix-loop.js — 通用多批审查-修复循环（内置 workflow）
// coverage-file-gate-exempt: 构建期壳模板——文件含字面 @@STITCH@@ 占位行且整体是脚本体（顶层 return），语法上不可 import；可执行语义只在与 shared 段拼接后的单文件脚本体内存在（该脚本体由 pi worker 承载）。行为验证由产物一致性门禁（review-fix-loop-build.test.ts）与双实现对账（scripts/check-rfl-parity.mjs）承担，单测无加载面
//
// 模式：多批（batch）串行，批内循环（round）：并行 review（4 个一批分批并行，
// REVIEWER_BATCH）→ aggregate（去重合并 + 修复分组，独立 phase）→ fix（按分组
// 并行派发，同时最多 FIXER_CONCURRENCY 组；统一显式路径 commit）→ 重审。
// 数据传递 = 文件总线：各角色产物全部落盘在 run 目录（reviewer 报告 /
// aggregated.md / aggregate-4-fixer-<k>.md），agent 之间不内联传递内容；schema
// 返回值只承载控制数据（计数/路径/对账/分组 id）。脚本侧对 per-fixer 文档做
// 存在性校验 + 从 schema 数据确定性补写（文件总线的可靠性锚点）。
// 批次用于表达前置依赖（fallow 静态分析等前置检查必须先完成，后续审查才有意义）。
// 修复范围 = 全部等级（must-fix + suggestion/minor）；批内某 agent 已无任何等级问题
// （must-fix 与 suggestion 全 0）则后续轮跳过，优化 token 效率。终止/收敛判定仍以
// must-fix 为主驱动，但任何「成功类」终止（clean/converged/A4 全降级）都要求 suggestion 也为 0。
// stuck 检测只看 must-fix（suggestion 主观新冒不谈 stuck，由 maxRounds 硬顶兜底）。
//
// 问题清单守门（假 clean 防护）：state.issues 是「问题是否全部解决」的唯一权威——四个
// 成功收工点（全员 clean 早退 / all-clean / converged / A4 全降级）统一前置
// hasOpenResidue：本轮观测（reviewer 报数 / 聚合活跃条目）为 0 不蕴涵清单已清。
// 残留时重派追账（清单未结条目注入 R2+ prompt），reviewer 的 reconciliation 申报
// fixed（带 evidence）→ reconcileIssues 关闭条目；not-fixed → openStreak 增长走 stuck；
// 无视 → maxRounds 兜底——任何路径不再产出「clean 终态 + 清单 open 残留」的自相矛盾。
//
// suggestion 台账（2026-10-17）：suggestion 与 must-fix 同权追踪——aggregator 经
// suggestion_ids 返回全部去重后 minor 条目（稳定 id；不再只是 markdown 行 + 数字）；
// suggestion>0 但 suggestion_ids 缺失/空/条数不足 = 聚合数据缺陷，重试一次（prompt 追加
// 失败原因）后仍无效即 aggregator-failure，不进入 fix/clean（旧 WARN 放行路径已删除）。
// R1 初始化与 R2+ merge 同时消费 must_fix_ids + suggestion_ids；fix 队列 = 两者并集，
// reconcileGroups 漏分兜底把未分组 suggestion 独立成组；ES3 覆盖校验要求每个 active
// suggestion 必须进 fixes[]/deferred[]/disputed[]（suggestion-not-accounted 违规即
// fix-failure）；R2 对账对象含 suggestion；终态 remaining 自然覆盖。修复线上事故：
// 21 条 suggestion 仅计数无台账，4 个 fixer 只修 8 条，剩余 11 条在 clean 终态静默消失。
//
// 身份对齐（编号+标题三级）：aggregator 编号跨轮不稳定（紧凑化重排 / 同题换号），
// 表格号不直接当清单主键——merge 时 resolveIssueIdentity 三级对齐（L1 编号+标题
// 双命中沿用 / L2 标题归一唯一命中沿用旧键 / L3 避让分配），改键条目记入
// state.idMap（本轮表格号→清单键），fix 写入与下轮对账经 translateId 翻译
// （ES3 集合比较双侧保持表格号空间不翻译）。title 随条目落 issues/dormant。
//
// 用法：
//   workflow run review-fix-loop --args targetType=git-diff target=main \
//     batch1="/path/reviewer-a.md,/path/reviewer-b.md" autoCommit=true（pi 宿主语法）
//   workflow run review-fix-loop --args targetType=file target=/path/to/doc.md \
//     batch1="/path/doc-reviewer.md" autoCommit=false（pi 宿主语法）
//   zsw workflow --workflow review-fix-loop --task "<任务书>" --workdir <绝对路径>（zsw 宿主直参语法；`zsw` 为 CLI 简写，实际执行以 SessionStart 注入段的 node "<绝对路径>/bin/zsw.js" 形态为准；per-workflow 参数用 zsw 专属 flag --target-type/--target/--batch1 等，语义见 @pi-meta parameters）
//
// S4 路径统一：batch1..batchN/fixAgent 值 = agentRef（.md 绝对路径，<available_subagents> 的
// <location>）；fallowScan=true 独立参数前置插入静态分析批次（不占 batchN）。
// ⚠️ 唯一带写操作的内置 workflow：fix 阶段会修改文件（autoCommit=true 时 commit）。
// ⚠️ lintScript 约束（本脚本已遵守）：含 agent() 编排入口，禁止 bare IIFE；
//    agent() 调用顺序确定（批次按配置顺序稳定排序，callId 重放安全；批内 fan-out
//    经 failFastAgent 包装后 Promise.all，map 序 = 派发序）。
//
// ⚠️ 与 main 的 4.0.0 版分叉（merge 时 add/add 冲突，刻意决策记录）：
//    本版（feat-recursive-optimize）保留——纯函数拆到 review-fix-loop-utils.cjs（vitest 覆盖）、
//    支持 fallow-scan 前置批次、无默认批次（batch1..batchN/agents 必传）、recheckAfterFix 默认 false。
//    main 4.0.0 版自包含 677 行、缺批次参数时默认单批 ["reviewer"]、recheckAfterFix 默认 false。
//    merge 时保留本版（功能更全），详见 .changeset/tidy-waves-description-phase-lint.md。

/* @pi-meta
name: review-fix-loop
description: >-
  多批串行审查-修复循环：批内并行 review 聚合全部等级问题（must-fix + suggestion）后迭代修复直到 clean，终止判定以 must-fix 驱动且要求 suggestion 同样归零（唯一带写操作与 commit 副作用的内置 workflow，autoCommit 默认 false）
when: 用户要 review 并迭代修复至 clean
notFor: 单纯审查不改代码
phases: [Review, Aggregate, Fix]
parameters:
  type: object
  properties:
    targetType: { type: string, enum: [git-diff, file, dir, text] }
    target: { type: string, minLength: 1, pattern: '\S' }
    autoCommit: { type: boolean, default: false }
    maxRounds: { type: integer, default: 10, minimum: 1 }
    stuckThreshold: { type: integer, default: 3, minimum: 1 }
    skipCleanAgents: { type: boolean, default: true }
    recheckAfterFix: { type: boolean, default: false }
    fixAgent: { type: string }
    maxFixAttempts: { type: integer, default: 2, minimum: 1 }
    convergeNewIssues: { type: integer, default: 1, minimum: 1 }
    convergeRounds: { type: integer, default: 2, minimum: 1 }
    aggregatorModel: { type: string, description: cheaper model for the aggregate step (mechanical dedup/format work); route per global/project AGENTS.md, confirm with the owner before adding a new entry; defaults to the run model }
    reviewPrompt: { type: string }
    fixPrompt: { type: string }
    fallowScan: { type: boolean, default: false }
    agents: { type: string }
    batchNames: { type: string }
  patternProperties:
    "^batch\\d+$":
      type: string
      description: 任意 batchN 编号，至少一个；值为 agent .md 绝对路径（逗号分隔多 agent）
  required: [targetType, target]
usage: |
  ## 使用说明
  - batch1..batchN 与 agents 互斥（至少传一个 batchN）；值 = agentRef（.md 绝对路径，<available_subagents> 的 <location>）
  - fixAgent：fix 阶段执行者（agentRef），缺省用通用 subagent + 内联 fixPrompt
  - fallowScan=true 仅 targetType=git-diff 合法（前置静态分析批次，不占 batchN）
  - 示例（pi 宿主语法）：workflow run review-fix-loop --args targetType=git-diff target=main batch1="/path/fallow-agent.md,/path/reviewer.md" autoCommit=true
  - 示例（zsw 宿主直参语法；`zsw` 为 CLI 简写，实际以注入段 node "<绝对路径>/bin/zsw.js" 形态为准）：zsw workflow --workflow review-fix-loop --task "<任务书>" --workdir <绝对路径>（per-workflow 参数用 zsw 专属 flag --target-type/--target/--batch1 等，语义见 @pi-meta parameters）
*/

// ── 参数解析 + 白名单校验（fail-fast） ────────────────────────────

function fail(msg) {
  throw new Error("review-fix-loop: " + msg);
}

// ── 可测纯函数模块 ────────────────────────────────────────────────
// 参数校验（白名单，类型校验由 m3 args-validator schema 接管）/批次解析/聚合结果解析/审查指令构建
// 的纯函数在 review-fix-loop-utils.cjs，
// vitest 单测见 src/__tests__/review-fix-loop-utils.test.ts。
// worker 运行时经 workerData.scriptPath 定位自身目录——内置 workflow 在 npm 包内，
// process.cwd() 是用户项目目录，不能作为锚点；scriptPath 注入是 worker 契约的显式前提
// （D1 加固），缺席即 fail-fast，不回退 cwd——消除从用户目录误加载/被植入同名
// review-fix-loop-utils.cjs 的代码加载路径侧。
// 校验先于 $ARGS 白名单执行；fail 为函数声明（提升可用），沿用同一失败输出协议。
// 空串形态 = record 流为 scriptPath 载荷落地前的旧格式（resume 重建无锚可恢复），
// 与缺席同拦——不回退 cwd 的安全语义不变。
if (typeof workerData === "undefined" || !workerData || typeof workerData.scriptPath !== "string" || workerData.scriptPath === "") {
  if (workerData && typeof workerData.scriptPath === "string") {
    fail("core_module_load_failed: workerData.scriptPath 为空串（record 流为旧格式，无 scriptPath 载荷），无法定位 review-fix-loop-utils.cjs。" +
      "恢复动作：重跑该 workflow——旧 run 不支持 resume 续跑。");
  }
  fail("core_module_load_failed: workerData.scriptPath 缺失，无法定位 review-fix-loop-utils.cjs。" +
    "恢复动作：worker 宿主（WorkerHost）启动 worker 时必须经 workerData 注入 scriptPath" +
    "（指向本脚本真实路径，注入点见 src/orchestration/worker-host.ts 的 workerData 组装处），" +
    "禁止依赖 process.cwd() 巧合。");
}

const {
  TARGET_TYPES,
  VALID_ARG_KEYS,
  parseBatches,
  resolveBatchNames,
  buildReviewInstruction,
  lockReviewBase,
  buildScopedRecheckPrompt,
  wrapUntrusted,
  buildFixPrompt,
  buildR1ReviewPrompt,
  buildR2ReviewPrompt,
  buildAggregatorPrompt,
  resolveReviewReportPath,
  normalizeFixResult,
  validateFixResult,
  findIssueKey,
  hasOpenResidue,
  resolveIssueIdentity,
  translateId,
  translateReconSets,
  reconcileIssues,
  normalizeReviewResult,
  normalizeGroupEntry,
  reconcileGroups,
  computeKnownRemaining,
  checkConvergence,
  findNeedsRedesign,
  parseResult,
  normalizeAggregatorResult,
  detectLedgerDefect,
  buildIssueEntry,
  combineIssueEntries,
  resolveRunRoot,
  computeOrigin,
  recordDormant,
  dormantRevivalTitle,
  filterActiveIds,
  filterDormantFromRecon,
  landScores,
  countMissingFields,
  backfillFixRegression,
  applyCleanRoundBackfill,
  resolveAggregatorModel,
  resolveAgentDefs,
  recordAgentClean,
  recordAgentDirty,
  shouldSkipAgent,
  updateStuckState,
  resolveBatchTerminated,
  collectAffectedFiles,
  planUnifiedCommit,
  REVIEWER_BATCH,
  planReviewerOrder,
  parseDiffStats,
  countLedgerCritical,
  buildRoundReconciliation,
  buildAggregatedDoc,
  buildProblemsDoc,
  buildRunManifest,
  rotateRunJson,
  buildFinalDoc,
  computeFixAttemptsMax,
} = require(require("path").dirname(workerData.scriptPath) + "/review-fix-loop-utils.cjs");

// ── 双平台单源机制段（review-fix-loop.shared.ts 经构建剥 TS 后拼入：CommitRepairReport 契约 /
//    parsePorcelain / isValidRepairReport / wrapUntrustedText / buildRepairPrompt /
//    buildRepairFailureMessage / inheritCarryoverFields / refreshTrackedFields / contentRepairLoop）。
//    inheritCarryoverFields / applyCarryoverRegression 已从 utils.cjs 迁出（前者单源化，后者
//    依赖单源版随模板迁入）——构建注入，勿手改本段 ──
// review-fix-loop.shared.ts — review-fix-loop 双平台单源机制段（zcode / pi 产物共用）
//
// 单源纪律（对齐 zsw-skills build-workflows 管线）：本文件是唯一实现源，经
// scripts/build-review-fix-loop.mjs 拼进两侧产物——zcode 产物（.dwf.ts）原文拼接，
// pi 产物（review-fix-loop.js）经 TS 剥离后拼接。改本文件必须重跑构建，两产物
// 不得手改（--check 拦截漂移）。
//
// 形态约束：TS 子集（类型注解/interface/泛型可用，enum/namespace 禁用——
// transpileModule 剥离）；无 import/require（单文件自包含）；无字面 agent( 调用
// （平台 agent 形态差异经 ctx 注入，zcode GUI 泳道分析依赖壳内字面调用点）。
//
// 承载机制（2026-10-23 收编，源自空壳缺陷 + 补修子循环双版本漂移治理）：
// - inheritCarryoverFields / refreshTrackedFields：跨轮条目字段级安全合并
//   （空壳缺陷修复——wf-1792073055433：聚合器延续条目无 title/severity 时
//   旧 zcode 版无条件覆盖把已追踪字段抹成空壳，跨轮身份锚点断链）
// - contentRepairLoop：统一 commit 的 content 补修子循环（commit 被 pre-commit
//   拦截且恢复需改仓库内文件时：派补修 agent 按报错原文补全 → git status 快照
//   差集对账 → 显式路径 add → 重跑同一 commit，上限 maxRepairs 次）
// 设计依据：commit content 补修子循环 = 路线 B 数据流（2026-10-23 落地；原始登记文档已删，见 git 历史）。
/** git status --porcelain 输出 → 路径数组。rename 行取新路径、剥引号包裹；
 *  过滤 .review/ 与 .tmp/（脚本自持目录——差集对账不得把脚本自产文件算作补修改动）。
 *  status 失败由壳在取 stdout 前抛错（commit 已跑通说明是有效 git 仓库，此处失败属异常，
 *  不静默折叠成空快照）。 */
function parsePorcelain(out) {
    return out
        .split("\n")
        .map((s) => s.trimEnd())
        .filter(Boolean)
        .map((line) => {
        let p = line.slice(3).trim().replace(/^"|"$/g, "");
        const arrow = p.indexOf(" -> ");
        if (arrow >= 0)
            p = p.slice(arrow + 4).trim().replace(/^"|"$/g, "");
        return p;
    })
        .filter((p) => !p.startsWith(".review/") && !p.startsWith(".tmp/"));
}
/** CommitRepairReport 字段级校验（repairedFiles 数组、note 非空字符串）。 */
function isValidRepairReport(v) {
    return (typeof v === "object" && v !== null && Array.isArray(v.repairedFiles) &&
        typeof v.note === "string" && v.note.trim() !== "");
}
/** 不可信内容包裹（报错原文进 prompt 的注入隔离；格式与两版既有 wrapUntrusted 对齐）。 */
function wrapUntrustedText(body) {
    return [
        "<<<不可信内容 开始>>>",
        body,
        "<<<不可信内容 结束>>>",
    ].join("\n");
}
/** 补修 agent prompt（roundLabel 语境参数化；报错原文为恢复动作唯一权威源）。 */
function buildRepairPrompt(roundLabel, errText, retryNote) {
    return [
        `workflow review-fix-loop ${roundLabel}——修复改动统一 commit 被提交前自动检查（pre-commit）拦截，环境恢复后重试仍失败（content 类：恢复需要修改仓库内文件，报错写明了具体动作）。`,
        "你的职责 = 按报错写明的恢复动作完成内容补全（如补登记、补配套改动），使该 commit 重试可以通过。",
        "",
        "报错原文（权威源，恢复动作以它为准）：",
        wrapUntrustedText(errText),
        "",
        "要求：",
        "1. 只改报错原文写明的登记/配套文件（如 e2e-map 新增 rule、补 changeset 声明），恢复动作以报错原文为权威源；不碰其他文件，不改检查器本体。",
        "2. 报错原文没有写明可改文件的恢复动作时不要臆测——返回 repairedFiles 空数组并在 note 说明。",
        "3. 不 commit：工作流把补修文件 git add 后统一重试。",
        '4. 返回严格 JSON：{ "repairedFiles": ["<补修涉及的全部文件>"], "note": "<一句补修说明>" }——repairedFiles 列全部你实际改动的文件（不只报错点名文件，供对账核对越权）。',
        ...retryNote,
    ].join("\n");
}
/** content 补修子循环终态文案（fix-failure 信息全集：次数/文件/note/末次报错/staged 位置/env 回复末段）。 */
function buildRepairFailureMessage(r, envTail) {
    const head = r.outcome === "invalid-return"
        ? `补修 agent 结构化返回非法（回注重试后仍无效：${r.why}）；`
        : r.outcome === "unrepairable"
            ? `补修 agent 判定不可修（repairedFiles 为空，说明：${r.why}）；`
            : "";
    return (`${head}统一 git commit 补修 ${r.tries} 次仍被拦截（exit ${r.lastExitCode}）：${r.lastErr}` +
        `；补修涉及文件（全部）：${r.allRepairFiles.join("、") || "（无）"}` +
        `${r.note !== "" ? `；补修说明：${r.note}` : ""}` +
        `；改动已 staged 未提交，人工检查 git status 后显式路径处置（环境恢复 agent 回复末段：${envTail}）`);
}
/** severity 等级表（critical > major > minor）：单向只升不降的判定基准。 */
const SEVERITY_RANK = { critical: 3, major: 2, minor: 1 };
/**
 * 延续/重报条目的身份锚点字段继承（空壳缺陷修复核心，wf-1792073055433）：
 * - title：target 缺失侧才回填——已追踪条目的 title 是跨轮身份锚点（L2 标题对账依据），
 *   锁定不覆盖，防聚合器空 title 把锚点抹掉；
 * - severity：单向只升不降（dmg-r1-1）——source 显式给出且等级更高时回写，更低时
 *   不覆盖。同题 suggestion 重报（恒 minor 层）经 L2 标题命中已追踪 critical/major
 *   条目时若照采本轮标注，追踪条目被洗成 minor 后 ES3 defer 校验以追踪 severity 为
 *   权威，「must-fix 不得 defer」红线被静默绕过；降级必须走 aggregator 显式裁决
 *   （adjudication=downgraded → dormant 通道）。与 R1 init 的同题异号防覆盖守卫
 *   （已建条目不覆盖）镜像，「must-fix 优先」在 R1/R2+ 两个合并站点一致成立。
 *   target.severity 来自历史状态文件，不在等级表内的意外值不参与降级判定（source
 *   合法等级照常回写，保持「清单侧字段异常时本轮为权威」语义）。
 * 返回是否有变更（调用方可记 log）。
 */
function inheritCarryoverFields(target, source) {
    let changed = false;
    if (!target.title && typeof source.title === "string" && source.title) {
        target.title = source.title;
        changed = true;
    }
    if (typeof source.severity === "string" && source.severity && target.severity !== source.severity) {
        // target.severity 可能 undefined（历史条目缺字段）——等级表查值前先收窄，缺值视同历史脏值
        const from = target.severity !== undefined ? SEVERITY_RANK[target.severity] : undefined;
        const to = SEVERITY_RANK[source.severity];
        // from 缺等级 = 历史脏值 → 采信本轮；to 缺等级（normalize 契约破裂）或降级 → 不覆盖
        if (from === undefined || to > from) {
            target.severity = source.severity;
            changed = true;
        }
    }
    return changed;
}
/** 延续/重报条目的内容字段非空刷新（防空壳覆盖：source 字段非空才写 target，
 *  旧无条件赋值会把已追踪条目的 evidence/files 抹成 undefined/空串）。
 *  与 inheritCarryoverFields 分立：身份锚点字段（title/severity）与内容字段（files/
 *  evidence/guidance）的合并方向不同——前者防覆盖，后者刷新但防空值。 */
function refreshTrackedFields(target, source, fields) {
    for (const f of fields) {
        const v = source[f];
        const nonEmpty = Array.isArray(v) ? v.length > 0 : typeof v === "string" && v !== "";
        if (nonEmpty)
            target[f] = v;
    }
}
/**
 * content 补修子循环（设计 commit-content-self-heal 路线 B；ctx 注入平台差异）。
 *
 * 数据流：报错原文 → 派补修 agent（prompt 以报错原文为权威源）→ 结构化校验（失败回注
 * 原因重试一次，回注不消耗补修次数）→ 空申报 = 判不可修立即终止 → git status 前后快照
 * 差集对账（未申报的新增脏文件以实际为准并入并披露，越权改动防线）→ 显式路径 add →
 * 重跑同一 commit → 成功收工 / 仍败取最新报错回循环头。上限判定在循环头。
 *
 * askRepairAgent 异常不在此 catch（zcode 侧 provider 类失败由平台 stopped/resume 承接，
 * 不进入脚本——设计 §3.1 契约节；pi 侧壳把失败信封转 undefined 走校验路径）。
 */
async function contentRepairLoop(ctx) {
    let lastErr = ctx.initialErr;
    let lastExitCode = ctx.initialExitCode;
    let repairTries = 0;
    const allRepairFiles = [];
    let lastNote = "";
    while (true) {
        if (repairTries >= ctx.maxRepairs) {
            return { outcome: "exhausted", tries: repairTries, allRepairFiles, note: lastNote, lastErr, lastExitCode, why: "" };
        }
        // before 快照（每次尝试派发前重取，对齐参照实装）
        const before = new Set(await ctx.dirtyPaths());
        const prompt = (retryNote) => buildRepairPrompt(ctx.roundLabel, lastErr, retryNote);
        const firstAsk = await ctx.askRepairAgent(repairTries + 1, prompt([]));
        // 计数立即 +1（先于任何判定——终态「尝试次数」即该值，不可修场景显示 1；回注重试不消耗次数）
        repairTries += 1;
        let report = isValidRepairReport(firstAsk) ? firstAsk : null;
        if (report === null) {
            const invalidWhy = "返回非对象，或 repairedFiles 非数组，或 note 非非空字符串";
            ctx.log(`补修 agent 结构化返回无效（${invalidWhy}），回注失败原因重试一次`);
            const retryAsk = await ctx.askRepairAgent(repairTries, prompt(["", `上一次返回被判为无效（原因：${invalidWhy}）。重新输出有效 JSON。`]));
            if (!isValidRepairReport(retryAsk)) {
                return { outcome: "invalid-return", tries: repairTries, allRepairFiles, note: lastNote, lastErr, lastExitCode, why: invalidWhy };
            }
            report = retryAsk;
        }
        // 补修 agent 判不可修（空申报）→ 立即终止（不空耗剩余次数）
        if (report.repairedFiles.length === 0) {
            return { outcome: "unrepairable", tries: repairTries, allRepairFiles, note: lastNote, lastErr, lastExitCode, why: report.note };
        }
        lastNote = report.note;
        // after 快照差集对账：差集 = 补修期间新增脏文件；未申报文件以实际为准并入（越权改动防线）。
        // 边界（与参照实装同款）：差集只覆盖新增脏文件——本轮修复改动已在 before 集合内不会被
        // 误判；补修 agent 对既有脏/已暂存文件的未申报改动不进差集，靠申报文件恒被 add 兜底
        const declared = [...new Set(report.repairedFiles
                .filter((s) => typeof s === "string")
                .map((s) => s.trim())
                .filter(Boolean))];
        const actualNew = (await ctx.dirtyPaths()).filter((f) => !before.has(f));
        const undeclared = actualNew.filter((f) => !declared.includes(f));
        if (undeclared.length > 0) {
            ctx.log(`WARN: 补修 agent 申报与 git status 实际增量不一致（以实际为准并入并披露）：未申报 ${undeclared.join("、")}`);
        }
        const roundRepairFiles = [...new Set([...declared, ...actualNew])];
        for (const f of roundRepairFiles)
            if (!allRepairFiles.includes(f))
                allRepairFiles.push(f);
        await ctx.stageFiles(roundRepairFiles);
        const commitRes = await ctx.retryCommit();
        lastExitCode = commitRes.exitCode;
        if (commitRes.exitCode === 0) {
            ctx.log(`补修重试成功（第 ${repairTries} 次补修）：补修文件 ${allRepairFiles.join("、") || "（无）"}；报错首行：${lastErr.split("\n")[0] ?? ""}${lastNote !== "" ? `；补修说明：${lastNote}` : ""}`);
            return { outcome: "repaired", tries: repairTries, allRepairFiles, note: lastNote, lastErr, lastExitCode, why: "" };
        }
        // 仍败 → 最新报错原文（≤4000 截断，同 initialErr 口径）进下一轮补修 prompt，回循环头次数检查
        lastErr = (commitRes.stderr.trim() || commitRes.stdout.trim()).slice(0, 4000);
        ctx.log(`补修重试仍被拦截（第 ${repairTries} 次补修后，exit ${commitRes.exitCode}）——回到补修循环头`);
    }
}


// 「重报 → regressed」转移（自 utils.cjs 迁入：它内部调 inheritCarryoverFields 的单源版
// （上方 shared 段），CJS utils 模块作用域无法引用本脚本顶层，故随模板迁移；语义不变。
// 调用方门控（reconCount===0 且 status ∈ {fix-attempted, fixed}）在 merge 循环内。）
function applyCarryoverRegression(tracked, entry, round) {
  tracked.status = "regressed";
  tracked.fixAttempts = (tracked.fixAttempts || 0) + 1;
  tracked.openStreak = (tracked.openStreak || 0) + 1;
  inheritCarryoverFields(tracked, entry);
  tracked.history.push({ round, status: "regressed" });
}

// 结构化失败终判恢复指引：结构化返回是必须满足的前提（fail-fast，无降级通道），
// 错误信息带恢复动作是要求而非兜底。两处终判分支共用（结构化 error / 结果无效），
// 追加到 finalMessage 末尾，文风对齐 fixer 终判既有「恢复动作：」格式
//（错误 → 权威源 → 重试闭环）。
const REVIEWER_RECOVERY_HINT = "；恢复动作：检查该 agent 的结构化返回链路——agent 定义 tools 白名单须放行 structured_output（受限 tools 会过滤 schema 工具致返回缺 must_fix）、引擎须支持 schema 结构化返回（旧引擎信封丢失形态同症）；修正后重跑 workflow";

// reviewer 解析失败的原位重试后缀（对齐 dev-merge-gates 同源机制 2026-09-30）：追加到
// 原 prompt 重新派发一次——agent() 为一次性派发（无跨调用上下文），重试 = 增强提示重问；
// 报告通常已写盘，重试只需重出有效 schema JSON。仍败才 review-failure 终判（偶发返回
// 畸形不再终止整个 run）。
const REVIEWER_RETRY_SUFFIX = "\n\n[RETRY] Your previous response failed schema validation (missing/invalid must_fix, or malformed JSON). Re-output ONLY a valid response matching the required schema. If your report file is already written, keep it unchanged and just return the valid structured response.";

// aggregator suggestion 台账缺陷的原位重试后缀（同 REVIEWER_RETRY_SUFFIX 机制）：
// suggestion>0 但 suggestion_ids 缺失/条数不足时追加失败原因重问——必须逐条返回，
// 不允许只有数字或只写 markdown 表；确实没有 suggestion 时须显式 suggestion:0 + []。
const SUGGESTION_LEDGER_RETRY_SUFFIX = "\n\n[RETRY] Your previous response failed validation: it reported suggestion > 0 but returned missing or too few `suggestion_ids` entries. Re-output ONLY a valid response matching the required schema, with one `suggestion_ids` object for EVERY deduplicated suggestion row (never a bare count and never markdown-only). If there are truly 0 suggestions, return suggestion: 0 with suggestion_ids: [].";

// aggregator must-fix 台账缺陷的原位重试后缀（dmg-r1-4 双通道对称化，同上机制）：
// must_fix>0 但 must_fix_ids 键缺失或活跃（adjudication=evidence）条目不足时带因重问
// ——数字口径只计 evidence 条目，downgraded/unverified 行留在 must_fix_ids 但不计入
// must_fix；确无 evidence 条目时须显式 must_fix:0（must_fix_ids 可为 [] 或保留降级行）。
const MUST_FIX_LEDGER_RETRY_SUFFIX = "\n\n[RETRY] Your previous response failed validation: it reported must_fix > 0 but returned missing or too few `must_fix_ids` entries with adjudication=evidence (the must_fix number counts evidence rows only; downgraded/unverified rows stay in must_fix_ids but do not count). Re-output ONLY a valid response matching the required schema, with one `must_fix_ids` object for EVERY must-fix table row. If there are truly 0 evidence-backed must-fix entries, return must_fix: 0.";

// fail-fast 批内包装（B1/B2）：结构化返回是必须满足的前提，agent() 失败 resolve 的
// {value, error} 信封（worker-script-builder 归一化，B4）在此转为 reject——Promise.all
// 在第一个失败处立即收敛，后续 chunk 不再派发（外层循环由 catch 的结构化终判 break）。
// 同 chunk 在跑的调用不可从脚本侧取消（abortRun 只能由宿主发起，脚本侧无 RPC 入口），
// 跑完后结果被丢弃。层次裁决：不用抛 WorkflowAbortedError 收敛——未捕获脚本错误走
// handleScriptError 重试矩阵（整脚本重放），确定性失败会重复烧 token 且最终 failed
// 终态丢失 review-failure/fix-failure 结构化语义；Promise.all 收敛 + 结构化终判
// 保「终态语义清晰 + 不污染状态」（在跑的跑完丢弃是已接受取舍）。
// failedLabel 供 catch 终判 message 定位失败 agent（reviewer=agent 名 / fixer=组名）。
function failFastAgent(call, failedLabel) {
  return agent(call).then((raw) => {
    if (raw && typeof raw === "object" && raw.error) {
      const err = new Error(String(raw.error));
      err.failedLabel = failedLabel;
      throw err;
    }
    return raw;
  });
}

// 白名单校验：未知参数名（防 batchX 拼错如 batchl）→ 报错
for (const key of Object.keys($ARGS)) {
  if (VALID_ARG_KEYS.has(key)) continue;
  if (/^batch\d+$/.test(key)) continue;
  fail("未知参数: " + key + "（合法参数: targetType/target/batch1..batchN/agents/batchNames/reviewPrompt/fixPrompt/autoCommit/maxRounds/stuckThreshold/skipCleanAgents/recheckAfterFix/fallowScan/fixAgent/maxFixAttempts/convergeNewIssues/convergeRounds/aggregatorModel）");
}

const targetType = $ARGS.targetType;
if (!TARGET_TYPES.includes(targetType)) {
  fail("targetType 必填且必须是枚举之一: " + TARGET_TYPES.join("/") + "（实际: " + JSON.stringify(targetType) + "）");
}
const target = typeof $ARGS.target === "string" ? $ARGS.target.trim() : "";
if (!target) fail("target 必填（git-diff 时传 base ref 如 main；file 传路径；dir 传目录；text 传描述）");

const reviewPrompt = typeof $ARGS.reviewPrompt === "string" && $ARGS.reviewPrompt.trim()
  ? $ARGS.reviewPrompt.trim()
  : "审查变更/目标是否存在：逻辑错误、边界条件、类型不安全、遗漏、回归风险、代码规范问题。发现问题分三级：critical（严重，必须修）/ major（重要，应当修）/ minor（轻微，建议修）。critical+major 计入 must_fix。";
const fixPrompt = typeof $ARGS.fixPrompt === "string" && $ARGS.fixPrompt.trim()
  ? $ARGS.fixPrompt.trim()
  : "修复全部 must-fix 问题（critical/major）。最小正确修复，不做重构、不做风格改动。";
// 字符串强制转换（m2 exec-review MAJOR-1）：LLM 可能以字符串传布尔/整数（旧 normalizeBool
// 正是为此防御——"false" ?? false 是 truthy 会误触发 commit）。m3 args-validator
// （chokepoint + coerceTypes）上线后此处为双保险，直接执行路径仍受保护。
const coerceBool = (v, fallback) =>
  typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : fallback;
const coerceInt = (v, fallback) =>
  typeof v === "number" && Number.isInteger(v)
    ? v
    : typeof v === "string" && /^\d+$/.test(v.trim())
      ? parseInt(v, 10)
      : fallback;

const autoCommit = coerceBool($ARGS.autoCommit, false);
const maxRounds = coerceInt($ARGS.maxRounds, 10);
const stuckThreshold = coerceInt($ARGS.stuckThreshold, 3);
const skipCleanAgents = coerceBool($ARGS.skipCleanAgents, true);
// 默认 recheckAfterFix=false：clean agent 下轮跳过（与 skipCleanAgents=true 字面语义一致），
// RC-5（fix 后全批全量重审放大 token）在默认场景消失。传 true 启用可选强回归模式：fix 后重派
// 全批，clean agent 走限定 prompt（buildScopedRecheckPrompt，只审 modifiedFiles，5.5）。
const recheckAfterFix = coerceBool($ARGS.recheckAfterFix, false);
// fixAgent（5.3）：值 = .md 绝对路径（同 batchN 的 agent 项值域）；`fallow-scan` 是
// fallowScan 参数的内部保留字，显式拒收（RX2-F2）——resolveAgentDefs 对它会静默映射
// 为内置工具型 FALLOW_DEF（无 path），fix 派发即退化为通用 subagent + 内联 prompt，
// 与「不属于 fixAgent 值域」相悖，故在解析前 fail-fast。其余合法值解析复用
// resolveAgentDefs 白名单与加载逻辑：传入时 fix 阶段用 agent({agent: ...}) 派发
// （代码场景的 verify 命令写在该 agent.md 内）；未传保持现状（通用 subagent + 内联 prompt）。
const FIX_AGENT_RAW = typeof $ARGS.fixAgent === "string" && $ARGS.fixAgent.trim()
  ? $ARGS.fixAgent.trim() : undefined;
if (FIX_AGENT_RAW === "fallow-scan") {
  fail("fixAgent=fallow-scan 是内部保留字：fallow-scan 是 fallowScan 前置批次的内部标记，不属于 fixAgent 值域。" +
    "要跑 fallow 静态分析前置批请用参数 fallowScan=true（需 targetType=git-diff）；要指定 fix 执行者请传 agent .md 绝对路径。");
}
const FIX_DEF = FIX_AGENT_RAW ? resolveAgentDefs([FIX_AGENT_RAW])[0] : null;
// 5.7 收敛终止参数：maxFixAttempts（needs-redesign 阈值，RC-7）/ convergeNewIssues +
// convergeRounds（新发现率收敛阈值）
const maxFixAttempts = coerceInt($ARGS.maxFixAttempts, 2);
const convergeNewIssues = coerceInt($ARGS.convergeNewIssues, 1);
const convergeRounds = coerceInt($ARGS.convergeRounds, 2);
const MODEL = $MODEL;
// rfl aggregator 降档（tier-1 6.4，T8）：聚合是机械去重/格式化工作，可降档到便宜
// 模型。模型路由参考全局/项目 AGENTS.md（当前用户全局有条目：
// xiaomi-token-plan-cn/mimo-v2.6-flash，thinking 开非 max）；无条目请先与主人确认
// 并写入 AGENTS.md。缺省回退主模型（行为与现状一致）。
const AGG_MODEL = resolveAggregatorModel($ARGS.aggregatorModel, MODEL);

// base 锁定（RC-6，5.6）：git-diff 场景 run 启动时锁定 base commit，全程用锁定 hash 构造
// diff 指令，防止 run 期间 base ref 被更新导致各轮 diff 范围不一致。rev-parse 失败（非 git
// 目录 / ref 不存在）降级用原 ref 并 warn，锁定结果随 state.meta.baseHash 记录。
const lockedBase = lockReviewBase(targetType, target);
if (targetType === "git-diff") {
  if (lockedBase.hash) {
    log("Locked review base: " + target + " -> " + lockedBase.hash);
  } else {
    log("WARN: git rev-parse " + target + " failed, falling back to ref for diff base: " + target);
  }
}
const reviewInstruction = buildReviewInstruction(targetType, lockedBase.base);

// 批次解析：batch1..batchN（缺号报错）/ agents 简写；无默认批次——缺批次参数时
// parseBatches 直接 fail-fast（与头注释「batch1..batchN/agents 必传」一致）
const rawBatches = parseBatches($ARGS, fail);

// S4：fallowScan 独立参数（不由 batchN 触发——batchN 值域 = agentRef 路径）。
// fallow 作为内置首批前置插入（fallow-scan 保留字在 resolveAgentDefs 内解析）。
const fallowScan = coerceBool($ARGS.fallowScan, false);
if (fallowScan && targetType !== "git-diff") {
  fail("fallowScan 只支持 targetType=git-diff（它审查 git 变更的静态分析），实际 targetType=" + targetType);
}
const BATCHES = fallowScan ? [["fallow-scan"], ...rawBatches] : rawBatches;

// batchNames（数量校验）
const rawBatchNames = typeof $ARGS.batchNames === "string" && $ARGS.batchNames.trim()
  ? $ARGS.batchNames.split(",").map((s) => s.trim()).filter(Boolean)
  : [];
const BATCH_NAMES = resolveBatchNames(rawBatchNames, BATCHES, fail);

// 并发分批（2026-09-20 用户指定）：review 阶段批内 agent 分批并行，每 REVIEWER_BATCH
// 个一批（批间串行，常量 SSOT = utils——批内调度 planReviewerOrder 按它补动态位）；
// fix 阶段按聚合分组并行派发，同时最多 FIXER_CONCURRENCY 组。
const FIXER_CONCURRENCY = 3;

// ── Schemas ─────────────────────────────────────────────────────────

const reviewerSchema = {
  type: "object",
  properties: {
    report_file: { type: "string", description: "Absolute path to the written review report (.md)" },
    report_content: { type: "string", description: "Full markdown report body (for schema-only agents without write tool; workflow writes it to <roundDir>/<report>.md)" },
    must_fix: { type: "number", description: "Number of NEW must-fix (critical+major) issues found this round" },
    suggestion: { type: "number", description: "Number of NEW suggestion-level (minor) issues found this round (a discovery count, NOT the ledger; the ledger is state.issues/suggestion_ids)" },
    reconciliation: {
      type: "array",
      items: {
        type: "object",
        properties: {
          prev_id: { type: "string", description: "Issue id from the previous round (reconciliation continuation)" },
          status: { type: "string", description: "fixed / not-fixed / regressed / escalate — only fixed counts as resolved; fix result claiming fixed is NOT evidence; escalate = a DEFERRED issue whose context was changed by this round's fix (workflow re-opens it for fixing)" },
          evidence: { type: "string", description: "What was read/confirmed (file + what changed)" },
        },
        required: ["prev_id", "status"],
      },
      description: "Reconciliation table (structured): return [] on R1 (no previous round); on R2+ every previous issue_id (must-fix AND suggestion/minor) must have a status entry",
    },
    // W2 §5.4：reviewer 原始发现申报（problems.json 序列化数据源）——可选项（缺失归一
    // 为 []，不 fail）。ref = 报告内该问题行的锚点（分析侧按它回查 reviewer md 报告
    // 原文）；level 沿用本族 severity 词表 critical|major|minor。
    problems: {
      type: "array",
      items: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Report anchor for this issue (the issue id/marker used in your report), used to trace back to the report text" },
          level: { type: "string", enum: ["critical", "major", "minor"], description: "Same severity as the report row" },
          title: { type: "string", description: "One-line issue title" },
        },
        required: ["ref", "level", "title"],
      },
      description: "Per-issue list mirroring your report's findings rows; return [] when nothing was found",
    },
  },
  // T9 前缀稳定化（tier-1 6.9）：required 恒含 reconciliation——schema JSON 逐字嵌入
  // appendSystemPrompt，R1↔R2+ 分叉会造成 system 段字节差异（消息级缓存前缀失效）。
  // R1 的合规输出 = 空数组（prompt 动态段明示）。
  // findings 不走 schema 返回（文件总线：审查结果与修复指南全部落在报告文档里，
  // aggregator 读文档消费；schema 只承载控制数据——计数/路径/对账）。
  required: ["report_file", "must_fix", "suggestion", "reconciliation"],
};

const aggregatorSchema = {
  type: "object",
  properties: {
    report_file: { type: "string", description: "Absolute path to aggregated.md" },
    must_fix: { type: "number", description: "Total must-fix after dedup across all dimensions, counting adjudication=evidence entries only" },
    suggestion: { type: "number", description: "Total suggestions after dedup across all dimensions" },
    must_fix_ids: {
      type: "array",
      // M1: 支持 [{id, severity}] 对象（severity: critical/major/minor——converged 终止的
      // 「无 critical」判定数据源）+ 旧格式 string[] 兼容。ajv 权威校验两者皆放行。
      // rfl 数据链（tier-1 §7.2）：对象分支增可选 files/evidence/guidance/note/adjudication——
      // origin 归因（files）、修复指引（guidance）、裁决落盘（adjudication+note）的数据源。
      // 降级条目（adjudication ∈ {downgraded, unverified}）保留在数组中，由主循环
      // filterActiveIds 过滤出修复队列（must_fix 计数由 aggregator 按非降级条目报）。
      items: {
        oneOf: [
          { type: "string" },
          {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string" },
              // title（跨轮身份锚点）：buildAggregatorPrompt 已强制要求，schema 侧
              // 补齐保证生成/校验不丢字段——缺失时 L1/L2 身份匹配静默退化为纯编号
              //（编号撞车防护失效）。normalizeMustFixEntry 透传 title。
              title: { type: "string", description: "One-line issue title (cross-round identity anchor)" },
              // A5: severity 加 enum 约束生成侧（prompt 已列三值）；normalize 侧另有
              // 枚举回退兜底（畸形值 → major），双层防御。
              severity: { type: "string", enum: ["critical", "major", "minor"] },
              files: { type: "array", items: { type: "string" }, description: "File paths cited by the issue (regression attribution)" },
              evidence: { type: "string", description: "Cited evidence (files/lines/test results) from the sub-review" },
              guidance: { type: "string", description: "One-line fix direction for the fixer (code wins on conflict)" },
              adjudication: { type: "string", enum: ["evidence", "unverified", "downgraded"], description: "Evidence verdict; downgraded/unverified entries stay in this array but are filtered out of the fix queue" },
              note: { type: "string", description: "Adjudication reason (required when adjudication is unverified/downgraded)" },
              // W2 §5.3：来源申报（聚合分析链：合并率/延续率的数据源）——[] = 本轮新发现，
              // 非空 = 上轮延续或多 reviewer 合并，元素 {round, ref}（round = 来源轮次，
              // ref = 原问题 id 或来源 reviewer 报告锚点，与 zcode 镜像同构）。可选项
              //（缺失不 fail，归一/序列化边界补缺省 []）。
              sourceRefs: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    round: { type: "number", description: "Source round the entry continues from (fresh findings use [])" },
                    ref: { type: "string", description: "Original issue id (cross-round carryover) or the source reviewer's report anchor (multi-reviewer merge)" },
                  },
                  required: ["ref"],
                },
                description: "Upstream issue refs this entry was derived from; [] or omitted = fresh finding this round",
              },
            },
          },
        ],
      },
      description: "Issue ids of the deduplicated must-fix list (MF-1..N), matching the first column of the markdown table",
    },
    // suggestion_ids（suggestion 台账，与 must_fix_ids 同构）：suggestion 不再只是数字/
    // markdown 行——每条有稳定 id、进问题清单、进 fixer 文档、进 ES3 覆盖校验与 R2 对账。
    // 必须声明在 aggregatorSchema 内：消费侧 detectLedgerDefect 核对数字与台账，
    // suggestion>0 而缺失/条数不足 = 台账缺陷（带因重试一次，仍缺陷即 aggregator-failure）；
    // 声明在 freshState() 只会成为无效状态字段，structured_output 不会因此透出该字段。
    suggestion_ids: {
      type: "array",
      description: "Issue ids of the deduplicated suggestion-level (minor) list, same object shape as must_fix_ids; every suggestion row must appear here, never markdown-only",
      items: {
        oneOf: [
          { type: "string" },
          {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string" },
              title: { type: "string", description: "One-line suggestion title (cross-round identity anchor)" },
              severity: { type: "string", enum: ["critical", "major", "minor"] },
              files: { type: "array", items: { type: "string" } },
              evidence: { type: "string" },
              guidance: { type: "string", description: "One-line fix direction for the fixer" },
              adjudication: { type: "string", enum: ["evidence", "unverified", "downgraded"] },
              note: { type: "string" },
            },
          },
        ],
      },
    },
    // 修复分组（并行 fix 派发计划）：optional——键缺失/空时 reconcileGroups 兜底
    // 全部活跃问题归一组（退化 = 旧单 fixer 行为）；issueIds 引用 must_fix_ids /
    // suggestion_ids 的表格号，组间文件必须不相交（workflow 确定性校验并合并相交组）。
    groups: {
      type: "array",
      description: "Fix dispatch groups covering every adjudication=evidence issue id (must_fix_ids AND suggestion_ids) exactly once (empty array when none); groups are fixed in parallel so their file sets must not overlap",
      items: {
        type: "object",
        required: ["issueIds"],
        properties: {
          id: { type: "string", description: "Group label (G1, G2, ...)" },
          issueIds: { type: "array", items: { type: "string" }, description: "must_fix_ids ids assigned to this group" },
          files: { type: "array", items: { type: "string" }, description: "Files touched by this group (advisory; workflow re-derives from issue files)" },
          note: { type: "string", description: "One-line grouping rationale (same file / same module / same root cause)" },
        },
      },
    },
    fixes_caution: {
      type: "array",
      items: { type: "string" },
      description: "Caution entries for weak-evidence or high-risk claims (passed to fix stage)",
    },
    // rfl scores（tier-1 §7.2，M2 打分 rubric 消费）：可选——M1 只透传 schema 与
    // normalize，打分 prompt 段属 M2（T7）。提前落 schema 避免二次 schema 破坏性变更。
    scores: {
      type: "array",
      items: {
        type: "object",
        properties: {
          round: { type: "number", description: "Round of the scored target (R2 aggregation scoring R1 fix -> round=1)" },
          targetKind: { type: "string", description: "reviewer | fix" },
          targetName: { type: "string" },
          dimensions: { type: "object", description: "Dimension name -> 0-10 score" },
          total: { type: ["number", "null"], description: "Weighted total; null = not computable (e.g. clean-round LLM dimensions missing)" },
          note: { type: "string" },
        },
      },
      description: "Optional per-round quality scores (may be omitted until the scoring rubric lands)",
    },
  },
  required: ["report_file", "must_fix", "suggestion"],
};

// fix schema（5.3）：object[]（issue_id/description/self_check/affected_files）+ deferred。
// 兼容性：normalizeFixResult 对旧格式（fixes string[]、无 deferred）兜底解析。
const fixSchema = {
  type: "object",
  properties: {
    fixed_count: { type: "number", description: "Number of issues fixed" },
    fixes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          issue_id: { type: "string", description: "Issue identifier from your fixer task document (task document is authoritative)" },
          description: { type: "string", description: "One-line description of the fix" },
          self_check: { type: "string", description: "grep command + hit count + sync action proving the fix is complete" },
          affected_files: { type: "array", items: { type: "string" }, description: "Files touched by this fix + files checked/synced as reference points" },
        },
        // m3: issue_id 是 ES3 交叉校验（must-fix 必须全进 fixes[]）的匹配键，必填
        required: ["issue_id"],
      },
    },
    deferred: {
      type: "array",
      items: {
        type: "object",
        properties: {
          issue_id: { type: "string" },
          severity: { type: "string", description: "Must be minor — critical/major must not be deferred" },
          reason: { type: "string", description: "Concrete cost description: which files/mechanisms involved, why high cost, suggested follow-up" },
        },
      },
    },
    disputed: {
      type: "array",
      description: "Suspected false positives — do NOT fix these; dispute for human adjudication after the run",
      items: {
        type: "object",
        properties: {
          issue_id: { type: "string", description: "Issue identifier from the aggregated report" },
          evidence: { type: "string", description: "Counter-evidence: file:line refs + what the aggregator's verification missed (>= 20 chars; vague claims are an ES3 violation). A claim, not a verdict" },
        },
        required: ["issue_id", "evidence"],
      },
    },
  },
  required: ["fixed_count"],
};

// ── Per-run isolation: runId-scoped directories ─────────────────────

const fs = require("fs");
const path = require("path");
const os = require("os");

const RUN_ID = ($ARGS._runId && typeof $ARGS._runId === "string") ? $ARGS._runId : "run-" + Date.now();
// rfl 仪表（tier-1 §6.8/§7.5）：state 持久化迁出 $TMPDIR（系统清理即丢失）——
// <skill-data>/review-fix-loop/rfl/<repo-slug>/<runId>/（skill-data 根 = ~/.agents/skill-data，
// SKILL_DATA_DIR env 非空时作根替代）；$TMPDIR 仅作该根不可写时的降级。
// 旧落点（legacy：$TMPDIR 与 ~/.review-fix-loop/）run 不迁移（易失数据不抢救），
// loadState 只从新位置读。
const { root: RUN_ROOT, degraded: RUN_ROOT_DEGRADED } = resolveRunRoot({ runId: RUN_ID, cwd: process.cwd() });
if (RUN_ROOT_DEGRADED) {
  log("WARN: skill-data review-fix-loop root not writable, falling back to $TMPDIR: " + RUN_ROOT);
}
const STATE_FILE = RUN_ROOT + "/state.json";

log("Run directory: " + RUN_ROOT);

// ── W2 分析产物落盘（skill-data-redesign 设计 §5.1-§5.4）────────────
// 分析数据是辅助面：写失败 WARN 不终止修复循环（降级 ≠ 吞错，日志照记）；主契约
// （state.json / return）的写入不在此列，照旧直写。
function writeAnalysisJson(filePath, value) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
  } catch (e) {
    log("WARN: failed to write analysis artifact " + filePath + " — " + (e && e.message ? e.message : String(e)));
  }
}

// run.json（§5.1）git 元数据一次性采集：非 git 目录 / 命令失败 → 空串降级（run 照常，
// 分析侧按空值过滤）。projectRoot 取 git toplevel（失败回退 cwd）；worktreePath 记
// 实际工作目录（R4：同项目多 worktree 并行撞名时按它区分 run）。
function gitQuery(args) {
  try {
    return require("child_process").execFileSync("git", args, { encoding: "utf-8", timeout: 10_000 }).trim();
  } catch {
    return "";
  }
}
const RUN_WORKTREE_PATH = process.cwd();
const RUN_PROJECT_ROOT = gitQuery(["rev-parse", "--show-toplevel"]) || RUN_WORKTREE_PATH;
const RUN_BRANCH = gitQuery(["rev-parse", "--abbrev-ref", "HEAD"]);
const RUN_HEAD_COMMIT = gitQuery(["rev-parse", "HEAD"]);

// ── Startup fail-fast: validate agent ref paths exist (ADR-0003 D6) ─
// 启动期校验所有 batchN/fixAgent 路径存在，不存在立即报错（带 location 恢复指引），
// 避免跑到 round 中段 agent-call 时 loadByPath 失败才暴露。FALLOW_DEF（isFallow，
// 无 path）跳过——它是内置工具标记非文件路径。
function validateAgentPaths(defs) {
  for (const def of defs) {
    if (def.isFallow || !def.path) continue;
    // MF-2：与 normalizeRef（src/shared/agent-ref.ts）对齐——~/ 前缀展开为 homedir 后再 statSync。
    // resolveAgentDefs 接受 ~/ 前缀、normalizeRef 运行时也展开，此处不展开会「先接受后拒绝」误报 ENOENT。
    const expanded = def.path.startsWith("~/")
      ? path.join(os.homedir(), def.path.slice(2))
      : def.path;
    try {
      fs.statSync(expanded);
    } catch {
      fail("Agent file not found: " + def.path + ". Check <available_subagents> <location> for valid agent refs (absolute .md path).");
    }
  }
}
const startupDefs = [];
for (const batch of BATCHES) {
  startupDefs.push(...resolveAgentDefs(batch));
}
if (FIX_DEF) startupDefs.push(FIX_DEF);
validateAgentPaths(startupDefs);

// ── State management (persistent, atomic writes) ────────────────────

// 全新初始 state 模板：catch 分支（无残留）与「读到残留 state」分支共用（A1）。
// 易变累积字段（calls/fixResults/fixCount/issues/dormant...）全部归零——
// attempt-2 重放会重新 recordCall/push，复用旧 state 必然双记。
function freshState() {
  return {
    meta: {
      runId: RUN_ID, workspace: $WORKSPACE || "", model: MODEL || "(default)",
      targetType, target, batches: BATCHES, startedAt: new Date().toISOString(),
    },
    agentStatus: {},
    fixCount: 0,
    batches: [],
    calls: [],
    dormant: [],
    disputed: [],
    fixResults: [],
    // 修复分组（并行 fix 派发计划）：optional——键缺失/空时 reconcileGroups 兜底
    knownRemaining: [],
    convergeStreak: 0,
    lastModifiedFiles: [],
    idMap: null,
    lastAggPath: "",
    lastAggRound: 0,
  };
}

function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
    // A1（rebuild 双记修复）：读到既有 state = 同 _runId 上一 attempt 的残留——
    // engine 因 script-error rebuild 后同 RUN_ROOT 重跑本脚本，原样返回旧 state 会让
    // attempt-2 重放的 recordCall/fixResults/fixCount/issues 全部双记。state.json 在
    // RUN_ROOT（按 runId 隔离）内，存在即属本 run 前次 attempt，无跨 run 误判。
    // 只保留 previousAttempts 计数（观测 rebuild 次数），其余全部重置。
    const prev = (parsed && parsed.meta && parsed.meta.previousAttempts) || 0;
    log("INFO: found leftover state.json for this run (previous attempt residue after engine rebuild?) — resetting volatile accumulators (previousAttempts=" + (prev + 1) + ")");
    const s = freshState();
    s.meta.previousAttempts = prev + 1;
    return s;
  } catch {
    return freshState();
  }
}

// rfl 仪表：终止原因快照声明上移（saveState 引用；所有实际调用发生在
// 主循环初始化后，TDZ 不触发）。CLI list/stats 的终止原因数据源。
let terminated = "clean";

function saveState(state) {
  // rfl 仪表：terminated 随每次落盘快照（结构化终止路径设值后即 saveState）
  if (state.meta) state.meta.terminated = terminated;
  const tmp = STATE_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

// ── rfl 仪表（tier-1 §7.3）：calls[] 采集 + phaseTimings ───────────
// 每次 agent() 调用记录资源与耗时；数据源 = returnMeta 透传的 usage/durationMs/
// sessionId（引擎 T1 透传；旧引擎缺字段时 usage 键省略（undefined）、durationMs
// 落 null——phase 级耗时由 phaseTimings 覆盖）。
function recordCall(entry) {
  if (!Array.isArray(state.calls)) state.calls = [];
  state.calls.push(entry);
}
function normUsage(meta) {
  const u = meta && typeof meta === "object" ? meta.usage : undefined;
  if (!u || typeof u !== "object") return undefined;
  return {
    input: u.input ?? 0, output: u.output ?? 0,
    cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0, cost: u.cost ?? 0,
  };
}
// A10：引擎 T1 透传缺位（returnMeta 在但 usage 缺失 / durationMs 非数）只 WARN 一次
//（逐调用都打会淹没日志）——提示引擎版本或透传链路问题，calls[] usage 已降级。
let warnedTelemetryMissing = false;
function warnTelemetryMissingOnce() {
  if (warnedTelemetryMissing) return;
  warnedTelemetryMissing = true;
  log("WARN: returnMeta usage/durationMs missing — engine telemetry passthrough (T1) not active? calls[] usage degraded");
}
// returnMeta 对象 → calls[] 条目（十字段，设计 §7.3）。
// A11（model 字段语义）：model = 请求时参数。agent-ref 调用的实际模型由主线程按
// .md frontmatter 解析（resolveAgentOpts），此处可能记 "(default)" 而实际跑 frontmatter
// 模型——引擎侧透传实际 model 是后续工作，消费侧（§6.4 降档归因）需知此局限。
// A12（promptMode 语义）：该字段 = review prompt 模式（"full" | "scoped"），对非
// reviewer 角色（aggregator/fixer）无意义、显式传 null；仅缺省（undefined）回退
// "full"——空串/null 不再被 || 误转 "full"。
function buildCallRecord({ batch, round, role, name, model, prompt, promptMode, meta }) {
  const promptStr = typeof prompt === "string" ? prompt : "";
  const metaObj = meta && typeof meta === "object" ? meta : undefined;
  // W1：失败调用（returnMeta = {value, error}）天然无 usage/durationMs——排除
  // error 分支，否则 agent 调用失败被误诊为「引擎透传未上线」并烧掉 once 名额。
  // 三个 recordCall 调用点（review/aggregator/fixer）共用本函数，一处修复全覆盖。
  if (metaObj && !metaObj.error && (normUsage(metaObj) === undefined || typeof metaObj.durationMs !== "number")) {
    warnTelemetryMissingOnce();
  }
  return {
    batch, round, role, name: name || role,
    model: model || "(default)",
    durationMs: (metaObj && typeof metaObj.durationMs === "number")
      ? metaObj.durationMs
      : null,
    usage: normUsage(metaObj),
    promptMode: promptMode === undefined ? "full" : promptMode,
    promptBytes: Buffer.byteLength(promptStr, "utf8"),
    sessionId: (metaObj && typeof metaObj.sessionId === "string") ? metaObj.sessionId : undefined,
  };
}

// clean 记录（recordAgentClean/recordAgentDirty 与跨批跳过判定 shouldSkipAgent
// 在 review-fix-loop-utils.cjs，vitest 单测见 src/__tests__/review-fix-loop-utils.test.ts）

// A8（guidance/evidence 缺失观测）：活跃条目缺 guidance/evidence 的单行 WARN——
// 数据链断点（aggregator 未提取 / 归一化丢失）的可观测信号；fixer 免侦查降级提示。
// 仅 N+M>0 时打，不逐条刷屏。
function warnMissingFields(entries) {
  const miss = countMissingFields(entries);
  if (miss.missingGuidance > 0 || miss.missingEvidence > 0) {
    log("WARN: " + miss.missingGuidance + " active issue entries lack guidance (" + miss.missingEvidence + " lack evidence) — fixer self-investigation expected");
  }
}

// ── Agent defs（loadAgentMd/resolveAgentDefs 在 review-fix-loop-utils.cjs） ──

// ── Build review calls ──────────────────────────────────────────────

// 上一轮 fix 的 modifiedFiles（git diff 实测，fix 阶段写入 batchRounds）。
// recheck 限定 prompt（scoped）的 scope 来源（初版 = modifiedFiles）。
function lastModifiedFiles() {
  // M4: 批内轮次循环中 state.batches 尚未 push（仅在终止/批结束 push）——scoped 分支
  // （recheckAfterFix=true 的下轮 review）执行时读不到本批数据。fix 阶段把
  // modifiedFiles 同步写入 state.lastModifiedFiles（即时字段，批内立即可用），
  // 此处优先读它；fallback 旧路径（跨批场景）。
  if (state.lastModifiedFiles && Array.isArray(state.lastModifiedFiles)) {
    return state.lastModifiedFiles;
  }
  const b = state.batches[state.batches.length - 1];
  const r = b && b.rounds && b.rounds[b.rounds.length - 1];
  return (r && Array.isArray(r.modifiedFiles)) ? r.modifiedFiles : [];
}

// buildReviewCall 分支构造：fallow 内置工具型（无 .md，静态分析 prompt）。
function buildFallowReviewCall(base, def, header, roundDir) {
  return {
    ...base,
    prompt: [
      header,
      "",
      "Fallow static-analysis pre-scan (tool-based, NOT a git-diff review).",
      "",
      "Steps:",
      "1. Check if fallow is installed: `which fallow`",
      "2. If NOT installed: write the report with a one-line note saying so.",
      "3. If installed, run: `fallow audit --base " + lockedBase.base + " --format json --quiet`",
      "4. Extract: complexity hotspots, dead code, unused exports, circular deps",
      "5. Classify findings: critical/major count into must_fix; minor into suggestion.",
      "",
      "output 路径：" + roundDir + "/" + def.report + ".md",
      "Write report to: " + roundDir + "/" + def.report + ".md",
    ].join("\n"),
  };
}

// buildReviewCall 分支构造：R2+ 三段式（5.2）——verify-first 对账 + known-remaining + 收敛 hunt。
function buildR2ReviewCall(base, def, header, round, max, roundDir, batchIndex) {
  const prevRoundDir = RUN_ROOT + "/batch-" + batchIndex + "/round-" + (round - 1);
  // 对账段引用路径：优先最近一次实际产出的聚合报告（state.lastAggPath）——
  // all-clean 轮不聚合（round-1 目录无 aggregated.md），残留 continue 后需回溯到
  // 最近存在的报告，否则 reviewer 收到必败的 read 指令。
  const aggRef = (state.lastAggPath && round > 1) ? state.lastAggPath : prevRoundDir + "/aggregated.md";
  // 清单未结条目（假 clean 防护的信息通路）：open/regressed 条目显式注入 R2+ prompt，
  // 不依赖上轮 aggregated.md——漏报条目不在报告里，reviewer 无从对账，查问题清单守门
  // 就成了零调用的空转。条目带 title（B 链）/severity/evidence。
  const openLedgerIssues = Object.entries(state.issues || {})
    .filter(([, i]) => i.status === "open" || i.status === "regressed")
    .map(([id, i]) => ({ id, severity: i.severity, title: i.title, evidence: i.evidence }));
  return {
    ...base,
    // T9：无 per-round spread——reviewerSchema 跨轮统一（缓存前缀稳定前提）
    prompt: buildR2ReviewPrompt({
      header, round, max, roundDir,
      reportFile: def.report,
      aggPath: aggRef,
      aggRound: aggRef === state.lastAggPath && state.lastAggRound ? state.lastAggRound : round - 1,
      fixResult: state.fixResults && state.fixResults.length
        ? state.fixResults[state.fixResults.length - 1]
        : null,
      fixRound: state.fixResults && state.fixResults.length
        ? state.fixResults[state.fixResults.length - 1].round
        : undefined,
      knownRemaining: (state.knownRemaining && Array.isArray(state.knownRemaining)) ? state.knownRemaining : [],
      // rfl dormant 复活通道（tier-1 6.3 delta ③）：降级条目注入 R2+ prompt（动态段内容）
      dormant: (state.dormant && Array.isArray(state.dormant)) ? state.dormant : [],
      openIssues: openLedgerIssues,
      reviewPrompt, reviewInstruction,
    }),
    agent: def.path,
  };
}

// buildReviewCall 分支构造：recheck 限定（5.5）——clean agent 重派时只审 fix 改动
// 文件 + 自检关联点（scope = modifiedFiles ∪ affected_files，后者来自
// state.fixImpactFiles），不诱导全量重扫。
function buildScopedReviewCall(base, def, header, round, max, roundDir, batchIndex) {
  return {
    ...base,
    prompt: buildScopedRecheckPrompt({
      header, round, max, roundDir,
      reportFile: def.report,
      modifiedFiles: lastModifiedFiles(),
      affectedFiles: (state.fixImpactFiles && Array.isArray(state.fixImpactFiles)) ? state.fixImpactFiles : [],
      aggPath: RUN_ROOT + "/batch-" + batchIndex + "/round-" + (round - 1) + "/aggregated.md",
      aggRound: round - 1,
      fixResult: state.fixResults && state.fixResults.length
        ? state.fixResults[state.fixResults.length - 1]
        : null,
      fixRound: state.fixResults && state.fixResults.length
        ? state.fixResults[state.fixResults.length - 1].round
        : undefined,
      reviewPrompt, reviewInstruction,
    }),
    agent: def.path,
  };
}

// git diff --numstat → diff 形态（planReviewerOrder 漂移者打分数据源）。探测失败
// 返回 null 降级默认池序——调度优化不携带终止语义，探测本身也不该炸 run。
function probeDiffStats(baseRef) {
  try {
    const out = require("child_process").execSync(
      "git diff --numstat " + baseRef + "...HEAD",
      { encoding: "utf-8", timeout: 10_000 },
    );
    return parseDiffStats(out);
  } catch {
    return null;
  }
}

function buildReviewCall(def, round, max, batchIndex, roundDir, scoped) {
  const header = "Batch " + batchIndex + " Round " + round + "/" + max + " — " + BATCH_NAMES[batchIndex - 1];
  const prevBatchesHint = batchIndex > 1
    ? "\nPrior batch reports (optional context): " + RUN_ROOT + "/batch-*/  (use read)"
    : "";
  const base = {
    model: MODEL,
    schema: reviewerSchema,
    description: def.name,
    timeoutMs: 7_200_000, // 2h（2026-10-26 用户裁决：会话墙钟全部 >1h）
    // returnMeta: true — 失败时 resolve
    // {value, error}，raw.error 可检测（结构化终止可达）；成功时
    // value = parsedOutput ?? content，parseResult 作用于 raw.value（MF-1）。
    returnMeta: true,
  };

  // S4：agentRef = 路径（非 fallow 的 def 必有 path）——systemPrompt/model 由主线程
  // resolveAgentOpts 按 path 加载注入，脚本不再拼 md 内容。
  if (def.isFallow) {
    return buildFallowReviewCall(base, def, header, roundDir);
  }

  // R2+ 三段式分支（5.2）：round>1 且非 scoped → verify-first 对账 + known-remaining + 收敛 hunt。
  // scoped 分支（recheck 限定）在下方单独处理（含对账段）。
  if (round > 1 && !scoped) {
    return buildR2ReviewCall(base, def, header, round, max, roundDir, batchIndex);
  }

  // recheck 限定分支（5.5）
  if (scoped) {
    return buildScopedReviewCall(base, def, header, round, max, roundDir, batchIndex);
  }

  // T9：R1 函数化（三模板共享静态段，动态后置）
  return {
    ...base,
    prompt: buildR1ReviewPrompt({
      header, roundDir, reportFile: def.report, prevBatchesHint,
      reviewPrompt, reviewInstruction,
    }),
    agent: def.path,
  };
}

// ── Main loop: batches (serial) × rounds (per-batch) ────────────────

const state = loadState();
// 5.6 锁定结果落 state.meta.baseHash（commit 1 声称与实现一致化，run 后可从 state.json 追溯审查基线）
state.meta = state.meta || {};
state.meta.baseHash = lockedBase.hash || "";
let totalFixed = 0;
let finalMessage = "";

for (let batchIndex = 1; batchIndex <= BATCHES.length; batchIndex++) {
  const defs = resolveAgentDefs(BATCHES[batchIndex - 1]);
  const cleanNames = new Set();
  let round = 0;
  let prevMustFix = -1;
  let stuckCount = 0;
  let batchClean = false;
  let roundHasFix = false; // recheckAfterFix 用：上轮是否有 fix
  const batchRounds = [];

  // MF-1 批级 review 状态隔离：每批开始重置 issue 追踪 / 收敛计数 / known-remaining，
  // 防止跨批 newFindings 语义污染（firstSeen 用批内 round 号写入、convergeStreak 跨批
  // 累加会让前批收敛状态泄漏到后批，复合导致 converged 错误跳过后续批次）。
  state.issues = undefined;
  state.convergeStreak = 0;
  state.knownRemaining = [];
  // A2（dormant 跨批污染修复）：aggregator id 空间每批从 MF-1 重新编号，批 1 降级的
  // dormant MF-3 会与批 2 活跃 MF-3 冲突——filterDormantFromRecon 把它从 reconSeen
  // 剥离后，批 2 的 fix-attempted 被误反转 fixed；且批 1 dormant 持续注入批 2+ prompt。
  // dormant 必须与 issues 同点做批作用域重置。
  state.dormant = [];
  // 身份翻译层（编号+标题三级对齐）：idMap = 最近一次聚合的 {表格号→清单键}，
  // lastAggPath = 最近一次聚合报告路径（all-clean 轮 continue 后 round-1 无聚合，
  // 对账段引用需回溯到最近存在的报告）。批作用域重置防跨批残留。
  state.idMap = null;
  state.lastAggPath = "";
  state.lastAggRound = 0;

  // 跨批跳过：agent 在更早批 clean 且此后无 fix → 本批不派发
  if (batchIndex > 1) {
    for (const def of defs) {
      const s = state.agentStatus[def.name];
      if (shouldSkipAgent(s, state.fixCount, batchIndex)) {
        cleanNames.add(def.name);
        log("Cross-batch skip: " + def.name + " (clean in batch " + s.lastCleanBatch + ", no fix since)");
      }
    }
  }

  while (round < maxRounds) {
    round++;
    log("--- Batch " + batchIndex + "/" + BATCHES.length + " (" + BATCH_NAMES[batchIndex - 1] + ") Round " + round + "/" + maxRounds + " ---");

    phase("Review");
    const roundDir = RUN_ROOT + "/batch-" + batchIndex + "/round-" + round;
    fs.mkdirSync(roundDir, { recursive: true });

    let active = defs.filter((def) => !(skipCleanAgents && cleanNames.has(def.name)));
    let scopedClean = new Set(); // recheckAfterFix 重派时：上一轮 clean 的 agent 本轮走限定 prompt
    if (recheckAfterFix && round > 1 && roundHasFix) {
      scopedClean = new Set(cleanNames); // 重派前快照上一轮 clean 集合
      active = defs; // fix 后重派全批（强回归模式）
      cleanNames.clear();
    }

    if (active.length === 0) {
      // 问题清单守门（第四收工点）：全员 clean/skip 但问题清单有 open/regressed 残留时不得
      // 收工——全员已进 cleanNames、无人可派，注入的清单会没有消费方。清空批内
      // clean 名单强制全体重派追账（跨批 skip 状态 state.agentStatus 不动，重派后再
      // clean 会幂等刷新）。reviewer 对注入条目申报 fixed → 条目关闭后正常收工；申报
      // not-fixed → openStreak 增长走 stuck 诚实终止；无视 → maxRounds 兜底。
      if (hasOpenResidue(state.issues)) {
        log("All agents clean/skipped but ledger has unresolved issue(s) — re-dispatching all agents to reconcile.");
        cleanNames.clear();
        scopedClean.clear();
        active = defs;
      } else {
        log("All agents clean/skipped — batch " + batchIndex + " done.");
        batchClean = true;
        break;
      }
    }

    // 批内调度（2026-09-20 实测 5 轮排名驱动）：慢批固定 3 + 动态 1 / 快批固定 3 +
    // 动态 1（见 utils planReviewerOrder）。重排 active 本体——下游 calls/recordCall/
    // 报告路径全部按派发序走，一一对应保持；每轮探测当轮 diff 形态（fix 后 diff 会
    // 变），探测失败/非 git-diff 场景降级默认池序。
    if (targetType === "git-diff") {
      // 变量名避开 plan/analysis 等 agent()-返回值检查模式（builtin-workflows-structure
      // U2 按变量名文本扫描 null-guard）——本返回值来自纯函数恒非 null
      const dispatchPlan = planReviewerOrder(active, probeDiffStats(lockedBase.base));
      active = dispatchPlan.order;
      log("  dispatch plan: slow=[" + dispatchPlan.slowBatch.map((d) => d.name).join(", ")
        + "] fast=[" + dispatchPlan.fastBatch.map((d) => d.name).join(", ") + "] (" + dispatchPlan.note + ")");
    }

    log("Review: " + active.map((d) => d.name).join(", ") + " (" + active.length + " agent(s), " + REVIEWER_BATCH + " per batch)...");
    const calls = active.map((def) => buildReviewCall(def, round, maxRounds, batchIndex, roundDir, scopedClean.has(def.name)));
    const phaseTimings = { review: null, aggregate: null, fix: null };
    // W2 §5.1 mustFixTrajectory 数据源：本轮 critical 计数（聚合成功后更新；未聚合轮
    // 保持 null = 未知非 0，与 batchRounds 的 mustFix: null 同一诚实口径）
    let roundCritical = null;
    const reviewT0 = Date.now();
    // 轮级结果容器声明前置：fail-fast catch（结构化终判）在消费循环之前执行，
    // 引用 agentRoundResults 不能落在声明之后（TDZ → 脚本错误 → 重试矩阵）。
    const reviewResults = [];
    const agentRoundResults = [];
    // 分批并行（REVIEWER_BATCH 个一批，批间串行）：allRaw 与 calls 保持一一对应
    // （分批 push 顺序 = calls 顺序），下游 per-agent 结果区分与 recordCall 不受影响。
    // fail-fast（B1）：Promise.all + failFastAgent——第一个结构化失败立即收敛进 catch
    // 落 review-failure 终判，后续 chunk 不再派发（不等全批跑完）。
    const allRaw = [];
    for (let ci = 0; ci < calls.length; ci += REVIEWER_BATCH) {
      const chunk = calls.slice(ci, ci + REVIEWER_BATCH);
      log("  review batch " + (Math.floor(ci / REVIEWER_BATCH) + 1) + "/" + Math.ceil(calls.length / REVIEWER_BATCH)
        + ": " + chunk.map((c) => c.description).join(", "));
      try {
        const part = await Promise.all(chunk.map((call, j) => failFastAgent(call, active[ci + j].name)));
        allRaw.push(...part);
      } catch (e) {
        // 结构化终止（MF-3）：saveState + terminated=review-failure，保证 state.json 有
        // 记录、调用方拿到结构化结果而非裸异常。F3：聚合未发生，mustFix/suggestion 是
        // 未知而非 0（null，消费侧 ?? "-" 兜底）；agents 为已收敛 chunk 的空集（消费循环
        // 未进入），aggregate/fix 相位 null 是如实采集（未到达）。同 chunk 已成功的调用
        // 结果随收敛丢弃（在跑的跑完丢弃是 fail-fast 已接受取舍）。
        phaseTimings.review = [reviewT0, Date.now()];
        batchRounds.push({ round, mustFix: null, suggestion: null, agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
        state.batches.push({ index: batchIndex, name: BATCH_NAMES[batchIndex - 1], rounds: batchRounds });
        saveState(state);
        terminated = "review-failure";
        finalMessage = "Batch " + batchIndex + " round " + round + ": 审查 agent 调用失败 " + (e && e.failedLabel ? e.failedLabel : "")
          + " — " + (e && e.message ? e.message : String(e)) + REVIEWER_RECOVERY_HINT;
        batchIndex = BATCHES.length + 1; // 终止外层循环
        break;
      }
    }
    if (terminated === "review-failure") break; // 已结构化终止，退出 round 循环（MF-3）
    phaseTimings.review = [reviewT0, Date.now()];
    // rfl 仪表：本轮全部 reviewer 调用落 calls[]（allRaw 与 calls 一一对应，Promise.all 保序语义）
    for (let i = 0; i < allRaw.length; i++) {
      recordCall(buildCallRecord({
        batch: batchIndex, round, role: "reviewer",
        name: active[i].name, model: calls[i].model,
        prompt: calls[i].prompt,
        promptMode: scopedClean.has(active[i].name) ? "scoped" : "full",
        meta: allRaw[i],
      }));
    }

    // per-agent 结果区分：Promise.all 结果与 calls 一一对应
    //（fail-fast 后 allRaw 只含成功信封——error 形态已在上方 Promise.all catch 终判）
    const reconSeen = new Set(); // R2+ reconciliation 声明的上轮 ID（status !== fixed）——stuck ID 驱动数据源（5.1）
    const reconEscalate = new Set(); // 5.1-5 escalate 声明：deferred 条目上下文改变 → 重新 open
    const reconFixed = new Set(); // reconciliation 声明 fixed 且 evidence 非空（verify-first 申报）——open/regressed 条目的条目关闭通道（不再丢弃）
    const reconAll = new Set(); // M2: 所有 status 条目（含 fixed）的 prev_id 去重——reconcile 门控数据源
    for (let i = 0; i < allRaw.length; i++) {
      const raw = allRaw[i];
      let parsed = normalizeReviewResult(raw.value);
      if (!parsed) {
        // 解析失败 → 原位重试一次（对齐 dev-merge-gates 同源机制 2026-09-30）：回注失败
        // 说明重新派发同一 reviewer——报告通常已写盘，重试只需重出有效 schema JSON；
        // 重试调用/解析仍败才走下方 review-failure 终判（偶发返回畸形不再终止整个 run）
        log("review result invalid for " + active[i].name + " (round " + round + ") — retrying once with failure note");
        try {
          const retryCall = Object.assign({}, calls[i], {
            prompt: calls[i].prompt + REVIEWER_RETRY_SUFFIX,
            description: calls[i].description + "-retry",
          });
          const retryRaw = await failFastAgent(retryCall, active[i].name + "-retry");
          recordCall(buildCallRecord({
            batch: batchIndex, round, role: "reviewer",
            name: active[i].name, model: calls[i].model,
            prompt: retryCall.prompt,
            promptMode: scopedClean.has(active[i].name) ? "scoped" : "full",
            meta: retryRaw,
          }));
          parsed = normalizeReviewResult(retryRaw.value);
          if (parsed) log("retry succeeded for " + active[i].name);
        } catch (retryErr) {
          log("retry failed for " + active[i].name + ": " + (retryErr && retryErr.message ? retryErr.message : String(retryErr)));
        }
      }
      if (parsed) {
        // 5.8 通用落盘：schema-only agent（report_content 无 report_file，如 doc-reviewer）→
        // workflow 写盘到 <roundDir>/<def.report>.md 并填入 report_file（aggregator 读取路径不变）。
        const reportPath = resolveReviewReportPath(parsed, roundDir, active[i].report);
        if (reportPath && !(parsed.report_file && parsed.report_file.trim())) {
          try {
            fs.writeFileSync(reportPath, parsed.report_content || "", "utf-8");
            parsed.report_file = reportPath;
          } catch (e) {
            log("WARN: failed to write report_content to " + reportPath + " — " + e.message);
          }
        }
        // W6：report_content 已落盘（上方 resolveReviewReportPath 写盘 + report_file
        // 回填），aggregator prompt 指示其 read report_file——整份正文再随 reviewResults
        // JSON 内嵌即同一内容双份付费（实测 ~48% 重复）。push 前剥离；下游
        // （buildAggregatorPrompt 路径清单 / must_fix 计数 / all-clean 判定）只消费
        // report_file 与计数字段，无 report_content 消费。
        const parsedWithoutContent = { ...parsed };
        delete parsedWithoutContent.report_content;
        reviewResults.push(parsedWithoutContent);
        for (const r of parsed.reconciliation) {
          if (r.status === "escalate") reconEscalate.add(r.prev_id);
          else if (r.status !== "fixed") reconSeen.add(r.prev_id);
          else if (typeof r.evidence === "string" && r.evidence.trim()) reconFixed.add(r.prev_id); // 空 evidence 的口头断言不采信（reviewer 吹牛防护，与 fix-attempted 的 verify 语义对齐）
          else log("reconciliation fixed-claim without evidence ignored: " + r.prev_id); // 保守丢弃可见化（S-1）
          reconAll.add(r.prev_id); // M2: 含 fixed——全 fixed 时 reconSeen 空但 reconcile 仍需执行
        }
        const def = active[i];
        // 修复范围全等级后，agent clean = must-fix 与 suggestion 全 0（skipCleanAgents 授予变严：
        // 只剩 suggestion 的 agent 继续参与轮次直到修完，避免「must-fix 清零即跳」漏修 suggestion）
        const agentAllClean = parsed.must_fix === 0 && (parsed.suggestion ?? 0) === 0;
        if (agentAllClean) {
          recordAgentClean(state, def.name, batchIndex);
          cleanNames.add(def.name);
        } else {
          recordAgentDirty(state, def.name, parsed.must_fix, batchIndex);
        }
        agentRoundResults.push({ name: def.name, must_fix: parsed.must_fix, suggestion: parsed.suggestion ?? 0, clean: agentAllClean });
      } else {
        // (b) 无 error + 值解析失败 → 直接终判（弱格式恢复已拆除）：tools 受限的 agent
        //（如 tools: read）会过滤掉 structured_output → schema 失效，结果缺 must_fix；
        // 或旧引擎信封丢失形态（value 为多轮拼接文本）。结构化终止（MF-3），raw 完整
        // dump 便于定位。W8：当前轮条目落 batchRounds（phase 时长保留在时间线）；
        // F3：聚合未发生，mustFix/suggestion 未知非 0（null，消费侧 ?? "-" 兜底）。
        batchRounds.push({ round, mustFix: null, suggestion: null, agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
        state.batches.push({ index: batchIndex, name: BATCH_NAMES[batchIndex - 1], rounds: batchRounds });
        saveState(state);
        terminated = "review-failure";
        finalMessage = "Batch " + batchIndex + " round " + round + ": 审查 agent 结果无效（缺 must_fix） " + active[i].name + " raw=" + JSON.stringify(raw.value).slice(0, 400) + REVIEWER_RECOVERY_HINT;
        batchIndex = BATCHES.length + 1; // 终止外层循环
        break;
      }
    }

    if (terminated === "review-failure") break; // 已结构化终止，退出 round 循环（MF-3）

    // W2 §5.4：reviewer 原始发现结构化统一——各轮从结构化返回的 problems 申报序列化
    // 落盘（外层 {round, problems}、元素 {ref, level, title}，与 tech-review-loop 既有
    // 形同构；level 词表随族 = critical|major|minor）。申报可选项，缺失 → []（产出量
    // 0 也是合法分析数据）；多 reviewer 扁平合并，全部 clean 轮照写。
    writeAnalysisJson(
      roundDir + "/problems.json",
      buildProblemsDoc(round, reviewResults.flatMap((r) => (Array.isArray(r.problems) ? r.problems : []))),
    );

    // 全等级终止：任何等级（含 suggestion）未清零都不算 clean——否则建议级问题会在
    // must-fix 清零的出口被静默漏修（与「must-fix 只是终止条件、不是修复范围」的语义对齐）
    if (reviewResults.every((r) => r.must_fix === 0 && (r.suggestion ?? 0) === 0)) {
      log("Batch " + batchIndex + " round " + round + ": all agents clean.");
      // all-clean 轮无聚合：must-fix 全 0 蕴涵 critical 为 0（critical ⊆ must-fix）——
      // 本轮 critical 计数在此定死，后续 batchRounds.push 统一取 roundCritical
      roundCritical = 0;
      // rfl clean 轮黑洞修复（tier-1 6.6 v5，T7）：all-clean 现状在聚合/reconcile 前
      // break——末轮 fix 的对账与回归回填永不发生，eval 数据在最 canonical 的成功
      // 路径上失真。break 前用本轮已解析的 reconciliation 数据做确定性回填（不调
      // LLM）：fix-attempted 未再现 → fixed + open/regressed 申报 fixed（带 evidence）
      // → fixed + 上轮 fix 的 regression 维度回填。stuck 一并消费（不再丢弃）。
      let cleanStuck = { stuck: false, stuckIds: [] };
      if (round > 1) {
        const backfill = applyCleanRoundBackfill(state, {
          reconSeen, reconEscalate, reconFixed, round, stuckThreshold, batch: batchIndex,
        });
        cleanStuck = { stuck: backfill.stuck, stuckIds: backfill.stuckIds };
        log("Clean-round backfill applied (reconcile + regression backfill for the previous fix).");
      }
      if (cleanStuck.stuck) {
        batchRounds.push({ round, mustFix: 0, suggestion: reviewResults.reduce((a, r) => a + (r.suggestion ?? 0), 0), agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
        state.batches.push({ index: batchIndex, name: BATCH_NAMES[batchIndex - 1], rounds: batchRounds });
        saveState(state);
        terminated = "stuck";
        finalMessage = "Batch " + batchIndex + " round " + round + ": 全员 clean 但清单问题 " + cleanStuck.stuckIds.join(", ")
          + " 连续 " + stuckThreshold + " 轮未收敛（clean 轮对账判定）。残留: "
          + (state.knownRemaining && state.knownRemaining.length ? state.knownRemaining.join("; ") : "无 deferred");
        batchIndex = BATCHES.length + 1;
        break;
      }
      // 问题清单守门（backfill 条目关闭后再查——先消费本轮 fixed 申报，避免已清零的残留
      // 触发空转一轮）：仍有 open/regressed 残留时不收工——本轮全员报 0 只是观测，
      // 不蕴涵清单已清。清空批内 clean 名单重派追账（注入段给 reviewer 问题清单），
      // 下轮申报 fixed → 条目关闭后收工 / not-fixed → openStreak 增长 / 无视 → maxRounds 兜底。
      if (hasOpenResidue(state.issues)) {
        const residueIds = Object.entries(state.issues)
          .filter(([, i]) => i.status === "open" || i.status === "regressed")
          .map(([id]) => id).join(", ");
        log("All agents reported clean but ledger has unresolved issue(s): " + residueIds + " — continuing to reconcile.");
        batchRounds.push({ round, mustFix: 0, suggestion: reviewResults.reduce((a, r) => a + (r.suggestion ?? 0), 0), agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
        saveState(state);
        cleanNames.clear();
        continue;
      }
      batchRounds.push({ round, mustFix: 0, suggestion: reviewResults.reduce((a, r) => a + (r.suggestion ?? 0), 0), agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
      saveState(state);
      batchClean = true;
      break;
    }

    // ── Aggregate（内置 prompt，不依赖任何 agent.md） ─────────
    // rfl T7/T8：prevFixResult 作打分材料（R2+ 聚合给上轮 fix 打 LLM 三维度分）；
    // model 用 AGG_MODEL（可降档参数，缺省 = 主模型，行为与现状一致）。
    phase("Aggregate");
    const aggT0 = Date.now();
    const aggPrompt = buildAggregatorPrompt({
      header: "Batch " + batchIndex + "/" + BATCHES.length + " Round " + round + "/" + maxRounds + " — AGGREGATE REVIEWS",
      round, max: maxRounds, roundDir,
      reviewResults,
      prevFixResult: round > 1 && state.fixResults && state.fixResults.length
        ? state.fixResults[state.fixResults.length - 1]
        : null,
      // S-5：上一轮标题注入——「keep the title close to the previous wording」此前无
      // 材料可依。取问题清单（issues + dormant）条目的 id: title 清单。
      // R3 S-1：清单截尾（最近 50 条）——长循环问题清单单调膨胀只造成 prompt token 膨胀。
      prevTitles: round > 1
        ? [
            ...Object.entries(state.issues || {}).map(([id, i]) => (i && typeof i.title === "string" && i.title ? id + ": " + i.title : null)),
            ...((state.dormant || []) || []).map((d) => (d && typeof d.title === "string" && d.title ? d.id + ": " + d.title : null)),
          ].filter(Boolean).slice(-50)
        : [],
    });
    let aggRaw = await agent({
      prompt: aggPrompt,
      model: AGG_MODEL,
      schema: aggregatorSchema,
      description: "aggregate",
      timeoutMs: 7_200_000, // 2h（2026-10-26 用户裁决：会话墙钟全部 >1h）
      returnMeta: true,
    });
    phaseTimings.aggregate = [aggT0, Date.now()];
    recordCall(buildCallRecord({
      batch: batchIndex, round, role: "aggregator", name: "aggregate",
      model: AGG_MODEL, prompt: aggPrompt, promptMode: null, meta: aggRaw,
    }));

    // returnMeta 下 aggRaw = {value, error}；失败时 value 为空串、error 在 finalMessage 透出（MF-1）
    let aggValue = aggRaw?.value ?? aggRaw;
    let agg = normalizeAggregatorResult(aggValue);
    // suggestion 台账完整性（消费前 fail-fast）：suggestion>0 必须配足 suggestion_ids，
    // 否则数字没有条目/owner/覆盖校验——线上事故形态（21 条只有数字）会让残留 suggestion
    // 在 clean 终态静默消失。显式 suggestion:0 + [] 合法；条数多于数字合法。
    // dmg-r1-4：must-fix 通道对称 fail-fast——must_fix>0 而 must_fix_ids 键缺失或活跃
    // （evidence）条目不足同判缺陷，不再静默走 G1 空清单降级（ES3 无法逐条覆盖校验）。
    let ledgerDefect = (agg && typeof agg.must_fix === "number") ? detectLedgerDefect(agg) : null;

    if (!agg || typeof agg.must_fix !== "number" || ledgerDefect) {
      // 重试一次争取完整恢复（重试失败即终判，无 md 兜底——弱格式降级通道已整体
      // 拆除）：numeric-only 兜底会丢 must_fix_ids/suggestion_ids 整条数据链（merge
      // 跳过 / fixed 重报转 regressed 链断 / dormant 不落 / W5 门控退化），不可接受。
      // 重试一律回注失败原因：台账缺陷按通道选重试后缀；非缺陷（JSON 失效）回注
      // 失效原因（对齐 zcode 版聚合重试形态 + REVIEWER_RETRY_SUFFIX 同款逻辑：
      // 「报告已写好 + 结构化返回畸形」是最常见失败形态，回注后 agent 以已写报告
      // 为准重出 JSON，同 prompt 盲重试对该场景命中率低）。
      let retryPrompt;
      if (ledgerDefect) {
        log("Aggregator " + ledgerDefect.channel + " ledger invalid (reported " + ledgerDefect.reported
          + ", ids=" + ledgerDefect.provided + ") — retrying once with the failure reason.");
        retryPrompt = aggPrompt + (ledgerDefect.channel === "must-fix" ? MUST_FIX_LEDGER_RETRY_SUFFIX : SUGGESTION_LEDGER_RETRY_SUFFIX);
      } else {
        const retryReason = !agg ? "JSON 解析失败或返回非对象" : "缺少 must_fix 数字字段";
        log("Aggregator JSON invalid (" + retryReason + ", len=" + (typeof aggValue === "string" ? aggValue.length : 0) + ") — retrying once with the failure reason fed back.");
        retryPrompt = aggPrompt
          + "\n\n[RETRY] Your previous response was judged invalid (reason: " + retryReason
          + "). Re-output ONLY a valid response matching the required schema. If your aggregated report is already written, keep it unchanged and just return the valid structured response.";
      }
      aggRaw = await agent({
        prompt: retryPrompt,
        model: AGG_MODEL,
        schema: aggregatorSchema,
        description: "aggregate",
        timeoutMs: 7_200_000, // 2h（2026-10-26 用户裁决：全部 >1h；S-4 原 20min 短墙钟经用户显式覆盖）
        returnMeta: true,
      });
      recordCall(buildCallRecord({
        batch: batchIndex, round, role: "aggregator", name: "aggregate",
        model: AGG_MODEL, prompt: retryPrompt, promptMode: null, meta: aggRaw,
      }));
      aggValue = aggRaw?.value ?? aggRaw;
      agg = normalizeAggregatorResult(aggValue);
      ledgerDefect = (agg && typeof agg.must_fix === "number") ? detectLedgerDefect(agg) : null;
    }

    if (!agg || typeof agg.must_fix !== "number" || ledgerDefect) {
      const rawPreview = (aggValue === undefined ? "undefined" : typeof aggValue === "string" ? aggValue : JSON.stringify(aggValue)).slice(0, 200);
      log("Aggregator retry failed (len=" + (typeof aggValue === "string" ? aggValue.length : 0) + "): " + rawPreview);
      // fail-fast 终判：md 兜底解析已随弱格式降级通道整体拆除——重试失败即终止，
      // 不从报告 md 猜计数（numeric-only 丢失 must_fix_ids/suggestion_ids 整条数据链：
      // merge 跳过 / fixed 重报转 regressed 链断 / dormant 不落 / W5 门控退化 /
      // suggestion 无 owner 静默遗留，代价高于终止重跑）。
      // W8：aggregator-failure 轮的当前轮条目落 batchRounds——review/aggregate 相位
      // 时长已实测（fix 相位 null 如实采集）；F3：聚合失败，mustFix/suggestion 未知
      // 非 0（null，消费侧 ?? "-" 兜底，不误读为 clean 轮）。
      batchRounds.push({ round, mustFix: null, suggestion: null, agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
      state.batches.push({ index: batchIndex, name: BATCH_NAMES[batchIndex - 1], rounds: batchRounds });
      saveState(state);
      terminated = "aggregator-failure";
      if (ledgerDefect) {
        finalMessage = "Batch " + batchIndex + " round " + round + ": aggregator " + ledgerDefect.channel
          + " 台账缺陷（reported=" + ledgerDefect.reported + ", ids=" + ledgerDefect.provided
          + "）— 声称 " + ledgerDefect.reported + " 条"
          + (ledgerDefect.channel === "must-fix" ? "（adjudication=evidence 口径）" : "去重条目")
          + " 但只提供 " + ledgerDefect.provided + " 条台账（不允许只有数字或只写 markdown 表），条目无法分派与覆盖校验，继续执行会让残留条目静默消失"
          + (aggRaw && typeof aggRaw === "object" && aggRaw.error ? " — " + aggRaw.error : "")
          + "。恢复动作：重跑 workflow；或换聚合模型 / 检查 aggregator 输出是否按 prompt 返回 "
          + (ledgerDefect.channel === "must-fix" ? "must_fix_ids（每条 must-fix 表行一个条目，must_fix 只计 evidence 行；确无 evidence 条目时显式返回 must_fix: 0）" : "suggestion_ids（每条去重 suggestion 一个条目；确实没有 suggestion 时显式返回 suggestion: 0 + suggestion_ids: []）");
      } else {
        finalMessage = "Batch " + batchIndex + " round " + round + ": aggregator 失败（重试后仍无效）"
          + (aggRaw && typeof aggRaw === "object" && aggRaw.error ? " — " + aggRaw.error : "");
      }
      batchIndex = BATCHES.length + 1; // 终止外层循环
      break;
    }

    const mustFix = agg.must_fix;
    const suggestion = agg.suggestion ?? 0;
    // 问题台账统一入口：must-fix + suggestion 合并（同 id must-fix 优先）。R1 初始化 /
    // dormant 落盘 / R2+ merge / fix 队列全部消费这一份，避免 suggestion 在任一环掉队
    //（线上事故：21 条 suggestion 只有数字，无 id/无 owner/无覆盖校验 → 11 条静默遗留）。
    const aggEntries = combineIssueEntries(agg.must_fix_ids, agg.suggestion_ids);
    log("Aggregated: " + mustFix + " must-fix + " + suggestion + " suggestion(s).");
    // W2 §5.3：聚合产物结构化落盘——从聚合 agent 的既有结构化返回确定性序列化
    //（非 agent 手写第二产物；issues 含 sourceRefs 申报（缺省 []，元素 {round, ref}），
    // verdict 沿用 adjudication 词表；aggregated.md 保留人读，两者同源不做互校）。
    writeAnalysisJson(roundDir + "/aggregated.json", buildAggregatedDoc(agg, { round, batch: batchIndex }));
    // 最近一次聚合报告路径：all-clean 轮不聚合（round-1
    // 目录无 aggregated.md），残留 continue 后下轮对账段需回溯到最近存在的报告。
    state.lastAggPath = (typeof agg.report_file === "string" && agg.report_file.trim()) || (roundDir + "/aggregated.md");
    state.lastAggRound = round; // S-3：对账段标注报告轮号（与 fixResult 轮号可能不同轮）

    // rfl 打分落盘（tier-1 6.6，T7）：aggregator 顺手输出的弱信号 scores（reviewer
    // 分每轮 / fix LLM 三维度 R2+）。A6：逐条形状校验（landScores 纯函数）——畸形
    // （targetKind 缺失/round 非数/dimensions 非 object）不再静默落盘，计数进 WARN。
    // 打分失败不影响循环（权威层是状态机客观回填，见 reconcileIssues + backfillFixRegression）。
    {
      const landed0 = landScores(state.scores, Array.isArray(agg.scores) ? agg.scores : [], batchIndex);
      state.scores = landed0.scores;
      if (landed0.landed === 0) {
        log("WARN: aggregator scores unusable this round (landed=0, malformed=" + landed0.malformed + ") — quality scoring degraded");
      } else if (landed0.malformed > 0) {
        log("WARN: aggregator scores partially malformed (landed=" + landed0.landed + ", malformed=" + landed0.malformed + ") — malformed entries dropped");
      }
    }

    // 5.1：R1 的 aggregator must_fix_ids 初始化 state.issues（数字 ID 起点）
    // rfl 数据链（tier-1 6.1/6.3）：降级条目（adjudication downgraded/unverified）
    // 不建 issue——消费侧过滤（filterActiveIds），修复队列/ES3 校验只含活跃条目；
    // guidance/evidence 随条目落 issues（fixer 免侦查 + 裁决可追踪）。
    // 身份对齐（编号+标题三级）：R1 时 issues/dormant 均空（批开始重置），解析恒走
    // L3 直接沿用表格号——统一入口调用保持一致性（fallow 前置批等未来变化下防御）。
    // title 随条目落储（跨轮身份锚点 + 清单注入段展示原料）。
    if (round === 1 && aggEntries.length > 0) {
      if (!state.issues) state.issues = {};
      const activeIds = new Set(filterActiveIds(aggEntries));
      const r1IdMap = {};
      for (const entry of aggEntries) {
        // normalize 契约：must_fix_ids/suggestion_ids 元素恒为对象（string 已被
        // normalizeMustFixEntry/normalizeSuggestionEntry 转为对象，畸形条目含空 id 已
        // 被 filter(Boolean) 剔除）——entry.id 直读不设防。下方 !id 仅是廉价防线，
        // 权威拦截在 normalize 层（AC1-B1）。
        const id = entry.id;
        // Object.hasOwn：truthy 查表会让原型链键（"__proto__"/"toString"）误判已登记
        // 而 continue 跳过真实条目（与 utils findIssueKey 同款加固；id 来自 LLM 产出）。
        if (!id || Object.hasOwn(state.issues, id)) continue;
        if (!activeIds.has(id)) continue;
        const resolved = resolveIssueIdentity(entry, { issues: state.issues, dormant: state.dormant || [] });
        if (resolved.mapped) r1IdMap[id] = resolved.key;
        // 同题重复（L2 标题命中已建条目，如 suggestion 与 must-fix 同题异号）不覆盖：
        // combineIssueEntries 已保 must-fix 优先，此处防后处理条目改写先建条目的 severity。
        if (Object.hasOwn(state.issues, resolved.key)) continue;
        state.issues[resolved.key] = buildIssueEntry(entry, { round: 1 });
      }
      state.idMap = { round: 1, map: r1IdMap };
      // A8：R1 落盘后观测 guidance/evidence 缺失（数据链断点信号）
      warnMissingFields(aggEntries);
    }

    // dormant exclude 基准：issues 键（R1 恒等即表格号）；R2+ merge 后并入翻译命中的活跃表格号
    const dormantExcludeIds = new Set(Object.keys(state.issues || {}));
    // rfl dormant（tier-1 6.3）：adjudication 降级条目落盘（含裁决理由），R2+ prompt
    // 注入复活通道——「降级即消失」的修复。每轮聚合后统一记录（同 id 幂等）。
    // 执行点在 merge 三级对齐之后（R2+ 路径）：excludeIds 需含「翻译后仍在问题清单活跃的
    // 表格号」——L2/L3 改键后，活跃条目的表格号 ≠ 清单键，仅用 issues 键做 exclude
    // 会把活跃追踪中的条目误落 dormant（exec-review 修复场景的改键形态复发）。
    function recordDormantThisRound() {
      if (aggEntries.length === 0) return;
      const before = (state.dormant || []).length;
      state.dormant = recordDormant(state.dormant, aggEntries, round, dormantExcludeIds);
      if (state.dormant.length > before) {
        log("Dormant recorded: " + (state.dormant.length - before) + " adjudication-downgraded issue(s) (total " + state.dormant.length + ")");
      }
    }

    // ── Stuck detection ─────────────────────────────────────
    // 5.1 ID 驱动：R2+ 用 reconciliation 声明的 seenIds + reconcileIssues（同一 ID 连续 N 轮
    // open/regressed）；无 reconciliation 数据（R1 或 reviewer 未填）降级计数式 updateStuckState
    // （现状语义，MF-2 注释保留）。needs-redesign（fixAttempts>=2）在 wave 5 接入。
    // M2: reconCount = 所有 status 条目的 prev_id 去重计数（含 fixed）——全 fixed（最常见
    // 收敛路径）时 reconSeen 为空，但 reconciliation 有数据仍须调 reconcileIssues：
    // fix-attempted → fixed 的唯一转换点（否则 fix-attempted 永不转 fixed）
    const reconCount = reconAll.size;
    // F1: 无对账数据（doc-reviewer-only 批 reconciliation 恒空）时，fix-attempted 条目
    // 存在仍须执行 reconcile——空 seenIds 语义 = 未被重新报告 = 已修复（5.1「未出现→fixed」）
    const hasFixAttempted = state.issues
      ? Object.values(state.issues).some((i) => i.status === "fix-attempted")
      : false;

    // 5.1-2 R2+ 新发现 ID 契约（M2 移出 reconcile 分支，独立执行；F1 扩展为
    // 「重新报告 = 未修复」转换）：aggregator 的 must_fix_ids 中
    //   a) 三级身份对齐（L1 编号+标题双命中沿用 / L2 标题归一唯一命中沿用旧键 /
    //      L3 避让分配）解析出清单键——不在 issues → 创建为新条目（firstSeen=round）
    //   b) 已存在且（fix-attempted 或 fixed）且本轮无对账数据（reconCount===0，
    //      doc-reviewer 场景）→ 重新报告 = 修复失败：转 regressed + fixAttempts+1 + openStreak+1
    //      （RC-7 needs-redesign 出口在无对账配置下可达；reconciliation 场景由
    //      reconcileIssues 处理，避免双计）。fixed 重报分支（MF-2）：已确认修复的问题
    //      再次被报告同样转 regressed——否则 fixed 停留 + 收敛终止组合会在默认配置下
    //      R3 即以 converged 提前终止而 must-fix 仍活跃。
    // newFindings 统计与 needs-redesign/fixAttempts 追踪对 R2+ 新发现生效。
    // rfl 数据链（tier-1 6.1/6.3）：新发现带 origin（computeOrigin：files 与上轮 fix
    // 触碰文件相交 = regression，否则 new；无 files 不可归因 WARN）；重新上报的
    // dormant 条目从暂存迁出回修复队列；本轮降级条目不建 issue（同 R1 过滤）。
    // 身份对齐（编号+标题）：LLM 编号跨轮不稳定（紧凑化重排会把新问题排到旧号上、
    // 同题重报会换号），表格号不再直接当清单主键——resolveIssueIdentity 三级对齐后
    // 改键条目记入 state.idMap（本轮表格号→清单键），fix 写入与下轮对账经 translateId
    // 翻译（ES3 的 mustFixIds↔fixes 集合比较保持表格号空间，不翻译）。
    // 对账翻译用「上一轮」idMap 快照（MF-1）：reviewer 的 prev_id 抄自上一轮
    // aggregated.md，须用产出该报告那轮的表格号空间翻译。必须在下方 merge 块
    // （会以本轮 roundIdMap 覆盖 state.idMap）之前快照；clean 轮 merge 不执行，
    // 快照自然携带最近一次聚合的 map。
    const prevIdMap = (state.idMap && state.idMap.map) || {};
    if (round > 1 && aggEntries.length > 0) {
      if (!state.issues) state.issues = {};
      let added = 0;
      const activeIds = new Set(filterActiveIds(aggEntries));
      const roundIdMap = {};
      // 本轮聚合已覆盖的清单键（must-fix + suggestion）；漏报 WARN 的对照集
      const consumedKeys = new Set();
      for (const entry of aggEntries) {
        // normalize 契约：元素恒对象（同 R1 init 注释）；!id 仅廉价防线，权威拦截在
        // normalize 层（AC1-B1）
        const id = entry.id;
        if (!id) continue;
        // exec-review 修复（major-2a）：本轮降级条目（不在 activeIds）对新建与已追踪
        // 转换都不生效——已追踪条目被聚合降级重报 = 聚合撤回本轮判定，不翻 regressed
        //（对账通道 reconcileIssues 才是 fix-attempted → regressed 的权威转换点），
        // 也不落 dormant（在 issues 活跃追踪，recordDormant 的 excludeIds 排除）。
        if (!activeIds.has(id)) continue;
        // 三级身份对齐：resolved.key = 清单键（mapped=true 时 ≠ 表格号，记入 idMap）
        const resolved = resolveIssueIdentity(entry, { issues: state.issues, dormant: state.dormant || [] });
        if (resolved.mapped) roundIdMap[id] = resolved.key;
        consumedKeys.add(resolved.key);
        const tracked = state.issues[resolved.key];
        if (tracked) {
          dormantExcludeIds.add(id); // 翻译后仍在问题清单活跃的表格号 → dormant exclude
          // 延续条目字段继承（wf-1792073055433 空壳缺陷修复）：重报命中已追踪条目时，
          // title 缺失侧从本轮重报回填、severity 单向只升不降（dmg-r1-1，与 R1 init 的
          // 同题异号防覆盖守卫镜像）——防同题 suggestion 重报把追踪 must-fix 洗成 minor
          // 绕过 defer 红线；也防无 title 延续条目断跨轮身份锚点（下轮 L2 标题对账
          // 失配 → clean 轮无法销账 → 误判 stuck）。
          if (inheritCarryoverFields(tracked, entry)) {
            log("Carryover fields inherited for " + resolved.key + " (title/severity synced from re-report)");
          }
          // B5 顺序契约：先继承（上方，title/severity 以本轮为采信源）后转换——
          // applyCarryoverRegression 内部经 inheritCarryoverFields 同源写 severity（幂等），
          // 不重复第二份 severity 写法（C2 状态机转移单点化）。
          if (reconCount === 0 && (tracked.status === "fix-attempted" || tracked.status === "fixed")) {
            applyCarryoverRegression(tracked, entry, round);
            added++;
          }
          continue;
        }
        // 复活（6.3 delta ③ 的闭环另一半）：dormant 条目以活跃身份重新上报 →
        // 回修复队列（下方正常建 issue），并从暂存迁出——后续轮 prompt 不再注入它。
        // 判定不需要独立的标题匹配——resolveIssueIdentity 的 L2 已按标题归一查过
        // dormant，标题命中时 resolved.key 即 dormant 条目的 id（编号或标题命中殊途同归）。
        // 迁出（而非置形态 flag）：dormant 列表恒为 pending 单形态，残留已复活条目会让
        // matchByTitle 对同题产生双命中假歧义（改号重报身份分裂，C1）。
        const dormantHit = (state.dormant || []).find((d) => d.id === resolved.key);
        if (dormantHit) {
          state.dormant = state.dormant.filter((d) => d !== dormantHit);
          log("Dormant revived: " + resolved.key + " re-reported in round " + round);
        }
        const origin = computeOrigin(entry, {
          lastModifiedFiles: state.lastModifiedFiles || [],
          fixImpactFiles: state.fixImpactFiles || [],
        });
        if (!origin) log("WARN: issue " + resolved.key + " carries no files — origin not attributable");
        const revivedTitle = dormantRevivalTitle(dormantHit, entry);
        if (revivedTitle) log("Dormant revival title inherited for " + resolved.key);
        state.issues[resolved.key] = buildIssueEntry(entry, { round, openStreak: 1, origin, revivedTitle });
        added++;
      }
      state.idMap = { round, map: roundIdMap };
      // A8：R2+ merge 落盘后观测 guidance/evidence 缺失（与 R1 init 同一观测口径）
      warnMissingFields(aggEntries);
      // 聚合漏报但清单仍 open → 保留 + WARN（防静默丢失，对齐 pr-lifecycle 的
      // nextIssues 保留段）：dict 形态的 issues 不会因漏报被删除，但「无人再报」的
      // 条目若无显式信号只能等 maxRounds 兜底——让漏报成为可观测事实。
      // reconciliation 已申报（含 not-fixed）的条目不属漏报。
      const reconLedgerKeys = new Set([...reconAll].map((rid) => translateId(prevIdMap, rid, state.issues)));
      for (const [id, issue] of Object.entries(state.issues)) {
        if (!issue || issue.firstSeen === round) continue;
        if (issue.status !== "open" && issue.status !== "regressed") continue;
        if (consumedKeys.has(id) || reconLedgerKeys.has(id)) continue;
        log("WARN: ledger issue " + id + " not re-reported by this round's aggregation or reconciliation — retained (anti-silent-loss)");
      }
      if (added > 0) log("New findings tracked: " + added + " new or re-reported issue(s) in round " + round);
    }
    // dormant 落盘（merge 后：excludeIds 已并入翻译命中的活跃表格号）
    recordDormantThisRound();

    let stuck = { stuck: false };
    if (round > 1 && (reconCount > 0 || hasFixAttempted || reconFixed.size > 0)) {
      // 对账 id 翻译（表格号→清单键，清单键优先——注入段清单的 id 即清单键）：
      // L2/L3 改键后 reviewer 从 aggregated.md 抄的表格号需经 prevIdMap（上一轮
      // idMap 快照，MF-1）翻译才能
      // 命中问题清单。冲突互斥（not-fixed/escalate 优先于 fixed，保守方向）：多 reviewer
      // 并行对同一 prev_id 申报矛盾时，采信「未修好」侧——误转 fixed 会把真问题误关，
      // 误留 open 只多跑一轮，可由下轮对账纠正。
      {
        translateReconSets(reconSeen, reconEscalate, reconFixed, prevIdMap, state.issues);
      }
      // 对账通道的 dormant 分区（exec-review major-1 修复）：reviewer 对 dormant id
      // 声明 not-fixed 不经此通道建 issue（复活唯一入口 = 聚合活跃重报）
      const reconFiltered = filterDormantFromRecon(reconSeen, reconEscalate, state.dormant);
      const rec = reconcileIssues(state.issues || {}, { seenIds: reconFiltered.seen, escalateIds: reconFiltered.escalate, fixedIds: reconFixed, round, stuckThreshold });
      state.issues = rec.issues;
      state.knownRemaining = rec.knownRemaining;
      stuck = { stuck: rec.stuck, stuckIds: rec.stuckIds };
      log("Reconcile: " + Object.keys(rec.issues).length + " tracked issue(s), known-remaining: " + rec.knownRemaining.length);
      // rfl regression 维度确定性回填（tier-1 6.6，T7）：reconcile 后 regressed 数已
      // 定，为上轮 fix 的 score entry 填 regression（无 entry 时创建确定性 entry）
      if (state.fixResults && state.fixResults.length > 0) {
        state.scores = backfillFixRegression({
          scores: state.scores, fixResult: state.fixResults[state.fixResults.length - 1],
          issues: state.issues || {}, round, batch: batchIndex, cleanRound: false,
        });
      }
    } else {
      // A9（regression 回填边缘缺口）：else 分支 = reconCount===0 且无 fix-attempted
      //（aggregator 未输出条目级数据等无对账数据场景）——上轮 fix 的 regressed
      // 数本轮不可判定，此前该场景的 regression entry 永缺。以 unverifiable 模式补
      // 确定性 entry（regression=null，不诚实造 10 分）。unverifiable 为终态（W3）：
      // 回填只匹配最近一次 fix 的 entry、永不重访旧轮，该轮 regression 维度永久
      // 缺失（CLI 显示 n/a），同轮后续回填经终态 guard 不覆盖。
      if (round > 1 && state.fixResults && state.fixResults.length > 0) {
        state.scores = backfillFixRegression({
          scores: state.scores, fixResult: state.fixResults[state.fixResults.length - 1],
          issues: state.issues || {}, round, batch: batchIndex, mode: "unverifiable",
        });
      }
      const s = updateStuckState(prevMustFix, stuckCount, mustFix, stuckThreshold);
      stuckCount = s.stuckCount;
      prevMustFix = s.prevMustFix;
      stuck = { stuck: s.stuck };
    }
    // W2 §5.1 mustFixTrajectory 本轮数据点（对齐 zcode 镜像口径）：聚合 + reconcile 后
    // 的清单活跃视图——open/regressed 的 critical 条数。走到此处 = 本轮聚合成功；
    // 失败终态轮保持 null（轨迹侧剔除，不推未知值）
    roundCritical = countLedgerCritical(state.issues);
    if (stuck.stuck) {
      const stuckIds = (stuck.stuckIds || []).join(", ");
      log("Stuck: issue(s) not converging for " + stuckThreshold + " rounds: " + stuckIds + ". Stopping.");
      batchRounds.push({ round, mustFix, suggestion, agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
      state.batches.push({ index: batchIndex, name: BATCH_NAMES[batchIndex - 1], rounds: batchRounds });
      saveState(state);
      terminated = "stuck";
      finalMessage = "Batch " + batchIndex + " round " + round + ": 问题 " + stuckIds + " 连续 " + stuckThreshold + " 轮未收敛。残留: "
        + (state.knownRemaining && state.knownRemaining.length ? state.knownRemaining.join("; ") : "无 deferred");
      batchIndex = BATCHES.length + 1;
      break;
    }

    // 5.7 needs-redesign（RC-7）：fixAttempts >= maxFixAttempts 且 regressed → 终止。
    // 顺序在 stuck 之后：stuck（一直在）信息更宏观，needs-redesign（修不好）更具体，先 stuck 后 redesign。
    if (round > 1 && state.issues) {
      const redesign = findNeedsRedesign(state.issues, maxFixAttempts);
      if (redesign.length > 0) {
        const ids = redesign.map((r) => r.issue_id).join(", ");
        // 5.7 message 三要素：ID + 修复历史摘要 + 残留清单（history 全文随 state.json 落盘）
        const historySummary = redesign.map((r) => {
          const hist = (r.history || []).map((h) => "R" + h.round + ":" + h.status).join(" -> ");
          return r.issue_id + " [" + (hist || "no history") + "]";
        }).join("; ");
        log("Needs redesign: " + ids + " not converging after " + maxFixAttempts + " fix attempts. Stopping.");
        batchRounds.push({ round, mustFix, suggestion, agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
        state.batches.push({ index: batchIndex, name: BATCH_NAMES[batchIndex - 1], rounds: batchRounds });
        saveState(state);
        terminated = "needs-redesign";
        finalMessage = "Batch " + batchIndex + " round " + round + ": 问题 " + historySummary + " 经 " + maxFixAttempts
          + " 次修复仍未收敛，属于需要重新设计而非继续补丁的结构性问题，请人工介入。残留: "
          + (state.knownRemaining && state.knownRemaining.length ? state.knownRemaining.join("; ") : "无 deferred");
        batchIndex = BATCHES.length + 1;
        break;
      }

      // 5.7 新发现率收敛：连续 convergeRounds 轮新发现 <= convergeNewIssues → converged
      const newIssues = Object.values(state.issues).filter((i) => i.firstSeen === round);
      const newFindings = newIssues.length;
      const newFindingsCritical = newIssues.filter((i) => i.severity === "critical").length;
      const conv = checkConvergence({
        prevStreak: state.convergeStreak || 0, newFindings, newFindingsCritical,
        convergeNewIssues, convergeRounds,
      });
      state.convergeStreak = conv.streak;
      // MF-2/S-21 收敛门槛：新发现率收敛 ≠ 问题已解决——必须同时满足「无 open/regressed
      // 活跃条目」才允许 converged 终止。fixed 条目复发（reconcile/merge 已转 regressed）
      // 后活跃条目存在 → 不收敛，继续修复循环（默认配置下 R3 复发不再提前终止）。
      // issues 无追踪（aggregator 缺 must_fix_ids）时回退 mustFix===0 数字级判定，
      // 避免 must_fix>0 照常收敛掩盖未处理问题（S-21）。
      const trackedCount = Object.keys(state.issues || {}).length;
      const activeIssues = Object.values(state.issues || {})
        .filter((i) => i.status === "open" || i.status === "regressed");
      const noActiveIssues = trackedCount === 0 ? mustFix === 0 : activeIssues.length === 0;
      if (conv.converged && noActiveIssues && suggestion === 0) {
        // MF-2 ④：converged 消息列出 open issue ID（对齐 max-rounds 的 remainingIds 逻辑）。
        // 门槛保证正常路径此处为空；状态漂移时调用方仍能看到残留而非「无 deferred」误报。
        const remainingIds = Object.entries(state.issues || {})
          .filter(([, i]) => i.status !== "fixed" && i.status !== "deferred")
          .map(([id]) => id);
        log("Converged: new findings <= " + convergeNewIssues + " for " + convergeRounds + " rounds. Batch " + batchIndex + " done, proceeding to next batch.");
        batchRounds.push({ round, mustFix, suggestion, agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
        saveState(state);
        terminated = "converged";
        finalMessage = "Batch " + batchIndex + " round " + round + ": 新发现率收敛（连续 " + convergeRounds
          + " 轮新问题 ≤" + convergeNewIssues + "）。残留: "
          + (remainingIds.length ? remainingIds.join(", ") : "无")
          + (state.knownRemaining && state.knownRemaining.length ? "；deferred: " + state.knownRemaining.join("; ") : "");
        batchClean = true; // MF-1: 与 clean 一致，让外层 for 推进下一批（不跳过后续批次）
        break;
      }
    }

    // A4（全降级轮不驱动 fix，设计 §6.3 省轮次的兑现）：reviewer 原始计数有 must-fix
    // 但 aggregator 裁决后全部降级（mustFix===0 且活跃条目为 0）且 suggestion 也为 0 时，
    // all-clean break（reviewer 原始计数口径，见上方 every 判定）拦不住本路径——此处无检查
    // 会空转派发 fixer（fixCount++ 且无问题可修）。suggestion>0 时不得在此 break
    //（修复范围全等级，建议级问题仍需走 fix 修复），fall through 到下方 fix 阶段。
    if (mustFix === 0
      && suggestion === 0
      && reviewResults.some((r) => r.must_fix > 0)
      && (agg.must_fix_ids ? filterActiveIds(agg.must_fix_ids).length : 0) === 0
      && (agg.suggestion_ids ? filterActiveIds(agg.suggestion_ids).length : 0) === 0) {
      // 问题清单守门（第三收工点）：本轮聚合活跃条目为 0 不蕴涵清单已清——上轮 open
      // 条目本轮聚合漏报时残留仍在，此时收工 = 假 clean。有残留则跳过 fix（修复
      // 队列为空，派 fixer 只会对着全降级报告乱动）继续轮追账，且不授予 W5 跨批
      // clean 补记（本轮没真正干净，clean 补记会喂大下轮全员 skip → 注入段无消费方）。
      if (hasOpenResidue(state.issues)) {
        const residueIds = Object.entries(state.issues || {})
          .filter(([, i]) => i.status === "open" || i.status === "regressed")
          .map(([id]) => id).join(", ");
        log("All downgraded this round but ledger has unresolved issue(s): " + residueIds + " — skipping fix stage, continuing to reconcile.");
        batchRounds.push({ round, mustFix: 0, suggestion: reviewResults.reduce((a, r) => a + (r.suggestion ?? 0), 0), agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
        saveState(state);
        continue;
      }
      log("All reviewer must-fix entries adjudicated down this round — no active fix queue, skipping fix stage.");
      // F4：此处不需要 backfillFixRegression 调用（原永远命不中的防御机制已删）。第 3 轮探针实证
      // 其恒为逐字节 no-op：能到达 A4 的 R2+ 轮（round>1 且 fixResults 非空），上方
      // stuck 检测的 if/else 两分支已在相同门控与相同匹配键（round-1/batch）下分别
      // 回填过——reconcile 路径（reconCount>0 或有 fix-attempted）mode=normal、无对账
      // 数据路径 mode=unverifiable——regression 键必已存在（number 或 null），W3 终态
      // guard（键存在即不再处理）使任何后续同键调用直接短路。round=1 时 A4 的调用
      // 门控本就不满足。保留调用会误导维护者以为此处承担回填职责。
      // W5：A4 场景 reviewer 原始 must_fix>0 走了 recordAgentDirty，但裁决后全部降级
      // = 无真实问题（语义等价 clean）——对 active 中本轮 must_fix>0 的 reviewer 补记
      // recordAgentClean（快照语义对齐常规调用点：lastCleanBatch + 当时 fixCount），
      // 让「裁决降级=噪声」也推进跨批 skip（否则同 agent 后续批每批全价重扫）。
      // 本轮无 fix（fixCount 不变），批后快照比较成立。
      // F2：agg.must_fix_ids 缺失（aggregator 合法返回可不含条目级数据——schema 可选）
      // 时无条目级裁决证据——「must_fix=0」只是聚合方的一行自报数字，不能证明
      // reviewer 的 must-fix 是被裁决降级的噪声。此时弱证据不授予
      // 跨批 clean-skip（否则「跳一轮」被 shouldSkipAgent 放大为「跳到底」且该 agent
      // 永不再重扫），留待后续批全价复核。
      for (const a of agentRoundResults) {
        if (agg.must_fix_ids && a.must_fix > 0) recordAgentClean(state, a.name, batchIndex);
      }
      batchRounds.push({ round, mustFix: 0, suggestion: reviewResults.reduce((a, r) => a + (r.suggestion ?? 0), 0), agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
      saveState(state);
      batchClean = true;
      break;
    }

    // ── Fix（按聚合分组并行派发，FIXER_CONCURRENCY 组同时） ────
    phase("Fix");
    let prevHead = "";
    try {
      prevHead = require("child_process").execSync(
        "git rev-parse HEAD", { encoding: "utf-8", timeout: 10_000 }
      ).trim();
    } catch {
      // 非 git 项目（如纯文档目录）：prevHead 为空，跳过 modifiedFiles 统计
    }

    // 并行 fixer 不各自 commit（争 git index 锁 + 显式路径互相污染）——autoCommit 时
    // 各组改完留工作区，工作流收集全部 affected_files 统一显式 add + 单次 commit。
    const commitInstr = autoCommit
      ? "- Do NOT commit yourself. Leave the fixes in the working tree; the workflow stages your\n" +
        "  reported affected_files (explicit paths, NEVER git add -A / git add . — the workspace may\n" +
        "  contain unrelated untracked files) and commits once after all parallel groups finish."
      : "- Do NOT commit. Leave the fixes in the working tree (autoCommit=false).";

    // A3（guidance 链最后一跳，文件总线形态）：aggregator 聚合去重时合并各维度的
    // guidance 为最具体表述（见 buildAggregatorPrompt），随组写入 aggregate-4-fixer-<k>.md，
    // fixer 读文档定位修复点；脚本补写文档时 guidance 取自 must_fix_ids/suggestion_ids schema 数据。
    // W2 口径保持：只传活跃条目（filterActiveIds 同口径过滤），降级条目的 guidance 不进 fixer。
    // 全等级覆盖（suggestion 静默遗留修复）：修复队列 = must-fix ∪ suggestion（按 id 去重，
    // must-fix 优先）——reconcileGroups 的漏分兜底对 suggestion 同样生效，fixer 文档渲染
    // 组内全部 severity。
    const activeIdSetForFix = new Set(filterActiveIds(aggEntries));
    const activeEntriesForFix = aggEntries
      .filter((e) => e && typeof e === "object" && typeof e.id === "string" && activeIdSetForFix.has(e.id));

    // 分组（确定性 reconcile：漏分兜底独立组 + 相交合并；groups 缺失时全部归一组
    // = 旧单 fixer 行为退化）。活跃条目为 0（聚合数据不一致的罕见路径）时归一组空清单。
    const fixGroups = reconcileGroups(agg.groups, activeEntriesForFix);
    if (fixGroups.length === 0) {
      // 全 clean 轮不会走到 fix（all-clean/A4 break 拦截）；must_fix>0 / suggestion>0 而
      // 台账缺失或不足已在聚合入口双通道 fail-fast（detectLedgerDefect，dmg-r1-4），
      // 不会到这里。可达残留仅剩活跃条目为 0 且未被上游拦截的形态（如 mustFix=0 且
      // suggestion 全降级）——派单个 fixer 读报告；该轮无条目级 id，ES3 无法逐条覆盖校验。
      fixGroups.push({ id: "G1", issueIds: [], files: [], note: "no active ledger entries (aggregator returned no issue ids)" });
    }
    log("Fix: " + fixGroups.length + " group(s) — " + fixGroups.map((g) => g.id + "(" + g.issueIds.length + ")").join(", "));

    // 文件总线：fixer 的任务明细在 aggregate-4-fixer-<k>.md。由脚本从 groups +
    // must_fix_ids schema 数据确定性渲染（覆盖写）——aggregator 的 groups 可能经
    // reconcileGroups 合并/补漏（组号与 LLM 自写的文档会错位），脚本渲染保证文档与
    // 派发组严格一致；合并后的 guidance 随文档直达 fixer。
    const fixerDocPath = (g, k) => {
      const docPath = roundDir + "/aggregate-4-fixer-" + k + ".md";
      const issueObjs = g.issueIds
        .map((id) => activeEntriesForFix.find((e) => e.id === id))
        .filter(Boolean);
      const body = [
        "# Fixer task " + g.id + (g.note ? " — " + g.note : ""),
        "",
        "Parallel fixing: other groups run concurrently on disjoint files; touch only this group's files.",
        "",
      ];
      for (const e of issueObjs) {
        body.push("- " + e.id + " [" + (e.severity || "major") + "] " + (e.title || ""));
        if (Array.isArray(e.files) && e.files.length) body.push("  files: " + e.files.join(", "));
        if (typeof e.evidence === "string" && e.evidence) body.push("  evidence: " + e.evidence);
        if (typeof e.guidance === "string" && e.guidance) body.push("  guidance: " + e.guidance);
      }
      body.push(
        "",
        "Verify-first: ledger entries were independently verified by the aggregator — presume they hold.",
        "If reading the code convinces you a claim is a false positive, do NOT fix it: report it in",
        "`disputed` with concrete counter-evidence (file:line + what the aggregator's verification",
        "missed; empty or vague evidence is an ES3 violation). Disputed items do not abort the loop —",
        "a human adjudicates them after the run. If you cannot rebut, fix it.",
        "All severity levels in scope; only minor may be deferred (with a concrete reason).",
        "self_check per fix: one grep command + the expected result.",
      );
      fs.writeFileSync(docPath, body.join("\n"), "utf-8");
      return docPath;
    };

    const fixT0 = Date.now();
    const groupCalls = fixGroups.map((g, gi) => ({
      prompt: buildFixPrompt({
        header: "Fix round " + round + " (batch " + batchIndex + ", group " + g.id + "/" + fixGroups.length + ")",
        groupDocPath: fixerDocPath(g, gi + 1),
        reportPath: typeof agg.report_file === "string" ? agg.report_file : "",
        fixPrompt,
        commitInstr,
        caution: agg.fixes_caution && agg.fixes_caution.length ? agg.fixes_caution : [],
      }),
      schema: fixSchema,
      // S4：fixAgent = agentRef 路径（主线程按路径加载 + frontmatter model 传播）；
      // 未传保持现状（通用 subagent + 内联 fixPrompt）。
      model: MODEL,
      description: ((FIX_DEF && FIX_DEF.name) || "fix") + "-" + g.id,
      // fix 不设 timeoutMs = 不限时（execute-options-mapper: undefined/<=0 → 不设超时）。
      // 带写操作（改项目代码）可能很久（大重构/多文件），不应被墙钟超时打断。
      returnMeta: true,
      ...(FIX_DEF && FIX_DEF.path ? { agent: FIX_DEF.path } : {}),
    }));
    // 分批并行（FIXER_CONCURRENCY 组一批，批间串行）；fixRaws 与 groupCalls 一一对应。
    // fail-fast（B2）：Promise.all + failFastAgent——第一个结构化失败立即收敛进 catch
    // 落 fix-failure 终判，后续批不再派发（不等全批跑完）。
    const fixRaws = [];
    for (let fi = 0; fi < groupCalls.length; fi += FIXER_CONCURRENCY) {
      const chunk = groupCalls.slice(fi, fi + FIXER_CONCURRENCY);
      log("  fix batch " + (Math.floor(fi / FIXER_CONCURRENCY) + 1) + "/" + Math.ceil(groupCalls.length / FIXER_CONCURRENCY)
        + ": " + chunk.map((c) => c.description).join(", "));
      try {
        const part = await Promise.all(chunk.map((call) => failFastAgent(call, call.description)));
        fixRaws.push(...part);
      } catch (e) {
        // 结构化终止（MF-3）：与 review 路径同语义——结构化返回是必须满足的前提，
        // 不再按 F-1 前缀分诊降级（弱格式降级通道已整体拆除）。改动在工作区的组
        //（已跑完/在跑的组）如实提示接管动作。
        phaseTimings.fix = [fixT0, Date.now()];
        batchRounds.push({ round, mustFix, suggestion, agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
        state.batches.push({ index: batchIndex, name: BATCH_NAMES[batchIndex - 1], rounds: batchRounds });
        saveState(state);
        terminated = "fix-failure";
        finalMessage = "Batch " + batchIndex + " round " + round + ": fix agent 调用失败 (" + (e && e.failedLabel ? e.failedLabel : "") + ") — " + (e && e.message ? e.message : String(e))
          + "；部分组改动可能已留在工作区（未提交），恢复动作：git status 检查后手动 add+commit 或重跑 workflow";
        batchIndex = BATCHES.length + 1;
        break;
      }
    }
    if (terminated === "fix-failure") break; // 已结构化终止，退出 round 循环（MF-3）
    phaseTimings.fix = [fixT0, Date.now()];
    for (let i = 0; i < fixRaws.length; i++) {
      recordCall(buildCallRecord({
        batch: batchIndex, round, role: "fixer",
        name: groupCalls[i].description, model: MODEL, prompt: groupCalls[i].prompt, promptMode: null, meta: fixRaws[i],
      }));
    }

    // returnMeta 信封经 failFastAgent 过滤（error 形态已在上方 catch 终判），此处只对
    // value 做 parseResult；各组逐个检查后合并（单组时与旧单 fixer 行为等价）。
    const perGroupResults = [];
    for (let gi = 0; gi < fixRaws.length; gi++) {
      const raw = fixRaws[gi];
      const fxOne = parseResult(raw.value);
      const rOne = fxOne ? normalizeFixResult(fxOne) : null;
      if (!rOne) {
        // value 解析失败 → 终判（弱格式降级续跑已拆除——「改动以下轮重审为权威」的
        // 续跑形态不再存在，结构化返回失败即终止，由上游修环境后重跑）。
        log("Fix agent result invalid (" + groupCalls[gi].description + "), stopping.");
        batchRounds.push({ round, mustFix, suggestion, agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
        state.batches.push({ index: batchIndex, name: BATCH_NAMES[batchIndex - 1], rounds: batchRounds });
        saveState(state);
        terminated = "fix-failure";
        finalMessage = "Batch " + batchIndex + " round " + round + ": fix agent 结果无效 (" + groupCalls[gi].description + ")"
          + "；部分组改动可能已留在工作区（未提交），恢复动作：git status 检查后手动 add+commit 或重跑 workflow";
        batchIndex = BATCHES.length + 1;
        break;
      }
      perGroupResults.push(rOne);
    }
    if (terminated === "fix-failure") break; // 已结构化终止，退出 round 循环（MF-3）
    const fixResult = {
      fixed_count: perGroupResults.reduce((a, r) => a + (typeof r.fixed_count === "number" ? r.fixed_count : 0), 0),
      fixes: perGroupResults.flatMap((r) => r.fixes || []),
      deferred: perGroupResults.flatMap((r) => r.deferred || []),
      disputed: perGroupResults.flatMap((r) => r.disputed || []),
    };

    // ES3 硬校验（5.3 红线，全活跃问题覆盖）：(1) deferred 只允许 minor；(2) must-fix
    // 必须全进 fixes[]/disputed[]（漏修判 violation）；(3) 每个 active suggestion 必须进
    // fixes[]/deferred[]/disputed[]（suggestion-not-accounted——suggestion 静默遗留防护）。
    // 任一违规 → fix-failure（结构化终止），不得静默 clean。trackedIssues 传入
    // state.issues——deferred severity 与追踪表交叉核对（MF-4）：must-fix 被标 minor
    // 塞进 deferred 的逃逸路径在追踪表面前失效（追踪 severity 为准）。
    // rfl（tier-1 6.3）：mustFixIds/suggestionIds 传 filterActiveIds 结果——降级条目
    // 不占修复队列（计数由 aggregator 按非降级条目报，两侧口径一致）。
    // idMap（本轮表格号→清单键）只翻译 deferred/disputed 交叉核对的查表输入；
    // mustFixIds/suggestionIds 与 fixes[].issue_id 的集合比较双侧保持表格号空间
    //（同源 aggregated.md，翻译即误杀）。
    const fixIdMap = (state.idMap && state.idMap.round === round && state.idMap.map) || {};
    const es3MustFixIds = filterActiveIds(agg.must_fix_ids);
    const es3SuggestionIds = filterActiveIds(agg.suggestion_ids);
    const es3Violations = validateFixResult(fixResult, es3MustFixIds, state.issues, fixIdMap, es3SuggestionIds);
    if (es3Violations.length > 0) {
      // m7: violation 分类——deferred 非 minor / must-fix 漏修（must-fix-not-fixed）/
      // suggestion 漏处理（suggestion-not-accounted）/ disputed 申述格式非法（untracked /
      // no-evidence），finalMessage 文案区分：统一文案会把漏修误报成 defer 违规，误导修复方向
      const parts = es3Violations.map((v) =>
        v.severity === "must-fix-not-fixed"
          ? "must-fix 未在 fixes[]/disputed[] 中处理（漏修）— " + v.issue_id
          : v.severity === "suggestion-not-accounted"
            ? "suggestion 未在 fixes[]/deferred[]/disputed[] 中处理（漏修）— " + v.issue_id
            : v.severity === "disputed-untracked"
              ? "disputed 申述未命中问题清单条目 — " + v.issue_id
              : v.severity === "disputed-no-evidence"
                ? "disputed 申述缺实质反证（需 file:line + 聚合方核实遗漏点）— " + v.issue_id
                : "deferred 含非 minor 条目（must-fix 不得 defer）— " + v.issue_id + "(" + v.severity + ")"
      );
      log("ES3 violation: " + JSON.stringify(es3Violations));
      batchRounds.push({ round, mustFix, suggestion, agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
      state.batches.push({ index: batchIndex, name: BATCH_NAMES[batchIndex - 1], rounds: batchRounds });
      saveState(state);
      terminated = "fix-failure";
      finalMessage = "Batch " + batchIndex + " round " + round + ": " + parts.join("; ")
        + "（本轮各组在途编辑已留在工作区未提交，接管前先 git status 盘点）";
      batchIndex = BATCHES.length + 1;
      break;
    }

    // ES2 软校验（5.3 证据标准）：defer 理由过短/无实质 → warning 日志（不终止）
    for (const d of fixResult.deferred) {
      const reason = typeof d.reason === "string" ? d.reason : "";
      if (reason.trim().length < 20) {
        log("WARN: deferred reason too short / no concrete cost description: " + JSON.stringify(d));
      }
    }

    // 统一 commit（并行 fixer 不各自 commit——争 git index 锁 + 显式路径互相污染）：
    // 全部组完成后，收集 fixes 的 affected_files 汇总去重，显式路径 add + 单次 commit。
    // execFileSync 数组参数（路径是 LLM 产出，禁拼 shell 字符串防注入）；计划构造
    //（trim/去重/空串过滤/存在性过滤/"--" 分隔符 argv/失败外的 message 格式）在
    // planUnifiedCommit 可测纯函数（MF-1-1 抽测——本块曾零测试覆盖且真实运行失败过）。
    if (autoCommit) {
      const commitPlan = planUnifiedCommit(fixResult.fixes, { batchIndex, round, mustFix, suggestion }, fs.existsSync);
      for (const p of commitPlan.skippedPaths) {
        log("WARN: affected_file 不存在，跳过 staging（fixer 误报或文件已删除）: " + p);
      }
      if (commitPlan.stagePaths.length === 0) {
        if (fixResult.fixes.length > 0) {
          log("WARN: fixes reported no storable affected_files — cannot stage explicitly; changes left in the working tree (next round reviews via git diff)");
        }
      } else {
        try {
          require("child_process").execFileSync("git", commitPlan.addArgs, { stdio: "pipe", timeout: 30_000 });
          require("child_process").execFileSync("git", commitPlan.commitArgs, { encoding: "utf-8", timeout: 60_000 });
          log("Unified commit (" + commitPlan.stagePaths.length + " files): " + commitPlan.commitMsg);
        } catch (e) {
          // 提交前自动检查（pre-commit hook）拦截 → 环境恢复 agent 读报错、执行报错写明的
          // 环境恢复命令，然后重跑同一 commit 计划（对齐 dev-merge-gates 同源机制
          // 2026-09-30）。职责边界：agent 只做环境恢复，git 命令仍由脚本执行——重跑结果
          // 即裁判；需要改文件内容/检查器本身才能恢复的失败照常 fix-failure 终判交人工。
          const stderrText = e && e.stderr ? String(e.stderr).trim() : "";
          const errMsg = (e && e.message ? e.message : String(e)) + (stderrText ? " | stderr: " + stderrText : "");
          log("Unified git add/commit failed: " + errMsg + " — dispatching env-fix agent then retrying");
          let envNote = "";
          try {
            const envRaw = await agent({
              prompt: [
                "git add/commit 被提交前自动检查（pre-commit hook）拦截，报错输出如下。",
                "若报错文本写明了恢复动作（环境修复命令，如包管理器存储路径修复），执行它们，然后回复「已执行：<命令与结果>」；",
                "若需要修改仓库内任何文件才能恢复，不要动手——回复「需人工处置：<原因>」。",
                "红线：绝不修改任何文件内容；绝不执行 git add/commit；绝不跳过检查（禁 --no-verify 与 SKIP_* 变量）；无法靠环境命令解决的失败如实说明，绝不绕过。",
                "",
                "失败命令：git " + commitPlan.addArgs.join(" ") + " && git " + commitPlan.commitArgs.join(" "),
                "报错输出：" + errMsg.slice(0, 4000),
              ].join("\n"),
              description: "commit-env-fix-b" + batchIndex + "-r" + round,
              model: MODEL,
              timeoutMs: 7_200_000, // 2h（2026-10-26 用户裁决：agent 墙钟全部 >1h）
              returnMeta: true,
            });
            envNote = envRaw && typeof envRaw.value === "string" ? envRaw.value : "";
            log("env-fix agent replied: " + envNote.slice(-200));
          } catch (envErr) {
            envNote = "env-fix agent failed: " + (envErr && envErr.message ? envErr.message : String(envErr));
            log(envNote);
          }
          try {
            require("child_process").execFileSync("git", commitPlan.addArgs, { stdio: "pipe", timeout: 30_000 });
            require("child_process").execFileSync("git", commitPlan.commitArgs, { encoding: "utf-8", timeout: 60_000 });
            log("Unified commit succeeded after env fix (" + commitPlan.stagePaths.length + " files): " + commitPlan.commitMsg);
          } catch (e2) {
            const stderrText2 = e2 && e2.stderr ? String(e2.stderr).trim() : "";
            const errMsg2 = (e2 && e2.message ? e2.message : String(e2)) + (stderrText2 ? " | stderr: " + stderrText2 : "");
            log("Unified git add/commit failed after env fix: " + errMsg2);
            // ── content 补修子循环（单源 shared 段 contentRepairLoop；设计 commit-content-self-heal
            //    路线 B 的 pi 形态适配）：env 恢复重跑仍败 = 恢复需改仓库内文件——派补修 agent
            //    按报错原文补全 → git status 快照差集对账 → 显式路径 add → 重跑同一 commit 计划，
            //    上限 MAX_COMMIT_REPAIRS 次；终态信息全集（buildRepairFailureMessage）。
            //    execFileSync 异常统一包 CmdResult（exitCode 取 e.status，非零缺失按 1——
            //    spawn 类异常无 status）。补修 agent 走 ajv schema（平台校验+parse），
            //    失败信封转 undefined 统一进 isValidRepairReport 校验路径。
            const MAX_COMMIT_REPAIRS = 2;
            const commitRepairSchema = {
              type: "object",
              properties: {
                repairedFiles: { type: "array", items: { type: "string" } },
                note: { type: "string", minLength: 1 },
              },
              required: ["repairedFiles", "note"],
              additionalProperties: false,
            };
            const runGit = (args, timeoutMs) => {
              try {
                const out = require("child_process").execFileSync("git", args, { stdio: "pipe", encoding: "utf-8", timeout: timeoutMs });
                return { exitCode: 0, stdout: typeof out === "string" ? out : String(out ?? ""), stderr: "" };
              } catch (err) {
                return {
                  exitCode: typeof err.status === "number" ? err.status : 1,
                  stdout: err.stdout ? String(err.stdout) : "",
                  stderr: err.stderr ? String(err.stderr) : (err.message ? String(err.message) : ""),
                };
              }
            };
            const repairOutcome = await contentRepairLoop({
              roundLabel: "Batch " + batchIndex + " round " + round,
              maxRepairs: MAX_COMMIT_REPAIRS,
              initialErr: errMsg2.slice(0, 4000),
              initialExitCode: typeof e2.status === "number" ? e2.status : 1,
              retryCommit: () => runGit(commitPlan.commitArgs, 7_200_000), // 2026-10-26 用户裁决：commit 带 pre-commit 钩子，原 60s 必炸
              stageFiles: (ps) => runGit(["add", "--", ...ps], 7_200_000),
              dirtyPaths: () => {
                const st = runGit(["status", "--porcelain"], 7_200_000);
                if (st.exitCode !== 0) {
                  throw new Error("git status --porcelain 失败（exit " + st.exitCode + "）: " + st.stderr);
                }
                return parsePorcelain(st.stdout);
              },
              askRepairAgent: (attemptNo, prompt) =>
                agent({
                  prompt,
                  description: "commit-content-fix-b" + batchIndex + "-r" + round + "-a" + attemptNo,
                  model: MODEL,
                  schema: commitRepairSchema,
                  timeoutMs: 7_200_000, // 2h（2026-10-26 用户裁决：agent 墙钟全部 >1h）
                  returnMeta: true,
                }).then((raw) => (raw && !raw.error && raw.value !== undefined ? raw.value : undefined)),
              log,
            });
            if (repairOutcome.outcome !== "repaired") {
              batchRounds.push({ round, mustFix, suggestion, agents: agentRoundResults, modifiedFiles: [], phaseTimings, critical: roundCritical });
              state.batches.push({ index: batchIndex, name: BATCH_NAMES[batchIndex - 1], rounds: batchRounds });
              saveState(state);
              terminated = "fix-failure";
              finalMessage = "Batch " + batchIndex + " round " + round + ": " + buildRepairFailureMessage(repairOutcome, envNote.slice(-200));
              batchIndex = BATCHES.length + 1;
              break;
            }
            log("Unified commit succeeded after content repair (" + repairOutcome.tries + " repair attempt(s), files: " + repairOutcome.allRepairFiles.join(", ") + ")");
          }
        }
      }
    }

    // affected_files 并入 state.fixImpactFiles（5.3/5.5）：recheck scope = modifiedFiles ∪ fixImpactFiles
    //（收集归一与统一 commit 的 stagePaths 同构——collectAffectedFiles 单一实现；此处
    // 不过滤存在性：impact 语义是"fixer 声称触碰过"，误报路径也应进 recheck 观察侧）
    state.fixImpactFiles = collectAffectedFiles(fixResult.fixes);

    // m4: 先初始化容器——aggregator 合法返回可不含 must_fix_ids（schema 可选）→
    // R1 初始化跳过 → state.issues undefined；此处初始化保证 deferred
    // 写入与 knownRemaining 同步链路生效（否则 knownRemaining 恒空，deferred 跨轮继承整链失效）
    if (!state.issues) state.issues = {};
    // 5.1：fix 结果标记 fix-attempted（ID 对账驱动）+ fixResults 写入状态存档（R2+ prompt 输入）
    // 归一化查表（findIssueKey，与 ES3 同键空间）：fix agent ID 漂移（"mf-1"/
    // "MF-1 (fixed)"）不再丢匹配——精确键查表时 issue 停留 open，reconcile 无
    // fix-attempted 可转 fixed/regressed，needs-redesign 出口对该类 ID 静默失效。
    // 查表前先经 idMap 翻译（fixer 申报表格号，L2/L3 改键后需翻译到清单键；翻译
    // miss 回退原值走归一化兜底 = 现状行为）。
    for (const f of fixResult.fixes) {
      if (f && typeof f.issue_id === "string") {
        const trackedKey = findIssueKey(state.issues, translateId(fixIdMap, f.issue_id, state.issues));
        if (trackedKey) {
          state.issues[trackedKey].status = "fix-attempted";
          state.issues[trackedKey].history.push({ round, status: "fix-attempted" });
        }
      }
    }
    // 5.3-4 deferred 写入 state.issues（known-remaining 跨轮继承链路）：deferred 条目
    // 以 status=deferred 入 issues，据此生成 knownRemaining 传给 R2+ prompt。
    // ID 已存在（曾被修复/降级，含大小写/尾注漂移）→ 更新状态 + reason；
    // 不存在（S-x minor）→ 新建。漂移 ID 归一化匹配防止幽灵条目（原条目仍 open 阻塞收敛）。
    for (const d of fixResult.deferred) {
      if (!d || typeof d.issue_id !== "string" || !d.issue_id) continue;
      const reason = typeof d.reason === "string" ? d.reason : "";
      const trackedKey = findIssueKey(state.issues, translateId(fixIdMap, d.issue_id, state.issues));
      if (trackedKey) {
        state.issues[trackedKey].status = "deferred";
        state.issues[trackedKey].deferredReason = reason;
        state.issues[trackedKey].history.push({ round, status: "deferred" });
      } else {
        state.issues[d.issue_id] = {
          firstSeen: round, severity: "minor", status: "deferred",
          deferredReason: reason,
          history: [{ round, status: "deferred" }], fixAttempts: 0,
        };
      }
    }
    // 2026-09-23 disputed 申述写入记录：格式合法的申述（ES3 已把关）转 status=disputed 并记
    // state.disputed——不阻塞收敛（hasOpenResidue/活跃判定只认 open/regressed；reviewer
    // 不再重报则条目自然退出视野，重报则按既有 dedup 复活进修复队列，滥用被 stuck 熔断
    // 兜住）。收敛/clean 终态存在未裁决申述时升级 needs-human（见脚本尾部）。
    for (const d of fixResult.disputed || []) {
      if (!d || typeof d.issue_id !== "string" || !d.issue_id) continue;
      const evidence = typeof d.evidence === "string" ? d.evidence : "";
      const trackedKey = findIssueKey(state.issues, translateId(fixIdMap, d.issue_id, state.issues));
      if (trackedKey) {
        state.issues[trackedKey].status = "disputed";
        state.issues[trackedKey].disputeEvidence = evidence;
        state.issues[trackedKey].history.push({ round, status: "disputed" });
        if (!Array.isArray(state.disputed)) state.disputed = [];
        state.disputed.push({
          id: trackedKey,
          title: state.issues[trackedKey].title || "",
          severity: state.issues[trackedKey].severity || "unknown",
          evidence,
          round,
        });
      }
    }
    // known-remaining 同步更新：deferred 在本轮 fix 后即生效，R2+ prompt 立即消费
    // （不依赖下轮 reconcile 才生成——否则滞后一轮，reviewer 本轮看不到 deferred 清单）
    state.knownRemaining = computeKnownRemaining(state.issues);
    if (!state.fixResults) state.fixResults = [];
    // 每轮单条目；fixResults 三处消费点（R2 prompt / 打分回填 / 对账段标注）全取
    // [length-1] 当上轮结果，双条目会让一侧信息静默丢失。
    state.fixResults.push({
      ...fixResult,
      round, // round 供对账段标注轮号（S-3）
    });

    // W2 §5.2：每轮 fix 后逐问题对账落盘（result.json）——disposition 词表
    // fixed|not-fixed|disputed|regressed，由 fix 完成后的清单态映射（全量快照，
    // 与 zcode 镜像同构）；issueId = 清单键（跨轮稳定身份）。
    // 写盘点在清单状态写入（fix-attempted/deferred/disputed）全部完成后。
    writeAnalysisJson(
      roundDir + "/result.json",
      buildRoundReconciliation(fixResult, state.issues, fixIdMap),
    );

    // `?? mustFix` 回退：normalizeFixResult 保证 fixed_count 为 number（fail-fast 后
    // 不存在降级轮 fixed_count 缺失形态），回退仅防御归一化边缘。
    const fixedCount = fixResult.fixed_count ?? mustFix;
    totalFixed += fixedCount;
    // fixCount++ / roundHasFix 照常——保守方向（fix-attempted 已发生），
    // clean agent 不因此跨批跳过、recheckAfterFix 强回归重派打开，未验证的 fix 逃不过重审
    state.fixCount++;
    roundHasFix = true;

    let modifiedFiles = [];
    if (prevHead) {
      try {
        const out = require("child_process").execSync(
          "git diff --name-only " + prevHead, { encoding: "utf-8", timeout: 10_000 }
        ).trim();
        modifiedFiles = out ? out.split("\n") : [];
      } catch { /* empty */ }
    }
    batchRounds.push({ round, mustFix, suggestion, agents: agentRoundResults, modifiedFiles, phaseTimings, critical: roundCritical });
    // M4: 批内即时字段——下轮 scoped 分支（recheckAfterFix=true）从
    // state.lastModifiedFiles 读本批 fix 的真实改动文件（git 实测兜底）
    state.lastModifiedFiles = modifiedFiles;
    saveState(state);

    log("Fixed " + fixedCount + " issue(s). Total: " + totalFixed + ". Modified " + modifiedFiles.length + " file(s). Continuing...");
  }

  if (batchIndex > BATCHES.length) break; // 已终止

  state.batches.push({ index: batchIndex, name: BATCH_NAMES[batchIndex - 1], rounds: batchRounds });

  terminated = resolveBatchTerminated(batchClean, terminated);
  if (terminated === "max-rounds") {
    // 该批达到 maxRounds 仍残留 must-fix → fail-fast，不进入后续批。
    // 5.9 残留清单：未 fixed 的 issues（status != fixed/deferred）+ known-remaining。
    const remainingIds = state.issues
      ? Object.entries(state.issues)
          .filter(([, i]) => i.status !== "fixed" && i.status !== "deferred")
          .map(([id]) => id)
      : [];
    finalMessage = "Batch " + batchIndex + " (" + BATCH_NAMES[batchIndex - 1] + ") 达到 maxRounds=" + maxRounds
      + " 仍有 must-fix，终止整个 workflow。残留: "
      + (remainingIds.length ? remainingIds.join(", ") : "(issues 未追踪)")
      + (state.knownRemaining && state.knownRemaining.length ? "；deferred: " + state.knownRemaining.join("; ") : "");
    log(finalMessage);
    saveState(state);
    batchIndex = BATCHES.length + 1;
    break;
  }
  saveState(state);
  log("=== Batch " + batchIndex + " (" + BATCH_NAMES[batchIndex - 1] + ") CLEAN ===");
}

/** 终态残留问题结构化清单（B2，与 zcode 原生版 remaining 字段对齐）：
 *  status != fixed/deferred 即视为残留（与 message 里的残留 ID 同源口径）。
 *  抽成函数是为了让 review-fix-loop-script.test.ts 的 extractFn 机制能直测；
 *  返回统一 id/title/severity/status 四字段——消费方（主 agent / pr-lifecycle
 *  consumeNestedResult）不需再正则拆 message 字符串。
 * @param issues state.issues（{id: entry} 映射；可为 undefined，空态返回 []）
 */
function buildRemaining(issues) {
  return Object.entries(issues || {})
    .filter(([, i]) => i && i.status !== "fixed" && i.status !== "deferred")
    .map(([id, i]) => ({ id, title: i.title || "", severity: i.severity || "unknown", status: i.status }));
}

log("\n=== Loop Complete ===");
saveState(state);

// B2（2026-09-20 与 zcode 原生版对齐）：终态残留问题的**结构化**清单——此前只把残留 ID
// 拼进 message 字符串，调用方（主 agent / pr-lifecycle 的 consumeNestedResult）只能正则
// 拆字符串；给出 id/title/severity/status 四字段后，「converged 却 remaining 非空」这类
// 自相矛盾终态在消费侧可机器判定。残留口径 = status != fixed/deferred（与 message 同源）。
const remaining = buildRemaining(state.issues);

// 2026-09-23 disputed 申述裁决权移交：收敛/clean 终态若存在未裁决申述，升级 needs-human
//——修复成果照常入账（commit 已完成），人类按 result.disputed 的反证逐项裁决后处置
//（真问题修复重跑 / 误报 ack）。stuck/needs-redesign/max-rounds/*-failure 保持原终态，
// state.disputed 仍随 result 带出供参考。
const disputedOutstanding = Array.isArray(state.disputed) ? state.disputed : [];
if ((terminated === "clean" || terminated === "converged") && disputedOutstanding.length > 0) {
  terminated = "needs-human";
  finalMessage += " " + disputedOutstanding.length + " disputed item(s) pending human adjudication: "
    + disputedOutstanding.map((d) => d.id).join(", ");
}

const result = {
  batches: BATCHES.length,
  totalFixed,
  terminated,
  targetType,
  target,
  runDir: RUN_ROOT,
  // B2：残留问题结构化清单（消费方可机器判定「converged 却 remaining 非空」类矛盾终态）
  remaining,
  // disputed 申述清单（needs-human 终态的主要消费方；人类按 evidence 逐项裁决）
  disputed: disputedOutstanding,
  // 5.9 terminated 透出：非 clean 时 message 含终止原因 + 残留 ID 清单 + deferred 理由
  // （stuck/needs-redesign/converged/max-rounds/*-failure 均由 finalMessage 承载）。
  // 渲染层特判（launcher 对 terminated 非 clean 的视觉区分）留 TODO：当前 tool 结果
  // 已含完整 message，主 agent 可直接感知差异。
  // 5.9 视觉区分：非 clean 终止加 [UNRESOLVED] 前缀（tool 结果即主 agent 可见层，
  // launcher 透传 message——无需跨模块渲染特判，W5C3 决策更新）
  message: terminated === "clean"
    ? "All batches clean. " + totalFixed + " issue(s) fixed total. State: " + STATE_FILE
    : terminated === "converged" || terminated === "needs-human"
      ? (terminated === "needs-human" ? "[NEEDS-HUMAN] " : "") + finalMessage + " " + totalFixed + " issue(s) fixed total. State: " + STATE_FILE
      : "[UNRESOLVED] " + finalMessage + ". State: " + STATE_FILE,
};

// ── W2 终态落盘（§5.1 run.json + §5.2 final.json）：单一终态写盘点，所有终止路径
//（clean/converged/needs-human/stuck/needs-redesign/max-rounds/*-failure）在此汇合。
// mustFixTrajectory = 逐轮 critical 活跃计数序列（batchRounds.critical 扁平化，剔除
// 未聚合轮的 null——失败终态轮无聚合数据不推，数字序列与 zcode 镜像同构）。
const mustFixTrajectory = state.batches.flatMap((b) =>
  ((b && Array.isArray(b.rounds)) ? b.rounds : [])
    .map((r) => (r && typeof r === "object" && typeof r.critical === "number") ? r.critical : null)
    .filter((v) => v !== null),
);
const totalRounds = state.batches.reduce((a, b) => a + ((b && Array.isArray(b.rounds)) ? b.rounds.length : 0), 0);
try {
  // 轮转归档前置（§5.1 防覆盖）：同 runId 重放（startedAt 相同）直接覆写；不同
  // startedAt 的旧 run.json 先归档为 run-<旧startedAt 冒号换连字符>.json——该族同
  // topic 重跑覆盖 round 产物是既有语义，run 级分析终态不随之冲掉。
  const runJsonPath = RUN_ROOT + "/run.json";
  const runRotation = rotateRunJson({
    runJsonPath,
    startedAt: state.meta.startedAt,
    read: (p) => fs.readFileSync(p, "utf-8"),
    rename: (src, dst) => fs.renameSync(src, dst),
  });
  if (runRotation.archived) log("Archived previous run.json -> " + runRotation.archivePath);
  writeAnalysisJson(runJsonPath, buildRunManifest({
    projectRoot: RUN_PROJECT_ROOT,
    worktreePath: RUN_WORKTREE_PATH,
    branch: RUN_BRANCH,
    baseCommit: lockedBase.hash || "",
    headCommit: RUN_HEAD_COMMIT,
    // attempt 恒 1——本循环族无 attempt 机制（同 HEAD 重跑覆盖写 round 产物属既有
    // 预期语义），run.json 防覆盖由上方轮转归档承担（与 zcode 镜像同口径）
    attempt: 1,
    model: MODEL || null,
    startedAt: state.meta.startedAt,
    endedAt: new Date().toISOString(),
    terminated,
    rounds: totalRounds,
    mustFixTrajectory,
  }));
  // final.json（§5.2）：return 契约全集直写 + 计算字段二分（fixAttemptsMax /
  // mustFixTrajectory）——return 有的盘上必须有，字段集由 buildFinalDoc 锁定。
  writeAnalysisJson(RUN_ROOT + "/final.json", buildFinalDoc(result, {
    issues: state.issues,
    mustFixTrajectory,
  }));
} catch (e) {
  log("WARN: failed to write run.json/final.json — " + (e && e.message ? e.message : String(e)));
}

return result;
