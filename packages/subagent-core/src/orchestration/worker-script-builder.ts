/**
 * Workflow Extension — Worker Script Builder
 *
 * 生成运行 workflow 脚本的 Worker 线程源码字符串：注入全局函数
 * agent/parallel/pipeline/phase/log，并在 worker 内部处理
 * parentPort 消息循环（agent-call / agent-result / abort / budget-update）。
 *
 * 层归属：Infra（源码字符串生成，纯文本拼接，无 Pi 依赖）。
 *
 * 设计：
 * - WorkerLogEntry 类型来源 engine/models/types.js（不在本文件重复声明）。
 * - **AC-4 不变式**：buildWorkerScript 生成的脚本格式逐字保留——
 * 用户资产（workflow 脚本依赖 agent/parallel/pipeline/$ARGS/$BUDGET 等契约）。
 *
 * 兼容 Claude Code Workflow 脚本格式：
 * - agent(promptString) / agent(promptString, { label?, schema?, model?, scene? }) /
 * agent({ prompt, schema?, model?, scene?, description? })
 * - agent(nameString, personaString) → 同步返回 { ask } 句柄（原生链式签名，阶段 1b）：
 * ask(typeKeyOrPrompt, maybePrompt) 按 registerAskSchemas 注入的注册表判别 schema 形态，
 * 失败不抛（返回 { __invalidAsk } 标记对象，公共体 invalidAskNote 校验器依赖）
 * - parallel([agent(...), ...]) 或 parallel([{ task, agent }, ...])
 * - pipeline([stageFn, ...])
 * - phase(name), log(msg)
 * - $ARGS, $WORKSPACE, $BUDGET
 * - module.exports = { meta, execute } 自动调用
 *
 * 生成的源码通过 `new Worker(code, { eval: true, workerData })` 在隔离的 Worker 线程运行。
 *
 * 通信协议（AC-4 契约；[D3] 新增 phase 消息）：
 * Worker → Main (postMessage):
 * { type: "agent-call", callId: number, opts: AgentCallOpts, phase?: string,
 *   callSite?: { line: number; column: number }, dispatchChain?: Array<{ line: number; column: number }> }
 *   —— callSite / dispatchChain = 脚本内调用帧坐标（1-based，归一到脚本文本；捕获与
 *   区间判定见下方「脚本帧捕获」节）。无脚本帧时两字段都不造键。
 * { type: "return", result: unknown }
 * { type: "error", runId: string, error: string }
 * { type: "log", phase: string, message: string }
 *   —— log() 的唯一通路：主线程 handleWorkerMessage 的 log case 即时消费（push 进
 *   run.state.errorLogs + debug 留痕，error-recovery.ts）。[B-3] 旧实现同时把内容
 *   记入 _workerLogs 随 return/error 消息再带回一份——同一日志在 errorLogs 占两格、
 *   TUI 双份，已退役。崩溃场景（return/error 消息未发出）丢 log 条目可接受：
 *   log 是 T7 补充可观测，非持久化权威。
 * { type: "phase", phase: string }
 *   —— [D3] phase() 切换的唯一通路：主线程 handleWorkerMessage 的 phase case 经
 *   dispatchPhaseStarted 落 record（phase 状态机转移事件，重启折叠重建）。postMessage
 *   异步通道固有竞态（worker 执行 phase() 后、消息送达壳侧前死亡 → 转移事件缺失）
 *   由 fold 自愈规则承接（agent-started 载荷的 phase 字段驱动 pending → running）；
 *   持久修复通道 = resume 后脚本确定性重放重新执行 phase() 补落事件。
 *
 * Main → Worker (parentPort.on("message")):
 * { type: "agent-result", callId: number, result: AgentResult, cached: boolean }
 * { type: "budget-update", budget: unknown }
 * { type: "abort", reason: string }
 *   —— [OR-3] 主线程在 abortRun/terminateRunningRuns 终止 run 时、worker.terminate
 *   之前广播本消息；worker 侧 _pendingCalls 全部 reject（WorkflowAbortedError）并
 *   清理，脚本 catch 后自然收尾退出（P-T3：广播与 worker 自然退出交错不产
 *   unhandledRejection）。
 *
 * [OR-3] per-call 超时：agent() 的 pending 在 opts.timeoutMs > 0 时接线消息层自己的
 * 超时——主线程对 agent-call 永不回话（畸形消息丢弃 / postMessage 双重失败 / runner
 * 不 settle）时 pending 以错误 resolve（对齐 agent-result 失败容错策略：不 reject、
 * 不放大成脚本 error → rebuild）。缺省（未传 timeoutMs）= 不限，与 runner 侧
 * per-call timeout 语义一致。
 */

// ── 脚本帧捕获：callSite / dispatchChain 的供源（运行时事实字段）──────────────
//
// 为什么在 worker 里捕获调用栈：实例 ↔ 脚本调用点的身份只有执行现场知道。静态解析器
// 按名字猜（description / helper 名），helper 体内实现行、链式 .ask、require 进来的
// 内核里的派发都对解析器不可见；V8 栈帧的 (line, column) 是事实坐标，随 agent-call
// 消息到达壳侧落 agent-started 帧，成为静态节点与运行实例的共同键。
//
// 帧区间判定（selectWorkerScriptFrames）：文件名命中 worker 源码名集合，且帧行号落在
// 脚本体区间 (preLineCount, preLineCount + scriptLineCount]。只按文件名过滤不够——worker
// 整段源码（PRE / 脚本 / POST）同在一个 eval 文件名下：
// - 下界排除 PRE 自身帧（agent() 与捕获 helper）；
// - 上界排除 POST 顶层帧：脚本首个同步调用时，调用栈在 POST 的 `})()` 调用行收尾
//   （实测：栈尾帧 = POST 末行），不卡上界就会在链尾混入一条脚本外坐标。

