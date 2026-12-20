// journal-store.test.ts — journal 存储层契约（自愈 / 硬拒 / spill / legacy 守卫）。
//
// 真文件系统协作测试（mkdtemp 自建自清；fs-guard 白名单 tmpdir）→ 集成池
// （TAIJI_TEST_INTEGRATION=1 真跑；登记表 test-guard/integration-fs-pool.json）。

import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

import { JournalCorruptedError, LegacyFormatError, type WorkflowRunEvent } from "../domain/types.ts";
import { generateWorkflowRunId } from "../domain/ids.ts";
import { reduce } from "../domain/reduce.ts";
import { assertNotLegacyRunOnly, listNewFormatRunIds } from "../storage/legacy-guard.ts";
import { JournalWriter, RESULT_SPILL_THRESHOLD_BYTES, readJournalEvents, readJournalText, workflowRunJournalPath } from "../storage/journal-store.ts";
import { setJournalAppendListener } from "../../execution/persistence/journal-notify.ts";
import { SpillWriter, runArtifactsDir } from "../storage/spill.ts";
import { Workflow2Engine, Workflow2Error, type Workflow2EnginePorts } from "../engine/engine.ts";
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../test-guard/integration-gate.ts";

const INTEGRATION_DESCRIBE_SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

const ROOT_SID = "0f0e0d0c-0b0a-0908-0706-050403020100";
const RUN_ID = "wf2-1700000000000-000000000000";

/** 权限类用例在 root 下不成立（root 无视 mode 位）——与 journal-store-robustness 同口径。 */
const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "wf2-journal-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

/** 直接写 journal 文件（绕过 writer，精确控制字节形态）。 */
function writeRawJournal(path: string, lines: string[]): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, lines.join("\n") + "\n", "utf8");
}

function firstFrameLine(): string {
	return JSON.stringify({
		v: 1, seq: 1, ts: 1700000000000, type: "run.created",
		runId: RUN_ID, mainSessionId: ROOT_SID, workflowName: "demo",
		displayScriptPath: "/tmp/demo.js", scriptSource: 'log("x");', args: {},
	});
}

