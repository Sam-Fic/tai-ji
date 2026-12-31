// @taiji/core — 平台无关内核（headless）。P0 骨架阶段。
// 详见 docs/architecture/renderer-package-topology.md §3（包拓扑）/§4（core 内部分层）。
// Vue reactivity 可用（双端 Vue），零 DOM / 零 electron / 零浏览器 API 直连（经 PlatformPort 注入）。
export * from './bootstrap'
export * from './extension-host'
export * from './platform/port'
export * from './platform/dev-mode'
export * from './coordination'
export * from './transport/ws-client'
export * from './transport/use-connection'
export * from './transport/connection-edge-sync'
export * from './foundation/keyed-shallow-map'
// use-session-scoped-state 整模块不经 barrel 导出（composable 本体走 package.json 子路径引入）；
// 仅 W1-G2 新增的 LRU 驱逐注册表按点名重导出（与 registerSessionCleanup 的既有导出风格对齐——
// 后者同样只走子路径，未进 barrel）
export { registerSessionEviction, triggerSessionEvictions } from './foundation/use-session-scoped-state'
export * from './domain/chat'
export * from './domain/session'
export * from './domain/new-task-search'
export * from './domain/settings'
export * from './domain/usage'
export * as update from './transport/api/domains/update'
export * from './utils/error-message'
export * from './utils/random-uuid'
export * from './assembly/assembly-check'
