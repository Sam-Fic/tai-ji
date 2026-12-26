/**
 * 强制后台白名单（M4，内置清单与匹配语义由本文件头注释直接承载，见下）。
 *
 * 两组内置正则 + 项目级正则 + 用户配置正则合并（合并序与开关语义见 compileForcePatterns）：
 *  - force-test：逐条迁自 unified-hooks test-timeout-guard.ts（主体逐条迁移；锚定
 *    前缀从原 `(^|\s|&&|\|{1,2}|;)` 收紧为命令位置锚定 CMD_ANCHOR，匹配语义双向
 *    翻转——见 FORCE_TEST_PATTERN_ENTRIES 注释）
 *  - force-longrun：M4 定稿清单，原则 = 命令语义上无自然退出点（dev server / watch /
 *    tail -f 等），按命令名与 flag 组合匹配
 *
 * 匹配语义（防误伤的关键）：正则一律锚定**命令位置**——行首，或 `;` / `&&` / `||` /
 * `|` / 换行之后的命令起始位，不做裸子串匹配；配置正则（用户/项目）同样自动加锚
 * （组内统一语义，配置方无需也不应自带 `^`）。正则近似匹配的固有局限（诚实登记）：引号内换行 /
 * heredoc 内容理论上可构造误伤样例、`$(...)` 内命令会漏报——force 命中转后台是
 * 非破坏性的，漏报由模型显式 background:true 兜底。
 *
 * 必选后置谓词（G3-1）：matchForceBackground 对合并全表的每一条命中统一过
 * isSingleFileTestRun 单文件排除（builtin-longrun 来源豁免，语义见函数注释）——单靠
 * 收窄单条正则无法覆盖「内置宽条目 × 单文件参数」的组合误伤。
 */

/**
 * 命令位置锚定前缀：行首，或 `;`/`&&`/`||`/`|`/换行之后的命令起始位（后随可选空白），
 * 并容忍命令位置前出现两类环境前缀：可选 `env` 包装（含 `-u <KEY>` 与 `KEY=VAL`，值
 * 支持单双引号包空格）与裸 `KEY=VAL` 赋值串。之所以放在锚定层而不是各条目内：赋值
 * token 占住了锚定后的第一个位置，此前 `TAIJI_TEST_INTEGRATION=1 npx vitest run`、
 * `env -u X node scripts/quality-gates.mjs` 这类形态首 token 非命令名而整体漏报——
 * 由模型显式 background:true 兑底的成本远高于锚定层容忍前缀。
 */
const CMD_ANCHOR = String.raw`(?:^|&&|\|\||;|\||\n)\s*(?:env\s+(?:(?:-u\s+[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+))\s+)*)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*`;

/** 内置条目：pattern 已含 CMD_ANCHOR 前缀；label 为语义标签（诊断/result 文案引用）。 */
export interface BuiltinForcePatternEntry {
	pattern: RegExp;
	label: string;
}

/**
 * force-test 组：测试套件命令（迁自 unified-hooks test-timeout-guard.ts:17-60，
 * 主体逐条迁移；锚定收紧为命令位置本身是语义变化，两个方向翻转——
 *  - 不再误伤：原 `\s` 前缀会把 `git commit -m "fix: npm test"` 这类参数文本当命令
 *    命中，锚定后不再命中
 *  - 新增漏报：wrapper 形态 `sudo npm test` / `timeout 300 npm test` /
 *    `xargs npm test` 原靠 `\s` 前缀命中，锚定后 wrapper 名占命令位置、目标命令退到
 *    参数位不再命中（命令位置锚定的固有漏报形态，文件头「固有局限」同类登记），
 *    由模型显式 background:true 兜底
 */
