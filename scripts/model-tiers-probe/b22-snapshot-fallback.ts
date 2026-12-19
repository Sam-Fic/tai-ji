// B22：快照空回落现读（轻量——进程内驱动 ModelConfigService.resolveTierRef）。
// - 构造 Service 不经 initModel（本进程尚无 run，run 级快照 undefined）→ 解析现读
//   文件：fast → mockllm/mock-fast:medium；改文件后仍未发布 → 结果随文件变化
//  （FALLBACK_READ_FOLLOWS_FILE=1，表三「本进程尚无 run」行）；
// - refreshRunTierTable() 发布快照后 → 以快照为准不随文件变化（SNAPSHOT_READ_PINNED=1）。
// 预期 contains：RESULT fail=0 / FALLBACK_READ_FOLLOWS_FILE=1 / SNAPSHOT_READ_PINNED=1
//
// 命令形态：cd packages/subagent-core && node --import tsx ../../scripts/model-tiers-probe/b22-snapshot-fallback.ts
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Probe, rmRf } from "./harness.mjs";
import { ModelConfigService } from "../../packages/subagent-core/src/execution/assembly/model-config-service.ts";

const probe = new Probe();
let dataDir, agentDir;

function writeGlobalTiers(tiers) {
  mkdirSync(join(agentDir, "config"), { recursive: true });
  writeFileSync(
    join(agentDir, "config", "model-tiers.json"),
    JSON.stringify({ version: 1, tiers }, null, 2),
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

  // ③ 发布快照（refreshRunTierTable 现读 v2 并发布——initModel / 注入器同款语义）→
  //    改文件不再影响解析
  const published = service.refreshRunTierTable();
  if (published.status !== "ok") throw new Error(`refreshRunTierTable returned ${published.status}`);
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
    process.exit(2);
  });
