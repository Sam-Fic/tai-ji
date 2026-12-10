/**
 * `@zhushanwen/extension-protocol/fs-guard` 子出口聚合——仅 re-export 非常规文件读防线
 * 单源模块，无其它逻辑。
 *
 * 为什么是独立子出口：原语模块含 `node:fs` 顶层 import，而本包 index 桶出口的消费方
 * 含浏览器环境（renderer / core）。走独立子出口后浏览器消费方结构性不触达 node 内建
 *（不依赖 tree-shake 行为），runtime 与扩展宿主从本子出口 import。原语模块**不进
 * index 桶出口**（background-task / scheduler-store 同款纪律）。
 */

export * from './fs-guard'
