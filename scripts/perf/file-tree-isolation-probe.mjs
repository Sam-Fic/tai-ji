/**
 * T13 file-tree-isolation-probe —— fileTree 单键隔离轻量验收探针（零 app 依赖）。
 *
 * 验收（acceptance.md T13）：exit 0 且逐字输出
 *   CROSS_SESSION_FILEVIEW_RECOMPUTE_0 / DIR_CHANGE_COUNTS_ABSENT
 *
 * 驱动对象 = packages/renderer/src/stores/fileTree.ts 真实 pinia store（headless 装载：
 * pinia 经 setActivePinia 挂载；store 的 `@/` 别名 import 经本探针注册的 module resolve
 * hook 桥接到 packages/renderer/src——非降级路径，FileView 派生链整体真驱动）。
 *
 * 验证：
 * ① 跨会话零重算：会话 B 的 FileView 可见行派生（projectVisibleRows——W28 唯一
 *    「树 → 可见行」派生点，FileView 用 computed 包裹的同构形态）包成裸 computed 计数；
 *    会话 A 展开目录（addExpanded + setNodeState children merge）/ 刷新 tree（setTree）/
 *    overlay 回写 / 选中文件各写若干次，B 重算 = 0（C2/E15 keyed 写、零整表替换）；
 *    B 自身 overlay 写入正常唤醒（活性自证）。
 * ② dirChangeCounts 死代码清零：renderer 源码（注释剔除后）零生产命中。
 *
 * 运行：node --import tsx scripts/perf/file-tree-isolation-probe.mjs（cwd = 仓库根）。
 * 退出码：PASS=0 / FAIL=1。零定时器；不改生产代码。
 */
