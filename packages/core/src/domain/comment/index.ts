/**
 * comment 域（renderer 侧）—— 纯展示派生辅助（锚点四态呈现）。
 */
import type { AnchorMatch } from '@zhushanwen/extension-protocol'

export type AnchorPresentation =
  | { kind: 'anchored-current'; labelKey: string }
  | { kind: 'anchored-outdated'; labelKey: string }
  | { kind: 'stale'; labelKey: string }
  | { kind: 'lost'; labelKey: string }

/** match × outdated 笛卡尔派生（只读计算，不是状态机）。 */
export function deriveAnchorPresentation(match: AnchorMatch, outdated: boolean): AnchorPresentation {
  if (match === 'lost') return { kind: 'lost', labelKey: 'panel.artifact.anchor.lost' }
  if (match === 'stale') return { kind: 'stale', labelKey: 'panel.artifact.anchor.stale' }
  return outdated
    ? { kind: 'anchored-outdated', labelKey: 'panel.artifact.anchor.outdated' }
    : { kind: 'anchored-current', labelKey: 'panel.artifact.anchor.current' }
}
