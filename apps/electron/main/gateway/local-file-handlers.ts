/**
 * local-file 网关：白名单前缀解析（单一来源）+ 源码读取 IPC（chat-html-support §6.9 D9）。
 *
 * 消费方共用本模块，准入分两面：
 * ① main.ts 的 `protocol.handle('local-file')` 协议 handler——渲染进程侧（图片/TTS 音频
 *   等非 html 消费；[remote-host-parity F14] html 预览链已退出本协议）
 * ② `localFile:read` 源码读取 IPC（useDetailPane 抽屉产物源码读取；同族 `localFile:servable`
 *   预检通道已随 html 预览白名单制退役删除——remote-host-parity F14/E23）
 *   ② 读通道的准入 = 产物子树 getReadChannelPrefixes + 会话项目 `.tmp/` 子树
 *   （2026-10-15 ADR-0118 3d，getSessionTmpEncodeCwdDirs 正向对拍）——通道入参含模型
 *   消息文本承载的路径载荷，全量白名单含 `<dataDir>` 整前缀（含
 *   `<dataDir>/agent/auth.json` 等凭据文件），文本读取面限定在实际消费域
 *   `<dataDir>/ext-sessions/<sid>/artifacts/**`（按现存会话枚举）与各会话项目 `.tmp/` 子树（后者粒度论证见 ADR 3d）
 *
 * **白名单成员集**（2026-10-15 ADR-0118 3d 修订）：静态成员集 + 一个动态派生成员——会话
 * 项目 `.tmp/` 子树（派生自 main 自有 sessions 目录的 encodeCwd 目录名集，正向对拍；输入
 * 源仍是 main 信任域，renderer 不成为白名单输入方）。静态成员不变量原文：产物目录落在
 * 既有成员 `<dataDir>` 内，前缀构造仍由 computeLocalFilePrefixes 纯函数裁决。
 *
 * 谓词与协议 handler 复用 utils/local-file-prefixes 的同一模块函数（非两份平行实现）；
 * 本模块只负责「取当次准入前缀」与「IPC 边界输入防御」。
 *
 * 依赖方向：gateway/local-file-handlers → electron(app/ipcMain) + @taiji/shared(getDataDir /
 *   LOCAL_FILE_READ 通道名 SSOT) + utils/local-file-prefixes + utils/error-message +
 *   logs/main-logger（探测异常旁路）+ interfaces
 */
import { ipcMain, app } from 'electron'
import { tmpdir } from 'node:os'
import { getDataDir, getPiSessionsDir } from '@taiji/shared/paths'
import { LOCAL_FILE_READ } from '@taiji/shared'
import { mainLogger } from '../logs/main-logger.js'
import { toErrorMessage } from '../utils/error-message.js'
import {
  collectSessionTmpEncodeCwdDirs,
  computeLocalFilePrefixes,
  computeLocalFileReadPrefixes,
  readLocalFileContent,
  type LocalFileReadResult,
} from '../utils/local-file-prefixes.js'

/**
 * 取当次 local-file 白名单前缀（main.ts 协议 handler 与 servable IPC 的单一来源）。
 *
 * [HISTORICAL] W3 → D2a：打包态剔除 cwd（Finder/Dock 启动时 cwd 是 /，前缀匹配
 * startsWith('/') 对任意绝对路径恒真，白名单塌缩为全盘，「绝不放行 ~ 本身」的护栏被
 * 运行时环境击穿）。不变量守护在单测：main/test/local-file-prefixes.test.ts
 * （打包态不含文件系统根 / 不含 homedir 本身）。
 *
 * projectRoot：仅 dev + dev-instance.mjs 装配器注入 TAIJI_DEV_PROJECT_ROOT 时生效
 * （dev 装配的 electron cwd/appPath 都指向 apps/electron，白名单需要 worktree 根成员
 * 才能放行 session cwd 下的用户文件）。打包态 env 不会被装配器注入，isDev 判断再显式
 * 防一层泄漏（isPackaged 时不传）。各成员取舍见 utils/local-file-prefixes.ts 文件头。
 */
