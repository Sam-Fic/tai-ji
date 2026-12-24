---
"@zhushanwen/extension-protocol": minor
---

新增 `./workflow-contract` 导出子路径：workflow-next 契约面（workflow run 事件 / 控制面命令 DTO / error-code 契约）的形状与词表 SSOT 下沉到本发布包，`@taiji/shared/workflow-next` 同步改为转发桶——npm 消费方类型解析直接落在已发布包（修复 private `@taiji/shared` 不进依赖树导致的 `Cannot find module` 解析失败面）。
