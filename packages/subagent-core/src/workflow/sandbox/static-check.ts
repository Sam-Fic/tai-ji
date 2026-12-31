/**
 * workflow 脚本沙箱静态检查（B1 G1-2）。
 *
 * 纯静态：acorn AST 扫描，不执行脚本、零 IO、零副作用、无跨调用状态。返回结构化违规项数组
 * （空数组 = 通过），调用方（start 前置预检 / 回放校验）按数组非空拒绝，不解析违规文本。
 *
 * 规则集（ruleId 词表见 SCRIPT_STATIC_RULE_IDS）：
 * 1. clock_access     禁时钟：Date.now / new Date / Date() / performance.now / performance.timeOrigin
 * 2. random_access    禁随机：Math.random / crypto.random* / crypto.getRandomValues
 * 3. dynamic_import   禁动态 import()（ImportExpression）
 * 4. import_export    禁静态 import / export 语句（ImportDeclaration / Export*Declaration）
 * 5. process_access   禁 process 通道（process.* 及裸 process 引用）
 * 6. require_access   禁本地 require（require / module.require / createRequire）
 * 7. facade_shadow    禁顶层 Program.body 声明与沙箱 facade 形参同名
 * 8. effect_required  写/执行类 API 必须经 effect(name, input)（读类如 fs.readFile/readdir/stat 允许）
 * 9. parse_error      源码不可解析——同样产出结构化违规，绝不向调用方抛异常
 *
 * 确定性理由（为什么是这些规则）：脚本首帧冻结后回放重跑，时间 / 随机 / 运行时加载会让同一
 * 输入的两次执行分叉；外部写/执行副作用必须经 effect() 落 step 检查点才能 exactly-once 回放；
 * 读类调用只读既定事实，允许脚本直接执行。
 *
 * 边界：本检查是「单文件确定性脚本」的防呆护栏，不是 OS 级隔离（运行时沙箱另层承担）；
 * 不做别名追踪（`const f = fs; f.writeFile(...)` 不拦），不猜动态拼接的模块名。
 */

// acorn 仅在真正解析脚本时才需要（227KB）：顶层静态 import 会把它带进每个消费
// static-check 的启动期静态图（bundle 产物文本变大，jiti 冷缓存 Babel 转换开销
// 随之变大）。checkScriptStatic 本就由 async 调用方（engine.start 前置预检）消费，
// 改函数内动态 import 后 esbuild 把它拆到独立 chunk，只在首次检查时加载；类型
// 用 import type（零运行时代价）。WORKFLOW_FACADE_NAMES 已拆至 ./facade-names.ts
// （启动期消费方经它引用名单，不再静态连带本文件/acorn）。
import type * as acorn from "acorn";

import { WORKFLOW_FACADE_NAMES } from "./facade-names.ts";

/** 违规规则词表（SSOT；B3/B4 对账与文案消费以此为准）。 */
export const SCRIPT_STATIC_RULE_IDS = [
  "clock_access",
  "random_access",
  "dynamic_import",
  "import_export",
  "process_access",
  "require_access",
  "facade_shadow",
  "effect_required",
  "parse_error",
] as const;

export type ScriptStaticRuleId = (typeof SCRIPT_STATIC_RULE_IDS)[number];

/** 除 parse_error 外的规则 id（都由规则表判定产出）。 */
type ScriptViolationRuleId = Exclude<ScriptStaticRuleId, "parse_error">;

/**
 * 沙箱 facade 允许名单唯一权威 = ./facade-names.ts（WORKFLOW_FACADE_NAMES）；
 * 本文件只消费（process_access 文案、facade_shadow 集合），不再本地定义。
 */

/** 单条违规项。 */
export type ScriptStaticViolation = {
  ruleId: ScriptStaticRuleId;
  /** 1-based 行号（违规节点起始行）。 */
  line: number;
  /** 1-based 列号（与编辑器一致；acorn 的 0-based column + 1）。 */
  column?: number;
  /** 可操作文案：说清为什么禁 + 改成什么。 */
  message: string;
};

