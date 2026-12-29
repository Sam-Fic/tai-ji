// src/__tests__/force-patterns-project.test.ts —— G3-1 第 1 项：扩展 CMD_ANCHOR（env /
// KEY=VAL 前缀）、project 来源合并矩阵、单文件测试运行排除谓词、项目级配置加载
// （project-config.ts）。mock 层纯函数测试；文件写入只在 mkdtemp 临时目录，afterEach 清理。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { isRecord } from "@zhushanwen/pi-ext-kit/guards";

import {
	compileForcePatterns,
	describeForceMatch,
	isSingleFileTestRun,
	matchForceBackground,
} from "../force-patterns.ts";
import { loadProjectForcePatterns, resolveProjectRoot } from "../project-config.ts";

const DEFAULT_PATTERNS = compileForcePatterns([], false);

// 从测试文件定位工作目录根 configs/base-tool-enhance.json（5 层上跳到仓库根：
// __tests__ → src → 包根 → universal → extensions → 仓库根）
const REPO_PROJECT_CONFIG_PATH = fileURLToPath(
	new URL("../../../../../../configs/base-tool-enhance.json", import.meta.url),
);

function loadRepoProjectPatterns(): string[] {
	const raw: unknown = JSON.parse(readFileSync(REPO_PROJECT_CONFIG_PATH, "utf8"));
	if (!isRecord(raw) || !Array.isArray(raw.forceBackgroundPatterns)) return [];
	return raw.forceBackgroundPatterns.filter((item): item is string => typeof item === "string");
}

let tmpRoot = "";

function makeTmpRoot(): string {
	tmpRoot = mkdtempSync(join(tmpdir(), "bte-projcfg-"));
	return tmpRoot;
}

afterEach(() => {
	if (tmpRoot !== "") rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	tmpRoot = "";
});

describe("扩展 CMD_ANCHOR：env / KEY=VAL 前缀命中内置条目", () => {
	it.each([
		["TAIJI_TEST_INTEGRATION=1 npx vitest run", "vitest"],
		["env -u TAIJI_PI_HOLDER_SOCKET pnpm test", "npm test"],
		[`NODE_OPTIONS="--max-old-space-size=4096 --trace-warnings" pnpm test`, "npm test"],
	])("%s → 内置 '%s'", (command, label) => {
		const result = matchForceBackground(command, DEFAULT_PATTERNS);
		expect(result?.source).toBe("builtin-test");
		expect(result?.label).toBe(label);
	});

	it.each([
		`node -e "console.log('npx vitest')"`,
		`echo "pnpm test"`,
		// 既有锚定语义不回归：参数文本、词中子串仍不命中
		`git commit -m "fix: npm test"`,
		"npm testing",
	])("%s 不命中（引号内文本 / 词中子串非命令位置）", (command) => {
		expect(matchForceBackground(command, DEFAULT_PATTERNS)).toBeUndefined();
	});

	it("锚定扩展不发明命中：env 前缀的普通 node 脚本仍不进内置白名单", () => {
		expect(
			matchForceBackground("env -u TAIJI_PI_HOLDER_SOCKET node scripts/quality-gates.mjs", DEFAULT_PATTERNS),
		).toBeUndefined();
	});
});

