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
