#!/usr/bin/env node
/**
 * B15 真机探针（branch-templates-compat）：4 份仓外 pi 产物原生新 API + 两处源缺陷修复 +
 * 运行时桥退役（真实 WorkflowWorkerHost + Workflow2Engine，无 installLegacyScriptBridge）。
 *
 * 断言面（acceptance.md B15 ①-⑧）：
 * ① build-workflows.mjs --check 全绿；dev/pr/merge 24 个原生派发点（9/10/5）全部转为
 *   agent(opts)，AST 词法作用域覆盖 merge rescue 三个互斥同名 const a、pr aggAgent
 *   声明-赋值配对与 repairAgent 双 .ask()；branch 回调内 .ask() pass-through 翻译；
 *   zcode 壳恰一份 (label, fn) => fn() 直通 shim 且引擎零改造；4 产物零 .ask()/
 *   registerAskSchemas/legacy shim/旧包装器。
 * ② mock 派发端逐项验证：persona 前置、schema、$CTX.model、每次独立新派发（无自动
 *   reuse）、成功解包 value、失败 { __invalidAsk } 回喂；merge 重试循环第 2 次收敛
 *   （真机 Worker 内实跑产物抽取件：rescueOnce 闭包从真实 merge.js 经 AST 抽取）。
 * ③ dev-merge-gates 无效 changeset 声明路径实际调用 ChangesetRepairReport 并消费
 *   action/files（csDraftedFiles 写入），非法结果给可操作错误。
 * ④ pr-lifecycle 注入非文本失败标记在 .split() 前显式报错，不出现 split is not a function。
 * ⑤ wait-until.js 零派发完整完成且未进入翻译。
 * ⑥ 4 份产物在真实沙箱求值干净（业务层参数 fail-fast，非 ReferenceError/TypeError），
 *   displayScriptPath 与首帧原生文件一致。
 * ⑦ 仓内 legacy-script-bridge.ts、接线、专属测试和 B13 豁免全部不存在。
 * ⑧ 实际执行 node --test <workspace>/.agents/workflows/tests/*.test.mjs，12 份全绿。
 *
 * 运行：node scripts/probes/workflow-redesign/b15-native-artifacts.mjs（exit 0 + B15_PASS）
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

import {
  registerTsHook, importEngine, createEngineRig, makeFakePorts,
  journalPathOf, readEvents, waitForView,
  writeWorkflowScript, obs, finish,
} from './b37-lib.mjs'

const LABEL = 'B15'
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")
const workspaceRoot = resolve(repo, "..")
const WF = join(workspaceRoot, ".agents", "workflows")
const BUILDER_URL = pathToFileURL(join(WF, "scripts", "build-workflows.mjs")).href

const PRODUCTS = {
  "dev-merge-gates": join(WF, "dev-merge-gates.js"),
  "pr-lifecycle": join(WF, "pr-lifecycle.js"),
  "wait-until": join(WF, "wait-until.js"),
  merge: join(WF, "merge.js"),
}
const EXPECTED_DISPATCH = { "dev-merge-gates": 9, "pr-lifecycle": 10, merge: 5, "wait-until": 0 }

// ── 共享工具 ─────────────────────────────────────────────────────────────────

/** typescript 解析（与仓外构建器同序：env → node 解析链 → zsw-skills node_modules）。 */
function loadTypescript() {
  if (process.env.WORKFLOW_BUILD_TYPESCRIPT) return createRequire(import.meta.url)(process.env.WORKFLOW_BUILD_TYPESCRIPT)
  try {
    return createRequire(import.meta.url)("typescript")
  } catch { /* fallthrough */ }
  return createRequire(import.meta.url)(join(process.env.HOME ?? "", "Code", "zsw-skills", "node_modules", "typescript"))
}
const ts = loadTypescript()

const parseAst = (src) => ts.createSourceFile("probe.ts", src, ts.ScriptTarget.Latest, /* setParentNodes */ true)
const nodeText = (sf, src, node) => src.slice(node.getStart(sf), node.getEnd())

