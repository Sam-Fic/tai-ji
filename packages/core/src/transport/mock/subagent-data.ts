 
/**
 * Subagent mock fixture（E2E 验证托盘 subagent 面板渲染）。
 * 独立于旧 workflow fixture（旧 workflow 数据已随 workflow 域重做 B6 删除）。
 */
import type { Subagent } from '@taiji/shared'

/** Mock subagent fixture（E2E 验证托盘 subagent 面板渲染）[U6] legacy done 收窄出类型，用归一后两态词 */
export const fixtureSubagents: Subagent[] = [
  {
    subagentId: 'sub-mock-001',
    sessionFile: null,
    agent: 'reviewer',
    slug: 'review-task',
    task: 'Review the code changes',
    status: 'idle',
    stopReason: 'completed',
    turns: 3,
    totalTokens: 5000,
    elapsedSeconds: 12,
  },
]
