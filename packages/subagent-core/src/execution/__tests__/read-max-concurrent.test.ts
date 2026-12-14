// src/execution/__tests__/read-max-concurrent.test.ts
//
// [M4 并发热生效] readMaxConcurrent 归一逻辑规格（默认池，mock 型：node:fs 模块级
// mock——真读盘行为由 logger-quiet-suite 的 readGlobalConfig 集成面承载，本文件只钉
// 组合逻辑：读值透传 / 坏值回缺省 / absent 回缺省 / 读失败回缺省 + 无缓存每次现读）。
// MF-6 拆分：原 4 条真 FS 用例整文件连坐在集成池，mock 化后回默认门禁。

import { describe, expect, it, vi } from "vitest";

const { state, loggerMock } = vi.hoisted(() => ({
  state: { files: new Map<string, string>() },
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("node:fs", async (importActual) => {
  const actual = await importActual<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (path: string): string => {
      const content = state.files.get(path);
      if (content === undefined) {
        const err = new Error(`ENOENT: no such file or directory, open '${path}'`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return content;
    },
  };
});
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { getGlobalConfigPath, readMaxConcurrent } from "../assembly/config.ts";

const configPathOf = (agentDir: string) => getGlobalConfigPath(agentDir);
const writeConfig = (agentDir: string, raw: string) => state.files.set(configPathOf(agentDir), raw);

describe("readMaxConcurrent（M4 直读归一，mock fs）", () => {
  it("合法值透传 + 每次调用现读（改配置即新值，无缓存）", () => {
    const agentDir = "/agents/dir";
    writeConfig(agentDir, JSON.stringify({ version: 1, maxConcurrent: 2 }));
    expect(readMaxConcurrent(agentDir)).toBe(2);
    // 同一 agentDir 改值后再读 → 新值（acquire 时点直读的语义面——无进程内缓存）。
    writeConfig(agentDir, JSON.stringify({ version: 1, maxConcurrent: 3 }));
    expect(readMaxConcurrent(agentDir)).toBe(3);
  });

  it("坏值（0/负/小数/字符串）回默认 6（复用 readGlobalConfig 的 sanitize 路径）", () => {
    const agentDir = "/agents/bad";
    for (const bad of [0, -3, 4.5, "eight"]) {
      writeConfig(agentDir, JSON.stringify({ version: 1, maxConcurrent: bad }));
      expect(readMaxConcurrent(agentDir)).toBe(6);
    }
  });

  it("文件不存在（absent）→ 默认 6", () => {
    expect(readMaxConcurrent("/agents/absent")).toBe(6);
  });

  it("坏 JSON（failed）→ 默认 6", () => {
    const agentDir = "/agents/broken";
    writeConfig(agentDir, "{broken");
    expect(readMaxConcurrent(agentDir)).toBe(6);
  });
});
