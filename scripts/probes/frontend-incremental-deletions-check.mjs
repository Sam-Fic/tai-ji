/**
 * T18 frontend-incremental-deletions-check —— 删除清单 7 项静态扫描轻量验收探针。
 *
 * 验收（acceptance.md T18）：exit 0 且逐字输出 `DELETIONS_VERIFIED`。
 *
 * 七项判定（G6 死代码清零 / F20）：
 * ① fileTree dirChangeCounts / rebuildDirChangeCounts / getDirChangeCount 生产命中 0
 *    （renderer stores/composables/components，注释剔除后——残留注释提及不算生产命中）；
 * ② fileTree `new Map(xxx.value)` 整表替换形态 0 命中（C2/E15：per-session 分区一律
 *    响应式 Map keyed set/delete，禁「整 Map 不可变替换」写法）；
 * ③ `replaySubscribeSnapshot` 全仓生产引用 0（缺口①：独立分叉回放函数退役，
 *    统一 replaySubscribeReply；扫描 packages / apps / extensions 生产源码，测试文件排除）；
 * ④ useForkNoticeEffect.ts `deep: true` 0 命中（W5：core session store 浅层不可变替换
 *    落地后，fork notice watch 无需深度追踪）；
 * ⑤ store.ts 无缓存 truncateToolOutputBatch( 调用（与 T16 同款正则，独立复核）；
 * ⑥ renderer fileTree 驱逐挂接在场（registerSessionEviction——反向确认：删除项不殃及
 *    驱逐联动）；
 * ⑦ 桌面 MessageStream / 移动 MobileMessageStream 同族驱逐挂接在场（桌面经
 *    use-turn-cache-eviction 组装 bindTurnCacheEviction，移动直挂 registerSessionEviction）。
 *
 * 运行：node scripts/probes/frontend-incremental-deletions-check.mjs（cwd = 仓库根）。
 * 退出码：PASS=0 / FAIL=1。零定时器；不改生产代码。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const failures = []
const notes = []

/** 剔除块注释与行注释（行注释仅剥「非协议://」形态防误伤 URL 字面量） */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => {
      const idx = line.indexOf('//')
      if (idx === -1) return line
      const before = line.slice(0, idx)
      return before.endsWith(':') ? line : before
    })
    .join('\n')
}

const CODE_EXT = ['.ts', '.tsx', '.vue', '.js', '.mjs']
const TEST_DIR_NAMES = ['__tests__', '__mocks__', 'node_modules', 'dist', 'test-results']

/** 递归收集生产源码文件（排除测试目录与测试文件命名形态） */
function collectFiles(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (TEST_DIR_NAMES.includes(entry.name)) continue
      collectFiles(full, out)
    } else if (
      CODE_EXT.some((ext) => entry.name.endsWith(ext)) &&
      !/\.(test|spec)\.(ts|tsx|js|mjs)$/.test(entry.name)
    ) {
      out.push(full)
    } else if (statSync(full).isFile() && entry.name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out
}

/** 在文件集内扫描正则，返回命中文件清单 */
function scanFiles(files, regex, label) {
  const hits = []
  for (const file of files) {
    const text = stripComments(readFileSync(file, 'utf8'))
    if (regex.test(text)) hits.push(relative(REPO_ROOT, file))
  }
  if (hits.length > 0) {
    failures.push(`${label}：${hits.length} 处生产命中（期望 0）→ ${hits.join(', ')}`)
  }
  notes.push(`${label}：命中 ${hits.length} 处`)
  return hits
}

// ── 扫描范围 ────────────────────────────────────────────────────────────────
const rendererSrc = join(REPO_ROOT, 'packages', 'renderer', 'src')
const fileTreeStore = join(rendererSrc, 'stores', 'fileTree.ts')
const forkNoticeEffect = join(rendererSrc, 'composables', 'effects', 'useForkNoticeEffect.ts')
const coreStore = join(REPO_ROOT, 'packages', 'core', 'src', 'domain', 'chat', 'store.ts')

const fileTreeSource = stripComments(readFileSync(fileTreeStore, 'utf8'))

// ① dirChangeCounts 族生产命中 0（renderer 三目录，注释剔除后）
scanFiles(
  [
    ...collectFiles(join(rendererSrc, 'stores')),
    ...collectFiles(join(rendererSrc, 'composables')),
    ...collectFiles(join(rendererSrc, 'components')),
  ],
  /dirChangeCounts|rebuildDirChangeCounts|getDirChangeCount/,
  '① dirChangeCounts 族',
)

