// delivery-records-count.test.ts — 宿主侧未结清投递承诺计数行为锁（v13.1 D1a 波 2）。
//
// 覆盖：磁盘投递记录折叠计数（records −（耐久终局 ∪ ok）口径，实现单源
// session-delivery countUnsettledRecords）+ 旧布局 legacyFile 只读兼容层 + 空目录
// 真实 0（非虚构）+ 读失败/缺 dataDir 的 undefined（未知不虚构 0——close 回执省略
// pending 的契约）+ [AB-01] 键空间契约（键 = 目标会话 id；record.id 形态键读到的是
// 另一个文件，与 sessionId 名下记录互不可见——防调用侧回退 record.id 的键空间锚，
// 结构级防回退断言在 subagent-core closeSubagent 用例）。
// fs 纪律：全部写删目标 = mkdtemp 自建自删（TEST-STRATEGY「新写测试判据」；
// TAIJI_AGENT_DATA_DIR 注入 tmp，不触真实数据目录）。

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { DELIVERY_RECORDS_DIRNAME, deliveryRecordsFileName } from "@zhushanwen/session-delivery";

import { countUnsettledDeliveriesFor } from "../delivery-records-count.ts";
import { createChatDeliveryStoreFor } from "../chat-delivery-store.ts";

// [AB-01] 键 = 目标会话 id（pi 会话 id 形态；runtime createDiskDeliveryStoreForSession
// 同键空间——跨包契约对拍见 packages/runtime/src/services/session/__tests__/session-delivery.real.test.ts）。
const SESSION_ID = "01a25fa9-8940-7783-9ad1-a3ca4dd4decc";
// record.id 形态键（sa- 族）：与 SESSION_ID 在 isPiSessionId 宽松同域下形状不可分，
// 本文件用它证明「键空间分离」——record.id 键解析到另一个文件，读不到 sessionId 名下记录。
const RECORD_ID = "sa-count-test-1";

let dataDir: string;

function recordsFile(key: string): string {
	return join(dataDir, DELIVERY_RECORDS_DIRNAME, deliveryRecordsFileName(key));
}

/** 最小子代理行（payload 形状对折叠无影响——计数只读 id 集）。 */
function recordLine(id: string): string {
	return `${JSON.stringify({ t: "record", r: { id, lane: "notify", payload: { kind: "text", content: id }, intent: "interrupt-at-turn-boundary", recordedAt: 1 } })}\n`;
}

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "w2-delivery-count-"));
	process.env.TAIJI_AGENT_DATA_DIR = dataDir;
	delete process.env.PI_CODING_AGENT_DIR;
});

