/**
 * frontmatter 解析共用件（drawer-restyle F16/E7）。
 *
 * CommandDocPanel（SKILL.md 文档条目）与 DetailPane（文件 Markdown 预览）同源消费：
 * - 剥掉文件开头的 `--- ... ---` YAML 块（frontmatter 围栏不进入 Markdown 正文渲染）；
 * - 解析顶层键值对列表供 FrontmatterBlock 逐行展示/复制（仅顶层 `key: value` + 缩进续行/列表
 *   值——frontmatter 是简单元数据块，不引入完整 YAML 解析器）。
 */

export interface FrontmatterEntry { // oe-exempt:20261217:framework:frontmatter 共用类型契约，CommandDocPanel 与 FilesPanel 同源消费
  key: string
  /** 值（多行续行/列表项以换行拼接；引号已剥离） */
  value: string
}

export interface ParsedFrontmatter { // oe-exempt:20261217:framework:frontmatter 共用类型契约，CommandDocPanel 与 FilesPanel 同源消费
  /** 完整 `--- ... ---` 块（含围栏，复制整段用）；无 frontmatter 为 null */
  frontmatter: string | null
  /** 剥掉 frontmatter 后的正文 */
  body: string
  /** 顶层键值对列表（渲染 kv-grid 用；无 frontmatter 为空数组） */
  entries: FrontmatterEntry[]
}

/** 成对引号最短长度（开引号 + 闭引号） */
const MIN_QUOTED_LEN = 2
/** YAML 列表项前缀 '- ' 长度 */
const LIST_ITEM_PREFIX_LEN = 2
/** UTF-8 BOM——首字符不剥则 `^---` 永不命中，frontmatter 整块泄漏进正文 */
const BOM = '\uFEFF'

/** 剥掉值两端的成对引号（YAML 单/双引号字符串常见形态） */
function stripQuotes(value: string): string {
  if (value.length >= MIN_QUOTED_LEN) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' || first === "'") && last === first) return value.slice(1, -1)
  }
  return value
}

/** 顶层 `key: value` 解析结果（key 已剥引号） */
interface TopKeyLine { // oe-exempt:20261218:framework:frontmatter 内部行解析形状（同文件两消费点）
  key: string
  rest: string
}

/**
 * YAML 顶层 `key: value` 行解析：支持裸键（含 @ / . - / 等合法 plain key 字符）与
 * 单/双引号键（changeset 的 `"@scope/pkg": minor` 即此形态）。仅无前导缩进的行算顶层键。
 */
function parseTopKeyLine(line: string): TopKeyLine | null {
  if (/^\s/.test(line)) return null
  const quoted = line.match(/^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')\s*:(?:\s(.*))?$/)
  if (quoted) {
    const raw = quoted[1] !== undefined ? quoted[1].replace(/\\"/g, '"') : (quoted[2] ?? '').replace(/''/g, "'")
    return { key: raw, rest: quoted[3] ?? '' }
  }
  const plain = line.match(/^([A-Za-z0-9_][A-Za-z0-9_.\-/@]*)\s*:(?:\s(.*))?$/)
  if (plain) return { key: plain[1], rest: plain[2] ?? '' }
  return null
}

/** 解析 YAML frontmatter 顶层键值（缩进行视为上一键的续行/列表值） */
function parseEntries(yaml: string): FrontmatterEntry[] {
  const entries: FrontmatterEntry[] = []
  let current: FrontmatterEntry | null = null

  const appendValue = (entry: FrontmatterEntry, text: string): void => {
    entry.value = entry.value ? `${entry.value}\n${text}` : text
  }

  for (const line of yaml.split(/\r?\n/)) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const top = parseTopKeyLine(line)
    if (top) {
      const entry: FrontmatterEntry = { key: top.key, value: stripQuotes(top.rest.trim()) }
      entries.push(entry)
      current = entry
      continue
    }
    if (!current || !/^\s/.test(line)) continue
    const trimmed = line.trim()
    if (trimmed.startsWith('- ')) {
      appendValue(current, stripQuotes(trimmed.slice(LIST_ITEM_PREFIX_LEN).trim()))
    } else {
      appendValue(current, trimmed)
    }
  }
  return entries
}

/**
 * `---` 块内容是否像 YAML frontmatter：首个非空行必须是顶层 `key:` 形态（含引号键与
 * 含 @ / 的合法键）。Markdown 分隔线包裹的正文（`---\n\n正文\n---`）首行不是键值，
 * 不得当 frontmatter 吞掉。
 */
function looksLikeFrontmatter(yaml: string): boolean {
  const firstLine = yaml.split(/\r?\n/).find((line) => line.trim() !== '')
  if (firstLine === undefined) return false
  return parseTopKeyLine(firstLine) !== null
}

/**
 * 解析 markdown/skill 文档开头的 frontmatter。
 * 先剥 UTF-8 BOM；`^---` 锚定首行，且仅当块内首内容行像 YAML 键值时才认定为
 * frontmatter——正文分隔线 `---...---` 不吞正文。无 frontmatter 原样（去 BOM）返回 body。
 */
export function parseFrontmatter(content: string): ParsedFrontmatter {
  const normalized = content.startsWith(BOM) ? content.slice(BOM.length) : content
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!match) return { frontmatter: null, body: normalized, entries: [] }
  if (!looksLikeFrontmatter(match[1])) return { frontmatter: null, body: normalized, entries: [] }
  const full = match[0]
  return {
    frontmatter: full,
    body: normalized.slice(full.length),
    entries: parseEntries(match[1]),
  }
}
