---
"@zhushanwen/pi-delivery-port": minor
"@zhushanwen/pi-session-manager": minor
"@zhushanwen/pi-pending-notifications": patch
---

投递日志（delivery log）术语统一，breaking（0.x 线 minor 为破坏信号），旧导出不保留别名：

- `@zhushanwen/pi-delivery-port`：`JournalRecord`→`DeliveryLogRecord`、`JournalScan`→`DeliveryLogScan`、`createDeliveryPort`→`createPort`、`scanJournal`→`scanDeliveryLog`、`collectJournaledDeliveryIds`→`collectDeliveryLoggedIds`（判据字段 `skippedDeliveryLogged` 等随之改名），行为不变。
- `@zhushanwen/pi-session-manager`：退役导出 `ManagedReconcileNotifyDetails`、`buildManagedReconcileBriefing`、`collectDeliveredDeathPairs`、`collectDeliveredManagedNotifyIds`、`collectUnregisterReasons`。
- `@zhushanwen/pi-pending-notifications`：pending 登记复活申报键 `reviveEpoch` 改名 `resumed`，落盘旧键自动兼容读，向后兼容。
