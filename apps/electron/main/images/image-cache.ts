/**
 * toolResult 图片缓存生命周期（D6-⑨ / u7-memory-governance，main 侧）。
 *
 * 目录形态：`<dataDir>/ext-sessions/<sessionId>/image-cache/<sha256(data)>.<ext>`
 * （session 存储树域 3，路径推导 SSOT = shared paths.ts getImageCacheDir / getSessionStoreDir，
 * 穿越校验同款）。
 *
 * **纯缓存语义**：可随时丢弃、可幂等重建——
 * - 幂等写：文件名 = 内容 sha256，hash 命中（existsSync）跳过写直接返回 cached；
 * - LRU 驱逐（renderer 内存分区）永不调用本模块的删除 API——驱逐只释放内存，重进
 *   hydrate 重新编排时 hash 命中或从 base64 重建，磁盘层无感知；
 * - 三条文件系统级清理通道（判据全部在文件系统层，不依赖跨进程内存态）：
 *   ① session 删除：域 3 随 session 存储树整树软删（session-content-cascade
 *      trashSessionTree），本模块无删除级联调用（runtime 侧删除级联接线已随整树软删
 *      退役）；deleteSessionImageCache 为 main 侧保留形态、仅测试锚定；
 *   ② 启动孤儿扫描（scanOrphanImageCaches：遍历 session 存储树一级目录反解 sid，本域
 *      cache 子目录 mtime 超 30 天且 sessionId 在 pi sessions 目录无对应 session 文件 →
 *      判死删该域子目录——只删 image-cache/ 域目录，不触树内其他域；非合法 sessionId
 *      形态的一级目录一律跳过（D7 树内遍历规约，isPiSessionId 结构性拦截）；文件级判据
 *      天然覆盖 subagent 虚拟分区——subagent 历史同存于 sessions 目录）；
 *   ③ 全局软上限（enforceImageCacheGlobalCap：树内本域总 size 超 512MB 时**只清孤儿判死
 *      目录**，mtime 老→新——不做「未在场分区引用」判定，跨窗口在场集不可见问题构造性消失，
 *      活 session 文件永不命中清理）。
 *
 * **单 session size 帽（64MB）**：超帽停止为该 session 落盘新图（writeImagesNewestFirst
 * 按新→旧序处理、超帽即停，更旧图返回 quota-full 由 renderer 显示「图片缓存已满」占位，
 * 不阻断消息流）。
 *
 * 实现形态：全部 sync fs（对齐 renderer-log-handler 先例——低频通道的同步写代价可忽略，
 * 换来无并发编排复杂度）；目录/路径参数显式注入（dataDir/sessionsDir 可选参，缺省经
 * shared paths 动态推导，测试注入 tmpdir——仓规测试红线：禁触碰真实 ~/.taiji）。
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, basename, dirname } from 'node:path'
import { getPiSessionsDir, getImageCacheDir, getSessionStoreDir, isPiSessionId } from '@taiji/shared/paths'
import type { ImageCacheWriteImage, ImageCacheWriteImageResult, ImageCacheWriteResult } from '@taiji/shared'

/** 字节/时间换算常量（帽值语义单位为 MB、孤儿龄语义单位为天，字面量收敛在此）。 */
const BYTES_PER_KB = 1024
const BYTES_PER_MB = BYTES_PER_KB * BYTES_PER_KB
const MS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
const MS_PER_DAY = HOURS_PER_DAY * MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MS_PER_SECOND

/** 单 session 帽（MB）：设计 D6-⑨ v5 硬帽封顶；越限停落盘显式占位非静默。 */
const SESSION_CACHE_MAX_MB = 64
/** 全局软上限（MB）：超限只清孤儿判死目录，mtime 老→新。 */
const GLOBAL_SOFT_CAP_MB = 512
/** 孤儿目录龄阈值（天）：mtime 判定，活跃 session 目录 mtime 持续刷新。 */
const ORPHAN_AGE_DAYS = 30

/** 原子写 tmp 名随机后缀：base36 表示，去 "0." 前缀取 8 字符。 */
const TMP_RANDOM_RADIX = 36
const TMP_RANDOM_SLICE_START = 2
const TMP_RANDOM_SLICE_END = 10

/** 单 session 图片缓存 size 帽：64MB。 */
export const IMAGE_CACHE_SESSION_MAX_BYTES = SESSION_CACHE_MAX_MB * BYTES_PER_MB

