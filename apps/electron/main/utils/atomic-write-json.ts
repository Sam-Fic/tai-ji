/**
 * main 侧 JSON 落盘原子写单一助手（MF-1-9 收敛点）。
 *
 * [HISTORICAL] 收敛前的背景：main 进程曾三套写纪律并存——remote-access 手写
 * tmp+fsync+rename+0600、window-state 持有 runtime fs-utils atomicWrite 的手抄副本、
 * update 三文件（update-settings / pending-update / preloaded-update）裸 writeFileSync，
 * 崩溃窗口半写会把用户偏好静默重置。本模块是配置面 JSON 原子写的收敛助手（多处
 * 写方共用同一实现）；update/ 家族与个别工具仍存在本地原子写副本（writeResultFileAtomic、
 * pi-guidance 的 tmp+rename 等），未强制收编。
 *
 * 纪律（取三套中的最强段）：
 * - 原子性：先写同目录 tmp 再 rename——rename 在 POSIX/NTFS 上都是原子替换，
 *   并发读方（runtime 热读 / 下次启动读取）要么读到完整旧内容要么完整新内容。
 * - tmp 失败清理：写 / fsync / rename 任一环节失败时删除刚建的 tmp 再原样上抛
 *   （rename 失败留 tmp 是永久垃圾）；清理自身失败只残留一个 tmp，吞掉不掩盖
 *   原错误。
 * - tmp 名含 pid+进程内序号且以 `.tmp` 结尾：跨进程并发写同一 filePath 时 tmp 名
 *   互不碰撞（固定名会互相踩踏——A 的 rename 携带 B 的半截内容）；`.tmp` 结尾
 *   使 update 工作目录的孤儿 tmp 能被 update-self-healer 的 *.tmp 扫描兜底清理。
 *   进程在写中途被杀这类无法自行清理的残留，由 sweepStaleAtomicWriteTmp 在 main
 *   启动时按龄清扫（ADR-0190 白名单③；只在启动时一次性扫，无定时器）。
 * - fsync 档（opts.fsync，缺省关）：writeFileSync 返回 ≠ 数据已落盘，掉电时
 *   rename 可能先于数据刷写落定，留下内容为空的「完整」新文件；rename 前对
 *   tmp 的 fd 做 fsyncSync 强制刷盘，失败（掉电前兆）即中止写入不 rename。
 *   fsync 段以只读 fd 打开（fsync 不要求写权限）。
 * - mode 档（opts.mode，缺省 0o666）：writeFileSync 的 mode 受 umask 影响且只作用于
 *   tmp 创建，rename 后 chmodSync 按传入值精确归位（chmod 不受 umask 约束）——最终
 *   文件权限恒等于传入 mode；凭据类调用方传 0o600，禁 group/other 读取。
 *
 * 序列化形态：JSON.stringify(data, null, 2) + 尾换行（人类可读落盘，与 dataDir
 * 内其他 JSON 配置一致；读取方全部 JSON.parse，对空白宽容）。
 *
 * 归属：main/utils 叶子工具，不依赖 electron 运行时，可单测。runtime 包的同语义
 * 实现在 packages/runtime/src/utils/fs-utils.ts（atomicWrite）——main 进程不依赖
 * runtime 包（依赖方向 main → @taiji/shared），语义同构各自持有。
 */
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** JSON 缩进空格数（人类可读落盘） */
const JSON_INDENT_SPACES = 2

/** tmp / 目标文件缺省创建 mode（rename 后 chmodSync 按此值精确归位——chmod 不受 umask 约束，非凭据 JSON 落盘即全局可读；凭据类调用方显式传 0o600）。 */
const DEFAULT_FILE_MODE = 0o666

/** 进程内 tmp 序号：与 pid 组合保证同进程多次写、跨进程并发写的 tmp 名互不碰撞 */
let tmpSeq = 0

/**
 * 原子写孤儿 tmp 的名字形态：`${filePath}.${pid}-${seq}.tmp` 的尾部。
 *
 * 注意：只认 pid+seq 两段数字，避免误删用户/其他子系统在同目录留下的普通 `.tmp`
 *（那些的清理归属各自的写方）。
 */
const ATOMIC_WRITE_TMP_NAME = /\.[0-9]+-[0-9]+\.tmp$/