export function getAllowedLocalFilePrefixes(isDev: boolean): string[] {
  return computeLocalFilePrefixes({
    isPackaged: app.isPackaged,
    cwd: process.cwd(),
    appPath: app.getAppPath(),
    dataDir: getDataDir(),
    tmpdir: tmpdir(),
    ...(isDev && process.env.TAIJI_DEV_PROJECT_ROOT
      ? { projectRoot: process.env.TAIJI_DEV_PROJECT_ROOT }
      : {}),
  })
}

/**
 * localFile:read 源码读取 IPC 的当次准入前缀（读收窄范围）。
 *
 * 前缀 = session 存储树内产物子树 `<dataDir>/ext-sessions/<sid>/artifacts/**`（按现存会话
 * 枚举，computeLocalFileReadPrefixes 布局反转候选①），不复用协议 handler 的全量白名单
 * ——见文件头「准入分两面」。存储树内非产物路径拿 `out_of_whitelist`，消费方回落既有
 * 通道（useDetailPane cwd 通道）。枚举失败经 onError 旁路出声（与
 * getSessionTmpEncodeCwdDirs 同一约定）。
 */
function getReadChannelPrefixes(): string[] {
  return computeLocalFileReadPrefixes(getDataDir(), {}, (err, dir) =>
    mainLogger.warn(`[main] local-file artifacts prefixes collect failed (${dir}): ${toErrorMessage(err)}`),
  )
}

/**
 * 会话项目 `.tmp/` 准入的 encodeCwd 目录集（每次调用现算——readdir 本地 fs µs 级，
 * 无缓存无时间平抑面；目录集 = main 自有 sessions 目录事实源，ADR-0118 3d）。
 * 单一来源：main.ts 协议 handler 与本模块两条 IPC 共用。
 */
export function getSessionTmpEncodeCwdDirs(): ReadonlySet<string> {
  return collectSessionTmpEncodeCwdDirs(getPiSessionsDir(), {}, (err, dir) =>
    mainLogger.warn(`[main] local-file session-tmp dirs collect failed (${dir}): ${toErrorMessage(err)}`),
  )
}

/**
 * 注册 localFile:read 源码读取 IPC（形态对齐 privileged-handlers.ts 的 ipcMain.handle）。
 * 准入只依赖 getDataDir()（产物子树收窄范围，与 dev/prod 无关），不注入 IpcHandlerDeps。
 *
 * 通道名 SSOT = `@taiji/shared` 的 `LOCAL_FILE_READ`（packages/shared/src/ipc-channels.ts），
 * preload.ts 同 import——禁止两侧字面量分叉。
 *
 * [remote-host-parity F14/E23] 同族 `localFile:servable` 预检通道已随 html 预览白名单制
 * 退役删除（html 预览改走 artifact loopback 端点的票据 + 会话树归属准入）。
 *
 * 出参 = `{ ok, content?, truncated?, reason? }`；检查顺序（白名单先行短路 → 存在性 →
 * 目录性）由 probeLocalFileServable 保证——越界路径不触 fs，不构成任意路径的存在性探测通道。
 * IPC 边界防御：非 string / 空串直接拒（与越界同形返回，不给探测量）。
 */
export function registerLocalFileHandlers(): void {
  // localFile:read：DetailPane 变更集/文件树产物源码读取（useDetailPane
  // loadPreviewContent）。产物目录 `<dataDir>/ext-sessions/<sessionId>/artifacts/` 在
  // session cwd 外，runtime file.read 的 cwd 守门对主要产物路径不可达——复用白名单谓词
  // 函数（probeLocalFileServable），准入前缀集 = 产物子树 + 会话项目 `.tmp/` 子树（读
  // 通道收窄，与协议 handler 全量白名单分面）；读取失败不抛错，回结构化原因。
  ipcMain.handle(LOCAL_FILE_READ, (_event, rawPath: unknown): LocalFileReadResult => {
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
      return { ok: false, reason: 'out_of_whitelist' }
    }
    return readLocalFileContent(rawPath, getReadChannelPrefixes(), {
      onError: (err, filePath) =>
        mainLogger.warn(`[main] local-file read probe failed (${filePath}): ${toErrorMessage(err)}`),
    }, getSessionTmpEncodeCwdDirs())
  })
}
