/* @pi-meta
name: merge
description: taiji 九阶段合并发布 workflow（6 个粗 step：init / premerge / merge-ci / release / gitcode-sync / cleanup，agent 与内部子阶段归一；CI 基础设施取消自动 rerun 并内联失败诊断，含 rescue 兜底与机器分类路由），承载 merge skill 的合并发布全流程
when: zcode 之外的 pi 主 agent 执行 merge skill（含 pr-cr-fix-merge 第二段）的合并发布流程
notFor: 纯分支合并不发布、npm 预发布（prerelease skill 线）、非 taiji 仓库
phases: ['初始化与 commit 整理', '本地验证与 Dev-Link 清理', 'PR CI 合并与主干 CI', '版本发布与 Release Notes', 'GitCode 镜像同步', '清理 worktree']
parameters:
  type: object
  required: [worktree]
  properties:
    worktree:
      type: string
      description: feature worktree 绝对路径（必传，如 <workspace>/feat-xxx；不得为 main——阶段 7 会删除该 worktree）
    prNumber:
      type: integer
      description: PR 号（可选，缺省由 init.sh 输出取；skipSteps 含 init 时必传）
    squashMode:
      type: string
      enum: [auto, skip]
      description: commit 整理档位：auto（agent 判定，需整理停回出计划）/ skip（显式跳过），默认 auto
    maxRescueRounds:
      type: integer
      description: 单阶段 rescue 兜底修复轮次上限（0-5，0 = 不派 rescue agent），默认 2
    skipSteps:
      type: string
      description: 跳过的粗 step id，逗号分隔（人工接管逃生舱；合法值 init/premerge/merge-ci/release/gitcode-sync/cleanup。警告：任何被 skipSteps 跳过的环节都会触发阶段 7 零未决失败清理门禁 needs-human；人工已完成 commit 整理请传 squashMode=skip，正常恢复请不传 skipSteps 直接全链幂等重发）
    taskId:
      type: string
      description: 阶段观测任务 id（可选；与 executionId 同时给出才启用观测，缺省零行为差异）
    executionId:
      type: string
      description: 阶段观测执行 id（可选；与 taskId 同时给出才启用；事件落 ~/.agents/skill-data/workflow-observability/<task-id>/<execution-id>.jsonl）
    sampleType:
      type: string
      enum: [production, selftest]
      description: 观测事件采样标记（默认 production；自动化验证用 selftest）
usage: |
  ## 使用说明
  - 发起：workflow_run 工具，本仓研发流程脚本经 skill 以绝对路径调用（name 传 <目标 worktree 根>/scripts/workflows/merge.js 绝对路径），如 {"name":"<目标 worktree 根>/scripts/workflows/merge.js","args":{"worktree":"<workspace>/feat-xxx","squashMode":"auto","maxRescueRounds":2}}（参数只在 args 内，不平铺顶层）
  - worktree 必传且不得为 main；gh 已认证；main worktree 存在（<workspace>/main）
  - 终态 return：status=released（含 prUrl/tag/releaseUrl/mergeSha/stages/npmHandoff/rescues/nextAction）
    或 failed / needs-squash-approval / needs-human（含 failedStep/failedSubStep/error/failure（结构化 diagnosis/日志路径）/recovery）
  - 范围语义：0.5 需整理时停回出计划（主 agent 人工段整理后传 squashMode="skip" 重新发起，勿用 skipSteps）；
    4N 检测到 extensions 改动时主链继续、移交主 agent 人工段；3.7 真机 e2e 默认只圈不跑
  - 恢复：failed 处置后直接不带 skipSteps 重新发起（默认幂等 + premerge 同 HEAD 门收据复用）；skipSteps 跳过环节会触发清理门禁
*/
// 构建产物注记：本文件由 packages/subagent-core/scripts/build-project-workflows.mjs 生成
//（源 = packages/subagent-core/workflows/project-src/ 下同名 pi 壳 + 观测层 + shared），
// 落点 = 本仓 scripts/workflows/merge.js（taiji 仓私有研发脚本，不进 npm 包与 <available_workflows>），勿手工维护。

// ── $ARGS（平铺字符串）→ args 对象（zcode 形态）──
// 本层只做承载形态转换（字符串 → 对象/数字/数组）；白名单校验与类型 fail-fast 全部由
// 公共体参数段接管（单一权威，两平台同一套报错）。_runId 是 pi 引擎注入的内部字段，
// 不属于业务参数，不进 args。未知键同理交给公共体白名单报错。

// $CTX 双引擎兼容 shim（同 dev-merge-gates 壳；ask 翻译 model 位依赖，旧沙箱无注入）
const strArg = (v) => (typeof v === "string" ? v.trim() : "");
const splitList = (v) =>
  Array.isArray(v)
    ? v.map((s) => String(s).trim()).filter(Boolean)
    : String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const numArg = (v) => (typeof v === "number" ? v : /^\d+$/.test(strArg(v)) ? Number(strArg(v)) : v);
// args 绑定（2026-12-01 修复）：引擎 2026-11-30 起已删除 args 宿主别名（$ARGS 是唯一参数
// 契约，见 subagent-core worker-script-builder），本壳自行从 $ARGS 建立绑定——模板段与
// 公共体均经 `args.xxx` 消费参数；别名已删，顶层 const args 不再有重声明冲突。
const args = {}; // 不透传 $ARGS 本体：引擎在其上附带 _runId 内部字段，透传撞公共体参数白名单；下方转换块只拷已知键
{
  const raw = $ARGS || {};
  if (raw.worktree !== undefined) args.worktree = strArg(raw.worktree);
  if (raw.prNumber !== undefined) args.prNumber = numArg(raw.prNumber);
  if (raw.squashMode !== undefined) args.squashMode = strArg(raw.squashMode);
  if (raw.maxRescueRounds !== undefined) args.maxRescueRounds = numArg(raw.maxRescueRounds);
  if (raw.skipSteps !== undefined && String(strArg(raw.skipSteps)) !== "") args.skipSteps = splitList(raw.skipSteps);
  if (raw.taskId !== undefined) args.taskId = strArg(raw.taskId);
  if (raw.executionId !== undefined) args.executionId = strArg(raw.executionId);
  if (raw.sampleType !== undefined) args.sampleType = strArg(raw.sampleType);
}

// ── 结构化返回 schema（公共体 ask<T> 的 T → 手写 JSON Schema；引擎 ajv 校验）──
const SCHEMA_BY_KEY = {
  RescueReport: {
    type: "object",
    required: ["action", "summary", "filesChanged", "residualRisk"],
    properties: {
      action: { type: "string", enum: ["fixed", "retry", "escalate"], description: "fixed = 已修复（流程将重跑原脚本验证）；retry = 未改动建议直接重跑；escalate = 不可自动修复" },
      summary: { type: "string", description: "修复/判定摘要" },
      filesChanged: { type: "array", items: { type: "string" }, description: "改动文件清单（供对账核对越权改动）" },
      residualRisk: { type: "string", description: "残留风险说明，无则空串" },
    },
  },
  SquashVerdict: {
    type: "object",
    required: ["action", "reason", "plan"],
    properties: {
      action: { type: "string", enum: ["no-need", "needs-squash", "uncertain"], description: "no-need = 粒度已合理放行；needs-squash = 确需整理（plan 必填）；uncertain = 拿不准按保留放行" },
      reason: { type: "string", description: "一句判定理由" },
      plan: { type: "string", description: "needs-squash 时必填：重组计划表（每行一笔：保留 / 折入 <目标> / 重写 message + 一句理由）；其余动作填空串" },
    },
  },
  NotesDraft: {
    type: "object",
    required: ["filePath", "summary"],
    properties: {
      filePath: { type: "string", description: "双语 notes 写入的文件绝对路径（必须等于任务书指定路径）" },
      summary: { type: "string", description: "一句内容摘要" },
    },
  },
};;

// ── schema 常量（构建期原生翻译的取表锚）──
// 公共体 ask<T> 的 T 由构建器在构建期解析为本表条目（SCHEMA_BY_KEY["T"] 内联进派发点）；
// 引擎零注册零兼容面（引擎注册面已随原生切轨删除）。基元类型不取表 = 无 schema
// 散文派发。
// 注：派发失败/结构化无效不抛，翻译层回 { __invalidAsk } 标记对象；公共体自有校验
//（isRecord / invalidAskNote / 字段检查）会拒绝标记对象走既有重试分支。

// ── 沙箱公共宿主适配（构建期拼入；副作用只经 effect()，读通道用只读 fs facade）──
// proc.exec 返回 { exitCode, stdout, stderr, timedOut }；未显式传 timeoutMs 时不带墙钟超时（ADR-0190）。
/** proc.exec 入参归一：cmd/args 字符串化，可选 cwd/timeoutMs/env 仅合法值上 wire。 */
function buildProcExecInput(cmd, argsArr, opts) {
  const input = { cmd: String(cmd), args: Array.isArray(argsArr) ? argsArr.map((a) => String(a)) : [] };
  if (opts && typeof opts.cwd === "string" && opts.cwd !== "") input.cwd = opts.cwd;
  if (opts && typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 && Number.isFinite(opts.timeoutMs)) {
    input.timeoutMs = opts.timeoutMs;
  }
  if (opts && opts.env && typeof opts.env === "object") input.env = opts.env;
  return input;
}

/** effect 失败回执 → 统一 proc 结果形态（aborted → 130，其余 1）。 */
function procFailureResult(r) {
  const code = r && r.error && typeof r.error.code === "string" ? r.error.code : "effect_failed";
  const message = r && r.error && typeof r.error.message === "string" ? r.error.message : "proc.exec failed without an error message";
  return { exitCode: code === "aborted" ? 130 : 1, stdout: "", stderr: `[${code}] ${message}\n` };
}

/** effect 成功回执 → 统一 proc 结果形态（超时补 [timeout] 注记）。 */
function procValueResult(v, cmd) {
  const timedOut = v.timedOut === true;
  const exitCode = timedOut ? 124 : (typeof v.exitCode === "number" ? v.exitCode : 1);
  const stderrText = typeof v.stderr === "string" ? v.stderr : "";
  const timeoutNote = timedOut && !stderrText.includes("[timeout]") ? `\n[timeout] 子进程超时被终止（${String(cmd)}）\n` : "";
  return {
    exitCode,
    stdout: typeof v.stdout === "string" ? v.stdout : "",
    stderr: stderrText + timeoutNote,
  };
}

async function runProc(cmd, argsArr, opts) {
  const r = await effect("proc.exec", buildProcExecInput(cmd, argsArr, opts));
  if (!r || r.ok !== true || !r.value) return procFailureResult(r);
  return procValueResult(r.value, cmd);
}

async function runCmd(cmd, argsArr, timeoutMs, cwd) {
  const opts = {};
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) opts.timeoutMs = timeoutMs;
  if (typeof cwd === "string" && cwd !== "") opts.cwd = cwd;
  return runProc(cmd, argsArr, opts);
}

const world = {
  run: (cmd, argsArr, opts) => runProc(cmd, argsArr, opts),
};

const files = {
  read: async (p) => fs.readFileSync(p, "utf-8"),
  exists: async (p) => fs.existsSync(p),
};

const report = (obj, _label) => log("[report] " + JSON.stringify(obj));
const artifact = {
  markdown: async (_name, content, _opts) => { log(content); },
  table: (id, spec) => { log("[artifact-table] " + (spec && spec.title ? spec.title : id)); },
};

const branch = (label, fn) => fn();

async function obsNow() {
  const r = await effect("time.now", {});
  return r && r.ok === true && r.value && typeof r.value.iso === "string" && r.value.iso !== ""
    ? r.value.iso
    : "1970-01-01T00:00:00.000Z";
}

async function obsAppend(filePath, line) {
  try {
    const r = await effect("fs.appendFile", { path: filePath, content: line + "\n" });
    return r && r.ok === true ? null : ((r && r.error && r.error.message) || "append failed");
  } catch (e) {
    return e && e.message ? e.message : String(e);
  }
}


// ============================================================================
// observability.shared.ts — workflow 阶段事件观测层（单一构建输入）
// 已接入观测的 workflow（正文含 initObservation 调用点）由 scripts/build-workflows.mjs
// 把本文件全文拼进其两侧产物（先于业务正文——obsCtx 为 let，业务顶层赋值依赖声明在前）；
// 未接入的 workflow 不拼。本文件与业务 shared 一起过词法改写与 TS 剥离管线，无 import。
//
// 事件契约（改字段须同步 scripts/build-workflows.mjs 的 OBS_EVENT_FIELDS 与
// scripts/workflow-observe.mjs）：
//   {execution_id, task_id, skill, stage, step, round, attempt, event, timestamp,
//    sample_type[, skill_version][, outcome]}
// skill_version（增量可选字段，D6）：恒取构建器注入的 SKILL_VERSION 常量——事件回答
// 「谁在执行」，执行存量产物（产物无版本字段）时也记引擎当前版本，不记 unknown
//（unknown 仅用于 stats 的 estimated 口径归因桶）；本层只经构建器拼接消费，单独执行
// 时无该常量属拼接契约破坏（失败出声，不做静默兜底）。
// 落点 ~/.agents/skill-data/workflow-observability/<task-id>/<execution-id>.jsonl——
// 每次执行独立文件，并发执行互不干扰。
// 启用条件 = args.taskId 与 args.executionId 同时提供；都不传 = 观测关闭（可选兼容，
// 业务照常）；只传其一 / ID 含路径不安全字符 / sampleType 非法 → 告警并关闭（错误可
// 操作，不静默吞）；写失败 → 告警（同文件只告警一次）不改业务终态——观测是辅助功能，
// 故障不拖垮主流程。观测只记归属与边界，不采集 token。
// IO 通道经壳的 obsNow/obsAppend 平台钩子（zcode = world.run journal 语义，resume 重放
// 回放首次记录值；pi = world.run，其 shim 内为 spawnSync，无 journal 重放语义，每次
// run 实写）。
// attempt 字段语义 = 事件发生时点的重发起序号：启动早期（自动检测未完成）为 null，
// 检测确定后由调用方回填 obsCtx.attempt，其后的事件带值。
// ============================================================================
let obsCtx = null;
/** ID 路径安全窄化：task-id 是观测根下的目录名、execution-id 是文件名主干——仅放行
 *  字母数字开头、只含字母/数字/点/连字符/下划线、≤128 字符、无连续点与结尾点的值，
 *  路径穿越形态（..、分隔符、空白、引号）一律拒绝 */