describe("项目级白名单（工作目录根 configs/base-tool-enhance.json 真实加载）", () => {
	const PROJECT_PATTERNS = compileForcePatterns([], false, loadRepoProjectPatterns());

	it("仓库配置文件存在且条目可编译（守卫：文件被清空/挪走时此断言先行失败）", () => {
		expect(loadRepoProjectPatterns().length).toBeGreaterThanOrEqual(8);
	});

	it.each([
		["node scripts/quality-gates.mjs"],
		["tsx ./scripts/test-growth-gate.mjs --base main"],
		["bash scripts/pr-pre-merge.sh --base main"],
		["python3 scripts/coverage-gate.py"],
		["node ~/.agents/skills/tree-plant/tree-plant.mjs --run r1 trunk"],
		["pnpm --filter @taiji/electron exec vitest run"],
		["npx vitest run --coverage"],
	])("%s → 命中（project 或 builtin）", (command) => {
		const result = matchForceBackground(command, PROJECT_PATTERNS);
		expect(result).toBeDefined();
		expect(["project", "builtin-test", "builtin-longrun"]).toContain(result?.source);
	});

	it("quality-gates.mjs 的命中来源为 project（该命令不在任何内置组）", () => {
		expect(matchForceBackground("node scripts/quality-gates.mjs", PROJECT_PATTERNS)?.source).toBe("project");
	});

	it("env -u 前缀同样作用于项目模式（规格锚定样例原命令）", () => {
		const result = matchForceBackground(
			"env -u TAIJI_PI_HOLDER_SOCKET node scripts/quality-gates.mjs",
			PROJECT_PATTERNS,
		);
		expect(result?.source).toBe("project");
	});

	it.each([
		["node tree-plant.mjs gates"],
		["node scripts/test-related.mjs --base main"],
	])("%s → 不命中（tree-plant 无子命令 / 未登记脚本）", (command) => {
		expect(matchForceBackground(command, PROJECT_PATTERNS)).toBeUndefined();
	});
});

describe("单文件测试运行排除（必选后置谓词，作用于合并全表）", () => {
	it.each([
		["pnpm --filter pkg run test src/foo.test.ts"],
		["pnpm --filter pkg exec vitest run --pool=threads src/foo.test.ts"],
		["npx vitest run src/foo.test.ts"],
	])("%s → 留在前台（undefined）", (command) => {
		expect(matchForceBackground(command, DEFAULT_PATTERNS)).toBeUndefined();
	});

	it.each([
		["npx vitest run"],
		["npx vitest run --coverage src/foo.test.ts"],
		["pnpm --filter @taiji/electron run test:main"],
	])("%s → 仍命中转后台", (command) => {
		expect(matchForceBackground(command, DEFAULT_PATTERNS)).toBeDefined();
	});

	it("复合命令前段放行后，后段真长驻段仍命中（过滤不终裁整条命令）", () => {
		const result = matchForceBackground("npx vitest run src/foo.test.ts | tail -f x.log", DEFAULT_PATTERNS);
		expect(result?.source).toBe("builtin-longrun");
	});
});

describe("isSingleFileTestRun 谓词", () => {
	it.each([
		["npx vitest run src/foo.test.ts", true],
		["npx vitest run src/foo.spec.tsx", true],
		["vitest run src/a.test.mjs", true],
		["npx vitest run src/b.spec.jsx", true],
		["npx vitest run --coverage src/foo.test.ts", false],
		["npx vitest run src/foo.test.ts --watch", false],
		["npx vitest run", false],
		["pnpm run test:main", false],
		["node scripts/test-related.mjs", false],
		["npx vitest run src/helper.test-utils.ts", false],
	])("%s → %s", (command, expected) => {
		expect(isSingleFileTestRun(command)).toBe(expected);
	});
});

describe("compileForcePatterns 合并矩阵（project 来源）", () => {
	it("disableBuiltin 只关闭两组内置，项目模式不受管辖", () => {
		const patterns = compileForcePatterns([], true, ["sleep \\d+"]);
		expect(matchForceBackground("npm test", patterns)).toBeUndefined();
		expect(matchForceBackground("tail -f app.log", patterns)).toBeUndefined();
		expect(matchForceBackground("sleep 9", patterns)?.source).toBe("project");
	});

	it("合并序 = 内置 → 项目 → 用户：各来源首条命中生效（互不重叠的样例命令）", () => {
		const patterns = compileForcePatterns(["zz-solo-tool\\s+go"], false, ["sleep \\d+"]);
		expect(matchForceBackground("npm test", patterns)?.source).toBe("builtin-test");
		expect(matchForceBackground("sleep 9", patterns)?.source).toBe("project");
		expect(matchForceBackground("zz-solo-tool go", patterns)?.source).toBe("user");
	});
});

