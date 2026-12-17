/**
 * 读取当前 HEAD 短 hash（7 位）——提交成功 toast「已提交 N 个文件 · <7位hash>」用。
 *
 * runtime 的 git.commit 回执只有 message.status{status:'committed'}（不带 hash），
 * 这里经既有 file.read cwd 通道读 git 自身落盘事实（.git/HEAD → ref → 分支 ref 或 packed-refs），
 * 读不到（worktree .git 指针在 cwd 外 / 异常形态）返回 null，toast 降级为不带 hash 的文案。
 */
import * as fileApi from '@taiji/core/transport/api/domains/file'

/** 提交短 hash 展示长度（toast 用 7 位） */
const SHORT_HASH_LEN = 7

function isFullHash(text: string): boolean {
  return /^[0-9a-f]{40}\b/i.test(text.trim())
}

async function readText(sessionId: string, path: string): Promise<string | null> {
  try {
    const result = await fileApi.read(path, sessionId)
    return result.content
  } catch {
    return null
  }
}

async function resolveRefShortHash(sessionId: string, gitDir: string, ref: string): Promise<string | null> {
  const direct = await readText(sessionId, `${gitDir}/${ref}`)
  if (direct && isFullHash(direct)) return direct.trim().slice(0, SHORT_HASH_LEN)
  const packed = await readText(sessionId, `${gitDir}/packed-refs`)
  if (!packed) return null
  for (const line of packed.split('\n')) {
    if (line.endsWith(` ${ref}`)) {
      const hash = line.split(' ')[0] ?? ''
      if (isFullHash(hash)) return hash.slice(0, SHORT_HASH_LEN)
    }
  }
  return null
}

export async function readShortHeadHash(sessionId: string | null): Promise<string | null> {
  if (!sessionId) return null
  const head = await readText(sessionId, '.git/HEAD')
  if (!head) return null
  const trimmed = head.trim()
  const refMatch = trimmed.match(/^ref:\s*(.+)$/m)
  if (refMatch) return resolveRefShortHash(sessionId, '.git', refMatch[1].trim())
  if (isFullHash(trimmed)) return trimmed.slice(0, SHORT_HASH_LEN)
  return null
}