// ── 违规文案（每条都指向替代通道）────────────────────────────────────────────

const RULE_MESSAGE_BUILDERS: Record<ScriptViolationRuleId, (api: string) => string> = {
  clock_access: (api) =>
    `${api} is not allowed in workflow scripts: clocks break replay determinism; use the frozen $CTX.createdAt instead`,
  random_access: (api) =>
    `${api} is not allowed in workflow scripts: randomness breaks replay determinism; derive ids from $CTX.runId + the step index, or generate them inside effect(name, input)`,
  dynamic_import: (api) =>
    `${api} is not allowed in workflow scripts: scripts are single-file and cannot load modules at runtime; inline the code or move the work into a host effect (await effect(name, input))`,
  process_access: (api) =>
    `${api} is not allowed: workflow scripts have no Node host channel; use the facade (${WORKFLOW_FACADE_NAMES.join(" / ")}) instead`,
  require_access: (api) =>
    `${api} is not allowed: workflow scripts are single-file and cannot load modules; inline the code or move the work into a host effect (await effect(name, input))`,
  import_export: (api) =>
    `${api} is not allowed in workflow scripts: static import/export is module syntax and fails inside the sandbox async function body (scripts are single-file); inline the code or move the module work into a host effect (await effect(name, input))`,
  facade_shadow: (api) =>
    `top-level declaration "${api}" is not allowed in workflow scripts: it shadows or rebinds the injected sandbox facade parameter "${api}" (later agent()/effect()/fs calls would hit the local binding instead of the facade); rename the variable or move it inside a nested function or block scope`,
  effect_required: (api) =>
    `${api} is a write/exec side effect and must go through effect(name, input): replace the direct call with await effect("<name>", { ... }) so the host runs it once and records a replayable step`,
};

// ── 规则表（禁什么 / 放什么 / 怎么识别）──────────────────────────────────────

/** 禁时钟：时间只能来自首帧冻结的 $CTX.createdAt（点号路径，globalThis 前缀已归一化）。 */
const CLOCK_MEMBER_PATHS: readonly string[] = ["Date.now", "performance.now", "performance.timeOrigin"];

/** 禁随机：Math.random 精确路径 + crypto 随机族（根 crypto，成员名 random* 或 getRandomValues）。 */
const RANDOM_MEMBER_PATHS: readonly string[] = ["Math.random"];
const RANDOM_CRYPTO_ROOT = "crypto";
const RANDOM_CRYPTO_MEMBER = /^(?:random|getRandomValues)/;

/** 禁 process 通道：成员路径根与裸标识符同名。 */
const PROCESS_ROOT = "process";

/** 禁本地 require：裸标识符名（require(...) / createRequire(...)）与成员路径（require.* / module.require）。 */
const REQUIRE_IDENTIFIER_NAMES: readonly string[] = ["require", "createRequire"];
const MODULE_REQUIRE_PATH = "module.require";

/**
 * 写/执行类 API 表（effect_required）：外部副作用只能经 effect(name, input)。
 *
 * 判定两路：
 * - 成员路径：根 ∈ IO_NAMESPACE_ROOTS 且末段 ∈ IO_WRITE_EXEC_MEMBERS → 拦
 *   （fs.writeFileSync / fs.promises.writeFile / child_process.execSync / Bun.write / Deno.writeTextFile）。
 * - 裸调用：callee 名 ∈ EFFECT_REQUIRED_BARE_CALLS → 拦（writeFileSync(...) / execSync(...) 这类
 *   无命名空间限定也足够明确的写/执行 API；write / open / link 等泛名只按成员路径判定，
 *   避免误报本地同名 helper）。
 * 读类（IO_READ_ALLOWED_MEMBERS：fs.readFile / readdir / stat 等）显式放行——确定性读允许。
 */
