
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, readFileSync, rmSync, mkdirSync, copyFileSync, readdirSync, writeFileSync, mkdtempSync, cpSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname, resolve, sep } from "node:path";

import { PI_ENV_ADMISSION_GUARD_MARKERS } from "../lib/pi-env-admission-gate.mjs";

const REPO = process.cwd();
const STAGED = join(REPO, "apps/electron/resources/extensions/@zhushanwen");
const VERIFY_SRC = join(REPO, "scripts/verify-staged-extensions.mjs");
const ASSET_DIR_LIB_SRC = join(REPO, "scripts/lib/staged-asset-dirs.mjs");
const GATE_LIB_SRC = join(REPO, "scripts/lib/pi-env-admission-gate.mjs");


function bundleGraphText(entryPath) {
	const seen = new Set([entryPath]);
	const queue = [entryPath];
	let text = "";
	while (queue.length > 0) {
		const cur = queue.pop();
		const src = readFileSync(cur, "utf8");
		text += src;
		for (const m of src.matchAll(/["'](\.\.?\/[^"']+\.js)["']/g)) {
			const target = resolve(dirname(cur), m[1]);
			if (seen.has(target) || !existsSync(target)) continue;
			seen.add(target);
			queue.push(target);
		}
	}
	return text;
}


function stageVerifyGuardInto(root) {
	mkdirSync(join(root, "scripts/lib"), { recursive: true });
	copyFileSync(VERIFY_SRC, join(root, "scripts/verify-staged-extensions.mjs"));
	copyFileSync(ASSET_DIR_LIB_SRC, join(root, "scripts/lib/staged-asset-dirs.mjs"));
	copyFileSync(GATE_LIB_SRC, join(root, "scripts/lib/pi-env-admission-gate.mjs"));
}