/**
 * worker eval 源码帧的文件名精确集合（V8 CallSite.getFileName() 命中其一 = worker 源码帧；
 * 前缀命中另见 WORKER_SCRIPT_FILE_PREFIXES）。
 * 首项 = Node 24 worker eval 实测名；次项 = sourceURL 备选名（两宿主实测均不理会该注释，
 * 保留为未来运行时的自证通道）。
 * 真机实证（阶段 0 V0-3，pi 二进制 = Bun 编译产物，内嵌 Bun v1.4.4）：Bun 的 worker eval
 * 帧名 = `blob:<随机 uuid>`，不落精确集合 → 前缀表命中（行号仍脚本相对，归一逻辑通用）。
 * 判定按集合 + 前缀过滤，成员增减只改这两处；worker 侧经 JSON 注入。
 */
export const WORKER_SCRIPT_FILE_NAMES: readonly string[] = ["[worker eval]", "taiji-workflow-script"];

/**
 * worker eval 源码帧的文件名前缀集合（startsWith 命中）。Bun 的 blob URL 全局唯一对应
 * 本 worker 的 eval 源码，前缀判定无歧义；`blob:` 带冒号避免误命中同名前缀的普通路径。
 */
export const WORKER_SCRIPT_FILE_PREFIXES: readonly string[] = ["blob:"];

/** 纯函数入参的最小帧面（V8 CallSite 的三个位置访问器）——按结构面入参，单测可喂伪帧。 */
export interface WorkerStackFrameSource {
  getFileName(): string | null;
  getLineNumber(): number | null;
  getColumnNumber(): number | null;
}

/**
 * 脚本体首行前缀：buildWorkerScript 以 `"\n" + 本前缀 + 脚本` 拼接，首行因此比脚本文本多出前缀宽度的缩进。
 * 帧列归一减掉的宽度必须与它同源（手抄数字会随拼接形态漂移）。
 */
const WORKER_SCRIPT_FIRST_LINE_PREFIX = "  ";

/**
 * worker 帧行号 → 脚本行号（1-based；脚本体首行 = preLineCount + 1）。
 *
 * 纯函数、零闭包依赖：与 selectWorkerScriptFrames 一起经 `Function.prototype.toString`
 * 原文注入 worker 源码（下方 PRE），宿主侧单测直调——同一份源码，禁止在模板字符串里
 * 手抄第二份；因此函数体只能引用自身形参。
 */
export function scriptLineOf(frameLine: number, preLineCount: number): number {
  return frameLine - preLineCount;
}

/**
 * V8 栈帧 → 脚本体坐标（callSite / dispatchChain 供源）。经 toString 注入 worker，约束同上。
 *
 * 坐标归一到脚本文本：行 = scriptLineOf(帧行号)；脚本首行列减 firstLineIndent（= 拼接
 * 给首行注入的 WORKER_SCRIPT_FIRST_LINE_PREFIX 宽度，V8 列号含这段缩进，不减会让首行
 * 调用点与 acorn 列（callee 起始列 0-based + 1）错位）。其余行原值。
 *
 * 返回 undefined = 无脚本体帧（调用方不造键）；否则 callSite = 最内层脚本帧，
 * dispatchChain = 全部脚本帧（内 → 外，首元素即 callSite）。非脚本帧（require 进来的
 * 内核帧、node 内部帧）不在链上，脚本里调用内核的那一行作为链尾脚本帧保留。
 */
export function selectWorkerScriptFrames(
  sites: readonly WorkerStackFrameSource[],
  fileNames: readonly string[],
  preLineCount: number,
  scriptLineCount: number,
  firstLineIndent: number,
  filePrefixes: readonly string[] = [],
): { callSite: { line: number; column: number }; dispatchChain: Array<{ line: number; column: number }> } | undefined {
  const chain: Array<{ line: number; column: number }> = [];
  for (const site of sites) {
    const fileName = site.getFileName();
    const hit = fileName !== null &&
      (fileNames.indexOf(fileName) >= 0 || filePrefixes.some((p) => fileName.startsWith(p)));
    if (!hit) continue;
    const frameLine = site.getLineNumber();
    const column = site.getColumnNumber();
    if (frameLine === null || column === null) continue;
    if (frameLine <= preLineCount || frameLine > preLineCount + scriptLineCount) continue;
    const line = scriptLineOf(frameLine, preLineCount);
    chain.push({ line, column: line === 1 ? column - firstLineIndent : column });
  }
  if (chain.length === 0) return undefined;
  return { callSite: chain[0], dispatchChain: chain };
}

/** 文本行数（按 "\n" 计——与 V8 对 eval 源码的行计数同口径；脚本含 \r 等其他行终止符时两侧行号一起漂移，不在本处补偿）。 */
function countLines(text: string): number {
  return text.split("\n").length;
}

/** 脚本文本行数（dispatchChain 上界判定用；口径见 countLines）。 */
export function workerScriptLineCount(userScript: string): number {
  return countLines(userScript);
}

/** PRE 占位符（buildWorkerScript 替换为派生行数；替换值恒单行数字，不改变 PRE 行数）。 */
const PRE_LINE_COUNT_PLACEHOLDER = "__WORKER_PRE_LINE_COUNT__";
const SCRIPT_LINE_COUNT_PLACEHOLDER = "__WORKER_SCRIPT_LINE_COUNT__";

// ── Build worker source ─────────────────────────────────────

/**
 * Template constant segments（模块级 hoisting，IF5/TC8）——
 * 常量段在模块加载时构造一次，buildWorkerScript 每次调用只做两次占位符替换 + 三段 concat，
 * 消除每次 run 的 330+ 元素数组重建 + join 分配（#11 低优先形态）。
 *
 * 输出与 hoisting 前逐字节一致（join("\n") 拼装语义精确保留），由
 * __tests__/worker-script-template-snapshot.test.ts 的 byte-identical 快照锚定
 * （fixture 由改造前实现生成）。
 */

