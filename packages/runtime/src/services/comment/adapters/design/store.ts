/**
 * design 评论私有 store：单文件 `comments.json`（schemaVersion: 1；tmp + rename）。
 *
 * 写序 = per-session mutation 队列序（由 CommentService 保证）；损坏 / 未知版本抛
 * comments_store_corrupt（面板显式报错，不静默清空）。fs 可注入（单测用内存替身）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CommentThread } from '@zhushanwen/extension-protocol'
import { getDataDir, getSessionCommentsDir } from '@taiji/shared/paths'

export const COMMENTS_SCHEMA_VERSION = 1

export type CommentsFile = {
  schemaVersion: 1
  threads: CommentThread[]
}

export type CommentsFs = {
  existsSync(path: string): boolean
  readFileSync(path: string): string
  writeFileSync(path: string, content: string): void
  renameSync(from: string, to: string): void
  mkdirSync(path: string): void
}

const defaultFs: CommentsFs = {
  existsSync,
  readFileSync: (p) => readFileSync(p, 'utf8'),
  writeFileSync: (p, c) => writeFileSync(p, c, 'utf8'),
  renameSync,
  mkdirSync: (p) => mkdirSync(p, { recursive: true }),
}

export class CommentsStoreCorruptError extends Error {
  readonly code = 'comments_store_corrupt'
  constructor(message: string) {
    super(message)
    this.name = 'CommentsStoreCorruptError'
  }
}

export class DesignCommentsStore {
  private readonly dir: string
  private readonly file: string
  private readonly fs: CommentsFs

  constructor(opts: { sessionId: string; dataDir?: string; fs?: CommentsFs }) {
    this.dir = getSessionCommentsDir(opts.sessionId, opts.dataDir ?? getDataDir())
    this.file = join(this.dir, 'comments.json')
    this.fs = opts.fs ?? defaultFs
  }

  path(): string {
    return this.file
  }

  load(): CommentThread[] {
    if (!this.fs.existsSync(this.file)) return []
    let parsed: unknown
    try {
      parsed = JSON.parse(this.fs.readFileSync(this.file))
    } catch (e) {
      throw new CommentsStoreCorruptError(`comments.json 非法 JSON: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new CommentsStoreCorruptError('comments.json 根不是对象')
    }
    const obj = parsed as Record<string, unknown>
    if (obj.schemaVersion !== COMMENTS_SCHEMA_VERSION) {
      throw new CommentsStoreCorruptError(`未知 comments.json schemaVersion: ${String(obj.schemaVersion)}`)
    }
    if (!Array.isArray(obj.threads)) {
      throw new CommentsStoreCorruptError('comments.json threads 不是数组')
    }
    return obj.threads as CommentThread[]
  }

  save(threads: CommentThread[]): void {
    this.fs.mkdirSync(this.dir)
    const JSON_INDENT = 2
    const content = JSON.stringify({ schemaVersion: COMMENTS_SCHEMA_VERSION, threads }, null, JSON_INDENT)
    const tmp = `${this.file}.tmp`
    this.fs.writeFileSync(tmp, content)
    this.fs.renameSync(tmp, this.file)
  }
}
