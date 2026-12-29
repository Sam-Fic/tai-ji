#!/usr/bin/env node
// build-project-workflows.mjs — 项目 workflow（pi 内置沙箱版 + zcode .dwf.ts）单源构建器
//
// 源（全部在本仓 packages/subagent-core/workflows/project-src/，构建不读仓外文件）：
//   <name>.shared.ts       业务公共体（zcode 原生 agent(n, p).ask<T> 形态）
//   <name>.zcode.tpl.ts    zcode 壳（frontmatter + obsNow/obsAppend + @@STITCH@@）
//   <name>.pi.tpl.js       pi 沙箱壳（@pi-meta + args 转换 + SCHEMA_BY_KEY + @@PI_SHIM@@ + @@STITCH@@）
//   pi-sandbox-shim.jsfrag pi 沙箱公共适配（world/files/report/artifact/obsNow/obsAppend/branch，经 effect 做写与执行）
//   observability.shared.ts 公共观测层（仓内固定副本，只消费壳的 obsNow/obsAppend 钩子）
//
// pi 产物落盘分两类：taiji 仓私有研发脚本（merge / pr-lifecycle / dev-merge-gates）写到本仓
// scripts/workflows/<name>.js（不进 npm 包 workflows/、不进 <available_workflows>）；通用脚本
// wait-until 继续写到包内置 packages/subagent-core/workflows/wait-until.js。zcode 产物只有显式传
// --zcode-out <dir> 时才写到 <dir>/<name>.dwf.ts，本脚本绝不写仓外 .agents。
//
// 用法（从仓根）：
//   node packages/subagent-core/scripts/build-project-workflows.mjs [--zcode-out <dir>]
//   node packages/subagent-core/scripts/build-project-workflows.mjs --check [--zcode-out <dir>]
// --check 不写任何文件：校验 4 个 pi 产物在各自目标目录与重生成结果字节一致，且包 workflows/ 下无
// 3 个私有脚本旧位置残留；若同时给 --zcode-out <dir>，同时校验 <dir>/<name>.dwf.ts 一致（不一致 exit 1）。
//
// typescript 解析：优先本仓 node_modules（createRequire 自本文件/仓根），缺失时再读
// WORKFLOW_BUILD_TYPESCRIPT 指定的 typescript 入口；不依赖任何个人目录。