/** PRE 段：use strict … User workflow script 注释行（不含 userScript）。
 *
 * 两处非字面量内容：① 「脚本帧捕获」节的 scriptLineOf / selectWorkerScriptFrames 经
 * toString 原文注入（单源）；② _WORKER_PRE_LINE_COUNT / _WORKER_SCRIPT_LINE_COUNT 是
 * 占位符，buildWorkerScript 按派生行数替换（占位行恒单行，PRE 行数替换前后同值）。 */
const WORKER_TEMPLATE_PRE = [
  '"use strict";',
  // 脚本帧捕获需要更深的栈：V8 默认 10 帧，PRE 自身 2 帧 + agent 1 帧 + 脚本帧 + require
  // 内核帧 + node 内部帧即可能截掉链尾的脚本调用行；64 给 helper 链 / 内核派发留足余量。
  'Error.stackTraceLimit = 64;',
  '// Module-scope helpers: accessible to BOTH the IIFE body AND the outer',
  '// .then()/.catch() handlers (which run outside the IIFE). _workerLogs/',
  '// _pushWorkerLog/_safePost + the parentPort/workerData handles must all live',
  '// here — a previous version declared _safePost inside the IIFE, so the',
  '// .then()/.catch() return/error handlers threw ReferenceError: _safePost is',
  '// not defined, crashing the Worker on EVERY script return (exit code 1) and',
  '// losing all diagnostics. require() is cached, so destructuring once at module',
  '// load and reusing everywhere avoids the redundant require calls that used to',
  '// appear in the IIFE and the outer .then/.catch.',
  'const { parentPort: _parentPort, workerData: _workerData } = require("node:worker_threads");',
  'const _workerLogs = [];',
  '// IF6(#12): known agent() fields — hoisted to module scope, built once per worker',
  '// (was rebuilt inside agent() on every call; field set is call-invariant).',
  'const _KNOWN_FIELDS = new Set(["prompt", "description", "schema", "model", "scene", "label", "task", "agent", "phase", "skill", "timeoutMs", "maxTurns", "cwd", "fork", "worktree", "returnMeta", "thinkingLevel", "engine"]);',
  '// ── 原生链式签名 agent(name, persona).ask(...) 的 schema 注册表（阶段 1b）──',
  '// 空表启动：typeKey → JSON Schema 由宿主壳（pi 产物模板顶层）调 registerAskSchemas 注入一次；',
  '// 引擎不预置任何 typeKey。模块级声明（IIFE 外）：壳脚本顶层可自由声明/解构同名本地',
  '//（如 review-fix-loop-utils 的 parseResult），不占宿主 IIFE 名单（script-syntax 对账）且经',
  '// 闭包对 IIFE 内的 agent 可见。',
  'const _ASK_SCHEMAS = {};',
  'function registerAskSchemas(obj) { Object.assign(_ASK_SCHEMAS, obj); }',
  '// 结构化返回解析（名字加引擎前缀 _ 避免与壳脚本侧同名工具的语义混滑）。与壳侧',
  '// parseResult 不相同：本函数只做「对象直返 / JSON.parse 字符串」两级，无壳侧的',
  '// markdown fence / 花括号提取——worker 收到的已是宿主提取后的返回值，无需再剥壳。',
  'function _parseStructuredResult(value) {',
  '  if (value && typeof value === "object") return value;',
  '  if (typeof value === "string" && value.trim() !== "") {',
  '    try {',
  '      const parsed = JSON.parse(value);',
  '      return parsed && typeof parsed === "object" ? parsed : null;',
  '    } catch {',
  '      return null;',
  '    }',
  '  }',
  '  return null;',
  '}',
  // ── 脚本帧捕获：callSite / dispatchChain 供源（判定与归一规则见模块头「脚本帧捕获」节）──
  // worker 整段源码（PRE/脚本/POST）同在一个 eval 文件名下：脚本体 = 帧行号落在
  // (PRE 行数, PRE 行数 + 脚本行数]——下界排除 PRE 自身帧（agent()/捕获 helper），
  // 上界排除 POST 顶层帧（脚本首个同步调用的栈尾 = POST 的 `})()` 调用行）。
  // 两个行数由 buildWorkerScript 按 PRE 文本行数 / 脚本文本行数派生后替换占位符——
  // 禁手抄：PRE 增删行即漂移（宿主侧 WORKER_PRE_LINE_OFFSET 同源派生，快照锁定）。
  'const _WORKER_PRE_LINE_COUNT = __WORKER_PRE_LINE_COUNT__;',
  'const _WORKER_SCRIPT_LINE_COUNT = __WORKER_SCRIPT_LINE_COUNT__;',
  'const _WORKER_SCRIPT_FILE_NAMES = ' + JSON.stringify(WORKER_SCRIPT_FILE_NAMES) + ';',
  'const _WORKER_SCRIPT_FILE_PREFIXES = ' + JSON.stringify(WORKER_SCRIPT_FILE_PREFIXES) + ';',
  'const _WORKER_SCRIPT_FIRST_LINE_INDENT = ' + WORKER_SCRIPT_FIRST_LINE_PREFIX.length + ';',
  scriptLineOf.toString(),
  selectWorkerScriptFrames.toString(),
  // Error.prepareStackTrace 是进程级 V8 钩子：临时改为回传原始 CallSite 数组（err.stack
  // 惰性格式化，首次访问经它求值），取完在 finally 恢复原值——不改写脚本 / 其他库对
  // stack 的默认格式化。捕获失败不兜底：帧坐标是事实字段，环境不支持必须显式失败。
  'function _captureCallSites() {',
  '  const err = new Error();',
  '  const original = Error.prepareStackTrace;',
  '  Error.prepareStackTrace = function (_error, sites) { return sites; };',
  '  try {',
  '    const sites = err.stack;',
  '    return Array.isArray(sites) ? sites : [];',
  '  } finally {',
  '    Error.prepareStackTrace = original;',
  '  }',
  '}',
  'function _pushWorkerLog(level, args) {',
  '  try { _workerLogs.push({ level, message: args.map((a) => typeof a === "string" ? a : JSON.stringify(a)).join(" ") }); } catch (e) { /* swallow */ }',
  '}',
  '// ── safePostMessage wrapper: 统一 postMessage 防御（DataCloneError 等）──',
  '// Module-scope so the outer .then/.catch return/error handlers can use it.',
  '// context 取值约定（诊断标识）：固定为消息类型字面量——',
  '// "agent-call" / "return" / "error"，调用方据此在日志里',
  '// 一眼定位是哪类 postMessage 失败。新增调用点必须传对应 context。',
  'function _safePost(msg, context) {',
  '  try { _parentPort.postMessage(msg); return true; }',
  '  catch (e) {',
  '    const errMsg = e && e.message ? e.message : String(e);',
  '    const stack = e && e.stack ? e.stack : "";',
  '    _pushWorkerLog("error", ["[postMessage failed:" + context + "]", errMsg, stack]);',
  '    return false;',
  '  }',
  '}',
  '(async () => {',
  '  const parentPort = _parentPort;',
  '  const workerData = _workerData;',
  '',
  '  if (!parentPort) {',
  '    throw new Error("Workflow worker: parentPort is null — not running in a Worker thread");',
  '  }',
  '',
  '  // ── Intercept console.* to avoid leaking worker diagnostics into the input area ──',
  '  console.log = function (...args) { _pushWorkerLog("log", args); };',
  '  console.warn = function (...args) { _pushWorkerLog("warn", args); };',
  '  console.error = function (...args) { _pushWorkerLog("error", args); };',
  '  console.info = function (...args) { _pushWorkerLog("info", args); };',
  '',
  '  // ── Internal state ──',
  '  let _callIdCounter = 0;',
  '  let _agentCallCount = 0;',
  '  const _pendingCalls = new Map();',
  '  const _callCache = workerData.callCache instanceof Map',
  '    ? workerData.callCache',
  '    : new Map(Object.entries(workerData.callCache || {}).map(([k, v]) => [Number(k), v]));',
  '',
  '  // ── Injected globals ──',
  // $ARGS 是唯一参数契约（SKILL.md 同源）：workerData.args 结构化克隆副本。
  // 不设 args 别名——别名占用最高频命名直觉（产物模板段本地清洗副本惯用 args），
  // 同作用域拼接下顶层 const args 即解析期 SyntaxError（2026-11-30 裁决删除；原别名无文档、无消费者）。
  '  const $ARGS = (workerData.args && typeof workerData.args === "object") ? workerData.args : {};',
  '  const $WORKSPACE = typeof workerData.workspace === "string" ? workerData.workspace : "";',
  '  const _budgetData = {',
  '    total: (workerData.budget && workerData.budget.maxTokens) || 0,',
  '    _spentTokens: (workerData.budget && workerData.budget.usedTokens) ?? 0,',
  '    _spentCost: (workerData.budget && workerData.budget.usedCost) ?? 0,',
  '  };',
  '  const $BUDGET = {',
  '    get total() { return _budgetData.total; },',
  '    spent() { return _budgetData._spentTokens; },',
  '    remaining() { return Math.max(0, _budgetData.total - _budgetData._spentTokens); },',
  '  };',
  '',
  '  // ── Run-level model/thinkingLevel override (Option B symmetric single-path) ──',
  '  // Injected from workerData (set by workerHost from RunSpec.model/thinkingLevel).',
  '  // agent() reads these as run-level defaults; per-call explicit opts still win.',
  '  const $MODEL = (workerData.model && typeof workerData.model === "string") ? workerData.model : undefined;',
  '  const $THINKING_LEVEL = (workerData.thinkingLevel && typeof workerData.thinkingLevel === "string") ? workerData.thinkingLevel : undefined;',
  '',
  '  // ── WorkflowAbortedError ──',
  '  class WorkflowAbortedError extends Error {',
  '    constructor(reason) {',
  '      super("Workflow aborted: " + (reason || "No reason"));',
  '      this.name = "WorkflowAbortedError";',
  '      this.reason = reason || "";',
  '    }',
  '  }',
  '',
  '  // ── Message handler (main thread → worker) ──',
  '  parentPort.on("message", (msg) => {',
  '    if (msg.type === "agent-result") {',
  '      const pending = _pendingCalls.get(msg.callId);',
  '      if (pending) {',
  '        _pendingCalls.delete(msg.callId);',
  '        // [OR-3] 结果已到，清除 per-call 超时 timer（有 timer 才清，防御旧 pending 无该字段）',
  '        if (pending.timer) { clearTimeout(pending.timer); }',
  '        if (typeof msg.result !== "undefined") {',
  '          _callCache.set(msg.callId, msg.result);',
  '        }',
  '        // 失败不传播到 agent 外部：resolve 而非 reject。',
  '        // 旧实现在 result.error 时 reject，单 agent 失败会冒到 worker 顶层 .catch()',
  '        // → 发 type:"error" → handleScriptError → rebuildRuntime → SIGKILL 同伴进程，',
  '        // 把单点失败放大成整批崩溃。改为始终 resolve（错误时回退到 content 文本），',
  '        // 让 parallel() 下的脚本容错循环（parseResult → null → skip）自然接管。',
  '        // 错误原因已由主线程 executeAgentCall → trace.update(result.error) 保留在 trace/TUI，',
  '        // 不丢失。失败 resolve 为空字符串是既定容错策略。',
  '        // [MF-4] schema 模式下失败时 agent() 仍 resolve（content 回退、不 throw）——',
  '        // 需要检查错误时请用 returnMeta:true（resolve 值含 error 字段）。',
  '        // parsedOutput: validated data object from structured-output execute().',
  '        // Fallback to content (raw text) when no schema was requested or on error.',
  '        // [ADR-0092] 带 schema 却既无 parsedOutput 也无显式 error = 结果出口断裂：',
  '        // 对象形态是 schema 调用唯一合法结果，无文本回落选项——拒绝静默回落，',
  '        // resolve 错误说明（非 returnMeta 单值，对齐 B-5 超时错误形态；returnMeta',
  '        // 走 error 字段），脚本容错循环（parse 失败 → skip）自然接管。与缓存重放',
  '        // 出口（_callCache 命中分支）同一判定，两处必须同批修改。',
  '        // W2 改动 9(b)：returnMeta===true 时 resolve {value,sessionFile,worktreePath,error,usage,durationMs,sessionId}',
  '        // （对称缓存重放 9c）；否则单值。usage/durationMs/sessionId 为 rfl 仪表透传（tier-1 §7.1，',
  '        // AgentResult 已含、此处原样转发，缺省 undefined 兼容旧主线程）。',
  '        const _schemaGap = pending.hasSchema && msg.result.parsedOutput === undefined && msg.result.error === undefined;',
  '        const _value = _schemaGap',
  '          ? "[agent] schema call produced neither a parsed object nor an explicit error; text fallback is rejected (schema results must be object-shaped, ADR-0092). Recovery: rerun this agent call."',
  '          : (msg.result.parsedOutput ?? msg.result.content);',
  '        if (pending.returnMeta) {',
  '          pending.resolve({',
  '            value: _value,',
  '            sessionFile: msg.result.sessionFile,',
  '            worktreePath: msg.result.worktreePath,',
  '            error: _schemaGap ? _value : msg.result.error,',
  '            usage: msg.result.usage,',
  '            durationMs: msg.result.durationMs,',
  '            sessionId: msg.result.sessionId,',
  '          });',
  '        } else {',
  '          pending.resolve(_value);',
  '        }',
  '      }',
  '    } else if (msg.type === "abort") {',
  '      // [OR-3] 主线程 abortRun/terminateRunningRuns 的优雅解阻广播：全部 pending',
  '      // reject（脚本 catch WorkflowAbortedError 可感知取消）+ 清理 timer + 清 Map。',
  '      // 后续迟到结果命中空 Map（no-op），不产主线程 unhandledRejection。',
  '      const err = new WorkflowAbortedError(msg.reason);',
  '      _pendingCalls.forEach((p) => { if (p.timer) { clearTimeout(p.timer); } p.reject(err); });',
  '      _pendingCalls.clear();',
  '    } else if (msg.type === "budget-update" && msg.budget) {',
  '      _budgetData._spentTokens = msg.budget.usedTokens ?? _budgetData._spentTokens;',
  '      _budgetData._spentCost = msg.budget.usedCost ?? _budgetData._spentCost;',
  '    }',
  '    // "budget-warning" is informational; no required handling',
  '  });',
  '',
  // ── phase global ──
  // [D3] phase() 事件化：切换 = 更新模块级当前 phase（agent-call 消息的归属快照
  // 供源）+ postMessage 通知壳侧落 phase-started 转移事件。通知失败（_safePost
  // 返回 false）只记 workerLogs 不中断脚本——转移事件缺失由 fold 自愈规则承接
  // （agent-started 载荷的 phase 字段驱动 pending → running）。
  '  let _currentPhase = "";',
  '  function phase(name) {',
  '    _currentPhase = String(name);',
  '    _safePost({ type: "phase", phase: _currentPhase }, "phase");',
  '  }',
  '',
  // ── log global ──
  '  function log(msg) {',
  '    var _logText = String(msg);',
  '    // [B-3] 单通路：只发独立 {type:"log"} 消息，主线程 handleWorkerLog 即时消费',
  '    //（push 进 errorLogs）。不再同时记入 _workerLogs——旧双通路让同一日志随',
  '    // return/error 的 workerLogs 再带回一份，errorLogs 占两格、TUI 双份。',
  '    try { parentPort.postMessage({ type: "log", phase: _currentPhase, message: _logText }); } catch(e) { /* swallow */ }',
  '  }',
  '',
  // ── agent global — CC-compatible multi-signature ──
  // 非 async 函数（阶段 1b）：两字符串形态 agent(name, persona) 必须**同步**返回 { ask }
  // 句柄（方言/zcode 产物字面 agent("n","p").ask(...) 无 await 中间层）——async 函数恒返回
  // Promise，句柄取不到 .ask。其余分支语义保真：派发/缓存/失败路径全部显式返回 Promise
  //（缓存命中同步 return 裸值会破坏 parallel 的 thenable 鸭辨——成员被当 opts 二次派发；
  // 非法参数 return Promise.reject 而非 throw——parallel 的 map 回调同步 throw 会炸掉整个
  // allSettled 组装，async 时代是 rejected Promise 被 allSettled 捕获）。
  '  function agent(firstArg, secondArg) {',
  '    let opts;',
  '    if (typeof firstArg === "string" && typeof secondArg === "string") {',
  '      // ── 原生链式签名：agent(name, persona) → { ask } 句柄（同步返回，非 Promise）──',
  '      // 行为 = pi 壳 wfAgent().ask 原样搬入（阶段 1b，方言 D-A）：ask 判别第一实参是否命中',
  '      // _ASK_SCHEMAS 注册表（typeKey 形态 → schema 结构化返回）；真 prompt 恒取 maybePrompt',
  '      //（两参改写形态）/第一实参（散文 ask 单参形态）。失败不抛：调用层失败与结构化无效',
  '      // 都返回 { __invalidAsk } 标记对象（公共体 invalidAskNote 校验器依赖的引擎契约），由',
  '      // 脚本容错循环回喂重试。派发经下方对象分支 agent(callSpec)——帧捕获自动生效；ask',
  '      // 实现体在本 PRE 内 → 调用栈最内层脚本帧 = 脚本里 .ask( 那一行（callSite 语义）。',
  '      const _askName = firstArg;',
  '      const _persona = secondArg;',
  '      return {',
  '        ask: async (typeKeyOrPrompt, maybePrompt) => {',
  '          const hasSchema = typeof typeKeyOrPrompt === "string" && Object.prototype.hasOwnProperty.call(_ASK_SCHEMAS, typeKeyOrPrompt);',
  '          // 两参调用（ask<T>(X) 改写形态）真 prompt 恒在第二参——hasSchema=false 时若取第一参',
  '          // 会把 typeKey（如 "string"）当 prompt、丢弃真指令（2026-12-09 dev-merge-gates fixer',
  '          // 只收到 persona+"string"、全量指令丢失的根因）；单参调用（散文 ask(prompt)）第一参才是 prompt。',
  '          const prompt = maybePrompt !== undefined ? maybePrompt : typeKeyOrPrompt;',
  '          const callSpec = { prompt: _persona + "\\n\\n" + prompt, description: _askName, model: $MODEL, returnMeta: true };',
  '          if (hasSchema) callSpec.schema = _ASK_SCHEMAS[typeKeyOrPrompt];',
  '          const raw = await agent(callSpec);',
  '          if (raw && typeof raw === "object" && raw.error) {',
  '            // 调用层失败同样不抛：传回 __invalidAsk 标记对象，由公共体校验器识别后回喂',
  '            // 重试（与 zcode 侧「校验失败把错误清单发回同一 agent 重试」行为对齐）',
  '            return { __invalidAsk: _askName + " 调用失败：" + raw.error };',
  '          }',
  '          if (!hasSchema) {',
  '            // 散文返回（ask<string> / 未登记 typeKey）：原样回传文本，不做结构化硬校验——',
  '            // 硬校验会让散文回复必然落「返回无效」分支（同日 fixer 两回合死因）。',
  '            return typeof raw === "string"',
  '              ? raw',
  '              : raw && typeof raw === "object" && "value" in raw ? String(raw.value) : String(raw?.text ?? raw ?? "");',
  '          }',
  '          const parsed = _parseStructuredResult(raw && typeof raw === "object" && "value" in raw ? raw.value : raw);',
  '          if (!parsed) {',
  '            return { __invalidAsk: _askName + " 返回无效（无法解析为结构化对象）：" +',
  '              String(typeof raw === "object" ? JSON.stringify(raw.value ?? raw) : raw).slice(0, 200) };',
  '          }',
  '          return parsed;',
  '        },',
  '      };',
  '    }',
  '    if (typeof firstArg === "string") {',
  '      opts = {',
  '        prompt: firstArg,',
  '        description: (secondArg && typeof secondArg === "object" && secondArg.label) || undefined,',
  '        schema: (secondArg && typeof secondArg === "object" && secondArg.schema) || undefined,',
  '        model: (secondArg && typeof secondArg === "object" && secondArg.model) || $MODEL,',
  '        scene: (secondArg && typeof secondArg === "object" && secondArg.scene) || undefined,\n' +
      '        phase: (secondArg && typeof secondArg === "object" && secondArg.phase) || undefined,',
  '        thinkingLevel: (secondArg && typeof secondArg === "object" && secondArg.thinkingLevel) || $THINKING_LEVEL,',
  '        // step 级 turn 上限（turn limiter；显式 0/负 = 显式不限，SP-6）\n' +
      '        // ?? 语义保真：仅 null/undefined 归 undefined（limiter 对缺省取不限），显式 0 保留',
  '        maxTurns: (secondArg && typeof secondArg === "object" ? secondArg.maxTurns : undefined) ?? undefined,',
  '        // [OR-3] per-call timeoutMs 透传（string 分支此前丢弃该字段——对象分支已有；',
  '        // worker pending 消息层超时依赖它流到 agent-call 消息）',
  '        timeoutMs: (secondArg && typeof secondArg === "object" ? secondArg.timeoutMs : undefined),',
  '        // P4 D9③：step 级 engine 显式指定（仅限必须某引擎独有能力的场景）',
  '        engine: (secondArg && typeof secondArg === "object" && secondArg.engine) || undefined,',
  '      };',
  '    } else if (typeof firstArg === "object" && firstArg !== null) {',
  '      if (firstArg.prompt) {',
  '        opts = firstArg;',
  '      } else if (firstArg.task || firstArg.agent) {',
  '        // fork/worktree/returnMeta forwarded here (parity with agent({prompt,...}) and direct-pass',
  '        // branches). Previously this shortcut dropped them (w1 only noted, not wired).',
  '        opts = {',
  '          prompt: firstArg.task || firstArg.prompt || "",',
  '          description: firstArg.label || firstArg.description,',
  '          agent: firstArg.agent,',
  '          schema: firstArg.schema,',
  '          model: firstArg.model || $MODEL,',
  '          scene: firstArg.scene,',
  '          skill: firstArg.skill,',
  '          timeoutMs: firstArg.timeoutMs,',
  '          maxTurns: firstArg.maxTurns,',
  '          cwd: firstArg.cwd,',
  '          fork: firstArg.fork,',
  '          worktree: firstArg.worktree,',
  '          returnMeta: firstArg.returnMeta,',
  '          thinkingLevel: firstArg.thinkingLevel || $THINKING_LEVEL,',
  '          engine: firstArg.engine,',
  '        };',
  '      } else {',
  '        opts = firstArg;',
  '      }',
  '    } else {',
  '      // 非 async 化后保持 async 时代语义：rejected Promise 而非同步 throw（见函数头注释）。',
  '      return Promise.reject(new Error("agent() requires a prompt string or options object as first argument"));',
  '    }',
  '',
  '    // Run-level fallback for object branches (opts = firstArg direct assign).',
  '    // Priority: agent() explicit > $MODEL global (set from workerData.model).',
  '    if (!opts.model && $MODEL) opts.model = $MODEL;',
  '    if (!opts.thinkingLevel && $THINKING_LEVEL) opts.thinkingLevel = $THINKING_LEVEL;',
  '',
  '    // Validate known agent() fields to catch API misuse early (_KNOWN_FIELDS at module scope)',
  '    const _unknownFields = Object.keys(opts).filter((k) => !_KNOWN_FIELDS.has(k));',
  '    if (_unknownFields.length > 0) {',
  '      _pushWorkerLog("warn", ["[workflow] agent() received unknown fields: " + _unknownFields.join(", ") + ". Known fields: prompt, description, schema, model, scene, label, task, agent, phase, skill, timeoutMs, maxTurns, cwd, fork, worktree, returnMeta, thinkingLevel, engine"]);',
  '    }',
  '',
  '    const callId = _callIdCounter;',
  '    _callIdCounter++;',
  '    _agentCallCount++;',
  '    if (_callCache.has(callId)) {',
  '      const cached = _callCache.get(callId);',
  '      // 与 live handler 对齐：失败也 resolve（回退 content），不 throw。',
  '      // 见 agent-result 消息处理的注释：拒绝传播失败到 agent 外部。',
  '      // W2 改动 9(c)：returnMeta 分支（对称 handler 9b），opts 仍在闭包作用域。',
  '      // Promise.resolve 包装：非 async 函数下保持「恒返回 Promise」契约（parallel 成员',
  '      // thenable 鸭辨依赖它——裸值会被当 opts 二次派发）。',
  '      if (!cached) return Promise.resolve(undefined);',
  '      // [ADR-0092] schema 出口契约，与 agent-result 活体处理同判（见该处注释，两处同批修改）。',
  '      const _schemaGap = opts.schema !== undefined && cached.parsedOutput === undefined && cached.error === undefined;',
  '      const _cachedValue = _schemaGap',
  '        ? "[agent] schema call produced neither a parsed object nor an explicit error; text fallback is rejected (schema results must be object-shaped, ADR-0092). Recovery: rerun this agent call."',
  '        : (cached.parsedOutput ?? cached.content);',
  '      if (opts.returnMeta === true) {',
  '        return Promise.resolve({',
  '          value: _cachedValue,',
  '          sessionFile: cached.sessionFile,',
  '          worktreePath: cached.worktreePath,',
  '          error: _schemaGap ? _cachedValue : cached.error,',
  '          usage: cached.usage,',
  '          durationMs: cached.durationMs,',
  '          sessionId: cached.sessionId,',
  '        });',
  '      }',
  '      return Promise.resolve(_cachedValue);',
  '    }',
  '',
  '    const _effectivePhase = opts.phase || _currentPhase;\n' +
      '    delete opts.phase;\n' +
      '\n' +
      '    // [运行时事实字段] 调用点坐标：agent() 体内无 await，此刻调用方帧在栈上——必须在\n' +
      '    // 本函数返回（挂起）前同步捕获。无脚本帧（两字段不造键）不构成错误。\n' +
      '    const _scriptFrames = selectWorkerScriptFrames(_captureCallSites(), _WORKER_SCRIPT_FILE_NAMES, _WORKER_PRE_LINE_COUNT, _WORKER_SCRIPT_LINE_COUNT, _WORKER_SCRIPT_FIRST_LINE_INDENT, _WORKER_SCRIPT_FILE_PREFIXES);\n' +
      '\n' +
      '    if (!_safePost({ type: "agent-call", callId, opts, phase: _effectivePhase, ...(_scriptFrames ? { callSite: _scriptFrames.callSite, dispatchChain: _scriptFrames.dispatchChain } : {}) }, "agent-call")) {',
  '      return Promise.reject(new Error("postMessage failed for agent-call (callId=" + callId + "): see workerLogs"));',
  '    }',
  '    return new Promise((resolve, reject) => {',
  '      // hasSchema：agent-result 处理段（worker 顶层，opts 不在作用域）做 schema 出口',
  '      // 契约判定（ADR-0092）用——调用点闭包里的 opts.schema 不可达，随 pending 存取。',
  '      const _pending = { resolve: resolve, reject: reject, returnMeta: opts.returnMeta === true, hasSchema: opts.schema !== undefined, timer: undefined };',
  '      // [OR-3] per-call timeoutMs：消息层自己的超时——主线程对 agent-call 永不回话',
  '      //（畸形消息丢弃 / postMessage 双重失败 / runner 不 settle）时 pending 不再永挂',
  '      //（旧实现零超时 → agent() 永挂 → worker 不退出 → run 永久 running）。',
  '      // 超时以错误 resolve（对齐 agent-result 失败容错策略：不 reject、不把单点超时',
  '      // 放大成脚本 error → rebuild），并记入 _workerLogs 留诊断。仅显式 timeoutMs > 0',
  '      // 启用（缺省不限，与 runner 侧 per-call timeout 语义一致）。timer unref：脚本',
  '      // 已 return 时残留 timer 不延迟 worker 自然退出。',
  '      if (typeof opts.timeoutMs === "number" && opts.timeoutMs > 0) {',
  '        _pending.timer = setTimeout(() => {',
  '          if (!_pendingCalls.delete(callId)) { return; }',
  '          const _timeoutMsg = "agent call timed out after " + opts.timeoutMs + "ms (callId=" + callId + ") — no agent-result received from main thread";',
  '          _pushWorkerLog("warn", ["[workflow] " + _timeoutMsg]);',
  '          if (opts.returnMeta === true) {',
  '            _pending.resolve({ value: "", error: _timeoutMsg });',
  '          } else {',
  '            // [B-5] 非 returnMeta 超时 resolve 单值错误消息字符串（对齐 agent-result',
  '            // 失败路径 resolve 单值 _value = parsedOutput ?? content 的形态）——',
  '            // 旧实现 resolve {content:"", error} 对象，字符串消费型脚本（r.trim() 类）',
  '            // 在超时路径 TypeError。',
  '            _pending.resolve(_timeoutMsg);',
  '          }',
  '        }, opts.timeoutMs);',
  '        if (_pending.timer && typeof _pending.timer.unref === "function") { _pending.timer.unref(); }',
  '      }',
  '      _pendingCalls.set(callId, _pending);',
  '    });',
  '  }',
  '',
  // ── parallel global — CC-compatible ──
  // allSettled 语义：单个 agent 的意外 reject（postMessage 失败等基础设施异常、abort）
  // 不拖垮整批。rejected 结果降级为错误消息字符串（与 agent() 的 error→content 回退一致，
  // parseResult(string) → null → 脚本 soft-fail）。B1 之后 agent() 不再因 agent 失败 reject，
  // 这里作为纵深防御保留。
  //
  // **Promise 项处理**：CC-compatible 写法 `parallel([agent({...}), ...])` 传入的是已实例化
  // 的 Promise 数组（agent() 同步返回 Promise）。Promise 是 object 但无 .then 鸭辨分支时
  // 会落到 `agent(c)` 把 Promise 当 opts 传 → postMessage DataCloneError。必须在函数/opts
  // 分支前用 thenable 鸭辨直接返回 in-flight Promise，让 allSettled 接管。
  '  async function parallel(calls) {',
  '    if (typeof calls === "function") { return calls(); }',
  '    const settled = await Promise.allSettled(calls.map((c) => {',
  '      if (c && typeof c.then === "function") { return c; }',
  '      if (typeof c === "function") { return c(); }',
  '      if (typeof c === "object" && c !== null && (c.task || c.agent)) { return agent(c); }',
  '      return agent(c);',
  '    }));',
  '    return settled.map((r) => {',
  '      if (r.status === "fulfilled") {',
  '        const v = r.value;',
  '        if (v !== null && typeof v === "object" && !Array.isArray(v)) {',
  '          // 主线程 fallback（postAgentResult/postResult serialization failed）回发的对象含 error 字段',
  '          // → 归一化为 failed 形状，与脚本侧 r.status === "failed" 检查统一',
  '          if (typeof v.error === "string" && v.error.length > 0) return { status: "failed", error: v.error };',
  '          return v;',
  '        }',
  '        return { status: "failed", error: "agent returned non-object result (type=" + typeof v + ")" };',
  '      }',
  '      const reason = r.reason;',
  '      const errMsg = reason instanceof Error ? reason.message : String(reason);',
  '      return { status: "failed", error: errMsg };',
  '    });',
  '  }',
  '',
  // ── pipeline global ──
  '  async function pipeline(firstArg, ...restStages) {',
  '    // Single-arg mode: pipeline([stage1, stage2, ...])',
  '    if (Array.isArray(firstArg) && restStages.length === 0) {',
  '      let result;',
  '      for (let i = 0; i < firstArg.length; i++) {',
  '        try { result = await firstArg[i](result); }',
  '        catch (e) {',
  '          const msg = e && e.message ? e.message : String(e);',
  '          _pushWorkerLog("error", ["[pipeline stage " + i + " failed]", msg]);',
  '          throw e;',
  '        }',
  '      }',
  '      return result;',
  '    }',
  '    throw new Error("pipeline() expects pipeline([stage1, ...])");',
  '  }',
  '',
  '  // ── User workflow script ──',
].join("\n");

