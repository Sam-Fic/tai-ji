// src/__tests__/parity-bundle.test.ts —— 透传等价姊妹件合并载体（机械合并产物：同目录合并，
// pi-coding-agent 零 mock 真载 import 语义不变）；源文件见各节横幅。重名顶层标识符已加 _m2
// 后缀（沿 session-model-bundle 先例）。
//
// 合并依据（集成组合并分析报告 ext-base-tool-enhance §2 A 组，报告存 workspace .tmp/integration-merge-analysis/，不入库）：两源文件互指姊妹（user-bash
// 头注「同先例 parity」）、同款 INSTANT_EOF_BUDGET_MS=3000 与 stdin 立即 EOF 断言文案、同三
// 夹具（AGENT_DIR/DATA_DIR/CWD 各自 mkdtemp，前缀 bte-parity-* / bte-ubash-*）、同为全包仅有
// 的零 vi.mock 真载 pi-coding-agent 文件——合并省掉一次 31M pi 包 ESM 图重复首载；四常量
// （PROCESS_CASE_TIMEOUT / STDIN_TRAP_TIMEOUT / INSTANT_EOF_BUDGET_MS / TRUNCATION_LINES）
// 两源逐字同值同注释，去重为单一声明。
//
// 门控语义（改写两源文件头「不挂 TAIJI_TEST_INTEGRATION 门控，默认组真跑」的失效声明）：两
// 源文件已随 commit a6b9f9c41 入 test-guard/integration-fs-pool.json 池，默认档不再收集，原
// 「默认组真跑」承诺已不成立。现行形态 = 真子进程集成（每用例 spawn 官方 bash 工具链或真
// taiji-fg-wrap），全部命令立即完成、无真实时钟等待窗口（挂住形态 = 失败场景，靠显式上界
// 变红）；真进程守护随 2026-12-03 用户裁决（单测只留 mock 型）移入集成档：本件依赖池排除
// 存在于默认档之外，TAIJI_TEST_INTEGRATION=1（CI 与本地手动）真跑——skip 形态会让六族/
// 透传守护静默失效，故门控由池排除承载而非 describe.skipIf。
//
// 本件本体 ~2.8s（> 2s）：必须保持 mkdtemp 夹具形态在册（fs-pool 判据）——掉池即以「新文件」
// 身份进默认档口径，撞 test-growth-gate 2s 新文件地板。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { BashOperations, ExtensionContext, UserBashEvent } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, createLocalBashOperations, truncateTail } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearConfigCache } from "@zhushanwen/pi-ext-kit/config";

import { createBashOverrideToolDefinition } from "../bash-tool.ts";
import { resetNotifyForTest } from "../background/notify.ts";
import { getRegistryPath, readRegistry } from "../background/registry.ts";
import { clearTaskStoreForTest, getAllTasks } from "../background/task-store.ts";
import { handleUserBash } from "../user-bash-interceptor.ts";

// ── 姊妹件同款常量（两源文件逐字同值同注释，去重单声明）──

/** 真进程用例显式上界（正常形态实测远低于此；vitest 默认 5s 略紧，真进程链给余量）。 */
const PROCESS_CASE_TIMEOUT = 10_000;
/** stdin 族上界：包装 stdio 误配 pipe 时 head -n 1 挂住至超时 → 由本上界变红（守护语义本体）。 */
const STDIN_TRAP_TIMEOUT = 15_000;
/** 「立即 EOF」耗时判据：官方探针 0.08s 量级，两形态合计仍远小于显式上界。 */
const INSTANT_EOF_BUDGET_MS = 3_000;
/** 截断族触发行数（> DEFAULT_MAX_LINES=2000、总字节 < 50KB → truncatedBy "lines"）。 */
const TRUNCATION_LINES = 3000;

// ======================================================================
// ← src/__tests__/parity-equivalence.test.ts（工具层：u-wrapper × u-injector 官方 vs 包装）
// ======================================================================

const SESSION_ID = "sess-parity";

// 空 agentDir → base-tool-enhance 配置文件不存在 → 全默认（idleBackgroundSec=600，短命令
// 不触发空闲阈值；用户机器真实 ~/.pi 配置不得影响本测试的分流判定）
const AGENT_DIR = mkdtempSync(join(tmpdir(), "bte-parity-agent-"));
// 改写层三文件（cmd.sh/状态文件/日志）落点隔离
const DATA_DIR = mkdtempSync(join(tmpdir(), "bte-parity-data-"));
// 官方 ops.exec 的 cwd（fsAccess 前置校验，必须存在）
const CWD = mkdtempSync(join(tmpdir(), "bte-parity-cwd-"));
const TASKS_DIR = dirname(getRegistryPath(DATA_DIR, SESSION_ID));

