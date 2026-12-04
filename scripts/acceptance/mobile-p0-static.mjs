#!/usr/bin/env node
/**
 * mobile-v3 P0 静态探针（acceptance.md 轻量 case 的机器判据，随交付物入库）。
 *
 * 用法：
 *   node scripts/acceptance/mobile-p0-static.mjs --check <id>   单检（acceptance 各行命令形态）
 *   node scripts/acceptance/mobile-p0-static.mjs                无参数 = 跑全部检查（供人工）
 *
 * 输出契约：命中 `[PASS] <id>` exit 0；失败 `[FAIL] <id> <原因>` exit 1；
 * 未实现（后续枝）`[SKIP] <id> not-implemented` exit 0——登记骨架不红已实现两检，
 * 实现到位后由对应枝把 SKIP 换成真检查。
 *
 * 检查形态全部只读：读任务仓源文件 + `git diff --exit-code <基线> -- <路径>`，
 * 不写任何文件、零 npm 依赖（node 内置模块）。
 *
 * 检 id × 实现状态（acceptance.md S1/S2-3 与 M1/D1/D2/D3-1..3/R1/R3-1/P1/P2-01）：
 *   shared-unchanged            已实现（枝 0 snapshot-baseline，S1 桌面零回归文件级证据）
 *   chat-view-deps-frozen       已实现（枝 0 snapshot-baseline，S2-3 ChatViewDeps 键集冻结）
 *   sheet-vocabulary            已实现（枝 1 sheet-manager-typed，M1：SheetName 词表封闭）
 *   tool-detail-wiring          未实现（后续枝 tool-detail-sheet，D1）
 *   tool-output-readonly        未实现（后续枝 tool-detail-sheet，D2）
 *   sheets-readonly             未实现（后续枝 diff-review-sheet，R1）
 *   pending-predicate-parity    未实现（后续枝 pending-entries，P1）
 *   sheet-manager-named-tests   已实现（枝 1 sheet-manager-typed，M2-2：裁决点用例名钉住）
 *   tool-detail-status-vocabulary 未实现（后续枝 tool-detail-sheet，D3-1）
 *   tool-detail-plain-render    未实现（后续枝 tool-detail-sheet，D3-2）
 *   tool-detail-named-tests     未实现（后续枝 tool-detail-sheet，D3-3）
 *   diff-review-named-tests     未实现（后续枝 diff-review-sheet，R3-1）
 *   pending-row-derivation      未实现（后续枝 pending-entries，P2-01）
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..')

/** 基线提交：mobile-v3 P0 范围基线（快照 fixture 字节基线 + 禁改文件零 diff 判据锚） */
const BASE_COMMIT = '54723b4d4'

const UI_CHAT = 'packages/ui/src/features/chat'
const PATHS = {
  baselineFixture: `${UI_CHAT}/__tests__/__fixtures__/chat-desktop-default.html`,
  newFixture: `${UI_CHAT}/__tests__/__fixtures__/chat-desktop-process-changeset.html`,
  chatViewDeps: `${UI_CHAT}/chat-view-deps.ts`,
  useChatViewDeps: 'packages/renderer/src/composables/panel/useChatViewDeps.ts',
  toolCallDetailPanel: 'packages/renderer/src/components/panel/ToolCallDetailPanel.vue',
  markdownRenderer: `${UI_CHAT}/MarkdownRenderer.vue`,
  processAggregateDir: `${UI_CHAT}/process-aggregate`,
  mobileMessageStream: 'packages/mobile-renderer/src/views/MobileMessageStream.vue',
  sheetManager: 'packages/mobile-renderer/src/shell/sheet-manager.ts',
  sheetManagerTests: 'packages/mobile-renderer/src/shell/__tests__/sheet-manager.test.ts',
  sheetManagerTypes: 'packages/mobile-renderer/src/shell/__tests__/sheet-manager.types.ts',
  mobileShellSpec: 'packages/mobile-renderer/src/__tests__/mobile-shell.spec.ts',
}

/** S1 禁改清单（相对基线零 diff；本枝零产品代码——桌面渲染路径字节不变的证据） */
const SHARED_UNCHANGED_PATHS = [
  PATHS.processAggregateDir,
  PATHS.markdownRenderer,
  PATHS.chatViewDeps,
  PATHS.useChatViewDeps,
  PATHS.toolCallDetailPanel,
]

/**
 * ChatViewDeps 接口键冻结名单（基线 54723b4d4 现状全量键逐字登记，`?` = optional；S2-3 ③）。
 * 新增字段（含「optional、桌面不传」名义）即红——扩契约须先走 spec §4.3 第 5 条 / D12 裁决
 * 并同步更新本名单，不允许静默漂移。
 */
