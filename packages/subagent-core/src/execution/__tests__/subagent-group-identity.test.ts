// src/execution/__tests__/subagent-group-identity.test.ts
//
// [subagent-domain-redesign M1] 组身份（groupId）全链路落位规格——纯 additive：
// identity 域 → record-created 帧 → fold → manifest 派生索引 → 读模型（视图/list/
// wire 之外的本批 core 面）逐环节透出；无组路径全链路 undefined（旧语义零迁移）；
// 旧帧（无 groupId 键）解析不报错。
//
// 本批契约 = 字段存在但零消费：本文件只验透传与缺席语义，不验任何行为
// （组通知 / 成员静默 / 工具参数属 M2）。机器面 = scripts/check-subagent-group-contract.mjs
// （登记表 + G1 帧写点唯一 + G2 单值形态）；本文件是行为面（fold/投影纯函数）。
//
// 全部用例为 mock 逻辑（纯函数 + deps 注入假 store，零真 FS——TEST-STRATEGY
// 单测判据；真落盘往返由既有 subagent-origin.test.ts 同族集成门控资产覆盖）。

import { describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({
  getLogger: () => loggerMock,
}));

import { createSubagentState } from "../persistence/subagent-execution.ts";
import { buildAdoptedManifestProjection, buildCreatedEventPayload } from "../persistence/subagent-entry-write.ts";
import {
  INITIAL_RECORD_EVENT_FOLD_STATE,
  foldSubagentEvents,
  parseSubagentEventFileLine,
} from "../persistence/subagent-events.ts";
import type { SubagentCreatedEvent, SubagentEventFoldState } from "../persistence/subagent-events.ts";
import {
  buildFileCacheEntry,
  derivedManifestRecord,
  identityFromFold,
  identityFromFoldSource,
  manifestToSubagent,
  recordToSubagent,
  terminalManifestRecord,
} from "../persistence/subagent-store-rebuild.ts";
import { GROUP_MAX_MEMBERS } from "../../shared/run-vocabulary.ts";
import { recordToListItem } from "../assembly/subagent-actions-core.ts";
import { SubagentAccess } from "../service/subagent-access.ts";
import type { ResolvedIdentity } from "../service/subagent-access.ts";
import type { SubagentState } from "../domain/subagent-model.ts";
import type { SubagentManifest } from "../persistence/manifest-store.ts";

/** 构造 SubagentState（over 覆盖任意字段；groupId 走 createSubagentState identity 参数面）。 */
function makeRecord(over: Partial<SubagentState> = {}, groupId?: string): SubagentState {
  return createSubagentState("sa-group-test", {
    agent: "worker",
    model: "p/m",
    mode: "background",
    taskPrompt: "t",
    slug: "group-test",
    startedAt: 1000,
    mainSessionId: "sess-root",
    ...(groupId !== undefined ? { groupId } : {}),
    ...over,
  });
}

/** 构造 record-created 帧（groupId 经 Partial 覆盖注入；seq/ts 必填）。 */
function makeCreatedEvent(id: string, over: Partial<SubagentCreatedEvent> = {}): SubagentCreatedEvent {
  return {
    type: "record-created",
    seq: 1,
    ts: 1000,
    id,
    agent: "worker",
    task: "t",
    slug: "group-test",
    origin: "tool",
    mainSessionId: "sess-root",
    depth: 0,
    mode: "background",
    startedAt: 1000,
    ...over,
  };
}

function foldOf(...events: SubagentCreatedEvent[]): SubagentEventFoldState {
  return foldSubagentEvents(events);
}

describe("M1 identity 域（创建期一次确定）", () => {
  it("createSubagentState identity 带 groupId → record.groupId 可读", () => {
    expect(makeRecord({}, "review-round-1").groupId).toBe("review-round-1");
  });

  it("createSubagentState 不带 groupId → undefined（旧语义零迁移）", () => {
    expect(makeRecord().groupId).toBeUndefined();
    // 序列化字节零迁移：undefined 经 JSON.stringify 自然缺省（无键）
    expect(JSON.stringify(makeRecord())).not.toContain("groupId");
  });
});

