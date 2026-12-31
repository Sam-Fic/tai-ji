// src/__tests__/force-patterns.test.ts —— M4 白名单：内置两组命中样例 / 锚定语义 /
// 合并矩阵三态 / 用户正则。锚定四例（参数文本不误伤）是设计定案的强制断言。
import { describe, expect, it } from "vitest";

import {
	compileForcePatterns,
	describeForceMatch,
	matchForceBackground,
	type ForcePattern,
} from "../force-patterns.ts";
import {
	buildSleepPollRejection,
	hasWaitableActiveWork,
	isBareSleepCommand,
	isBackgroundTaskPollLoop,
	isSleepPollingPattern,
	type WaitableWorkInput,
} from "../background/sleep-poll-guard.ts";

function match(command: string, patterns: ForcePattern[]) {
	return matchForceBackground(command, patterns);
}

const DEFAULT_PATTERNS = compileForcePatterns([], false);

describe("内置 force-test 组命中样例（迁自 unified-hooks test-timeout-guard）", () => {
	const cases: Array<[string, string]> = [
		["npm test", "npm test"],
		["pnpm test", "npm test"],
		["yarn test", "npm test"],
		["bun test", "npm test"],
		["npm run test:unit", "npm run test"],
		["pnpm --filter @x/y run test", "npm run test"],
		["npx vitest run", "vitest"],
		["npx jest --silent", "jest"],
		["npx mocha test/", "mocha"],
		["npx playwright test", "e2e runner"],
		["npx cypress run", "e2e runner"],
		["npx vue-cli-service test:unit", "vue-cli test"],
		["npx react-scripts test", "react-scripts test"],
		["./node_modules/.bin/vitest", "direct test runner"],
		["pytest -q", "pytest"],
		["python -m pytest", "python test"],
		["python3 -m unittest discover", "python test"],
		["uv run pytest", "uv/poetry pytest"],
		["poetry run pytest -x", "uv/poetry pytest"],
		["nosetests tests/", "nosetests"],
		["mvn test", "maven test"],
		["./mvnw test", "maven test"],
		["mvn integration-test", "maven test"],
		["gradle test --info", "gradle test"],
		["./gradlew test", "gradle test"],
		["sbt test", "sbt test"],
		["go test ./...", "go test"],
		["cargo test --all", "cargo test"],
		["dotnet test", "dotnet test"],
		["rspec spec/", "rspec"],
		["bundle exec rspec", "rspec"],
		["rake test", "rake test"],
	];
	for (const [command, label] of cases) {
		it(`${command} → label '${label}'`, () => {
			const result = match(command, DEFAULT_PATTERNS);
			expect(result).toBeDefined();
			expect(result?.source).toBe("builtin-test");
			expect(result?.name).toBe("test");
			expect(result?.label).toBe(label);
		});
	}
});