/** 全局软上限：512MB。 */
export const IMAGE_CACHE_GLOBAL_SOFT_CAP_BYTES = GLOBAL_SOFT_CAP_MB * BYTES_PER_MB

/** 孤儿扫描目录龄阈值：30 天。 */
export const IMAGE_CACHE_ORPHAN_AGE_MS = ORPHAN_AGE_DAYS * MS_PER_DAY

/** mimeType → 文件扩展名映射（缺省 .png 对齐设计字面形态）。 */
const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
}

/** 本模块全部 fs 动作的参数侧（测试注入 tmpdir；生产缺省动态推导）。 */
export interface ImageCacheDirs {
  /** 数据根目录（缺省 getDataDir()） */
  dataDir?: string
  /** pi sessions 目录（孤儿判据反查用；缺省 getPiSessionsDir = `<dataDir>/agent/sessions`（方案 B 新布局），shared paths SSOT） */
  sessionsDir?: string
}

/**
 * 单图定位（无副作用）：payload 校验 + hash/路径计算 + 探测已落盘（hash 命中）。
 * 写动作（mkdir/原子写）留在 writeImagesNewestFirst 的判帽之后——帽判定只作用于
 * 未命中图（U4：cached 不耗新额度），定位阶段不留任何盘上痕迹（超帽图连空目录都不建）。
 */
/**
 * 缓存文件原子写（remote-host-parity F20/E16）：同目录 tmp 文件 + rename 覆盖——读方
 * （local-file 协议 img 加载）只见旧内容或完整新内容，永不见半文件（writeFileSync 直写
 * 在进程中断/并发写下会产生半文件，且旧实现 existsSync 命中即当 cached，半文件被永久
 * 复用）。tmp 名带进程号 + 随机量（同帧同名并发写不互踩）；失败时清理 tmp 残留并上抛
 * （调用方把单图失败降级 invalid，不阻断批内其他图）。
 */
function writeCacheFileAtomic(filePath: string, bytes: Buffer): void {
  const tmpPath = `${filePath}.${process.pid}-${Math.random().toString(TMP_RANDOM_RADIX).slice(TMP_RANDOM_SLICE_START, TMP_RANDOM_SLICE_END)}.tmp`
  try {
    writeFileSync(tmpPath, bytes)
    renameSync(tmpPath, filePath)
  } catch (e) {
    try {
      rmSync(tmpPath, { force: true })
    } catch (cleanupError) {
      // 清理失败不掩盖原始写入错误（上抛的 e 是主因）——仅留痕降级。
      console.warn('[image-cache] failed to remove tmp file after write error:', cleanupError)
    }
    throw e
  }
}

/** payload 校验（运行时防御，IPC 侧值不可信）：data 非空字符串 + mimeType 为字符串（畸形 → invalid，调用方降级丢弃）。 */
function isValidImagePayload(image: ImageCacheWriteImage): boolean {
  return typeof image.data === 'string' && image.data !== '' && typeof image.mimeType === 'string'
}

/**
 * 非常规形态判定（F-05-2）：缓存分区可被本机任意进程置入同名非常规文件（FIFO/socket/device）——
 * readFileSync 的 open 对 FIFO 永久阻塞，而本链在 main 进程 IPC handler 内同步执行
 * （阻塞的是整个 Electron main，非单请求）。lstatSync 不 follow 不 open 目标本体
 * （对 FIFO 无害）；lstat 失败（探测与校验间隙被删等竞态）→ 视同非常规，走删后重拉
 * （unlink 对 FIFO 有效）。
 */
function isRegularCacheFile(filePath: string): boolean {
  try {
    return lstatSync(filePath).isFile()
  } catch {
    return false
  }
}

/**
 * 显示前校验（remote-host-parity F20/R13）：文件名哈希只锚定「期望内容」，盘上文件
 * 可能被并发写中断/外部进程截断/磁盘损坏——existsSync 命中不再无条件当 cached
 * （现状缺陷：半写文件被当有效缓存永久复用）。内容 sha256 一致 → 盘上字节数（cached 命中）；
 * 不符 / 读哈希失败（权限/IO 异常）→ null（按坏缓存处置，不静默复用未知内容）。
 */
