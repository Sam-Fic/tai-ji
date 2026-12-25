// B22：快照空回落现读（轻量——进程内驱动 ModelConfigService.resolveTierRef）。
// - 快照空 = 生产可达形态（C-P2 后：initModel 不播种，快照唯一发布方 = 注入器每 run
//   before_agent_start 现读 setRunTierTable；「initModel 后、首 run 前」与本探针的
//   不经 initModel 构造同为空快照形态）→ 解析现读文件：fast → mockllm/mock-fast:medium；
//   改文件后仍未发布 → 结果随文件变化（FALLBACK_READ_FOLLOWS_FILE=1，表三「本进程
//   尚无 run」行）；
// - 注入器同款语义发布快照（readEffectiveModelTiers 现读 + setRunTierTable）后 →
//   以快照为准不随文件变化（SNAPSHOT_READ_PINNED=1）。
// 预期 contains：RESULT fail=0 / FALLBACK_READ_FOLLOWS_FILE=1 / SNAPSHOT_READ_PINNED=1
//
// 命令形态：cd packages/subagent-core && node --import tsx ../../scripts/model-tiers-probe/b22-snapshot-fallback.ts
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ASSEMBLY_FAILURE_EXIT, JSON_PRINT_INDENT, Probe, rmRf } from "./harness.mjs";
import { ModelConfigService } from "../../packages/subagent-core/src/execution/assembly/model-config-service.ts";
import { readEffectiveModelTiers } from "../../packages/subagent-core/src/execution/assembly/model-tiers.ts";

const probe = new Probe();
let dataDir, agentDir;

function writeGlobalTiers(tiers) {
  mkdirSync(join(agentDir, "config"), { recursive: true });
  writeFileSync(
    join(agentDir, "config", "model-tiers.json"),
    JSON.stringify({ version: 1, tiers }, null, JSON_PRINT_INDENT),
  );
}

/** resolveTierRef('fast') 结果的「model:thinkingLevel」字串（error → kind 串）。 */
function tierOf(service) {
  const r = service.resolveTierRef("fast");
  if (r.kind === "tier") return `${r.model}${r.thinkingLevel !== undefined ? `:${r.thinkingLevel}` : ""}`;
  if (r.kind === "model") return `passthrough:${r.ref}`;
  return `error:${r.code}`;
}

async function main() {
  dataDir = mkdtempSync(join(tmpdir(), "mt-b22-data-"));
  agentDir = join(dataDir, "agent");
  mkdirSync(join(agentDir, "config"), { recursive: true });
  process.env.TAIJI_AGENT_DATA_DIR = dataDir; // 卫生：探针进程不继承真实数据目录

  writeGlobalTiers([{ id: "fast", model: "mockllm/mock-fast", thinkingLevel: "medium" }]);

  // 不调 initModel：run 级快照保持 undefined（本进程尚无 run 的 B22 形态）
  const service = new ModelConfigService({ agentDir, cwd: agentDir });
  if (service.getRunTierTable() !== undefined) {
    throw new Error("fresh ModelConfigService must have no published tier snapshot");
  }

  // ① 未发布快照 → 现读文件得 mock-fast:medium
  const v1 = tierOf(service);
  const r1 = service.resolveTierRef("fast");
  probe.assert(
    "FALLBACK_READ_INITIAL",
    r1.kind === "tier" && r1.model === "mockllm/mock-fast" && r1.thinkingLevel === "medium",
    `FALLBACK_READ=mockllm/mock-fast:medium observed=${v1}`,
  );

  // ② 改文件后仍未发布 → 结果随文件变化（不缓存、不钉死）
  writeGlobalTiers([{ id: "fast", model: "mockllm/mock-deep", thinkingLevel: "high" }]);
  const v2 = tierOf(service);
  const follows = v1 === "mockllm/mock-fast:medium" && v2 === "mockllm/mock-deep:high";
  probe.assert(
    "FALLBACK_READ_FOLLOWS_FILE",
    follows,
    `FALLBACK_READ_FOLLOWS_FILE=1 v1=${v1} v2=${v2}`,
  );

  // ③ 发布快照（注入器发布同款语义：readEffectiveModelTiers 现读 v2 + setRunTierTable
  //    ——initModel 不播种（C-P2），注入器是快照唯一发布方）→ 改文件不再影响解析
  const published = readEffectiveModelTiers(undefined, agentDir);
  if (published.status !== "ok") throw new Error(`published read returned ${published.status}`);
  service.setRunTierTable(undefined, published);
  writeGlobalTiers([{ id: "fast", model: "mockllm/mock-main", thinkingLevel: "low" }]);
  const v3 = tierOf(service);
  const r3 = service.resolveTierRef("fast");
  const pinned = r3.kind === "tier" && r3.model === "mockllm/mock-deep" && r3.thinkingLevel === "high";
  probe.assert(
    "SNAPSHOT_READ_PINNED",
    pinned && v3 === "mockllm/mock-deep:high",
    `SNAPSHOT_READ_PINNED=1 snapshot=mockllm/mock-deep:high fileNow=mockllm/mock-main:low resolved=${v3}`,
  );

  // ④ 旁证：含 / 的具体模型串透传不经表（快照在场也不劫持）
  const pass = service.resolveTierRef("mockllm/mock-fast:low");
  probe.assert(
    "REF_PASSTHROUGH",
    pass.kind === "model" && pass.ref === "mockllm/mock-fast:low",
    `REF_PASSTHROUGH=1 kind=${pass.kind} ref=${pass.kind === "model" ? pass.ref : "n/a"}`,
  );
}

main()
  .then(() => {
    const code = probe.finish();
    if (dataDir) rmRf(dataDir);
    process.exit(code);
  })
  .catch((err) => {
    console.error(`[b22] assembly failure (exit 2): ${err?.stack ?? err}`);
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`);
    if (dataDir) rmRf(dataDir);
    process.exit(ASSEMBLY_FAILURE_EXIT);
  });