/**
 * 原子写 JSON 文件：自动建父目录 → 写同目录 tmp（pid+序号后缀，`.tmp` 结尾）→
 * （可选）fsync → rename → chmod 归位。失败语义：rename 成功前的任一环节失败清
 * tmp 后原样上抛，目标文件保持旧内容；rename 成功后 chmod 失败时目标文件已是新
 * 内容（调用方收到异常但写入已生效）——tmp 清理扑空（tmp 已不存在），残留效果
 * 是「文件已更新 + 调用方收到 chmod 失败异常」。
 *
 * @param filePath 目标文件绝对路径
 * @param data 可 JSON 序列化的数据（落盘形态 = 缩进 2 + 尾换行）
 * @param opts.mode 文件权限——writeFileSync 阶段受 umask 影响只作用于 tmp，rename 后
 *   chmodSync 按传入值精确归位（chmod 不受 umask 约束，最终文件权限 = 传入 mode），
 *   缺省 0o666——承载凭据类内容（token 等）的调用方传 0o600，禁 group/other 读取
 * @param opts.fsync rename 前对 tmp 做 fsyncSync（掉电半写防护：保证 rename 落定
 *   时刻数据已在盘上，缺省关）——fsync 失败（掉电前兆）即中止写入裸抛，不 rename
 *   可能半写的文件
 */
export function atomicWriteJsonFile(
  filePath: string,
  data: unknown,
  opts: { mode?: number; fsync?: boolean } = {},
): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  tmpSeq = (tmpSeq + 1) % Number.MAX_SAFE_INTEGER
  const tmpPath = `${filePath}.${process.pid}-${tmpSeq}.tmp`
  const mode = opts.mode ?? DEFAULT_FILE_MODE
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, JSON_INDENT_SPACES)}\n`, { mode })
    if (opts.fsync) {
      const fd = openSync(tmpPath, 'r')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    }
    renameSync(tmpPath, filePath)
    chmodSync(filePath, mode)
  } catch (e) {
    try {
      unlinkSync(tmpPath)
    } catch {
      void 0 /* 清理失败不掩盖原错误；残留 tmp 无害（update 目录内由 *.tmp 孤儿清扫兜底） */
    }
    throw e
  }
}

/**
 * 按龄清理目录内的孤儿原子写 tmp（只扫直接子项，不递归）。
 *
 * 存在理由：`atomicWriteJsonFile` 的 tmp 名为 `${filePath}.${pid}-${seq}.tmp`，写中途
 * 进程被杀（崩溃 / 强退）会留下半截 tmp 且无人清理——tmp 落在目标文件的同目录（dataDir
 * 根有 window-state.json / remote-access.json 等写方），不扫就只增不减。
 *
 * 年龄档：`maxAgeMs` 由调用方给（main 启动用 7 天，理由见调用点），按 mtime 早于
 * `Date.now() - maxAgeMs` 才删。这是残留文件按龄清理（ADR-0190 白名单③），不参与
 * 任何判死/判活决策；也绝不用定时器（只在启动时一次性扫描）。
 *
 * 健壮性：目录不存在（首启）/ 不可读 → 返回 0；单个条目的 lstat / unlink 失败跳过
 * 不抛——存量清理是尽力而为的维护动作，不能阻断启动，也不能掩盖原路径的写入报错。
 *
 * @param dir 目标目录（只扫其直接子项）
 * @param maxAgeMs 最长保留龄（mtime 早于 now - maxAgeMs 的才删）
 * @returns 实际删除的文件数
 */
export function sweepStaleAtomicWriteTmp(dir: string, maxAgeMs: number): number {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  const cutoff = Date.now() - maxAgeMs
  let removed = 0
  for (const name of entries) {
    if (!ATOMIC_WRITE_TMP_NAME.test(name)) continue
    const fullPath = path.join(dir, name)
    try {
      // lstat（不跟随符号链接）：只清常规文件，目录 / 链接一律跳过——不越界到目录外
      const stats = lstatSync(fullPath)
      if (!stats.isFile() || stats.mtimeMs >= cutoff) continue
      unlinkSync(fullPath)
      removed += 1
    } catch {
      void 0 /* 单个条目失败跳过：下一个条目照常处理，整体不抛 */
    }
  }
  return removed
}