describe("M1 事件帧（record-created.groupId）", () => {
  it("identity 带 groupId → 帧带键；不带 → 键缺席", () => {
    const withGroup = buildCreatedEventPayload(makeRecord({}, "g1"));
    expect(withGroup).toMatchObject({ type: "record-created", groupId: "g1" });

    const withoutGroup = buildCreatedEventPayload(makeRecord());
    expect("groupId" in withoutGroup).toBe(false);
    expect(JSON.parse(JSON.stringify(withoutGroup))).not.toHaveProperty("groupId");
  });

  it("旧帧兼容：手工构造无 groupId 键的旧帧行解析不报错，fold 后 identity.groupId = undefined", () => {
    // 旧帧字面 fixture（键集合 = M1 前的 created 帧形态；JSON 文本级构造）
    const legacyLine = JSON.stringify({
      type: "record-created",
      seq: 1,
      ts: 1000,
      id: "sa-legacy",
      agent: "worker",
      task: "t",
      slug: "legacy",
      origin: "tool",
      mainSessionId: "sess-root",
      depth: 0,
      mode: "background",
      startedAt: 1000,
    });
    const parsed = parseSubagentEventFileLine(legacyLine);
    expect(parsed).not.toBeUndefined();
    const state = foldSubagentEvents([parsed as SubagentCreatedEvent]);
    expect(state.identity?.id).toBe("sa-legacy");
    expect(state.identity?.groupId).toBeUndefined();
  });

  it("fold：带 groupId 的 created 帧 → state.identity.groupId 可读", () => {
    const state = foldOf(makeCreatedEvent("sa-1", { groupId: "g1" }));
    expect(state.identity?.groupId).toBe("g1");
  });
});

describe("M1 fold → 重建链（identityFromFold / buildRecord）", () => {
  it("identityFromFoldSource / identityFromFold 透出 groupId；无组 fold 归 undefined", () => {
    const withGroup = foldOf(makeCreatedEvent("sa-1", { groupId: "g1" }));
    expect(identityFromFoldSource(withGroup)?.groupId).toBe("g1");
    const recon = identityFromFold(withGroup, "/tmp/sa-1.jsonl");
    expect(recon?.groupId).toBe("g1");

    const withoutGroup = foldOf(makeCreatedEvent("sa-2"));
    expect(identityFromFoldSource(withoutGroup)?.groupId).toBeUndefined();
    expect(identityFromFold(withoutGroup, "/tmp/sa-2.jsonl")?.groupId).toBeUndefined();
    expect(identityFromFoldSource(INITIAL_RECORD_EVENT_FOLD_STATE)).toBeUndefined();
  });

  it("buildRecord（轻量装配路径）→ 视图 groupId 带出 / 缺席", () => {
    const stamps = { jsonl: { mtimeMs: 1, size: 1 }, binding: { mtimeMs: 1, size: 1 } };
    const withGroup = buildFileCacheEntry(
      identityFromFold(foldOf(makeCreatedEvent("sa-1", { groupId: "g1" })), "/tmp/sa-1.jsonl")!,
      "/tmp/sa-1.jsonl",
      stamps,
      undefined,
      null,
    );
    expect(withGroup.light.groupId).toBe("g1");
    const withoutGroup = buildFileCacheEntry(
      identityFromFold(foldOf(makeCreatedEvent("sa-2")), "/tmp/sa-2.jsonl")!,
      "/tmp/sa-2.jsonl",
      stamps,
      undefined,
      null,
    );
    expect(withoutGroup.light.groupId).toBeUndefined();
  });
});

