import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { open, rename, unlink, writeFile } from 'node:fs/promises'

/**
 * 递归建目录（幂等）：单点替代散落各处的 `mkdirSync(dir, { recursive: true })` 与
 * `if (!existsSync(dir)) mkdirSync(...)` 冗余守卫（recursive 本身对已存在目录 no-op，
 * 前置 existsSync 只会引入 TOCTOU 形态）。
 *
 * mode 语义同 mkdirSync：只作用于新建的末级目录且受进程 umask 过滤；存量目录不变
 * （需要强制收敛权限的调用方在之后自行 chmod，如 subagent-control 的 0700 目录）。
 */
export interface EnsureDirOptions {
  mode?: number
}

export function ensureDir(dir: string, opts?: EnsureDirOptions): void {
  if (opts?.mode === undefined) {
    mkdirSync(dir, { recursive: true })
    return
  }
  mkdirSync(dir, { recursive: true, mode: opts.mode })
}

/**
 * Atomic file write (sync): write to a temp file first, then rename.
 * Prevents corrupt data if the process crashes mid-write.
 *
 * 归属：跨层共享叶子层 utils/（ADR 0004）。renameSync 在 POSIX/NTFS 上都是原子操作，
 * 被 infra（pi-provider-store/agent-crud/session-file-utils）和 services（config-service）共用，
 * 无业务语义，故放在所有业务层之下的 utils 而非任一业务层。
 *
 * tmp 失败清理（RT-3#9）：写/改名为目标路径失败时删除刚建的 tmp 再原样上抛——
 * rename 失败留 tmp 是永久垃圾（`.tmp_*` 不在任何回收家族内），且重试调用方拿到的
 * 错误语义不变。清理自身失败（极端：目录权限突变）只残留一个 tmp，吞掉不掩盖原错误。
 *
 * 默认 tmp 名含 pid+进程内序号（RT-3#9）：无 uniqueSuffix 时不再用固定 `.tmp`——
 * 多进程对同一 filePath 并发写时固定名互相踩踏（A 的 rename 携带 B 的半截内容）。
 * `.jsonl.tmp_<pid>_<seq>` 不以 `.jsonl` 结尾，session scanner 的后缀过滤天然排除。
 */

/** 进程内 tmp 序号：与 pid 组合保证同进程多次写、跨进程并发写的 tmp 名互不碰撞。 */
let tmpSeq = 0
function nextTmpSuffix(): string {
  tmpSeq = (tmpSeq + 1) % Number.MAX_SAFE_INTEGER
  return `${process.pid}-${tmpSeq}`
}

/**
 * atomicWrite / atomicWriteAsync 的扩展选项（缺省行为与旧位置参数完全一致）。
 */
export interface AtomicWriteOptions {
  /** tmp 文件名区分符（等价旧位置参数 uniqueSuffix）：tmp = `${filePath}.tmp_${uniqueSuffix}`。 */
  uniqueSuffix?: string
  /**
   * 固定 tmp 后缀：tmp = `${filePath}${fixedTmpSuffix}`（如 '.tmp'）。给「读侧/清扫契约
   * 依赖固定 tmp 名」的调用方（archive C-data-11 的 `*.tmp` 清收族、turn-index 的
   * `turns.json.tmp`、attachment/runtime-checkpoint/quota-cache 的 `.tmp` 等）用：
   * 原子写工具化与固定 tmp 名契约并存，不再各自手写 tmp+rename。与 uniqueSuffix 互斥
   * （fixedTmpSuffix 优先）。
   */
  fixedTmpSuffix?: string
  /**
   * 目标文件权限（如带明文凭据的落盘方传 0o600）。在创建 tmp 时一次性生效（无「先
   * 0644 落盘再补 chmod」的权限竞态窗口），rename 后目标继承该 tmp 权限。
   */
  mode?: number
  /** 写后 fsync 再 rename（凭据 / pid 文件等要求 rename 前内容已落盘的调用方）。 */
  fsync?: boolean
  /** 以 `wx` 独占创建 tmp：同 tmp 名已存在时失败而不是覆盖（并发写方互撞提前暴露）。 */
  exclusive?: boolean
  /**
   * rename 失败时先 unlink 目标再重试一次 rename（Windows 目标已存在时 renameSync 抛
   * EPERM/ENOTEMPTY 的兼容语义；attachment-store 原实现无条件重试，保持不变）。
   */
  retryRenameAfterUnlink?: boolean
  /** rename 后再 chmod 目标一次（兜底：权限位不依赖 rename 保留 tmp inode mode 的实现细节）。 */
  enforceModeAfterRename?: boolean
}

function resolveOptions(third?: string | AtomicWriteOptions, mode?: number): AtomicWriteOptions {
  if (typeof third === 'string') return mode === undefined ? { uniqueSuffix: third } : { uniqueSuffix: third, mode }
  if (third === undefined) return mode === undefined ? {} : { mode }
  if (mode !== undefined && third.mode === undefined) return { ...third, mode }
  return third
}

function tmpPathFor(filePath: string, opts: AtomicWriteOptions): string {
  if (opts.fixedTmpSuffix !== undefined) return `${filePath}${opts.fixedTmpSuffix}`
  return `${filePath}.tmp_${opts.uniqueSuffix ?? nextTmpSuffix()}`
}