describe("内置 force-longrun 组命中样例（M4 定稿清单）", () => {
	const hitCases: Array<[string, string]> = [
		// dev server：npm run dev 系
		["npm run dev", "package run dev"],
		["pnpm run dev", "package run dev"],
		["yarn run dev", "package run dev"],
		["pnpm --filter web run dev", "package run dev"],
		["npm run dev:web", "package run dev"],
		["pnpm dev", "package dev"],
		["yarn dev", "package dev"],
		["bun dev", "package dev"],
		// dev server：npx 直接调用
		["npx vite", "vite"],
		["npx vite --port 5173", "vite"],
		["npx next dev", "next dev"],
		["npx nuxt dev", "nuxt dev"],
		["npx ng serve", "ng serve"],
		["npx webpack serve", "webpack serve"],
		["npx webpack-dev-server", "webpack-dev-server"],
		// dev server：语言内置 serve
		["python -m http.server 8080", "http.server"],
		["python3 manage.py runserver", "runserver"],
		["flask run", "flask run"],
		["rails server", "rails server"],
		["rails s -p 3001", "rails server"],
		["php artisan serve", "artisan serve"],
		// 显式 watch flags（直跑形态；npx vitest/jest --watch 会被 force-test 组先命中，
		// 两组动作一致都是强制后台，此处用直跑形态验证 watch 条目本身）
		["vitest --watch", "vitest/jest --watch"],
		["jest --watchAll", "vitest/jest --watch"],
		["tsc --watch", "tsc watch"],
		["tsc -w", "tsc watch"],
		["npx tsc --noEmit --watch", "tsc watch"],
		["sass --watch src:dist", "build --watch"],
		["webpack --watch", "build --watch"],
		["npx esbuild src.js --watch --outdir=dist", "build --watch"],
		// 天然长驻
		["cargo watch -x test", "cargo watch"],
		["watchexec make build", "watchexec"],
		["nodemon server.js", "nodemon"],
		["tail -f /var/log/system.log", "tail -f"],
		["tail -n 100 -f app.log", "tail -f"],
		["tail -F /var/log/syslog", "tail -f"],
		["ngrok http 3000", "ngrok"],
	];
	for (const [command, label] of hitCases) {
		it(`${command} → label '${label}'`, () => {
			const result = match(command, DEFAULT_PATTERNS);
			expect(result).toBeDefined();
			expect(result?.source).toBe("builtin-longrun");
			expect(result?.name).toBe("longrun");
			expect(result?.label).toBe(label);
		});
	}

	const missCases = [
		// dev server 误伤排除：build 有自然退出点
		"npm run build",
		"npx vite build",
		"vite build --watch", // 非 npx 直跑 vite build（罕见形态）不做工具名白名单外的猜测
		"npm run lint",
		"npm run deploy",
		// watch flag 形态排除：显式关 watch / 无 watch flag
		"vitest --watch=false",
		"jest --watchAll=false",
		"tsc --noEmit",
		"sass src:dist",
		// tail 无 -f
		"tail -n 20 app.log",
		"tail app.log",
		// 相似词不误伤
		"tailwind -i input.css",
		"cargo build",
		"watch_node_modules.sh",
		"dev_setup.sh",
	];
	for (const command of missCases) {
		it(`${command} 不命中任何组（build/lint/无 watch flag 有自然退出点或非命令文本）`, () => {
			expect(match(command, DEFAULT_PATTERNS)).toBeUndefined();
		});
	}

	// G3-1 必选后置谓词：显式传入具体测试文件且无 --coverage/--watch 的运行留在前台
	// （秒级即退，强制后台只会让 agent 多等一轮通知）；全量套仍命中见上表
	it("单文件测试运行不命中（npx vitest run src/foo.test.ts）", () => {
		expect(match("npx vitest run src/foo.test.ts", DEFAULT_PATTERNS)).toBeUndefined();
		expect(match("pnpm --filter @x/y exec vitest run --pool=threads src/foo.test.ts", DEFAULT_PATTERNS)).toBeUndefined();
	});

	// 谓词只看命中所在语句段：全量套件不得因复合命令其他段出现 .test. 文件而豁免
	it.each([
		"npx vitest run && cat src/foo.test.ts",
		"npx vitest run; echo src/foo.test.ts",
		"cat src/foo.test.ts && npx vitest run",
	])("复合命令中测试文件不在命中段内 → 仍命中（%s）", (command) => {
		expect(match(command, DEFAULT_PATTERNS)).toBeDefined();
	});

	// 同型段复扫：同一 pattern 首命中段单文件放行时，后段的同型全量段仍须命中
	// （exec 只取首命中会漏判后段，整体留前台全量跑——高耗时形态恰在此处）
	it.each([
		"npx vitest run src/a.test.ts && npx vitest run",
		"npx vitest run src/a.test.ts && npx vitest run --coverage",
		"npm test src/a.test.ts && npm test",
	])("首段单文件、后段同型全量 → 后段命中（%s）", (command) => {
		const result = match(command, DEFAULT_PATTERNS);
		expect(result).toBeDefined();
		expect(result?.source).toBe("builtin-test");
	});

	// 复扫不放宽放行：全部同型段均单文件才留在前台
	it("复合命令中全部同型段均单文件 → 留在前台", () => {
		expect(match("npx vitest run src/a.test.ts && npx vitest run src/b.test.ts", DEFAULT_PATTERNS)).toBeUndefined();
	});

	// flag 契约：复扫正则与首命中同 flags、仅追加 g——非 global flag（如 i）在复扫段
	// 丢失时首命中段带 flag 放行、复扫段无 flag，同型段判定口径劈叉（i 条目下后段
	// 大写形态只有带 i 才能被复扫发现）
	it("非 global flag 条目复扫保持原 flags（后段仅 i 命中形态仍判命中）", () => {
		const flagged: ForcePattern = {
			re: new RegExp("(npx\\s+vitest\\b)", "i"),
			source: "builtin-test",
			name: "vitest",
		};
		const result = match("NPX vitest run src/a.test.ts && NPX vitest run", [flagged]);
		expect(result?.source).toBe("builtin-test");
		expect(result?.name).toBe("vitest");
	});

	// 已含 g 的条目传播时去重，不因重复 flag 构造抛 SyntaxError
	it("已含 g flag 条目复扫去重不抛错", () => {
		const flagged: ForcePattern = {
			re: new RegExp("(npx\\s+vitest\\b)", "g"),
			source: "builtin-test",
			name: "vitest",
		};
		const result = match("npx vitest run src/a.test.ts && npx vitest run", [flagged]);
		expect(result?.source).toBe("builtin-test");
		expect(result?.name).toBe("vitest");
	});

	it("单文件段内带管道 tee 仍留在前台", () => {
		expect(match("npx vitest run src/foo.test.ts | tee out.log", DEFAULT_PATTERNS)).toBeUndefined();
	});

	it("glob 形态不是具体单文件（展开可为全量套）→ 仍转后台", () => {
		const result = match("npx vitest run src/*.test.ts", DEFAULT_PATTERNS);
		expect(result?.source).toBe("builtin-test");
		expect(result?.name).toBe("test");
		expect(result?.label).toBe("vitest");
	});
});

