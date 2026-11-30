/**
 * renderer 崩溃行取证注解（fix-renderer-crash-recovery F3）：退出码语义提示 +
 * macOS 崩溃报告（.ips）单次查找。
 *
 * 两者都只做「取证注解」，不做诊断判定：
 * - exitCodeHint 是常量表映射（提示非诊断）——arm64 SIGTRAP(5) = Chromium IMMEDIATE_CRASH
 *   收尾指令（`brk #0`），常见成因 V8 堆 OOM（"Reached heap limit"，Blink v8_initializer
 *   OOM handler 先写 v8-oom-location / v8-oom-detail 两个 crash key 再自杀）或 CHECK
 *   失败；真实归因依据是 crashReporter minidump（F4）与 .ips 报告本体，本字段只帮人
 *   快速定向。
 * - .ips 查找单次读、不重试（ADR-0190：白名单外的等待/重试机制禁建）；找不到 /
 *   非 darwin / 目录不可读一律 null（「不知道 ≠ 没打点」）。匹配判据 = 文件头
 *   （.ips 首行 JSON）的 pid 字段与崩溃渲染进程 OS pid 全等——按进程事实匹配，
 *   不按时间窗猜（同目录同名报告可能是历史崩溃）。
 */
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { CrashJournalSystemReport } from '@taiji/shared'

/** 已知退出码 → 语义提示（提示非诊断；未登记值返回 null，不猜）。 */
const EXIT_CODE_HINTS: Record<number, string> = {
  // arm64 `brk #0` / x64 int3 —— Chromium IMMEDIATE_CRASH 收尾（V8 堆 OOM / CHECK 失败
  // 走这里；Blink OOM handler 已写 v8-oom-location / v8-oom-detail crash key 进 minidump）
  5: '5 = SIGTRAP (Chromium IMMEDIATE_CRASH; common causes: V8 heap OOM "Reached heap limit" / CHECK failure — see minidump crash keys v8-oom-location / v8-oom-detail)',
  // SIGSEGV：原生层野指针 / 越界（非 V8 堆上限路径）
  11: '11 = SIGSEGV (native memory access fault; not the V8 heap-limit path)',
  // SIGABRT：DCHECK/CHECK 主动 abort 或 malloc 错误
  6: '6 = SIGABRT (deliberate abort — DCHECK/CHECK failure or heap corruption detected by allocator)',
}

/** 退出码语义提示；exitCode 非有限数字或无登记值 → null（不猜）。 */
export function describeExitCodeHint(exitCode: number | null | undefined): string | null {
  if (typeof exitCode !== 'number' || !Number.isFinite(exitCode)) return null
  return EXIT_CODE_HINTS[exitCode] ?? null
}

// ── .ips 单次查找 ────────────────────────────────────────────────────

/** 每目录最多检查的新报告数（mtime 最新优先）。 */
const MAX_CANDIDATES_PER_DIR = 5
/** 候选目录数（DiagnosticReports + Retired）。 */
const CANDIDATE_DIR_COUNT = 2
/** 两目录合计的候选上限（读头 ≤ 每目录上限 × 目录数，单次快照）。 */
const MAX_CANDIDATES_TOTAL = MAX_CANDIDATES_PER_DIR * CANDIDATE_DIR_COUNT
/** .ips 文件头（首行 JSON）读取字节数（头部远小于此值，读一段防行超长）。 */
const HEADER_READ_BYTES = 2048

/**
 * 单次查找崩溃渲染进程的 macOS 崩溃报告：`~/Library/Logs/DiagnosticReports`（系统保留
 * 当前报告）与其 `Retired/` 子目录（系统轮转后的旧报告）两处，按 mtime 最新优先逐个
 * 读文件头（首行 JSON）比对 pid，命中即返回 { path, incident }。
 *
 * 失败容错：目录不存在 / readdir / stat / 读头任一失败都视为「未找到」返回 null，
 * 不向调用方抛错（崩溃行取证是旁路，不得反灌崩溃处理链）。单次快照语义：不轮询、
 * 不延迟重试（报告由系统异步落盘，崩溃瞬间可能尚不存在——下一行日志指向路径后
 * 人工回看即可）。
 */
export function findLatestSystemReport(
  processId: number | null | undefined,
  deps?: { homeDir?: string },
): CrashJournalSystemReport | null {
  if (process.platform !== 'darwin') return null
  if (typeof processId !== 'number' || !Number.isFinite(processId)) return null
  try {
    const reportsDir = join(deps?.homeDir ?? homedir(), 'Library', 'Logs', 'DiagnosticReports')
    const candidates = [
      ...collectIpsCandidates(reportsDir),
      ...collectIpsCandidates(join(reportsDir, 'Retired')),
    ]
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_CANDIDATES_TOTAL)
    for (const candidate of candidates) {
      const header = readIpsHeader(candidate.path)
      if (!header) continue
      if (header.pid === processId) {
        return { path: candidate.path, incident: header.incidentId }
      }
    }
    return null
  } catch {
    // 目录枚举级失败（homeDir 不可读等）：与「未找到」同语义，null
    return null
  }
}

/** 枚举一个目录内的 .ips 文件（mtime 取 mtimeMs）；目录不存在 / 不可读 → 空数组。 */
function collectIpsCandidates(dir: string): Array<{ path: string; mtimeMs: number }> {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.ips'))
      .map((name) => {
        const path = join(dir, name)
        try {
          return { path, mtimeMs: statSync(path).mtimeMs }
        } catch {
          return { path, mtimeMs: 0 }
        }
      })
  } catch {
    return []
  }
}

/**
 * 读 .ips 文件头（首行 JSON）：`{"app_name":…,"pid":123,"incident_id":"…",…}`。
 * 读失败 / 首行非 JSON / pid 缺失 → null（跳过该候选）。只读头部一段，不整文件
 * 读入（.ips 正文可达 MB 级，头部比对不需要）。
 */
function readIpsHeader(path: string): { pid: number; incidentId: string | null } | null {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(HEADER_READ_BYTES)
    const bytesRead = readSync(fd, buffer, 0, HEADER_READ_BYTES, 0)
    const firstLine = buffer.toString('utf8', 0, bytesRead).split('\n')[0]?.trim() ?? ''
    const parsed: unknown = JSON.parse(firstLine)
    if (typeof parsed !== 'object' || parsed === null) return null
    const header = parsed as Record<string, unknown>
    if (typeof header.pid !== 'number') return null
    const incidentId = typeof header.incident_id === 'string' ? header.incident_id : null
    return { pid: header.pid, incidentId }
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      // eslint-disable-next-line taste/no-silent-catch -- 关闭失败不影响返回值（fd 泄漏面单次读即进程退出，可忽略）；注释非日志通道故障
      } catch {
        // no-op
      }
    }
  }
}
