/**
 * diff 渲染纯函数子路径入口（mobile-v3 P0 枝 3：parseDiff / file-type 自 renderer 提升）。
 *
 * 只导纯函数与类型——**不含 DiffView.vue**：DiffView 依赖 highlightCode（shiki）与
 * katex.css（../markdown 重库链），经本入口 `export *` 会把它们卷进 parseDiff / file-type
 * 全部消费方与 node 环境测试（renderer 旧路径 shim `export * from 本文件` 因此保持轻）。
 * DiffView 走独立子路径 `./features/chat/diff-view`（view.ts 重导出 SFC）。
 */
export * from './parseDiff'
export * from './file-type'