const CHAT_VIEW_DEPS_FROZEN_KEYS = [
  'isActive',
  'isHandingOff',
  'getChangeSetStatus',
  'isExpanded',
  'isPendingSend',
  'sessionCwdOf?',
  'probeArtifact?',
  'readArtifact?',
  'speakStateOf?',
  'toggleExpand',
  'abortBash',
  'editAndResend',
  'onRevokeMessage',
  'onForkAsk',
  'onHandoffAsk',
  'onSpeak?',
  'openDrawer',
  'supportsToolDetail?',
  'openBrowser',
  'onFileClick',
  'loadFileCandidates',
  'renderMarkdown',
  'renderMarkdownIncremental',
  'renderMermaid',
  'toolDetailRenderer?',
  'editComposerRenderer?',
  'density?',
]

// ── git / fs 只读工具 ────────────────────────────────────────────────

/** git diff --exit-code <基线> -- <paths>：无 diff → ok；有 diff → 原因带改动文件清单 */
function gitDiffCleanAgainstBase(paths) {
  const r = spawnSync('git', ['diff', '--exit-code', BASE_COMMIT, '--', ...paths], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  })
  if (r.error) return { ok: false, reason: `git 执行失败：${r.error.message}` }
  if (r.status === 0) return { ok: true }
  const changed = (r.stdout ?? '')
    .split('\n')
    .filter((l) => l.startsWith('diff --git '))
    .map((l) => l.replace(/^diff --git a\/(\S+) b\//, ''))
    .join(', ')
  return { ok: false, reason: `相对基线 ${BASE_COMMIT} 存在 diff：${changed || '(清单解析为空，见 git diff)'}` }
}

/** git log --oneline -- <path> 的提交计数（文件不存在 → -1） */
function gitCommitCount(relPath) {
  if (!existsSync(resolve(REPO_ROOT, relPath))) return -1
  const r = spawnSync('git', ['log', '--oneline', '--', relPath], { cwd: REPO_ROOT, encoding: 'utf-8' })
  if (r.error) return -1
  return (r.stdout ?? '').split('\n').filter((l) => l.trim() !== '').length
}

// ── TypeScript / Vue 源文轻解析（只认缩进键声明行，零依赖） ─────────────

/**
 * 提取块内顶层键声明（恰好 2 空格缩进的 `name?:` / `name:` 行）。
 * startLineRe 命中行视为开括号行；逐字符计配对深度，深度归零即块结束。
 * 嵌套结构（对象返回类型的 4+ 空格字段）不命中锚定缩进，天然排除。
 * 注：startLineRe 用转义形态书写，不出现关键字加标识符的相邻字面——本脚本
 * 是 pre-commit oe-assert 断言 2 的扫描对象之一，相邻字面会被误认为新增接口声明。
 */
function extractBlockKeys(relPath, startLineRe) {
  const lines = readFileSync(resolve(REPO_ROOT, relPath), 'utf-8').split('\n')
  const start = lines.findIndex((l) => startLineRe.test(l))
  if (start < 0) return { ok: false, reason: `未命中块起始行：${startLineRe}` }
  const keys = []
  let depth = 0
  let opened = false
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]
    for (const ch of line) {
      if (ch === '{') { depth++; opened = true }
      else if (ch === '}') depth--
    }
    if (i === start) continue
    if (opened && depth === 0) break
    const m = line.match(/^  ([A-Za-z_][A-Za-z0-9_]*)(\?)?:/)
    if (m) keys.push(m[1] + (m[2] ?? ''))
  }
  return { ok: true, keys }
}

// ── 登记：十三检 id 表（实现映射 + 后续枝骨架） ─────────────────────────

/** SheetName 预期九名（枝 1 后形态：删 subagentDetail 死项，新增 toolDetail/diffReview 载荷槽） */
const SHEET_NAME_EXPECTED = [
  'newTask',
  'sessionActions',
  'form',
  'permission',
  'model',
  'command',
  'subagentList',
  'toolDetail',
  'diffReview',
]