const IO_NAMESPACE_ROOTS: readonly string[] = ["fs", "fsp", "fsPromises", "child_process", "childProcess", "Bun", "Deno"];
const IO_WRITE_EXEC_MEMBERS: readonly string[] = [
  "appendFile",
  "appendFileSync",
  "chmod",
  "chmodSync",
  "chown",
  "chownSync",
  "copyFile",
  "copyFileSync",
  "cp",
  "cpSync",
  "createWriteStream",
  "exec",
  "execFile",
  "execFileSync",
  "execSync",
  "fork",
  "link",
  "linkSync",
  "mkdir",
  "mkdirSync",
  "mkdtemp",
  "mkdtempSync",
  "open",
  "openSync",
  "rename",
  "renameSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "spawn",
  "spawnSync",
  "symlink",
  "symlinkSync",
  "truncate",
  "truncateSync",
  "unlink",
  "unlinkSync",
  "write",
  "writeFile",
  "writeFileSync",
  "writeSync",
  "writev",
  "writeTextFile",
  "Command",
];
const IO_READ_ALLOWED_MEMBERS: readonly string[] = [
  "access",
  "accessSync",
  "createReadStream",
  "existsSync",
  "file",
  "lstat",
  "lstatSync",
  "read",
  "readFile",
  "readFileSync",
  "readSync",
  "readTextFile",
  "readdir",
  "readdirSync",
  "readlink",
  "readlinkSync",
  "realpath",
  "realpathSync",
  "stat",
  "statSync",
];
const EFFECT_REQUIRED_BARE_CALLS: readonly string[] = [
  "appendFile",
  "appendFileSync",
  "chmod",
  "chmodSync",
  "copyFile",
  "copyFileSync",
  "cp",
  "cpSync",
  "createWriteStream",
  "exec",
  "execFile",
  "execFileSync",
  "execSync",
  "fork",
  "mkdir",
  "mkdirSync",
  "mkdtemp",
  "mkdtempSync",
  "rename",
  "renameSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "spawn",
  "spawnSync",
  "unlink",
  "unlinkSync",
  "writeFile",
  "writeFileSync",
  "writeTextFile",
];

// ── 入口 ─────────────────────────────────────────────────────────────────────

/**
 * 静态检查入口：返回全部违规项（空数组 = 通过）。
 * 源码不可解析时返回单条 `parse_error` 违规（不抛异常）。
 *
 * async 形态：acorn 经函数内动态 import 懒加载（见顶部 import 注释），加载失败
 * 与解析失败同通道——产出单条 parse_error 违规，绝不向调用方抛异常（fail-visible
 * 语义与同步时代一致）。
 */
export async function checkScriptStatic(source: string): Promise<ScriptStaticViolation[]> {
  let acorn: typeof import("acorn");
  try {
    acorn = await import("acorn");
  } catch (error) {
    return [parseErrorViolation(error)];
  }
  acornModule = acorn;
  let program: acorn.Program;
  try {
    // workflow 脚本跑在 AsyncFunction 体：顶层 return / await 合法（module 源类型给 await，
    // allowReturnOutsideFunction 给 return），不加这两项会把合法脚本误判为语法错误。
    program = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true });
  } catch (error) {
    return [parseErrorViolation(error)];
  }
  const violations: ScriptStaticViolation[] = [];
  walkAst(program, undefined, undefined, (node, parent, parentKey) => {
    collectNodeViolations(node, parent, parentKey, source, violations);
  });
  return violations;
}

const FACADE_NAME_SET: ReadonlySet<string> = new Set(WORKFLOW_FACADE_NAMES);

/**
 * 收集模式绑定标识符（ObjectPattern / ArrayPattern / RestElement / AssignmentPattern 递归展开）。
 * 只用于顶层 VariableDeclaration 的绑定名核对。
 */