type OfficialCtx = {
	cwd: string;
	sessionManager: {
		getSessionId: () => string;
		getSessionFile: () => undefined;
	};
}

/**
 * 两形态共用的 execute ctx。getSessionFile 是官方 resolveSpawnContext 的调用点
 * （pi bash.js resolveSpawnContext：sessionFile falsy → PI_SESSION_FILE 不注入），
 * 两形态传同形 ctx → PI_SESSION_ID 注入值一致（env 对齐）。
 */
function createCtx(): OfficialCtx {
	return {
		cwd: CWD,
		sessionManager: {
			getSessionId: () => SESSION_ID,
			getSessionFile: () => undefined,
		},
	};
}

/** 官方直跑形态：pi 真工厂直接 execute（timeout 缺省 = 官方无超时语义，与包装跑同参形态）。 */
async function runOfficial(command: string): Promise<unknown> {
	const official = createBashToolDefinition(CWD);
	return official.execute("parity-official", { command, timeout: undefined }, undefined, undefined, createCtx() as never);
}

/**
 * 包装跑形态：经真实改写层（A5 格）→ 真 taiji-fg-wrap → 真实状态文件收尾。
 * 附带零感知断言（V3 同族语义）：正常完成路径 B2 不登记、background-tasks/ 无本次残留。
 */
async function runWrapped(command: string): Promise<unknown> {
	const override = createBashOverrideToolDefinition();
	const result = await override.execute("parity-wrapped", { command }, undefined, undefined, createCtx() as never);
	expect(getAllTasks(), `包装跑正常完成不应登记后台任务（command: ${command}）`).toHaveLength(0);
	const residue = existsSync(TASKS_DIR) ? readdirSync(TASKS_DIR) : [];
	expect(residue, `包装跑正常完成后 background-tasks/ 应零残留（B2 三文件清理；command: ${command}）`).toEqual([]);
	return result;
}

/** 官方截断临时文件路径每次运行随机（tmpdir/pi-bash-*），逐字比对前归一化为占位。 */
function normalizeFullOutputPath(text: string): string {
	return text.replace(/Full output: [^\]\n]+/g, "Full output: <FULL_OUTPUT_PATH>");
}

/** 两形态等价口径的归一化结果形态。 */
type ParityResult = {
	text: string;
	output: string | undefined;
	exitCode: number | undefined;
	isError: boolean | undefined;
	/** structuredContent.truncated（output 字段 1MB 上限口径，独立于 display 截断） */
	structuredTruncated: boolean | undefined;
	/**
	 * details.truncation（display 截断元数据）。官方 TruncationResult 接口无任何路径
	 * 字段（pi truncate.d.ts：content/truncated/truncatedBy/…/maxBytes），extract 处
	 * 全量逐字段比对即可；对 fullOutputPath 的 delete 是防御性预留——pi 若把路径字段
	 * 移入 truncation 则自动剔除，现状为无害 no-op（见 extract 内注释）。
	 */
	truncation: Record<string, unknown> | undefined;
	hasDisplayFullOutput: boolean;
}

function extract(result: unknown): ParityResult {
	const r = result as {
		content?: Array<{ type: string; text?: string }>;
		details?: { truncation?: Record<string, unknown>; fullOutputPath?: string } | undefined;
		structuredContent?: {
			output?: string;
			truncated?: boolean;
			// 官方仅在 structured truncated 时携带该随机临时路径（pi bash.js 组装
			// structuredContent 的条件展开）；路径值随机不可比，存在性已由
			// structuredTruncated 等价断言间接覆盖——故声明形态但不提取不比对
			full_output_path?: string;
			exit_code?: number;
		};
		isError?: boolean;
	};
	const textBlock = r.content?.find((block) => block.type === "text");
	const truncationRaw = r.details?.truncation;
	let truncation: Record<string, unknown> | undefined;
	if (truncationRaw !== undefined) {
		truncation = { ...truncationRaw };
		// 官方布局中 fullOutputPath 在 details 顶层（pi bash.js formatOutput：
		// details = { truncation, fullOutputPath }），TruncationResult 无该字段，本行
		// 现状为 no-op；保留为防御性预留——pi 若将路径字段移入 truncation，此处自动
		// 剔除，随机路径仍不进入逐字段比对。顶层路径的存在性另经 hasDisplayFullOutput
		// 只比真假、不比路径值（随机 tmpdir 不可逐字相等）
		delete truncation.fullOutputPath;
	}
	return {
		text: normalizeFullOutputPath(textBlock?.text ?? ""),
		output:
			r.structuredContent?.output === undefined
				? undefined
				: normalizeFullOutputPath(r.structuredContent.output),
		exitCode: r.structuredContent?.exit_code,
		isError: r.isError,
		structuredTruncated: r.structuredContent?.truncated,
		truncation,
		hasDisplayFullOutput: r.details?.fullOutputPath !== undefined,
	};
}

