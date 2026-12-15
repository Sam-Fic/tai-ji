/**
 * T16 no-uncached-truncate-in-store —— packages/core chat store 静态扫描轻量验收探针。
 *
 * 验收（acceptance.md T16）：exit 0 且逐字输出 `CLEAN`。
 *
 * 扫描对象 = packages/core/src/domain/chat/store.ts（纯文本，零依赖零运行）：
 * ① 无 Cached 后缀的 `truncateToolOutputBatch(` 调用 0 处（截断全量重算残余——
 *    合法形态只有 truncateToolOutputBatchCached 缓存短路表；先匹配 `truncateToolOutputBatch`
 *    再负向排除 `Cached` 后缀，防误伤）；
 * ② `next.map((message) => ({ ...message }))` 全量克隆残余 0 处（历史消息整表克隆——
 *    增量投影 Redesign 后合法形态是 commitMessages 引用短路增量）。
 *
 * 运行：node scripts/probes/no-uncached-truncate-in-store.mjs（cwd = 仓库根）。
 * 退出码：PASS=0 / FAIL=1。零定时器；不改生产代码。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const STORE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'packages',
  'core',
  'src',
  'domain',
  'chat',
  'store.ts',
)

const source = readFileSync(STORE_PATH, 'utf8')

const failures = []

// ① 无 Cached 后缀的 truncateToolOutputBatch( 调用
// （\b 词边界防前缀碰撞；(?!Cached) 负向排除合法缓存变体 truncateToolOutputBatchCached(）
const uncachedTruncate = [...source.matchAll(/\btruncateToolOutputBatch(?!Cached)\s*\(/g)]
if (uncachedTruncate.length !== 0) {
  failures.push(
    `无缓存 truncateToolOutputBatch( 调用 ${uncachedTruncate.length} 处（期望 0）: ` +
      uncachedTruncate
        .map((m) => `行 ${source.slice(0, m.index).split('\n').length}`)
        .join(', '),
  )
}

// ② next.map((message) => ({ ...message })) 全量克隆（空白容忍的字面形态）
const fullClone = [
  ...source.matchAll(/next\.map\(\s*\(message\)\s*=>\s*\(\s*\{\s*\.\.\.message\s*\}\s*\)\s*\)/g),
]
if (fullClone.length !== 0) {
  failures.push(
    `next.map((message) => ({ ...message })) 全量克隆 ${fullClone.length} 处（期望 0）: ` +
      fullClone
        .map((m) => `行 ${source.slice(0, m.index).split('\n').length}`)
        .join(', '),
  )
}

// 阳性对照（自证扫描器有效）：store.ts 必须存在 Cached 变体调用——否则扫描对象/正则本身失效
const cachedVariants = [...source.matchAll(/\btruncateToolOutputBatchCached\s*\(/g)]
if (cachedVariants.length === 0) {
  failures.push('阳性对照失效：store.ts 未发现 truncateToolOutputBatchCached( 调用（扫描对象可能漂移）')
}

console.log(
  `[scan] store.ts: 无缓存 truncateToolOutputBatch( = ${uncachedTruncate.length}, ` +
    `全量克隆 = ${fullClone.length}, Cached 变体（合法）= ${cachedVariants.length}`,
)

if (failures.length > 0) {
  console.error('FAIL no-uncached-truncate-in-store:')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('CLEAN')
console.log('PASS no-uncached-truncate-in-store')
