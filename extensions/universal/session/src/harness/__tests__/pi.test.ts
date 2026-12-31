/**
 * pi harness 适配器测试（W5 case-session-harness-pi-01）：
 * - resolve：真实 tmp JSONL header 核验（header id 回填 / 文件缺席 not_found /
 *   缺 file invalid_input / 非 session header read_failed）
 * - read：委托执行器并透传上下文；跨 harness ref 拒绝（invalid_input）
 * - rename：绑定句柄时调用 setSessionName 并回读；无句柄 rename_failed；空标题 invalid_input
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SessionReadQuery, SessionRef } from "@zhushanwen/session-core/port";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPiHarnessPort, PI_CAPABILITIES, PI_HARNESS } from "../pi.ts";

describe("pi harness 适配器", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-harness-test-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  function writeSessionFile(name: string, header: string): string {
    const file = join(dir, name);
    writeFileSync(file, `${header}\n`, "utf8");
    return file;
  }

  function port(execute = vi.fn(async () => ({ ok: true as const, value: { text: "ok" } })), handle?: () => { setSessionName: (t: string) => void } | undefined) {
    return createPiHarnessPort({ execute, handle });
  }

  it("capabilities：harness 能力面 11 action（不含宿主层 doctor）+ 可改名", () => {
    const p = port();
    expect(p.harness).toBe(PI_HARNESS);
    expect(p.capabilities()).toBe(PI_CAPABILITIES);
    expect(p.capabilities().rename).toBe(true);
    expect(p.capabilities().actions).toHaveLength(11);
    expect(p.capabilities().actions).not.toContain("doctor");
  });

  describe("resolve", () => {
    it("合法 session header → 回填 header 真实 id 与内容源路径", async () => {
      const file = writeSessionFile(
        "sess.jsonl",
        JSON.stringify({ type: "session", id: "sess-real-id", cwd: "/tmp/work" }),
      );
      const outcome = await port().resolve({ harness: PI_HARNESS, sessionId: "placeholder", file });
      expect(outcome).toEqual({
        ok: true,
        value: {
          ref: { harness: PI_HARNESS, sessionId: "sess-real-id", file },
          sessionId: "sess-real-id",
          file,
        },
      });
    });

    it("文件不存在 → not_found（结构化，不抛异常）", async () => {
      const outcome = await port().resolve({
        harness: PI_HARNESS,
        sessionId: "sess-x",
        file: join(dir, "missing.jsonl"),
      });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe("not_found");
        expect(outcome.error.harness).toBe(PI_HARNESS);
      }
    });

    it("缺 file（未定位内容源）→ invalid_input + 恢复指引", async () => {
      const outcome = await port().resolve({ harness: PI_HARNESS, sessionId: "sess-x" });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe("invalid_input");
        expect(outcome.error.recover).toContain("session_read");
      }
    });

    it("首行非 session header → read_failed", async () => {
      const file = writeSessionFile("bad.jsonl", JSON.stringify({ type: "message", id: "m1" }));
      const outcome = await port().resolve({ harness: PI_HARNESS, sessionId: "sess-x", file });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.error.code).toBe("read_failed");
    });

    it("跨 harness ref → invalid_input", async () => {
      const outcome = await port().resolve({ harness: "zcode", sessionId: "sess-x", file: "x" });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.error.code).toBe("invalid_input");
    });
  });

  describe("read", () => {
    it("委托执行器（透传 query / ref / context）并原样返回结构化结果", async () => {
      const execute = vi.fn(async () => ({
        ok: true as const,
        value: { text: "outline text", details: { turns: 2 } },
      }));
      const p = port(execute);
      const query: SessionReadQuery = { action: "outline", session: "sess-1" };
      const ref: SessionRef = { harness: PI_HARNESS, sessionId: "sess-1", file: "/tmp/x.jsonl" };
      const context = { agentDir: "/tmp/agent", liveSessionDir: "/tmp/live" };
      const outcome = await p.read(query, ref, context);
      expect(outcome).toEqual({
        ok: true,
        value: { text: "outline text", details: { turns: 2 } },
      });
      expect(execute).toHaveBeenCalledWith(query, ref, context);
    });

    it("执行器返回结构化失败时原样透传（不抛异常）", async () => {
      const execute = vi.fn(async () => ({
        ok: false as const,
        error: { code: "read_failed" as const, harness: PI_HARNESS, action: "outline" as const, message: "boom" },
      }));
      const outcome = await port(execute).read(
        { action: "outline" },
        { harness: PI_HARNESS, sessionId: "s", file: "/tmp/x.jsonl" },
      );
      expect(outcome).toEqual({
        ok: false,
        error: { code: "read_failed", harness: PI_HARNESS, action: "outline", message: "boom" },
      });
    });

    it("跨 harness ref → invalid_input（不调用执行器）", async () => {
      const execute = vi.fn();
      const outcome = await port(execute as never).read(
        { action: "outline" },
        { harness: "zcode", sessionId: "s", file: "/tmp/x.sqlite" },
      );
      expect(outcome.ok).toBe(false);
      expect(execute).not.toHaveBeenCalled();
    });
  });

  describe("rename", () => {
    it("绑定句柄时调用 setSessionName 并回读实际标题", async () => {
      const setSessionName = vi.fn();
      const outcome = await port(undefined, () => ({ setSessionName })).rename?.(
        { harness: PI_HARNESS, sessionId: "sess-1", file: "/tmp/x.jsonl" },
        "  修复登录超时  ",
      );
      expect(setSessionName).toHaveBeenCalledWith("修复登录超时");
      expect(outcome).toEqual({ ok: true, value: { sessionId: "sess-1", title: "修复登录超时" } });
    });

    it("无 pi 句柄 → rename_failed（结构化错误 + 恢复指引）", async () => {
      const outcome = await port(undefined, () => undefined).rename?.(
        { harness: PI_HARNESS, sessionId: "sess-1" },
        "title",
      );
      expect(outcome?.ok).toBe(false);
      if (outcome && !outcome.ok) {
        expect(outcome.error.code).toBe("rename_failed");
        expect(outcome.error.recover).toContain("rename_session");
      }
    });

    it("空标题（trim 后为空）→ invalid_input（不写标题）", async () => {
      const setSessionName = vi.fn();
      const outcome = await port(undefined, () => ({ setSessionName })).rename?.(
        { harness: PI_HARNESS, sessionId: "sess-1" },
        "   ",
      );
      expect(outcome?.ok).toBe(false);
      expect(setSessionName).not.toHaveBeenCalled();
    });

    it("跨 harness ref → invalid_input", async () => {
      const setSessionName = vi.fn();
      const outcome = await port(undefined, () => ({ setSessionName })).rename?.(
        { harness: "zcode", sessionId: "sess-1" },
        "title",
      );
      expect(outcome?.ok).toBe(false);
      expect(setSessionName).not.toHaveBeenCalled();
    });
  });
});
