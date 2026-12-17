#!/usr/bin/env node
/**
 * 枝验收探针（B5）：统一文件面板结构（frontmatter 共用件 / 去 card 去重复文件名 / doc 条目 / 既有能力保留）。
 *
 * 纯静态源码扫描（不加载 TS/Vue 模块），自包含可重复运行：
 * - frontmatter 解析抽取共用模块（lib/frontmatter.ts：parseFrontmatter 剥离 `---` 块 + YAML KV 解析），
 *   CommandDocPanel 与 DetailPane/FilesPanel 同源消费；
 * - FrontmatterBlock（fm-block）：头 mono 3xs uppercase「FRONTMATTER」+ 复制整段；
 *   kv-grid fm-grid 键值行逐行复制；frontmatter 围栏不进入 Markdown 正文；
 * - DetailPane 不再出现 detail-filename 重复文件名；预览头直接位于二级 tab 条下
 *   （min-h 42px + hairline、无外层 card 包裹）；
 * - CommandDocPanel 无独立 <header> 与带边框元信息卡、head 元信息直接做在二级 tab 下容器
 *   且 frontmatter 用共用 FrontmatterBlock；四态加载/打开目录/失效重读保留；
 * - 保留 DiffView / CodeBlock / MarkdownRenderer / 选区引用接线；FilesPanel 用 ItabStrip
 *   承载文件多页签 + 单活跃 doc 条目（关闭清理 transient commandName）。
 *
 * 运行：node scripts/drawer-restyle/probe-files-structure.mjs
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const failures = []

function read(rel) {
  return readFileSync(join(root, rel), 'utf8')
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function check(name, fn) {
  try {
    fn()
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const FRONTMATTER = 'packages/renderer/src/lib/frontmatter.ts'
const FM_BLOCK = 'packages/renderer/src/components/panel/shared/FrontmatterBlock.vue'
const DETAIL = 'packages/renderer/src/components/panel/DetailPane.vue'
const DOC = 'packages/renderer/src/components/panel/CommandDocPanel.vue'
const FILES = 'packages/renderer/src/components/panel/FilesPanel.vue'

check('frontmatter 解析抽取共用模块（剥离 --- 块 + YAML KV 解析）', () => {
  const src = read(FRONTMATTER)
  assert(/export function parseFrontmatter/.test(src), 'lib/frontmatter 缺 parseFrontmatter 导出')
  assert(/\^---\\r\?\\n/.test(src), 'parseFrontmatter 缺 --- 块剥离正则')
  assert(/export interface FrontmatterEntry/.test(src) && /entries:\s*FrontmatterEntry\[\]/.test(src), 'parseFrontmatter 未返回 kv 列表')
  assert(/function parseEntries/.test(src) && /key:\s*top\[1\]/.test(src), '缺 YAML 键值解析（parseEntries）')
  assert(/looksLikeFrontmatter/.test(src), '缺 YAML frontmatter 首行形态判据（避免分隔线吞正文）')
  assert(/startsWith\(BOM\)/.test(src), 'parseFrontmatter 未剥 UTF-8 BOM')
  const doc = read(DOC)
  const detail = read(DETAIL)
  assert(/from '@\/lib\/frontmatter'/.test(doc), 'CommandDocPanel 未消费共用 frontmatter 模块')
  assert(/from '@\/lib\/frontmatter'/.test(detail), 'DetailPane 未消费共用 frontmatter 模块')
  assert(/parseFrontmatter\(/.test(doc) && /parseFrontmatter\(/.test(detail), 'CommandDocPanel/DetailPane 未调用 parseFrontmatter 同源解析')
})

check('FrontmatterBlock：fm-block 头 mono 3xs uppercase「FRONTMATTER」+ 复制整段 + kv-grid fm-grid 每行复制', () => {
  const src = read(FM_BLOCK)
  assert(/data-testid="fm-block"/.test(src), 'FrontmatterBlock 缺 fm-block 根')
  assert(/fm-head/.test(src) && /uppercase/.test(src) && /text-\[length:var\(--text-3xs\)\]/.test(src), 'fm-head 缺 mono 3xs uppercase 形态')
  assert(/panel\.command\.frontmatter/.test(src), 'fm-head 缺 FRONTMATTER 文案键')
  assert(/data-testid="fm-copy-all"/.test(src) && /copy\(frontmatter,\s*COPY_ALL_FEEDBACK_KEY\)/.test(src), '缺复制整段（fm-copy-all）')
  assert(/rowFeedbackKey\(index\)/.test(src), '行复制回显键未按索引隔离（同名 key 重复行互不独立）')
  assert(/kv-grid fm-grid/.test(src), '缺 kv-grid fm-grid 键值网格')
  assert(/v-for="\(entry, index\) in entries"/.test(src) && /data-testid="fm-row-copy"/.test(src), '缺键值行逐行复制钮')
  assert(/useCopy\(/.test(src), '复制未复用 useCopy 机制')
  const zh = read('packages/ui/src/locale/zh-CN/panel.ts')
  const en = read('packages/ui/src/locale/en-US/panel.ts')
  assert(/frontmatter:\s*'FRONTMATTER'/.test(zh) && /frontmatter:\s*'FRONTMATTER'/.test(en), 'locale 双侧缺 FRONTMATTER 文案')
})

check('frontmatter 不进入 Markdown 正文（两处均以剥后 body 传 MarkdownRenderer）', () => {
  const detail = read(DETAIL)
  assert(/markdownDoc\.value\s*\?\s*markdownDoc\.value\.body\s*:\s*props\.state\.content/.test(detail) || /markdownDoc\s*\?\s*markdownDoc\.body\s*:\s*state\.content/.test(detail), 'DetailPane Markdown 正文未使用剥离 frontmatter 后的 body')
  assert(/<FrontmatterBlock[\s\S]*?frontmatter/.test(detail), 'DetailPane 未渲染共用 FrontmatterBlock')
  const doc = read(DOC)
  assert(/function applyParsedDoc[\s\S]*?skillContent\.value = body/.test(doc), 'CommandDocPanel 正文未使用剥离 frontmatter 后的 body')
  assert(/<FrontmatterBlock[\s\S]*?:entries="skillFrontmatterEntries"/.test(doc), 'CommandDocPanel frontmatter 未用共用 FrontmatterBlock')
})

check('DetailPane：无 detail-filename 重复展示；预览头贴在二级 tab 条下 min-h 42 + hairline 无外层 card', () => {
  const src = read(DETAIL)
  assert(!src.includes('detail-filename'), 'DetailPane 仍出现 detail-filename')
  assert(!src.includes('detail-copy-filename'), 'DetailPane 仍出现 detail-copy-filename')
  assert(!src.includes('<ItabStrip'), 'DetailPane 不应自带二级 tab 条（统一由 FilesPanel 承载）')
  assert(/data-testid="detail-head"/.test(src), 'DetailPane 缺预览头 detail-head')
  const rootTag = src.match(/<div class="([^"]*)" data-testid="detail-pane-content">/)
  assert(rootTag, 'DetailPane 根容器未找到')
  assert(!/\bborder\b/.test(rootTag[1]) && !/rounded/.test(rootTag[1]), 'DetailPane 根容器不应有外层 card 边框/圆角')
  const headIdx = src.indexOf('data-testid="detail-head"')
  assert(headIdx >= 0, 'detail-head 未找到')
  const headTag = src.slice(src.lastIndexOf('<div', headIdx), src.indexOf('>', headIdx))
  assert(/min-h-\[42px\]/.test(headTag), '预览头缺 min-h-[42px]')
  assert(/border-b border-hairline/.test(headTag), '预览头缺底边 hairline')
  assert(/data-testid="detail-path"/.test(src) && /:title="absolutePath"/.test(src), '预览头缺路径（title 绝对路径）')
  assert(/data-testid="detail-git-status"/.test(src), '预览头缺仓库内状态徽标')
  assert(/data-testid="detail-diffstat"/.test(src), '预览头缺增删统计')
  assert(/data-testid="detail-outside-chip"/.test(src) && /data-testid="detail-outside-icon"/.test(src), '缺仓库外 chip/图标')
  assert(/data-testid="detail-view-toggle"/.test(src), '缺原文/差异分段切换')
  assert(/data-testid="detail-copy-path"/.test(src) && /var\(--ctl-h-sm\)/.test(src), '缺复制路径钮 28px')
  assert(/panel\.detail\.original/.test(src) && /panel\.detail\.tabDiff/.test(src), '分段切换应为原文/差异')
  assert(/panel\.detail\.outsideRepo/.test(src), '缺「仓库外」chip 文案键')
  assert(/panel\.detail\.emptyTitle/.test(src) && /panel\.detail\.emptyHint/.test(src), '空态缺「未打开文件」两行文案键')
  const zh = read('packages/ui/src/locale/zh-CN/panel.ts')
  assert(/emptyTitle:\s*'未打开文件'/.test(zh) && /emptyHint:\s*'在 Git 面板点击文件，或从对话里的链接打开预览'/.test(zh), 'zh-CN 空态文案不符')
})

check('DetailPane 保留 DiffView / CodeBlock / MarkdownRenderer / 选区引用接线', () => {
  const src = read(DETAIL)
  assert(/<DiffView/.test(src) && /data-testid="detail-diff"/.test(src), 'DetailPane 缺 DiffView 接线')
  assert(/<CodeBlock/.test(src) && /data-testid="detail-code"/.test(src), 'DetailPane 缺 CodeBlock 接线')
  assert(/<MarkdownRenderer/.test(src) && /data-testid="detail-markdown"/.test(src), 'DetailPane 缺 MarkdownRenderer 接线')
  assert(/data-testid="detail-selection-bubble"/.test(src) && /injectSelectionToCurrent/.test(src), 'DetailPane 缺选区引用气泡接线')
  assert(/data-testid="detail-inject-file"/.test(src) && /requestInjection\(/.test(src), 'DetailPane 缺文件引用注入接线')
  assert(/data-testid="detail-image"/.test(src) && /data-testid="detail-binary"/.test(src), 'DetailPane 缺图片/二进制预览')
})

check('CommandDocPanel：无独立 <header>/带边框元信息卡；head 在二级 tab 下容器；保留四态加载/打开目录/刷新链', () => {
  const src = read(DOC)
  assert(!/<header/.test(src), 'CommandDocPanel 仍有独立 <header>')
  assert(!/border border-border/.test(src), 'CommandDocPanel 仍有带边框元信息卡（border border-border）')
  assert(!/bg-surface-hover px-3 py-1\.5/.test(src), 'CommandDocPanel 仍残留旧元信息卡头部')
  assert(/data-testid="command-doc-head"/.test(src), 'CommandDocPanel 缺 head 容器 command-doc-head')
  const headIdx = src.indexOf('data-testid="command-doc-head"')
  const headTag = src.slice(src.lastIndexOf('<div', headIdx), src.indexOf('>', headIdx))
  assert(/border-b border-hairline/.test(headTag), 'command-doc-head 应贴二级 tab 条下（底边 hairline）')
  assert(!/\brounded-(md|sm)\b[^"]*border\b/.test(headTag), 'command-doc-head 不应是边框卡片')
  // 四态加载 / 打开目录 / 实时刷新链不可删（F36）
  assert(/command-doc-loading/.test(src) && /command-doc-load-failed/.test(src) && /command-doc-open-dir/.test(src), 'CommandDocPanel 缺四态加载/打开目录')
  assert(/reloadSkillDoc/.test(src) && /file:changed/.test(src) && /registerVisibleFace/.test(src), 'CommandDocPanel 缺失效重读/实时刷新链')
  assert(/panel\.command\.loadFailed/.test(src) && /panel\.command\.noDocBody/.test(src), 'CommandDocPanel 缺失败态/空正文态文案')
})

check('FilesPanel：ItabStrip 二级 tab 承载文件多页签 + 单活跃 doc 条目；关闭 doc 清 transient commandName', () => {
  const src = read(FILES)
  assert(/<ItabStrip/.test(src), 'FilesPanel 未用 ItabStrip 承载二级 tab')
  assert(/item-test-id="detail-tab"/.test(src) && /close-test-id="detail-tab-close"/.test(src), 'FilesPanel 缺 detail-tab / detail-tab-close testid 语义')
  assert(/data-testid="detail-pane"/.test(src), 'FilesPanel 根缺 detail-pane testid（e2e 根约定）')
  assert(/detailItemAttrs|filesItemAttrs/.test(src) && /'data-path'/.test(src) && /'data-active'/.test(src), 'FilesPanel 缺 data-path/data-active 语义')
  assert(/useDetailPane\(/.test(src) && /setupLiveInvalidation\(\)/.test(src), 'FilesPanel 未复用 useDetailPane 加载链')
  assert(/selectedCommandName\.value = null/.test(src), '关闭 doc 条目未清理 transient commandName')
  assert(/DOC_TAB_KEY/.test(src) && /closable:\s*true/.test(src), 'FilesPanel 缺 doc 条目/可关闭文件页签')
  assert(/<CommandDocPanel[^>]*session-id/.test(src) && /<DetailPane[^>]*session-id/.test(src), 'FilesPanel 未挂载 CommandDocPanel/DetailPane')
  assert(/from '@\/components\/panel\/DetailPane\.vue'/.test(src) || /import\('@\/components\/panel\/DetailPane\.vue'\)/.test(src), 'FilesPanel 未懒加载 DetailPane')
  const zh = read('packages/ui/src/locale/zh-CN/panel.ts')
  assert(/outsideRepo:\s*'仓库外'/.test(zh), 'zh-CN 缺「仓库外」文案')
})

if (failures.length > 0) {
  console.error('DRAWER_B5_FAIL')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('DRAWER_B5_OK')
