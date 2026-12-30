/**
 * zcode harness 只读适配器测试（W5 case-session-harness-zcode-01）：
 * - 能力声明：内容 7 + family、rename=false、不实现 rename
 * - read：支持组合委托执行器；find / workflow / doctor 走能力门 → 结构化 unsupported_capability
 *   （不调用执行器，不抛异常）
 * - resolve：白名单闸 → 开库 → 会话行核验（真实路径门禁 + 结构化错误：ok / not_found /
 *   read_failed / invalid_input）
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SessionReadQuery, SessionRef } from "@zhushanwen/session-core/port";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const openMock = vi.hoisted(() => vi.fn());
const allowlistMock = vi.hoisted(() => vi.fn());

vi.mock("@zhushanwen/zcode-session-source", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@zhushanwen/zcode-session-source")>();
  return {
    ...actual,
    openZcodeSessionDb: openMock,
    zcodeImportDbAllowlist: allowlistMock,
  };
});

import { createZcodeHarnessPort, ZCODE_CAPABILITIES, ZCODE_HARNESS } from "../zcode.ts";

describe("zcode harness 只读适配器", () => {
  let root: string;
  let agentDir: string;
  let dbPath: string;
  let dispose: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "zcode-harness-test-"));
    agentDir = join(root, "agent");
    dbPath = join(root, "engines", "zcode", "session-db", "db.sqlite");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(root, "engines", "zcode", "session-db"), { recursive: true });
    writeFileSync(dbPath, "sqlite-placeholder", "utf8");
    dispose = vi.fn();
    allowlistMock.mockReset().mockImplementation((dataDir: string) => [
      join(dataDir, "engines", "zcode", "session-db", "db.sqlite"),
    ]);
    openMock.mockReset().mockResolvedValue({
      db: {
        getSessionRow: (id: string) => (id === "sess_ok" ? { id, title: "t" } : undefined),
      },
      via: "L1-direct",
      dispose,
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  function port(execute = vi.fn(async () => ({ ok: true as const, value: { text: "ok" } }))) {
    return createZcodeHarnessPort({ execute });
  }

  it("capabilities：内容 8 + family、rename=false、不实现 rename", () => {
    const p = port();
    expect(p.harness).toBe(ZCODE_HARNESS);
    expect(p.capabilities()).toBe(ZCODE_CAPABILITIES);
    expect(p.capabilities().rename).toBe(false);
    expect(p.capabilities().readFamily).toBe(true);
    expect(p.capabilities().readContent).toBe(true);
    expect(p.capabilities().actions).toEqual([
      "family",
      "outline",
      "expand",
      "detail",
      "read",
      "search",
      "export",
      "extract",
      "result",
    ]);
    expect(p.rename).toBeUndefined();
  });

  describe("read（能力门）", () => {
    it("支持的 action（outline）委托执行器并透传上下文", async () => {
      const execute = vi.fn(async () => ({ ok: true as const, value: { text: "outline" } }));
      const p = port(execute);
      const query: SessionReadQuery = { action: "outline", session: "sa-1" };
      const ref: SessionRef = { harness: ZCODE_HARNESS, sessionId: "sess_ok", file: dbPath, anchor: "sa-1" };
      const context = { agentDir, liveSessionDir: undefined };
      const outcome = await p.read(query, ref, context);
      expect(outcome).toEqual({ ok: true, value: { text: "outline" } });
      expect(execute).toHaveBeenCalledWith(query, ref, context);
    });

    it("family 走端口（支持）", async () => {
      const execute = vi.fn(async () => ({ ok: true as const, value: { text: "family" } }));
      const outcome = await port(execute).read(
        { action: "family", session: "sa-1" },
        { harness: ZCODE_HARNESS, sessionId: "sess_ok", file: dbPath },
      );
      expect(outcome.ok).toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("find / workflow / doctor → 结构化 unsupported_capability（不调执行器、不抛异常）", async () => {
      const execute = vi.fn();
      for (const action of ["find", "workflow", "doctor"] as const) {
        const outcome = await port(execute as never).read(
          { action },
          { harness: ZCODE_HARNESS, sessionId: "sess_ok", file: dbPath },
        );
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
          expect(outcome.error).toMatchObject({
            code: "unsupported_capability",
            harness: "zcode",
            action,
          });
          expect(outcome.error.recover).toContain("仅 pi 会话支持");
        }
      }
      expect(execute).not.toHaveBeenCalled();
    });

    it("跨 harness ref → invalid_input", async () => {
      const execute = vi.fn();
      const outcome = await port(execute as never).read(
        { action: "outline" },
        { harness: "pi", sessionId: "s", file: "/tmp/x.jsonl" },
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.error.code).toBe("invalid_input");
      expect(execute).not.toHaveBeenCalled();
    });
  });

  describe("resolve", () => {
    it("白名单内路径 + 会话行在场 → ok（并释放库句柄）", async () => {
      const outcome = await port().resolve(
        { harness: ZCODE_HARNESS, sessionId: "sess_ok", file: dbPath },
        { agentDir },
      );
      expect(outcome).toEqual({
        ok: true,
        value: {
          ref: { harness: ZCODE_HARNESS, sessionId: "sess_ok", file: dbPath },
          sessionId: "sess_ok",
          file: dbPath,
        },
      });
      expect(openMock).toHaveBeenCalledWith(dbPath);
      expect(dispose).toHaveBeenCalledTimes(1);
    });

    it("库内无该会话行 → not_found（并释放库句柄）", async () => {
      const outcome = await port().resolve(
        { harness: ZCODE_HARNESS, sessionId: "sess_missing", file: dbPath },
        { agentDir },
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe("not_found");
        expect(outcome.error.harness).toBe(ZCODE_HARNESS);
      }
      expect(dispose).toHaveBeenCalledTimes(1);
    });

    it("开库失败（恢复阶梯耗尽）→ read_failed", async () => {
      openMock.mockRejectedValue(new Error("[zcode_db_unreadable] boom"));
      const outcome = await port().resolve(
        { harness: ZCODE_HARNESS, sessionId: "sess_ok", file: dbPath },
        { agentDir },
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe("read_failed");
        expect(outcome.error.message).toContain("boom");
      }
    });

    it("白名单外路径（文件真实存在）→ invalid_input（不开库）", async () => {
      const outside = join(root, "outside.sqlite");
      writeFileSync(outside, "x", "utf8");
      const outcome = await port().resolve(
        { harness: ZCODE_HARNESS, sessionId: "sess_ok", file: outside },
        { agentDir },
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe("invalid_input");
        expect(outcome.error.message).toContain("zcode_db_path_forbidden");
      }
      expect(openMock).not.toHaveBeenCalled();
    });

    it("缺 file / 缺 agentDir / 跨 harness → invalid_input", async () => {
      const p = port();
      const noFile = await p.resolve({ harness: ZCODE_HARNESS, sessionId: "s" }, { agentDir });
      expect(noFile.ok).toBe(false);
      if (!noFile.ok) expect(noFile.error.code).toBe("invalid_input");

      const noAgentDir = await p.resolve({ harness: ZCODE_HARNESS, sessionId: "s", file: dbPath });
      expect(noAgentDir.ok).toBe(false);
      if (!noAgentDir.ok) expect(noAgentDir.error.code).toBe("invalid_input");

      const wrongHarness = await p.resolve({ harness: "pi", sessionId: "s", file: dbPath }, { agentDir });
      expect(wrongHarness.ok).toBe(false);
      if (!wrongHarness.ok) expect(wrongHarness.error.code).toBe("invalid_input");
    });
  });
});