/** POST 段：auto-invoke execute() + 顶层 .then/.catch return/error handler。 */
const WORKER_TEMPLATE_POST = [
  '  // ── Auto-invoke execute() for module.exports pattern ──',
  '  if (typeof module !== "undefined" && module.exports && typeof module.exports.execute === "function") {',
  '    return await module.exports.execute({ agent, parallel, pipeline, phase, log, $ARGS, $WORKSPACE, $BUDGET });',
  '  }',
  '})().then((result) => {',
  '  const runId = (_workerData.args && typeof _workerData.args === "object" && _workerData.args._runId) || "";',
  '  if (!_safePost({ type: "return", result, workerLogs: _workerLogs }, "return")) {',
  '    // [F1] return 值不可克隆（含 function/Symbol/循环引用 → DataCloneError）时 _safePost',
  '    // 只能记日志返回 false——若不补救，worker 将静默 exit(0)，主线程收不到任何终态消息，',
  '    // run 永久 running、无终态。回发可克隆的 error 消息（DataCloneError 详情',
  '    // 已由 _safePost 记入 _workerLogs 随消息带回），让主线程 handleScriptError 接管，',
  '    // run 经既有重试矩阵收敛到终态 failed。',
  '    _safePost({ type: "error", runId, error: "Workflow return value could not be delivered (structured-clone failed) — see workerLogs for the postMessage error", workerLogs: _workerLogs }, "error");',
  '  }',
  '}).catch((err) => {',
  '  const runId = (_workerData.args && typeof _workerData.args === "object" && _workerData.args._runId) || "";',
  '  _safePost({ type: "error", runId, error: err.message || String(err), workerLogs: _workerLogs }, "error");',
  '});',
].join("\n");

