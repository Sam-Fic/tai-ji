// 远程模式主机侧能力最小化处置（remote-host-parity F25–F32 / E20）。
//
// 背景：remote-link 代理是纯 WS 透传，凡不走 WS 的通道（Electron IPC / local-file 协议 /
// 客户端本地行为）在远程连接下都落在客户端机器，与远程主机数据错位。F25–F32 八个场景
// 本次只做最小化处置：远程模式显式提示或禁用入口（不静默失败、不误操作），完整能力
// （字节回传 / 回调监听过户 / tar 上传等）留后续。
//
// 约定（新增处置点先在此登记，再接消费点分支）：
// 1. 判据单一：全部经本模块读 core use-connection 的 isRemoteProxyMode()（快照
//    mode === 'remote-proxy'，由 27bc37ae2 桌面目录浏览器枝提交的消费口），消费点不再
//    直连 core——收敛 import 点便于对账与测试替换（本模块是 renderer 侧唯一 seam）。
// 2. 提示文案键单一：REMOTE_HANDLING_HINTS 登记表 + renderer locales remoteMode.ts
//    双语文案（check_i18n_locale_sync.py 对账）；ui 包组件（OAuthDialog /
//    CodingPlanSection / SourceImportSection）同 keyspace 消费——ui 不 import renderer
//    模块，但运行在同一 vue-i18n 实例下，键解析一致。
// 3. 分流语义恒为「远程显式处置 + 本地行为不变」：守卫只在远程模式短路，本地路径
//    零改动。

import { isRemoteProxyMode } from '@taiji/core'

/**
 * F25–F32 处置提示 i18n 键登记表（keyspace = remoteMode.*，文案在 renderer locales
 * remoteMode.ts 双侧；新增键先加这里再加 locale 文件，键漂移由引用处编译报错兜住）。
 */
export const REMOTE_HANDLING_HINTS = {
  /** MS1（F25）：远程会话 JSONL 导出 */
  exportLocalOnly: 'remoteMode.exportLocalOnly',
  /** MS2（F26）：远程 TTS 朗读 */
  speakDisabled: 'remoteMode.speakDisabled',
  /** MS3（F27）：远程附件/图片选择（引导粘贴/拖拽） */
  attachPickGuide: 'remoteMode.attachPickGuide',
  /** MS4（F28）：远程 extension 本地目录安装 */
  extensionDirInstall: 'remoteMode.extensionDirInstall',
  /** MS5（F29）：远程 callback 型 OAuth 登录 */
  oauthCallback: 'remoteMode.oauthCallback',
  /** MS6（F30）：远程 quota cookie 刷新 */
  quotaCookieRefresh: 'remoteMode.quotaCookieRefresh',
  /** MS7（F31）：迁移导入扫描目标为主机 */
  importScanHost: 'remoteMode.importScanHost',
  /** MS7（F31）：迁移导入扫描目标为本机（本地模式文案） */
  importScanLocal: 'remoteMode.importScanLocal',
  /** MS8（F32）：远程 reveal-in-folder */
  revealDisabled: 'remoteMode.revealDisabled',
} as const

export type RemoteHandlingHintKind = keyof typeof REMOTE_HANDLING_HINTS

/**
 * 当前连接是否远程代理（F25–F32 消费点统一判据读口；core isRemoteProxyMode 透传）。
 * ui 包组件经 core 直读（ui 不依赖 renderer），renderer 侧消费点一律走本函数。
 */
export function remoteHandlingActive(): boolean {
  return isRemoteProxyMode()
}

/**
 * 远程模式守卫（消费点统一短路形态）：远程模式 → 以登记键回调 notify（调用方翻译并
 * 呈现）并返回 true，调用方据此 return、不触达主机侧通道；本地模式 → 返回 false，
 * 调用方行为不变。
 *
 * notify 收键不收文案：调用方持有各自的 t / 呈现通道（toast / actionError / tooltip），
 * 本模块不绑定呈现形态。
 */
export function guardRemoteHandling(
  kind: RemoteHandlingHintKind,
  notify: (messageKey: string) => void,
): boolean {
  if (!isRemoteProxyMode()) return false
  notify(REMOTE_HANDLING_HINTS[kind])
  return true
}
