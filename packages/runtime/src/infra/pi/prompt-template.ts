/**
 * 提示模板展开（消息域收敛：模板展开收归 runtime 出站前执行）。
 *
 * 为什么收归 runtime：pi 侧 expandPromptTemplate 在 prompt 注入期展开，runtime 出站
 * 标记（` <!--taiji:msg:<id>-->`）会作为 args 并入模板正文或被无占位符模板吞掉
 * （展开输出不含未消费 args）。「先展开、后加 marker」（marker 追加在出站点由 registry
 * 执行）在 runtime 层结构性消除吞 args 问题——无占位符模板也经本展开（args 拼进正文）。
 *
 * 镜像 pi prompt-templates（锚点 @earendil-works/pi-coding-agent 1.8.0
 * dist/core/prompt-templates.js）：parseCommandArgs / substituteArgs 逐字窄镜像。
 * 镜像而非 import 的原因与 skill-injector 的 pi 镜像同款：pi 包 exports 白名单不放出
 * 深路径，包根 import 会把 TUI 全量依赖拖进 tsup bundle。golden 探针（对拍 node_modules
 * 实装 dist/core/prompt-templates.js）= pi-semantics-prompt-template-golden.test.ts。
 *
 * 模板清单/路径 = client.getCommands() 的 source:'prompt' 条目（sourceInfo?.path 指向
 * .md 模板文件，正文 = stripFrontmatter 后的 body）。展开时机 = dispatcher 受理段
 * （BeforeSend hook 之后、内核提交之前）——展开后的文本作为普通消息走投递链；
 * 未命中 / 文件读取失败 fail-open 返回原文（按普通消息投递，不丢消息）。
 */
import { readFileSync } from 'node:fs'
import { stripFrontmatterPi } from '../../utils/pi-frontmatter.js'

/**
 * Parse command arguments respecting quoted strings (bash-style)
 * Returns array of arguments
 *
 * 逐字镜像 pi dist/core/prompt-templates.js parseCommandArgs（1.8.0）。
 */
export function parseCommandArgs(argsString: string): string[] {
  const args: string[] = []
  let current = ''
  // Tracks whether a token has started, so quoted empty strings ("" or '') are kept as arguments
  let hasToken = false
  let inQuote: string | null = null
  // Where the open quote started, so an unclosed quote can be re-read as literal text
  let quoteStart = 0
  for (let i = 0; i < argsString.length; i++) {
    const char = argsString[i]
    if (inQuote) {
      if (char === '\\' && argsString[i + 1] === inQuote) {
        // A backslash before the open quote's character keeps it as text: "say \"hi\"" gives say "hi"
        current += inQuote
        i++
      } else if (char === inQuote) {
        inQuote = null
      } else {
        current += char
      }
    } else if ((char === '"' || char === "'") && !hasToken) {
      // Quotes only open at the start of an argument, so apostrophes inside words stay literal
      inQuote = char
      quoteStart = i
      hasToken = true
    } else if (/\s/.test(char)) {
      if (hasToken) {
        args.push(current)
        current = ''
        hasToken = false
      }
    } else {
      current += char
      hasToken = true
    }
    if (inQuote && i === argsString.length - 1) {
      // Unclosed quote: keep the quote character as text and parse the rest normally
      // (current was empty when the quote opened, because quotes only open a new argument)
      inQuote = null
      current = argsString[quoteStart] ?? ''
      i = quoteStart
    }
  }
  if (hasToken) {
    args.push(current)
  }
  return args
}

/**
 * Substitute argument placeholders in template content.
 * Supports:
 * - $1, $2, ... for positional args
 * - $@ and $ARGUMENTS for all args
 * - ${N:-default} for positional arg N with default when missing/empty
 * - ${@:-default} and ${ARGUMENTS:-default} for all args with a default when empty
 * - ${@:N} for args from Nth onwards (bash-style slicing)
 * - ${@:N:L} for L args starting from Nth
 *
 * Note: Replacement happens on the template string only. Argument and default values
 * containing patterns like $1, $@, or $ARGUMENTS are NOT recursively substituted.
 *
 * 逐字镜像 pi dist/core/prompt-templates.js substituteArgs（1.8.0）。
 */
export function substituteArgs(content: string, args: string[]): string {
  const allArgs = args.join(' ')
  return content.replace(
    /\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (_match, defaultTarget: string | undefined, defaultValue: string | undefined, sliceStart: string | undefined, sliceLength: string | undefined, simple: string | undefined) => {
      if (defaultTarget) {
        const value = defaultTarget === '@' || defaultTarget === 'ARGUMENTS' ? allArgs : args[parseInt(defaultTarget, 10) - 1]
        return value ? value : (defaultValue ?? '')
      }
      if (sliceStart) {
        let start = parseInt(sliceStart, 10) - 1 // Convert to 0-indexed (user provides 1-indexed)
        // Treat 0 as 1 (bash convention: args start at 1)
        if (start < 0) start = 0
        if (sliceLength) {
          const length = parseInt(sliceLength, 10)
          return args.slice(start, start + length).join(' ')
        }
        return args.slice(start).join(' ')
      }
      if (simple === 'ARGUMENTS' || simple === '@') {
        return allArgs
      }
      const index = parseInt(simple ?? '', 10) - 1
      return args[index] ?? ''
    },
  )
}

/** 命令名 + args 提取（pi expandPromptTemplate 同款形态：首个空白前段为名，余下为 args 串）。 */
const TEMPLATE_INVOCATION_RE = /^\/([^\s]+)(?:\s+([\s\S]*))?$/

/**
 * 命中提示模板时展开，否则原样返回（调用方按普通消息投递）。
 *
 * 镜像 pi expandPromptTemplate 的命中语义：`/name args...` 形态、name 与模板清单逐字
 * 匹配、args 经 parseCommandArgs（bash 风格引号）后 substituteArgs 替换。差异点（窄镜像
 * 边界，均有意）：① 模板来源 = get_commands 的 source:'prompt' 条目（extension/skill
 * 命令不参与展开——extension 命令由 dispatcher 命令短路接管，skill 命令由 pi 侧
 * _expandSkillCommand 展开）；② 模板正文运行时从 sourceInfo?.path 现读（pi 装载期缓存，
 * runtime 现读保证热更新语义一致）——读取失败 fail-open 返回原文（按普通消息投递，
 * 不丢消息，warn 留排查线索）。
 */
export function expandPromptTemplateIfNeeded(
  text: string,
  // 命令条目结构窄视图（内联匿名形态——单消费面无第二实现，oe-assert 单实现口径）：
  // 与 ports 层 getCommands 返回项结构兼容赋值，本模块只读 name / source /
  // sourceInfo.path 三字段；中性结构驻留 services，pi 原始类型经 infra/pi 持有点翻译。
  commands: readonly { name: string; source: string; sourceInfo?: { path?: string } }[],
): string {
  if (!text.startsWith('/')) return text
  const match = text.match(TEMPLATE_INVOCATION_RE)
  if (!match) return text
  const templateName = match[1] ?? ''
  const argsString = match[2] ?? ''
  const template = commands.find((c) => c.source === 'prompt' && c.name === templateName)
  const path = template?.sourceInfo?.path
  if (!template || typeof path !== 'string' || path === '') return text
  let content: string
  try {
    content = stripFrontmatterPi(readFileSync(path, 'utf-8'))
  } catch (e) {
    console.warn(
      `[prompt-template] failed to read template "${templateName}" (${path}) — delivering raw text:`,
      e instanceof Error ? e.message : String(e),
    )
    return text
  }
  const args = parseCommandArgs(argsString)
  return substituteArgs(content, args)
}
