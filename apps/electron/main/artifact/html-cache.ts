/**
 * 客户端 html 预览缓存写盘与归属校验（remote-host-parity E9/F11/F20）。
 *
 * 桌面缓存拉取链路的落盘执行方 = main 进程（renderer 是浏览器环境无 fs）：renderer 经
 * WS `file.readBinary` 拉产物字节后，经 IPC `artifact:cache-put` 委托本模块写入
 * `<client dataDir>/ext-sessions/<sessionId>/html-cache/<artifacts-rel-path>`（session
 * 存储树 html-cache 域，路径推导 SSOT = shared paths `getSessionHtmlCacheDir`）。
 *
 * 纯缓存语义：可随时丢弃、可幂等重建（缓存损坏/格式变更 = 整目录丢弃重拉一次，无迁移
 * 脚本）；删会话随整树回收（ADR-0141），零新清理机制。
 *
 * 归属校验（与 runtime artifact-service 同构语义，本体独立——main 不 import runtime）：
 * relPath 明文相对路径 → 拒绝绝对形态/NUL/反斜杠 → canonical resolve 消解 `.`/`..` →
 * containment（必须落在该会话 html-cache 根内）→ realpath 逃逸检测（缓存树内 symlink
 * 指向树外即拒，写路径永不 follow 树外 symlink）。
 *
 * 原子性（F20）：同目录 tmp 文件 + renameSync——写中断/并发写无半文件可见；tmp 残留
 * 随下次同名写覆盖或整树回收，无独立清扫。
 */
import * as fs from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep, basename } from 'node:path'

import { FILE_READ_BINARY_MAX_BYTES } from '@taiji/shared'
import { getSessionHtmlCacheDir, isPiSessionId } from '@taiji/shared/paths'

/** html-cache 域文件 IO seam（单测注入 fake；生产缺省 node:fs）。 */
export interface HtmlCacheFsOps { // oe-exempt:20261216:framework:文件 IO 注入 seam（artifact-service ArtifactFsOps 同款形态）
  mkdirSync(path: string, opts: { recursive: boolean }): void
  writeFileSync(path: string, data: Buffer): void
  renameSync(from: string, to: string): void
  realpathSync(path: string): string
}

export const NODE_FS_OPS: HtmlCacheFsOps = {
  mkdirSync: (path, opts) => fs.mkdirSync(path, opts),
  writeFileSync: (path, data) => fs.writeFileSync(path, data),
  renameSync: (from, to) => fs.renameSync(from, to),
  realpathSync: (path) => fs.realpathSync(path),
}

/** 归属校验失败原因（IPC/端点两侧统一信封）。 */
export type HtmlCacheInvalidReason = 'invalid_session' | 'invalid_path'

/**
 * relPath 形态防御（不含归属树判定）：非空字符串 + 非绝对形态 + 无 NUL/反斜杠。
 * 绝对形态（resolve 会丢弃 root 直接返回 abs，containment 形同虚设）；反斜杠——
 * rel 来自 artifactsRelPathOf——已归一为 `/` 分隔，出现 `\\` 即形态不符。
 */
function isWellFormedRelPath(relPath: string): boolean {
  if (typeof relPath !== 'string' || relPath.length === 0) return false
  return !(isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || relPath.includes('\\') || relPath.includes('\u0000'))
}

/** 词法 containment（sep 边界防前缀混淆——`html-cache-x` 不是 `html-cache` 树内）。 */
function isLexicallyContained(root: string, resolved: string): boolean {
  return resolved === root || resolved.startsWith(root + sep)
}

/**
 * realpath 逃逸检测：resolved 可能尚未存在（写路径先于文件创建），直接 realpath 整条
 * 会因尾段 ENOENT 而失效——对「最深的已存在祖先」realpath 后重拼剩余段比对，symlink
 * 中间段指向树外即拒（部分存在路径同样生效）。全链不存在（全新写路径）→ 词法
 * containment 已兜，不误拒；域根尚不存在（首个产物写入前）同理。返回 true = 逃逸。
 */
