#!/usr/bin/env node
/**
 * bundle-extensions.mjs — 用 esbuild 把 builtin pi extension（数量以
 * packages/shared/src/mandatory-extensions.json SSOT 为准，不写死计数）bundle 到
 * staged 根，解决 prepare-builtin-extensions.sh 旧机制的根本缺陷。
 *
 * 旧机制（"拷源码 + 人工声明 PKG_DEPS + 从根 node_modules 拷依赖"）的两个根因：
 *  1. workspace 包（@taiji/*、@zhushanwen/*）不在根 node_modules（pnpm hoisted），
 *     copy_dep 从根 node_modules 拷不到 → staged 缺依赖 → pi 加载报 Cannot find module。
 *  2. PKG_DEPS 人工维护，与 package.json 无机械同步，新增 value import 漏声明即断链。
 *
 * 新机制：esbuild 在构建期静态分析 import，把所有可 inline 的 value 依赖打进产物。
 * 只有 pi 运行时 virtualModules 标 external（pi 进程注入，无需 staged 自带）。
 * 从结构上消除上述两个根因，并兑现 G3（新增静态 value 依赖不改脚本）。
 *
 * 共享 chunk（2026-11-03 冷启动优化）：全部扩展入口走**一次 build 多 entry +
 * splitting:true**（ESM only），被多个扩展共同引用的依赖（@zhushanwen/* 共享库，
 * 含 subagent-core 等大库）由 esbuild 自动提取为 _shared/chunk-<hash>.js，不再
 * 逐包重复内联——21 包曾把同一份 subagent-core 内联 4+ 次（index.js 合计 6.0MB，
 * prod 冷缓存首开 3478ms 的主构成）。运行时收益依据（toy 实验已证）：pi loader 的
 * jiti moduleCache:false 只作用于扩展入口（reload 重读入口），入口相对 import 的
 * chunk 仍走 Node 模块缓存——同进程共享模块只加载/执行一次。npm 发布形态不受影响
 * （npm 发 src/ 源码，splitting 只作用于 Electron staged）。
 *
 * 产物（apps/electron/resources/extensions/@zhushanwen/<pkg>/）：
 *  - index.js + index.js.map（本扩展独有代码 + import "../_shared/chunk-<hash>.js"）
 *  - _shared/chunk-<hash>.js（跨扩展共享依赖，一次构建全局去重）
 *  - package.json（pi.extensions 改指 ./index.js；源码 package.json 不动）
 *  - permission 额外含 tree-sitter-bash.wasm + web-tree-sitter.wasm（手动拷贝，与 index.js 同目录）
 *  - subagent-workflow 额外含 workflows/ + agents/
 *    （内置 workflow 脚本与内置 10 角色资产，u1-staged 起源在 packages/subagent-core/，
 *    见下方 WORKFLOW_DIR_PACKAGES / AGENTS_DIR_PACKAGES 常量注释）
 *  - plan 额外含 templates/（内置计划模板 .md，<available-plans> 清单注入与
 *    select-template 数据源，登记与缺失后果见 scripts/lib/staged-asset-dirs.mjs
 *    登记表注释）
 *  - base-tool-enhance 额外含 bin/（前台空闲转后台包装脚本 taiji-fg-wrap，可执行位
 *    随拷贝保留，登记与缺失后果见同一登记表注释）
 *
 * external 边界权威源：pi binary virtualModules 实测（真机加载探针：pi -ne --mode rpc
 * + --extension 探针顶层裸 import typebox / typebox/value 并以 Type.Object +
 * Value.Check 实际消费，注入缺失即扩展加载失败）。当前锚定 pi 1.0.0（2026-12-05
 * 重验全绿，与实装 dist core/extensions/virtual-modules.js 在册全集一致）。
 * 裸 typebox 消费方（extension-protocol contracts 经共享 chunk 内联进 staged 产物）
 * staged 树不自带、完全依赖 pi 进程注入——pi 升级后必须重跑同型探针再更新本锚。
 *  - @earendil-works/*（pi-coding-agent / pi-ai / pi-tui / pi-agent-core 等）
 *  - @mariozechner/*（旧名别名）
 *  - typebox / @sinclair/typebox（pi binary 内提供；virtualModules 全集另含
 *    typebox/compile 与 @sinclair/typebox 同路径 /compile /value 别名）
 *  - undici（非 virtualModules——由宿主解析器分流：Node → node_modules npm 副本；
 *    Bun（打包版 pi）→ 二进制内置副本 builtin://thirdparty/undici。动机：内联 npm
 *    undici 副本在 Bun 兼容层下 fetch 读 chunked 流式响应体永不产块，2026-10-22
 *    事故，仅 network-proxy 消费，见该包 dispatcher.ts 头注副本策略段）
 * 其余（@zhushanwen/extension-protocol、@zhushanwen/pi-* workspace value dep、
 * web-tree-sitter、ajv、croner 等）全部 inline。
 *
 * Usage: node scripts/bundle-extensions.mjs
 */
