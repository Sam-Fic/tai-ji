/**
 * Git 文件状态展示映射（drawer-restyle F10/G6 三色语义单一源）。
 *
 * GitPanel 行级状态字母与 DetailPane 预览头状态徽标共用：
 * M=warn / A=success / D=danger / U=danger+bold / R=info / ?=neutral-mid。
 */
import type { GitFileStatus } from '@taiji/shared'

type GitFileStatusKind = GitFileStatus['status']

/** 不参与暂存判定的两类状态（未跟踪 / 冲突） */
const UNSTAGED_KINDS: readonly GitFileStatusKind[] = ['untracked', 'unmerged']

/** 状态字母（M/A/D/U/R/?） */
export function gitStatusLetter(status: string | undefined): string {
  switch (status) {
    case 'added':
      return 'A'
    case 'modified':
      return 'M'
    case 'deleted':
      return 'D'
    case 'unmerged':
      return 'U'
    case 'renamed':
      return 'R'
    case 'untracked':
      return '?'
    default:
      // 兼容简写字母形态（未知/扩展：原样大写显示，未知落 ?）
      return status && status.length === 1 ? status.toUpperCase() : '?'
  }
}

/** 状态字母色调（三色语义 + 冲突 danger+bold） */
export function gitStatusLetterClass(status: string | undefined): string {
  switch (status) {
    case 'added':
      return 'text-success'
    case 'modified':
      return 'text-warn'
    case 'deleted':
      return 'text-danger'
    case 'unmerged':
      return 'text-danger font-bold'
    case 'renamed':
      return 'text-info'
    case 'untracked':
      return 'text-neutral-mid'
    default:
      return 'text-neutral-mid'
  }
}

/** 文件是否处于已暂存态（porcelain X 列非空且非未跟踪/冲突） */
export function isGitFileStaged(file: GitFileStatus): boolean {
  if (UNSTAGED_KINDS.includes(file.status)) return false
  const x = file.xyCode?.[0]
  return !!x && x !== ' ' && x !== '?'
}