/** 逐字比对（验收条款：不一致时断言消息含差异上下文——首个差异点邻域 + 双方全文，JSON.stringify 让不可见字符显形）。 */
function assertVerbatim(label: string, field: "text" | "output", official: ParityResult, wrapped: ParityResult): void {
	const a = official[field] ?? "";
	const b = wrapped[field] ?? "";
	if (a === b) return;
	let firstDiff = 0;
	const min = Math.min(a.length, b.length);
	while (firstDiff < min && a[firstDiff] === b[firstDiff]) firstDiff++;
	const ctxFrom = Math.max(0, firstDiff - 60);
	const ctx = (s: string) => JSON.stringify(s.slice(ctxFrom, firstDiff + 120));
	throw new Error(
		`${label}: ${field} 官方直跑与包装跑逐字不一致（首个差异索引 ${firstDiff}；` +
			`官方长度 ${a.length} / 包装长度 ${b.length}）\n` +
			`官方直跑差异上下文: ${ctx(a)}\n包装跑差异上下文:   ${ctx(b)}\n` +
			`官方直跑全文: ${JSON.stringify(a)}\n包装跑全文:   ${JSON.stringify(b)}`,
	);
}

/** 全量等价断言：text + structuredContent.output 逐字 + 退出码/错误态/截断元数据一致。 */
function assertParity(label: string, command: string, official: ParityResult, wrapped: ParityResult): void {
	assertVerbatim(label, "text", official, wrapped);
	if (official.output !== undefined || wrapped.output !== undefined) {
		assertVerbatim(label, "output", official, wrapped);
	}
	expect(wrapped.exitCode, `${label} exit_code 两形态等价（command: ${JSON.stringify(command)}）`).toBe(
		official.exitCode,
	);
	expect(wrapped.isError, `${label} isError 两形态等价（command: ${JSON.stringify(command)}）`).toBe(
		official.isError,
	);
	expect(wrapped.structuredTruncated, `${label} structuredContent.truncated 两形态等价（command: ${JSON.stringify(command)}）`).toBe(
		official.structuredTruncated,
	);
	expect(wrapped.truncation, `${label} 截断元数据等价（官方 TruncationResult 无路径字段，全量逐字段；command: ${JSON.stringify(command)}）`).toEqual(
		official.truncation,
	);
	expect(wrapped.hasDisplayFullOutput, `${label} display 截断的 Full output 存在性两形态一致（command: ${JSON.stringify(command)}）`).toBe(
		official.hasDisplayFullOutput,
	);
}

async function runBoth(command: string): Promise<[ParityResult, ParityResult]> {
	const official = extract(await runOfficial(command));
	const wrapped = extract(await runWrapped(command));
	return [official, wrapped];
}

function parityBeforeEach(): void {
	vi.stubEnv("PI_CODING_AGENT_DIR", AGENT_DIR);
	vi.stubEnv("TAIJI_AGENT_DATA_DIR", DATA_DIR);
	clearConfigCache();
}

function parityAfterEach(): void {
	vi.unstubAllEnvs();
	clearTaskStoreForTest();
}

function parityAfterAll(): void {
	for (const dir of [AGENT_DIR, DATA_DIR, CWD]) {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	}
}