describe("describeForceMatch：project 来源文案", () => {
	it("project 命中报 'project pattern <字面量>'", () => {
		const patterns = compileForcePatterns([], true, ["sleep \\d+"]);
		const match = matchForceBackground("sleep 9", patterns);
		expect(match?.source).toBe("project");
		expect(describeForceMatch(match!)).toBe(`project pattern 'sleep \\d+'`);
	});

	it("project 超长字面量截断为前 40 字符加省略号", () => {
		const long = "a".repeat(45);
		const patterns = compileForcePatterns([], true, [long]);
		const described = describeForceMatch(matchForceBackground("a".repeat(45), patterns)!);
		expect(described).toBe(`project pattern '${"a".repeat(40)}…'`);
	});
});

describe("resolveProjectRoot（mkdtemp 目录树）", () => {
	it("含 .git 文件（worktree 形态）的目录被识别为项目根", () => {
		const root = makeTmpRoot();
		writeFileSync(join(root, ".git"), "gitdir: elsewhere\n");
		expect(resolveProjectRoot(join(root, "a", "b"))).toBe(root);
	});

	it("含 .git 目录的祖先目录被识别为项目根", () => {
		const root = makeTmpRoot();
		mkdirSync(join(root, ".git"));
		expect(resolveProjectRoot(join(root, "deep"))).toBe(root);
	});

	it("pnpm-workspace.yaml 同样作为根标记", () => {
		const root = makeTmpRoot();
		writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
		expect(resolveProjectRoot(root)).toBe(root);
	});

	it("向上查找：标记在中间祖先时返回该祖先而非文件系统根方向", () => {
		const root = makeTmpRoot();
		mkdirSync(join(root, "outer"));
		writeFileSync(join(root, "outer", ".git"), "x");
		mkdirSync(join(root, "outer", "inner", "leaf"), { recursive: true });
		expect(resolveProjectRoot(join(root, "outer", "inner", "leaf"))).toBe(join(root, "outer"));
	});

	it("到文件系统根仍无标记 → undefined", () => {
		const root = makeTmpRoot();
		expect(resolveProjectRoot(root)).toBeUndefined();
	});
});

