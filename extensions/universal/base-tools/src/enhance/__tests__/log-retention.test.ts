// src/__tests__/log-retention.test.ts —— 截断日志保留判据 + 按龄清理器（纯逻辑 + tmp 小文件，mock 层）
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	hasTruncatingOutputPipe,
	isLossyTruncatingPipe,
	LOG_MAX_AGE_MS,
	reapAgedTaskLogs,
	retainedLogNote,
	shouldRetainForegroundLog,
} from "../background/log-retention.ts";

// 时间只经参数 now 进入（ADR-0190）：固定参考时刻，mtime 用 utimesSync 注入确定性值，
// 无任何真实等待窗口
const NOW = 1_700_000_000_000;
const OLD_MTIME = NOW - 8 * 24 * 60 * 60 * 1000; // 8 天前，超 7 天保留期
const FRESH_MTIME = NOW;

let tmpRoot = "";

function makeTasksDir(): string {
	tmpRoot = mkdtempSync(join(tmpdir(), "bte-logreap-"));
	return tmpRoot;
}

function createFile(path: string, mtimeMs: number): string {
	writeFileSync(path, "log body\n", "utf8");
	utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
	return path;
}

afterEach(() => {
	if (tmpRoot === "") return;
	// 0o555 只读实验目录先恢复可写，否则递归删自身条目会 EACCES
	chmodSync(tmpRoot, 0o755);
	rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	tmpRoot = "";
});

describe("前台截断日志保留谓词矩阵", () => {
	it.each([
		["pnpm test | tail -50", true],
		["cmd 2>&1 | grep ERROR", true],
		["cmd | rg foo", true],
		["cmd | head -20", true],
		// tee 已把全量落盘：即使同时带截断管道也不需要保留
		["cmd | tee out.log | tail -5", false],
		// 重定向只存了过滤后的输出，完整输出仍在管道中丢失 → 保留
		["cmd | grep foo > /tmp/x", true],
		["cmd", false],
		["cmd | grep foo | tee -a all.log", false],
	] as Array<[string, boolean]>)("%s → %j", (command, expected) => {
		expect(shouldRetainForegroundLog(command)).toBe(expected);
	});

	it("组合判据直接断言 isLossyTruncatingPipe（截断管道 × tee 落盘锚定语义，dmg-r1-3 后测试专用导出已删）", () => {
		// 真截断管道且链内无 tee → 保留；非截断管道（sort/uniq）不保留
		expect(isLossyTruncatingPipe("cmd | tail -5")).toBe(true);
		expect(isLossyTruncatingPipe("cmd | sort | uniq")).toBe(false);
		// tee 同链显式落盘 → 无保留价值（原始 tee / tee 在链中段）
		expect(isLossyTruncatingPipe("cmd | tee out.log | tail -5")).toBe(false);
		expect(isLossyTruncatingPipe("cmd | grep foo | tee -a all.log")).toBe(false);
		// tee 只在相邻语句（开头 / ; / &&）不在截断链内 → 截断链仍保留
		expect(isLossyTruncatingPipe("tee -a out.log")).toBe(false);
		expect(isLossyTruncatingPipe("echo hi; tee x.log")).toBe(false);
		expect(isLossyTruncatingPipe("cmd && tee x.log")).toBe(false);
		expect(isLossyTruncatingPipe("pnpm test | grep FAIL; echo z | tee x.log")).toBe(true);
		expect(isLossyTruncatingPipe("cmd | grep FAIL && tee keep.log < /etc/hosts")).toBe(true);
		// 词中片段不是 tee 命令（output.txt / 引号内 tee 均不构成落盘，否则会误判已存盘）
		expect(isLossyTruncatingPipe("cat output.txt | tail -5")).toBe(true);
		expect(isLossyTruncatingPipe('echo "tee" | grep foo')).toBe(true);
		expect(isLossyTruncatingPipe("cmd | grep foo")).toBe(true);
	});
});

