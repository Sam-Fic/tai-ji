// src/execution/__tests__/record-created-write-failure.test.ts
//
// [U5 / §6.7] record-created 首帧写失败响亮化（行为轨三步）的回归锚：
//   1. syncCreation 直写 journal（不经 appendEvent 的 catch-吞错过程面），失败原样抛出；
//   2. SubagentRecordStore.register 返回首帧落盘 promise，入内存索引在落盘成功之后——
//      不变量「内存有 ⟺ 磁盘有创建帧」；
//   3. createRegisteredRecord async（await register），创建失败 = 派发链 reject——
//      零内存登记、零 pending 登记、零引擎 spawn。
// 另锁冷路径行为保持：磁盘已有创建帧（revive / 重启后重注册 / 冷查重建）零写入、
// 同步入索引（调用链同步可见性不回退）。
//
// 门控：真 fs（mkdtemp 自建自删）→ 集成池（test-guard/integration-fs-pool.json 登记）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { clearEngines } from "../engine/registry.ts";
import { registerFakePiEngine, type FakePiEnginePort } from "./helpers/fake-engine-port.ts";
import { emptyRegistry, CTX_MODEL } from "./helpers/model-registry-mock.ts";
import { makePi, type PiMock } from "./helpers/pi-mock.ts";
import { makeDispatchPendingHarness, pendingRegisterOpts } from "./helpers/workflow-dispatch-pending-harness.ts";
import { createSubagentSession } from "../persistence/execution-record.ts";
import { recordEventsPath } from "../persistence/record-events.ts";
import { SubagentRecordStore } from "../persistence/record-store.ts";
import type { SubagentSession } from "../domain/record-model.ts";
import { ModelConfigService } from "../assembly/model-config-service.ts";
import { SubagentService } from "../subagent-service.ts";
import { getSubagentRecordsDir } from "../assembly/path-encoding.ts";

type CapturePi = { appendEntry: (customType: string, data: unknown) => void };

function makeCapturePi(captured: Array<{ customType: string; data: unknown }>): CapturePi {
  return {
    appendEntry: (customType: string, data: unknown) => {
      captured.push({ customType, data });
    },
  };
}

function makeRecord(id: string, rootSessionId = "sess-u5"): SubagentSession {
  return createSubagentSession(id, {
    agent: "general-purpose",
    model: "prov/model-1",
    mode: "background",
    slug: "u5",
    taskPrompt: "u5 record-created write failure",
    startedAt: 1000,
    rootSessionId,
    controller: new AbortController(),
  });
}

function createdFrameCount(eventsContent: string): number {
  return eventsContent.split("\n").filter((l) => l.includes('"record-created"')).length;
}

// ============================================================
// store 层：register 首帧落盘 promise（U5 三步之 1 + 2）
// ============================================================
describe("register 首帧写失败响亮（U5）", () => {
  let rootDir: string;
  let sessionsDir: string;
  let recordsDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "u5-created-fail-"));
    sessionsDir = path.join(rootDir, "sessions");
    recordsDir = path.join(rootDir, "records");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(recordsDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("首帧落盘失败 → register reject + 内存零登记 + v2 条目零写入；修复后同 id 重试收敛", async () => {
    const captured: Array<{ customType: string; data: unknown }> = [];
    // recordsDir 路径被普通文件占据（append ENOTDIR）——首帧路径的确定性失败注入
    //（journal append 惰性建目录，缺目录会被自建，须占位文件阻断）。
    const blocker = path.join(rootDir, "blocker");
    fs.writeFileSync(blocker, "occupied by a regular file");
    const doomedDir = path.join(blocker, "records");
    const store = new SubagentRecordStore(
      () => sessionsDir,
      undefined,
      makeCapturePi(captured) as never,
      () => doomedDir,
    );
    const record = makeRecord("sa-u5-fail");

    await expect(store.register(record)).rejects.toThrow(/ENOTDIR/);

    // 不变量「内存有 ⟺ 磁盘有创建帧」：落盘失败 = 零内存登记。
    expect(store.getMutable("sa-u5-fail")).toBeUndefined();
    // v2 注册条目在落盘成功段内才写——失败路径零条目。
    expect(captured).toHaveLength(0);
    // 事件文件零残留（失败尝试不落半帧）。
    expect(fs.existsSync(doomedDir)).toBe(false);

    // 修复（移除占位文件、补建目录）后重试：同 id 收敛，恰一条 created 帧 + 一条注册条目。
    fs.rmSync(blocker);
    fs.mkdirSync(doomedDir, { recursive: true });
    const retry = makeRecord("sa-u5-fail");
    await store.register(retry);
    expect(store.getMutable("sa-u5-fail")).toBe(retry);
    const events = fs.readFileSync(recordEventsPath(doomedDir, "sa-u5-fail"), "utf8");
    expect(createdFrameCount(events)).toBe(1);
    expect(captured).toHaveLength(1);
    expect((captured[0] as { customType: string }).customType).toBe("subagent-record");
  });

  it("冷路径（磁盘已有创建帧）→ 同步入索引、事件文件零追加、注册条目零重复", async () => {
    const capturedA: Array<{ customType: string; data: unknown }> = [];
    const storeA = new SubagentRecordStore(
      () => sessionsDir,
      undefined,
      makeCapturePi(capturedA) as never,
      () => recordsDir,
    );
    await storeA.register(makeRecord("sa-u5-cold"));
    const before = fs.readFileSync(recordEventsPath(recordsDir, "sa-u5-cold"), "utf8");
    expect(createdFrameCount(before)).toBe(1);

    // 新 store 实例（fold 缓存空 = 模拟重启后重注册 / 冷查重建形态）。
    const capturedB: Array<{ customType: string; data: unknown }> = [];
    const storeB = new SubagentRecordStore(
      () => sessionsDir,
      undefined,
      makeCapturePi(capturedB) as never,
      () => recordsDir,
    );
    const revived = makeRecord("sa-u5-cold");
    // 冷路径零写入 → register 保持同步调用形态：不 await，同步段内断言内存可见性。
    const pending = storeB.register(revived);
    expect(storeB.getMutable("sa-u5-cold")).toBe(revived);
    expect(fs.readFileSync(recordEventsPath(recordsDir, "sa-u5-cold"), "utf8")).toBe(before);
    expect(capturedB).toHaveLength(0); // 幂等：注册条目不重复
    await pending;
  });
});

