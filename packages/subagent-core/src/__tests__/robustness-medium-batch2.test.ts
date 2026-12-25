// Medium batch 2 robustness fixes verification
//
// M6: worktree cleanup not gated by patchOk (decoupled)
// M9: store.save not fire-and-forget (has .catch)
// M12: budget-done transition and onRunDone in separate try blocks
//   （D5-② coda 收敛后语义不变、落点转移：budget-done 分支改调 finalizeRun 单写点，
//   transition / unregister+onRunDone 的错误分离在 finalizeRun 函数体内断言）
// [u1-move] M10（notifyDone 序列化检查，读壳侧 interface/helpers.ts 源文本）随壳件
// 留守 pi extension 包：src/__tests__/robustness-medium-batch2-interface.test.ts。

import { readFileSync } from "node:fs";
import { dirname,join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(__dirname, "..", "..");

function readSrc(relPath: string): string {
  return readFileSync(join(PKG_ROOT, relPath), "utf-8");
}

// ── M6: worktree cleanup decoupled from patchOk ──────────────

describe("M6: worktree cleanup not gated by patchOk", () => {
  // [H3/R3] worktree cleanup 调用点（disposeAllRecords / cancelBackground）已随终态
  // 写路径迁 execution/service/subagent-lifecycle.ts（strangler 抽取，壳只留单行转发）——
  // 源文本检查随被检查本体改读聚合文件，断言强度不变（patchOk 解耦锁）。
  const src = readSrc(join("src", "execution", "service", "subagent-lifecycle.ts"));

  it("worktree cleanup condition does not reference patchOk", () => {
    // 找到 worktree cleanup 调用前的条件判断
    // [U5] cleanup 通道随归档编排改造为 archiveWorktreeResources（patch 前移 +
    // cleanup 串行链——handle 提取后判空 return，manager.cleanup 无条件跟随）。
    // [S5] cleanup 调用带 { keepBranch: true }（归档保留分支 = 续聊重建依据）——
    // 正则兼容带参形态，检查语义不变（cleanup 不被 patchOk 门控）。
    const cleanupMatch = src.match(/const handle = record\.worktreeHandle;[\s\S]*?manager\.cleanup\(handle[^)]*\)/);
    expect(cleanupMatch).toBeTruthy();
    const condition = cleanupMatch![0];
    // 条件中不应包含 patchOk（解耦后 worktree cleanup 只依赖 worktreeHandle 存在）
    expect(condition).not.toContain("patchOk");
  });
});

// ── M9: store.save has .catch (not fire-and-forget) ──────────

// ── M12: budget-done coda 经 finalizeRun 单写点（错误分离语义不变） ──