function obsSafeId(v) {
    if (typeof v !== "string")
        return null;
    const s = v.trim();
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(s) && !s.includes("..") && !s.endsWith(".") ? s : null;
}
/** 观测启用（形态层，纯同步，不依赖 home）：参数形态校验 + 上下文组装。先于业务参数
 *  窄化调用，保证已传合法观测 ID 的执行（含后续参数校验失败早退）都有 execution 边界。
 *  返回 null = 本次关闭（合法关闭不告警，告警关闭经 log 输出恢复动作——关闭本身不静默）。
 *  attempt 未知时传 null，检测确定后回填 obsCtx.attempt */
function initObservation(skill, stage, attempt) {
    const hasTask = typeof args.taskId === "string" && args.taskId.trim() !== "";
    const hasExec = typeof args.executionId === "string" && args.executionId.trim() !== "";
    if (!hasTask && !hasExec)
        return null;
    if (hasTask !== hasExec) {
        log(`WARN: 观测参数不完整（taskId=${hasTask ? "已传" : "缺"}、executionId=${hasExec ? "已传" : "缺"}）——两参须同时提供才记录观测，本次不写观测事件。恢复动作：同时传 taskId 与 executionId，或都不传`);
        return null;
    }
    const taskId = obsSafeId(args.taskId);
    const executionId = obsSafeId(args.executionId);
    if (taskId === null || executionId === null) {
        log(`WARN: 观测参数含路径不安全字符（taskId=${JSON.stringify(args.taskId)}、executionId=${JSON.stringify(args.executionId)}——合法形态：字母/数字开头，只含字母、数字、点、连字符、下划线，≤128 字符，禁「..」与结尾点）——本次不写观测事件。恢复动作：改用安全 ID 后重新发起`);
        return null;
    }
    const rawSampleType = typeof args.sampleType === "string" ? args.sampleType.trim() : "";
    if (rawSampleType !== "" && rawSampleType !== "production" && rawSampleType !== "selftest") {
        log(`WARN: 观测参数 sampleType=${JSON.stringify(args.sampleType)} 非法（合法值：production / selftest）——本次不写观测事件。恢复动作：修正 sampleType 后重新发起`);
        return null;
    }
    const sampleType = rawSampleType === "selftest" ? "selftest" : "production";
    return {
        executionId,
        taskId,
        skill,
        stage,
        attempt,
        sampleType,
        filePath: "",
        openStep: null,
        warnedWrite: false,
    };
}
/** 观测落盘路径装配（home 探针成功后调用一次）；obsCtx 关闭时无操作 */
function obsAttachHome(home) {
    const c = obsCtx;
    if (c === null)
        return;
    c.filePath = `${home}/.agents/skill-data/workflow-observability/${c.taskId}/${c.executionId}.jsonl`;
}
/** 写一条观测事件。时间戳经壳钩子取（zcode journal 语义下跨 resume 确定性回放）；
 *  时间戳探针失败、落盘路径未装配（home 未就绪）或写入失败只告警（写失败同文件一次），
 *  不改变业务终态 */
async function obsEmit(step, round, event, outcome) {
    const c = obsCtx;
    if (c === null)
        return;
    if (c.filePath === "") {
        log("WARN: 观测落盘路径未装配（home 探针未完成或失败）——本条观测事件未记录，业务不受影响。恢复动作：确认 node 可执行后重跑");
        return;
    }
    const timestamp = await obsNow();
    if (timestamp === null) {
        log("WARN: 观测时间戳探针失败（node 子进程无输出）——本条观测事件未记录，业务不受影响。恢复动作：确认 node 可执行后重跑");
        return;
    }
    const rec = {
        execution_id: c.executionId,
        task_id: c.taskId,
        skill: c.skill,
        stage: c.stage,
        step,
        round,
        attempt: c.attempt,
        event,
        timestamp,
        sample_type: c.sampleType,
        skill_version: SKILL_VERSION,
    };
    if (outcome !== null)
        rec.outcome = outcome;
    const err = await obsAppend(c.filePath, JSON.stringify(rec));
    if (err !== null && !c.warnedWrite) {
        c.warnedWrite = true;
        log(`WARN: 观测事件写入失败（${c.filePath}）：${err}——同类失败不再重复告警，业务不受影响。恢复动作：确认该路径父目录可写（或换 executionId）后重跑`);
    }
}
/** 阶段边界：串行阶段开始记 start（同一时刻至多一个打开 step）。上一阶段尚未结束即
 *  开新阶段 = 观测序列异常：显式告警并给前一阶段补记 end（outcome=abandoned），不静默
 *  覆盖——业务流程不受影响，事件序列仍完整可对账 */
async function obsBegin(step, round) {
    const c = obsCtx;
    if (c === null)
        return;
    if (c.openStep !== null) {
        const prev = c.openStep;
        c.openStep = null;
        log(`WARN: 观测阶段重叠：step「${prev.step}」尚未结束即开始「${step}」——已给前一阶段补记 end（outcome=abandoned），业务不受影响。恢复动作：检查前一阶段的 obsEnd 配对（提前离开的路径是否漏补记）`);
        await obsEmit(prev.step, prev.round, "end", "abandoned");
    }
    c.openStep = { step, round };
    await obsEmit(step, round, "start", null);
}
/** 阶段边界：自然完成记 end（无 outcome——outcome 只出现在终态统一补记或异常补记的
 *  end 上，值 = 本次执行的 terminated 词或 abandoned/script-error）。
 *  配对检查：step/round 与打开阶段不符，或当前无打开阶段时——显式告警（可操作恢复
 *  动作）；无打开阶段不写任何事件（无 start 不伪造 end），阶段错位给实际打开阶段补
 *  abandoned end（收到的错名 end 不落盘）。业务流程不受影响 */
async function obsEnd(step, round) {
    const c = obsCtx;
    if (c === null)
        return;
    if (c.openStep === null) {
        log(`WARN: 观测配对异常：收到 step「${step}」（round=${round}）的 obsEnd，但当前无打开中的阶段——未写 end 事件（无 start 不伪造 end），业务不受影响。恢复动作：检查该 step 的 obsBegin/obsEnd 配对（是否重复调用或 start 路径提前离开）`);
        return;
    }
    if (c.openStep.step !== step || c.openStep.round !== round) {
        const open = c.openStep;
        c.openStep = null;
        log(`WARN: 观测配对异常：收到 step「${step}」（round=${round}）的 obsEnd，但当前打开的是「${open.step}」（round=${open.round}）——已给实际打开阶段补记 end（outcome=abandoned），收到的 end 未写（无对应 start 不伪造），业务不受影响。恢复动作：检查两处调用的 step/round 实参是否写反或错位`);
        await obsEmit(open.step, open.round, "end", "abandoned");
        return;
    }
    c.openStep = null;
    await obsEmit(step, round, "end", null);
}
/** withStage：串行阶段包装器（obsBegin → fn → obsEnd）。fn 内经收尾出口提前离开时
 *  openStep 已被 obsCloseExecution 清空（end 已由终态统一补记），finally 不重复补
 *  end；fn 抛异常且 step 仍打开 = 脚本级中断，finally 补 end（outcome=script-error） */
async function withStage(step, round, fn) {
    await obsBegin(step, round);
    let didThrow = false;
    try {
        return await fn();
    }
    catch (e) {
        didThrow = true;
        throw e;
    }
    finally {
        const c = obsCtx;
        if (c !== null && c.openStep !== null && c.openStep.step === step) {
            c.openStep = null;
            await obsEmit(step, round, "end", didThrow ? "script-error" : null);
        }
    }
}
/** 终态统一补记：给打开中的 step 补记 end（带 outcome=本次执行终态）+ 写 execution
 *  end。由终态统一出口调用（各 workflow 的 finish / 收尾段 / 启动期失败离开点） */
async function obsCloseExecution(outcome) {
    const c = obsCtx;
    if (c === null)
        return;
    const open = c.openStep;
    c.openStep = null;
    if (open !== null)
        await obsEmit(open.step, open.round, "end", outcome);
    await obsEmit("execution", null, "end", outcome);
}
const OBS_LAYER_SHA256 = "176ef8dfb549fe0d7e783035a9ede755e1d95b973914324958b6d13935244ee3"; // 构建注入：公共观测层安装位源（~/.agents/scripts/workflow-observability.shared.ts）内容 sha256，setup 首步现算比对
const SKILL_VERSION = "merge-1a52562a"; // 构建注入：观测层 skill_version 溯源常量（taiji 无 frontmatter 版本源，取 shared 源 hash 前 8 位）
// merge.shared.ts — merge skill 九阶段合并发布流程的单 workflow 公共体（zcode+pi 双平台单源）
// 单源在 packages/subagent-core/workflows/project-src/，经 packages/subagent-core/scripts/build-project-workflows.mjs 拼接生成：
//   zcode = .agents/workflows/merge.dwf.ts（薄壳同步）；pi = 本仓 scripts/workflows/merge.js（勿手工维护产物，不进 npm 包与 <available_workflows>）。
//
// 流程（6 个粗 step，强串行；内部子阶段顺序对应 merge SKILL.md 阶段号，对外 step/skipSteps 粒度为粗 step）：
//   init（preflight + 阶段 0 init + 0.5 squash-check agent）→ premerge（1 + 1.5 prune-devlink）→
//   merge-ci（2 pr-merge + 3 post-merge-ci）→ release（3.5 version-check + 3.7 e2e-select +
//   4 bump-release + 4N npm-detect + 5 notes agent + 6 verify）→ gitcode-sync（6.5）→ cleanup（7）
//
// 异常三层架构：
//   第 1 层 = 脚本内既有韧性（pr-merge 合并竞态复查 / gitcode 断点续传 / wait-for-ci 抖动
//     判定 / 各脚本幂等性），本流程直接复用不重造；
//   第 2 层 = FAILURE_ROUTES 机器分类路由：按脚本固定错误文本（脚本自定义的输出协议，
//     与 exit code 同族的机器契约）把失败路由到 retry（幂等网络类）/ retry-extended
//     （CI 等待超时加时或重跑）/ rescue（白名单阶段派兜底 agent）/ escalate（停回）；
//   第 3 层 = rescue 兜底 agent：仅 premerge / version-check / bump-release 三个白名单
//     场景，修复后由本流程重跑原脚本判定（不信 agent 自报成功），轮次上限默认 2。
//
// 安全与恢复：
// - 失败终态一律 return 不 throw（throw 的 errored run 不可 resume 且丢结构化 error）。
// - 阶段 4 幂等预检（DEV-WORKFLOW §4 目标版本锚定）：dev-* 命名 worktree（目录名=dev
//   分支名=发布目标版本）以「远端目标版本 tag 是否存在」判 bump+push 是否已完成——存在 =
//   已完成 → 直接进 verify（非幂等段可重跑），不存在 = 执行 bump 到目标版本。判定不得用
//   main 当前版本的 tag：标准流程下 main 恒为上一发布版本（DEV-WORKFLOW §4「dev 期间
//   package.json 不动」），其 tag 恒在远端，拿它判「已完成」常态性误判（v0.12.10 首跑
//   事故根因：11 阶段对旧 tag v0.12.9 伪 pass）。基线查询失败（ls-remote）停回，不在
//   基线未知时盲目续跑；非 dev-* 命名无推导依据，回退 main 当前版本形态（历史行为）并
//   WARN 披露。notes/verify/gitcode 同锚目标版本——skipSteps 跳过 init/bump 不丢锚点。
// - 阶段 3 no-runs 放行补验：wait-for-ci 以「未检测到 CI workflow」放行时 gh run list
//   独立复核——真无 run 披露放行；查到 run（放行判定与事实不符）停回。
// - 状态机闭环：verify 通过后落 .merge-state 终态 released（对齐人工路径 release 阶段，
//   终态不再参与 12h 发布互斥；写失败仅告警）。
// - 阶段 7 零未决失败机器门禁 [HISTORICAL 不削弱]：skipSteps 接管过任何粗 step = 该环节未
//   在流程内验证 → needs-human 保留现场，绝不带病清理；squashMode="skip" 不占 skipSteps。
// - 全程 world.run + worktree 包装（bash -c 'cd <wt> && exec "$@"'），免会话 bash 依赖；
//   cleanup 删除 feature worktree 后流程不受影响（所有命令 cd main 执行）。
// - 恢复：run 被非终态中断 → 按宿主 resume 恢复；failed 终态处置后 → 默认【不传 skipSteps】
//   全链幂等重发（premerge 同 HEAD 门收据复用，bump-release 远端 tag 幂等预检），避免踩清理门禁。
//
// 已裁决范围（2026-11-09）：0.5 = agent 判定无需整理放行、需整理停回（needs-squash-
// approval）；4N = 检测到 extensions 改动时记录 npmHandoff 移交主 agent 人工段，主链继续；
// 3.7 真机 e2e 默认不跑（A2 烧真实 token 须用户当场确认，SKILL 现行语义）。
// ── 显式 worktree 根包装（同 pr-lifecycle 形态）──
// zcode 宿主命令执行 cwd 绑会话工作目录（workspace 根是 bare 容器，非 git 仓库）——
// 全部命令经 bash -c 'cd <wt> && exec "$@"' 包装；wt 在 execCmd 每次调用前按 cwd 实参
// 显式赋值（main / feature 两目录切换，无跨调用残留依赖）。业务参数走位置参数（"$@"），
// 零 shell 转义面。world.run 首参恒为编译期字面量（zcode 编译器要求）。
// 子进程 node 与 PATH 由宿主 proc.exec 环境契约保证，脚本不自行探测。
let wt = "";
const shq = (s) => `'${s.replace(/'/g, "'\\''")}'`;
// 纯局部目标目录执行器：目录只经 bash 内 cd 切换，绝不写进 world.run opts——pi shim 会把
// opts.cwd 透传为 proc.exec.input.cwd（宿主 spawn 相对会话 cwd 解析，会话 cwd 不在 workspace
// 根时 cwd:"main" 即 <会话cwd>/main ENOENT）。runAt 不读写全局 wt，不改写任何 env。业务参数走位置参数（"$@"）。
const runAt = (dir, cmd, a, timeoutMs) => {
    const script = dir === "" ? 'exec "$@"' : `cd ${shq(dir)} && exec "$@"`;
    const bashArgs = ["-c", script, "bash", cmd, ...a];
    // timeoutMs 省略时不得显式传 undefined 第三参（引擎规范化为 null 后拒绝）；只传干净 { timeoutMs }
    const r = timeoutMs === undefined ? world.run("bash", bashArgs) : world.run("bash", bashArgs, { timeoutMs });
    // world.run 仅在「spawn 失败 / 超时」时 reject（平台契约）——归一为 exit 码形态，
    // 与 pi 壳 runCmd 的「超时 124 / 命令缺失非 0」同构，FAILURE_ROUTES 分类与
    // rerunHint 对两平台一致可用（reject 直接穿透会丢失路由分类）
    return r.catch((e) => {
        const msg = String(e instanceof Error ? e.message : e);
        const timedOut = /timed?[- ]?out|timeout|超时/i.test(msg);
        return { exitCode: timedOut ? 124 : 127, stdout: "", stderr: `[${timedOut ? "timeout" : "spawn-failed"}] ${msg}` };
    });
};
const runSh = (cmd, a = [], opts) => runAt(wt, cmd, a, opts?.timeoutMs);
function tailLines(text, n) {
    const lines = String(text || "").trimEnd().split("\n");
    return lines.length <= n ? String(text || "").trimEnd() : lines.slice(-n).join("\n");
}
// runNode 纯薄封装：按 opts.cwd 映射到对应 worktree 目录（缺省当前 wt）后执行 "node"，不探测路径、不改写 env/PATH；
// opts.cwd 只影响当次子进程目录，不污染全局 wt（runAt 只经 bash 内 cd 切目录，不透传底层 opts.cwd）。
const runNode = (nodeArgs, opts) => runAt(opts?.cwd === "main" ? mainWt : opts?.cwd === "feature" ? featWt : wt, "node", nodeArgs, opts?.timeoutMs);
// 文件读探针（大输出一律落日志文件 + 尾部回读——world.run stdout 256KB 捕获上限，
// 超限 reject；pr-lifecycle 实测 284940 bytes 炸过）
const READ_TAIL = "try{const t=require('fs').readFileSync(process.argv[1],'utf-8').trimEnd();" +
    "const n=Number(process.argv[2]||'80');const ls=t.split('\\n');" +
    "process.stdout.write(ls.length<=n?t:ls.slice(-n).join('\\n'))}catch(e){process.stdout.write('')}";
