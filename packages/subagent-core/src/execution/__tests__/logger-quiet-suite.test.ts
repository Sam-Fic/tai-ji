// logger-quiet-suite.test.ts —— core/logger 单 mock 组合并（M1 合并产物；orchestration 节已按 C-data-27 拆出归位）。
//
// 合并来源（mock 集同构 = 全文件唯一 vi.mock 目标同为 "../../core/logger.ts"、工厂同形
// `() => ({ getLogger: () => loggerMock })`、loggerMock 同形 { debug, warn, error }、无
// fakeTimers；16 件逐一复核，无剔除件）：
// - execution：config / finalize-record / model-resolver / permanent-session-state-machine /
//   permanent-session-stats-baseline / rebuild-indexes / reconcile-sweep / record-binding /
//   subagent-service / batch-finalized / notify-round-chain
// - orchestration 四节已按 C-data-27 归位拆出 → src/orchestration/__tests__/logger-quiet-suite.test.ts
//   （member-reuse-pool / worker-message-pump-finalize-run / worker-message-pump-workflow-dispatch /
//   workflow-agent-dispatch，节体与用例零改动；前导区 orchestration 导入随拆出移除）
// - registry-reconcile：sweep-binding
// - engine/conformance：registry-fork-filter
//
// 合并纪律（机械合并，断言与 describe 名零改动）：
// - 各来源 = 一个区块（══════ 来源: <file> ══════ 标记 + 来源头注原样保留），区块包块级
//   作用域 {}：来源的模块级 let/const/function/type/interface 收进区块作用域，跨件同名
//   符号（tmpDir/dir/sessionFile/openHarnesses/prevDataDirEnv/makePi/PARTITION_SID/ctxModel/
//   makeModel/makeRegistry/ServiceInternals 等）靠块级遮蔽消解，来源体零改名。
// - 来源文件的文件级 hook 与源码位置无关、对全文件生效（探针实测 vitest 4.1.8）；按服务
//   面下沉进各自 describe 开头（先于 describe 既有 hook 注册，执行顺序与源一致）。惰性组
//   （仅临时目录 churn）不下沉——对可观察行为零影响（判据见各区块注记）。
// - 模块导入按目标模块去重并改写为载体相对路径；orchestration 三件的 AgentCallOpts/
//   SubagentSessionResult 经 models/types.ts re-export 壳 = shared/agent-call-types 同符号，统一走壳
//   导入；finalize-record 的 record-model 同名 SubagentSessionResult 别名 ExecutionAgentResult（体
//   用点 1 处随改）。registry-fork-filter 的 runReconcileSweep 原自 registry-reconcile/
//   index.ts（re-export 壳）——与 reconcile-sweep 区块统一为 authority 模块同符号导入。
// - logger mock 断言面复核结论：计数敏感断言（toHaveBeenCalledTimes / not.toHaveBeenCalled
//   / mock.calls[i]）全部伴随同一用例/describe 内的就地 mockClear，区块串行执行下不受其他
//   区块残留调用影响；其余为 toHaveBeenCalledWith 正例匹配，累积历史不改变判定。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { generateTableTests } from "@zhushanwen/state-machine/testing";
import { collectActivePendingIds } from "@zhushanwen/extension-protocol";
import { EngineSdkError } from "@zhushanwen/subagent-engine-sdk";

// [teardown 竞态修复] 多个来源区块的被测链传递性 logger 输出经 console 落 stderr——同步
// 用例的刷写落在文件结束的 teardown 窗口，与 worker rpc 关闭竞态 → vitest
// EnvironmentTeardownError（onUserConsoleLog pending）→ run 退出码 1。各来源对 logger
// 或零断言依赖、或显式断言 logger 调用（如 config 三态 / finalize-record 写失败），统一
// 拦 logger（来源文件既有模式去重）。
const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import {
  DEFAULT_CONFIG,
  getGlobalConfigPath,
  loadGlobalConfig,
  readEngineDefaults,
  readGlobalConfig,
  readMaxConcurrent,
  sanitizeEngineDefaults,
  type GlobalConfigReadResult,
} from "../assembly/config.ts";
import { transcriptAnchorOf } from "../assembly/cold-lookup.ts";
import { getSubagentRecordsDir, getSubagentSessionDir } from "../assembly/path-encoding.ts";
import { ModelConfigService } from "../assembly/model-config-service.ts";
import {
  availableThinkingLevels,
  type AgentConfig,
  type ModelInfo,
  type ModelRegistryLike,
  resolveModel,
} from "../assembly/model-resolver.ts";
import { SubagentStream } from "../assembly/stream-sink.ts";
import { SAR_UNATTACHED_PARENT_RUN_ID } from "../assembly/subprocess-agent-runner.ts";
import type { SubagentRecordView, WorktreeHandle } from "../assembly/types.ts";

import { resetCoreForTests } from "../../core/host-services.ts";
import { getLogger } from "../../core/logger.ts";
import { configureNotifyDomain, resetNotifyDomainForTests, type DeliveryPortHandle } from "../../core/notify-ports.ts";

import {
  completeLegacyClosed,
  createSubagentSession,
  resurrectClosed,
  tryEnterRunning,
  trySettleLegacyClosed,
  updateFromEvent,
} from "../persistence/execution-record.ts";
import { doFinalizeRecord, settleRoundToIdle } from "../persistence/finalize-record.ts";
import { ManifestStore } from "../persistence/manifest-store.ts";
import { SUBAGENT_RECORD_CUSTOM_TYPE, type SubagentRecordEntryV2 } from "../persistence/record-entry.ts";
import { createRecordEventStream } from "../persistence/record-events.ts";
import { SubagentRecordStore } from "../persistence/record-store.ts";
import { recordToSubagent } from "../persistence/record-store-rebuild.ts";
import { fullBindingPayload } from "../persistence/record-store-terminal.ts";
import { INDEX_FILENAME, INDEX_VERSION } from "../persistence/sessions-index.ts";
import {
  readRecordBinding,
  updateRecordBinding,
  writeRecordBinding,
  RECORD_BINDING_SIDECAR_EXT,
  zcodeAnchorBasePath,
  type RecordBinding,
} from "../persistence/state-marker.ts";

import { isPiTranscriptRef, isZcodeTranscriptRef, isValidStopReason, type SubagentSessionResult as ExecutionAgentResult, type SubagentSession } from "../domain/record-model.ts";
import { permanentSessionStatusMachine } from "../domain/record-status-machine.ts";
import { NEW_STOP_REASONS, ROUND_TERMINAL_STOP_REASONS, ResurrectDeniedError, STOP_REASONS, type SubagentEpoch, type TranscriptRef } from "../domain/record-types.ts";

import { createNotifyHost, type PiLike } from "../notify/notify-host.ts";
import { runPendingReconcileSweepForService, type ReconcileSweepBinding } from "../registry-reconcile/sweep-binding.ts";
import { runReconcileSweep, type SupervisedRecordState } from "../registry-reconcile/reconcile-sweep.ts";

import { notifyGateAllowsDelivery, SubagentService } from "../subagent-service.ts";
import { getSubagentService, setSubagentService } from "../service/service-bootstrap.ts";
import {
  clearMemberReusePool,
  foldMemberBindings,
  lookupMemberRecordId,
  peekMemberRecordId,
  registerMemberRecord,
  resetMemberReusePoolsForTest,
  type MemberReusePoolIo,
} from "../service/member-reuse-pool.ts";
import type { UiRequest, UiRequestHandler } from "../ui/dialog-queue.ts";

import { clearEngines, registerEngine } from "../engine/registry.ts";
import { _resetCoreSpawnedChildrenMirrorForTest, coreSpawnedChildrenMirror, registerSpawnedChildForRecord } from "../engine/host/spawned-children.ts";
import type { EngineCapabilities } from "../engine/types.ts";
import type { EnginePort } from "../engine/port.ts";

import { createMemberRecord } from "./helpers/subagent-record-fixture.ts";
import { seedTerminalRecord } from "./helpers/seed-terminal-record.ts";
import { v2Entries, v2RegisteredEntry, v2SettledEntry } from "./helpers/v2-record-entry.ts";
import { registerFakePiEngine, type FakePiEnginePort, type FakeRun } from "./helpers/fake-engine-port.ts";
import { makePi, type PiMock } from "./helpers/pi-mock.ts";
import { CTX_MODEL, CTX_MODEL as ctxModel, emptyRegistry } from "./helpers/model-registry-mock.ts";


// 相对路径源码消费（5 层上溯到仓库根；来源文件 6 层，载体位置少一层）：state.ts 是零
// 依赖纯函数（不触 Pi 运行时）——来源文件头注原样适用于本区块。
import { countActiveFromEntries } from "../../../../../extensions/universal/pending-notifications/src/state.ts";

// ══════ 来源: src/execution/__tests__/config.test.ts ══════

// src/__tests__/config.test.ts
//
// loadGlobalConfig + readGlobalConfig（三态，设计 D5）测试。
// 配置已退化为仅 maxConcurrent + 引擎路由字段（模型解析改为「主 agent model 优先」，
// 不再有 categories/fallback/yolo/session 级覆盖）。
// 合并注记：来源文件的文件级 mkdtemp hook（tmpDir）按服务面下沉进六个 describe；
// writeConfig/makeModel/makeRegistry/seedEngineDefaults 收进区块作用域。
{
let tmpDir: string;



/** 写入 config.json（自动创建 subagents/ 子目录）。 */
function writeConfig(agentDir: string, content: string): void {
  const configPath = getGlobalConfigPath(agentDir);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, content, "utf-8");
}

// ============================================================
// loadGlobalConfig
// ============================================================

describe("loadGlobalConfig", () => {
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-config-test-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("returns default config when file does not exist", () => {
    const cfg = loadGlobalConfig(tmpDir);
    expect(cfg.version).toBe(1);
    expect(cfg.maxConcurrent).toBe(6);
  });

  it("returns default config when JSON is corrupt", () => {
    writeConfig(tmpDir, "{not valid json");
    const cfg = loadGlobalConfig(tmpDir);
    expect(cfg.version).toBe(1);
    expect(cfg.maxConcurrent).toBe(6);
  });

  it("deep-merges with defaults: missing fields fall back to defaults", () => {
    writeConfig(tmpDir, JSON.stringify({ version: 1 }));
    const cfg = loadGlobalConfig(tmpDir);
    expect(cfg.version).toBe(1);
    expect(cfg.maxConcurrent).toBe(6);
  });

  it("loads valid config with maxConcurrent override", () => {
    writeConfig(tmpDir, JSON.stringify({ version: 1, maxConcurrent: 8 }));
    const cfg = loadGlobalConfig(tmpDir);
    expect(cfg.maxConcurrent).toBe(8);
  });

  it("ignores legacy categories/fallback/yoloByDefault fields (model resolution deprecated)", () => {
    // 旧 config.json 仍可能含这些字段——读取时不报错，但 SubagentsGlobalConfig
    // 类型上已不含它们，loadGlobalConfig 只取 version + maxConcurrent。
    writeConfig(
      tmpDir,
      JSON.stringify({
        version: 1,
        maxConcurrent: 6,
        yoloByDefault: true,
        categories: { coding: { label: "C", model: "x/y" } },
        fallback: { model: "anthropic/x" },
      }),
    );
    const cfg = loadGlobalConfig(tmpDir);
    expect(cfg.maxConcurrent).toBe(6);
    expect(cfg.version).toBe(1);
    // 仅两个字段（类型保证）
    expect(Object.keys(cfg).sort()).toEqual(["maxConcurrent", "version"]);
  });
});

// ============================================================
// sanitizeMaxConcurrent（经 loadGlobalConfig 间接覆盖）
// ============================================================

describe("sanitizeMaxConcurrent (via loadGlobalConfig)", () => {
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-config-test-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("rejects non-number maxConcurrent → default", () => {
    writeConfig(tmpDir, JSON.stringify({ maxConcurrent: "eight" }));
    expect(loadGlobalConfig(tmpDir).maxConcurrent).toBe(6);
  });

  it("rejects non-integer maxConcurrent → default", () => {
    writeConfig(tmpDir, JSON.stringify({ maxConcurrent: 4.5 }));
    expect(loadGlobalConfig(tmpDir).maxConcurrent).toBe(6);
  });

  it("rejects zero/negative maxConcurrent → default", () => {
    writeConfig(tmpDir, JSON.stringify({ maxConcurrent: 0 }));
    expect(loadGlobalConfig(tmpDir).maxConcurrent).toBe(6);
    writeConfig(tmpDir, JSON.stringify({ maxConcurrent: -1 }));
    expect(loadGlobalConfig(tmpDir).maxConcurrent).toBe(6);
  });

  it("accepts positive integer", () => {
    writeConfig(tmpDir, JSON.stringify({ maxConcurrent: 16 }));
    expect(loadGlobalConfig(tmpDir).maxConcurrent).toBe(16);
  });
});

// ============================================================
// readGlobalConfig 三态（设计 D5：明确值 / 明确缺省 / 读失败）
// ============================================================

describe("readGlobalConfig 三态（设计 D5）", () => {
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-config-test-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  beforeEach(() => {
    loggerMock.warn.mockClear();
  });

  it("明确缺省：文件不存在（ENOENT）→ absent 态 + 缺省配置，非失败、无 warn", () => {
    const result = readGlobalConfig(tmpDir);
    expect(result.status).toBe("absent");
    if (result.status !== "absent") return; // 判别联合收窄（运行时 guard）
    expect(result.config).toEqual({ ...DEFAULT_CONFIG });
    // 缺省态是用户意图（删配置切回缺省 pi），不是故障——不落 warn
    expect(loggerMock.warn).not.toHaveBeenCalled();
  });

  it("明确值：合法 JSON 透传 defaultEngine（sanitize 后）", () => {
    writeConfig(
      tmpDir,
      JSON.stringify({ version: 1, maxConcurrent: 8, defaultEngine: "zcode" }),
    );
    const result = readGlobalConfig(tmpDir);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.config.defaultEngine).toBe("zcode");
    expect(result.config.maxConcurrent).toBe(8);
    expect(loggerMock.warn).not.toHaveBeenCalled();
  });

  it("明确值：defaultEngine 坏值被 sanitize 剔除（undefined，缺省语义留给路由层）", () => {
    writeConfig(tmpDir, JSON.stringify({ version: 1, defaultEngine: "   " }));
    const result = readGlobalConfig(tmpDir);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.config.defaultEngine).toBeUndefined();
  });

  it("读失败：坏 JSON → failed 态 + 携带原因 + warn 恰一次（含路径）", () => {
    writeConfig(tmpDir, "{not valid json");
    const result = readGlobalConfig(tmpDir);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.reason).not.toBe("");
    // read-failure warn 日志是 D5 第 3 态的验收侧（现状 loadGlobalConfig catch 静默）
    expect(loggerMock.warn).toHaveBeenCalledTimes(1);
    const warnMsg = String(loggerMock.warn.mock.calls[0]?.[0]);
    expect(warnMsg).toContain(getGlobalConfigPath(tmpDir));
  });

  it("读失败：config.json 位置是目录（EISDIR，非 ENOENT）→ failed 态", () => {
    fs.mkdirSync(getGlobalConfigPath(tmpDir), { recursive: true });
    const result = readGlobalConfig(tmpDir);
    expect(result.status).toBe("failed");
    expect(loggerMock.warn).toHaveBeenCalledTimes(1);
  });

  it("loadGlobalConfig 既有行为不回归：ENOENT 与坏 JSON 同归默认配置（静默回落形态保持）", () => {
    expect(loadGlobalConfig(tmpDir)).toEqual({ ...DEFAULT_CONFIG });
    writeConfig(tmpDir, "{not valid json");
    expect(loadGlobalConfig(tmpDir)).toEqual({ ...DEFAULT_CONFIG });
  });
});

// ============================================================
// readMaxConcurrent（M4 并发热生效直读：readGlobalConfig 三态归一取 maxConcurrent）
// ============================================================

describe("readMaxConcurrent (M4 直读)", () => {
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-config-test-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("合法值透传（每次调用读盘，改文件即新值）", () => {
    writeConfig(tmpDir, JSON.stringify({ version: 1, maxConcurrent: 2 }));
    expect(readMaxConcurrent(tmpDir)).toBe(2);
    writeConfig(tmpDir, JSON.stringify({ version: 1, maxConcurrent: 3 }));
    expect(readMaxConcurrent(tmpDir)).toBe(3);
  });

  it("坏值（0/负/小数/字符串）回默认 6（复用既有 sanitize 路径）", () => {
    for (const bad of [0, -3, 4.5, "eight"]) {
      writeConfig(tmpDir, JSON.stringify({ version: 1, maxConcurrent: bad }));
      expect(readMaxConcurrent(tmpDir)).toBe(6);
    }
  });

  it("文件不存在（absent）→ 默认 6", () => {
    expect(readMaxConcurrent(tmpDir)).toBe(6);
  });

  it("坏 JSON（failed）→ 默认 6", () => {
    writeConfig(tmpDir, "{broken");
    expect(readMaxConcurrent(tmpDir)).toBe(6);
  });
});

// ============================================================
// ModelConfigService.reloadGlobalConfig（设计 D2：从 initModel 提取）
// ============================================================

function makeModel(over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id: over.id ?? "GLM-5.3",
    name: over.name ?? "GLM 5.3",
    provider: over.provider ?? "zai-coding-cn",
    reasoning: over.reasoning ?? false,
  };
}

function makeRegistry(models: ModelInfo[]): ModelRegistryLike {
  return {
    getAvailable: () => models,
    find: (provider, modelId) => models.find((m) => m.provider === provider && m.id === modelId),
    hasConfiguredAuth: () => true,
  };
}

describe("ModelConfigService.reloadGlobalConfig（设计 D2）", () => {
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-config-test-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("重载生效：写新 maxConcurrent 后 reload，getGlobalConfig 反映新值", () => {
    const service = new ModelConfigService({ agentDir: tmpDir, cwd: tmpDir });
    service.initModel({
      modelRegistry: makeRegistry([makeModel()]),
      sessionId: "s1",
    });
    writeConfig(tmpDir, JSON.stringify({ version: 1, maxConcurrent: 9 }));
    service.reloadGlobalConfig();
    expect(service.getGlobalConfig().maxConcurrent).toBe(9);
  });

  it("幂等可重入：连续两次 reload 结果一致且不抛错", () => {
    const service = new ModelConfigService({ agentDir: tmpDir, cwd: tmpDir });
    writeConfig(tmpDir, JSON.stringify({ version: 1, maxConcurrent: 9 }));
    service.reloadGlobalConfig();
    service.reloadGlobalConfig();
    expect(service.getGlobalConfig().maxConcurrent).toBe(9);
  });

  it("initModel 行为零变化：内部走 reloadGlobalConfig，注入的 modelRegistry 可用", () => {
    const service = new ModelConfigService({ agentDir: tmpDir, cwd: tmpDir });
    writeConfig(tmpDir, JSON.stringify({ version: 1, maxConcurrent: 9, defaultEngine: "zcode" }));
    service.initModel({
      modelRegistry: makeRegistry([makeModel()]),
      sessionId: "s1",
    });
    // initModel 首步重载配置 → 构造后写入的 config 值在 initModel 后可见
    expect(service.getGlobalConfig().maxConcurrent).toBe(9);
    expect(service.getGlobalConfig().defaultEngine).toBe("zcode");
    expect(() => service.getModelRegistry()).not.toThrow();
  });

  it("三态返回：文件存在 → ok 且返回值含文件值；文件删除 → absent 且缓存变缺省", () => {
    const service = new ModelConfigService({ agentDir: tmpDir, cwd: tmpDir });
    writeConfig(tmpDir, JSON.stringify({ version: 1, maxConcurrent: 9, defaultEngine: "zcode" }));
    const okResult = service.reloadGlobalConfig();
    expect(okResult.status).toBe("ok");
    if (okResult.status !== "ok") return; // 判别联合收窄（运行时 guard）
    expect(okResult.config.maxConcurrent).toBe(9);
    expect(service.getGlobalConfig().defaultEngine).toBe("zcode");

    fs.rmSync(getGlobalConfigPath(tmpDir));
    const absentResult = service.reloadGlobalConfig();
    expect(absentResult.status).toBe("absent");
    // absent = 用户删配置切回缺省（合法意图）：缓存覆盖为缺省，不当作故障保持
    expect(service.getGlobalConfig()).toEqual({ ...DEFAULT_CONFIG });
  });

  it("failed 保持缓存：坏 JSON 重读返回 failed 且缓存保持上次值，不被打回缺省", () => {
    const service = new ModelConfigService({ agentDir: tmpDir, cwd: tmpDir });
    writeConfig(tmpDir, JSON.stringify({ version: 1, maxConcurrent: 9, defaultEngine: "zcode" }));
    service.reloadGlobalConfig();
    writeConfig(tmpDir, "{not valid json");
    const result = service.reloadGlobalConfig();
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.reason).not.toBe("");
    // 旧缺陷回归锁定：旧实现用静默 loadGlobalConfig，读失败把好缓存打回 DEFAULT_CONFIG
    expect(service.getGlobalConfig().maxConcurrent).toBe(9);
    expect(service.getGlobalConfig().defaultEngine).toBe("zcode");
  });

  it("applyGlobalConfig：ok/absent 覆盖缓存、failed 保持，返回值 === 入参（纯赋值幂等）", () => {
    const service = new ModelConfigService({ agentDir: tmpDir, cwd: tmpDir });
    // 手工构造 read 结果（绕过读取层 sanitize）：锁定「提交什么缓存什么」的纯赋值语义
    const okRead: GlobalConfigReadResult = {
      status: "ok",
      config: { version: 1, maxConcurrent: 7, defaultEngine: "zcode" },
    };
    expect(service.applyGlobalConfig(okRead)).toBe(okRead);
    expect(service.getGlobalConfig().maxConcurrent).toBe(7);
    expect(service.getGlobalConfig().defaultEngine).toBe("zcode");

    const absentRead: GlobalConfigReadResult = {
      status: "absent",
      config: { version: 1, maxConcurrent: 5 },
    };
    expect(service.applyGlobalConfig(absentRead)).toBe(absentRead);
    expect(service.getGlobalConfig().maxConcurrent).toBe(5);
    expect(service.getGlobalConfig().defaultEngine).toBeUndefined();

    // failed 保持：缓存停在最近一次成功提交的值
    const failedRead: GlobalConfigReadResult = { status: "failed", reason: "EACCES" };
    expect(service.applyGlobalConfig(failedRead)).toBe(failedRead);
    expect(service.getGlobalConfig().maxConcurrent).toBe(5);
    expect(service.getGlobalConfig().defaultEngine).toBeUndefined();
  });
});

// ============================================================
// engineDefaults 键 sanitize（engine-provider-unification D5）
// ============================================================

describe("sanitizeEngineDefaults（设计 D5）", () => {
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-config-test-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("合法形态透传：Record<engineId, 模型全 ref>（经 loadGlobalConfig 间接覆盖）", () => {
    writeConfig(
      tmpDir,
      JSON.stringify({ version: 1, engineDefaults: { zcode: "prov/plan-model" } }),
    );
    const cfg = loadGlobalConfig(tmpDir);
    expect(cfg.engineDefaults).toEqual({ zcode: "prov/plan-model" });
  });

  it("非法形态：非对象（字符串/数字/null/数组）→ 整键丢弃（undefined）", () => {
    expect(sanitizeEngineDefaults("not-an-object")).toBeUndefined();
    expect(sanitizeEngineDefaults(42)).toBeUndefined();
    expect(sanitizeEngineDefaults(null)).toBeUndefined();
    expect(sanitizeEngineDefaults(["zcode", "prov/plan-model"])).toBeUndefined();
  });

  it("非法形态：值非字符串（数字/对象/null）→ 剔除该条目，合法条目保留", () => {
    expect(
      sanitizeEngineDefaults({
        zcode: "prov/plan-model",
        brokenNum: 123,
        brokenObj: { ref: "x/y" },
        brokenNull: null,
      }),
    ).toEqual({ zcode: "prov/plan-model" });
  });

  it("非法形态：空串/空白值与空白键剔除（沿 sanitizeDefaultEngine 非空判定先例）", () => {
    expect(sanitizeEngineDefaults({ zcode: "", pi: "   ", "  ": "x/y" })).toEqual({});
  });

  it("空对象 → 空对象（非 undefined：键存在且合法，无偏好条目是合法形态）", () => {
    expect(sanitizeEngineDefaults({})).toEqual({});
  });

  it("经 readGlobalConfig 间接覆盖：坏条目 sanitize 后进 ok 态 config", () => {
    writeConfig(
      tmpDir,
      JSON.stringify({ version: 1, engineDefaults: { zcode: "a/b", bad: 1 } }),
    );
    const result = readGlobalConfig(tmpDir);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.config.engineDefaults).toEqual({ zcode: "a/b" });
  });
});

// ============================================================
// readEngineDefaults 派发时点直读（engine-provider-unification D6）
// ============================================================

/** seed + 直读断言单源（D6 直读语义的装载路径：写盘后立即可读得同值）。 */
function seedEngineDefaults(tmpDir: string, engineDefaults: Record<string, string>): void {
  writeConfig(tmpDir, JSON.stringify({ version: 1, engineDefaults }));
  expect(readEngineDefaults(tmpDir)).toEqual(engineDefaults);
}

describe("readEngineDefaults 派发时点直读（设计 D6）", () => {
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-config-test-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  beforeEach(() => {
    loggerMock.warn.mockClear();
  });

  it("直读语义：改盘后再读得新值（零缓存——每次调用读盘）", () => {
    seedEngineDefaults(tmpDir, { zcode: "a/old" });
    // 模拟 settings 保存（RPC 写盘）后活跃 session 的下一次派发：不改任何缓存、
    // 也不重启进程，直接再读——必须拿到新值（D6 场景 S2 的核心断言）
    writeConfig(tmpDir, JSON.stringify({ version: 1, engineDefaults: { zcode: "a/new" } }));
    expect(readEngineDefaults(tmpDir)).toEqual({ zcode: "a/new" });
  });

  it("直读语义：键删除后再读无该条目（偏好清除即生效）", () => {
    seedEngineDefaults(tmpDir, { zcode: "a/old" });
    writeConfig(tmpDir, JSON.stringify({ version: 1 }));
    expect(readEngineDefaults(tmpDir)).toEqual({});
  });

  it("absent：文件不存在 → {}（无偏好，非故障、无 warn）", () => {
    expect(readEngineDefaults(tmpDir)).toEqual({});
    expect(loggerMock.warn).not.toHaveBeenCalled();
  });

  it("failed：坏 JSON → {}（偏好层降级为无偏好；读失败 warn 由 readGlobalConfig 落）", () => {
    writeConfig(tmpDir, "{not valid json");
    expect(readEngineDefaults(tmpDir)).toEqual({});
    expect(loggerMock.warn).toHaveBeenCalledTimes(1);
  });

  it("非法条目在直读链同样被 sanitize 剔除", () => {
    writeConfig(tmpDir, JSON.stringify({ version: 1, engineDefaults: { zcode: "a/b", bad: [] } }));
    expect(readEngineDefaults(tmpDir)).toEqual({ zcode: "a/b" });
  });
});

}

// ══════ 来源: src/execution/__tests__/finalize-record.test.ts ══════

// doFinalizeRecord — manifest status 透传 + [U2a] 终态四件套收敛 store 意图原语测试。
//
// 验证 finalize-record.ts 的 status 映射：done→completed, failed→failed, cancelled→cancelled
// （cancelled 不再归并 failed）。crashed 不进 finalize 入参（TS 签名锁定 done/failed/cancelled）。
//
// [U2a/B1] 终态持久化四件套（.state/binding/archive/manifest/.alive 删）收敛
// store.markFinalized / markCancelled——测试相应切换为真实 SubagentRecordStore 承载
// （manifestDir 接线第 4 构造参数 → 终态 manifest writeSync 同步落盘，D8 v7）；
// manifest 写失败路径走缺省降级（manifestStore 异步 + mock 注入 throw）。
// [B5] settleRoundToIdle 簿记收敛 store.settleRound：record 须先 register 进
// store 内存（settleRound 按 id 查内存），回合结束 `.alive` 保留（D3a 跨回合延续）。
//
// FinalizeDeps 其余 stub 注入（manifestStore 为真实实例,指向 tmpDir）。
// 合并注记：record-model 的 SubagentSessionResult 与 orchestration 三件（shared/agent-call-types
// re-export 壳同名符号）在合并文件内冲突，别名 ExecutionAgentResult——体用点 1 处随改
// （函数返回类型标注，断言零改动）。
{
function makeMinimalRecord(overrides: Partial<SubagentSession> = {}): SubagentSession {
  return {
    id: "finalize-test",
    agent: "worker",
    model: "test/model",
    thinkingLevel: undefined,
    mode: "background",
    task: "test",
    startedAt: 1000,
    rootSessionId: "session-main",
    parentRecordId: undefined,
    depth: 0,
    status: "running",
    turns: [],
    turnCount: 0,
    totalTokens: 0,
    lastError: undefined,
    endedAt: undefined,
    result: undefined,
    error: undefined,
    agentResult: undefined,
    sessionFile: undefined,
    controller: undefined,
    ...overrides,
  } as SubagentSession;
}

function makeMinimalResult(): ExecutionAgentResult {
  return {
    text: "done",
    turns: 1,
    durationMs: 100,
    success: true,
    sessionId: "sess-1",
    toolCalls: [],
  };
}

/** 终态落定读取（③：`.state` 退场，落定 = 事件流最后一条 record-settled 帧）。 */
function lastSettledEvent(
  recordsDir: string,
  id: string,
): { stopReason?: string; endedAt?: number } | undefined {
  const file = path.join(recordsDir, `${id}.events`);
  if (!fs.existsSync(file)) return undefined;
  return fs
    .readFileSync(file, "utf-8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { type?: string; stopReason?: string; endedAt?: number })
    .filter((e) => e.type === "record-settled")
    .at(-1);
}

describe("doFinalizeRecord — manifest status 透传 (M3 4 态)", () => {
  let tmpDir: string;
  let manifestStore: ManifestStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "finalize-test-"));
    manifestStore = new ManifestStore(() => tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 构造最小 FinalizeDeps。[U2a/B1] store = 真实 SubagentRecordStore（manifestDir 第 4 参数
   *  接线 → markFinalized/markCancelled 的终态 manifest writeSync 同步落盘）；pi 经
   *  构造注入（reportSessionTransition/写失败 entry 上报可断言）。
   *  @param opts.syncManifest false = 不接 manifestDir（manifest 走 manifestStore 异步
   *  降级——manifest 写失败用例 mock manifestStore.writeManifest 注入 throw 用）。 */
  function makeDeps(opts: { syncManifest?: boolean } = {}): Parameters<typeof doFinalizeRecord>[0] {
    const pi = { appendEntry: vi.fn() };
    const syncManifestDir: (() => string) | undefined =
      opts.syncManifest === false ? undefined : () => tmpDir;
    const store = new SubagentRecordStore(() => tmpDir, manifestStore, pi, syncManifestDir);
    return {
      worktreeManager: {},
      store,
      modelService: {},
      pi,
      emitUnregister: vi.fn(),
    } as unknown as Parameters<typeof doFinalizeRecord>[0];
  }

  it("status=closed + cancelled reason → manifest 写 closed（v4 B-1：cancelled 折入 closed）", async () => {
    const record = makeMinimalRecord({ id: "rec-cancelled" });
    await doFinalizeRecord(makeDeps(), record, makeMinimalResult(), "closed", "cancelled");

    const manifest = await manifestStore.readManifest("rec-cancelled");
    expect(manifest).not.toBeNull();
    // 关键断言：v4 B-1 manifest status 恒写 closed（cancelled 区分靠 tombstone sidecar）
    expect(manifest?.status).toBe("closed");
  });

  it("status=closed + user-close → manifest 写 closed", async () => {
    const record = makeMinimalRecord({ id: "rec-done" });
    await doFinalizeRecord(makeDeps(), record, makeMinimalResult(), "closed", "user-close");

    const manifest = await manifestStore.readManifest("rec-done");
    expect(manifest?.status).toBe("closed");
  });

  it("status=closed + gc → manifest 写 closed", async () => {
    const record = makeMinimalRecord({ id: "rec-failed" });
    await doFinalizeRecord(makeDeps(), record, makeMinimalResult(), "closed", "gc");

    const manifest = await manifestStore.readManifest("rec-failed");
    expect(manifest?.status).toBe("closed");
  });

  it("[M2 Gate B] closedReason 随 manifest 持久化（manifest 源快照三分流唯一依据）", async () => {
    // 曾不携带 closedReason：sessionFile 未回填 / sidecar 缺席形态下，重启后 manifest
    // 源重建的快照丢死因，endedMessageGuard 把 user-close/cancelled 误分流进
    // 「reconnectable/fork-from」分支。
    for (const closedReason of ["user-close", "cancelled", "parent-shutdown", "gc"] as const) {
      const id = `rec-reason-${closedReason}`;
      await doFinalizeRecord(makeDeps(), makeMinimalRecord({ id }), makeMinimalResult(), "closed", closedReason);
      const manifest = await manifestStore.readManifest(id);
      expect(manifest?.status).toBe("closed");
      expect(manifest?.closedReason).toBe(closedReason);
    }
  });

  it("pending 注销使用终态 outcome：cancelled reason → cancelled", async () => {
    const record = makeMinimalRecord({ id: "rec-outcome-cancelled" });
    const deps = makeDeps();

    await doFinalizeRecord(deps, record, makeMinimalResult(), "closed", "cancelled");

    expect(deps.emitUnregister).toHaveBeenCalledWith("rec-outcome-cancelled", "cancelled");
  });

  it("pending 注销使用终态 outcome：gc + error → failed", async () => {
    const record = makeMinimalRecord({ id: "rec-outcome-failed" });
    const deps = makeDeps();
    const result = { ...makeMinimalResult(), success: false, error: "engine failed" };

    await doFinalizeRecord(deps, record, result, "closed", "gc");

    expect(deps.emitUnregister).toHaveBeenCalledWith("rec-outcome-failed", "failed");
  });

  it("manifest write 抛错时 cleanup-first 顺序仍执行（终态原语内终态落盘先于 manifest）", async () => {
    // record 带 sessionFile 让终态原语走真实 .state/.alive 路径；
    // 不设 worktreeHandle → Step 0 (collectPatch) 和 worktree cleanup 都跳过。
    // [U2a] manifest 写失败经 store 内部 fire-and-forget catch（record-store
    // reportManifestWriteFailure：logger.error + subagent:manifest-write-failed entry），
    // 不 throw 不跳过编排层后续步骤——对齐 [Critical #1]（manifest 是反查索引非正确性
    // 依赖）。走异步降级（syncManifest:false——同步 writeAtomicFileSync 路径不经
    // manifestStore.writeManifest，mock 无法注入）。
    const sessionFile = path.join(tmpDir, "session.jsonl");
    const record = makeMinimalRecord({ id: "rec-cleanup-first", sessionFile });

    // 预写 .alive marker（让 removeAliveMarker 真实生效；不预写因 ENOENT 静默也 OK，
    // 但预写后用 fs.existsSync 验证更直观）。
    fs.writeFileSync(
      `${sessionFile}.alive`,
      `${JSON.stringify({ pid: 99999, id: "rec-cleanup-first", startedAt: 1000 })}\n`,
      "utf-8",
    );

    // mock writeManifest 抛错（模拟 disk full）。在 mock 内捕获「writeManifest 被调用时
    // finalized marker 是否已存在」——这是终态原语内部写序的关键断言：D8 v7 要求
    // manifest 先、写权释放后（若有人反转写序，本标志会是 false）。终态权威在本
    // 用例里是事件流，但本用例刻意不接 manifestDir（事件流无接线）——故写序锚点取
    // 「写权仍持有」这一可观测事实（release 之前 manifest 必须已落盘）。
    const finalizedBeforeManifestWrite = { value: false };
    vi.spyOn(manifestStore, "writeManifest").mockImplementation(async () => {
      finalizedBeforeManifestWrite.value = fs.existsSync(`${sessionFile}.alive`);
      throw new Error("disk full");
    });
    loggerMock.error.mockClear();

    const deps = makeDeps({ syncManifest: false });

    // ── 核心 claim 1：不抛错（manifest 写失败在 store 内部被吞，不 throw）──
    await expect(
      doFinalizeRecord(deps, record, makeMinimalResult(), "closed"),
    ).resolves.toBeUndefined();

    // ── 核心 claim 2：写权在 manifest 写失败后仍被释放（收尾不因写失败卡住）──
    expect(fs.existsSync(`${sessionFile}.alive`)).toBe(false);

    // ── 核心 claim 3：.alive 被移除（release 出口①——预写的 .alive 不再存在）──
    expect(fs.existsSync(`${sessionFile}.alive`)).toBe(false);

    // ── 核心 claim 4：pending-notifications 注销仍触发（emitUnregister）──
    expect(deps.emitUnregister).toHaveBeenCalledWith("rec-cleanup-first", "completed");

    // ── 核心 claim 5：manifest 写失败被 logger.error 记录（store 内 reportManifestWriteFailure）──
    await vi.waitFor(() => {
      expect(loggerMock.error).toHaveBeenCalledWith(expect.stringContaining("manifest write failed"));
    }, { interval: 1 });
    const errMsg = loggerMock.error.mock.calls[0]?.[0];
    expect(errMsg).toContain("rec-cleanup-first");
    expect(errMsg).toContain("disk full");

    // ── 核心 claim 6：pi.appendEntry 记录 "subagent:manifest-write-failed" 事件 ──
    expect(deps.pi!.appendEntry).toHaveBeenCalledWith(
      "subagent:manifest-write-failed",
      expect.objectContaining({ id: "rec-cleanup-first", error: "disk full" }),
    );

    // ── 核心 claim 7：manifest 实际未写入（writeManifest 抛错被吞咽）──
    expect(await manifestStore.readManifest("rec-cleanup-first")).toBeNull();

    // ── 核心 claim 8：[D8 v7] 写序 —— manifest 先于写权释放 ──
    // 若有人把 release 前移到 manifest 之前，mock 捕获时刻 .alive 已不在，
    // 本标志会是 false。
    expect(finalizedBeforeManifestWrite.value).toBe(true);

    // 清理 mock 调用记录防污染
    vi.restoreAllMocks();
    loggerMock.error.mockClear();
  });

  // ── [T1/PS-9] sessionFile 缺失 → sessionDir 反查后终态落定/alive 清理仍落地 ──
  //
  // PS-9：finalize 的终态落定与 removeAliveMarker 全部 gated on record.sessionFile——
  // RC-1（握手失败）+ LC-4（收尾反查未命中）的残余形态下，「sessionFile 缺失 → 终态
  // 原因丢失 + alive marker 残留」。修复：sessionFile 缺失时用 deps.sessionDir 按
  // identity（record.id）反查真实 session 文件作依据。
  // 真实 fs + tmp 目录（与文件既有策略一致）：session JSONL 写入 identity custom entry
  //（子进程 session_start hook 的写入形态），readIdentityHeader/readIdentityTail 真实解析。
  describe("[T1/PS-9] sessionFile 缺失 sessionDir 反查", () => {
    let sessionDir: string;

    beforeEach(() => {
      sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "finalize-ps9-sessions-"));
    });

    afterEach(() => {
      fs.rmSync(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    });

    /** 在 sessionDir 写入带 identity 的 session 文件（1 行 identity entry，位于头部）。 */
    function writeSessionFileWithIdentity(fileName: string, recordId: string): string {
      const sessionFile = path.join(sessionDir, fileName);
      const identityEntry = JSON.stringify({
        type: "custom",
        customType: "subagent-identity",
        data: { id: recordId, agent: "worker", mode: "background", task: "t", startedAt: 1000 },
      });
      fs.writeFileSync(sessionFile, `${identityEntry}\n`, "utf-8");
      return sessionFile;
    }

  it("sessionFile 缺失 + 反查命中 → 终态落定写入 journal 记录 + .alive 清理 + record/manifest 回填", async () => {
      const sessionFile = writeSessionFileWithIdentity("20260901T12000000_ps9.jsonl", "rec-ps9");
      // 预写 .alive 残留（模拟 running 期崩溃恢复窗口的 marker）
      fs.writeFileSync(
        `${sessionFile}.alive`,
        `${JSON.stringify({ pid: 99999, id: "rec-ps9", startedAt: 1000 })}\n`,
        "utf-8",
      );
      const record = makeMinimalRecord({ id: "rec-ps9", sessionFile: undefined });
      const deps = { ...makeDeps(), sessionDir };

      await doFinalizeRecord(deps, record, makeMinimalResult(), "closed", "gc");

      // 反查回填 record.sessionFile
      expect(record.sessionFile).toBe(sessionFile);
      // 终态原因持久化不再丢失（closedReason 写入 record-settled 帧的 stopReason）
      expect(lastSettledEvent(tmpDir, "rec-ps9")?.stopReason).toBe("gc");
      // alive marker 不再残留
      expect(fs.existsSync(`${sessionFile}.alive`)).toBe(false);
      // manifest 拿到真实 sessionFile（诊断/重建源不再失真）
      const manifest = await manifestStore.readManifest("rec-ps9");
      expect(manifest?.sessionFile).toBe(sessionFile);
    });

    it("cancelled + 反查命中 → cancelled 终态写反查路径（语义不因 sessionFile 缺失丢失）", async () => {
      const sessionFile = writeSessionFileWithIdentity("20260901T12000001_ps9c.jsonl", "rec-ps9c");
      const record = makeMinimalRecord({ id: "rec-ps9c", sessionFile: undefined });
      const deps = { ...makeDeps(), sessionDir };

      await doFinalizeRecord(deps, record, makeMinimalResult(), "closed", "cancelled");

      expect(record.sessionFile).toBe(sessionFile);
      const settled = lastSettledEvent(tmpDir, "rec-ps9c");
      expect(settled).toBeDefined();
      expect(typeof settled?.endedAt).toBe("number");
    });

    it("反查未命中（目录无 identity 匹配文件）→ 不抛、sessionFile 保持缺失、无 marker（行为退回修复前）", async () => {
      // sessionDir 存在但内容与 record 不匹配
      writeSessionFileWithIdentity("20260901T12000000_other.jsonl", "rec-someone-else");
      const record = makeMinimalRecord({ id: "rec-ps9-miss", sessionFile: undefined });
      const deps = { ...makeDeps(), sessionDir };

      await expect(
        doFinalizeRecord(deps, record, makeMinimalResult(), "closed", "gc"),
      ).resolves.toBeUndefined();

      expect(record.sessionFile).toBeUndefined();
      // manifest sessionFile 同步保持 undefined
      const manifest = await manifestStore.readManifest("rec-ps9-miss");
      expect(manifest?.sessionFile).toBeUndefined();
      loggerMock.error.mockClear();
    });
  });

  // ── Step 3a 判别 wiring：closedReason → .state 单一终态 sidecar（L4 合并后）──
  //
  // record 带 sessionFile 直接命中 writeTerminalState 的判别分支：
  //   cancelled → .state {status:"cancelled", endedAt}（重建还原 cancelled 语义 + 精确结束时间）
  //   其余 reason → .state {status:"finalized", reason}（真实 reason 进 sidecar，重建还原 closedReason）
  // 单文件单 status 字段 → 互斥构造性成立；兼容期旧名（.finalized/.cancelled）不再被写。
  describe("终态落定判别 wiring（closedReason → record-settled 载荷）", () => {
    it("closedReason=cancelled → 终态落定携带 endedAt 且不写旧名 sidecar", async () => {
      const sessionFile = path.join(tmpDir, "session.jsonl");
      const record = makeMinimalRecord({
        id: "rec-wire-cancelled",
        sessionFile,
        // 预设 endedAt 会被 Step 1 completeLegacyClosed 冻结值覆盖（见下方 endedAt 断言注释）
        endedAt: 5678,
      });

      await doFinalizeRecord(makeDeps(), record, makeMinimalResult(), "closed", "cancelled");

      // record-settled 帧写入 journal 记录且内容为终态落定（字段逐项断言，不用 objectContaining
      // 放宽——重建链路靠这些字段还原）
      const marker = lastSettledEvent(tmpDir, "rec-wire-cancelled");
      expect(marker).toBeDefined();
      // endedAt 来自 completeLegacyClosed 冻结后的 record.endedAt（Step 1 先于 Step 3a，
      // record 预设的 endedAt 会被冻结值覆盖）——事件携带真实收尾时间戳
      expect(marker?.endedAt).toBe(record.endedAt);
      expect(typeof marker?.endedAt).toBe("number");
      // 兼容期旧名不再被写（写侧单点收敛）
      expect(fs.existsSync(`${sessionFile}.finalized`)).toBe(false);
      expect(fs.existsSync(`${sessionFile}.cancelled`)).toBe(false);
    });

    it.each(["user-close", "gc"] as const)(
      "closedReason=%s → 终态落定携带真实 reason 且不写旧名 sidecar",
      async (reason) => {
        const sessionFile = path.join(tmpDir, "session.jsonl");
        const record = makeMinimalRecord({ id: `rec-wire-${reason}`, sessionFile });

        await doFinalizeRecord(makeDeps(), record, makeMinimalResult(), "closed", reason);

        // 终态落定写入 journal 记录且 reason = 真实关因（磁盘重建用它还原 closedReason，
        // 不再一律硬编码 gc）
        expect(lastSettledEvent(tmpDir, `rec-wire-${reason}`)?.stopReason).toBe(reason);
        // 兼容期旧名不再被写
        expect(fs.existsSync(`${sessionFile}.cancelled`)).toBe(false);
        expect(fs.existsSync(`${sessionFile}.finalized`)).toBe(false);
      },
    );
  });

  // ── Step 0 collectPatch wiring：worktreeHandle 置位 → patch 收集 + patchFile 回填 ──
  //
  // [MF#3] patchFile 必须写到 worktree 之外（sessionsDir/<branch>.patch），避免被
  // cleanup 删除；仅 patch.written=true（diff 非空且写盘成功）才回填 record.patchFile，
  // 避免悬空路径让 `git apply` 打不存在的文件。
  describe("collectPatchIfWorktree wiring（worktreeHandle 置位 + patch.written 回填）", () => {
    // agentDir 是真实写目标（dataDir）：[session-store-layout-inversion] 生产
    // collectWorktreePatch 经 getSubagentSessionDir(record.rootSessionId)（无 dataDir
    // 参，env getDataDir 兜底）落 `<root>/<rootSid>/subagents/sessions/` 树并
    // mkdirSync(recursive)。测试经 vi.stubEnv 把 TAIJI_AGENT_DATA_DIR 注入本 mkdtemp
    // 目录，写删目标保持自建自删（测试红线），禁止硬编码真实 /tmp 路径。handle.path
    // 仅作 startsWith 断言，源码不落盘，保持字面量即可。
    let agentDir: string;

    beforeEach(() => {
      agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "collect-patch-agent-"));
      vi.stubEnv("TAIJI_AGENT_DATA_DIR", agentDir);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    });

    /** 分区键 fixture（合法 pi sid 形态，过 shared assertPiSessionId）。 */
    const ROOT_SID = "sid-collect-patch-main";
    const mainCwd = "/tmp/collect-patch-main-repo";
    const branch = "subagent-b1";
    const handle: WorktreeHandle = {
      path: "/tmp/collect-patch-checkout",
      branch,
      baseCommit: "abc123",
      mainCwd,
    };

    function makeWorktreeDeps(
      collectPatch: ReturnType<typeof vi.fn>,
    ): ReturnType<typeof makeDeps> & { agentDir: string } {
      // 覆写 worktreeManager / modelService 为 stub（与外层 makeDeps 同款 unknown 断言——
      // FinalizeDeps 的 ModelConfigService/WorktreeManager 是宽接口，stub 只需覆盖本次路径）
      return {
        ...makeDeps(),
        modelService: { getAgentDir: () => agentDir },
        worktreeManager: { collectPatch, cleanup: vi.fn() },
        agentDir,
      } as unknown as ReturnType<typeof makeDeps> & { agentDir: string };
    }

    it("patch.written=true → collectPatch 收到 handle + sessionsDir/<branch>.patch，record.patchFile 回填", async () => {
      const { agentDir, ...deps } = makeWorktreeDeps(vi.fn().mockResolvedValue({
        patchFile: "/ignored/collector-picked-path.patch",
        failed: false,
        written: true,
      }));
      const sessionsDir = getSubagentSessionDir(ROOT_SID);
      const expectedPatchFile = path.join(sessionsDir, `${branch}.patch`);
      const record = makeMinimalRecord({ id: "rec-patch", rootSessionId: ROOT_SID, worktreeHandle: handle });

      await doFinalizeRecord(deps, record, makeMinimalResult(), "closed", "gc");

      // collectPatch 被调用，patchFile 由 finalize-record 拼装（sessionsDir/<branch>.patch）
      expect(deps.worktreeManager.collectPatch).toHaveBeenCalledTimes(1);
      expect(deps.worktreeManager.collectPatch).toHaveBeenCalledWith(handle, expectedPatchFile);
      // sessionsDir 已 mkdir（recursive）——patchFile 的父目录真实存在
      expect(fs.existsSync(sessionsDir)).toBe(true);
      // [MF#3] patchFile 落在 worktree 之外（不会被 Step 3 cleanup 连带删除）
      expect(expectedPatchFile.startsWith(handle.path)).toBe(false);
      // patch.written=true → record.patchFile 回填为 finalize-record 拼装的路径
      expect(record.patchFile).toBe(expectedPatchFile);
    });

    it("patch.written=false（空 diff / 写失败）→ record.patchFile 不回填（避免悬空路径）", async () => {
      const { agentDir, ...deps } = makeWorktreeDeps(vi.fn().mockResolvedValue({
        patchFile: "/ignored/never-written.patch",
        failed: false,
        written: false,
      }));
      const record = makeMinimalRecord({ id: "rec-patch-empty", worktreeHandle: handle });

      await doFinalizeRecord(deps, record, makeMinimalResult(), "closed", "gc");

      expect(deps.worktreeManager.collectPatch).toHaveBeenCalledTimes(1);
      expect(record.patchFile).toBeUndefined();
    });

    it("collectPatch 抛错 → best-effort 不阻断 finalize 链（manifest 照写、cleanup 照执行）", async () => {
      const { agentDir, ...deps } = makeWorktreeDeps(vi.fn().mockRejectedValue(new Error("git died")));
      const sessionFile = path.join(tmpDir, "session.jsonl");
      const record = makeMinimalRecord({ id: "rec-patch-err", sessionFile, worktreeHandle: handle });

      await expect(
        doFinalizeRecord(deps, record, makeMinimalResult(), "closed", "gc"),
      ).resolves.toBeUndefined();

      // Step 0 失败不影响后续步骤：终态落定（record-settled 帧）与 manifest 照常落地
      expect(lastSettledEvent(tmpDir, "rec-patch-err")).toBeDefined();
      const manifest = await manifestStore.readManifest("rec-patch-err");
      expect(manifest?.status).toBe("closed");
      expect(deps.worktreeManager.cleanup).toHaveBeenCalledTimes(1);
      expect(record.patchFile).toBeUndefined();
      loggerMock.error.mockClear();
    });
  });
});

// ============================================================
// settleRoundToIdle — chatMode 回合完成进 idle（M2-A）
// ============================================================

describe("settleRoundToIdle — chatMode 回合完成进 idle (M2-A)", () => {
  let tmpDir: string;
  let manifestStore: ManifestStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "finalize-idle-test-"));
    manifestStore = new ManifestStore(() => tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 构造 FinalizeDeps + 真实 SubagentRecordStore（settleRound 按 id 查内存——record 须先
   *  register；返回 store 供 register/断言用）。worktreeManager.cleanup / store.archive
   *  为 spy 以断言「不调」。 */
  function makeDeps(): { deps: Parameters<typeof settleRoundToIdle>[0]; store: SubagentRecordStore } {
    const pi = { appendEntry: vi.fn() };
    const store = new SubagentRecordStore(() => tmpDir, manifestStore, pi, () => tmpDir);
    const deps = {
      worktreeManager: { cleanup: vi.fn(), collectPatch: vi.fn() },
      store,
      modelService: {},
      pi,
      emitUnregister: vi.fn(),
    } as unknown as Parameters<typeof settleRoundToIdle>[0];
    return { deps, store };
  }

  it("[B5/D3a] record 带 sessionFile → 回合结束后 .alive marker 仍在（写权声明跨回合延续）+ record.status=running + round 0→1", async () => {
    const sessionFile = path.join(tmpDir, "session.jsonl");
    // 预写 .alive marker（[B5] 行为变化锚点：回合结束**保留** marker——release = 终态原语
    // settleOut 单出口，回合结束 record 仍 resumable 随时续聊 spawn 写同一
    // sessionFile，删则回合后跨进程防御空窗，D3a）
    fs.writeFileSync(
      `${sessionFile}.alive`,
      `${JSON.stringify({ pid: 99999, id: "rec-idle", startedAt: 1000 })}\n`,
      "utf-8",
    );
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-idle", sessionFile, roundIndex: 0 });
    // [§4] 回合结束契约前置：record 在途（makeMinimalRecord 缺省 running）——
    // 收尾/迟到应答造成的 idle 形态由回合结束原语的在途门拒绝（用例见下方「在途门 CAS」）。
    await store.register(record);

    await settleRoundToIdle(deps, record, { kind: "success", content: "done" });

    // 状态机（[two-state-convergence U4/D3] 回合结束翻边 idle——idle 即 resumable）
    expect(record.executionPhase).toBe("idle");
    expect(record.roundIndex).toBe(1);
    // [B5] .alive marker 回合结束保留（旧行为「删 marker」随 D3a 跨回合延续退役）
    expect(fs.existsSync(`${sessionFile}.alive`)).toBe(true);
  });

  it("[§4 在途门 CAS] close 侧抢先收尾（legacy close CAS 已跑、有意不写 endedAt）+ 迟到回合结束 → 拒绝：回合不推进、迟到正文不写", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-late-settle", roundIndex: 0 });
    // close 侧赢：trySettleLegacyClosed 语义（running → idle + closedReason，不写
    // endedAt）——正是 endedAt 冻结门拦不住、而回合轴此前无状态门的形态。
    expect(trySettleLegacyClosed(record, "user-close")).toBe(true);
    await store.register(record);

    await settleRoundToIdle(deps, record, { kind: "success", content: "late output" });

    expect(record.executionPhase).toBe("idle");
    expect(record.roundIndex).toBe(0); // 回合不推进
    expect(record.result).toBeUndefined(); // 迟到正文不落
    expect(record.stopReason).toBe("user-close"); // 收尾停因不被覆写
    expect(loggerMock.warn).toHaveBeenCalledWith(
      "[subagents] settleRound: CAS rejected (record not running)",
      expect.objectContaining({ detail: expect.objectContaining({ id: "rec-late-settle", status: "idle" }) }),
    );
  });

  it("[A3] 终态簿记已冻结（endedAt 已设 = completeLegacyClosed 已跑）→ store 内硬断言 throw（S7：禁复活已终态化 record）", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-frozen" });
    // closeChatIdle / disposeAllRecords 等完整终态化路径的产物：completeLegacyClosed 已跑
    //（endedAt 冻结）+ status=closed。迟到的回合末分流调用必须被断言拒绝。
    record.executionPhase = "idle";
    record.closedReason = "user-close";
    record.endedAt = 12345;
    await store.register(record);
    const transitionSpy = vi.spyOn(store, "reportSessionTransition");

    await expect(settleRoundToIdle(deps, record, { kind: "success", content: "late" })).rejects.toThrow(
      /terminal bookkeeping already frozen/,
    );
    // 断言先于任何簿记副作用：round 不推进、状态不回滚、无迁移上报
    expect(record.roundIndex).toBeUndefined();
    expect(record.executionPhase).toBe("idle");
    expect(transitionSpy).not.toHaveBeenCalled();
    expect(deps.emitUnregister).not.toHaveBeenCalled();
  });

  it("W16: 回合结束上报 reportSessionTransition（settleRound 簿记⑨，entry 携带新回合计数）", async () => {
    const { deps, store } = makeDeps();
    const transitionSpy = vi.spyOn(store, "reportSessionTransition");
    const record = makeMinimalRecord({ id: "rec-report", roundIndex: 2 });
    await store.register(record);
    await settleRoundToIdle(deps, record, { kind: "success", content: "done" });
    expect(transitionSpy).toHaveBeenCalledTimes(1);
    // 上报发生在 round 推进之后（entry 携带新回合计数，重建源不滞后）
    expect(record.roundIndex).toBe(3);
    expect(record.executionPhase).toBe("idle");
  });

  it("record.round 已为 N → round 变 N+1", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-round", roundIndex: 3 });
    await store.register(record);
    await settleRoundToIdle(deps, record, { kind: "success", content: "done" });
    expect(record.roundIndex).toBe(4);
    expect(record.executionPhase).toBe("idle");
  });

  it("不调 store.archive（record 留内存，getMutable 仍可查）", async () => {
    const { deps, store } = makeDeps();
    const archiveSpy = vi.spyOn(store, "archive");
    const record = makeMinimalRecord({ id: "rec-noarchive" });
    await store.register(record);
    await settleRoundToIdle(deps, record, { kind: "success", content: "done" });
    expect(archiveSpy).not.toHaveBeenCalled();
    expect(store.getMutable("rec-noarchive")).toBeDefined();
  });

  it("不 cleanup worktree（即使 record 带 worktreeHandle——保留对话模式工作目录）", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({
      id: "rec-noworktree",
      worktreeHandle: { path: "/tmp/x", branch: "b", baseCommit: "c", mainCwd: "/tmp" } as never,
    });
    await store.register(record);
    await settleRoundToIdle(deps, record, { kind: "success", content: "done" });
    expect(deps.worktreeManager.cleanup).not.toHaveBeenCalled();
  });

  it("回合结束结清经 store 簿记⑧发射（setPendingUnregister 注入闭包；[subagent-observability §3.3.6] 按回合结束事实产 SettlementReason——成功回合 completed）", async () => {
    const { deps, store } = makeDeps();
    // [B5/U5 收尾] 结清由 store.settleRound 簿记⑧统一发射（SubagentService 构造点
    // 注入 emitPendingUnregister；调用方薄壳不再双轨重复发）。
    const unregisterSpy = vi.fn();
    store.setPendingUnregister(unregisterSpy);
    const record = makeMinimalRecord({ id: "rec-emit" });
    await store.register(record);
    await settleRoundToIdle(deps, record, { kind: "success", content: "done" });
    expect(unregisterSpy).toHaveBeenCalledWith("rec-emit", "completed");
  });

  it("不调 completeLegacyClosed：record 不冻结（endedAt / agentResult 仍 undefined）", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-nofreeze" });
    await store.register(record);
    await settleRoundToIdle(deps, record, { kind: "success", content: "done" });
    expect(record.endedAt).toBeUndefined();
    expect(record.agentResult).toBeUndefined();
  });

  it("[B2] 写回合结束派生 manifest 派生视图（session-reader 直读主路径数据源——idle 非终态，legacy running + executionStatus idle 双写）", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-derived-manifest" });
    await store.register(record);
    await settleRoundToIdle(deps, record, { kind: "success", content: "done" });
    // [B2/簿记⑫] 回合结束派生视图落盘（derivedManifestRecord——与 settleSession 字节同源）：
    // 回合结束 record 留内存 idle，缺本写则 records/ 目录缺席、session-reader manifest
    // 直读主路径永不命中。派生单点：回合结束 idle 无 closedReason → legacy "running"
    //（活跃成员）+ executionStatus "idle"（权威词），非终态 closed 形态。
    const manifest = await manifestStore.readManifest("rec-derived-manifest");
    expect(manifest).not.toBeNull();
    expect(manifest?.status).toBe("running");
    expect(manifest?.executionStatus).toBe("idle");
    expect(manifest?.closedReason).toBeUndefined();
  });

  it("MF-2: record.result 设为回合结束 content（否则 notifier idle 回复恒为 (empty)，G1/G2 不成立）", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-result" });
    await store.register(record);
    // [H1 U2 / D7] outcome 入参适配：成功回合正文 = content
    await settleRoundToIdle(deps, record, { kind: "success", content: "review done, found 3 issues" });
    // MF-2：record.result 被 content 填充，notifier idle 分支读取后携带回复正文
    expect(record.result).toBe("review done, found 3 issues");
  });

  it("MF-2 兜底：失败回合（无前值）record.result 用失败摘要填充（D7 outcome 入参：前值 ?? 失败摘要）", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-result-err" });
    await store.register(record);
    await settleRoundToIdle(deps, record, { kind: "failed", reason: "spawn timeout" });
    // 失败回合的 notify 需可读：无前值可保 → 兜底失败摘要
    expect(record.result).toBe("round did not complete: spawn timeout");
  });

  it("D7 失败回合前值保留：有最后成功正文时 result 不被失败摘要覆盖（GUI record 视图不被失败污染）+ lastError 写失败原因", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-fail-keep-prev" });
    record.result = "last successful round output"; // 前值（有最后成功正文则保留）
    await store.register(record);
    await settleRoundToIdle(deps, record, { kind: "failed", reason: "watchdog kill" });
    // 前值 ?? 失败摘要 → 前值保留；失败原因归 lastError 字段与失败通知（可达性迁移）
    expect(record.result).toBe("last successful round output");
    expect(record.lastError).toBe("watchdog kill");
  });

  it("D7 失败回合 lastError 写失败原因（排障侧——renderer 在 result 非 undefined 时不显示 error，无视觉影响）", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-fail-last-error" });
    record.lastError = undefined;
    await store.register(record);
    await settleRoundToIdle(deps, record, { kind: "failed", reason: "engine_round_crashed: x" });
    expect(record.lastError).toBe("engine_round_crashed: x");
    expect(record.result).toBe("round did not complete: engine_round_crashed: x");
  });

  it("D7 成功回合 lastError 不混入正文：空 content 成功回合 result 原样空串（[subagent-observability §3.3.3 空正文语义]——无文本输出非异常，占位制造退役；旧 lastError 混入形态退役）", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-success-no-mix" });
    record.lastError = "stale error from previous round";
    await store.register(record);
    await settleRoundToIdle(deps, record, { kind: "success", content: "" });
    expect(record.result).toBe("");
    expect(record.result).not.toContain("stale error");
  });

  it("T2-③/LC-1: 失败回合 record.result 写失败摘要、不回显回合内旧正文（D7：可达性从 result 字段迁移到通知 outcome——失败通知由 Continuation 独立承载失败原因 + 恢复指引）", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-result-err-text" });
    await store.register(record);
    const failureReason =
      "subagent did not reach agent_settled within 10 min (settled watchdog); the process was terminated to bound the wait. Recovery: check state with subagents action:'list', then re-send your message to continue.";
    await settleRoundToIdle(deps, record, { kind: "failed", reason: failureReason });
    // 失败回合 record.result 携带失败摘要（前值 undefined → 失败摘要），不构成成功谎报
    expect(record.result).toBe(`round did not complete: ${failureReason}`);
    expect(record.result).not.toBe("DONE");
  });

  it("C1TC10: 空增量回合 result 原样空串、不含上一回合文本（[subagent-observability §3.3.3 空正文语义]——D5 判定保持：不沿用旧值冒充本回合回复）", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-increment-empty" });
    await store.register(record);
    // 预置上一回合通知文本（模拟增量语义前的 record.result 残留）
    record.result = "PREV-ROUND-TEXT";
    await settleRoundToIdle(deps, record, { kind: "success", content: "" });
    // 空增量回合通知不含上一回合文本：沿用旧值会让父 agent 误读为原样重复回复（D5 判定）
    expect(record.result).toBe("");
    expect(record.result).not.toContain("PREV-ROUND-TEXT");
  });

  it("C1TC11 [R2-1]: 首回合空文本成功完成 → result = 空串（非 undefined 的回合结束信号保持——[subagent-observability §3.3.3 空正文语义]）", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-oneshot-empty" });
    await store.register(record);
    // 成功空文本完成路径（collectResult getFullText 返回 ""、success=true）：
    // result 前值 undefined
    record.result = undefined;
    await settleRoundToIdle(deps, record, { kind: "success", content: "" });
    // [R2-1] 回合结束信号优先：result 非 undefined 是完成判据位——空串承载「本回合无文本
    // 输出」的如实语义（占位制造已随空正文语义退役；「本回合完成，无文本输出」的人读
    // 文案归通知侧 §3.3.7）。
    expect(record.result).toBe("");
  });

  it("C1TC11b [R2-1]: 空文本回合不沿用前值（本回合无输出即如实空串——D5 判定同族）", async () => {
    const { deps, store } = makeDeps();
    const record = makeMinimalRecord({ id: "rec-oneshot-cont" });
    await store.register(record);
    // 上一回合真实产出（本回合 record.result 前值）
    record.result = "first round output";
    await settleRoundToIdle(deps, record, { kind: "success", content: "" });
    // 空增量回合不沿用旧值：沿用会让父 agent 误读为原样重复回复（D5 判定同款）
    expect(record.result).toBe("");
  });
});

}

// ══════ 来源: src/execution/__tests__/model-resolver.test.ts ══════

// src/execution/__tests__/model-resolver.test.ts
//
// [round5-g 合并产物] 吸收同被测模块（resolveModel）姊妹件：
// - model-resolver-override.test.ts（原 src/__tests__/ 下；解析链第 0 层用户覆盖短路）。
//   其 makeModel/makeRegistry/ctxModel/logger 桩与本文件原有实现同构，已去重共用。
// 合并注记：来源文件级 logger 清桩 beforeEach 按服务面下沉进 12 个 describe；
// 中段 import（fs/os/path/ModelConfigService）并入文件头去重导入。
{
// ============================================================
// helpers
// ============================================================

function makeModel(over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id: over.id ?? "sonnet-4-5",
    name: over.name ?? "Claude Sonnet 4.5",
    provider: over.provider ?? "anthropic",
    reasoning: over.reasoning ?? false,
    thinkingLevelMap: over.thinkingLevelMap,
    contextWindow: over.contextWindow,
  };
}

/** 构造 mock registry：registered 表 (provider/modelId) → ModelInfo；authed 集合控制鉴权。 */
function makeRegistry(models: ModelInfo[], authed: string[] = models.map((m) => `${m.provider}/${m.id}`)): ModelRegistryLike {
  const authSet = new Set(authed);
  return {
    getAvailable: () => models,
    find: (provider, modelId) => models.find((m) => m.provider === provider && m.id === modelId),
    hasConfiguredAuth: (m) => {
      if (!m || typeof m !== "object") return false;
      const mm = m as ModelInfo;
      return authSet.has(`${mm.provider}/${mm.id}`);
    },
  };
}

/** 主 agent model（第三层兼底）。 */
const ctxModel = makeModel({ id: "main-model", provider: "main" });


// ============================================================
// resolveModel — 三层优先级
// ============================================================

describe("resolveModel — three-layer priority", () => {
beforeEach(() => {
  loggerMock.debug.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});
  it("L1: paramOverride.model wins over agentConfig and ctxModel", () => {
    const m1 = makeModel({ id: "explicit", provider: "p1" });
    const reg = makeRegistry([m1]);
    const r = resolveModel(
      { name: "worker", systemPrompt: "", model: "main/agent-md" },
      reg,
      { model: "p1/explicit" },
      ctxModel,
    );
    expect(r.model.id).toBe("explicit");
  });

  it("L2: agentConfig.model used when no paramOverride", () => {
    const m = makeModel({ id: "agent-md-model", provider: "ap" });
    const reg = makeRegistry([m]);
    const r = resolveModel(
      { name: "worker", systemPrompt: "", model: "ap/agent-md-model" },
      reg,
      undefined,
      ctxModel,
    );
    expect(r.model.id).toBe("agent-md-model");
  });

  it("L3: ctxModel (main agent model) used when no override and no agentConfig.model", () => {
    const reg = makeRegistry([]);
    const r = resolveModel(
      { name: "worker", systemPrompt: "" },
      reg,
      undefined,
      ctxModel,
    );
    expect(r.model).toBe(ctxModel);
    expect(r.thinkingLevel).toBeUndefined();
  });

  it("L3: ctxModel used even when registry is empty (no lookup needed)", () => {
    const reg = makeRegistry([]);
    const r = resolveModel(undefined, reg, undefined, ctxModel);
    expect(r.model).toBe(ctxModel);
  });
});

// ============================================================
// 显式指定失败的错误行为
// ============================================================

describe("resolveModel — explicit override failures throw (no silent fallback)", () => {
beforeEach(() => {
  loggerMock.debug.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});
  it("paramOverride.model not in registry → throws (does NOT fall back to ctxModel)", () => {
    const reg = makeRegistry([]);
    expect(() =>
      resolveModel(undefined, reg, { model: "x/nonexistent" }, ctxModel),
    ).toThrow(/is not a registry entry/);
  });

  it("paramOverride.model found but auth missing → throws auth-specific message", () => {
    const m = makeModel({ id: "unauthed", provider: "u" });
    const reg = makeRegistry([m], []); // 无鉴权
    expect(() =>
      resolveModel(undefined, reg, { model: "u/unauthed" }, ctxModel),
    ).toThrow(/exists but auth is not configured/);
  });

  it("agentConfig.model not in registry → throws", () => {
    const reg = makeRegistry([]);
    expect(() =>
      resolveModel(
        { name: "worker", systemPrompt: "", model: "x/missing" },
        reg,
        undefined,
        ctxModel,
      ),
    ).toThrow(/is not a registry entry/);
  });

  it("no override, no agentConfig.model, no ctxModel → throws listing available", () => {
    const m = makeModel({ id: "visible", provider: "v" });
    const reg = makeRegistry([m]);
    expect(() => resolveModel(undefined, reg, undefined, undefined)).toThrow(
      /No available model.*Available models/s,
    );
  });

  it("invalid model string (no slash) → throws", () => {
    const reg = makeRegistry([]);
    expect(() =>
      resolveModel(undefined, reg, { model: "no-slash" }, ctxModel),
    ).toThrow(/is not a registry entry/);
  });
});

// ============================================================
// thinkingLevel 解析
// ============================================================

describe("resolveModel — thinkingLevel resolution", () => {
beforeEach(() => {
  loggerMock.debug.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});
  it("override path: returns requested thinkingLevel when model supports it", () => {
    const m = makeModel({
      id: "reasoning-model",
      provider: "rp",
      reasoning: true,
      thinkingLevelMap: { low: 1, high: 2, xhigh: 3 },
    });
    const reg = makeRegistry([m]);
    const r = resolveModel(undefined, reg, { model: "rp/reasoning-model", thinkingLevel: "high" });
    expect(r.thinkingLevel).toBe("high");
  });

  it("override path: explicit unsupported thinkingLevel → throws (no silent clamp)", () => {
    const m = makeModel({
      id: "limited-model",
      provider: "lp",
      reasoning: true,
      thinkingLevelMap: { low: 1, medium: 2 }, // 不含 xhigh
    });
    const reg = makeRegistry([m]);
    let msg = "";
    try {
      resolveModel(undefined, reg, { model: "lp/limited-model", thinkingLevel: "xhigh" });
    } catch (e) {
      msg = (e as Error).message;
    }
    // 显式指定了档位 → 不可用即抛错（不静默降到最高可用档），错误含请求值 + 可用档位 + 恢复指引
    expect(msg).toContain('thinkingLevel "xhigh" is not available for model "limited-model"');
    expect(msg).toContain("Available levels for this model: low, medium");
    expect(msg).toContain("Recovery:");
    expect(msg).toContain("never silently");
  });

  it("agentConfig.thinkingLevel explicit unsupported → throws too（配置显式同权）", () => {
    const m = makeModel({
      id: "cfg-model",
      provider: "cp",
      reasoning: true,
      thinkingLevelMap: { low: 1, medium: 2 },
    });
    const reg = makeRegistry([m]);
    expect(() =>
      resolveModel(
        { name: "worker", systemPrompt: "", model: "cp/cfg-model", thinkingLevel: "xhigh" },
        reg,
        undefined,
        ctxModel,
      ),
    ).toThrow(/thinkingLevel "xhigh" is not available/);
  });

  it("paramOverride.thinkingLevel（无 model）+ agentConfig.model → 显式档位不被丢弃，按该模型校验", () => {
    const m = makeModel({
      id: "cross-model",
      provider: "xp",
      reasoning: true,
      thinkingLevelMap: { low: 1 },
    });
    const reg = makeRegistry([m]);
    expect(() =>
      resolveModel(
        { name: "worker", systemPrompt: "", model: "xp/cross-model" },
        reg,
        { thinkingLevel: "high" },
        ctxModel,
      ),
    ).toThrow(/thinkingLevel "high" is not available for model "cross-model"/);
    // 可用档位时按调用方显式档位生效（同一条组合链的放行范围）
    const ok = resolveModel(
      { name: "worker", systemPrompt: "", model: "xp/cross-model" },
      reg,
      { thinkingLevel: "low" },
      ctxModel,
    );
    expect(ok.thinkingLevel).toBe("low");
  });

  it("override path: returns undefined when model.reasoning === false", () => {
    const m = makeModel({ id: "non-reasoning", provider: "nr", reasoning: false });
    const reg = makeRegistry([m]);
    const r = resolveModel(undefined, reg, { model: "nr/non-reasoning", thinkingLevel: "high" });
    expect(r.thinkingLevel).toBeUndefined();
  });

  it("ctxModel path: thinkingLevel from paramOverride.thinkingLevel (pass-through, no clamp)", () => {
    const reg = makeRegistry([]);
    const r = resolveModel(undefined, reg, { thinkingLevel: "high" }, ctxModel);
    // ctxModel reasoning=false，但 ctxModel 路径不 clamp（主 agent model 直接透传）
    expect(r.thinkingLevel).toBe("high");
  });

  it("ctxModel path: thinkingLevel from agentConfig.thinkingLevel when no paramOverride", () => {
    const reg = makeRegistry([]);
    const r = resolveModel(
      { name: "worker", systemPrompt: "", thinkingLevel: "medium" },
      reg,
      undefined,
      ctxModel,
    );
    expect(r.thinkingLevel).toBe("medium");
  });

  it("ctxModel path: thinkingLevel undefined when no override and ctxModel non-reasoning", () => {
    const reg = makeRegistry([]);
    // ctxModel（makeModel 默认 reasoning=false）无 override → 非 reasoning 不支持 thinking
    const r = resolveModel(undefined, reg, undefined, ctxModel);
    expect(r.thinkingLevel).toBeUndefined();
  });

  // ── 默认 thinking 兜底：无显式指定时用「模型最高可用档」（不落 pi 默认 medium）──

  it("ctxModel path: no override + reasoning model with map → highest mapped level", () => {
    const reg = makeRegistry([]);
    const m = makeModel({ id: "r-main", provider: "rm", reasoning: true, thinkingLevelMap: { low: 1, high: 2, xhigh: 3 } });
    const r = resolveModel(undefined, reg, undefined, m);
    expect(r.thinkingLevel).toBe("xhigh");
  });

  it("ctxModel path: no override + reasoning model with map containing max → max", () => {
    const reg = makeRegistry([]);
    const m = makeModel({ id: "r-max", provider: "rm", reasoning: true, thinkingLevelMap: { high: 2, max: 99 } });
    const r = resolveModel(undefined, reg, undefined, m);
    expect(r.thinkingLevel).toBe("max");
  });

  it("ctxModel path: no override + reasoning model without map → xhigh (pi-legal ceiling)", () => {
    const reg = makeRegistry([]);
    // 无 map 时不能用 "max"——pi 侧 model:"max" 后缀非法会导致 model 解析失败
    const m = makeModel({ id: "r-nomap", provider: "rm", reasoning: true });
    const r = resolveModel(undefined, reg, undefined, m);
    expect(r.thinkingLevel).toBe("xhigh");
  });

  it("override path: no thinkingLevel param → defaults to model's highest mapped level", () => {
    const m = makeModel({
      id: "default-thinking",
      provider: "dt",
      reasoning: true,
      thinkingLevelMap: { minimal: 1, medium: 2, high: 3 },
    });
    const reg = makeRegistry([m]);
    const r = resolveModel(undefined, reg, { model: "dt/default-thinking" });
    expect(r.thinkingLevel).toBe("high");
  });

  it("override path: no thinkingLevel param + map without xhigh → highest available, no throw（缺省推导收敛）", () => {
    const m = makeModel({
      id: "default-limited",
      provider: "dl",
      reasoning: true,
      thinkingLevelMap: { low: 1, medium: 2 },
    });
    const reg = makeRegistry([m]);
    const r = resolveModel(undefined, reg, { model: "dl/default-limited" });
    // 缺省（未显式请求档位）→ 收敛到最高可用档，不抛错
    expect(r.thinkingLevel).toBe("medium");
    // 缺省推导留痕（可追溯「为什么跑这个档」）
    expect(loggerMock.debug).toHaveBeenCalledWith(
      expect.stringContaining("no explicit thinkingLevel for model 'default-limited'"),
    );
  });
});

// ============================================================
// lookupModel 容错：剥离 ":thinkingLevel" 后缀（A）
// ============================================================

describe('resolveModel — 模型串内联 ":thinkingLevel" 后缀（身份剥离 + 档位生效）', () => {
beforeEach(() => {
  loggerMock.debug.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});
  it('resolves model passed with ":xhigh" suffix', () => {
    const m = makeModel({ id: "ds-pro", provider: "deepseek-router", reasoning: true, thinkingLevelMap: { xhigh: 3 } });
    const reg = makeRegistry([m]);
    const r = resolveModel(undefined, reg, { model: "deepseek-router/ds-pro:xhigh" }, ctxModel);
    expect(r.model.id).toBe("ds-pro");
  });

  it('resolves model passed with ":high" suffix (registry has no suffix)', () => {
    const m = makeModel({ id: "sonnet", provider: "anthropic", reasoning: true, thinkingLevelMap: { high: 2 } });
    const reg = makeRegistry([m]);
    const r = resolveModel(undefined, reg, { model: "anthropic/sonnet:high" });
    expect(r.model.id).toBe("sonnet");
  });

  it('strips ":off" suffix (off is a valid thinking level)', () => {
    const m = makeModel({ id: "m1", provider: "p", reasoning: false });
    const reg = makeRegistry([m]);
    const r = resolveModel(undefined, reg, { model: "p/m1:off" });
    expect(r.model.id).toBe("m1");
  });

  it('does NOT strip unrelated colon suffix (e.g. ":foo")', () => {
    // ":foo" 不是合法 thinking level，不剥离 → 查不到 → 抛 not found
    const m = makeModel({ id: "m1", provider: "p", reasoning: false });
    const reg = makeRegistry([m]);
    expect(() => resolveModel(undefined, reg, { model: "p/m1:foo" })).toThrow(/is not a registry entry/);
  });

  it('suffix-stripped resolve still respects explicit thinkingLevel param', () => {
    const m = makeModel({ id: "ds-pro", provider: "deepseek-router", reasoning: true, thinkingLevelMap: { high: 2, xhigh: 3 } });
    const reg = makeRegistry([m]);
    // model 带 ":xhigh" 但 thinkingLevel param 指定 high -> thinking 取 high
    const r = resolveModel(undefined, reg, { model: "deepseek-router/ds-pro:xhigh", thinkingLevel: "high" });
    expect(r.model.id).toBe("ds-pro");
    expect(r.thinkingLevel).toBe("high");
  });

  it('串里的档位真的生效：:low 不等于缺省最高档时按 low 执行（不再被丢弃）', () => {
    const m = makeModel({ id: "r", provider: "p", reasoning: true, thinkingLevelMap: { low: 1, high: 2, xhigh: 3 } });
    const reg = makeRegistry([m]);
    const r = resolveModel(undefined, reg, { model: "p/r:low" });
    expect(r.thinkingLevel).toBe("low"); // 修复前会取缺省最高档 xhigh
  });

  it('frontmatter 模型串的档位同样生效（无调用参数时）', () => {
    const m = makeModel({ id: "r", provider: "p", reasoning: true, thinkingLevelMap: { low: 1, medium: 2, high: 3 } });
    const reg = makeRegistry([m]);
    const r = resolveModel({ model: "p/r:medium" } as never, reg);
    expect(r.thinkingLevel).toBe("medium");
  });

  it('档位优先级：独立字段 > 模型串后缀（同层内字段更权威）', () => {
    const m = makeModel({ id: "r", provider: "p", reasoning: true, thinkingLevelMap: { low: 1, high: 2 } });
    const reg = makeRegistry([m]);
    const r = resolveModel({ model: "p/r:low", thinkingLevel: "high" } as never, reg);
    expect(r.thinkingLevel).toBe("high");
  });

  it('串里的档位该模型不可用 → 抛错（与独立字段同口径，不静默换档）', () => {
    const m = makeModel({ id: "r", provider: "p", reasoning: true, thinkingLevelMap: { low: 1 } });
    const reg = makeRegistry([m]);
    expect(() => resolveModel(undefined, reg, { model: "p/r:xhigh" })).toThrow(/not available for model/);
  });

  it('调用参数串的档位优先于 frontmatter 档位', () => {
    const m = makeModel({ id: "r", provider: "p", reasoning: true, thinkingLevelMap: { low: 1, high: 2 } });
    const reg = makeRegistry([m]);
    const r = resolveModel({ model: "p/r", thinkingLevel: "high" } as never, reg, { model: "p/r:low" });
    expect(r.thinkingLevel).toBe("low");
  });
});

// ============================================================
// not-found 错误信息：列出相近可用 model（B）
// ============================================================

describe("resolveModel — not-found error suggests similar models (B)", () => {
beforeEach(() => {
  loggerMock.debug.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});
  it("not-found with available registry lists similar models", () => {
    const m = makeModel({ id: "ds-pro", provider: "deepseek-router" });
    const reg = makeRegistry([m]);
    let msg = "";
    try {
      resolveModel(undefined, reg, { model: "deepseek-router/ds-por" }, ctxModel); // 拼写错误
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/is not a registry entry/);
    expect(msg).toMatch(/deepseek-router\/ds-pro/); // 建议列表含正确拼写
  });

  it("not-found with empty registry reports no available models", () => {
    const reg = makeRegistry([]);
    expect(() => resolveModel(undefined, reg, { model: "x/none" }, ctxModel)).toThrow(
      /Registry has no available models/,
    );
  });

  it("auth-missing error does NOT list models, points to models.json", () => {
    const m = makeModel({ id: "unauthed", provider: "u" });
    const reg = makeRegistry([m], []);
    let msg = "";
    try {
      resolveModel(undefined, reg, { model: "u/unauthed" }, ctxModel);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/auth is not configured/);
    expect(msg).toMatch(/models\.json/);
    expect(msg).not.toMatch(/Similar available models/); // auth 错误不列 model
  });

  it("P1: resolves model passed with ':max' suffix (THINKING_ORDER includes 'max')", () => {
    const m = makeModel({ id: "mock-model", provider: "p1", reasoning: true, thinkingLevelMap: { max: 4 } });
    const reg = makeRegistry([m]);
    const r = resolveModel(
      { name: "worker", systemPrompt: "" },
      reg,
      { model: "p1/mock-model:max" },
      ctxModel,
    );
    expect(r.model).toBeTruthy();
    expect(r.model.id).toBe("mock-model");
    expect(r.thinkingLevel).toBe("max");
  });
});

describe("availableThinkingLevels", () => {
beforeEach(() => {
  loggerMock.debug.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});
  it("returns [] when reasoning false", () => {
    expect(availableThinkingLevels({ reasoning: false })).toEqual([]);
  });
  it("returns [] when no thinkingLevelMap", () => {
    expect(availableThinkingLevels({ reasoning: true })).toEqual([]);
  });
  it("filters THINKING_ORDER to non-null map entries, ascending", () => {
    expect(
      availableThinkingLevels({ reasoning: true, thinkingLevelMap: { off: 0, high: 2, low: 1, xhigh: 3 } }),
    ).toEqual(["off", "low", "high", "xhigh"]);
  });

  it("P2: includes 'max' as the last level (THINKING_ORDER SSOT derived)", () => {
    const levels = availableThinkingLevels({ reasoning: true, thinkingLevelMap: { off: 0, low: 1, high: 2, xhigh: 3, max: 4 } });
    expect(levels).toEqual(["off", "low", "high", "xhigh", "max"]);
    expect(levels.slice(-3)).toEqual(["high", "xhigh", "max"]);
  });
});

// ============================================================
// [U1 ModelRef 全等裁决] 孪生检查（D1 规则④，两路径共用）
// ============================================================

describe("resolveModel — U1 twin guard (D1 rule ④)", () => {
beforeEach(() => {
  loggerMock.debug.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});
  /** 含大小写孪生的 registry 快照（模拟 models-store 刷新后大小写两形态并存）。 */
  function makeTwinRegistry(): ModelRegistryLike {
    return makeRegistry([
      makeModel({ id: "GLM-5.3-Flash", provider: "zai-coding-cn" }),
      makeModel({ id: "glm-5.3-flash", provider: "zai-coding-cn" }),
    ]);
  }

  it("显式入参全等命中但 registry 含孪生 → 拒单（ambiguous，不代改输入）", () => {
    expect(() =>
      resolveModel(undefined, makeTwinRegistry(), { model: "zai-coding-cn/GLM-5.3-Flash" }, ctxModel),
    ).toThrow(/ambiguous case variants/);
  });

  it("ctxModel 继承路径孪生检查同等生效（D2 豁免的只是存在性复查）", () => {
    const main = makeModel({ id: "GLM-5.3-Flash", provider: "zai-coding-cn" });
    expect(() => resolveModel(undefined, makeTwinRegistry(), undefined, main)).toThrow(
      /ambiguous case variants/,
    );
  });

  it("无孪生时 ctxModel 路径零误伤（引用透传不变，P-A2 放行路径）", () => {
    const main = makeModel({ id: "main-model", provider: "main" });
    const r = resolveModel(undefined, makeRegistry([]), undefined, main);
    expect(r.model).toBe(main);
  });

  it("小写入参（存在 case variant）→ 首个建议为正确大写串并标注（S2 负面路径）", () => {
    const reg = makeRegistry([makeModel({ id: "GLM-5.3-Flash", provider: "zai-coding-cn" })]);
    let msg = "";
    try {
      resolveModel(undefined, reg, { model: "zai-coding-cn/glm-5.3-flash" }, ctxModel);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/is not a registry entry/);
    expect(msg).toContain('zai-coding-cn/GLM-5.3-Flash   ← case variant of "glm-5.3-flash"');
  });

  it("放行后回显与入参全等（L1 路径 model 字段保持 registry 原始大小写）", () => {
    const m = makeModel({ id: "GLM-5.3-Flash", provider: "zai-coding-cn" });
    const r = resolveModel(undefined, makeRegistry([m]), { model: "zai-coding-cn/GLM-5.3-Flash" }, ctxModel);
    expect(r.model.id).toBe("GLM-5.3-Flash");
    expect(r.model.provider).toBe("zai-coding-cn");
  });
});

// ============================================================
// ModelConfigService: initModel(ctxModel) → resolveModel L3 plumb-through
// changeset 主打路径的 runtime 契约保护（EA-4）。
// 链路：session_start initModel({ctxModel}) → _ctxModel 缓存 → resolveModel 第三层命中
// ============================================================

describe("ModelConfigService: ctx.model plumb-through (EA-4)", () => {
beforeEach(() => {
  loggerMock.debug.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-resolver-test-"));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 构造已 initModel 的 ModelConfigService，ctxModel 注入缓存。 */
  function makeService(ctxModel: ModelInfo | undefined, registry: ModelRegistryLike = makeRegistry([])): ModelConfigService {
    const svc = new ModelConfigService({ agentDir: tmpDir, cwd: tmpDir });
    svc.initModel({
      modelRegistry: registry,
      sessionId: "test-session",
      ctxModel,
    });
    return svc;
  }

  it("initModel caches ctxModel; resolveModel L3 returns it (no override, no agentConfig.model)", () => {
    const main = makeModel({ id: "main-model", provider: "main" });
    const svc = makeService(main);

    // 无 override、无 agentConfig.model → 第三层命中缓存的 ctxModel
    const r = svc.resolveModel("general-purpose", undefined);
    expect(r.model).toBe(main);
  });

  it("resolveModel L3 hits cached ctxModel even with agent that has no model in frontmatter", () => {
    const main = makeModel({ id: "inherited", provider: "parent" });
    const svc = makeService(main);

    // worker.md 无 model frontmatter → 跳过 L2，命中 L3 ctxModel
    const r = svc.resolveModel("worker", undefined);
    expect(r.model).toBe(main);
  });

  it("resolveModel still prefers explicit paramOverride over cached ctxModel (L1 > L3)", () => {
    const main = makeModel({ id: "main", provider: "main" });
    const explicit = makeModel({ id: "explicit", provider: "p1" });
    const svc = makeService(main, makeRegistry([explicit]));

    const r = svc.resolveModel("worker", { model: "p1/explicit" });
    expect(r.model.id).toBe("explicit");
  });
});

// ══════ 来源: model-resolver-override.test.ts ══════

// ============================================================
// 第 0 层短路（不变量 4）
// ============================================================

describe("resolveModel — 第 0 层用户覆盖短路（不变量 4）", () => {
beforeEach(() => {
  loggerMock.debug.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});
  it("覆盖在场：产物 = 覆盖值，三层整体不触达（paramOverride/agentConfig/ctxModel 均被顶住）", () => {
    const overrideTarget = makeModel({ id: "override-target", provider: "ovr" });
    const paramModel = makeModel({ id: "param-model", provider: "prm" });
    const agentModel = makeModel({ id: "agent-model", provider: "agt" });
    // registry 只注册覆盖目标与 agent 模型——paramModel 刻意不入 registry：
    // 若三层被触达（paramOverride.model = prm/param-model），assertCanonicalModelRef
    // 会抛 not found；第 0 层短路下永不触达，解析成功且产物 = 覆盖值。
    const reg = makeRegistry([overrideTarget, agentModel]);
    const agentConfig: AgentConfig = { name: "worker", systemPrompt: "", model: "agt/agent-model" };
    const r = resolveModel(
      agentConfig,
      reg,
      { model: "prm/param-model" },
      ctxModel,
      { model: "ovr/override-target" },
    );
    expect(r.model.provider).toBe("ovr");
    expect(r.model.id).toBe("override-target");
  });

  it("覆盖在场且其余三层全部非法/缺席：仍解析成功（短路的独立可满足性）", () => {
    const overrideTarget = makeModel({ id: "target", provider: "ovr" });
    const reg = makeRegistry([overrideTarget]);
    // ctxModel 不在 registry（第三层若触达，modelRefFromVerified 孪生检查不炸但产物
    // 是 main-model）——产物必须仍是覆盖值，证明第三层未触达。
    const r = resolveModel(undefined, reg, undefined, makeModel({ id: "off-registry", provider: "nowhere" }), {
      model: "ovr/target",
    });
    expect(r.model.id).toBe("target");
    expect(r.model.provider).toBe("ovr");
  });

  it("覆盖缺席：现行三层原样（现状回归——L1 paramOverride / L2 agentConfig / L3 ctxModel）", () => {
    const paramModel = makeModel({ id: "param-model", provider: "prm" });
    const agentModel = makeModel({ id: "agent-model", provider: "agt" });
    const reg = makeRegistry([paramModel, agentModel]);

    // L1。
    const l1 = resolveModel({ name: "w", systemPrompt: "", model: "agt/agent-model" }, reg, { model: "prm/param-model" }, ctxModel);
    expect(l1.model.id).toBe("param-model");
    // L2。
    const l2 = resolveModel({ name: "w", systemPrompt: "", model: "agt/agent-model" }, reg, undefined, ctxModel);
    expect(l2.model.id).toBe("agent-model");
    // L3。
    const l3 = resolveModel(undefined, reg, undefined, ctxModel);
    expect(l3.model.id).toBe("main-model");
    // userOverride 形状传 undefined 与不传完全同形（可选末位参数零回归）。
    const l1Again = resolveModel({ name: "w", systemPrompt: "" }, reg, { model: "prm/param-model" }, ctxModel, undefined);
    expect(l1Again.model.id).toBe("param-model");
  });
});

// ============================================================
// 覆盖路径的档位候选链（§6.2 记录形态）
// ============================================================

describe("resolveModel — 覆盖路径档位候选链", () => {
beforeEach(() => {
  loggerMock.debug.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});
  const levels = { off: true, medium: true, high: true, xhigh: true };
  const target = () => makeModel({ id: "target", provider: "ovr", reasoning: true, thinkingLevelMap: levels });

  it("无显式候选 → 最高可用档兜底（现役链缺省推导语义）", () => {
    const r = resolveModel(undefined, makeRegistry([target()]), undefined, undefined, { model: "ovr/target" });
    expect(r.thinkingLevel).toBe("xhigh");
  });

  it("paramOverride.thinkingLevel > userOverride.thinkingLevel（调用参数档位仍最权威）", () => {
    const r = resolveModel(
      undefined,
      makeRegistry([target()]),
      { thinkingLevel: "medium" },
      undefined,
      { model: "ovr/target", thinkingLevel: "high" },
    );
    expect(r.thinkingLevel).toBe("medium");
  });

  it("userOverride.thinkingLevel > agentConfig.thinkingLevel（覆盖内联档位高于 frontmatter）", () => {
    const r = resolveModel(
      { name: "w", systemPrompt: "", thinkingLevel: "medium" },
      makeRegistry([target()]),
      undefined,
      undefined,
      { model: "ovr/target", thinkingLevel: "high" },
    );
    expect(r.thinkingLevel).toBe("high");
  });

  it("覆盖档位缺席 → agentConfig.thinkingLevel 递补（frontmatter 显式档位沿用）", () => {
    const r = resolveModel(
      { name: "w", systemPrompt: "", thinkingLevel: "medium" },
      makeRegistry([target()]),
      undefined,
      undefined,
      { model: "ovr/target" },
    );
    expect(r.thinkingLevel).toBe("medium");
  });

  it("显式候选档位对新模型不可用 → 抛错（不静默降级，§6.2）", () => {
    const onlyMedium = makeModel({ id: "target", provider: "ovr", reasoning: true, thinkingLevelMap: { medium: true } });
    expect(() =>
      resolveModel(undefined, makeRegistry([onlyMedium]), undefined, undefined, { model: "ovr/target", thinkingLevel: "xhigh" }),
    ).toThrow(/thinkingLevel "xhigh" is not available/);
  });
});

// ============================================================
// 不变量 3：覆盖值经同一 canonical ref 全等裁决
// ============================================================

describe("resolveModel — 覆盖值 canonical ref 裁决（不变量 3）", () => {
beforeEach(() => {
  loggerMock.debug.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});
  it("覆盖 ref 不在 registry → 抛错（不能把用户带进注定启动失败的模型）", () => {
    const reg = makeRegistry([makeModel({ id: "other", provider: "ovr" })]);
    expect(() => resolveModel(undefined, reg, undefined, undefined, { model: "ovr/missing-model" })).toThrow(
      /is not a registry entry/,
    );
  });

  it("覆盖 ref 全等命中但 auth 未配置 → 抛错（凭据校验与显式指定同链）", () => {
    const target = makeModel({ id: "target", provider: "ovr" });
    const reg = makeRegistry([target], []); // 无任何已鉴权模型
    expect(() => resolveModel(undefined, reg, undefined, undefined, { model: "ovr/target" })).toThrow(
      /auth is not configured/,
    );
  });
});

// ============================================================
// scoped-models 白名单（显式指定路径拦截；ctxModel 继承层不拦——2026-11-01 裁决）
// ============================================================

describe("resolveModel — scoped-models allowlist", () => {
beforeEach(() => {
  loggerMock.debug.mockClear();
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});
  const inList = makeModel({ id: "in-list", provider: "p1" });
  const outList = makeModel({ id: "out-list", provider: "p2" });
  const registry = makeRegistry([inList, outList]);

  it("paramOverride 白名单外抛错（文案含 allowlist 指引）", () => {
    expect(() =>
      resolveModel(undefined, registry, { model: "p2/out-list" }, ctxModel, undefined, ["p1/in-list"]),
    ).toThrow(/outside the scoped-models allowlist/);
  });

  it("paramOverride 白名单内放行（含带档位后缀形态）", () => {
    const r = resolveModel(undefined, registry, { model: "p1/in-list:high" }, ctxModel, undefined, [
      "p1/in-list",
    ]);
    expect(`${r.model.provider}/${r.model.id}`).toBe("p1/in-list");
  });

  it("agentConfig.model 白名单外抛错", () => {
    const agentConfig: AgentConfig = { model: "p2/out-list" } as AgentConfig;
    expect(() =>
      resolveModel(agentConfig, registry, undefined, ctxModel, undefined, ["p1/in-list"]),
    ).toThrow(/scoped-models/);
  });

  it("userOverride 白名单外抛错（第 0 层同样受限）", () => {
    expect(() =>
      resolveModel(undefined, registry, undefined, ctxModel, { model: "p2/out-list" }, ["p1/in-list"]),
    ).toThrow(/scoped-models/);
  });

  it("ctxModel 继承层不拦（白名单外的主 agent 模型照常透传）", () => {
    const outOfScope = makeModel({ id: "inherit-me", provider: "p2" });
    const r = resolveModel(undefined, makeRegistry([outOfScope]), undefined, outOfScope, undefined, [
      "p1/in-list",
    ]);
    expect(`${r.model.provider}/${r.model.id}`).toBe("p2/inherit-me");
  });

  it("空数组 = 未启用 = 全量放行", () => {
    const r = resolveModel(undefined, registry, { model: "p2/out-list" }, ctxModel, undefined, []);
    expect(`${r.model.provider}/${r.model.id}`).toBe("p2/out-list");
  });

  it("缺省（不传 allowList）行为不变（直调纯函数的旧调用方零影响）", () => {
    const r = resolveModel(undefined, registry, { model: "p2/out-list" }, ctxModel);
    expect(`${r.model.provider}/${r.model.id}`).toBe("p2/out-list");
  });
});

}

// ══════ 来源: src/execution/__tests__/permanent-session-state-machine.test.ts ══════

// src/execution/__tests__/permanent-session-state-machine.test.ts
//
// [U2 / 永久会话模型] 两态状态机 CAS 语义 + 四意图原语副作用矩阵 + epoch 递增单测
// （设计 subagent-permanent-session-model.md §3.2.2/§3.2.3/§3.2.4/§3.2.5；验落定款：
// 「状态机 CAS 语义（running↔idle 迁移 + 非法迁移拒绝）+ 四原语副作用矩阵
// （.state/binding/manifest/.alive 各面写断言）+ epoch 递增」）。
//
// 桥接不变量（U2 迁移契约）：旧「closed 终态」⟺ idle ∧ closedReason 有值——
// legacy 终态原语（trySettleLegacyClosed/completeLegacyClosed）双写 closedReason +
// stopReason；新 settle 路径（settleSession）只写 stopReason（不终态化）。
//
// fixture 一律 mkdtempSync 自建自删（tmpdir），不触碰真实数据目录。
//
// [round5-g 合并产物] 吸收同域姊妹件（永久会话模型词汇/类型面）：
// - permanent-session-types.test.ts（TranscriptRef 守卫 / SubagentStopReason 词表 /
//   RecordBinding 新字段往返）。logger 桩与基座同款去重。
// 合并注记：来源文件级 hook 双组按服务面下沉（组1 dir/sessionsDir/manifestDir → CAS/
// 副作用矩阵五 describe；组2 psDir → 词汇/类型面六 describe）。探针实测 vitest 文件级
// hook 与源码位置无关、对全文件生效——组1 对组2 describe 仅惰性临时目录 churn（彼处
// 不读 dir/sessionsDir/manifestDir），不下沉对可观察行为零影响。区块顶裸 it
//（generateTableTests 组合覆盖数）不使用 dir 系变量，不带 hook。
{
// ── fixture ──────────────────────────────────────────────────────────────────

let dir: string;
let sessionsDir: string;
let manifestDir: string;



/** 最小可收尾 record（running 形态 + sessionFile 锚）。 */
function runningRecord(over: Partial<SubagentSession> = {}): SubagentSession {
  const rec = createSubagentSession("bg-1", {
    agent: "general-purpose",
    model: "test/model",
    mode: "background",
    taskPrompt: "do things",
    slug: "do-things",
    startedAt: 1,
  });
  (rec as { sessionFile?: string }).sessionFile = path.join(sessionsDir, "child.jsonl");
  return Object.assign(rec, over) as SubagentSession;
}

/** 回填点已跑过的存量 binding（settleSession 的 updateRecordBinding 前置）。 */
function seedBinding(sessionFile: string): void {
  writeRecordBinding(sessionFile, {
    v: 1,
    recordId: "bg-1",
    depth: 0,
    agent: "general-purpose",
    task: "do things",
    slug: "do-things",
    mode: "background",
    startedAt: 1,
    model: "test/model",
    worktree: false,
  });
}

function newStore(): SubagentRecordStore {
  return new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => manifestDir);
}

// ── ⓪ 机器表穷举（state-machine-infrastructure M2）──────────────────────────
// [M2 迁移] 表级组合（全状态 × 全事件）一行生成；行为级断言（下方 ①-⑤ 的 CAS
// 语义 / 副作用矩阵 / epoch / 回滚契约）保留域内（D5 保留口径）。
const tableCases = generateTableTests(permanentSessionStatusMachine);
it("generateTableTests 组合覆盖数与期望分布（2 态 × 7 事件 = 14 用例，拒绝组合在列）", () => {
  expect(tableCases).toHaveLength(14);
  const transitions = tableCases.filter((c) => c.expectation === "transition");
  const rejected = tableCases.filter((c) => c.expectation === "rejected");
  // 表 8 行（round-started 两态各一行）+ 词表内无 guard 分支 → 8 合法 / 6 拒绝
  expect(transitions).toHaveLength(8);
  expect(rejected).toHaveLength(6);
  expect(tableCases.every((c) => c.expectation !== "invariant-broken")).toBe(true);
});

// ── ① CAS 语义：running↔idle 迁移 + 非法迁移拒绝 ────────────────────────────

describe("两态状态机 CAS 语义", () => {
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-state-machine-"));
  sessionsDir = path.join(dir, "sessions");
  manifestDir = path.join(dir, "records");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("trySettleLegacyClosed（settle 方向）：running→idle 收尾 + closedReason/stopReason 双写", () => {
    const rec = runningRecord();
    expect(trySettleLegacyClosed(rec, "gc")).toBe(true);
    expect(rec.executionPhase).toBe("idle");
    expect(rec.closedReason).toBe("gc");
    expect(rec.stopReason).toBe("gc");
  });

  it("trySettleLegacyClosed：非 running（已收尾）重复 settle = 非法迁移拒绝（false，无副作用）", () => {
    const rec = runningRecord();
    expect(trySettleLegacyClosed(rec, "gc")).toBe(true);
    expect(trySettleLegacyClosed(rec, "cancelled")).toBe(false);
    expect(rec.closedReason).toBe("gc"); // 首次收尾位不被二次收尾覆盖
  });

  it("tryEnterRunning（wake 方向）：idle→running 翻转；running 重复 wake 拒绝", () => {
    const rec = runningRecord();
    expect(trySettleLegacyClosed(rec, "gc")).toBe(true);
    expect(tryEnterRunning(rec)).toBe(true);
    expect(rec.executionPhase).toBe("running");
    expect(tryEnterRunning(rec)).toBe(false); // 已 running：非法迁移拒绝
    expect(rec.executionPhase).toBe("running");
  });

  it("running↔idle 往返迁移（settle → wake → settle）构造性成立", () => {
    const rec = runningRecord();
    expect(trySettleLegacyClosed(rec, "user-close")).toBe(true);
    expect(rec.executionPhase).toBe("idle");
    expect(tryEnterRunning(rec)).toBe(true);
    expect(rec.executionPhase).toBe("running");
    // tryEnterRunning 只翻占用位不清收尾位（清位归 resurrectClosed / U4 接管编排）——
    // 单向职责最小化，非法清位场景由专属原语承接。
    expect(rec.closedReason).toBe("user-close");
  });

  it("settleSession CAS：非 running 拒绝收尾（warn 返回 false，状态不被改写）", () => {
    const store = newStore();
    const rec = runningRecord();
    rec.executionPhase = "idle";
    expect(store.settleSession(rec, "interrupted")).toBe(false);
    expect(rec.executionPhase).toBe("idle");
    expect(rec.stopReason).toBeUndefined();
  });

  it("markReopened CAS：非 idle 拒绝重开（running 在途 = 非法迁移）", () => {
    const store = newStore();
    const rec = runningRecord();
    const ref: TranscriptRef = { engine: "pi", sessionFile: path.join(sessionsDir, "new.jsonl") };
    expect(store.markReopened(rec, ref)).toBe(false);
    expect(rec.reopenGeneration).toBeUndefined();
    expect(rec.transcriptRef).toBeUndefined();
  });

  it("resurrectClosed：已收尾 idle → running 接管翻回（清收尾位）；running no-op", () => {
    const rec = runningRecord();
    expect(trySettleLegacyClosed(rec, "gc")).toBe(true);
    expect(resurrectClosed(rec)).toBe(true);
    expect(rec.executionPhase).toBe("running");
    expect(rec.closedReason).toBeUndefined();
    expect(rec.stopReason).toBeUndefined();
    expect(rec.endedAt).toBeUndefined();
    // running 入态防御性 no-op：接管是已收尾 record 的专属回边
    expect(resurrectClosed(rec)).toBe(false);
    expect(rec.executionPhase).toBe("running");
  });

  it("completeLegacyClosed 桥接：冻结 idle + closedReason/stopReason 双写 + outcome 派生", () => {
    const rec = runningRecord();
    completeLegacyClosed(
      rec,
      { text: "done", turns: 1, durationMs: 5, success: true, sessionId: "bg-1", toolCalls: [] },
      "gc",
    );
    expect(rec.executionPhase).toBe("idle");
    expect(rec.closedReason).toBe("gc");
    expect(rec.stopReason).toBe("gc");
    expect(rec.settlementOutcome).toBe("completed");
    expect(rec.endedAt).toBeDefined();
  });
});

// ── ② settleSession 副作用矩阵（.state / binding / manifest / .alive）──────────

describe("settleSession 副作用矩阵（回合收尾 = 不终态化）", () => {
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-state-machine-"));
  sessionsDir = path.join(dir, "sessions");
  manifestDir = path.join(dir, "records");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("内存侧：status=idle + stopReason 写入；closedReason 不写（非终态）；record 留内存", async () => {
    const store = newStore();
    const rec = runningRecord();
    rec.roundIndex = 2;
    await store.register(rec);
    expect(store.settleSession(rec, "interrupted")).toBe(true);
    expect(rec.executionPhase).toBe("idle");
    expect(rec.stopReason).toBe("interrupted");
    expect(rec.closedReason).toBeUndefined();
    expect(rec.endedAt).toBeUndefined(); // 非终态，duration 语义保持
    expect(store.getMutable("bg-1")).toBe(rec); // 留内存（随时可续聊）
  });

  it("终态落定面：record-settled 帧承载 {stopReason, endedAt}（③：`.state` 落定退场）", async () => {
    const store = newStore();
    const rec = runningRecord();
    await store.register(rec);
    store.settleSession(rec, "interrupted");
    // 终态落定的事实源 = 事件流：读最后一条 record-settled 帧原文。
    const settled = fs
      .readFileSync(path.join(manifestDir, `${rec.id}.events`), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type?: string; stopReason?: string; endedAt?: number })
      .filter((e) => e.type === "record-settled")
      .at(-1);
    expect(settled?.stopReason).toBe("interrupted");
    expect(typeof settled?.endedAt).toBe("number");
  });

  it("binding 面：usage 快照（totalTokens/turns/round/endedAt）merge 进存量 binding", async () => {
    const store = newStore();
    const rec = runningRecord();
    rec.totalTokens = 4200;
    rec.turnCount = 7;
    rec.roundIndex = 3;
    rec.endedAt = undefined;
    seedBinding(rec.sessionFile!);
    await store.register(rec);
    store.settleSession(rec, "gc");
    const binding = readRecordBinding(rec.sessionFile!);
    expect(binding?.totalTokens).toBe(4200);
    expect(binding?.turns).toBe(7);
    expect(binding?.round).toBe(3);
    expect(binding?.agent).toBe("general-purpose"); // 身份域不丢
  });

  it("binding 面：存量 binding 缺失时造全载荷（[U7] merge-or-create——统计基准不因回填点写失败而永久丢失）", async () => {
    const store = newStore();
    const rec = runningRecord();
    rec.totalTokens = 900;
    rec.turnCount = 4;
    rec.roundIndex = 2;
    await store.register(rec);
    store.settleSession(rec, "gc");
    // spawn 回填点 binding 写失败（best-effort）的窗口下，settle 写点承担创建路径——
    // 身份域取 settle 时点内存 record（齐全非残缺，对齐 markReopened 创建先例）。
    const binding = readRecordBinding(rec.sessionFile!);
    expect(binding).toBeDefined();
    expect(binding?.recordId).toBe("bg-1");
    expect(binding?.agent).toBe("general-purpose");
    expect(binding?.totalTokens).toBe(900);
    expect(binding?.turns).toBe(4);
    expect(binding?.round).toBe(2);
  });

  it("manifest 面：派生视图 legacy running（settle 非终态，session-reader 视角活跃成员）", async () => {
    const store = newStore();
    const rec = runningRecord();
    await store.register(rec);
    store.settleSession(rec, "interrupted");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(manifestDir, "bg-1.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(manifest.status).toBe("running"); // 旧三态下行派生视图（§3.2.8）
    expect(manifest.executionStatus).toBe("idle"); // 内部两态权威词汇
  });

  it(".alive 面：跨回合保留（settle 不释放写权声明，§3.2.4）", async () => {
    const store = newStore();
    const rec = runningRecord();
    await store.register(rec);
    fs.writeFileSync(
      `${rec.sessionFile}.alive`,
      JSON.stringify({ pid: process.pid, id: "bg-1", startedAt: Date.now() }),
      "utf-8",
    );
    store.settleSession(rec, "gc");
    expect(fs.existsSync(`${rec.sessionFile}.alive`)).toBe(true);
  });

  it("无 sessionFile 锚：内存侧照常收尾，.state/binding 面跳过（warn 不抛）", async () => {
    const store = newStore();
    const rec = runningRecord();
    (rec as { sessionFile?: string }).sessionFile = undefined;
    await store.register(rec);
    expect(store.settleSession(rec, "gc")).toBe(true);
    expect(rec.executionPhase).toBe("idle");
  });
});

// ── ③ markReopened 副作用矩阵（reopen 降级 + epoch 防撞）─────────────────────

describe("markReopened 副作用矩阵（带历史重开）", () => {
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-state-machine-"));
  sessionsDir = path.join(dir, "sessions");
  manifestDir = path.join(dir, "records");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("内存侧：新 transcriptRef + round 归零 + epoch+1 + stopReason=reopened；残留 lastAbandonedRound 不迁移", async () => {
    const store = newStore();
    const rec = runningRecord();
    rec.roundIndex = 5;
    rec.lastAbandonedRound = { reopenGeneration: 0, round: 4 };
    rec.executionPhase = "idle";
    await store.register(rec);
    const ref: TranscriptRef = { engine: "pi", sessionFile: path.join(sessionsDir, "new.jsonl") };
    expect(store.markReopened(rec, ref)).toBe(true);
    expect(rec.transcriptRef).toEqual(ref);
    expect(rec.roundIndex).toBe(0);
    expect(rec.reopenGeneration).toBe(1);
    expect(rec.stopReason).toBe("reopened");
    expect(rec.lastAbandonedRound).toEqual({ reopenGeneration: 0, round: 4 }); // 跨世代自然失效（判定层承接）
  });

  it("binding 面：pi 锚在新 sessionFile 旁造新 binding（epoch/transcriptRef/round 持久化）", async () => {
    const store = newStore();
    const rec = runningRecord();
    rec.executionPhase = "idle";
    await store.register(rec);
    const newFile = path.join(sessionsDir, "reopened.jsonl");
    store.markReopened(rec, { engine: "pi", sessionFile: newFile });
    const binding = readRecordBinding(newFile);
    expect(binding).toBeDefined();
    expect(binding?.epoch).toBe(1);
    expect(binding?.round).toBe(0);
    expect(binding?.transcriptRef).toEqual({ engine: "pi", sessionFile: newFile });
    expect(binding?.recordId).toBe("bg-1");
  });

  it("zcode 锚：内存侧照常重开，binding 随锚键基底落盘（U6 会话库锚承接）", async () => {
    const store = newStore();
    const rec = runningRecord();
    rec.executionPhase = "idle";
    await store.register(rec);
    // dbPath 对齐真实形态：zcode 锚的 binding 落 `<dbPath>.<sessionId>` 旁（session-db
    // 目录由引擎创建，真实环境恒存在）——binding 写失败会被 markReopened 拒绝（epoch
    // 硬要求），fixture 目录必须真实存在。
    const zcodeDbDir = path.join(dir, "session-db");
    fs.mkdirSync(zcodeDbDir, { recursive: true });
    const dbPath = path.join(zcodeDbDir, "db.sqlite");
    const ref: TranscriptRef = { engine: "zcode", sessionId: "sess-abc", dbPath };
    expect(store.markReopened(rec, ref)).toBe(true);
    expect(rec.reopenGeneration).toBe(1);
    expect(rec.transcriptRef).toEqual(ref);
    expect(readRecordBinding(`${dbPath}.sess-abc`)?.epoch).toBe(1);
  });

  it("binding 写失败（新锚目录不存在）：拒绝重开 + 内存侧回滚（epoch 随 binding 持久化是硬要求，防二次 reopen 击穿）", async () => {
    const store = newStore();
    const rec = runningRecord();
    rec.roundIndex = 3;
    rec.stopReason = "interrupted";
    rec.executionPhase = "idle";
    await store.register(rec);
    // 失败注入：新锚落在不存在的子目录——writeRecordBinding 的 tmp 独占创建 ENOENT
    //（warn 留痕不抛），markReopened 必须拒绝而非吞错续跑。
    const badRef: TranscriptRef = {
      engine: "pi",
      sessionFile: path.join(sessionsDir, "no-such-dir", "reopened.jsonl"),
    };
    expect(store.markReopened(rec, badRef)).toBe(false);
    // 内存侧逐字段还原（record 保持重开前 idle 形态——拒绝情形不留半重开状态）
    expect(rec.transcriptRef).toBeUndefined();
    expect(rec.roundIndex).toBe(3);
    expect(rec.reopenGeneration).toBeUndefined();
    expect(rec.stopReason).toBe("interrupted");
    expect(rec.executionPhase).toBe("idle");
    // 拒绝后 record 可重试：合法新锚重开成功（epoch 从重开前基线推进）
    const goodRef: TranscriptRef = { engine: "pi", sessionFile: path.join(sessionsDir, "reopened.jsonl") };
    expect(store.markReopened(rec, goodRef)).toBe(true);
    expect(rec.reopenGeneration).toBe(1);
    expect(readRecordBinding(goodRef.sessionFile!)?.epoch).toBe(1);
  });
});

// ── ④ epoch 递增（reopen 防撞：跨重启单调依赖 binding 持久化）────────────────

describe("epoch 递增（reopen 防撞）", () => {
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-state-machine-"));
  sessionsDir = path.join(dir, "sessions");
  manifestDir = path.join(dir, "records");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("连续 reopen 单调递增（0 → 1 → 2）；常态 undefined 与 0 同义", async () => {
    const store = newStore();
    const rec = runningRecord();
    rec.executionPhase = "idle";
    await store.register(rec);
    expect(rec.reopenGeneration ?? 0).toBe(0);

    const fileA = path.join(sessionsDir, "gen-a.jsonl");
    const fileB = path.join(sessionsDir, "gen-b.jsonl");
    store.markReopened(rec, { engine: "pi", sessionFile: fileA });
    expect(rec.reopenGeneration).toBe(1);
    rec.executionPhase = "idle";
    store.markReopened(rec, { engine: "pi", sessionFile: fileB });
    expect(rec.reopenGeneration).toBe(2);
    // 跨重启恢复：新锚旁 binding 携带 epoch，读侧可复原单调计数
    expect(readRecordBinding(fileB)?.epoch).toBe(2);
  });

  it("从 binding 恢复的 epoch 继续递增（跨进程防撞链封住）", async () => {
    const rec = runningRecord();
    rec.executionPhase = "idle";
    const store = newStore();
    await store.register(rec);
    const fileA = path.join(sessionsDir, "gen-a.jsonl");
    store.markReopened(rec, { engine: "pi", sessionFile: fileA });
    // 模拟跨重启：新 store 实例 + record 从 binding 重建（epoch 读回）
    const restored = readRecordBinding(fileA)?.epoch ?? 0;
    const rec2 = runningRecord();
    rec2.reopenGeneration = restored;
    rec2.executionPhase = "idle";
    const store2 = newStore();
    await store2.register(rec2);
    store2.markReopened(rec2, { engine: "pi", sessionFile: path.join(sessionsDir, "gen-b.jsonl") });
    expect(rec2.reopenGeneration).toBe(2); // 不被二次 reopen 击穿（丢 epoch 会撞回 1）
  });
});

// ── ⑤ settleOut 副作用矩阵（写权声明 + 收尾写入 journal 记录写侧）──────────

describe("settleOut 副作用矩阵", () => {
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-state-machine-"));
  sessionsDir = path.join(dir, "sessions");
  manifestDir = path.join(dir, "records");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("settleOut：.alive release（release 出口①）+ entry 上报 + worktreeHandle 清句（占用位不动）", async () => {
    const store = newStore();
    const rec = runningRecord();
    await store.register(rec);
    fs.writeFileSync(
      `${rec.sessionFile}.alive`,
      JSON.stringify({ pid: process.pid, id: "bg-1", startedAt: Date.now() }),
      "utf-8",
    );
    expect(store.settleOut(rec)).toBe(true);
    expect(fs.existsSync(`${rec.sessionFile}.alive`)).toBe(false);
    expect(store.getMutable("bg-1")).toBe(rec); // 收尾 ≠ 内存回收（占用位不动）
  });

  it("settleOut 幂等：重复 close / dispose 重复调用无害（release 静默，恒 true）", async () => {
    const store = newStore();
    const rec = runningRecord();
    await store.register(rec);
    store.settleOut(rec);
    expect(store.settleOut(rec)).toBe(true);
    expect(fs.existsSync(`${rec.sessionFile}.alive`)).toBe(false);
    expect(store.getMutable("bg-1")).toBe(rec);
  });
});

// ══════ 来源: permanent-session-types.test.ts ══════

// src/execution/__tests__/permanent-session-types.test.ts
//
// [u-foundation / 永久会话模型] 新领域词汇的最小单测（设计
// subagent-permanent-session-model.md §3.2.1-§3.2.7；类型与骨架先行，填肉归
// U2-U7）。锁定范围：
//   ① TranscriptRef 判别联合收窄守卫（isPi/isZcodeTranscriptRef 运行时判别 +
//      类型穷尽——else 分支不可达构造性验证）；
//   ② SubagentStopReason 枚举完整性（旧 7 值 + 4 新展示值 = 11 无重复；outcome 词
//      completed/failed 不得混入——词表混淆回归锚）；
//   ③ RecordBinding 新字段（epoch/transcriptRef/lastAbandonedRound）持久化
//      往返保真 + 损坏载荷守卫归一 + 存量 binding 零迁移；
//   ④ SubagentSession 新字段可选性（构造零破坏：缺省 undefined + 可选赋值）；
//   ⑤ store 新收口原语骨架 throw not implemented（生产路径禁调的编程错误信号）。
//
// fixture 一律 mkdtempSync 自建自删（tmpdir），不触碰真实数据目录。

// [teardown 竞态修复] 被测链传递性 logger 输出经 console 落 stderr——同步用例的刷写落在
// 文件结束的 teardown 窗口，与 worker rpc 关闭竞态 → vitest EnvironmentTeardownError
// （onUserConsoleLog pending）→ run 退出码 1。本文件对 logger 零断言依赖，mock 静默
// （rebuild-indexes.test.ts 同款先例）。
// ── fixture ──────────────────────────────────────────────────────────────────

let psDir: string;



/** 最小合法 binding（v1 身份域齐全，无新字段——存量形态）。 */
function baseBinding(): RecordBinding {
  return {
    v: 1,
    recordId: "bg-1",
    depth: 0,
    agent: "general-purpose",
    task: "do things",
    slug: "do-things",
    mode: "background",
    startedAt: 1,
    model: "test/model",
    worktree: false,
  };
}

/** 最小合法 record（createSubagentSession 现状形态，不带新字段）。 */
function baseRecord() {
  return createSubagentSession("bg-1", {
    agent: "general-purpose",
    model: "test/model",
    mode: "background",
    taskPrompt: "do things",
    slug: "do-things",
    startedAt: 1,
  });
}

// ── ① TranscriptRef 判别联合 ─────────────────────────────────────────────────

describe("TranscriptRef 判别联合收窄守卫", () => {
beforeEach(() => {
  psDir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-types-"));
});
afterEach(() => {
  fs.rmSync(psDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  const piRef: TranscriptRef = { engine: "pi", sessionFile: "2026-09-13-a.jsonl" };
  const zcodeRef: TranscriptRef = {
    engine: "zcode",
    sessionId: "sess-abc",
    dbPath: "/data/engines/zcode/session-db/db.sqlite",
  };

  it("两锚经守卫收窄后各只暴露引擎专有字段（类型穷尽 + 运行时判别）", () => {
    for (const ref of [piRef, zcodeRef]) {
      if (isPiTranscriptRef(ref)) {
        // 收窄后 sessionFile 可达（TS 层验证）；zcode 专有字段在窄类型上不存在。
        expect(ref.engine).toBe("pi");
        expect(typeof ref.sessionFile).toBe("string");
        expect(ref.sessionFile).toBe("2026-09-13-a.jsonl");
      } else if (isZcodeTranscriptRef(ref)) {
        expect(ref.engine).toBe("zcode");
        expect(typeof ref.sessionId).toBe("string");
        expect(typeof ref.dbPath).toBe("string");
      } else {
        // 联合穷尽：两守卫覆盖全部成员，此分支不可达（收窄守卫完备性的构造性验证）。
        throw new Error("unreachable: TranscriptRef union not exhausted by guards");
      }
    }
  });

  it("守卫交叉判别互斥（pi 锚不为 zcode，反之亦然）", () => {
    expect(isPiTranscriptRef(piRef)).toBe(true);
    expect(isZcodeTranscriptRef(piRef)).toBe(false);
    expect(isPiTranscriptRef(zcodeRef)).toBe(false);
    expect(isZcodeTranscriptRef(zcodeRef)).toBe(true);
  });
});

// ── ② SubagentStopReason 枚举完整性 ──────────────────────────────────────────────────

describe("SubagentStopReason 枚举完整性", () => {
beforeEach(() => {
  psDir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-types-"));
});
afterEach(() => {
  fs.rmSync(psDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("全枚举 = 旧 SubagentClosedReason 7 值（6 写值 + disconnected 读侧兜底）+ 4 新展示值 + 3 引擎原值 + 2 迁移期旧值，共 16 无重复", () => {
    // [subagent-observability §3.3.3] 回合落定事实化：引擎原值 stop/error/aborted 入
    // 词表（回合结束写入值域），completed/failed 降为迁移期旧值（历史帧解析放行，
    // 迁移完删旧值）。枚举完整性锚已迁 execution/domain/__tests__/record-types.test.ts
    // （词表文件同位）；本用例保留值数防线。
    expect([...STOP_REASONS]).toHaveLength(16);
    // 无重复（重复成员会撑长度 + 稀释枚举语义）。
    expect(new Set(STOP_REASONS).size).toBe(STOP_REASONS.length);
    for (const reason of [
      "parent-shutdown",
      "parent-fork",
      "parent-new",
      "user-close",
      "cancelled",
      "gc",
      "disconnected",
      ...NEW_STOP_REASONS,
      ...ROUND_TERMINAL_STOP_REASONS,
      "completed",
      "failed",
    ] as const) {
      expect(STOP_REASONS).toContain(reason);
    }
  });

  it("NEW_STOP_REASONS 恰为 4 个新展示值", () => {
    expect([...NEW_STOP_REASONS]).toEqual([
      "interrupted",
      "interrupted-by-restart",
      "interrupted-by-parent",
      "reopened",
    ]);
  });

  it("ROUND_TERMINAL_STOP_REASONS 恰为 3 个引擎原值（[subagent-observability §3.3.3] 回合落定事实化——停因只存引擎事实）", () => {
    expect([...ROUND_TERMINAL_STOP_REASONS]).toEqual(["stop", "error", "aborted"]);
  });

  it("isValidStopReason：合法成员（含迁移期旧值 completed/failed——历史帧解析放行）放行；垃圾值拒绝", () => {
    for (const reason of STOP_REASONS) {
      expect(isValidStopReason(reason)).toBe(true);
    }
    // [A-lite 裁决翻转 → subagent-observability 迁移期] completed/failed 曾是正常回合结束
    // 展示位；回合落定事实化后为迁移期旧值（写侧产出随 u3 接线退役），历史帧解析词表
    // 保留放行——迁移完删旧值（§3.4）时本断言随成员一并删除。
    expect(isValidStopReason("completed")).toBe(true);
    expect(isValidStopReason("failed")).toBe(true);
    expect(isValidStopReason("bogus")).toBe(false);
    expect(isValidStopReason(undefined)).toBe(false);
  });
});

// ── 新词汇类型面（值域编译锚） ────────────────────────────────────────────────

describe("新词汇类型面值域", () => {
beforeEach(() => {
  psDir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-types-"));
});
afterEach(() => {
  fs.rmSync(psDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("SubagentEpoch 值域", () => {
    const epoch: SubagentEpoch = 0;
    expect(epoch).toBe(0);
  });
});

// ── ③ RecordBinding 新字段持久化 ────────────────────────────────────────────

describe("RecordBinding 新字段（epoch / transcriptRef / lastAbandonedRound）", () => {
beforeEach(() => {
  psDir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-types-"));
});
afterEach(() => {
  fs.rmSync(psDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("经 writeRecordBinding → readRecordBinding 往返保真", () => {
    const sessionFile = path.join(psDir, "sess.jsonl");
    fs.writeFileSync(sessionFile, "{}\n", "utf-8");
    writeRecordBinding(sessionFile, {
      ...baseBinding(),
      epoch: 3,
      transcriptRef: { engine: "zcode", sessionId: "sess-abc", dbPath: "/x/db.sqlite" },
      lastAbandonedRound: { epoch: 2, round: 5 },
    });

    const read = readRecordBinding(sessionFile);
    expect(read).toBeDefined();
    expect(read?.epoch).toBe(3);
    expect(read?.transcriptRef).toEqual({
      engine: "zcode",
      sessionId: "sess-abc",
      dbPath: "/x/db.sqlite",
    });
    expect(read?.lastAbandonedRound).toEqual({ epoch: 2, round: 5 });
  });

  it("lastAbandonedRound: null 往返保留（null 与 undefined 同义 = 无标记）", () => {
    const sessionFile = path.join(psDir, "sess.jsonl");
    fs.writeFileSync(sessionFile, "{}\n", "utf-8");
    writeRecordBinding(sessionFile, { ...baseBinding(), lastAbandonedRound: null });

    expect(readRecordBinding(sessionFile)?.lastAbandonedRound).toBeNull();
  });

  it("损坏载荷守卫归一：非 number epoch / 未知 engine / 缺字段标记 → undefined", () => {
    const sessionFile = path.join(psDir, "sess.jsonl");
    fs.writeFileSync(sessionFile, "{}\n", "utf-8");
    fs.writeFileSync(
      `${sessionFile}.record-binding`,
      JSON.stringify({
        ...baseBinding(),
        epoch: "3",
        transcriptRef: { engine: "anthropic", sessionFile: "x.jsonl" },
        lastAbandonedRound: { epoch: 1 }, // 缺 round
      }),
      "utf-8",
    );

    const read = readRecordBinding(sessionFile);
    expect(read).toBeDefined();
    expect(read?.epoch).toBeUndefined();
    expect(read?.transcriptRef).toBeUndefined();
    expect(read?.lastAbandonedRound).toBeUndefined();
  });

  it("存量 binding（无新字段）读取零迁移：三字段均 undefined，身份域不受影响", () => {
    const sessionFile = path.join(psDir, "sess.jsonl");
    fs.writeFileSync(sessionFile, "{}\n", "utf-8");
    writeRecordBinding(sessionFile, baseBinding());

    const read = readRecordBinding(sessionFile);
    expect(read?.recordId).toBe("bg-1");
    expect(read?.epoch).toBeUndefined();
    expect(read?.transcriptRef).toBeUndefined();
    expect(read?.lastAbandonedRound).toBeUndefined();
  });
});

// ── ④ SubagentSession 新字段可选性 ──────────────────────────────────────────

describe("SubagentSession 新字段可选性（构造零破坏）", () => {
beforeEach(() => {
  psDir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-types-"));
});
afterEach(() => {
  fs.rmSync(psDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("createSubagentSession 不传新字段时四字段均 undefined（旧词汇零迁移）", () => {
    const rec = baseRecord();
    expect(rec.stopReason).toBeUndefined();
    expect(rec.reopenGeneration).toBeUndefined();
    expect(rec.lastAbandonedRound).toBeUndefined();
    expect(rec.transcriptRef).toBeUndefined();
  });

  it("四字段可选赋值（类型层验证：U2 写点就绪）", () => {
    const rec = baseRecord();
    rec.stopReason = "interrupted-by-parent";
    rec.reopenGeneration = 1;
    rec.lastAbandonedRound = { reopenGeneration: 0, round: 3 };
    rec.transcriptRef = { engine: "pi", sessionFile: "a.jsonl" };

    expect(rec.stopReason).toBe("interrupted-by-parent");
    expect(rec.reopenGeneration).toBe(1);
    expect(rec.lastAbandonedRound).toEqual({ reopenGeneration: 0, round: 3 });
    expect(rec.transcriptRef).toEqual({ engine: "pi", sessionFile: "a.jsonl" });
  });
});

// ── ⑤ store 新收口原语（U2 已实装，冒烟）────────────────────────────────────
// 详细行为矩阵（CAS 语义 / 原语副作用面 / epoch 递增）见
// permanent-session-state-machine.test.ts；此处仅锁定「骨架已填肉、可调用」。

describe("store 新收口原语（U2 实装冒烟）", () => {
beforeEach(() => {
  psDir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-types-"));
});
afterEach(() => {
  fs.rmSync(psDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("settleSession：running record 收口为 idle + stopReason（骨架 throw 已移除）", async () => {
    const store = new SubagentRecordStore(() => path.join(psDir, "sessions"));
    const rec = baseRecord();
    await store.register(rec);

    expect(store.settleSession(rec, "interrupted")).toBe(true);
    expect(rec.executionPhase).toBe("idle");
    expect(rec.stopReason).toBe("interrupted");
  });
});

}

// ══════ 来源: src/execution/__tests__/permanent-session-stats-baseline.test.ts ══════

// src/execution/__tests__/permanent-session-stats-baseline.test.ts
//
// [round5-g 合并产物] 吸收同域姊妹件（永久会话 record 域）：
// permanent-session-legacy-compat.test.ts（存量形态兼容读取）。logger 桩同款去重。
//
// [U7 / 永久会话模型 §3.2.7] 统计口径单基准验收：事件流折叠为基准（[② 读侧换源]，
// 原 binding 快照读侧已退场）+ 内存增量覆盖 + revive/重启恢复（设计
// subagent-permanent-session-model.md §3.2.7 统计行与 round 基线行；impl-plan §2 U7
// 行验落定款「revive 前回合统计保留 + 跨重启恢复」）。
//
// 四组验收侧：
//   ① revive 前回合统计保留：事件流落定播种 → 新 store 实例 light 重建水合
//      （turns/tokens/round）→ markResurrected 基线水合 → 新回合增量在基线上累加
//      （跨回合连续；设计原文的 roundBaseTurnIndex 字段已随 H1 U6 / D7 ③ 退役，
//      等价实现 = 折叠落定 turns 水合 record.turnCount——回合 N 的 turn 基点 = 事件
//      流承载的累计值，不每回合从零）；
//   ② 跨重启恢复 + 内存增量衔接无跳变：内存终值 == settle 落定事件 == 新 store
//      重建值（settle 写点的 binding 快照仍在——写侧不变，读侧已换源折叠）；
//   ③ zcode 锚 settle 快照收编（U6-D2 交接）+ 重启锚恢复（B-restart store 面）：
//      锚键 binding 落盘 → entry 源可见 + 锚派生 → markResurrected zcode 分派
//      （acquire 键 + foreign 探针 + 折叠水合）→ markReopened/settleOut 锚分派；
//   ④ 归零覆盖回归（GUI 快修批次⑤根因）：冷复活后 register 的 entry 派生视图携带
//      水合值，不再以归零 entry last-writer-wins 覆盖磁盘原值。
//
// fixture 一律 mkdtempSync(tmpdir) 自建自删，不触碰真实数据目录。
// 合并注记：来源文件级 mkdtemp hook（dir/sessionsDir/manifestDir）按服务面下沉进 U7
// 五 describe；两个 U8 describe 自带 describe 级同名局部变量（遮蔽区块级），文件级
// hook 对其为惰性 churn，不下沉（可观察行为零影响）。
{
// ── fixture ──────────────────────────────────────────────────────────────────

let dir: string;
let sessionsDir: string;
let manifestDir: string;



function newStore(pi?: { appendEntry?: (customType: string, data: unknown) => void }): SubagentRecordStore {
  return new SubagentRecordStore(() => sessionsDir, undefined, pi ?? null, () => manifestDir);
}

/** pi 锚 record（running 形态，sessionFile 指向磁盘已存在的子文件）。 */
function piRecord(id: string, sessionFile: string, over: Partial<SubagentSession> = {}): SubagentSession {
  const rec = createSubagentSession(id, {
    agent: "general-purpose",
    model: "test/model",
    mode: "background",
    taskPrompt: "do things",
    slug: "do-things",
    startedAt: 1,
    rootSessionId: "root-1",
  });
  (rec as { sessionFile?: string }).sessionFile = sessionFile;
  return Object.assign(rec, over) as SubagentSession;
}

/** 最小合法子 session 文件（session header + subagent-identity entry）。 */
function writeIdentityChild(file: string, id: string): void {
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: "sess-uuid",
    timestamp: new Date(1).toISOString(),
    cwd: "/tmp",
  });
  const identity = JSON.stringify({
    type: "custom",
    id: "e1",
    parentId: null,
    timestamp: new Date(1).toISOString(),
    customType: "subagent-identity",
    data: { id, agent: "general-purpose", mode: "background", task: "do things", startedAt: 1, rootSessionId: "root-1" },
  });
  fs.writeFileSync(file, `${header}\n${identity}\n`, "utf-8");
}

/** 主 session 文件写一条 subagent-record entry（entry 源的磁盘供给形态）。 */
function appendRecordEntryLine(mainSessionFile: string, data: unknown): void {
  const line = JSON.stringify({
    type: "custom",
    id: `e-${Math.random().toString(36).slice(2, 8)}`,
    parentId: null,
    timestamp: new Date().toISOString(),
    customType: "subagent-record",
    data,
  });
  fs.appendFileSync(mainSessionFile, `${line}\n`, "utf-8");
}

/** zcode 锚 record（engineHandle.sessionRef 单源形态——transcriptAnchorOf 派生链）。 */
function zcodeRecord(id: string, dbPath: string, sessionId: string, over: Partial<SubagentSession> = {}): SubagentSession {
  const rec = createSubagentSession(id, {
    agent: "general-purpose",
    model: "test/model",
    mode: "background",
    taskPrompt: "do zcode things",
    slug: "zcode-things",
    startedAt: 1,
    rootSessionId: "root-1",
    engine: "zcode",
  });
  rec.engineHandle = { sessionRef: { sessionId, dbPath }, poolKey: "shared" };
  return Object.assign(rec, over) as SubagentSession;
}

// ── ① revive 前回合统计保留（事件流折叠基准 + 跨回合连续）──────────────────

describe("U7① revive 前回合统计保留（事件流折叠基准）", () => {
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-stats-baseline-"));
  sessionsDir = path.join(dir, "sessions");
  manifestDir = path.join(dir, "records");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("事件流回合落定播种 → 新 store 实例 light 重建水合 turns/tokens/round/endedAt（identity 基底同样派生）", () => {
    const child = path.join(sessionsDir, "child.jsonl");
    writeIdentityChild(child, "bg-1");
    // 宿主 A 的回合落定（事件流播种：created → round-started(3) → round-idle 快照）。
    seedTerminalRecord(manifestDir, {
      id: "bg-1",
      startedAt: 1,
      stopReason: "completed",
      rootSessionId: "root-1",
      idleRound: { round: 3, ts: 999, turns: 7, totalTokens: 4200 },
      epoch: 1,
    });

    // 重启：新 store 实例（fileCache 空、内存空）——buildRecord light 水合。
    const store2 = newStore();
    const found = store2.collectRecords(10, "all").find((r) => r.id === "bg-1");
    expect(found).toBeDefined();
    expect(found?.turns).toBe(7);
    expect(found?.totalTokens).toBe(4200);
    expect(found?.round).toBe(3);
    expect(found?.endedAt).toBe(999);
    expect(found?.status).toBe("idle"); // 重建单规则（§3.2.4）不受统计派生视图影响
  });

  it("markResurrected 水合基线 → 新回合增量在基线上累加（round N 的 turn 基点 = 事件流累计值）", () => {
    const child = path.join(sessionsDir, "child.jsonl");
    writeIdentityChild(child, "bg-1");
    // 事件流播种：created → bound(epoch 1) → round-started(3) → round-idle
    //（回合统计快照 + 放弃回合标记——收编与 revive 水合的折叠源）。
    seedTerminalRecord(manifestDir, {
      id: "bg-1",
      startedAt: 1,
      stopReason: "completed",
      rootSessionId: "root-1",
      boundSessionFile: child,
      idleRound: {
        round: 3,
        ts: 900,
        turns: 7,
        totalTokens: 4200,
        lastAbandonedRound: { reopenGeneration: 1, round: 2 },
      },
      epoch: 1,
    });

    const store2 = newStore();
    // 冷查重建链的最小等价形态（resurrectColdRecord 的 store 面契约边界）：
    // createSubagentSession 归零基线 + sessionFile/round 水合（cold-lookup 职责）。
    const rec = piRecord("bg-1", child);
    rec.roundIndex = 3;
    store2.markResurrected(rec, true);

    // [U7] 统计基线水合：turns/tokens/round/epoch/放弃回合标记从折叠恢复，
    // 不随 createSubagentSession 归零。
    expect(rec.turnCount).toBe(7);
    expect(rec.totalTokens).toBe(4200);
    expect(rec.roundIndex).toBe(3);
    expect(rec.reopenGeneration).toBe(1);
    expect(rec.lastAbandonedRound).toEqual({ reopenGeneration: 1, round: 2 });
    expect(rec.executionPhase).toBe("running"); // resurrectClosed 翻回

    // 新回合增量在基线上累加（updateFromEvent 唯一更新点）：turn_end 后 turnCount =
    // 基线 7 + 1，不每回合从零。
    updateFromEvent(rec, { type: "turn_end" });
    updateFromEvent(rec, {
      type: "message_end",
      usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
    });
    expect(rec.turnCount).toBe(8);
    expect(rec.totalTokens).toBe(4230);
  });

  it("无事件流（无落定事件）→ light 统计保持缺省 0（不误派生视图）", () => {
    const child = path.join(sessionsDir, "child.jsonl");
    writeIdentityChild(child, "bg-2");
    const store = newStore();
    const found = store.collectRecords(10, "all").find((r) => r.id === "bg-2");
    expect(found).toBeDefined();
    expect(found?.turns).toBe(0);
    expect(found?.totalTokens).toBe(0);
    expect(found?.round).toBeUndefined();
  });
});

// ── ①b 冷复活回合落定事实与 lastError 恢复（subagent-observability §3.3.6/§3.3.5）──
//
// 设计 §3.3.6「list 条目带 lastError（复活后旧失败回合仍可见）」的持久化半边：
// lastRound/lastError 经 hydrateReviveBaseline 从事件流折叠恢复——重启 → revive →
// recordToSubagent 直读可见，不停在新进程缺省 undefined。

describe("U7①b 冷复活回合落定事实与 lastError 恢复（§3.3.6/§3.3.5）", () => {
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-stats-baseline-"));
  sessionsDir = path.join(dir, "sessions");
  manifestDir = path.join(dir, "records");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  /** 播种 created 帧身份域（createSubagentSession fixture 同款缺省）。 */
  async function seedCreated(stream: ReturnType<typeof createRecordEventStream>, id: string): Promise<void> {
    await stream.append(id, {
      type: "record-created",
      ts: 1,
      id,
      agent: "worker",
      task: "t",
      slug: "s",
      origin: "tool",
      rootSessionId: "root-1",
      depth: 0,
      mode: "background",
      startedAt: 1,
    });
  }

  it("失败回合落定播种 → markResurrected 水合 lastRound/lastError → recordToSubagent 直读可见", async () => {
    const child = path.join(sessionsDir, "child.jsonl");
    writeIdentityChild(child, "bg-facts");
    const stream = createRecordEventStream(() => manifestDir);
    await seedCreated(stream, "bg-facts");
    await stream.append("bg-facts", {
      type: "record-bound",
      ts: 1,
      sessionFile: child,
      engine: "pi",
      engineHandle: { sessionRef: { sessionFile: child }, poolKey: "shared" },
      epoch: 0,
    });
    await stream.append("bg-facts", { type: "record-execution-started", ts: 2, round: 0, epoch: 0 });
    await stream.append("bg-facts", {
      type: "record-execution-idle",
      ts: 900,
      round: 1,
      stopReason: "failed",
      engineStopReason: "error",
      failure: {
        class: "provider",
        kind: "rate_limited",
        retryable: "conditional",
        retryAfterMs: 1_320_000,
        raw: "429: tier_limit_exceeded",
      },
      turns: 7,
      totalTokens: 4200,
      error: "429: tier_limit_exceeded",
    });

    const store2 = newStore();
    const rec = piRecord("bg-facts", child); // createSubagentSession 归零基线
    expect(rec.lastRound).toBeUndefined();
    expect(rec.lastError).toBeUndefined();
    store2.markResurrected(rec, true);

    // 回合落定事实 + lastError 恢复（fold 单源——水合后内存读侧权威源在场）。
    expect(rec.lastRound).toMatchObject({
      engineStopReason: "error",
      failure: { kind: "rate_limited", retryable: "conditional" },
    });
    expect(rec.lastError).toBe("429: tier_limit_exceeded");
    // 派生视图直读（list 消费链的输入形态——recordToSubagent 透传）。
    const view = recordToSubagent(rec);
    expect(view.lastRound).toMatchObject({ engineStopReason: "error" });
    expect(view.lastError).toBe("429: tier_limit_exceeded");
  });

  it("成功落定（旧帧无事实字段形态）→ lastError 不伪造、lastRound 只恢复帧上事实（落定回合数）、统计水合照常", async () => {
    const child = path.join(sessionsDir, "child.jsonl");
    writeIdentityChild(child, "bg-ok-facts");
    const stream = createRecordEventStream(() => manifestDir);
    await seedCreated(stream, "bg-ok-facts");
    await stream.append("bg-ok-facts", { type: "record-execution-started", ts: 2, round: 0, epoch: 0 });
    await stream.append("bg-ok-facts", {
      type: "record-execution-idle",
      ts: 900,
      round: 1,
      stopReason: "completed",
      turns: 3,
      totalTokens: 120,
    });

    const store2 = newStore();
    const rec = piRecord("bg-ok-facts", child);
    store2.markResurrected(rec, true);

    // 旧帧无引擎事实字段（迁移期回落帧形态）→ lastRound 不伪造事实（无停因/失败
    // 分类等键），只恢复帧上承载的落定回合数（F1-46：turns 是落定帧事实，水合与写侧
    // roundFactsOf 同判据透传）；lastError 不伪造（无失败事实）；统计维度水合不受影响。
    expect(rec.lastRound).toEqual({ turns: 3 });
    expect(rec.lastError).toBeUndefined();
    expect(rec.turnCount).toBe(3);
    expect(rec.roundIndex).toBe(1);
  });
});

// ── ② 跨重启恢复 + 内存增量衔接无跳变 ────────────────────────────────

describe("U7② 跨重启恢复（内存终值 == settle 落定事件 == 重建值）", () => {
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-stats-baseline-"));
  sessionsDir = path.join(dir, "sessions");
  manifestDir = path.join(dir, "records");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("内存增量累加 → settle 落落定 → 新 store 重建值逐字段一致（衔接无跳变）", async () => {
    const child = path.join(sessionsDir, "child.jsonl");
    writeIdentityChild(child, "bg-1");

    // 宿主 A：内存 running record 增量累加（updateFromEvent 唯一更新点）。
    const storeA = newStore();
    const rec = piRecord("bg-1", child);
    await storeA.register(rec);
    updateFromEvent(rec, { type: "turn_end" });
    updateFromEvent(rec, {
      type: "message_end",
      usage: { input: 100, output: 200, cacheRead: 0, cacheWrite: 0 },
    });
    updateFromEvent(rec, { type: "turn_end" });
    rec.roundIndex = 1;
    // 回合开始写入 journal 记录（round-started 帧携带 round=1——[② 读侧换源] 后重建 round 的折叠源）。
    storeA.startRound("bg-1");
    expect(storeA.settleSession(rec, "gc")).toBe(true);
    const memTurns = rec.turnCount;
    const memTokens = rec.totalTokens;
    expect(memTurns).toBe(2);
    expect(memTokens).toBe(300);

    // settle 快照（binding 写侧——写侧不变）== 内存终值。
    const binding = readRecordBinding(child);
    expect(binding?.turns).toBe(memTurns);
    expect(binding?.totalTokens).toBe(memTokens);
    expect(binding?.round).toBe(1);

    // 重启：新 store 重建值 == 内存终值（active 以内存为准，idle/重启后以折叠落定
    // 为准，两者衔接无跳变）。
    const storeB = newStore();
    const found = storeB.collectRecords(10, "all").find((r) => r.id === "bg-1");
    expect(found?.turns).toBe(memTurns);
    expect(found?.totalTokens).toBe(memTokens);
    expect(found?.round).toBe(1);
  });
});

// ── ③ zcode 锚 settle 快照收编 + 重启锚恢复（B-restart store 面）──────────────

describe("U7③ zcode 锚 settle 快照与重启恢复", () => {
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-stats-baseline-"));
  sessionsDir = path.join(dir, "sessions");
  manifestDir = path.join(dir, "records");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("settleSession（zcode 锚）：锚键 binding 落盘（epoch/统计终值/transcriptRef），无 .state 面（无文件锚）", async () => {
    const dbPath = path.join(dir, "db.sqlite");
    const store = newStore();
    const rec = zcodeRecord("zc-1", dbPath, "s-1", { roundIndex: 2 });
    rec.turnCount = 6;
    rec.totalTokens = 800;
    rec.reopenGeneration = 1;
    await store.register(rec);
    expect(store.settleSession(rec, "gc")).toBe(true);

    // 锚键 = `<dbPath>.<sessionId>` + .record-binding（zcodeAnchorBasePath）。
    const base = zcodeAnchorBasePath({ sessionId: "s-1", dbPath });
    const binding = readRecordBinding(base);
    expect(binding).toBeDefined();
    expect(binding?.recordId).toBe("zc-1");
    expect(binding?.turns).toBe(6);
    expect(binding?.totalTokens).toBe(800);
    expect(binding?.round).toBe(2);
    expect(binding?.epoch).toBe(1);
    expect(binding?.transcriptRef).toEqual({ engine: "zcode", sessionId: "s-1", dbPath });
    // .state / pi binding 面 zero（无子 session 文件锚）。
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".state"))).toEqual([]);
  });

  it("重启：主 session entry（engine zcode + engineHandle.sessionRef）→ entry 源可见 + 锚派生 + 统计恢复", async () => {
    const dbPath = path.join(dir, "db.sqlite");
    // 宿主 A settle（锚键 binding 落盘）。
    const storeA = newStore();
    const rec = zcodeRecord("zc-1", dbPath, "s-1", { roundIndex: 2 });
    rec.turnCount = 6;
    rec.totalTokens = 800;
    rec.reopenGeneration = 1;
    await storeA.register(rec);
    storeA.settleSession(rec, "gc");

    // 主 session entry 族（v2 派生视图：注册 + 终态两条款——settle 条目承载统计/引擎锚；
    // v1 全量快照形态已随兼容层删除）。
    const mainSessionFile = path.join(dir, "main-session.jsonl");
    const settled: SubagentRecordView = {
      id: "zc-1",
      agent: "general-purpose",
      task: "do zcode things",
      slug: "zcode-things",
      status: "idle",
      stopReason: "gc",
      mode: "background",
      startedAt: 1,
      rootSessionId: "root-1",
      parentRecordId: undefined,
      depth: 0,
      endedAt: 2,
      turns: 6,
      totalTokens: 800,
      model: "test/model",
      thinkingLevel: undefined,
      eventLog: [],
      displayItems: [],
      engine: "zcode",
      engineHandle: { sessionRef: { sessionId: "s-1", dbPath }, poolKey: "shared" },
    };
    appendRecordEntryLine(mainSessionFile, v2RegisteredEntry(settled));
    appendRecordEntryLine(mainSessionFile, v2SettledEntry(settled));

    // 重启：新 store + initSession 恢复入口（recoverOrphanRecords 记忆 mainSessionFile）。
    const storeB = newStore();
    storeB.recoverOrphanRecords(undefined, mainSessionFile);
    const found = storeB.collectRecords(10, "all").find((r) => r.id === "zc-1");
    expect(found).toBeDefined();
    expect(found?.engine).toBe("zcode");
    expect(found?.turns).toBe(6);
    expect(found?.totalTokens).toBe(800);
    expect(found?.status).toBe("idle");
    // 锚恢复（cold-lookup 链等价断言）：engineHandle.sessionRef → zcode 锚。
    const anchor = transcriptAnchorOf(found ?? {});
    expect(anchor).toEqual({ engine: "zcode", sessionId: "s-1", dbPath });
  });

  it("markResurrected（zcode 锚）：锚键 acquire + binding 水合（epoch/统计）+ register", async () => {
    const dbPath = path.join(dir, "db.sqlite");
    const storeA = newStore();
    const rec = zcodeRecord("zc-1", dbPath, "s-1", { roundIndex: 2 });
    rec.turnCount = 6;
    rec.totalTokens = 800;
    rec.reopenGeneration = 1;
    await storeA.register(rec);
    storeA.settleSession(rec, "gc");

    const storeB = newStore();
    // 冷查重建链最小等价形态：createSubagentSession 归零 + transcriptRef 水合（transcriptAnchorOf
    // 产物——resurrectColdRecord 职责）。
    const rec2 = zcodeRecord("zc-1", dbPath, "s-1");
    rec2.transcriptRef = { engine: "zcode", sessionId: "s-1", dbPath };
    storeB.markResurrected(rec2, true);

    // 写权声明键 = 锚基底 + .alive（与 pi `${sessionFile}.alive` 同构）。
    expect(fs.existsSync(`${zcodeAnchorBasePath({ sessionId: "s-1", dbPath })}.alive`)).toBe(true);
    // 统计/epoch 基线水合（不再被「no sessionFile anchor」硬拒）。
    expect(rec2.turnCount).toBe(6);
    expect(rec2.totalTokens).toBe(800);
    expect(rec2.reopenGeneration).toBe(1);
    expect(rec2.executionPhase).toBe("running");
    expect(storeB.getMutable("zc-1")).toBe(rec2);
  });

  it("markResurrected（zcode 锚）：异进程持有时 ResurrectDeniedError（acquire 点探针收编）", () => {
    const dbPath = path.join(dir, "db.sqlite");
    const base = zcodeAnchorBasePath({ sessionId: "s-1", dbPath });
    // 预写异宿主声明（pid 1 = launchd，恒活且非 self——findForeignLiveInstance 拦截形态）。
    fs.writeFileSync(`${base}.alive`, `${JSON.stringify({ pid: 1, id: "zc-1", startedAt: 1000 })}\n`, "utf-8");

    const store = newStore();
    const rec = zcodeRecord("zc-1", dbPath, "s-1");
    rec.transcriptRef = { engine: "zcode", sessionId: "s-1", dbPath };
    expect(() => store.markResurrected(rec, true)).toThrow(ResurrectDeniedError);
    expect(() => store.markResurrected(rec, true)).toThrow(/pid 1/);
  });

  it("markReopened（zcode 锚）：新 sessionId 键下 binding 落盘（epoch 单调持久化）", async () => {
    const dbPath = path.join(dir, "db.sqlite");
    const store = newStore();
    const rec = zcodeRecord("zc-1", dbPath, "s-1");
    rec.turnCount = 6;
    rec.totalTokens = 800;
    rec.reopenGeneration = 1;
    await store.register(rec);
    // 旧锚（s-1）先经 settle 落 binding（reopen 前提：锚失效但历史键留存）。
    store.settleSession(rec, "gc");

    const newRef: TranscriptRef = { engine: "zcode", sessionId: "s-2", dbPath };
    expect(store.markReopened(rec, newRef)).toBe(true);
    expect(rec.reopenGeneration).toBe(2);
    expect(rec.transcriptRef).toEqual(newRef);

    const binding = readRecordBinding(zcodeAnchorBasePath({ sessionId: "s-2", dbPath }));
    expect(binding).toBeDefined();
    expect(binding?.epoch).toBe(2);
    expect(binding?.turns).toBe(6);
    expect(binding?.transcriptRef).toEqual(newRef);
    // 旧锚键 binding 保留（历史锚回溯，与 pi 侧旧文件 binding 同族）。
    expect(readRecordBinding(zcodeAnchorBasePath({ sessionId: "s-1", dbPath }))).toBeDefined();
  });

  it("settleOut（zcode 锚）：release 分派（锚键 .alive 删除）", async () => {
    const dbPath = path.join(dir, "db.sqlite");
    const base = zcodeAnchorBasePath({ sessionId: "s-1", dbPath });
    const store = newStore();
    const rec = zcodeRecord("zc-1", dbPath, "s-1");
    rec.transcriptRef = { engine: "zcode", sessionId: "s-1", dbPath };
    await store.register(rec);
    store.markResurrected(rec, false); // 接管形态 acquire（running 候选）
    expect(fs.existsSync(`${base}.alive`)).toBe(true);

    store.settleOut(rec);
    expect(fs.existsSync(`${base}.alive`)).toBe(false);
    expect(rec.executionPhase).toBe("running"); // 收尾写入 journal 记录不动占用位
  });

  it("双锚皆缺（spawn 窗口期）→ markResurrected 维持响亮硬拒（现行语义保留）", () => {
    const store = newStore();
    const rec = createSubagentSession("na-1", {
      agent: "general-purpose",
      model: "test/model",
      mode: "background",
      taskPrompt: "t",
      slug: "t",
      startedAt: 1,
    });
    expect(() => store.markResurrected(rec, true)).toThrow(/no sessionFile anchor/);
  });
});

// ── ④ 归零覆盖回归（GUI 快修批次⑤根因）──────────────────────────────────────

describe("U7④ 归零覆盖回归：冷复活 entry 派生视图不再以归零值覆盖磁盘原值", () => {
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "psm-stats-baseline-"));
  sessionsDir = path.join(dir, "sessions");
  manifestDir = path.join(dir, "records");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  it("settle 落落定 → 冷复活 markResurrected → register 的 entry 派生视图携带水合值", async () => {
    const child = path.join(sessionsDir, "child.jsonl");
    writeIdentityChild(child, "bg-1");

    // 宿主 A：turns=5 / tokens=1500 / round=2 的完整生命周期（事件流 + binding
    // 写侧快照双双落盘）。
    const storeA = newStore();
    const recA = piRecord("bg-1", child);
    recA.roundIndex = 2;
    await storeA.register(recA);
    storeA.startRound("bg-1");
    for (let i = 0; i < 5; i += 1) {
      updateFromEvent(recA, { type: "turn_end" });
      updateFromEvent(recA, {
        type: "message_end",
        usage: { input: 100, output: 200, cacheRead: 0, cacheWrite: 0 },
      });
    }
    expect(storeA.settleSession(recA, "gc")).toBe(true);
    expect(recA.turnCount).toBe(5);
    expect(recA.totalTokens).toBe(1500);

    // 重启：新 store + pi mock 收集 subagent-record entry（register 内置上报）。
    const entries: Array<Record<string, unknown>> = [];
    const storeB = newStore({
      appendEntry: (customType, data) => {
        if (customType === "subagent-record") entries.push(data as Record<string, unknown>);
      },
    });

    // 冷复活链最小等价：createSubagentSession（归零基线）→ markResurrected。
    const rec = piRecord("bg-1", child);
    storeB.markResurrected(rec, true);

    // 回归断言（[W1/D2 停写写点] + 事件流幂等）：冷复活对已注册 record（事件文件
    // 已有 created 帧）零 entry 写——「归零 entry last-writer-wins 覆盖磁盘原值」的
    // 威胁面结构性消失（原 GUI 快修批次⑤；register 的 registered 条目只在事件首写
    // 时落，见 RecordEventsWriteFace.syncCreation 幂等判定）。
    expect(entries).toHaveLength(0);

    // 水合保真的新承载面：内存 record 基线 = 事件流折叠水合值（[② 读侧换源]——
    // settle 落定事件承载统计，后续回合结束 round-idle 事件/条目据此携带正确统计——
    // 覆盖原断言的回归意图）。
    expect(rec.turnCount).toBe(5);
    expect(rec.totalTokens).toBe(1500);
    expect(rec.roundIndex).toBe(2);

    // 磁盘 binding 写侧原值未被覆盖（merge 读侧不变——写侧快照仍在，读侧已换源）。
    expect(readRecordBinding(child)?.turns).toBe(5);
  });
});

// ══════ 来源: permanent-session-legacy-compat.test.ts ══════

// src/execution/__tests__/permanent-session-legacy-compat.test.ts
//
// [U8 / S8] 旧数据只读兼容（设计 §4 S8 行 + §3.2.4 双向兼容 + §3.2.8 session-reader
// 前向兼容铁律）：
//   - 旧格式磁盘组（旧 `.finalized`/`.cancelled` sidecar + v1 binding + 旧 manifest
//     值域 closed/completed/failed/cancelled，无 executionStatus/intent）经新代码读侧
//     投影：恒 idle + stopReason 桥接（finalized→reason / cancelled→interrupted），
//     不炸、不丢 identity；
//   - manifest 双写映射：settleSession 回合之间 idle / settleOut 收口写入记录 → legacy
//     running（[u-arch / §3.4 方案 A] 收起概念删除，可续聊 record = 活跃成员）；
//   - 双写回读：manifest 源按 executionStatus（两态权威词）优先，settle 产物
//     （legacy running + executionStatus idle）读回 idle；
//   - [B-restart manifest 契约] engine/engineHandle 域下行 + manifest 源回读
//     （zcode record 重启可见性兜底锚）。

/** [session-store-layout-inversion] 目录分区键 fixture（过 shared assertPiSessionId 合法性）。 */
const PARTITION_SID = "sid-legacy-compat";

// [teardown 竞态修复] 被测链传递性 logger 输出经 console 落 stderr——同步用例的刷写落在
// 文件结束的 teardown 窗口，与 worker rpc 关闭竞态 → vitest EnvironmentTeardownError
// （onUserConsoleLog pending）→ run 退出码 1。本文件对 logger 零断言依赖，mock 静默
// （rebuild-indexes.test.ts 同款先例）。
/** 最小合法子 session 文件（session header + identity custom entry，S8 旧数据形态）。 */
function writeLegacySessionJsonl(
  filePath: string,
  identity: { id: string; task: string; startedAt: number; rootSessionId?: string },
): void {
  const header = JSON.stringify({
    type: "session", version: 3, id: `sess-${identity.id}`, timestamp: new Date(identity.startedAt).toISOString(), cwd: "/tmp",
  });
  const identityData: Record<string, unknown> = {
    id: identity.id,
    agent: "worker",
    mode: "background",
    task: identity.task,
    slug: "legacy",
    startedAt: identity.startedAt,
  };
  if (identity.rootSessionId !== undefined) identityData.rootSessionId = identity.rootSessionId;
  const identityEntry = JSON.stringify({
    type: "custom",
    id: "id-1",
    parentId: null,
    timestamp: new Date(identity.startedAt).toISOString(),
    customType: "subagent-identity",
    data: identityData,
  });
  fs.writeFileSync(filePath, `${header}\n${identityEntry}\n`, "utf-8");
}

/** 旧格式 v1 binding（UF-1 起即 v1，新写侧同版本——旧数据无新字段即「旧」形态）。 */
function writeLegacyBinding(sessionFile: string, id: string, startedAt: number): void {
  writeRecordBinding(sessionFile, {
    v: 1,
    recordId: id,
    rootSessionId: "root-session",
    parentRecordId: undefined,
    depth: 0,
    agent: "worker",
    task: "legacy task",
    slug: "legacy",
    mode: "background",
    startedAt,
    model: "test/model",
    worktree: false,
  });
}

function makeRecordExecutionState(id: string, overrides: Partial<SubagentSession> = {}): SubagentSession {
  const r = createSubagentSession(id, {
    agent: "worker",
    model: "test/model",
    mode: "background",
    taskPrompt: "compat task",
    slug: "compat",
    startedAt: 1000,
    rootSessionId: "root-session",
    controller: new AbortController(),
  });
  Object.assign(r, overrides);
  return r;
}

describe("[U8/S8] 旧格式磁盘组只读兼容——恒 idle + stopReason 桥接，不炸不丢", () => {
  let tmpDir: string;
  let sessionsDir: string;
  let manifestDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "core-legacy-compat-"));
    sessionsDir = getSubagentSessionDir(PARTITION_SID, tmpDir);
    manifestDir = getSubagentRecordsDir(PARTITION_SID, tmpDir);
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(manifestDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("旧 manifest（无 executionStatus）三值域 closed/completed/cancelled → manifest 源投影 idle + closedReason 保留", () => {
    // 磁盘组缺员（无子 session 文件）→ manifest 源兜底可见（mergedRecords 1.5）
    const writeOld = (id: string, status: string, closedReason?: string): void => {
      fs.writeFileSync(
        path.join(manifestDir, `${id}.json`),
        JSON.stringify({
          id,
          rootSessionId: "root-session",
          agentName: "worker",
          status,
          ...(closedReason !== undefined ? { closedReason } : {}),
          createdAt: 1000,
          completedAt: 2000,
          task: "old manifest task",
          slug: "oldman",
        }),
        "utf-8",
      );
    };
    writeOld("sa-om-closed", "closed", "user-close");
    writeOld("sa-om-completed", "completed");
    writeOld("sa-om-cancelled", "cancelled");

    const store = new SubagentRecordStore(() => sessionsDir, new ManifestStore(() => manifestDir));
    const all = store.collectRecords(20, "all");
    for (const id of ["sa-om-closed", "sa-om-completed", "sa-om-cancelled"]) {
      const rec = all.find((r) => r.id === id);
      expect(rec, id).toBeDefined();
      expect(rec?.status, id).toBe("idle"); // 旧终态三值统一 idle（mapManifestStatus）
      expect(rec?.agent, id).toBe("worker");
      expect(rec?.task, id).toBe("old manifest task");
    }
    expect(all.find((r) => r.id === "sa-om-closed")?.closedReason).toBe("user-close");
    store.dispose();
  });
});

describe("[U8] manifest 双写映射 + 双写回读 + engine 域下行", () => {
  let tmpDir: string;
  let sessionsDir: string;
  let manifestDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "core-manifest-mapping-"));
    sessionsDir = getSubagentSessionDir(PARTITION_SID, tmpDir);
    manifestDir = getSubagentRecordsDir(PARTITION_SID, tmpDir);
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(manifestDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  const readManifest = (id: string): Record<string, unknown> =>
    JSON.parse(fs.readFileSync(path.join(manifestDir, `${id}.json`), "utf-8")) as Record<string, unknown>;

  it("settleSession 回合之间 idle（无 closedReason）→ legacy status=running + executionStatus=idle", async () => {
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => manifestDir);
    const record = makeRecordExecutionState("sa-settle");
    await store.register(record);
    store.settleSession(record, "gc");

    const manifest = readManifest("sa-settle");
    expect(manifest.status).toBe("running"); // §3.2.8 活跃成员下行（可续聊 = 活跃）
    expect(manifest.executionStatus).toBe("idle");
    expect(manifest.closedReason).toBeUndefined();
    expect(manifest.intent).toBeUndefined(); // [u-arch] intent 停写（概念删除）
    store.dispose();
  });

  it("settleOut 收口写入记录 → legacy status=running + executionStatus=idle（[u-arch / §3.4 方案 A] 收起概念删除）", async () => {
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => manifestDir);
    const record = makeRecordExecutionState("sa-arch");
    await store.register(record);
    store.settleSession(record, "gc");
    store.settleOut(record);

    const manifest = readManifest("sa-arch");
    // [u-arch / §3.4 方案 A] close 收口写入记录 record 投 running——可续聊 record =
    // 旧 reader 视角的活跃成员（原「收起位 → closed」下行分支随概念删除退役）。
    expect(manifest.status).toBe("running");
    expect(manifest.executionStatus).toBe("idle");
    expect(manifest.intent).toBeUndefined(); // intent 停写
    store.dispose();
  });

  it("[collect 退役] 存量批成员 manifest（桥接终态 cancelled 词汇）读侧容忍：投影 idle + closedReason 保留", () => {
    // 批写侧（markBatchFinalized → batchManifestRecord → legacyManifestStatusFields
    // 派生单点）已删。构造磁盘遗留形态（批时代产物词汇：legacy status=cancelled +
    // executionStatus=idle + closedReason/intent 缺省）——旧 session 文件必须可读。
    fs.writeFileSync(
      path.join(manifestDir, "sa-bridge.json"),
      JSON.stringify({
        id: "sa-bridge",
        rootSessionId: "root-session",
        agentName: "worker",
        status: "cancelled",
        executionStatus: "idle",
        closedReason: "cancelled",
        createdAt: 1000,
        completedAt: 2000,
        task: "bridge task",
        slug: "bridge",
      }),
      "utf-8",
    );

    const store = new SubagentRecordStore(() => sessionsDir, new ManifestStore(() => manifestDir));
    const rec = store.collectRecords(10, "all").find((r) => r.id === "sa-bridge");
    expect(rec).toBeDefined();
    // 旧 cancelled 词汇读侧投影：idle（两态收敛）+ manifest closedReason 透传保留
    expect(rec?.status).toBe("idle");
    expect(rec?.closedReason).toBe("cancelled");
    store.dispose();
  });

  it("双写回读：settle 产物（legacy running + executionStatus idle）manifest 源读回 idle 非 running", async () => {
    // 写侧：settle（legacy running 下行 + 权威词 idle）
    const writer = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => manifestDir);
    const record = makeRecordExecutionState("sa-roundtrip");
    await writer.register(record);
    writer.settleSession(record, "gc");
    writer.dispose();
    expect(readManifest("sa-roundtrip").status).toBe("running");

    // 读侧：新进程（manifest 源兜底——磁盘组无子 session 文件）
    const reader = new SubagentRecordStore(() => sessionsDir, new ManifestStore(() => manifestDir));
    const rec = reader.collectRecords(10, "all").find((r) => r.id === "sa-roundtrip");
    expect(rec?.status).toBe("idle"); // executionStatus 优先（双写回读权威词）
    expect(rec?.closedReason).toBeUndefined();
    reader.dispose();
  });

  it("双写回读：settleOut 收口写入记录产物 manifest 源读回 idle（intent 停写停读）", async () => {
    const writer = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => manifestDir);
    const record = makeRecordExecutionState("sa-arch-rt");
    await writer.register(record);
    writer.settleSession(record, "gc");
    writer.settleOut(record);
    writer.dispose();

    const reader = new SubagentRecordStore(() => sessionsDir, new ManifestStore(() => manifestDir));
    const rec = reader.collectRecords(10, "all").find((r) => r.id === "sa-arch-rt");
    expect(rec?.status).toBe("idle");
    reader.dispose();
  });

  it("[B-restart] engine/engineHandle 域随 manifest 下行 + manifest 源回读（zcode 锚兜底）", async () => {
    // zcode 锚基底目录真实存在（settleSession 的 binding 快照写点——U7 锚键 sidecar）
    fs.mkdirSync(path.join(tmpDir, "session-db"), { recursive: true });
    const engineHandle = {
      sessionRef: { sessionId: "z-sess-1", dbPath: path.join(tmpDir, "session-db", "db.sqlite") },
      poolKey: "shared",
    };
    const writer = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => manifestDir);
    const record = makeRecordExecutionState("sa-zc", {
      engine: "zcode",
      engineHandle,
    });
    await writer.register(record);
    writer.settleSession(record, "gc");
    writer.dispose();

    // 写侧下行：manifest 携带 engine 域（旧 session-reader 未知字段跳过，无破坏）
    const manifest = readManifest("sa-zc");
    expect(manifest.engine).toBe("zcode");
    expect(manifest.engineHandle).toEqual(engineHandle);

    // 读侧回读：manifest 源投影恢复引擎身份与锚（重启可见性兜底）
    const reader = new SubagentRecordStore(() => sessionsDir, new ManifestStore(() => manifestDir));
    const rec = reader.collectRecords(10, "all").find((r) => r.id === "sa-zc");
    expect(rec?.engine).toBe("zcode");
    expect(rec?.engineHandle).toEqual(engineHandle);
    reader.dispose();
  });

  it("残留 intent 键被忽略（[u-arch] 停读证明）→ manifest 补建投 running、engine 域仍下行", () => {
    // 离线形态：主 session 末条 subagent-record entry 族（v2 注册 + 终态两条款）携带
    // 旧数据残留 intent 键（收起概念删除前 close 落盘形态），manifest 缺失 →
    // rebuildIndexes 惰性补建。v1 全量快照形态已随兼容层删除：残留键在 v2 读侧按
    // 契约字段集重建时自然忽略（与 chatMode 消亡同款先例），补建不再按 intent 派生
    // legacy closed——按 §3.4 方案 A 判定投 running。
    const mainSessionFile = path.join(tmpDir, "main-session.jsonl");
    const archived: SubagentRecordView = {
      id: "sa-entry-arch",
      agent: "worker",
      task: "entry arch task",
      slug: "entryarch",
      status: "idle",
      stopReason: "gc",
      mode: "background",
      startedAt: 1000,
      rootSessionId: "root-session",
      parentRecordId: undefined,
      depth: 0,
      endedAt: 2000,
      turns: 1,
      totalTokens: 10,
      model: "test/model",
      thinkingLevel: undefined,
      eventLog: [],
      displayItems: [],
      engine: "zcode",
    };
    // 残留旧键 intent 手写入注册条目载荷（v2 契约无此字段——读侧零携带证明）。
    const seeded = [
      { ...v2RegisteredEntry(archived), intent: "archived" },
      v2SettledEntry(archived),
    ];
    const lines = seeded.map((data) =>
      JSON.stringify({
        type: "custom",
        id: "seed-1",
        parentId: null,
        timestamp: new Date(1000).toISOString(),
        customType: "subagent-record",
        data,
      }),
    );
    fs.writeFileSync(mainSessionFile, `${lines.join("\n")}\n`, "utf-8");

    // 锚定 entry 源（recoverEntryOnlyOrphans 的 mainSessionFile 记忆点；非 interrupted
    // 终态条目在场 → 不触发纠偏 append），随后 collectRecords 经 mergedRecords 1.7
    //（zcode entry 源）→ 惰性 manifest 补建。
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => manifestDir);
    store.recoverEntryOnlyOrphans(mainSessionFile, "root-session");
    const visible = store.collectRecords(10, "all").find((r) => r.id === "sa-entry-arch");
    expect(visible?.engine).toBe("zcode");

    const manifest = readManifest("sa-entry-arch");
    expect(manifest.status).toBe("running"); // 残留 intent 键不再派生 closed（§3.4 方案 A）
    expect(manifest.intent).toBeUndefined(); // 补建停写 intent
    expect(manifest.executionStatus).toBe("idle");
    expect(manifest.engine).toBe("zcode"); // entry 重建的 engine 域随补建下行
    store.dispose();
  });
});

}

// ══════ 来源: src/execution/__tests__/rebuild-indexes.test.ts ══════

// src/execution/__tests__/rebuild-indexes.test.ts
//
// [U4c / G1+G2+G4-S5] 缓存降级三锚点：
//   - S5① 手动删 manifest/sessions-index → 重建照常无错误静默吞（boot 全量通道
//     rebuildIndexes + 查询面惰性通道 mergedRecords 双通道各自可独立触发）；
//   - 失败降级：无 identity 的损坏/异构文件不在扫描集 → 不重建不抛（sessions-index
//     「损坏静默回退全扫」同款先例）；幸存 manifest 不覆写（幂等补缺）；
//   - G2 词汇双写：manifest 写面（markFinalized/markCancelled/settleOut）
//     旧 status 三态投影 + executionStatus/closedReason 并存。
//     [collect 退役] markBatchFinalized 写面已删，批成员 manifest 改为存量读侧容忍用例。
{
/** 最小合法子 session 文件（session header + identity custom entry + assistant msg）。 */
function writeSessionJsonl(
  filePath: string,
  identity: { id: string; task: string; startedAt: number; rootSessionId?: string },
): void {
  const header = JSON.stringify({
    type: "session", version: 3, id: `sess-${identity.id}`, timestamp: new Date(identity.startedAt).toISOString(), cwd: "/tmp",
  });
  const identityData: Record<string, unknown> = {
    id: identity.id,
    agent: "worker",
    mode: "background",
    task: identity.task,
    slug: "rebuild",
    startedAt: identity.startedAt,
  };
  if (identity.rootSessionId !== undefined) identityData.rootSessionId = identity.rootSessionId;
  const identityEntry = JSON.stringify({
    type: "custom",
    id: "id-1",
    parentId: null,
    timestamp: new Date(identity.startedAt).toISOString(),
    customType: "subagent-identity",
    data: identityData,
  });
  const assistantMsg = JSON.stringify({
    type: "message",
    id: "msg-1",
    parentId: "id-1",
    timestamp: new Date(identity.startedAt + 1000).toISOString(),
    message: {
      role: "assistant",
      content: [{ type: "text", text: "result text" }],
      usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { total: 0 } },
      stopReason: "stop",
      timestamp: identity.startedAt + 1000,
    },
  });
  fs.writeFileSync(filePath, `${header}\n${identityEntry}\n${assistantMsg}\n`, "utf-8");
}

function makeRecord(id: string, overrides: Partial<SubagentSession> = {}): SubagentSession {
  const r = createSubagentSession(id, {
    agent: "worker",
    model: "test/model",
    mode: "background",
    taskPrompt: "rebuild task",
    slug: "rebuild",
    startedAt: 1000,
    rootSessionId: "root-session",
    controller: new AbortController(),
  });
  Object.assign(r, overrides);
  return r;
}

/** 存量批成员 record 形态（[collect 退役] 批写侧已删，作存量模拟种子）。 */
function makeSubagentRecord(id: string, sessionFile?: string): SubagentRecordView {
  return {
    id,
    agent: "worker",
    task: "batch task",
    slug: "batch",
    status: "running",
    mode: "background",
    startedAt: 1000,
    rootSessionId: "root-session",
    parentRecordId: undefined,
    depth: 0,
    endedAt: undefined,
    turns: 0,
    totalTokens: 0,
    model: "test/model",
    thinkingLevel: undefined,
    eventLog: [],
    displayItems: [],
    result: undefined,
    error: undefined,
    sessionFile,
  };
}

describe("[U4c/G1] rebuildIndexes 双通道 + S5 缓存可丢锚点", () => {
  let rootDir: string;
  let sessionsDir: string;
  let recordsDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "rebuild-indexes-"));
    sessionsDir = path.join(rootDir, "sessions");
    recordsDir = path.join(rootDir, "records");
    fs.mkdirSync(sessionsDir);
    fs.mkdirSync(recordsDir);
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("S5①: 手动删 manifest/sessions-index → boot 全量重建照常，无错误静默吞", async () => {
    const fileA = path.join(sessionsDir, "20260912T000000_a.jsonl");
    const fileB = path.join(sessionsDir, "20260912T000001_b.jsonl");
    writeSessionJsonl(fileA, { id: "sa-closed", task: "closed task", startedAt: 1000, rootSessionId: "root-session" });
    writeSessionJsonl(fileB, { id: "sa-running", task: "running task", startedAt: 2000, rootSessionId: "root-session" });
    // 损坏/异构文件（无 identity 无绑定）：不在扫描集，重建面必须静默跳过
    fs.writeFileSync(path.join(sessionsDir, "junk.jsonl"), "not a session at all\n", "utf-8");
    // 「缓存曾存在」的现场：manifest + sessions-index 各留一份后人为删除（S5 场景步骤）
    fs.writeFileSync(path.join(recordsDir, "sa-closed.json"), "{}", "utf-8");
    fs.writeFileSync(path.join(rootDir, INDEX_FILENAME), "{corrupted", "utf-8");
    fs.rmSync(path.join(recordsDir, "sa-closed.json"));
    fs.rmSync(path.join(rootDir, INDEX_FILENAME));

    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);
    let rebuilt = -1;
    expect(() => {
      rebuilt = store.rebuildIndexes();
    }).not.toThrow();
    // 幂等补缺面 = 扫描集内全部 record（closed + running 两种形态都补）
    expect(rebuilt).toBe(2);

    // manifest 重建产物：词汇双写（旧三态 + executionStatus）+ identity 富字段。
    // 终态投影（settled 帧 → closed）由事件驱动的用例覆盖；本用例的被测对象是
    // 「删掉 manifest/索引后 boot 仍能全量重建」这一机制本身。
    const first = JSON.parse(fs.readFileSync(path.join(recordsDir, "sa-closed.json"), "utf-8")) as Record<string, unknown>;
    expect(first.status).toBe("running");
    expect(first.executionStatus).toBe("idle");
    expect(first.agentName).toBe("worker");
    expect(first.task).toBe("closed task");
    expect(first.sessionFile).toBe(fileA);
    const running = JSON.parse(fs.readFileSync(path.join(recordsDir, "sa-running.json"), "utf-8")) as Record<string, unknown>;
    // [U3 / §3.2.4] 磁盘重建恒 idle（无 sidecar → interrupted-by-restart）：权威词汇
    // executionStatus=idle；legacy status 走 §3.2.8 下行映射（idle ∧ 无 closedReason →
    // "running"——session-reader 视角的活跃成员）
    expect(running.status).toBe("running");
    expect(running.executionStatus).toBe("idle");
    expect(running.completedAt).toBeUndefined();

    // junk 文件不产生 manifest（扫描集外静默跳过）
    expect(fs.readdirSync(recordsDir).sort()).toEqual(["sa-closed.json", "sa-running.json"]);

    // sessions-index 经首扫自愈重写（fire-and-forget，等待落盘）
    await vi.waitFor(() => expect(fs.existsSync(path.join(rootDir, INDEX_FILENAME))).toBe(true), { interval: 1 });
    const index = JSON.parse(fs.readFileSync(path.join(rootDir, INDEX_FILENAME), "utf-8")) as {
      version: number;
      entries: Record<string, unknown>;
    };
    expect(index.version).toBe(INDEX_VERSION);
    expect(Object.keys(index.entries)).toContain("20260912T000000_a.jsonl");
    expect(Object.keys(index.entries)).toContain("20260912T000001_b.jsonl");

    // 列表/详情照常（S5 通过标准）
    const ids = store.collectRecords(100).map((r) => r.id);
    expect(ids).toContain("sa-closed");
    expect(ids).toContain("sa-running");
    store.dispose();
  });

  it("幸存 manifest 不覆写（重建是补缺不是刷新——防用尽力数据降级幸存快照）", () => {
    const fileA = path.join(sessionsDir, "20260912T000002_survivor.jsonl");
    writeSessionJsonl(fileA, { id: "sa-survivor", task: "disk task", startedAt: 1000, rootSessionId: "root-session" });
    // 幸存 manifest 的 task 比 disk 重建源「新鲜」（终态写点真实值）
    fs.writeFileSync(
      path.join(recordsDir, "sa-survivor.json"),
      JSON.stringify({ id: "sa-survivor", rootSessionId: "root-session", agentName: "worker", status: "closed", task: "survivor task", createdAt: 1000 }),
      "utf-8",
    );

    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);
    expect(store.rebuildIndexes()).toBe(0);
    const manifest = JSON.parse(fs.readFileSync(path.join(recordsDir, "sa-survivor.json"), "utf-8")) as Record<string, unknown>;
    expect(manifest.task).toBe("survivor task");
    store.dispose();
  });

  it("惰性通道: 查询面（collectRecords）补建缺员 manifest；在途 record 不建（创建时不写契约保持）", async () => {
    const fileA = path.join(sessionsDir, "20260912T000003_lazy.jsonl");
    const fileLive = path.join(sessionsDir, "20260912T000004_live.jsonl");
    writeSessionJsonl(fileA, { id: "sa-lazy", task: "lazy task", startedAt: 1000, rootSessionId: "root-session" });
    writeSessionJsonl(fileLive, { id: "sa-live", task: "live task", startedAt: 2000, rootSessionId: "root-session" });

    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);
    // 在途 record（内存持有）——终态写点会落 manifest，惰性通道不得提前建
    await store.register(makeRecord("sa-live", { sessionFile: fileLive }));

    const ids = store.collectRecords(100).map((r) => r.id);
    expect(ids).toContain("sa-lazy");
    expect(ids).toContain("sa-live");

    // 惰性补建只发生在外源 record
    expect(fs.existsSync(path.join(recordsDir, "sa-lazy.json"))).toBe(true);
    expect(fs.existsSync(path.join(recordsDir, "sa-live.json"))).toBe(false);
    store.dispose();
  });

  it("每 id 每进程一次守卫 + revive 复位（防高频查询放大磁盘写）", () => {
    const fileA = path.join(sessionsDir, "20260912T000005_guard.jsonl");
    writeSessionJsonl(fileA, { id: "sa-guard", task: "guard task", startedAt: 1000, rootSessionId: "root-session" });

    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);
    store.collectRecords(100);
    expect(fs.existsSync(path.join(recordsDir, "sa-guard.json"))).toBe(true);

    // 再次删除 + 查询：本进程已尝试过，不重复补写（boot 全量回合/下次进程承接）
    fs.rmSync(path.join(recordsDir, "sa-guard.json"));
    store.collectRecords(100);
    expect(fs.existsSync(path.join(recordsDir, "sa-guard.json"))).toBe(false);

    // /new /resume 复活（revive）复位守卫——「重开重判」语义
    store.revive();
    store.collectRecords(100);
    expect(fs.existsSync(path.join(recordsDir, "sa-guard.json"))).toBe(true);
    store.dispose();
  });
});

describe("[crash 回归] 索引命中即崩：v3+ 落定统计字段（number 型 turns）泄漏进身份基底", () => {
  let rootDir: string;
  let sessionsDir: string;
  let recordsDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "rebuild-index-crash-"));
    sessionsDir = path.join(rootDir, "sessions");
    recordsDir = path.join(rootDir, "records");
    fs.mkdirSync(sessionsDir);
    fs.mkdirSync(recordsDir);
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("索引条目带 receipt+turns+totalTokens 且无 .record-binding → 扫描不抛，统计按索引自承值投影", () => {
    const id = "sa-idx-crash";
    const basename = "20260912T000010_idxcrash.jsonl";
    const file = path.join(sessionsDir, basename);
    writeSessionJsonl(file, { id, task: "index hit task", startedAt: 1000, rootSessionId: "root-session" });
    // 事件文件（首行头行 + record-settled 终态行；stopReason 取引擎停因词表值 "stop"）。
    // 索引命中腿只 stat 事件文件比戳（eventsMtimeMs/eventsSize），不读内容。
    const eventsPath = path.join(recordsDir, `${id}.events`);
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({ type: "record-events", id }),
        JSON.stringify({ type: "record-settled", seq: 1, ts: 1500, stopReason: "stop", outcome: "completed", endedAt: 1500, turns: 3, totalTokens: 120 }),
      ].join("\n") + "\n",
      "utf-8",
    );
    // 手写 v4 索引：正条目带落定 + 统计域，不写 .record-binding sidecar（默认即无）。
    // 四维戳（jsonl mtimeMs/size + events mtimeMs/size）写完数据文件后实测回填。
    const jsonlStat = fs.statSync(file);
    const eventsStat = fs.statSync(eventsPath);
    fs.writeFileSync(
      path.join(rootDir, INDEX_FILENAME),
      JSON.stringify({
        version: INDEX_VERSION,
        pid: process.pid,
        entries: {
          [basename]: {
            mtimeMs: jsonlStat.mtimeMs,
            size: jsonlStat.size,
            id,
            agent: "worker",
            mode: "background",
            task: "index hit task",
            slug: "rebuild",
            startedAt: 1000,
            rootSessionId: "root-session",
            parentRecordId: undefined,
            depth: 0,
            model: "test/model",
            eventsMtimeMs: eventsStat.mtimeMs,
            eventsSize: eventsStat.size,
            receipt: { stopReason: "stop", endedAt: 1500 },
            turns: 3,
            totalTokens: 120,
          },
        },
      }),
      "utf-8",
    );

    // 新进程语义：先落盘后建 store。修复前 collectRecords 在 buildEntryFromIndex
    // 命中处迭代 number 型 turns 抛 TypeError（"<N> is not iterable"）。
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);
    expect(() => store.collectRecords(100)).not.toThrow();
    expect(() => store.rebuildIndexes()).not.toThrow();

    // 走轻量分支（零内容读取）且统计投影正确：turns/totalTokens 取索引自承值，
    // 落定域（stopReason/endedAt）随 state marker 投影。
    const rec = store.collectRecords(100).find((r) => r.id === id);
    expect(rec).toBeDefined();
    expect(rec?.turns).toBe(3);
    expect(rec?.totalTokens).toBe(120);
    expect(rec?.stopReason).toBe("stop");
    expect(rec?.endedAt).toBe(1500);
    // 正常索引命中路径零 warn（buildRecord 的泄漏防御 warn 只在 turns 键存在却非
    // 数组时触发——防刷屏契约）。
    loggerMock.warn.mockClear();
    store.collectRecords(100);
    expect(loggerMock.warn).not.toHaveBeenCalled();
    store.dispose();
  });
});

describe("[U4c/G2] manifest 词汇双写——四写面旧三态投影 + executionStatus/closedReason 并存", () => {
  let rootDir: string;
  let sessionsDir: string;
  let recordsDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "rebuild-dualwrite-"));
    sessionsDir = path.join(rootDir, "sessions");
    recordsDir = path.join(rootDir, "records");
    fs.mkdirSync(sessionsDir);
    fs.mkdirSync(recordsDir);
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  function readManifest(id: string): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(path.join(recordsDir, `${id}.json`), "utf-8")) as Record<string, unknown>;
  }

  it("markFinalized：status closed（旧三态）+ executionStatus closed + closedReason 随写", () => {
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);
    const sessionFile = path.join(sessionsDir, "20260912T000006_fin.jsonl");
    fs.writeFileSync(sessionFile, "{}\n", "utf-8");
    const record = makeRecord("sa-fin", { sessionFile, executionPhase: "idle", closedReason: "parent-shutdown", endedAt: 2000 });

    expect(store.markFinalized(record, "parent-shutdown")).toBe(true);
    const manifest = readManifest("sa-fin");
    expect(manifest.status).toBe("closed");
    expect(manifest.executionStatus).toBe("idle");
    expect(manifest.closedReason).toBe("parent-shutdown");
    store.dispose();
  });

  it("markCancelled：终态投影同 markFinalized（双写字段齐）", () => {
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);
    const sessionFile = path.join(sessionsDir, "20260912T000007_cx.jsonl");
    fs.writeFileSync(sessionFile, "{}\n", "utf-8");
    const record = makeRecord("sa-cx2", { sessionFile, endedAt: 2000 });

    expect(store.markCancelled(record)).toBe(true);
    const manifest = readManifest("sa-cx2");
    expect(manifest.status).toBe("closed");
    expect(manifest.executionStatus).toBe("idle");
    store.dispose();
  });

  it("[collect 退役] 存量批成员 manifest（running 投影双写词汇）读侧容忍：重建投影可读", () => {
    // 批写侧已删，构造磁盘遗留形态（原批写面 batchManifestRecord 产物词汇）：
    // legacy status=running + executionStatus=running + closedReason 缺省 + 无
    // 子 session 文件（manifest 源兜底投影路径）。
    fs.writeFileSync(
      path.join(recordsDir, "sa-batch-legacy.json"),
      JSON.stringify({
        id: "sa-batch-legacy",
        rootSessionId: "root-session",
        agentName: "worker",
        status: "running",
        executionStatus: "running",
        createdAt: 1000,
        completedAt: 2000,
        task: "batch task",
        slug: "batch",
      }),
      "utf-8",
    );

    const store = new SubagentRecordStore(() => sessionsDir, new ManifestStore(() => recordsDir));
    const rec = store.collectRecords(10, "all").find((r) => r.id === "sa-batch-legacy");
    expect(rec).toBeDefined();
    // manifest 源投影按 executionStatus 两态权威词读回；legacy running = §3.2.8
    // 活跃成员词汇 → running 投影（活跃可见），不炸。
    expect(rec?.status).toBe("running");
    expect(rec?.agent).toBe("worker");
    expect(rec?.task).toBe("batch task");
    store.dispose();
  });

});

}

// ══════ 来源: src/execution/__tests__/reconcile-sweep.test.ts ══════

// src/execution/__tests__/reconcile-sweep.test.ts
//
// [W4] 注册对账 sweep 单测：差集判据（record 终态 ∪ 已归档/不存在 → 补发；
// active → 跳过）、类型分流（[F2]：workflow/畸形走 workflow run 判据——终态 ∪
// store 查不到 → 补注销，running → 跳过；bash 无收尾通道保守跳过——显式偏差；
// 未注入 workflow 判据时保守跳过）、写法（appendEntry 权威落盘，唯一写路径不经
// emit——[reload-closeout D4] 尽力 emit 已随恒 no-op 死路径删除；status 经
// protocol mapReasonToStatus 单点映射，budget_limited→failed 非 identity 用例锁定；
// appendEntry 抛错不计入）。差集输入 session 文件用 mkdtempSync 自建自删（禁触
// 真实数据目录）。
// 合并注记：来源文件级 hook（tmpDir/sessionFile mkdtemp + restoreAllMocks）下沉进
// 唯一 describe。
{
let tmpDir: string;
let sessionFile: string;



function writeSessionFile(lines: unknown[]): void {
  fs.writeFileSync(sessionFile, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");
}

function reg(id: string, type = "subagent"): unknown {
  return { customType: "pending:register", data: { id, type, name: id, registeredAt: 1, sessionId: "sess" } };
}

function unreg(id: string): unknown {
  return { customType: "pending:unregister", data: { id, reason: "completed" } };
}

function makeDeps(overrides: {
  states?: Map<string, SupervisedRecordState>;
  workflowStates?: Map<string, SupervisedRecordState>;
  injectWorkflowLookup?: boolean;
  appendEntry?: (customType: string, data: unknown) => void;
  sessionFile?: string;
} = {}) {
  const states = overrides.states ?? new Map<string, SupervisedRecordState>();
  const workflowStates = overrides.workflowStates;
  const appended: Array<{ customType: string; data: unknown }> = [];
  const deps = {
    sessionFile: overrides.sessionFile ?? sessionFile,
    lookupRecordState: (id: string): SupervisedRecordState => states.get(id) ?? "missing",
    // [F2] workflow 判据：显式注入（injectWorkflowLookup !== false 或给了
    // workflowStates）时按 Map 查；否则缺席（向后兼容形态）。
    ...(overrides.injectWorkflowLookup === false && workflowStates === undefined
      ? {}
      : {
          lookupWorkflowRunState: (id: string): SupervisedRecordState =>
            workflowStates?.get(id) ?? "missing",
        }),
    appendEntry: overrides.appendEntry ?? ((customType: string, data: unknown) => appended.push({ customType, data })),
  };
  return { deps, appended };
}

describe("runReconcileSweep 差集补发", () => {
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "round-sweep-"));
  sessionFile = path.join(tmpDir, "session.jsonl");
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  vi.restoreAllMocks();
});
  it("register(subagent) × record 终态 → 补发 unregister（appendEntry 权威，不经 emit），reason 取 settlementReason", () => {
    writeSessionFile([reg("bg-1")]);
    const { deps, appended } = makeDeps({
      states: new Map([["bg-1", { terminal: true, settlementReason: "cancelled" }]]),
    });
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual(["bg-1"]);
    expect(appended).toEqual([
      { customType: "pending:unregister", data: { id: "bg-1", reason: "cancelled", status: "cancelled" } },
    ]);
  });

  it("[D4] status 经 mapReasonToStatus 单点映射：budget_limited → failed（非 identity 词表锁定）", () => {
    writeSessionFile([reg("wf-bl", "workflow")]);
    const { deps, appended } = makeDeps({
      workflowStates: new Map([["wf-bl", { terminal: true, settlementReason: "budget_limited" }]]),
    });
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual(["wf-bl"]);
    expect(appended).toEqual([
      { customType: "pending:unregister", data: { id: "wf-bl", reason: "budget_limited", status: "failed" } },
    ]);
  });

  it("[D4 → subagent-observability §3.3.11④] 词表外 settlementReason → status 落 unknown（fail-visible——原 default=completed 兜底方向整体废除）", () => {
    writeSessionFile([reg("bg-gc")]);
    const { deps, appended } = makeDeps({
      states: new Map([["bg-gc", { terminal: true, settlementReason: "gc" }]]),
    });
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual(["bg-gc"]);
    // reason "gc" 在历史六值通道（mapReasonToStatus）落 unknown（u1 落地映射侧：
    // gc → unknown）；结清语义经 resolveSettlementReason("gc") = no_result 新权威通道。
    expect(appended).toEqual([
      { customType: "pending:unregister", data: { id: "bg-gc", reason: "gc", status: "unknown" } },
    ]);
  });

  it("record 已归档/不存在（查不到）→ 视同终态补注销（reason=expired）", () => {
    writeSessionFile([reg("bg-gone")]);
    const { deps, appended } = makeDeps({ states: new Map() }); // lookup 恒 missing
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual(["bg-gone"]);
    expect(appended[0].data).toEqual({ id: "bg-gone", reason: "expired", status: "expired" });
  });

  it("record 活跃 → 保守跳过（不写）", () => {
    writeSessionFile([reg("bg-live")]);
    const { deps, appended } = makeDeps({ states: new Map([["bg-live", "active"]]) });
    const result = runReconcileSweep(deps);
    expect(result.skippedActive).toEqual(["bg-live"]);
    expect(appended).toHaveLength(0);
  });

  it("[F2] type=workflow × workflow run 终态 → 补注销（reason 取 run state reason）", () => {
    writeSessionFile([reg("wf-1", "workflow")]);
    const { deps, appended } = makeDeps({
      workflowStates: new Map([["wf-1", { terminal: true, settlementReason: "aborted" }]]),
    });
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual(["wf-1"]);
    expect(appended).toEqual([
      { customType: "pending:unregister", data: { id: "wf-1", reason: "aborted", status: "aborted" } },
    ]);
  });

  it("[F2] type=workflow × workflow run running → 保守跳过（宁挂着不处理不误注销活跃 run）", () => {
    writeSessionFile([reg("wf-live", "workflow")]);
    const { deps, appended } = makeDeps({
      workflowStates: new Map([["wf-live", "active"]]),
    });
    const result = runReconcileSweep(deps);
    expect(result.skippedActive).toEqual(["wf-live"]);
    expect(result.reconciled).toEqual([]);
    expect(appended).toHaveLength(0);
  });

  it("[F2] 畸形条目（type 缺失/未知，normalizePendingType 归 workflow）× store 查不到 → 视同终态补注销", () => {
    writeSessionFile([reg("bad-1", "mystery")]);
    const { deps, appended } = makeDeps({}); // workflowStates 缺省 = 恒 missing
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual(["bad-1"]);
    expect(appended[0].data).toEqual({ id: "bad-1", reason: "expired", status: "expired" });
  });

  it("[F2] type=bash → 保守跳过（无 record/store 可查，显式偏差——宁挂着不处理不失明）", () => {
    writeSessionFile([reg("bt-1", "bash")]);
    const { deps, appended } = makeDeps({});
    const result = runReconcileSweep(deps);
    expect(result.skippedNonSubagent).toEqual(["bt-1"]);
    expect(appended).toHaveLength(0);
  });

  it("[notify-once D7③] type=session → 显式 skip：不入 workflow run-state 判据、不补注销（防误销活跃 claim）", () => {
    // notifyId 对 FileRunStore 必 missing——若落入 workflow 判据，「查不到即补注销」
    // 会把活跃债权 claim 销掉（G2 查询范围破坏）。本用例三重钉住：skip 桶 / 判据零调用 /
    // 零写入。
    writeSessionFile([reg("sm-123e4567-e89b-12d3-a456-426614174000", "session")]);
    const workflowLookup = vi.fn(() => "missing" as SupervisedRecordState);
    const recordLookup = vi.fn(() => "missing" as SupervisedRecordState);
    const { deps, appended } = makeDeps({});
    const result = runReconcileSweep({
      ...deps,
      lookupRecordState: recordLookup,
      lookupWorkflowRunState: workflowLookup,
    });
    expect(result.skippedSession).toEqual(["sm-123e4567-e89b-12d3-a456-426614174000"]);
    expect(result.reconciled).toEqual([]);
    expect(result.skippedNonSubagent).toEqual([]);
    expect(workflowLookup).not.toHaveBeenCalled();
    expect(recordLookup).not.toHaveBeenCalled();
    expect(appended).toHaveLength(0);
  });

  it("[notify-once D7③] session skip 与其余类型共存互不干扰（subagent 照常收尾）", () => {
    writeSessionFile([
      reg("sm-123e4567-e89b-12d3-a456-426614174001", "session"),
      reg("bg-1", "subagent"),
    ]);
    const { deps, appended } = makeDeps({
      states: new Map([["bg-1", { terminal: true, settlementReason: "cancelled" } as SupervisedRecordState]]),
    });
    const result = runReconcileSweep(deps);
    expect(result.skippedSession).toEqual(["sm-123e4567-e89b-12d3-a456-426614174001"]);
    expect(result.reconciled).toEqual(["bg-1"]);
    expect(appended).toHaveLength(1);
  });

  it("[F2] deps 未注入 workflow 判据 → workflow/未知类型保守跳过（判据缺席 ≠ 可注销）", () => {
    writeSessionFile([reg("wf-1", "workflow"), reg("bad-1", "mystery")]);
    const { deps, appended } = makeDeps({ injectWorkflowLookup: false });
    const result = runReconcileSweep(deps);
    expect(result.skippedNonSubagent.sort()).toEqual(["bad-1", "wf-1"]);
    expect(appended).toHaveLength(0);
  });

  it("已注销的 id 不出现在差集 → 不补发（finalizeRun 直落后的幂等：注销 entry 抵消 register）", () => {
    // 多写方竞态幂等的 sweep 侧半边：finalizeRun 直落已落 {id, reason, status} 形态的
    // 注销 entry（customType 相同、多出的 status 字段不影响差集判据——读取侧只认
    // customType + data.id），sweep 差集为空、不重复写。
    writeSessionFile([reg("bg-1"), { customType: "pending:unregister", data: { id: "bg-1", reason: "completed", status: "completed" } }]);
    const { deps, appended } = makeDeps();
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual([]);
    expect(appended).toHaveLength(0);
  });

  it("未申报复活的同 id 重 register 不回差集（protocol 全局抵消单点，与 recoverStaleRegisters / pending-notifications 同口径）", () => {
    // 差集判据 = protocol 单点（scanPendingEntries + applyPendingDiff）：注销后同 id
    // 未申报 reviveEpoch 的再登记按全局抵消锁定为已注销（原「后写胜出」recency
    // 偏差已退役）；候选面收窄方向安全——真复活必带 reviveEpoch 申报（写侧契约），
    // 申报分支由下一用例锁定。
    writeSessionFile([reg("bg-1"), unreg("bg-1"), reg("bg-1")]);
    const { deps, appended } = makeDeps();
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual([]);
    expect(appended).toHaveLength(0);
  });

  it("申报复活的同 id 重 register（reviveEpoch）重新进差集（世代判据：注销上界 < 新世号）", () => {
    writeSessionFile([
      reg("bg-1"),
      unreg("bg-1"),
      { customType: "pending:register", data: { id: "bg-1", type: "subagent", reviveEpoch: true } },
    ]);
    const { deps, appended } = makeDeps();
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual(["bg-1"]);
    expect(appended).toHaveLength(1);
  });

  it("sessionFile 缺失 → 空跑（不抛）", () => {
    const { deps } = makeDeps({ sessionFile: undefined });
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual([]);
  });

  it("session 文件不可读（未 flush/被删）→ 空跑", () => {
    const { deps } = makeDeps({ sessionFile: path.join(tmpDir, "nope.jsonl") });
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual([]);
  });

  it("appendEntry 抛错 → 不计 reconciled（差集残留交下次 sweep 重试）", () => {
    writeSessionFile([reg("bg-1"), reg("bg-2")]);
    const { deps, appended } = makeDeps({
      appendEntry: (customType, data) => {
        if ((data as { id: string }).id === "bg-1") throw new Error("EACCES");
        appended.push({ customType, data });
      },
    });
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual(["bg-2"]);
    expect(appended.map((e) => (e.data as { id: string }).id)).toEqual(["bg-2"]);
  });

  it("坏行（截断 JSON）跳过不拖垮其余条目", () => {
    fs.writeFileSync(sessionFile, [JSON.stringify(reg("bg-1")), '{"customType":"pending:regis'].join("\n"), "utf-8");
    const { deps, appended } = makeDeps({
      states: new Map([["bg-1", { terminal: true, settlementReason: "gc" }]]),
    });
    const result = runReconcileSweep(deps);
    expect(result.reconciled).toEqual(["bg-1"]);
    expect(appended).toHaveLength(1);
  });
});

}

// ══════ 来源: src/execution/__tests__/record-binding.test.ts ══════

// src/execution/__tests__/record-binding.test.ts
//
// [UF-1] 跨重启续聊绑定（record↔sessionFile 映射）写侧与事件流重建源。
//
// 背景：engine-CLI 化后子 session 文件只含 {session, model_change,
// thinking_level_change, message} 条目族（无身份 entry），旧
// PI_SUBAGENT_SELF_RECORD_ID 注入链消失 → collectRecords/findLightById 失去
// id→file 工件 → 跨重启 message 一律「not found or not owned」（展示层 entry
// 扫描源可见 3 条 record、message 链全部 not-found 的双注册表不同源形态）。
//
// 现行形态（[身份换源第二步] 后，本套件锁定）：
//   ① 写侧：sessionFile 回填点（回合应答 / idle 帧锚点 / run 域 outcome）经
//      writeBindingForRecord 落 `<sessionFile>.record-binding`（best-effort，
//      写失败 warn 不阻断派发主路径）——写侧保留（读侧已换源事件流，绑定剩
//      戳职责与跨进程负缓存击穿职责）；
//   ② 读侧：record-store scanFile 在 identity miss 时据事件流折叠重建 light
//      （created 身份域 + bound.sessionFile 反查键，模拟重启后空内存），
//      findLightById/collectRecords 恢复 id→file 解析；
//   ③ 全链：getRecordForAction（coldLookupForAction）→ 折叠重建 → register →
//      deliverChatMessage 续聊发起（resume 锚点续写原文件）；
//   ④ 终态不冲突：折叠落定优先于绑定的 running 形态（buildRecord 既有分支
//      矩阵构造性保证）；终态后绑定保留——保留选项由此套件锁定；
//   ⑤ 绑定写失败（只读目录）不阻塞派发主路径。
//   ⑥ [H2 S3] origin/parentRunId/stepIndex 身份域随 record-created 帧往返保真
//      （原 binding 身份侧职责已随读侧换源移入事件载荷）。
//
// fixture 一律 mkdtempSync 自建自删（tmpdir），不触碰真实数据目录。
{
// 身份 env 清理（同 get-record-for-action-restart.test.ts：测试进程可能继承
// subagent env，污染 rootCwd 编码目录与 sessionRootId 基线）。
const IDENTITY_ENV_KEYS = [
  "PI_SUBAGENT_ROOT_SESSION_ID",
  "PI_SUBAGENT_SELF_RECORD_ID",
  "PI_SUBAGENT_DEPTH",
  "PI_SUBAGENT_ROOT_CWD",
  "PI_SUBAGENT_FORK_DEPTH",
] as const;

const STARTED_AT = 1_700_000_000_000;

/**
 * [session-store-layout-inversion] 目录分区键 fixture（新布局
 * `<root>/<rootSid>/subagents/`；取值 = service describes 的 initSession sid，
 * 纯 store describe 经显式 getter 注入目录、sid 只须过 shared 合法性校验）。
 */
const PARTITION_SID = "root-session";

/** engine-CLI 化子 session 文件 fixture：{session, message} 条目族，无身份 entry。 */
function writePlainChildSession(sessionsDir: string): string {
  const file = path.join(sessionsDir, "20260910T000000-000_sa-bind-1.jsonl");
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: "sess-child",
      timestamp: new Date(STARTED_AT).toISOString(),
      cwd: "/tmp",
    }),
    JSON.stringify({
      type: "message",
      id: "msg-1",
      parentId: null,
      timestamp: new Date(STARTED_AT + 1000).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "first round done" }],
        usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
        stopReason: "stop",
        timestamp: STARTED_AT + 1000,
      },
    }),
  ];
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf-8");
  return file;
}

/** 绑定 sidecar fixture（经真实写函数落盘）。 */
function writeBindingFixture(file: string, overrides: Partial<RecordBinding> = {}): void {
  writeRecordBinding(file, {
    v: 1,
    recordId: "sa-bind-1",
    rootSessionId: "root-session",
    parentRecordId: undefined,
    depth: 0,
    agent: "general-purpose",
    task: "binding task",
    slug: "bind-test",
    mode: "background",
    startedAt: STARTED_AT,

    round: 1,
    model: "prov/model-1",
    thinkingLevel: undefined,
    worktree: false,
    ...overrides,
  });
}

// ============================================================
// A. state-marker 绑定读写单元
// ============================================================

describe("[UF-1] record 绑定 sidecar 读写（state-marker）", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "record-binding-unit-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("原子写落盘 + 读回 roundtrip（载荷含 recordId/rootSessionId/round/startedAt）；无 tmp 残留", () => {
    const sessionFile = path.join(dir, "child.jsonl");
    fs.writeFileSync(sessionFile, "{}\n", "utf-8");
    writeBindingFixture(sessionFile);

    const target = `${sessionFile}${RECORD_BINDING_SIDECAR_EXT}`;
    expect(fs.existsSync(target)).toBe(true);
    // 原子写收尾：tmp 中间产物不残留
    expect(fs.readdirSync(dir).filter((f) => f.includes(".tmp"))).toEqual([]);

    const binding = readRecordBinding(sessionFile);
    expect(binding).toMatchObject({
      v: 1,
      recordId: "sa-bind-1",
      rootSessionId: "root-session",

      round: 1,
      startedAt: STARTED_AT,
      agent: "general-purpose",
      task: "binding task",
      mode: "background",
      worktree: false,
    });
  });

  it("损坏载荷拒绝重建：JSON 残缺 / 关键身份域缺失 / 版本不识别 / 文件缺失 → undefined", () => {
    const sessionFile = path.join(dir, "child.jsonl");
    fs.writeFileSync(sessionFile, "{}\n", "utf-8");
    expect(readRecordBinding(sessionFile)).toBeUndefined(); // 文件缺失

    fs.writeFileSync(`${sessionFile}${RECORD_BINDING_SIDECAR_EXT}`, "{not json", "utf-8");
    expect(readRecordBinding(sessionFile)).toBeUndefined(); // JSON 损坏

    fs.writeFileSync(
      `${sessionFile}${RECORD_BINDING_SIDECAR_EXT}`,
      JSON.stringify({ v: 1, agent: "a", task: "t", mode: "background", startedAt: 1 }),
      "utf-8",
    );
    expect(readRecordBinding(sessionFile)).toBeUndefined(); // recordId 缺失

    fs.writeFileSync(
      `${sessionFile}${RECORD_BINDING_SIDECAR_EXT}`,
      JSON.stringify({ v: 2, recordId: "sa-x", agent: "a", task: "t", mode: "background", startedAt: 1 }),
      "utf-8",
    );
    expect(readRecordBinding(sessionFile)).toBeUndefined(); // 版本不识别
  });

  it("写失败只 warn 不抛（只读目录）", () => {
    const roDir = path.join(dir, "ro");
    fs.mkdirSync(roDir, { recursive: true });
    fs.chmodSync(roDir, 0o555);
    try {
      expect(() => writeBindingFixture(path.join(roDir, "child.jsonl"))).not.toThrow();
      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.stringContaining("record binding write failed"),
        expect.objectContaining({ detail: expect.objectContaining({ sessionFile: path.join(roDir, "child.jsonl") }) }),
      );
    } finally {
      fs.chmodSync(roDir, 0o755);
    }
  });
});

// ============================================================
// B. record-store 消费方（模拟重启后空内存——事件流折叠重建源）
// ============================================================

describe("[UF-1] record-store 据事件流折叠重建（跨重启空内存场景）", () => {
  let agentDir: string;
  let sessionsDir: string;
  let recordsDir: string;

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "record-binding-store-"));
    sessionsDir = getSubagentSessionDir(PARTITION_SID, agentDir);
    recordsDir = getSubagentRecordsDir(PARTITION_SID, agentDir);
    fs.mkdirSync(sessionsDir, { recursive: true });
  });

  afterEach(() => {
    // maxRetries：扫描尾 fire-and-forget sessions-index 写可能与删除并发
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 播种 in-flight 事件流（created 身份域 + bound 反查键，无落定帧）。 */
  function seedInFlightEvents(file: string, over: Partial<Parameters<typeof seedTerminalRecord>[1]> = {}): void {
    seedTerminalRecord(recordsDir, {
      id: "sa-bind-1",
      startedAt: STARTED_AT,
      agent: "general-purpose",
      task: "binding task",
      slug: "bind-test",
      rootSessionId: "root-session",
      boundSessionFile: file,
      inFlight: true,
      ...over,
    });
  }

  it("collectRecords：无 identity 子文件 + 事件流（bound 反查键）→ 重建 idle light（id/rootSessionId/sessionFile）", () => {
    const file = writePlainChildSession(sessionsDir);
    seedInFlightEvents(file);
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);

    const records = store.collectRecords(10, "all", undefined);
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.id).toBe("sa-bind-1");
    // [U3 / §3.2.4 重建单规则] 无落定事件 → idle + interrupted-by-restart 兜底
    expect(rec.status).toBe("idle");
    expect(rec.stopReason).toBe("interrupted-by-restart");
    expect(rec.rootSessionId).toBe("root-session");
    expect(rec.sessionFile).toBe(file);
    expect(rec.agent).toBe("general-purpose");
    expect(rec.task).toBe("binding task");
  });

  it("findLightById：冷启动空索引先 miss → collectRecords 全扫填充 → 索引命中（coldLookup 步骤 1 链）", () => {
    const file = writePlainChildSession(sessionsDir);
    seedInFlightEvents(file);
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);

    // 重启后 idToFile 未热：直查 miss
    expect(store.findLightById("sa-bind-1")).toBeUndefined();
    // 全扫兜底命中并填充 idToFile 索引
    expect(store.collectRecords(10, "all", undefined).map((r) => r.id)).toContain("sa-bind-1");
    // 索引回暖：后续直查命中（把跨重启每条 message 一次全扫降为 O(1)）
    const light = store.findLightById("sa-bind-1");
    expect(light?.id).toBe("sa-bind-1");
    expect(light?.sessionFile).toBe(file);
    expect(light?.status).toBe("idle");
  });

  it("rootSessionId 过滤仍生效：异树过滤排除折叠 record（session 隔离不因反查旁路）", () => {
    const file = writePlainChildSession(sessionsDir);
    seedInFlightEvents(file);
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);

    expect(store.collectRecords(10, "all", "other-root")).toHaveLength(0);
    expect(store.collectRecords(10, "all", "root-session")).toHaveLength(1);
  });

  it("无 identity 无事件流 → 不重建（负缓存语义保持，不误建幽灵 record）", () => {
    writePlainChildSession(sessionsDir);
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);
    expect(store.collectRecords(10, "all", undefined)).toHaveLength(0);
    expect(store.findLightById("sa-bind-1")).toBeUndefined();
  });

  it("[②B] 负缓存事件侧信号：bound 帧追加进既有事件文件且无 binding 写 → 下次扫描必须可见", async () => {
    // 时序（生产形态：spawn 未回填 → 首扫负缓存 → 回填写入 journal 记录）：负缓存条目没有 id、
    // 不能按 `<id>.events` 取戳，jsonl/binding 戳全不变——若无事件侧反查，回填后的
    // record 在磁盘扫描层永久不可见（列表侧有内存源遮蔽，archive 除名后即暴露）。
    const file = writePlainChildSession(sessionsDir);
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);
    // ① register（无 sessionFile——spawn 未回填）：事件文件只有 created 帧。
    const rec = createSubagentSession("sa-bind-1", {
      agent: "general-purpose",
      model: undefined,
      mode: "background",
      taskPrompt: "binding task",
      slug: "bind-test",
      startedAt: STARTED_AT,
      rootSessionId: "root-session",
    });
    await store.register(rec);
    // 首扫：内存源可见（running），但文件层身份反查 miss → 负缓存条目成形。
    const firstScan = store.collectRecords(10, "all", undefined);
    expect(firstScan).toHaveLength(1);
    expect(firstScan[0]!.sessionFile).toBeUndefined();

    // ② 回填：sessionFile 确定 + reportSessionTransition → record-bound 帧追加进既有
    //    事件文件（syncBoundEvent 只追加事件，不写 binding；同进程 noteFileToRecordId
    //    增量维护反查索引）。
    rec.sessionFile = file;
    store.reportSessionTransition(rec);

    // ③ 信号只能来自事件侧：`<file>.record-binding` 不存在（证明 binding 戳不可能
    //    是打破负缓存的信号源）。
    expect(fs.existsSync(`${file}${RECORD_BINDING_SIDECAR_EXT}`)).toBe(false);

    // ④ 除名内存源（archive 对 running record = 纯内存除名，零写侧），让末次扫描
    //    只走磁盘层：反查命中 → 打破负缓存 → 正常探测重建 → 可见。
    store.archive(rec);
    const records = store.collectRecords(10, "all", undefined);
    expect(records).toHaveLength(1);
    expect(records[0]!.id).toBe("sa-bind-1");
    expect(records[0]!.sessionFile).toBe(file);
  });
});

// ============================================================
// D. [H2 S3] 来源身份（origin/parentRunId）往返保真（写侧载荷 + 事件流读侧）
// ============================================================
//
// [身份换源第二步] 后读侧身份源 = 事件流（identityFromFold 检查归一，D 套件锁定）；
// binding 写侧载荷单源（identityBindingPayload）与 merge 更新（updateRecordBinding）
// 仍是生产写侧——本节锁定写侧检查归一行为（读侧检查 readRecordBinding 仍被
// merge-or-create 写点消费，损坏残留不误判成合法载荷）。

describe("[H2 S3] binding 身份侧 origin/parentRunId 往返保真（写侧载荷）", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "record-binding-origin-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("读侧检查归一：origin=workflow + parentRunId 保真；缺省 → undefined；非法值 → undefined", () => {
    const sessionFile = path.join(dir, "child.jsonl");
    fs.writeFileSync(sessionFile, "{}\n", "utf-8");

    // 往返保真（正例）
    writeBindingFixture(sessionFile, { origin: "workflow", parentRunId: "run-77" });
    expect(readRecordBinding(sessionFile)).toMatchObject({ origin: "workflow", parentRunId: "run-77" });

    // 缺省负向（存量 binding 零迁移）：undefined = "tool" 语义
    writeBindingFixture(sessionFile);
    const absent = readRecordBinding(sessionFile)!;
    expect(absent.origin).toBeUndefined();
    expect(absent.parentRunId).toBeUndefined();

    // 非法值负向（字面量检查，对齐 readEntryOriginFields）
    for (const badOrigin of ["bogus", 1, null]) {
      writeBindingFixture(sessionFile, { origin: badOrigin as unknown as "workflow" });
      expect(readRecordBinding(sessionFile)!.origin).toBeUndefined();
    }
    writeBindingFixture(sessionFile, { parentRunId: 42 as unknown as string });
    expect(readRecordBinding(sessionFile)!.parentRunId).toBeUndefined();
  });

  it("[H2 A3] updateRecordBinding merge 更新 usage 快照：合法值保真、非法检查、binding 缺失不造新", () => {
    const sessionFile = path.join(dir, "child-usage.jsonl");
    fs.writeFileSync(sessionFile, "{}\n", "utf-8");

    // binding 缺失 → 跳过不造新（updateRecordBinding 不承担身份创建职责）
    updateRecordBinding(sessionFile, { totalTokens: 100 });
    expect(readRecordBinding(sessionFile)).toBeUndefined();

    // 合并语义：既有身份字段不动，usage 快照写入
    writeBindingFixture(sessionFile, { origin: "workflow", parentRunId: "run-u" });
    updateRecordBinding(sessionFile, { totalTokens: 1234, turns: 3, endedAt: 999 });
    expect(readRecordBinding(sessionFile)).toMatchObject({
      recordId: "sa-bind-1", // 身份字段保留
      origin: "workflow",
      totalTokens: 1234,
      turns: 3,
      endedAt: 999,
    });

    // 非法值检查：写侧不会写非法值（类型约束），读侧对磁盘垃圾值归一 undefined
    fs.writeFileSync(
      `${sessionFile}${RECORD_BINDING_SIDECAR_EXT}`,
      JSON.stringify({
        v: 1, recordId: "sa-bind-1", agent: "a", task: "t", mode: "background",
        startedAt: STARTED_AT, depth: 0, slug: "s", model: "m", worktree: false,
        totalTokens: "garbage", turns: null, endedAt: false,
      }),
      "utf-8",
    );
    const guarded = readRecordBinding(sessionFile)!;
    expect(guarded.totalTokens).toBeUndefined();
    expect(guarded.turns).toBeUndefined();
    expect(guarded.endedAt).toBeUndefined();
  });
});

// ============================================================
// D2. [H2 S3] 来源身份经事件载荷往返保真（读侧——折叠重建端到端）
// ============================================================
//
// Gate B S3 FAIL 根因的现行承载（[身份换源第二步] 后）：origin/parentRunId 随
// record-created 帧落事件流，读侧检查归一在 identityFromFold（折叠身份派生视图）。
// 本套件锁定：帧载荷 → 折叠重建 → 过滤（collectRecords 缺省排除 / includeWorkflow
// + parentRunId 下钻可见）链路。binding 写侧的同字段载荷单源性由 E 套件锁定。

describe("[H2 S3] record-store 据事件流重建 origin（D1 派生视图过滤端到端）", () => {
  let agentDir: string;
  let sessionsDir: string;
  let recordsDir: string;

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "record-binding-origin-store-"));
    sessionsDir = getSubagentSessionDir(PARTITION_SID, agentDir);
    recordsDir = getSubagentRecordsDir(PARTITION_SID, agentDir);
    fs.mkdirSync(sessionsDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("created 帧(workflow) → collectRecords 重建 origin/parentRunId 保真；缺省过滤排除；includeWorkflow / parentRunId 下钻可见", () => {
    const file = writePlainChildSession(sessionsDir);
    seedTerminalRecord(recordsDir, {
      id: "sa-bind-1",
      startedAt: STARTED_AT,
      origin: "workflow",
      parentRunId: "wf-run-1",
      boundSessionFile: file,
      inFlight: true,
    });
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);

    // 默认 list（includeWorkflow 缺省 false）：workflow record 被排除（S3 FAIL 的验收侧）
    expect(store.collectRecords(10, "all", undefined)).toHaveLength(0);
    // includeWorkflow:true：可见且字段保真
    const visible = store.collectRecords(10, "all", undefined, true);
    expect(visible).toHaveLength(1);
    expect(visible[0]!.origin).toBe("workflow");
    expect(visible[0]!.parentRunId).toBe("wf-run-1");
    // W2/W3 下钻：按 parentRunId 显式查询命中
    expect(store.collectRecordsByParentRunId("wf-run-1", 10).map((r) => r.id)).toEqual(["sa-bind-1"]);
  });

  it("created 帧(tool 缺省) → 重建 origin undefined，默认 list 保留（零迁移）", () => {
    const file = writePlainChildSession(sessionsDir);
    seedTerminalRecord(recordsDir, {
      id: "sa-bind-1",
      startedAt: STARTED_AT,
      boundSessionFile: file,
      inFlight: true,
    });
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);

    const records = store.collectRecords(10, "all", undefined);
    expect(records).toHaveLength(1);
    expect(records[0]!.origin).toBe("tool"); // 事件帧词表恒显式（created.origin 必填）——tool 缺省形态落盘即显式 "tool"
    expect(records[0]!.parentRunId).toBeUndefined();
  });

  it("归档（settled 落定）后重建仍保 origin：终态 workflow record 默认 list 不出现（S3 真机场景）", () => {
    const file = writePlainChildSession(sessionsDir);
    seedTerminalRecord(recordsDir, {
      id: "sa-bind-1",
      startedAt: STARTED_AT,
      origin: "workflow",
      parentRunId: "wf-run-2",
      boundSessionFile: file,
      stopReason: "disconnected",
    });
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);

    expect(store.collectRecords(10, "all", undefined)).toHaveLength(0);
    const visible = store.collectRecords(10, "all", undefined, true);
    expect(visible).toHaveLength(1);
    expect(visible[0]!.status).toBe("idle");
    expect(visible[0]!.origin).toBe("workflow");
    expect(visible[0]!.parentRunId).toBe("wf-run-2");
  });

  it("[② 读侧换源] 落定事件承载统计：collectRecords 重建 light 恢复 totalTokens/turns/endedAt（list 面不再恒 0）", () => {
    const file = writePlainChildSession(sessionsDir);
    seedTerminalRecord(recordsDir, {
      id: "sa-bind-1",
      startedAt: STARTED_AT,
      origin: "workflow",
      parentRunId: "wf-run-u",
      boundSessionFile: file,
      stopReason: "disconnected",
      turns: 4,
      totalTokens: 60725,
      endedAt: STARTED_AT + 55_000,
    });
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);

    const visible = store.collectRecords(10, "all", undefined, true);
    expect(visible).toHaveLength(1);
    expect(visible[0]!.totalTokens).toBe(60725);
    expect(visible[0]!.turns).toBe(4);
    expect(visible[0]!.endedAt).toBe(STARTED_AT + 55_000);
  });

  it("[② 读侧换源] 在途无落定（存量形态）→ 不派生，保持 light 缺省 0/0/undefined", () => {
    const file = writePlainChildSession(sessionsDir);
    seedTerminalRecord(recordsDir, {
      id: "sa-bind-1",
      startedAt: STARTED_AT,
      boundSessionFile: file,
      inFlight: true,
    });
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);

    const records = store.collectRecords(10, "all", undefined);
    expect(records).toHaveLength(1);
    expect(records[0]!.totalTokens).toBe(0);
    expect(records[0]!.turns).toBe(0);
    expect(records[0]!.endedAt).toBeUndefined();
  });
});

// ============================================================
// E. [W0 / D1] binding 轴 stepIndex 往返（生产构造点 → 载荷）+ 折叠重建读侧
// ============================================================
//
// 禁经 state-marker 原语（writeRecordBinding）手构 fixture 断言——原语只验证
// schema/normalize 白名单（U0 已覆盖），载荷构造才是生产链路。本套件锁定两个
// 生产构造点的载荷含 stepIndex（写侧——run 视图关联键的落盘路径），以及读侧
// （[身份换源第二步] 后 = created 帧折叠重建）不丢字段。

describe("[W0 / D1] binding 载荷 stepIndex（生产构造点）与折叠重建读侧", () => {
  let agentDir: string;
  let sessionsDir: string;
  let recordsDir: string;
  let service: SubagentService;

  beforeEach(() => {
    for (const k of IDENTITY_ENV_KEYS) delete process.env[k];
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "record-binding-stepidx-"));
    // 生产 store 目录经 getSubagentSessionDir(resolveStoreRootSessionId())（env dataDir
    // 兜底）解析——stubEnv 把写删目标收进本 mkdtemp 目录（自建自删红线）。
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", agentDir);
    sessionsDir = getSubagentSessionDir(PARTITION_SID, agentDir);
    recordsDir = getSubagentRecordsDir(PARTITION_SID, agentDir);
    fs.mkdirSync(sessionsDir, { recursive: true });
    clearEngines();
    registerFakePiEngine();
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    service = new SubagentService({ cwd: agentDir, modelService });
    service.initSession({ pi: makePi(), sessionId: "root-session" });
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    vi.unstubAllEnvs();
    for (const k of IDENTITY_ENV_KEYS) delete process.env[k];
  });

  /** workflow record fixture（sessionFile 预先落盘并回填 record——锚基底可写）。 */
  function makeWorkflowRecord(id: string, sessionFile: string, stepIndex: number): SubagentSession {
    const base = createSubagentSession(id, {
      agent: "general-purpose",
      model: "prov/model-1",
      mode: "background",
      taskPrompt: "workflow task",
      slug: "wf-step",
      startedAt: STARTED_AT,
      rootSessionId: "root-session",
      controller: new AbortController(),
    });
    fs.writeFileSync(sessionFile, "{}\n", "utf-8");
    // 锚基底回填（run 应答回填点的等价形态——writeBindingForRecord 从 record.sessionFile 取锚）
    base.sessionFile = sessionFile;
    return { ...base, origin: "workflow", parentRunId: "wf-run-step", stepIndex };
  }

  it("writeBindingForRecord 载荷含 stepIndex（spawn 回填点生产构造器）", () => {
    const sessionFile = path.join(agentDir, "wf-step-write.jsonl");
    const record = makeWorkflowRecord("sa-step-write", sessionFile, 4);
    // 生产构造点：run 应答回填点统一入口（RunOrchestration.writeBindingForRecord）
    const runOrchestration = (service as unknown as {
      runOrchestration: { writeBindingForRecord(r: SubagentSession): void };
    }).runOrchestration;
    runOrchestration.writeBindingForRecord(record);

    const binding = readRecordBinding(sessionFile);
    expect(binding).toMatchObject({
      recordId: "sa-step-write",
      origin: "workflow",
      parentRunId: "wf-run-step",
      stepIndex: 4,
    });
  });

  it("fullBindingPayload 载荷含 stepIndex（settle merge-or-create 的 create 路径 / reopen 新锚构造器）", () => {
    const sessionFile = path.join(agentDir, "wf-step-full.jsonl");
    const record = makeWorkflowRecord("sa-step-full", sessionFile, 12);
    const payload = fullBindingPayload(record, undefined);
    expect(payload.stepIndex).toBe(12);
    expect(payload.origin).toBe("workflow");
    expect(payload.parentRunId).toBe("wf-run-step");
    // 无 stepIndex record（tool 来源 / 旧调用方）→ 载荷 undefined（序列化自然缺省）
    const toolRecord = createSubagentSession("sa-step-none", {
      agent: "general-purpose",
      model: "prov/model-1",
      mode: "background",
      taskPrompt: "tool task",
      slug: "tool",
      startedAt: STARTED_AT,
      rootSessionId: "root-session",
      controller: new AbortController(),
    });
    expect(fullBindingPayload(toolRecord, undefined).stepIndex).toBeUndefined();
  });

  it("[身份换源第二步] 折叠重建保字段：无 identity entry 子文件 + created 帧（origin/stepIndex）→ collectRecords 重建 stepIndex 保真", () => {
    // engine-CLI 化子文件（无身份 entry）——身份域来自事件流 created 帧。
    const file = writePlainChildSession(sessionsDir);
    seedTerminalRecord(recordsDir, {
      id: "sa-bind-1",
      startedAt: STARTED_AT,
      origin: "workflow",
      parentRunId: "wf-run-step",
      stepIndex: 2,
      boundSessionFile: file,
      inFlight: true,
    });

    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);
    const visible = store.collectRecords(10, "all", undefined, true);
    expect(visible).toHaveLength(1);
    expect(visible[0]!.origin).toBe("workflow");
    expect(visible[0]!.parentRunId).toBe("wf-run-step");
    expect(visible[0]!.stepIndex).toBe(2);
  });

  it("created 帧无 stepIndex（tool 来源形态）→ 重建归一 undefined（run 视图检查的上游形态）", () => {
    const file = writePlainChildSession(sessionsDir);
    seedTerminalRecord(recordsDir, {
      id: "sa-bind-1",
      startedAt: STARTED_AT,
      origin: "workflow",
      parentRunId: "wf-run-old",
      boundSessionFile: file,
      inFlight: true,
    });
    const store = new SubagentRecordStore(() => sessionsDir, undefined, undefined, () => recordsDir);

    const visible = store.collectRecords(10, "all", undefined, true);
    expect(visible).toHaveLength(1);
    expect(visible[0]!.origin).toBe("workflow");
    expect(visible[0]!.stepIndex).toBeUndefined();
  });
});

// ============================================================
// C. SubagentService 集成（写入点 + 跨重启全链）
// ============================================================

interface ServiceInternals { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
  store: SubagentRecordStore;
}

/** chatMode 续聊 record（首回合已完成、等待续聊；sessionFile 预置在指定目录）。 */
function makeChatRecord(id: string, sessionFile: string): SubagentSession {
  const record = createSubagentSession(id, {
    agent: "general-purpose",
    model: "prov/model-1",
    thinkingLevel: "low",
    mode: "background",
    taskPrompt: "initial task",
    slug: "cont",
    startedAt: 1000,
    rootSessionId: "root-session",

    controller: new AbortController(),
  });
  record.executionPhase = "running";
  record.roundIndex = 1;
  record.sessionFile = sessionFile;
  fs.writeFileSync(sessionFile, "{}\n", "utf-8");
  return record;
}

describe("[UF-1] SubagentService 集成：回填点绑定落盘 + 跨重启 message 链", () => {
  let agentDir: string;
  let sessionsDir: string;
  let service: SubagentService;
  let store: SubagentRecordStore;
  let fake: FakePiEnginePort;
  let readOnlyDir: string | undefined;

  beforeEach(() => {
    for (const k of IDENTITY_ENV_KEYS) delete process.env[k];
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "record-binding-svc-"));
    // 生产 store 目录经 getSubagentSessionDir(resolveStoreRootSessionId())（env dataDir
    // 兜底）解析——stubEnv 把写删目标收进本 mkdtemp 目录（自建自删红线）。
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", agentDir);
    sessionsDir = getSubagentSessionDir(PARTITION_SID, agentDir);
    fs.mkdirSync(sessionsDir, { recursive: true });
    clearEngines();
    fake = registerFakePiEngine();
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    service = new SubagentService({ cwd: agentDir, modelService });
    service.initSession({ pi: makePi(), sessionId: "root-session" });
    store = (service as unknown as ServiceInternals).store;
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
    _resetCoreSpawnedChildrenMirrorForTest();
    // 只读目录先恢复权限再删（⑤用例的绑定写失败情形）
    if (readOnlyDir !== undefined) {
      fs.chmodSync(readOnlyDir, 0o755);
      readOnlyDir = undefined;
    }
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    vi.unstubAllEnvs();
    for (const k of IDENTITY_ENV_KEYS) delete process.env[k];
  });

  it("① chat 回合 run 应答回填点触发绑定落盘：载荷 = recordId/rootSessionId/round 快照", async () => {
    const sessionFile = path.join(agentDir, "sa-bind-live-session.jsonl");
    const record = makeChatRecord("sa-bind-live", sessionFile);
    await store.register(record);

    await service.chatActions.deliverChatMessage(record, "second round");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    fake.runs[0]!.settle({ content: "second round reply", sessionFile });

    // 回合应答（= L2797 回填点）后绑定在盘，身份域与 record 对齐
    await vi.waitFor(() => expect(fs.existsSync(`${sessionFile}${RECORD_BINDING_SIDECAR_EXT}`)).toBe(true), { interval: 1 });
    // 回合正常收尾（绑定写不影响派发主路径）——先等回合结束 round+1 完成，再读快照
    //（[A-lite] 回合结束 settleRound 亦 merge binding，读取须在回合结束收尾后无竞态）。
    await vi.waitFor(() => expect(record.roundIndex).toBe(2), { interval: 1 });
    const binding = readRecordBinding(sessionFile);
    expect(binding).toMatchObject({
      v: 1,
      recordId: "sa-bind-live",
      rootSessionId: "root-session",

      // [A-lite] 回合结束 settleRound 亦 merge 快照（U7 水合口径）——binding.round
      // = 回合结束 round+1 后最新值（原「回填点写点时点快照、round 滞后一拍」由回合结束
      // 快照增补覆盖，与 settleSession settleSnapshotPatch 同构）。
      round: 2,
      agent: "general-purpose",
      model: "prov/model-1",
    });
    // [two-state-convergence U4/D3] 回合结束翻边 idle（idle 即 resumable）。
    expect(record.executionPhase).toBe("idle");
  });

  it("⑤ 绑定写失败（只读目录）不阻塞派发主路径：回合正常 settle，仅 warn", async () => {
    readOnlyDir = path.join(agentDir, "ro-binding");
    fs.mkdirSync(readOnlyDir, { recursive: true });
    const sessionFile = path.join(readOnlyDir, "sa-bind-ro-session.jsonl");
    const record = makeChatRecord("sa-bind-ro", sessionFile); // makeChatRecord 内部落 sessionFile（此刻目录仍可写）
    fs.chmodSync(readOnlyDir, 0o555); // 回合应答（绑定写点）前锁只读——写失败情形就位
    await store.register(record);

    await service.chatActions.deliverChatMessage(record, "round on read-only dir");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    fake.runs[0]!.settle({ content: "reply", sessionFile });

    // 主路径不受影响：回填推进 + 回合结束收尾照常
    await vi.waitFor(() => expect(record.roundIndex).toBe(2), { interval: 1 });
    expect(record.sessionFile).toBe(sessionFile);
    // 记录侧如实留痕：绑定缺失 + warn
    expect(fs.existsSync(`${sessionFile}${RECORD_BINDING_SIDECAR_EXT}`)).toBe(false);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("record binding write failed"),
      expect.anything(),
    );
  });

  it("③ 跨重启全链：事件流 fixture → getRecordForAction 重建 register → deliverChatMessage 续写原文件", async () => {
    const file = writePlainChildSession(sessionsDir);
    // 身份源 = 事件流（[身份换源第二步]）：created 身份域 + bound 反查键（在途形态，
    // 与重启前「等待续聊」语义一致）。
    seedTerminalRecord(getSubagentRecordsDir(PARTITION_SID, agentDir), {
      id: "sa-bind-1",
      startedAt: STARTED_AT,
      rootSessionId: "root-session",
      boundSessionFile: file,
      inFlight: true,
    });

    // 重启形态：内存空，冷查链（findLightById miss → collectRecords 折叠重建）命中
    const record = service.chatActions.getRecordForAction("sa-bind-1");
    expect(record.sessionFile).toBe(file);
    expect(record.rootSessionId).toBe("root-session");
    expect(record.executionPhase).toBe("running");
    expect(store.getMutable("sa-bind-1")).toBe(record); // register 生效

    // 可 message：续聊 run 以原 sessionFile 为 resume 锚点（续写原文件）。
    // chat 会话形态参数挂在 EngineRunContext（协议 run.params.chat 的承载位），非 task。
    await service.chatActions.deliverChatMessage(record, "resume after restart");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    const chatParams = fake.runs[0]!.ctx.resume;
    expect(chatParams?.resume?.sessionRef["sessionFile"]).toBe(file);
    expect(chatParams?.recordId).toBe("sa-bind-1");
  });

  it("④ [U4 万物可续] 折叠终态（settled 落定）→ getRecordForAction 重建放行（终态单向语义随终态概念消亡）", async () => {
    const file = writePlainChildSession(sessionsDir);
    writeBindingFixture(file);
    seedTerminalRecord(getSubagentRecordsDir(PARTITION_SID, agentDir), {
      id: "sa-bind-1",
      startedAt: STARTED_AT,
      rootSessionId: "root-session",
      boundSessionFile: file,
      stopReason: "disconnected",
    });

    // [U4 / §3.2.3] 终态落定只是展示位：折叠身份在 + 锚可解析 → 冷查重建
    // 注册放行（终态单向语义随终态概念消亡），续聊 resume 续写原文件。
    const record = service.chatActions.getRecordForAction("sa-bind-1");
    expect(record.executionPhase).toBe("running");
    expect(store.getMutable("sa-bind-1")).toBe(record);
  });
});

}

// ══════ 来源: src/execution/__tests__/subagent-service.test.ts ══════

// src/__tests__/subagent-service.test.ts
//
// SubagentService 生命周期 + 公共 API 边界测试（[H3/R5 测试归位] 本文件为壳级测试：
// 装配 / dispose 编排 / 转发侧 / 跨域 emit 记录。run 域 execute 入口用例已迁
// run-orchestration.test.ts；ModelConfigService ctxModel 缓存已迁
// model-config-service.test.ts）。
//
// 范围:initSession / dispose / query / cancel / listRunning / collectRecords /
// onChange / assertReady -- 这些不依赖动态 import Pi SDK(getSdk)。
//
// execute() 因 buildSessionRunnerContext 会动态 import session-runner → getSdk(),
// 在单测环境无法提供真实 SDK,留给集成测试(见文件末尾 TODO)。
//
// 策略:用真实 ModelConfigService 指向 os.tmpdir() 空目录(loadGlobalConfig
// 对不存在文件返回默认配置,AgentRegistry 空目录也安全),mock PiLike。
//
// [round5-g 合并产物] 吸收 SubagentService 壳级行为姊妹件四件（logger 桩提升为
// 公共；makeTmpAgentDir 统一用本文件版；parent-guard 的 ServiceInternals 改名
// ParentGuardInternals 消歧）：
// - delivery-methods.test.ts（chat 投递车道与并发检查）
// - subagent-service-notify-gate.test.ts（notify 门二元组）
// - subagent-service-parent-guard.test.ts（getRecordForAction 直接父校验）
// - subagent-service-model-switch.test.ts（setModel 壳接线）
{
// ── 工具:建临时 agentDir + 真实 ModelConfigService ──

function makeTmpAgentDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-test-"));
  // agentDir/subagents/ 子目录(config 默认路径会用,空即可)
  return dir;
}

function makeModelService(agentDir: string): ModelConfigService {
  return new ModelConfigService({ agentDir, cwd: agentDir });
}

describe("SubagentService", () => {
  let agentDir: string;
  let modelService: ModelConfigService;
  // [round6 慢用例治理] 删除推迟 afterAll：每例 mkdtempSync 独占目录（隔离不变——
  // stubEnv 收进各自目录，records 树仍零共享）。
  const mainAgentDirs: string[] = [];

  beforeEach(() => {
    agentDir = makeTmpAgentDir();
    mainAgentDirs.push(agentDir);
    modelService = makeModelService(agentDir);
    // [session-store-layout-inversion] 生产 store 目录经
    // getSubagentSessionDir(resolveStoreRootSessionId())（env dataDir 兜底）解析——
    // stubEnv 把写删目标收进本 mkdtemp 目录并保证用例间零残留（本文件用例绑同一
    // initSession sid "s1"，不注入则 records 树跨用例共享、重建互染，空目录断言漂移）。
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", agentDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    for (const d of mainAgentDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  // ============================================================
  // 构造 + 生命周期
  // ============================================================

  describe("构造 + 生命周期", () => {
    it("构造不抛错(空 agentDir,默认 config)", () => {
      expect(() => new SubagentService({ cwd: agentDir, modelService })).not.toThrow();
    });

    it("未 initSession 时 findRecord/cancel 抛 'pi not injected'", () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      expect(() => service.queries.findRecord("any")).toThrow(/pi not injected/);
      expect(() => service.cancel("any")).toThrow(/pi not injected/);
    });

    it("initSession 后 assertReady 通过(findRecord 不再抛 pi 错,返回 undefined)", () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });
      // findRecord 现在能过 assertReady,但 record 不存在 → 返回 undefined
      expect(service.queries.findRecord("missing")).toBeUndefined();
    });

    it("dispose 后 findRecord 抛含 'disposed' 且带恢复指引", () => {
      // [HISTORICAL] 旧实现只抛 "hub disposed"--无信息,调用方和 AI 盲猜。
      // 现错误信息必须含原因 + 恢复指引,让 AI/user 知道要重启会话而非重试。
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });
      service.dispose();
      expect(() => service.queries.findRecord("any")).toThrow(/disposed/);
      expect(() => service.queries.findRecord("any")).toThrow(/session ended|session_start|new session/i);
    });

    it("dispose 回收 session 句柄：替换窗口内迟到的写侧不触达 stale pi（不崩进程）", () => {
      // [HISTORICAL] 2026-09-22 真机崩溃（登记见 已归档设计档案 §1.4，已根治）：
      // session 替换（newSession/fork）后 pi 旧 handle 全方法抛 stale 错（runner.invalidate
      // → assertActive），单例 Service 的 _pi 残留指向旧 session——替换窗口内迟到的
      // 异步收尾（回合结束 settleRound 簿记⑧ pending 注销 / 迟到 register 的 appendEntry）
      // 触达它即抛未捕获异常崩 runtime。根治 = dispose 尾部 invalidatePiBinding 作废
      // 绑定（_piUsable 翻假 + store pi 置 null），消费点经 `pi?.` 短路为 no-op。
      const STALE_MSG = "This extension ctx is stale after session replacement or reload.";
      const stalePi = makePi();
      stalePi.appendEntry.mockImplementation(() => {
        throw new Error(STALE_MSG);
      });
      stalePi.events.emit.mockImplementation(() => {
        throw new Error(STALE_MSG);
      });
      stalePi.sendMessage.mockImplementation(() => {
        throw new Error(STALE_MSG);
      });

      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: stalePi, sessionId: "s1" });
      service.dispose();
      // dispose 后 queries 面被 disposed 检查拦截（上一用例锚定），迟到写侧走 store 直驱
      const store = Reflect.get(service, "store") as SubagentRecordStore;

      // 替换窗口内迟到的 record 写侧（形态：dispose 未覆盖到的 running record 收尾）
      const record = createSubagentSession("late-round", {
        agent: "general-purpose",
        model: "test/model",
        mode: "background",
        taskPrompt: "late task",
        slug: "late",
        startedAt: 1_000_000,
        rootSessionId: "s1",
      });
      // register 的 appendEntry 上报 + settleRound 簿记⑧ pending 注销——句柄已回收，
      // 两路都不触达 stale pi（修复前：直接抛 STALE_MSG → 崩进程）
      expect(() => store.register(record)).not.toThrow();
      expect(() =>
        store.settleRound("late-round", { kind: "success", content: "late round done" }),
      ).not.toThrow();
      // 簿记⑧ 确实走到了（record 翻边 idle）——no-op 是句柄短路不是路径没走
      expect(Reflect.get(store, "records").get("late-round").status).toBe("idle");
    });

    it("dispose 幂等(多次调用不抛)", () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });
      expect(() => {
        service.dispose();
        service.dispose();
        service.dispose();
      }).not.toThrow();
    });

    it("initSession 可 revive 已 dispose 的 service", () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });
      service.dispose();
      // revive
      service.initSession({ pi: makePi(), sessionId: "s2" });
      // 现在 assertReady 又通过(findRecord 返回 undefined 而非 disposed)
      expect(service.queries.findRecord("any")).toBeUndefined();
    });
  });

  // ============================================================
  // findRecord / cancel 边界
  // ============================================================

  describe("findRecord / cancel 边界 (T4)", () => {
    it("findRecord 不存在的 id 返回 undefined", () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });
      expect(service.queries.findRecord("nonexistent-id")).toBeUndefined();
    });

    it("cancel 不存在的 id 返回 false(不抛错,boolean 契约不变)", () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });
      expect(service.cancel("nonexistent-id")).toBe(false);
    });
  });

  // ============================================================
  // 状态查询
  // ============================================================

  describe("状态查询", () => {
    // [D4] listRunning 已从 Service 删除（零生产调用方）——初始空态语义由
    // collectRecords 用例与 store 层 listRunning 测试覆盖。

    it("collectRecords 返回数组(空 sessions 目录时为空)", () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });
      const records = service.queries.collectRecords(100);
      expect(records).toEqual([]);
    });

    it("onChange 返回 unsubscribe 函数,调用后停止通知", async () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });
      const listener = vi.fn();
      const unsubscribe = service.queries.onChange(listener);
      expect(typeof unsubscribe).toBe("function");
      // 正向通路：store 变更必须通知 listener（通知链断裂时此处红——
      // 修复前本用例只验 unsubscribe 可调用，「停止通知」无从验证）
      const store = Reflect.get(service, "store") as SubagentRecordStore;
      const record = createSubagentSession("notify-probe", {
        agent: "general-purpose",
        model: "test/model",
        mode: "background",
        slug: "notify-probe",
        taskPrompt: "notify probe",
        startedAt: 1_000_000,
        rootSessionId: "s1",
      });
      await store.register(record);
      expect(listener).toHaveBeenCalledTimes(1);
      // 退订后变更不再通知
      unsubscribe();
      await store.register(
        createSubagentSession("notify-probe-2", {
          agent: "general-purpose",
          model: "test/model",
          mode: "background",
          slug: "notify-probe-2",
          taskPrompt: "notify probe 2",
          startedAt: 1_000_000,
          rootSessionId: "s1",
        }),
      );
      expect(listener).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================
  // resolveModel 代理
  // ============================================================

  describe("resolveModel 代理", () => {
    it("代理到 modelService.resolveModel(未 init 时抛错)", () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });
      // 未 init modelRegistry → resolveModel 拋错(fail-fast)
      expect(() => service.resolveModel("worker")).toThrow(/modelRegistry not injected/);
    });
  });

  // ============================================================
  // 进程单例访问器
  // ============================================================

  describe("进程单例访问器", () => {
    // 保存/恢复单例,避免污染其他测试(setSubagentService 类型不接受 null)
    const original = getSubagentService();
    afterEach(() => {
      if (original) setSubagentService(original);
    });

    it("setSubagentService / getSubagentService 读写一致", async () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      setSubagentService(service);
      expect(getSubagentService()).toBe(service);
    });
  });

  // ============================================================
  // dispose abort 子进程（R0-D：孤儿进程治理）
  // ============================================================
  //
  // [R0] 进程退出路径：SubagentService.dispose 调 store.abortRunningControllers()，
  // 触发所有 running background record 的 controller.abort() → runSpawn signal listener
  // → child.kill("SIGTERM")，防止主进程退出后 background 子进程成孤儿。
  //
  // 被测方法在 service 层，不需要 mock spawn——直接构造 record 注册到 store。
  // store 是 private 字段，用 Reflect.get 取（与 execute-nesting.test.ts 访问 pool 同模式）。

  describe("dispose abort 子进程 (R0-D)", () => {
    /** 从 service 取出 private store（测试注入 running record 用）。 */
    function getStore(service: SubagentService): SubagentRecordStore {
      return Reflect.get(service, "store") as SubagentRecordStore;
    }

    /** 构造一个 running background record（带 controller）并注册到 store。 */
    async function registerRunningBackground(service: SubagentService, id: string): Promise<SubagentSession> {
      const controller = new AbortController();
      const record = createSubagentSession(id, {
        agent: "general-purpose",
        model: "test/model",
        mode: "background",
        slug: "t",
        taskPrompt: "long task",
        startedAt: 1_000_000,
        rootSessionId: "s1",
        controller,
      });
      // createSubagentSession 默认 status="running"；background record 持有 controller。
      await getStore(service).register(record);
      return record;
    }

    /** 构造一个 running sync record（无 controller）并注册到 store。 */
    async function registerRunningSync(service: SubagentService, id: string): Promise<SubagentSession> {
      const record = createSubagentSession(id, {
        agent: "general-purpose",
        model: "test/model",
        mode: "background",
        taskPrompt: "sync task",
        slug: "test",
        startedAt: 1_000_000,
        rootSessionId: "s1",
        // sync 不传 controller → controller === undefined
      });
      await getStore(service).register(record);
      return record;
    }

    /** 构造一个终态 background record 并注册（用于「无 running」场景）。 */
    async function registerTerminalBackground(service: SubagentService, id: string): Promise<SubagentSession> {
      const controller = new AbortController();
      const record = createSubagentSession(id, {
        agent: "general-purpose",
        model: "test/model",
        mode: "background",
        slug: "t",
        taskPrompt: "done task",
        startedAt: 1_000_000,
        rootSessionId: "s1",
        controller,
      });
      // 直接改 status 模拟终态（不走 CAS——测试不关心状态机，只关心 dispose 的 abort 过滤）
      record.executionPhase = "idle";
      await getStore(service).register(record);
      return record;
    }

    it("dispose 时有 running background record → controller 被 abort", async () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });

      const record = await registerRunningBackground(service, "bg-1");

      // 前置：dispose 前 controller 未 abort
      expect(record.controller!.signal.aborted).toBe(false);

      service.dispose();

      // dispose 后 controller 被 abort → runSpawn 的 signal listener 会 kill 子进程
      expect(record.controller!.signal.aborted).toBe(true);
    });

    it("dispose 时无 running record → 不报错，正常清理", async () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });

      // 全是终态 record（无 running），dispose 不应抛
      await registerTerminalBackground(service, "bg-done-1");

      expect(() => service.dispose()).not.toThrow();
    });

    it("dispose 已 dispose → 幂等（重复调用不抛，不重复 abort）", async () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });

      const record = await registerRunningBackground(service, "bg-2");

      service.dispose();
      expect(record.controller!.signal.aborted).toBe(true);

      // 第二次 dispose：service 已 _disposed，early-return，abortRunningControllers 不再调
      // （即使调了也无害——已 abort 的 controller.abort() 是幂等 noop）
      expect(() => service.dispose()).not.toThrow();
      expect(record.controller!.signal.aborted).toBe(true);
    });

    it("sync record（无 controller）→ dispose 跳过（不因 undefined controller 出错）", async () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });

      // sync record 的 controller 是 undefined，running 状态下 dispose 不应抛
      // （abortRunningControllers 检查 r.controller 才 abort，sync 跳过）
      // [C1] sync record 的状态清理走 disposeAllRecords（parent-shutdown）的
      //      killRecordChildWithEscalation 记录（镜像置死，不发进程信号）；真实终止
      //      在引擎进程内（stdin-EOF 自灭链），宿主侧无 kill 动作。
      const syncRecord = await registerRunningSync(service, "sync-1");
      expect(syncRecord.controller).toBeUndefined();

      expect(() => service.dispose()).not.toThrow();
    });
  });

  // ============================================================
  // dispose uiRequestHandler stub（dispose-cleanup Minor 优化1）
  // ============================================================
  //
  // [背景] Pi 单进程 session 串行接管。session A shutdown 发 SIGTERM 后、子进程彻底
  // close 前（graceful shutdown 窗口几十~几百 ms），子进程的 trailing extension_ui_request
  // 仍会被父进程 pump 解析，调到 A 的 handler 闭包（仍持有 A 的 ctx）。旧实现 dispose 不清
  // uiRequestHandler，该闭包触发 inproc UI 请求队列（已删） catch 分支打 `[subagents] uiRequestHandler
  // threw` 误导性 console.error。dispose 现注入 stub（始终返回 {cancelled:true}），让 trailing
  // ui_request 干净降级，不再走旧 handler 闭包。
  //
  // 被测点是 SubagentService.dispose 内的 setUiRequestHandler(stub)。uiRequestHandler 是
  // private 字段，用 Reflect.get 取（与 R0-D 块访问 store 同模式）。

  describe("dispose uiRequestHandler stub (dispose-cleanup)", () => {
    /** 从 service 取出 private uiRequestHandler（trailing ui_request 实际调用入口）。
     *  [R1 深绑改写] uiRequestHandler 随域 #2 聚合迁入 SessionBaselines，深绑路径改为
     *  service → baselines 聚合实例（断言对象与强度不变，路径对齐终态结构）。 */
    function getHandler(service: SubagentService): UiRequestHandler | undefined {
      return (Reflect.get(service, "baselines") as { uiRequestHandler: UiRequestHandler | undefined }).uiRequestHandler;
    }

    /** 最小 UiRequest（method 无关紧要——stub 不论 method 一律返回 cancelled）。 */
    function makeTrailingRequest(id: string): UiRequest {
      return { method: "notify", id };
    }

    it("dispose 后 uiRequestHandler 被 stub 替换，调用返回 {cancelled:true} 不抛错", async () => {
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });

      service.dispose();

      const handler = getHandler(service);
      expect(handler).toBeDefined();
      // 模拟 dispose 后子进程 trailing ui_request 被父进程 pump 调到 handler
      await expect(handler!(makeTrailingRequest("trailing-1"))).resolves.toEqual({ cancelled: true });
    });

    it("dispose stub 覆盖旧 handler：trailing ui_request 不产生 [subagents] console.error 噪声", async () => {
      // 模拟 session A 的真实 handler 闭包——在 ctx 已 disposed 后调用会抛错
      const staleHandler: UiRequestHandler = async () => {
        throw new Error("stale ctx");
      };
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi: makePi(), sessionId: "s1" });
      // [D4-④] setUiRequestHandler 已删——handler 注入走 initSession 参数（唯一入口）
      service.initSession({ pi: makePi(), sessionId: "s1", uiRequestHandler: staleHandler });

      service.dispose();

      // dispose 后 handler 应被 stub 替换，不再是 staleHandler
      const handler = getHandler(service);
      expect(handler).not.toBe(staleHandler);

      // trailing ui_request 调到的是 stub，不抛错、返回 cancelled
      await expect(handler!(makeTrailingRequest("trailing-2"))).resolves.toEqual({ cancelled: true });

      // 关键价值断言：无 "[subagents] uiRequestHandler threw" 误导性噪声
      // （旧实现 dispose 不清 handler 时，trailing ui_request 走 staleHandler 抛错 →
      //   inproc UI 请求队列（已删） catch 打该日志。stub 覆盖后该路径不再触发。）
      const subagentsErrors = errorSpy.mock.calls.filter(
        (args: unknown[]) => typeof args[0] === "string" && args[0].includes("[subagents]"),
      );
      expect(subagentsErrors).toHaveLength(0);

      errorSpy.mockRestore();
    });
  });

  // ============================================================
  // execute() worktree 路径（worktree 与 fork 解耦）
  // → [H3/R5 测试归位] 整块迁至 run-orchestration.test.ts（run 域聚合同名域测试
  //   文件；用例名与断言零改动）。此处不留转发桩——vitest 按文件发现，无注册点。
  // ============================================================

  //
  // [背景] PR #82 在 subagent-service.ts 新增 emitPendingRegister/Unregister 调用，
  // 5 个 emit 点：register（execute L309）、unregister(failed)（finalizeFailed 经
  // finalizeRecord）、unregister(cancelled)（cancelBackground）、unregister(done)
  //（finalizeRecord 正常完成）、worktree-fail（finalizeFailed 路径，reason=failed）。
  // 此前本文件对这些 emit 零断言，本块补齐。
  //
  // [覆盖策略] 本块覆盖不依赖 runSpawn 完成的 emit 路径：
  //   - register emit：execute 内 createRegisteredRecord 之后立即触发，在 worktreeManager.create
  //     之前。用 worktree:true+fork:true 让 worktreeManager.create 在测试环境（agentDir 非 git
  //     repo → git status 抛错）失败，既触发 register emit，又顺路走 finalizeFailed →
  //     unregister(failed)。（T2 Wave 0 后只有 background 模式。）
  //   - unregister(cancelled)：cancelBackground 路径。手动注入 running background record 后
  //     调公共 cancel(id) API，无需 runSpawn（覆盖场景 4）。
  //
  // [未覆盖路径] 需 mock spawn 才能跑完 runSpawn 的路径，本文件约定不 mock spawn
  // （见文件头——execute 集成测试在 execute-nesting.test.ts / run-spawn-integration.test.ts）：
  //   - finalizeRecord status="closed"（background 正常完成 → unregister(closed)）
  //   - finalizeRecord status="cancelled" 经 runAndFinalize 路径（cancel 抢先 CAS 时
  //     runAndFinalize 侧 trySettleLegacyClosed 失败跳过 finalizeRecord，由 cancelBackground 侧 emit——
  //     本块 cancel 用例覆盖的即此后端 emit）
  //   - background detached 正常完成回注（finalizeRecord → emitPendingUnregister(done, {result,error,patchFile})）
  // register emit 的 payload（type:"subagent"、name）由本块 worktree-fail 路径附带覆盖。

  describe("pending-notifications emit 断言 (H4)", () => {
    /** 构造已就绪 service（initSession + initModel）并保留 pi 引用以断言 events.emit。 */
    function makeReadyServiceWithPi(): {
      service: SubagentService;
      pi: PiMock;
    } {
      const pi = makePi();
      const service = new SubagentService({ cwd: agentDir, modelService });
      service.initSession({ pi, sessionId: "s1" });
      // 注入 modelRegistry + ctxModel：让 resolveIdentity 越过 resolveModel，
      // 使 worktreeManager.create（git status 在非 repo 抛错）成为稳定失败点，
      // 而非 modelService.resolveModel 抛错（那会在 record 创建之前，无法触发 register emit）。
      modelService.initModel({
        modelRegistry: {
          getAvailable: () => [],
          find: () => undefined,
          hasConfiguredAuth: () => false,
        },
        sessionId: "s1",
        ctxModel: { id: "ctx-model", name: "Ctx", provider: "p", reasoning: false },
      });
      return { service, pi };
    }

    /** 从 service 取出 private store（手动注入 running record 用，与 R0-D 块同模式）。 */
    function getStore(service: SubagentService): SubagentRecordStore {
      return Reflect.get(service, "store") as SubagentRecordStore;
    }

    /** 手动构造 running background record（带 controller）并注册到 store（绕过 execute/spawn）。 */
    async function injectRunningBackground(service: SubagentService, id: string): Promise<SubagentSession> {
      const controller = new AbortController();
      const record = createSubagentSession(id, {
        agent: "general-purpose",
        model: "test/model",
        mode: "background",
        slug: "t",
        taskPrompt: "cancel target",
        startedAt: 1_000_000,
        rootSessionId: "s1",
        controller,
      });
      await getStore(service).register(record);
      return record;
    }

    const ctxModel: ModelInfo = { id: "ctx-model", name: "Ctx", provider: "p", reasoning: false };

    it("background execute + worktree 创建失败 → register(bg-id) + unregister(failed) 携带 error 被 emit", async () => {
      const { service, pi } = makeReadyServiceWithPi();

      const handle = await service.execute({
        taskPrompt: "wt fail bg",
        slug: "test",
        worktree: true,
        fork: true,
        ctxModel,
      });

      // worktree create 抛错在回合 kick-off 之前（executeViaEngine 同步 catch），返回 background 形状
      expect(handle.mode).toBe("background");

      // createRegisteredRecord 生成的 subagentId 带 sa- 前缀（sa-<uuid>）
      expect(handle.subagentId).toMatch(/^sa-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

      // register emit：background mode → id 是 sa-<uuid> 格式
      expect(pi.events.emit).toHaveBeenCalledWith(
        "pending:register",
        expect.objectContaining({
          type: "subagent",
          id: expect.any(String),
          name: "general-purpose",
        }),
      );
      // [U5] 失败回合 settle（settleRound）簿记⑧结清（[subagent-observability
      // §3.3.6 结清枚举新写入方] reason=failed——回合失败结清按回合结束事实产出；旧恒发
      // 字面量 running 随写入方退役；旧 finalizeRecord emitUnregister(closed) 随终态化退役）
      expect(pi.events.emit).toHaveBeenCalledWith(
        "pending:unregister",
        expect.objectContaining({ reason: "failed" }),
      );
    });

    it("cancel(background) → unregister(reason=interrupted) 被 emit（[U5] cancel = 中断回合 settle，不终态化）", async () => {
      const { service, pi } = makeReadyServiceWithPi();
      const record = await injectRunningBackground(service, "bg-cancel-1");
      expect(record.executionPhase).toBe("running");

      const ok = service.cancel("bg-cancel-1");

      // cancel CAS 抢锁成功 → cancelBackground 完整收尾 + emit
      expect(ok).toBe(true);
      expect(pi.events.emit).toHaveBeenCalledWith(
        "pending:unregister",
        expect.objectContaining({ id: "bg-cancel-1", reason: "interrupted" }),
      );
      // record 手动注入（未走 execute）→ register 不应被 emit
      expect(pi.events.emit).not.toHaveBeenCalledWith("pending:register", expect.anything());

      service.dispose();
    });

    // ── T-NFR-8 dispose emit pending:unregister(reason=failed) ──
    //
    // [T2 AC-4.3 双重记录一致性] 进程退出时 running record 随 detached promise 丢弃，
    // finalizeRecord 不会再跑。dispose 中为每个 running record emit pending:unregister，
    // 让 pending-notifications 清理 registry entry，避免两侧状态不一致。
    // 此组验证该 emit 路径。

    it("T-NFR-8: dispose 时每个 running record 都 emit pending:unregister(reason=completed)（[U5] 编排性关闭=收尾写入 journal 记录）", async () => {
      const { service, pi } = makeReadyServiceWithPi();
      await injectRunningBackground(service, "bg-dispose-1");
      await injectRunningBackground(service, "bg-dispose-2");
      await injectRunningBackground(service, "bg-dispose-3");

      service.dispose();

      // 每个 running record 都 emit 了 pending:unregister（[U5] reason=completed——
      // 收尾点补发注销，承接原 emitUnregister 语义挂载收尾写入 journal 记录原语）
      expect(pi.events.emit).toHaveBeenCalledWith(
        "pending:unregister",
        expect.objectContaining({ id: "bg-dispose-1", reason: "completed" }),
      );
      expect(pi.events.emit).toHaveBeenCalledWith(
        "pending:unregister",
        expect.objectContaining({ id: "bg-dispose-2", reason: "completed" }),
      );
      expect(pi.events.emit).toHaveBeenCalledWith(
        "pending:unregister",
        expect.objectContaining({ id: "bg-dispose-3", reason: "completed" }),
      );
    });

    it("T-NFR-8: dispose emit 次数 = running record 数（终态 record 不重复 emit）", async () => {
      const { service, pi } = makeReadyServiceWithPi();
      // 2 个 running + 1 个终态
      await injectRunningBackground(service, "bg-running-1");
      await injectRunningBackground(service, "bg-running-2");
      const terminal = await injectRunningBackground(service, "bg-done");
      terminal.executionPhase = "idle"; // 模拟终态，dispose 不应为其 emit

      service.dispose();

      // 统计 pending:unregister 调用次数
      const unregisterCalls = pi.events.emit.mock.calls.filter(
        (call: unknown[]) => call[0] === "pending:unregister",
      );
      // 只有 2 个 running record emit，终态的 bg-done 不 emit
      expect(unregisterCalls).toHaveLength(2);
      // 确认终态 record 未被 emit
      expect(pi.events.emit).not.toHaveBeenCalledWith(
        "pending:unregister",
        expect.objectContaining({ id: "bg-done" }),
      );
    });
  });
});

// ============================================================
// ModelConfigService ctxModel 缓存(renderCall 标题行 model 显示的核心)
// → [H3/R5 测试归位] 整块迁至 model-config-service.test.ts（被测主体 =
//   ModelConfigService 模块，非 SubagentService；用例名与断言零改动）。
// ============================================================

// ============================================================
// execute() 集成测试 — 已由 execute-integration.test.ts 覆盖
// ============================================================
// 原先此处的 TODO 已落地为 src/__tests__/execute-integration.test.ts（12 用例），
// 通过 mock 最底层的 SDK 边界（session-runner.getSdk → fakeSdk）跑通完整编排链路：
//   - sync happy / sync error / createAgentSession 失败（finalizeFailed）
//   - background 启动 / background cancel CAS（running 成功 + 已终态 false）
//   - dispose flush（sliding window 内 pending notification）
//   - run() 事件累积（turn_end / message_end usage / tool_start+end / error stopReason）
//   - sync signal abort → cancelled
//   - schema enforcement steer（漏调 structured-output）
// 同时覆盖 session-runner.run() —— event-bridge 合并进 run() 后的事件处理回归。

// ============================================================
// [§1.4 (a)] pi 绑定作废（invalidatePiBinding）：壳层的转发逻辑 + dispose 收尾作废
// ============================================================

describe("[§1.4 (a)] pi 绑定作废（dispose 收尾 + 显式作废转发）", () => {
  let agentDir: string;
  let modelService: ModelConfigService;
  // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
  const bindInvalDirs: string[] = [];

  beforeEach(() => {
    agentDir = makeTmpAgentDir();
    bindInvalDirs.push(agentDir);
    modelService = makeModelService(agentDir);
    // [session-store-layout-inversion] 生产 store 目录经
    // getSubagentSessionDir(resolveStoreRootSessionId())（env dataDir 兜底）解析——
    // stubEnv 把写删目标收进本 mkdtemp 目录并保证用例间零残留（本文件用例绑同一
    // initSession sid "s1"，不注入则 records 树跨用例共享、重建互染，空目录断言漂移）。
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", agentDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    for (const d of bindInvalDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** baselines 私有字段读侧（深绑测试先例：Reflect.get(service, "字段")）。 */
  function baselinesOf(service: SubagentService): { pi: unknown; piGeneration: number } {
    return Reflect.get(service, "baselines") as { pi: unknown; piGeneration: number };
  }

  it("initSession 注入后 invalidatePiBinding 作废 → 读侧 null；再 initSession 新代际恢复", () => {
    const service = new SubagentService({ cwd: agentDir, modelService });
    const pi1 = makePi();
    service.initSession({ pi: pi1, sessionId: "s1" });
    expect(baselinesOf(service).pi).toBe(pi1);
    expect(baselinesOf(service).piGeneration).toBe(1);

    service.invalidatePiBinding("session replacement (reload)");
    expect(baselinesOf(service).pi).toBeNull(); // 旧句柄消费降级 null
    expect(baselinesOf(service).piGeneration).toBe(1); // 作废不递增代际

    const pi2 = makePi();
    service.initSession({ pi: pi2, sessionId: "s2" });
    expect(baselinesOf(service).pi).toBe(pi2);
    expect(baselinesOf(service).piGeneration).toBe(2);
  });

  it("dispose 收尾显式作废：dispose 后读侧 null（关停投递链之后的最后一步）", async () => {
    const service = new SubagentService({ cwd: agentDir, modelService });
    const pi = makePi();
    service.initSession({ pi, sessionId: "s-dispose" });
    expect(baselinesOf(service).pi).toBe(pi);

    service.dispose();

    expect(baselinesOf(service).pi).toBeNull();
    // dispose 幂等：重复 dispose 不再触发作废副作用（_disposed 早退）。
    expect(() => service.dispose()).not.toThrow();
    expect(baselinesOf(service).pi).toBeNull();
  });
});

// ══════ 来源: delivery-methods.test.ts ══════

// src/execution/__tests__/delivery-methods.test.ts
//
// 会话形态续聊投递单元测试（M2-B1 投递基础设施 → H1 chat-run 统一定形）。
//
// [W3 改写] 投递链路协议化：deliverChatMessage → pi EnginePort（registry cli 形态
// port 的替身 registerFakePiEngine）。
// [H1 U2/U6 改写] 每回合 = 新 run + resume 锚点（ctx.resume，键切换后唯一会话形态键），
// Continuation 单飞承接防双写者检查（原 resumeColdRound resumesInFlight 检查退役）；
// 回合末分流 = run 应答驱动（onRunSettled，D7）——[H1 U6] 旧 interact 热路径/冷路径
// 分流与 settleChatRoundFromResponse 结算载体的断言段随载体退役删除。
// 原 inproc stdin 字节断言（sendPromptCommand/streamingBehavior/EPIPE 写后死检测）
// 随 inproc pi 引擎目录 删除归 pi-subagent-cli 包内测试。
//
// 本文件断言的编排语义（检查/状态迁移/单飞隔离）与改线前逐点同构。





/** chatMode idle record（第一回合已完成，等待续聊）。sessionFile 由调用方覆盖为 agentDir 下路径。 */
function makeIdleRecord(id = "sa-chat"): SubagentSession {
  const record = createSubagentSession(id, {
    agent: "general-purpose",
    model: "test/test-model",
    thinkingLevel: "low",
    mode: "background",
    taskPrompt: "initial task",
    slug: "chat",
    startedAt: 1000,
    rootSessionId: "root-session",
  });
  // v4 B-1：idle 折入 running。"等待续聊"态现为 status="running"（hasArmedIdleTimer/isResumable 派生谓词区分）。
  record.executionPhase = "running";
  record.roundIndex = 1;
  record.controller = new AbortController();
  return record;
}

describe("会话形态续聊投递（run + resume 锚点）", () => {
  let agentDir: string;
  let service: SubagentService;
  let record: SubagentSession;
  let fake: FakePiEnginePort;
  // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
  const resumeAnchorDirs: string[] = [];

  beforeEach(async () => {
    agentDir = makeTmpAgentDir();
    resumeAnchorDirs.push(agentDir);
    clearEngines();
    fake = registerFakePiEngine();
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    service = new SubagentService({ cwd: agentDir, modelService });
    service.initSession({ pi: makePi(), sessionId: "root-session" });
    record = makeIdleRecord();
    // sessionFile 用 agentDir 下路径（finalizeRoundToIdle 写 .idle sidecar 不留 /tmp 垃圾）
    record.sessionFile = path.join(agentDir, "fake-session.jsonl");
    // [U4] 锚可解析性要求文件真实在盘（isAnchorResolvable = existsSync），否则续聊
    // 误触 reopen 降级——fixture 补实体空文件。
    fs.writeFileSync(record.sessionFile, "{}\n", "utf-8");
    // [U2a/B5] 回合结束记录收敛 store.settleRound（按 id 查内存）——record 须 register 进
    // store（生产链路 getRecordForAction/run 流程的 record 恒在内存，测试补齐同形态）。
    await (service as unknown as { store: { register: (r: SubagentSession) => void } }).store.register(record);
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
  });

  afterAll(() => {
    for (const d of resumeAnchorDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("续聊 message → run 收到 resume 锚点（ctx.resume 唯一会话形态键）；回合结束 round+1 翻 idle（[two-state-convergence U4] 写侧翻边）", async () => {
    const beforeRound = record.roundIndex;

    await service.chatActions.deliverChatMessage(record, "next round msg");

    // Continuation：锚点校验通过后派发（record 保持 running）
    expect(record.executionPhase).toBe("running");

    // detached：等协议 run 被调（续聊 = ctx.resume 锚点）
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    const run = fake.runs[0]!;
    expect(run.task.prompt).toBe("next round msg");
    expect(run.ctx.resume).toEqual({
      recordId: record.id,
      resume: {
        sessionRef: { recordId: record.id, sessionFile: record.sessionFile },
      },
    });

    // 模拟引擎 agent_settled 应答（回合末分流 = run 应答驱动，D7）
    run.settle({ content: "round text" });

    // 等 detached 完成：round 累加、回合结束翻 idle（[two-state-convergence U4/D3] 写侧
    // 翻边——idle 即 resumable，续聊经 revive 过站，SP-5 寻址链不查 status）
    await vi.waitFor(() => expect(record.roundIndex).toBe(beforeRound! + 1), { interval: 1 });
    expect(record.executionPhase).toBe("idle");
    expect(record.result).toBe("round text");
    expect(record.stopReason).toBe("completed");
  });

  it("[P3 ⛔ two-state-convergence U4] chat 回合结束翻 idle → message → revive 过站直通：status 翻 running + 恰一条迁移 entry + 无其他簿记变更（round/closedReason 不动）", async () => {
    // 前置：让 record 先真实回合结束一回合（写侧翻边 idle 形态——settleRound 收尾）。
    // 等 stopReason（回合结束产物）而非 round——makeIdleRecord 预置 round=1，round 判据
    // 会在 settle 前立即通过。
    await service.chatActions.deliverChatMessage(record, "first round");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    fake.runs[0]!.settle({ content: "first round text" });
    await vi.waitFor(() => expect(record.stopReason).toBe("completed"), { interval: 1 });
    // 翻边形态自检：回合结束落 idle（resumable 无、closedReason 清、stopReason=completed）
    expect(record.executionPhase).toBe("idle");
    expect(record.closedReason).toBeUndefined();
    expect(record.stopReason).toBe("completed");

    // revive 过站检查自检：锚可解析（sessionFile 实体文件 beforeEach 已落盘）。
    // [modeless 波1] 升级 gate 分支消亡——引擎轴资格与 record 形态无关。

    // message 前清迁移上报计数——「恰一条」锚定 message 触发的 entry 序列。快照式
    // 捕获（spread 字段）而非存引用：revive entry 与回合开始 entry 共享同一 record 对象，
    // startRound 清 result 会回写污染引用捕获。
    const storeLike = service as unknown as {
      store: { reportSessionTransition: (rec: SubagentSession) => void };
    };
    const entrySnapshots: Array<{ status?: string; result?: string; round?: number }> = [];
    const transitionSpy = vi.spyOn(storeLike.store, "reportSessionTransition").mockImplementation((rec) => {
      entrySnapshots.push({ status: rec.executionPhase, result: rec.result, round: rec.roundIndex });
    });
    const roundBefore = record.roundIndex;

    await service.chatActions.deliverChatMessage(record, "revive after idle round");

    // revive 过站：tryEnterRunning 翻回 running（dispatchRoundGuarded 检查由此放行）
    expect(record.executionPhase).toBe("running");
    // 迁移 entry 精确断言（R3——断言「恰一条」而非「无副作用」）：message 链共落两条
    // 设计内 entry——①revive 迁移 entry（reviveClosedRecord 无条件落，携带上回合 result）
    // 恰一条；②回合开始重置 entry（startRound 簿记，result 已清）恰一条。
    const reviveEntries = entrySnapshots.filter((e) => e.result !== undefined);
    const startedEntries = entrySnapshots.filter((e) => e.result === undefined);
    expect(reviveEntries).toHaveLength(1);
    expect(reviveEntries[0]!.result).toBe("first round text");
    expect(startedEntries).toHaveLength(1);
    // 无其他簿记变更：round 不推进（revive 格不累加，回合开始 startRound 才收敛）、
    // closedReason 保持清除态。result 在 message 返回时点已被回合开始清点
    //（startRound 收敛——isStreaming 公式要求），revive 过站瞬间 result 保留的
    // 证据由上方 revive entry 快照承载（e.result = "first round text"）。
    expect(record.roundIndex).toBe(roundBefore);
    expect(record.closedReason).toBeUndefined();
    expect(record.result).toBeUndefined();
    // 新回合派发：fake 引擎收到续回合 run（resume 续写原文件）
    await vi.waitFor(() => expect(fake.runs.length).toBe(2), { interval: 1 });
    expect(fake.runs[1]!.task.prompt).toBe("revive after idle round");
    expect(entrySnapshots).toHaveLength(2);
  });

  it("[U4 万物可续] 旧终态遗留位 record（idle + closedReason=gc）→ 直接接管派发，不硬拒（形态枚举 gate 消亡）", async () => {
    record.executionPhase = "idle";
    // [U4 / §3.2.3] 旧终态遗留位（closedReason 有值，无论是否可重连集）只是展示位，
    // 不参与资格判定——message 到达直接翻回 running 派发新回合（万物可续）。
    record.closedReason = "gc";
    await service.chatActions.deliverChatMessage(record, "msg");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    expect(record.executionPhase).toBe("running");
    expect(record.closedReason).toBeUndefined(); // 翻边清遗留位（notifyGate 门判据）
  });

  it("[U3 / §3.2.4 桥接] 新侧 idle（closedReason undefined，回合之间空闲）→ 直接接管派发，不硬拒", async () => {
    record.executionPhase = "idle";
    // settleSession 回合收尾 / 磁盘重建单规则产出的 idle 无旧终态遗留位——message 到达
    // 直接翻回 running 派发新回合（万物可续）
    expect(record.closedReason).toBeUndefined();
    await service.chatActions.deliverChatMessage(record, "msg after settle");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    expect(record.executionPhase).toBe("running");
  });

  it("[U4] record 无 sessionFile（从未开跑）→ 全新 session 直派（resume:undefined），不拒绝", async () => {
    record.sessionFile = undefined;
    // [U4 / §3.2.3] 原锚点缺失同步拒绝格消亡：无锚 = 无历史可摘要，按全新 session
    // 派发承接（新锚由 run 应答回填）。
    await service.chatActions.deliverChatMessage(record, "msg");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    expect(fake.runs[0]!.ctx.resume?.resume).toBeUndefined();
    expect(fake.runs[0]!.task.prompt).toBe("msg"); // 无锚无历史，不注入 reopen 摘要
  });

  it("record 无 controller → 投递 throw 行动语言（MF-4），不触发 kickOff", async () => {
    record.controller = undefined;
    await expect(service.chatActions.deliverChatMessage(record, "msg")).rejects.toThrow(/not ready for a new message/);
    expect(fake.runs.length).toBe(0);
  });
});

// ============================================================
// deliverChatMessage（chatMode 统一投递入口 → Continuation 编排）
// ============================================================

describe("deliverChatMessage（chatMode 统一投递 → Continuation 派发）", () => {
  let agentDir: string;
  let service: SubagentService;
  let record: SubagentSession;
  let fake: FakePiEnginePort;
  // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
  const deliverDirs: string[] = [];

  beforeEach(async () => {
    agentDir = makeTmpAgentDir();
    deliverDirs.push(agentDir);
    clearEngines();
    fake = registerFakePiEngine();
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    service = new SubagentService({ cwd: agentDir, modelService });
    service.initSession({ pi: makePi(), sessionId: "root-session" });
    record = makeIdleRecord(); // chatMode:true, running, round=1
    // sessionFile：续聊锚点需要
    record.sessionFile = path.join(agentDir, "fake-session.jsonl");
    // [U4] 锚可解析性要求文件真实在盘（isAnchorResolvable = existsSync）。
    fs.writeFileSync(record.sessionFile, "{}\n", "utf-8");
    // [U2a/B5] settleRound 按 id 查 store 内存——record 须 register（见上 describe 注）。
    await (service as unknown as { store: { register: (r: SubagentSession) => void } }).store.register(record);
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
  });

  afterAll(() => {
    for (const d of deliverDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("回合之间 message → Continuation 派发新回合 + 执行态信号清除（[H1 U2] 承接原冷路径语义）", async () => {
    record.result = "上一回合增量";

    await service.chatActions.deliverChatMessage(record, "after you finish");

    // [H1 U2] 每回合 = 新 run + resume 锚点（§3.4 dispatchRound）
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    const run = fake.runs[0]!;
    expect(run.task.prompt).toBe("after you finish");
    expect(run.ctx.resume?.recordId).toBe(record.id);
    expect(run.ctx.resume?.resume?.sessionRef["sessionFile"]).toBe(record.sessionFile);
    // 回合开始执行态信号清除（§5.4 isStreaming 公式）+ 迁移上报
    expect(record.executionPhase).toBe("running");
    expect(record.result).toBeUndefined();
  });
});

// ============================================================
// 续聊并发检查（review round2 MF1：同 turn 批量两条 message 双 kickOff 双 spawn）
// ============================================================
// 复现链（reviewer 探针实证）：pi 对同一条 assistant message 的 tool calls 顺序执行，
// tool1 的投递在续聊返回即 resolve——早于协议 run 完成（pool.acquire await 等
// 异步点）；tool2 立即执行 → 第二次 kickOff。v4 两态收敛后的 status 检查对
// running-resumable record 恒放行 → 两次 kickOff → 两个 pi 子进程以 --session 同一
// JSONL 双写 + 第一个进程脱离记录成孤儿。
describe("deliverChatMessage 并发检查（review round2 MF1）", () => {
  let agentDir: string;
  let service: SubagentService;
  let record: SubagentSession;
  let fake: FakePiEnginePort;
  // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
  const mf1Dirs: string[] = [];

  beforeEach(async () => {
    agentDir = makeTmpAgentDir();
    mf1Dirs.push(agentDir);
    clearEngines();
    fake = registerFakePiEngine();
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    service = new SubagentService({ cwd: agentDir, modelService });
    service.initSession({ pi: makePi(), sessionId: "root-session" });
    record = makeIdleRecord();
    record.sessionFile = path.join(agentDir, "fake-session.jsonl");
    // [U4] 锚可解析性要求文件真实在盘（isAnchorResolvable = existsSync）。
    fs.writeFileSync(record.sessionFile, "{}\n", "utf-8");
    // [U2a/B5] settleRound 按 id 查 store 内存——record 须 register（见上 describe 注）。
    await (service as unknown as { store: { register: (r: SubagentSession) => void } }).store.register(record);
  });

  afterEach(() => {
    service.dispose();
    clearEngines();
  });

  afterAll(() => {
    for (const d of mf1Dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("同 record 回合在途第二条 message → 忙时拒绝（不 abort、不二次派发；单写者构造性保持）", async () => {
    // 第一条：派发新回合（run 挂起不 resolve——模拟在途回合）。
    // [subagent-message-steer] 受理回执形态：record 空闲 → 直派路径，回执 = dispatched。
    await expect(service.chatActions.deliverChatMessage(record, "first msg")).resolves.toEqual({
      delivery: "dispatched",
      deduped: false,
    });
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });

    // 第二条：在途执行 → v13.1 D1 忙时拒绝（内存队列已删；不打断在跑执行、不二次派发）
    await expect(service.chatActions.deliverChatMessage(record, "second msg")).rejects.toThrow(
      /busy with an in-flight execution/,
    );
    expect(fake.runs.length).toBe(1);
    expect(fake.runs[0]!.ctx.signal?.aborted ?? false).toBe(false);

    // 在途回合正常收敛（无队列可 drain → 无后续派发）
    fake.runs[0]!.settle({ content: "done" });
    await vi.waitFor(() => expect(record.executionPhase).toBe("idle"), { interval: 1 });
    expect(fake.runs.length).toBe(1);
  });

  it("检查是 record 级：A 在途回合不拦截 B 的 message", async () => {
    const recordB = makeIdleRecord("sa-chat-b");
    recordB.sessionFile = path.join(agentDir, "fake-session-b.jsonl");
    // [U2a/B5] 同 beforeEach——recordB 须 register 进 store（settleRound 内存查）。
    await (service as unknown as { store: { register: (r: SubagentSession) => void } }).store.register(recordB);

    await service.chatActions.deliverChatMessage(record, "A msg");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });

    // B 的续聊回合不受 A 在途影响（Continuation per-record 实例）
    // [subagent-message-steer] 受理回执形态（B 空闲直派 = dispatched）。
    await expect(service.chatActions.deliverChatMessage(recordB, "B msg")).resolves.toEqual({
      delivery: "dispatched",
      deduped: false,
    });
    await vi.waitFor(() => expect(fake.runs.length).toBe(2), { interval: 1 });
    expect(fake.runs[1]!.ctx.resume?.recordId).toBe(recordB.id);

    fake.runs[0]!.settle({ content: "A done" });
    fake.runs[1]!.settle({ content: "B done" });
    // 回合结束记录完成（Continuation 无全局在途集合——终态检查由 per-record 实例承载），
    // 断言两回合各自 round+1 即单飞收尾的可观察结果。
    await vi.waitFor(() => expect(record.roundIndex).toBe(2), { interval: 1 });
    await vi.waitFor(() => expect(recordB.roundIndex).toBe(2), { interval: 1 });
  });
});

// ══════ 来源: subagent-service-notify-gate.test.ts ══════

// src/execution/__tests__/subagent-service-notify-gate.test.ts
//
// [u-svc / T4] 通知可靠性（subagent-service 侧措施）：
//   - T4①/PS-2：kickOffChatRound.then notify 门按 closedReason 白名单放行——
//     parent-new/parent-fork 不注入（可能已切换的）新 session（A-6 决策落实）；
//   - T4②/PS-4：idleTimeoutMs 非法值（>2^31-1 / 非有限值）在 spawn 入口同步 fail-fast，
//     错误含合法范围（不静默 clamp、不静默不挂）。
//   - [T4④/PS-5 随波 2 记录集退役] shutdown flush 复写机制已删除——port 形态下
//     pending 在受理前已落投递日志（受理前落盘先于投递尝试），等待条目由
//     session_start 差集重放补投，shutdown 复写无对象可补（其用例段一并退役）。
//
// mock 形态沿用 subagent-service-message-close.test.ts。




// [W3 改写] 原 vi.mock(inproc pi 引擎目录/session-runner) 随删件消亡——chat 回合走协议 seam
//（registerFakePiEngine 替身，kickOffChatRound 的 notify 门经 engine.run 应答驱动）。

interface ServiceInternals { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
  store: SubagentRecordStore;
}

type MockPi = PiMock;

function setup(initOverrides: Partial<{ isIdle: () => boolean }> = {}): {
  agentDir: string;
  service: SubagentService;
  store: SubagentRecordStore;
  pi: MockPi;
} {
  const agentDir = makeTmpAgentDir();
  // records 树落盘隔离（同本文件 initSession describe 的 stubEnv 先例——不注入则
  // records 树跨用例共享，initSession 的通知对账会把前一用例的收尾 idle record
  // 补投进本用例的 pi，计数断言漂移）。
  vi.stubEnv("TAIJI_AGENT_DATA_DIR", agentDir);
  const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
  const service = new SubagentService({ cwd: agentDir, modelService });
  const pi = makePi();
  service.initSession({ pi, sessionId: "root-session", isIdle: initOverrides.isIdle });
  const store = (service as unknown as ServiceInternals).store;
  return { agentDir, service, store, pi };
}

describe("T4① notify gate（[U5 / §3.2.7] 放弃回合标记阻断 / 其余放行）", () => {
  it("blocks abandoned-round hits; allows settled/running without marks", () => {
    // 放弃回合标记命中（承接原 cancelled 阻断防双发）：同世代回注回合 ≤ 标记回合 → 丢弃。
    expect(
      notifyGateAllowsDelivery({ lastAbandonedRound: { reopenGeneration: 0, round: 2 }, round: 2 }),
    ).toBe(false);
    // 标记槽世代 ≠ 当前世代（reopen 残留）→ 标记自然失效，新世代正常回合放行。
    expect(
      notifyGateAllowsDelivery({ epoch: 1, round: 1, lastAbandonedRound: { reopenGeneration: 0, round: 2 } }),
    ).toBe(true);
    // 正常回合（round 已推进越过旧标记）放行——重复帧由 notifyId 去重兜底。
    expect(
      notifyGateAllowsDelivery({ round: 3, lastAbandonedRound: { reopenGeneration: 0, round: 2 } }),
    ).toBe(true);
    // 无标记（settle 竞态迟到回注、user-close/gc 等真实收尾）照旧回注。
    // [u-arch] gate ①（intent=archived 静默）随收起概念删除退役——编排性关闭的
    // 迟到回注阻断由放弃回合标记（下方 dispose 集成用例）+ 回合身份检查 + notifyId
    // 记录集承接。
    expect(notifyGateAllowsDelivery({})).toBe(true);
    expect(notifyGateAllowsDelivery({ round: 5 })).toBe(true);
  });

  it("kickOffChatRound 迟到应答回注不注入已编排性关闭的 record（放弃回合标记 gate 承接，[u-arch] gate ①删除后主防线）", async () => {
    const { agentDir, service, store, pi } = setup();
    clearEngines();
    const fake = registerFakePiEngine();
    const record = createSubagentSession("sa-gate-new", {
      agent: "general-purpose",
      model: "test/model",
      mode: "background",
      slug: "t",
      taskPrompt: "test",
      startedAt: 1000,
      rootSessionId: "root-session",
      controller: new AbortController(),
    });
    // 模拟 disposeAllRecords 先行编排性关闭后，迟到的 kickOffChatRound 应答回注。
    // [u-arch] 关闭形态 = idle + 放弃回合标记（disposeAllRecords 置标记 → settle 持久化）
    // ——gate ① 删除后，迟到回注由放弃回合标记 gate 阻断（同世代、回注回合 ≤ 标记回合）。
    // [modeless 波1] 经 Continuation 统一入口驱动：message 派发回合（run 挂起）→
    // 编排性关闭先行（settleOut——disposeAllRecords 的 store 原语）→ 迟到引擎
    // 应答被 gate 阻断。
    record.executionPhase = "idle";
    await store.register(record);
    await service.chatActions.deliverChatMessage(record, "go");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    record.lastAbandonedRound = { reopenGeneration: record.reopenGeneration ?? 0, round: record.roundIndex ?? 0 };
    store.settleOut(record);
    fake.runs[0]!.settle({ content: "late round text" });
    await Promise.resolve();
    await Promise.resolve();
    expect(pi.sendMessage).not.toHaveBeenCalled();
    service.dispose();
    clearEngines();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("[modeless 波1] 旧终态遗留形态（idle + gc 展示位）message 续聊 → 回合结束通知仍送达（revive 清遗留位，gate 无阻断）", async () => {
    const { agentDir, service, store, pi } = setup();
    clearEngines();
    const fake = registerFakePiEngine();
    const record = createSubagentSession("sa-gate-gc", {
      agent: "general-purpose",
      model: "test/model",
      mode: "background",
      slug: "t",
      taskPrompt: "test",
      startedAt: 1000,
      rootSessionId: "root-session",
      controller: new AbortController(),
    });
    // 旧终态遗留形态（idle + gc 遗留展示位——[U2 桥接] 旧终态形态读侧兼容）+
    // register 进 store 的完整生产形态。message → revive 翻边清遗留位（closedReason
    // 残留会让 notifyGate 门误拦本回合通知）→ 回合结束 route 送达。
    record.executionPhase = "idle";
    record.endedAt = Date.now();
    record.closedReason = "gc";
    await store.register(record);
    await service.chatActions.deliverChatMessage(record, "continue");
    await vi.waitFor(() => expect(fake.runs.length).toBe(1), { interval: 1 });
    fake.runs[0]!.settle({ content: "round" });
    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalled(), { interval: 1 });
    service.dispose();
    clearEngines();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
});

// ══════ 来源: subagent-service-parent-guard.test.ts ══════

// src/execution/__tests__/subagent-service-parent-guard.test.ts
//
// [v4 A-5 / P7] getRecordForAction 直接父校验单元测试。
//
// 背景：递归 subagent 场景下，孙级 record（parentRecordId = 某子进程的 self recordId）
// 的子进程句柄只存在于其直接父进程内存。SP-8 后全树 record 的 rootSessionId 贯穿真 ROOT，
// 旧实现 getRecordForAction 仅校验 rootSessionId → 主进程可凭 rootSessionId 通过 message 孙级，
// 但孙级 B 的子进程句柄只在 A 进程里 → 主进程走冷路径重新 spawn → 双写同一 session 文件（P7）。
//
// 修复：rootSessionId 校验之后增加直接父校验——record.parentRecordId 必须等于本进程
// execCtxBaseline.recordId（主进程 baseline=null → 只能操作根层 record）。
//
// 本测试 mock execCtxBaseline 三种身份（undefined=主进程 / sa-A=直接父 / sa-B=兄弟进程），
// 断言对 record B（parentRecordId=sa-A）及顶层 record 的操作权限矩阵。



// mock logger（import 链需要 getLogger 存在）

// [W3 改写] 原 vi.mock(inproc pi 引擎目录/session-runner) 随删件消亡——本文件只测
// getRecordForAction 检查（纯内存判定，不触引擎链路），现存 import 无需再 mock 引擎替身。


type Baseline = { recordId: string | undefined; depth: number } | null;
const MAIN_PROCESS: Baseline = null;
const PARENT_A: Baseline = { recordId: "sa-A", depth: 1 };
const SIBLING_B: Baseline = { recordId: "sa-B", depth: 1 };

/** 暴露私有字段供测试注入身份。[D3-⑤] 基线住进 execNesting（公共层
 *  ExecutionNestingContext），注入经 setBaseline 测试入口。
 *  [R1 深绑改写·清单③ SI 形态] sessionRootId/execNesting 随域 #2 聚合迁入
 *  SessionBaselines——ParentGuardInternals 重定义为壳 baselines 聚合路径（store 仍为壳
 *  #1 留壳字段，路径不变）；断言对象与强度不变，路径对齐终态结构。 */
interface ParentGuardInternals { // oe-exempt:20261205:framework:测试夹具 internals 访问契约（类型契约先行，单实现常态）
  store: SubagentRecordStore;
  baselines: {
    sessionRootId: string | null;
    execNesting: { setBaseline(state: { recordId: string | undefined; depth: number } | null): void };
  };
}

/** 构造一个 chatMode idle record（message/close action 的典型目标态）。 */
function makeRecord(
  id: string,
  sessionRootId: string,
  overrides: Partial<SubagentSession> = {},
): SubagentSession {
  return createSubagentSession(id, {
    agent: "general-purpose",
    model: "test/model",
    mode: "background",
    taskPrompt: "test",
    startedAt: 1000,
    rootSessionId: sessionRootId,
    controller: new AbortController(),
    ...overrides,
    slug: overrides.slug ?? "test",
  });
}

describe("[v4 A-5 / P7] getRecordForAction 直接父校验", () => {
  let agentDir: string;
  let service: SubagentService;
  let store: SubagentRecordStore;
  let sessionRootId: string;
  let internals: ParentGuardInternals;
  // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
  const guardDirs: string[] = [];

  beforeEach(() => {
    agentDir = makeTmpAgentDir();
    guardDirs.push(agentDir);
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    service = new SubagentService({ cwd: agentDir, modelService });
    // initSession 建立 sessionRootId=sessionId（本 session 树的根）。execCtxBaseline 的
    // 真实值由 initSession 从 env 读取（见 recursive-visibility-baseline.test.ts），但本测试
    // 聚焦检查逻辑，故每例直接注入身份（mock），不依赖进程 env（测试进程可能继承 subagent env）。
    service.initSession({ pi: makePi(), sessionId: "root-session" });
    internals = service as unknown as ParentGuardInternals;
    store = internals.store;
    // [R1 深绑改写] sessionRootId 经 baselines 聚合路径读取（原 internals.sessionRootId）。
    sessionRootId = internals.baselines.sessionRootId!;
  });

  afterEach(() => {
    service.dispose();
  });

  afterAll(() => {
    // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
    for (const d of guardDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  // ---------- 身份 sa-A：直接父，放行孙级 B ----------

  it("身份=sa-A（直接父）→ 放行操作孙级 record B（parentRecordId=sa-A）", async () => {
    const recordB = makeRecord("sa-B", sessionRootId, { parentRecordId: "sa-A", depth: 2, executionPhase: "running" });
    await store.register(recordB);
    internals.baselines.execNesting.setBaseline(PARENT_A);

    expect(service.chatActions.getRecordForAction("sa-B")).toBe(recordB);
  });

  // ---------- 身份 undefined（主进程）：拒绝孙级，放行根层 ----------

  it("身份=undefined（主进程）拒绝孙级 record B，错误含 'direct parent' + 'parent=sa-A'", async () => {
    const recordB = makeRecord("sa-B", sessionRootId, { parentRecordId: "sa-A", depth: 2, executionPhase: "running" });
    await store.register(recordB);
    internals.baselines.execNesting.setBaseline(MAIN_PROCESS);

    expect(() => service.chatActions.getRecordForAction("sa-B")).toThrow(/direct parent/);
    expect(() => service.chatActions.getRecordForAction("sa-B")).toThrow(/see \/subagents list, parent=sa-A/);
  });

  it("身份=undefined（主进程）放行顶层 record（parentRecordId=undefined 视为根层）", async () => {
    const topRecord = makeRecord("sa-top", sessionRootId, { parentRecordId: undefined, depth: 0, executionPhase: "running" });
    await store.register(topRecord);
    internals.baselines.execNesting.setBaseline(MAIN_PROCESS);

    expect(service.chatActions.getRecordForAction("sa-top")).toBe(topRecord);
  });

  // ---------- 身份 sa-B（兄弟进程）：拒绝孙级 ----------

  it("身份=sa-B（兄弟进程）拒绝孙级 record B（parentRecordId=sa-A ≠ baseline sa-B）", async () => {
    const recordB = makeRecord("sa-B", sessionRootId, { parentRecordId: "sa-A", depth: 2, executionPhase: "running" });
    await store.register(recordB);
    internals.baselines.execNesting.setBaseline(SIBLING_B);

    expect(() => service.chatActions.getRecordForAction("sa-B")).toThrow(/direct parent/);
    expect(() => service.chatActions.getRecordForAction("sa-B")).toThrow(/see \/subagents list, parent=sa-A/);
  });

  // ---------- 身份缺省语义 + 更深递归 ----------

  it("子进程（baseline=sa-A）拒绝顶层 record（身份缺省视为根层，仅主进程可操作）", async () => {
    const topRecord = makeRecord("sa-top", sessionRootId, { parentRecordId: undefined, depth: 0, executionPhase: "running" });
    await store.register(topRecord);
    internals.baselines.execNesting.setBaseline(PARENT_A);

    expect(() => service.chatActions.getRecordForAction("sa-top")).toThrow(/direct parent/);
  });

  it("P7 场景：主进程拒绝曾孙 record C（parentRecordId=sa-B），错误含 baseline=root + parent=sa-B", async () => {
    const recordC = makeRecord("sa-C", sessionRootId, { parentRecordId: "sa-B", depth: 3, executionPhase: "running" });
    await store.register(recordC);
    internals.baselines.execNesting.setBaseline(MAIN_PROCESS);

    const fn = () => service.chatActions.getRecordForAction("sa-C");
    expect(fn).toThrow(/direct parent/);
    expect(fn).toThrow(/see \/subagents list, parent=sa-B/);
    expect(fn).toThrow(/baseline=\(root\)/);
  });

  it("rootSessionId 不匹配仍优先拒绝（直接父校验在 rootSessionId 校验之后，不绕过归属检查）", async () => {
    // 跨 session 树的 record：rootSessionId 不匹配 → 走首个 throw（not found or not owned）
    const foreignRecord = makeRecord("sa-foreign", "other-session", { parentRecordId: "sa-A", depth: 2, executionPhase: "running" });
    await store.register(foreignRecord);
    internals.baselines.execNesting.setBaseline(PARENT_A);

    expect(() => service.chatActions.getRecordForAction("sa-foreign")).toThrow(/not found or not owned/);
  });
});

// ══════ 来源: subagent-service-model-switch.test.ts ══════

// src/execution/__tests__/subagent-service-model-switch.test.ts
//
// [subagent-model-switch §7.2 目标 5 壳接线] SubagentService.setModel 装配段的
// 行为测试：deps 闭包走真实通道（ModelConfigService 透传 / store.markModelOverride
// 写入 journal 记录原语 / chatRounds.resolveEnginePortForSwitch 引擎路由转发）。编排本体
// （model-switch.ts 纯函数）的分型处置表已由 model-switch.test.ts 全量覆盖，本文件
// 只锚壳装配——两文件互补，不重复证明。
//
// 场景取舍：chat 域两态（无活进程纯记录 / 活进程 + 引擎解析转发）恰好覆盖装配段
// 全部闭包；run 级聚合通道（runAggregate / persistRunOverride）的真实装配由
// workflow-dispatch 侧 U4b 测试承接（workflow-dispatch-override.test.ts）。





// ============================================================
// fixtures（形态对齐 model-switch.test.ts——校验语义真实）
// ============================================================

function makeModel(over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id: over.id ?? "glm-5.3-flash",
    name: over.name ?? "GLM-5.3-Flash",
    provider: over.provider ?? "zai-coding-cn",
    reasoning: over.reasoning ?? false,
    thinkingLevelMap: over.thinkingLevelMap,
    contextWindow: over.contextWindow,
  };
}

function makeRegistry(
  models: ModelInfo[],
  authed: string[] = models.map((m) => `${m.provider}/${m.id}`),
): ModelRegistryLike {
  const authSet = new Set(authed);
  return {
    getAvailable: () => models,
    find: (provider, modelId) => models.find((m) => m.provider === provider && m.id === modelId),
    hasConfiguredAuth: (m) => {
      if (!m || typeof m !== "object") return false;
      const mm = m as ModelInfo;
      return authSet.has(`${mm.provider}/${mm.id}`);
    },
  };
}

const TARGET_MODEL = { provider: "zai-coding-cn", modelId: "glm-5.3-flash" } as const;

describe("SubagentService.setModel 壳接线（§7.2 目标 5）", () => {
  let dir: string;
  let service: SubagentService;
  let store: SubagentRecordStore;
  // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
  const shellSwitchDirs: string[] = [];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "shell-model-switch-"));
    shellSwitchDirs.push(dir);
    // [session-store-layout-inversion] 生产 store 目录经
    // getSubagentSessionDir(resolveStoreRootSessionId())（env dataDir 兜底）解析——
    // stubEnv 把写删目标收进本 mkdtemp 目录（自建自删红线）。
    process.env["TAIJI_AGENT_DATA_DIR"] = dir;
    const modelService = new ModelConfigService({ agentDir: path.join(dir, "agent"), cwd: dir });
    modelService.initModel({ modelRegistry: makeRegistry([makeModel()]), sessionId: "sess-1" });
    service = new SubagentService({ cwd: path.join(dir, "agent"), modelService });
    // register/settleSession 的 store 目录解析须有分区键（sid = modelService 同一 sessionId）
    service.initSession({ pi: makePi(), sessionId: "sess-1" });
    store = Reflect.get(service, "store") as SubagentRecordStore;
  });

  afterEach(() => {
    _resetCoreSpawnedChildrenMirrorForTest();
    service.dispose();
    delete process.env["TAIJI_AGENT_DATA_DIR"];
  });

  afterAll(() => {
    for (const d of shellSwitchDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  async function makeRecord(id: string): Promise<ReturnType<typeof createSubagentSession>> {
    const record = createSubagentSession(id, {
      agent: "general-purpose",
      model: "zai-coding-cn/glm-5.3",
      thinkingLevel: "high",
      mode: "background",
      taskPrompt: "shell switch demo",
      slug: "shell-switch",
      startedAt: 1_000,
    });
    await store.register(record);
    return record;
  }

  it("无活进程 → 纯记录路径：store 写入 journal 记录原语写 record.modelOverride + 已记录型应答（不携带档位）", async () => {
    const record = await makeRecord("sa-shell-switch-1");
    const reply = await service.setModel({ domain: "chat", record }, TARGET_MODEL);
    expect(reply).toEqual({
      scope: "chat",
      reply: { kind: "recorded", notice: "已记录，下次执行生效。" },
    });
    // 写入 journal 记录原语真实生效（内存 record 字段；盖章值 model 不变量 5 不触碰）
    expect(record.modelOverride?.ref).toEqual({ provider: "zai-coding-cn", modelId: "glm-5.3-flash" });
    expect(record.model).toBe("zai-coding-cn/glm-5.3");
  });

  it("活进程 + 引擎解析转发（pi 未注册 → 不可用 stub 的 native 位与方法缺席组合）→ 装配损坏检查抛出，编排写记录 + 错误应答（不虚构生效值）", async () => {
    const record = await makeRecord("sa-shell-switch-2");
    // 宿主活进程镜像注册（hasLiveProcessHandle 判真 → 走引擎转发分支）
    registerSpawnedChildForRecord(record.id, { pid: 424242, killed: false } as unknown as ChildProcess);
    const reply = await service.setModel({ domain: "chat", record }, TARGET_MODEL);
    expect(reply.scope).toBe("chat");
    if (reply.scope !== "chat" || reply.reply.kind !== "error") {
      throw new Error(`expected chat error reply, got: ${JSON.stringify(reply)}`);
    }
    expect(reply.reply.message).toMatch(/setModel=native/);
    // 检查路径仍写记录（处置表行 3/7 形态——意图已表达，生效值未知如实报错）
    expect(record.modelOverride?.ref).toEqual({ provider: "zai-coding-cn", modelId: "glm-5.3-flash" });
  });
});

}

// ══════ 来源: src/execution/__tests__/batch-finalized.test.ts ══════

// src/execution/__tests__/batch-finalized.test.ts
//
// [collect 退役 / 登记 §3.3] 读侧守卫：sync 批写面（flushBatch / markBatchFinalized
// 原语）与 v1 全量快照兼容读面（toSubagentRecordEntry / rebuildEntryRecord）已整体
// 删除，本文件守的是**现行 v2 条目与存量 manifest 的读侧容忍面**——旧 session 文件
// 必须可读：
//
//   1. v2 条目对（registered + settled）经真实落盘 → 末条扫描（collectV2EntryPairs +
//      v2PairToRecord）投影读回终局域，不炸不丢；
//   2. 存量批成员 manifest（批时代产物词汇：legacy status + executionStatus 并存）→
//      无子文件锚时 manifest 源兜底投影可读；
//   3. v2 条目与 manifest 并存 → record-store 重建路径（collectRecords）完整投影。
//
// v2 条目契约不承载 batchFinalized / closedReason / worktree / round / patchFile——
// 只检查这些遗留字段的断言无 v2 来源，已随兼容层删除（见各用例内注释）。
//
// 通路保真：SubagentRecordStore / ManifestStore 走真实实现（tmpdir 自建自删，红线），仅
// pi.appendEntry 为 mock（种子的观察点）。
{
const ROOT_SESSION = "root-batch-finalized";

/** 批成员 record 形态（v2 条目投影门槛字段齐备——共享 fixture 工厂）。 */
const memberRecord = createMemberRecord({ task: "batch task", slug: "batch", rootSessionId: ROOT_SESSION });

describe("[collect 退役] v2 条目 / 存量 manifest 读侧容忍——旧 session 文件必须可读", () => {
  let tmpDir: string;
  let sessionsDir: string;
  let manifestDir: string;
  let mainFile: string;
  let appendEntryMock: Mock<(customType: string, data: unknown) => void>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "core-batch-finalized-"));
    // 生产 store 目录经 getSubagentSessionDir(resolveStoreRootSessionId())（env dataDir
    // 兜底）解析——stubEnv 把写删目标收进本 mkdtemp 目录（自建自删红线）。
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", tmpDir);
    sessionsDir = getSubagentSessionDir(ROOT_SESSION, tmpDir);
    manifestDir = getSubagentRecordsDir(ROOT_SESSION, tmpDir);
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(manifestDir, { recursive: true });
    mainFile = path.join(tmpDir, "main-session.jsonl");
    appendEntryMock = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 真实组合路径 service（initSession 供给 mainSessionFile 主 entry 源——生产读旧
   *  session 文件的唯一入口；assert pi 不落盘，恢复段对自洽种子零写入）。 */
  function makeCompatService(): SubagentService {
    const modelService = new ModelConfigService({ agentDir: tmpDir, cwd: tmpDir });
    modelService.initModel({
      sessionId: ROOT_SESSION,
      ctxModel: { id: "m", name: "M", provider: "p", reasoning: false },
      modelRegistry: { getAvailable: () => [], find: () => undefined, hasConfiguredAuth: () => false },
    });
    const service = new SubagentService({ cwd: tmpDir, modelService });
    service.initSession({ pi: { appendEntry: appendEntryMock, events: { emit: vi.fn() }, sendMessage: vi.fn(), on: vi.fn() }, sessionId: ROOT_SESSION, mainSessionFile: mainFile });
    return service;
  }

  /** 写文件 pi（种子用）：appendEntry 真写主 session JSONL（pi 落盘形态）。 */
  function makeWritingPi() {
    return {
      appendEntry: (customType: string, data: unknown) => {
        fs.appendFileSync(
          mainFile,
          `${JSON.stringify({
            type: "custom",
            id: `seed-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            parentId: null,
            timestamp: new Date().toISOString(),
            customType,
            data,
          })}\n`,
          "utf-8",
        );
      },
    };
  }

  it("v2 注册 + 终态条目经真实落盘→末条扫描投影读回终局域，不炸", () => {
    // 现行主 session 条目契约 = 注册 + 终态两条小条目（record-entry.ts v2）。旧
    // 「落标 entry」（batchFinalized=true）已无任何 v2 写入侧，兼容读面亦随 v1 快照
    // 层删除——本用例守 v2 条目对经真实落盘 → scanLastRecordEntries 投影的终局域
    // 保真（终态条目携带的字段读回不丢）。
    const seedPi = makeWritingPi();
    for (const entry of v2Entries(
      memberRecord({ id: "sa-bf-a", status: "idle", endedAt: 2000, result: "done-a", stopReason: "completed" }),
    )) {
      seedPi.appendEntry(SUBAGENT_RECORD_CUSTOM_TYPE, entry);
    }

    // 读侧：真实 readFileSync 扫描 + 投影（store 测试后门访问，零 mock 断言面）
    const fresh = new SubagentRecordStore(() => sessionsDir, undefined, { appendEntry: appendEntryMock }, () => manifestDir);
    const scanned = fresh.scanLastRecordEntries(mainFile);
    const a = scanned.find((r) => r.id === "sa-bf-a");

    expect(a).toBeDefined();
    expect(a!.status).toBe("idle");
    expect(a!.result).toBe("done-a");
    expect(a!.stopReason).toBe("completed");
    expect(a!.endedAt).toBe(2000);
    // [已删除断言] batchFinalized / closedReason：v2 条目契约无此二字段的承载位
    // （v2PairToRecord 明确不投影），原断言在 v2 无来源。

    // [collect 退役] pi entry-only record 不经 store 投影是设计内语义（H4 M1
    // 「不重物化」——mergeEntrySourceRecords 收窄到 zcode 锚）：读侧容忍面 =
    // entry 末条扫描链（session-reader 反查投影同源），上方断言已覆盖；此处补
    // 「initSession 恢复段对 v2 条目不炸」（真实组合路径全链跑通）。
    const svc = makeCompatService();
    svc.dispose();
    fresh.dispose();
  });

  it("存量批成员 manifest（批时代产物词汇）无子文件锚时 manifest 源兜底投影可读", () => {
    // 磁盘遗留形态：批写面 batchManifestRecord 产物词汇（legacy status 三态与
    // executionStatus 并存）+ 无子 session 文件（manifest 源兜底路径）。
    fs.writeFileSync(
      path.join(manifestDir, "sa-bf-manifest.json"),
      JSON.stringify({
        id: "sa-bf-manifest",
        rootSessionId: ROOT_SESSION,
        agentName: "/agents/worker.md",
        status: "running",
        executionStatus: "running",
        createdAt: 1000,
        completedAt: 2000,
        task: "batch task",
        slug: "batch",
      }),
      "utf-8",
    );

    const store = new SubagentRecordStore(() => sessionsDir, new ManifestStore(() => manifestDir));
    const rec = store.collectRecords(10, "all").find((r) => r.id === "sa-bf-manifest");
    expect(rec).toBeDefined();
    // manifest 源投影按 executionStatus 两态权威词读回：legacy running = §3.2.8
    // 活跃成员词汇 → running 投影（活跃可见），不炸、不丢 identity。
    expect(rec?.status).toBe("running");
    expect(rec?.agent).toBe("/agents/worker.md");
    expect(rec?.task).toBe("batch task");
    store.dispose();
  });

  it("v2 条目与 manifest 并存 → collectRecords 重建投影完整（容忍既有 entry）", () => {
    // 并存形态：v2 条目对（注册 + 终态）+ 批时代 manifest
    const seedPi = makeWritingPi();
    for (const entry of v2Entries(
      memberRecord({ id: "sa-bf-both", status: "idle", endedAt: 4000, result: "both-sources" }),
    )) {
      seedPi.appendEntry(SUBAGENT_RECORD_CUSTOM_TYPE, entry);
    }
    fs.writeFileSync(
      path.join(manifestDir, "sa-bf-both.json"),
      JSON.stringify({
        id: "sa-bf-both",
        rootSessionId: ROOT_SESSION,
        agentName: "/agents/worker.md",
        status: "running",
        executionStatus: "idle",
        closedReason: "gc",
        createdAt: 1000,
        completedAt: 4000,
        task: "batch task",
        slug: "batch",
      }),
      "utf-8",
    );

    // 模拟重启重建：走真实 SubagentService.initSession 组合路径。manifest 存在 →
    // manifest 源兜底投影（无子文件锚时的可见面），容忍既有 entry 并存不炸、
    // identity 不丢。
    const svc = makeCompatService();
    // queries 面无 rootFilter 参数——rootSessionId 由 initSession 供给的 sessionRootId
    // 内部承担（ROOT_SESSION 过滤语义一致）。
    const rec = svc.queries.collectRecords(10, "all").find((r) => r.id === "sa-bf-both");
    expect(rec).toBeDefined();
    expect(rec!.status).toBe("idle"); // manifest executionStatus=idle 两态权威词读回
    expect(rec!.agent).toBe("/agents/worker.md");
    expect(rec!.task).toBe("batch task");
    // v2 条目对经末条扫描链读取（session-reader 反查投影同源）——终局域保真；
    // batchFinalized 已无 v2 来源（原断言删除）。
    const fresh = new SubagentRecordStore(() => sessionsDir, new ManifestStore(() => manifestDir), { appendEntry: appendEntryMock }, () => manifestDir);
    const scanned = fresh.scanLastRecordEntries(mainFile);
    const seeded = scanned.find((r) => r.id === "sa-bf-both");
    expect(seeded).toBeDefined();
    expect(seeded!.status).toBe("idle");
    expect(seeded!.result).toBe("both-sources");
    fresh.dispose();
    svc.dispose();
  });
});

}

// ══════ 来源: src/execution/__tests__/notify-round-chain.test.ts ══════

// src/execution/__tests__/notify-round-chain.test.ts
//
// 通知链路真实执行回归（u-5c 迁自壳套件两文件，被测主体是 core 件）：
//   - [N2]（迁自壳 chatmode-round-notify-real-chain.test.ts，全文件唯一用例，
//     N2 空回复回归的唯一防线——迁移保活）：chatMode 回合通知正文经真实执行链路
//     （execute → kickOffChatRound → 协议 engine.run → run 应答 settle →
//     notifyComplete → BgNotifier → pi.sendMessage）流入本回合真实回复，非 "(empty)"。
//   - 首回合闭环独有断言范围（迁自壳 first-round-closure-service.test.ts；其余条目
//     core conversation-continuation.test.ts 已有同层更强覆盖，随壳文件删除）：
//       T1  notifyComplete 入参形状（record 入参 = 回合结束翻边后簿记，round/result 已写）；
//       [M3] busy 对照：真在跑 background（镜像活进程 + 无 timer）仍挂合并窗口；
//       [N1] one-shot 完成通知载荷派生视图 details.status="running"。
//
// round2 审查实证的断链（inproc 形态）：agent_settled → onRoundSettled 先 notifyComplete
//（此时 record.result 从未被写）→ 回合通知正文恒 "(empty)"。修复 = onRoundSettled
// 从 run 应答 outcome.content 写入 record.result。
//
// [W3 改写 → H1 U6] 契约：会话形态回合经协议引擎（registry 'pi' cli 形态 port），
// live turns 留在引擎进程内，core 的回合文本增量权威 = run 应答 outcome.content。
// registerFakePiEngine 协议替身驱动同一链路，断言「通知正文含本回合真实回复（非
// (empty)）」的行为语义。禁止手工预置 record.result——正文必须从应答 settle 真实流入。
//
// 通知域 fake 投递端口（DeliveryPortHandle 替身，core 依赖闭包不含 pi-delivery-
// port——消费 notify-ports 转写类型）：[M3]/[N1] 的「同 id:round 幂等吞第二次」与
// merge 判定分流依赖 port.deliver 消费语义（降级直发无 dedupe 会让 sendMessage
// 计数翻倍）；替身形态（幂等吞 / merge 透传 / 非 merge 受理即注入）见 makeFakePort。
// 合并注记：来源文件级 notify 域装配 hook（configureNotifyDomain/resetNotifyDomain-
// ForTests + currentFakePort 复位）下沉进两个 describe。
{
// ─── fake 投递端口（port.deliver 消费方：同 id 幂等吞 + 边沿即投注入）────────
//
// 波 2 改写对位：原「投递内核等价桩」（dedupe / busy gate / 合批窗口）随内核队列
// 持有退役——port 形态下受理即入 pi 原生队列（忙时不拒）。[§3.3.7③] 攒批窗退役
// 后无 merge 维度（替身保留恒 false 的 merge 位仅作形态存证），本文件断言范围
// 两片：幂等键判重（同 id:round 吞）、全部条目受理即注入（观察侧 = pi.sendMessage）。

type FakePortRecord = { id: string; merge: boolean };

function makeFakePort(inject: (message: unknown) => void) {
  const seen = new Set<string>();
  const records: FakePortRecord[] = [];
  const handle: DeliveryPortHandle = {
    deliver(envelope, opts) {
      const id = envelope.id ?? "gen-id";
      if (seen.has(id)) return { kind: "swallowed", reason: "already-seen" };
      seen.add(id);
      // [subagent-observability §3.3.7③] 攒批窗退役：deliver opts 无 merge 字段——
      // 全部条目受理即注入（替身的 merge 维度随机制删除）。
      const merge = false;
      records.push({ id, merge });
      if (!merge) {
        // 受理即注入（pi 原生队列忙时不拒——本文件无注入失败场景）；details 由
        // 真实 port 在注入前补 deliveryId，本替身按 notifier 业务 details 原样透传。
        inject({
          customType: envelope.payload.customType,
          content: envelope.payload.content,
          display: envelope.payload.display,
          details: envelope.payload.details,
        });
      }
      return { kind: "accepted", id };
    },
    flush() {
      // [§3.3.7③] 攒批窗退役后无挂起条目（全部边沿即投），flush 仅保留强制出站
      // 转发语义——本替身无缓冲，直通为空。
    },
  };
  return { handle, records };
}

// 投递端口经通知域窄端口注入（getDeliveryPort 槽访问器；当前用例的 fake port 由
// describe 内 beforeEach 装配赋值）；afterEach 重置防注入态泄漏。
let currentFakePort: ReturnType<typeof makeFakePort> | undefined;

/** 暴露私有 store / notifyHost 的接口（测试专用 cast）。
 *  [D4-①] notifyComplete 已随通知簇搬至 notify-host——经 notifyHost 面访问。
 *  [merge 适配] notifyComplete 调用点已改 notifyHost 直通（U2）：入参为
 *  SubagentSession（非 toNotifyRecord 映射后的 BgNotifyRecord）。 */
type ServiceInternals = {
  store: SubagentRecordStore;
  notifyHost: {
    notify(record: { id: string; status: string; round?: number }): void;
    notifyComplete(record: SubagentSession): void;
  };
};

function makeTmpAgentDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "notify-round-chain-"));
}

function makeRecord(id = "sa-test"): SubagentSession {
  return createSubagentSession(id, {
    agent: "general-purpose",
    model: "test-model",
    mode: "background",
    taskPrompt: "do something",
    slug: "test",
    startedAt: 1000,
    rootSessionId: "root-session",
  });
}

describe("[N2] chatMode 回合通知正文：真实执行链路（协议引擎替身）", () => {
beforeEach(() => {
  configureNotifyDomain({ getDeliveryPort: () => currentFakePort?.handle });
});
afterEach(() => {
  resetNotifyDomainForTests();
  currentFakePort = undefined;
});
  let agentDir: string;
  let service: SubagentService;
  let pi: PiMock;
  let internals: ServiceInternals;
  let fake: FakePiEnginePort;

  beforeEach(() => {
    vi.clearAllMocks();
    agentDir = makeTmpAgentDir();
    // journal/records 落盘隔离（测试红线：不触真实数据目录）。initSession 的通知
    // 对账会补投 records 树内的收尾 idle record——数据目录跨用例共享时前一用例的
    // record 会被补投进本用例的 pi 计数（对账判据覆盖回合结束收尾形态后暴露的隔离未结清债权）。
    process.env.TAIJI_AGENT_DATA_DIR = path.join(agentDir, "engine-data");
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    modelService.initModel({
      modelRegistry: emptyRegistry(),
      sessionId: "root-session",
      ctxModel: CTX_MODEL,
    });
    service = new SubagentService({ cwd: agentDir, modelService });
    pi = makePi();
    service.initSession({ pi, sessionId: "root-session" });
    internals = service as unknown as ServiceInternals;
    fake = registerFakePiEngine();
    // fake port 装配（闭包读 let pi——用例内换 pi 后注入点随新 spy）：非 merge 条目
    // 受理即注入 pi.sendMessage。
    currentFakePort = makeFakePort((message) => {
      pi.sendMessage(message as never, { triggerTurn: true });
    });
  });

  afterEach(() => {
    service.dispose();
    // registry 是 globalThis 进程单例——清空防替身引擎泄漏进其他测试文件。
    clearEngines();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("真实 execute + 协议 idle 相位/应答 settle 驱动 → 通知正文含本回合真实回复（非 (empty)）", async () => {
    const ROUND_REPLY = "THE ROUND REPLY";
    const SESSION_FILE = path.join(agentDir, "sess-round-1.jsonl");

    // 真实链路：execute → kickOffChatRound → 协议 engine.run（会话形态 resume{recordId}）。
    const handle = await service.execute({
      taskPrompt: "tell me something",
      slug: "round-notify",
    });
    await vi.waitFor(() => expect(fake.runs).toHaveLength(1), { interval: 1 });
    const run = fake.runs[0];
    expect(run.ctx.resume?.recordId).toBe(handle.subagentId);

    // 真实事件链（[H1 U6] 协议时序）：回合内流式 delta（text 增量 → stream widget 面）→
    // run 应答 settle（= agent_settled，outcome.content = 本回合增量权威 → record.result
    // 写入 → notify；sessionFile 锚点经 outcome.sessionFile 回填 + 绑定落盘）。
    run.emitDelta(ROUND_REPLY);
    run.settle({ content: ROUND_REPLY, sessionFile: SESSION_FILE });

    // settle → notifyComplete（record.result 从应答 content 写入）→ 无其他 busy background
    // → 立即 flush → pi.sendMessage。
    await vi.waitFor(() => {
      expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    }, { interval: 1 });

    const sentMsg = pi.sendMessage.mock.calls[0]![0] as { customType: string; content: string };
    expect(sentMsg.customType).toBe("subagent-bg-notify");
    // [subagent-observability §3.3.7①] 事实化文案（`finished a round` 硬编码废除）
    expect(sentMsg.content).toContain("completed. Reply:");
    // [N2] 核心：正文含本回合真实回复文本（修复前此处是 "(empty)"）
    expect(sentMsg.content).toContain(ROUND_REPLY);
    expect(sentMsg.content).not.toContain("(empty)");

    // record 侧：result 从应答 content 真实流入（非手工预置）+ 回合结束翻 idle
    //（[two-state-convergence U4/D3]——idle 即 resumable）+ round+1
    const record = internals.store.getMutable(handle.subagentId);
    expect(record).toBeDefined();
    expect(record!.result).toBe(ROUND_REPLY);
    expect(record!.executionPhase).toBe("idle");
    expect(record!.roundIndex).toBe(1);
    // 锚点回填：run 应答 outcome.sessionFile 已回填 record（[H1 U6] 旧 idle 相位
    // anchor 驱动退役后的唯一回填点，+ record-binding sidecar 落盘）
    expect(record!.sessionFile).toBe(SESSION_FILE);

    // 收尾：settle 后 run 续体的 collectCoordinator 回注与 settle 内 notify 同 id:round →
    // dedup 吞——总发送数仍恰为 1。
    await new Promise((r) => setTimeout(r, 30));
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);

    // [C2] 终态语义扩展的现状承接：末条回合通知含 Full transcript 指针行——chatMode:true
    // 经 toNotifyRecord 条件透传 record.sessionFile（锚点回填产物）到通知正文。
    const lastMsg = pi.sendMessage.mock.calls[0]![0] as { content: string; details?: { sessionFile?: string } };
    expect(lastMsg.details?.sessionFile).toBe(SESSION_FILE);
    expect(lastMsg.content).toContain(`\n\nFull transcript: ${SESSION_FILE}`);
  });
});

describe("首回合闭环独有断言范围（迁自壳 first-round-closure-service.test.ts）", () => {
beforeEach(() => {
  configureNotifyDomain({ getDeliveryPort: () => currentFakePort?.handle });
});
afterEach(() => {
  resetNotifyDomainForTests();
  currentFakePort = undefined;
});
  let agentDir: string;
  let service: SubagentService;
  let internals: ServiceInternals;
  let fake: FakePiEnginePort;
  let pi: PiMock;

  beforeEach(() => {
    _resetCoreSpawnedChildrenMirrorForTest();
    agentDir = makeTmpAgentDir();
    // journal/records 落盘隔离（同 [N2] describe 先例——initSession 对账读 records 树）。
    process.env.TAIJI_AGENT_DATA_DIR = path.join(agentDir, "engine-data");
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    modelService.initModel({
      modelRegistry: emptyRegistry(),
      sessionId: "root-session",
      ctxModel: CTX_MODEL,
    });
    service = new SubagentService({ cwd: agentDir, modelService });
    service.initSession({ pi: makePi(), sessionId: "root-session" });
    internals = service as unknown as ServiceInternals;
    fake = registerFakePiEngine();
    pi = makePi();
    // fake port 装配（闭包读 let pi——用例内换 pi 后注入点随新 spy）。
    currentFakePort = makeFakePort((message) => {
      pi.sendMessage(message as never, { triggerTurn: true });
    });
  });

  afterEach(() => {
    service.dispose();
    _resetCoreSpawnedChildrenMirrorForTest();
    // registry 是 globalThis 进程单例——清空防替身引擎泄漏进其他测试文件。
    clearEngines();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("[T1 独有面] 首回合 notifyComplete 入参形状：回合结束翻边 idle 后簿记（round 透传 + result 已写）", async () => {
    service.initSession({ pi, sessionId: "root-session" }); // 换上带 spy 捕获的 pi
    // [collect 退役] 成功回合完成通知唯一通道 = notifyHost.notifyComplete（内部
    // toNotifyRecord 映射 + notifier.notify）——观察点挂 notifyComplete（record 入参）。
    const spy = vi.spyOn(internals.notifyHost, "notifyComplete");

    const handle = await service.execute({ taskPrompt: "do something", slug: "test" });
    await vi.waitFor(() => expect(fake.runs).toHaveLength(1), { interval: 1 });
    fake.runs[0]!.settle({ content: "first-round-done" });

    // [two-state-convergence U4/D3] 写侧翻边：回合结束落 idle（idle 即 resumable）+
    // round 0→1（dedup key 递增）+ record.result 从应答 content 写入。
    await vi.waitFor(() => expect(spy).toHaveBeenCalled(), { interval: 1 });
    const record = internals.store.getMutable(handle.subagentId);
    expect(record).toBeDefined();
    expect(record!.executionPhase).toBe("idle");
    expect(record!.roundIndex).toBe(1);
    expect(record!.result).toBe("first-round-done");
    // 首条通知入参 = 完成通知的 record（回合结束翻边 idle，round 已随簿记 +1 透传，
    // result 从应答 content 写入——BgNotifyRecord 派生视图 status="running" 由
    // notify-host 的映射用例承保）。[collect 退役] 原「settle 内 notify 与 run 续体
    // collectCoordinator 回注」双调用点收敛为成功回合单通道——用户可见部分
    //（pi.sendMessage）恒 1 条（末尾断言）。
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ id: record!.id, round: 1, result: "first-round-done" });
    // record 留 store（首回合完成不终态化——原 early-return 的正语义）
    expect(internals.store.getMutable(record!.id)).toBe(record);
    // 双通知点同 id:round → dedup：用户可见恰 1 条
    await new Promise((r) => setTimeout(r, 20));
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("[M3 busy 对照] 真在跑的 background 工作（镜像活进程 + 无 timer）不推迟投递（边沿即投），同 key 重提由投递日志判重吞", async () => {
    // fake port 装配：非 merge 条目受理即注入 pi.sendMessage（真实 port 直通形态）
    currentFakePort = makeFakePort((message) => {
      pi.sendMessage(message as never, { triggerTurn: true });
    });
    service.initSession({ pi, sessionId: "root-session" }); // 换上带 spy 捕获的 pi
    // 正例（立即送达半边）：chat 回合完成（回合结束翻 idle + arm idle timer → run 应答
    // settle → notifyComplete），record 留 store。旧 hasRunningBackground 按
    // mode==="background" 计数 → 对该 record 恒 true → notify 恒挂 60s 合并窗口，
    // 主 agent 的续聊回复固定延迟 60s（G1 失效）。修复后排除 isIdle（timer armed）
    // record → 立即 flush。
    const handle = await service.execute({ taskPrompt: "do something", slug: "test" });
    await vi.waitFor(() => expect(fake.runs).toHaveLength(1), { interval: 1 });
    fake.runs[0]!.settle({ content: "first-round-done" });

    // [M3] 立即 flush——同步断言 sendMessage 已发出（旧实现此处挂 60s timer，0 次调用）
    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1), { interval: 1 });
    const settled = internals.store.getMutable(handle.subagentId)!;
    expect(settled.roundIndex).toBe(1);
    expect(settled.result).toBe("first-round-done"); // 真实派生（非手工预置）

    // double-notify 防护：显式再 notifyComplete 一次（同 id:round）→ port 幂等键
    // `id:round` 判重吞第二次（swallowed，不重复注入）。
    internals.notifyHost.notifyComplete(settled);
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);

    // 对照半边（本文件独有断言范围）：「在跑的 background 工作」不再影响投递——
    // [subagent-observability §3.3.7③] 攒批窗退役后 deliver opts 无 merge 字段，
    // 边沿即投（done 通知受理即注入；M3 判据回归锚改锚「无合批选项」形态）。
    const busy = makeRecord("sa-busy");
    busy.executionPhase = "running";
    await internals.store.register(busy);
    // 协议形态的「活进程」记录 = core 侧 spawnedChildren 镜像活位（原 hasRunningBackground
    // 判据 hasLiveProcessHandle 读本镜像；该谓词已随攒批窗退役删除）。
    coreSpawnedChildrenMirror().register(busy.id, { pid: 4321, killed: false });
    const done = makeRecord("sa-done");
    done.executionPhase = "idle"; // V1 终态形态：settleRound 收尾 idle，toNotifyRecord 放行
    await internals.store.register(done);
    internals.notifyHost.notifyComplete(done);
    expect(pi.sendMessage).toHaveBeenCalledTimes(2); // 边沿即投——受理即注入
    expect(currentFakePort!.records.at(-1)).toMatchObject({ id: "sa-done:0" }); // 受理锚（dedup key = id:round）
  });

  it("[N1 载荷派生视图] one-shot 成功完成通知：details.status=running（回合结束通知形态）、正文含真实结果，恰 1 条", async () => {
    service.initSession({ pi, sessionId: "root-session" }); // 换上带 spy 捕获的 pi

    const handle = await service.execute({ taskPrompt: "one shot task", slug: "oneshot-n1" });
    await vi.waitFor(() => expect(fake.runs).toHaveLength(1), { interval: 1 });
    fake.runs[0]!.settle({ content: "done" });

    await vi.waitFor(() => {
      expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    }, { interval: 1 });
    const sentMsg = pi.sendMessage.mock.calls[0]![0] as {
      customType: string;
      content: string;
      details?: { status?: string };
    };
    expect(sentMsg.customType).toBe("subagent-bg-notify");
    // 完成语义 [modeless]：回合结束通知 status=running（旧 idle 折入 running 携带本回合
    // Reply）；closed 仅归档/GC/cancel 路径出现
    expect(sentMsg.details?.status).toBe("running");
    // [subagent-observability §3.3.7①] 回合应答文案事实化：`finished a round` 硬编码
    // 废除——正常回合正文如实携带结果（UC-4/UC-5）
    expect(sentMsg.content).toContain("completed. Reply:");
    expect(sentMsg.content).not.toContain("finished a round");
    expect(sentMsg.content).toContain("done"); // 应答 content，经 MF-2 写入 record.result

    // 恰好 1 条：无第二个通知点（回合结束 settle 单写点；回注同 id:round 被 dedup 吞）
    await new Promise((r) => setTimeout(r, 20));
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);

    // record 落 idle 留守可续聊（万物可续：message 直接续、fork-from 可继承），未终态化
    const record = internals.store.getMutable(handle.subagentId);
    expect(record).toBeDefined();
    expect(record!.executionPhase).toBe("idle");
    expect(record!.result).toBe("done");
  });
});

}


// ══════ 来源: src/execution/registry-reconcile/sweep-binding.test.ts ══════

// src/execution/registry-reconcile/sweep-binding.test.ts
//
// sweep-binding 绑定侧直测：runPendingReconcileSweepForService 的 lookupRecordState
// 闭包 subagent 判据（workflow 判据回归钉在 workflow-state-root.test.ts，此处补
// subagent 两方向：活跃 record 不被 sweep 注销 + 终态/missing 差集补发注销）。
//
// 测试纪律：替身 SubagentRecordStore/PiLike 驱动（不触真实数据目录）；PI_CODING_AGENT_DIR
// stub 指向 tmp（sweep 内判定核目录解析不探测真实 ~/.pi/agent）。
// 合并注记：来源文件级 hook（tmpDir/sessionFile mkdtemp + unstubAllEnvs）下沉进唯一
// describe；区块内局部 makePi 遮蔽文件头 helpers/pi-mock 的同名导入（notify-round-chain
// 等区块用导入版，本区块用本地版——遮蔽语义与来源一致）。TAIJI_AGENT_DATA_DIR：独立
// 文件继承 globalSetup 注入的 ambient 值（runPendingReconcileSweepForService 构造
// workflowStateDir 经 resolveSessionStoreBase 走 env 通道，缺席即落 HostServices 未配置
// 抛错、被 sweep 外层 bestEffort 吞成空转），合并文件里前序区块的 env 直写/删除链使
// ambient 失传，故本节于收集期捕获 ambient 值、beforeEach 显式还原。
{
// ============================================================
// 替身
// ============================================================

type SentMessage = {
  message: { customType: string; content: string; display: boolean };
  options: { deliverAs?: string } | undefined;
};

type TestPi = PiLike & {
  sent: SentMessage[];
  appended: Array<{ customType: string; data: unknown }>;
  emitted: Array<{ channel: string; data: unknown }>;
};

function makePi(): TestPi {
  const sent: SentMessage[] = [];
  const appended: Array<{ customType: string; data: unknown }> = [];
  const emitted: Array<{ channel: string; data: unknown }> = [];
  return {
    sendMessage: vi.fn((message: SentMessage["message"], options?: SentMessage["options"]) => {
      sent.push({ message, options });
    }),
    appendEntry: vi.fn((customType: string, data?: unknown) => {
      appended.push({ customType, data });
    }),
    events: {
      emit: vi.fn((channel: string, data: unknown) => {
        emitted.push({ channel, data });
      }),
    },
    sent,
    appended,
    emitted,
  } as unknown as TestPi;
}

interface StoreHarness { // oe-exempt:20260928:framework:测试替身形状契约——本仓测试 fake 注入常规形态（SubagentRecordStore duck-type 面 + 断言用句柄）
  store: SubagentRecordStore;
  memory: Map<string, SubagentSession>;
  disk: Map<string, SubagentRecordView>;
  /** [W4 收敛] 判据第三级替身面（id → 收编停因）。 */
  adoptedStopReasons: Map<string, string>;
}

/** duck-typed SubagentRecordStore 替身（sweep-binding 消费 getMutable / findLightById /
 *  findAdoptedStopReasonSync 三个读点——真实磁盘发现需 session 文件扫描，与本文件
 *  断言范围无关）。 */
function makeStore(): StoreHarness {
  const memory = new Map<string, SubagentSession>();
  const disk = new Map<string, SubagentRecordView>();
  // [W4 收敛] sweep 判据第三级的替身面：id → 收编停因（生产实现读收编 manifest）。
  const adoptedStopReasons = new Map<string, string>();
  const store = {
    getMutable: (id: string) => memory.get(id),
    findLightById: (id: string) => disk.get(id),
    findAdoptedStopReasonSync: (id: string) => adoptedStopReasons.get(id),
  };
  return { store: store as unknown as SubagentRecordStore, memory, disk, adoptedStopReasons };
}

interface BindingHarness { // oe-exempt:20260928:framework:测试装配契约——binding/store/pi 三件套打包返回，与既有测试 SetupResult 形态同构
  binding: ReconcileSweepBinding;
  store: StoreHarness;
  pi: ReturnType<typeof makePi> | null;
}

function makeBinding(overrides: {
  store?: StoreHarness;
  pi?: ReturnType<typeof makePi> | null;
  sessionFile?: string;
} = {}): BindingHarness {
  const storeHarness = overrides.store ?? makeStore();
  const pi = overrides.pi === undefined ? makePi() : overrides.pi;
  const binding: ReconcileSweepBinding = {
    getStore: () => storeHarness.store,
    getPi: () => pi,
    getMainSessionFile: () => overrides.sessionFile,
    // [session-store-layout-inversion D2/D3] run 域 state 目录分区键（rootSessionId）
    getRootSessionId: () => "sid-sweep-binding",
  };
  return { binding, store: storeHarness, pi };
}

/** 内存 SubagentSession 替身（字段访问范围：id/agent/slug/status/result/
 *  rootSessionId/startedAt/closedReason）。 */
function makeRecord(overrides: Partial<SubagentSession> = {}): SubagentSession {
  return {
    id: "bg-1",
    agent: "worker",
    model: "m",
    mode: "background",
    task: "t",
    slug: "fix-bug",
    startedAt: Date.now() - 1000,
    status: "running",
    rootSessionId: "root-1",
    turnCount: 3,
    ...overrides,
  } as SubagentSession;
}

/** 磁盘 SubagentRecordView 替身（findLightById 返回形态，最小字段集）。 */
function makeDiskRecord(sessionFile: string | undefined, overrides: Partial<SubagentRecordView> = {}): SubagentRecordView {
  return {
    id: "bg-disk",
    agent: "worker",
    task: "t",
    slug: "fix-bug",
    status: "running",
    mode: "background",
    startedAt: Date.now() - 2000,
    rootSessionId: "root-1",
    parentRecordId: undefined,
    depth: 0,
    endedAt: undefined,
    turns: 1,
    totalTokens: 0,
    model: "m",
    eventLog: [],
    displayItems: [],
    sessionFile,
    ...overrides,
  } as unknown as SubagentRecordView;
}

// ============================================================
// 测试
// ============================================================

let tmpDir: string;
let sessionFile: string;

/** 收集期捕获 ambient dataDir（独立文件语义 = 继承 globalSetup 注入值；捕获先于全部
 *  用例运行，不受前序区块 env 直写/删除链影响）。 */
const SWEEP_BINDING_AMBIENT_DATA_DIR = process.env["TAIJI_AGENT_DATA_DIR"];

describe("runPendingReconcileSweepForService 的 subagent 判据（lookupRecordState 闭包）", () => {
beforeEach(() => {
  if (SWEEP_BINDING_AMBIENT_DATA_DIR !== undefined) {
    process.env["TAIJI_AGENT_DATA_DIR"] = SWEEP_BINDING_AMBIENT_DATA_DIR;
  }
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-binding-"));
  sessionFile = path.join(tmpDir, "main-session.jsonl");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
  /** sweep harness：PI_CODING_AGENT_DIR stub（sweep 内判定核目录解析不触真实目录）。 */
  function setup(): { agentDir: string } {
    const agentDir = path.join(tmpDir, "agent");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    return { agentDir };
  }

  function writeRegister(id: string, type: string): void {
    fs.writeFileSync(
      sessionFile,
      JSON.stringify({ customType: "pending:register", data: { id, type, name: id } }) + "\n",
      "utf-8",
    );
  }

  it("isChildProcess=true → 空跑（不读 store、不读 session 文件）", () => {
    setup();
    const h = makeBinding({ sessionFile });
    const getMutableSpy = vi.spyOn(h.store.store, "getMutable");
    runPendingReconcileSweepForService(h.binding, true);
    expect(getMutableSpy).not.toHaveBeenCalled();
    expect(h.pi?.appended ?? []).toHaveLength(0);
  });

  it("getMainSessionFile undefined → 空跑（差集输入源缺席，store 零读取）", () => {
    setup();
    const h = makeBinding({});
    const getMutableSpy = vi.spyOn(h.store.store, "getMutable");
    runPendingReconcileSweepForService(h.binding, false);
    expect(getMutableSpy).not.toHaveBeenCalled();
    expect(h.pi?.appended ?? []).toHaveLength(0);
  });

  it("活跃 subagent record（内存 running）→ 不补注销（误注销活跃 record 的回归钉）", () => {
    setup();
    writeRegister("bg-live", "subagent");
    const h = makeBinding({ sessionFile });
    h.store.memory.set("bg-live", makeRecord({ id: "bg-live" }));
    runPendingReconcileSweepForService(h.binding, false);
    expect(h.pi?.appended ?? []).toHaveLength(0);
    expect(h.pi?.emitted ?? []).toHaveLength(0);
  });

  it("活跃 subagent record（仅磁盘 running）→ 不补注销", () => {
    setup();
    writeRegister("bg-disk", "subagent");
    const h = makeBinding({ sessionFile });
    h.store.disk.set("bg-disk", makeDiskRecord(sessionFile, { id: "bg-disk" }));
    runPendingReconcileSweepForService(h.binding, false);
    expect(h.pi?.appended ?? []).toHaveLength(0);
  });

  it("终态 subagent record（内存 closed，closedReason 有值）→ 差集补发注销（reason 直传 closedReason，status 经 mapReasonToStatus）", () => {
    setup();
    writeRegister("bg-done", "subagent");
    const h = makeBinding({ sessionFile });
    h.store.memory.set("bg-done", makeRecord({ id: "bg-done", executionPhase: "idle", closedReason: "cancelled" }));
    runPendingReconcileSweepForService(h.binding, false);
    expect(h.pi?.appended).toEqual([
      { customType: "pending:unregister", data: { id: "bg-done", reason: "cancelled", status: "cancelled" } },
    ]);
    // [reload-closeout D4] 尽力 emit 已删（恒 no-op 死路径）——注销唯一持久化路径 = appendEntry
    expect(h.pi?.emitted ?? []).toHaveLength(0);
  });

  it("终态 subagent record（磁盘 idle+closedReason，桥接判据命中）→ 补发注销（reason 透传 closedReason；[subagent-observability §3.3.11④] 词表外值 status 落 unknown fail-visible）", () => {
    setup();
    writeRegister("bg-old", "subagent");
    const h = makeBinding({ sessionFile });
    h.store.disk.set(
      "bg-old",
      makeDiskRecord(sessionFile, { id: "bg-old", status: "idle", closedReason: "gc" }),
    );
    runPendingReconcileSweepForService(h.binding, false);
    // [subagent-observability] reason "gc" 在历史六值通道（mapReasonToStatus）落
    // unknown（fail-open=completed 方向整体废除，u1 落地映射侧）；结清语义经
    // resolveSettlementReason("gc") = no_result 新权威通道解析。
    expect(h.pi?.appended).toEqual([
      { customType: "pending:unregister", data: { id: "bg-old", reason: "gc", status: "unknown" } },
    ]);
  });

  it("record 已归档/不存在（双 miss）→ 视同终态补注销（reason=expired）", () => {
    setup();
    writeRegister("bg-gone", "subagent");
    const h = makeBinding({ sessionFile });
    runPendingReconcileSweepForService(h.binding, false);
    expect(h.pi?.appended).toEqual([
      { customType: "pending:unregister", data: { id: "bg-gone", reason: "expired", status: "expired" } },
    ]);
  });

  it("[subagent-observability §3.3.4 失联结清] 磁盘 record 回合落定停因=宿主重启打断（idle + interrupted-by-restart）→ 结清 lost（在途被重启打断，债未经回合结束发射点②结清）", () => {
    setup();
    writeRegister("bg-lost", "subagent");
    const h = makeBinding({ sessionFile });
    h.store.disk.set(
      "bg-lost",
      makeDiskRecord(sessionFile, { id: "bg-lost", status: "idle", stopReason: "interrupted-by-restart" }),
    );
    runPendingReconcileSweepForService(h.binding, false);
    // reason = SettlementReason lost（结清枚举）；历史六值通道对 lost 未知 →
    // unknown（fail-visible 如实），新权威通道 resolveSettlementReason("lost") 原样解析。
    expect(h.pi?.appended).toEqual([
      { customType: "pending:unregister", data: { id: "bg-lost", reason: "lost", status: "unknown" } },
    ]);
  });

  it("[subagent-observability 判据边界] 正常回合结束（stopReason completed/failed）→ 维持 active 不补注销（债已随回合结束发射点②结清，不在册）", () => {
    setup();
    writeRegister("bg-normal", "subagent");
    const h = makeBinding({ sessionFile });
    h.store.disk.set(
      "bg-normal",
      makeDiskRecord(sessionFile, { id: "bg-normal", status: "idle", stopReason: "completed" }),
    );
    runPendingReconcileSweepForService(h.binding, false);
    expect(h.pi?.appended ?? []).toHaveLength(0);
  });

  it("[W4 收敛] v2 收编 record（findLightById 未命中 + 收编 manifest 停因=宿主重启打断）→ 结清 lost（[subagent-observability u3] 收编停因同被重启打断——expired 误注销回归钉保持）", () => {
    setup();
    writeRegister("bg-adopted", "subagent");
    const h = makeBinding({ sessionFile });
    h.store.adoptedStopReasons.set("bg-adopted", "interrupted-by-restart");
    runPendingReconcileSweepForService(h.binding, false);
    const entry = (h.pi?.appended ?? []).find(
      (c) => c.customType === "pending:unregister",
    );
    expect(entry?.data).toMatchObject({
      id: "bg-adopted",
      reason: "lost",
      status: "unknown",
    });
  });

  it("[W4 收敛] v2 收编停因缺席（判据第三级 undefined）→ 维持 missing 分支 expired（保守侧不回归）", () => {
    setup();
    writeRegister("bg-nonadopted", "subagent");
    const h = makeBinding({ sessionFile });
    runPendingReconcileSweepForService(h.binding, false);
    const entry = (h.pi?.appended ?? []).find(
      (c) => c.customType === "pending:unregister",
    );
    expect(entry?.data).toMatchObject({ id: "bg-nonadopted", reason: "expired", status: "expired" });
  });

  it("pi 缺席（getPi null）→ 只判不写，不炸", () => {
    setup();
    writeRegister("bg-gone", "subagent");
    const h = makeBinding({ sessionFile, pi: null });
    expect(() => runPendingReconcileSweepForService(h.binding, false)).not.toThrow();
  });

  it("getStore 抛错（store 未初始化形态）→ best-effort 吞掉不向上抛", () => {
    setup();
    // 差集非空是前置：无 register entry 时 collectActiveRegisterEntries 返回空、
    // 循环零次、lookupRecordState（内含 getStore）不可达，用例空转（MF-R2-2）。
    writeRegister("bg-gone", "subagent");
    const h = makeBinding({ sessionFile });
    let storeRequested = 0;
    h.binding.getStore = () => {
      storeRequested += 1;
      throw new Error("store exploded");
    };
    expect(() => runPendingReconcileSweepForService(h.binding, false)).not.toThrow();
    // 空转检查：getStore 未被触达 = 判据链路没跑，异常根本没进 sweep 外层 catch
    expect(storeRequested).toBeGreaterThanOrEqual(1);
  });
});

}

// ══════ 来源: src/execution/engine/__tests__/conformance/registry-fork-filter.test.ts ══════

// registry-fork-filter.test.ts —— [W6] 翻档 × fork 继承残留的读侧过滤契约 +
// bash 跨 session 可见性显式断言（R4 一刀语义钉住）+ 偏差 #4 探针（goal 检查口径）。
//
// 设计锚点：D4（翻档三连带——读侧
// 过滤三口；分档常量已随 ext-simplify-12 删除，三类型 process 档成为无条件代码
// 自然状态）+ 修订记录 v5-⑤（bash 跨 session 可见性一刀钉成显式选择）+ 验收 A9②
// + impl-plan §5 偏差 #4（W4 交接：goal 检查消费点未传基准，W6 实测裁决是否需
// goal 侧两行传参）。
//
// 被测函数 = `extensions/universal/pending-notifications/src/state.ts` 的导出纯函数
// （零依赖、不触 Pi 运行时——文件头注自证；经相对路径源码消费，subagent-core 无该
// workspace 依赖声明，不加 phantom dep）。分工：
//   - 过滤函数本体 / pending_notifications 工具派生视图（entries 现算）的两口径行为：
//     本套件钉语义（conformance 视角）；
//   - 过滤①②③的**接线**（goal/subagent-workflow/pending-notifications 三消费点
//     透传 currentSessionId）：W4 包内测试已承载（pi-pending-notifications
//     __tests__、subagent-workflow pi-host.test）；
//   - 后代判定口（读侧过滤②）的差集口径与①共用同一函数——本套件①的断言即其
//     语义核心；接线透传由上述 W4 测试守护。
//
// 探针结论（偏差 #4，实测证据 = 「goal 检查口径」describe）：**有虚增**——fork 后
// 父 session 仍活跃的后台任务残留使无基准口径幻 defer。该结论已由 d0b9a6faf
// （2026-09-09，fix(goal): pass currentSessionId）关闭——goal 两处检查现传
// currentSessionId 基准，下方「无基准」形态仅作历史口径对照面保留。
// 合并注记：来源文件级 afterEach（tmpDirs 清理）下沉进五个 describe（对未压栈的前四
// 个为惰性空转，保真全文件生效语义）。runReconcileSweep 原 import 自 registry-reconcile/
// index.ts（re-export 壳），与 reconcile-sweep 区块统一为 authority 模块同符号导入；
// 跨包相对路径 countActiveFromEntries 按载体位置改写上溯层数（6 层 → 5 层）。
{
/** pending:register entry 的落盘形态（对齐 pending-notifications 写入侧契约）。 */
function registerEntry(
  id: string,
  type: "subagent" | "workflow" | "bash",
  sessionId: string,
  overrides: { expiresAt?: number } = {},
): { customType: string; data: Record<string, unknown> } {
  return {
    customType: "pending:register",
    data: {
      id,
      type,
      name: id,
      registeredAt: 1_000,
      sessionId,
      // 真实落盘无 expiresAt 键（写入侧无条件省略）；overrides.expiresAt 模拟历史
      // session 文件遗留的带 TTL 键 entry——差集读取侧刻意不读该键（对照面）。
      ...(overrides.expiresAt !== undefined ? { expiresAt: overrides.expiresAt } : {}),
    },
  };
}

let tmpDirs: string[] = [];


describe("[W6/D4 翻档余义] 三类型跨时长无 TTL 清理（entries 差集现算）", () => {
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  tmpDirs = [];
});
  it("翻档后跨时长（远超旧 1h TTL）无 TTL 清理：三类型 register 均仍 active", () => {
    // NOW = 10 * 3_600_000 + 1：语义对照面基准时刻（旧 1h TTL = 3_600_000ms 的
    // 10 倍 + 1ms，远超旧 1h TTL）。entries 差集不接收时间参数——差集语义刻意
    // 不校验时间，NOW 仅标注对照语义：若旧 session 档 TTL 机器仍在，NOW 时刻
    // bg-1/wf-1 早已被过期清理。
    const NOW = 10 * 3_600_000 + 1;
    // 护栏：钉住对照面确实覆盖「超 TTL」域而非「窗口内未到期」假绿。
    expect(NOW - 1_000).toBeGreaterThan(3_600_000);
    const entries = [
      registerEntry("bg-1", "subagent", "sess-root", { expiresAt: 1_000 + 1 }), // 历史遗留 TTL 键（读取侧不读）
      registerEntry("wf-1", "workflow", "sess-root", { expiresAt: 1_000 + 1 }),
      registerEntry("bt-1", "bash", "sess-root"), // 真实落盘形态：无 expiresAt 键
    ];
    // 旧 session 档语义（1h TTL + 跨 session 补注销）曾把长任务/跨重启注册静默
    // 清除 → 检查失明（事故环 4 放大器）；三类型全 process 档后差集一律续存。
    expect(countActiveFromEntries(entries).ids).toEqual(["bg-1", "wf-1", "bt-1"]);
  });
});

describe("[W6/D4 读侧过滤①] fork 继承残留 × countActiveFromEntries 基准", () => {
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  tmpDirs = [];
});
  it("带基准（currentSessionId）→ 父 session 残留不入差集、本 session 注册计入", () => {
    const entries = [
      registerEntry("parent-bg", "subagent", "sess-parent"),
      registerEntry("own-bg", "subagent", "sess-child"),
      registerEntry("own-bt", "bash", "sess-child"),
    ];
    const result = countActiveFromEntries(entries, { currentSessionId: "sess-child" });
    expect(result.ids).toEqual(["own-bg", "own-bt"]);
  });

  it("缺 sessionId 的旧形态条目视为本 session（宁放行不误杀——防误逐活跃计数）", () => {
    const entries = [{ customType: "pending:register", data: { id: "legacy-bg", type: "subagent" } }];
    expect(countActiveFromEntries(entries, { currentSessionId: "sess-child" }).ids).toEqual(["legacy-bg"]);
  });
});

describe("[W6/R4 一刀] bash 跨 session 可见性显式断言（钉成显式选择的语义变更）", () => {
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  tmpDirs = [];
});
  it("读侧过滤一刀后：子 session 的 goal 不再为父 session 的 bash 任务 defer（带基准口径）", () => {
    // fork 继承：子 session entries 复制父 session 的 bash 后台任务注册
    // （process 档跨 session 存活——U4 补注销对翻档类型不再中性化，残留永久留存）。
    const childEntries = [
      registerEntry("parent-bt", "bash", "sess-parent"),
      registerEntry("child-bt", "bash", "sess-child"),
    ];
    // 设计选择（R4）：按当前 session 过滤——父 session 的 bash 任务不再让子
    // session 的 goal 检查 defer（子 session 有自己的等待域）。
    const scoped = countActiveFromEntries(childEntries, { currentSessionId: "sess-child" });
    expect(scoped.ids).toEqual(["child-bt"]);
    expect(scoped.count).toBe(1); // 只数本 session 的任务
  });

  it("旧行为显式登记：无基准对照面（历史形态）父 bash 残留仍入计数（= defer 驱动）", () => {
    const childEntries = [registerEntry("parent-bt", "bash", "sess-parent")];
    // 显式钉住「一刀的对照面」：不传基准 = 不过滤 = 子 session goal 仍为父 bash
    // 任务 defer。这是读侧过滤一刀**改变的旧行为**——保留此断言防止有人误以为
    // 过滤是缺省语义（偏差 #4：goal 消费点历史形态即此口径，已由 d0b9a6faf 修复
    // 传基准，见探针结论）。
    expect(countActiveFromEntries(childEntries).count).toBe(1);
  });
});

describe("[W6/D4 读侧过滤③] pending_notifications 工具派生视图（entries 现算）", () => {
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  tmpDirs = [];
});
  it("跨 session 残留不进差集、不产生任何写回（跳过不补注销——落盘收尾归 core sweep / bte 对账通道）", () => {
    const entries = [
      registerEntry("parent-bg", "subagent", "sess-parent"),
      registerEntry("own-bg", "subagent", "sess-child"),
    ];
    // 工具派生视图（count/list）不虚报继承残留（A9②：count/list 不含继承残留）——
    // 现算后与读侧过滤①共用同一 countActiveFromEntries 扫描，「落盘了什么」与
    // 「查询到什么」构造性一致。
    const result = countActiveFromEntries(entries, { currentSessionId: "sess-child" });
    expect(result.ids).toEqual(["own-bg"]);
    // 「跳过不补注销」：残留 entry 留在 session 文件（读侧①③口各自兜住差集消费
    // 方），countActiveFromEntries 只读不写——跨 session 写达域缺口由 core 对账
    // sweep 收尾（bte 对账同理直接 appendEntry）。只读性实证：输入数组长度不变，
    // 无补发的 unregister entry。
    expect(entries).toHaveLength(2);
  });
});

describe("[W6/偏差 #4 探针] goal 检查口径（无基准）× fork 残留——实测结论（历史口径）", () => {
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  tmpDirs = [];
});
  // 偏差 #4（impl-plan §5，W4 交接）：W4 读侧过滤①的 currentSessionId 为可选参数，
  // goal 检查消费点未传基准。本探针在 fork 场景实测该口径是否被父 session 注册
  // 残留虚增，结论二选一回写报告：
  //   (a) 无影响（其他机制覆盖）→ 偏差 #4 关闭，goal 零改动；
  //   (b) 有虚增 → 列出确需的两行传参改动点（不改 goal——红线），留主会话裁决。
  //
  // **实测结论：(b) 有虚增。已由 d0b9a6faf（2026-09-09）关闭——goal 现传
  //   currentSessionId 基准，下方证据链与用例为无基准历史形态的对照面。**
  //   证据链（历史口径，d0b9a6faf 前的 goal 检查两处消费点均无基准调用）：
  //     `extensions/universal/goal/src/adapters/event-handlers/agent-end.ts:198`
  //       `const pendingOps = countActiveFromEntries(entries);`（defer 分支判据
  //        = `pendingOps.count > 0`）
  //     `extensions/universal/goal/src/adapters/event-handlers/agent-end.ts:294`
  //       `if (countActiveFromEntries(ctx.sessionManager.getEntries()).count > 0) return;`
  //       （backoff 延迟发射前检查）
  //   下方用例 1 证明该口径在 fork 残留下 count>0 → defer 命中（幻 defer）；
  //   用例 2 证明仅当父任务 record 已终态（core sweep 补注销落盘）才归零——
  //   「父任务仍活跃」窗口内无任何机制覆盖（W4 翻档后 U4 不再中性化）。
  //
  //   已执行的修复（d0b9a6faf，即当时登记的两行传参改动点）：
  //     agent-end.ts:198 → `countActiveFromEntries(entries, { currentSessionId: ctx.sessionManager.getSessionId() })`
  //     agent-end.ts:294 → `countActiveFromEntries(ctx.sessionManager.getEntries(), { currentSessionId: ctx.sessionManager.getSessionId() })`
  //   （getSessionId 是 extension 侧既有取 sessionId 形态——pending-notifications
  //   index.ts:216、subagent-workflow session-lifecycle.ts 同款先例；现行
  //   agent-end.ts 检查注释反向引用本探针作为传基准依据。）

  it("用例 1：父 session 活跃 subagent 残留 → 无基准对照面（历史形态）count>0 → defer 分支命中（虚增）", () => {
    // fork 时刻快照：父 session 派了后台子代理（record 仍 running-resumable），
    // 子 session 继承其 register 残留；goal 检查读到的 entries = 本 session 文件
    // 全量（含继承残留）。历史形态 = 无基准调用（d0b9a6faf 前 agent-end.ts:198
    // 逐字形态；现行已传基准，此对照面锁定「不传则虚增」的机制事实）。
    const childEntries = [
      registerEntry("parent-bg", "subagent", "sess-parent"),
      registerEntry("child-bg", "subagent", "sess-child"),
    ];
    const pendingOps = countActiveFromEntries(childEntries); // ← 无基准对照面（历史形态）
    // defer 分支判据（agent-end.ts:199 `if (pendingOps.count > 0)`）命中：
    // 父 session 的任务让子 session 的 goal 停发 continuation 并 notify
    // 「Goal waiting for 2 background task(s)」——计数含非本 session 任务 = 虚增。
    expect(pendingOps.count).toBe(2);
    expect(pendingOps.ids).toContain("parent-bg");
  });

  it("用例 2：父任务 record 终态后，core sweep 补注销落盘使现状口径归零（虚增仅限活跃窗口）", () => {
    const dir = mkdtempSync(join(tmpdir(), "w6-goal-probe-sweep-"));
    tmpDirs.push(dir);
    const sessionFile = join(dir, "session-child.jsonl");
    writeFileSync(
      sessionFile,
      `${JSON.stringify(registerEntry("parent-bg", "subagent", "sess-parent"))}\n`,
      "utf8",
    );
    // 父任务 record 已终态（closed）：core 对账 sweep 差集补发——appendEntry 权威
    // 落盘到子 session 文件（sweep 的注销对「无基准口径」也生效：差集读侧不过滤，
    // 补发的 unregister entry 抵消 register）。
    const result = runReconcileSweep({
      sessionFile,
      lookupRecordState: () => ({ terminal: true, settlementReason: "completed" }),
      appendEntry: (customType, data) => {
        writeFileSync(sessionFile, `${JSON.stringify({ customType, data })}\n`, { flag: "a" });
      },
    });
    expect(result.reconciled).toEqual(["parent-bg"]);

    // 落盘后 goal 检查（无基准口径，历史形态）重读 entries：计数归零——sweep 是
    // 无基准口径的唯一收敛通道，且只覆盖「record 可判定终态」的窗口；「父任务仍
    // 活跃」窗口（用例 1）无机制覆盖 → 虚增结论 (b) 成立。
    const entriesAfter = readFileSync(sessionFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(countActiveFromEntries(entriesAfter).count).toBe(0);
  });
});

}
