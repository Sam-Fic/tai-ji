// static-check 单测——沙箱静态检查（I3 派发前置拒绝）的零副作用文本扫描契约。
//
// 断言面 = checkScriptStaticSafety 的对外行为：
// - 三规则（local_require / dynamic_import / get_builtin_module）命中与放行形态；
// - 行号换算（1-based，跨多行源码）；
// - 第三方裸名 require 不在此拦（运行时 sandboxRequire 兜底——单文件契约防呆护栏，
//   不是 OS 级隔离，头注释裁决）；
// - 违规项聚合序 = 规则分段（local_require → dynamic_import → get_builtin_module），
//   段内按源码序（逐规则独立扫描，无跨规则重排）。

import { describe, expect, it } from "vitest";

import { checkScriptStaticSafety, type SandboxStaticViolation } from "../sandbox/static-check.ts";

const ruleIds = (violations: SandboxStaticViolation[]): string[] => violations.map((v) => v.ruleId);

describe("checkScriptStaticSafety", () => {
	it("干净 workflow 脚本 → 空违规（agent 调用 / await / 字符串拼接都放行）", () => {
		const source = [
			'phase("Review");',
			'const summary = await agent({ prompt: "review " + topic, name: "reviewer" });',
			"return { summary };",
		].join("\n");
		expect(checkScriptStaticSafety(source)).toEqual([]);
	});

	it("本地路径 require（./ ../ / 三前缀）逐条命中 local_require，消息含 spec 与运行时错误码指路", () => {
		const source = [
			'require("./helper");',
			'require("../parent/lib");',
			'require("/abs/path/mod");',
		].join("\n");
		const violations = checkScriptStaticSafety(source);
		expect(ruleIds(violations)).toEqual(["local_require", "local_require", "local_require"]);
		expect(violations.map((v) => v.line)).toEqual([1, 2, 3]);
		expect(violations[0]!.message).toContain('require("./helper")');
		expect(violations[0]!.message).toContain("sandbox_require_forbidden");
		expect(violations[2]!.message).toContain('require("/abs/path/mod")');
	});

	it("第三方 / 内建裸名 require 不拦（运行时 sandboxRequire 兜底）+ 引号外形态不误报", () => {
		expect(checkScriptStaticSafety('require("node:fs");')).toEqual([]);
		expect(checkScriptStaticSafety(`require('@scope/pkg');`)).toEqual([]);
		// 注释/字符串里提到 require 但无字面量实参 → 静态不可判，不产违规
		expect(checkScriptStaticSafety("// require(x) dynamic form; const r = require;")).toEqual([]);
	});

	it("动态 import( 任何实参形态都拦（含合法 ESM 静态 import 语句不拦——只匹配调用形态）", () => {
		expect(ruleIds(checkScriptStaticSafety('const m = await import("./x");'))).toEqual(["dynamic_import"]);
		expect(ruleIds(checkScriptStaticSafety("import(x);"))).toEqual(["dynamic_import"]);
		// 静态 import 声明（无调用括号）不在禁令内——workflow 脚本头部的 import type 等形态
		expect(checkScriptStaticSafety('import type { Foo } from "./types";')).toEqual([]);
	});

	it("process.getBuiltinModule 逃逸通道命中，容空白变体；其他 process 成员不误报", () => {
		expect(ruleIds(checkScriptStaticSafety('const fs = process.getBuiltinModule("fs");'))).toEqual(["get_builtin_module"]);
		expect(ruleIds(checkScriptStaticSafety("process . getBuiltinModule('os');"))).toEqual(["get_builtin_module"]);
		expect(checkScriptStaticSafety('process.cwd(); process.env.PATH;')).toEqual([]);
	});

	it("跨行源码行号换算：违规行号 = 1-based 实际行（CRLF 无关，按 \\n 计）", () => {
		const source = ['phase("A");', "const a = 1;", 'require("./deep/rel");', 'process.getBuiltinModule("fs");'].join("\n");
		const violations = checkScriptStaticSafety(source);
		expect(violations.map((v) => [v.ruleId, v.line])).toEqual([
			["local_require", 3],
			["get_builtin_module", 4],
		]);
	});

	it("同一行多条违规全量聚合（不短路）；聚合序 = 规则分段，段内源码序", () => {
		const source = 'const a = import("./x"); require("../y"); process.getBuiltinModule("fs");';
		const violations = checkScriptStaticSafety(source);
		expect(ruleIds(violations)).toEqual(["local_require", "dynamic_import", "get_builtin_module"]);
		expect(violations.every((v) => v.line === 1)).toBe(true);
	});

	it("重复扫描幂等（正则 lastIndex 复位）：同源两次调用结果一致，不残留状态", () => {
		const source = 'require("./x"); import("./y"); process.getBuiltinModule("fs");';
		const first = checkScriptStaticSafety(source);
		const second = checkScriptStaticSafety(source);
		expect(second).toEqual(first);
		expect(ruleIds(first)).toEqual(["local_require", "dynamic_import", "get_builtin_module"]);
	});
});