// 六族用例（§6.3 断言 #3）：stdout 多行 / 退出码（exit 0 与非零）/ 截断脚注 /
// "(no output)" 占位 / 非零退出状态行 / stdin 立即 EOF。
// stdin 族前提 = 默认 commandTransport 非 stdin（官方 spawn stdio ["ignore",...]，
// pi bash.js:67；macOS getShellConfig 固定 /bin/bash，非 legacy WSL stdin 路径）——
// 包装 spawn stdio 误配为 pipe 时 head -n 1 挂住，由用例显式超时上界变红。
//
// 逐字比对口径：content text 与 structuredContent.output（截断形态把官方每次随机的
// Full output 临时文件路径归一化后比对，脚注形态本身逐字）+ 退出码 / 错误态 / 截断元
// 数据一致。截断双口径均覆盖：details.truncation 是 display 截断（2000 行 / 50KB，
// OutputAccumulator snapshot）；structuredContent.truncated 是 output 字段的 1MB 上限
// 口径（readFullOutput 返回，与 display 截断独立）。官方
// structuredContent.wall_time_seconds 每次运行必变，结构性不在等价口径内。
//
// 守护边界前提（分流正确性不在本文件守护面）：wrapped 形态真走包装的前提 = A5 判定
// 不回落（非子代理进程 / 非 win32 / idleBackgroundSec 非 null）。runWrapped 的两条
// 零感知断言（无登记条目、background-tasks/ 零残留）在「真包装后 B2 清理」与「A5
// 判定回落官方原生（分流回归：A6 子代理 env 污染 / N3 配置解析漂移 / A7 平台判定）」
// 两种形态下终态相同——比对退化为官方 vs 官方恒绿。因此单跑本文件的绿灯不排除分流
// 回归；矩阵 A 分流正确性由 injector 域测试承载（injector-foreground-branch.test.ts，
// 挂 TAIJI_TEST_INTEGRATION 门控）、wrapper 真跑形态由 wrapper 域门控测试承载
// （wrapper-foreground-idle.test.ts）——三层并存时该盲区闭合，单跑时依赖本声明知情。
describe("透传等价：官方直跑 vs 包装跑逐字一致（§6.3 断言 #3 / A5 公理）", () => {
	beforeEach(parityBeforeEach);
	afterEach(parityAfterEach);
	afterAll(parityAfterAll);

	it(
		"族1 stdout 多行输出逐字一致",
		{ timeout: PROCESS_CASE_TIMEOUT },
		async () => {
			const [official, wrapped] = await runBoth("printf 'parity-line-1\\nparity-line-2\\nparity-line-3\\n'");

			assertParity("族1", "printf 三行", official, wrapped);
			expect(official.text).toContain("parity-line-1");
			expect(official.text).toContain("parity-line-2");
			expect(official.text).toContain("parity-line-3");
		},
	);

	it(
		"族2a 退出码透传：exit 0",
		{ timeout: PROCESS_CASE_TIMEOUT },
		async () => {
			const [official, wrapped] = await runBoth("echo parity-ok");

			assertParity("族2a", "echo parity-ok", official, wrapped);
			expect(official.exitCode).toBe(0);
			expect(official.isError).toBeFalsy();
		},
	);

	it(
		"族2b 退出码透传：非零 exit 7",
		{ timeout: PROCESS_CASE_TIMEOUT },
		async () => {
			const [official, wrapped] = await runBoth("exit 7");

			assertParity("族2b", "exit 7", official, wrapped);
			expect(official.exitCode).toBe(7);
			expect(official.isError).toBe(true);
		},
	);

	it(
		"族3 截断脚注形态（3000 行触发官方 lines 截断，脚注经路径归一化后逐字一致）",
		{ timeout: PROCESS_CASE_TIMEOUT },
		async () => {
			const [official, wrapped] = await runBoth(`seq 1 ${TRUNCATION_LINES}`);

			// display 截断路径真实触发（details.truncation 口径；输出经官方同一
			// OutputAccumulator 管道，包装抄送流一并参与计数——3000 行 > 2000 行上限）
			expect(official.truncation?.truncated).toBe(true);
			expect(official.truncation?.totalLines).toBe(TRUNCATION_LINES);
			expect(official.truncation?.truncatedBy).toBe("lines");
			assertParity(`族3`, `seq 1 ${TRUNCATION_LINES}`, official, wrapped);
			// 脚注形态本身：尾部 2000 行 + Full output 归一化占位（官方每次随机临时路径，结构性不同一）
			expect(official.text).toMatch(
				new RegExp(
					`\\[Showing lines \\d+-${TRUNCATION_LINES} of ${TRUNCATION_LINES}\\. Full output: <FULL_OUTPUT_PATH>\\]$`,
				),
			);
		},
	);

	it(
		"族4 零输出命令的 \"(no output)\" 占位逐字一致",
		{ timeout: PROCESS_CASE_TIMEOUT },
		async () => {
			const [official, wrapped] = await runBoth("true");

			assertParity("族4", "true", official, wrapped);
			expect(official.text).toBe("(no output)");
		},
	);

	it(
		"族5 非零退出状态行形态逐字一致（前置输出 + Command exited with code N）",
		{ timeout: PROCESS_CASE_TIMEOUT },
		async () => {
			const [official, wrapped] = await runBoth("echo before-fail; exit 3");

			assertParity("族5", "echo before-fail; exit 3", official, wrapped);
			expect(official.exitCode).toBe(3);
			expect(official.text).toContain("before-fail");
			expect(official.text).toContain("Command exited with code 3");
		},
	);

	it(
		"族6 stdin 立即 EOF：head -n 1 两形态立即返回且结果逐字一致（stdio 误配 pipe 时挂住，由显式上界变红）",
		{ timeout: STDIN_TRAP_TIMEOUT },
		async () => {
			const startedAt = Date.now();
			const [official, wrapped] = await runBoth("head -n 1");
			const elapsedMs = Date.now() - startedAt;

			assertParity("族6", "head -n 1", official, wrapped);
			expect(official.exitCode).toBe(0);
			// 「立即」耗时判据：官方 stdin=ignore 探针 0.08s 量级；包装 stdio 误配 pipe 时
			// head -n 1 挂住 → 本用例先撞 STDIN_TRAP_TIMEOUT 变红，耗时断言作为快路径复核
			expect(
				elapsedMs,
				`stdin 族应立即 EOF 返回（两形态合计 ${elapsedMs}ms ≥ ${INSTANT_EOF_BUDGET_MS}ms 即非立即——检查包装 spawn 是否把 stdio 误配为 pipe）`,
			).toBeLessThan(INSTANT_EOF_BUDGET_MS);
		},
	);
});

