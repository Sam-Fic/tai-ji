/**
 * 沙箱静态检查（workflow-redesign trunk，I3 派发前置拒绝）。
 *
 * 派发 / resume 前对脚本源码做零副作用文本扫描：
 * - 本地相对 / 绝对路径 require(...)（`./` `../` `/` 开头字符串实参）
 * - 动态 import(...)
 * - process.getBuiltinModule
 * 命中任一 → 返回违规项（调用方同步拒绝，不创建 journal、不登记 pending）。
 * 第三方裸名 require 不在此拦（运行时 sandboxRequire 同步抛 sandbox_require_forbidden
 * 兜底）；本检查是「单文件契约」的防呆护栏，非 OS 级隔离（design.md 非功能设计）。
 */

export type SandboxStaticViolation = {
	ruleId: "local_require" | "dynamic_import" | "get_builtin_module";
	line: number;
	message: string;
}

/** 匹配 require("...") / require('...') 字面量实参（静态可判形态）。 */
const REQUIRE_LITERAL = /\brequire\s*\(\s*(['"])([^'"]*)\1/g;
/** 动态 import( 调用（任何实参形态——沙箱内禁动态加载）。 */
const DYNAMIC_IMPORT = /\bimport\s*\(/g;
/** process.getBuiltinModule 逃逸通道。 */
const GET_BUILTIN_MODULE = /process\s*\.\s*getBuiltinModule\b/g;
/** LF 字符码（换行计数）。 */
const CHAR_CODE_LF = 10;

/** 行号换算（1-based）。 */
function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (source.charCodeAt(i) === CHAR_CODE_LF) line++;
  }
  return line;
}

/** 本地相对 / 绝对路径判定。 */
function isLocalSpec(spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/");
}

/**
 * 静态检查入口：返回全部违规项（空数组 = 通过）。纯文本扫描，零副作用零求值。
 */
export function checkScriptStaticSafety(source: string): SandboxStaticViolation[] {
  const violations: SandboxStaticViolation[] = [];

  REQUIRE_LITERAL.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = REQUIRE_LITERAL.exec(source)) !== null) {
    const spec = m[2];
    if (isLocalSpec(spec)) {
      violations.push({
        ruleId: "local_require",
        line: lineAt(source, m.index),
        message: `local require("${spec}") is not allowed in single-file workflow scripts (sandbox_require_forbidden at runtime); inline the dependency instead`,
      });
    }
  }

  DYNAMIC_IMPORT.lastIndex = 0;
  while ((m = DYNAMIC_IMPORT.exec(source)) !== null) {
    violations.push({
      ruleId: "dynamic_import",
      line: lineAt(source, m.index),
      message: "dynamic import() is not allowed in workflow scripts (sandbox forbids module loading escape)",
    });
  }

  GET_BUILTIN_MODULE.lastIndex = 0;
  while ((m = GET_BUILTIN_MODULE.exec(source)) !== null) {
    violations.push({
      ruleId: "get_builtin_module",
      line: lineAt(source, m.index),
      message: "process.getBuiltinModule is not allowed in workflow scripts (sandbox require escape channel)",
    });
  }

  return violations;
}
