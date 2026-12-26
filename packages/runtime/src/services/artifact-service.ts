/**
 * ArtifactService —— 产物端点的票据 store + 会话树归属校验单点（remote-host-parity E2/E4）。
 *
 * 职责（归属校验单点，准入判定不散落端点/RPC 各入口）：
 * - 票据生命周期：签发（高熵 ≥128bit base64url、绑定 sessionId + WS 连接）、懒过期
 *   （读时判定，无定时器）、连接撤销（WS 断开 revokeConnection）、重签轮换（同连接同
 *   session 旧票即失效）、重启全失效（进程内存 Map，天然成立）。
 * - 路径归属校验：rel 解码 → 拒绝绝对路径/NUL 注入 → canonical resolve → containment
 *   （必须落在 `<dataDir>/ext-sessions/<sid>/artifacts/` 内）→ realpath 逃逸检测（symlink
 *   指向树外即拒，ADR-0141 会话树边界的数据面延伸）。
 * - 读字节：stat 预判大小上限（413 预判不截断）+ 读文件。
 *
 * 分层：services 层，文件 IO 直接用 node:fs（同 terminal-config-helper 等先例；不经
 * /infra/ 模块）。fs 操作经可注入的 ArtifactFsOps seam（缺省 node:fs）——状态码矩阵
 * 单测以 fake fs 驱动（单测只留 mock 型纪律），symlink 真实树用例走集成门控。
 *
 * 安全模型（F9/F10）：对手 = 产物 HTML 内联脚本（不透明源沙箱）+ LAN 任意 HTTP 客户端
 * （remote-access 开态绑 0.0.0.0）。票据不进日志不落盘；路径校验失败一律拒绝且不回显
 * 目标路径。TTL 是凭据有效期不是任务级墙钟判死（ADR-0190 白名单外形态不涉及——过期
 * 只影响「还能不能读产物」，不终止任何任务）。
 */
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { isUnderOrEqual } from '../utils/path-utils.js'

import { ARTIFACT_MAX_RESPONSE_BYTES, ARTIFACT_TICKET_TTL_MS } from '@taiji/shared'
import { getSessionArtifactsDir, isPiSessionId } from '@taiji/shared/paths'

/** 票据记录（runtime 票据 store 的内存形态；不落盘，进程重启即全失效）。 */
export interface ArtifactTicketRecord { // oe-exempt:20261216:framework:store 内存记录的数据形状契约（非扩展点）
  sessionId: string
  /** epoch ms 绝对过期时刻；懒过期读时判定。 */
  expiresAt: number
  /** 签发该票据的 WS 连接标识（transport 层分配）；连接撤销按此索引。 */
  connectionId: string
}

/** 票据校验结果：ok=false 时 reason 供日志/状态码归档（不进对外错误文档）。 */
export type TicketValidation =
  | { ok: true }
  | { ok: false; reason: 'invalid' | 'expired' | 'revoked' | 'cross_session' }

/**
 * 文件 IO seam（单测注入 fake；生产缺省 node:fs）。只收归属校验与读字节所需的最小面。
 * realpath 用于 symlink 逃逸检测；stat 用于目录判定与大小预判；readFile 读产物字节。
 */
export interface ArtifactFsOps { // oe-exempt:20261216:framework:文件 IO 注入 seam（DI 端口先立单实现——单测 fake fs 与生产 node:fs 两侧）
  realpath(path: string): string
  statSync(path: string): { isDirectory(): boolean; isFile(): boolean; size: number }
  readFileSync(path: string): Buffer
}

/** 票据熵：32 字节 = 256 bit 随机（base64url 路径段安全）。 */
const TICKET_ENTROPY_BYTES = 32

const NODE_FS_OPS: ArtifactFsOps = {
  realpath: (path) => fs.realpathSync(path),
  statSync: (path) => fs.statSync(path),
  readFileSync: (path) => fs.readFileSync(path),
}