/** 顶层语句抽取：按文本前缀集合匹配（产物为 transpile 后纯 JS，函数声明形态稳定）。 */
function extractTopLevelStatements(src, prefixes) {
  const sf = parseAst(src)
  const picked = []
  for (const st of sf.statements) {
    const text = nodeText(sf, src, st)
    if (prefixes.some((p) => text.startsWith(p))) picked.push(text)
  }
  return picked
}

/** 深度定位唯一形态节点（谓词命中 ≠ 1 = 抽取锚漂移，显性报错）。 */
function findUniqueNode(src, predicate, what) {
  const sf = parseAst(src)
  const hits = []
  const visit = (node) => {
    if (predicate(node, sf, src)) hits.push(node)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  if (hits.length !== 1) throw new Error(`B15 抽取锚漂移：${what} 命中 ${hits.length} 个（预期恰 1）——产物形态变化须同步本探针`)
  return { node: hits[0], sf, src }
}

// ── 构建器模块导入（CLI 守卫 realpath 形态下 import 只取导出原语，不执行构建）──

let builderModulePromise
function builderModule() {
  if (builderModulePromise === undefined) builderModulePromise = import(BUILDER_URL)
  return builderModulePromise
}

// ── ① 构建对账 + 产物静态形态 ────────────────────────────────────────────────

async function staticBuildContract() {
  await assertBuildCheckAndGates()
  // 产物派发点数 + 零残留（raw grep 口径：pi 产物已无注释级残留字面）
  assertProductDispatchCounts()
  // AST 词法作用域覆盖（merge rescue 三个互斥同名 const a 各自独立翻译为不同派发点）
  assertLexicalTranslation()
  // zcode 壳 branch 直通 shim（恰一份登记面）+ pi 产物零顶层 branch 声明
  assertZcodeShimAndTopLevel()
  // 引擎零改造（裁决 ②）：workflow2 引擎面零桥字面、零 branch 运行时上下文
  assertEngineZeroBridge()
  // branch 回调内 .ask() pass-through 翻译（构建器翻译器能力核验；合成 fixture）
  assertBranchCallbackTranslation()
}

/** 构建对账（--check）+ 语法闸非跳过 + 闸函数直验（真产物过 / 顶层 branch·agent 拒）。 */
async function assertBuildCheckAndGates() {
  const check = spawnSync(process.execPath, [join(WF, "scripts", "build-workflows.mjs"), "--check"], {
    cwd: repo, encoding: "utf8", timeout: 120_000,
  })
  obs("build_check_green", check.status === 0, `exit=${check.status} ${check.status !== 0 ? check.stderr.slice(0, 400) : ""}`)
  // 语法闸非跳过：仓内 cwd 下闸真实执行（跳过会打 stderr 文案）；负例形态经构建器闸函数直验
  obs("gate_live_no_skip", !check.stderr.includes("语法闸跳过"), check.stderr.includes("语法闸跳过") ? "skipped" : "ran")
  const { checkPiArtifactSyntax } = await builderModule()
  const real = readFileSync(PRODUCTS.merge, "utf8")
  obs("gate_real_product_pass", checkPiArtifactSyntax("merge", real) === null, "8 名锚 new Function 闸过")
  const badBranch = checkPiArtifactSyntax("merge", real + "\nconst branch = async () => {};\n")
  obs("gate_rejects_top_level_branch", badBranch !== null && badBranch.includes("branch"), String(badBranch ?? "").slice(0, 120))
  const badAgent = checkPiArtifactSyntax("merge", real + "\nconst agent = 1;\n")
  obs("gate_rejects_top_level_agent", badAgent !== null && badAgent.includes("agent"), String(badAgent ?? "").slice(0, 120))
}

/** 产物派发点数（EXPECTED_DISPATCH 锚）+ ask/register/legacy shim 零残留（raw grep）。 */
function assertProductDispatchCounts() {
  for (const [name, path] of Object.entries(PRODUCTS)) {
    const src = readFileSync(path, "utf8")
    const dispatch = src.split("await agent({").length - 1
    obs(`dispatch_count_${name}`, dispatch === EXPECTED_DISPATCH[name], `${dispatch}/${EXPECTED_DISPATCH[name]}`)
    obs(`zero_ask_${name}`, !src.includes(".ask("), "raw grep")
    obs(`zero_register_${name}`, !src.includes("registerAskSchemas"), "raw grep")
    obs(`zero_legacy_shim_${name}`, !src.includes("[wf2-legacy-shim]") && !src.includes("installLegacyScriptBridge") && !src.includes("scriptSourceOverride"), "raw grep")
  }
}

/** AST 词法作用域覆盖：merge rescue 互斥同名 / pr aggAgent let 配对 / repairAgent 双 ask / 直链展开。 */
function assertLexicalTranslation() {
  const mergeSrc = readFileSync(PRODUCTS.merge, "utf8")
  for (const prefix of ["rescue-premerge-r", "rescue-version-r", "rescue-bump-r"]) {
    const hits = mergeSrc.split(`name: \`${prefix}`).length - 1
    obs(`merge_mutually_exclusive_${prefix}`, hits === 1, `${prefix} 派发点 ${hits}/1`)
  }
  // pr aggAgent 声明-赋值配对（let aggAgent + 唯一赋值 → 恰 1 个聚合派发点，无 let 残留）
  const prSrc = readFileSync(PRODUCTS["pr-lifecycle"], "utf8")
  const aggHits = prSrc.split("name: `aggregator-a${attempt}-r${round}`").length - 1
  obs("pr_let_pairing_aggAgent", aggHits === 1 && !prSrc.includes("let aggAgent"), `aggregator 派发点 ${aggHits}/1`)
  // pr repairAgent 双 .ask() 展开为两个独立派发（同绑定两派发点）
  const repairHits = prSrc.split("name: `commit-content-fix-r${round}-a${repairTries + 1}`").length - 1
  obs("pr_repairAgent_double_ask", repairHits === 2, `repairAgent 派发点 ${repairHits}/2`)
  // 直接链式形态原位展开（无句柄）
  for (const [tag, literal] of [["pr_meta", '"pr-meta"'], ["suite_fix", "`suite-fix-r${round}`"], ["simplify_apply", '"simplify-apply"']]) {
    obs(`pr_direct_chain_${tag}`, prSrc.includes(`await agent({ name: ${literal}`), literal)
  }
}

/** zcode 壳 branch 直通 shim 恰一份登记面 + pi 产物零顶层 branch 声明。 */
function assertZcodeShimAndTopLevel() {
  const zcodeShim = 'const branch = (label: string, fn: () => Promise<void> | void): Promise<void> | void => fn();'
  const devDwf = readFileSync(join(WF, "dev-merge-gates.dwf.ts"), "utf8")
  const mergeDwf = readFileSync(join(WF, "merge.dwf.ts"), "utf8")
  const waitDwf = readFileSync(join(WF, "wait-until.dwf.ts"), "utf8")
  const prlDwf = readFileSync(join(WF, "..", "skills", "pr-cr-fix", "workflows", "pr-lifecycle.dwf.ts"), "utf8")
  obs("zcode_shim_dev_once", devDwf.split(zcodeShim).length - 1 === 1, "dev-merge-gates.dwf.ts 恰 1 份")
  obs("zcode_shim_others_zero", !mergeDwf.includes(zcodeShim) && !waitDwf.includes(zcodeShim) && !prlDwf.includes(zcodeShim), "merge/wait-until/pr-lifecycle 0 份（登记面外零变化）")
  for (const [name, path] of Object.entries(PRODUCTS)) {
    const sf = parseAst(readFileSync(path, "utf8"))
    const topLevelBranch = sf.statements.some((st) => ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === "branch"))
    obs(`pi_no_top_level_branch_${name}`, !topLevelBranch, "branch = 沙箱第 8 形参")
  }
}

