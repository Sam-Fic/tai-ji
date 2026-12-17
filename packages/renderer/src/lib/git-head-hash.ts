/**
 * 读取当前 HEAD 短 hash（7 位）——提交成功 toast「已提交 N 个文件 · <7位hash>」用。
 *
 * runtime 的 git.commit 回执只有 message.status{status:'committed'}（不带 hash），
 * 这里经既有 file.read cwd 通道读 git 自身落盘事实（.git/HEAD → ref → 分支 ref 或 packed-refs），
 * 读不到（异常形态）返回 null，toast 降级为不带 hash 的文案。
 *
 * 覆盖两类 .git 形态：
 * - 普通仓库：`.git` 目录，HEAD / refs / packed-refs 直接位于 `.git` 下；
 * - submodule / 指针文件：`.git` 是文本指针文件（`gitdir: <path>`）——HEAD 与独立 refs 从
 *   指针指向的 gitdir 读（cwd 内 gitdir 经 file.read 直读）；commondir 文件在场时共享
 *   refs / packed-refs 从 commondir 读。
 * 真实 runtime FileService.readFile 有 cwd 守门（cwd 外路径拒绝）：worktree 的 gitdir 通常
 * 落在 cwd 之外（bare repo + worktree 布局），此类读取失败一律优雅降级返回 null（toast 回退
 * 无 hash 文案），待 runtime 暴露 worktree gitdir 读取面后自然可用。
 */
import * as fileApi from '@taiji/core/transport/api/domains/file'

/** 提交短 hash 展示长度（toast 用 7 位） */
const SHORT_HASH_LEN = 7
/** 相对路径归一化时上溯根的上限（超过任何常规 cwd 深度，多出的 `..` 在根处收敛） */
const MAX_ROOT_CLIMB = 64

function isFullHash(text: string): boolean {
  return /^[0-9a-f]{40}\b/i.test(text.trim())
}

/**
 * POSIX 相对路径归一化（renderer 运行在浏览器环境，不引 node:path）。
 * 绝对路径按根收敛；相对路径保留前导 `..`。
 */
function normalizePosix(input: string): string {
  const rooted = input.startsWith('/')
  const segments: string[] = []
  for (const part of input.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop()
      else if (!rooted) segments.push('..')
      continue
    }
    segments.push(part)
  }
  const joined = segments.join('/')
  return rooted ? `/${joined}` : joined
}

function joinPosix(base: string, rel: string): string {
  if (rel.startsWith('/')) return normalizePosix(rel)
  return normalizePosix(`${base}/${rel}`)
}

/**
 * gitdir 绝对路径（标准 worktree 布局常落在 cwd 之外）→ file.read 可解析的 cwd 相对形态。
 * file.read 的路径参数按 session cwd 解析：上溯到根再进入目标绝对路径，两种宿主下都
 * 指向同一绝对位置（真实 runtime 仍由 cwd 守门裁决 cwd 外不可读，与直传绝对路径同结果）。
 */
function toReadablePath(gitDir: string): string {
  if (!gitDir.startsWith('/')) return normalizePosix(gitDir)
  return `${'../'.repeat(MAX_ROOT_CLIMB)}${gitDir.replace(/^\/+/, '')}`
}

async function readText(sessionId: string, path: string): Promise<string | null> {
  try {
    const result = await fileApi.read(path, sessionId)
    return result.content
  } catch {
    return null
  }
}

/** `.git` 指针文件内容（`gitdir: <path>`）；普通仓库 `.git` 是目录（读失败）返回 null */
async function readGitDirPointer(sessionId: string): Promise<string | null> {
  const pointer = await readText(sessionId, '.git')
  if (!pointer) return null
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)
  if (!match) return null
  return toReadablePath(match[1].trim())
}

/** worktree 的 commondir（共享仓库目录）；无该文件返回 gitDir 自身 */
async function resolveCommonDir(sessionId: string, gitDir: string): Promise<string> {
  const raw = await readText(sessionId, joinPosix(gitDir, 'commondir'))
  if (!raw || raw.trim() === '') return gitDir
  return joinPosix(gitDir, raw.trim())
}

async function resolveRefShortHash(
  sessionId: string,
  gitDir: string,
  commonDir: string,
  ref: string,
): Promise<string | null> {
  const dirs = commonDir === gitDir ? [gitDir] : [gitDir, commonDir]
  for (const dir of dirs) {
    const direct = await readText(sessionId, `${dir}/${ref}`)
    if (direct && isFullHash(direct)) return direct.trim().slice(0, SHORT_HASH_LEN)
  }
  for (const dir of dirs) {
    const packed = await readText(sessionId, `${dir}/packed-refs`)
    if (!packed) continue
    for (const line of packed.split('\n')) {
      if (line.endsWith(` ${ref}`)) {
        const hash = line.split(' ')[0] ?? ''
        if (isFullHash(hash)) return hash.slice(0, SHORT_HASH_LEN)
      }
    }
  }
  return null
}

async function headFromGitDir(
  sessionId: string,
  gitDir: string,
  head: string,
): Promise<string | null> {
  const trimmed = head.trim()
  const refMatch = trimmed.match(/^ref:\s*(.+)$/m)
  if (refMatch) {
    const commonDir = await resolveCommonDir(sessionId, gitDir)
    return resolveRefShortHash(sessionId, gitDir, commonDir, refMatch[1].trim())
  }
  if (isFullHash(trimmed)) return trimmed.slice(0, SHORT_HASH_LEN)
  return null
}

export async function readShortHeadHash(sessionId: string | null): Promise<string | null> {
  if (!sessionId) return null
  const plainHead = await readText(sessionId, '.git/HEAD')
  if (plainHead) return headFromGitDir(sessionId, '.git', plainHead)
  const gitDir = await readGitDirPointer(sessionId)
  if (!gitDir) return null
  const head = await readText(sessionId, `${gitDir}/HEAD`)
  if (!head) return null
  return headFromGitDir(sessionId, gitDir, head)
}
