---
"@zhushanwen/pi-scheduler": minor
---

到期提醒的投递失败语义随消息域内核收敛改为 `retain`（留队并上报）：`deliverDispatch` 经投递端口提交时传 `onFailure: 'retain'`（原 `'forget'`），注入期失败不再丢弃条目，留册并显式上报；重试仍由 scheduler 既有的 failed 记账 + 下个 tick 重试单通道承载，不自动重投。
