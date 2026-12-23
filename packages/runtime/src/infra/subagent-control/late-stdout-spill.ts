/**
 * 迟到 stdout 行（channel 终局后到达的引擎帧）的无损外置落盘与协议头摘要。
 *
 * 从 control-server 抽出的独立文件（max-lines 收口）：只依赖 fs 与路径，不依赖通道状态机。
 * 外置而非截断：整行原样写溢出文件（不丢数据），runtime 主日志只记路径 + 字节数 + 协议头
 * 字段白名单（id/method/channelId）——帧 params 含 askUser title/question、text_delta 等
 * 载荷，不得进 runtime 主日志。
 */
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { getControlRunDir } from './paths.js'
import { ensurePrivateControlDir } from './pid-file.js'
import { warnOnce } from '../../utils/warn-once.js'
import { toErrorMessage } from '../../utils/errors.js'

/** 溢出目录名（<dataDir>/run/<name>/，0700）。 */
const LATE_STDOUT_OVERFLOW_DIR_NAME = 'subagent-control-late-stdout'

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
  channelId: string,
  lines: string[],
): { path: string; bytes: number } {
  const dir = join(getControlRunDir(dataDir), LATE_STDOUT_OVERFLOW_DIR_NAME)
  ensurePrivateControlDir(dir)
  const file = join(dir, `${channelId.replace(LATE_STDOUT_FILE_SAFE_RE, '_')}.log`)
  const payload = lines.map((line) => `${line}\n`).join('')
  const bytes = Buffer.byteLength(payload, 'utf8')
  appendFileSync(file, payload, { encoding: 'utf8', mode: 0o600 })
  return { path: file, bytes }
}

/**
 * 切出并外置 buffer 内全部完整迟到行，留痕 warn-once（per channel）；返回剩余未成行尾段。
 * 消费已切出的行只避免缓冲复写与无界增长，不改「通道已终局、转发无消费方」的丢弃语义。
 */
export function reportLateStdout(dataDir: string, channelId: string, buffered: string): string {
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
    const spilled = spillLateStdoutLines(dataDir, channelId, lines)
    warnOnce(`subagent-control:late-stdout:${channelId}`, `${prefix}; spilled path=${spilled.path} bytes=${String(spilled.bytes)} headers=${headers}`)
  } catch (e) {
    warnOnce(`subagent-control:late-stdout:${channelId}`, `${prefix}; spill failed: ${toErrorMessage(e)} headers=${headers}`)
  }
  return rest
}
