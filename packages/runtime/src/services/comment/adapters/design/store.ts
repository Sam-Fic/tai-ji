/**
 * design 评论私有 store：单文件 `comments.json`（schemaVersion: 1；tmp + rename）。
 *
 * 写序 = per-session mutation 队列序（由 CommentService 保证）；损坏 / 未知版本抛
 * comments_store_corrupt（面板显式报错，不静默清空）。fs 可注入（单测用内存替身）。
 * 原子写临时文件名进程唯一（pid + uuid）；文件 0600 / 目录 0700；会话整树已删时不得重建。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ensureDir } from '../../../../utils/fs-utils.js'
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
  writeFileSync(path: string, content: string, opts?: { mode?: number }): void
  renameSync(from: string, to: string): void
  mkdirSync(path: string, opts?: { recursive?: boolean; mode?: number }): void
  lstatSync?(path: string): { isFile(): boolean }
  readdirSync?(dir: string): string[]
  sessionRootExists?(dir: string): boolean
}

const defaultFs: CommentsFs = {
  existsSync,
  readFileSync: (p) => readFileSync(p, 'utf8'),
  writeFileSync: (p, c, opts) => writeFileSync(p, c, { encoding: 'utf8', ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) }),
  renameSync,
  mkdirSync: (p, opts) => ensureDir(p, opts?.mode !== undefined ? { mode: opts.mode } : undefined),
  lstatSync: (p) => lstatSync(p),
  readdirSync: (d) => readdirSync(d),
  sessionRootExists: (dir) => existsSync(dir),
}

export class CommentsStoreCorruptError extends Error {
  readonly code = 'comments_store_corrupt'
  constructor(message: string) {
    super(message)
    this.name = 'CommentsStoreCorruptError'
  }
}

export class SessionDeletedError extends Error {
  readonly code = 'session_not_found'
  constructor(message: string) {
    super(message)
    this.name = 'SessionDeletedError'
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

  /** comments 目录下与主文件同名的进程唯一写临时文件（comments.json.<pid>-<uuid>.tmp）。 */
  private strayTmpNames(): string[] {
    if (!this.fs.readdirSync) return []
    let names: string[]
    try {
      names = this.fs.readdirSync(this.dir)
    } catch {
      return []
    }
    return names
      .filter((n) => /^comments\.json\.\d+-[0-9a-fA-F-]+\.tmp$/.test(n))
      .map((n) => join(this.dir, n))
  }

  load(): CommentThread[] {
    if (!this.fs.existsSync(this.file)) {
      // 崩溃残留：主文件缺失但存在任意写临时文件（旧固定名或进程唯一名）→ 不得静默当空数组
      const legacyTmp = `${this.file}.tmp`
      const strayTmp = this.strayTmpNames()
      if (this.fs.existsSync(legacyTmp) || strayTmp.length > 0) {
        const names = [this.fs.existsSync(legacyTmp) ? legacyTmp : '', ...strayTmp].filter((x) => x !== '')
        throw new CommentsStoreCorruptError(
          `comments.json 缺失但存在崩溃残留临时文件 ${names.join(', ')}：人工确认内容后改名为 comments.json 或删除残留后重试`,
        )
      }
      return []
    }
    if (this.fs.lstatSync) {
      const st = this.fs.lstatSync(this.file)
      if (!st.isFile()) {
        throw new CommentsStoreCorruptError(`comments.json 不是普通文件（${this.file}）：删除该路径并重建评论存储后重试`)
      }
    }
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
    // 原子写留在注入面内（CommentsFs 替身单测按 tmp+rename 调用序断言，且 load 侧按固定
    // `.tmp` 形态扫残留）——不换 utils atomicWrite。
    // 会话整树已被删除时不得重建（mkdirSync 无守卫会把已删会话目录与 comments.json 复活）
    if (this.fs.sessionRootExists && !this.fs.sessionRootExists(dirname(this.dir))) {
      throw new SessionDeletedError(`会话存储目录已不存在（${dirname(this.dir)}）：会话已删除，停止写入评论`)
    }
    this.fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const JSON_INDENT = 2
    const content = JSON.stringify({ schemaVersion: COMMENTS_SCHEMA_VERSION, threads }, null, JSON_INDENT)
    const tmp = `${this.file}.${process.pid}-${randomUUID()}.tmp`
    this.fs.writeFileSync(tmp, content, { mode: 0o600 })
    this.fs.renameSync(tmp, this.file)
  }
}