import { existsSync, readFileSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { homedir } from "node:os";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(SCRIPT_DIR, "..");
const REPO_ROOT = resolve(PKG_ROOT, "..", "..");
const DEFAULT_SRC_DIR = join(PKG_ROOT, "workflows", "project-src");
const DEFAULT_PI_OUT_DIR = join(PKG_ROOT, "workflows");
const REPO_WORKFLOWS_PI_OUT_DIR = join(REPO_ROOT, "scripts", "workflows");

export const PROJECT_WORKFLOW_NAMES = Object.freeze(["dev-merge-gates", "merge", "pr-lifecycle", "wait-until"]);
// 仓私有研发流程脚本：pi 产物只落仓内 scripts/workflows/，不落包 workflows/（包 workflows/ 会被发现层扫入 <available_workflows>）。
export const PRIVATE_PROJECT_WORKFLOW_NAMES = Object.freeze(["merge", "pr-lifecycle", "dev-merge-gates"]);

export function piProductOutDir(name) {
  return PRIVATE_PROJECT_WORKFLOW_NAMES.includes(name) ? REPO_WORKFLOWS_PI_OUT_DIR : DEFAULT_PI_OUT_DIR;
}

export function piProductPath(name) {
  return join(piProductOutDir(name), `${name}.js`);
}

// 无 agent( 调用点的纯机器检查型 workflow（显式登记，不静默豁免「零调用点 = 切分错误」断言）。
const NO_AGENT = new Set(["wait-until"]);

// .ask() 展开的获批 agent(opts) 派发点总数（业务派发面变更须先核对并更新此对账表）。
const EXPECTED_NATIVE_DISPATCH = Object.freeze({
  "dev-merge-gates": 9,
  "pr-lifecycle": 10,
  merge: 5,
  "wait-until": 0,
});
const EXPECTED_CONSTRUCTOR_SITES = Object.freeze({
  "dev-merge-gates": 9,
  "pr-lifecycle": 9,
  merge: 5,
  "wait-until": 0,
});

// dev-merge-gates 公共体有 2 处同步回退读取报告文件的 Node require("fs") 直调；
// pi 沙箱无 require，pi 管线定向替换为只读 fs facade 的 readFileSync（zcode 公共体原文不动）。
const PI_SYNC_FS_READ = 'require("fs").readFileSync(path, "utf8")';
const EXPECTED_PI_SYNC_FS_READS = Object.freeze({
  "dev-merge-gates": 2,
  merge: 0,
  "pr-lifecycle": 0,
  "wait-until": 0,
});

// merge.readVersion 源写法经 runNode(["-p", `require(...)`) 读版本号：pi 沙箱自带只读 fs facade，
// 直接读 JSON 即可（零外部 node spawn），且消除闭包检查对模板字符串内非字面量 require( 的误报。
const PI_RUNNODE_READ_VERSION_EXPR = 'runNode(["-p", `require(${JSON.stringify(`${mainWt}/package.json`)}).version`])';
const PI_READ_VERSION_REPLACEMENT =
  '(() => { try { const v = String((JSON.parse(fs.readFileSync(`${mainWt}/package.json`, "utf8")) as { version?: unknown }).version ?? ""); ' +
  'return { exitCode: v !== "" ? 0 : 1, stdout: v, stderr: v === "" ? "missing version field" : "" }; ' +
  '} catch (e) { return { exitCode: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) }; } })()';
const EXPECTED_PI_RUNNODE_READ_VERSION = Object.freeze({
  "dev-merge-gates": 0,
  merge: 1,
  "pr-lifecycle": 0,
  "wait-until": 0,
});

// pi 产物已内联观测层源码（自包含），运行期无需读 home 源做 sha256 探针——且打包宿主 PATH 未必有 node，
// 探针走 world.run("node", ...) 会因 node 缺失 failObs 阻断启动，故 pi 管线整体剥除该声明与判定块（zcode 保持原样）。
const EXPECTED_PI_OBS_HASH_PROBES = Object.freeze({
  "dev-merge-gates": 1,
  merge: 1,
  "pr-lifecycle": 1,
  "wait-until": 0,
});

const BRANCH_SHELL_SHIM = new Set(["dev-merge-gates"]);
const BRANCH_SHIM_LITERAL = "const branch = (label: string, fn: () => Promise<void> | void): Promise<void> | void => fn();";
const PI_BRANCH_SHIM_LITERAL = "const branch = (label, fn) => fn();";
const WORKFLOW_FACADE_NAMES = Object.freeze([
  "$ARGS", "$CTX", "agent", "effect", "phase", "log", "signal", "fs", "os", "path",
]);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

export const PRIMITIVE_TYPE_KEYS = new Set(["string", "number", "boolean", "unknown", "any", "void"]);
export const NATIVE_DISPATCH_MARK = "await agent({";

// 观测契约词表（事件字段与落盘层一致；ID 正则与 obsSafeId 同一字面，自包含核对不读仓外 CLI）。
const OBS_EVENT_FIELDS = ["execution_id", "task_id", "skill", "stage", "step", "round", "attempt", "event", "timestamp", "sample_type"];
const OBS_SKILLS = new Set(["dev-merge", "pr-cr-fix", "merge"]);
const OBS_STAGES = new Set(["gates+branch-review", "pr-lifecycle", "release"]);
const OBS_STEPS = new Set([
  "execution", "gates", "branch-review", "review", "aggregate", "fix", "round",
  "preflight", "static-gate", "pr-meta", "pr-submit", "constraints",
  "gate-suite", "cr-fix", "simplify", "final-gates", "orphan-sweep",
  // 粗粒度对外 step 词表（pr-lifecycle：prepare / local-verify / pr-submit；
  // merge：init / premerge / merge-ci / release / mirror / cleanup）。保留上方细粒度
  // 历史词表条目兼容子阶段/直发 obsEmit 名称。
  "prepare", "local-verify",
  "init", "squash-check", "premerge", "prune-devlink", "pr-merge",
  "post-merge-ci", "version-check", "e2e-select", "bump-release", "npm-detect",
  "notes", "verify", "gitcode-sync", "cleanup",
  "merge-ci", "release", "mirror",
]);
const OBS_SAFE_ID_RULE = "/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/";

let cachedTs = null;
function loadTypescript() {
  if (cachedTs !== null) return cachedTs;
  const localRequire = createRequire(import.meta.url);
  try {
    cachedTs = localRequire("typescript");
    return cachedTs;
  } catch {
    // 回退到仓根 package.json 解析锚点
  }
  try {
    cachedTs = createRequire(join(REPO_ROOT, "package.json"))("typescript");
    return cachedTs;
  } catch {
    // 回退到显式环境变量入口
  }
  if (process.env.WORKFLOW_BUILD_TYPESCRIPT) {
    try {
      cachedTs = localRequire(process.env.WORKFLOW_BUILD_TYPESCRIPT);
      return cachedTs;
    } catch (err) {
      throw new Error(
        `WORKFLOW_BUILD_TYPESCRIPT 指向的 typescript 不可用：${process.env.WORKFLOW_BUILD_TYPESCRIPT}（${err instanceof Error ? err.message : String(err)}）——修正该路径或删除环境变量`,
      );
    }
  }
  throw new Error("typescript 不可用：请先在本仓执行 pnpm install，或设 WORKFLOW_BUILD_TYPESCRIPT=<typescript 入口路径>");
}

const ts = loadTypescript();
const STITCH_LINE = /^\s*@@STITCH@@\s*$/;
const PI_SHIM_LINE = /^\s*@@PI_SHIM@@\s*$/;

function replaceLineMarker(template, lineRe, markerText, body) {
  const out = [];
  let replaced = 0;
  for (const line of template.split("\n")) {
    if (lineRe.test(line)) {
      replaced++;
      const indent = line.match(/^\s*/)[0];
      out.push(body.split("\n").map((l) => (l === "" ? "" : indent + l)).join("\n"));
    } else {
      out.push(line);
    }
  }
  if (replaced !== 1) throw new Error(`模板应有恰好 1 个 ${markerText} 标记行，实际 ${replaced}`);
  return out.join("\n");
}

function stitch(template, shared) {
  return replaceLineMarker(template, STITCH_LINE, "@@STITCH@@", shared);
}

function parseSourceAst(src, fileName = "shared.ts", kind = ts.ScriptKind.TS) {
  return ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, kind);
}