/** 引擎零桥字面（walk workflow2 引擎源码）+ 沙箱 8 形参锚 + HOST_NAMES 含 branch。 */
function assertEngineZeroBridge() {
  const engineDir = join(repo, "packages", "subagent-core", "src", "workflow2")
  const engineHits = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) { if (e.name !== "__tests__") walk(p); continue }
      if (!/\.(ts|js)$/.test(e.name)) continue
      const src = readFileSync(p, "utf8")
      if (src.includes("installLegacyScriptBridge") || src.includes("legacy-script-bridge") || src.includes("[wf2-legacy-shim]")) engineHits.push(p)
    }
  }
  walk(engineDir)
  obs("engine_zero_bridge", engineHits.length === 0, engineHits.join(",") || "engine/** 零桥字面")
  // 沙箱 8 形参 + WORKER_SANDBOX_HOST_NAMES 含 branch（构建器产出核验的引擎侧锚）
  const builderSrc = readFileSync(join(repo, "packages", "subagent-core", "src", "workflow2", "sandbox", "worker-script-builder.ts"), "utf8")
  obs("sandbox_8_params_branch", builderSrc.includes('"$ARGS", "$CTX", "agent", "phase", "log", "signal", "require", "branch",'), "AsyncFunction 形参表 8 名")
  const hostNames = builderSrc.match(/WORKER_SANDBOX_HOST_NAMES = \[([\s\S]*?)\] as const/)
  obs("host_names_export_branch", hostNames !== null && hostNames[1].includes('"branch"'), "WORKER_SANDBOX_HOST_NAMES 含 branch")
}