// ======================================================================
// ← src/__tests__/user-bash-interceptor.test.ts（exec 层：`!` 命令 user_bash 拦截层）
// ======================================================================

// 被测对象 = user-bash-interceptor.ts（handler 格判定 / fail-open / operations.exec
// 包装执行）。覆盖：
//   RL6 fail-open 恰好一次执行（cmd.sh 写入失败注入 → handler undefined → 官方执行
//       恰好一条、无 wrapper、无登记）
//   RL4 回执契约 fail-open 半边（handler undefined → 官方执行正常 resolve = pi 侧
//       settled 回执的 exec 侧前提；转后台半边 = settled 已执行已收尾，见
//       background-lifecycle.test.ts 门控组）
//   RL7 透传等价测试族（先例 parity-equivalence 同款形态移植到 user_bash
//       exec 层：包装 ops vs 官方 createLocalBashOperations 直跑，stdout/退出码/
//       截断/stdin 立即 EOF 逐字比对）
//   正常完成零登记 + `!!` 零分叉记录用例
//
// 与先例 parity 的形态差异（豁免项同步调整，结构性豁免同源）：user_bash 的官方组装
// 层是 executeBashWithOperations（pi bash-executor），不在包名导出面——两端 exec 层
// 直接比对（onData 累积字节流 + exitCode），组装层（滚动缓冲 + truncateTail）对两
// 形态是同一官方函数同一参数形态，构造性一致；截断族以包根导出的官方 truncateTail
// 对两端累积流各组装一次，断言 output/truncated 口径一致（双层截断语义：结果文本以
// 官方截断为准——wrapper 落盘全量、官方滚动缓冲 + 截断，检查点口径的等价性验证）。
// 先例四项结构性豁免中「随机临时文件路径 / 耗时字段」在 exec 层不存在（那是工具层
// OutputAccumulator / structuredContent 的产物），无需归一化；「stderr/stdout 混流
// 交错顺序」两端物理通道不同（官方双管道 vs wrapper 单日志文件顺序），比对命令全部
// 单流形态（与先例同款规避），混流顺序不在等价口径内。

const SESSION_ID_m2 = "sess-user-bash";

// 空 agentDir → base-tool-enhance 配置文件不存在 → 全默认（idleBackgroundSec=600，
// 短命令不触发空闲阈值；用户机器真实 ~/.pi 配置不得影响本测试的判定）
const AGENT_DIR_m2 = mkdtempSync(join(tmpdir(), "bte-ubash-agent-"));
const DATA_DIR_m2 = mkdtempSync(join(tmpdir(), "bte-ubash-data-"));
// 官方 ops.exec 的 cwd（fsAccess 前置校验，必须存在）；wrapper spawn cwd 同源
const CWD_m2 = mkdtempSync(join(tmpdir(), "bte-ubash-cwd-"));
const TASKS_DIR_m2 = dirname(getRegistryPath(DATA_DIR_m2, SESSION_ID_m2));

function createEvent(command: string, excludeFromContext = false): UserBashEvent {
	return { type: "user_bash", command, excludeFromContext, cwd: CWD_m2 };
}

function createCtx_m2(): ExtensionContext {
	return { sessionManager: { getSessionId: () => SESSION_ID_m2 } } as unknown as ExtensionContext;
}

/** handler 直跑（ctx 与事件 cwd 同源）。 */
function runHandler(command: string, excludeFromContext = false) {
	return handleUserBash(createEvent(command, excludeFromContext), createCtx_m2());
}

