/**
 * format-utils.ts —— trace 块耗时格式化 + header 摘要截短。
 *
 * 工具函数：formatDuration / shortenForHeader（bash 折叠头路径截短）/ tailLines（末行
 * 截取），trace 行组件族共用（DRY 单源）。
 *
 * 接受 unknown（meta 字段 / progress 快照字段类型宽松），非数字返回空串。
 */

/**
 * 格式化时刻（epoch ms → 本地时区 HH:MM:SS）。
 * 禁止切 ISO 字符串（pi 落盘 UTC，裸切差 8 小时）。入参非法返回空串。
 */
/** 时钟字段固定两位宽（HH:MM:SS 各段 padStart 目标宽度） */
const CLOCK_FIELD_WIDTH = 2

export function formatClock(ms: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  const d = new Date(ms)
  const h = String(d.getHours()).padStart(CLOCK_FIELD_WIDTH, '0')
  const m = String(d.getMinutes()).padStart(CLOCK_FIELD_WIDTH, '0')
  const s = String(d.getSeconds()).padStart(CLOCK_FIELD_WIDTH, '0')
  return `${h}:${m}:${s}`
}

/** 时长格式化阈值 */
export const MS_PER_SECOND = 1000
export const MS_PER_MINUTE = 60000

/** 时钟分段换算（秒/分/时；补零宽度复用 CLOCK_FIELD_WIDTH） */
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_HOUR = 60

/**
 * 时钟分段耗时格式（ms → `45s` / `26m03s` / `1h02m03s`，秒/分补零两位）。
 *
 * 通知行族单点（Turn bg-notify 边界行 meta + SystemNotice background-bash 行 meta 共用，
 * 原 Turn.vue formatNotifyDuration / SystemNotice.vue formatDurationMs 双实现收敛于此）。
 * 补零口径二选一裁决：锚定 design §3.1 终态样本 `26m03s`（Turn.test.ts D5-COUNT 既有断言）。
 * 与 extension notify.ts 的 formatDurationMs 数值换算同口径（同源 durationMs 可互证），
 * 仅 min 档秒显示宽度不同（那边不补零，content 原文行保持其历史形态）。
 * 不复用本文件 formatDuration：其口径是分钟小数（`3.2min`），服务 trace 块头耗时。
 */
export function formatDurationHms(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / MS_PER_SECOND))
  const sec = totalSec % SECONDS_PER_MINUTE
  const min = Math.floor(totalSec / SECONDS_PER_MINUTE) % MINUTES_PER_HOUR
  const hour = Math.floor(totalSec / (SECONDS_PER_MINUTE * MINUTES_PER_HOUR))
  const secText = String(sec).padStart(CLOCK_FIELD_WIDTH, '0')
  if (hour > 0) {
    return `${hour}h${String(min).padStart(CLOCK_FIELD_WIDTH, '0')}m${secText}s`
  }
  if (min > 0) return `${min}m${secText}s`
  return `${totalSec}s`
}

/** 格式化时长（ms→s/min）。接受 unknown（meta 字段 / progress 快照字段类型宽松） */
export function formatDuration(ms: unknown): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  if (ms >= MS_PER_MINUTE) return `${(ms / MS_PER_MINUTE).toFixed(1)}min`
  if (ms >= MS_PER_SECOND) return `${(ms / MS_PER_SECOND).toFixed(0)}s`
  return `${ms}ms`
}

/**
 * 路径截短——折叠头摘要展示（W3 D3）。
 *
 * 规则：
 * ① text 中所有 opts.home 前缀路径段 → `~`（home 缺省跳过）。
 * ② ≥3 段绝对路径（/a/b/c 形态）→ `…/` + 末两段（父目录+末段）。
 * ③ 其余不动（相对路径、两段绝对路径等）。
 *
 * URL 分段口径：scheme+host（如 `https://example.com`）不计入路径段；
 * 实现：预处理将 `://` URL 的 scheme+host 替换为占位符，路径截短后还原。
 * lookbehind `(?<![a-zA-Z0-9_])` 排除字母/数字/下划线后的 `/`（如 `cd /` 的 `d`），
 * 允许空格/引号后的 `/`。
 * 引号内路径同样生效（按字符位置匹配，不解析引号语义）。
 */