describe("loadProjectForcePatterns（项目根 configs/base-tool-enhance.json）", () => {
	function writeProjectConfig(content: string): string {
		const root = makeTmpRoot();
		// 项目根标记必须有：加载器先向上找根再读文件，无标记则直接空返回
		writeFileSync(join(root, ".git"), "x");
		mkdirSync(join(root, "configs"));
		writeFileSync(join(root, "configs", "base-tool-enhance.json"), content);
		return root;
	}

	it("项目根存在但无配置文件 → 空数组", () => {
		const root = makeTmpRoot();
		writeFileSync(join(root, ".git"), "x");
		expect(loadProjectForcePatterns(root)).toEqual([]);
	});

	it("坏 JSON → 空数组", () => {
		expect(loadProjectForcePatterns(writeProjectConfig("{ not json"))).toEqual([]);
	});

	it("forceBackgroundPatterns 非数组 → 空数组", () => {
		const root = writeProjectConfig(JSON.stringify({ forceBackgroundPatterns: "sleep \\d+" }));
		expect(loadProjectForcePatterns(root)).toEqual([]);
	});

	it("一条非法正则被丢弃，其余保留", () => {
		const root = writeProjectConfig(
			JSON.stringify({ _doc: "doc ignored", forceBackgroundPatterns: ["(unclosed", "sleep \\d+"] }),
		);
		expect(loadProjectForcePatterns(root)).toEqual(["sleep \\d+"]);
	});

	it("非字符串条目被丢弃，其余保留", () => {
		const root = writeProjectConfig(JSON.stringify({ forceBackgroundPatterns: [42, "sleep \\d+"] }));
		expect(loadProjectForcePatterns(root)).toEqual(["sleep \\d+"]);
	});

	it("嵌套量词条目被静态拒绝，其余保留", () => {
		const root = writeProjectConfig(JSON.stringify({ forceBackgroundPatterns: ["(?:\\S+\\s+)*heavy", "sleep \\d+"] }));
		expect(loadProjectForcePatterns(root)).toEqual(["sleep \\d+"]);
	});

	it("超长条目被丢弃，其余保留", () => {
		const root = writeProjectConfig(JSON.stringify({ forceBackgroundPatterns: ["a".repeat(201), "sleep \\d+"] }));
		expect(loadProjectForcePatterns(root)).toEqual(["sleep \\d+"]);
	});

	it("未知键（_doc）被忽略，不影响加载", () => {
		const root = writeProjectConfig(JSON.stringify({ _doc: "说明", forceBackgroundPatterns: ["sleep \\d+"] }));
		expect(loadProjectForcePatterns(root)).toEqual(["sleep \\d+"]);
	});

	// mtime+size 缓存（loadConfig 同款）的两条热重载回归守卫：改文件必然改变 mtime 或
	// size，第二次写入用不同字节数的内容，确定性避开同毫秒同字节的已知 limitation
	it("热重载：同路径改文件后下一次调用即生效（缓存不阻断读时刷新）", () => {
		const root = writeProjectConfig(JSON.stringify({ forceBackgroundPatterns: ["sleep \\d+"] }));
		expect(loadProjectForcePatterns(root)).toEqual(["sleep \\d+"]);
		writeFileSync(join(root, "configs", "base-tool-enhance.json"), JSON.stringify({ forceBackgroundPatterns: ["tail -f x\\.log"] }));
		expect(loadProjectForcePatterns(root)).toEqual(["tail -f x\\.log"]);
	});

	it("热重载：坏 JSON 被修复后下一次调用即生效（文件级空结果随 mtime 失效）", () => {
		const root = writeProjectConfig("{ not json");
		expect(loadProjectForcePatterns(root)).toEqual([]);
		writeFileSync(join(root, "configs", "base-tool-enhance.json"), JSON.stringify({ forceBackgroundPatterns: ["sleep \\d+"] }));
		expect(loadProjectForcePatterns(root)).toEqual(["sleep \\d+"]);
	});

	it("端到端：从嵌套 cwd 加载 → 编译 → project 来源命中", () => {
		const root = writeProjectConfig(JSON.stringify({ forceBackgroundPatterns: ["node \\S*my-gate\\.mjs\\b"] }));
		mkdirSync(join(root, "packages", "app"), { recursive: true });
		const patterns = compileForcePatterns([], false, loadProjectForcePatterns(join(root, "packages", "app")));
		const result = matchForceBackground("node scripts/my-gate.mjs --base main", patterns);
		expect(result?.source).toBe("project");
	});
});

describe("项目级模式 ⑧：带 --filter 的 exec vitest --coverage 亦命中（本仓高频形态）", () => {
	it("pnpm --filter @taiji/electron exec vitest run --coverage", () => {
		const patterns = compileForcePatterns([], false, loadRepoProjectPatterns());
		const result = matchForceBackground("pnpm --filter @taiji/electron exec vitest run --coverage", patterns);
		expect(result?.source).toBe("project");
	});

	it("单文件 + --coverage 仍转后台（覆盖率收集不是秒级运行）", () => {
		const patterns = compileForcePatterns([], false, loadRepoProjectPatterns());
		const result = matchForceBackground("pnpm --filter @taiji/electron exec vitest run --coverage src/foo.test.ts", patterns);
		expect(result?.source).toBe("project");
		// 命中的是项目白名单里覆盖 --coverage 的那条（name = 编译前正则源）
		expect(patterns.some((p) => p.name === result?.name)).toBe(true);
	});
});