import { register } from 'node:module'
import { readdirSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { computed, effectScope } from 'vue'

const PROBE_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(PROBE_DIR, '..', '..')
const RENDERER_SRC = join(REPO_ROOT, 'packages', 'renderer', 'src')

// `@/` 别名桥接 hook（tsx 默认不应用 renderer 子包 tsconfig 的 paths；data: URL 单文件
// loader，把 `@/x` 解析到 packages/renderer/src/x.ts——仅本探针进程内生效，零生产侵入）
const hookSource = `
import { pathToFileURL } from 'node:url'
const BASE = ${JSON.stringify(RENDERER_SRC)}
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@/')) {
    const rest = specifier.slice(2)
    for (const suffix of ['.ts', '.tsx', '/index.ts']) {
      try {
        return await nextResolve(pathToFileURL(BASE + '/' + rest + suffix).href, context)
      } catch {}
    }
  }
  return nextResolve(specifier, context)
}
`
register('data:text/javascript,' + encodeURIComponent(hookSource), pathToFileURL(import.meta.url))

/** 探针内轻量断言（失败累积，末尾统一裁决退出码） */
const failures = []
function check(cond, label) {
  if (!cond) failures.push(label)
  return cond
}

// headless 装载真实 pinia store
const { createPinia, setActivePinia } = await import('pinia')
setActivePinia(createPinia())
const { useFileTreeStore, projectVisibleRows } = await import(
  pathToFileURL(join(REPO_ROOT, 'packages', 'renderer', 'src', 'stores', 'fileTree.ts')).href
)

const scope = effectScope(true)
const store = scope.run(() => useFileTreeStore())

// ── 测试树 ──────────────────────────────────────────────────────────────────
const dirOf = (path, name, children) => ({ path, name, type: 'dir', children })
const fileOf = (path, name) => ({ path, name, type: 'file' })

/** 会话 B 播种：树 + 展开态 + 子节点已加载 + overlay（派生链输入齐备） */
function seedSession(sid, rootName) {
  store.setTree(sid, [dirOf(`${rootName}/src`, 'src'), fileOf(`${rootName}/README.md`, 'README.md')])
  store.addExpanded(sid, `${rootName}/src`)
  store.setNodeState(sid, `${rootName}/src`, { status: 'loaded' }, [
    fileOf(`${rootName}/src/a.ts`, 'a.ts'),
    fileOf(`${rootName}/src/b.ts`, 'b.ts'),
  ])
  store.setGitOverlay(sid, [{ path: `${rootName}/src/a.ts`, status: 'modified', additions: 2, deletions: 1 }])
}
seedSession('s-a', 'pa')
seedSession('s-b', 'pb')

// ── ① 会话 B 的 FileView 可见行派生（projectVisibleRows 真驱动，computed 计数）──
let bComputes = 0
const bRows = scope.run(() =>
  computed(() => {
    bComputes += 1
    return projectVisibleRows(store.getTree, store.getExpanded, store.getGitOverlay, store.filterText, 's-b', store.getNodeState)
  }),
)
const baseline = bRows.value
check(bComputes === 1, `B 基线计算次数 ${bComputes}（期望 1）`)
check(baseline.length >= 4, `B 可见行数 ${baseline.length}（播种树应产出 ≥4 行）`)
check(baseline.some((r) => r.path === 'pb/src/a.ts'), 'B 派生行缺已加载子节点（播种不完整）')

const baseBComputes = bComputes

// 会话 A 写入族 1：刷新 tree（setTree keyed 写）
store.setTree('s-a', [dirOf('pa/src2', 'src2'), fileOf('pa/CHANGELOG.md', 'CHANGELOG.md')])
// 会话 A 写入族 2：展开目录（expandedPaths keyed 写）
store.addExpanded('s-a', 'pa/src2')
// 会话 A 写入族 3：节点加载态 + children merge（nodeStates keyed 写 + 深层树内属性赋值）
store.setNodeState('s-a', 'pa/src2', { status: 'loaded' }, [fileOf('pa/src2/x.ts', 'x.ts')])
// 会话 A 写入族 4：git overlay 回写（gitOverlay keyed 写）
store.setGitOverlay('s-a', [{ path: 'pa/src2/x.ts', status: 'added' }])
// 会话 A 写入族 5：选中文件 + detail tab 注入（selectedPaths/detailTabs 分区写）
store.selectFile('s-a', 'pa/src2/x.ts')
// 会话 A 写入族 6：失效接口（nodeStates loaded→invalidated，K-9 跨 store 失效链）
store.invalidate('s-a', ['pa/src2'])

// Vue 3.5 computed 惰性：写入只置脏，读取 .value 才重算——先读后计数，计数才有意义
const afterA = bRows.value
const deltaAfterA = bComputes - baseBComputes
check(deltaAfterA === 0, `A 展开目录/刷新 tree/overlay/选中后 B FileView 重算 ${deltaAfterA} 次（期望 0）`)
check(afterA === baseline, 'B 可见行引用被连带失效（应与基线引用恒等）')

// 活性自证：B 自身 overlay 写入正常唤醒（防「computed 没挂上依赖」假绿）
store.setGitOverlay('s-b', [{ path: 'pb/src/b.ts', status: 'modified', additions: 9, deletions: 0 }])
const refreshed = bRows.value
check(bComputes > baseBComputes, `B 自身 overlay 写入未唤醒 FileView computed（${bComputes} vs ${baseBComputes}）`)
check(refreshed !== baseline, 'B overlay 更新后可见行引用未换新（活性对照失效）')
check(refreshed.some((r) => r.gitStatus?.path === 'pb/src/b.ts'), 'B overlay 更新未反映到派生行（活性对照失效）')

// ── ② dirChangeCounts 死代码清零（renderer src 注释剔除后零生产命中）──────────

/** 剔除块注释与行注释（探针级扫描预处理；行注释仅剥「非协议://」形态防误伤 URL） */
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

const SCAN_DIRS = [join(RENDERER_SRC, 'stores'), join(RENDERER_SRC, 'composables'), join(RENDERER_SRC, 'components')]
const SCAN_EXT = ['.ts', '.vue']
const hits = []
function scanDir(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue
      scanDir(full)
    } else if (SCAN_EXT.some((ext) => entry.name.endsWith(ext))) {
      const text = stripComments(readFileSync(full, 'utf8'))
      if (/dirChangeCounts|rebuildDirChangeCounts|getDirChangeCount/.test(text)) hits.push(full)
    }
  }
}
for (const dir of SCAN_DIRS) scanDir(dir)
check(hits.length === 0, `dirChangeCounts 生产命中 ${hits.length} 处（期望 0）：${hits.join(', ')}`)
console.log(`[dirChangeCounts] 扫描 renderer stores/composables/components（注释剔除后）：命中 ${hits.length} 处`)

if (failures.length > 0) {
  console.error('FAIL file-tree-isolation-probe:')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('CROSS_SESSION_FILEVIEW_RECOMPUTE_0')
console.log('DIR_CHANGE_COUNTS_ABSENT')
console.log('PASS file-tree-isolation-probe')
