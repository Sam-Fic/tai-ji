// src/execution/domain/subagent-session-ref.ts
//
// [R3 判据 2 / 模型卡 Subagent.sessionId] Subagent → Session 单向映射的单点派生：
// `Subagent.sessionId` 不落盘、不上 wire，恒由 record.sessionFile 派生
// （pi session id 权威 = header id，回退文件名；复用 persistence 既有单点
// `sessionIdOfPiSessionFile`，不新增第二实现）。改 sessionId 不改 origin（单向）。
import { sessionIdOfPiSessionFile } from "../persistence/agent-binding-sidecar.ts";

/** Subagent.sessionId 单点派生（无 sessionFile → undefined）。 */
export function subagentSessionIdOf(record: { sessionFile?: string }): string | undefined {
  return record.sessionFile !== undefined ? sessionIdOfPiSessionFile(record.sessionFile) : undefined;
}