/** branch 回调内 .ask() pass-through 翻译（合成 fixture 直驱构建器翻译器）。 */
async function assertBranchCallbackTranslation() {
  const { translateNativeAsk } = await builderModule()
  const branchFixture = `type BranchReport = { verdict: string }
async function main() {
  const out = await branch("quality-gate", async () => {
    const h = agent("branch-agent", "branch persona");
    const v = await h.ask<BranchReport>("branch prompt");
    return v;
  });
  const chained = await branch("chained", async () => agent("chain-agent", "chain persona").ask("BranchReport", "direct prompt"));
  return [out, chained];
}`
  const translated = translateNativeAsk(branchFixture, ["BranchReport"], "b15-branch-fixture", { expectedDispatch: 2 })
  obs("branch_callback_ask_translated", translated.includes('await branch("quality-gate"') && translated.includes('await branch("chained"'), "branch 调用原样透传")
  obs("branch_callback_dispatch_shape", translated.includes('name: "branch-agent"') && translated.includes('schema: SCHEMA_BY_KEY["BranchReport"]') && !translated.includes(".ask("), "回调内 handle ask 展开为恒信封派发")
  obs("branch_callback_persona_first", translated.includes('prompt: "branch persona" + "\\n\\n" +'), "persona 前置形态")
  obs("branch_callback_model_passthrough", translated.split("model: $CTX.model").length - 1 === 2, "两派发点均透传 $CTX.model")
}

// ── ②③④ 真机 Worker 抽取件驱动（真实 WorkflowWorkerHost + Workflow2Engine + mock 派发端）──

async function engineRigRun(label, scriptBody, { behaviors = {}, model, args = {}, rawScript = false } = {}) {
  const rig = createEngineRig(`b15-${label}`)
  const { reduce, Workflow2Engine } = await importEngine()
  const fake = makeFakePorts({ behaviors })
  const engine = new Workflow2Engine(fake.ports)
  const scriptPath = rawScript
    ? join(rig.projectDir, `b15-${label}.js`)
    : writeWorkflowScript(rig.projectDir, `b15-${label}`, scriptBody)
  if (rawScript) writeFileSync(scriptPath, scriptBody, "utf8")
  const started = await engine.startRun({ rootSessionId: rig.rootSessionId, scriptPath, args, ...(model !== undefined ? { model } : {}) })
  const jp = journalPathOf(rig, started.runId)
  const settled = await waitForView(jp, reduce, (v) => v.lifecycle === "terminal", 60_000)
  const events = readEvents(jp) ?? []
  const created = events.find((e) => e.type === "run.created")
  const logged = events.filter((e) => e.type === "run.logged").map((e) => e.message)
  rig.cleanup()
  if (settled === undefined) throw new Error(`b15-${label} run never settled`)
  return {
    settled, created, dispatchLog: fake.dispatchLog, scriptPath, logged,
    outcome: settled.outcome, result: settled.settlement?.result, error: settled.settlement?.error,
  }
}

