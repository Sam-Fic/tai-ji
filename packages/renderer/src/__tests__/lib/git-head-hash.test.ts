/**
 * git-head-hash 单测（P2-3 / P3-5）：普通 .git 目录 + 指针文件（gitdir 相对/绝对、commondir
 * 共享 refs / packed-refs、detached HEAD）。
 *
 * 真实契约（R1-5 修订）：file.read 替身只按 session cwd（'/repo'）解析相对路径、默认不启用
 * runtime 的 cwd 守门（FileService.readFile 对 cwd 外路径抛 out_of_cwd）。因此「cwd 外
 * gitdir」条只证明路径归一后能拼出目标位置（mock 型、待 runtime 暴露 worktree gitdir 读取面）；
 * 真实 runtime 下该形态读取被守门拒绝 → readShortHeadHash 优雅返回 null（见下方显式守门用例）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/lib/git-head-hash.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import path from 'node:path'

const readMock = vi.hoisted(() => vi.fn())

vi.mock('@taiji/core/transport/api/domains/file', () => ({
  read: (p: string, sid: string) => readMock(p, sid),
}))

import { readShortHeadHash } from '@/lib/git-head-hash'

const HASH_A = '1234567890abcdef1234567890abcdef12345678'
const HASH_B = 'abcdef1234567890abcdef1234567890abcdef12'

const CWD = '/repo'
let files: Map<string, string>
/** 是否模拟 runtime FileService.readFile 的 cwd 守门（cwd 外路径 out_of_cwd） */
let enforceCwdGuard: boolean

function isUnderOrEqualCwd(abs: string): boolean {
  return abs === CWD || abs.startsWith(`${CWD}/`)
}

function readImpl(p: string): Promise<{ content: string; truncated: boolean }> {
  // 相对路径按 cwd 解析（绝对路径原样）；cwd 守门仅在显式模拟时启用
  const abs = path.posix.normalize(path.posix.join(CWD, p))
  if (enforceCwdGuard && !isUnderOrEqualCwd(abs)) {
    return Promise.reject(new Error(`out_of_cwd: ${abs}`))
  }
  const content = files.get(abs)
  if (content === undefined) return Promise.reject(new Error(`not_found: ${abs}`))
  return Promise.resolve({ content, truncated: false })
}

beforeEach(() => {
  files = new Map()
  enforceCwdGuard = false
  readMock.mockReset().mockImplementation(readImpl)
})

describe('readShortHeadHash', () => {
  it('普通 .git 目录：HEAD → refs/heads 直接读', async () => {
    files.set('/repo/.git/HEAD', 'ref: refs/heads/main\n')
    files.set('/repo/.git/refs/heads/main', `${HASH_A}\n`)
    await expect(readShortHeadHash('s1')).resolves.toBe('1234567')
  })

  it('普通 .git 目录：ref 缺失回落 packed-refs', async () => {
    files.set('/repo/.git/HEAD', 'ref: refs/heads/release\n')
    files.set('/repo/.git/packed-refs', `# pack-refs\n${HASH_B} refs/heads/release\n`)
    await expect(readShortHeadHash('s1')).resolves.toBe('abcdef1')
  })

  it('worktree：.git 是指针文件（绝对 gitdir）→ 从 gitdir 读 HEAD 与 refs', async () => {
    files.set('/repo/.git', 'gitdir: /tmp/bare/worktrees/w1\n')
    files.set('/tmp/bare/worktrees/w1/HEAD', 'ref: refs/heads/main\n')
    files.set('/tmp/bare/worktrees/w1/refs/heads/main', `${HASH_A}\n`)
    await expect(readShortHeadHash('s1')).resolves.toBe('1234567')
  })

  it('worktree：gitdir 相对指针（相对 cwd 归一）', async () => {
    files.set('/repo/.git', 'gitdir: ../.bare/worktrees/w1\n')
    files.set('/.bare/worktrees/w1/HEAD', 'ref: refs/heads/feat\n')
    files.set('/.bare/worktrees/w1/refs/heads/feat', `${HASH_B}\n`)
    await expect(readShortHeadHash('s1')).resolves.toBe('abcdef1')
  })

  it('worktree + commondir：refs / packed-refs 从共享仓库目录读', async () => {
    files.set('/repo/.git', 'gitdir: /tmp/main/.git/worktrees/w1\n')
    files.set('/tmp/main/.git/worktrees/w1/HEAD', 'ref: refs/heads/feature\n')
    files.set('/tmp/main/.git/worktrees/w1/commondir', '../..\n')
    files.set('/tmp/main/.git/packed-refs', `${HASH_B} refs/heads/feature\n`)
    await expect(readShortHeadHash('s1')).resolves.toBe('abcdef1')
  })

  it('worktree detached HEAD：HEAD 直接是完整 hash', async () => {
    files.set('/repo/.git', 'gitdir: /tmp/bare/worktrees/w1\n')
    files.set('/tmp/bare/worktrees/w1/HEAD', `${HASH_A}\n`)
    await expect(readShortHeadHash('s1')).resolves.toBe('1234567')
  })

  it('cwd 内 gitdir（submodule 形态）：cwd 守门下仍可读', async () => {
    enforceCwdGuard = true
    files.set('/repo/.git', 'gitdir: .git/modules/sub\n')
    files.set('/repo/.git/modules/sub/HEAD', 'ref: refs/heads/main\n')
    files.set('/repo/.git/modules/sub/refs/heads/main', `${HASH_A}\n`)
    await expect(readShortHeadHash('s1')).resolves.toBe('1234567')
  })

  it('cwd 外 worktree gitdir（runtime file.read cwd 守门拒绝）→ 优雅降级 null', async () => {
    enforceCwdGuard = true
    files.set('/repo/.git', 'gitdir: /tmp/bare/worktrees/w1\n')
    files.set('/tmp/bare/worktrees/w1/HEAD', 'ref: refs/heads/main\n')
    files.set('/tmp/bare/worktrees/w1/refs/heads/main', `${HASH_A}\n`)
    await expect(readShortHeadHash('s1')).resolves.toBeNull()
  })

  it('读不到 HEAD / sessionId 缺失 → null', async () => {
    await expect(readShortHeadHash('s1')).resolves.toBeNull()
    files.set('/repo/.git/HEAD', 'ref: refs/heads/main\n')
    await expect(readShortHeadHash(null)).resolves.toBeNull()
  })
})