describe("锚定语义（命令位置锚定，防参数文本误伤——强制四例）", () => {
	const cases: Array<{ command: string; hit: boolean; why: string }> = [
		// ① 必须不命中：commit message 参数里的 "npm test" 是文本不是命令
		{ command: `git commit -m "fix: npm test"`, hit: false, why: "参数文本不是命令位置" },
		// ② 必须不命中：watch 是 grep 的参数值，不是 flag
		{ command: "rg --files | grep watch", hit: false, why: "grep watch 的 watch 是参数不是 flag" },
		// ③ 必须命中：&& 之后是新命令起始位
		{ command: "echo hi && npm test", hit: true, why: "&& 之后是命令位置" },
		// ④ 必须命中：行首
		{ command: "npm test", hit: true, why: "行首命令位置" },
	];
	for (const { command, hit, why } of cases) {
		it(`${JSON.stringify(command)} ${hit ? "命中" : "不命中"}（${why}）`, () => {
			expect(match(command, DEFAULT_PATTERNS) !== undefined).toBe(hit);
		});
	}

	it("其余命令位置分隔符（; / || / | / 换行）之后的命令同样命中", () => {
		expect(match("cd /tmp; npm test", DEFAULT_PATTERNS)).toBeDefined();
		expect(match("false || npx vitest", DEFAULT_PATTERNS)).toBeDefined();
		expect(match("git pull\nnpm test", DEFAULT_PATTERNS)).toBeDefined();
		expect(match("rg --files | npx jest", DEFAULT_PATTERNS)).toBeDefined();
		// 引号内的命令文本不命中（引号不是命令分隔符）
		expect(match(`echo "vitest --watch"`, DEFAULT_PATTERNS)).toBeUndefined();
		expect(match(`echo "npm run dev"`, DEFAULT_PATTERNS)).toBeUndefined();
		expect(match(`git commit -m "run dev server"`, DEFAULT_PATTERNS)).toBeUndefined();
		expect(match(`grep tail -f README.md`, DEFAULT_PATTERNS)).toBeUndefined();
		// 词中子串不命中
		expect(match("npm testing", DEFAULT_PATTERNS)).toBeUndefined();
		expect(match("mytsc --watchish", DEFAULT_PATTERNS)).toBeUndefined();
	});
});

describe("合并矩阵（配置开关 × 组）", () => {
	it("零配置：两组内置均生效", () => {
		const patterns = compileForcePatterns([], false);
		expect(match("npm test", patterns)?.source).toBe("builtin-test");
		expect(match("tail -f app.log", patterns)?.source).toBe("builtin-longrun");
	});

	it("disableBuiltinForcePatterns:true：两组内置关闭", () => {
		const patterns = compileForcePatterns([], true);
		expect(match("npm test", patterns)).toBeUndefined();
		expect(match("tail -f app.log", patterns)).toBeUndefined();
		expect(match("npx vite", patterns)).toBeUndefined();
	});

	it("用户正则追加（与内置并存，匹配任一即命中）", () => {
		const patterns = compileForcePatterns(["sleep \\d+"], false);
		expect(match("sleep 999", patterns)?.source).toBe("user");
		// 内置两组不受影响
		expect(match("npm test", patterns)?.source).toBe("builtin-test");
		expect(match("ngrok http 3000", patterns)?.source).toBe("builtin-longrun");
	});

	it("disableBuiltin + 用户正则：仅用户正则生效", () => {
		const patterns = compileForcePatterns(["sleep \\d+"], true);
		expect(match("sleep 999", patterns)?.source).toBe("user");
		expect(match("npm test", patterns)).toBeUndefined();
	});

	it("用户正则同样命令位置锚定：参数文本不误伤、链式后段命中", () => {
		const patterns = compileForcePatterns(["sleep \\d+"], false);
		expect(match("echo sleep 999", patterns)).toBeUndefined();
		expect(match("git commit -m \"sleep 999\"", patterns)).toBeUndefined();
		expect(match("echo hi && sleep 999", patterns)?.source).toBe("user");
	});
});