function verifiedCacheSize(filePath: string, expectedHash: string): number | null {
  try {
    const actualHash = createHash('sha256').update(readFileSync(filePath)).digest('hex')
    if (actualHash !== expectedHash) return null
    return statSync(filePath).size
  } catch {
    return null
  }
}

/**
 * 已落盘缓存探测（locateImageCacheTarget 的 cached 判定段，无副作用）：常规文件 +
 * 内容 sha256 一致 → 盘上字节数；其余形态（非常规文件 / 内容不符 / 读异常 / 探测间隙
 * 被删）→ null（调用方删后按未命中重拉）。
 */
function probeExistingCacheBytes(filePath: string, expectedHash: string): number | null {
  if (!isRegularCacheFile(filePath)) return null
  return verifiedCacheSize(filePath, expectedHash)
}

function locateImageCacheTarget(
  sessionId: string,
  image: ImageCacheWriteImage,
  dirs: ImageCacheDirs,
): { status: 'invalid' } | { filePath: string; existingBytes: number | null; incomingBytes: number } {
  if (!isValidImagePayload(image)) {
    return { status: 'invalid' }
  }
  // getImageCacheDir 内含 sessionId 穿越校验（throw）——异常向上传播为 invoke rejection，
  // IPC 壳层兜底 catch（防畸形 sessionId 写到任意位置）。
  const hash = createHash('sha256').update(image.data).digest('hex')
  const ext = MIME_EXTENSIONS[image.mimeType] ?? '.png'
  const filePath = join(getImageCacheDir(sessionId, dirs.dataDir), hash + ext)
  const expectedBytes = Buffer.from(image.data, 'base64')
  const expectedHash = createHash('sha256').update(expectedBytes).digest('hex')
  if (existsSync(filePath)) {
    const cachedBytes = probeExistingCacheBytes(filePath, expectedHash)
    if (cachedBytes !== null) {
      // 已落盘且内容一致（幂等命中）：cached 字节数 = 盘上真实字节，零新额度消耗
      return { filePath, existingBytes: cachedBytes, incomingBytes: 0 }
    }
    // 坏缓存统一出口（非常规形态 / 内容不符 / 读异常同一处置）：删后重拉——
    // writeImagesNewestFirst 对该图重新走原子写路径，无半文件可见。
    rmSync(filePath, { force: true })
  }
  return { filePath, existingBytes: null, incomingBytes: expectedBytes.byteLength }
}

/** 统计目录总字节数（文件数有限，sync 遍历；目录不存在 → 0）。 */
function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  for (const name of readdirSync(dir)) {
    const st = statSync(join(dir, name))
    if (st.isFile()) total += st.size
  }
  return total
}

/** 单 session 目录 size（帽判定 + 软上限清后复核共用）。 */
export function sessionImageCacheBytes(sessionId: string, dirs: ImageCacheDirs = {}): number {
  return dirBytes(getImageCacheDir(sessionId, dirs.dataDir))
}

/**
 * 按给定数组序落盘一批图片（数组序 = 落盘序）：逐图先探测 hash 存在性，**cached 零新
 * 额度消耗**（不重复记账、不受帽预检拦截）；未命中图按剩余额度判帽，超帽即停（本图与
 * 后续全部 quota-full，盘上无文件）。
 *
 * **顺序契约（设计 D6-⑨ v8 显式声明）**：调用方（core 编排层 persistImagesNewestFirst）
 * 传新→旧序——帽满时最新图已落盘、更旧图占位（「最新内容优先可见」）。live 单图传单
 * 元素数组（剩余额度内即写）。
 *
 * **cached 先于判帽（U4 从根源修复）**：64MB 满帽 session 重开/重放时已落盘图全部 hash 命中 →
 * 零占位；帽判定只作用于真正要写的新图。曾因帽预检先于 hash 探测，满帽 session 重开把
 * 已落盘图误判 quota-full 致 renderer 重启后重图误占位。
 */
