/**
 * preload 暴露的 electronAPI 全局类型声明（renderer 侧 window.electronAPI）。
 *
 * 单一来源：方法清单 = preload.ts 的 ElectronAPI interface（改方法只改 preload.ts，此处
 * 自动跟随）；payload 类型定义 SSOT = `packages/shared/src/ipc-payloads.ts`（C-comm-22
 * 唯一类型源），本文件只 re-export 供 renderer 域消费，不另立副本。
 *
 * 注意：renderer 不能 ES import preload（preload 是 Electron 构建产物，通过 contextBridge
 * 挂全局）。本文件以 type-only re-export 提供类型给 renderer 的 tsconfig（include 项）。
 */
export type { ElectronAPI } from './preload'

// local-file 通道 payload 类型保持既有可见性（re-export），定义 SSOT 在 shared ipc-payloads。
export type {
  LocalFileReadReason,
  LocalFileReadResult,
  LocalFileServableReason,
  LocalFileServableResult,
} from '@taiji/shared'

declare global {
  interface Window {
    electronAPI: import('./preload').ElectronAPI
  }
}