describe("reapAgedTaskLogs（tmp 夹具小文件清理，事件驱动原语）", () => {
	it("只删超龄且未被活跃任务引用的 .log，保护物零误删", () => {
		const dir = makeTasksDir();
		const oldLog = createFile(join(dir, "old.log"), OLD_MTIME);
		const freshLog = createFile(join(dir, "fresh.log"), FRESH_MTIME);
		const referencedOldLog = createFile(join(dir, "referenced-old.log"), OLD_MTIME);
		// 保护物：registry.json / *.sh / 状态目录（内含超龄文件）/ 符号链接 / 目录名带 .log
		const registryJson = createFile(join(dir, "registry.json"), OLD_MTIME);
		const cmdSh = createFile(join(dir, "cmd.sh"), OLD_MTIME);
		mkdirSync(join(dir, ".fg-wrap-state-abcd"));
		const stateJson = createFile(join(dir, ".fg-wrap-state-abcd", "state.json"), OLD_MTIME);
		symlinkSync("fresh.log", join(dir, "link.log"));
		mkdirSync(join(dir, "dir.log"));

		const result = reapAgedTaskLogs(dir, {
			now: NOW,
			activeOutputFiles: new Set([referencedOldLog]),
		});

		expect(result.removed).toEqual([oldLog]);
		expect(result.errors).toEqual([]);
		// 其余全部原样保留
		for (const path of [freshLog, referencedOldLog, registryJson, cmdSh, stateJson, join(dir, "link.log"), join(dir, "dir.log")]) {
			expect(existsSync(path)).toBe(true);
		}
	});

	it("保留期边界：now - mtime 恰在 LOG_MAX_AGE_MS 附近按严格大于分侧（±2s 容许秒级 fs 截断）", () => {
		const dir = makeTasksDir();
		// 窗口内侧（2s 未到期）：保留
		const insideLog = createFile(join(dir, "inside.log"), NOW - LOG_MAX_AGE_MS + 2000);
		// 窗口外侧（2s 已超期）：删除
		const outsideLog = createFile(join(dir, "outside.log"), NOW - LOG_MAX_AGE_MS - 2000);

		const result = reapAgedTaskLogs(dir, { now: NOW, activeOutputFiles: new Set() });

		expect(result.removed).toEqual([outsideLog]);
		expect(existsSync(insideLog)).toBe(true);
	});

	it("目录不存在 → 空结果（幂等，首个任务前调用合法）", () => {
		const dir = makeTasksDir();
		const result = reapAgedTaskLogs(join(dir, "not-created-yet"), {
			now: NOW,
			activeOutputFiles: new Set(),
		});
		expect(result.removed).toEqual([]);
		expect(result.errors).toEqual([]);
	});

	it("单文件 unlink 失败 → 记入 errors 不抛出，其余文件不受影响", () => {
		const dir = makeTasksDir();
		const old1 = createFile(join(dir, "old1.log"), OLD_MTIME);
		const old2 = createFile(join(dir, "old2.log"), OLD_MTIME);
		// 目录 r-x：readdir/stat 仍可用（读 + 遍历位），unlink 需要写位 → 稳定 EACCES
		//（非 root 才成立；本仓测试进程恒为普通用户）
		chmodSync(dir, 0o555);
		try {
			const result = reapAgedTaskLogs(dir, { now: NOW, activeOutputFiles: new Set() });
			expect(result.removed).toEqual([]);
			expect(result.errors.map((e) => e.path).sort()).toEqual([old1, old2].sort());
			for (const entry of result.errors) {
				expect(entry.error).not.toBe("");
			}
		} finally {
			chmodSync(dir, 0o755);
		}
	});
});

describe("retainedLogNote", () => {
	it("单行英文提示，内嵌日志绝对路径", () => {
		const logPath = "/data/ext-sessions/s-1/background-tasks/bt-1.log";
		const note = retainedLogNote(logPath);
		expect(note.startsWith("Output log retained:")).toBe(true);
		expect(note).toContain(logPath);
		expect(note).not.toMatch(/\n/);
		// dmg-r1-1 防回归：不得承诺「完整输出在该文件」（含截断管道命令的日志只有管道
		// 后片段），必须如实交代边界（未截断副本 + 管道前未捕获 + 去管道重跑）
		expect(note).not.toContain("The complete output is in this file");
		expect(note).toContain("untruncated copy");
		expect(note).toContain("not captured");
		expect(note).toContain("without the pipe");
	});
});

describe("hasTruncatingOutputPipe（拒绝路径判据：排除 || 控制符）", () => {
	it.each([
		["pnpm test | grep error", true],
		["pnpm test 2>&1 | tail -20", true],
		["pnpm test | rg foo | head -5", true],
		["pnpm test || grep error /tmp/x.log", false],
		["pnpm test || tail -n 3 /tmp/x.log", false],
		["pnpm test", false],
	])("%s → %s", (command, expected) => {
		expect(hasTruncatingOutputPipe(command)).toBe(expected);
	});

	it("保留判据与拒绝判据同源：|| 不是管道、不保留也不拒（两侧判同一事实）", () => {
		expect(shouldRetainForegroundLog("pnpm test || grep error /tmp/x.log")).toBe(false);
		expect(hasTruncatingOutputPipe("pnpm test || grep error /tmp/x.log")).toBe(false);
	});

	it.each([
		["pnpm test | tail -20", true],
		["pnpm test | tee out.log | tail -5", false],
		["pnpm test | grep error | tee -a all.log", false],
		["pnpm test | grep FAIL; echo z | tee x.log", true],
		["pnpm test | grep FAIL && tee keep.log < /etc/hosts", true],
		["pnpm test | grep FAIL || tee keep.log < /etc/hosts", true],
		["pnpm test | tee out.log; grep FAIL x.log", false],
	])("拒绝判据 isLossyTruncatingPipe：%s → %s", (command, expected) => {
		expect(isLossyTruncatingPipe(command)).toBe(expected);
		expect(shouldRetainForegroundLog(command)).toBe(expected);
	});
});