export function shortenForHeader(text: string, opts?: { home?: string }): string {
  if (!text) return ''
  let result: string = text

  // ① home 前缀替换
  const home = opts?.home
  if (home) {
    const hp = home.endsWith('/') ? home : home + '/'
    const idx = result.indexOf(hp)
    if (idx !== -1) {
      const before = result.slice(0, idx)
      const after = result.slice(idx + hp.length)
      // before 以 / 结尾（如 `cd /Users/z`）→ 退化为 ~/…
      result = (before.endsWith('/') ? before.slice(0, -1) : before) + '~/' + after
    }
  }

  // ② ≥3 段绝对路径截短（lookbehind 排除字母/数字/下划线后的 /，允许空格/引号后的 /）
  // 预处理：URL（://）scheme+host 占位保护，避免 example.com 被当作路径段
  const urlPlaceholders: string[] = []
  result = result.replace(/\w+:\/\/[^\s"']*/g, (url) => {
    const idx = urlPlaceholders.length
    urlPlaceholders.push(url)
    return `\u0000URL${idx}\u0000`
  })

  result = result.replace(
    /(?<![a-zA-Z0-9_])(\/(?:[^/\s"']+\/){2,})([^/\s"']+)(?=[\s"']|$)/g,
    (_match: string, prefix: string, last: string) => {
      const trimmed = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
      const lastSlash = trimmed.lastIndexOf('/')
      const parent = trimmed.slice(lastSlash + 1)
      return `\u2026/${parent}/${last}`
    },
  )

  // 还原 URL 占位符
  result = result.replace(/\u0000URL(\d+)\u0000/g, (_m, idx) => urlPlaceholders[Number(idx)])

  return result
}

/**
 * 取末 n 行（W3）。
 *
 * 2026-08 性能优化：尾部扫描替代全文 split——消费点（ToolRow.vue:275 tool 尾行视口 /
 * useThinkingCollapse.ts:62 thinking 尾行视口）
 * 对几十 KB streaming 文本每 commit 调用，全文 split 逐次 O(len)；尾部扫描从尾倒找第 n 个
 * '\n' 后只对尾部分片 split。与 split('\n').slice(-n) 逐 case 等价（对拍测试
 * format-utils.test.ts）。
 */
export function tailLines(text: string, n: number): string[] {
  if (!text) return []
  if (n <= 0) return text.split('\n').slice(-n) // 非正 n 非预期入参，兜底复刻旧语义保持逐 case 等价
  let idx = text.length
  for (let count = 0; count < n; count++) {
    // idx===0 时上次迭代已定位到首字符换行，前方无更多换行（换行数 < n → 全部行）。
    // 不能依赖 lastIndexOf 返回 -1 判定：负 fromIndex 会被按 0 处理导致重复计数。
    if (idx === 0) return text.split('\n')
    idx = text.lastIndexOf('\n', idx - 1)
    if (idx === -1) return text.split('\n')
  }
  // idx = 第 n 个（从尾数）换行位置：其后分片按 '\n' 切分恰为全部行的末 n 行
  return text.slice(idx + 1).split('\n')
}

/**
 * 去除 ANSI 转义序列（SGR 色码等）。UI 层自包含副本，不依赖 core/runtime 的 stripAnsi
 * （包依赖方向约束：ui 不依赖 core/runtime）。仅用于折叠头 tail preview 去色，
 * 正文渲染走 AnsiText 组件。
 */
const ANSI_RE = /\x1b\[[0-9;]*m/g
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '')
}

/** JSON 缩进空格数（具名常量避 no-magic-numbers）。 */
const JSON_INDENT = 2

/**
 * JSON output 格式化：raw 为字符串且 trim 后首字符为 `{` / `[` 时尝试 parse，
 * 合法 → 2 空格缩进格式化串；否则 null（调用方回退原样渲染）。
 *
 * 背景：subagent（cw 递归编排）大量用 bash 执行结构化命令，stdout 是单行压缩
 * JSON，原样 whitespace-pre-wrap 渲染不可读；格式化后可读性大幅提升。
 * 判定先行避免对普通文本白跑 JSON.parse。大对象开销可接受——调用方 computed 缓存
 * + 仅展开工具卡片时求值。
 */
export function formatJsonIfValid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null
  try {
    return JSON.stringify(JSON.parse(trimmed), null, JSON_INDENT)
  } catch {
    return null
  }
}

/**
 * 自动重试行内错误摘要（auto-retry-aggregate 方案 A）：取 error 文本首个非空行的前 60
 * 字符（截断加省略号；60 涵盖 ECONNRESET / HTTP 状态码 / provider 报错首行等常见形态）。
 * 行内摘要是展示压缩不是数据丢弃——完整原文由 SegmentRetryRow 的悬停浮层承载。
 * 空文本 / 全空白 → 空串（调用方不渲染摘要段）。
 */
/** 自动重试行内摘要上限（auto-retry-aggregate 方案 A）：60 字符涵盖 ECONNRESET / HTTP
 *  状态码 / provider 报错首行等常见形态，超出截断加省略号（完整原文走悬停浮层）。 */
const RETRY_SUMMARY_MAX_CHARS = 60

export function retryErrorSummary(error: string | undefined): string {
  if (typeof error !== 'string') return ''
  for (const line of error.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    return trimmed.length > RETRY_SUMMARY_MAX_CHARS ? `${trimmed.slice(0, RETRY_SUMMARY_MAX_CHARS)}…` : trimmed
  }
  return ''
}