function collectPatternIdentifiers(pattern: acorn.Pattern | null | undefined, out: acorn.Identifier[]): void {
  if (pattern === null || pattern === undefined) return;
  if (pattern.type === "Identifier") {
    out.push(pattern);
    return;
  }
  if (pattern.type === "ObjectPattern") {
    collectObjectPatternIdentifiers(pattern, out);
    return;
  }
  if (pattern.type === "ArrayPattern") {
    collectArrayPatternIdentifiers(pattern, out);
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    if (pattern.left.type !== "MemberExpression") collectPatternIdentifiers(pattern.left as acorn.Pattern, out);
    return;
  }
  if (pattern.type === "RestElement") {
    if (pattern.argument.type !== "MemberExpression") collectPatternIdentifiers(pattern.argument as acorn.Pattern, out);
  }
}

function collectObjectPatternIdentifiers(pattern: acorn.ObjectPattern, out: acorn.Identifier[]): void {
  for (const prop of pattern.properties) {
    if (prop.type === "RestElement") {
      collectPatternIdentifiers(prop.argument as acorn.Pattern | null | undefined, out);
      continue;
    }
    if (prop.type !== "Property") continue;
    if (prop.value.type !== "MemberExpression") collectPatternIdentifiers(prop.value as acorn.Pattern, out);
  }
}

function collectArrayPatternIdentifiers(pattern: acorn.ArrayPattern, out: acorn.Identifier[]): void {
  for (const element of pattern.elements) {
    if (element !== null && element !== undefined && element.type !== "MemberExpression") {
      collectPatternIdentifiers(element as acorn.Pattern, out);
    }
  }
}

/**
 * 顶层 facade 同名声明判定（facade_shadow）：
 * 边界严格限定为 `Program.body` 直接子级（parent.type === "Program"）的
 * VariableDeclaration（const/let/var，含解构绑定）/ FunctionDeclaration / ClassDeclaration——
 * 它们与 `new AsyncFunction(...WORKFLOW_FACADE_NAMES, body)` 的形参同处一个函数作用域，
 * const/let/class 直接抛 SyntaxError（预检放行后 worker 构造才炸），var/function 则重绑定覆盖形参。
 * 不拦的边界：
 * - 嵌套函数体、普通块 `{ ... }`、`for (const fs of ...)` 循环头、`catch (fs)` 参数都在子块作用域内，
 *   不覆盖外层形参（函数外不可见），放行；
 * - `ImportDeclaration` 绑定与 `export const fs = ...` 包装声明分别由 import_export 统一拦截，
 *   不重复产出 facade_shadow。
 */
function collectTopLevelFacadeShadow(
  node: acorn.VariableDeclaration | acorn.FunctionDeclaration | acorn.ClassDeclaration,
  source: string,
  out: ScriptStaticViolation[],
): void {
  if (node.type === "VariableDeclaration") {
    const ids: acorn.Identifier[] = [];
    for (const declarator of (node as acorn.VariableDeclaration).declarations) {
      collectPatternIdentifiers(declarator.id, ids);
    }
    for (const id of ids) {
      if (FACADE_NAME_SET.has(id.name)) out.push(violationAt("facade_shadow", id.name, id.start, source));
    }
    return;
  }
  const id = node.id;
  if (id !== null && id !== undefined && FACADE_NAME_SET.has(id.name)) {
    out.push(violationAt("facade_shadow", id.name, id.start, source));
  }
}

// ── 节点级判定 ───────────────────────────────────────────────────────────────

/** 单节点类型 → 违规收集处理器表（值 = 写 out 的纯判定）。 */
type NodeViolationCollector = (
  node: acorn.Node,
  parent: acorn.Node | undefined,
  parentKey: string | undefined,
  source: string,
  out: ScriptStaticViolation[],
) => void;

function collectExportDeclarationViolation(node: acorn.Node, source: string, out: ScriptStaticViolation[]): void {
  const label = node.type === "ExportDefaultDeclaration" ? "export default" : "export";
  out.push(violationAt("import_export", label, node.start, source));
}

function collectTopLevelOnlyViolation(
  node: acorn.Node,
  parent: acorn.Node | undefined,
  source: string,
  out: ScriptStaticViolation[],
): void {
  if (parent?.type !== "Program") return;
  collectTopLevelFacadeShadow(
    node as acorn.VariableDeclaration | acorn.FunctionDeclaration | acorn.ClassDeclaration,
    source,
    out,
  );
}