export function writeImagesNewestFirst(
  sessionId: string,
  images: ImageCacheWriteImage[],
  dirs: ImageCacheDirs = {},
  maxBytes: number = IMAGE_CACHE_SESSION_MAX_BYTES,
): ImageCacheWriteResult {
  const results: ImageCacheWriteImageResult[] = []
  let used = sessionImageCacheBytes(sessionId, dirs)
  let quotaFull = false
  for (const image of images) {
    if (quotaFull) {
      results.push({ status: 'quota-full' })
      continue
    }
    const located = locateImageCacheTarget(sessionId, image, dirs)
    if ('status' in located) {
      results.push({ status: 'invalid' })
      continue
    }
    if (located.existingBytes !== null) {
      // 已落盘图：零新额度消耗，不重复计入 used（cached 幂等命中）
      results.push({ status: 'cached', path: located.filePath, bytes: located.existingBytes })
      continue
    }
    // 未命中图判帽：新图字节超剩余额度 → 停（本图与后续全部 quota-full——超帽即停语义）
    if (used + located.incomingBytes > maxBytes) {
      quotaFull = true
      results.push({ status: 'quota-full' })
      continue
    }
    const sessionDir = dirname(located.filePath)
    if (!existsSync(sessionDir)) mkdirSync(sessionDir, { recursive: true })
    writeCacheFileAtomic(located.filePath, Buffer.from(image.data, 'base64'))
    used += located.incomingBytes
    results.push({ status: 'written', path: located.filePath, bytes: located.incomingBytes })
  }
  return { results, quotaFull }
}

/**
 * main 侧删除 API（保留形态，仅测试锚定）：删该 session 的 cache 子目录（幂等，
 * 不存在 = no-op）。生产删除链该段已退役——域 3 随整树软删（见文件头清理通道①）。
 */
export function deleteSessionImageCache(sessionId: string, dirs: ImageCacheDirs = {}): void {
  rmSync(getImageCacheDir(sessionId, dirs.dataDir), { recursive: true, force: true })
}

/**
 * session 文件名 → sessionId（**文件名形态实测锚点**：本机 `~/.taiji/pi/sessions/`
 * 取样 `2026-09-02T14-40-39-107Z_01a06290-9ac3-7d46-90f6-39a86248025e.jsonl` 等（取样时
 * 旧布局 pi/sessions，现布局 agent/sessions，文件名形态两布局一致）——pi 以
 * `<ISO时间戳>_<uuid>.jsonl` 命名，uuid 段 === 首行 header 的 id 字段（纯 uuid，与
 * runtime 扫描链 scanSessionMeta / external-scan 按内容解析的 sessionId 同值）；
 * sidecar 是 `<同前缀>.jsonl.<suffix>`）。
 *
 * 解析 = 先剥 `.jsonl` 及其后 sidecar 后缀，再取末段 `_` 后的 uuid（用 lastIndexOf 而非
 * split[1]，防未来文件名前缀引入更多 `_`）；无 `_` 的名字（防御未知形态）回退剥后缀全名。
 */
function sessionFileIdFromName(fileName: string): string {
  const main = fileName.replace(/\.jsonl.*$/, '')
  const underscore = main.lastIndexOf('_')
  return underscore === -1 ? main : main.slice(underscore + 1)
}

/**
 * 会话文件名是否属于目录名 dirName（含解析失配的保守匹配；main 不 import runtime，
 * 纯本地判定）。
 *
 * 主通道 = `sessionFileIdFromName` 解析值精确相等；失配通道 = 真 sid 可能含 `_`（解析
 * 只取末段），按「首个 `_` 后全串」再比一次——命中即保护（宁可漏清不可误删）。
 */
function sessionFileNameMatchesDir(fileName: string, dirName: string): boolean {
  if (sessionFileIdFromName(fileName) === dirName) return true
  const stem = fileName.replace(/\.jsonl.*$/, '')
  const first = stem.indexOf('_')
  return first !== -1 && stem.slice(first + 1) === dirName
}

/**
 * sessions 树枚举/条目探测失败（readdir / statSync）是否按「会话文件可能存在」保守保护：
 * ENOENT = 目录未建立（pi 延迟写入窗口下合法
 * 不存在）或枚举后条目已被并发删除（合法窗口）；其他错误码（EACCES 等）= 枚举侧未知
 * → 保守保护并 console.warn 出声（静默保护会让枚举故障不可见）。
 */
function readdirFailureMeansSessionFileMayExist(dir: string, err: unknown): boolean {
  if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false
  console.warn(
    `[images] image cache: 会话树枚举失败（按「可能存在会话文件」保守保护，本拍不清）: ${dir}`,
    err,
  )
  return true
}

