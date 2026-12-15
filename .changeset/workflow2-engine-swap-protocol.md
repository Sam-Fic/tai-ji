---
'@zhushanwen/extension-protocol': major
---

workflow 域契约换代：CONTRACTS 索引删除 7 个旧 workflow 域契约、新增 6 个 workflow2 域契约（journal 事件 / run 视图 / 派发参数等按新引擎形态重定义）；新增 `./workflow-canvas` 子出口（E31 共享画布派生：纯函数零 DOM，GUI/TUI 双呈现面共用）。`./aggregation` 与 `./provider-store-paths` 子入口补齐 dist 构建条目与 publishConfig.exports 登记——此前 npm 安装态解析这两个子入口会 ERR_PACKAGE_PATH_NOT_EXPORTED。