const NODE_VIOLATION_COLLECTORS: Readonly<Record<string, NodeViolationCollector>> = {
  ImportExpression: (node, _parent, _parentKey, source, out) => {
    out.push(violationAt("dynamic_import", "import()", node.start, source));
  },
  ImportDeclaration: (node, _parent, _parentKey, source, out) => {
    out.push(violationAt("import_export", `import from ${JSON.stringify((node as acorn.ImportDeclaration).source.value)}`, node.start, source));
  },
  ExportNamedDeclaration: (node, _parent, _parentKey, source, out) => collectExportDeclarationViolation(node, source, out),
  ExportDefaultDeclaration: (node, _parent, _parentKey, source, out) => collectExportDeclarationViolation(node, source, out),
  ExportAllDeclaration: (node, _parent, _parentKey, source, out) => collectExportDeclarationViolation(node, source, out),
  VariableDeclaration: (node, parent, _parentKey, source, out) => collectTopLevelOnlyViolation(node, parent, source, out),
  FunctionDeclaration: (node, parent, _parentKey, source, out) => collectTopLevelOnlyViolation(node, parent, source, out),
  ClassDeclaration: (node, parent, _parentKey, source, out) => collectTopLevelOnlyViolation(node, parent, source, out),
  NewExpression: (node, _parent, _parentKey, source, out) => {
    collectNewExpressionViolations(node as acorn.NewExpression, source, out);
  },
  CallExpression: (node, _parent, _parentKey, source, out) => {
    collectCallExpressionViolations(node as acorn.CallExpression, source, out);
  },
  MemberExpression: (node, parent, parentKey, source, out) => {
    collectMemberExpressionViolations(node as acorn.MemberExpression, parent, parentKey, source, out);
  },
  Identifier: (node, parent, parentKey, source, out) => {
    collectIdentifierViolations(node as acorn.Identifier, parent, parentKey, source, out);
  },
};

function collectNodeViolations(
  node: acorn.Node,
  parent: acorn.Node | undefined,
  parentKey: string | undefined,
  source: string,
  out: ScriptStaticViolation[],
): void {
  const collector = NODE_VIOLATION_COLLECTORS[node.type];
  if (collector !== undefined) collector(node, parent, parentKey, source, out);
}

/** `new Date(...)`：构造调用一律拦（时间来源只能是 $CTX.createdAt）。 */
function collectNewExpressionViolations(node: acorn.NewExpression, source: string, out: ScriptStaticViolation[]): void {
  const calleePath = memberPathOf(node.callee);
  if (calleePath === undefined) return;
  if (normalizeGlobalPath(calleePath) === "Date") {
    out.push(violationAt("clock_access", "new Date()", node.start, source));
  }
}

/** 裸标识符 callee：`Date()` 取当前时间；写/执行类裸调用（writeFileSync(...) / execSync(...)）。 */
function collectCallExpressionViolations(node: acorn.CallExpression, source: string, out: ScriptStaticViolation[]): void {
  const callee = node.callee;
  if (callee.type !== "Identifier") return; // 成员 callee 由 MemberExpression 规则覆盖
  if (callee.name === "Date") {
    out.push(violationAt("clock_access", "Date()", callee.start, source));
    return;
  }
  if (EFFECT_REQUIRED_BARE_CALLS.includes(callee.name)) {
    out.push(violationAt("effect_required", `${callee.name}()`, callee.start, source));
  }
}

/** 成员链：只判最外层（内层节点不重复报同一路径）；路径不可静态解析时退回根标识符禁令。 */
function collectMemberExpressionViolations(
  node: acorn.MemberExpression,
  parent: acorn.Node | undefined,
  parentKey: string | undefined,
  source: string,
  out: ScriptStaticViolation[],
): void {
  if (parent?.type === "MemberExpression" && parentKey === "object") return;
  const path = memberPathOf(node);
  if (path === undefined) {
    // 动态计算成员（process[key]）：路径不可静态解析，退回根标识符禁令（fail-visible 不放过）。
    const root = rootIdentifierOf(node);
    const rule = root === undefined ? undefined : identifierRuleOf(root);
    if (root !== undefined && rule !== undefined) {
      out.push(violationAt(rule, root, node.start, source));
    }
    return;
  }
  const normalized = normalizeGlobalPath(path);
  const rule = classifyMemberPath(normalized);
  if (rule !== undefined) out.push(violationAt(rule, normalized, node.start, source));
}

