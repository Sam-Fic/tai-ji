#!/usr/bin/env node
/**
 * B17 真机探针（branch-templates-compat）：三组技能面资产迁移与 P0 剧本真机验证。
 *
 * 断言面（acceptance.md B17 行逐条落探针，判定值 B17_PASS）：
 * ① design-code-sync-loop.js（含 zsw-skills 实体源）对象调用改 description→name，
 *   raw.ok=false 映射 error.code/message、成功返回 raw.value，信封不再冒充业务对象；
 *   沙箱求值 + 真实 mock agent 端口走一次解包往返（成功解包 / 失败上抛 code: message）。
 * ② execute-full-workflow.js 三处 parallel() 全部改新 API Promise.all 循环，逐调用
 *   name/schema/解包正确，零 cwd/timeoutMs 残留，implementer/test/review prompt 均保留
 *   各自 worktree 绝对路径与 cd <path> && <cmd>。
 * ③ verify-taiji 两夹具零 parallel()/description:（调用字段），成功/失败恒信封解包正确
 *   （沙箱实跑双向往返）；四个 P0 剧本与 mock-llm-workflow.mjs 只读新 <runId>.jsonl
 *   （.record.jsonl 仅以排除过滤形态出现），以 step.settled.outcome 判成员、从 result
 *   找 canary（p0-notify / cold-fold 以 run.settled 为终局事实源）。
 * ④ 探针调用 verify-taiji runner 跑 p0-subagent-workflow-dispatch、
 *   p0-workflow-partial-and-notify-edge、p0-notify-two-domain-payload-tiers、
 *   p0-projection-cold-fold-parity，四个 verdict 均 pass；mock-llm-workflow 探针同步
 *   通过且证据含新 journal；全部零 .record.jsonl 读取。
 *
 * 运行：node scripts/probes/workflow-redesign/b17-skill-assets-migration.mjs（exit 0 + B17_PASS）
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import vm from "node:vm";

import { obs, finish, fact } from "./b37-lib.mjs";

const LABEL = "B17";
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SKILL = join(repo, ".agents", "skills", "verify-taiji");
const HOME = process.env.HOME ?? "";

const DCS_PI = join(HOME, ".pi", "agent", "workflows", "design-code-sync-loop.js");
const DCS_ENTITY = join(HOME, "Code", "zsw-skills", "skills", "self", "dev-workflow", "workflows", "pi", "design-code-sync-loop.js");
const EFW = join(HOME, ".pi", "agent", "workflows", "execute-full-workflow.js");
const CANARY = join(SKILL, "fixtures", "workflows", "fanout-canary.workflow.js");
const PARTIAL = join(SKILL, "fixtures", "workflows", "fanout-partial.workflow.js");

const JOURNAL_FILES = [
  join(SKILL, "scenarios", "p0-subagent-workflow-dispatch.mjs"),
  join(SKILL, "scenarios", "p0-workflow-partial-and-notify-edge.mjs"),
  join(SKILL, "scenarios", "p0-notify-two-domain-payload-tiers.mjs"),
  join(SKILL, "scenarios", "p0-projection-cold-fold-parity.mjs"),
  join(SKILL, "scripts", "probes", "mock-llm-workflow.mjs"),
];
const RUNNER_SCENARIOS = JOURNAL_FILES.slice(0, 4);

// ── 共享工具 ─────────────────────────────────────────────────────────────────

/** 大括号配平切片（从 start 锚起，返回含完整块的原文切片）。 */
function sliceBalanced(src, startMarker) {
  const start = src.indexOf(startMarker);
  if (start === -1) return null;
  let depth = 0;
  let began = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") { depth += 1; began = true; }
    else if (ch === "}") { depth -= 1; if (began && depth === 0) return src.slice(start, i + 1); }
  }
  return null;
}

/** 8 形参宿主 AsyncFunction（与引擎 worker 构造同构：$ARGS/$CTX/agent/phase/log/signal/require/branch）。 */
function compileHostBody(body) {
  return new (Object.getPrototypeOf(async function () {}).constructor)(
    "$ARGS", "$CTX", "agent", "phase", "log", "signal", "require", "branch", body,
  );
}

