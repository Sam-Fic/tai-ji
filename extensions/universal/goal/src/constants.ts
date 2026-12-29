/**
 * Goal 扩展语义常量
 *
 * 所有数字的含义都通过命名自解释，避免 magic number。
 */

// ── 时间换算 ────────────────────────────────────────

export const SECONDS_PER_MINUTE = 60;

// ── 长度/数量上限 ───────────────────────────────────

export const UPDATE_PREFIX_LENGTH = 7;        // "update ".length
export const SHORT_ID_LENGTH = 8;             // goalId 截取前 8 字符作短标识（GUI 显示 fallback）

// ── TUI 显示 ────────────────────────────────────────

export const OBJECTIVE_DISPLAY_LIMIT = 80;
export const OBJECTIVE_TRUNCATE_KEEP = 77; // DISPLAY_LIMIT - 3 for "..."

// ── 上限 ─────────────────────────────────────────────

export const MAX_HISTORY_ENTRIES = 20;			// goal-history entry GC 上限