function countAgentCalls(src) {
  const sf = parseSourceAst(src);
  let count = 0;
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "agent") count++;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

function countConstructorSites(src) {
  const sf = parseSourceAst(src);
  let count = 0;
  const visit = (node) => {
    if (
      ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "agent" &&
      node.arguments.length === 2 &&
      node.arguments.every((a) => ts.isStringLiteral(a) || ts.isTemplateExpression(a) || ts.isNoSubstitutionTemplateLiteral(a))
    ) count++;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

export function extractSchemaKeys(piTpl) {
  const sf = parseSourceAst(piTpl);
  const keys = [];
  const visit = (node) => {
    if (ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === "SCHEMA_BY_KEY" && d.initializer !== undefined && ts.isObjectLiteralExpression(d.initializer)) {
          for (const p of d.initializer.properties) {
            if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) keys.push(p.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return keys;
}

function isAskCall(node) {
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "ask";
}

function isAgentConstructorCall(node) {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "agent" && node.arguments.length === 2;
}

function isScopeOwner(node) {
  return ts.isSourceFile(node) || ts.isBlock(node) || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isCaseClause(node);
}

function scopeOwnerOf(node) {
  let cur = node;
  while (cur !== undefined) {
    if (isScopeOwner(cur)) return cur;
    cur = cur.parent;
  }
  return undefined;
}

function ownerChainOf(node) {
  const chain = [];
  let cur = node;
  while (cur !== undefined) {
    const owner = scopeOwnerOf(cur);
    if (owner === undefined) break;
    chain.push(owner);
    cur = owner.parent;
  }
  return chain;
}

function resolveVariableDeclaration(sf, idNode) {
  const wanted = idNode.text;
  for (const owner of ownerChainOf(idNode)) {
    const hits = [];
    const visit = (node) => {
      if (node !== owner && isScopeOwner(node)) return;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === wanted) {
        if (scopeOwnerOf(node.parent) === owner) hits.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(owner);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return "ambiguous";
  }
  return undefined;
}

/** zcode 链式 ask 在构建期展开为沙箱原生 agent(opts)（恒信封 StepOutcomeEnvelope；不传 model）。 */
export function translateNativeAsk(src, schemaKeys, name, opts = {}) {
  const sf = parseSourceAst(src);
  const fail = (line, why) => {
    throw new Error(`${name}: 原生翻译 fail-fast（L${line + 1}）：${why}——修 shared 源后重建；不退回运行时 shim`);
  };
  const textOf = (node) => src.slice(node.getStart(sf), node.getEnd());

  const edits = [];
  const consumedBindings = new Map();

  const resolveSchemaFor = (typeText, line) => {
    if (typeText === undefined) return "";
    if (!/^[A-Za-z_$][\w$]*$/.test(typeText)) fail(line, `ask 类型参数复杂形态（${typeText.slice(0, 40)}）——仅支持标识符/关键字 typeKey`);
    if (PRIMITIVE_TYPE_KEYS.has(typeText)) return "";
    if (schemaKeys.includes(typeText)) return `, schema: SCHEMA_BY_KEY[${JSON.stringify(typeText)}]`;
    fail(line, `ask<${typeText}> 未登记 schemaKey（pi 壳 SCHEMA_BY_KEY 缺条目；非基元未注册不静默降级为散文）`);
  };

  const namePersonaOf = (ctorCall, line) => {
    if (!isAgentConstructorCall(ctorCall)) fail(line, "句柄 constructor 非 agent(n, p) 两字符串形态，无法静态翻译");
    return { nameText: textOf(ctorCall.arguments[0]), personaText: textOf(ctorCall.arguments[1]) };
  };

  // 句柄形态二选一：词法绑定句柄（解析其 constructor 调用并登记移除编辑）或直接 agent(n, p) 链式调用
  const resolveAskTarget = (receiver, line) => {
    if (!ts.isIdentifier(receiver)) {
      if (isAgentConstructorCall(receiver)) return namePersonaOf(receiver, line);
      fail(line, `ask 接收方既非词法句柄也非直接 agent(n, p) 链式调用，无法静态翻译`);
    }
    const decl = resolveVariableDeclaration(sf, receiver);
    if (decl === undefined) fail(line, `ask 接收方 ${receiver.text} 解析不到词法绑定的 const/let 声明（动态句柄或参数遮蔽）`);
    if (decl === "ambiguous") fail(line, `ask 接收方 ${receiver.text} 同层作用域存在多个同名声明，绑定不唯一`);
    let entry = consumedBindings.get(decl);
    if (entry !== undefined) return namePersonaOf(entry.ctorCall, line);
    const ctorCall = resolveHandleCtorCall(receiver, decl, line);
    entry = { handleName: receiver.text, ctorCall };
    consumedBindings.set(decl, entry);
    edits.push(removalEditOf(getDeclarationStatement(decl)));
    return namePersonaOf(entry.ctorCall, line);
  };

  // 句柄 constructor 写点：有初始化器 = 初始化器（校验唯一写点）；无初始化器 = 唯一同块赋值写点
  const resolveHandleCtorCall = (receiver, decl, line) => {
    if (decl.initializer !== undefined) {
      if (!isAgentConstructorCall(decl.initializer)) fail(line, `句柄 ${receiver.text} 初始化器非 agent(n, p) constructor 形态`);
      const secondWrite = findAssignmentToBinding(decl);
      if (secondWrite !== undefined) fail(line, `句柄 ${receiver.text} 同一词法绑定存在第二个 constructor 写点（初始化器 + 赋值）`);
      return decl.initializer;
    }
    const assigns = collectAssignmentsToBinding(decl);
    if (assigns.length === 0) fail(line, `无初始化声明 ${receiver.text} 无同块赋值可配对（声明-赋值不能唯一配对）`);
    if (assigns.length > 1) fail(line, `无初始化声明 ${receiver.text} 存在 ${assigns.length} 个赋值写点，不能唯一配对`);
    const assign = assigns[0];
    if (!ts.isExpressionStatement(assign.parent)) fail(line, `声明-赋值写点宿主非独立语句（${receiver.text}）——形态契约外`);
    if (scopeOwnerOf(assign) !== scopeOwnerOf(decl.parent)) fail(line, `声明-赋值配对跨块（${receiver.text}）——仅支持同一块内配对`);
    edits.push(removalEditOf(assign.parent));
    return assign.right;
  };

  // ask 实参形态三选一：.ask<T>(prompt) / .ask("Key", prompt) / .ask(prompt)
  const resolveAskPrompt = (node, line) => {
    if (node.typeArguments !== undefined && node.typeArguments.length > 0) {
      if (node.typeArguments.length !== 1) fail(line, `ask 类型参数 > 1 个`);
      const typeText = src.slice(node.typeArguments[0].getStart(sf), node.typeArguments[0].getEnd());
      if (node.arguments.length !== 1) fail(line, `带 typeKey 的 ask 实参必须恰为 1 个（prompt）`);
      return { typeText, promptText: textOf(node.arguments[0]) };
    }
    if (node.arguments.length === 2 && ts.isStringLiteral(node.arguments[0])) {
      return { typeText: node.arguments[0].text, promptText: textOf(node.arguments[1]) };
    }
    if (node.arguments.length === 1) return { typeText: undefined, promptText: textOf(node.arguments[0]) };
    fail(line, `ask 实参形态不在契约内（${node.arguments.length} 参；支持 .ask<T>(prompt) / .ask(prompt) / .ask("Key", prompt)）`);
  };

  const translateAskCall = (node) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
    const { nameText, personaText } = resolveAskTarget(node.expression.expression, line);
    const { typeText, promptText } = resolveAskPrompt(node, line);
    const schemaSnippet = resolveSchemaFor(typeText, line);
    const replacement = `(async () => {\n  const __wfAskPromptArg = (${promptText});\n` +
      `  const __wfAskPrompt = Array.isArray(__wfAskPromptArg) ? __wfAskPromptArg.join("\\n") : __wfAskPromptArg;\n` +
      `  const __wfAskRaw = await agent({ name: ${nameText}, prompt: ${personaText} + "\\n\\n" + __wfAskPrompt + "\\n\\n提交契约（无例外）：以 structured_output 工具调用提交最终 JSON；该调用必须是本回合最后一个动作——调用后立即结束回合，不再输出任何文字 / 总结 / 复述。"${schemaSnippet} });\n` +
      `  return __wfAskRaw.ok === true ? __wfAskRaw.value : { __invalidAsk: (__wfAskRaw.error && typeof __wfAskRaw.error.code === "string" ? __wfAskRaw.error.code : "step_failed") + ": " + (__wfAskRaw.error && typeof __wfAskRaw.error.message === "string" ? __wfAskRaw.error.message : "step failed without an error message") };\n})()`;
    edits.push({ start: node.getStart(sf), end: node.getEnd(), text: replacement });
  };

  const visit = (node) => {
    if (isAskCall(node)) translateAskCall(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);

  for (const [decl, entry] of consumedBindings) {
    const declLine = sf.getLineAndCharacterOfPosition(decl.getStart(sf)).line;
    let leftover = 0;
    const sweep = (node) => {
      if (ts.isIdentifier(node) && node.text === entry.handleName) {
        const p = node.parent;
        const isDeclName = p !== undefined && ts.isVariableDeclaration(p) && p.name === node;
        const isAskReceiver = p !== undefined && ts.isPropertyAccessExpression(p) && p.expression === node;
        const isAssignLhs = p !== undefined && ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === node;
        if (!isDeclName && !isAskReceiver && !isAssignLhs) {
          if (resolveVariableDeclaration(sf, node) === decl) leftover++;
        }
      }
      ts.forEachChild(node, sweep);
    };
    sweep(sf);
    if (leftover > 0) fail(declLine, `句柄 ${entry.handleName} 存在 ask 之外的消费点（${leftover} 处）——消除 constructor 后会悬空`);
  }

  let out = src;
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  const residualAsk = [];
  const sfOut = parseSourceAst(out);
  const sweep2 = (node) => {
    if (isAskCall(node)) residualAsk.push(sfOut.getLineAndCharacterOfPosition(node.getStart(sfOut)).line + 1);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "agent" && node.arguments.length === 2) {
      residualAsk.push(`L${sfOut.getLineAndCharacterOfPosition(node.getStart(sfOut)).line + 1} 两字符串 agent 残留`);
    }
    ts.forEachChild(node, sweep2);
  };
  sweep2(sfOut);
  if (residualAsk.length > 0) throw new Error(`${name}: 翻译后仍有 ask/两字符串 agent 残留（${residualAsk.slice(0, 5).join("; ")}）——修翻译器而非产物`);
  const dispatchCount = out.split(NATIVE_DISPATCH_MARK).length - 1;
  const expectedDispatch = opts.expectedDispatch ?? EXPECTED_NATIVE_DISPATCH[name];
  if (dispatchCount !== expectedDispatch) {
    throw new Error(`${name}: 原生派发点数 ${dispatchCount} ≠ 获批对账值 ${expectedDispatch}（业务派发面变化须先同步对账表）`);
  }
  return out;
}

function collectAssignmentsToBinding(decl) {
  const handleName = decl.name.text;
  const hits = [];
  const sweep = (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) && node.left.text === handleName) {
      if (resolveVariableDeclaration(node.getSourceFile(), node.left) === decl) hits.push(node);
    }
    ts.forEachChild(node, sweep);
  };
  sweep(decl.getSourceFile());
  return hits;
}

function findAssignmentToBinding(decl) {
  return collectAssignmentsToBinding(decl)[0];
}

function getDeclarationStatement(decl) {
  let cur = decl;
  while (cur !== undefined && !ts.isVariableStatement(cur)) cur = cur.parent;
  if (cur === undefined) throw new Error("句柄声明不在 VariableStatement 内（形态契约破坏）");
  return cur;
}

function removalEditOf(statement) {
  return { start: statement.getStart(), end: trimStatementEnd(statement), text: "" };
}

function trimStatementEnd(statement) {
  const src = statement.getSourceFile().getFullText();
  let end = statement.getEnd();
  if (src[end] === ";") end++;
  if (src[end] === "\n") end++;
  return end;
}

const skipWs = (src, i) => {
  while (i < src.length && /\s/.test(src[i])) i++;
  return i;
};

function rewriteAskGenerics(src) {
  const sf = parseSourceAst(src);
  const edits = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.typeArguments !== undefined && node.typeArguments.length > 0) {
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "ask") {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        const typeName = node.typeArguments.length === 1
          ? src.slice(node.typeArguments[0].getStart(sf), node.typeArguments[0].getEnd())
          : "";
        if (!/^[A-Za-z_$][\w$]*$/.test(typeName)) {
          throw new Error(`.ask<...> 仅支持单个标识符/关键字类型参数（L${pos.line + 1}）`);
        }
        const lt = skipWs(src, callee.getEnd());
        if (src[lt] !== "<") throw new Error(`ask 调用点源文本形态异常（callee 后缺 <，L${pos.line + 1}）`);
        const gt = src.indexOf(">", lt);
        const paren = skipWs(src, gt + 1);
        if (gt < 0 || src[paren] !== "(") throw new Error(`ask 泛型区间扫描失败（L${pos.line + 1}）`);
        edits.push({ start: paren + 1, end: paren + 1, text: `"${typeName}", ` });
        edits.push({ start: lt, end: gt + 1, text: "" });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  let out = src;
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

function stripTs(sharedTs) {
  const pre = rewriteAskGenerics(sharedTs);
  const { outputText, diagnostics } = ts.transpileModule(pre, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  const errs = (diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (errs.length > 0) {
    throw new Error("TS 剥离诊断失败：" + errs.map((d) => ts.flattenDiagnosticMessageText(d.messageText, " ")).join("; "));
  }
  return outputText;
}

function assertNoLocalPath(content, label) {
  const home = homedir();
  if (content.includes(home + "/") || /\/Users\/[^/\s]+\//.test(content)) {
    throw new Error(`${label} 含本机绝对路径字面——引用位置改用 <workspace>/... 占位或运行时 os.homedir() 推导`);
  }
}

/** 顶层声明名收集 + 模块语法（import/export）位置扫描。 */
function collectTopLevelDecls(sf) {
  const moduleSyntax = [];
  const topDecls = [];
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) || ts.isExportDeclaration(st) || ts.isExportAssignment(st)) {
      moduleSyntax.push(st.getStart(sf));
    }
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) topDecls.push(d.name.text);
      }
      continue;
    }
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name !== undefined) {
      topDecls.push(st.name.text);
    }
  }
  return { moduleSyntax, topDecls };
}