/** 记录 agent 调用并按队列逐次回放信封的 mock agent 端口。 */
function makeMockAgent(envelopes) {
  const calls = [];
  const queue = [...envelopes];
  const agent = async (opts) => {
    calls.push(opts);
    const next = queue.shift();
    if (next === undefined) throw new Error("mock agent: 队列耗尽（调用数超出预期）");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(opts) : next;
  };
  return { agent, calls };
}

const NO_REQUIRE = (id) => { throw new Error(`sandbox_require_forbidden: ${id}`); };
const PASSTHROUGH_BRANCH = async (_label, fn) => fn();

/** 剂平所有 `const SCHEMA_x = {…}` 定义块（SCHEMA_BY_KEY 的前置依赖；排除 SCHEMA_BY_KEY 自身防重复声明）。 */
function sliceAllSchemaConsts(src) {
  const starts = [...src.matchAll(/const SCHEMA_[A-Za-z0-9_]+ = \{/g)]
    .map((m) => m[0])
    .filter((m) => !m.includes("SCHEMA_BY_KEY"));
  return starts.map((m) => sliceBalanced(src, m)).filter((s) => s !== null).join("\n");
}

/** 提取 `agent({…})` 调用块并返回每个块的对象字面量原文（大括号配平，串感知）。 */
function agentCallBlocks(src) {
  const blocks = [];
  const re = /\bagent\(\{/g;
  for (const m of src.matchAll(re)) {
    const start = m.index + "agent(".length;
    let depth = 0;
    let inStr = null;
    for (let i = start; i < src.length; i++) {
      const ch = src[i];
      if (inStr !== null) {
        if (ch === "\\") { i++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === "\"" || ch === "'" || ch === "`") { inStr = ch; continue; }
      if (ch === "{") depth += 1;
      else if (ch === "}") { depth -= 1; if (depth === 0) { blocks.push(src.slice(start, i + 1)); break; } }
    }
  }
  return blocks;
}

/** topLevelKeys 扫描字表（串起始符 / 深度开括号 / 深度闭括号）。 */
const TOPOBJ_STRING_STARTERS = new Set(["\"", "'", "`"]);
const TOPOBJ_DEPTH_OPENERS = new Set(["{", "(", "["]);
const TOPOBJ_DEPTH_CLOSERS = new Set(["}", ")", "]"]);

/** 串内字符步进：转义跳过（prev 清空）/ 闭串；返回下一个 i（跳过被转义字符）。 */
function topLevelKeysScanStringChar(state, ch, i) {
  if (ch === "\\") { state.prev = ""; return i + 1; }
  if (ch === state.inStr) state.inStr = null;
  state.prev = ch;
  return i;
}

/** 顶层 key 收集（深度 1、前驱为 { 或 , 的标识符后随冒号；shorthand 无冒号不记）。 */
function topLevelKeysCollect(keys, objSrc, i) {
  const m = /^[A-Za-z_$][\w$]*\s*:/.exec(objSrc.slice(i));
  if (m !== null) keys.add(m[0].split(":")[0].trim());
}

/** 对象字面量顶层 key 集合（串感知 + 深度扫描；空白不隔断 key 判定；shorthand 属性无冒号不记）。 */
function topLevelKeys(objSrc) {
  const keys = new Set();
  const state = { depth: 0, inStr: null, prev: "" };
  for (let i = 0; i < objSrc.length; i++) {
    const ch = objSrc[i];
    if (state.inStr !== null) { i = topLevelKeysScanStringChar(state, ch, i); continue; }
    if (TOPOBJ_STRING_STARTERS.has(ch)) { state.inStr = ch; state.prev = ch; continue; }
    if (TOPOBJ_DEPTH_OPENERS.has(ch)) { state.depth += 1; state.prev = ch; continue; }
    if (TOPOBJ_DEPTH_CLOSERS.has(ch)) { state.depth -= 1; state.prev = ch; continue; }
    if (/[A-Za-z_$]/.test(ch) && state.depth === 1 && (state.prev === "{" || state.prev === ",")) topLevelKeysCollect(keys, objSrc, i);
    if (!/\s/.test(ch)) state.prev = ch;
  }
  return keys;
}

// ── ① design-code-sync-loop.js ─────────────────────────────────────────────

function checkDcsEntityLink() {
  obs("① pi 入口在盘（~/.pi/agent/workflows symlink）", existsSync(DCS_PI), DCS_PI);
  let sameEntity = false;
  try {
    sameEntity = realpathSync(DCS_PI) === realpathSync(DCS_ENTITY) && statSync(DCS_ENTITY).isFile();
  } catch { /* 实体不可达 */ }
  obs("① zsw-skills 实体源与 pi 入口同文件（迁移覆盖实体）", sameEntity, `${DCS_PI} -> ${DCS_ENTITY}`);
}

function checkDcsSourceAnchors(src) {
  obs("① 零旧对象形态（description: 字段调用）", !src.includes("description: desc") && !/agent\(\{[^}]*description:/s.test(src), "零 agent({…description:…}) 残留");
  obs("① 调用块顶层零 description 字段（name: desc 在场）", agentCallBlocks(src).every((b) => !topLevelKeys(b).has("description") && topLevelKeys(b).has("name")), `blocks=${agentCallBlocks(src).length}`);
  obs("① name 字段对齐（name: desc）", src.includes("name: desc"), "desc 直取 name 原文");
  const okBranch = src.includes("raw.ok !== true");
  const errMap = src.includes("raw.error.code") && src.includes("raw.error.message");
  const valueReturn = src.includes("return raw.value");
  obs("① 恒信封解包（ok 分支 + error.code/message 映射 + 成功返回 raw.value）", okBranch && errMap && valueReturn, `okBranch=${okBranch} errMap=${errMap} valueReturn=${valueReturn}`);
}

/** SCHEMA_BY_KEY.FixOutcome 沙箱求值（形态不完整/求值抛错 → undefined）。 */
function fixOutcomeSchemaOf(schemaConsts, schemaBlock) {
  try {
    return vm.runInNewContext(`${schemaConsts}\n${schemaBlock}\nSCHEMA_BY_KEY.FixOutcome`, Object.create(null), { timeout: 500 });
  } catch { return undefined; }
}

/** 以独立参数注入 NAME/PERSONA/TYPE_KEY/INSTRUCTIONS 跑一次 ask 往返。 */
async function runDcsRoundtrip(schemaAndAgent, envelopes) {
  const fn = new (Object.getPrototypeOf(async function () {}).constructor)(
    "NAME", "PERSONA", "TYPE_KEY", "INSTRUCTIONS", "$ARGS", "$CTX", "agent", "phase", "log", "signal", "require", "branch",
    `${schemaAndAgent}\nconst w = wfAgent(NAME, PERSONA); return await w.ask(TYPE_KEY, INSTRUCTIONS);`,
  );
  const ctx = makeMockAgent(envelopes);
  const value = await fn(
    "主审-r2", "你是审查者", "FixOutcome", "修复 must-fix 条目",
    {}, {}, ctx.agent, () => {}, () => {}, undefined, NO_REQUIRE, PASSTHROUGH_BRANCH,
  );
  return { value, calls: ctx.calls };
}

/** 双向往返断言面（成功解包 + 失败上抛；两段在同一 async 层直接 await 往返，
 *  微任务 tick 数与拆前一致——① 段 obs 与 ③ 段的交错点不变）。 */
async function checkDcsRoundtrips(schemaAndAgent, expectedSchema) {
  const outcomeValue = { fixed: ["a.ts"], summary: "done" };
  const okEnv = { ok: true, value: outcomeValue, rawText: "raw", durationMs: 1 };
  try {
    const { value, calls } = await runDcsRoundtrip(schemaAndAgent, [okEnv]);
    const call = calls[0] ?? {};
    const personaPrefixed = typeof call.prompt === "string" && call.prompt.startsWith("你是审查者");
    const valueOk = JSON.stringify(value) === JSON.stringify(outcomeValue);
    const schemaOk = expectedSchema !== undefined && call.schema !== undefined && JSON.stringify(call.schema) === JSON.stringify(expectedSchema);
    obs("① 成功往返解包 raw.value（信封不冒充业务对象）", valueOk, `value=${JSON.stringify(value)}`);
    obs("① 调用形态 = 新 API（name=desc、persona 前置 prompt、schema 登记表命中）", call.name === "主审-r2" && personaPrefixed && schemaOk && !("description" in call), `name=${call.name} persona=${personaPrefixed} schemaOk=${schemaOk}`);
  } catch (e) {
    obs("① 成功往返解包 raw.value（信封不冒充业务对象）", false, e instanceof Error ? e.message : String(e));
    obs("① 调用形态 = 新 API（name=desc、persona 前置 prompt、schema 登记表命中）", false, "未达（成功往返抛错）");
  }

  const failEnv = { ok: false, error: { code: "schema_deterministic", message: "member finished without structured output" }, durationMs: 2 };
  try {
    await runDcsRoundtrip(schemaAndAgent, [failEnv]);
    obs("① 失败往返上抛可操作错误（code: message）", false, "失败信封未上抛");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    obs("① 失败往返上抛可操作错误（code: message）", msg.includes("schema_deterministic") && msg.includes("member finished without structured output"), msg);
  }
}

async function checkDesignCodeSyncLoop() {
  const src = readFileSync(DCS_PI, "utf8");
  checkDcsEntityLink();
  checkDcsSourceAnchors(src);

  // 沙箱求值：切片全部 SCHEMA_* 定义 + SCHEMA_BY_KEY + wfAgent，mock agent 端口走解包往返。
  const schemaConsts = sliceAllSchemaConsts(src);
  const schemaBlock = sliceBalanced(src, "const SCHEMA_BY_KEY = {");
  const wfAgentBlock = sliceBalanced(src, "function wfAgent(name, persona) {");
  const slicesOk = schemaConsts.length > 0 && schemaBlock !== null && wfAgentBlock !== null;
  obs("① wfAgent/SCHEMA_* 定义可切片（形态完整）", slicesOk, `consts=${schemaConsts.length}B byKey=${schemaBlock?.length ?? 0}B wfAgent=${wfAgentBlock?.length ?? 0}B`);
  if (!slicesOk) return;
  const schemaAndAgent = `${schemaConsts}\n${schemaBlock}\n${wfAgentBlock}`;
  const expectedSchema = fixOutcomeSchemaOf(schemaConsts, schemaBlock);
  await checkDcsRoundtrips(schemaAndAgent, expectedSchema);
}

// ── ② execute-full-workflow.js ─────────────────────────────────────────────

function checkExecuteFullWorkflow() {
  const src = readFileSync(EFW, "utf8");
  obs("② execute-full-workflow.js 在盘", existsSync(EFW), EFW);
  obs("② 零 parallel( 残留", !src.includes("parallel("), "全文件 grep parallel( = 0");
  obs("② 零 cwd/timeoutMs 调用字段残留", !src.includes("cwd:") && !src.includes("timeoutMs:") && !src.includes("DEFAULT_AGENT_TIMEOUT_MS"), "已删除字段零残留（git -C 参数形态不受累）");
  const names = ["dev-", "test-", "review-correctness", "review-quality"].map((p) => `name: "${p}`);
  obs("② 逐调用 name 锚点（dev-/test-/review×2）", names.every((n) => src.includes(n)), names.join(", "));
  const promiseAllLoop = src.includes("Promise.all(subCalls.map(askAgent))") && src.includes("Promise.all(testCalls.map(askAgent))");
  const reviewPair = /const \[rcRaw, rqRaw\] = await Promise\.all\(\[\s*askAgent\(/.test(src);
  obs("② 三处派发全改 Promise.all + askAgent 循环", promiseAllLoop && reviewPair, `dev/test loop=${promiseAllLoop} review pair=${reviewPair}`);
  const unpack = src.includes("raw.ok !== true") && src.includes("raw.error.code") && src.includes("raw.error.message") && src.includes("return raw.value");
  obs("② askAgent 统一恒信封解包（ok 分支 + code/message + value）", unpack, "失败返回 null 走下游既有失败记录路径");
  const cdAnchors = (src.match(/cd " \+ worktreePath \+ " && /g) ?? []).length;
  const wtPaths = (src.match(/worktreePath/g) ?? []).length;
  obs("② prompt 保留 worktree 绝对路径与 cd <path> && <cmd>", cdAnchors >= 3 && wtPaths >= 6, `cd 锚点=${cdAnchors} worktreePath 引用=${wtPaths}`);
  try {
    new vm.Script(`(async ($ARGS, $CTX, agent, phase, log, signal, require, branch) => { ${src} })`, { filename: "execute-full-workflow.js" });
    obs("② 沙箱求值干净（8 形参 AsyncFunction 编译通过）", true, "compile-only（脚本体不在探针内执行）");
  } catch (e) {
    obs("② 沙箱求值干净（8 形参 AsyncFunction 编译通过）", false, e instanceof Error ? e.message : String(e));
  }
}

// ── ③ 两夹具沙箱实跑 + journal 读侧静态断言 ────────────────────────────────

// 8 宿主注入物实参表（$ARGS/$CTX/agent/phase/log/signal/require/branch）
const sandboxHosts = (args, agent) => [args, {}, agent, () => {}, () => {}, undefined, NO_REQUIRE, PASSTHROUGH_BRANCH];

/** canary 成员成功信封（序号区分 summary，供 name/canary 断言对账）。 */
const canarySuccessEnv = (i) => ({ ok: true, value: { summary: `FANOUT_MEMBER_STEP_${i}_CANARY` }, rawText: "x", durationMs: 1 });

/**
 * 夹具调用块顶层 key 检查：零 description（旧 API 字段）/ cwd / timeoutMs，name 在场
 * —— schema 内层 JSON-Schema 字段的 description 不在顶层，不误伤。
 */
function callOptsOk(src) {
  const blocks = agentCallBlocks(src);
  return blocks.length > 0 && blocks.every((b) => {
    const keys = topLevelKeys(b);
    return keys.has("name") && !keys.has("description") && !keys.has("cwd") && !keys.has("timeoutMs");
  });
}

/** fanout-canary 源形态静态断言：零 parallel()/description: + 新 API 锚点。 */
function checkCanarySource() {
  // fanout-canary：Promise.all fan-out + 恒信封解包 + 失败即 throw。
  const canarySrc = readFileSync(CANARY, "utf8");
  obs("③ fanout-canary 零 parallel()/description:（调用字段）", !canarySrc.includes("parallel(") && callOptsOk(canarySrc), `blocks=${agentCallBlocks(canarySrc).length}`);
  obs("③ fanout-canary 新 API 形态（Promise.all + name + 信封解包）", canarySrc.includes("Promise.all(") && canarySrc.includes('name: "canary-" + i') && canarySrc.includes("raw.ok !== true") && canarySrc.includes("raw.value"), "成功取 value，失败 throw");
}

/** fanout-canary 沙箱实跑（全成功路径）：解包 value + name/schema 调用形态。 */
async function runCanarySuccess() {
  try {
    const mock = makeMockAgent([canarySuccessEnv(0), canarySuccessEnv(1)]);
    const run = compileHostBody(readFileSync(CANARY, "utf8"));
    const out = await run(...sandboxHosts({ tasks: ["第一路", "第二路"] }, mock.agent));
    const namesOk = mock.calls.length === 2 && mock.calls.every((c, i) => c.name === `canary-${i}`) && mock.calls.every((c) => c.schema !== undefined && typeof c.prompt === "string");
    const resultsOk = JSON.stringify(out?.results) === JSON.stringify([{ summary: "FANOUT_MEMBER_STEP_0_CANARY" }, { summary: "FANOUT_MEMBER_STEP_1_CANARY" }]);
    obs("③ fanout-canary 沙箱实跑全成功（解包 value + name/schema 调用形态）", resultsOk && namesOk, `results=${JSON.stringify(out?.results)} names=${JSON.stringify(mock.calls.map((c) => c.name))}`);
  } catch (e) {
    obs("③ fanout-canary 沙箱实跑全成功（解包 value + name/schema 调用形态）", false, e instanceof Error ? e.message : String(e));
  }
}

/** fanout-canary 沙箱实跑（成员失败路径）：失败即 throw 不吞。 */
async function runCanaryFailureThrows() {
  const failEnv = { ok: false, error: { code: "schema_deterministic", message: "no structured output" }, durationMs: 1 };
  try {
    const mock = makeMockAgent([canarySuccessEnv(0), failEnv]);
    const run = compileHostBody(readFileSync(CANARY, "utf8"));
    await run(...sandboxHosts({ tasks: ["第一路", "第二路"] }, mock.agent));
    obs("③ fanout-canary 成员失败即 throw（canary 全成功预期不吞失败）", false, "失败信封未上抛");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    obs("③ fanout-canary 成员失败即 throw（canary 全成功预期不吞失败）", msg.includes("fanout-canary member") && msg.includes("schema_deterministic"), msg);
  }
}

/** fanout-partial 源形态静态断言：零 parallel()/description: + allSettled/new-API 锚点。 */
function checkPartialSource() {
  const partialSrc = readFileSync(PARTIAL, "utf8");
  obs("③ fanout-partial 零 parallel()/description:（调用字段）", !partialSrc.includes("parallel(") && callOptsOk(partialSrc), `blocks=${agentCallBlocks(partialSrc).length}`);
  obs("③ fanout-partial 新 API 形态（allSettled + name + 信封解包）", partialSrc.includes("Promise.allSettled(") && partialSrc.includes('name: "partial-" + i') && partialSrc.includes("raw.ok !== true"), "失败成员 reason = code: message");
}

/** fanout-partial settled 结果逐成员断言（fulfilled/rejected + code:message + per-call model）。 */
function partialSettledAssertions(out, mock) {
  const s0 = out?.settled?.[0];
  const s1 = out?.settled?.[1];
  const ok0 = s0?.status === "fulfilled" && s0?.summary === "PARTIAL_MEMBER_OK_CANARY";
  const ok1 = s1?.status === "rejected" && String(s1?.reason).includes("provider.protocol_unsupported") && String(s1?.reason).includes("queue exhausted 404");
  const modelOk = mock.calls[0]?.model === "mockllm/mock-sub-a" && mock.calls[1]?.model === "mockllm/mock-sub-b";
  return { ok0, ok1, modelOk };
}

/** fanout-partial 沙箱实跑：成功成员 fulfilled / 失败成员 rejected 含 code:message，per-call model 保留。 */
async function runPartialSandbox() {
  // fanout-partial：allSettled 吸收 + 恒信封（失败成员以 rejected 形态呈现，不冒充业务对象）。
  try {
    const mock = makeMockAgent([
      { ok: true, value: { summary: "PARTIAL_MEMBER_OK_CANARY" }, rawText: "x", durationMs: 1 },
      { ok: false, error: { code: "provider.protocol_unsupported", message: "queue exhausted 404" }, durationMs: 2 },
    ]);
    const run = compileHostBody(readFileSync(PARTIAL, "utf8"));
    const out = await run(...sandboxHosts({ tasks: ["a", "b"], models: ["mockllm/mock-sub-a", "mockllm/mock-sub-b"] }, mock.agent));
    const { ok0, ok1, modelOk } = partialSettledAssertions(out, mock);
    obs("③ fanout-partial 沙箱实跑（成功成员 fulfilled / 失败成员 rejected 含 code:message，per-call model 保留）", ok0 && ok1 && modelOk, `settled=${JSON.stringify(out?.settled)}`);
  } catch (e) {
    obs("③ fanout-partial 沙箱实跑（成功成员 fulfilled / 失败成员 rejected 含 code:message，per-call model 保留）", false, e instanceof Error ? e.message : String(e));
  }
}

async function checkFixtures() {
  checkCanarySource();
  await runCanarySuccess();
  await runCanaryFailureThrows();
  checkPartialSource();
  await runPartialSandbox();
}

/** journal 读侧静态断言：.record.jsonl 仅以排除过滤形态出现；新词表锚点在场；语法可编译。 */
function checkJournalReaders() {
  const expectations = [
    { file: JOURNAL_FILES[0], stepSettled: true, runSettled: false, canary: "WF_CANARY_PREFIX" },
    { file: JOURNAL_FILES[1], stepSettled: true, runSettled: true, canary: "PARTIAL_OK_CANARY" },
    { file: JOURNAL_FILES[2], stepSettled: false, runSettled: true, canary: null },
    { file: JOURNAL_FILES[3], stepSettled: false, runSettled: true, canary: null },
    { file: JOURNAL_FILES[4], stepSettled: true, runSettled: false, canary: "CANARY_PREFIX" },
  ];
  for (const exp of expectations) {
    const src = readFileSync(exp.file, "utf8");
    const base = exp.file.split("/").pop();
    // .record.jsonl 只允许「排除过滤」形态：!f.endsWith('.record.jsonl') 或显式注释（拒读/不读/排除）。
    const offenders = src.split("\n").filter((l) => l.includes(".record.jsonl") && !/!f\.endsWith\('\.record\.jsonl'\)/.test(l) && !/(拒读|不读|排除)/.test(l));
    obs(`③ ${base} 零 .record.jsonl 读取（仅排除过滤/注释）`, offenders.length === 0, offenders.length === 0 ? "clean" : offenders.map((l) => l.trim().slice(0, 120)).join(" | "));
    const newSuffixRead = src.includes(".jsonl");
    obs(`③ ${base} 只读新 <runId>.jsonl（零旧后缀无条件读）`, newSuffixRead, "`.jsonl` 锚点在场；旧后缀仅排除过滤形态（上一断言）");
    const memberAnchor = exp.stepSettled ? src.includes("step.settled") : true;
    const settleAnchor = exp.runSettled ? src.includes("run.settled") : true;
    const outcomeJudge = !exp.stepSettled || src.includes("o.outcome") || src.includes("f.outcome") || src.includes("m.outcome");
    const canaryAnchor = exp.canary === null ? true : src.includes(exp.canary);
    obs(`③ ${base} 以 step.settled/run.settled 判成员 + canary 从 result 找`, memberAnchor && settleAnchor && outcomeJudge && canaryAnchor, `step=${memberAnchor} run=${settleAnchor} outcome=${outcomeJudge} canary=${canaryAnchor}`);
    const check = spawnSync(process.execPath, ["--check", exp.file], { encoding: "utf8" });
    obs(`③ ${base} 语法可编译（node --check module goal）`, check.status === 0, check.status === 0 ? "ok" : (check.stderr ?? "").slice(0, 200));
  }
}

// ── ④ 真机：verify-taiji runner 四 P0 + mock 探针 ──────────────────────────

function runVerifyScenario(scenario, artifactsRoot) {
  const runMjs = join(SKILL, "scripts", "run.mjs");
  const artifactsDir = join(artifactsRoot, scenario.split("/").pop().replace(/\.mjs$/, ""));
  const res = spawnSync(process.execPath, [runMjs, scenario, "--artifacts-dir", artifactsDir], {
    cwd: repo,
    encoding: "utf8",
    timeout: 420_000,
    env: { ...process.env, TAIJI_DEV_BACKGROUND: "1" },
  });
  let verdict = null;
  try {
    verdict = JSON.parse(readFileSync(join(artifactsDir, "verdict.json"), "utf8"));
  } catch { /* verdict 缺失按 fail 处理 */ }
  return { res, verdict, artifactsDir };
}

/** 逐剧本 runner 检查：verdict/exit 判定 + 失败归因 + journal 附件证据面。 */
function checkRunnerScenario(scenario, artifactsRoot, failedScenarios) {
  const name = scenario.split("/").pop();
  const { res, verdict, artifactsDir } = runVerifyScenario(scenario, artifactsRoot);
  const passed = verdict?.verdict === "pass" && res.status === 0;
  obs(`④ runner ${name} verdict=pass`, passed, `verdict=${verdict?.verdict ?? "<missing>"} exit=${res.status} dir=${artifactsDir}`);
  if (!passed) {
    failedScenarios.push(name);
    fact(`④ ${name} 失败归因`, scenarioFailureReport(artifactsDir, res));
  }
  // 证据含新 journal：canary 两剧本（dispatch/partial）的证据树内存在 workflow-journal*.txt
  // 附件（附件落 runDir = artifactsDir/<runId>/<scenario>/，递归找；notify/cold-fold 以
  // run.settled 事件断言，无该附件形态）。
  const journalEvidence = collectJournalEvidence(artifactsDir);
  const needsJournalEvidence = scenario.includes("p0-subagent-workflow-dispatch") || scenario.includes("p0-workflow-partial-and-notify-edge");
  obs(`④ ${name} 证据含新 journal 附件`, !needsJournalEvidence || journalEvidence.length > 0, journalEvidence.join(",") || "(无附件)（该剧本不以 journal 附件为证据面）");
}

/** 失败剧本的归因文本（report.md 优先，退回 stdout/stderr 尾段）。 */
function scenarioFailureReport(artifactsDir, res) {
  const report = (() => { try { return readFileSync(join(artifactsDir, "report.md"), "utf8"); } catch { return ""; } })();
  return report.slice(0, 3000) || res.stdout?.slice(-2000) || res.stderr?.slice(-2000) || "(无输出)";
}

/** 证据树内 workflow-journal* 附件（深 4 层；目录不可读按空处理）。 */
function collectJournalEvidence(artifactsDir) {
  const hits = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.name.startsWith("workflow-journal")) hits.push(full);
    }
  };
  walk(artifactsDir, 0);
  return hits;
}

/** mock-llm-workflow 探针：conclusion=mock-workflow-reachable + 证据含新 journal。 */
function runMockWorkflowProbe() {
  const res = spawnSync(process.execPath, [JOURNAL_FILES[4], "--repo", repo, "--timeout-ms", "150000"], {
    cwd: repo,
    encoding: "utf8",
    timeout: 360_000,
    env: { ...process.env, TAIJI_DEV_BACKGROUND: "1" },
  });
  const probeJson = mockProbeJsonOf(res);
  const reachable = probeJson?.conclusion === "mock-workflow-reachable";
  obs("④ mock-llm-workflow 探针通过（mock-workflow-reachable）", reachable && res.status === 0, `conclusion=${probeJson?.conclusion ?? "<missing>"} exit=${res.status} reason=${String(probeJson?.reason ?? "").slice(0, 200)}`);
  const probeJournal = mockProbeJournalFiles(probeJson);
  const journalHasCanary = probeJournal.some((f) => {
    try { return readFileSync(join(probeJson.evidenceDir, f), "utf8").includes("FANOUT_MEMBER_STEP_0_CANARY"); } catch { return false; }
  });
  obs("④ mock 探针证据含新 journal（workflow-journal 附件 + canary 在场）", probeJournal.length > 0 && journalHasCanary, probeJournal.join(",") || "(无附件)");
}

/** mock 探针 stdout 末行 JSON（非 JSON 形态 → null）。 */
function mockProbeJsonOf(res) {
  try {
    const lastLine = (res.stdout ?? "").trim().split("\n").pop() ?? "";
    if (lastLine.startsWith("{")) return JSON.parse(lastLine);
  } catch { /* stdout 末行非 JSON */ }
  return null;
}

/** mock 探针证据目录内 workflow-journal* 文件名（目录缺失 → 空表）。 */
function mockProbeJournalFiles(probeJson) {
  const dir = probeJson?.evidenceDir;
  if (typeof dir !== "string" || !existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.startsWith("workflow-journal"));
}

async function checkRealDevice() {
  const artifactsRoot = mkdtempSync(join(tmpdir(), "b17-artifacts-"));
  fact("④ artifacts 根", artifactsRoot);
  const failedScenarios = [];
  for (const scenario of RUNNER_SCENARIOS) {
    checkRunnerScenario(scenario, artifactsRoot, failedScenarios);
  }
  runMockWorkflowProbe();
  return failedScenarios;
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

try {
  checkDesignCodeSyncLoop();
  checkExecuteFullWorkflow();
  await checkFixtures();
  checkJournalReaders();
  const failedScenarios = await checkRealDevice();
  if (failedScenarios.length === 0) {
    process.stdout.write(`${LABEL}_PASS\n`);
  } else {
    process.stdout.write(`${LABEL}_FAIL failed=${failedScenarios.join(",")}\n`);
  }
  process.exit(finish(LABEL));
} catch (err) {
  process.stdout.write(`${LABEL}_ABORT ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
}