/** M2-2 裁决点用例名钉住（重构改名 = 本检红，须同 commit 更新登记；判据列定名见各行） */
const SHEET_MANAGER_NAMED_CASES = [
  // M2-2① 管理器契约（判别载荷 / 同名幂等不重放 / 焦点起点 / 三分支守卫）
  [PATHS.sheetManagerTests, ['同名重开幂等：载荷更新不重放', '焦点起点记忆', 'closeSheet 只清槽位', 'closeAutoFocus 三分支守卫', 'sheetPayloadOf 判别收窄', '分支①', '单槽覆盖']],
  // M2-2② 类型层断言文件（openSheet('subagentDetail') 编译错锚——词表封闭）
  [PATHS.sheetManagerTypes, ["openSheet('subagentDetail')"]],
  // M2-2③ App 级挂载 + 守卫绑定 + 消费方关闭两挂点
  [PATHS.mobileShellSpec, ['closeAutoFocus 三分支守卫绑定', '消费方关闭 · 路由离开 chat', '消费方关闭 · config.sessions 成员资格']],
]

// ── 检查实现 ─────────────────────────────────────────────────────────

/**
 * shared-unchanged（S1）：桌面零回归文件级证据。
 * ① 既有基线 fixture 与基线提交字节一致；② 新基线 fixture 自录制后恰一次提交触达
 * （录制后冻结——提交计数 > 1 = 被重复重录，快照防线失效）；③ 禁改 ui/renderer 文件
 * 相对基线零 diff。
 */
function checkSharedUnchanged() {
  const baselineDiff = gitDiffCleanAgainstBase([PATHS.baselineFixture])
  if (!baselineDiff.ok) return baselineDiff

  const commitCount = gitCommitCount(PATHS.newFixture)
  if (commitCount === -1) {
    return { ok: false, reason: `新基线 ${PATHS.newFixture} 不存在（先 UPDATE_SNAPSHOT=1 录制并提交）` }
  }
  if (commitCount === 0) {
    return { ok: false, reason: `新基线 ${PATHS.newFixture} 尚未提交入库（git log 计数 0）——录制后须随首 commit 冻结` }
  }
  if (commitCount > 1) {
    return { ok: false, reason: `新基线 ${PATHS.newFixture} 被提交触达 ${commitCount} 次（应为 1，录制后冻结）` }
  }

  const sharedDiff = gitDiffCleanAgainstBase(SHARED_UNCHANGED_PATHS)
  if (!sharedDiff.ok) return sharedDiff
  return { ok: true }
}

/**
 * chat-view-deps-frozen（S2-3）：ChatViewDeps 字段集冻结 + 桌面装配器零 diff
 * （supportsToolDetail 缺省语义的桌面保护）。
 * ① chat-view-deps.ts / useChatViewDeps.ts 相对基线零 diff；② useChatViewDeps.ts 零
 * supportsToolDetail / density 字样（缺省 = 有能力 / desktop）；③ ChatViewDeps 接口键集
 * = 冻结名单；④ 移动壳 deps 字面量键集 ⊆ 名单。
 */