function assertPiModuleAndFacadeContract(piOut, name) {
  const sf = parseSourceAst(piOut, `${name}.js`, ts.ScriptKind.JS);
  const { moduleSyntax, topDecls } = collectTopLevelDecls(sf);
  if (moduleSyntax.length > 0) {
    throw new Error(`${name}: pi 产物含 import/export 语句（沙箱单文件脚本禁止模块声明）`);
  }
  const shadowed = topDecls.filter((n) => WORKFLOW_FACADE_NAMES.includes(n));
  if (shadowed.length > 0) {
    throw new Error(`${name}: pi 产物顶层声明撞沙箱 facade 形参：${shadowed.join(", ")}`);
  }
  try {
    new AsyncFunction(...WORKFLOW_FACADE_NAMES, piOut);
  } catch (err) {
    throw new Error(`${name}: pi 产物 AsyncFunction 构造失败：${err instanceof Error ? err.message : String(err)}`);
  }
  if (piOut.includes("@@STITCH@@") || piOut.includes("@@PI_SHIM@@")) {
    throw new Error(`${name}: pi 产物残留拼接标记`);
  }
  const branchCount = piOut.split(PI_BRANCH_SHIM_LITERAL).length - 1;
  if (branchCount !== 1) throw new Error(`${name}: pi 产物 branch 直通 shim 份数 ${branchCount} ≠ 1`);
  assertNoLocalPath(piOut, `${name}.js`);
}

