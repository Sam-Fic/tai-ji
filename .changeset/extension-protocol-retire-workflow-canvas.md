---
"@zhushanwen/extension-protocol": major
---

破坏性子路径退役：移除已发布的 `./workflow-canvas` 子路径（exports / publishConfig.exports / tsup entry 与 `src/workflow-canvas` 源码同步删除）。workflow-next overlay 切流后该子路径零生产消费方，但已发布面收窄属破坏性变更——消费方须迁移到 workflow-next 画布契约。
