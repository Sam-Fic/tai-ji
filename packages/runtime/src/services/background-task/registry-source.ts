/**
 * 会话后台任务 registry 聚合源（主会话 + 其 pi 子代理后台任务合并视图）。
 *
 * 为什么需要聚合：子代理 pi 进程由引擎独立 spawn，`base-tool-enhance` 在子代理进程内写
 * `registry.json` 时取 `ctx.sessionManager.getSessionId()`——那是子代理自身的内部 pi sessionId
 * （落在 `<dataDir>/ext-sessions/<subPiSid>/background-tasks/registry.json`），不是主会话 id。
 * 只读主会话目录的 `registry.json` 会让子代理跑进后台的 bash 任务在主会话 composer 托盘完全不可见。
 *
 * 职责边界：本模块只做「按主会话 id 找到全部归属 registry 路径 + 合并读取 + mtime/size 签名 +
 * 变更观测目录集合」；扩展侧各 pi 进程仍各写各的 registry（子代理内部 bash_output/bash_kill/
 * pending 对账互不串扰），合并只发生在 runtime 读侧与推送侧。
 *
 * 子代理 pi sessionId 来源：`<dataDir>/ext-sessions/<sid>/subagents/sessions/*.jsonl` 首行 session
 * header 的 `id` 字段（pi 会话文件头权威；sa-* 文件名是子代理任务 id，与 pi 内部 sessionId 不同）。
 * 目录文件名清单作缓存键——文件名集合未变则不重复读头；文件名集合变了（新子代理落盘）即时重算。
 */
import { closeSync, openSync, readSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { BackgroundTaskRegistryEntry } from '@zhushanwen/extension-protocol'
import { tryStatOrNull } from '../../utils/stat-or-null.js'

/** sessionId 目录名合法形态（shared assertPiSessionId / extension registry.ts 同域正则镜像）。 */
const PI_SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/

/** 首行 session header 通常 <300B，读 4KB 足够覆盖含长 cwd 的头行且避免整文件读大 JSONL。 */
const HEADER_READ_BYTES = 4096

type RegistryReadFn = (registryPath: string) => {
  entries: BackgroundTaskRegistryEntry[]
  corrupted: boolean
}

/** 读 JSONL 首行 session header 的 id（异常/非合法 id → null，单文件坏头不影响整会话聚合）。 */
function readHeaderSessionId(jsonlPath: string): string | null {
  let fd: number | undefined
  try {
    fd = openSync(jsonlPath, 'r')
    const buf = Buffer.alloc(HEADER_READ_BYTES)
    const bytes = readSync(fd, buf, 0, HEADER_READ_BYTES, 0)
    if (bytes <= 0) return null
    const text = buf.toString('utf8', 0, bytes)
    const nl = text.indexOf('\n')
    const line = nl >= 0 ? text.slice(0, nl) : text
    const parsed: unknown = JSON.parse(line)
    if (typeof parsed !== 'object' || parsed === null) return null
    const id = (parsed as { id?: unknown }).id
    return typeof id === 'string' && PI_SESSION_ID_RE.test(id) ? id : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch (err) {
        // best-effort：close 失败不影响已读出的 id（不抛炸聚合链）
        console.debug('[registry-source] close jsonl fd failed:', err instanceof Error ? err.message : err)
      }
    }
  }
}

export class SessionRegistrySource {
  /** 缓存键 = mainSid；value.names = 排序后的 .jsonl 文件名清单（变更即重算）。 */
  private readonly subPiIdsCache = new Map<string, { names: string; ids: string[] }>()

  constructor(
    private readonly opts: {
      /** `<dataDir>/ext-sessions` 存储树根。 */
      storeRootDir: string
      /** `<dataDir>/ext-sessions/<sid>/subagents/sessions/` 目录推导。 */
      subagentSessionsDirFor: (sessionId: string) => string
      /** registry.json 路径推导（getSessionRegistryPath 同式）。 */
      registryPathFor: (piSessionId: string) => string
    },
  ) {}