/**
 * 观测 step 调用点提取（字面 step("...") / obsBegin / withStage 优先，其次 const STEP_IDS 数组）。
 * 内部子阶段统一用 subStage("...") 辅助函数承载，不混进粗 step 字面调用面。
 */
function obsStepExtractor(text) {
  const literal = [...text.matchAll(/(?:\bstep|\bbeginStep|obsBegin|withStage)\("([A-Za-z0-9-]+)"/g)].map((m) => m[1]);
  if (literal.length > 0) return [...new Set(literal)].sort();
  const arr = text.match(/const STEP_IDS = \[([^\]]*)\]/);
  if (arr !== null) return [...arr[1].matchAll(/"([A-Za-z0-9-]+)"/g)].map((m) => m[1]).sort();
  return [];
}

/** 粗 step 契约对账：STEP_IDS 数组与字面 step("...") 调用点集合必须完全相等。
 *  防再出现 orphan-sweep 形态——写了 step("x") 却漏登记 STEP_IDS，导致 skipSteps 拒绝
 *  合法 step id、观测词表与文档数字不一致（构建期 fail-fast，不静默产出半契约产物）。 */
function checkStepIdsParity(name, shared, errors) {
  const arr = shared.match(/const STEP_IDS = \[([^\]]*)\]/);
  if (arr === null) return;
  const fromArr = [...new Set([...arr[1].matchAll(/"([A-Za-z0-9-]+)"/g)].map((m) => m[1]))].sort();
  const fromCalls = [...new Set([...shared.matchAll(/(?:\bstep|\bbeginStep)\("([A-Za-z0-9-]+)"/g)].map((m) => m[1]))].sort();
  const missingInCalls = fromArr.filter((s) => !fromCalls.includes(s));
  const missingInArr = fromCalls.filter((s) => !fromArr.includes(s));
  if (missingInCalls.length > 0 || missingInArr.length > 0) {
    errors.push(
      `${name}: STEP_IDS 与字面 step("...") 调用点不一致——` +
        `${missingInCalls.length ? `STEP_IDS 有但无 step() 调用：[${missingInCalls.join(", ")}]` : ""}` +
        `${missingInArr.length ? ` 有 step() 调用但漏进 STEP_IDS：[${missingInArr.join(", ")}]` : ""}（修 shared 源保持两处集合相等后重建）`,
    );
  }
}

