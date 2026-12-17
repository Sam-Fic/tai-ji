/**
 * git-head-hash 单测（P2-3 / P3-5）：普通 .git 目录 + worktree/submodule 的 .git 指针文件
 * （gitdir 相对/绝对、commondir 共享 refs / packed-refs、detached HEAD）。
 *
 * file.read 替身按 session cwd（'/repo'）解析相对路径，与 runtime 语义同形（mock 型，零真 IO）。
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

function readImpl(p: string): Promise<{ content: string; truncated: boolean }> {
  // 与 runtime file.read 一致：相对路径按 cwd 解析（绝对路径原样）
  const abs = path.posix.normalize(path.posix.join(CWD, p))
  const content = files.get(abs)
  if (content === undefined) return Promise.reject(new Error(`not_found: ${abs}`))
  return Promise.resolve({ content, truncated: false })
}

beforeEach(() => {
  files = new Map()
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

  it('读不到 HEAD / sessionId 缺失 → null', async () => {
    await expect(readShortHeadHash('s1')).resolves.toBeNull()
    files.set('/repo/.git/HEAD', 'ref: refs/heads/main\n')
    await expect(readShortHeadHash(null)).resolves.toBeNull()
  })
})
