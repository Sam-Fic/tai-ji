/**
 * IPC handler 注册入口。
 *
 * 对应 spec §4.2 M4「OS Gateway」Facade：编排特权 + 桥接 + browser 三类 handler 的注册。
 * 把原来一个函数 8+ handler 的内联实现拆为 privileged / bridge / browser 三个模块。
 *
 * 依赖方向：ipc-handlers → interfaces + privileged-handlers + bridge-handlers + browser-handlers
 */
import type { IpcHandlerDeps } from '../interfaces.js'
import { registerPrivilegedHandlers } from './privileged-handlers.js'
import { registerBridgeHandlers } from './bridge-handlers.js'
import { registerBrowserHandlers } from './browser-handlers.js'
import { registerUpdateHandlers } from './update-handlers.js'
import { registerSoundHandlers } from './sound-handlers.js'
import { registerLocalFileHandlers } from './local-file-handlers.js'
import { registerArtifactCacheHandlers } from '../artifact/html-cache-ipc.js'
import { registerRendererLogHandler } from '../logs/renderer-log-handler.js'
import { registerImageCacheHandlers } from '../images/image-cache-ipc.js'
import { registerLogRetentionDebugHandler } from '../logs/log-retention-ipc.js'
import { registerDiagnosticsExportHandler } from '../diagnostics/diagnostics-export-ipc.js'
import { registerHeapSampleHandler } from '../diagnostics/heap-sample-ipc.js'
import { registerSessionExportHandler } from '../sessions/session-export-ipc.js'
import { registerQuotaCookieRefreshHandler } from '../quota/quota-cookie-ipc.js'
import { registerFontHandlers } from './font-handlers.js'
import { registerRemoteLinkHandlers } from './remote-link-handlers.js'

/**
 * 注册所有 IPC handlers（特权 + 桥接 + browser drawer + 自动升级（含代理配置） + 系统提示音
 * + renderer 错误上报）。
 *
 * @param deps 注入依赖（实现由 main.ts 构造 MainContext 后提供）
 */
export function registerIpcHandlers(deps: IpcHandlerDeps): void {
  registerPrivilegedHandlers(deps)
  registerBridgeHandlers(deps)
  registerBrowserHandlers(deps.browserViewManager, deps.getMainWindow)
  registerUpdateHandlers(deps)
  registerSoundHandlers()
  // local-file 源码读取 IPC（chat-html-support §8.2 S3）：DetailPane 等非 html 消费的产物
  // 源码读取，谓词与 main.ts 的 local-file 协议 handler 同一模块；[remote-host-parity F14]
  // 同族 servable 预检通道已随 html 预览白名单制退役删除
  registerLocalFileHandlers()
  // [remote-host-parity E9/E10] html 预览桌面缓存拉取链 IPC（cache-put 原子落盘 +
  // loopback-url 签发；loopback 端点本体由 main.ts whenReady 装配，handler 现查）
  registerArtifactCacheHandlers()
  registerRendererLogHandler()
  // [D6-⑨ u7] toolResult 图片落盘（含启动清扫：孤儿扫描 + 软上限）
  registerImageCacheHandlers()
  // [A9②] logs 保留期清理手动触发（验收调试口，无鉴权，不进产品 UI）
  registerLogRetentionDebugHandler()
  // [crash-forensics D6 u3a] 诊断包导出（设置页/死态页入口，保存对话框由 main 弹出）
  registerDiagnosticsExportHandler()
  // [fix-renderer-crash-recovery F5] renderer 堆采样上报（事件边界取证，mainLogger 落盘）
  registerHeapSampleHandler()
  // 会话 JSONL 导出（右键菜单入口，源路径三树校验 +
  // 保存对话框由 main 弹出，fs.promises.copyFile 直复制）
  registerSessionExportHandler()
  // cookie 登录态刷新（设置页入口：隐藏窗口加载平台页轮询 API，导出 cookie 写回
  // secrets 文件；无 deps 注入面，dataDir 经 @taiji/shared/paths 推导）
  registerQuotaCookieRefreshHandler()
  // 字体文件字节读取（导入与启动重放共用；无状态内容校验 + 凭据目录禁区）
  registerFontHandlers()
  // rl:* 远程互连（desktop-remote-connect M1：controller 未注入时零注册——存量装配零影响）
  registerRemoteLinkHandlers(deps)
}
