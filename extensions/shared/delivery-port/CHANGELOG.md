# @zhushanwen/pi-delivery-port

## 0.4.7

### Patch Changes

- 68771ad47: (no changeset body; patch version bump)

## 0.4.6

### Patch Changes

- df5ae796f: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.32.0 → @zhushanwen/extension-protocol@0.33.0)

## 0.4.5

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0)

## 0.4.4

### Patch Changes

- 81bf59ceb: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.30.0 → @zhushanwen/extension-protocol@0.31.0)

## 0.4.3

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0)

## 0.4.2

### Patch Changes

- ada38ebfc: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.28.0 → @zhushanwen/extension-protocol@0.29.0, @zhushanwen/pi-extension-logger@0.6.2 → @zhushanwen/pi-extension-logger@0.7.0)

## 0.4.1

### Patch Changes

- 0b1d27d5e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.27.0 → @zhushanwen/extension-protocol@0.28.0)

## 0.4.0

### Minor Changes

- d2b945a20: `DeliveryDeliverResult` 的 swallowed 分支 reason 收窄为仅 `already-seen`，删除 `duplicate-content` 成员——port 半区不存在内容级判重，幂等判定由显式 id 去重承担。

## 0.3.1

### Patch Changes

- 3107549df: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.24.0 → @zhushanwen/extension-protocol@0.25.0)

## 0.3.0

### Minor Changes

- da658a786: 后台任务通知改为边沿即投：移除 60s 合批窗口（`deliver` 选项删除 `merge` 字段、宿主接口移除 `hasRunningBackground`），收取条目 `outcome` 值域扩展为支持结清原因（`SettlementReason`）。

## 0.2.1

### Patch Changes

- df839883b: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.22.0 → @zhushanwen/extension-protocol@0.23.0)

## 0.2.0

### Minor Changes

- 58a70ebc9: 新增 pi 扩展侧统一投递端口：custom 投递路径通知唯一执行者——deliver 提交（幂等判重 / 合批 / 失败保留策略）、投递日志落盘、session_start 差集重放，并提供 collect 批量收取 API（collectArm / collectArrival / consume / collectRelease）供 result-collect 能力接入。
