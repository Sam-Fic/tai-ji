/** trellis-case:case-r3-05 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { subagentSessionIdOf } from "../domain/subagent-session-ref.ts";

const DIRS: string[] = [];

afterEach(() => {
  while (DIRS.length > 0) {
    rmSync(DIRS.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

describe("case-r3-05: Subagent.sessionId 单点派生（单向映射）", () => {
  it("① header id 权威；文件名回退；无 sessionFile → undefined", () => {
    const dir = mkdtempSync(join(tmpdir(), "r3-session-id-"));
    DIRS.push(dir);
    const withHeader = join(dir, "2026-01-01T00-00-00-000Z_header-id.jsonl");
    writeFileSync(withHeader, JSON.stringify({ type: "session", id: "header-id", cwd: "/ws" }) + "\n");
    expect(subagentSessionIdOf({ sessionFile: withHeader })).toBe("header-id");

    // 无 header（文件不存在/不可解析）→ 文件名回退 `<ts>_<sessionId>.jsonl`
    const fallbackName = join(dir, "2026-01-01T00-00-00-000Z_name-fallback.jsonl");
    expect(subagentSessionIdOf({ sessionFile: fallbackName })).toBe("name-fallback");

    expect(subagentSessionIdOf({})).toBeUndefined();
  });

  it("② 派生 id 为 SessionFacet 输入契约（单向：Subagent.sessionId → Session.id，不反写 origin）", () => {
    const dir = mkdtempSync(join(tmpdir(), "r3-session-id-"));
    DIRS.push(dir);
    const file = join(dir, "2026-01-01T00-00-00-000Z_sid-1.jsonl");
    writeFileSync(file, JSON.stringify({ type: "session", id: "sid-1", cwd: "/ws" }) + "\n");
    const sessionId = subagentSessionIdOf({ sessionFile: file });
    expect(sessionId).toBe("sid-1");
    // session-core 的 buildSubagentSessionFacet 契约断言见 session-core facet 测试
    // （subagent-core 不依赖 @zhushanwen/session-core；单向映射语义由本派生单点承担）。
    expect(typeof sessionId).toBe("string");
  });
});
