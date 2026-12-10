---
'@zhushanwen/session-delivery': minor
---

非常规文件读防线（isRegularFileSync / specialFileKindOf，fs-guard）迁出投递内核包至 @zhushanwen/extension-protocol 的 ./fs-guard 子出口：内核包恢复「零 node:fs import」登记纪律（[DR2-6]，wave6 DR-9 单源落点对账）。两导出随包移除，消费方（runtime 投递记录装配方 / sidecar 读点 / 扩展宿主 close 计数读点）同批切换 import，行为不变。
