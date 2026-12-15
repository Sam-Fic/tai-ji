# useVirtuaFollow 距底距离双口径与 sHealPending 重建不复位（终局 PR 期裁决）

状态：**待裁决**——随分支 fix-renderer-blank（DOM 真值回底实装）登记的两项残留风险；候选修法在终局 PR 期裁决是否实施，登记于 2026-12-15。

## ① 距底距离并存 DOM 真值 / virtua 坐标两套口径

现状：scrollEl 注入后，回底主路径读 DOM 真值（`scrollHeight / scrollTop / clientHeight`），而 stickToBottom 脱离判据与距底快照（`onScroll` / `refreshDistanceSnapshot`）仍读 virtua store 坐标（`scrollSize + endOffset − scrollOffset − viewportSize`）。`healSResidual` 是两口径间的对齐函数：贴底态检测到 virtua 坐标残留（S 记账）时做一次 1px 真实位移，经 scroll-end 冲销把 virtua 坐标拉回与 DOM 真值一致。

风险：两口径分歧超过阈值时（S 残留累积 / 估算偏差未收敛窗口），1px 自愈位移自身产生的 scroll 回声经 `onScroll` 复合判据（offset 递减 ∧ 距底 > 阈值）可能把 stickToBottom 误断为 false——贴底态被误判脱离，跟随停摆一轮。

候选修法：scrollEl 可用时，距底判据（`onScroll` 的 distance 与 `refreshDistanceSnapshot` 快照）收敛到 DOM 真值单点原语（与回底主路径同源），virtua 坐标仅在兜底路径（scrollEl 未注入）保留。终局 PR 期裁决是否实施。

## ② sHealPending 门未随 session 重建复位

现状：`sHealPending`（自愈一次性门）是 composable 实例级闭包变量；`onSessionRebuild` 重置 lastOffset 快照 + 开收敛抑制窗，但不复位该门。session 重建发生在门开着（上一会话已触发自愈、残留尚未冲销）时，若新会话首个非零 residual 读数到来，门保持关闭——该轮残留漏自愈，需等某次 `residual === 0` 读数把门复位后才能再触发（残留可能漏自愈一轮）。

候选修法：`onSessionRebuild` 同步复位 `sHealPending = false`（与 `lastOffset = NaN` 同一入口，一行改动）。终局 PR 期裁决是否实施。

## 关联

- 实装：`packages/renderer/src/composables/panel/useVirtuaFollow.ts`（scrollToRealBottom 主路径 / healSResidual / onSessionRebuild）
- 契约与防线：docs/constraints.json C-state-11、`scripts/check-scroll-follow.mjs`、docs/STANDARDS.md §3.2
- 同分支登记：[resize-observer-loop-noise.md](resize-observer-loop-noise.md)（RO 广播窗 observe 时序归因与 virtua 补丁）
