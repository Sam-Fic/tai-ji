// store 装配面契约测试（v13.1 DeliveryStore 扩展的 port 半区适配）。
//
// 背景：DeliveryStore v13.1 新增 loadAll（重放数据源）/ markOk（ok 销账索引）。
// 本端口介质 = session entry（无磁盘 JSONL 行型），适配实现 = loadAll 恒空快照 +
// markOk 有意 no-op（理由见 delivery-port.ts 装配段注释）。内核当前不消费这两方法
// （loadAll 的消费方 = runtime 半区 disk-store 经 corrupt-quarantine 重放链），handle
// 也不外泄 store——故经「透传捕获」式 mock 拿到装配传入的 store 引用直测适配契约：
// 真内核全程参与（行为零失真），mock 只多拿一个观测点。
//
// 契约锚（为什么值得锁）：session-entry 介质的 loadAll 必须恒空 okIds/corruptLines
// （本通道重放以 session_start 差集裁决，送达事实由 message_end ack 承载）——若未来
// 有人把磁盘行型语义（ok 索引 / 损坏行计数）错塞进本实现，重放将出现第二事实源。
import { describe, expect, it, vi } from "vitest";

import { DEFAULT_NOTIFY_CUSTOM_TYPE } from "../journal.ts";
import { createDeliveryPort } from "../delivery-port.ts";
import type { DeliveryPortHost } from "../types.ts";
import type { DeliveryStore } from "@zhushanwen/session-delivery";

// 透传捕获：createDelivery 参数原样转发真实现，仅旁路记录 config.store 引用。
const captured = vi.hoisted(() => ({ store: undefined as DeliveryStore | undefined }));
vi.mock("@zhushanwen/session-delivery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@zhushanwen/session-delivery")>();
  return {
    ...actual,
    createDelivery: (port, config) => {
      captured.store = config.store;
      return actual.createDelivery(port, config);
    },
  };
});

function makeHost() {
  const entries: Array<Record<string, unknown>> = [];
  const host: DeliveryPortHost = {
    appendEntry: (customType, data) => {
      entries.push({ type: "custom", customType, data });
    },
    readSessionEntries: () => entries,
    isIdle: () => true,
    sendMessage: vi.fn(),
    onMessageEnd: vi.fn(() => () => {}),
    onAgentSettled: vi.fn(() => () => {}),
    onSessionBeforeCompact: vi.fn(() => () => {}),
    onSessionCompact: vi.fn(() => () => {}),
    onSessionCompactFailed: vi.fn(() => () => {}),
    logger: { warn: vi.fn(), debug: vi.fn() },
  };
  return { host, entries };
}

describe("store 装配面（v13.1 loadAll / markOk 适配契约）", () => {
  it("空账本 loadAll：records / okIds / corruptLines 恒空（session-entry 介质无磁盘行型）", () => {
    const { host } = makeHost();
    const port = createDeliveryPort(host);
    const store = captured.store;
    expect(store).toBeDefined();
    expect(store!.loadAll()).toEqual({
      records: [],
      okIds: [],
      corruptLines: 0,
      legacySettledIds: [],
    });
    expect(port).toBeDefined(); // handle 面自检（本测试经构造期装配捕获 store）
  });

  it("受理后 loadAll：records 取 outbox 全量（含未终局项，重放不丢承诺）；ok 通道恒空", () => {
    const { host } = makeHost();
    const port = createDeliveryPort(host);
    const store = captured.store!;
    const receipt = port.deliver({
      id: "store-facet-1",
      timing: "steer",
      payload: { kind: "custom", customType: DEFAULT_NOTIFY_CUSTOM_TYPE, content: "hi", display: true },
    });
    expect(receipt.kind).toBe("accepted");
    const snapshot = store.loadAll();
    expect(snapshot.records).toHaveLength(1);
    // DeliveryStoreRecord 形状（payload 保真 + 投递时间），非 journal 行型
    expect(snapshot.records[0]).toMatchObject({
      id: "store-facet-1",
      payload: { kind: "custom", customType: DEFAULT_NOTIFY_CUSTOM_TYPE, content: "hi", display: true },
    });
    expect(snapshot.okIds).toEqual([]);
    expect(snapshot.corruptLines).toBe(0);
    // session-entry 介质的 markOk 是可丢索引语义：ok 通道与终局列正交
    expect(store.hasTerminal("store-facet-1")).toBe(false);
  });

  it("markOk 契约 no-op：不落 ack、不登记终局、重放差集不变", () => {
    const { host } = makeHost();
    const port = createDeliveryPort(host);
    const store = captured.store!;
    port.deliver({
      id: "store-facet-2",
      timing: "steer",
      payload: { kind: "custom", customType: DEFAULT_NOTIFY_CUSTOM_TYPE, content: "hi", display: true },
    });
    expect(() => store.markOk("store-facet-2")).not.toThrow();
    // 无 ack entry（no-op 不落盘）、hasTerminal 不翻（ok ≠ 终局）、快照不变
    expect(store.hasTerminal("store-facet-2")).toBe(false);
    expect(store.loadAll().records).toHaveLength(1);
    // 差集重放仍视该条为未销账：同实例幂等（seenIds 挡重入）为 0，
    // 跨实例（dispose 后重建）差集命中重投——markOk 未制造第二事实源
    expect(port.recover()).toBe(0);
    port.dispose();
    const second = createDeliveryPort(host);
    expect(second.recover()).toBe(1);
  });
});
