// src/__tests__/lock-core-mock.test.ts
//
// lock-core.ts 的 mock 型单测（默认档收集，fs 全 mock——2026-12-03 裁决「单测只留 mock 型」；
// 真实 fs / 真跨进程形态由 integration 组的 lock-core.test.ts 承担，本文件不重叠）。
//
// 覆盖面 = 磁盘协议的判定逻辑（非 IO 本体）：
//   - acquire 成功路径（mkdir 胜出 → 属主记录落盘 → release 幂等）
//   - EEXIST 分支四态：属主活著 → ELOCKED；属主已死 → 接管 CAS 胜出；CAS 落败
//     （rename ENOENT）/ 二次校验不符（回收内容 ≠ 判死记录）→ 回滚 + ELOCKED
//   - 属主记录缺失 / 损坏 / 字段非法 → 保守 ELOCKED 不动
//   - pid 复用判死（start time 不匹配）、无 start time 保守不动、EEXIST 以外错误透传
//   - sync 版同构 + exit hook 配对清理
//
// IO 边界 mock：node:fs / node:fs/promises / node:child_process 全替身；判活用
// vi.spyOn(process, 'kill')（ESRCH 表死亡），ps lstart 用 spawnSync 替身给确定值。
// async 版锁目录建立走 node:fs/promises 的 mkdir（EEXIST 分支 mock 它），sync 版走
// node:fs 的 mkdirSync——两支分别断言。

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const fsMock = vi.hoisted(() => ({
	mkdirSync: vi.fn<() => void>(),
	readFileSync: vi.fn<(path: string) => string>(),
	renameSync: vi.fn<() => void>(),
	rmSync: vi.fn<() => void>(),
	writeFileSync: vi.fn<() => void>(),
}));
const fspMock = vi.hoisted(() => ({
	mkdir: vi.fn<() => Promise<void>>(async () => undefined),
	rm: vi.fn<() => Promise<void>>(async () => undefined),
}));
const cpMock = vi.hoisted(() => ({
	spawnSync: vi.fn<() => { error?: Error; status: number; stdout: string }>(),
}));

vi.mock("node:fs", () => ({
	mkdirSync: fsMock.mkdirSync,
	readFileSync: fsMock.readFileSync,
	renameSync: fsMock.renameSync,
	rmSync: fsMock.rmSync,
	writeFileSync: fsMock.writeFileSync,
}));
vi.mock("node:fs/promises", () => ({ mkdir: fspMock.mkdir, rm: fspMock.rm }));
vi.mock("node:child_process", () => ({ spawnSync: cpMock.spawnSync }));

import { acquireLock, acquireLockSync } from "../lock-core.ts";

/** 属主记录文件名（与 lock-core 内 OWNER_FILE_NAME 同值；断言按路径后缀路由 mock 读面）。 */
const OWNER_FILE = "owner.json";
/** 活跃 pid 替身（判活 spy 放行）；死亡 pid 用不存在值（spy 直接 ESRCH）。 */
const ALIVE_PID = 424242;
const DEAD_PID = 999999001;
/** ps lstart 替身返回值（Date.parse 可解析）；换算成 epoch 秒后写入属主记录。 */
const LSTART_TEXT = "Wed Dec 03 2026 10:00:00 GMT+0000";
const LSTART_SEC = Math.floor(Date.parse(LSTART_TEXT) / 1000);
const TARGET = "/data/run/job.pid-file";

let killSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;

/** 属主记录 JSON（写盘面由 writeFileSync 替身承接，读盘面按本函数构造）。 */
const ownerJson = (pid: number, pidStartTimeSec?: number): string =>
	`${JSON.stringify({ pid, ...(pidStartTimeSec !== undefined ? { pidStartTimeSec } : {}) })}\n`;

beforeEach(() => {
	for (const fn of Object.values(fsMock)) fn.mockReset();
	for (const fn of Object.values(fspMock)) fn.mockReset();
	cpMock.spawnSync.mockReset();
	fsMock.readFileSync.mockImplementation((path: string) => {
		throw Object.assign(new Error(`ENOENT: ${String(path)}`), { code: "ENOENT" });
	});
	cpMock.spawnSync.mockImplementation(() => ({ status: 0, stdout: `${LSTART_TEXT}\n` }));
	killSpy = vi.spyOn(process, "kill").mockImplementation(((pid: number) => {
		if (pid === DEAD_PID) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
		return true;
	}) as typeof process.kill);
	stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
	killSpy.mockRestore();
	stderrSpy.mockRestore();
});

