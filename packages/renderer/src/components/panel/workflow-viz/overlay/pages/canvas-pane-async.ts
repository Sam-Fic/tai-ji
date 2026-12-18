/**
 * CanvasPane 异步加载中间模块（overlay/pages/CanvasDetailHost 的 loader 依赖）。
 *
 * 存在理由：defineAsyncComponent 的 loader 直接指向 .vue 模块时，模块命名空间对象
 * （vitest mock proxy / 打包器 interop 层）会被 Vue runtime 与测试工具链当作组件对象
 * 沿途探测（__isTeleport 等标记），具名 re-export 让 loader 的返回值收敛为纯组件对象
 * ——生产打包语义不变（仍经 import() 异步拆 chunk），测试侧 mock 该中间模块即可
 * 断开 proxy 探测链。
 */
export { default as CanvasPane } from '@/components/canvas/CanvasPane.vue'
