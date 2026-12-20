/**
 * ClaimLedger 测试共享 harness：ledger 实例登记 + 每例重置。
 *
 * 供 notify-claims 系测试文件共用（makeLedger 工厂 / 运行日志兜底回收）。传输映射
 * 形态无内部时钟依赖（原 TTL/状态机时钟已退役），本 harness 不再持时钟。
 */
import { createClaimLedger, type ClaimLedger } from '../../notify-claims.js'

/** 主 session id（债权持有方 / 被 respond 方）。 */
export const P = 'parent-1'
/** 被管理子会话 id。 */
export const S = 'child-1'

export function createLedgerHarness() {
  let open: ClaimLedger[] = []
  return {
    makeLedger(): ClaimLedger {
      const l = createClaimLedger()
      open.push(l)
      return l
    },
    reset() {
      open = []
    },
    disposeAll() {
      for (const l of open) l.dispose()
      open = []
    },
  }
}
