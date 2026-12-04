---
'@zhushanwen/pi-host-internals': patch
---

`__taiji_nav__` 参数化与 label 闭集校验：命令形态 `<entryId> [label]`（第二 token 可选，缺省 = `taiji:revoked`，既有撤回调用点不变）；label 仅接受闭集 `taiji:revoked` / `taiji:edited`（编辑重发编排传后者，LabelEntry 落盘审计锚区分撤回与编辑重发），闭集外值 handler 抛错且不调 navigateTree（不落 LabelEntry；pi 只发 extension error 事件，调用方经 get_entries 复核兜 nav-failed）。
