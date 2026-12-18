# markdown-table-layout P0 smoke 全量套件下偶发 null-th 竞态（flake，已复现一次）

状态：未修复（测试时序脆弱点）——2026-12-19 v0.13.14 发布期本地全量 smoke 复现一次（`locator.evaluate` 内 `thead th` 为 null → `getBoundingClientRect` TypeError）；隔离重跑 3/3 绿（20-22s/次），CI 同 commit 绿。

## 形态

`e2e/markdown-table-layout.spec.ts` 对话流宽表用例：等 `table` 可见 + 等 `.stop-btn` 归零（complete）后 `table.evaluate` 测量。`.last()` 在 evaluate 重解析时命中的 `[data-testid="block-text"] table` 仍是流式中间态（thead 未成形/表被重建间隙），测量函数内 `querySelector('thead th')` 取 null。

## 待修方向（test-quality）

「complete = stop-btn 消失」与「表格 DOM 稳定」不等价——测量前应对 `thead th` 可见性/稳定性加显式等待（expect 轮询），或在 evaluate 内对 null 做一次短重试；根治 = 等待条件对齐被测不变量（最终态表格含表头）。