/** 裸标识符引用（`const p = process` / `require("fs")`）。 */
function collectIdentifierViolations(
  node: acorn.Identifier,
  parent: acorn.Node | undefined,
  parentKey: string | undefined,
  source: string,
  out: ScriptStaticViolation[],
): void {
  const rule = identifierRuleOf(node.name);
  if (rule === undefined) return;
  if (!isValueReferencePosition(parent, parentKey)) return;
  const api = rule === "require_access" ? `${node.name}()` : node.name;
  out.push(violationAt(rule, api, node.start, source));
}

/**
 * 标识符是否处于「值引用」位置（会被求值成全局对象/函数）。
 * 非值引用位置：非计算成员访问的属性名（`obj.process`）、对象字面量非计算键（`{ process: 1 }`）、
 * 成员链 object 位（交由成员路径规则统一判定，避免同一处报两条）。
 */
function isValueReferencePosition(parent: acorn.Node | undefined, parentKey: string | undefined): boolean {
  if (parent === undefined || parentKey === undefined) return true;
  if (parent.type === "MemberExpression") {
    const member = parent as acorn.MemberExpression;
    if (parentKey === "object") return false;
    if (parentKey === "property" && !member.computed) return false;
    return true;
  }
  if (parent.type === "Property") {
    const prop = parent as acorn.Property;
    if (parentKey === "key" && !prop.computed) return false;
  }
  return true;
}

// ── 规则判定（表驱动）───────────────────────────────────────────────────────

function identifierRuleOf(name: string): ScriptViolationRuleId | undefined {
  if (name === PROCESS_ROOT) return "process_access";
  if (REQUIRE_IDENTIFIER_NAMES.includes(name)) return "require_access";
  return undefined;
}

/** 点号路径归类（globalThis 前缀已归一化）；未命中规则表返回 undefined。 */
function classifyMemberPath(path: string): ScriptViolationRuleId | undefined {
  const segments = path.split(".");
  const root = segments[0] ?? "";
  const last = segments.length > 1 ? (segments[segments.length - 1] ?? root) : root;
  if (root === PROCESS_ROOT) return "process_access";
  if (REQUIRE_IDENTIFIER_NAMES.includes(root) || path === MODULE_REQUIRE_PATH) return "require_access";
  if (CLOCK_MEMBER_PATHS.includes(path)) return "clock_access";
  if (RANDOM_MEMBER_PATHS.includes(path)) return "random_access";
  if (root === RANDOM_CRYPTO_ROOT && RANDOM_CRYPTO_MEMBER.test(last)) return "random_access";
  if (IO_NAMESPACE_ROOTS.includes(root)) {
    if (IO_READ_ALLOWED_MEMBERS.includes(last)) return undefined; // 读类显式放行（先于写表判定）
    if (IO_WRITE_EXEC_MEMBERS.includes(last)) return "effect_required";
  }
  return undefined;
}

// ── AST 形态辅助 ─────────────────────────────────────────────────────────────

/** 成员链点号路径（`fs.promises.writeFile` / `require.resolve`）；含动态计算成员返回 undefined。 */
function memberPathOf(node: acorn.Node): string | undefined {
  if (node.type === "Identifier") return (node as acorn.Identifier).name;
  if (node.type !== "MemberExpression") return undefined;
  const member = node as acorn.MemberExpression;
  const objectPath = memberPathOf(member.object);
  if (objectPath === undefined) return undefined;
  const propertyName = memberPropertyName(member);
  if (propertyName === undefined) return undefined;
  return `${objectPath}.${propertyName}`;
}

