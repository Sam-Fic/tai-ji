/**
 * session_read 能力门端到端测试（W5 case-session-capability-gate-01）：
 * - zcode 会话 × workflow → 调用前能力门显式拒绝：结构化 `[unsupported_capability]`
 *   文案（harness=zcode action=workflow + 👉 恢复指引），不进内容读链
 * - 未知 action（schema 校验外绕过）→ 既有穷尽报错文案（12 action 全列举）
 * - pi 会话 × 未知 action 不落到 zcode 能力门（保持既有错误范围）
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleSessionRead } from "../../reader/tool-handler.ts";

describe("session_read 跨 harness 能力门（W5）", () => {
  let root: string;
  let agentDir: string;
  let storeRoot: string;
  const MAIN_SESSION_ID = "root-gate-1";
  const SA_ID = "sa-gate";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "session-capability-gate-"));
    agentDir = join(root, "agent");
    storeRoot = join(root, "ext-sessions");
    mkdirSync(agentDir, { recursive: true });
    const recordsDir = join(storeRoot, MAIN_SESSION_ID, "subagents", "records");
    mkdirSync(recordsDir, { recursive: true });
    // zcode manifest（F21 真实形态：无 sessionFile 键；engine=zcode + engineHandle.sessionRef 双键齐）
    writeFileSync(
      join(recordsDir, `${SA_ID}.json`),
      JSON.stringify({
        id: SA_ID,
        mainSessionId: MAIN_SESSION_ID,
        slug: "gate",
        engine: "zcode",
        engineHandle: { sessionRef: { sessionId: "sess_gate", dbPath: join(root, "db.sqlite") } },
      }),
      "utf8",
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("zcode 会话 × workflow → [unsupported_capability] harness=zcode action=workflow + 恢复指引", async () => {
    await expect(
      handleSessionRead({ action: "workflow", session: SA_ID }, { agentDir }),
    ).rejects.toThrow(
      /\[unsupported_capability\] harness=zcode action=workflow action "workflow" is not supported on the "zcode" harness/,
    );
    await expect(
      handleSessionRead({ action: "workflow", session: SA_ID }, { agentDir }),
    ).rejects.toThrow(/👉/);
  });

  it("未知 action → 既有穷尽报错文案（12 action 全列举）", async () => {
    await expect(
      handleSessionRead({ action: "nope" as never }, { agentDir }),
    ).rejects.toThrow(
      '未知 action ""nope""。👉 合法 action: find/family/outline/expand/detail/read/search/export/extract/workflow/result/doctor。',
    );
  });
});