// ② fileTree `new Map(xxx.value)` 整表替换形态 0 命中
{
  const hits = [...fileTreeSource.matchAll(/new\s+Map\s*\([^)]*\.value/g)]
  if (hits.length > 0) {
    failures.push(
      `② fileTree new Map(xxx.value) 整表替换形态 ${hits.length} 处（期望 0）→ 行 ` +
        hits.map((m) => fileTreeSource.slice(0, m.index).split('\n').length).join(', '),
    )
  }
  notes.push(`② fileTree new Map(xxx.value) 整表替换：命中 ${hits.length} 处`)
}

// ③ replaySubscribeSnapshot 全仓生产引用 0（packages / apps / extensions 生产源码）
scanFiles(
  [
    ...collectFiles(join(REPO_ROOT, 'packages')),
    ...collectFiles(join(REPO_ROOT, 'apps', 'electron')),
    ...collectFiles(join(REPO_ROOT, 'extensions')),
  ],
  /replaySubscribeSnapshot/,
  '③ replaySubscribeSnapshot',
)

// ④ useForkNoticeEffect.ts deep: true 0 命中
{
  const text = stripComments(readFileSync(forkNoticeEffect, 'utf8'))
  const hits = [...text.matchAll(/deep:\s*true/g)]
  if (hits.length > 0) {
    failures.push(`④ useForkNoticeEffect.ts deep:true ${hits.length} 处（期望 0）`)
  }
  notes.push(`④ useForkNoticeEffect deep:true：命中 ${hits.length} 处`)
}

// ⑤ store.ts 无缓存 truncateToolOutputBatch( 调用（T16 同款正则独立复核）
{
  const text = readFileSync(coreStore, 'utf8')
  const hits = [...text.matchAll(/\btruncateToolOutputBatch(?!Cached)\s*\(/g)]
  if (hits.length > 0) {
    failures.push(
      `⑤ store.ts 无缓存 truncateToolOutputBatch( ${hits.length} 处（期望 0）→ 行 ` +
        hits.map((m) => text.slice(0, m.index).split('\n').length).join(', '),
    )
  }
  notes.push(`⑤ store.ts 无缓存 truncate 调用：命中 ${hits.length} 处`)
}

// ⑥ renderer fileTree 驱逐挂接在场（反向确认）
{
  const hits = [...fileTreeSource.matchAll(/registerSessionEviction\s*\(/g)]
  if (hits.length === 0) {
    failures.push('⑥ fileTree registerSessionEviction 驱逐挂接缺失（期望 ≥1 处在场）')
  }
  notes.push(`⑥ fileTree 驱逐挂接：${hits.length} 处在场`)
}

// ⑦ 桌面 MessageStream / 移动 MobileMessageStream 同族驱逐挂接在场
{
  const desktopStream = join(rendererSrc, 'components', 'panel', 'MessageStream.vue')
  const desktopTurnCacheEviction = join(rendererSrc, 'composables', 'panel', 'use-turn-cache-eviction.ts')
  const mobileStream = join(REPO_ROOT, 'packages', 'mobile-renderer', 'src', 'views', 'MobileMessageStream.vue')

  const desktopText = stripComments(readFileSync(desktopStream, 'utf8'))
  const turnCacheText = stripComments(readFileSync(desktopTurnCacheEviction, 'utf8'))
  const mobileText = stripComments(readFileSync(mobileStream, 'utf8'))

  if (!/bindTurnCacheEviction|use-turn-cache-eviction/.test(desktopText)) {
    failures.push('⑦ 桌面 MessageStream.vue 未挂接 bindTurnCacheEviction（期望在场）')
  }
  if (!/registerSessionEviction\s*\(/.test(turnCacheText)) {
    failures.push('⑦ use-turn-cache-eviction.ts 缺 registerSessionEviction 注册点（期望在场）')
  }
  if (!/registerSessionEviction\s*\(/.test(mobileText)) {
    failures.push('⑦ MobileMessageStream.vue 缺 registerSessionEviction 挂接（期望在场）')
  }
  notes.push('⑦ 桌面/移动消息流驱逐挂接：在场')
}

for (const note of notes) console.log(`[check] ${note}`)
if (failures.length > 0) {
  console.error('FAIL frontend-incremental-deletions-check:')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('DELETIONS_VERIFIED')
console.log('PASS frontend-incremental-deletions-check')
