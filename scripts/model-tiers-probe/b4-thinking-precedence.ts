// B4：思考等级优先级与钳制（轻量——进程内驱动 ModelConfigService.resolveModel，
// 注入 modelRegistry 端口，读对外解析结果与 warning 留痕）。
// - 档位 fast 自带 medium、工具显式 high → high（显式优先，F5 四象限「按指定」）；
// - 档位 deep 自带 xhigh 而 mock-deep 最高可用档为 high → 钳到 high 并留 warning
//  （model-resolver resolveThinkingLevel，warning 经 configureCore 宿主端口捕获计数）。
// 轻量替代的真机路径 = subagent_start 带显式 thinkingLevel 的子进程请求字段。
// 预期 contains：RESULT fail=0 / EXPLICIT_WINS=high / CLAMP_TO=high / CLAMP_WARNING=1
//
// 命令形态：cd packages/subagent-core && node --import tsx ../../scripts/model-tiers-probe/b4-thinking-precedence.ts
// （cwd = 包目录，源码 import 经包内 node_modules 链接解析 workspace 依赖——与
// src/__tests__/model-tiers.test.ts 同一解析形态；真文件系统自建自删 mkdtemp。）
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ASSEMBLY_FAILURE_EXIT, JSON_PRINT_INDENT, Probe, rmRf } from "./harness.mjs";
import { configureCore, type HostServices, type LogLevel } from "../../packages/subagent-core/src/core/host-services.ts";
import {
  ModelConfigService,
  type ModelServiceSessionInit,
} from "../../packages/subagent-core/src/execution/assembly/model-config-service.ts";
import type { ModelInfo, ModelRegistryLike } from "../../packages/subagent-core/src/execution/assembly/model-resolver.ts";

const probe = new Probe();
let dataDir, agentDir;

// model-resolver 的 clamp warning 走 core logger facade → configureCore 宿主端口；
// 捕获 component=model-resolver 且消息带 thinkingLevel 的 warn 计数。
let resolverWarns = 0;
const host: HostServices = {
  dataRoot: () => dataDir!,
  log: (level: LogLevel, component: string, message: string) => {
    if (level === "warn" && component === "model-resolver" && message.includes("thinkingLevel")) {
      resolverWarns += 1;
    }
  },
};

function makeModel(id: string, thinkingLevelMap?: Record<string, unknown>): ModelInfo {
  return {
    id,
    name: id,
    provider: "mockllm",
    reasoning: true,
    ...(thinkingLevelMap !== undefined ? { thinkingLevelMap } : {}),
  };
}

const registry: ModelRegistryLike = {
  getAvailable: () => [
    makeModel("mock-main"),
    // mock-fast 支持全档（off..max）——显式 high 原样采纳，不被钳
    makeModel("mock-fast", { off: "auto", minimal: "auto", low: "auto", medium: "auto", high: "auto", xhigh: "auto", max: "auto" }),
    // mock-deep 最高可用档 high（xhigh 显式 null = 不支持）——档位自带 xhigh 应被钳到 high
    makeModel("mock-deep", { off: "auto", minimal: "auto", low: "auto", medium: "auto", high: "auto", xhigh: null }),
  ],
  find: (provider, modelId) =>
    registry.getAvailable().find((m) => m.provider === provider && m.id === modelId),
  hasConfiguredAuth: () => true,
};

async function main() {
  // 临时数据根（mkdtemp 自建自删；env 指向 tmp，杜绝继承真实数据目录的读路径）
  dataDir = mkdtempSync(join(tmpdir(), "mt-b4-data-"));
  agentDir = join(dataDir, "agent");
  mkdirSync(join(agentDir, "config"), { recursive: true });
  writeFileSync(
    join(agentDir, "config", "model-tiers.json"),
    JSON.stringify(
      {
        version: 1,
        tiers: [
          { id: "fast", model: "mockllm/mock-fast", thinkingLevel: "medium" },
          { id: "deep", model: "mockllm/mock-deep", thinkingLevel: "xhigh" },
        ],
      },
      null,
      JSON_PRINT_INDENT,
    ),
  );
  process.env.TAIJI_AGENT_DATA_DIR = dataDir;
  configureCore(host);

  const service = new ModelConfigService({ agentDir, cwd: dataDir });
  const init: ModelServiceSessionInit = {
    modelRegistry: registry,
    // 合法形态 sid（isPiSessionId 同域校验）；会话覆盖文件不存在 → 生效表 = 全局表
    sessionId: "b4probe00000000000000000000000000000",
  };
  service.initModel(init);

  // 档位名派发（快照已由 initModel 从真实文件播种）+ 工具显式 high
  const explicit = service.resolveModel("", { model: "fast", thinkingLevel: "high" });
  probe.assert(
    "EXPLICIT_WINS",
    explicit.model.id === "mock-fast" && explicit.thinkingLevel === "high",
    `EXPLICIT_WINS=high observed=${explicit.model.id}:${explicit.thinkingLevel ?? "none"}`,
  );

  // 基线：无显式 thinkingLevel → 档位自带 medium 原样生效（对照，证明显式是覆盖而非缺省）
  const baseline = service.resolveModel("", { model: "fast" });
  probe.assert(
    "TIER_BUILTIN_BASELINE",
    baseline.model.id === "mock-fast" && baseline.thinkingLevel === "medium",
    `TIER_BUILTIN=medium observed=${baseline.model.id}:${baseline.thinkingLevel ?? "none"}`,
  );

  // 钳制：档位 deep 自带 xhigh，mock-deep 最高可用档 high → 钳到 high
  const warnsBefore = resolverWarns;
  const clamped = service.resolveModel("", { model: "deep" });
  const clampOk = clamped.model.id === "mock-deep" && clamped.thinkingLevel === "high";
  probe.assert(
    "CLAMP_TO",
    clampOk,
    `CLAMP_TO=high requested=xhigh observed=${clamped.model.id}:${clamped.thinkingLevel ?? "none"}`,
  );

  // 钳制留 warning（恰好一条，本调用窗口内）
  const warnDelta = resolverWarns - warnsBefore;
  probe.assert(
    "CLAMP_WARNING",
    warnDelta === 1,
    `CLAMP_WARNING=1 observed=${warnDelta}`,
  );
}

main()
  .then(() => {
    const code = probe.finish();
    if (dataDir) rmRf(dataDir);
    process.exit(code);
  })
  .catch((err) => {
    console.error(`[b4] assembly failure (exit 2): ${err?.stack ?? err}`);
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`);
    if (dataDir) rmRf(dataDir);
    process.exit(ASSEMBLY_FAILURE_EXIT);
  });
