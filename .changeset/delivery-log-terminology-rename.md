---
"@zhushanwen/pi-delivery-port": minor
"@zhushanwen/pi-session-manager": minor
"@zhushanwen/pi-pending-notifications": patch
---

投递日志（delivery log）术语统一：journal 系导出与判据字段改名（scanDeliveryLog、DeliveryLogRecord、collectDeliveryLoggedIds、skippedDeliveryLogged 等），行为不变；pending 登记复活申报键 reviveEpoch 改名 resumed，落盘旧键自动兼容读，向后兼容。