export const FORCE_TEST_PATTERN_ENTRIES: readonly BuiltinForcePatternEntry[] = [
	// === Node.js / JS / TS ===
	// 包管理器 test 脚本：npm test / pnpm test / yarn test / bun test
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`(pnpm|npm|yarn|bun)\s+test\b`), label: "npm test" },
	// pnpm/npm run 跑 test 系脚本名（npm run test:unit / run test:watch 等）
	{
		pattern: new RegExp(CMD_ANCHOR + String.raw`(pnpm|npm)\s+(--filter\s+\S+\s+)?run\s+\S*test`),
		label: "npm run test",
	},
	// npx 直接调用测试 runner
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`npx\s+vitest\b`), label: "vitest" },
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`npx\s+jest\b`), label: "jest" },
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`npx\s+mocha\b`), label: "mocha" },
	// e2e runner：npx cypress / npx playwright
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`npx\s+(cypress|playwright)\s`), label: "e2e runner" },
	// vue-cli-service / react-scripts test
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`npx\s+vue-cli-service\s+test`), label: "vue-cli test" },
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`npx\s+react-scripts\s+test`), label: "react-scripts test" },
	// node_modules 直调 runner：./node_modules/.bin/vitest 等
	{
		pattern: new RegExp(CMD_ANCHOR + String.raw`\.\/?node_modules\/\.bin\/(vitest|jest|mocha)\b`),
		label: "direct test runner",
	},

	// === Python ===
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`pytest\b`), label: "pytest" },
	// python -m pytest / python3 -m unittest
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`python[3]?\s+-m\s+(pytest|unittest)\b`), label: "python test" },
	// uv run pytest / poetry run pytest
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`(uv|poetry)\s+run\s+pytest\b`), label: "uv/poetry pytest" },
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`nosetests\b`), label: "nosetests" },

	// === Java / JVM ===
	// mvn test / mvnw test（mvn verify 等含 test 的 goal 由 \S*test 覆盖）
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`(mvn|\.\/mvnw)\s+\S*test`), label: "maven test" },
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`(gradle|\.\/gradlew)\s+\S*test`), label: "gradle test" },
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`sbt\s+test\b`), label: "sbt test" },

	// === Go ===
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`go\s+test\b`), label: "go test" },

	// === Rust ===
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`cargo\s+test\b`), label: "cargo test" },

	// === .NET ===
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`dotnet\s+test\b`), label: "dotnet test" },

	// === Ruby ===
	// rspec / bundle exec rspec
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`(rspec|bundle\s+exec\s+rspec)\b`), label: "rspec" },
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`rake\s+test\b`), label: "rake test" },
];

/**
 * force-longrun 组（M4 定稿）：命令语义上无自然退出点的长驻命令。判定标准 = 按命令
 * 名与 flag 组合匹配，不做 `--watch` 字面量子串匹配（`rg --files | grep watch` 不命中
 * ——watch flag 断言限定在同一命令段内、且以独立参数形态出现）。
 */
