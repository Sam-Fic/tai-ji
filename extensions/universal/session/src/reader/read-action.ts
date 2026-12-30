/**
 * read action 编排层（max-lines 拆分：筛选/渲染纯函数在 entry-filter.ts，本模块只做
 * 「定位 → 加载 → 渲染 → 头尾拼装 → 无损外置」的薄编排）。
 *
 * 依赖注入同 result-action.ts 先例：resolveSessionId / loadParsed 是 tool-handler 的
 * 私有定位与内容加载函数，经 ReadActionDeps 注入（本模块对 tool-handler 仅 type
 * import——编译期擦除，无运行时循环）。错误规格：renderReadBlocks 抛的区间/前缀 err
 * 与 resolveSessionId 的 F1/F2/F6 原样传播（handler 统一错误通道）。
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ParseResult } from '@zhushanwen/session-core'
import { renderReadBlocks, MAX_INLINE_OUTPUT_CHARS, type ReadKind } from './entry-filter.js'
import { SESSION_ID_PREFIX_LEN } from './handler-utils.js'
import type { RecordManifest } from './discovery/subagents.js'
import { resolveNonOkResult } from './tool-format.js'
import type { ResolveResult, SessionReadParams, ToolResult } from './tool-handler.js'

/** doRead 的注入缝（tool-handler 私有函数的参数化，同 result-action ResultActionDeps 形态）。 */
export type ReadActionDeps = {
  resolveSessionId: (
    rawSession: string | undefined,
    action: SessionReadParams['action'],
    agentDir: string,
    source?: 'main' | 'subagent',
    prefetchedManifests?: RecordManifest[],
    liveSessionDir?: string,
  ) => Promise<ResolveResult>
  /** 内容加载统一入口（zcode 路由分流在 tool-handler 侧已处理）。 */
  loadParsed: (resolved: Extract<ResolveResult, { kind: 'ok' }>, agentDir: string) => Promise<ParseResult>
}

/** read 块的 details 轻量形态（只含 id + kinds，不重复正文——体积保护见外置分支）。 */
type ReadItemRef = {
  id: string
  kinds: ReadKind[]
}

/** read 输出的无损外置文件名（mkdtemp 目录内；内容 = 完整 body）。 */
const READ_OUTPUT_FILE_NAME = 'session-read-output.txt'
/** 无损外置正文里预览段分隔线宽度（同 doExport EXPORT_SEPARATOR_LEN 的 '=' 分隔形态）。 */
const READ_PREVIEW_SEPARATOR_WIDTH = 40
/** 无损外置正文里预览段与说明段之间的分隔线。 */
const READ_PREVIEW_SEPARATOR = '='.repeat(READ_PREVIEW_SEPARATOR_WIDTH)

/** read 输出头部摘要行（自然语言 + 数字；session id 短显同 SESSION_ID_PREFIX_LEN 惯例）。 */
function formatReadHeader(
  sessionId: string,
  params: SessionReadParams,
  rendered: ReturnType<typeof renderReadBlocks>,
): string {
  const typesLabel =
    params.types !== undefined && params.types.length > 0 ? params.types.join(',') : 'default dialogue'
  const parts = [
    `Read ${rendered.matchedCount} items`,
    `session ${sessionId.slice(0, SESSION_ID_PREFIX_LEN)}`,
    `types: ${typesLabel}`,
  ]
  if (rendered.range !== undefined) {
    parts.push(
      `range ${rendered.range.startId.slice(0, SESSION_ID_PREFIX_LEN)}→${rendered.range.endId.slice(0, SESSION_ID_PREFIX_LEN)}`,
    )
  }
  if (params.allBranches) parts.push('all-branches')
  return parts.join(' · ')
}

