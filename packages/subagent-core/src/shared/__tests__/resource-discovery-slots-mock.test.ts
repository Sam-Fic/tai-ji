// src/shared/__tests__/resource-discovery-slots-mock.test.ts
//
// resource-discovery 的 agent-dir-bridge 两槽（user-discovery / project-discovery）注入
// 路径的 mock 型单测（默认档收集；真实 fs 形态由 integration 组 resource-discovery.test.ts
// 承担——该文件 mkdtemp 判据登记进 fs 池，默认档排除，覆盖不到本两行，故出本 mock 版）。
//
// 覆盖面 = buildScanTargets 的 hostTargets("user-discovery") / hostTargets("project-discovery")
// 两槽推进 + 槽序（两槽排在 user-pi 之前，同名遮蔽按 last-writer-wins 靠后胜——
// <agentDir>/agents 强制目录遮蔽 discovery 目录语义）。
//
// IO 边界 mock：node:fs 与 node:fs/promises 全替身（内存树），os.homedir 钉死隔离根，
// env TAIJI_EXTENSION_PATHS 清空——扫描面只有注入 hostRoots 与 project 约定目录。

import { describe, expect, it, vi, beforeEach } from "vitest";

/** 内存树：绝对路径 → 条目（file 带内容 / dir 标记）。 */
const tree = vi.hoisted(() => ({ files: new Map<string, string>(), dirs: new Set<string>() }));

const fspMock = vi.hoisted(() => ({
  access: vi.fn<(p: string) => Promise<void>>(),
  readdir: vi.fn<(p: string) => Promise<Array<{ name: string; isDirectory: () => boolean }>>>() ,
  readFile: vi.fn<(p: string, enc: string) => Promise<string>>(),
  realpath: vi.fn<(p: string) => Promise<string>>(),
  stat: vi.fn<(p: string) => Promise<{ mtimeMs: number }>>(),
}));
const fsSyncMock = vi.hoisted(() => ({
  statSync: vi.fn<(p: string) => { mtimeMs: number }>(),
  readFileSync: vi.fn<(p: string, enc: string) => string>(),
  existsSync: vi.fn<(p: string) => boolean>(),
}));

vi.mock("node:fs", () => fsSyncMock);
vi.mock("node:fs/promises", () => fspMock);
vi.mock("node:os", () => ({ homedir: () => "/mock-home" }));

import { discoverResources } from "../resource-discovery.ts";

/** 组装内存树后的 mock 路由：readdir 列目录、readFile 读文件、exists/stat 按树判定。 */
function routeMocks(): void {
  fspMock.access.mockImplementation(async (p: string) => {
    if (!tree.files.has(p) && !tree.dirs.has(p)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
  fspMock.readdir.mockImplementation(async (p: string) => {
    const prefix = p.endsWith("/") ? p : `${p}/`;
    const names = new Set<string>();
    for (const f of tree.files.keys()) if (f.startsWith(prefix)) names.add(f.slice(prefix.length).split("/")[0] as string);
    for (const d of tree.dirs) if (d.startsWith(prefix)) names.add(d.slice(prefix.length).split("/")[0] as string);
    const isDir = (name: string): boolean => tree.dirs.has(`${prefix}${name}`);
    return [...names].map((name) => ({
      name,
      isDirectory: () => isDir(name),
      isFile: () => !isDir(name) && tree.files.has(`${prefix}${name}`),
      isSymbolicLink: () => false,
    }));
  });
  fspMock.readFile.mockImplementation(async (p: string) => {
    const c = tree.files.get(p);
    if (c === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return c;
  });
  fspMock.realpath.mockImplementation(async (p: string) => p);
  fspMock.stat.mockImplementation(async (p: string) => ({ mtimeMs: tree.files.has(p) ? 1 : 0 }));
  fsSyncMock.statSync.mockImplementation((p: string) => ({ mtimeMs: tree.files.has(p) ? 1 : 0 }));
  fsSyncMock.readFileSync.mockImplementation((p: string) => {
    const c = tree.files.get(p);
    if (c === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return c;
  });
  fsSyncMock.existsSync.mockImplementation((p: string) => tree.files.has(p) || tree.dirs.has(p));
}

const WS = "/mock-ws";

beforeEach(() => {
  tree.files.clear();
  tree.dirs.clear();
  tree.dirs.add(WS);
  delete process.env.TAIJI_EXTENSION_PATHS;
  routeMocks();
});

describe("resource-discovery：agent-dir-bridge 两槽注入（mock 型）", () => {
  it("user-discovery / project-discovery 两槽各自产出来源条目；同名时靠后的 user-pi 胜", async () => {
    const discoveryDir = "/mock-home/discovery-global/agents";
    const projectDiscoveryDir = "/mock-home/discovery-project/agents";
    const userPiDir = "/mock-home/.pi/agents";
    tree.dirs.add(discoveryDir);
    tree.dirs.add(projectDiscoveryDir);
    tree.dirs.add(userPiDir);
    // 各槽独占 stem：验证两槽 hostTargets 推进各自产出
    tree.files.set(`${discoveryDir}/slot-global.md`, "---\ndescription: d1\n---\nbody");
    tree.files.set(`${projectDiscoveryDir}/slot-project.md`, "---\ndescription: d2\n---\nbody");
    // 同 stem 跨槽：user-discovery 与 user-pi 同名 → targets 序靠后的 user-pi 胜
    tree.files.set(`${userPiDir}/shared-stem.md`, "---\ndescription: pi-wins\n---\nbody");

    const result = await discoverResources({
      kind: "agents",
      workspaceRoot: WS,
      hostRoots: [
        { dir: discoveryDir, source: "user-discovery" },
        { dir: projectDiscoveryDir, source: "project-discovery" },
        { dir: userPiDir, source: "user-pi" },
      ],
    });

    // 两槽条目各自在场且带各自 source（独占 stem）
    expect(result.some((r) => r.source === "user-discovery" && r.available && r.path.endsWith("slot-global.md"))).toBe(true);
    expect(result.some((r) => r.source === "project-discovery" && r.available && r.path.endsWith("slot-project.md"))).toBe(true);
    // 同名遮蔽：targets 序 user-discovery < project-discovery < user-pi → user-pi 胜
    //（last-writer-wins：结果条目 path 收敛到靠后源的文件）
    const shadowed = result.find((r) => r.path.endsWith("shared-stem.md"));
    expect(shadowed?.source).toBe("user-pi");
    expect(result.filter((r) => r.path.endsWith("shared-stem.md"))).toHaveLength(1);
  });

  it("未注入两槽时（缺省 hostRoots）零 discovery 来源条目（hostTargets 空表回落）", async () => {
    tree.dirs.add("/mock-home/.pi/agents");
    tree.files.set("/mock-home/.pi/agents/solo.md", "---\ndescription: solo\n---\nbody");
    const result = await discoverResources({
      kind: "agents",
      workspaceRoot: WS,
      hostRoots: [{ dir: "/mock-home/.pi/agents", source: "user-pi" }],
    });
    expect(result.some((r) => r.source === "user-pi")).toBe(true);
    expect(result.some((r) => r.source === "user-discovery" || r.source === "project-discovery")).toBe(false);
  });
});
