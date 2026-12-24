/**
 * workflow 域重做（next）契约转发桶——形状 / 词表 SSOT 已下沉到已发布包
 * `@zhushanwen/extension-protocol/workflow-contract`。
 *
 * 为什么不再在本文件定义：同一批类型经 @zhushanwen/subagent-core 的 `./workflow`
 * 公共 d.ts 重导出，发布包的类型解析面必须落在已发布包（@taiji/shared 为 private，
 * 不进 npm 依赖树，npm 消费方 tsc 解析会报 Cannot find module）。本文件只保留既有
 * 消费路径 `@taiji/shared/workflow-next` 的转发语义（runtime / core / renderer 与
 * 既有测试零改动），禁在此另写一份类型或词表。
 *
 * 字段面纪律（设计 SSOT docs/architecture/workflow-domain-redesign.md §8）与字段
 * 说明见 SSOT 模块头。
 */

export * from '@zhushanwen/extension-protocol/workflow-contract'