afterAll(() => {
	rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("countUnsettledDeliveriesFor", () => {
	it("折叠口径：records −（settled 终局 ∪ ok）——未结清只计 1", () => {
		mkdirSync(join(dataDir, DELIVERY_RECORDS_DIRNAME), { recursive: true });
		writeFileSync(
			recordsFile(SESSION_ID),
			recordLine("live-1") + recordLine("done-1") + '{"t":"settled","id":"done-1","at":2}\n' + recordLine("ok-1") + '{"t":"ok","id":"ok-1","at":3}\n',
		);
		expect(countUnsettledDeliveriesFor(SESSION_ID)).toBe(1);
	});

	it("[AB-01] 键空间分离：sessionId 名下记录不会被 record.id 形态键读到（防调用侧回退锚）", () => {
		mkdirSync(join(dataDir, DELIVERY_RECORDS_DIRNAME), { recursive: true });
		writeFileSync(recordsFile(SESSION_ID), recordLine("live-1"));
		expect(countUnsettledDeliveriesFor(SESSION_ID)).toBe(1);
		// record.id 键解析到另一个文件（不存在 = 真实空态 0）：调用侧若回退 record.id，
		// pending 会从 1 变 0（谎报确认为零）——本断言与 subagent-core 的「无 sessionFile
		// 不回落」结构断言共同封死键空间回退。
		expect(countUnsettledDeliveriesFor(RECORD_ID)).toBe(0);
	});

	it("[AB-01] 非 pi 会话 id 键（含路径毒字符）= undefined（诚实未知，不按错键读文件）", () => {
		expect(countUnsettledDeliveriesFor("../escape")).toBeUndefined();
		expect(countUnsettledDeliveriesFor("")).toBeUndefined();
	});

	it("无记录文件 = 真实空态 0（非虚构：磁盘无记录 = 无未结清承诺）", () => {
		expect(countUnsettledDeliveriesFor(SESSION_ID)).toBe(0);
	});

	it("旧布局 legacyFile 只读兼容层参与折叠（B 档改名 rename 失败形态）", () => {
		mkdirSync(join(dataDir, DELIVERY_RECORDS_DIRNAME), { recursive: true });
		mkdirSync(join(dataDir, "delivery-outbox"), { recursive: true });
		// 旧目录 1 条已终局（settled）+ 1 条未终局；新目录 1 条未结清
		writeFileSync(
			join(dataDir, "delivery-outbox", deliveryRecordsFileName(SESSION_ID)),
			recordLine("legacy-done") + '{"t":"ack","id":"legacy-done","at":5}\n' + recordLine("legacy-live"),
		);
		writeFileSync(recordsFile(SESSION_ID), recordLine("new-live"));
		expect(countUnsettledDeliveriesFor(SESSION_ID)).toBe(2);
	});

	it("读失败 = undefined（fail-visible：未知不虚构 0）", () => {
		mkdirSync(join(dataDir, DELIVERY_RECORDS_DIRNAME), { recursive: true });
		// 路径指到目录上：readFileSync 对目录抛 EISDIR → 计数不可知
		mkdirSync(recordsFile(SESSION_ID));
		expect(countUnsettledDeliveriesFor(SESSION_ID)).toBeUndefined();
	});

	it("dataDir 与 PI_CODING_AGENT_DIR 均缺席 = undefined（裸 pi 非 taiji 宿主）", () => {
		delete process.env.TAIJI_AGENT_DATA_DIR;
		delete process.env.PI_CODING_AGENT_DIR;
		expect(countUnsettledDeliveriesFor(SESSION_ID)).toBeUndefined();
	});

	it("PI_CODING_AGENT_DIR 剥一层推导（=<dataDir>/agent 形态）", () => {
		delete process.env.TAIJI_AGENT_DATA_DIR;
		process.env.PI_CODING_AGENT_DIR = join(dataDir, "agent");
		mkdirSync(join(dataDir, DELIVERY_RECORDS_DIRNAME), { recursive: true });
		writeFileSync(recordsFile(SESSION_ID), recordLine("live-pi"));
		expect(countUnsettledDeliveriesFor(SESSION_ID)).toBe(1);
	});
});


// ============================================================
// [subagent-message-steer] chat-delivery-store：busy 受理承诺存储装配（写侧）
// —— TAIJI_AGENT_DATA_DIR 权威值 / PI_CODING_AGENT_DIR 剥层回落 / dataDir 缺席
// undefined / [DR-2] 非常规文件前置门 / persist-ack 落盘往返（磁盘契约同源）。
// ============================================================
describe("createChatDeliveryStoreFor", () => {
	it("dataDir 在册 → store 可 persist/ack 往返（落盘路径 = delivery-records/<subagentId 转义>.jsonl）", () => {
		// dataDir 由 beforeEach 注入（tmp）。
		const store = createChatDeliveryStoreFor(RECORD_ID);
		expect(store).toBeDefined();
		store!.persist({
			id: "sa-msg-1",
			lane: "queued",
			payload: { kind: "text", content: "hello" },
			intent: "interrupt-at-turn-boundary",
			recordedAt: 1,
			meta: { clientUuid: "tc-1" },
		});
		expect(store!.loadUndelivered()).toHaveLength(1);
		store!.ack("sa-msg-1");
		expect(store!.loadUndelivered()).toHaveLength(0);
		expect(store!.hasTerminal("sa-msg-1")).toBe(true);
		// 磁盘契约：文件确实落在 delivery-records/ 下、可被同源计数端口读出。
		expect(existsSync(recordsFile(RECORD_ID))).toBe(true);
	});

	it("dataDir 缺席（两 env 均无）→ undefined（裸 pi：受理通道不可用，core 回落忙时拒绝）", () => {
		delete process.env.TAIJI_AGENT_DATA_DIR;
		const savedPi = process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_CODING_AGENT_DIR;
		try {
			expect(createChatDeliveryStoreFor(RECORD_ID)).toBeUndefined();
		} finally {
			if (savedPi !== undefined) process.env.PI_CODING_AGENT_DIR = savedPi;
		}
	});

	it("PI_CODING_AGENT_DIR 回落 = 剥一层 agent 根（与 runtime getDataDir 同源推导）", () => {
		delete process.env.TAIJI_AGENT_DATA_DIR;
		const savedPi = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = join(dataDir, "agent");
		mkdirSync(join(dataDir, "agent"), { recursive: true });
		mkdirSync(join(dataDir, DELIVERY_RECORDS_DIRNAME), { recursive: true });
		try {
			const store = createChatDeliveryStoreFor(RECORD_ID);
			expect(store).toBeDefined();
			store!.persist({
				id: "sa-msg-2",
				lane: "queued",
				payload: { kind: "text", content: "x" },
				intent: "interrupt-at-turn-boundary",
				recordedAt: 1,
			});
			// 落盘位置 = dataDir/delivery-records/（agent 剥一层后的 dataDir）。
			expect(existsSync(recordsFile(RECORD_ID))).toBe(true);
		} finally {
			if (savedPi !== undefined) process.env.PI_CODING_AGENT_DIR = savedPi;
		}
	});

	it("[DR-2] 非常规文件（目录占位）→ undefined + 不打开（fail-visible 留痕）", () => {
		mkdirSync(join(dataDir, DELIVERY_RECORDS_DIRNAME), { recursive: true });
		// 用目录占位记录文件（lstat 判非 regular）。
		mkdirSync(recordsFile(RECORD_ID));
		const savedPi = process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_CODING_AGENT_DIR;
		try {
			expect(createChatDeliveryStoreFor(RECORD_ID)).toBeUndefined();
		} finally {
			if (savedPi !== undefined) process.env.PI_CODING_AGENT_DIR = savedPi;
		}
	});
});