function memberPropertyName(member: acorn.MemberExpression): string | undefined {
  if (member.computed) {
    const property = member.property;
    if (property.type === "Literal" && typeof property.value === "string") return property.value;
    return undefined;
  }
  const property = member.property;
  if (property.type === "Identifier") return property.name;
  return undefined;
}

/** 成员链根标识符（动态计算成员回退用）。 */
function rootIdentifierOf(node: acorn.Node): string | undefined {
  let current: acorn.Node = node;
  while (current.type === "MemberExpression") {
    current = (current as acorn.MemberExpression).object;
  }
  return current.type === "Identifier" ? (current as acorn.Identifier).name : undefined;
}

/** 全局别名前缀归一化（`globalThis.Date.now` → `Date.now`）。 */
function normalizeGlobalPath(path: string): string {
  return path.replace(/^(?:(?:globalThis|global|window|self)\.)+/, "");
}

// ── 位置与解析失败 ───────────────────────────────────────────────────────────

/**
 * acorn 模块槽（动态 import 的注入通道）：checkScriptStatic 每次加载成功后刷新。
 * 不是跨调用语义状态——不变量：violationAt 只在 checkScriptStatic 的同步段
 * （await import 成功之后、函数返回之前）被调用，读取点槽必非空；并发调用安全
 * （ESM import 缓存保证重复加载返回同一模块实例，槽值恒同）。非空收敛由
 * requireAcorn() 显式承载（不可达路径 fail-visible，不用非空断言）。
 */
let acornModule: typeof import("acorn") | undefined;

function requireAcorn(): typeof import("acorn") {
  if (acornModule === undefined) {
    throw new Error("acorn not loaded: violationAt must only run inside checkScriptStatic (after dynamic import)");
  }
  return acornModule;
}

function violationAt(ruleId: ScriptViolationRuleId, api: string, offset: number, source: string): ScriptStaticViolation {
  const position = requireAcorn().getLineInfo(source, offset);
  return {
    ruleId,
    line: position.line,
    column: position.column + 1,
    message: RULE_MESSAGE_BUILDERS[ruleId](api),
  };
}

/** 解析失败 → 结构化 parse_error 违规（acorn SyntaxError 自带 loc，缺省退化为 1:1）。 */
function parseErrorViolation(error: unknown): ScriptStaticViolation {
  const location = parseErrorLocation(error);
  const detail = error instanceof Error ? error.message : String(error);
  return {
    ruleId: "parse_error",
    line: location.line,
    column: location.column,
    message: `script does not parse as a workflow script body: ${detail}; scripts run as an async function body (top-level await/return are allowed) and must be valid JavaScript`,
  };
}

function parseErrorLocation(error: unknown): { line: number; column: number } {
  const loc = error !== null && typeof error === "object" ? (error as { loc?: unknown }).loc : undefined;
  if (loc !== null && typeof loc === "object") {
    const line = (loc as { line?: unknown }).line;
    const column = (loc as { column?: unknown }).column;
    if (typeof line === "number" && typeof column === "number") return { line, column: column + 1 };
  }
  return { line: 1, column: 1 };
}

// ── 通用 AST 遍历 ────────────────────────────────────────────────────────────

/** 非子节点的位置元数据键。 */
const SKIP_AST_KEYS = new Set(["type", "start", "end", "loc", "range"]);

type WalkVisitor = (node: acorn.Node, parent: acorn.Node | undefined, parentKey: string | undefined) => void;

function isAstNode(value: unknown): value is acorn.Node {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

function walkAst(node: acorn.Node, parent: acorn.Node | undefined, parentKey: string | undefined, visit: WalkVisitor): void {
  visit(node, parent, parentKey);
  for (const key of Object.keys(node)) {
    if (SKIP_AST_KEYS.has(key)) continue;
    const value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isAstNode(item)) walkAst(item, node, key, visit);
      }
    } else if (isAstNode(value)) {
      walkAst(value, node, key, visit);
    }
  }
}
