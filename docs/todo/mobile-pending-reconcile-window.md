# 移动壳远程形态的提交假成功窗口：窗口 1（旧 runtime 临终窗）未解决；窗口 2 已落定案

状态：窗口 1 未解决。移动壳（远程 profile，无 ipc）下 runtime 受控重启至 form 通道对账完成之间，提交落在 WS 尚 OPEN 的临界带上的作答仍未封。窗口 2 已落定案（runtime 对未知 requestId 显式回错，见下文「窗口 2 定案」）。发现于 mobile-v3 P0 枝 4（pending-entries，2026-12-05 真机验收 T3b）。

## 窗口 1：旧 runtime 临终窗（未解决）

`runtime.restart` 受控重启（远程互连受理 → ack → 退出码 193 → supervisor 单次重新拉起）时，ack 回填后有 100ms 退出延迟（connection-manager `RESTART_EXIT_DELAY_MS`，只为 ack 帧落线）。此窗内 WS 仍 OPEN，壳的 form respond RPC 可送达旧 runtime；旧 runtime 随即退出，回答未及转发 pi——UI 已按「送达」收层 + 插「已提交回答」通知。

桌面壳不受影响：ipc 分支有 `restarting` 态（`onRuntimeRestarting → setRestarting → suspendFormSubmissions`），重启窗口内 form/planReview 提交被禁用挂起（「对账中」），恢复经 form 通道 `onSnapshotReconciled` 事件解除——移动壳为远程 profile 形态无 ipc，`restarting` 恒不可达（fact-check A81），挂起面在移动端单测可达、真机不可达。

封窗口 1 需要远程形态获得「重启进行中」信号（ipc `runtime-restarting` 广播的 WS 等价通道，或 runtime 在 ack 前拒绝后续 respond）——runtime 推送模型决定，越 mobile-v3 P0 范围。

## 窗口 2：新 runtime 冷启动窗（已落定案）

原形态：壳刷新重走验身链后，分区残留的旧 requestId 若被重放（未送达留层重试语义），新 runtime 挂起表为空，旧 runtime 对未知 requestId 的 respond 静默写 pi（pi 忽略未知 id——pi 1.8.0 实装锚点：`node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:624-636`，`extension_ui_response` 的 id 在 `pendingExtensionRequests` 未命中时直接 return 忽略）、客户端表面成功——UI 记为已提交，请求实际无主。

定案（2026-12 裁决落地）：runtime `extension.ui_response` 处理路径以挂起单表为唯一登记证据（pi 事件翻译出口先产登记事件再产广播帧，客户端可见的请求必已登记），respond 落空（挂起表 miss）即未知/已终结：

- 不写 pi，回带码 error envelope `extension_response_unknown_request`（含 sessionId 与可操作 hint「该请求已被应答或已失效」）；该帧无 msg.id（respond 是 fire-and-forget），经 route-inbound onSessionError 兜底进消息流 + toast——迟到提交/重放旧 id 不再静默假成功。
- respond 终结（挂起表摘除即发）：成功 reason:'responded'，应答无法送达 pi（无活跃 client / sendRaw 失败）reason:'respond_undelivered'；复用 `extension:requestsInvalidated` 帧型，走 messageBus.publish 入 ring 可回放——桌面 renderer 与移动端是直连 runtime WS 的平级独立客户端，另一侧壳按同一失效链摘除本地表单，双侧同步收起（单数据源 = 挂起表）。

T3b 真机实测边界（2026-12-05）：WS 非 OPEN 的提交（重启已生效、WS 已断）：respond 返 false → FormSheet 内联错误行（`form-sheet-respond-error`）+ 不关层 + 无「已提交回答」——此形态已封（T3b ⑥ 断言通过）。

## 为什么窗口 1 现在不修

- 封窗口 1 需要远程形态获得「重启进行中」信号（ipc `runtime-restarting` 广播的等价通道，或 runtime 在 ack 前拒绝后续 respond）——越 mobile-v3 P0 范围（runtime 推送模型决定）。
- 时间平抑类兜底（延迟重试、宽限窗）为 ADR-0190 / ADR-0122 红线禁项，不作为修补手段。

## 重审触发

- runtime 为远程壳提供重启信号（ipc `runtime-restarting` 的 WS 等价帧）时——壳可复用 `suspendFormSubmissions` 挂起链；
- 或远程互连（desktop-remote-connect）后续波次动到受控重启语义时同批重审。
- docs/todo 本条关闭时同步回写本文件状态行。