/**
 * 脚本体首行的 worker 帧行号偏移 = PRE 文本行数。
 *
 * 由 PRE 文本派生，禁手抄：PRE 增删行即漂移。宿主侧消费方（单测 / 诊断对拍）用它把
 * worker 原始帧行号归一到脚本行；worker 侧同值经占位符注入（替换值单行，行数不变）。
 */
export const WORKER_PRE_LINE_OFFSET: number = countLines(WORKER_TEMPLATE_PRE);

/**
 * Build the complete worker source text by wrapping the user's workflow script
 * with infrastructure code and injected global functions.
 *
 * AC-4：脚本格式不变（用户资产）。拼接逻辑逐字保留——三段 concat 的换行语义 =
 * 原单数组 join("\n")（userScript 段带 2 空格缩进，段后一个空行接 auto-invoke 段），
 * byte-identical 快照锚定。占位符替换只改 PRE 内两个数字字面量。
 */
export function buildWorkerScript(userScript: string): string {
  const pre = WORKER_TEMPLATE_PRE
    .replace(PRE_LINE_COUNT_PLACEHOLDER, String(WORKER_PRE_LINE_OFFSET))
    .replace(SCRIPT_LINE_COUNT_PLACEHOLDER, String(workerScriptLineCount(userScript)));
  return pre + "\n" + WORKER_SCRIPT_FIRST_LINE_PREFIX + userScript + "\n\n" + WORKER_TEMPLATE_POST;
}