describe("M1 manifest 派生索引（可丢可重建）", () => {
  it("derivedManifestRecord / terminalManifestRecord → manifest.groupId 带出；无组不落键", () => {
    const derived = derivedManifestRecord(recordToSubagent(makeRecord({}, "g1")));
    expect(derived.groupId).toBe("g1");
    const terminal = terminalManifestRecord(makeRecord({}, "g1"));
    expect(terminal.groupId).toBe("g1");

    const derivedBare = derivedManifestRecord(recordToSubagent(makeRecord()));
    expect("groupId" in derivedBare).toBe(false);
    const terminalBare = terminalManifestRecord(makeRecord());
    expect("groupId" in terminalBare).toBe(false);
  });

  it("manifestToSubagent 回读 groupId；旧 manifest（无键）→ undefined", () => {
    const manifest: SubagentManifest = {
      id: "sa-1",
      mainSessionId: "sess-root",
      agentName: "worker",
      status: "running",
      executionStatus: "running",
      createdAt: 1000,
      task: "t",
      slug: "group-test",
      groupId: "g1",
    };
    expect(manifestToSubagent(manifest)?.groupId).toBe("g1");
    const legacy: SubagentManifest = { ...manifest };
    delete (legacy as { groupId?: string }).groupId;
    expect(manifestToSubagent(legacy)?.groupId).toBeUndefined();
  });

  it("buildAdoptedManifestProjection → groupId 随 created 帧下行", () => {
    const fold = foldOf(makeCreatedEvent("sa-1", { groupId: "g1" }));
    expect(buildAdoptedManifestProjection(fold, "sa-1", "interrupted", 2000)?.groupId).toBe("g1");
    const bare = foldOf(makeCreatedEvent("sa-2"));
    expect("groupId" in (buildAdoptedManifestProjection(bare, "sa-2", "interrupted", 2000) ?? {})).toBe(false);
  });
});

describe("M1 读模型（视图 / list / 内存源派生）", () => {
  it("recordToSubagent 内存源派生透传 groupId；无组 undefined", () => {
    expect(recordToSubagent(makeRecord({}, "g1")).groupId).toBe("g1");
    expect(recordToSubagent(makeRecord()).groupId).toBeUndefined();
  });

  it("recordToListItem → list 条目 groupId 透出 / 缺席", () => {
    const item = recordToListItem(recordToSubagent(makeRecord({}, "g1")));
    expect(item.groupId).toBe("g1");
    const bare = recordToListItem(recordToSubagent(makeRecord()));
    expect(bare.groupId).toBeUndefined();
    expect(JSON.parse(JSON.stringify(bare))).not.toHaveProperty("groupId");
  });
});

describe("M1 创建参数面（createRegisteredRecord identity 参数）", () => {
  /** 假 deps：register 捕获 record，零磁盘。 */
  function makeRecordAccess(registered: SubagentState[]): SubagentAccess {
    return new SubagentAccess({
      assertReady: () => {},
      getStore: () =>
        ({
          register: (record: SubagentState) => {
            registered.push(record);
            return Promise.resolve();
          },
          reportSessionTransition: () => {},
        }) as never,
      getManifestStore: () => undefined as never,
      getModelService: () => undefined as never,
      getMainSessionId: () => "sess-root",
      getSessionId: () => "sess-root",
      getMainSessionFile: () => undefined,
      getExecNesting: () =>
        ({ current: () => undefined, baseline: () => undefined }) as never,
    });
  }

  const identity: ResolvedIdentity = {
    agent: "worker",
    agentConfig: undefined,
    resolved: { model: undefined, thinkingLevel: undefined },
  };
  const opts = { taskPrompt: "t", slug: "group-test", mode: "background" } as never;

  it("groupId 形参 → 注册 record 带组身份；缺省 → undefined（旧语义零迁移）", async () => {
    const captured: SubagentState[] = [];
    await makeRecordAccess(captured).createRegisteredRecord(identity, opts, "background", undefined, "g1");
    expect(captured[0]?.groupId).toBe("g1");

    const bare: SubagentState[] = [];
    await makeRecordAccess(bare).createRegisteredRecord(identity, opts, "background");
    expect(bare[0]?.groupId).toBeUndefined();
    // 帧写点单源联动：无组 record → buildCreatedEventPayload 无键（G1 唯一写点的缺席半边）
    expect("groupId" in buildCreatedEventPayload(bare[0]!)).toBe(false);
  });
});

describe("GROUP_MAX_MEMBERS 常量（§6.1 预置，M2 消费）", () => {
  it("锁定值 20（通知索引行数上界锚；与已退役 batch maxItems 同值）", () => {
    // barrel 导出（src/index.ts 对齐 SLUG_MAX_LENGTH 惯例）不在此断言——包入口 barrel
    // 是本目录测试的禁 import 边（C-data-27 反向依赖检查）；导出行存在性由 barrel
    // 消费方编译（tsc）与本检查脚本登记表覆盖。
    expect(GROUP_MAX_MEMBERS).toBe(20);
  });
});
