/**
 * 迟到 stdout 行（channel 终局后到达的引擎帧）的无损外置落盘与协议头摘要。
 *
 * 从 control-server 抽出的独立文件（max-lines 收口）：只依赖 fs 与路径，不依赖通道状态机。
 * 外置而非截断：整行原样写溢出文件（不丢数据），runtime 主日志只记路径 + 字节数 + 协议头
 * 字段白名单（id/method/channelId）——帧 params 含 askUser title/question、text_delta 等
 * 载荷，不得进 runtime 主日志。
 *
 * 落点在会话存储树 logs/ 域（ADR-0141）：写入内容是会话内容（帧 params），不能留在
 * <dataDir>/run/ 平铺面；随树落点后回收无独立清理机制——删会话整树进废纸篓 / 非 mac
 * 递归删即覆盖（保留期 = 会话保留期）。mainSessionId 缺失/非法（getSessionLogsDir 同域
 * 校验抛错）时 reportLateStdout 降级为 warn 摘要，不落别处（不把会话内容写到树外）。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { getSessionLogsDir } from '@taiji/shared/paths'
import { warnOnce } from '../../utils/warn-once.js'
import { toErrorMessage } from '../../utils/errors.js'

/** 溢出文件名前缀（树内 logs/ 域，与 pi-<date>.jsonl / signal-forensics-*.jsonl 同目录）。 */
const LATE_STDOUT_FILE_PREFIX = 'late-stdout-'

/** 溢出目录权限（0700；与 control 目录同档）。 */
const LATE_STDOUT_DIR_MODE = 0o700

/** 溢出文件名安全字符集（channelId 是 runtime 自生成，仍做文件名收窄双保险）。 */
const LATE_STDOUT_FILE_SAFE_RE = /[^a-zA-Z0-9._-]/g

/**
 * 迟到 stdout 行的协议头摘要（字段白名单）：只取 id/method/channelId，不写 params。
 * 非 JSON 行只报形态，不回流原文（原文已在外置文件里）。
 */
export function lateStdoutHeaderSummary(line: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return 'unparseable'
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'non-object'
  const record = parsed as Record<string, unknown>
  const header: Record<string, string | number> = {}
  for (const key of ['id', 'method', 'channelId'] as const) {
    const value = record[key]
    if (typeof value === 'string' || typeof value === 'number') header[key] = value
  }
  return JSON.stringify(header)
}

/**
 * 整行无损外置迟到 stdout 帧（追加写，0600）：返回溢出文件路径与本次写入字节数。
 * 写入失败上抛给调用方降级为日志摘要（不静默丢观测，也不让异常逃出 stdout data 回调）。
 */
export function spillLateStdoutLines(
  dataDir: string,
  mainSessionId: string,
  channelId: string,
  lines: string[],
): { path: string; bytes: number } {
  const dir = getSessionLogsDir(mainSessionId, dataDir)
  mkdirSync(dir, { recursive: true, mode: LATE_STDOUT_DIR_MODE })
  const file = join(dir, `${LATE_STDOUT_FILE_PREFIX}${channelId.replace(LATE_STDOUT_FILE_SAFE_RE, '_')}.log`)
  const payload = lines.map((line) => `${line}\n`).join('')
  const bytes = Buffer.byteLength(payload, 'utf8')
  appendFileSync(file, payload, { encoding: 'utf8', mode: 0o600 })
  return { path: file, bytes }
}

/**
 * 切出并外置 buffer 内全部完整迟到行，留痕 warn-once（per channel）；返回剩余未成行尾段。
 * 消费已切出的行只避免缓冲复写与无界增长，不改「通道已终局、转发无消费方」的丢弃语义。
 */
export function reportLateStdout(
  dataDir: string,
  mainSessionId: string,
  channelId: string,
  buffered: string,
): string {
  const lines: string[] = []
  let nl = buffered.indexOf('\n')
  let rest = buffered
  while (nl !== -1) {
    lines.push(rest.slice(0, nl))
    rest = rest.slice(nl + 1)
    nl = rest.indexOf('\n')
  }
  if (lines.length === 0) return rest
  const headers = lines.map(lateStdoutHeaderSummary).join(' ')
  const prefix = `[subagent-control] engine stdout line arrived after channel closed channelId=${channelId}`
  try {
    const spilled = spillLateStdoutLines(dataDir, mainSessionId, channelId, lines)
    warnOnce(`subagent-control:late-stdout:${channelId}`, `${prefix}; spilled path=${spilled.path} bytes=${String(spilled.bytes)} headers=${headers}`)
  } catch (e) {
    warnOnce(`subagent-control:late-stdout:${channelId}`, `${prefix}; spill failed: ${toErrorMessage(e)} headers=${headers}`)
  }
  return rest
}
