---
'@zhushanwen/pi-provider-live-sync': patch
---

实例注册桥支持将实例 `discoveredModels`（官网模型端点直拉落盘的实例增量模型）并入注册清单与 `refreshModels` 钩子返回值（同 id 时 base 定义优先）；内部刷新命令 `__taiji_refresh_models__` 在零网络模型快照刷新前先执行实例 reconcile，使运行中的 pi 会话在收到宿主通知后即可用上新拉取的实例模型，无需重开会话。