export interface ArtifactServiceDeps { // oe-exempt:20261216:framework:构造依赖注入范围（组合根/单测构造，DI 形态单实现常态）
  /** 会话在场判定（ISessionService.sessionExists 同语义）；票据签发与会话归属校验消费。 */
  sessionExists(sessionId: string): boolean
  /** 可选数据根（测试注入）；缺省 getSessionArtifactsDir 走 getDataDir()。 */
  dataDir?: string
  /** 票据 TTL 毫秒（测试注入短 TTL）；缺省 ARTIFACT_TICKET_TTL_MS。 */
  ttlMs?: number
  /** 文件 IO seam（测试注入 fake）；缺省 node:fs。 */
  fsOps?: ArtifactFsOps
}

/**
 * 归属校验结果：ok=false 时 reason 只进内部日志，HTTP 侧统一映射 403/404。
 * index_missing = 目录形态目标映射的 index.html 不可服务（候选不存在或非常规文件），
 * 与 not_found 同映射 404，端点据二者区分可读文案。
 */
export type OwnershipResolution =
  | { ok: true; absPath: string }
  | { ok: false; reason: 'bad_session_id' | 'bad_encoding' | 'absolute_or_nul' | 'out_of_tree' | 'not_found' | 'index_missing' }

/**
 * rel 路径解码 + 注入形态拒绝（无 fs 的纯前半段；containment 与 realpath 在
 * resolveOwnership 内完成）。供单测直接锚定穿越/编码矩阵：
 * - 畸形百分号序列（decodeURIComponent 抛 URIError）与 NUL 字节 → bad_encoding；
 * - 解码后绝对形态（`/`、Windows 盘符、UNC/反斜杠开头）→ absolute_or_nul；
 * - `..`/`%2e%2e`/双重编码段经 canonical resolve 后越出 artifacts 根 → out_of_tree。
 */
export function decodeArtifactRelPath(encodedRel: string): { ok: true; decoded: string } | { ok: false; reason: 'bad_encoding' | 'absolute_or_nul' } {
  let decoded: string
  try {
    decoded = decodeURIComponent(encodedRel)
  } catch {
    return { ok: false, reason: 'bad_encoding' }
  }
  if (decoded.includes('\0')) return { ok: false, reason: 'bad_encoding' }
  // 绝对路径注入显式拒绝（resolve(root, abs) 会丢弃 root 直接返回 abs，containment 形同虚设）：
  // POSIX 绝对、Windows 盘符（产物 URL 中合法出现的只有相对段）、反斜杠开头（UNC）。
  if (isAbsolute(decoded) || /^[A-Za-z]:/.test(decoded) || decoded.startsWith('\\')) {
    return { ok: false, reason: 'absolute_or_nul' }
  }
  return { ok: true, decoded }
}

export class ArtifactService {
  /** ticket → record（单一索引；撤销/轮换/过期都在这张表上收口）。 */
  private readonly tickets = new Map<string, ArtifactTicketRecord>()
  /** connectionId → 该连接签发的全部 ticket（WS 断开批量撤销索引）。 */
  private readonly ticketsByConnection = new Map<string, Set<string>>()
  /** `${connectionId}\u0000${sessionId}` → ticket（同连接同 session 只保最新票 = 重签轮换）。 */
  private readonly currentTicketByKey = new Map<string, string>()

  private readonly sessionExists: (sessionId: string) => boolean
  private readonly dataDir: string | undefined
  private readonly ttlMs: number
  private readonly fsOps: ArtifactFsOps

  constructor(deps: ArtifactServiceDeps) {
    this.sessionExists = deps.sessionExists
    this.dataDir = deps.dataDir
    this.ttlMs = deps.ttlMs ?? ARTIFACT_TICKET_TTL_MS
    this.fsOps = deps.fsOps ?? NODE_FS_OPS
  }

  /** 会话 artifacts 根（路径推导 SSOT 在 shared getSessionArtifactsDir，sessionId 已过 isPiSessionId）。 */
  artifactsRoot(sessionId: string): string {
    return getSessionArtifactsDir(sessionId, this.dataDir)
  }