/** 词表核对（stage / step 集合 + skill）。 */
function checkObservationVocab(name, stageHits, stageSet, sharedSteps, errors) {
  for (const m of stageHits) {
    if (!OBS_SKILLS.has(m[1])) errors.push(`${name}: 观测 skill「${m[1]}」不在词表`);
  }
  for (const st of stageSet) {
    if (!OBS_STAGES.has(st)) errors.push(`${name}: 观测 stage「${st}」不在词表`);
  }
  for (const s of sharedSteps) {
    if (!OBS_STEPS.has(s)) errors.push(`${name}: 观测 step「${s}」不在词表`);
  }
}

/** 观测边界事件与终态出口 + 事件契约字段 + obsSafeId 正则一致性核对。 */
function checkObservationContractFields(name, shared, obsLayer, sharedSteps, errors) {
  if (!sharedSteps.includes("execution") && !/obsEmit\("execution"/.test(shared)) {
    errors.push(`${name}: 观测已接入但无 execution 级边界事件`);
  }
  if (!/obsCloseExecution\(/.test(shared)) {
    errors.push(`${name}: 观测已接入但无 obsCloseExecution 终态补记出口`);
  }
  for (const f of OBS_EVENT_FIELDS) {
    if (!obsLayer.includes(f)) errors.push(`${name}: 观测事件契约缺字段 ${f}`);
  }
  const idRule = (text) => (text.match(/\/\^[^\n/]*\{\d+,\d+\}\$\//) ?? [])[0];
  if (idRule(obsLayer) !== OBS_SAFE_ID_RULE) {
    errors.push(`${name}: 观测层 obsSafeId 正则与仓内契约 ${OBS_SAFE_ID_RULE} 不一致（实际 ${idRule(obsLayer) || "未提取"}）`);
  }
}

function checkObservationContract(name, shared, obsLayer, zcOut, piOut, errors) {
  checkStepIdsParity(name, shared, errors);
  const stageHits = [...shared.matchAll(/initObservation\("([^"]+)",\s*"([^"]+)"/g)];
  if (stageHits.length === 0) {
    if (name !== "wait-until") errors.push(`${name}: 缺少 initObservation 接入（仅 NO_AGENT 机器检查型 workflow 允许未接入）`);
    return;
  }
  const stageSet = new Set(stageHits.map((m) => m[2]));
  const sharedSteps = obsStepExtractor(shared);
  checkObservationVocab(name, stageHits, stageSet, sharedSteps, errors);
  checkObservationContractFields(name, shared, obsLayer, sharedSteps, errors);
  const sameSet = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  if (!sameSet(sharedSteps, obsStepExtractor(zcOut))) errors.push(`${name}: zcode 产物观测步骤调用点与 shared 不一致`);
  if (!sameSet(sharedSteps, obsStepExtractor(piOut))) errors.push(`${name}: pi 产物观测步骤调用点与 shared 不一致`);
}

function preparePiShared(shared, name) {
  const parts = shared.split(PI_SYNC_FS_READ);
  const count = parts.length - 1;
  const expected = EXPECTED_PI_SYNC_FS_READS[name];
  if (count !== expected) {
    throw new Error(`${name}: 公共体同步 require("fs").readFileSync(path, "utf8") 直调数 ${count} ≠ 预期 ${expected}——pi 沙箱无 require，须改用沙箱读通道后重建`);
  }
  const withoutSyncRequire = parts.join('fs.readFileSync(path, "utf8")');
  const versionParts = withoutSyncRequire.split(PI_RUNNODE_READ_VERSION_EXPR);
  if (versionParts.length - 1 !== EXPECTED_PI_RUNNODE_READ_VERSION[name]) {
    throw new Error(`${name}: 公共体 runNode 读版本点 ${versionParts.length - 1} ≠ 预期 ${EXPECTED_PI_RUNNODE_READ_VERSION[name]}——须同步核对 pi 读版本替换规则`);
  }
  return versionParts.join(PI_READ_VERSION_REPLACEMENT);
}

/**
 * pi 纯 JS 产物 AST 剥离 B-1 探针（1 个 NODE_OBS_HASH 声明 + 1 个引用它的顶层 BlockStatement）。
 * 用 async 函数包裹解析以兼容顶层 await 与顶层 return；按节点精确区间删除，不碰其它 setup 逻辑。
 */
function stripPiObsHashProbe(piSharedJs, name) {
  const acorn = createRequire(join(REPO_ROOT, "package.json"))("acorn");
  const prefix = "async function __wfPiBody__() {\n";
  const wrapped = `${prefix}${piSharedJs}\n}`;
  const ast = acorn.parse(wrapped, { ecmaVersion: "latest", sourceType: "script" });
  const sliceOf = (node) => piSharedJs.slice(node.start - prefix.length, node.end - prefix.length);
  const candidates = [];
  const visit = (node) => {
    if (!node || typeof node.type !== "string") return;
    if (node.type === "BlockStatement") {
      const text = sliceOf(node);
      if (text.includes("NODE_OBS_HASH") && text.includes("OBS_LAYER_SHA256")) {
        candidates.push([node.start - prefix.length, node.end - prefix.length]);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach((item) => item && typeof item.type === "string" && visit(item));
      else if (value && typeof value.type === "string") visit(value);
    }
  };
  visit(ast);
  // 只保留最内层极小块（不存在其它候选块落在本块区间内；dev-merge-gates 探针块嵌在 main 体内，滤掉外层 main 体）
  const blocks = candidates.filter(([s, e]) => !candidates.some(([s2, e2]) => (s2 !== s || e2 !== e) && s <= s2 && e2 <= e));
  const ranges = [...blocks];
  for (const node of ast.body[0].body.body) {
    if (
      node.type === "VariableDeclaration" &&
      node.declarations.some((d) => d.id && d.id.type === "Identifier" && d.id.name === "NODE_OBS_HASH")
    ) {
      ranges.push([node.start - prefix.length, node.end - prefix.length]);
    }
  }
  const expectedNodes = EXPECTED_PI_OBS_HASH_PROBES[name] * 2;
  if (ranges.length !== expectedNodes) {
    throw new Error(`${name}: pi B-1 探针剥离节点数 ${ranges.length} ≠ 预期 ${expectedNodes}（声明 + 判定块各 ${EXPECTED_PI_OBS_HASH_PROBES[name]}）`);
  }
  let out = piSharedJs;
  for (const [start, end] of ranges.sort((a, b) => b[0] - a[0])) {
    let tail = end;
    while (tail < out.length && (out[tail] === " " || out[tail] === "\t")) tail++;
    if (out[tail] === "\n") tail++;
    out = out.slice(0, start) + out.slice(tail);
  }
  if (out.includes("NODE_OBS_HASH")) {
    throw new Error(`${name}: pi 产物剥离 B-1 探针后仍残留 NODE_OBS_HASH 引用`);
  }
  return out;
}

/**
 * 纯内存构建 4 个项目 workflow 的 pi 与 zcode 产物（只读本仓 project-src 源，不写文件、不读仓外）。
 * @returns {{ pi: Record<string, string>, zcode: Record<string, string> }}
 */
export function buildProjectWorkflows(options = {}) {
  const srcDir = options.sourceDir ?? DEFAULT_SRC_DIR;
  const readSrc = (file) => readFileSync(join(srcDir, file), "utf8");
  const obsLayer = readSrc("observability.shared.ts");
  const shim = readSrc("pi-sandbox-shim.jsfrag");
  assertNoLocalPath(obsLayer, "observability.shared.ts");
  assertNoLocalPath(shim, "pi-sandbox-shim.jsfrag");

  const pi = {};
  const zcode = {};
  for (const name of PROJECT_WORKFLOW_NAMES) {
    const shared = readSrc(`${name}.shared.ts`);
    const zcTpl = readSrc(`${name}.zcode.tpl.ts`);
    const piTpl = readSrc(`${name}.pi.tpl.js`);

    const obsPatched = /initObservation\(/.test(shared);
    const obsHash = createHash("sha256").update(obsLayer).digest("hex");
    const skillVersion = `${name}-${createHash("sha256").update(shared).digest("hex").slice(0, 8)}`;
    const injectLines = obsPatched
      ? `const OBS_LAYER_SHA256 = "${obsHash}"; // 构建注入：公共观测层安装位源（~/.agents/scripts/workflow-observability.shared.ts）内容 sha256，setup 首步现算比对\n` +
        `const SKILL_VERSION = "${skillVersion}"; // 构建注入：观测层 skill_version 溯源常量（taiji 无 frontmatter 版本源，取 shared 源 hash 前 8 位）\n`
      : "";
    const sharedFull = obsPatched ? `${obsLayer}\n${injectLines}${shared}` : shared;

    const agentCalls = countAgentCalls(shared);
    if (agentCalls === 0 && !NO_AGENT.has(name)) {
      throw new Error(`${name}: 公共体未发现 agent( 调用点（纯机器检查型 workflow 须在 NO_AGENT 登记）`);
    }
    if (countAgentCalls(sharedFull) !== agentCalls) {
      throw new Error(`${name}: 观测层中出现 agent( 调用点（不应发生）`);
    }
    const ctorCount = countConstructorSites(shared);
    if (ctorCount !== EXPECTED_CONSTRUCTOR_SITES[name]) {
      throw new Error(`${name}: constructor 写点数 ${ctorCount} ≠ 获批对账值 ${EXPECTED_CONSTRUCTOR_SITES[name]}`);
    }

    const piFull = obsPatched
      ? `${obsLayer}\n${injectLines}${preparePiShared(shared, name)}`
      : preparePiShared(shared, name);
    const piNative = translateNativeAsk(piFull, extractSchemaKeys(piTpl), name);
    const piSharedJs = stripPiObsHashProbe(stripTs(piNative), name);
    const piOut = stitch(replaceLineMarker(piTpl, PI_SHIM_LINE, "@@PI_SHIM@@", shim), piSharedJs);
    assertPiModuleAndFacadeContract(piOut, name);

    const zcOut = stitch(zcTpl, sharedFull);
    const zcBranchCount = zcOut.split(BRANCH_SHIM_LITERAL).length - 1;
    const zcBranchWant = BRANCH_SHELL_SHIM.has(name) ? 1 : 0;
    if (zcBranchCount !== zcBranchWant) {
      throw new Error(`${name}: zcode 壳 branch 直通 shim 份数 ${zcBranchCount} ≠ 登记值 ${zcBranchWant}`);
    }
    if (zcOut.includes("@@STITCH@@")) throw new Error(`${name}: zcode 产物残留 @@STITCH@@`);
    assertNoLocalPath(zcOut, `${name}.dwf.ts`);

    const obsErrors = [];
    checkObservationContract(name, shared, obsLayer, zcOut, piOut, obsErrors);
    if (obsErrors.length > 0) throw new Error(obsErrors.join("\n"));

    // 规范化代码行尾空白与 EOF 单换行（实测产物模板字符串内零行尾空格，zcode 产物不动）。
    pi[name] = piOut.replace(/[ \t]+$/gm, "").replace(/\n+$/, "\n");
    zcode[name] = zcOut;
  }
  return { pi, zcode };
}

function parseCliArgs(argv) {
  let check = false;
  let zcodeOut = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") {
      check = true;
    } else if (a === "--zcode-out") {
      const val = argv[++i];
      if (!val) throw new Error("--zcode-out 需要目录参数");
      zcodeOut = resolve(val);
    } else {
      throw new Error(`未知参数：${a}（支持 --check、--zcode-out <dir>）`);
    }
  }
  return { check, zcodeOut };
}

function runCli() {
  const { check, zcodeOut } = parseCliArgs(process.argv.slice(2));
  const { pi, zcode } = buildProjectWorkflows();
  let dirty = 0;
  const verifyOrWrite = (targetPath, content, label) => {
    const existing = (() => { try { return readFileSync(targetPath, "utf8"); } catch { return null; } })();
    if (existing === content) {
      console.log(`✓ ${label}（一致）`);
      return;
    }
    if (check) {
      console.error(`✗ ${label} 源已改产物未重建（或缺失）：${targetPath}`);
      dirty++;
      return;
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content);
    console.log(`已生成 ${targetPath}`);
  };

  for (const name of PROJECT_WORKFLOW_NAMES) {
    verifyOrWrite(piProductPath(name), pi[name], `pi ${name}.js`);
    if (zcodeOut !== null) {
      verifyOrWrite(join(zcodeOut, `${name}.dwf.ts`), zcode[name], `zcode ${name}.dwf.ts`);
    }
  }
  for (const name of PRIVATE_PROJECT_WORKFLOW_NAMES) {
    const legacyPath = join(DEFAULT_PI_OUT_DIR, `${name}.js`);
    if (existsSync(legacyPath)) {
      console.error(`✗ 私有脚本残留旧包内位置（应只在 scripts/workflows/）：${legacyPath}`);
      dirty++;
    }
  }
  if (dirty > 0) {
    console.error(`\n${dirty} 个产物过期或缺失。恢复动作：node packages/subagent-core/scripts/build-project-workflows.mjs`);
    process.exit(1);
  }
}

const isCliEntry = (() => {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isCliEntry) runCli();