describe("lock-core：acquire 成功路径（mkdir 胜出）", () => {
	it("async：父目录 recursive mkdir → 属主记录落盘（pid + start time）→ release 幂等", async () => {
		const release = await acquireLock(TARGET);
		expect(fspMock.mkdir).toHaveBeenCalledWith(expect.stringContaining("run"), { recursive: true });
		expect(fspMock.mkdir).toHaveBeenCalledWith(expect.stringContaining(".lock"));
		expect(fsMock.writeFileSync).toHaveBeenCalledTimes(1);
		const [writtenPath, writtenText] = fsMock.writeFileSync.mock.calls[0] as [string, string];
		expect(String(writtenPath).endsWith(OWNER_FILE)).toBe(true);
		expect(JSON.parse(writtenText)).toEqual({ pid: process.pid, pidStartTimeSec: LSTART_SEC });
		// 释放：递归 rm（容忍 ENOENT 由 force 承担），二调 no-op
		await release();
		await release();
		expect(fspMock.rm).toHaveBeenCalledTimes(1);
	});

	it("sync：mkdirSync 胜出 + release 幂等（同步闭包只删一次）", () => {
		const release = acquireLockSync(TARGET);
		expect(fsMock.mkdirSync).toHaveBeenCalledWith(expect.stringContaining("run"), { recursive: true });
		expect(fsMock.mkdirSync).toHaveBeenCalledWith(expect.stringContaining(".lock"));
		expect(fsMock.writeFileSync).toHaveBeenCalledTimes(1);
		release();
		release();
		expect(fsMock.rmSync).toHaveBeenCalledTimes(1);
	});
});