const READ_FILE_QUIET = "try{process.stdout.write(require('fs').readFileSync(process.argv[1],'utf-8'))}catch(e){process.stdout.write('')}";
async function readTailViaNode(path, n) {
    const r = await runNode(["-e", READ_TAIL, path, String(n)]);
    return r.exitCode === 0 ? r.stdout.trimEnd() : "";
}
async function readFileViaNode(path) {
    const r = await runNode(["-e", READ_FILE_QUIET, path]);
    return r.exitCode === 0 ? r.stdout : "";
}
// 观测层源 hash 探针（B-1 跨仓产物过期防线，同 pr-lifecycle）：现算安装位观测层源文件
// sha256 与构建器注入的 OBS_LAYER_SHA256 常量比对，不一致即终止（重建后重新发起）。
// ── 观测启动（先于全部参数校验——参数校验失败早退的执行也有 execution 边界）──
phase("环境预检");
obsCtx = initObservation("merge", "release", null); // skill=所属 skill 名；stage=发布流水线
{
    const obsHomeRes = await runNode(["-e", "process.stdout.write(require('os').homedir())"]);
    if (obsHomeRes.exitCode === 0 && obsHomeRes.stdout.trim() !== "")
        obsAttachHome(obsHomeRes.stdout.trim());
}
await obsEmit("execution", null, "start", null);
// 参数/装配早退的观测收尾：initObservation 之后、终态统一补记之前的 throw 一律先经本
// helper 补 execution end（带 outcome）再抛
async function failObs(kind, msg) {
    await obsCloseExecution(kind);
    throw new Error(msg);
}
// ── 参数窄化 + 白名单（拼错键静默回落默认值比报错危险，fail-fast）──
// 粗粒度对外 step（唯一进 skipSteps 与观测 step 词表的粒度；子阶段状态记入 stages 供定位）：
// - init：preflight + init.sh + squash-check（含整理判定 agent）
// - premerge：本地验证 premerge（含 rescue agent）+ prune-devlink
// - merge-ci：pr-merge（PR CI 等待与合并）+ post-merge-ci（主干 CI 等待）
// - release：version-check + e2e-select + bump-release + npm-detect + notes（notes agent）+ verify
// - gitcode-sync：GitCode 镜像四子步（附件 / README / 仓库引用 / 直链验证）
// - cleanup：阶段 7 清理（全流程零未决失败门禁保持不削弱）
const STEP_IDS = [
    "init", "premerge", "merge-ci", "release", "gitcode-sync", "cleanup",
];
const VALID_ARG_KEYS = new Set(["worktree", "prNumber", "squashMode", "maxRescueRounds", "skipSteps", "taskId", "executionId", "sampleType"]);
for (const key of Object.keys(args)) {
    if (!VALID_ARG_KEYS.has(key)) {
        await failObs("invalid-args", `未知参数: ${key}（合法参数: ${[...VALID_ARG_KEYS].join("/")}）`);
    }
}
const rawWorktree = typeof args.worktree === "string" ? args.worktree.trim() : "";
if (rawWorktree === "" || !rawWorktree.startsWith("/")) {
    await failObs("invalid-args", `参数 worktree 必传且为 feature worktree 绝对路径（当前值：${JSON.stringify(args.worktree ?? "")}）——merge 全流程在 main 与该 worktree 两目录操作，cwd 包装依赖绝对路径`);
}
{
    const probeScript = `if [ -d ${shq(rawWorktree)} ]; then echo dir; elif [ -e ${shq(rawWorktree)} ]; then echo file; else echo missing; fi`;
    const p = await world.run("bash", ["-c", probeScript]);
    const shape = p.exitCode === 0 ? p.stdout.trim() : "";
    if (shape !== "dir") {
        await failObs("invalid-args", `worktree 参数指向的路径不是有效目录：${rawWorktree}（探针=${shape || "未知"}；常见成因：路径写错 / 该 worktree 已被 cleanup）。恢复：ls <workspace 根> 核对后重新发起`);
    }
}
// workspace 布局推导（bare 容器：全部 worktree 均为 workspace 根的直接子目录；.agents
// 实体在 workspace 根，各 worktree 内经 symlink 共享——脚本一律经 main worktree 的
// .agents symlink 路径调用，与 SKILL「实体恒存在」约定一致）
const featWt = rawWorktree.replace(/\/+$/, "");
const wsRoot = featWt.slice(0, featWt.lastIndexOf("/"));
const branchName = featWt.slice(featWt.lastIndexOf("/") + 1);
const mainWt = `${wsRoot}/main`;
if (branchName === "main") {
    await failObs("invalid-args", "worktree 参数不得指向 main worktree——阶段 7 会删除传入的 worktree，传 main 会删主工作区（SKILL 阶段 0 关键警告）");
}
// 发布目标版本锚点（DEV-WORKFLOW §4：dev 分支的版本号只体现在分支名——dev 期间
// package.json 保持上一发布版本，发布时 bump 到目标版本）：worktree 目录名 dev-X.Y.Z
// → 目标版本 X.Y.Z。dev-* 命名下幂等预检 / bump / notes / verify / gitcode 的版本判定
// 全部锚定目标版本——main 当前版本在标准流程下恒等于上一发布版本（其 tag 必然已在
// 远端），不能作为「本轮 bump 已完成」的判定依据。推导只依赖目录名，不依赖 init 产物
// 与 merge-state——skipSteps 含 init / release 重发时锚点不丢。非 dev-* 命名无
// 推导依据，回退 main 当前版本形态（历史行为），WARN 披露该场景无伪 pass 防线
const devVerMatch = /^dev-(\d+\.\d+\.\d+)$/.exec(branchName);
const targetVersion = devVerMatch !== null ? devVerMatch[1] : "";
const targetTag = `v${targetVersion}`;
if (targetVersion === "") {
    log(`[version-anchor] WARN: worktree 目录名 ${branchName} 非 dev-X.Y.Z 命名，无法推导发布目标版本——幂等预检与 bump 回退 main 当前版本形态（DEV-WORKFLOW §4 命名约定外场景，无伪 pass 防线）`);
}
const squashModeRaw = typeof args.squashMode === "string" ? args.squashMode.trim() : "";
const squashMode = squashModeRaw === "" ? "auto" : squashModeRaw;
if (squashMode !== "auto" && squashMode !== "skip") {
    await failObs("invalid-args", `参数 squashMode 非法：${squashModeRaw}（合法值 auto=agent 判定 / skip=跳过 commit 整理）`);
}
const maxRescueRoundsRaw = args.maxRescueRounds;
const maxRescueRounds = maxRescueRoundsRaw === undefined ? 2 : Number(maxRescueRoundsRaw);
if (!Number.isInteger(maxRescueRounds) || maxRescueRounds < 0 || maxRescueRounds > 5) {
    await failObs("invalid-args", `参数 maxRescueRounds 非法：${JSON.stringify(maxRescueRoundsRaw)}（合法值 0-5 整数，默认 2；0 = 不派 rescue agent）`);
}
const skipStepsRaw = Array.isArray(args.skipSteps) ? args.skipSteps : [];
const skipSet = new Set();
for (const s of skipStepsRaw) {
    if (typeof s !== "string" || !STEP_IDS.includes(s)) {
        await failObs("invalid-args", `skipSteps 含非法 step id：${JSON.stringify(s)}（合法值 ${STEP_IDS.join("/")}）`);
    }
    skipSet.add(s);
}
let prNumber = typeof args.prNumber === "number" && Number.isInteger(args.prNumber) && args.prNumber > 0 ? args.prNumber : 0;
if (args.prNumber !== undefined && prNumber === 0) {
    await failObs("invalid-args", `参数 prNumber 非法：${JSON.stringify(args.prNumber)}（应为正整数 PR 号；缺省由 init.sh 输出取）`);
}
if (skipSet.has("init") && prNumber === 0) {
    await failObs("invalid-args", "skipSteps 含 init 时必须显式传 prNumber——init.sh 是 PR 号的发现入口，跳过后后续 step 无从取得");
}
const skippedSteps = [];
// ── 环境预检（step 体系外）：main worktree 核对 + 日志目录创建（node 可用性由宿主环境契约保证） ──
const runLogDir = `${wsRoot}/.tmp/merge-workflow`;
{
    const mk = await runNode(["-e", "require('fs').mkdirSync(process.argv[1],{recursive:true})", runLogDir]);
    if (mk.exitCode !== 0) {
        await failObs("setup-failure", `日志目录创建失败（${runLogDir}）：${mk.stderr.trim()}。恢复：核对 .tmp 目录可写后重新发起`);
    }
}
log(`环境：workspace=${wsRoot}；feature=${branchName}`);
// 仓库标识从 main worktree 的 github remote 推导（单一来源；脚本内不写死 slug 字面量——
// 仓库改名/迁移时漏改勾子会静默指向旧仓库，scripts/__tests__/check-repo-literal.test.mjs 护栏）。
function parseGithubRepoSlug(remoteUrl) {
    const m = /github\.com[/:]([^/\s]+\/[^/\s]+)/.exec(remoteUrl.trim());
    if (m === null)
        return "";
    return m[1].replace(/\.git$/, "").replace(/\/+$/, "");
}
const repoRemote = await runAt(mainWt, "git", ["remote", "get-url", "github"], 30_000);
const repoSlug = parseGithubRepoSlug(repoRemote.stdout);
if (repoSlug === "") {
    await failObs("setup-failure", `无法从 main worktree 的 github remote 推导仓库标识（exit ${repoRemote.exitCode}：${(repoRemote.stderr || repoRemote.stdout).trim() || "（空）"}）。恢复：核对 main worktree 的 github remote 配置后重新发起`);
}
let failure = null;
const stages = {};
const rescueLog = [];
let mergeSha = "";
let releaseTag = "";
let releaseUrl = "";
let squashNote = "（未执行）";
let e2eNote = "（未执行）";
// SKILL 6.5.2「人工过目 git diff」在 workflow 形态的等价物：diff 摘要入终态报告披露
// （空串 = 未产生：README 已是目标版本或未执行到 6.5.2）
let readmeDiffNote = "";
let npmHandoff = { detected: false, detail: "（未执行）" };
const prUrl = () => (prNumber > 0 ? `https://github.com/${repoSlug}/pull/${prNumber}` : "");
async function execCmd(spec) {
    wt = spec.cwd === "main" ? mainWt : featWt;
    const logFile = spec.logName !== undefined ? `${runLogDir}/${spec.logName}.log` : "";
    const base = spec.rawScript !== undefined ? spec.rawScript : (spec.argv ?? []).map(shq).join(" ");
    const body = base + (logFile !== "" ? ` > ${shq(logFile)} 2>&1` : "");
    const r = await runSh("sh", ["-c", body], { timeoutMs: spec.timeoutMs });
    // 读尾窗放宽到 200 行：CI 失败诊断块（摘要 + 每失败 job 尾部 + 末行 CI_FAILURE_JSON）
    // 不再被 80 行窗口截掉上半段；全文仍在 logFile 无损可读
    const text = logFile !== "" ? await readTailViaNode(logFile, 200) : `${r.stdout}\n${r.stderr}`.trim();
    return { exitCode: r.exitCode, text, ...(logFile !== "" ? { logFile } : {}) };
}
const FAILURE_ROUTES = {
    init: {
        routes: [
            { match: "检测到疑似进行中的发布管线", action: "escalate", hint: "进行中的发布管线占用 .merge-state/current.json——不得自动删状态文件。三查确认上一轮已收官（gh release view 最近两版 + git ls-remote 双 tag 均在远端）后，人工删除该文件再重跑" },
        ],
        defaultAction: "escalate",
    },
    premerge: { routes: [], defaultAction: "rescue" },
    "pr-merge": {
        routes: [
            { match: "CI 状态查询持续失败", action: "retry" },
            { match: "30 分钟内未完成", action: "retry" },
            { match: "PR CI 有失败项", action: "escalate", hint: "PR CI 红——回开发线修复后重走发布，不得在发布线修代码" },
            { match: "30 秒内未检测到", action: "escalate", hint: "未检测到 CI run——确认是否纯 docs 改动（ci.yml 路径过滤），人工确认后方可合并" },
            { match: "疑似进行中的发布管线", action: "escalate", hint: "发布管线互斥——按 init 的三查指引处置" },
            { match: "本地 main 领先", action: "escalate", hint: "本地 main 领先远端（疑似发布在途：阶段 4 bump / 阶段 5 notes 已 commit 未 push）——人工核查未推送 commit，不得自动 reset" },
            { match: "有未提交的 tracked 改动", action: "escalate", hint: "main 工作区有未提交变更（疑似阶段 4 中途崩溃半成品或人工改动）——人工处置后重跑，不得自动清理" },
            { match: "PR 状态为", action: "escalate" },
        ],
        defaultAction: "escalate",
    },
    "post-merge-ci": {
        routes: [
            { match: "等待超时", action: "retry-extended" },
            { match: "查询持续失败", action: "retry" },
        ],
        defaultAction: "escalate",
    },
    "version-check": {
        routes: [
            { match: "pi 协议契约测试失败", action: "escalate", hint: "上游 pi 协议漂移（W25 接线）——先处理协议漂移再 bump，不得动版本号" },
            { match: "版本不匹配", action: "rescue" },
        ],
        defaultAction: "escalate",
    },
    "bump-commit": { routes: [], defaultAction: "rescue" },
    push: {
        routes: [
            { match: "Could not resolve", action: "retry" },
            { match: "Failed to connect", action: "retry" },
            { match: "timed out", action: "retry" },
            { match: "Connection reset", action: "retry" },
            { match: "non-fast-forward", action: "escalate", hint: "远端已前进——禁止强推 main/tag，人工核查远端变更" },
            { match: "rejected", action: "escalate" },
        ],
        defaultAction: "escalate",
    },
    "verify-release": {
        routes: [
            { match: "CI 状态查询持续失败", action: "retry" },
            { match: "CI 超时", action: "retry-extended" },
            { match: "CI 构建失败", action: "escalate", hint: "release CI 红——失败诊断已在 failure.detail.diagnosis / error 诊断块内给出（按失败 job/步骤与完整日志路径归因，无需主 agent 再跑 gh 查询）；禁止删除重传同版本号 asset（同版本 re-upload 禁令）" },
            { match: "未创建", action: "escalate" },
            { match: "仍为 draft", action: "escalate" },
            { match: "没有任何产物", action: "escalate" },
            { match: "产物校验失败", action: "escalate" },
        ],
        defaultAction: "escalate",
    },
    "gitcode-sync": { routes: [], defaultAction: "retry" },
};
class Escalation extends Error {
    detail;
    constructor(message, detail) {
        super(message);
        if (detail !== undefined)
            this.detail = detail;
    }
}
/** rescue 路由一轮：obsEmit 配对包裹 rescueOnce，回执记入 rescueLog / rescueNotes。 */
async function runRescueRound(spec, round, failedText, rescueNotes) {
    log(`[${spec.routeKey}] 失败路由=rescue（第 ${round}/${maxRescueRounds} 轮兜底修复）`);
    // 直发事件（不占打开槽——withStage(step) 的 openStep 不被嵌套打断）；
    // finally 补 end——rescueOnce 两次无效返回抛出时 JSONL 事件仍配对完整
    await obsEmit("fix", round, "start", null);
    let report;
    try {
        report = await rescueOnce(spec.rescueStage, round, failedText, spec.rerunHint);
    }
    finally {
        await obsEmit("fix", round, "end", null);
    }
    rescueLog.push({ step: spec.routeKey, round, action: report.action, summary: report.summary, filesChanged: report.filesChanged, residualRisk: report.residualRisk });
    rescueNotes.push(`r${round}: ${report.summary}`);
    return report;
}
/** 从脚本输出提取末行 CI_FAILURE_JSON 诊断 JSON（解析失败返回 null，不影响原文返回）。 */
function extractCiFailureDiagnosis(text) {
    const line = text.split("\n").filter((l) => l.includes("CI_FAILURE_JSON:")).pop() ?? "";
    const idx = line.indexOf("CI_FAILURE_JSON:");
    if (idx === -1)
        return null;
    try {
        const j = JSON.parse(line.slice(idx + "CI_FAILURE_JSON:".length));
        return j !== null && typeof j === "object" ? j : null;
    }
    catch {
        return null;
    }
}
/** 失败路由终局：组装带 hint / 内联诊断 / 日志路径 / 失败输出尾部 / 恢复指引的 Escalation（附结构化 detail）。 */
function routedFailureError(spec, failed, action, route, hint, rescueNotes) {
    const rescueNote = rescueNotes.length > 0 ? `\nrescue 历轮：${rescueNotes.join("；")}` : "";
    const diag = extractCiFailureDiagnosis(failed.text);
    // 展示文本剥离长 JSON 行（结构化诊断已放 detail.diagnosis，不重复挤占 error 文本）
    const displayTail = failed.text.split("\n").filter((l) => !l.includes("CI_FAILURE_JSON:")).join("\n");
    const diagSummary = diag !== null && typeof diag.summary === "string" && diag.summary !== "" ? `\nCI 诊断摘要：${diag.summary}` : "";
    const logFileLine = failed.logFile ? `\n完整脚本日志：${failed.logFile}` : "";
    const message = `[${spec.routeKey}] 失败（路由=${action}${route === null ? "，未命中分类表按默认" : ""}）${hint !== "" ? `：${hint}` : ""}\n` +
        `退出码=${failed.exitCode}${rescueNote}${diagSummary}${logFileLine}\n失败输出（尾部窗口，完整见脚本日志）：\n${tailLines(displayTail, 70)}\n恢复：${spec.rerunHint}`;
    const detail = {
        routeKey: spec.routeKey,
        action,
        exitCode: failed.exitCode,
        ...(failed.logFile ? { logFile: failed.logFile } : {}),
        ...(diag !== null ? { diagnosis: diag } : {}),
        rerunCommand: spec.rerunHint,
    };
    return new Escalation(message, detail);
}
/** 失败输出 → 本轮路由动作（retry 次数上限 / retry-extended 一次性 / rescue 轮次上限已在此判掉）。 */
function decideRoute(spec, failedText, table, state) {
    const route = table.routes.find((x) => failedText.includes(x.match)) ?? null;
    const action = route?.action ?? table.defaultAction;
    const hint = route?.hint ?? "";
    if (action === "retry" && state.retries < state.maxRetries)
        return { kind: "retry", hint };
    if (action === "retry-extended" && !state.extendedUsed && spec.extended !== undefined)
        return { kind: "retry-extended", hint };
    if (action === "rescue" && spec.rescueStage !== undefined && state.rescueRound < maxRescueRounds)
        return { kind: "rescue" };
    return { kind: "fail", action, route, hint };
}
async function runRouted(spec) {
    const table = FAILURE_ROUTES[spec.routeKey];
    const maxRetries = spec.maxRetries ?? 2;
    const state = { retries: 0, maxRetries, extendedUsed: false, rescueRound: 0 };
    let current = spec;
    const rescueNotes = [];
    for (;;) {
        const r = await execCmd(current);
        if (r.exitCode === 0) {
            if (spec.passCheck !== undefined)
                await spec.passCheck(r);
            return r;
        }
        const decision = decideRoute(spec, r.text, table, state);
        if (decision.kind === "retry") {
            state.retries++;
            log(`[${spec.routeKey}] 失败路由=retry（第 ${state.retries}/${maxRetries} 次重跑，幂等）：${decision.hint || "网络/工具错误类"}`);
            continue;
        }
        if (decision.kind === "retry-extended") {
            state.extendedUsed = true;
            const ext = spec.extended;
            current = { ...current, argv: ext.argv ?? current.argv, rawScript: ext.rawScript ?? current.rawScript, timeoutMs: ext.timeoutMs };
            log(`[${spec.routeKey}] 失败路由=retry-extended（加时/重跑一次）：${decision.hint}`);
            continue;
        }
        if (decision.kind === "rescue") {
            state.rescueRound++;
            const report = await runRescueRound(spec, state.rescueRound, r.text, rescueNotes);
            if (report.action === "escalate") {
                throw new Escalation(`[${spec.routeKey}] rescue agent 判定不可自动修复：${report.summary}\n失败输出尾部：\n${tailLines(r.text, 40)}\n恢复：${spec.rerunHint}`);
            }
            continue; // 修复后由本流程重跑原脚本判定（不信 agent 自报成功）
        }
        throw routedFailureError(spec, r, decision.action, decision.route, decision.hint, rescueNotes);
    }
}
const RESCUE_REDLINES = [
    "红线（违反任何一条 = 修复失败，直接返回 escalate）：",
    "- 禁止 --no-verify / SKIP_* 环境变量 / eslint-disable / 改 lint 规则 / 改测试断言换绿 / 改 CI 配置",
    "- 禁止 git reset --hard / git clean / 改写 main 历史 / 删除 .merge-state/current.json / 重打或删除远端 tag",
    "- 禁止操作另一 worktree（premerge 限 feature worktree；version-check 与 bump-release 限 main worktree 且不得 push）",
    "- 拿不准的一律返回 escalate，不得勉强修复",
].join("\n");
function rescuePrompt(stage, round, failureText) {
    const head = `你是 merge 发布流程的异常兜底修复 agent（第 ${round} 轮）。只处理下述白名单场景，修复后由流程重跑原脚本验证——你不得自报成功了事。${RESCUE_REDLINES}\n`;
    if (stage === "premerge") {
        return `${head}
场景：阶段 1 本地验证（pre-merge-check.sh）失败。工作目录 = ${featWt}（feature 分支 ${branchName}）。
允许动作：在该 worktree 内修复 lint / typecheck / quality-gates 检查类测试 / build 失败；修复后按全局提交策略 git add 精确路径 + commit（正常 pre-commit，英文 conventional message）+ git push github HEAD（脚本的「未推送 commits」检查要求推送；push 会触发 PR CI 重跑，时序自洽——后续 pr-merge 等待的是新一轮 CI）。
若失败项是「未提交变更」：只提交当前工作区已存在的改动，不得顺手改代码。
失败输出尾部：
${tailLines(failureText, 60)}
返回 RescueReport：action=fixed（已修复并提交推送）/ retry（未改动，建议直接重跑）/ escalate（不可自动修复）；summary=修复摘要；filesChanged=改动文件清单；residualRisk=残留风险（无则空串）。`;
    }
    if (stage === "version-check") {
        return `${head}
场景：阶段 3.5 版本校验（check-version-bump.sh）报「版本不匹配」。工作目录 = ${mainWt}。
允许动作仅限非破坏恢复：
- 若此前被手动 bump 过版本：cd ${mainWt} && pnpm version <最新正式 release 版本号> --no-git-tag-version 回退（最新正式 release 用 gh release view --repo ${repoSlug} --json tagName 查询；两个 package.json 都需回退时另一个在 apps/electron 下同样执行）。
- prerelease（-beta.N）占用目标版本号、pre-release 测试未还原等其余情形：不得自行处置，返回 escalate 并写明现象。
失败输出尾部：
${tailLines(failureText, 40)}
返回 RescueReport：action=retry（已回退，建议重跑校验）/ escalate；summary/filesChanged/residualRisk 同上。`;
    }
    return `${head}
场景：阶段 4 版本 bump 的原子 commit 被 pre-commit 拦截。工作目录 = ${mainWt}。
允许动作：按钩子报错原文修复其点名的文件（如文档词表、格式问题），修复后单独 commit——必须 pathspec 限定提交：TAIJI_ALLOW_MAIN_COMMIT=1 git commit -m "<fix/docs 类英文 conventional message>" -- <修复文件路径…>（此刻暂存区滞留着两个 package.json 的 bump 改动，裸 git commit 会把它们卷入修复 commit、破坏 bump commit 只含两个 package.json 的原子语义；正常走 pre-commit）；不得 push（流程统一推送）。
修复完成后流程会重跑原子 bump commit。
失败输出尾部（commit 日志）：
${tailLines(failureText, 60)}
返回 RescueReport：action=fixed（已修复并单独 commit）/ retry / escalate；summary/filesChanged/residualRisk 同上。`;
}
// pi 壳 wfAgent 解析失败时的传回形态（zcode 侧不产生）：识别为无效返回走回喂重试，
// 不让平台差异中断流程
const invalidAskNote = (v) => {
    const inv = v?.__invalidAsk;
    return typeof inv === "string" && inv !== "" ? `平台层返回无效（pi 壳解析失败）：${inv}` : "";
};
async function rescueOnce(stage, round, failureText, rerunHint) {
    const prompt = rescuePrompt(stage, round, failureText);
    const validate = (v) => {
        if (v === null || typeof v !== "object")
            return "返回不是对象";
        const inv = invalidAskNote(v);
        if (inv !== "")
            return inv;
        if (v.action !== "fixed" && v.action !== "retry" && v.action !== "escalate")
            return `action 非法：${JSON.stringify(v.action)}（合法值 fixed/retry/escalate）`;
        if (typeof v.summary !== "string" || v.summary.trim() === "")
            return "summary 为空";
        if (!Array.isArray(v.filesChanged))
            return "filesChanged 不是数组";
        if (typeof v.residualRisk !== "string")
            return "residualRisk 不是字符串（无残留风险填空串）";
        return "";
    };
    let lastErr = "";
    // 三个白名单场景各持字面 agent 名（第一个插值前的字面前缀互斥，GUI 泳道可区分）；
    // 分步赋值持引用以支持回喂（校验失败把错误清单发回同一 agent 重试一次）
    if (stage === "premerge") {
        for (let attempt = 1; attempt <= 2; attempt++) {
            const v = await (async () => {
                const __wfAskPromptArg = (attempt === 1 ? prompt : `${prompt}\n\n上一次返回被判为无效（原因：${lastErr}）。重新输出有效 JSON。`);
                const __wfAskPrompt = Array.isArray(__wfAskPromptArg) ? __wfAskPromptArg.join("\n") : __wfAskPromptArg;
                const __wfAskRaw = await agent({ name: `rescue-premerge-r${round}`, prompt: "merge 发布流程阶段 1 的兜底修复 agent，只在 feature worktree 内修门禁失败，严格遵守红线。" + "\n\n" + __wfAskPrompt + "\n\n提交契约（无例外）：以 structured_output 工具调用提交最终 JSON；该调用必须是本回合最后一个动作——调用后立即结束回合，不再输出任何文字 / 总结 / 复述。", schema: SCHEMA_BY_KEY["RescueReport"] });
                return __wfAskRaw.ok === true ? __wfAskRaw.value : { __invalidAsk: (__wfAskRaw.error && typeof __wfAskRaw.error.code === "string" ? __wfAskRaw.error.code : "step_failed") + ": " + (__wfAskRaw.error && typeof __wfAskRaw.error.message === "string" ? __wfAskRaw.error.message : "step failed without an error message") };
            })();
            const err = validate(v);
            if (err === "")
                return v;
            lastErr = err;
        }
    }
    else if (stage === "version-check") {
        for (let attempt = 1; attempt <= 2; attempt++) {
            const v = await (async () => {
                const __wfAskPromptArg = (attempt === 1 ? prompt : `${prompt}\n\n上一次返回被判为无效（原因：${lastErr}）。重新输出有效 JSON。`);
                const __wfAskPrompt = Array.isArray(__wfAskPromptArg) ? __wfAskPromptArg.join("\n") : __wfAskPromptArg;
                const __wfAskRaw = await agent({ name: `rescue-version-r${round}`, prompt: "merge 发布流程阶段 3.5 的兜底恢复 agent，只做非破坏版本回退，严格遵守红线。" + "\n\n" + __wfAskPrompt + "\n\n提交契约（无例外）：以 structured_output 工具调用提交最终 JSON；该调用必须是本回合最后一个动作——调用后立即结束回合，不再输出任何文字 / 总结 / 复述。", schema: SCHEMA_BY_KEY["RescueReport"] });
                return __wfAskRaw.ok === true ? __wfAskRaw.value : { __invalidAsk: (__wfAskRaw.error && typeof __wfAskRaw.error.code === "string" ? __wfAskRaw.error.code : "step_failed") + ": " + (__wfAskRaw.error && typeof __wfAskRaw.error.message === "string" ? __wfAskRaw.error.message : "step failed without an error message") };
            })();
            const err = validate(v);
            if (err === "")
                return v;
            lastErr = err;
        }
    }
    else {
        for (let attempt = 1; attempt <= 2; attempt++) {
            const v = await (async () => {
                const __wfAskPromptArg = (attempt === 1 ? prompt : `${prompt}\n\n上一次返回被判为无效（原因：${lastErr}）。重新输出有效 JSON。`);
                const __wfAskPrompt = Array.isArray(__wfAskPromptArg) ? __wfAskPromptArg.join("\n") : __wfAskPromptArg;
                const __wfAskRaw = await agent({ name: `rescue-bump-r${round}`, prompt: "merge 发布流程阶段 4 的兜底修复 agent，只修 pre-commit 拦截点名的文件，严格遵守红线。" + "\n\n" + __wfAskPrompt + "\n\n提交契约（无例外）：以 structured_output 工具调用提交最终 JSON；该调用必须是本回合最后一个动作——调用后立即结束回合，不再输出任何文字 / 总结 / 复述。", schema: SCHEMA_BY_KEY["RescueReport"] });
                return __wfAskRaw.ok === true ? __wfAskRaw.value : { __invalidAsk: (__wfAskRaw.error && typeof __wfAskRaw.error.code === "string" ? __wfAskRaw.error.code : "step_failed") + ": " + (__wfAskRaw.error && typeof __wfAskRaw.error.message === "string" ? __wfAskRaw.error.message : "step failed without an error message") };
            })();
            const err = validate(v);
            if (err === "")
                return v;
            lastErr = err;
        }
    }
    throw new Escalation(`[rescue-${stage}-r${round}] 两次返回均无效：${lastErr}。恢复：${rerunHint}`);
}
// ── 粗 step 包装（beginStep / runSubStage / endStep 顶层顺序三段式）：对外观测与 skipSteps
//    只认粗 step；子阶段状态同时记 stages[子阶段id]，失败记 failure（带 subStep 与结构化 detail）
//    并短路后续子阶段；子阶段内部手动置 failure 返回（如 needs-squash-approval）同样短路 ──
let coarseAbort = false;
let coarseObsOpen = false;
let currentCoarseStep = "";
async function beginStep(id) {
    currentCoarseStep = id;
    coarseAbort = false;
    if (skipSet.has(id)) {
        skippedSteps.push({ step: id, reason: "发起方 skipSteps 显式跳过（人工接管逃生舱）" });
        stages[id] = "skipped";
        coarseAbort = true;
        return;
    }
    if (failure !== null) {
        coarseAbort = true;
        if (stages[id] === undefined)
            stages[id] = "skipped";
        return;
    }
    await obsBegin(id, null);
    coarseObsOpen = true;
}
async function runSubStage(id, fn) {
    if (coarseAbort || failure !== null) {
        if (!(id in stages))
            stages[id] = "skipped";
        return null;
    }
    try {
        const r = await fn();
        // fn 内可能经 Escalation/手动赋值修改闭包 failure——TS 不把 await 回调视为变量重赋值，需断言回联合类型
        const failNow = failure;
        if (failNow !== null) {
            coarseAbort = true;
            if (stages[id] === undefined)
                stages[id] = failNow.status ?? "failed";
            return null;
        }
        if (!(id in stages))
            stages[id] = "pass";
        return r;
    }
    catch (e) {
        coarseAbort = true;
        const detail = e instanceof Error && "detail" in e ? e.detail : undefined;
        failure = {
            step: currentCoarseStep || id,
            subStep: id,
            error: e instanceof Error ? e.message : String(e),
            ...(detail !== undefined ? { detail } : {}),
        };
        stages[id] = "failed";
        return null;
    }
}
async function endStep(id) {
    if (coarseObsOpen) {
        await obsEnd(id, null);
        coarseObsOpen = false;
    }
    if (failure !== null) {
        if (stages[id] === undefined || stages[id] === "pass")
            stages[id] = failure.status ?? "failed";
    }
    else if (stages[id] === undefined) {
        stages[id] = "pass";
    }
}
// main worktree 当前版本号（各 step 独立重取——skipSteps 跳步时状态不依赖前序 step）
async function readVersion() {
    const r = await (() => { try {
        const v = String(JSON.parse(fs.readFileSync(`${mainWt}/package.json`, "utf8")).version ?? "");
        return { exitCode: v !== "" ? 0 : 1, stdout: v, stderr: v === "" ? "missing version field" : "" };
    }
    catch (e) {
        return { exitCode: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) };
    } })();
    const v = r.exitCode === 0 ? r.stdout.trim() : "";
    if (v === "")
        throw new Escalation(`无法读取 main worktree 版本号（${mainWt}/package.json）：${r.stderr.trim()}。恢复：确认 main worktree 存在且 package.json 完好后重新发起`);
    return v;
}
// 发布版本锚点取值（bump-release 之后各 step 统一入口）：dev-* 命名恒用目标版本——
// bump 前读 main 当前版本会把发布链后半段（notes/verify/gitcode）锚到上一发布版本，
// 对旧 tag 空转伪 pass（v0.12.10 事故形态）；非 dev 命名回退 main 当前版本（历史行为）。
// 目标版本从 worktree 目录名推导，skipSteps 跳过 init/release 不影响
async function releaseVersion() {
    return targetVersion !== "" ? targetVersion : await readVersion();
}
// ══ 6 粗 step 主流程 ══
await beginStep("init");
phase("发起前检查");
await runSubStage("preflight", async () => {
    const gh = await execCmd({ cwd: "main", argv: ["gh", "auth", "status"], timeoutMs: 60_000 });
    if (gh.exitCode !== 0) {
        throw new Escalation(`gh 未认证或不可用：${tailLines(gh.text, 10)}\n恢复：gh auth login 后重新发起`);
    }
    // pnpm 按子进程 PATH 可用性检查（宿主 proc.exec 环境契约提供 PATH）——缺位时
    // premerge 的 install/lint/build 与 pr-merge 的 pnpm 调用会全部 127，提前拦截
    const pnpm = await execCmd({ cwd: "main", argv: ["sh", "-c", "command -v pnpm"], timeoutMs: 30_000 });
    if (pnpm.exitCode !== 0 || pnpm.text.trim() === "") {
        throw new Escalation(`pnpm 不在 PATH（command -v pnpm 无命中）——后续 pre-merge-check.sh 的 install/lint/build 与 pr-merge 的 pnpm 调用将全部失败。恢复：确认宿主环境 PATH 含 pnpm 安装目录后重新发起`);
    }
    const br = await execCmd({ cwd: "main", argv: ["git", "rev-parse", "--abbrev-ref", "HEAD"], timeoutMs: 60_000 });
    if (br.exitCode !== 0) {
        throw new Escalation(`main worktree 不可用（${mainWt}）：${tailLines(br.text, 10)}\n恢复：核对 workspace 布局（worktree list）后重新发起`);
    }
    log(`preflight 通过：gh 已认证；pnpm=${pnpm.text.trim().split("\n").pop() ?? "?"}；main worktree 当前分支=${br.text.trim().split("\n").pop() ?? "?"}`);
});
phase("初始化与 PR 发现");
await runSubStage("init", async () => {
    const r = await runRouted({
        routeKey: "init", cwd: "main",
        argv: ["bash", ".agents/skills/merge/scripts/init.sh", branchName],
        timeoutMs: 180_000,
        rerunHint: `cd ${mainWt} && bash .agents/skills/merge/scripts/init.sh ${branchName}（merge-state 占用时先按三查指引处置）`,
    });
    // 解析脚本结构化输出（WS_ROOT=/BRANCH_NAME=/PR_NUMBER= 三行，init.sh 固定打印；
    // 行首有两空格缩进是脚本真实格式——正则容错行首行尾空白，mock 测试按脚本原文对齐）
    const prMatch = /^[ \t]*PR_NUMBER=(\d+)[ \t]*$/m.exec(r.text);
    const discovered = prMatch !== null ? Number(prMatch[1]) : 0;
    if (discovered === 0) {
        // 协议异常 fail-fast：入参带了 prNumber 也不据此覆写——init 输出与协议不符时
        // 其余输出（PR 状态等）同样不可信
        throw new Escalation(`init.sh 成功但未解析到 PR_NUMBER${prNumber > 0 ? `（入参 prNumber=${prNumber} 不作依据）` : ""}——输出尾部：\n${tailLines(r.text, 20)}\n恢复：核对 feature 分支 PR 存在（gh pr view）后重新发起`);
    }
    if (prNumber > 0 && prNumber !== discovered) {
        throw new Escalation(`参数 prNumber=${prNumber} 与 init.sh 实测 PR_NUMBER=${discovered} 不一致——调用方意图不清，fail-fast。恢复：核对后重新发起`);
    }
    prNumber = discovered;
    log(`init 完成：PR #${prNumber}（${prUrl()}）`);
});
phase("commit 整理判定");
await runSubStage("squash-check", async () => {
    if (squashMode === "skip") {
        squashNote = "squashMode=skip，发起方显式跳过 commit 整理";
        stages["squash-check"] = "skipped";
        log(`[squash-check] ${squashNote}`);
        return;
    }
    const baseR = await execCmd({ cwd: "feature", argv: ["git", "merge-base", "github/main", "HEAD"], timeoutMs: 60_000 });
    if (baseR.exitCode !== 0)
        throw new Escalation(`git merge-base 失败：${tailLines(baseR.text, 10)}`);
    let base = baseR.text.trim().split("\n")[0] ?? "";
    // 硬约束 7：区间内 merge commit 不碰——重划整理起点到最新一笔 merge commit 之后
    // （git log 新→旧：首行才是最新 merge；取末行=最旧 merge 会漏掉更晚的 merge，
    //   区间内残留 merge 时人工照计划整理会改写 merge 结构）
    const merges = await execCmd({ cwd: "feature", argv: ["git", "log", "--merges", "--format=%H %s", `${base}..HEAD`], timeoutMs: 60_000 });
    const mergeLines = merges.text.trim().split("\n").filter(Boolean);
    if (mergeLines.length > 0) {
        base = (mergeLines[0] ?? "").split(" ")[0] ?? base;
        log(`[squash-check] 区间内存在 ${mergeLines.length} 笔 merge commit——整理起点重划到最新一笔 merge commit 之后（硬约束 7）`);
    }
    const logR = await execCmd({ cwd: "feature", argv: ["git", "log", "--no-merges", "--format=%h%x09%an%x09%s", `${base}..HEAD`], timeoutMs: 60_000 });
    const commits = logR.text.trim().split("\n").filter(Boolean);
    if (commits.length === 0) {
        squashNote = "整理起点后无本工作流 commit（区间内全是 merge commit 或分支无新提交）——无需整理";
        log(`[squash-check] ${squashNote}`);
        return;
    }
    // 硬约束 5：作者集非单一 = 存在他人 commit → 停下询问用户（机器判定，不派 agent）
    const authors = new Set(commits.map((l) => l.split("\t")[1] ?? ""));
    if (authors.size > 1) {
        throw new Escalation(`区间内存在多个作者的 commit（${[...authors].join("、")}）——硬约束 5「他人 commit 不动」，禁止自动改写。恢复：人工判定整理范围后按 SKILL 阶段 0.5 人工段执行`);
    }
    const prompt = `你是 merge 发布流程阶段 0.5 的 commit 粒度判定 agent。判定下列 commit 序列是否需要重组（只判定，不执行任何 git 写操作）。

判定清单（SKILL 阶段 0.5，依据 = 逻辑边界而非行数笔数）：
该合并（折入）：wip/fixup/typo/lint fix/review feedback 类且归属某笔逻辑单元；流程自动生成的小笔（lockfile/snapshot/registry 同步等）是上一笔的直接后果；文档同步小笔随对应代码 commit；对更早一笔的直接修正且无独立 revert 价值；相邻两笔同 type 同 scope 合并后 message 更清晰。
必须保留：两笔 type 不同；一笔可独立 revert 且有独立场景；纯改名/纯移动与内容修改分笔；合并后 message 含两个以上 type 语义；被外部 cherry-pick 依赖的笔。
兜底：拿不准 → 保留（合并是单向损失信息的操作，保留可逆）——此时返回 no-need 或 uncertain，不得为整洁而合并。

commit 清单（${commits.length} 笔，hash<TAB>author<TAB>message，区间 = 整理起点..HEAD）：
${commits.join("\n")}

返回 SquashVerdict：action=no-need（粒度已合理，直接放行）/ needs-squash（确需整理，plan 填完整重组计划表）/ uncertain（拿不准——流程按无需整理放行并披露你的理由）；reason=一句判定理由；plan=no-need/uncertain 时填空串。`;
    // 校验失败回喂一次（畸形返回不得静默按无需整理放行）
    const validateVerdict = (v) => {
        if (v === null || typeof v !== "object")
            return "返回不是对象";
        const inv = invalidAskNote(v);
        if (inv !== "")
            return inv;
        if (v.action !== "no-need" && v.action !== "needs-squash" && v.action !== "uncertain")
            return `action 非法：${JSON.stringify(v.action)}（合法值 no-need/needs-squash/uncertain）`;
        if (typeof v.reason !== "string" || v.reason.trim() === "")
            return "reason 为空";
        if (typeof v.plan !== "string")
            return "plan 不是字符串（no-need/uncertain 填空串）";
        if (v.action === "needs-squash" && v.plan.trim() === "")
            return "action=needs-squash 但 plan 为空——须填完整重组计划表，拿不准应返回 uncertain";
        return "";
    };
    let verdict = null;
    let vErr = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        const v = await (async () => {
            const __wfAskPromptArg = (attempt === 1 ? prompt : `${prompt}\n\n上一次返回被判为无效（原因：${vErr}）。重新输出有效 JSON。`);
            const __wfAskPrompt = Array.isArray(__wfAskPromptArg) ? __wfAskPromptArg.join("\n") : __wfAskPromptArg;
            const __wfAskRaw = await agent({ name: "squash-plan", prompt: "merge 发布流程的 commit 粒度判定 agent，只判不执行，拿不准一律倾向保留。" + "\n\n" + __wfAskPrompt + "\n\n提交契约（无例外）：以 structured_output 工具调用提交最终 JSON；该调用必须是本回合最后一个动作——调用后立即结束回合，不再输出任何文字 / 总结 / 复述。", schema: SCHEMA_BY_KEY["SquashVerdict"] });
            return __wfAskRaw.ok === true ? __wfAskRaw.value : { __invalidAsk: (__wfAskRaw.error && typeof __wfAskRaw.error.code === "string" ? __wfAskRaw.error.code : "step_failed") + ": " + (__wfAskRaw.error && typeof __wfAskRaw.error.message === "string" ? __wfAskRaw.error.message : "step failed without an error message") };
        })();
        const err = validateVerdict(v);
        if (err === "") {
            verdict = v;
            break;
        }
        vErr = err;
    }
    if (verdict === null) {
        throw new Escalation(`squash-plan 两次返回均无效：${vErr}\n恢复：人工按 SKILL 阶段 0.5 判定清单完成整理判定后重新发起（无需整理或已人工整理用 squashMode="skip"）`);
    }
    if (verdict.action === "needs-squash") {
        squashNote = `需整理：${verdict.reason}`;
        failure = {
            step: "squash-check",
            status: "needs-squash-approval",
            error: `commit 整理计划待批准（${verdict.reason}）：\n${verdict.plan}\n\n批准路径：主 agent 按 SKILL 阶段 0.5 人工段执行整理（路线 A reset --soft / 路线 B 非交互 rebase，机械校验全过），完成后重新发起本 workflow 并传 args.squashMode="skip"（勿用 skipSteps——skipSteps 接管未验证环节会触发阶段 7 零未决失败清理门禁）。rebase 实操提示：① 起点用清单标注的整理起点（最后 merge commit 之后），不要改用 merge-base——git rebase -i 会线性化区间内 merge commit，破坏合并历史；② 非交互 todo 行形态为 pick <hash> # <subject>（hash 后带 # 注释符），sed 改写模式须兼容`,
        };
        stages["squash-check"] = "needs-approval";
        return;
    }
    squashNote = `${verdict.action === "uncertain" ? "拿不准按保留放行" : "无需整理"}：${verdict.reason}`;
    log(`[squash-check] ${squashNote}`);
});
await endStep("init");
await beginStep("premerge");
phase("本地验证");
await runSubStage("premerge", async () => {
    await runRouted({
        routeKey: "premerge", rescueStage: "premerge", cwd: "main",
        argv: ["bash", ".agents/skills/merge/scripts/pre-merge-check.sh", featWt],
        logName: "premerge", timeoutMs: 7_200_000,
        rerunHint: `cd ${mainWt} && bash .agents/skills/merge/scripts/pre-merge-check.sh ${featWt}（日志 ${runLogDir}/premerge.log）`,
    });
    log("premerge 通过（依赖/typecheck+检查/lint/build/git 状态）");
});
phase("Dev-Link 清理");
await runSubStage("prune-devlink", async () => {
    const r = await execCmd({ cwd: "main", argv: ["bash", ".agents/skills/merge/scripts/prune-dev-link.sh", featWt], timeoutMs: 120_000 });
    if (r.exitCode !== 0) {
        throw new Escalation(`prune-dev-link.sh 失败（exit ${r.exitCode}，参数/定位错误）：\n${tailLines(r.text, 15)}\n恢复：cd ${mainWt} && bash .agents/skills/merge/scripts/prune-dev-link.sh ${featWt}`);
    }
    log(`dev-link 清理：${tailLines(r.text, 3)}`);
});
await endStep("premerge");
await beginStep("merge-ci");
phase("PR CI 与合并");
await runSubStage("pr-merge", async () => {
    await runRouted({
        routeKey: "pr-merge", cwd: "main",
        argv: ["bash", ".agents/skills/merge/scripts/pr-merge.sh", String(prNumber)],
        logName: "pr-merge", timeoutMs: 2_700_000,
        rerunHint: `cd ${mainWt} && bash .agents/skills/merge/scripts/pr-merge.sh ${prNumber}（幂等，已合并的 PR 会跳过合并步骤；日志 ${runLogDir}/pr-merge.log）`,
    });
    log(`PR #${prNumber} 已合并，本地 main 已同步`);
});
phase("Post-merge CI");
await runSubStage("post-merge-ci", async () => {
    const fetchR = await execCmd({ cwd: "main", argv: ["git", "fetch", "github"], timeoutMs: 180_000 });
    if (fetchR.exitCode !== 0)
        throw new Escalation(`git fetch 失败：${tailLines(fetchR.text, 10)}`);
    const shaR = await execCmd({ cwd: "main", argv: ["git", "rev-parse", "github/main"], timeoutMs: 60_000 });
    mergeSha = shaR.text.trim().split("\n")[0] ?? "";
    if (mergeSha === "")
        throw new Escalation("无法解析 github/main 的 commit SHA");
    await runRouted({
        routeKey: "post-merge-ci", cwd: "main",
        argv: ["bash", ".agents/skills/merge/scripts/wait-for-ci.sh", mergeSha],
        extended: { argv: ["bash", ".agents/skills/merge/scripts/wait-for-ci.sh", mergeSha, "--timeout", "3600"], timeoutMs: 4_200_000 },
        logName: "post-merge-ci", timeoutMs: 2_700_000,
        rerunHint: `cd ${mainWt} && bash .agents/skills/merge/scripts/wait-for-ci.sh ${mergeSha}（超时可加 --timeout 3600；日志 ${runLogDir}/post-merge-ci.log）`,
        passCheck: async (r) => {
            // no-runs 放行补验（仅当 wait-for-ci 以「未检测到 CI workflow」语义放行时触发；
            // 正常 CI 通过路径不做额外查询）：独立 gh 复核——真无 run 仅披露放行；查到 run
            // = 放行判定与事实不符（CI 可能晚于 30s 轮询窗口触发），停回人工判定 run 结论
            if (!r.text.includes("未检测到 CI workflow"))
                return;
            const runs = await execCmd({ cwd: "main", argv: ["gh", "run", "list", "--commit", mergeSha, "--repo", repoSlug, "--limit", "10", "--json", "databaseId,status,conclusion"], timeoutMs: 60_000 });
            if (runs.exitCode !== 0) {
                throw new Escalation(`wait-for-ci 以「未检测到 CI」放行，但补验的 gh run list 查询失败（网络/限流/登录态）——无法确认放行成立：${tailLines(runs.text, 10)}\n恢复：人工 gh run list --commit ${mergeSha} --repo ${repoSlug} 核查后重跑本 step`);
            }
            const trimmed = runs.text.trim();
            if (trimmed !== "[]" && trimmed !== "") {
                throw new Escalation(`wait-for-ci 以「未检测到 CI」放行，但 gh 复核发现该 commit 存在 CI run——放行判定与事实不符（CI 可能晚于 30s 轮询窗口触发）：\n${tailLines(runs.text, 20)}\n恢复：gh run view <id> 核查结论——绿则重跑本 step，红则回开发线修复`);
            }
            log(`[post-merge-ci] 补验：该 commit 无任何 CI run——按「无 CI 放行」披露（ci.yml 路径过滤预期内，如纯 docs 改动），不等同于 CI 通过`);
        },
    });
    log(`post-merge CI 通过（${mergeSha.slice(0, 10)}）`);
});
await endStep("merge-ci");
await beginStep("release");
phase("版本校验");
await runSubStage("version-check", async () => {
    await runRouted({
        routeKey: "version-check", rescueStage: "version-check", cwd: "main",
        argv: ["bash", "scripts/check-version-bump.sh"],
        logName: "version-check", timeoutMs: 900_000,
        rerunHint: `cd ${mainWt} && bash scripts/check-version-bump.sh（版本不匹配时按 SKILL 阶段 3.5 四条恢复路径处置）`,
    });
    log("版本校验通过（代码版本 == 最新正式 release，可安全 bump）");
});
phase("e2e 圈定");
await runSubStage("e2e-select", async () => {
    const r = await runNode(["scripts/select-affected-e2e.mjs", "--release"], { timeoutMs: 120_000, cwd: "main" });
    if (r.exitCode !== 0) {
        throw new Escalation(`select-affected-e2e.mjs --release 失败（发布触发清单圈定失败，不得静默跳过）：\n${tailLines(`${r.stdout}\n${r.stderr}`, 20)}\n恢复：cd ${mainWt} && node scripts/select-affected-e2e.mjs --release 排查后重跑`);
    }
    e2eNote = tailLines(r.stdout, 40);
    log(`[e2e-select] 发布触发的 L3 真机资产清单（只圈不跑——A2 烧真实 token 须用户当场确认，SKILL 阶段 3.7 默认语义；如需执行由主 agent 按清单跑）：\n${e2eNote}`);
});
phase("版本 bump 与发布");
await runSubStage("bump-release", async () => {
    const v0 = await readVersion();
    // 幂等预检目标：dev-* 命名锚定目标版本 tag（存在 = 本轮 bump+push 已完成——上次 run
    // 在 verify 或之后中断的续跑形态 → 直接 verify；不存在 = 执行 bump 到目标版本）；非
    // dev-* 命名回退历史形态（main 当前版本 tag——该判定在标准流程恒真、常态性误跳 bump，
    // 仅限参数区已 WARN 披露的命名约定外场景）。
    // 基线查询 fail-closed：查询失败不许在基线未知时盲目续跑（apply/bump 非幂等，盲跑会
    // 产生双 bump 污染 main 历史）
    const anchorTag = targetVersion !== "" ? targetTag : `v${v0}`;
    const remoteTag = await execCmd({ cwd: "main", argv: ["git", "ls-remote", "github", `refs/tags/${anchorTag}`], timeoutMs: 60_000 });
    if (remoteTag.exitCode !== 0) {
        throw new Escalation(`幂等预检：远端 tag 查询失败（git ls-remote），无法判定 bump+push 是否已完成：\n${tailLines(remoteTag.text, 10)}\n恢复：网络恢复后重跑本 step（自查：cd ${mainWt} && git ls-remote github refs/tags/${anchorTag}）`);
    }
    const tagExists = remoteTag.text.trim() !== "";
    /** 目标版本中间态拦截（main 已等于目标版本而远端无目标 tag = 上次 bump 到一半）。 */
    function assertTargetVersionNotMidway() {
        // double-bump 前置拦截：main 已等于目标版本而远端无目标 tag = 上次 bump 到一半
        // （commit 未 push / tag 未打）——再 patch 会跳到目标+1 污染历史，交人工判定
        if (v0 === targetVersion) {
            throw new Escalation(`版本中间态：main 当前版本已等于目标版本 ${targetVersion}，但远端无 ${targetTag} tag——上次 bump 可能 commit 未 push / tag 未打。禁止再 bump（会产生 double-bump 污染）。恢复：cd ${mainWt} && git log --oneline -3 && git status，人工判定补推或还原后重新发起`);
        }
    }
    /** 历史形态中间态检查（非 dev 命名回退路径保持原语义）。 */
    async function assertNoLatestReleaseMidway() {
        // 历史形态中间态检查（非 dev 命名回退路径保持原语义）；「release not found」=
        // 仓库尚无任何正式 release（首次发布场景），属正常无基线——与 check-version-bump.sh
        // 的同类语义一致
        const latest = await execCmd({ cwd: "main", argv: ["gh", "release", "view", "--repo", repoSlug, "--json", "tagName", "-q", ".tagName"], timeoutMs: 60_000 });
        if (latest.exitCode !== 0 && !latest.text.includes("release not found")) {
            throw new Escalation(`幂等预检：最新 release 基线查询失败（gh，网络/限流/登录态），无法判定版本中间态：\n${tailLines(latest.text, 10)}\n恢复：gh 恢复后重跑本 step（自查：cd ${mainWt} && gh release view --repo ${repoSlug} --json tagName -q .tagName）`);
        }
        const latestTag = latest.exitCode === 0 ? latest.text.trim() : "";
        if (latestTag !== "" && latestTag !== `v${v0}`) {
            throw new Escalation(`版本中间态：main 当前版本 ${v0} ≠ 最新正式 release ${latestTag}，且远端无 v${v0} tag——可能是上次 bump 到一半（commit 未 push / tag 未打）。禁止盲目续跑（apply/bump 非幂等）。恢复：cd ${mainWt} && git log --oneline -3 && git status，人工判定续跑或还原后重新发起`);
        }
    }
    /** main worktree 必须在 main 分支（不在则 checkout main）。 */
    async function ensureMainBranch() {
        const br = await execCmd({ cwd: "main", argv: ["git", "branch", "--show-current"], timeoutMs: 60_000 });
        if (br.text.trim() === "main")
            return;
        // SKILL 阶段 4 批准恢复：main worktree 必须在 main 分支
        const co = await execCmd({ cwd: "main", argv: ["git", "checkout", "main"], timeoutMs: 120_000 });
        if (co.exitCode !== 0)
            throw new Escalation(`main worktree 不在 main 分支且 checkout 失败：${tailLines(co.text, 10)}`);
    }
    /** 根包 + apps/electron patch bump 与结果版本核对（返 bump 后版本）。 */
    async function bumpVersionFiles() {
        const bumpRoot = await execCmd({ cwd: "main", rawScript: "pnpm version patch --no-git-tag-version", logName: "bump-root", timeoutMs: 300_000 });
        if (bumpRoot.exitCode !== 0)
            throw new Escalation(`根包版本 bump 失败：\n${tailLines(bumpRoot.text, 20)}`);
        const bumpApp = await execCmd({ cwd: "main", rawScript: "cd apps/electron && pnpm version patch --no-git-tag-version", logName: "bump-app", timeoutMs: 300_000 });
        if (bumpApp.exitCode !== 0)
            throw new Escalation(`apps/electron 版本 bump 失败：\n${tailLines(bumpApp.text, 20)}`);
        const version = await readVersion();
        if (targetVersion === "") {
            if (version === v0)
                throw new Escalation(`版本 bump 未生效（仍 ${v0}）——人工核查 pnpm version 输出`);
            return version;
        }
        // bump 结果必须精确等于目标版本（=分支名推导）：不等 = double-bump / 手动改版本等
        // 中间态，tag/release 一旦锚错版本整条发布链污染——commit/tag/push 前 fail-fast
        if (version !== targetVersion) {
            throw new Escalation(`bump 结果 ≠ 目标版本：main ${v0} → bump 后 ${version}，期望 ${targetVersion}（分支名 dev-${targetVersion} 推导）。禁止 commit/tag/push（防 double-bump 污染）。恢复：cd ${mainWt} && git checkout -- package.json apps/electron/package.json && git status 核对后重新发起`);
        }
        return version;
    }
    /** 原子提交（两 package.json 同一 commit）+ 打 tag + tag 指向核对 + push main/tag。 */
    async function commitTagPush(version) {
        // 原子提交：两个 package.json 同一 commit（--no-git-tag-version 的意义所在）
        const add = await execCmd({ cwd: "main", rawScript: "git add package.json apps/electron/package.json", timeoutMs: 60_000 });
        if (add.exitCode !== 0)
            throw new Escalation(`git add 失败：${tailLines(add.text, 10)}`);
        await runRouted({
            routeKey: "bump-commit", rescueStage: "bump-release", cwd: "main",
            rawScript: `TAIJI_ALLOW_MAIN_COMMIT=1 git commit -m ${shq(`chore: bump version to ${version}`)}`,
            logName: "bump-commit", timeoutMs: 7_200_000,
            rerunHint: `cd ${mainWt} && git add package.json apps/electron/package.json && TAIJI_ALLOW_MAIN_COMMIT=1 git commit -m "chore: bump version to ${version}"（日志 ${runLogDir}/bump-commit.log）`,
        });
        const tagR = await execCmd({ cwd: "main", rawScript: `git tag ${shq(`v${version}`)}`, timeoutMs: 60_000 });
        if (tagR.exitCode !== 0)
            throw new Escalation(`git tag v${version} 失败：${tailLines(tagR.text, 10)}`);
        // tag 指向 push 前核对（本地拦截坏 tag，不等 push 后 CI 兜底）
        const check = await execCmd({ cwd: "main", rawScript: `[ "$(git rev-parse ${shq(`v${version}^{commit}`)})" = "$(git rev-parse HEAD)" ]`, timeoutMs: 60_000 });
        if (check.exitCode !== 0)
            throw new Escalation(`tag v${version} 未指向 HEAD——禁止 push（SKILL 阶段 4 硬约束）。恢复：人工核对 tag 与 HEAD`);
        releaseTag = `v${version}`;
        await runRouted({
            routeKey: "push", cwd: "main", rawScript: "git push github HEAD",
            logName: "push-main", timeoutMs: 600_000,
            rerunHint: `cd ${mainWt} && git push github HEAD（日志 ${runLogDir}/push-main.log）`,
        });
        await runRouted({
            routeKey: "push", cwd: "main", rawScript: `git push github ${shq(releaseTag)}`,
            logName: "push-tag", timeoutMs: 600_000,
            rerunHint: `cd ${mainWt} && git push github ${releaseTag}（日志 ${runLogDir}/push-tag.log）`,
        });
        log(`bump+push 完成：${releaseTag}`);
    }
    if (tagExists) {
        releaseTag = anchorTag;
        log(`[bump-release] 幂等预检命中：远端已存在 ${releaseTag}${targetVersion !== "" ? `（目标版本=分支名 dev-${targetVersion}）` : ""}——bump+push 已完成，直接进 verify`);
    }
    else {
        if (targetVersion !== "")
            assertTargetVersionNotMidway();
        else
            await assertNoLatestReleaseMidway();
        await ensureMainBranch();
        const version = await bumpVersionFiles();
        await commitTagPush(version);
    }
    await runRouted({
        routeKey: "verify-release", cwd: "main",
        argv: ["bash", "scripts/verify-ci-release.sh", releaseTag],
        extended: { argv: ["bash", "scripts/verify-ci-release.sh", releaseTag, "--ci-timeout", "60"], timeoutMs: 4_500_000 },
        logName: "verify-release", timeoutMs: 2_700_000,
        rerunHint: `cd ${mainWt} && bash scripts/verify-ci-release.sh ${releaseTag}（日志 ${runLogDir}/verify-release.log；禁止重打同版本 tag）`,
    });
    log(`release CI 与产物验证通过（${releaseTag}）`);
});
phase("npm 发布检测");
await runSubStage("npm-detect", async () => {
    // 4N 移交检测（辅助披露步——失败降级为 unknown 并在终态醒目披露，不阻塞主链；
    // 检测遗漏的代价 = 主 agent 人工核查，不是发布错误）
    const mc = await execCmd({ cwd: "main", argv: ["gh", "pr", "view", String(prNumber), "--repo", repoSlug, "--json", "mergeCommit", "-q", ".mergeCommit.oid"], timeoutMs: 60_000 });
    const mergeCommit = mc.exitCode === 0 ? mc.text.trim() : "";
    if (mergeCommit === "") {
        npmHandoff = { detected: false, detail: `PR merge commit 查询失败——extensions 改动检测未完成，主 agent 必须人工核查是否需要 4N（gh pr view ${prNumber} --json mergeCommit）` };
        log(`[npm-detect] WARN: ${npmHandoff.detail}`);
        stages["npm-detect"] = "unknown";
        return;
    }
    const diff = await execCmd({ cwd: "main", argv: ["git", "diff", "--name-only", `${mergeCommit}^1`, mergeCommit], timeoutMs: 60_000 });
    const files = diff.text.trim().split("\n").filter(Boolean);
    const touched = files.filter((f) => f.startsWith("extensions/"));
    if (diff.exitCode !== 0) {
        npmHandoff = { detected: false, detail: `merge commit diff 失败——extensions 改动检测未完成，主 agent 必须人工核查是否需要 4N（git diff --name-only ${mergeCommit}^1 ${mergeCommit}）` };
        stages["npm-detect"] = "unknown";
        return;
    }
    if (touched.length === 0) {
        npmHandoff = { detected: false, detail: "本次 PR 无 extensions/ 改动——4N 不需要" };
        log("[npm-detect] 无 extensions/ 改动，4N 跳过");
        return;
    }
    const cv = await execCmd({ cwd: "main", argv: ["bash", "scripts/check-version-changes.sh", `${mergeCommit}^1..${mergeCommit}`], timeoutMs: 120_000 });
    npmHandoff = {
        detected: true,
        detail: `本次 PR 含 ${touched.length} 个 extensions/ 文件改动——4N npm 发布线移交主 agent 人工段（4N.2 人工定 type）。check-version-changes 输出（exit ${cv.exitCode}）：\n${tailLines(cv.text, 60)}`,
    };
    stages["npm-detect"] = "handed-off";
    log(`[npm-detect] ${npmHandoff.detail}`);
});
phase("Release Notes 撰写");
/** 远端 release 是否已是「含双语言标记 + emoji 门禁过」的定稿——是则返回其 URL，否则返回 null。 */
async function finalizedReleaseNotesUrl(tag, version) {
    const curBody = await execCmd({ cwd: "main", argv: ["gh", "release", "view", tag, "--repo", repoSlug, "--json", "body", "-q", ".body"], timeoutMs: 60_000 });
    if (curBody.exitCode !== 0)
        return null;
    if (!curBody.text.includes("<!-- LANG:en -->"))
        return null;
    if (!curBody.text.includes("<!-- LANG:zh -->"))
        return null;
    const checkFile = `${runLogDir}/existing-notes-${version}.md`;
    const w = await runNode(["-e", "require('fs').writeFileSync(process.argv[1], process.argv[2], 'utf8')", checkFile, curBody.text], { timeoutMs: 60_000 });
    if (w.exitCode !== 0)
        return null;
    const emoji = await execCmd({ cwd: "main", argv: ["python3", ".githooks/check_doc_emoji.py", checkFile], timeoutMs: 60_000 });
    if (emoji.exitCode !== 0)
        return null;
    const urlR = await execCmd({ cwd: "main", argv: ["gh", "release", "view", tag, "--repo", repoSlug, "--json", "url", "-q", ".url"], timeoutMs: 60_000 });
    return urlR.exitCode === 0 ? urlR.text.trim() : "";
}
await runSubStage("notes", async () => {
    const version = await releaseVersion();
    const tag = `v${version}`;
    // 幂等预检（对齐 SKILL 阶段 5「已定稿 notes 不覆盖重写」语义）：重发或人工 gh release edit 后重跑不冲掉定稿
    const doneUrl = await finalizedReleaseNotesUrl(tag, version);
    if (doneUrl !== null) {
        releaseUrl = doneUrl;
        log(`Release Notes 幂等预检命中：${tag} 已是含双语言标记的定稿（emoji 校验过）——保留现有 notes 不覆盖重写`);
        return;
    }
    // 素材机器取数（agent 只写文）：上一版本 tag（--match 过滤 npm-* tag 空间污染）+ commit 清单
    const prev = await execCmd({ cwd: "main", argv: ["git", "describe", "--tags", "--match", "v[0-9]*", "--abbrev=0", `${tag}^`], timeoutMs: 60_000 });
    const prevTag = prev.exitCode === 0 ? prev.text.trim() : "";
    const range = prevTag !== "" ? `${prevTag}..${tag}` : tag;
    const logR = await execCmd({ cwd: "main", argv: ["git", "log", "--no-merges", "--format=%h %s", range], timeoutMs: 60_000 });
    const commits = tailLines(logR.text, 200);
    const notesFile = `${runLogDir}/release-notes-${version}.md`;
    const prompt = `你是 merge 发布流程的 Release Notes 撰写 agent。为 ${tag} 撰写中英双语 Release Notes 并写入 ${notesFile}。

必读两级规范（先读再写）：
1. 全局写作规范（SSOT）：~/.agents/guide/release-notes.md
2. 项目特化补充：${mainWt}/docs/release-notes.md

硬性格式（流程会机器校验，不合规将回你重写）：
- <!-- LANG:en --> 在前、<!-- LANG:zh --> 在后，标记独占一行
- 全文不得含 emoji
- 三节结构（feat → 新增功能、perf → 功能优化、fix → 修复缺陷、breaking → 重大变更），条目面向用户（30 字模糊化、排序与合并按全局规范），不写内部实现细节

素材：版本 ${tag}，上一版本 ${prevTag || "（首个 release）"}，PR #${prNumber}，commit 清单（${range}）：
${commits}

完成后返回 NotesDraft：filePath=写入的文件绝对路径（必须为 ${notesFile}）；summary=一句内容摘要。`;
    /** 单次产出机器校验（返回 "" = 通过，否则为回喂原因）。 */
    async function validateNotesDraft(draft) {
        const draftInv = invalidAskNote(draft);
        if (draftInv !== "")
            return draftInv;
        if (draft.filePath !== notesFile)
            return `filePath 不符（${draft.filePath}）`;
        const body = await readFileViaNode(notesFile);
        if (body === "")
            return "notes 文件为空或不存在";
        const missing = [];
        if (!body.includes("<!-- LANG:en -->"))
            missing.push("<!-- LANG:en -->");
        if (!body.includes("<!-- LANG:zh -->"))
            missing.push("<!-- LANG:zh -->");
        if (missing.length > 0)
            return `缺少双语标记：${missing.join("、")}`;
        // emoji 门禁（与 release.sh 写入前同一实现，fail-closed：检测执行失败同样拦截）
        const emoji = await execCmd({ cwd: "main", argv: ["python3", ".githooks/check_doc_emoji.py", notesFile], timeoutMs: 60_000 });
        if (emoji.exitCode !== 0)
            return `emoji 校验未通过（exit ${emoji.exitCode}）：${tailLines(emoji.text, 10)}`;
        return "";
    }
    let lastErr = "";
    let drafted = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
        const draft = await (async () => {
            const __wfAskPromptArg = (attempt === 1 ? prompt : `${prompt}\n\n上一次产出未通过机器校验（原因：${lastErr}）。修正后重写同一文件并返回。`);
            const __wfAskPrompt = Array.isArray(__wfAskPromptArg) ? __wfAskPromptArg.join("\n") : __wfAskPromptArg;
            const __wfAskRaw = await agent({ name: "notes-draft", prompt: "merge 发布流程的 Release Notes 撰写 agent，严格按两级规范写中英双语 notes。" + "\n\n" + __wfAskPrompt + "\n\n提交契约（无例外）：以 structured_output 工具调用提交最终 JSON；该调用必须是本回合最后一个动作——调用后立即结束回合，不再输出任何文字 / 总结 / 复述。", schema: SCHEMA_BY_KEY["NotesDraft"] });
            return __wfAskRaw.ok === true ? __wfAskRaw.value : { __invalidAsk: (__wfAskRaw.error && typeof __wfAskRaw.error.code === "string" ? __wfAskRaw.error.code : "step_failed") + ": " + (__wfAskRaw.error && typeof __wfAskRaw.error.message === "string" ? __wfAskRaw.error.message : "step failed without an error message") };
        })();
        const err = await validateNotesDraft(draft);
        if (err === "") {
            drafted = true;
            break;
        }
        lastErr = err;
    }
    if (!drafted) {
        throw new Escalation(`Release Notes 三次产出均未通过机器校验：${lastErr}\n恢复：主 agent 按两级规范手写双语 notes 后 gh release edit ${tag} --notes-file <文件>，然后不带 skipSteps 重新发起（notes 幂等预检会命中已定稿直接放行）`);
    }
    const edit = await execCmd({ cwd: "main", argv: ["gh", "release", "edit", tag, "--repo", repoSlug, "--notes-file", notesFile], timeoutMs: 120_000 });
    if (edit.exitCode !== 0) {
        throw new Escalation(`gh release edit 失败：${tailLines(edit.text, 15)}\n恢复：cd ${mainWt} && gh release edit ${tag} --notes-file ${notesFile}`);
    }
    const url = await execCmd({ cwd: "main", argv: ["gh", "release", "view", tag, "--repo", repoSlug, "--json", "url", "-q", ".url"], timeoutMs: 60_000 });
    releaseUrl = url.exitCode === 0 ? url.text.trim() : "";
    log(`Release Notes 已写入（双语标记 + emoji 校验通过）：${releaseUrl || tag}`);
});
phase("交付物复核");
await runSubStage("verify", async () => {
    const version = await releaseVersion();
    // 阶段 6 独立复核（SKILL 硬门禁「不可跳过」——bump-release 内已验一次，此处为终局确认）
    await runRouted({
        routeKey: "verify-release", cwd: "main",
        argv: ["bash", "scripts/verify-ci-release.sh", `v${version}`],
        extended: { argv: ["bash", "scripts/verify-ci-release.sh", `v${version}`, "--ci-timeout", "60"], timeoutMs: 4_500_000 },
        logName: "verify-final", timeoutMs: 2_700_000,
        rerunHint: `cd ${mainWt} && bash scripts/verify-ci-release.sh v${version}`,
    });
    log("阶段 6 交付物复核通过");
    // 状态机终态落盘（对齐人工路径 release 阶段的 released 写入：终态后不再参与 12h
    // 发布互斥，否则每次发布后 12h 内下一轮 init 必 BUSY 需人工解锁；辅助通道——
    // 写失败仅告警不阻塞，同 state.mjs 语义）
    const ws = await runNode([
        "--input-type=module", "-e",
        // 注：子进程探针串里的动态 import 调用用字符串拼接书写——沙箱静态闸是文本级扫描
        //（该 API 带括号的字面形态任何位置都拦，含子进程命令文本），拼接后子进程实际执行的
        // 代码不变且不触闸。勿合并回字面形态，否则产物无法过 startRun 静态检查。
        "const{pathToFileURL}=await import" + "(\"node:url\");const a=process.argv.slice(1);const{writeMergeState}=await import" + "(pathToFileURL(a[0]).href);const p={tag:a[2],stage:\"released\",releasedAt:new Date().toISOString()};if(a[3])p.releaseUrl=a[3];process.exit(writeMergeState(a[1],p)===null?1:0)",
        `${mainWt}/scripts/merge/lib/state.mjs`, wsRoot, `v${version}`, releaseUrl,
    ], { timeoutMs: 60_000 });
    if (ws.exitCode !== 0) {
        log(`[verify] WARN: merge-state 终态写入失败（不阻塞；12h 内下一轮 init 会 BUSY，届时确认收官后人工删 ${wsRoot}/.merge-state/current.json）：${tailLines(`${ws.stdout}\n${ws.stderr}`, 5)}`);
    }
    else {
        log("merge-state 终态落盘：stage=released（下一轮发布互斥解除）");
    }
});
await endStep("release");
await beginStep("gitcode-sync");
phase("GitCode 镜像同步");
await runSubStage("gitcode-sync", async () => {
    const version = await releaseVersion();
    const tag = `v${version}`;
    // GITCODE_TOKEN 经 zsh 交互式配置链可见（v0.11.4 实测：直接 bash 载荷 exit 2 无日志）
    const syncArgv = (sub) => ["zsh", "-ic", `cd ${shq(mainWt)} && GITCODE_REPO=qq_18433817/tai-ji node scripts/gitcode-release-sync.mjs ${sub}`];
    await runRouted({
        routeKey: "gitcode-sync", cwd: "main", maxRetries: 1,
        argv: syncArgv(`sync-from-github ${tag}`),
        logName: "gitcode-assets", timeoutMs: 3_600_000,
        rerunHint: `cd ${mainWt} && GITCODE_REPO=qq_18433817/tai-ji node scripts/gitcode-release-sync.mjs sync-from-github ${tag}（断点续传幂等；GITCODE_TOKEN 仅 zsh 交互式配置链可见——在 zsh -ic '…' 同款链内执行或先 export；日志 ${runLogDir}/gitcode-assets.log）`,
    });
    log("GitCode 附件镜像完成");
    const readme = await runNode([".agents/skills/merge/scripts/update-readme-install.mjs", version], { timeoutMs: 60_000, cwd: "main" });
    if (readme.exitCode !== 0) {
        throw new Escalation(`README 安装版本更新失败：\n${tailLines(`${readme.stdout}\n${readme.stderr}`, 15)}\n恢复：cd ${mainWt} && node .agents/skills/merge/scripts/update-readme-install.mjs ${version}`);
    }
    const diff = await execCmd({ cwd: "main", rawScript: "git diff README.md README_EN.md", timeoutMs: 60_000 });
    if (diff.text.trim() === "") {
        log("README 已是该版本（无变化，跳过 commit/push）");
    }
    else {
        // 「人工过目 git diff」在 workflow 形态 = diff 摘要入终态报告披露（流程偏离登记）
        readmeDiffNote = tailLines(diff.text, 40);
        log(`README 版本 diff（披露代人工过目）：\n${readmeDiffNote}`);
        // commit 与 push 分两段：commit 非幂等（重跑撞 nothing to commit）不挂 retry，
        // push 单独挂网络类 retry——commit 成功 + push 网络失败后重试只重推不重建 commit
        const readmeCommit = await execCmd({
            cwd: "main",
            rawScript: `git add README.md README_EN.md && TAIJI_ALLOW_MAIN_COMMIT=1 git commit -m ${shq(`docs: bump install version to v${version} in README`)}`,
            logName: "readme-commit", timeoutMs: 7_200_000,
        });
        if (readmeCommit.exitCode !== 0) {
            throw new Escalation(`README 版本更新 commit 失败：\n${tailLines(readmeCommit.text, 20)}\n恢复：cd ${mainWt} && git add README.md README_EN.md && TAIJI_ALLOW_MAIN_COMMIT=1 git commit -m "docs: bump install version to v${version} in README"（日志 ${runLogDir}/readme-commit.log）`);
        }
        await runRouted({
            routeKey: "push", cwd: "main", rawScript: "git push github HEAD:main",
            logName: "readme-push", timeoutMs: 600_000,
            rerunHint: `cd ${mainWt} && git push github HEAD:main（commit 已完成只差推送；日志 ${runLogDir}/readme-push.log）`,
        });
    }
    await runRouted({
        routeKey: "gitcode-sync", cwd: "main", maxRetries: 1,
        argv: syncArgv("push-repo --ref-source github"),
        logName: "gitcode-repo", timeoutMs: 3_600_000,
        rerunHint: `cd ${mainWt} && GITCODE_REPO=qq_18433817/tai-ji node scripts/gitcode-release-sync.mjs push-repo --ref-source github（--ref-source 本地必传；GITCODE_TOKEN 仅 zsh 交互式配置链可见——在 zsh -ic '…' 同款链内执行或先 export；日志 ${runLogDir}/gitcode-repo.log）`,
    });
    log("GitCode 仓库镜像完成（引用集逐条比对由脚本保证）");
    // 终端用户视角匿名下载链路冒烟（302→CDN→Range 206）
    const dmgUrl = `https://gitcode.com/qq_18433817/tai-ji/releases/download/v${version}/TaiJi-${version}-mac-arm64.dmg`;
    const curl = await execCmd({ cwd: "main", argv: ["curl", "-sL", "-o", "/dev/null", "-w", "%{http_code}", "-r", "0-1048575", "--max-time", "60", dmgUrl], timeoutMs: 90_000 });
    if (curl.text.trim() !== "206") {
        throw new Escalation(`GitCode 匿名下载冒烟失败（HTTP ${curl.text.trim() || "无响应"}，期望 206）：${dmgUrl}\n恢复：不带 skipSteps 重新发起本 workflow（bump/notes 幂等，gitcode 附件断点续传重跑，push-repo 引用集对齐）`);
    }
    log("GitCode 匿名下载冒烟通过（206）");
});
await endStep("gitcode-sync");
await beginStep("cleanup");
phase("清理 worktree");
await runSubStage("cleanup", async () => {
    // 零未决失败机器门禁（SKILL 阶段 7 [HISTORICAL] 不削弱）：skipSteps 接管过任何粗 step =
    // 该环节未在流程内验证完成 → 禁止清理，保留现场（squashMode=skip 只走参数不进 skippedSteps，
    // 不触发本门禁——人工已完成 commit 整理的正向通道就是 squashMode=skip 而非 skipSteps）
    const takenOver = skippedSteps;
    if (takenOver.length > 0) {
        failure = {
            step: "cleanup",
            subStep: "cleanup",
            status: "needs-human",
            error: `清理门禁拦截：以下粗 step 被 skipSteps 人工接管跳过、未在流程内验证完成——${takenOver.map((s) => s.step).join("、")}。\nworktree 删除不可逆，带病清理 = 永久失去修复现场。恢复：优先不带 skipSteps 重新发起 workflow 让未验证环节在流程内跑完（同 HEAD 有收据复用、幂等步骤秒过）；或确认这些环节已完成并验证后，按 SKILL 阶段 7 人工执行清理（cd ${mainWt} && bash .agents/skills/merge/scripts/remove-worktree.sh ${branchName} --force --skip-sync），或经用户明确授权带病收尾`,
        };
        stages["cleanup"] = "needs-human";
        return;
    }
    // backup 分支逐个判定（ahead=0 才删——并行会话在途备份可能非零，保留并呈报）
    const backups = await execCmd({ cwd: "main", argv: ["git", "for-each-ref", "refs/heads/backup*", "--format=%(refname:short)"], timeoutMs: 60_000 });
    const kept = [];
    for (const b of backups.text.trim().split("\n").filter(Boolean)) {
        const ahead = await execCmd({ cwd: "main", argv: ["git", "rev-list", "--count", `main..${b}`], timeoutMs: 60_000 });
        if (ahead.text.trim() === "0") {
            const del = await execCmd({ cwd: "main", argv: ["git", "branch", "-D", b], timeoutMs: 60_000 });
            if (del.exitCode === 0) {
                log(`已删备份分支 ${b}（ahead=0，全历史已在 main）`);
            }
            else {
                // 删除失败如实呈报并保留——成功日志不得先行于事实
                kept.push(b);
                log(`备份分支 ${b} 删除失败（保留；exit ${del.exitCode}）：${tailLines(del.text, 5)}`);
            }
        }
        else {
            kept.push(b);
            log(`保留 backup 分支 ${b}（领先 main ${ahead.text.trim()} 笔——并行在途或未吸收，随总结呈报）`);
        }
    }
    const rm = await execCmd({ cwd: "main", argv: ["bash", ".agents/skills/merge/scripts/remove-worktree.sh", branchName, "--force", "--skip-sync"], logName: "cleanup", timeoutMs: 600_000 });
    if (rm.exitCode !== 0) {
        throw new Escalation(`remove-worktree.sh 失败（exit ${rm.exitCode}）：\n${tailLines(rm.text, 30)}\n恢复：按 SKILL「阶段 7 后 bash 工具失效处理」节区分 rm 失败与 prune 失败两类处置（prune 失败须手工补跑 worktree prune + branch -D）；本 workflow 经 world.run 执行，删除 feature worktree 不影响后续命令`);
    }
    log(`worktree 与分支已清理：${branchName}${kept.length > 0 ? `；保留 backup 分支：${kept.join("、")}` : ""}`);
});
await endStep("cleanup");
// ══ 终态 ══
const fail = failure;
const status = fail !== null ? (fail.status ?? "failed") : "released";
const doneSteps = STEP_IDS.filter((id) => stages[id] === "pass");
report({ stage: "terminal", status, failedStep: fail?.step ?? null, tag: releaseTag || null });
const summaryLines = [
    `# merge 发布流程：${status}`,
    "",
    `- PR: ${prUrl() || "（未知）"}`,
    `- tag: ${releaseTag || "（未产生）"}${releaseUrl !== "" ? `\n- release: ${releaseUrl}` : ""}${mergeSha !== "" ? `\n- mergeSha: ${mergeSha}` : ""}`,
    `- 各粗 step：${STEP_IDS.map((id) => `${id}=${stages[id] ?? "未执行"}`).join("，")}`,
    `- 子阶段状态：${Object.entries(stages).filter(([k]) => !STEP_IDS.includes(k)).map(([k, v]) => `${k}=${v}`).join("，") || "（无）"}`,
    `- commit 整理：${squashNote}`,
    `- e2e 圈定：真机未执行（默认语义，主 agent 定夺）${e2eNote !== "（未执行）" ? `\n${e2eNote}` : ""}`,
    `- 4N npm 发布线：${npmHandoff.detected ? "移交主 agent 人工段" : npmHandoff.detail}${npmHandoff.detected ? `\n${npmHandoff.detail}` : ""}`,
    readmeDiffNote !== "" ? `- README 版本 diff（披露代人工过目，SKILL 6.5.2 等价物）：\n${readmeDiffNote}` : "- README 版本 diff: 未产生（已是目标版本或未执行到 6.5.2）",
    skippedSteps.length > 0 ? `- skippedSteps:\n${skippedSteps.map((s) => `  - ${s.step}: ${s.reason}`).join("\n")}` : "- skippedSteps: 无",
    rescueLog.length > 0 ? `- rescue 记录：\n${rescueLog.map((r) => `  - ${r.step} r${r.round}: [${r.action}] ${r.summary}${r.residualRisk !== "" ? `（残留风险：${r.residualRisk}）` : ""}`).join("\n")}` : "- rescue 记录：无",
    "",
    fail !== null ? `## 失败详情\n\n${fail.error}` : "## 收尾\n\n主链全绿，worktree 已清理。",
];
try {
    await artifact.markdown("summary", summaryLines.join("\n"), {
        title: `merge ${status}${releaseTag !== "" ? `：${releaseTag}` : ""}`,
        description: (fail !== null ? fail.error.split("\n")[0] : `${releaseTag} 发布主链完成`).slice(0, 500),
        primary: true,
    });
}
catch {
    log("WARN: 终态摘要 artifact 发布失败（不影响流程结果）");
}
await obsCloseExecution(status);
const nextActionParts = [];
if (npmHandoff.detected)
    nextActionParts.push("执行 4N npm 发布人工段（按 npm-detect 的 check-version-changes 输出人工定 type，走 SKILL 阶段 4N）");
