// scripts/__tests__/check-host-strip-env-keys-sync.test.mjs
//
// 宿主剥离键三方对账检查（scripts/check-host-strip-env-keys-sync.mjs）的 fixture 单测：
// gate 表缺登记键必红 / purity 表多未登记键必红 / 登记表非法必红 / 互指注释丢失必红 /
// 声明改名必红 / 合规树绿——覆盖「三方一致」与各向漂移。fixture 全在 tmpdir（禁触真实
// 仓库）；另有一条真仓只读断言（当前仓库必须恒绿，防检查本体与登记表互相漂移无红灯）。
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractArrayKeys, GATE_DECL, PURITY_DECL } from "../check-host-strip-env-keys-sync.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "check-host-strip-env-keys-sync.mjs");
const REGISTRY_REL = "test-guard/host-strip-env-keys.json";
const GATE_REL = "scripts/quality-gates.mjs";
const PURITY_REL = "test-guard/env-purity.ts";
const KEYS = ["TAIJI_AGENT_SUBAGENT", "TAIJI_PI_HOLDER_SOCKET"];
const POINTERS = "键集单一登记 = test-guard/host-strip-env-keys.json；对账检查 = scripts/check-host-strip-env-keys-sync.mjs";

const tempDirs = [];
function makeTree(files) {
  const dir = mkdtempSync(join(tmpdir(), "host-strip-keys-guard-"));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}
function run(root) {
  return spawnSync(process.execPath, [SCRIPT, "--root", root], { cwd: REPO_ROOT, encoding: "utf8" });
}

const gateFile = (keys, comment = POINTERS) =>
  `/**\n * ${comment}\n */\nconst ${GATE_DECL} = [${keys.map((k) => `'${k}'`).join(", ")}]\nexport function buildGateEnv(baseEnv) { return baseEnv }\n`;
const purityFile = (keys, comment = POINTERS) =>
  `// ${comment}\nconst ${PURITY_DECL} = [${keys.map((k) => `'${k}'`).join(", ")}] as const\n`;
const registryFile = (keys) => JSON.stringify({ keys });

function greenTree() {
  return makeTree({
    [REGISTRY_REL]: registryFile(KEYS),
    [GATE_REL]: gateFile(KEYS),
    [PURITY_REL]: purityFile(KEYS),
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("extractArrayKeys", () => {
  it("单行 / 多行数组与 as const 后缀均能提取键字面量", () => {
    expect(extractArrayKeys(`const A = ['K_ONE', 'K_TWO'] as const\n`, "A")).toEqual(["K_ONE", "K_TWO"]);
    expect(extractArrayKeys("const A = [\n  'K_ONE',\n  'K_TWO',\n]\n", "A")).toEqual(["K_ONE", "K_TWO"]);
  });
  it("声明不存在 → null（触发「未找到声明」红灯）", () => {
    expect(extractArrayKeys(`const B = ['K_ONE']\n`, "A")).toBeNull();
  });
});

describe("check-host-strip-env-keys-sync", () => {
  it("三方一致 → exit 0", () => {
    const res = run(greenTree());
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("三方一致");
    expect(res.stdout).toContain("2 个宿主剥离键");
  });

  it("gate 表缺登记键 → exit 1，点名缺的键与文件", () => {
    const root = makeTree({
      [REGISTRY_REL]: registryFile(KEYS),
      [GATE_REL]: gateFile(["TAIJI_PI_HOLDER_SOCKET"]),
      [PURITY_REL]: purityFile(KEYS),
    });
    const res = run(root);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("scripts/quality-gates.mjs");
    expect(res.stderr).toContain("缺登记键");
    expect(res.stderr).toContain("TAIJI_AGENT_SUBAGENT");
  });

  it("purity 表多出未登记键 → exit 1", () => {
    const root = makeTree({
      [REGISTRY_REL]: registryFile(KEYS),
      [GATE_REL]: gateFile(KEYS),
      [PURITY_REL]: purityFile([...KEYS, "TAIJI_ROGUE_KEY"]),
    });
    const res = run(root);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("test-guard/env-purity.ts");
    expect(res.stderr).toContain("多出未登记键");
    expect(res.stderr).toContain("TAIJI_ROGUE_KEY");
  });

  it("登记表 keys 非法（空数组 / 非 env 键形态 / JSON 损坏）→ exit 1", () => {
    for (const registry of ['{"keys": []}', '{"keys": ["lower_case"]}', "{ broken"]) {
      const root = makeTree({
        [REGISTRY_REL]: registry,
        [GATE_REL]: gateFile(KEYS),
        [PURITY_REL]: purityFile(KEYS),
      });
      const res = run(root);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("test-guard/host-strip-env-keys.json");
    }
  });

  it("消费文件丢失互指注释（指向登记表 / 对账脚本）→ exit 1", () => {
    const root = makeTree({
      [REGISTRY_REL]: registryFile(KEYS),
      [GATE_REL]: gateFile(KEYS, "宿主专属通道变量（gate 子进程必剥）。"),
      [PURITY_REL]: purityFile(KEYS),
    });
    const res = run(root);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("丢失互指注释");
    expect(res.stderr).toContain("host-strip-env-keys.json");
    expect(res.stderr).toContain("check-host-strip-env-keys-sync.mjs");
  });

  it("消费表声明被改名 → exit 1（未找到声明）", () => {
    const root = makeTree({
      [REGISTRY_REL]: registryFile(KEYS),
      [GATE_REL]: gateFile(KEYS).replace(GATE_DECL, "GATE_KEYS"),
      [PURITY_REL]: purityFile(KEYS),
    });
    const res = run(root);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`未找到 const ${GATE_DECL}`);
  });

  it("真仓当前恒绿：登记表 ↔ gate 表 ↔ purity 表三方一致（只读）", () => {
    const res = spawnSync(process.execPath, [SCRIPT], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("三方一致");
  });
});