/**
 * 孤儿判据（文件系统级）：cache 目录名（sessionId，纯 uuid = header id）在 pi sessions
 * 目录无对应 session 文件 → 判死。判据只看文件存在性——subagent 虚拟分区历史同存于
 * sessions 目录，天然覆盖。
 *
 * 枚举深度 = 生产布局两层（`sessions/<encodeCwd>/<ISO>_<uuid>.jsonl`，pi 按 cwd 自动
 * 分子目录，shared paths.ts 目录树注释；曾按单层扫描，encodeCwd 目录名不含 `.jsonl`
 * 致判据恒「孤儿」，2026-10-11 失配修正）。第一层平铺文件兼容检查保留（只增保守不增
 * 激进）；任一层枚举失败按「可能存在会话文件」保守放行，不判死。
 */
function isOrphanSessionDir(sessionDirName: string, dirs: ImageCacheDirs): boolean {
  // 缺省 `<dataDir>/agent/sessions`（方案 B 新布局，shared paths getPiSessionsDir SSOT
  // ——与 runtime pi-paths.ts getSessionsDir 同构推导；main 不 import runtime，包边界。
  // 曾手拼错层致判据恒空，U1 修正）。
  const sessionsDir = dirs.sessionsDir ?? getPiSessionsDir(dirs.dataDir)
  let top: string[]
  try {
    top = readdirSync(sessionsDir)
  } catch (e) {
    // 根层不可枚举 → 保守放行不判死（非 ENOENT 时出声）
    readdirFailureMeansSessionFileMayExist(sessionsDir, e)
    return false
  }
  for (const entry of top) {
    const full = join(sessionsDir, entry)
    let st
    try {
      st = statSync(full)
    } catch (e) {
      // 条目探测失败与 readdir 失败同口径：ENOENT = 枚举后条目被并发删除的合法窗口
      // → 跳过该条目；其他错误码（EACCES 等）= 状态未知 → 保守放行不判死并出声
      if (readdirFailureMeansSessionFileMayExist(full, e)) return false
      continue
    }
    if (st.isFile()) {
      // 平铺形态兼容（旧数据可能的形态；现役布局文件在第二层）
      if (sessionFileNameMatchesDir(entry, sessionDirName)) return false
      continue
    }
    if (!st.isDirectory()) continue
    let files: string[]
    try {
      files = readdirSync(full)
    } catch (e) {
      // encodeCwd 层枚举失败：ENOENT 跳过该目录；其他错误码保守放行不判死
      if (readdirFailureMeansSessionFileMayExist(full, e)) return false
      continue
    }
    // session 文件名形态 `<ISO时间戳>_<uuid>.jsonl`（sidecar `<同前缀>.jsonl.<suffix>`），
    // sessionId = 末段 `_` 后 uuid 段——曾按 `f.startsWith(sessionDirName + '.')` 前缀
    // 比对，与真实命名恒 false 致判据失明（U2 修正）。
    for (const f of files) {
      if (sessionFileNameMatchesDir(f, sessionDirName)) return false
    }
  }
  return true
}

/** 孤儿扫描结果（A9③ 实证记录用；removed = 被清目录的 sessionId）。 */
export interface OrphanScanResult {
  scanned: number
  removed: string[]
}

/**
 * 启动孤儿扫描：遍历 session 存储树一级目录（`<root>/<sessionId>/`）反解 sid——非合法
 * sessionId 形态的一级目录一律跳过（D7 树内遍历规约，isPiSessionId 结构性拦截，防未来
 * 手放的非会话目录被误清）；对本域 cache 子目录 mtime 超 30 天且孤儿判死的 sid，rm 其
 * `<root>/<sid>/image-cache/` **域子目录**（树内其他域与 sid 分区壳不触——整树回收归
 * session 删除编排）。mtime 阈值在前（廉价 stat），sessions 目录列举在后（每判死目录
 * 一次 readdir）——活 session 目录零 sessions 扫描成本。
 */
export function scanOrphanImageCaches(dirs: ImageCacheDirs = {}, now: number = Date.now()): OrphanScanResult {
  const storeDir = getSessionStoreDir(dirs.dataDir)
  const result: OrphanScanResult = { scanned: 0, removed: [] }
  if (!existsSync(storeDir)) return result
  for (const name of readdirSync(storeDir)) {
    if (!isPiSessionId(name)) continue // D7 树内遍历规约：非 sid 形态目录不属任何会话分区
    const cacheDir = getImageCacheDir(name, dirs.dataDir)
    if (!existsSync(cacheDir)) continue // 该会话无图片缓存分区：无清理对象
    result.scanned++
    let mtime: number
    try {
      mtime = statSync(cacheDir).mtimeMs
    } catch {
      continue
    }
    if (now - mtime < IMAGE_CACHE_ORPHAN_AGE_MS) continue
    if (!isOrphanSessionDir(name, dirs)) continue
    try {
      rmSync(cacheDir, { recursive: true, force: true })
      result.removed.push(name)
    } catch { void 0 } // best-effort：单目录删除失败不中断扫描（下轮启动重试）
  }
  return result
}