function writeTmpSync(tmpPath: string, data: string | Buffer, opts: AtomicWriteOptions): void {
  if (opts.fsync === true || opts.exclusive === true) {
    const fd = openSync(tmpPath, opts.exclusive === true ? 'wx' : 'w', opts.mode)
    try {
      if (typeof data === 'string') writeFileSync(fd, data, 'utf-8')
      else writeFileSync(fd, data)
      if (opts.fsync === true) fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    return
  }
  writeFileSync(tmpPath, data, opts.mode === undefined ? 'utf-8' : { encoding: 'utf-8', mode: opts.mode })
}

function renameWithRetrySync(tmpPath: string, filePath: string, retryAfterUnlink: boolean | undefined): void {
  try {
    renameSync(tmpPath, filePath)
  } catch (e) {
    if (retryAfterUnlink !== true) throw e
    try {
      unlinkSync(filePath)
    } catch {
      void 0 /* 目标不存在属预期（首次写入）；随后 rename 会给出真实结局 */
    }
    renameSync(tmpPath, filePath)
  }
}

/**
 * @param uniqueSuffixOrOptions 旧形态 = 可选的 tmp 文件名区分符（语义同下方 atomicWriteAsync）；
 *   新形态 = AtomicWriteOptions（mode / fsync / Buffer 入参 / fixedTmpSuffix 等扩展能力）。
 * @param mode 旧形态第四参 = 可选文件权限（等价 options.mode）。
 */
export function atomicWrite(
  filePath: string,
  data: string | Buffer,
  uniqueSuffixOrOptions?: string | AtomicWriteOptions,
  mode?: number,
): void {
  const opts = resolveOptions(uniqueSuffixOrOptions, mode)
  const tmpPath = tmpPathFor(filePath, opts)
  try {
    writeTmpSync(tmpPath, data, opts)
    renameWithRetrySync(tmpPath, filePath, opts.retryRenameAfterUnlink)
  } catch (e) {
    try { unlinkSync(tmpPath) } catch { void 0 /* 清理失败不掩盖原错误 */ }
    throw e
  }
  if (opts.enforceModeAfterRename === true && opts.mode !== undefined) chmodSync(filePath, opts.mode)
}

async function writeTmpAsync(tmpPath: string, data: string | Buffer, opts: AtomicWriteOptions): Promise<void> {
  if (opts.fsync === true || opts.exclusive === true) {
    const handle = await open(tmpPath, opts.exclusive === true ? 'wx' : 'w', opts.mode)
    try {
      if (typeof data === 'string') await handle.writeFile(data, 'utf-8')
      else await handle.writeFile(data)
      if (opts.fsync === true) await handle.sync()
    } finally {
      await handle.close()
    }
    return
  }
  await writeFile(tmpPath, data, opts.mode === undefined ? 'utf-8' : { encoding: 'utf-8', mode: opts.mode })
}

async function renameWithRetryAsync(
  tmpPath: string,
  filePath: string,
  retryAfterUnlink: boolean | undefined,
): Promise<void> {
  try {
    await rename(tmpPath, filePath)
  } catch (e) {
    if (retryAfterUnlink !== true) throw e
    try {
      await unlink(filePath)
    } catch {
      void 0 /* 目标不存在属预期（首次写入）；随后 rename 会给出真实结局 */
    }
    await rename(tmpPath, filePath)
  }
}

/**
 * Atomic file write (async): 非阻塞版 `atomicWrite`，供 async 上下文使用（D2）。
 *
 * plugin-storage / plugin-permission-storage 的写入在 async 函数内，用同步 `writeFileSync`
 * 会阻塞 event loop。本函数用 fs/promises 的 writeFile + rename 保持非阻塞，
 * 同时保留「先写 tmp 再 rename」的原子语义。
 *
 * tmp 失败清理与默认 pid+序号后缀语义与同步版一致（RT-3#9）。选项能力同 AtomicWriteOptions。
 *
 * @param uniqueSuffixOrOptions 旧形态 = 可选的 tmp 文件后缀区分符（同一 filePath 可能被
 *   并发写入时各写方用不同 tmp 名，留空则用 pid+序号）；新形态 = AtomicWriteOptions。
 */
export async function atomicWriteAsync(
  filePath: string,
  data: string | Buffer,
  uniqueSuffixOrOptions?: string | AtomicWriteOptions,
): Promise<void> {
  const opts = typeof uniqueSuffixOrOptions === 'string'
    ? { uniqueSuffix: uniqueSuffixOrOptions }
    : (uniqueSuffixOrOptions ?? {})
  const tmpPath = tmpPathFor(filePath, opts)
  try {
    await writeTmpAsync(tmpPath, data, opts)
    await renameWithRetryAsync(tmpPath, filePath, opts.retryRenameAfterUnlink)
  } catch (e) {
    try { await unlink(tmpPath) } catch { void 0 /* 清理失败不掩盖原错误 */ }
    throw e
  }
  if (opts.enforceModeAfterRename === true && opts.mode !== undefined) chmodSync(filePath, opts.mode)
}