describe("lock-core：EEXIST 分支（属主在 / 死 / 不可判；async 与 sync 两支共用判定面）", () => {
	function lockDirBusyOnPromises(): void {
		fspMock.mkdir.mockImplementation(async (path?: unknown) => {
			// 仅锁目录 EEXIST（父目录 recursive mkdir 静默成功）
			if (String(path).endsWith(".lock")) throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
		});
	}

	function lockDirBusyOnSync(): void {
		fsMock.mkdirSync.mockImplementation((path?: unknown) => {
			// 仅锁目录 EEXIST（父目录 recursive mkdir 静默成功）
			if (String(path).endsWith(".lock")) throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
		});
	}

	function ownerRecordAt(record: string): void {
		fsMock.readFileSync.mockImplementation((path: string) => {
			// 属主记录与接管回收名（owner.json.reclaimed-*）同走一份 JSON 读面
			if (String(path).includes(OWNER_FILE)) return record;
			throw Object.assign(new Error(`ENOENT: ${String(path)}`), { code: "ENOENT" });
		});
	}

	it("属主活著（kill(0) 通过 + start time 一致）→ ELOCKED，不动属主记录", async () => {
		lockDirBusyOnPromises();
		ownerRecordAt(ownerJson(ALIVE_PID, LSTART_SEC));
		await expect(acquireLock(TARGET)).rejects.toMatchObject({ code: "ELOCKED" });
		expect(fsMock.renameSync).not.toHaveBeenCalled();
		expect(fsMock.writeFileSync).not.toHaveBeenCalled();
		// sync 版同一判定面
		lockDirBusyOnSync();
		await Promise.resolve();
		expect(() => acquireLockSync(TARGET)).toThrow(/Lock file is already being held/);
	});

	it("属主 pid 已死（kill ESRCH）→ 接管 CAS：rename owner.json → 校验回收内容 → 成为属主", async () => {
		lockDirBusyOnPromises();
		ownerRecordAt(ownerJson(DEAD_PID, LSTART_SEC));
		const release = await acquireLock(TARGET);
		expect(fsMock.renameSync).toHaveBeenCalledTimes(1);
		const [renameSrc] = fsMock.renameSync.mock.calls[0] as [string, string];
		expect(String(renameSrc).endsWith(OWNER_FILE)).toBe(true);
		// 接管后写自己的属主记录
		expect(fsMock.writeFileSync).toHaveBeenCalledTimes(1);
		await release();
	});

	it("pid 复用判死：kill 放行但 start time 与记录不符 → 同样接管", async () => {
		lockDirBusyOnPromises();
		ownerRecordAt(ownerJson(ALIVE_PID, LSTART_SEC - 60));
		await expect(acquireLock(TARGET)).resolves.toBeInstanceOf(Function);
		expect(fsMock.renameSync).toHaveBeenCalledTimes(1);
	});

	it("CAS 落败（rename 抛 ENOENT：另一恢复者已搬走）→ 保守 ELOCKED", async () => {
		lockDirBusyOnPromises();
		ownerRecordAt(ownerJson(DEAD_PID, LSTART_SEC));
		fsMock.renameSync.mockImplementation(() => {
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		});
		await expect(acquireLock(TARGET)).rejects.toMatchObject({ code: "ELOCKED" });
	});

	it("二次校验不符（回收内容 ≠ 判死记录）→ 回滚 rename + ELOCKED，不误删活锁", async () => {
		lockDirBusyOnPromises();
		ownerRecordAt(ownerJson(DEAD_PID, LSTART_SEC));
		let renameCount = 0;
		fsMock.renameSync.mockImplementation((src: string) => {
			renameCount += 1;
			// 第一次 = CAS（owner.json → 回收名）；回收名读面返回不同记录（他人刚换）
			if (renameCount === 1) {
				fsMock.readFileSync.mockImplementation((path: string) => {
					if (String(path).endsWith(OWNER_FILE)) return ownerJson(DEAD_PID, LSTART_SEC);
					if (String(path).includes(".reclaimed-")) return ownerJson(DEAD_PID, LSTART_SEC + 5);
					throw Object.assign(new Error(`ENOENT: ${String(path)}`), { code: "ENOENT" });
				});
				return;
			}
			// 第二次 = 回滚（回收名 → owner.json）
			expect(String(src).includes(".reclaimed-")).toBe(true);
		});
		await expect(acquireLock(TARGET)).rejects.toMatchObject({ code: "ELOCKED" });
		expect(renameCount).toBe(2);
	});

	it("属主记录损坏（JSON 解析失败 / pid 非法）→ 保守 ELOCKED 不动", async () => {
		lockDirBusyOnPromises();
		ownerRecordAt("not-json{{{");
		await expect(acquireLock(TARGET)).rejects.toMatchObject({ code: "ELOCKED" });
		ownerRecordAt(ownerJson(0));
		await expect(acquireLock(TARGET)).rejects.toMatchObject({ code: "ELOCKED" });
		expect(fsMock.renameSync).not.toHaveBeenCalled();
	});

	it("属主活著但无 start time（读不到）→ 保守不动（不确定死就不清理）", async () => {
		lockDirBusyOnPromises();
		ownerRecordAt(ownerJson(ALIVE_PID));
		await expect(acquireLock(TARGET)).rejects.toMatchObject({ code: "ELOCKED" });
		expect(fsMock.renameSync).not.toHaveBeenCalled();
	});

	it("ps lstart 输出不可解析 → start time 缺失 → 活著属主保守 ELOCKED", async () => {
		cpMock.spawnSync.mockImplementation(() => ({ status: 0, stdout: "garbage\n" }));
		lockDirBusyOnPromises();
		ownerRecordAt(ownerJson(ALIVE_PID));
		await expect(acquireLock(TARGET)).rejects.toMatchObject({ code: "ELOCKED" });
	});

	it("EEXIST 以外的 mkdir 错误原样透传（不吞 EACCES）", async () => {
		fspMock.mkdir.mockImplementation(async (path?: unknown) => {
			if (String(path).endsWith(".lock")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
		});
		await expect(acquireLock(TARGET)).rejects.toMatchObject({ code: "EACCES" });
		fsMock.mkdirSync.mockImplementation((path?: unknown) => {
			if (String(path).endsWith(".lock")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
		});
		expect(() => acquireLockSync(TARGET)).toThrow(/EACCES/);
	});
});

describe("lock-core：写侧与清理边界", () => {
	it("属主记录写失败不阻断持锁：stderr 留痕后照常返回 release", async () => {
		fsMock.writeFileSync.mockImplementation(() => {
			throw Object.assign(new Error("EIO"), { code: "EIO" });
		});
		const release = await acquireLock(TARGET);
		expect(stderrSpy.mock.calls.some((args) => String(args[0]).includes("owner record write failed"))).toBe(true);
		await release();
	});

	it("接管 CAS rename 非 ENOENT 错误 → stderr 留痕 + ELOCKED", async () => {
		fspMock.mkdir.mockImplementation(async (path?: unknown) => {
			if (String(path).endsWith(".lock")) throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
		});
		fsMock.readFileSync.mockImplementation((path: string) => {
			if (String(path).endsWith(OWNER_FILE)) return ownerJson(DEAD_PID, LSTART_SEC);
			throw Object.assign(new Error(`ENOENT: ${String(path)}`), { code: "ENOENT" });
		});
		fsMock.renameSync.mockImplementation(() => {
			throw Object.assign(new Error("EPERM"), { code: "EPERM" });
		});
		await expect(acquireLock(TARGET)).rejects.toMatchObject({ code: "ELOCKED" });
		expect(stderrSpy.mock.calls.some((args) => String(args[0]).includes("dead-owner lock takeover failed"))).toBe(true);
	});

	it("exit hook：process.emit('exit') 对活跃锁同步 rmSync 递归清理，失败不阻断其余锁", () => {
		const releaseA = acquireLockSync("/data/a.file");
		const releaseB = acquireLockSync("/data/b.file");
		let firstCall = true;
		fsMock.rmSync.mockImplementation((_path: unknown, options: unknown) => {
			if (firstCall) {
				firstCall = false;
				void options;
				throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
			}
		});
		process.emit("exit", 0);
		expect(fsMock.rmSync).toHaveBeenCalledTimes(2);
		expect(stderrSpy.mock.calls.some((args) => String(args[0]).includes("exit-hook cleanup failed"))).toBe(true);
		releaseA();
		releaseB();
	});
});