export const FORCE_LONGRUN_PATTERN_ENTRIES: readonly BuiltinForcePatternEntry[] = [
	// ── dev server：npm run dev 系 ──
	// 包管理器 dev 脚本（npm/pnpm/yarn/bun run dev，含 dev:web 等冒号变体——dev:* 按约定都是 dev server）
	{
		pattern: new RegExp(CMD_ANCHOR + String.raw`(pnpm|npm|yarn|bun)\s+(--filter\s+\S+\s+)?run\s+dev\b`),
		label: "package run dev",
	},
	// pnpm/yarn/bun 允许省略 run 的 dev 脚本简写（npm 无此语义故不含）
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`(pnpm|yarn|bun)\s+dev\b`), label: "package dev" },

	// ── dev server：npx 直接调用 ──
	// vite dev server（vite 缺省即 serve；排除 vite build——build 有自然退出点。
	// 双 lookahead：先固定 vite 后必须是空白/结尾（防回溯绕过），再排除 build 子命令）
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`npx\s+vite(?=\s|$)(?!\s*build\b)`), label: "vite" },
	// next dev / nuxt dev / ng serve：框架 dev server 子命令
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`npx\s+next\s+dev\b`), label: "next dev" },
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`npx\s+nuxt\s+dev\b`), label: "nuxt dev" },
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`npx\s+ng\s+serve\b`), label: "ng serve" },
	// webpack dev server：webpack-cli v4 serve 子命令 / 旧版 webpack-dev-server 直跑
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`npx\s+webpack\s+serve\b`), label: "webpack serve" },
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`npx\s+webpack-dev-server\b`), label: "webpack-dev-server" },

	// ── dev server：语言内置 serve 命令（无自然退出点）──
	// python 静态文件服务器
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`python[3]?\s+-m\s+http\.server\b`), label: "http.server" },
	// django runserver（python manage.py runserver）
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`python[3]?\s+manage\.py\s+runserver\b`), label: "runserver" },
	// flask run（flask --app x run 由段内 run 断言覆盖形态此处只认常见直跑）
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`flask\s+run\b`), label: "flask run" },
	// rails server / rails s
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`rails\s+(s|server)\b`), label: "rails server" },
	// php artisan serve
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`php\s+artisan\s+serve\b`), label: "artisan serve" },

	// ── 显式 watch flags：工具名 + 同段内独立 watch 参数组合 ──
	// vitest/jest --watch / --watchAll（排除 --watch=false——显式关 watch 就是一次性运行）
	{
		pattern: new RegExp(
			CMD_ANCHOR + String.raw`(?:npx\s+)?(?:vitest|jest)\b[^;&|\n]*\s--watch(?:All)?\b(?!=)`,
		),
		label: "vitest/jest --watch",
	},
	// tsc --watch / tsc -w（持续增量编译）
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`(?:npx\s+)?tsc\b[^;&|\n]*\s(?:--watch|-w)\b`), label: "tsc watch" },
	// 构建工具 watch 模式：sass / webpack / esbuild / rollup --watch
	{
		pattern: new RegExp(CMD_ANCHOR + String.raw`(?:npx\s+)?(?:sass|webpack|esbuild|rollup)\b[^;&|\n]*\s--watch\b`),
		label: "build --watch",
	},

	// ── 天然长驻工具 ──
	// cargo watch（文件变更即重跑命令，直到手动停止）
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`cargo\s+watch\b`), label: "cargo watch" },
	// watchexec / nodemon（通用文件监听重启器）
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`watchexec\b`), label: "watchexec" },
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`nodemon\b`), label: "nodemon" },
	// tail -f / tail -F（持续追踪日志文件；可选中段容纳 tail -n 100 -f 形态）
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`tail\s(?:[^;&|\n]*\s)?-[fF]\b`), label: "tail -f" },
	// ngrok（隧道转发，直到手动停止）
	{ pattern: new RegExp(CMD_ANCHOR + String.raw`ngrok\b`), label: "ngrok" },
];

/** 命中来源：内置组（组名 test/longrun）、用户全局正则或项目级正则。 */
export type ForceMatchSource = "builtin-test" | "builtin-longrun" | "user" | "project";

/** 编译后的白名单条目。 */
export interface ForcePattern {
	re: RegExp;
	source: ForceMatchSource;
	/** result 文案引用名：内置 = 组名（test/longrun）；用户/项目 = 正则字面量前 40 字符。 */
	name: string;
	/** 细化诊断：内置条目的语义标签。 */
	label?: string;
}

/** 配置正则字面量（用户/项目共用）在 result 文案中的展示长度上限。 */
const ANCHORED_PATTERN_DISPLAY_LIMIT = 40;

/**
 * 配置正则统一编译路径（用户全局与项目级同路，仅 source 标签不同，匹配能力完全一致）：
 * 强制前置 CMD_ANCHOR（命令位置锚定——配置方无需也不应自带 `^`）；防御性 compile，
 * normalize 已丢弃非法正则，此处再兑一层不信任边界。
 */
function compileAnchoredPattern(source: string, sourceType: "user" | "project"): ForcePattern | undefined {
	try {
		return {
			re: new RegExp(CMD_ANCHOR + source),
			source: sourceType,
			name:
				source.length > ANCHORED_PATTERN_DISPLAY_LIMIT
					? `${source.slice(0, ANCHORED_PATTERN_DISPLAY_LIMIT)}…`
					: source,
		};
	} catch {
		return undefined;
	}
}