describe("builtin-ext-bundle (wave:builtin-ext-bundle)", () => {
	it("TC3: bundle 自动 inline 静态 value 依赖（pi-permission 含 @zhushanwen/extension-protocol 的 runtime export）", () => {
		const idx = join(STAGED, "pi-permission/index.js");
		expect(existsSync(idx), "staged pi-permission/index.js 存在").toBe(true);
		
		
		const src = bundleGraphText(idx);
		
		
		
		
		
		expect(src, "protocol runtime value 被 inline").toMatch(/uiFormInteract|UI_FORM_MARKER/);
		
		expect(src, "无 @taiji external 残留 import").not.toMatch(/from\s+["']@taiji\//);
	});

	it("TC4: bundle 自动 inline 跨 ext workspace value import（pi-goal 含 pi-pending-notifications 的 countActiveFromEntries）", () => {
		const idx = join(STAGED, "pi-goal/index.js");
		expect(existsSync(idx)).toBe(true);
		
		const src = bundleGraphText(idx);
		
		
		
		expect(src, "countActiveFromEntries 被 inline").toMatch(/countActiveFromEntries/);
		
		expect(src, "无 pi-pending-notifications external 残留 import").not.toMatch(
			/from\s+["']@zhushanwen\/pi-pending-notifications["']/,
		);
	});

	
	function makePermissionMirror({ withWasm = false } = {}) {
		const root = mkdtempSync(join(tmpdir(), "builtin-ext-bundle-staged-"));
		stageVerifyGuardInto(root);
		mkdirSync(join(root, "packages/shared/src"), { recursive: true });
		writeFileSync(
			join(root, "packages/shared/src/mandatory-extensions.json"),
			JSON.stringify([{ name: "@zhushanwen/pi-permission", description: "fixture", tier: "feature" }]),
			"utf8",
		);
		const scoped = join(root, "staged/@zhushanwen");
		const perm = join(scoped, "pi-permission");
		mkdirSync(perm, { recursive: true });
		
		
		
		
		copyFileSync(join(STAGED, "pi-permission/index.js"), join(perm, "index.js"));
		copyFileSync(join(STAGED, "pi-permission/package.json"), join(perm, "package.json"));
		cpSync(join(STAGED, "_shared"), join(scoped, "_shared"), { recursive: true });
		if (withWasm) {
			for (const w of ["tree-sitter-bash.wasm", "web-tree-sitter.wasm"]) {
				copyFileSync(join(STAGED, "pi-permission", w), join(perm, w));
			}
			
			cpSync(join(STAGED, "pi-permission/skills"), join(perm, "skills"), { recursive: true });
		}
		const run = () =>
			spawnSync(process.execPath, [join(root, "scripts/verify-staged-extensions.mjs"), "--staged-dir", scoped], {
				encoding: "utf8",
			});
		return { run, cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) };
	}

	it("TC7: verify-staged 对残缺产物 fail-fast（pi-permission 缺 wasm → exit 1 + stderr 定位 wasm）", () => {
		
		const fx = makePermissionMirror();
		try {
			const r = fx.run();
			
			expect(r.status, "缺 wasm 时 verify-staged exit 1").toBe(1);
			
			expect(r.stderr, "失败原因定位到 wasm").toContain("tree-sitter-bash.wasm");
		} finally {
			fx.cleanup();
		}
	});

	it("TC7 正向对照: pi-permission wasm 齐备 → exit 0", () => {
		
		const fx = makePermissionMirror({ withWasm: true });
		try {
			const r = fx.run();
			expect(r.status, "wasm 齐备应通过").toBe(0);
		} finally {
			fx.cleanup();
		}
	});

	it("TC9: base-tools staged 含 bin/taiji-fg-wrap、可执行位保留、与源逐字节一致（B-1 打包断裂回归防护）", () => {
		
		
		
		const script = join(STAGED, "pi-base-tools/bin/taiji-fg-wrap");
		expect(existsSync(script), "staged bin/taiji-fg-wrap 存在").toBe(true);
		
		
		expect(statSync(script).mode & 0o111, "可执行位（any of ugo x）保留").not.toBe(0);
		
		const srcScript = join(REPO, "extensions/universal/base-tools/bin/taiji-fg-wrap");
		expect(readFileSync(script).equals(readFileSync(srcScript)), "bin/taiji-fg-wrap 与源逐字节一致").toBe(true);
		
		
		const bundleSrc = bundleGraphText(join(STAGED, "pi-base-tools/index.js"));
		expect(bundleSrc, "index.js 内联 taiji-fg-wrap 路径探测").toContain("taiji-fg-wrap");
	});

	
	it("TC10: 共享依赖不重复（subagent-core 定义全 staged 恰好一份；多引擎退役后常为单消费者内联）", () => {
		const scopedDirs = readdirSync(STAGED, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => e.name);
		const pkgIndexes = scopedDirs
			.filter((d) => d.startsWith("pi-"))
			.map((d) => join(STAGED, d, "index.js"))
			.filter((p) => existsSync(p));
		const chunkDir = join(STAGED, "_shared");
		const chunkFiles = existsSync(chunkDir)
			? readdirSync(chunkDir).filter((f) => f.endsWith(".js")).map((f) => join(chunkDir, f))
			: [];

		// 定义锚：minify + keepNames 产物的类名注册形态 `s(this,"SubagentService")`
		//（带引号字面量仅由 keepNames 名字注册产生；裸字样会被提示/日志文案干扰，
		// 实测 pi-canvas 入口含无引号裸字样但不命中本锚）
		const DEFINE_ANCHOR = '"SubagentService"';
		const definers = [...pkgIndexes, ...chunkFiles].filter((p) => readFileSync(p, "utf8").includes(DEFINE_ANCHOR));
		expect(definers.length, "subagent-core 定义在全 staged 产物恰好一份（无重复拷贝）").toBe(1);
		// 拓扑注：多引擎退役后 staged 集合里 subagent-core 仅 subagent-workflow 一个消费者，
		// esbuild 将其内联进该入口（不在 _shared chunk）——只断「定义恰好一份」，不断分块位置。
		// 跨包共享拓扑回归时，此处应补充「定义落 _shared + 消费入口 import 边 ≥2」断言。
	});

	it("TC8: bundle 拷贝 pi.skills 资源目录（M6a-04，manifest 资源拷贝分支）", () => {
		
		
		
		
		
		
		
		const swDir = join(STAGED, "pi-subagent-workflow");
		expect(existsSync(swDir), "staged pi-subagent-workflow 存在").toBe(true);

		
		const pkg = JSON.parse(readFileSync(join(swDir, "package.json"), "utf8"));
		expect(pkg.pi.extensions, "pi.extensions 改指 ./index.js").toEqual(["./index.js"]);
		expect(pkg.pi.agents, "pi.agents 声明已随 C1 迁移移除").toBeUndefined();
		expect(Array.isArray(pkg.pi.skills) && pkg.pi.skills.includes("./skills"), "pi.skills 声明保留").toBe(true);

		
		const skillsDir = join(swDir, "skills");
		expect(existsSync(skillsDir), "staged skills/ 目录已拷贝").toBe(true);
		
		const skillEntries = existsSync(skillsDir) ? readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory()) : [];
		expect(skillEntries.length, "skills/ 含 skill 子目录（拷贝了内容）").toBeGreaterThan(0);

		
		
		
		
		
		
		
		
		const wfSrcDir = join(REPO, "packages/subagent-core/workflows");
		const wfStagedDir = join(swDir, "workflows");
		expect(existsSync(wfStagedDir), "staged workflows/ 目录存在").toBe(true);
		
		function listWorkflowFiles(dir, prefix = "") {
			const out = [];
			for (const e of readdirSync(dir, { withFileTypes: true })) {
				const rel = prefix ? `${prefix}/${e.name}` : e.name;
				if (e.isDirectory()) out.push(...listWorkflowFiles(join(dir, e.name), rel));
				else out.push(rel);
			}
			return out;
		}
		const wfExcludedDirs = new Set(["project-src", "src"]);
		const wfSrcFiles = listWorkflowFiles(wfSrcDir)
			.filter((f) => !wfExcludedDirs.has(f.split("/")[0]))
			.filter((f) => !f.endsWith(".ts") && !f.endsWith(".jsfrag"))
			.sort();
		const wfStagedFiles = listWorkflowFiles(wfStagedDir).sort();
		expect(wfStagedFiles, "staged workflows 文件集合与源一致（构建期模板/源排除，与 files 排除对齐）").toEqual(wfSrcFiles);
		for (const f of wfStagedFiles) {
			const srcBuf = readFileSync(join(wfSrcDir, f));
			const stagedBuf = readFileSync(join(wfStagedDir, f));
			expect(stagedBuf.equals(srcBuf), `workflows/${f} 逐字节一致`).toBe(true);
		}
	});
});


describe("verify-staged checkManifest failure branches (M6a-09, MF-3)", () => {
	let tmpBase;
	let tmpScoped;
	let tmpPkg;

	beforeAll(() => {
		
		
		
		
		tmpBase = mkdtempSync(join(tmpdir(), "builtin-ext-bundle-verify-"));
		stageVerifyGuardInto(tmpBase);
		mkdirSync(join(tmpBase, "packages/shared/src"), { recursive: true });
		writeFileSync(
			join(tmpBase, "packages/shared/src/mandatory-extensions.json"),
			JSON.stringify([{ name: "@zhushanwen/pi-test-pkg", description: "fixture", tier: "feature" }]),
			"utf8",
		);
		tmpScoped = join(tmpBase, "staged/@zhushanwen");
		tmpPkg = join(tmpScoped, "pi-test-pkg");
		mkdirSync(tmpPkg, { recursive: true });
		
		writeFileSync(join(tmpPkg, "index.js"), "export default {};\n", "utf8");
	});

	afterAll(() => {
		rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	
	function runVerify() {
		return spawnSync(process.execPath, [join(tmpBase, "scripts/verify-staged-extensions.mjs"), "--staged-dir", tmpScoped], {
			encoding: "utf8",
		});
	}

	it("缺 package.json → exit 1 + stderr 定位缺 manifest", () => {
		
		rmSync(join(tmpPkg, "package.json"), { force: true });
		
		const r = runVerify();
		expect(r.status, "checkManifest 应报「缺 package.json」").toBe(1);
		expect(r.stderr, "失败原因定位到缺 package.json（非 SSOT 假绿）").toContain("缺 package.json");
	});

	it("package.json JSON 损坏 → exit 1 + stderr 定位解析失败", () => {
		writeFileSync(join(tmpPkg, "package.json"), "{ not valid json,,,", "utf8");
		const r = runVerify();
		expect(r.status, "checkManifest 应报「package.json 解析失败」").toBe(1);
		expect(r.stderr, "失败原因定位到解析失败").toContain("package.json 解析失败");
	});

	it("缺 pi.extensions 声明 → exit 1 + stderr 定位缺声明", () => {
		writeFileSync(
			join(tmpPkg, "package.json"),
			JSON.stringify({ name: "pi-test-pkg" }),
			"utf8",
		);
		const r = runVerify();
		expect(r.status, "checkManifest 应报「缺 pi.extensions 声明」").toBe(1);
		expect(r.stderr, "失败原因定位到缺 pi.extensions 声明").toContain("缺 pi.extensions 声明");
	});

	it("pi.extensions 引用不存在的文件 → exit 1 + stderr 定位引用缺失", () => {
		writeFileSync(
			join(tmpPkg, "package.json"),
			JSON.stringify({ name: "pi-test-pkg", pi: { extensions: ["./nonexistent.js"] } }),
			"utf8",
		);
		const r = runVerify();
		expect(r.status, "checkManifest 应报「pi.extensions 引用文件缺失」").toBe(1);
		expect(r.stderr, "失败原因定位到引用文件缺失").toContain("pi.extensions 引用文件缺失");
	});

	it("pi.{agents,skills,workflows} 资源引用缺失 → exit 1 + stderr 定位资源缺失", () => {
		
		writeFileSync(
			join(tmpPkg, "package.json"),
			JSON.stringify({
				name: "pi-test-pkg",
				pi: { extensions: ["./index.js"], agents: ["./agents"] },
			}),
			"utf8",
		);
		const r = runVerify();
		expect(r.status, "checkManifest 应报「pi.agents 引用缺失」").toBe(1);
		expect(r.stderr, "失败原因定位到 pi.agents 引用缺失").toContain("pi.agents 引用缺失");
	});

	it("pi.extensions 含非字符串项 → exit 1 + stderr 定位非字符串项", () => {
		writeFileSync(
			join(tmpPkg, "package.json"),
			JSON.stringify({ name: "pi-test-pkg", pi: { extensions: [{ bad: "object" }] } }),
			"utf8",
		);
		const r = runVerify();
		expect(r.status, "checkManifest 应报「pi.extensions 含非字符串项」").toBe(1);
		expect(r.stderr, "失败原因定位到非字符串项").toContain("pi.extensions 含非字符串项");
	});

	it("合法 manifest → exit 0（正向对照：mirror fixture 无系统性误红）", () => {
		writeFileSync(
			join(tmpPkg, "package.json"),
			JSON.stringify({ name: "pi-test-pkg", pi: { extensions: ["./index.js"] } }),
			"utf8",
		);
		const r = runVerify();
		expect(r.status, "合法 manifest 应通过（SSOT fixture 与 staged 同集、manifest 自洽）").toBe(0);
	});
});


describe("verify-staged per-package asset dirs (MF-1-6)", () => {
	
	function makeMirror({ planTemplates, baseToolBin = "nonempty" } = {}) {
		const root = mkdtempSync(join(tmpdir(), "verify-staged-assets-"));
		stageVerifyGuardInto(root);
		
		mkdirSync(join(root, "packages/shared/src"), { recursive: true });
		writeFileSync(
			join(root, "packages/shared/src/mandatory-extensions.json"),
			JSON.stringify([
				{ name: "@zhushanwen/pi-goal", description: "fixture", tier: "feature" },
				{ name: "@zhushanwen/pi-smart-context", description: "fixture", tier: "feature" },
				{ name: "@zhushanwen/pi-base-tools", description: "fixture", tier: "feature" },
			]),
			"utf8",
		);
		const scoped = join(root, "staged/@zhushanwen");
		for (const pkgDirName of ["pi-goal", "pi-smart-context", "pi-base-tools"]) {
			const pkgDir = join(scoped, pkgDirName);
			mkdirSync(pkgDir, { recursive: true });
			writeFileSync(join(pkgDir, "index.js"), "export default {};\n", "utf8");
			writeFileSync(
				join(pkgDir, "package.json"),
				JSON.stringify({ name: `@zhushanwen/${pkgDirName}`, pi: { extensions: ["./index.js"] } }),
				"utf8",
			);
		}
		if (planTemplates === "empty") {
			mkdirSync(join(scoped, "pi-goal/templates"));
		} else if (planTemplates === "nonempty") {
			mkdirSync(join(scoped, "pi-goal/templates"));
			writeFileSync(join(scoped, "pi-goal/templates/feature-plan.md"), "# plan\n", "utf8");
		}
		if (baseToolBin === "empty") {
			mkdirSync(join(scoped, "pi-base-tools/bin"));
		} else if (baseToolBin === "nonempty") {
			mkdirSync(join(scoped, "pi-base-tools/bin"));
			writeFileSync(join(scoped, "pi-base-tools/bin/taiji-fg-wrap"), "#!/usr/bin/env bash\n", "utf8");
		}
		const run = () =>
			spawnSync(
				process.execPath,
				[join(root, "scripts/verify-staged-extensions.mjs"), "--staged-dir", scoped],
				{ encoding: "utf8" },
			);
		return { run, cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) };
	}

	it("pi-goal 缺 templates/ → exit 1 + stderr 定位 templates（缺失形态）", () => {
		const fx = makeMirror();
		try {
			const r = fx.run();
			expect(r.status, "缺 templates/ 必须 fail-fast").toBe(1);
			expect(r.stderr, "失败原因定位到 templates（非 SSOT/manifest 假绿）").toContain("templates");
		} finally {
			fx.cleanup();
		}
	});

	it("pi-goal templates/ 空目录 → exit 1 + stderr 定位 templates（空与缺失同罪）", () => {
		const fx = makeMirror({ planTemplates: "empty" });
		try {
			const r = fx.run();
			expect(r.status, "空 templates/ 必须 fail-fast").toBe(1);
			expect(r.stderr, "失败原因定位到 templates").toContain("templates");
		} finally {
			fx.cleanup();
		}
	});

	it("pi-goal templates/ 非空 → exit 0（正向对照：资产齐备不误报）", () => {
		const fx = makeMirror({ planTemplates: "nonempty" });
		try {
			const r = fx.run();
			expect(r.status, "资产齐备应通过").toBe(0);
		} finally {
			fx.cleanup();
		}
	});

	it("pi-base-tools 缺 bin/ → exit 1 + stderr 定位 bin（B-1：打包版前台命令 exit 127 的断裂形态）", () => {
		const fx = makeMirror({ planTemplates: "nonempty", baseToolBin: "missing" });
		try {
			const r = fx.run();
			expect(r.status, "缺 bin/ 必须 fail-fast").toBe(1);
			expect(r.stderr, "失败原因定位到 bin（非 SSOT/manifest 假绿）").toContain("bin");
		} finally {
			fx.cleanup();
		}
	});

	it("pi-base-tools bin/ 空目录 → exit 1 + stderr 定位 bin（空与缺失同罪）", () => {
		const fx = makeMirror({ planTemplates: "nonempty", baseToolBin: "empty" });
		try {
			const r = fx.run();
			expect(r.status, "空 bin/ 必须 fail-fast").toBe(1);
			expect(r.stderr, "失败原因定位到 bin").toContain("bin");
		} finally {
			fx.cleanup();
		}
	});
});


describe("verify-staged C-ext-31 pi-env admission gate", () => {
	
	function makeGateMirror({ marker = false } = {}) {
		const root = mkdtempSync(join(tmpdir(), "verify-staged-gate-"));
		stageVerifyGuardInto(root);
		mkdirSync(join(root, "packages/shared/src"), { recursive: true });
		writeFileSync(
			join(root, "packages/shared/src/mandatory-extensions.json"),
			JSON.stringify([
				{ name: "@zhushanwen/pi-goal", description: "fixture", tier: "feature" },
				{ name: "@zhushanwen/pi-ask-user", description: "fixture", tier: "feature" },
			]),
			"utf8",
		);
		
		const planted = (tag) =>
			`export default {};\n${PI_ENV_ADMISSION_GUARD_MARKERS.map((m) => `throw new Error(${JSON.stringify(`${m}: ${tag}`)});`).join("\n")}\n`;
		const scoped = join(root, "staged/@zhushanwen");
		for (const pkgDirName of ["pi-goal", "pi-ask-user"]) {
			const pkgDir = join(scoped, pkgDirName);
			mkdirSync(pkgDir, { recursive: true });
			writeFileSync(
				join(pkgDir, "index.js"),
				marker && pkgDirName === "pi-ask-user" ? planted("planted") : "export default {};\n",
				"utf8",
			);
			writeFileSync(
				join(pkgDir, "package.json"),
				JSON.stringify({ name: `@zhushanwen/${pkgDirName}`, pi: { extensions: ["./index.js"] } }),
				"utf8",
			);
		}
		
		
		mkdirSync(join(scoped, "pi-goal/templates"), { recursive: true });
		writeFileSync(join(scoped, "pi-goal/templates/feature-plan.md"), "# plan\n", "utf8");
		const run = (extraArgs = []) =>
			spawnSync(
				process.execPath,
				[join(root, "scripts/verify-staged-extensions.mjs"), "--staged-dir", scoped, ...extraArgs],
				{ encoding: "utf8" },
			);
		return {
			run,
			cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }),
		};
	}

	it("扩展 bundle 植入禁入标记 → exit 1 + stderr 定位包名与 C-ext-31 恢复动作", () => {
		const fx = makeGateMirror({ marker: true });
		try {
			const r = fx.run();
			expect(r.status, "C-ext-31 门禁必须 fail-fast（打包态 subagent 全灭事故形态）").toBe(1);
			expect(r.stderr, "违规 bundle 定位到植入包").toContain("pi-ask-user");
			expect(r.stderr, "错误消息含约束编号 C-ext-31").toContain("C-ext-31");
			expect(r.stderr, "错误消息含恢复动作锚点（resolveSessionStoreBase）").toContain(
				"resolveSessionStoreBase",
			);
		} finally {
			fx.cleanup();
		}
	});

	it("干净 bundle → exit 0（正向对照：门禁不误拦合法产物）", () => {
		const fx = makeGateMirror();
		try {
			const r = fx.run();
			expect(r.status, "无标记应通过").toBe(0);
		} finally {
			fx.cleanup();
		}
	});

});