  /**
   * 签发票据（经已鉴权 WS 的 artifact.ticket RPC 唯一入口）。
   * 轮换语义：同（连接、session）重签时旧票即刻失效（URL 里旧票 403），新票替换。
   * 会话不存在抛 ArtifactTicketError('not_found')；sessionId 非法抛 ('invalid_session')。
   */
  issueTicket(sessionId: string, connectionId: string): { ticket: string; expiresAt: number } {
    if (!isPiSessionId(sessionId)) throw new ArtifactTicketError('invalid_session', sessionId)
    if (!this.sessionExists(sessionId)) throw new ArtifactTicketError('not_found', sessionId)
    const expiresAt = Date.now() + this.ttlMs
    // 高熵 ≥128bit：32 字节 = 256 bit 随机，base64url 字符集路径段安全（无 `/` `?` `#` `%`）。
    const ticket = randomBytes(TICKET_ENTROPY_BYTES).toString('base64url')
    this.revokeTicketByKey(connectionId, sessionId)
    this.tickets.set(ticket, { sessionId, expiresAt, connectionId })
    let set = this.ticketsByConnection.get(connectionId)
    if (!set) {
      set = new Set()
      this.ticketsByConnection.set(connectionId, set)
    }
    set.add(ticket)
    this.currentTicketByKey.set(`${connectionId}\u0000${sessionId}`, ticket)
    return { ticket, expiresAt }
  }

  /**
   * 票据校验（HTTP 端点唯一消费口）。过期票惰性删除（Map 不随时间无界增长——
   * 过期票只在被再次访问时清理，其余随轮换/撤销/重启回收）。
   */
  validateTicket(ticket: string, sessionId: string): TicketValidation {
    const record = this.tickets.get(ticket)
    if (!record) return { ok: false, reason: 'invalid' }
    if (Date.now() > record.expiresAt) {
      this.removeTicket(ticket, record)
      return { ok: false, reason: 'expired' }
    }
    if (record.sessionId !== sessionId) return { ok: false, reason: 'cross_session' }
    return { ok: true }
  }

  /** WS 连接关闭撤销该连接全部票据（transport 的 onDisconnect 生命周期回调消费）。 */
  revokeConnection(connectionId: string): void {
    const set = this.ticketsByConnection.get(connectionId)
    if (!set) return
    for (const ticket of set) {
      const record = this.tickets.get(ticket)
      if (record) this.removeTicket(ticket, record)
    }
    this.ticketsByConnection.delete(connectionId)
  }

  /** 会话存在校验透传（HTTP 端点鉴权段消费；sid 已过 isPiSessionId）。 */
  hasSession(sessionId: string): boolean {
    return isPiSessionId(sessionId) && this.sessionExists(sessionId)
  }

  /**
   * 归属校验（端点唯一消费口）：解码拒绝注入形态 → canonical resolve → containment
   * → 目录形态映射 index.html → realpath 逃逸检测。树内不存在 → not_found；目录形态
   * 缺可服务 index.html → index_missing（两者 HTTP 404，端点区分可读文案）；越界/逃逸
   * → 其余 reason（HTTP 403，不回显目标路径）。
   *
   * 目录 → index.html 映射必须在 realpath 逃逸检测**之前**完成：映射改写后的最终服务
   * 路径与直连文件形态共用同一校验单点。映射若放在校验之后由端点追加，树内 symlink
   * <dir>/index.html 可借道穿透 realpath 逃逸检测（statWithin/readArtifact 直服改写
   * 路径，不重过校验）读到树外文件。
   */
  resolveOwnership(sessionId: string, encodedRel: string): OwnershipResolution {
    if (!isPiSessionId(sessionId)) return { ok: false, reason: 'bad_session_id' }
    const decoded = decodeArtifactRelPath(encodedRel)
    if (!decoded.ok) return { ok: false, reason: decoded.reason }
    const root = this.artifactsRoot(sessionId)
    // canonical resolve：消解 `.`/`..` 段（双重编码已被 decode 层剥开，这里兜住明文 `..`）。
    const resolved = resolve(root, decoded.decoded)
    if (!isUnderOrEqual(root, resolved)) return { ok: false, reason: 'out_of_tree' }
    // 目录形态目标：服务路径改写为 <resolved>/index.html（前置映射，理由见方法注释）。
    // 目标不存在（stat ENOENT）归 not_found，与 realpath 缺失同语义（HTTP 404）。
    let target = resolved
    let mappedIndex = false
    try {
      if (this.fsOps.statSync(resolved).isDirectory()) {
        target = resolve(resolved, 'index.html')
        mappedIndex = true
      }
    } catch {
      return { ok: false, reason: 'not_found' }
    }
    // realpath 逃逸检测：target 与 root 各自 realpath 后重新比对——target 自身或路径
    // 中任一中间段是 symlink 指向树外时，realpath 会落在树外而被拒。目标不存在时 ENOENT
    // 归 not_found / index_missing（404 可读错误文档），不与越界混同。
    let realRoot: string
    try {
      realRoot = this.fsOps.realpath(root)
    } catch {
      return { ok: false, reason: 'not_found' }
    }
    let realTarget: string
    try {
      realTarget = this.fsOps.realpath(target)
    } catch {
      return { ok: false, reason: mappedIndex ? 'index_missing' : 'not_found' }
    }
    if (!isUnderOrEqual(realRoot, realTarget)) {
      return { ok: false, reason: 'out_of_tree' }
    }
    // 映射候选必须落为常规文件（候选不存在已由 realpath ENOENT 承接；候选是目录/fifo
    // 等非常规形态 → index_missing，HTTP 404；大小上限预判 413 仍归端点 statWithin）。
    if (mappedIndex) {
      try {
        if (!this.fsOps.statSync(realTarget).isFile()) return { ok: false, reason: 'index_missing' }
      } catch {
        return { ok: false, reason: 'index_missing' }
      }
    }
    return { ok: true, absPath: realTarget }
  }

