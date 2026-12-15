/**
 * File 域 —— file.tree/expand/read WS 封装。
 *
 * 请求-响应形态（对称 git.ts）：
 * - file.tree → 'file.tree:result' 同步 reply
 * - file.tree.expand → 'file.tree.expand:result' 同步 reply
 * - file.read → 'file.read:result' 同步 reply
 *
 * 依赖方向：command（类型化原语，统一 pending.createCommandId + register + transport.send）。不 import events（file 无 server-push 订阅）。
 * 失败走 error envelope（routeInbound 对 type==='error' 走 pending.reject，code 透传到 Error.code）。
 */
import type { DirListResult, FileNode } from '@taiji/shared'
import { command } from '../request'

/**
 * 文件树首加载（UC-1）。返回顶层 + 一级子 FileNode[]。
 * ignored 节点始终返回并标 ignored=true，前端全量显示（2026-10-15 裁决：showIgnored
 * 过滤开关退役，跟踪态由文件名颜色区分）。
 */
export async function tree(sessionId: string): Promise<FileNode[]> {
  const reply = await command('file.tree', { sessionId })
  return reply.tree
}

/**
 * 展开目录单层子（UC-3）。
 * @param path 相对 cwd 的目录路径（如 'src/utils'）
 */
export async function expand(sessionId: string, path: string): Promise<FileNode[]> {
  const reply = await command('file.tree.expand', { sessionId, path })
  return reply.children
}

/**
 * 读文件内容（UC-6 前置）。
 * - 有 sessionId：走 cwd 守门（readFile(sessionId, path)），用于文件树预览 session cwd 内文件（#7 BC-3 扩展）
 * - 无 sessionId：走 BC-3 三目录白名单（skill 文件预览，向后兼容）
 * @param path 文件路径（有 sessionId 时相对 cwd，无 sessionId 时为白名单目录内绝对路径）
 * @param sessionId 可选，文件树预览时传入
 */
export async function read(
  path: string,
  sessionId?: string,
): Promise<{ content: string; truncated: boolean }> {
  const payload: { path: string; sessionId?: string } = { path }
  if (sessionId !== undefined) payload.sessionId = sessionId
  const reply = await command('file.read', payload)
  return { content: reply.content, truncated: reply.truncated }
}

/**
 * 单层目录列举（remote-host-parity F4，目录浏览器唯一合规数据源）。
 * @param path 绝对路径或 `~/...`（相对/空路径被 runtime 拒绝为 invalid_path）
 * @returns path = 归一后绝对路径（~ 已展开，浏览器导航续传用）；entries 只有
 *          名字/类型/大小（无文件内容字段）；truncated = 超过 LIST_DIR_MAX_ENTRIES 截断标记
 */
export async function listDir(path: string): Promise<DirListResult> {
  return command('file.listDir', { path })
}