/** exec 层两端共用的采集形态：onData 累积字节 + exec 返回值。 */
interface ExecRun { // oe-exempt:20261101:test:测试侧ExecRun 形态锚 = pi 官方 operations.exec 参数结构的测试副本（跨包不可达），供包装器行为对拍

	chunks: Buffer[];
	exitCode: number | null;
}

async function execAndCollect(exec: BashOperations["exec"], command: string): Promise<ExecRun> {
	const chunks: Buffer[] = [];
	const result = await exec(command, CWD_m2, { onData: (chunk: Buffer) => chunks.push(chunk) });
	return { chunks, exitCode: result.exitCode };
}

/** 官方直跑形态：pi 官方本地 ops（rpc-mode 无 operations 时的官方执行本体）。 */
function runOfficial_m2(command: string): Promise<ExecRun> {
	return execAndCollect(createLocalBashOperations().exec, command);
}

/** 包装跑形态：经真实 handler（格判定 + 构造）返回的 operations.exec。 */
async function runWrapped_m2(command: string, excludeFromContext = false): Promise<ExecRun> {
	const handlerResult = runHandler(command, excludeFromContext);
	expect(handlerResult, "包装格判定应命中（主会话 + darwin + idle 非 null）").toMatchObject({ operations: expect.anything() });
	const operations = (handlerResult as { operations: BashOperations }).operations;
	return execAndCollect(operations.exec, command);
}

function ubashBeforeEach(): void {
	delete process.env.TAIJI_AGENT_SUBAGENT;
	vi.stubEnv("PI_CODING_AGENT_DIR", AGENT_DIR_m2);
	vi.stubEnv("TAIJI_AGENT_DATA_DIR", DATA_DIR_m2);
	clearConfigCache();
}

function ubashAfterEach(): void {
	vi.unstubAllEnvs();
	clearTaskStoreForTest();
	resetNotifyForTest();
	clearConfigCache();
	// fail-open 注入的只读态恢复（rmSync 需要写权限）
	if (existsSync(TASKS_DIR_m2)) chmodSync(TASKS_DIR_m2, 0o700);
}

function ubashAfterAll(): void {
	for (const dir of [AGENT_DIR_m2, DATA_DIR_m2, CWD_m2]) {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	}
}

// ──────────────────────── 包装格判定（U2 检查点：与矩阵 A 格次共享配置读取）────────────────────────

