#!/usr/bin/env node

// workflow 单平台构建器单入口（D8 合一）：原 build-project-workflows.mjs（project 家族
// merge / pr-lifecycle / wait-until）与 build-review-fix-loop.mjs（review-fix-loop）合并，
// 输出 4 个 pi 产物（位置不变）。
// 保留的改写：translateNativeAsk AST 翻译、stripTs、wfAgent 词法改写、计数锁、schema 机检。
// 观测层 B-1 安装位 hash 探针随 zcode saved 副本平台退役删除：pi 产物内嵌观测层全文，
// 构建时以仓内 project-src/observability.shared.ts 为单一来源，运行时不再与外部安装位比对。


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

export const PROJECT_WORKFLOW_NAMES = Object.freeze(["merge", "pr-lifecycle", "wait-until"]);

export const PRIVATE_PROJECT_WORKFLOW_NAMES = Object.freeze(["merge", "pr-lifecycle"]);

export function piProductOutDir(name) {
  return PRIVATE_PROJECT_WORKFLOW_NAMES.includes(name) ? REPO_WORKFLOWS_PI_OUT_DIR : DEFAULT_PI_OUT_DIR;
}

export function piProductPath(name) {
  return join(piProductOutDir(name), `${name}.js`);
}


const NO_AGENT = new Set(["wait-until"]);


const EXPECTED_NATIVE_DISPATCH = Object.freeze({
  "pr-lifecycle": 10,
  merge: 5,
  "wait-until": 0,
});
const EXPECTED_CONSTRUCTOR_SITES = Object.freeze({
  "pr-lifecycle": 9,
  merge: 5,
  "wait-until": 0,
});


const PI_SYNC_FS_READ = 'require("fs").readFileSync(path, "utf8")';
const EXPECTED_PI_SYNC_FS_READS = Object.freeze({
  merge: 0,
  "pr-lifecycle": 0,
  "wait-until": 0,
});


const PI_RUNNODE_READ_VERSION_EXPR = 'runNode(["-p", `require(${JSON.stringify(`${mainWt}/package.json`)}).version`])';
const PI_READ_VERSION_REPLACEMENT =
  '(() => { try { const v = String((JSON.parse(fs.readFileSync(`${mainWt}/package.json`, "utf8")) as { version?: unknown }).version ?? ""); ' +
  'return { exitCode: v !== "" ? 0 : 1, stdout: v, stderr: v === "" ? "missing version field" : "" }; ' +
  '} catch (e) { return { exitCode: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) }; } })()';
const EXPECTED_PI_RUNNODE_READ_VERSION = Object.freeze({
  merge: 1,
  "pr-lifecycle": 0,
  "wait-until": 0,
});
const PI_BRANCH_SHIM_LITERAL = "const branch = (label, fn) => fn();";
const WORKFLOW_FACADE_NAMES = Object.freeze([
  "$ARGS", "$CTX", "agent", "effect", "phase", "log", "signal", "fs", "os", "path",
]);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

export const PRIMITIVE_TYPE_KEYS = new Set(["string", "number", "boolean", "unknown", "any", "void"]);
export const NATIVE_DISPATCH_MARK = "await agent({";