  /**
   * stat + 大小预判（413 判定在读之前——预判不截断）。目标不存在/非文件 → not_found。
   * 返回 isDirectory 供端点做 index.html 映射。
   */
  statWithin(sessionId: string, absPath: string): { ok: true; isDirectory: boolean; size: number } | { ok: false; reason: 'not_found' | 'too_large' } {
    let stat: ArtifactFsOps['statSync'] extends (p: string) => infer S ? S : never
    try {
      stat = this.fsOps.statSync(absPath)
    } catch {
      return { ok: false, reason: 'not_found' }
    }
    if (!stat.isFile() && !stat.isDirectory()) return { ok: false, reason: 'not_found' }
    if (stat.isFile() && stat.size > ARTIFACT_MAX_RESPONSE_BYTES) return { ok: false, reason: 'too_large' }
    return { ok: true, isDirectory: stat.isDirectory(), size: stat.size }
  }

  /** 读产物字节（归属校验 + 上限预判通过后；读失败 → null 由端点 500）。 */
  readArtifact(absPath: string): Buffer | null {
    try {
      const bytes = this.fsOps.readFileSync(absPath)
      if (bytes.byteLength > ARTIFACT_MAX_RESPONSE_BYTES) return null
      return bytes
    } catch {
      return null
    }
  }

  /** 测试与诊断口径：当前在册票据数。 */
  get size(): number {
    return this.tickets.size
  }

  /** 轮换：同（连接、session）的旧票从全部索引摘除。 */
  private revokeTicketByKey(connectionId: string, sessionId: string): void {
    const key = `${connectionId}\u0000${sessionId}`
    const previous = this.currentTicketByKey.get(key)
    if (previous === undefined) return
    const record = this.tickets.get(previous)
    this.currentTicketByKey.delete(key)
    if (record) this.removeTicket(previous, record)
  }

  /** 从三张索引表摘除单票（validate 过期清理与撤销/轮换共用）。 */
  private removeTicket(ticket: string, record: ArtifactTicketRecord): void {
    this.tickets.delete(ticket)
    const set = this.ticketsByConnection.get(record.connectionId)
    if (set) {
      set.delete(ticket)
      if (set.size === 0) this.ticketsByConnection.delete(record.connectionId)
    }
  }
}

/** 票据签发失败的结构化错误（handler 映射 sendError code；不携带路径细节）。 */
export class ArtifactTicketError extends Error {
  constructor(readonly code: 'invalid_session' | 'not_found', readonly sessionId: string) {
    super(code === 'invalid_session' ? 'invalid session id' : 'session not found')
    this.name = 'ArtifactTicketError'
  }
}
