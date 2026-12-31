# Host Bridge 投递契约遗留两项（inject_custom_message 无 messageId / watch 回传通道未定义）

状态：未修复，待裁决——两项均为 pi API 实装约束下的契约缺口，修复方向需先定协议语义；登记于 2026-12-28 阶段 8 Host Bridge 全量迁移检查（MF-11 / S-7 收尾）。

## 1. `session.inject_custom_message` 无 messageId

**现状**：bridge handler（`extensions/taiji/host-bridge/src/bridge/index.ts` registerCrossSessionSend）直调 `pi.sendMessage` 落 custom_message，返回 `{accepted: true}`——pi 1.8.0 实装中 `sendMessage` 同步包装不返回 promise/值（dist `agent-session.js` 同步段），无稳定消息 id 可回。旧链（runtime `sendCustomOutbound` 旧内部命令腿）同样拿不到 id。

**后果**：bridge 面调用方（runtime session-delivery-registry 的 custom 投递）不能从 handler 回执拿到 messageId 对账锚；投递身份只存在于 `details.deliveryId`（入参侧自造，随 custom_message 落 transcript 可追溯，但不是 pi 侧回执）。

**裁决方向（二选一，勿直接改）**：① 接受现状——投递身份以 `details.deliveryId` 为准（transcript 可查），handler 回执维持 `{accepted:true}`；② pi 上游若提供 sendMessage 返回值则接线回 `{accepted:true, messageId}`。

## 2. `session.watch` bridge 回传通道待定义

**现状**：`session.watch` 在词表内（pi→runtime 方向），但 bridge handler 显式抛 `unsupported_capability`（`SessionManagerHandler.invokeAction` watch 分支）；pi 侧 `callWatch` 直走 marker select 通道。原因：watch 的应答是流式多次回写（watchId 键 + 每 change 一帧），而 bridge call 是单请求单应答帧——应答键与回写通道语义不匹配。

**后果**：bridge READY 下 watch 恒走 marker（已裁决例外，WP D 口径已写明）；`session.watch` 方法在 MethodRouter 上的注册是「词表在、能力缺席」的显式登记漂移。

**裁决方向（需先定语义，勿直接改）**：若要 bridge 化 watch，先定义回传通道（runtime→pi 事件流 `host.lifecycle` 之外的专用 stream 或 call 反向序列），再接 handler；否则可从词表收窄移除（同 MF-8 收窄口径，须同步宪法测试与 pi 侧选路）。