const OBS_EVENT_FIELDS = ["execution_id", "task_id", "skill", "stage", "step", "round", "attempt", "event", "timestamp", "sample_type"];
const OBS_SKILLS = new Set(["dev-merge", "pr-cr-fix", "merge"]);
const OBS_STAGES = new Set(["gates+branch-review", "pr-lifecycle", "release"]);
const OBS_STEPS = new Set([
  "execution", "gates", "branch-review", "review", "aggregate", "fix", "round",
  "preflight", "static-gate", "pr-meta", "pr-submit", "constraints",
  "gate-suite", "cr-fix", "simplify", "final-gates",
  "prepare", "local-verify", "orphan-sweep",
  "init", "squash-check", "premerge", "prune-devlink", "pr-merge",
  "post-merge-ci", "version-check", "e2e-select", "bump-release", "npm-detect",
  "notes", "verify", "gitcode-sync", "cleanup",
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
    
  }
  try {
    cachedTs = createRequire(join(REPO_ROOT, "package.json"))("typescript");
    return cachedTs;
  } catch {
    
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


function obsStepExtractor(text) {
  const literal = [...text.matchAll(/\b(?:obsBegin|withStage)\("([A-Za-z0-9-]+)"/g)].map((m) => m[1]);
  if (literal.length > 0) return literal.sort();
  const arr = text.match(/const STEP_IDS = \[([^\]]*)\]/);
  if (arr !== null) return [...arr[1].matchAll(/"([A-Za-z0-9-]+)"/g)].map((m) => m[1]).sort();
  return [];
}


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

function checkObservationContract(name, shared, obsLayer, piOut, errors) {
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
 * @returns {{ pi: Record<string, string> }}
 */
export function buildProjectWorkflows(options = {}) {
  const srcDir = options.sourceDir ?? DEFAULT_SRC_DIR;
  const readSrc = (file) => readFileSync(join(srcDir, file), "utf8");
  const obsLayer = readSrc("observability.shared.ts");
  const shim = readSrc("pi-sandbox-shim.jsfrag");
  assertNoLocalPath(obsLayer, "observability.shared.ts");
  assertNoLocalPath(shim, "pi-sandbox-shim.jsfrag");

  const pi = {};
  for (const name of PROJECT_WORKFLOW_NAMES) {
    const shared = readSrc(`${name}.shared.ts`);
    const piTpl = readSrc(`${name}.pi.tpl.js`);

    const obsPatched = /initObservation\(/.test(shared);
    const skillVersion = `${name}-${createHash("sha256").update(shared).digest("hex").slice(0, 8)}`;
    const injectLines = obsPatched
      ? `const SKILL_VERSION = "${skillVersion}"; // 构建注入：观测层 skill_version 溯源常量（taiji 无 frontmatter 版本源，取 shared 源 hash 前 8 位）\n`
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
    const piSharedJs = stripTs(piNative);
    const piOut = stitch(replaceLineMarker(piTpl, PI_SHIM_LINE, "@@PI_SHIM@@", shim), piSharedJs);
    assertPiModuleAndFacadeContract(piOut, name);

    const obsErrors = [];
    checkObservationContract(name, shared, obsLayer, piOut, obsErrors);
    if (obsErrors.length > 0) throw new Error(obsErrors.join("\n"));

    pi[name] = piOut.replace(/[ \t]+$/gm, "").replace(/\n+$/, "\n");
  }
  return { pi };
}

// ── review-fix-loop 家族（原 build-review-fix-loop.mjs，改写与 schema 机检设施保留）──

const requireLib = createRequire(import.meta.url);
const WF = join(PKG_ROOT, "workflows");
const SRC = join(WF, "src");
const NAME = "review-fix-loop";

const UTILS_STITCH = /^\s*@@UTILS@@\s*$/;

function utilsInlineBody() {
  const raw = readFileSync(join(WF, `${NAME}-utils.cjs`), "utf8");
  const cut = raw.indexOf("module.exports = {");
  if (cut < 0) {
    throw new Error("review-fix-loop-utils.cjs 缺 module.exports 块——内联契约破坏（@@UTILS@@ 拼缝找不到剥除锚点）");
  }
  return raw
    .slice(0, cut)
    .replace(/^"use strict";\s*$/m, "")
    .replace(/^const path = require\("path"\);\s*$/m, "")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd() + "\n";
}


function stitchUtils(template) {
  const body = utilsInlineBody();
  const out = [];
  let replaced = 0;
  for (const line of template.split("\n")) {
    if (UTILS_STITCH.test(line)) {
      replaced++;
      const indent = line.match(/^\s*/)[0];
      out.push(body.split("\n").map((l) => (l === "" ? "" : indent + l)).join("\n"));
    } else {
      out.push(line);
    }
  }
  if (replaced !== 1) throw new Error(`pi 壳模板应有恰好 1 个 @@UTILS@@ 标记行，实际 ${replaced}`);
  return out.join("\n");
}


function loadArtifactSchemas(piArtifact) {
  const schemaStart = piArtifact.indexOf("const issueEntryItemSchema = {");
  const fixStart = piArtifact.indexOf("const fixSchema = {");
  if (schemaStart < 0 || fixStart < 0 || fixStart <= schemaStart) {
    throw new Error("schema 机检失败：pi 产物缺少 issueEntryItemSchema/aggregatorSchema 段");
  }
  const schemaSection = piArtifact.slice(schemaStart, fixStart);
  const loadSchemas = new Function(`${schemaSection}\n; return { issueEntryItemSchema, aggregatorSchema };`);
  return loadSchemas();
}


function assertAggregatorSchemaShape(issueEntryItemSchema, aggregatorSchema) {
  if (aggregatorSchema.additionalProperties !== false) {
    throw new Error("schema 机检失败：aggregatorSchema 根级缺 additionalProperties:false（#01a2686c strict 前提）");
  }
  const props = aggregatorSchema.properties || {};
  if (props.suggestion_ids === undefined) {
    throw new Error("schema 机检失败：aggregatorSchema.properties 缺 suggestion_ids（#01a2686c 错位回归）");
  }
  if (props.suggestion_ids.items !== issueEntryItemSchema || props.must_fix_ids.items !== issueEntryItemSchema) {
    throw new Error("schema 机检失败：must_fix_ids/suggestion_ids 未共享 issueEntryItemSchema（同构漂移）");
  }
  return props;
}


function assertFreshStateShape(piArtifact) {
  const freshStart = piArtifact.indexOf("function freshState() {");
  const freshEnd = piArtifact.indexOf("function loadState");
  if (freshStart < 0 || freshEnd < 0 || freshEnd <= freshStart) {
    throw new Error("schema 机检失败：pi 产物缺少 freshState() 段");
  }
  const freshBody = piArtifact.slice(freshStart, freshEnd).replace(/^\s*\/\/.*$/gm, "");
  if (/oneOf|items:|type:\s*["'](?:object|array)/.test(freshBody) || freshBody.includes("suggestion_ids")) {
    throw new Error("schema 机检失败：freshState() 含 JSON Schema 关键字或 suggestion_ids（错位回归）");
  }
}


function promptShapeFields(prompt) {
  const shapeAnchor = prompt.indexOf('"report_file"');
  if (shapeAnchor < 0) {
    throw new Error("schema 机检失败：aggregator prompt 未声明 Required shape 字段（双向机检锚点缺失）");
  }
  const blockStart = prompt.lastIndexOf("{", shapeAnchor);
  const rest = prompt.slice(blockStart);
  const endAt = rest.search(/^\}/m);
  const shapeBlock = endAt >= 0 ? rest.slice(0, endAt) : rest.slice(0, 2000);
  const fields = [...shapeBlock.matchAll(/^ {2}"([a-z_]+)":/gm)].map((m) => m[1]);
  if (fields.length === 0) {
    throw new Error("schema 机检失败：aggregator prompt Required shape 段解析为空");
  }
  return fields;
}


function assertPromptSchemaAlignment(props) {
  const { buildAggregatorPrompt } = requireLib(join(WF, `${NAME}-utils.cjs`));
  const prompt = buildAggregatorPrompt({ header: "H", round: 1, max: 10, roundDir: "/d", reviewResults: [], prevFixResult: null, prevTitles: [] });
  const promptFields = promptShapeFields(prompt);
  const schemaFields = Object.keys(props);
  const missingInSchema = promptFields.filter((f) => !schemaFields.includes(f));
  const missingInPrompt = schemaFields.filter((f) => !promptFields.includes(f));
  if (missingInSchema.length > 0 || missingInPrompt.length > 0) {
    throw new Error(
      `schema 机检失败：prompt↔schema 字段双向漂移（prompt-only: ${missingInSchema.join(", ") || "-"}；schema-only: ${missingInPrompt.join(", ") || "-"}）`,
    );
  }
}

function assertArtifactSchemaContract(piArtifact) {
  const { issueEntryItemSchema, aggregatorSchema } = loadArtifactSchemas(piArtifact);
  const props = assertAggregatorSchemaShape(issueEntryItemSchema, aggregatorSchema);
  assertFreshStateShape(piArtifact);
  assertPromptSchemaAlignment(props);
}


const REGEX_PRECEDING = new Set(["(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "%", "<", ">", "~", "^", "\n"]);
const REGEX_KEYWORDS = new Set(["return", "case", "do", "else", "in", "of", "typeof", "void", "delete", "yield", "await"]);

const LEX_RULES = [
  {
    name: "line-comment",
    matches: (src, i) => src[i] === "/" && src[i + 1] === "/",
    scan: (src, i) => ({ end: indexOrEnd(src, "\n", i), prevSig: "\n" }),
  },
  {
    name: "block-comment",
    matches: (src, i) => src[i] === "/" && src[i + 1] === "*",
    scan: (src, i) => {
      const j = src.indexOf("*/", i + 2);
      return { end: j < 0 ? src.length : j + 2, prevSig: "\n" };
    },
  },
  {
    name: "regex-literal",
    matches: (src, i, prevSig) => src[i] === "/" && regexAllowedAt(src, i, prevSig),
    scan: (src, i) => ({ end: scanRegexEnd(src, i), prevSig: "/" }),
  },
  {
    name: "quoted-string",
    matches: (src, i) => src[i] === '"' || src[i] === "'",
    scan: (src, i) => ({ end: scanQuotedEnd(src, i, src[i]), prevSig: src[i] }),
  },
  {
    name: "template-string",
    matches: (src, i) => src[i] === "`",
    scan: (src, i) => ({ end: scanTemplateEnd(src, i), prevSig: "`" }),
  },
];


function pushSegment(segments, code) {
  const last = segments[segments.length - 1];
  if (last && last.code === code) return last;
  const seg = { code, text: "" };
  segments.push(seg);
  return seg;
}


function indexOrEnd(src, needle, from) {
  const j = src.indexOf(needle, from);
  return j < 0 ? src.length : j;
}


function regexAllowedAt(src, i, prevSig) {
  if (REGEX_PRECEDING.has(prevSig)) return true;
  return /[A-Za-z_$]/.test(prevSig) && REGEX_KEYWORDS.has(prevWordBefore(src, i));
}


function prevWordBefore(src, i) {
  let j = i;
  while (j > 0 && /[A-Za-z_$]/.test(src[j - 1])) j--;
  return src.slice(j, i);
}


function scanRegexEnd(src, i) {
  const n = src.length;
  let j = i + 1;
  let inClass = false;
  while (j < n && src[j] !== "\n") {
    if (src[j] === "\\") { j += 2; continue; }
    if (src[j] === "[") inClass = true;
    else if (src[j] === "]") inClass = false;
    else if (src[j] === "/" && !inClass) break;
    j++;
  }
  return j;
}


function scanQuotedEnd(src, i, quote) {
  const n = src.length;
  let j = i + 1;
  while (j < n && src[j] !== quote) { if (src[j] === "\\") j += 2; else j++; }
  return Math.min(j + 1, n);
}


function scanTemplateEnd(src, i) {
  const n = src.length;
  let j = i + 1;
  let depth = 0;
  while (j < n && (src[j] !== "`" || depth > 0)) {
    if (src[j] === "\\") { j += 2; continue; }
    if (src[j] === "$" && src[j + 1] === "{") { depth++; j += 2; continue; }
    if (src[j] === "}" && depth > 0) { depth--; j++; continue; }
    j++;
  }
  return Math.min(j + 1, n);
}


function lexSegments(src) {
  const segments = [];
  const n = src.length;
  let i = 0;
  let prevSig = "\n";
  while (i < n) {
    const rule = LEX_RULES.find((r) => r.matches(src, i, prevSig));
    if (!rule) {
      const c = src[i];
      pushSegment(segments, true).text += c;
      if (!" \t\r".includes(c)) prevSig = c;
      i += 1;
      continue;
    }
    const { end, prevSig: nextSig } = rule.scan(src, i);
    pushSegment(segments, false).text += src.slice(i, end);
    i = end;
    prevSig = nextSig;
  }
  return segments;
}


function stripExports(src) {
  return src.replace(/^export (?=(?:async )?(?:function|interface|const|type)\b)/gm, "");
}


function rewriteAgentCalls(src) {
  const segments = lexSegments(src);
  let count = 0;
  for (const seg of segments) {
    if (!seg.code) continue;
    seg.text = seg.text.replace(/(?<![\w.$])agent\(/g, () => { count++; return "wfAgent("; });
  }
  return { text: segments.map((s) => s.text).join(""), count };
}




export function runBuildOrCheck({ check }) {
  let dirty = 0;

  const sharedPath = join(SRC, `${NAME}.shared.ts`);
  const shared = readFileSync(sharedPath, "utf8");
  const piTpl = readFileSync(join(SRC, `${NAME}.pi.tpl.js`), "utf8");

  const rewritten = rewriteAgentCalls(stripExports(shared));
  const piShared = stripTs(rewritten.text);
  const piOut = stitchUtils(stitch(piTpl, piShared));
  assertArtifactSchemaContract(piOut);

  const targets = [
    [join(WF, `${NAME}.js`), piOut],
  ];
  for (const [path, content] of targets) {
    const rel = path.startsWith(PKG_ROOT) ? path.slice(PKG_ROOT.length + 1) : path;
    const existing = (() => { try { return readFileSync(path, "utf8"); } catch { return null; } })();
    if (existing === content) {
      console.log(`✓ ${rel}（一致）`);
    } else if (check) {
      console.error(`✗ ${rel} 与重生成结果不一致（产物过期）——重跑 pnpm --filter @zhushanwen/subagent-core build:workflows`);
      dirty++;
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      console.log(`已生成 ${rel}`);
    }
  }

  if (check && dirty > 0) {
    console.error(`\n${dirty} 个产物过期。恢复动作：pnpm --filter @zhushanwen/subagent-core build:workflows`);
  }
  return { dirty };
}



// ── 统一 CLI ──

function parseCliArgs(argv) {
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") {
      check = true;
    } else {
      throw new Error(`未知参数：${a}（支持 --check）`);
    }
  }
  return { check };
}

function runCli() {
  const { check } = parseCliArgs(process.argv.slice(2));
  let dirty = 0;

  // project 家族（merge / pr-lifecycle / wait-until）
  const { pi } = buildProjectWorkflows();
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
  }
  for (const name of PRIVATE_PROJECT_WORKFLOW_NAMES) {
    const legacyPath = join(DEFAULT_PI_OUT_DIR, `${name}.js`);
    if (existsSync(legacyPath)) {
      console.error(`✗ 私有脚本残留旧包内位置（应只在 scripts/workflows/）：${legacyPath}`);
      dirty++;
    }
  }

  // review-fix-loop 家族（包内 workflows/review-fix-loop.js）
  dirty += runBuildOrCheck({ check }).dirty;

  if (check && dirty > 0) {
    console.error(`\n${dirty} 个产物过期或缺失。恢复动作：pnpm --filter @zhushanwen/subagent-core build:workflows`);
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