function checkChatViewDepsFrozen() {
  const diff = gitDiffCleanAgainstBase([PATHS.chatViewDeps, PATHS.useChatViewDeps])
  if (!diff.ok) return diff

  const assembler = readFileSync(resolve(REPO_ROOT, PATHS.useChatViewDeps), 'utf-8')
  for (const word of ['supportsToolDetail', 'density']) {
    if (assembler.includes(word)) {
      return { ok: false, reason: `${PATHS.useChatViewDeps} 出现禁用字样「${word}」（桌面装配器缺省语义被触碰）` }
    }
  }

  const iface = extractBlockKeys(PATHS.chatViewDeps, /^export\s+interface\s+ChatViewDeps\s*\{/)
  if (!iface.ok) return iface
  const missing = CHAT_VIEW_DEPS_FROZEN_KEYS.filter((k) => !iface.keys.includes(k))
  const extra = iface.keys.filter((k) => !CHAT_VIEW_DEPS_FROZEN_KEYS.includes(k))
  if (missing.length > 0 || extra.length > 0) {
    const parts = []
    if (missing.length > 0) parts.push(`缺失：${missing.join(', ')}`)
    if (extra.length > 0) parts.push(`新增（未登记冻结名单）：${extra.join(', ')}`)
    return { ok: false, reason: `ChatViewDeps 接口键集偏离冻结名单——${parts.join('；')}（扩契约须走 spec §4.3 第 5 条 / D12 裁决并同步名单）` }
  }

  const literal = extractBlockKeys(PATHS.mobileMessageStream, /^const deps:\s*ChatViewDeps\s*=\s*\{/)
  if (!literal.ok) return literal
  const frozenBare = new Set(CHAT_VIEW_DEPS_FROZEN_KEYS.map((k) => k.replace(/\?$/, '')))
  const unknown = literal.keys.filter((k) => !frozenBare.has(k))
  if (unknown.length > 0) {
    return { ok: false, reason: `移动壳 deps 字面量键集超出冻结名单：${unknown.join(', ')}` }
  }
  return { ok: true }
}

/**
 * sheet-vocabulary（M1）：SheetName 词表封闭。
 * ① 词表联合成员 = 预期九名（比对集合相等，缺/多均红）；② 词表成员无 subagentDetail
 * （死项已删——SubagentSheet 两级推进在组件内不占槽；注释/文案提及合法，不在集合断言面）。
 */
function checkSheetVocabulary() {
  let src
  try {
    src = readFileSync(resolve(REPO_ROOT, PATHS.sheetManager), 'utf-8')
  } catch {
    return { ok: false, reason: `${PATHS.sheetManager} 不存在` }
  }
  const actual = [...src.matchAll(/^\s*\| '([A-Za-z]+)'\s*$/gm)].map((m) => m[1])
  const missing = SHEET_NAME_EXPECTED.filter((n) => !actual.includes(n))
  const extra = actual.filter((n) => !SHEET_NAME_EXPECTED.includes(n))
  if (missing.length > 0 || extra.length > 0) {
    const parts = []
    if (missing.length > 0) parts.push(`缺失：${missing.join(', ')}`)
    if (extra.length > 0) parts.push(`多出：${extra.join(', ')}`)
    return { ok: false, reason: `SheetName 词表偏离预期九名——${parts.join('；')}` }
  }
  return { ok: true }
}

/**
 * sheet-manager-named-tests（M2-2）：验收判据的用例名钉住（grep 断言三个测试文件存在
 * 裁决点名的用例名；改名须同 commit 更新 SHEET_MANAGER_NAMED_CASES 登记）。
 */
function checkSheetManagerNamedTests() {
  for (const [relPath, needles] of SHEET_MANAGER_NAMED_CASES) {
    const abs = resolve(REPO_ROOT, relPath)
    if (!existsSync(abs)) return { ok: false, reason: `${relPath} 不存在` }
    const src = readFileSync(abs, 'utf-8')
    const missing = needles.filter((n) => !src.includes(n))
    if (missing.length > 0) {
      return { ok: false, reason: `${relPath} 缺裁决点用例名：${missing.join(' / ')}` }
    }
  }
  return { ok: true }
}

// ── 登记：十三检 id 表（实现映射 + 后续枝骨架） ─────────────────────────

const CHECKS = {
  'shared-unchanged': { impl: checkSharedUnchanged },
  'chat-view-deps-frozen': { impl: checkChatViewDepsFrozen },
  'sheet-vocabulary': { impl: checkSheetVocabulary },
  'tool-detail-wiring': { pendingBranch: 'tool-detail-sheet' },
  'tool-output-readonly': { pendingBranch: 'tool-detail-sheet' },
  'sheets-readonly': { pendingBranch: 'diff-review-sheet' },
  'pending-predicate-parity': { pendingBranch: 'pending-entries' },
  'sheet-manager-named-tests': { impl: checkSheetManagerNamedTests },
  'tool-detail-status-vocabulary': { pendingBranch: 'tool-detail-sheet' },
  'tool-detail-plain-render': { pendingBranch: 'tool-detail-sheet' },
  'tool-detail-named-tests': { pendingBranch: 'tool-detail-sheet' },
  'diff-review-named-tests': { pendingBranch: 'diff-review-sheet' },
  'pending-row-derivation': { pendingBranch: 'pending-entries' },
}

// ── 入口 ─────────────────────────────────────────────────────────────

function runCheck(id) {
  const entry = CHECKS[id]
  if (!entry) {
    console.log(`[FAIL] ${id} 未知检 id（可用：${Object.keys(CHECKS).join(', ')}）`)
    return false
  }
  if (!entry.impl) {
    console.log(`[SKIP] ${id} not-implemented（登记骨架，实现归后续枝 ${entry.pendingBranch}）`)
    return true
  }
  const result = entry.impl()
  if (result.ok) {
    console.log(`[PASS] ${id}`)
    return true
  }
  console.log(`[FAIL] ${id} ${result.reason}`)
  return false
}

function main() {
  const argv = process.argv.slice(2)
  const checkIdx = argv.indexOf('--check')
  if (checkIdx >= 0) {
    const id = argv[checkIdx + 1]
    const ok = runCheck(id)
    process.exit(ok ? 0 : 1)
  }
  let allOk = true
  for (const id of Object.keys(CHECKS)) {
    if (!runCheck(id)) allOk = false
  }
  process.exit(allOk ? 0 : 1)
}

main()