/** read 尾部提示行（error 分布 / 零匹配 / 默认模式深挖提示，简洁一行）。 */
function formatReadTail(params: SessionReadParams, rendered: ReturnType<typeof renderReadBlocks>): string[] {
  const lines: string[] = []
  if (rendered.errorStats.total > 0) {
    lines.push(
      `errors: ${rendered.errorStats.total} (${rendered.errorStats.omitted} omitted-recovered, ${
        rendered.errorStats.total - rendered.errorStats.omitted
      } active)`,
    )
  }
  if (rendered.matchedCount === 0) {
    lines.push(
      'No items matched — widen types, drop keyword, or check the id range (use expand/detail to grab full entry ids).',
    )
  } else if (params.types === undefined || params.types.length === 0) {
    lines.push(
      'Tool calls / thinking omitted by default — pass types:["toolcall","thinking","error",...] (optionally with fromId/toId) to inspect.',
    )
  }
  return lines
}

/**
 * read：按 kind + id 区间圈选 entry 时间线（entry-filter.ts 纯函数消费）。
 *
 * 体积保护唯一形态 = 无损外置（禁止任意硬截断红线）：body 超过 MAX_INLINE_OUTPUT_CHARS
 * 时完整写入临时目录文件，正文返回文件路径 + 落盘说明 + 前 N 字符预览（预览明确标注
 * 「未丢失」）。错误路径（区间/前缀/消歧）由 renderReadBlocks/resolveSessionId 抛 err，
 * 统一走 handler 错误通道。
 */
export async function doRead(
  params: SessionReadParams,
  agentDir: string,
  deps: ReadActionDeps,
  liveSessionDir?: string,
): Promise<ToolResult> {
  const resolved = await deps.resolveSessionId(params.session, 'read', agentDir, params.source, undefined, liveSessionDir)
  // non-ok 支统一分发（multi 消歧 / 归档态两支，[session-archive D7] 归并点）
  if (resolved.kind !== 'ok') return resolveNonOkResult(resolved)
  const { entries } = await deps.loadParsed(resolved, agentDir)
  const rendered = renderReadBlocks(entries, {
    types: params.types,
    fromId: params.fromId,
    toId: params.toId,
    keyword: params.keyword,
    allBranches: params.allBranches,
  })
  const items: ReadItemRef[] = rendered.blocks.map((b) => ({ id: b.id, kinds: b.kinds }))
  const header = formatReadHeader(resolved.sessionId, params, rendered)

  if (rendered.body.length > MAX_INLINE_OUTPUT_CHARS) {
    // 无损外置：完整 body 落盘（mkdtemp 自建自管），正文只给路径 + 前 N 字符预览
    const outDir = mkdtempSync(join(tmpdir(), 'session-read-'))
    const outPath = join(outDir, READ_OUTPUT_FILE_NAME)
    writeFileSync(outPath, rendered.body, 'utf8')
    const preview = rendered.body.slice(0, MAX_INLINE_OUTPUT_CHARS)
    const text = [
      header,
      `Output is ${rendered.body.length} chars > inline cap ${MAX_INLINE_OUTPUT_CHARS}. Full content written losslessly to: ${outPath}`,
      `Preview below shows the first ${MAX_INLINE_OUTPUT_CHARS} chars only (full content is in the file above; nothing is lost):`,
      READ_PREVIEW_SEPARATOR,
      preview,
    ].join('\n')
    return {
      content: [{ type: 'text', text }],
      details: {
        action: 'read',
        matchedCount: rendered.matchedCount,
        outputFile: outPath,
        outputChars: rendered.body.length,
        entries: items,
        errorStats: rendered.errorStats,
      },
    }
  }

  const tail = formatReadTail(params, rendered)
  const text = [header, rendered.body !== '' ? rendered.body : undefined, ...tail]
    .filter((s): s is string => s !== undefined)
    .join('\n\n')
  return {
    content: [{ type: 'text', text }],
    details: {
      action: 'read',
      matchedCount: rendered.matchedCount,
      sequenceLength: rendered.sequenceLength,
      entries: items,
      errorStats: rendered.errorStats,
    },
  }
}
