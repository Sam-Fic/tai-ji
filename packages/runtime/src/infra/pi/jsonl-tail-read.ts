/**
 * JSONL 尾窗校验共享原语（message-domain 改造：session-manager-notify-bridge 的 settle
 * 尾行校验读链下沉为单实现——原 64KiB 尾窗 + 扩窗重读机械是 bridge 私有函数，收敛后
 * 供「读 JSONL 文件尾部最后一个行首可证明完整的行」场景复用）。
 *
 * 语义（DR-5 口径，逐字随迁自 bridge）：从文件尾读 windowBytes 起步的窗口，返回最后
 * 一个「行首可证明在窗口内」的非空行；该行行首被窗口切中（窗口内无换行）时按倍率扩窗
 * 重读，直到窗口覆盖文件头（start=0）或读出行。行首完整性是 JSON.parse 可信的前提
 * ——半行解析必然失败，不能当「文件损坏」误报。
 *
 * 失败可见性（fail-visible）：open / read 失败返回 unreadable（带 stage 分型），调用方
 * 出声降级，不冒充成功。
 *
 * @module infra/pi/jsonl-tail-read
 */
import { closeSync, openSync, readSync } from 'node:fs'
import { toErrorMessage } from '../../utils/errors.js'

const TAIL_WINDOW_KIB = 64
const TAIL_WINDOW_UNIT_BYTES = 1024
/** 尾窗初始大小（字节，64 KiB）：行首校验的常规 JSONL 行完全覆盖，不触扩窗。 */
const DEFAULT_TAIL_WINDOW_BYTES = TAIL_WINDOW_KIB * TAIL_WINDOW_UNIT_BYTES
/** 行首越窗时的扩窗倍率（指数扩窗，8×）：窗口不足的文件几分钟内收敛到全文件覆盖。 */
const DEFAULT_TAIL_WINDOW_GROWTH = 8
/** 扩窗倍率下界：growthFactor <= 1 时 window 不推进（恒 'truncated' → 同步死循环）。 */
const MIN_TAIL_WINDOW_GROWTH = 2

/** 读取结果：ok（line=null = 空文件）/ unreadable（open 或 read 阶段失败）。 */
export type JsonlTailReadResult =
  | { status: 'ok'; line: string | null }
  | { status: 'unreadable'; stage: 'open' | 'read'; reason: string }

/**
 * 窗口内取行（DR-5）：返回最后一个「行首可证明在窗口内」的非空行；null = 空文件；
 * 'truncated' = 最后一个非空行行首在窗口外（窗口内无换行切中它），调用方需扩窗重读。
 */
function lastVerifiableLineOf(text: string, windowStart: number): string | null | 'truncated' {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (line === '') continue
    if (i === 0 && windowStart > 0) return 'truncated'
    return line
  }
  return null
}

/**
 * 读 JSONL 文件尾部的最后一个可验证行（从尾窗起步、按需扩窗）。
 *
 * @param sessionFile 文件路径
 * @param fileSize 调用方已 stat 的文件大小（本原语不重复 stat）
 * @param options 窗口参数（缺省 64KiB 起步 ×8 扩窗；测试可注入小窗口）
 */
export function readJsonlTailVerifiableLine(
  sessionFile: string,
  fileSize: number,
  options?: { initialWindowBytes?: number; growthFactor?: number },
): JsonlTailReadResult {
  let window = options?.initialWindowBytes ?? DEFAULT_TAIL_WINDOW_BYTES
  // growthFactor <= 1 时扩窗不推进（window 恒定 + 恒 'truncated' → 同步死循环），归一为至少 2 倍。
  const growth = Math.max(MIN_TAIL_WINDOW_GROWTH, options?.growthFactor ?? DEFAULT_TAIL_WINDOW_GROWTH)
  for (;;) {
    const start = Math.max(0, fileSize - window)
    let fd: number
    try {
      fd = openSync(sessionFile, 'r')
    } catch (e) {
      return { status: 'unreadable', stage: 'open', reason: toErrorMessage(e) }
    }
    let line: string | null | 'truncated'
    try {
      const length = fileSize - start
      const buf = Buffer.alloc(length)
      const bytesRead = readSync(fd, buf, 0, length, start)
      line = lastVerifiableLineOf(buf.toString('utf-8', 0, bytesRead), start)
    } catch (e) {
      return { status: 'unreadable', stage: 'read', reason: toErrorMessage(e) }
    } finally {
      closeSync(fd)
    }
    if (line === 'truncated') {
      window *= growth
      continue
    }
    return { status: 'ok', line }
  }
}