/**
 * 合并白名单（行为矩阵）：
 *  - 零配置（无用户/项目正则、不 disable）→ 两组内置全生效
 *  - disableBuiltinForcePatterns:true → 只关闭两组内置；项目模式不受其管辖（项目级
 *    配置按安全信任边界只允许追加 forceBackgroundPatterns，无关闭/放宽通道，用户
 *    全局配置对全部开关保持唯一权威）
 *  - 合并序 = 内置 → 项目 → 用户全局；matchForceBackground 首条生效命中，顺序只
 *    影响命中报告（describeForceMatch）呈现哪条，不改变「任一命中即转后台」的动作；
 *    但 [pending-hold] 阻塞分类（bash-tool 消费侧）与首条命中解耦——longrun 先命中时
 *    仍独立检测 project/user 组命中（配置方追加意图优先于内置 detached 分类），
 *    故分类不合并序裁决
 */
export function compileForcePatterns(
	userPatterns: readonly string[],
	disableBuiltin: boolean,
	projectPatterns: readonly string[] = [],
): ForcePattern[] {
	const patterns: ForcePattern[] = [];
	if (!disableBuiltin) {
		for (const entry of FORCE_TEST_PATTERN_ENTRIES) {
			patterns.push({ re: entry.pattern, source: "builtin-test", name: "test", label: entry.label });
		}
		for (const entry of FORCE_LONGRUN_PATTERN_ENTRIES) {
			patterns.push({ re: entry.pattern, source: "builtin-longrun", name: "longrun", label: entry.label });
		}
	}
	for (const source of projectPatterns) {
		const compiled = compileAnchoredPattern(source, "project");
		if (compiled !== undefined) patterns.push(compiled);
	}
	for (const source of userPatterns) {
		const compiled = compileAnchoredPattern(source, "user");
		if (compiled !== undefined) patterns.push(compiled);
	}
	return patterns;
}

/** 白名单命中结果。 */
export interface ForcePatternMatch {
	source: ForceMatchSource;
	/** result 文案引用名（组名 test/longrun 或用户/项目正则字面量前 40 字符）。 */
	name: string;
	/** 内置条目语义标签（用户/项目正则无）。 */
	label?: string;
}

/**
 * 具体测试文件路径形态（`.test.` / `.spec.` 后随 js/ts 家族后缀）：单文件排除谓词的
 * 判定原子。要求完整的「点 + 关键词 + 点」形态，避免把 `test:main` 这类脚本名或
 * `contest.ts` 这类词中子串当测试文件。前缀 `\S*` 用于取出整个文件 token 供 glob 判定。
 */
const SINGLE_TEST_FILE_RE = /\S*\.(test|spec)\.[cm]?[jt]sx?\b/;

/**
 * 单文件测试运行判定：命令显式传入具体测试文件、且既无 `--coverage` 也无 `--watch`
 * ——秒级即退的运行，强制后台只会让 agent 多等一轮通知，留在前台是正确动作。全量
 * 套（无文件参数）、glob 形态（`src/*.test.ts` 展开可为全量）、覆盖率收集与 watch 模式
 * 仍然转后台。
 */
export function isSingleFileTestRun(command: string): boolean {
	const fileToken = SINGLE_TEST_FILE_RE.exec(command)?.[0];
	if (fileToken === undefined || fileToken.includes("*")) return false;
	return !command.includes("--coverage") && !command.includes("--watch");
}

/**
 * 命中所在语句段：从命中位置跳过锚定分隔符（含 `&&` / `||` 的 `&` / `|` 字符），取到下一个
 * 分隔符为止。谓词只用于「保守放行」，切段不识别引号——切错了只会让命令留在后台（安全方向）。
 */
function statementSegmentAt(command: string, index: number): string {
	let start = index;
	while (start < command.length && /[\n;&|]/.test(command[start] ?? "")) start += 1;
	let end = start;
	while (end < command.length && !/[\n;&|]/.test(command[end] ?? "")) end += 1;
	return command.slice(start, end);
}