/** ② merge rescueOnce 抽取件：persona 前置 / schema / $CTX.model / 独立派发 / 成功解包 /
 *  __invalidAsk 回喂 / 重试第 2 次收敛。 */
async function mergeRetryConvergence() {
  const { wrap, model, personaPrefix } = assembleMergeRescueHarness()
  // ②-A：首派发无效 → 回喂 → 第 2 次收敛（value 解包）
  await assertMergeConvergence(wrap(), { model, personaPrefix })
  // ②-B：两派发均失败信封 → __invalidAsk 回喂 → 两次无效 Escalation（失败标记进 lastErr）
  await assertMergeEscalation(wrap(), model)
}

/** merge rescueOnce 抽取件组装：顶层语句抽取 + 形态守卫 + harness 模板。 */
function assembleMergeRescueHarness() {
  const product = readFileSync(PRODUCTS.merge, "utf8")
  const parts = extractTopLevelStatements(product, [
    "const SCHEMA_BY_KEY", "const RESCUE_REDLINES", "function tailLines", "class Escalation",
    "async function rescueOnce", "function rescuePrompt", "const invalidAskNote",
  ])
  for (const name of ["SCHEMA_BY_KEY", "RESCUE_REDLINES", "tailLines", "Escalation", "rescueOnce", "rescuePrompt", "invalidAskNote"]) {
    if (!parts.some((p) => p.includes(name))) throw new Error(`merge 抽取缺 ${name}——产物形态变化须同步本探针`)
  }
  const wrap = () => `let featWt = "/tmp/wf15-feat";
let branchName = "wf15-branch";
${parts.join("\n\n")}
const __out = await rescueOnce("premerge", 1, "boom-gate-fail", "hint: rerun");
return JSON.stringify({ outcome: "ok", value: __out });
`
  const model = "mockllm/wf15-model"
  const personaPrefix = "merge 发布流程阶段 1 的兜底修复 agent"
  return { wrap, model, personaPrefix }
}

/** ②-A 首派发无效 → 回喂 → 第 2 次收敛（独立派发/persona 前置/schema/model/回喂/解包）。 */
async function assertMergeConvergence(scriptBody, { model, personaPrefix }) {
  let calls = 0
  const captured = []
  const run = await engineRigRun("merge-converge", scriptBody, {
    model,
    behaviors: {
      "rescue-premerge-r1": async (call) => {
        calls++
        captured.push(call.opts)
        return calls === 1
          ? { ok: true, value: { action: "bogus", summary: "", filesChanged: [], residualRisk: "" }, rawText: "raw1", durationMs: 1 }
          : { ok: true, value: { action: "fixed", summary: "done", filesChanged: ["a.ts"], residualRisk: "" }, rawText: "raw2", durationMs: 1 }
      },
    },
  })
  obs("merge_retry_two_dispatches", calls === 2, `独立派发 ${calls}/2`)
  obs("merge_no_reuse", run.dispatchLog.every((d) => d.reuse === false), "reuse 逐派发 false")
  obs("merge_persona_first", typeof captured[0]?.prompt === "string" && captured[0].prompt.startsWith(personaPrefix), String(captured[0]?.prompt ?? "").slice(0, 60))
  obs("merge_schema_attached", captured[0]?.schema?.properties?.action?.enum?.includes("fixed") === true, JSON.stringify(captured[0]?.schema?.properties?.action?.enum))
  obs("merge_model_passthrough", captured[0]?.model === model, String(captured[0]?.model))
  obs("merge_feedback_note", typeof captured[1]?.prompt === "string" && captured[1].prompt.includes("上一次返回被判为无效"), "第 2 派发回喂失败原因")
  obs("merge_value_unwrapped", run.outcome === "done" && JSON.parse(run.result ?? "{}").value?.action === "fixed", String(run.result ?? "").slice(0, 120))
}

