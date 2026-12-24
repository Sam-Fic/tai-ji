// delivery-records-count-contract.test.ts — [AB-01] 跨包键空间契约对拍（runtime 写侧 ↔
// extension 宿主读侧）。
//
// 缺陷背景（AB-01 must-fix）：扩展宿主 close 回执的 pending:N 计数原以 record.id
// （sa-<uuid> 族）为键拼投递记录文件名，而 runtime 写入键 = 目标 sessionId——两个键
// 空间永不交集，close 回执恒报 pending:0（把「未知」谎报成「确认为零」）。本测试用
// runtime 真实装配方（createDiskDeliveryStoreForSession，与生产写点同目录/同文件名
// 单源）写一条未结清承诺，断言扩展宿主读侧（跨包直引宿主实现源）按 sessionId 键读到
// 它；并断言 record.id 形态键读到的是另一个文件（键空间分离，防调用侧回退锚的结构
// 补充——结构级「不回落 record.id」断言在 subagent-core conversation-continuation
// closeSubagent 用例）。
//
// fs 纪律：mkdtemp 自建自删 + TAIJI_AGENT_DATA_DIR 注入 tmp（test-guard 白名单域），
// 不触真实数据目录。单测层（mock 型逻辑：真 fs 但全部落在自建 tmp，无真进程/无墙钟）。

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDiskDeliveryStoreForSession } from "../services/session/session-delivery-registry.js";
// 跨包直引扩展宿主实现源（键空间契约的被测另一半；探针族同款形态，测试层消费不涉
// 打包边界）。
import { countUnsettledDeliveriesFor } from "../../../../extensions/universal/subagent-workflow/src/delivery-records-count.ts";

const SESSION_ID = "01a25fa9-8940-7783-9ad1-a3ca4dd4decc";
const RECORD_ID = "sa-contract-record-1";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "ab01-contract-"));
  process.env.TAIJI_AGENT_DATA_DIR = dataDir;
  delete process.env.PI_CODING_AGENT_DIR;
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("AB-01 跨包键空间契约：runtime 写侧 sessionId 键 ↔ 扩展宿主读侧", () => {
  it("runtime createDiskDeliveryStoreForSession(sid) 写记录 → 扩展侧按同键读到 pending:1", () => {
    mkdirSync(join(dataDir, "delivery-records"), { recursive: true });
    const store = createDiskDeliveryStoreForSession(SESSION_ID);
    store.persist({
      id: "p-contract-1",
      lane: "direct",
      payload: { kind: "text", content: "contract probe" },
      intent: "interrupt-at-turn-boundary",
      recordedAt: 1,
    });
    // runtime 写侧文件落在 <dataDir>/delivery-records/<escaped sid>.jsonl；扩展读侧
    // 以同一键空间（DELIVERY_RECORDS_DIRNAME + deliveryRecordsFileName 单源）解析。
    expect(countUnsettledDeliveriesFor(SESSION_ID)).toBe(1);
  });

  it("防回退锚：record.id 形态键解析到另一文件，读不到 sessionId 名下记录（回退即 pending:1→0）", () => {
    mkdirSync(join(dataDir, "delivery-records"), { recursive: true });
    const store = createDiskDeliveryStoreForSession(SESSION_ID);
    store.persist({
      id: "p-contract-2",
      lane: "direct",
      payload: { kind: "text", content: "contract probe 2" },
      intent: "interrupt-at-turn-boundary",
      recordedAt: 1,
    });
    expect(countUnsettledDeliveriesFor(SESSION_ID)).toBe(1);
    // record.id 键空间（sa- 族）在磁盘上无 runtime 写入的文件：读侧返回真实空态 0。
    // 调用侧（subagent-lifecycle）若回退 record.id 键，close 回执会从 pending:1 退化为
    // pending:0 / 省略——本断言钉住两个键空间互不可见。
    expect(countUnsettledDeliveriesFor(RECORD_ID)).toBe(0);
  });

  it("终局承诺（settled 行）不计入：送达/撤销终局折叠后 pending 归 0", () => {
    mkdirSync(join(dataDir, "delivery-records"), { recursive: true });
    const store = createDiskDeliveryStoreForSession(SESSION_ID);
    store.persist({
      id: "p-contract-3",
      lane: "direct",
      payload: { kind: "text", content: "contract probe 3" },
      intent: "interrupt-at-turn-boundary",
      recordedAt: 1,
    });
    store.ack("p-contract-3");
    expect(countUnsettledDeliveriesFor(SESSION_ID)).toBe(0);
  });
});