// ============================================================
// dispatch 层：createRegisteredRecord 失败 = 派发链零副作用（U5 三步之 3）
// ============================================================
describe("executeWorkflowAgent 创建失败响亮（U5）", () => {
  it("createRegisteredRecord reject → 派发 reject + 零 pending 登记 + 零引擎 spawn", async () => {
    const h = makeDispatchPendingHarness();
    // 注入首帧写失败（真实链 register → syncCreation → journal.append 的 reject 语义）。
    // deps 成员 readonly——可写视图覆盖（结构同构，仅本字段替换）。
    (h.deps as { createRegisteredRecord: typeof h.deps.createRegisteredRecord }).createRegisteredRecord = vi.fn(async () => {
      throw new Error("simulated journal ENOSPC (U5)");
    });

    await expect(h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), "run-u5-fail")).rejects.toThrow(
      /simulated journal ENOSPC/,
    );

    // 零 pending 登记（emitPendingRegister 在 await createRegisteredRecord 之后）。
    expect(h.emitPendingRegister).not.toHaveBeenCalled();
    // 零引擎 spawn（runWorkflowEngineTask 不可达）。
    const engine = h.deps.resolveChatEnginePort();
    expect((engine.run as unknown as Mock).mock.calls).toHaveLength(0);
  });

  it("创建成功 → pending 登记在落盘完成之后（await 时序）", async () => {
    const h = makeDispatchPendingHarness();
    const order: string[] = [];
    let releaseCreate!: () => void;
    (h.deps as { createRegisteredRecord: typeof h.deps.createRegisteredRecord }).createRegisteredRecord = vi.fn(
      (): Promise<SubagentSession> =>
        new Promise((resolve) => {
          releaseCreate = () => {
            order.push("created");
            resolve(h.record);
          };
        }),
    );
    (h.emitPendingRegister as Mock).mockImplementation(() => {
      order.push("pending");
    });

    const pending = h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), "run-u5-order");
    // 等链悬挂到 createRegisteredRecord 的 await 门上（门 promise 未 resolve 前
    // releaseCreate 未赋值；悬挂后链不可推进——pending 不可能提前登记）。
    await vi.waitFor(() => expect(typeof releaseCreate).toBe("function"), { interval: 1 });
    expect(order).toEqual([]);
    releaseCreate();
    await pending;
    expect(order).toEqual(["created", "pending"]);
  });
});

// ============================================================
// 全链（真实 SubagentService）：subagent_start 路径零 spawn、零 pending、零内存登记
// ============================================================
describe("execute 全链创建帧写失败（U5 §10.1 #18）", () => {
  let agentDir: string;
  let dataDir: string;
  let service: SubagentService;
  let pi: PiMock;
  let fake: FakePiEnginePort;

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "u5-full-chain-"));
    dataDir = path.join(agentDir, "engine-data");
    process.env["TAIJI_AGENT_DATA_DIR"] = dataDir;
    clearEngines();
    fake = registerFakePiEngine();
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    modelService.initModel({
      modelRegistry: emptyRegistry(),
      sessionId: "root-session",
      ctxModel: CTX_MODEL,
    });
    service = new SubagentService({ cwd: agentDir, modelService });
    pi = makePi();
    service.initSession({ pi, sessionId: "root-session" });
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    const prev = process.env["TAIJI_AGENT_DATA_DIR"];
    if (prev === dataDir) delete process.env["TAIJI_AGENT_DATA_DIR"];
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    vi.restoreAllMocks();
  });

  it("recordsDir 写入受阻 → execute reject：record 不在内存索引、零引擎 spawn、零 pending:register", async () => {
    // recordsDir 路径预置为普通文件 → journal append 全量 ENOTDIR（确定性失败注入）。
    const doomed = getSubagentRecordsDir("root-session", dataDir);
    fs.mkdirSync(path.dirname(doomed), { recursive: true });
    fs.writeFileSync(doomed, "occupied by a regular file");

    const store = (service as unknown as { store: SubagentRecordStore }).store;
    await expect(
      service.execute({ taskPrompt: "u5 full-chain probe", slug: "u5-full", cwd: agentDir, ctxModel: CTX_MODEL }),
    ).rejects.toThrow();

    expect(fake.runs).toHaveLength(0); // 零引擎 spawn
    expect(store.listRunningMutable()).toHaveLength(0); // 零内存登记
    const pendingEmits = (pi.events.emit as Mock).mock.calls.filter((c) => c[0] === "pending:register");
    expect(pendingEmits).toHaveLength(0); // 零 pending 登记
  });
});