describe("C-ext-31 gate wiring lock (bundle-extensions.mjs)", () => {
	it("门禁断言位于 main() 内 staging 完成后（扫 STAGED_ROOT，单源 import）", () => {
		const bundleSrc = readFileSync(join(REPO, "scripts/bundle-extensions.mjs"), "utf8");
		expect(bundleSrc, "bundle 侧 import 门禁单一实现").toContain(
			'from "./lib/pi-env-admission-gate.mjs"',
		);
		expect(bundleSrc, "门禁扫描面 = staged 根（engines staging 已随多引擎退役移除）").toMatch(
			/collectPiEnvAdmissionGuardViolations\(\[STAGED_ROOT\]\)/,
		);
		expect(bundleSrc, "门禁调用在 main() 内（staging 全部完成后兜底）").toMatch(
			/await bundleQuotaWatchCli\(\);[\s\S]*assertNoPiEnvAdmissionGuard\(/,
		);
	});
});


describe("staged asset dirs single-source registry (MF-1-17)", () => {
	it("两脚本均消费共享登记表且不再各持字面量表", () => {
		const bundleSrc = readFileSync(join(REPO, "scripts/bundle-extensions.mjs"), "utf8");
		const verifySrc = readFileSync(join(REPO, "scripts/verify-staged-extensions.mjs"), "utf8");

		expect(bundleSrc, "bundle 侧 import 共享登记表").toContain('from "./lib/staged-asset-dirs.mjs"');
		expect(bundleSrc, "bundle 侧不得另持 TEMPLATES_DIR_PACKAGES 字面量 Set").not.toMatch(
			/TEMPLATES_DIR_PACKAGES\s*=\s*new Set/,
		);
		expect(verifySrc, "verify 侧 import 共享登记表").toContain('from "./lib/staged-asset-dirs.mjs"');
		expect(verifySrc, "verify 侧不得另持 PACKAGE_ASSET_DIRS 字面量表").not.toMatch(/const PACKAGE_ASSET_DIRS\s*=\s*\{/);

		const libSrc = readFileSync(join(REPO, "scripts/lib/staged-asset-dirs.mjs"), "utf8");
		const tableBody = libSrc.match(/export const PACKAGE_ASSET_DIRS = \{([\s\S]*?)\n\};/)?.[1] ?? "";
		const shorts = [...tableBody.matchAll(/^\t(\S+):/gm)].map((m) => m[1]);
		expect(shorts.length, "登记表条目非空（空表 = bundle 不拷 + verify 不查的双侧失明）").toBeGreaterThan(0);
	});
});