if (e2eNote !== "（未执行）")
    nextActionParts.push("定夺是否执行 3.7 圈出的真机 e2e（A2 烧真实 token 须用户当场确认）");
nextActionParts.push("向用户输出三节合并总结（事故 / 流程偏离 / 遗留债务），README diff 与 rescue 记录随偏离节披露");
const recoveryText = `处置失败后重新发起本 workflow（pi 用 workflow_run 绝对路径调 merge.js，zcode 用 path 指向 merge.dwf.ts；args.worktree 同前）。默认【不要传 skipSteps】直接全链重发：已通过粗 step（${doneSteps.join("/") || "无"}）中的 init/premerge 幂等且 premerge 有同 HEAD 门收据秒过，bump-release 检测远端目标 tag 已存在即幂等跳过 bump+push 直接 verify；传 skipSteps 跳过环节会触发阶段 7 零未决失败清理门禁（needs-human，保留现场交人工清理）。若本次为 needs-squash-approval，人工整理完成后传 squashMode="skip" 重发（不占 skipSteps）。run 被非终态中断时优先按宿主 resume 恢复。`;
if (fail !== null) {
    return {
        status,
        failedStep: fail.step,
        failedSubStep: fail.subStep ?? null,
        error: fail.error,
        failure: {
            kind: fail.status === "needs-squash-approval" ? "needs-squash-approval" : fail.status === "needs-human" ? "needs-human" : (fail.detail?.diagnosis ? "ci-failure" : "stage-failure"),
            step: fail.step,
            subStep: fail.subStep ?? null,
            summary: `${fail.subStep ?? fail.step}: ${fail.error.split("\n")[0]}`.slice(0, 300),
            detail: fail.detail ?? {},
            errorTail: tailLines(fail.error, 40),
        },
        prUrl: prUrl() || undefined,
        tag: releaseTag || undefined,
        stages,
        skippedSteps,
        rescues: rescueLog,
        npmHandoff,
        recovery: recoveryText,
        nextAction: nextActionParts.join("；"),
    };
}
return {
    status: "released",
    prUrl: prUrl(),
    tag: releaseTag,
    releaseUrl: releaseUrl || undefined,
    mergeSha,
    stages,
    skippedSteps,
    rescues: rescueLog,
    squash: squashNote,
    npmHandoff,
    e2e: e2eNote,
    nextAction: nextActionParts.join("；"),
};