/**
 * builtin-test 条目的同型段复扫：同一 pattern 在复合命令中可命中多个语句段，exec 只取
 * 首命中——首命中段是单文件运行时整条 pattern 被放行，后段的同型全量段
 * （`npx vitest run src/a.test.ts && npx vitest run`）不再被扫、整体留前台。此处用全局
 * 正则逐命中切段判定：任一命中段非单文件即判该条目命中，全部命中段均单文件才放行
 * （切段不识别引号的保守取向不变：误切只会让命令转后台，安全方向）。内置条目均含
 * 必选命令名字面量，命中恒非空串，全局迭代无零长匹配死循环风险。
 *
 * flag 契约：复扫正则按 p.re.flags 原样传播重建，仅在缺 `g` 时追加（去重）——复扫
 * 与首命中（matchForceBackground 的 `p.re.exec`）必须同 flags，否则未来任一条目
 * 携非 global flag（如 i/m）时首命中段带 flag 放行、复扫段无 flag，同型段判定口径
 * 劈叉（误判/漏判），打在「单文件豁免不得放行全量段」守卫本体上。当前全表条目
 * flags 均为空串，本契约是面向未来条目演进的不变量。
 */
function hasNonSingleFileSegment(p: ForcePattern, command: string): boolean {
	const globalRe = new RegExp(p.re.source, p.re.flags.includes("g") ? p.re.flags : `${p.re.flags}g`);
	let m = globalRe.exec(command);
	while (m !== null) {
		if (!isSingleFileTestRun(statementSegmentAt(command, m.index))) return true;
		m = globalRe.exec(command);
	}
	return false;
}

/**
 * 判定命令是否命中白名单（命令位置锚定，见文件头「匹配语义」）。命中后统一过滤
 * （必选后置谓词，只作用于内置 test 组）：内置测试条目命中若只是单文件
 * 测试运行则该条不生效、继续扫余表——不直接终裁返回 undefined 的原因：复合命令
 * （如 `npx vitest run src/foo.test.ts | tail -f x.log`）前段被放行时，后段的真长驻
 * 段仍应命中转后台（tail -f 无自然退出点，留在前台会永久阻塞）。builtin-longrun
 * 来源豁免本谓词：长驻语义（tail -f / watch）不因参数里出现测试文件而改变。项目级
 * 门禁模式与用户模式不豁免：门禁脚本带测试文件参数也不是秒级单文件运行（实现登记
 * 偏离规格「合并全表」原句，理由见设计文档 G3-1 实现登记段）。
 * 谓词只看命中所在的语句段：`npx vitest run && cat src/foo.test.ts` 的测试文件不在
 * vitest 段内，全量套件不得因其他段出现 `.test.` 而豁免。放行按「段」不按「条目」：
 * 首命中段单文件时经 hasNonSingleFileSegment 复扫该 pattern 的其余命中段，后段
 * 同型全量段（`npx vitest run src/a.test.ts && npx vitest run`）仍判命中。
 */
export function matchForceBackground(command: string, patterns: readonly ForcePattern[]): ForcePatternMatch | undefined {
	for (const p of patterns) {
		const match = p.re.exec(command);
		if (match === null) continue;
		if (p.source === "builtin-test" && isSingleFileTestRun(statementSegmentAt(command, match.index))) {
			if (hasNonSingleFileSegment(p, command)) {
				return { source: p.source, name: p.name, ...(p.label !== undefined ? { label: p.label } : {}) };
			}
			continue;
		}
		return { source: p.source, name: p.name, ...(p.label !== undefined ? { label: p.label } : {}) };
	}
	return undefined;
}

/** result 文案用的命中描述：内置组报组名 + 标签，用户/项目正则报字面量。 */
export function describeForceMatch(match: ForcePatternMatch): string {
	if (match.source === "user" || match.source === "project") {
		return `${match.source} pattern '${match.name}'`;
	}
	return match.label !== undefined ? `pattern '${match.name}' (${match.label})` : `pattern '${match.name}'`;
}
