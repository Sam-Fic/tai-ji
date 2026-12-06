/**
 * DiffView 组件子路径入口（mobile-v3 P0 枝 3）。
 *
 * ui `.ts` 入口重导出 SFC 的既有形态（features/chat/index.ts 同款）：DiffView 依赖 shiki
 * 高亮链（../markdown），不经 diff/index.ts 纯函数入口导出，独立子路径供显式消费——
 * `import { DiffView } from '@taiji/ui/features/chat/diff-view'`（renderer DetailPane /
 * ToolDetailRenderer 与移动壳 DiffReviewSheet 同一实现）。
 */
export { default as DiffView } from './DiffView.vue'