  private subagentPiSessionIds(mainSid: string): string[] {
    const dir = this.opts.subagentSessionsDirFor(mainSid)
    let files: string[] = []
    try {
      files = readdirSync(dir)
    } catch {
      return []
    }
    const names = files.filter((f) => f.endsWith('.jsonl')).sort().join('\n')
    const cached = this.subPiIdsCache.get(mainSid)
    if (cached && cached.names === names) return cached.ids
    const ids: string[] = []
    for (const f of names === '' ? [] : names.split('\n')) {
      const id = readHeaderSessionId(join(dir, f))
      if (id !== null && id !== mainSid) ids.push(id)
    }
    this.subPiIdsCache.set(mainSid, { names, ids })
    return ids
  }

  /** 归属 registry 路径集（主会话 registry 恒居首，子代理按目录序去重追加；签名与合并同源）。 */
  pathsFor(sessionId: string): string[] {
    const paths = new Set<string>([this.opts.registryPathFor(sessionId)])
    for (const subPiSid of this.subagentPiSessionIds(sessionId).slice().sort()) {
      try {
        paths.add(this.opts.registryPathFor(subPiSid))
      } catch (err) {
        // best-effort：单个子代理路径推导失败跳过，不影响主会话与其余子代理条目
        console.debug('[registry-source] subagent registry path skipped:', err instanceof Error ? err.message : err)
      }
    }
    return [...paths]
  }

  /** 聚合读取主会话 + 全部子代理 registry（taskId 去重，主条目优先；corrupted 任一命中即 true）。 */
  readAggregate(sessionId: string, read: RegistryReadFn): {
    entries: BackgroundTaskRegistryEntry[]
    corrupted: boolean
  } {
    const byId = new Map<string, BackgroundTaskRegistryEntry>()
    let corrupted = false
    for (const path of this.pathsFor(sessionId)) {
      const res = read(path)
      if (res.corrupted) corrupted = true
      for (const entry of res.entries) {
        if (!byId.has(entry.taskId)) byId.set(entry.taskId, entry)
      }
    }
    return { entries: [...byId.values()], corrupted }
  }

  /** 变更检测签名（仅 stat 元数据，不读文件内容、不触发 corrupt 隔离 rename）。 */
  signatureFor(sessionId: string): string {
    return this.pathsFor(sessionId)
      .map((p) => {
        const st = tryStatOrNull(p)
        return st ? `${st.mtimeMs}:${st.size}` : ''
      })
      .join('|')
  }

  /** 定位某 taskId 所在的 registry 文件路径（kill RMW 写侧落点；找不到回主路径走 already-exited）。 */
  registryPathOfTask(sessionId: string, taskId: string, read: RegistryReadFn): string {
    for (const path of this.pathsFor(sessionId)) {
      if (read(path).entries.some((e) => e.taskId === taskId)) return path
    }
    return this.opts.registryPathFor(sessionId)
  }

  /**
   * 当前需要挂 fs.watch 的目录集（仅保留磁盘上现存目录；不存在的子目录由已监听的父目录/
   * 存储树根事件驱动补齐）。目录非递归监听，避开 subagent .jsonl 高频追加扫描整棵树。
   */
  candidateWatchDirs(sessionId: string): string[] {
    const dirs = new Set<string>()
    // 目标目录尚不存在（如会话首次写任务前 ext-sessions/<subPiSid>/background-tasks 未建）时，
    // 回落监听最近的现存祖先目录：mkdir -p 建到该目录时会触发事件，回调里重算本集合把监听下移。
    const addExistingWithAncestorFallback = (target: string): void => {
      try {
        let cur = target
        for (;;) {
          const st = tryStatOrNull(cur)
          if (st?.isDirectory()) {
            dirs.add(cur)
            return
          }
          const parent = dirname(cur)
          if (parent === cur) return
          cur = parent
        }
      } catch {
        // stat 异常时跳过（后续其它目录事件会重算本集合）
        return
      }
    }
    addExistingWithAncestorFallback(this.opts.storeRootDir)
    for (const registryPath of this.pathsFor(sessionId)) {
      addExistingWithAncestorFallback(dirname(registryPath))
    }
    addExistingWithAncestorFallback(this.opts.subagentSessionsDirFor(sessionId))
    return [...dirs]
  }
}