function realpathEscapesRoot(root: string, resolved: string, fsOps: HtmlCacheFsOps): boolean {
  let realRoot: string
  try {
    realRoot = fsOps.realpathSync(root)
  } catch {
    // 域根尚不存在（首个产物写入前）：无已有 symlink 段可逃逸，词法 containment 已兜
    return false
  }
  let probe = resolved
  let suffix = ''
  for (;;) {
    let real: string
    try {
      real = fsOps.realpathSync(probe)
    } catch {
      // probe 不存在：上移一层继续探（尾段 → 中间段逐层）
      const parent = dirname(probe)
      if (parent === probe) return false
      suffix = suffix === '' ? basename(probe) : join(basename(probe), suffix)
      probe = parent
      continue
    }
    const realResolved = suffix === '' ? real : join(real, suffix)
    if (realResolved !== realRoot && !realResolved.startsWith(realRoot + sep)) {
      return true
    }
    return false
  }
}

/**
 * relPath 归属校验（写路径与 loopback 端点共用的单点）。
 *
 * 返回 ok=true 时 absPath 是 html-cache 树内 canonical 路径（目标不必存在——写路径先于
 * 文件创建调用）；ok=false 时 reason 供 IPC 信封 / 端点 403 判定，不回显目标路径。
 */
export function resolveHtmlCachePath(
  sessionId: string,
  relPath: string,
  dataDir?: string,
  fsOps: HtmlCacheFsOps = NODE_FS_OPS,
): { ok: true; absPath: string } | { ok: false; reason: HtmlCacheInvalidReason } {
  if (!isPiSessionId(sessionId)) return { ok: false, reason: 'invalid_session' }
  if (!isWellFormedRelPath(relPath)) return { ok: false, reason: 'invalid_path' }
  const root = getSessionHtmlCacheDir(sessionId, dataDir)
  // canonical resolve：消解 `.`/`..` 段后 containment（sep 边界防前缀混淆——`html-cache-x`
  // 不是 `html-cache` 树内）。
  const resolved = resolve(root, relPath)
  if (!isLexicallyContained(root, resolved)) return { ok: false, reason: 'invalid_path' }
  // realpath 逃逸检测（「最深已存在祖先 realpath + 后缀重拼」形态搬移至独立 helper，
  // 校验链判定顺序不变：sid → rel 形态 → 词法 containment → realpath 逃逸）。
  if (realpathEscapesRoot(root, resolved, fsOps)) return { ok: false, reason: 'invalid_path' }
  return { ok: true, absPath: resolved }
}

/**
 * 原子写缓存条目（tmp + rename）。bytes 已是解码后产物字节；大小上限（WS readBinary
 * 的 FILE_READ_BINARY_MAX_BYTES）由调用方先判——本函数只负责落盘原子性。
 */
export function writeHtmlCacheEntry(
  sessionId: string,
  relPath: string,
  bytes: Buffer,
  dataDir?: string,
  fsOps: HtmlCacheFsOps = NODE_FS_OPS,
): { ok: true; path: string } | { ok: false; reason: HtmlCacheInvalidReason | 'write_failed' } {
  const ownership = resolveHtmlCachePath(sessionId, relPath, dataDir, fsOps)
  if (!ownership.ok) return ownership
  try {
    // 域根与 rel 的多级父目录一次建齐（嵌套子路径直接落盘）
    fsOps.mkdirSync(dirname(ownership.absPath), { recursive: true })
    // 同目录 tmp：跨卷 rename 会退化为 copy（非原子），同目录保证原子语义；pid + 随机
    // 后缀防并发写互踩。
    const tmpPath = `${ownership.absPath}.${process.pid}-${TMP_RANDOM_SUFFIX()}.tmp`
    fsOps.writeFileSync(tmpPath, bytes)
    fsOps.renameSync(tmpPath, ownership.absPath)
    return { ok: true, path: ownership.absPath }
  } catch {
    return { ok: false, reason: 'write_failed' }
  }
}

/** tmp 后缀随机段（36 进制 8 字符；粒度足以防并发写互踩，幂等重写覆盖旧 tmp）。 */
function TMP_RANDOM_SUFFIX(): string {
  return Math.random().toString(RADIX_FOR_TMP).slice(TMP_SUFFIX_OFFSET, TMP_SUFFIX_OFFSET + TMP_SUFFIX_CHARS)
}

const RADIX_FOR_TMP = 36
const TMP_SUFFIX_CHARS = 8
/** toString(radix) 结果前缀 "0." 占 2 字符，随机段从偏移 2 开始。 */
const TMP_SUFFIX_OFFSET = 2

/** cache-put 字节上限判定（renderer 拉取通道 FILE_READ_BINARY_MAX_BYTES 的 main 侧再校验）。 */
export function isHtmlCacheBytesWithinLimit(bytes: Buffer): boolean {
  return bytes.length <= FILE_READ_BINARY_MAX_BYTES
}
