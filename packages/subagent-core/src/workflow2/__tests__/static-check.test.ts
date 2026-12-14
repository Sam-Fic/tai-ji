import { describe, expect, it } from "vitest";
import { checkScriptStaticSafety } from "../sandbox/static-check.js";

describe("checkScriptStaticSafety（沙箱静态检查，I3 派发前置拒绝）", () => {
	it("本地相对 require 命中 local_require（./ ../ 形态）", () => {
		const src = [
			"const a = require('./helper.js');",
			"const b = require('../up/lib.js');",
		].join("\n");
		const v = checkScriptStaticSafety(src);
		expect(v.map((x) => x.ruleId)).toEqual(["local_require", "local_require"]);
		expect(v[0]?.line).toBe(1);
		expect(v[1]?.line).toBe(2);
		expect(v[0]?.message).toContain("sandbox_require_forbidden");
	});

	it("绝对路径 require 命中；第三方裸名 require 不在此拦（运行时兜底）", () => {
		const src = "const fs = require('/etc/passwd');\nconst x = require('node:os');";
		const v = checkScriptStaticSafety(src);
		expect(v).toHaveLength(1);
		expect(v[0]?.ruleId).toBe("local_require");
		expect(v[0]?.message).toContain("/etc/passwd");
	});

	it("动态 import( 任何实参形态都命中 dynamic_import", () => {
		const src = "const m = await import('./x.js');\nconst n = import(someVar);";
		const v = checkScriptStaticSafety(src);
		expect(v.map((x) => x.ruleId)).toEqual(["dynamic_import", "dynamic_import"]);
		expect(v[0]?.line).toBe(1);
	});

	it("process.getBuiltinModule 命中 get_builtin_module 逃逸通道", () => {
		const src = "const mod = process.getBuiltinModule('fs');";
		const v = checkScriptStaticSafety(src);
		expect(v).toHaveLength(1);
		expect(v[0]?.ruleId).toBe("get_builtin_module");
	});

	it("干净脚本返回空数组（含多行模板串与注释不误报）", () => {
		const src = [
			"const total = agent('worker').ask({ q: 1 });",
			"branch('alt', async () => {",
			"\treturn 'ok';",
			"});",
		].join("\n");
		expect(checkScriptStaticSafety(src)).toEqual([]);
	});

	it("多规则同源混排：全部违规一次报全且行号正确", () => {
		const src = [
			"const a = require('./a.js');",
			"const b = import('./b.js');",
			"const c = process.getBuiltinModule('os');",
		].join("\n");
		const v = checkScriptStaticSafety(src);
		expect(v.map((x) => x.ruleId)).toEqual(["local_require", "dynamic_import", "get_builtin_module"]);
		expect(v.map((x) => x.line)).toEqual([1, 2, 3]);
	});
});
