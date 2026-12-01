#!/usr/bin/env node
// 注释清理候选扫描器：找出「what 型」注释候选（描述做什么、代码可自解释的）。
//
// 这是启发式：只负责圈出候选，判定权在人工/agent。两类误报都接受：
//   - 命中但其实是 why（worker 保留）
//   - 未命中但确实是废话（漏扫，后续轮次再收）
//
// 判据来自 AGENTS.md：注释写「为什么」，代码自解释就不写。
// 保留词表 = why / 协议 / 事故 / 约束 / 工具消费标记的特征词。
//
// 用法：node scripts/scan-what-comments.mjs <roots...> [--json]
// 输出：按候选行数降序的文件清单（stdout），--json 时输出结构化数组。

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = process.cwd()
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'coverage', '__tests__', 'test-results',
  '.git', 'resources', 'fixtures', 'snapshots', 'generated',
])
const EXTENSIONS = new Set(['.ts', '.tsx', '.vue', '.mjs', '.js', '.cjs'])

/** 命中这些特征 = 大概率是 why / 协议 / 工具消费，不标记。 */
const KEEP_RE = new RegExp(
  [
    '因为', '所以', '原因', '为什么', '为何', '坑', '注意', '陷阱', '必须', '禁止',
    '不能', '不要', '无法', '否则', '避免', '防止', '历史', '事故', '先例', '教训',
    '登记', '裁决', '约束', '协议', '契约', 'SSOT', '单源', '唯一', '权威', '不变量',
    '保证', '语义', '性能', '成本', '风险', '窗口', '竞态', '时序', '回退', '兜底',
    '幂等', '必达', '对账', '漂移', '代价', '权衡', '取舍', '边界', '豁免', '白名单',
    '改为', '重构', '回归', '误判', '假绿', '假话', '泄漏', '丢失', '删除前',
    '\\[HISTORICAL\\]', '\\[MANDATORY\\]', 'oe-exempt', 'taste:', // eslint-disable -- KEEP_RE 词表条目：识别既有标记行以保留，非新增豁免
    '@ts-expect-error', '@ts-ignore', 'FIXME', 'TODO', 'HACK', 'WORKAROUND', 'NOTE',
    'ADR-\\d+', 'PS-\\d+', 'C-[a-z]+-\\d+', 'ADR \\d+', 'MF-\\d+', 'U\\d+', 'D\\d+',
    'because', 'reason', 'why', 'must', 'cannot', 'never', 'avoid', 'prevent',
    'workaround', 'deprecat', 'legacy', 'invariant', 'contract', 'protocol',
    // 结构性文档头（文件级注释是架构叙事，整段保留，只有行内废话才删）
    '^\\s*\\*\\s*@',
  ].join('|'),
)

/** what 型动词开头（中文/英文）才标记——纯符号行、段落分隔不标记。 */
const WHAT_RE = new RegExp(
  '^(//+|\\*|<!--|#!)?\\s*(?:' +
    [
      '设置', '获取', '读取', '写入', '初始化', '调用', '创建', '遍历', '检查', '更新',
      '删除', '返回', '计算', '注册', '加载', '保存', '渲染', '处理', '执行', '判断',
      '校验', '构造', '解析', '拼接', '清理', '重置', '拷贝', '复制', '移动', '打开',
      '关闭', '订阅', '发送', '接收', '等待', '过滤', '排序', '分组', '合并', '拆分',
      '转换', '格式化', '映射', '注入', '挂载', '卸载', '触发', '广播', '监听', '断言',
      '比较', '统计', '聚合', '去重', '裁剪', '展开', '折叠', '缓存', '预取', '刷新',
      '同步', '记录', '收集', '提供', '使用', '采用', '通过', '根据', '按照', '基于',
      '这里', '此处', '该', '本', '如果', '若', '当', '在', '为', '是', '有', '无',
      'Get\\w*', 'Set\\w*', 'Init\\w*', 'Create\\w*', 'Update\\w*', 'Delete\\w*',
      'Remove\\w*', 'Check\\w*', 'Parse\\w*', 'Build\\w*', 'Render\\w*', 'Handle\\w*',
      'Process\\w*', 'Run\\w*', 'Load\\w*', 'Save\\w*', 'Fetch\\w*', 'Send\\w*',
      'Read\\w*', 'Write\\w*', 'Compute\\w*', 'Register\\w*', 'Call\\w*', 'Use\\w*',
      'If\\w*', 'When\\w*', 'For\\w*', 'The\\w*', 'This\\w*', 'Do\\w*', 'Make\\w*',
    ].join('|') +
    ')',
)

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    let st
    try {
      st = statSync(p)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue
      yield* walk(p)
      continue
    }
    if (EXTENSIONS.has(name.slice(name.lastIndexOf('.')))) yield p
  }
}

/** 块注释边界跟踪（斜杠星开闭与 HTML 注释开闭）：返回处理该行后的块内状态。 */
function advanceBlockState(trimmed, inBlock) {
  if (trimmed.startsWith('/**') || trimmed.startsWith('/*')) return !trimmed.endsWith('*/') || trimmed === '*/'
  if (inBlock && trimmed.endsWith('*/')) return false
  if (trimmed.startsWith('<!--') && !trimmed.endsWith('-->')) return true
  if (inBlock && trimmed.endsWith('-->')) return false
  return inBlock
}

/** 该行是否注释行（行注释 / 块注释行 / 块内行）。 */
function isCommentLine(trimmed, inBlock) {
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('<!--') || inBlock
}

/** 命中判定：去标记前缀后，保留词未命中且 what 动词开头（长度门槛同原口径）。 */
function isWhatComment(trimmed) {
  if (trimmed.length < 4) return false
  const content = trimmed.replace(/^(\/\/+|\*+|<!--|-->|\*)\s*/, '')
  if (content.length < 3) return false
  // 保留词命中 = why / 协议 / 工具消费，不标记
  if (KEEP_RE.test(content) || KEEP_RE.test(trimmed)) return false
  // what 动词开头才标记
  return WHAT_RE.test(content)
}

function scanFile(file) {
  const text = readFileSync(file, 'utf8')
  const lines = text.split('\n')
  const hits = []
  let inBlock = false
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    inBlock = advanceBlockState(trimmed, inBlock)
    if (!isCommentLine(trimmed, inBlock)) continue
    if (!isWhatComment(trimmed)) continue
    hits.push({ line: i + 1, text: trimmed.slice(0, 80) })
  }
  return { file: relative(ROOT, file), lines: lines.length, hits }
}

function main() {
  const args = process.argv.slice(2)
  const asJson = args.includes('--json')
  const roots = args.filter((a) => !a.startsWith('--'))
  const results = []
  for (const root of roots) {
    const abs = join(ROOT, root)
    let st
    try {
      st = statSync(abs)
    } catch {
      console.error(`skip missing: ${root}`)
      continue
    }
    for (const file of st.isDirectory() ? walk(abs) : [abs]) {
      const r = scanFile(file)
      if (r.hits.length >= 3) results.push(r) // 至少 3 处候选才算值得派工
    }
  }
  results.sort((a, b) => b.hits.length - a.hits.length)
  const total = results.reduce((n, r) => n + r.hits.length, 0)
  if (asJson) {
    console.log(JSON.stringify(results.map(({ file, lines, hits }) => ({ file, lines, hits: hits.length }))))
    return
  }
  for (const r of results) console.log(`${String(r.hits.length).padStart(4)}  ${r.file}  (${r.lines} 行)`)
  console.error(`\n${results.length} 个文件、${total} 处候选（≥3 处/文件才列入）`)
}

main()