describe("包装格判定（`!` 通道全量包装格 + 共享配置）", () => {
	beforeEach(ubashBeforeEach);
	// 同 describe 内 afterEach 按 LIFO 执行：本节 own 清理先跑，成员级收尾（ubashAfterEach）后跑
	// ——与两源文件「describe own afterEach → 文件级 afterEach」的原顺序一致
	afterEach(ubashAfterEach);
	afterEach(() => {
		// 判定用例只调 handler（构造 cmd.sh）不消费 operations——生产契约上游必然调
		// exec（rpc-mode 返回 operations 即进 executeBash），单测层不消费的构造产物
		// 在此清理，防污染零登记断言
		if (existsSync(TASKS_DIR_m2)) rmSync(TASKS_DIR_m2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	it("主会话 + darwin + idle 非 null → 返回 { operations }（`!` 通道无 timeout/background/白名单概念，包装格全量）", () => {
		const result = runHandler("echo ok");
		expect(result).toMatchObject({ operations: expect.anything() });
		expect(result).not.toHaveProperty("result"); // result 完全接管已否决（D4）
	});

	it("子代理进程 → undefined 走官方执行（与 A6 同源 isSubagentProcess）", () => {
		process.env.TAIJI_AGENT_SUBAGENT = "1";
		expect(runHandler("echo ok")).toBeUndefined();
	});

	it("win32 → undefined 走官方执行（A7 沿袭）", async () => {
		const original = process.platform;
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		try {
			expect(runHandler("echo ok")).toBeUndefined();
		} finally {
			Object.defineProperty(process, "platform", { value: original, configurable: true });
		}
	});

	it("idleBackgroundSec=null（用户显式关闭）→ undefined 走官方执行（opt-out 同享回落）", () => {
		const dir = mkdtempSync(join(tmpdir(), "bte-ubash-cfg-"));
		try {
			vi.stubEnv("PI_CODING_AGENT_DIR", dir);
			const configPath = join(dir, "config", "base-tool-enhance-ext-config.json");
			mkdirSync(dirname(configPath), { recursive: true });
			writeFileSync(configPath, `${JSON.stringify({ idleBackgroundSec: null })}\n`, "utf8");
			clearConfigCache();
			expect(runHandler("echo ok")).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
			clearConfigCache();
		}
	});

	it("`!!`（excludeFromContext=true）→ 同样返回 { operations }（两档零分叉记录用例，N3）", () => {
		expect(runHandler("!!echo secret", true)).toMatchObject({ operations: expect.anything() });
	});
});

// ──────────────────────── RL6 fail-open 恰好一次执行 ────────────────────────

describe("RL6 fail-open：构造失败 → 官方执行恰好一次（AX5 无双执行）", () => {
	beforeEach(ubashBeforeEach);
	afterEach(ubashAfterEach);

	it("cmd.sh 写入失败注入（tasksDir 只读）→ handler undefined + 无登记 + 官方执行成功一条", { timeout: PROCESS_CASE_TIMEOUT }, async () => {
		mkdirSync(TASKS_DIR_m2, { recursive: true });
		chmodSync(TASKS_DIR_m2, 0o500); // 只读：writeFileSync(cmd.sh) 抛 EACCES（V8 注入形态）

		// handler fail-open：构造异常 catch → undefined（官方执行接管）
		expect(runHandler("echo fail-open-ok")).toBeUndefined();

		// 无登记、无 wrapper 进程产物（后台任务表与 registry 均空——无双执行证据）
		expect(getAllTasks()).toHaveLength(0);
		expect(readRegistry(getRegistryPath(DATA_DIR_m2, SESSION_ID_m2)).size).toBe(0);

		// 官方执行端到端恰好一条：undefined → pi 走 createLocalBashOperations 本地执行
		const official = await runOfficial_m2("echo fail-open-ok");
		expect(official.exitCode).toBe(0);
		expect(Buffer.concat(official.chunks).toString("utf8")).toContain("fail-open-ok");
	});
});

// ──────────────────────── RL4 回执契约（fail-open 半边）────────────────────────

describe("RL4 回执契约：fail-open = settled（已执行已收尾）", () => {
	beforeEach(ubashBeforeEach);
	afterEach(ubashAfterEach);

	it("handler undefined → 官方执行正常 resolve 不 reject（pi 侧 settled 回执的 exec 侧前提；started/rejected 判定不由本层触碰）", { timeout: PROCESS_CASE_TIMEOUT }, async () => {
		mkdirSync(TASKS_DIR_m2, { recursive: true });
		chmodSync(TASKS_DIR_m2, 0o500);
		expect(runHandler("echo settled-check")).toBeUndefined();
		const official = await runOfficial_m2("echo settled-check");
		// resolve + exitCode 0 = 官方组装 BashResult 非取消形态 → rpc success → runtime settled
		expect(official.exitCode).toBe(0);
		chmodSync(TASKS_DIR_m2, 0o700);
	});
});

// ──────────────────────── 正常完成零登记 + 三文件清理 ────────────────────────

describe("正常完成零登记（B2 零感知）", () => {
	beforeEach(ubashBeforeEach);
	afterEach(ubashAfterEach);

	it("短命令经包装跑正常完成 → 不登记 + background-tasks/ 零残留 + 真实退出码透传", { timeout: PROCESS_CASE_TIMEOUT }, async () => {
		const run = await runWrapped_m2("echo user-bash-quick; exit 3");

		// 不登记（正常完成不进后台域）
		expect(getAllTasks()).toHaveLength(0);
		expect(readRegistry(getRegistryPath(DATA_DIR_m2, SESSION_ID_m2)).size).toBe(0);
		// 三文件清理（B2 无登记条目则文件无消费方）
		const residue = existsSync(TASKS_DIR_m2) ? readdirSync(TASKS_DIR_m2) : [];
		expect(residue).toEqual([]);
		// 退出码透传（wrapper wait 的真实退出码）
		expect(run.exitCode).toBe(3);
		expect(Buffer.concat(run.chunks).toString("utf8")).toContain("user-bash-quick");
	});
});

// ──────────────────────── RL7 透传等价测试族（先例形态移植，exec 层两端比对）────────────────────────

describe("RL7 透传等价：包装 ops vs 官方 ops 直跑（exec 层逐字一致）", () => {
	beforeEach(ubashBeforeEach);
	afterEach(ubashAfterEach);
	afterAll(ubashAfterAll);

	it(
		"族1 stdout 多行输出逐字一致",
		{ timeout: PROCESS_CASE_TIMEOUT },
		async () => {
			const command = "printf 'parity-line-1\\nparity-line-2\\nparity-line-3\\n'";
			const [official, wrapped] = await Promise.all([runOfficial_m2(command), runWrapped_m2(command)]);

			expect(Buffer.concat(wrapped.chunks).equals(Buffer.concat(official.chunks))).toBe(true);
			expect(wrapped.exitCode).toBe(official.exitCode);
			expect(official.exitCode).toBe(0);
		},
	);

	it(
		"族2a 退出码透传：exit 0",
		{ timeout: PROCESS_CASE_TIMEOUT },
		async () => {
			const [official, wrapped] = await Promise.all([runOfficial_m2("echo parity-ok"), runWrapped_m2("echo parity-ok")]);

			expect(Buffer.concat(wrapped.chunks).equals(Buffer.concat(official.chunks))).toBe(true);
			expect(wrapped.exitCode).toBe(0);
			expect(wrapped.exitCode).toBe(official.exitCode);
		},
	);

	it(
		"族2b 退出码透传：非零 exit 7",
		{ timeout: PROCESS_CASE_TIMEOUT },
		async () => {
			const [official, wrapped] = await Promise.all([runOfficial_m2("exit 7"), runWrapped_m2("exit 7")]);

			expect(Buffer.concat(wrapped.chunks).equals(Buffer.concat(official.chunks))).toBe(true);
			expect(wrapped.exitCode).toBe(7);
			expect(wrapped.exitCode).toBe(official.exitCode);
		},
	);

	it(
		"族3 截断族：3000 行两端抄送流逐字一致 + 官方 truncateTail 组装口径一致（双层截断语义：结果文本以官方截断为准）",
		{ timeout: PROCESS_CASE_TIMEOUT },
		async () => {
			const command = `seq 1 ${TRUNCATION_LINES}`;
			const [official, wrapped] = await Promise.all([runOfficial_m2(command), runWrapped_m2(command)]);

			// exec 层：wrapper 抄送流与官方管道流逐字一致（抄送不丢不重）
			const officialBytes = Buffer.concat(official.chunks);
			const wrappedBytes = Buffer.concat(wrapped.chunks);
			expect(wrappedBytes.equals(officialBytes)).toBe(true);
			expect(wrapped.exitCode).toBe(official.exitCode);

			// 组装层（官方滚动缓冲 + truncateTail 对两形态同一函数同一形态——构造性
			// 一致，本断言按检查点口径验证「结果文本以官方截断为准」的两端产出一致）：
			// 3000 行 > 2000 行上限 → 双端 truncated + 尾部 2000 行 output 相同
			const officialAssembled = truncateTail(officialBytes.toString("utf8"));
			const wrappedAssembled = truncateTail(wrappedBytes.toString("utf8"));
			expect(officialAssembled.truncated).toBe(true);
			expect(wrappedAssembled.truncated).toBe(officialAssembled.truncated);
			expect(wrappedAssembled.content).toBe(officialAssembled.content);
			expect(wrappedAssembled.totalLines).toBe(TRUNCATION_LINES);
		},
	);

	it(
		"族4 零输出命令：两端累积流均空 + 退出码一致",
		{ timeout: PROCESS_CASE_TIMEOUT },
		async () => {
			const [official, wrapped] = await Promise.all([runOfficial_m2("true"), runWrapped_m2("true")]);

			expect(Buffer.concat(wrapped.chunks)).toEqual(Buffer.concat(official.chunks));
			expect(Buffer.concat(official.chunks)).toHaveLength(0);
			expect(wrapped.exitCode).toBe(0);
			expect(wrapped.exitCode).toBe(official.exitCode);
		},
	);

	it(
		"族5 stdin 立即 EOF：head -n 1 两形态立即返回且流一致（stdio 误配 pipe 时挂住，由显式上界变红）",
		{ timeout: STDIN_TRAP_TIMEOUT },
		async () => {
			const startedAt = Date.now();
			const [official, wrapped] = await Promise.all([runOfficial_m2("head -n 1"), runWrapped_m2("head -n 1")]);
			const elapsedMs = Date.now() - startedAt;

			expect(Buffer.concat(wrapped.chunks).equals(Buffer.concat(official.chunks))).toBe(true);
			expect(wrapped.exitCode).toBe(0);
			expect(wrapped.exitCode).toBe(official.exitCode);
			expect(
				elapsedMs,
				`stdin 族应立即 EOF 返回（两形态合计 ${elapsedMs}ms ≥ ${INSTANT_EOF_BUDGET_MS}ms 即非立即——检查 wrapper spawn 是否把 stdio 误配为 pipe）`,
			).toBeLessThan(INSTANT_EOF_BUDGET_MS);
		},
	);
});