/** 全局软上限清理结果。 */
export interface SoftCapResult {
  totalBytes: number
  overCap: boolean
  removed: string[]
}

/**
 * 全局软上限（512MB）：遍历 session 存储树一级合法 sid 分区，统计树内本域
 * （各 `<root>/<sid>/image-cache/`）总 size；超限时**只清孤儿判死目录**，mtime 老→新，
 * 直到回落帽下。活 session 目录永不命中清理（孤儿判据豁免）——设计 v5 裁决：任何进程级
 * 「在场集」都有跨窗口不可见问题，收敛到 session 级判死后判据全在文件系统层。
 */
export function enforceImageCacheGlobalCap(
  dirs: ImageCacheDirs = {},
  softCapBytes: number = IMAGE_CACHE_GLOBAL_SOFT_CAP_BYTES,
): SoftCapResult {
  const storeDir = getSessionStoreDir(dirs.dataDir)
  const result: SoftCapResult = { totalBytes: 0, overCap: false, removed: [] }
  if (!existsSync(storeDir)) return result

  interface Entry { name: string; bytes: number; mtime: number }
  const entries: Entry[] = []
  let total = 0
  for (const name of readdirSync(storeDir)) {
    if (!isPiSessionId(name)) continue // D7 树内遍历规约：非 sid 形态目录不属任何会话分区
    const cacheDir = getImageCacheDir(name, dirs.dataDir)
    try {
      const st = statSync(cacheDir)
      if (!st.isDirectory()) continue
      const bytes = dirBytes(cacheDir)
      entries.push({ name, bytes, mtime: st.mtimeMs })
      total += bytes
    } catch {
      continue // 该会话无本域分区（ENOENT）或探测失败：不计入
    }
  }
  result.totalBytes = total
  if (total <= softCapBytes) return result
  result.overCap = true

  let cur = total
  // 只对孤儿判死目录动手，mtime 老→新
  const orphans = entries
    .filter((e) => isOrphanSessionDir(e.name, dirs))
    .sort((a, b) => a.mtime - b.mtime)
  for (const e of orphans) {
    if (cur <= softCapBytes) break
    try {
      rmSync(getImageCacheDir(e.name, dirs.dataDir), { recursive: true, force: true })
      cur -= e.bytes
      result.removed.push(e.name)
    } catch { void 0 } // best-effort 同上
  }
  return result
}

/**
 * 启动清扫（孤儿扫描 + 软上限，一次调用）：main 侧注册 IPC handler 时同步执行
 * （模块加载期、app ready 前 = 启动扫描语义；全部异常消化，清理故障不阻塞启动）。
 */
export function runImageCacheStartupSweep(dirs: ImageCacheDirs = {}): void {
  try {
    scanOrphanImageCaches(dirs)
    enforceImageCacheGlobalCap(dirs)
  } catch { void 0 } // 清理通道故障静默（下轮启动重试；写入路径不受影响）
}

/**
 * 从 session 文件路径派生 sessionId（main 侧保留形态，仅测试锚定——原 runtime
 * 删除链接线随整树软删退役；测试经它锁定派生形态）。
 *
 * 真实文件名形态 `<ISO时间戳>_<uuid>.jsonl`（sidecar `<同前缀>.jsonl.<suffix>`），
 * sessionId = 末段 `_` 后的 uuid 段（=== 首行 header id，即 renderer 写 cache 目录所用
 * 的纯 uuid——曾按「剥 `.jsonl` 后全名」派生出 `<ts>_<uuid>`，与 cache 目录名永不相等
 * 致级联删除 rmSync no-op，U3 修正；形态实测锚点见 sessionFileIdFromName）。
 */
export function sessionIdFromSessionFilePath(filePath: string): string {
  return sessionFileIdFromName(basename(filePath))
}
