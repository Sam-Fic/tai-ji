/**
 * git-status-display：暂存判定与三色状态字母映射（drawer-restyle F10/G6）。
 * 运行：cd packages/renderer && npx vitest run src/__tests__/lib/git-status-display.test.ts
 */
import { describe, it, expect } from 'vitest'
import type { GitFileStatus } from '@taiji/shared'
import { gitStatusLetter, isGitFileStaged } from '@/lib/git-status-display'

function file(over: Partial<GitFileStatus>): GitFileStatus {
  return { path: 'a.ts', xyCode: ' M', status: 'modified', ...over }
}

describe('git-status-display', () => {
  it('untracked / unmerged 不参与暂存判定，其余以 xyCode 首列非空且非空格判定', () => {
    expect(isGitFileStaged(file({ status: 'untracked', xyCode: '??' }))).toBe(false)
    expect(isGitFileStaged(file({ status: 'unmerged', xyCode: 'UU' }))).toBe(false)
    expect(isGitFileStaged(file({ status: 'modified', xyCode: ' M' }))).toBe(false)
    expect(isGitFileStaged(file({ status: 'modified', xyCode: 'M ' }))).toBe(true)
  })

  it('状态字母六态映射', () => {
    expect(gitStatusLetter('modified')).toBe('M')
    expect(gitStatusLetter('added')).toBe('A')
    expect(gitStatusLetter('deleted')).toBe('D')
    expect(gitStatusLetter('unmerged')).toBe('U')
    expect(gitStatusLetter('renamed')).toBe('R')
    expect(gitStatusLetter('untracked')).toBe('?')
  })
})