/** ②-B 两派发均失败信封 → __invalidAsk 回喂 → Escalation（失败标记进 lastErr）。 */
async function assertMergeEscalation(scriptBody, model) {
  const run = await engineRigRun("merge-invalid", scriptBody, {
    model,
    behaviors: {
      "rescue-premerge-r1": async () => ({ ok: false, error: { code: "provider_quota", message: "额度耗尽" }, durationMs: 1 }),
    },
  })
  const errText = String(run.error ?? "")
  obs("merge_invalid_ask_feedback", run.outcome === "failed" && errText.includes("provider_quota") && errText.includes("额度耗尽"), errText.slice(0, 160))
}

/** ③ dev 无效 changeset 声明路径：真派发 ChangesetRepairReport + action/files 消费。 */
async function devChangesetRepairPath() {
  const product = readFileSync(PRODUCTS["dev-merge-gates"], "utf8")
  const parts = extractTopLevelStatements(product, ["const SCHEMA_BY_KEY", "const MAX_GATE_ROUNDS", "const wrapUntrusted", "function strArr", "function isRecord"])
  const ifBlock = findUniqueNode(product, (node, sf, src) => ts.isIfStatement(node) && nodeText(sf, src, node).includes('csStatus === "fail"'), "dev 无效声明 if 块")
  const prelude = `const cs = { exitCode: 1, stdout: "", stderr: "" };
let csStatus = "fail";
const csJson = { unversionable: [{ file: ".changeset/bad.md" }], lines: ["FAIL .changeset/bad.md"] };
const csRoundMissing = [];
const csDraftedFiles = ["（既有起草）"];
`
  // 注：不声明顶层 log/agent 等保留名——抽取件内的 log(...) 直呼由沙箱形参承接（落
  // journal run.logged），顶层重声明撞 AsyncFunction 形参 = 构造期 SyntaxError 且无回执。
  const driver = `${parts.join("\n\n")}
${prelude}
async function driveInvalidBranch() {
  const __thrown = [];
  for (let round = 1; round <= MAX_GATE_ROUNDS; round++) {
    try {
      ${nodeText(ifBlock.sf, ifBlock.src, ifBlock.node)}
    } catch (e) { __thrown.push(String(e && e.message || e)); break; }
  }
  return { thrown: __thrown, drafted: csDraftedFiles, missing: [...csRoundMissing] };
}
return JSON.stringify(await driveInvalidBranch());
`
  const personaPrefix = "你是 changeset 无效声明修复工程师"

  // ③-A：合法返回 → action/files 写入 csDraftedFiles（修复循环逐轮重跑检查复核）
  {
    const capturedCalls = []
    const run = await engineRigRun("dev-repair-ok", driver, {
      behaviors: {
        "dmg-changeset-draft": async (call) => {
          capturedCalls.push(call.opts)
          return { ok: true, value: { action: "drop", files: [".changeset/drop-invalid.md"] }, rawText: "r", durationMs: 1 }
        },
      },
    })
    const parsed = JSON.parse(run.result ?? "{}")
    obs("dev_repair_dispatched", Array.isArray(parsed.drafted) && parsed.drafted.includes(".changeset/drop-invalid.md"), `outcome=${run.outcome} drafted=${JSON.stringify(parsed.drafted)} err=${String(run.error ?? "").slice(0, 200)}`)
    const first = capturedCalls[0]
    obs("dev_repair_prompt_shape", typeof first?.prompt === "string" && first.prompt.startsWith(personaPrefix) && first.prompt.includes("无效声明修复第 1 轮"), String(first?.prompt ?? "").slice(0, 60))
    obs("dev_repair_schema", first?.schema?.properties?.action?.enum?.join("|") === "drop|fixed", JSON.stringify(first?.schema?.properties?.action?.enum))
    obs("dev_repair_consumes_files", (parsed.thrown ?? []).length === 0 && capturedCalls.length >= 1, `thrown=${JSON.stringify(parsed.thrown)} calls=${capturedCalls.length}`)
  }

  // ③-B：非法 action → 可操作错误（不再漏 .ask / 不再丢结果）
  {
    const run = await engineRigRun("dev-repair-bad", driver, {
      behaviors: {
        "dmg-changeset-draft": async () => ({ ok: true, value: { action: "explode", files: [] }, rawText: "r", durationMs: 1 }),
      },
    })
    const parsed = JSON.parse(run.result ?? "{}")
    const thrown = (parsed.thrown ?? []).join(" | ")
    obs("dev_repair_invalid_actionable", thrown.includes("action 必须为 drop | fixed") && thrown.includes("人工核对"), thrown.slice(0, 160))
  }
}