describe("匹配结果报告（result 文案引用）", () => {
	it("内置命中报组名 + 条目标签", () => {
		expect(describeForceMatch(match("npm test", DEFAULT_PATTERNS)!)).toBe("pattern 'test' (npm test)");
		expect(describeForceMatch(match("tail -f x", DEFAULT_PATTERNS)!)).toBe("pattern 'longrun' (tail -f)");
	});

	it("用户正则报字面量前 40 字符（超长截断加省略号）", () => {
		const short = compileForcePatterns(["sleep \\d+"], true);
		expect(describeForceMatch(match("sleep 1", short)!)).toBe("user pattern 'sleep \\d+'");
		const longPattern = "a".repeat(45);
		const long = compileForcePatterns([longPattern], true);
		const described = describeForceMatch(match("a".repeat(45), long)!);
		expect(described).toBe(`user pattern '${"a".repeat(40)}…'`);
	});
});

// ── 以下用例自独立测试文件并簇（test-growth files 棘轮；断言内容原样保留，仅包一层 describe 隔离顶层 hooks）──
describe("sleep 盲等轮询拦截谓词矩阵（原独立文件并簇）", () => {
/** Source ① 任务投影工厂（只填判定所需字段）。 */
function task(overrides: Partial<{ taskId: string; command: string; sessionId: string; state: string }> = {}) {
	return {
		taskId: overrides.taskId ?? "bt-1",
		command: overrides.command ?? "npx vitest run",
		sessionId: overrides.sessionId ?? "sess-1",
		state: overrides.state ?? "running",
	};
}

/** pending:register entry 构造（落盘形态：customType + data，与 emit 契约一致）。 */
function registerEntry(data: {
	id: string;
	type?: string;
	name?: string;
	sessionId?: string;
	kind?: string;
}) {
	return {
		customType: "pending:register",
		data: {
			id: data.id,
			type: data.type ?? "subagent",
			name: data.name ?? data.id,
			status: "active",
			registeredAt: 1700000000000,
			sessionId: data.sessionId ?? "sess-1",
			...(data.kind !== undefined ? { kind: data.kind } : {}),
		},
	};
}

/** pending:unregister entry 构造（注销落盘，抵消同 id register）。 */
function unregisterEntry(id: string) {
	return {
		customType: "pending:unregister",
		data: { id, reason: "completed" },
	};
}

function input(overrides: Partial<WaitableWorkInput> = {}): WaitableWorkInput {
	return {
		tasks: overrides.tasks ?? [],
		entries: overrides.entries ?? [],
		currentSessionId: overrides.currentSessionId ?? "sess-1",
	};
}

describe("拒绝矩阵：isSleepPollingPattern 为真（裸 sleep + 后台任务轮询循环）", () => {
	const cases: Array<[string, string]> = [
		["sleep 30", "裸 sleep"],
		["sleep 5; sleep 5", "连续裸 sleep"],
		["while true; do sleep 10; done", "true 头 + 纯 sleep 体"],
		["for i in $(seq 60); do sleep 5; tail -n 5 background-tasks/bt-1.log; done", "计数器头 + 读 bg 日志"],
		["while true; do sleep 2; ps aux | grep node; done", "true 头 + ps 管道"],
		["until [ -f background-tasks/done ]; do sleep 3; ls background-tasks/*.log; done", "bg 条件头 + ls bg"],
		[
			"while true; do sleep 5; if grep -q DONE background-tasks/bt-1.log; then break; fi; done",
			"体内 if/fi + grep bg",
		],
		["while kill -0 12345; do sleep 1; jobs; done", "kill -0 头 + jobs"],
	];
	for (const [command, label] of cases) {
		it(`${label}: ${command}`, () => {
			expect(isSleepPollingPattern(command)).toBe(true);
		});
	}
});

describe("放行矩阵：isSleepPollingPattern 为假（就绪等待 / 真实业务脚本 / 非轮询形态）", () => {
	const cases: Array<[string, string]> = [
		[
			"for i in $(seq 30); do sleep 1; grep -q READY /tmp/srv.log && break; done",
			"读非 bg 文件的就绪循环（误伤边界收窄的标志性形态）",
		],
		["sleep 2 && cat /tmp/probe.out", "短 sleep + 读探针输出（非裸 sleep）"],
		["while ! nc -z localhost 8080; do sleep 1; done", "端口就绪循环"],
		["while ! curl -sf localhost:8080/health > /dev/null; do sleep 1; done", "HTTP 健康检查循环"],
		["for f in a b c; do sleep 1; cat /etc/hosts; done", "计数器头 + 读系统文件"],
		["node scripts/wait-for-it.mjs", "真实等待脚本（无 sleep 字面量）"],
		["", "空命令"],
		["sleep 1 && npm run build && npx vitest run --coverage", "真实业务脚本链"],
	];
	for (const [command, label] of cases) {
		it(`${label}: ${command}`, () => {
			expect(isSleepPollingPattern(command)).toBe(false);
		});
	}
});

describe("isBareSleepCommand 细分语义", () => {
	it("纯 sleep 带1秒单位小数形态", () => {
		expect(isBareSleepCommand("sleep 1.5")).toBe(true);
		expect(isBareSleepCommand("sleep 2m")).toBe(true);
	});
	it("含任一非 sleep 语句即假", () => {
		expect(isBareSleepCommand("sleep 5; cat background-tasks/bt-1.log")).toBe(false);
	});
	it("空串/纯分隔符为假（空命令不归本拦截）", () => {
		expect(isBareSleepCommand("")).toBe(false);
		expect(isBareSleepCommand(";;")).toBe(false);
	});
});

describe("isBackgroundTaskPollLoop 细分语义", () => {
	it("无循环为假", () => {
		expect(isBackgroundTaskPollLoop("sleep 30")).toBe(false);
	});
	it("残缺循环（缺 done）为假——交 shell 报错", () => {
		expect(isBackgroundTaskPollLoop("while true; do sleep 1;")).toBe(false);
	});
	it("循环体出现非允许语句（读非 bg 文件）为假", () => {
		expect(isBackgroundTaskPollLoop("while true; do sleep 1; cat /etc/hosts; done")).toBe(false);
	});
	it("中性体（echo 进度 + break）仍算轮询体", () => {
		expect(isBackgroundTaskPollLoop("while true; do sleep 5; echo waiting; break; done")).toBe(true);
	});
});

describe("hasWaitableActiveWork：Source ①（本包 task-store 活跃任务）", () => {
	it("本会话活跃 bash 任务 → 真，收集 taskId", () => {
		const result = hasWaitableActiveWork(input({ tasks: [task()] }));
		expect(result.waitable).toBe(true);
		expect(result.taskIds).toEqual(["bt-1"]);
	});
	it("他会话任务 → 假", () => {
		expect(hasWaitableActiveWork(input({ tasks: [task({ sessionId: "sess-2" })] })).waitable).toBe(false);
	});
	it("终态任务（exited）→ 假", () => {
		expect(hasWaitableActiveWork(input({ tasks: [task({ state: "exited" })] })).waitable).toBe(false);
	});
	it("终态任务（orphaned）→ 假", () => {
		expect(hasWaitableActiveWork(input({ tasks: [task({ state: "orphaned" })] })).waitable).toBe(false);
	});
	it("命中 force-longrun 的命令（pnpm dev）→ 假（dev server 无自然退出点，不当等待对象）", () => {
		expect(
			hasWaitableActiveWork(input({ tasks: [task({ command: "pnpm dev", taskId: "bt-dev" })] })).waitable,
		).toBe(false);
	});
	it("命中 force-test 的命令照常计入（有自然退出点，正是盲等高发场景）", () => {
		expect(
			hasWaitableActiveWork(input({ tasks: [task({ command: "npx vitest run", taskId: "bt-t" })] })).waitable,
		).toBe(true);
	});
	it("未知状态串按非终态处理（无法证明已结束就不当已结束）", () => {
		expect(hasWaitableActiveWork(input({ tasks: [task({ state: "???" })] })).waitable).toBe(true);
	});
});

describe("hasWaitableActiveWork：Source ②（session entries pending 差集）", () => {
	it("本会话活跃 subagent 登记 → 真", () => {
		expect(
			hasWaitableActiveWork(input({ entries: [registerEntry({ id: "sa-1", type: "subagent" })] })).waitable,
		).toBe(true);
	});
	it("type=bash 跳过（bash 域归 Source ① 唯一裁决）", () => {
		expect(
			hasWaitableActiveWork(input({ entries: [registerEntry({ id: "bt-9", type: "bash" })] })).waitable,
		).toBe(false);
	});
	it("kind=lifetime 跳过（长存会话死亡债权非等待对象）", () => {
		expect(
			hasWaitableActiveWork(
				input({ entries: [registerEntry({ id: "life-1", type: "session", kind: "lifetime" })] }),
			).waitable,
		).toBe(false);
	});
	it("他会话 sessionId 跳过（fork 继承残留）", () => {
		expect(
			hasWaitableActiveWork(
				input({ entries: [registerEntry({ id: "sa-2", sessionId: "parent-sess" })] }),
			).waitable,
		).toBe(false);
	});
	it("register 被 pending:unregister 抵消 → 假", () => {
		expect(
			hasWaitableActiveWork(
				input({
					entries: [registerEntry({ id: "sa-3" }), unregisterEntry("sa-3")],
				}),
			).waitable,
		).toBe(false);
	});
	it("缺 type 视为可等待", () => {
		const entry = {
			customType: "pending:register",
			data: {
				id: "odd-1",
				name: "odd-1",
				status: "active",
				registeredAt: 1700000000000,
				sessionId: "sess-1",
			},
		};
		expect(hasWaitableActiveWork(input({ entries: [entry] })).waitable).toBe(true);
	});
});

describe("hasWaitableActiveWork：两源合集语义", () => {
	it("两源皆空 → 假", () => {
		const result = hasWaitableActiveWork(input());
		expect(result.waitable).toBe(false);
		expect(result.taskIds).toEqual([]);
	});
	it("任一来源非空 → 真", () => {
		expect(
			hasWaitableActiveWork(
				input({ entries: [registerEntry({ id: "sa-4" })], tasks: [task({ sessionId: "other" })] }),
			).waitable,
		).toBe(true);
	});
});

describe("buildSleepPollRejection：文案契约", () => {
	it("含任务 id（最多 3 个）与 collect_results 指引", () => {
		const text = buildSleepPollRejection(["bt-a", "bt-b", "bt-c", "bt-d"]);
		expect(text).toContain("bt-a");
		expect(text).toContain("bash_output {task_id:\"<id>\"}");
		expect(text).toContain("collect_results");
		// 只列前 3 个 id
		expect(text).not.toContain("bt-d");
	});
	it("含直接结束本轮等唤醒的一步替代，无「稍后重试」类措辞", () => {
		const text = buildSleepPollRejection(["bt-a"]);
		expect(text).toContain("End this turn now");
		expect(text).toContain("completion notification");
		expect(/retry later|wait and retry|re-?sleep/i.test(text)).toBe(false);
	});
	it("空 id 列表（仅 Source ② 命中）退化为无 id 文案", () => {
		const text = buildSleepPollRejection([]);
		expect(text).toContain("collect_results");
		expect(text).not.toContain("task_id");
	});

	// [pending-hold] 子代理语境分流：TAIJI_AGENT_SUBAGENT=1（引擎 spawn 子代理时注入）
	// → 文案说明「回合保持开放，完成事件唤醒下一轮」并提示 collect_results 原地等；
	// 交互式主会话保持现行文案。测试后清 env 防跨用例残留。
	it("[pending-hold] 子代理语境：释放指引改为回合保持开放 + collect_results 原地等", () => {
		const prev = process.env.TAIJI_AGENT_SUBAGENT;
		process.env.TAIJI_AGENT_SUBAGENT = "1";
		try {
			const text = buildSleepPollRejection(["bt-a"]);
			expect(text).toContain("agent round stays open");
			expect(text).toContain("completion notification will wake you");
			expect(text).toContain("collect_results");
			expect(/retry later|wait and retry/i.test(text)).toBe(false);
		} finally {
			if (prev === undefined) delete process.env.TAIJI_AGENT_SUBAGENT;
			else process.env.TAIJI_AGENT_SUBAGENT = prev;
		}
	});
});
})