function secondFrameLine(): string {
	return JSON.stringify({ v: 1, seq: 2, ts: 1700000000001, type: "run.logged", level: "log", message: "m2" });
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `readJournalEvents：EOF 撕裂尾自愈 vs 中段损坏硬拒${INTEGRATION_DESCRIBE_SUFFIX}`,
  () => {
	it("末行半行写入（SIGKILL 形态）→ 截断自愈，完整前缀零损失", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		writeRawJournal(path, [firstFrameLine(), secondFrameLine()]);
		appendFileSync(path, '{"v":1,"seq":3,"ts":17', "utf8"); // 半行（无 \n）

		const events = readJournalEvents(path);
		expect(events.length).toBe(2);
		expect(events[0]?.type).toBe("run.created");
		expect(events[1]?.type).toBe("run.logged");

		// 原地截断：文件内容收敛为完整前缀（后续写入从行首开始）
		const after = readFileSync(path, "utf8");
		expect(after.endsWith("\n")).toBe(true);
		expect(after).not.toContain('"seq":3');
	});

	it("末行完整 JSON 但缺 \\n → 语义接受并补 \\n", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		writeRawJournal(path, [firstFrameLine(), secondFrameLine()]);
		appendFileSync(path, JSON.stringify({ v: 1, seq: 3, ts: 1700000000002, type: "run.logged", level: "log", message: "m3" }), "utf8");

		const events = readJournalEvents(path);
		expect(events.length).toBe(3);
		expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
	});

	it("中段坏 JSON → JournalCorruptedError 硬拒（文件零写入）", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		writeRawJournal(path, [firstFrameLine(), '{"v":1,"seq":2,"ts":', secondFrameLine()]);
		const before = readFileSync(path, "utf8");

		expect(() => readJournalEvents(path)).toThrow(JournalCorruptedError);
		expect(readFileSync(path, "utf8")).toBe(before); // 不修改原态
	});

	it("seq 断档 → JournalCorruptedError", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		const gapped = JSON.stringify({ v: 1, seq: 5, ts: 1700000000005, type: "run.logged", level: "log", message: "gap" });
		writeRawJournal(path, [firstFrameLine(), gapped]);
		expect(() => readJournalEvents(path)).toThrow(/seq gap/);
	});

	it("首事件缺失（非 run.created 开场）→ JournalCorruptedError", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		writeRawJournal(path, [secondFrameLine()]);
		expect(() => readJournalEvents(path)).toThrow(JournalCorruptedError);
	});

	it("文件缺失 → JournalCorruptedError（journal file missing）", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		expect(() => readJournalEvents(path)).toThrow(JournalCorruptedError);
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `JournalWriter：串行追加与 seq 分配${INTEGRATION_DESCRIBE_SUFFIX}`,
  () => {
	it("append 分配 seq 从 1 起严格 +1；resolve 值 = 已落盘信封", async () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		const writer = new JournalWriter(path, 1);
		const e1 = await writer.append({ type: "run.created", runId: RUN_ID, mainSessionId: ROOT_SID, workflowName: "demo", displayScriptPath: "/tmp/demo.js", scriptSource: 'log("x");', args: {} } as never);
		const e2 = await writer.append({ type: "run.logged", level: "log", message: "m" } as never);
		expect(e1.seq).toBe(1);
		expect(e2.seq).toBe(2);
		const events = readJournalEvents(path);
		expect(events.map((e) => e.seq)).toEqual([1, 2]);
		// 折叠同源：writer 产物直接可 reduce
		expect(() => reduce(events)).not.toThrow();
	});

	it.skipIf(IS_ROOT)("写失败 → data_dir_unhealthy；seq 回退不消费，恢复后下一事件续用同一 seq（文件零断档）", async () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${firstFrameLine()}\n`, "utf8");
		// journal 文件只读 → appendFileSync 打开失败 EACCES → data_dir_unhealthy
		chmodSync(path, 0o400);
		try {
			const writer = new JournalWriter(path, 2);
			await expect(writer.append({ type: "run.logged", level: "log", message: "will fail" } as never)).rejects.toThrow(/data_dir_unhealthy/);
			// 失败尝试零落盘：文件字节无损，只有首事件
			const events = readJournalEvents(path);
			expect(events.map((e) => e.seq)).toEqual([1]);
			expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
			// 写权限恢复后：seq 未被失败事件消费，下一事件续用 seq 2，无断档
			chmodSync(path, 0o600);
			const ok = await writer.append({ type: "run.logged", level: "log", message: "after restore" } as never);
			expect(ok.seq).toBe(2);
			expect(readJournalEvents(path).map((e) => e.seq)).toEqual([1, 2]);
			await writer.flush();
		} finally {
			chmodSync(path, 0o600);
		}
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `spill：>128KiB 溢出 artifacts，阈值内内联${INTEGRATION_DESCRIBE_SUFFIX}`,
  () => {
	it("超阈值结果原子落 artifacts/ 并返回相对 spillRef + sha256 + 200 字预览", () => {
		const artifactsDir = runArtifactsDir(ROOT_SID, dir);
		const spill = new SpillWriter(artifactsDir, RUN_ID);
		const bigValue = { blob: "x".repeat(RESULT_SPILL_THRESHOLD_BYTES + 1024) };

		const result = spill.spillIfLarge(bigValue);
		expect(result).toBeDefined();
		// spillRef 存 basename（相对指针；随会话树搬迁仍可解析，resolveSpillRef 展开）
		expect(result?.spillRef).toBe(`wf-${RUN_ID}-1.json`);
		const spillPath = join(artifactsDir, result?.spillRef ?? "");
		expect(existsSync(spillPath)).toBe(true);
		expect(result?.preview.length).toBe(200);
		// sha256 随返回值透出（调用方随同一事件落 journal；回放校验权威判据）
		expect(result?.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(result?.sha256).toBe(createHash("sha256").update(`${JSON.stringify(bigValue)}\n`, "utf8").digest("hex"));

		const written = JSON.parse(readFileSync(spillPath, "utf8"));
		expect(written.blob.length).toBe(bigValue.blob.length);

		// part 计数递增：第二次溢出落 -2
		const second = spill.spillIfLarge({ blob: "y".repeat(RESULT_SPILL_THRESHOLD_BYTES + 1) });
		expect(second?.spillRef).toBe(`wf-${RUN_ID}-2.json`);
	});

	it("阈值内返回 undefined（内联，零文件副作用）", () => {
		const artifactsDir = runArtifactsDir(ROOT_SID, dir);
		const spill = new SpillWriter(artifactsDir, RUN_ID);
		expect(spill.spillIfLarge({ small: "ok" })).toBeUndefined();
		expect(existsSync(artifactsDir)).toBe(false);
	});

	it("阈值边界：序列化恰好等于 131072 字节 → 内联（阈值语义为 >）", () => {
		const artifactsDir = runArtifactsDir(ROOT_SID, dir);
		const spill = new SpillWriter(artifactsDir, RUN_ID);
		const value: { blob: string } = { blob: "" };
		const pad = RESULT_SPILL_THRESHOLD_BYTES - JSON.stringify(value).length;
		value.blob = "x".repeat(pad);
		expect(JSON.stringify(value).length).toBe(RESULT_SPILL_THRESHOLD_BYTES);
		expect(spill.spillIfLarge(value)).toBeUndefined();
		// 刚好超 1 字节 → 溢出
		value.blob = `${value.blob}y`;
		expect(spill.spillIfLarge(value)).toBeDefined();
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `legacy 守卫：.record.jsonl 一刀切${INTEGRATION_DESCRIBE_SUFFIX}`,
  () => {
	it("仅存 legacy .record.jsonl → assertNotLegacyRunOnly 抛 legacy_format_unsupported", () => {
		const runsDir = join(dir, "runs");
		mkdirSync(runsDir, { recursive: true });
		writeFileSync(join(runsDir, `${RUN_ID}.record.jsonl`), "{}\n", "utf8");
		expect(() => assertNotLegacyRunOnly(runsDir, RUN_ID)).toThrow(LegacyFormatError);
		try {
			assertNotLegacyRunOnly(runsDir, RUN_ID);
		} catch (err) {
			expect((err as LegacyFormatError).code).toBe("legacy_format_unsupported");
		}
	});

	it("新格式在场（并存）→ 放行；都不存在 → 放行", () => {
		const runsDir = join(dir, "runs");
		mkdirSync(runsDir, { recursive: true });
		writeFileSync(join(runsDir, `${RUN_ID}.record.jsonl`), "{}\n", "utf8");
		writeFileSync(join(runsDir, `${RUN_ID}.jsonl`), `${firstFrameLine()}\n`, "utf8");
		expect(() => assertNotLegacyRunOnly(runsDir, RUN_ID)).not.toThrow();
		expect(() => assertNotLegacyRunOnly(runsDir, generateWorkflowRunId())).not.toThrow();
	});

	it("listNewFormatRunIds 只收新格式 .jsonl（排除 .record.jsonl 与锁目录/异形文件）", () => {
		const runsDir = join(dir, "runs");
		mkdirSync(runsDir, { recursive: true });
		writeFileSync(join(runsDir, `${RUN_ID}.jsonl`), "{}\n", "utf8");
		writeFileSync(join(runsDir, `${RUN_ID}.record.jsonl`), "{}\n", "utf8");
		mkdirSync(join(runsDir, `${RUN_ID}.jsonl.lock`), { recursive: true });
		writeFileSync(join(runsDir, "notes.txt"), "x", "utf8");
		const ids = listNewFormatRunIds(runsDir);
		expect(ids).toEqual([RUN_ID]);
		expect(readdirSync(runsDir).length).toBe(4);
	});

	it("engine.statusView 按 id 查 legacy-only run → legacy_format_unsupported（不误报 stream_corrupted/missing）", () => {
		const ports: Workflow2EnginePorts = {
			dispatchStep: async () => ({ ok: true, value: "", rawText: "", durationMs: 0 }),
			assertModelAvailable: () => {},
			registerPending: () => {},
			unregisterPending: () => {},
			deliverSettlement: () => true,
			workspace: dir,
		};
		const engine = new Workflow2Engine(ports);
		// runsDir 经 resolvePiWorkflowRunsDir（env TAIJI_AGENT_DATA_DIR；fs-guard 固定 tmp）。
		// 直接以同公式预写 legacy 文件（写路径与 engine 读路径同源 @taiji/shared 公式）。
		const legacyOnlyId = generateWorkflowRunId();
		const runsDir = runArtifactsDir(ROOT_SID, undefined).replace(/artifacts$/, "workflow/runs");
		mkdirSync(runsDir, { recursive: true });
		writeFileSync(join(runsDir, `${legacyOnlyId}.record.jsonl`), "{}\n", "utf8");
		expect(() => engine.statusView(ROOT_SID, legacyOnlyId)).toThrow(LegacyFormatError);
	});
});

// ── engine.setModel：模型覆盖发射路径（B1/B11 接线面；interrupted 磁盘允许、
//    running/terminal 拒且零写入）。engine 磁盘路径经 env 数据根（fs-guard 固定 tmp）。──

function enginePortsStub(): Workflow2EnginePorts {
	return {
		dispatchStep: async () => ({ ok: true, value: "", rawText: "", durationMs: 0 }),
		assertModelAvailable: () => {},
		registerPending: () => {},
		unregisterPending: () => {},
		deliverSettlement: () => true,
		workspace: dir,
	};
}

/** env 通道的 workflow runs 目录（与 engine.journalPath 同源解析；fs-guard 固定 tmp 数据根）。 */
function engineRunsDir(): string {
	return runArtifactsDir(ROOT_SID, undefined).replace(/artifacts$/, "workflow/runs");
}

/** 直接预写一个磁盘 journal（绕过 writer 链，精确控制事件序列）。 */
async function seedJournal(runId: string, events: Array<Record<string, unknown>>): Promise<string> {
	const runsDir = engineRunsDir();
	mkdirSync(runsDir, { recursive: true });
	const path = join(runsDir, `${runId}.jsonl`);
	const body = events.map((e, i) => JSON.stringify({ v: 1, seq: i + 1, ts: 1700000000000 + i, ...e })).join("\n") + "\n";
	writeFileSync(path, body, "utf8");
	return path;
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `engine.setModel：模型覆盖发射路径${INTEGRATION_DESCRIBE_SUFFIX}`,
  () => {
	it("签名 = (mainSessionId, runId, provider, modelId, thinkingLevel?) arity 5", () => {
		const engine = new Workflow2Engine(enginePortsStub());
		expect(typeof engine.setModel).toBe("function");
		expect(engine.setModel.length).toBe(5);
	});

	it("interrupted 磁盘 run → 追加 model.overridden 并进折叠（modelOverride 生效、生命周期不变）", async () => {
		const runId = generateWorkflowRunId();
		const path = await seedJournal(runId, [
			{ type: "run.created", runId, mainSessionId: ROOT_SID, workflowName: "demo", displayScriptPath: "/d/x.js", scriptSource: "log(1);", args: {} },
			{ type: "step.started", stepIndex: 0, attempt: 1, name: "s0", inputHash: "h", reuse: false },
			{ type: "run.interrupted", cause: "shutdown", reason: "paused" },
		]);
		const engine = new Workflow2Engine(enginePortsStub());
		await engine.setModel(ROOT_SID, runId, "prov-a", "model-b", "high");
		const events = readJournalEvents(path);
		const view = reduce(events);
		const last = events[events.length - 1];
		expect(last.type).toBe("model.overridden");
		expect(last).toMatchObject({ provider: "prov-a", modelId: "model-b", thinkingLevel: "high", seq: 4 });
		expect(view.lifecycle).toBe("interrupted");
		expect(view.modelOverride).toMatchObject({ provider: "prov-a", modelId: "model-b", thinkingLevel: "high" });
	});

	it("磁盘 running（活宿主持有）→ run_already_running 拒绝且零写入；settled 后 terminal → already_terminal", async () => {
		const runId = generateWorkflowRunId();
		const path = await seedJournal(runId, [
			{ type: "run.created", runId, mainSessionId: ROOT_SID, workflowName: "demo", displayScriptPath: "/d/x.js", scriptSource: "log(1);", args: {}, host: `pid-${process.pid}` },
		]);
		const engine = new Workflow2Engine(enginePortsStub());
		// 磁盘 running = 活宿主的 worker 正在推进（稳态单写者归属）：外部进程 editJournal
		// 即第二写者，fail-fast 拒绝（旧「running 也允许」的缺口收口）。
		const before = readFileSync(path);
		let code: string | undefined;
		try {
			await engine.setModel(ROOT_SID, runId, "prov-r", "model-r");
		} catch (err) {
			code = err instanceof Workflow2Error ? err.code : undefined;
		}
		expect(code).toBe("run_already_running");
		expect(readFileSync(path).equals(before)).toBe(true);

		// 外部追加后按当前水位重建 writer（与生产同式），落终局
		const events = readJournalEvents(path);
		const settler = new JournalWriter(path, events.length + 1);
		await settler.append({ type: "run.settled", outcome: "done" });
		await settler.flush();
		const beforeTerminal = readFileSync(path);
		let terminalCode: string | undefined;
		try {
			await engine.setModel(ROOT_SID, runId, "prov-x", "model-x");
		} catch (err) {
			terminalCode = err instanceof Workflow2Error ? err.code : undefined;
		}
		expect(terminalCode).toBe("already_terminal");
		expect(readFileSync(path).equals(beforeTerminal)).toBe(true);
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `engine.resumeRun：损坏流硬拒（零写入 + interrupted 无损 + 无锁残留）${INTEGRATION_DESCRIBE_SUFFIX}`,
  () => {
	function interruptedJournal(): Promise<{ runId: string; path: string }> {
		const runId = generateWorkflowRunId();
		return seedJournal(runId, [
			{ type: "run.created", runId, mainSessionId: ROOT_SID, workflowName: "demo", displayScriptPath: "/d/x.js", scriptSource: "log(1);", args: {} },
			{ type: "step.started", stepIndex: 0, attempt: 1, name: "s0", inputHash: "h", reuse: false },
			{ type: "run.interrupted", cause: "shutdown", reason: "paused" },
		]).then((path) => ({ runId, path }));
	}

	it("中段坏行 → stream_corrupted；文件字节零变化；无 .lock 残留", async () => {
		const { runId, path } = await interruptedJournal();
		const intact = readFileSync(path);
		const lines = intact.toString("utf8").split("\n");
		lines[1] = '{"v":1,"seq":2,"ts":1700000,"type":"step.started","stepInd';
		writeFileSync(path, lines.join("\n"), "utf8");
		const corrupted = readFileSync(path);
		let code: string | undefined;
		try {
			await new Workflow2Engine(enginePortsStub()).resumeRun({ mainSessionId: ROOT_SID, runId });
		} catch (err) {
			code = err instanceof Workflow2Error ? err.code : undefined;
		}
		expect(code).toBe("stream_corrupted");
		expect(readFileSync(path).equals(corrupted)).toBe(true);
		expect(existsSync(`${path}.lock`)).toBe(false);
	});

	it("seq 断档 → stream_corrupted；文件字节零变化", async () => {
		const { runId, path } = await interruptedJournal();
		const intact = readFileSync(path);
		const gap = JSON.stringify({ v: 1, seq: 9, ts: 1700000000009, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", durationMs: 1 });
		appendFileSync(path, `${gap}\n`, "utf8");
		const gapped = readFileSync(path);
		let code: string | undefined;
		try {
			await new Workflow2Engine(enginePortsStub()).resumeRun({ mainSessionId: ROOT_SID, runId });
		} catch (err) {
			code = err instanceof Workflow2Error ? err.code : undefined;
		}
		expect(code).toBe("stream_corrupted");
		expect(readFileSync(path).equals(gapped)).toBe(true);
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `写侧日志硬帽（真实 worker 消息泵）${INTEGRATION_DESCRIBE_SUFFIX}`,
  () => {
	it("205 条 log → 恰 201 条 run.logged（第 201 条 truncated:true），冗余丢弃，终局 done", async () => {
		const scriptPath = join(dir, "logcap.js");
		writeFileSync(scriptPath, `/* @pi-meta
name: logcap-regression
description: write-side log cap regression (205 logs collapse to 201 events).
phases:
  - main
*/

for (let i = 1; i <= 205; i++) {
  log("m" + i);
}
return { logged: true };
`, "utf8");
		const delivered: Array<{ runId: string; outcome: string }> = [];
		const engine = new Workflow2Engine({
			...enginePortsStub(),
			deliverSettlement: (input) => {
				delivered.push({ runId: input.runId, outcome: input.outcome });
				return true;
			},
		});
		const started = await engine.startRun({ mainSessionId: ROOT_SID, scriptPath, args: {} });
		const path = started.journalPath;
		// 条件轮询等终局（禁盲 sleep；集成池真 worker 消息泵）
		await vi.waitUntil(() => {
			try { return readFileSync(path, "utf8").includes('"type":"run.settled"'); } catch { return false; }
		}, { timeout: 15_000, interval: 20 });

		const events = readFileSync(path, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as WorkflowRunEvent);
		const raw = readFileSync(path, "utf8");
		const logged = events.filter((e: { type: string }) => e.type === "run.logged") as Array<{ type: string; message?: string; truncated?: boolean; level?: string }>;
		expect(logged).toHaveLength(201);
		expect(logged[0]?.message).toBe("m1");
		expect(logged[199]?.message).toBe("m200");
		expect(logged[200]?.truncated).toBe(true);
		expect(logged[200]?.level).toBe("warn");
		// 冗余日志丢弃：m201..m205 不落盘，m200 在场
		for (const m of ["m201", "m202", "m203", "m204", "m205"]) {
			expect(raw.includes(`"${m}"`)).toBe(false);
		}
		expect(raw.includes('"m200"')).toBe(true);
		// seq 严格 1..203（1 created + 201 logged + 1 settled）
		expect(events).toHaveLength(203);
		expect(events.every((e, i) => e.seq === i + 1)).toBe(true);
		const view = reduce(events);
		expect(view.lifecycle).toBe("terminal");
		expect(view.outcome).toBe("done");
		expect(view.logsTruncated).toBe(true);
		expect(view.logs).toHaveLength(201);
		expect(delivered).toEqual([{ runId: started.runId, outcome: "done" }]);
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `readJournalText：锁外只读入口（常规文件前置 + 零 heal 写副作用）${INTEGRATION_DESCRIBE_SUFFIX}`,
  () => {
	it("返回原文全文（含撕裂尾），文件字节不变——heal 写只归持锁者，锁外读不碰盘", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		const raw = `${firstFrameLine()}\n${secondFrameLine()}\n{"v":1,"seq":3,"ts":1700000000002,`;
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, raw, "utf8");
		const before = readFileSync(path);
		expect(readJournalText(path)).toBe(raw);
		expect(readFileSync(path).equals(before)).toBe(true);
	});

	it("journal 缺失 → stream_corrupted 三段式（零写入）", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		expect(() => readJournalText(path)).toThrow(JournalCorruptedError);
		expect(() => readJournalText(path)).toThrow(/journal file missing/);
		expect(() => readJournalText(path)).toThrow(/Recovery:/);
		expect(existsSync(path)).toBe(false);
	});

	it("路径是目录（占位）→ not a regular file 三段式", () => {
		const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
		mkdirSync(path, { recursive: true });
		expect(() => readJournalText(path)).toThrow(/not a regular file \(directory\)/);
		expect(() => readJournalText(path)).toThrow(/Recovery:/);
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `engine.interruptRun 磁盘分支：宿主 pid 判活（稳态单写者归属）${INTEGRATION_DESCRIBE_SUFFIX}`,
  () => {
	it("journal 归属宿主仍存活 → run_already_running 拒绝且零写入（活宿主的 run 不收编）", async () => {
		const runId = generateWorkflowRunId();
		const path = await seedJournal(runId, [
			{ type: "run.created", runId, mainSessionId: ROOT_SID, workflowName: "demo", displayScriptPath: "/d/x.js", scriptSource: "log(1);", args: {}, host: `pid-${process.pid}` },
		]);
		const engine = new Workflow2Engine(enginePortsStub());
		const before = readFileSync(path);
		let code: string | undefined;
		try {
			await engine.interruptRun(ROOT_SID, runId, "startup_sweep", "host-alive probe");
		} catch (err) {
			code = err instanceof Workflow2Error ? err.code : undefined;
		}
		expect(code).toBe("run_already_running");
		expect(readFileSync(path).equals(before)).toBe(true);
		expect(reduce(readJournalEvents(path)).lifecycle).toBe("running");
	});

	it("journal 归属宿主已死（崩溃残留）→ 收编：追加 run.interrupted(startup_sweep)", async () => {
		const runId = generateWorkflowRunId();
		const path = await seedJournal(runId, [
			{ type: "run.created", runId, mainSessionId: ROOT_SID, workflowName: "demo", displayScriptPath: "/d/x.js", scriptSource: "log(1);", args: {}, host: "pid-999999999" },
		]);
		const engine = new Workflow2Engine(enginePortsStub());
		await engine.interruptRun(ROOT_SID, runId, "startup_sweep", "host-dead adoption probe");
		const events = readJournalEvents(path);
		const last = events[events.length - 1];
		expect(last.type).toBe("run.interrupted");
		expect(last).toMatchObject({ cause: "startup_sweep", seq: 2 });
		expect(reduce(events).lifecycle).toBe("interrupted");
	});

	it("host 字段缺席（旧 journal）→ 按收编默认放行（收编链存在理由 = 崩溃恢复）", async () => {
		const runId = generateWorkflowRunId();
		const path = await seedJournal(runId, [
			{ type: "run.created", runId, mainSessionId: ROOT_SID, workflowName: "demo", displayScriptPath: "/d/x.js", scriptSource: "log(1);", args: {} },
		]);
		const engine = new Workflow2Engine(enginePortsStub());
		await engine.interruptRun(ROOT_SID, runId, "startup_sweep", "no-host adoption probe");
		const events = readJournalEvents(path);
		expect(events[events.length - 1]?.type).toBe("run.interrupted");
		expect(reduce(events).lifecycle).toBe("interrupted");
	});
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `JournalWriter.append 推送 run 域 journal-notify（W-P1 run 域通道）${INTEGRATION_DESCRIBE_SUFFIX}`,
  () => {
		const notifications: Array<{ domain: string; fileKey: string; events: readonly unknown[] }> = [];

		afterEach(() => {
			setJournalAppendListener(null);
			notifications.length = 0;
		});

		it("落盘成功后 listener 收到 (\"run\", runId, [完整信封])，runId 从 <runId>.jsonl 派生", async () => {
			setJournalAppendListener((domain, fileKey, events) => {
				notifications.push({ domain, fileKey, events });
			});
			const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
			const writer = new JournalWriter(path, 1);
			const envelope = await writer.append({
				type: "run.created",
				runId: RUN_ID,
				mainSessionId: ROOT_SID,
				workflowName: "demo",
				displayScriptPath: "/tmp/demo.js",
				scriptSource: 'log("x");',
				args: {},
			} as never);

			expect(notifications).toHaveLength(1);
			expect(notifications[0]?.domain).toBe("run");
			expect(notifications[0]?.fileKey).toBe(RUN_ID);
			expect(notifications[0]?.events).toEqual([envelope]);
			expect(notifications[0]?.events[0]).toBe(envelope); // 推的就是刚落盘的完整信封（含 seq/ts/v）
		});

		it("监听者抛异常不反噬落盘主链（信封照常 resolve、文件已落盘）", async () => {
			setJournalAppendListener(() => {
				throw new Error("listener exploded");
			});
			const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
			const writer = new JournalWriter(path, 1);
			const envelope = await writer.append({
				type: "run.created",
				runId: RUN_ID,
				mainSessionId: ROOT_SID,
				workflowName: "demo",
				displayScriptPath: "/tmp/demo.js",
				scriptSource: 'log("x");',
				args: {},
			} as never);

			expect(envelope.seq).toBe(1);
			expect(readJournalEvents(path).map((e) => e.seq)).toEqual([1]);
		});

		it.skipIf(IS_ROOT)("落盘失败（只读 journal）不推送 listener（seq 回退零断档）", async () => {
			const path = workflowRunJournalPath(ROOT_SID, RUN_ID, dir);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, `${firstFrameLine()}\n`, "utf8");
			setJournalAppendListener((domain, fileKey, events) => {
				notifications.push({ domain, fileKey, events });
			});
			chmodSync(path, 0o400);
			try {
				const writer = new JournalWriter(path, 2);
				await expect(writer.append({ type: "run.logged", level: "log", message: "will fail" } as never)).rejects.toThrow(
					/data_dir_unhealthy/,
				);
				expect(notifications).toHaveLength(0);
			} finally {
				chmodSync(path, 0o600);
			}
		});
	},
);