/** ④ pr envReply 非文本失败标记在 .split() 前显式拒绝。 */
async function prEnvReplyGuard() {
  const product = readFileSync(PRODUCTS["pr-lifecycle"], "utf8")
  const { node: envReplyStmt, sf: prSf, src: prSrc } = findUniqueNode(
    product,
    (node, sf, src) => ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === "envReply"),
    "pr envReply 声明语句",
  )
  const block = envReplyStmt.parent
  if (block === undefined || !ts.isBlock(block)) throw new Error("pr envReply 声明宿主非块——产物形态变化须同步本探针")
  const stmts = block.statements
  const startIdx = stmts.indexOf(envReplyStmt)
  let endIdx = startIdx
  for (let i = startIdx; i < stmts.length; i++) {
    endIdx = i
    if (nodeText(prSf, prSrc, stmts[i]).includes("envReply.split")) break
  }
  const slice = prSrc.slice(stmts[startIdx].getStart(prSf), stmts[endIdx].getEnd(prSf))
  const driver = `const round = 2;
const firstErr = "mock-pre-commit-error: pnpm store layout flipped";
async function driveEnvReply() {
  try {
${slice}
    return { thrown: [] };
  } catch (e) {
    return { thrown: [String(e && e.message || e)] };
  }
}
return JSON.stringify(await driveEnvReply());
`
  // ④-A：文本回复 → 正常消费（split 尾段入日志）
  {
    const run = await engineRigRun("pr-env-ok", driver, {
      behaviors: { "commit-env-fix-r2": async () => ({ ok: true, value: "已执行：pnpm store 修复\n第二行\n第三行", rawText: "r", durationMs: 1 }) },
    })
    const parsed = JSON.parse(run.result ?? "{}")
    const joined = run.logged.join("\n")
    obs("pr_env_text_reply_ok", (parsed.thrown ?? []).length === 0 && joined.includes("第三行"), `outcome=${run.outcome} thrown=${JSON.stringify(parsed.thrown)} logged=${run.logged.length}`)
  }
  // ④-B：失败信封 → __invalidAsk 对象 → split 前显式报错（含失败标记内容，非 TypeError）
  {
    const run = await engineRigRun("pr-env-bad", driver, {
      behaviors: { "commit-env-fix-r2": async () => ({ ok: false, error: { code: "step_failed", message: "provider 额度耗尽" }, durationMs: 1 }) },
    })
    const parsed = JSON.parse(run.result ?? "{}")
    const thrown = (parsed.thrown ?? []).join(" | ")
    obs("pr_env_non_text_rejected", thrown.includes("非文本失败标记") && thrown.includes("__invalidAsk") && thrown.includes("provider 额度耗尽"), thrown.slice(0, 200))
    obs("pr_env_no_split_typeerror", !thrown.includes("is not a function"), thrown.slice(0, 100))
  }
}

/** ⑤ wait-until 零派发完整完成；⑥ 4 产物真实沙箱求值干净 + displayScriptPath 一致。 */
async function sandboxEvaluation() {
  // ⑤ wait-until 完整完成（产物原文直写，不重复包 @pi-meta）
  const waitRun = await engineRigRun("wait-until", readFileSync(PRODUCTS["wait-until"], "utf8"), { rawScript: true })
  obs("wait_until_zero_dispatch", waitRun.dispatchLog.length === 0 && waitRun.outcome === "done", `dispatch=${waitRun.dispatchLog.length} outcome=${waitRun.outcome}`)
  obs("wait_until_not_translated", !readFileSync(PRODUCTS["wait-until"], "utf8").includes("await agent({"), "未进入翻译（零派发点）")

  // ⑥ dev/pr/merge args {} → 业务层参数 fail-fast（非求值期 ReferenceError/TypeError）
  for (const name of ["dev-merge-gates", "pr-lifecycle", "merge"]) {
    const run = await engineRigRun(`eval-${name}`, readFileSync(PRODUCTS[name], "utf8"), { rawScript: true, args: {} })
    const errText = String(run.error ?? "")
    const cleanBusiness = run.outcome === "failed" && !errText.includes("ReferenceError") && !errText.includes("is not defined") && !errText.includes("is not a function") && !errText.includes("SyntaxError")
    obs(`sandbox_eval_clean_${name}`, cleanBusiness, `${run.outcome}: ${errText.slice(0, 100)}`)
    obs(`display_script_path_${name}`, run.created?.displayScriptPath === run.scriptPath, String(run.created?.displayScriptPath))
  }
}

