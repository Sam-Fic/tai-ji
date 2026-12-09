// delivery-records-count.test.ts — 宿主侧未结清投递承诺计数行为锁（v13.1 D1a 波 2）。
//
// 覆盖：磁盘投递记录折叠计数（records −（耐久终局 ∪ ok）口径，实现单源
// session-delivery countUnsettledRecords）+ 旧布局 legacyFile 只读兼容层 + 空目录
// 真实 0（非虚构）+ 读失败/缺 dataDir 的 undefined（未知不虚构 0——close 回执省略
// pending 的契约）。
// fs 纪律：全部写删目标 = mkdtemp 自建自删（TEST-STRATEGY「新写测试判据」；
// TAIJI_AGENT_DATA_DIR 注入 tmp，不触真实数据目录）。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { DELIVERY_RECORDS_DIRNAME, deliveryRecordsFileName } from "@zhushanwen/session-delivery";

import { countUnsettledDeliveriesFor } from "../delivery-records-count.ts";

const RECORD_ID = "sa-count-test-1";

let dataDir: string;

function recordsFile(recordId: string): string {
	return join(dataDir, DELIVERY_RECORDS_DIRNAME, deliveryRecordsFileName(recordId));
}

/** 最小 record 行（payload 形状对折叠无影响——计数只读 id 集）。 */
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
		const file = recordsFile(RECORD_ID);
		writeFileSync(
			file,
			recordLine("live-1") + recordLine("done-1") + '{"t":"settled","id":"done-1","at":2}\n' + recordLine("ok-1") + '{"t":"ok","id":"ok-1","at":3}\n',
		);
		expect(countUnsettledDeliveriesFor(RECORD_ID)).toBe(1);
	});

	it("无记录文件 = 真实空态 0（非虚构：磁盘无记录 = 无未结清承诺）", () => {
		expect(countUnsettledDeliveriesFor(RECORD_ID)).toBe(0);
	});

	it("旧布局 legacyFile 只读兼容层参与折叠（B 档改名 rename 失败形态）", () => {
		mkdirSync(join(dataDir, DELIVERY_RECORDS_DIRNAME), { recursive: true });
		mkdirSync(join(dataDir, "delivery-outbox"), { recursive: true });
		// 旧目录 1 条已终局（settled）+ 1 条未终局；新目录 1 条未结清
		writeFileSync(
			join(dataDir, "delivery-outbox", deliveryRecordsFileName(RECORD_ID)),
			recordLine("legacy-done") + '{"t":"ack","id":"legacy-done","at":5}\n' + recordLine("legacy-live"),
		);
		writeFileSync(recordsFile(RECORD_ID), recordLine("new-live"));
		expect(countUnsettledDeliveriesFor(RECORD_ID)).toBe(2);
	});

	it("读失败 = undefined（fail-visible：未知不虚构 0）", () => {
		mkdirSync(join(dataDir, DELIVERY_RECORDS_DIRNAME), { recursive: true });
		// 路径指到目录上：readFileSync 对目录抛 EISDIR → 计数不可知
		mkdirSync(recordsFile(RECORD_ID));
		expect(countUnsettledDeliveriesFor(RECORD_ID)).toBeUndefined();
	});

	it("dataDir 与 PI_CODING_AGENT_DIR 均缺席 = undefined（裸 pi 非 taiji 宿主）", () => {
		delete process.env.TAIJI_AGENT_DATA_DIR;
		delete process.env.PI_CODING_AGENT_DIR;
		expect(countUnsettledDeliveriesFor(RECORD_ID)).toBeUndefined();
	});

	it("PI_CODING_AGENT_DIR 剥一层推导（=<dataDir>/agent 形态）", () => {
		delete process.env.TAIJI_AGENT_DATA_DIR;
		process.env.PI_CODING_AGENT_DIR = join(dataDir, "agent");
		mkdirSync(join(dataDir, DELIVERY_RECORDS_DIRNAME), { recursive: true });
		writeFileSync(recordsFile(RECORD_ID), recordLine("live-pi"));
		expect(countUnsettledDeliveriesFor(RECORD_ID)).toBe(1);
	});
});
