# 移动壳远程形态的提交假成功窗口：旧 requestId 送新 runtime 被静默忽略（未解决）

状态：未解决。移动壳（远程 profile，无 ipc）下 runtime 受控重启至 form 通道对账完成之间，存在「作答提交被记为已送达、实际请求已丢失」的假成功窗口。发现于 mobile-v3 P0 枝 4（pending-entries，2026-12-05 真机验收 T3b）。

## 窗口形态

`runtime.restart` 受控重启（远程互连受理 → ack → 退出码 193 → supervisor 单次重新拉起）前后有两个子窗口：

1. **旧 runtime 临终窗**：ack 回填后有 100ms 退出延迟（connection-manager `RESTART_EXIT_DELAY_MS`，只为 ack 帧落线）。此窗内 WS 仍 OPEN，壳的 form respond RPC 可送达旧 runtime；旧 runtime 随即退出，回答未及转发 pi——UI 已按「送达」收层 + 插「已提交回答」通知。
2. **新 runtime 冷启动窗**：壳刷新重走验身链（failed 终态后用户侧恢复路径）后，分区残留的旧 requestId 若被重放（未送达留层重试语义），新 runtime 挂起表为空、对未知 requestId 的 respond 行为未定义——若 RPC 层 ack 而业务侧静默忽略，UI 记为已提交，请求实际无主。

桌面壳不受影响：ipc 分支有 `restarting` 态（`onRuntimeRestarting → setRestarting → suspendFormSubmissions`），重启窗口内 form/planReview 提交被禁用挂起（「对账中」），恢复经 form 通道 `onSnapshotReconciled` 事件解除——移动壳为远程 profile 形态无 ipc，`restarting` 恒不可达（fact-check A81），挂起面在移动端单测可达、真机不可达。

## T3b 真机实测边界（2026-12-05）

- **WS 非 OPEN 的提交**（重启已生效、WS 已断）：respond 返 false → FormSheet 内联错误行（`form-sheet-respond-error`）+ 不关层 + 无「已提交回答」——此形态已封（T3b ⑥ 断言通过）。
- **未封的残余**：上述两个子窗口（提交落在 WS 尚 OPEN 的临界带上）。T3b ⑥ 驱动的是「failed 屏接管后」的提交（WS 必断），未覆盖临界带。

## 为什么现在不修

- 封窗口 1 需要远程形态获得「重启进行中」信号（ipc `runtime-restarting` 广播的等价通道，或 runtime 在 ack 前拒绝后续 respond）——越 mobile-v3 P0 范围（runtime 推送模型决定）。
- 封窗口 2 需要 runtime 对未知 requestId 显式回错（respond 落空回 false）而非静默忽略——runtime 侧协议语义变更，影响面在双壳共享的 respond 契约，需单独裁决。
- 时间平抑类兜底（延迟重试、宽限窗）为 ADR-0190 / ADR-0122 红线禁项，不作为修补手段。

## 重审触发

- runtime 为远程壳提供重启信号（ipc `runtime-restarting` 的 WS 等价帧）时——壳可复用 `suspendFormSubmissions` 挂起链；
- 或 runtime 对未知 requestId 显式回错（respond 返 false）时——窗口 2 构造性消失；
- 或远程互连（desktop-remote-connect）后续波次动到受控重启语义时同批重审。
- docs/todo 本条关闭时同步回写本文件状态行。