// ── ⑦ 桥退役静态面 ───────────────────────────────────────────────────────────

function bridgeAbsence() {
  const bridgePath = join(repo, "extensions", "universal", "subagent-workflow", "src", "workflow2", "legacy-script-bridge.ts")
  const bridgeTestPath = join(repo, "extensions", "universal", "subagent-workflow", "src", "workflow2", "__tests__", "legacy-script-bridge.test.ts")
  obs("bridge_files_gone", !existsSync(bridgePath) && !existsSync(bridgeTestPath), "桥实现与专属测试不存在")
  const indexSrc = readFileSync(join(repo, "extensions", "universal", "subagent-workflow", "src", "workflow2", "index.ts"), "utf8")
  obs("bridge_wiring_gone", !indexSrc.includes("installLegacyScriptBridge") && !indexSrc.includes("legacy-script-bridge"), "index.ts 零接线")
  const b13Src = readFileSync(join(repo, "scripts", "probes", "workflow-redesign", "b13-static-scan-features.mjs"), "utf8")
  // B13 已还原全域阴性扫描：桥豁免面（allowFiles 豁免 + 两层扫描拆分）不存在（阴性扫描
  // 词表含桥文件名字面属断言本体，不在此列）
  obs("b13_exemption_gone", !b13Src.includes("桥豁免") && !b13Src.includes("引擎/沙箱注入面") && b13Src.includes("B13-08 registerAskSchemas（全域）"), "B13 全域阴性扫描在位、无桥豁免面")
  // StartRunInput 无 scriptSourceOverride（E26 通道不复存在）
  const engineSrc = readFileSync(join(repo, "packages", "subagent-core", "src", "workflow2", "engine", "engine.ts"), "utf8")
  obs("no_script_source_override", !engineSrc.includes("scriptSourceOverride"), "启动输入只有真实 scriptPath")
}

// ── ⑧ 仓外切轨回归 12 份 ─────────────────────────────────────────────────────

function workspaceTests() {
  const testsDir = join(WF, "tests")
  const files = readdirSync(testsDir).filter((f) => f.endsWith(".test.mjs"))
  obs("workspace_tests_count", files.length === 12, `${files.length}/12 份`)
  const r2 = spawnSync(process.execPath, ["--test", ...files.map((f) => join(testsDir, f))], {
    cwd: workspaceRoot, encoding: "utf8", timeout: 300_000,
  })
  const pass = (r2.stdout.match(/ℹ pass (\d+)/) ?? [])[1]
  const fail = (r2.stdout.match(/ℹ fail (\d+)/) ?? [])[1]
  obs("workspace_tests_green", r2.status === 0 && Number(fail) === 0 && Number(pass) > 0, `pass=${pass} fail=${fail} exit=${r2.status}`)
}

// ── 主编排 ───────────────────────────────────────────────────────────────────

try {
  await staticBuildContract()
  bridgeAbsence()
  registerTsHook()
  await mergeRetryConvergence()
  await devChangesetRepairPath()
  await prEnvReplyGuard()
  await sandboxEvaluation()
  workspaceTests()
  process.stdout.write("B15_PASS\n")
  process.exit(finish(LABEL))
} catch (err) {
  process.stdout.write(`B15_ABORT ${err instanceof Error ? err.stack : String(err)}\n`)
  process.exit(1)
}