import { build } from "esbuild";
import { readFile, writeFile, copyFile, cp, mkdir, stat, rm, chmod, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
// staged 特殊资产目录单一登记表（MF-1-17）：与 verify-staged-extensions.mjs 共读，
// 契约与条目动机见该模块注释——本脚本不得另持字面量表
import { PACKAGE_ASSET_DIRS } from "./lib/staged-asset-dirs.mjs";
// C-ext-31 门禁（pi 子树 bundle 禁含 C-proc-26 准入检查代码），单一实现
import {
	assertNoPiEnvAdmissionGuard,
	collectPiEnvAdmissionGuardViolations,
	findPiEnvAdmissionGuardMarker,
} from "./lib/pi-env-admission-gate.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** builtin 包清单 SSOT：packages/shared/src/mandatory-extensions.json */
const BUILTIN_PACKAGES = JSON.parse(
	await readFile(join(REPO_ROOT, "packages/shared/src/mandatory-extensions.json"), "utf8"),
);

const EXTENSIONS_DIR = join(REPO_ROOT, "extensions");
const STAGED_ROOT = join(REPO_ROOT, "apps/electron/resources/extensions/@zhushanwen");
/**
 * 跨扩展共享 chunk 输出目录（相对 STAGED_ROOT）：esbuild splitting 的 chunkNames
 * 前缀。独立于任何 pi-* 包目录——verify-staged-extensions.mjs 的 SSOT 集合断言只
 * 枚举 pi-* 前缀目录（listStagedPackageDirs），chunk 目录不会被误当包校验；
 * electron-builder extraResources 对 resources/extensions 按目录通配（递归全量）
 * 拷贝，chunk 随目录自然入包，无需单独登记。
 */
const SHARED_CHUNK_DIR = "_shared";
/** 引擎包 staged 根（W9，设计 §3.7 Electron 打包态：apps/electron/resources/engines/<id>/）。 */
const ENGINES_STAGED_ROOT = join(REPO_ROOT, "apps/electron/resources/engines");
/** 引擎包源码目录前缀（packages/ 下，设计 §3.7「引擎包落位 packages/」）。 */
const PACKAGES_DIR = join(REPO_ROOT, "packages");

/**
 * pi 运行时 virtualModules — external（pi 进程注入，staged 不自带）。
 * typebox / @sinclair/typebox 加 /* 后缀确保子路径（typebox/value 等）也 external。
 */
const EXTERNAL = [
	"@earendil-works/*",
	"@mariozechner/*",
	"typebox",
	"typebox/*",
	"@sinclair/typebox",
	"@sinclair/typebox/*",
	// W9 边界（设计 §3.7 external 边界加引擎包）：引擎 CLI 包是「被 spawn 的独立进程」，
	// 不是可链接库——extension bundle 静态 import 它们属打包配置回归，external 化使
	// 任何误 import 在 staged 运行期报 Cannot find module（fail-fast）而非静默内联。
	"@zhushanwen/pi-subagent-cli",
	"@zhushanwen/zcode-subagent-cli",
	// undici 按宿主运行时解析（不内联）：内联 npm undici 7.28.0 副本曾在打包版 pi
	// （Bun）下 fetch 读 chunked 流式响应体永不产块（2026-10-22 事故，LLM SSE 请求
	// 挂死 20 分钟）。external 后 Node 宿主解析 node_modules npm 副本、Bun 宿主解析
	// 二进制内置副本（探针指纹实测：49 导出、无 Socks5ProxyAgent、fetch + ProxyAgent
	// + Agent(family:4) 流式均正常）。消费方 network-proxy 的能力差异处理见其
	// dispatcher.ts 头注副本策略段。
	"undici",
];

/** 包名 @zhushanwen/pi-<x> → 源码目录 extensions/<group>/<x>/（group = taiji | universal，见 docs/extensions/extension-conventions.md 分组约定） */
function srcDirFor(pkgName) {
	const short = pkgName.replace(/^@zhushanwen\/pi-/, "");
	for (const group of ["taiji", "universal"]) {
		const dir = join(EXTENSIONS_DIR, group, short);
		if (existsSync(dir)) return dir;
	}
	throw new Error(
		`source dir not found for ${pkgName}: tried extensions/{taiji,universal}/${short}`,
	);
}

function fmtSize(bytes) {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}kb`;
	return `${(bytes / (1024 * 1024)).toFixed(2)}mb`;
}

/**
 * pi manifest 资源字段（agents/skills/workflows）：声明引用非 JS bundle 内容
 * （agent .md / skill / workflow .js），必须随 bundle 整体拷贝。
 * 缺失后果（M6a-04）：staged 目录不是 resource-discovery 扫描源，migrate 移除 npm 记录后
 * 新装用户不再有 npm 副本——不拷则 subagent-workflow 的内置 agents/skills 对新装用户整体消失。
 */
const MANIFEST_RESOURCE_FIELDS = ["agents", "skills", "workflows"];

/**
 * permission 的 2 个 wasm：从 node_modules 拷到 staged 与 index.js 同目录。
 * loader.ts 的 resolveWasmPaths() 双模式 bundle 分支用 fileURLToPath(import.meta.url)
 * 定位 index.js 目录后，在同目录查这 2 个 wasm 文件名。
 */
const PERMISSION_WASM = [
	["tree-sitter-bash/tree-sitter-bash.wasm", "tree-sitter-bash.wasm"],
	["web-tree-sitter/web-tree-sitter.wasm", "web-tree-sitter.wasm"],
];

/**
 * subagent-workflow 的内置 workflow 脚本资产（u1-staged，设计 D1）：随 subagent-core
 * 包抽离（u1-move）物理迁至 packages/subagent-core/workflows/（内置四件 chain/
 * parallel/map-reduce/scatter-gather + review-fix-loop 双件 + _shared/），E 包源码目录
 * 不再持有 workflows/。源路径因此改指 C 包——pi manifest 的 workflows 字段从不参与
 * 本拷贝（E 的 pi 字段迁移前后均只有 extensions/skills/agents，MANIFEST_RESOURCE_FIELDS
 * 循环对 workflows 不触发；也不给 E 补该声明：E 的 npm 发布范围已不含 workflows/，加了
 * 会让 standalone pi 用户经 resource-discovery manifest 模式命中「声明路径不存在 →
 * 整包失败占位」，npm 安装形态的 workflow 发现已由 C 作为 E 的传递依赖 + C 包约定
 * 目录成立）。staged 布局无 node_modules 解析范围，整目录复制后 worker 的
 * workerData.scriptPath 目录锚定（require(dirname(scriptPath) + "/...-utils.cjs")，
 * 不经 node_modules）即成立——D1 既验证模式。
 *
 * V1-④ staged 布局双形态探针（可复现命令，重跑 bundle 后在仓库根执行）：
 *
 * ① 正向（真实 scriptPath 注入 → utils 解析成功；「未知参数」报错 = utils 已解构、
 *    白名单校验已执行，且脚本在编排段之前 fail 退出不会真跑 agent）：
 *   node -e '
 *     const fs = require("fs"), path = require("path");
 *     const p = "apps/electron/resources/extensions/@zhushanwen/pi-subagent-workflow/workflows/review-fix-loop.js";
 *     const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
 *     const runner = new AsyncFunction("workerData", "$ARGS", "require", "log", fs.readFileSync(p, "utf8") + "\n");
 *     runner({ scriptPath: path.resolve(p) }, { definitelyNotAValidKey: true }, require, () => {})
 *       .catch((e) => { console.error(e.message); process.exit(1); });
 *   '
 *   期望 stderr 含「未知参数: definitelyNotAValidKey」且不含 core_module_load_failed。
 *
 * ② 负向（scriptPath 缺席 → fail-fast core_module_load_failed，不再 cwd 静默回退；
 *    cwd 侧预置植入版依赖，标记出现即证明回退仍在）：
 *   REPO=$(git rev-parse --show-toplevel); d=$(mktemp -d) && mkdir -p "$d/_shared" \
 *     && echo 'throw new Error("PLANTED-CWD-UTILS-LOADED");' > "$d/review-fix-loop-utils.cjs" \
 *     && echo 'throw new Error("PLANTED-CWD-UTILS-LOADED");' > "$d/_shared/agent-refs.cjs" \
 *     && node -e '
 *     const fs = require("fs");
 *     const p = process.argv[1] + "/apps/electron/resources/extensions/@zhushanwen/pi-subagent-workflow/workflows/review-fix-loop.js";
 *     const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
 *     const runner = new AsyncFunction("workerData", "$ARGS", "require", "log", fs.readFileSync(p, "utf8") + "\n");
 *     runner(undefined, { targetType: "file", target: "probe" }, require, () => {})
 *       .catch((e) => { console.error(e.message); process.exit(1); });
 *   ' "$REPO"; echo "exit=$?"
 *   期望非零退出、stderr 含 core_module_load_failed（并指出 workerData/WorkerHost
 *   注入点）、不含 PLANTED-CWD-UTILS-LOADED。
 *   语义与 packages/subagent-core/src/orchestration/__tests__/
 *   review-fix-loop-scriptpath-failfast.test.ts 的既有探针族同构，对象换成 staged 副本。
 */
/** 守望 CLI 源码入口与 staged 产物名（SSOT = 扩展包内 quota-watch-constants.ts 的
 * QUOTA_WATCH_CLI_FILENAME——脚本侧不 import TS，产物文件名字面量三处登记：TS 常量 +
 * 本脚本 QUOTA_WATCH_CLI_OUTFILE + verify-staged-extensions.mjs EXTENSION_CLI_PRODUCTS。
 * 本构建与 verify-staged 的成对校验只拦「mjs 两侧登记的产物文件在 staged 存在」，TS 侧
 * 改值不会在此变红——三处一致性由 quota-watch-protocol-parity.test.ts ④ 源文本对拍
 * 拦截，改任一处须三处同 commit 同步）。 */
const QUOTA_WATCH_CLI_ENTRY = join(
	REPO_ROOT,
	"extensions",
	"universal",
	"provider-aggregation",
	"src",
	"quota-watch",
	"cli",
	"cli-main.ts",
);
const QUOTA_WATCH_CLI_OUTFILE = join(STAGED_ROOT, "pi-provider-aggregation", "quota-watch-cli.js");
/** runtime fetcher 基线配置（扩展 assets 副本的漂移对拍源）。 */
const RUNTIME_BASELINE_FETCHERS_JSON = join(REPO_ROOT, "packages", "runtime", "src", "services", "quota-providers", "baseline-fetchers.json");
const EXTENSION_BASELINE_FETCHERS_JSON = join(REPO_ROOT, "extensions", "universal", "provider-aggregation", "assets", "quota-fetchers-baseline.json");

const SUBAGENT_CORE_WORKFLOWS_DIR = join(REPO_ROOT, "packages", "subagent-core", "workflows");
const WORKFLOW_DIR_PACKAGES = new Set(["subagent-workflow"]);

/**
 * subagent-workflow 的内置 agents/ 资产（2026-10-03 B′ 修复）：core 包内 10 个内置角色
 * .md 拷到 staged **扩展包目录下**，与 workflows/ 并列。
 *
 * 为何需要：打包态扩展是 esbuild 自包含 bundle、staged 无 node_modules ⇒
 * `pi-host.corePackageNpmRoot()` 的 `require.resolve` 锚点必败。修复走"回退到 staged
 * scope 根作 npm 槽根"（`stagedScopeRootFromModuleUrl`）——npm 槽语义下
 * `<scope>/<pkg>/{agents,workflows}` 走约定目录扫描；因此**这两个目录必须实际存在于
 * staged 包目录内**（同目录形态在 dev/npm 形态本来也由约定扫描命中，三形态对齐）。
 * 缺失后果：打包版 `<available_subagents>` 缺失 10 内置角色、`<available_workflows>`
 * 缺失 7 内置模板（`subagents` 批量工具报 'Built-in workflow batch is not available'）。
 * 落点约束：**不得**把 node_modules 形态引进来（electron-builder 内建丢弃相对路径恰为
 * `node_modules` 的目录，见 `app-builder-lib/out/util/filter.js:43`）。
 */
const SUBAGENT_CORE_AGENTS_DIR = join(REPO_ROOT, "packages", "subagent-core", "agents");
const AGENTS_DIR_PACKAGES = new Set(["subagent-workflow"]);

// 内置 agents 资产（B′，与 copyWorkflowDir 同源同构）：整目录拷到 staged 包目录下。
async function copyAgentsDir(outDir, extraAssets) {
	if (!existsSync(SUBAGENT_CORE_AGENTS_DIR)) {
		throw new Error(
			`agents dir missing: ${SUBAGENT_CORE_AGENTS_DIR}（subagent-core 包内置角色资产缺失 = 打包配置回归）`,
		);
	}
	await cp(SUBAGENT_CORE_AGENTS_DIR, join(outDir, "agents"), { recursive: true });
	extraAssets.push("agents/");
}

// permission 特殊处理（R1）：拷 2 个 wasm 到 staged 与 index.js 同目录
async function copyPermissionWasm(outDir, extraAssets) {
	for (const [depRel, outName] of PERMISSION_WASM) {
		const src = join(REPO_ROOT, "node_modules", depRel);
		const dest = join(outDir, outName);
		if (!existsSync(src)) {
			throw new Error(
				`permission wasm 源缺失: ${src}（先 pnpm install 确保依赖安装）`,
			);
		}
		await copyFile(src, dest);
		extraAssets.push(outName);
	}
}

// 内置 workflow 脚本资产（u1-staged / 设计 D1）：源在 packages/subagent-core/workflows/
//（u1-move 后 E 包不再持有），整目录拷到 E staged 目录。拷贝动机与 manifest 字段的
// 关系、scriptPath 锚定原理、V1-④ 双形态探针命令见 WORKFLOW_DIR_PACKAGES 常量注释。
async function copyWorkflowDir(outDir, extraAssets) {
	if (!existsSync(SUBAGENT_CORE_WORKFLOWS_DIR)) {
		throw new Error(
			`workflows dir missing: ${SUBAGENT_CORE_WORKFLOWS_DIR}（subagent-core 包 workflow 资产缺失 = 打包配置回归）`,
		);
	}
	// staged 禁收 *.ts（prepare-builtin-extensions.sh R3 守卫：resolver fallback 会旁路 bundle）
	// ——u1-move 后 workflows 源含 zcode 产物 .dwf.ts 与 src/ 构建模板，pi 侧只消费 .js；
	// 不过滤则整目录拷入即触守卫（2026-10-26 v0.11.16 发布期首次全量构建暴露）。
	await cp(SUBAGENT_CORE_WORKFLOWS_DIR, join(outDir, "workflows"), {
		recursive: true,
		filter: (src) => !src.endsWith(".ts"),
	});
	extraAssets.push("workflows/");
}

// plan 内置模板（MF-7）：templates/*.md 整目录拷到 staged 包根（bundle 形态路径探测
// 由 templates.ts getBuiltinTemplateDir 同级 existsSync 完成；登记与缺失后果见
// scripts/lib/staged-asset-dirs.mjs 登记表注释）
async function copyTemplatesDir(srcDir, outDir, extraAssets) {
	const src = join(srcDir, "templates");
	if (!existsSync(src)) {
		throw new Error(
			`templates dir missing: ${src}（plan 包内置模板资产缺失 = 打包配置回归）`,
		);
	}
	await cp(src, join(outDir, "templates"), { recursive: true });
	extraAssets.push("templates/");
}

// base-tool-enhance 可执行脚本目录：bin/taiji-fg-wrap 整目录拷到 staged 包根（bundle
// 形态路径探测由 bash-tool.ts resolveFgWrapScriptPath 同级 existsSync 完成）。与
// templates 性质差异 = 可执行脚本：node fs.cp 底层 copyFile 保留源文件 mode，包装脚本
// 的 0755 可执行位随拷贝携带（builtin-ext-bundle.test.mjs 有可执行位断言钉住——丢位
// 时包装命令串经 shell 执行报 permission denied，前台命令整体断裂）。登记与缺失后果
// 见 scripts/lib/staged-asset-dirs.mjs 登记表注释。
async function copyBinDir(srcDir, outDir, extraAssets) {
	const src = join(srcDir, "bin");
	if (!existsSync(src)) {
		throw new Error(
			`bin dir missing: ${src}（base-tool-enhance 包包装脚本资产缺失 = 打包配置回归）`,
		);
	}
	await cp(src, join(outDir, "bin"), { recursive: true });
	extraAssets.push("bin/");
}

/** 通用 assets 目录拷贝（provider-aggregation 的 assets/——quota-fetchers-baseline.json
 * 包内副本，基线漂移门见 assertBaselineNotDrifted）。 */
async function copyAssetsDir(srcDir, outDir, extraAssets) {
	const src = join(srcDir, "assets");
	if (!existsSync(src)) {
		throw new Error(`assets dir missing: ${src}（包内基线副本资产缺失 = 打包配置回归）`);
	}
	await cp(src, join(outDir, "assets"), { recursive: true });
	extraAssets.push("assets/");
}

// 按包名 short 分发的特殊资产拷贝（顺序敏感：permission → workflows → agents →
// templates → bin → assets，与 extraAssets 汇总顺序及 fail-fast 先后一致）。templates /
// bin / assets 条目是否拷贝由共享登记表驱动（PACKAGE_ASSET_DIRS[short] 含对应目录名即拷，MF-1-17）
async function copySpecialAssets(short, srcDir, outDir, extraAssets) {
	if (short === "permission") await copyPermissionWasm(outDir, extraAssets);
	if (WORKFLOW_DIR_PACKAGES.has(short)) await copyWorkflowDir(outDir, extraAssets);
	if (AGENTS_DIR_PACKAGES.has(short)) await copyAgentsDir(outDir, extraAssets);
	if ((PACKAGE_ASSET_DIRS[short] ?? []).includes("templates")) {
		await copyTemplatesDir(srcDir, outDir, extraAssets);
	}
	if ((PACKAGE_ASSET_DIRS[short] ?? []).includes("bin")) {
		await copyBinDir(srcDir, outDir, extraAssets);
	}
	if ((PACKAGE_ASSET_DIRS[short] ?? []).includes("assets")) {
		await copyAssetsDir(srcDir, outDir, extraAssets);
	}
}

// 改写 staged 副本 package.json：pi.extensions 指向 ./index.js（不改源码 package.json）
async function stagePackageJson(srcDir, outDir) {
	const pkg = JSON.parse(await readFile(join(srcDir, "package.json"), "utf8"));
	if (pkg.pi && Array.isArray(pkg.pi.extensions)) {
		pkg.pi.extensions = ["./index.js"];
	}
	await writeFile(join(outDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n", "utf8");
	return pkg;
}

// 文档随 staged 产物自描述（有则拷无则跳过；原 prepare-builtin-extensions.sh 的
// rsync 步骤下沉至此，bundle 管线内「mandatory 包 → 源码目录 → staged 产物」单一 owner）
async function copyDocAssets(srcDir, outDir) {
	const docAssets = [];
	for (const doc of ["README.md", "ARCHITECTURE.md"]) {
		const src = join(srcDir, doc);
		if (existsSync(src)) {
			await copyFile(src, join(outDir, doc));
			docAssets.push(doc);
		}
	}
	return docAssets;
}

// M6a-04：pi.{agents,skills,workflows} 引用的资源目录随 bundle 拷贝。
// 引用值是相对路径（如 "./agents"），解析到源码目录后整目录拷贝（filter 排除
// node_modules）。缺失即 fail-fast（manifest 声明了但源码缺 = 打包配置回归）。
async function copyManifestResourceDirs(pkg, srcDir, outDir) {
	const copiedManifestDirs = [];
	for (const field of MANIFEST_RESOURCE_FIELDS) {
		const refs = pkg.pi?.[field];
		if (!Array.isArray(refs)) continue;
		for (const ref of refs) {
			if (typeof ref !== "string") continue;
			const rel = ref.replace(/^\.\//, "");
			const src = join(srcDir, rel);
			const dest = join(outDir, rel);
			if (!existsSync(src)) {
				throw new Error(
					`pi.${field} 引用缺失: ${src}（源码目录 ${srcDir} 缺 ${rel}）`,
				);
			}
			await cp(src, dest, {
				recursive: true,
				// 排除 node_modules 与 *.ts：staged 是 build 产物（dev/build 加载路径分流，
				// 见 prepare-builtin-extensions.sh 头注——dev 走源码 .ts、build 只认 bundle .js），
				// 残留 .ts 会让 extension-resolver fallback 旁路 bundle（R3 校验 fail-fast 的防护对象）
				filter: (s) =>
					!s.includes(`${sep}node_modules${sep}`) && !s.endsWith(".ts"),
			});
			copiedManifestDirs.push(`${field}:${rel}`);
		}
	}
	return copiedManifestDirs;
}

/**
 * 全部扩展入口一次 esbuild build（code splitting 共享 chunk）。
 *
 * 一次 build（而非逐包独立 build）是 splitting 的前提：esbuild 只在同一 build 的
 * 多个 entry 之间提取共享模块。entryPoints 用 {in,out} 对象形态把产物路径钉在
 * pi-<short>/index（与逐包 outfile 形态逐字节一致，pi.extensions/pi manifest/
 * loader 的 import.meta.url 定位逻辑均无感）；共享 chunk 落 _shared/chunk-<hash>.js。
 * 任一 entry 编译失败 → 整体 build 抛错（fail-fast，逐包时代的单包失败即退出语义
 * 等价——错误列表带 entry 路径，归因不丢）。
 */
async function bundleAllExtensions() {
	const entryPoints = [];
	for (const { name } of BUILTIN_PACKAGES) {
		const srcDir = srcDirFor(name);
		const entry = join(srcDir, "index.ts");
		if (!existsSync(entry)) {
			throw new Error(`entry not found: ${entry} (源码目录 ${srcDir} 缺 index.ts)`);
		}
		const short = name.replace(/^@zhushanwen\/pi-/, "");
		entryPoints.push({ in: entry, out: `pi-${short}/index` });
	}

	try {
		return await build({
			entryPoints,
			bundle: true,
			format: "esm",
			// ESM only：splitting 是 esbuild 的 ESM 专属能力（CJS 产物不支持）
			splitting: true,
			platform: "node",
			target: "node18",
			sourcemap: true,
			keepNames: true,
			external: EXTERNAL,
			outdir: STAGED_ROOT,
			chunkNames: `${SHARED_CHUNK_DIR}/chunk-[hash]`,
			// import.meta.url 在 ESM format 下保留（已实测），loader.ts 用它定位 bundle 目录
			logLevel: "warning",
		});
	} catch (err) {
		console.error("\n[bundle-extensions] 扩展打包失败:");
		for (const e of err.errors ?? []) {
			console.error(`  ${e.location ? `${e.location.file}:${e.location.line}` : ""} ${e.text}`);
		}
		if (!err.errors?.length) console.error(err.stack || err.message);
		process.exit(1);
	}
}

/** fetcher 基线漂移门：扩展 assets 副本必须与 runtime 基线逐字节等值（JSON 语义比对）。
 * 副本存在原因（pi 子树禁 import runtime 运行时模块 + JSON import 依赖
 * resolveJsonModule）见 assets 文件头与 staged-asset-dirs.mjs 登记表注释；副本漂移 =
 * 扩展侧守望按旧基线解析 fetcher、runtime 侧按新基线执行——同一 fetcher id 两端行为
 * 劈叉。改 baseline-fetchers.json 必须同 commit 更新副本（本门在构建期红灯拦截）。 */
async function assertBaselineNotDrifted() {
	const [runtime, extension] = await Promise.all([
		readFile(RUNTIME_BASELINE_FETCHERS_JSON, "utf8"),
		readFile(EXTENSION_BASELINE_FETCHERS_JSON, "utf8"),
	]);
	const normalized = (raw) => JSON.stringify(JSON.parse(raw));
	if (normalized(runtime) !== normalized(extension)) {
		throw new Error(
			`quota-fetchers baseline drifted: ${EXTENSION_BASELINE_FETCHERS_JSON} 与 ${RUNTIME_BASELINE_FETCHERS_JSON} 不等值\n` +
				`恢复：把 packages/runtime/src/services/quota-providers/baseline-fetchers.json 同步复制到 extensions/universal/provider-aggregation/assets/quota-fetchers-baseline.json 后重试`,
		);
	}
}

/**
 * 守望 CLI 专项构建（G7：扩展自带 CLI——单文件 ES 产物，staged 与 index.js 同目录随
 * 应用打包；运行形态恒为本产物，TS 源码仅供类型检查）。与引擎包 build 同形态（独立
 * build + 全量 inline），另有两点差异：
 *  - alias '@taiji/shared' → shared quota-types.ts：引擎内核（declarative-engine 族）
 *    的 shared 值依赖只有 normalizeCookieHeader / extractQuotaWorkspaceId 两个纯函数，
 *    裸根 barrel 会连带 paths.ts 准入检查代码入产物（C-ext-31 禁入物）——alias 钉到
 *    纯模块。内核未来新增其它 shared 值 import 时此处缺失导出即构建红灯（fail-fast）。
 *  - 产物名非 index.js：pi manifest 不引用它（loader 不加载），仅由扩展在 /quota-wait
 *    时经执行器矩阵 spawn；因此 C-ext-31 门禁对其单独补扫（下方 findPiEnvAdmissionGuardMarker）。
 */
async function bundleQuotaWatchCli() {
	console.log("");
	console.log("=== bundle quota-watch CLI (provider-aggregation bundled watcher) ===");
	const result = await build({
		entryPoints: [QUOTA_WATCH_CLI_ENTRY],
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node18",
		sourcemap: true,
		keepNames: true,
		alias: { "@taiji/shared": join(REPO_ROOT, "packages/shared/src/quota-types.ts") },
		outfile: QUOTA_WATCH_CLI_OUTFILE,
		logLevel: "warning",
	});
	const code = await readFile(QUOTA_WATCH_CLI_OUTFILE, "utf8");
	const marker = findPiEnvAdmissionGuardMarker(code);
	if (marker !== null) {
		throw new Error(
			`quota-watch CLI bundle contains pi-env admission guard marker (${marker}) — ` +
				`引擎内核图里混入了 shared paths / runtime logger 依赖（C-ext-31 禁入物），查 CLI 的 import 链`,
		);
	}
	const jsStat = await stat(QUOTA_WATCH_CLI_OUTFILE);
	const warn = result.warnings.length ? ` (${result.warnings.length} warnings)` : "";
	console.log(`  quota-watch-cli.js: ${fmtSize(jsStat.size)}${warn}`);
}

/**
 * 单包 staged 资产装配（build 之后的产物侧工作，与 esbuild 解耦）：
 * 特殊资产目录拷贝 + staged package.json + 文档 + manifest 资源目录 + 体积统计。
 */
async function stageOne(pkgName) {
	const short = pkgName.replace(/^@zhushanwen\/pi-/, "");
	const srcDir = srcDirFor(pkgName);
	const outDir = join(STAGED_ROOT, `pi-${short}`);
	await mkdir(outDir, { recursive: true });

	const extraAssets = [];
	await copySpecialAssets(short, srcDir, outDir, extraAssets);

	const pkg = await stagePackageJson(srcDir, outDir);
	const docAssets = await copyDocAssets(srcDir, outDir);
	const manifestDirs = await copyManifestResourceDirs(pkg, srcDir, outDir);

	const jsStat = await stat(join(outDir, "index.js"));
	return {
		pkgName,
		short,
		size: jsStat.size,
		extraAssets,
		manifestDirs,
		docAssets,
	};
}

/** 统计共享 chunk 产物（_shared/ 下 *.js 的个数与字节数；目录不存在 = 零共享依赖）。 */
async function measureSharedChunks() {
	const dir = join(STAGED_ROOT, SHARED_CHUNK_DIR);
	if (!existsSync(dir)) return { count: 0, bytes: 0 };
	let count = 0;
	let bytes = 0;
	for (const entry of await readdir(dir)) {
		if (!entry.endsWith(".js")) continue;
		bytes += (await stat(join(dir, entry))).size;
		count += 1;
	}
	return { count, bytes };
}

async function main() {
	// 清空 staged 根后重建：防旧机制（拷源码）残留的 index.ts/src 旁路 bundle
	// （extension-resolver resolveExtensionEntries 的 pi.extensions 优先级最高，
	// 但若 staged package.json 退化或缺 pi.extensions，fallback 顺序 index.ts 优先于
	// index.js，残留 .ts 会让 pi 加载源码旁路 bundle，bug 原样存在）。
	// _shared/chunk-<hash>.js 随 STAGED_ROOT 清空——hash 变化后旧 chunk 不会残留。
	await rm(STAGED_ROOT, { recursive: true, force: true });
	await mkdir(STAGED_ROOT, { recursive: true });

	await rm(ENGINES_STAGED_ROOT, { recursive: true, force: true });
	await mkdir(ENGINES_STAGED_ROOT, { recursive: true });

	console.log("=== bundle-extensions: esbuild multi-entry build with shared chunks ===");
	console.log(`staged root: ${STAGED_ROOT}`);
	console.log(`packages: ${BUILTIN_PACKAGES.length}`);
	console.log("");

	const buildResult = await bundleAllExtensions();

	const results = [];
	for (const { name } of BUILTIN_PACKAGES) {
		process.stdout.write(`  staging ${name}...`);
		try {
			const r = await stageOne(name);
			results.push(r);
			const assets = r.extraAssets.length ? ` + ${r.extraAssets.join(", ")}` : "";
			const dirs = r.manifestDirs.length ? ` + manifest[${r.manifestDirs.join(", ")}]` : "";
			const docs = r.docAssets.length ? ` + docs[${r.docAssets.join(", ")}]` : "";
			console.log(` ${fmtSize(r.size)}${assets}${dirs}${docs}`);
		} catch (err) {
			console.log(" FAILED");
			console.error(`\n[bundle-extensions] ${name} staging 失败:`);
			console.error(err.stack || err.message);
			process.exit(1);
		}
	}

	console.log("");
	console.log("=== bundle complete ===");
	for (const r of results) {
		const assets = r.extraAssets.length ? ` + ${r.extraAssets.join(", ")}` : "";
		const dirs = r.manifestDirs.length ? ` + manifest[${r.manifestDirs.join(", ")}]` : "";
		const docs = r.docAssets.length ? ` + docs[${r.docAssets.join(", ")}]` : "";
		console.log(`  ${r.pkgName}: index.js ${fmtSize(r.size)}${assets}${dirs}${docs}`);
	}
	const total = results.reduce((s, r) => s + r.size, 0);
	console.log(`  ────────────`);
	console.log(`  total index.js: ${fmtSize(total)} (${results.length} packages)`);
	const chunks = await measureSharedChunks();
	console.log(
		`  shared chunks (${SHARED_CHUNK_DIR}/): ${chunks.count} file(s), ${fmtSize(chunks.bytes)}` +
			` — grand total ${fmtSize(total + chunks.bytes)}`,
	);

	const totalWarnings = (buildResult?.warnings ?? []).length;
	if (totalWarnings > 0) {
		console.log("");
		console.log(`[hint] ${totalWarnings} esbuild warning(s) — 多为 tree-shaking 建议，详见上方输出`);
	}

	await assertBaselineNotDrifted();
	await bundleQuotaWatchCli();

	await bundleEngines();

	// C-ext-31 门禁：pi 子树 bundle 禁含 @taiji/shared 的 C-proc-26 准入检查代码——
	// 打包态 pi/引擎进程没有 TAIJI_AGENT_PACKAGED，该检查进入 bundle 即 subagent 全灭
	// （2026-10-19 事故）。单一实现见 scripts/lib/pi-env-admission-gate.mjs。
	// 挂点刻意放在 main() 内、staging 全量完成之后（与 bundleEngines() 解耦）：
	// 引擎包发现/staging 逻辑重构不得吞掉本断言，postbuild 侧同一门禁经
	// verify-staged-extensions.mjs --engines-dir 逐平台产物再拦一道。
	// 接线由 scripts/__tests__/builtin-ext-bundle.test.mjs 源码文本断言锁定。
	assertNoPiEnvAdmissionGuard(
		await collectPiEnvAdmissionGuardViolations([STAGED_ROOT, ENGINES_STAGED_ROOT]),
		"[bundle-extensions] staged bundle 门禁红灯：",
	);
	console.log(`  pi-env admission guard: ✓ clean（C-ext-31）`);
}

/**
 * W9 引擎包 staging（设计 §3.7 Electron 打包态）：packages/*-subagent-cli（带
 * taiji.subagentEngine manifest 的包，动态发现不枚举）bundle 成自包含
 * apps/electron/resources/engines/<id>/：
 *  - index.js（src/main.ts bundle，SDK 等 value dep 全部 inline；带 node shebang +
 *    chmod 0755——发现器 canExecute 检查 + 独立安装形态直接可执行）
 *  - package.json（manifest 原样保留 + bin 改指 ./index.js；源码 package.json 不动）
 * electron-builder.yml extraResources 增该目录（resources/engines → engines）；
 * runtime 侧 engine-roots.ts 推导该位置并经 env TAIJI_AGENT_ENGINE_ROOTS 显式注入
 * （绝对路径，不 cwd 探测——防用户 repo 预置同名目录冒充）。
 */
async function bundleEngines() {
	console.log("");
	console.log("=== bundle engines: subagent CLI packages ===");
	const enginePkgs = [];
	for (const entry of await readdir(PACKAGES_DIR, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const pkgJson = join(PACKAGES_DIR, entry.name, "package.json");
		if (!existsSync(pkgJson)) continue;
		const pkg = JSON.parse(await readFile(pkgJson, "utf8"));
		if (pkg["taiji"]?.["subagentEngine"]?.id) {
			enginePkgs.push({ srcDir: join(PACKAGES_DIR, entry.name), pkg });
		}
	}
	if (enginePkgs.length === 0) {
		throw new Error(
			"no engine packages found under packages/ (expected packages/*-subagent-cli with taiji.subagentEngine manifest — W5/W7 deliverables missing = packaging regression)",
		);
	}

	for (const { srcDir, pkg } of enginePkgs) {
		const manifest = pkg["taiji"]["subagentEngine"];
		const id = manifest.id;
		const entry = join(srcDir, "src", "main.ts");
		if (!existsSync(entry)) {
			throw new Error(`engine entry not found: ${entry}（引擎包缺 src/main.ts）`);
		}
		const outDir = join(ENGINES_STAGED_ROOT, id);
		await mkdir(outDir, { recursive: true });
		const result = await build({
			entryPoints: [entry],
			bundle: true,
			format: "esm",
			platform: "node",
			target: "node22",
			sourcemap: true,
			keepNames: true,
			external: EXTERNAL,
			outfile: join(outDir, "index.js"),
			banner: { js: "#!/usr/bin/env node" },
			logLevel: "warning",
		});
		await chmod(join(outDir, "index.js"), 0o755);

		// staged manifest：bin 解析目标改指 bundle 产物；manifest 其余字段原样
		//（发现器只读 manifest 不执行——安全立场见设计 §3.7）。
		const staged = {
			name: pkg.name,
			version: pkg.version,
			type: "module",
			bin: { [manifest.bin]: "./index.js" },
			"taiji": { subagentEngine: manifest },
		};
		await writeFile(
			join(outDir, "package.json"),
			JSON.stringify(staged, null, 2) + "\n",
			"utf8",
		);

		const jsStat = await stat(join(outDir, "index.js"));
		const warn = result.warnings.length ? ` (${result.warnings.length} warnings)` : "";
		console.log(`  ${id}: index.js ${fmtSize(jsStat.size)} (bin ${manifest.bin})${warn}`);
	}
	console.log(`  staged root: ${ENGINES_STAGED_ROOT}`);
}

main();
