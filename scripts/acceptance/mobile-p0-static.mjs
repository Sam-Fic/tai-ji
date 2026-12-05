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
 *   tool-detail-wiring          已实现（枝 3 diff-review-sheet，D1：detail 路由 + 变更集白名单）
 *   tool-output-readonly        已实现（枝 2 tool-detail-sheet，D2：只读与截断标注静态事实）
 *   sheets-readonly             已实现（枝 3 diff-review-sheet，R1：两 Sheet 零写 RPC + 降级链）
 *   pending-predicate-parity    已实现（枝 4 pending-entries，P1：待处理同源断言 + M3 permission 分量补面）
 *   sheet-manager-named-tests   已实现（枝 1 sheet-manager-typed，M2-2：裁决点用例名钉住）
 *   tool-detail-status-vocabulary 已实现（枝 2 tool-detail-sheet，D3-1：四状态词表）
 *   tool-detail-plain-render    已实现（枝 2 tool-detail-sheet，D3-2：纯文本渲染/谓词/零定时器）
 *   tool-detail-named-tests     已实现（枝 2 tool-detail-sheet，D3-3：裁决点用例名钉住）
 *   diff-review-named-tests     已实现（枝 3 diff-review-sheet，R3-1：裁决点用例名钉住）
 *   pending-row-derivation      已实现（枝 4 pending-entries，P2-01：行派生同源 + 无第二份计数）
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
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
  toolDetailSheet: 'packages/mobile-renderer/src/features/ToolDetailSheet.vue',
  toolDetailConstants: 'packages/mobile-renderer/src/features/tool-detail-sheet-constants.ts',
  toolCallLookup: 'packages/mobile-renderer/src/features/tool-call-lookup.ts',
  diffReviewSheet: 'packages/mobile-renderer/src/features/DiffReviewSheet.vue',
  diffReviewLoader: 'packages/mobile-renderer/src/features/diff-review-loader.ts',
  gitPath: 'packages/mobile-renderer/src/features/git-path.ts',
  localeZh: 'packages/mobile-renderer/src/locales/zh-CN.ts',
  localeEn: 'packages/mobile-renderer/src/locales/en-US.ts',
  mobileRendererSrc: 'packages/mobile-renderer/src',
  uiSrc: 'packages/ui/src',
  companionBridge: 'packages/mobile-renderer/src/shell/companion-bridge.ts',
  sessionsRuntime: 'packages/mobile-renderer/src/shell/sessions-runtime.ts',
  pendingTodos: 'packages/mobile-renderer/src/features/pending-todos.ts',
  chatScreen: 'packages/mobile-renderer/src/screens/ChatScreen.vue',
  formRequestChannel: 'packages/ui/src/extension-host/form-request-channel.ts',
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

// ── 枝 2 tool-detail-sheet 四检（D2 / D3-1 / D3-2 / D3-3）───────────────────────────

/** 收集目录下全部测试文件的 it(/test( 用例标题（递归；node_modules 与 fixture 不入） */
const TEST_FILE_RE = /\.(test|spec)\.(ts|mts|cts|js|mjs)$/
const TEST_TITLE_RE = /\b(?:it|test)\(\s*[`'"]([^`'"]+)[`'"]/g

function collectTestTitles(absDir) {
  const titles = []
  if (!existsSync(absDir)) return titles
  const stack = [absDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '__fixtures__') continue
        stack.push(full)
      } else if (TEST_FILE_RE.test(entry.name)) {
        const src = readFileSync(full, 'utf-8')
        for (const m of src.matchAll(TEST_TITLE_RE)) {
          titles.push(m[1])
        }
      }
    }
  }
  return titles
}

/**
 * tool-output-readonly（D2）：工具输出只读与截断标注的静态事实。
 * ① ToolDetailSheet.vue 含 outputTruncated 防御性分支且消费 mobile.toolDetail.truncated 键；
 * ② 零全文补读 RPC（session.read / file.read 零出现——同桌面同上限，不做全文补读，裁决 B6）；
 * ③ 折叠常量 OUTPUT_FOLD_CHARS 在常量文件存在且被 Sheet 消费；
 * ④ 复制按钮以 navigator.clipboard 存在性为渲染条件（Q4=A）。
 */
function checkToolOutputReadonly() {
  const sheet = readFileSync(resolve(REPO_ROOT, PATHS.toolDetailSheet), 'utf-8')
  for (const [needle, label] of [
    ['outputTruncated', 'outputTruncated 分支'],
    ["t('mobile.toolDetail.truncated')", 'mobile.toolDetail.truncated 键消费'],
    ['hasClipboard', 'clipboard 存在性渲染条件'],
    ['navigator.clipboard', 'navigator.clipboard 能力判定'],
  ]) {
    if (!sheet.includes(needle)) return { ok: false, reason: `${PATHS.toolDetailSheet} 缺 ${label}（${needle}）` }
  }
  for (const forbidden of ['session.read', 'file.read']) {
    if (sheet.includes(forbidden)) {
      return { ok: false, reason: `${PATHS.toolDetailSheet} 出现全文补读 RPC「${forbidden}」（裁决 B6：不做全文补读）` }
    }
  }
  const constants = readFileSync(resolve(REPO_ROOT, PATHS.toolDetailConstants), 'utf-8')
  if (!constants.includes('OUTPUT_FOLD_CHARS')) {
    return { ok: false, reason: `${PATHS.toolDetailConstants} 缺折叠常量 OUTPUT_FOLD_CHARS` }
  }
  if (!sheet.includes('OUTPUT_FOLD_CHARS')) {
    return { ok: false, reason: `${PATHS.toolDetailSheet} 未消费 OUTPUT_FOLD_CHARS（折叠判据不在场）` }
  }
  return { ok: true }
}

/**
 * tool-detail-status-vocabulary（D3-1）：四状态词表。
 * ① ToolDetailSheet.vue 对四键均有消费（四态无落空）；② end_not_received 不落
 * tool-detail-error 分支（错误条 v-if 只认 status === 'error'）；③ 四状态键双侧在场。
 */
function checkToolDetailStatusVocabulary() {
  const sheet = readFileSync(resolve(REPO_ROOT, PATHS.toolDetailSheet), 'utf-8')
  const statusKeys = ['statusRunning', 'statusCompleted', 'statusError', 'statusEndNotReceived']
  const missingKeys = statusKeys.filter((k) => !sheet.includes(`mobile.toolDetail.${k}`))
  if (missingKeys.length > 0) {
    return { ok: false, reason: `ToolDetailSheet 缺四状态键消费：${missingKeys.join(', ')}` }
  }
  const errorIdx = sheet.indexOf('tool-detail-error')
  if (errorIdx < 0) {
    return { ok: false, reason: 'ToolDetailSheet 缺 tool-detail-error 渲染分支' }
  }
  // 错误条 v-if 属性与 testid 不同行：回扫至多 6 行找携带条件的 v-if 行
  const before = sheet.slice(Math.max(0, errorIdx - 600), errorIdx).split('\n').slice(-6)
  const vifLine = [...before].reverse().find((l) => l.includes('v-if'))
  if (vifLine === undefined) {
    return { ok: false, reason: 'tool-detail-error 分支缺 v-if 条件' }
  }
  if (!vifLine.includes("tool.status === 'error'")) {
    return { ok: false, reason: `tool-detail-error v-if 非 status==='error' 单判：${vifLine.trim()}` }
  }
  if (vifLine.includes('end_not_received')) {
    return { ok: false, reason: 'end_not_received 落入 tool-detail-error 分支（未确认 ≠ 失败）' }
  }
  for (const [relPath, label] of [
    [PATHS.localeZh, 'zh-CN'],
    [PATHS.localeEn, 'en-US'],
  ]) {
    const src = readFileSync(resolve(REPO_ROOT, relPath), 'utf-8')
    const missing = statusKeys.filter((k) => !src.includes(`${k}:`))
    if (missing.length > 0) {
      return { ok: false, reason: `${label} locale 缺四状态键：${missing.join(', ')}` }
    }
  }
  return { ok: true }
}

/**
 * tool-detail-plain-render（D3-2）：纯文本渲染 + 查看差异谓词 + 时间红线。
 * ① 零 v-html / innerHTML / outerHTML（子进程文本一律文本插值）；② 查看差异谓词同一
 * 函数内同时含 toolName ∈ {write, edit} 与 input.path 非空 string 判定；③ 零
 * setTimeout / setInterval（禁定时刷新 store，ADR-0190）；④ 复制只经 ui useCopy 且
 * Sheet 内无第二份剪贴板写入。
 */
function checkToolDetailPlainRender() {
  const sheet = readFileSync(resolve(REPO_ROOT, PATHS.toolDetailSheet), 'utf-8')
  // 剥注释后扫禁词（文件头「零 v-html」设计注记属文档非用法——判据只认代码面）
  const code = sheet
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((l) => (l.includes('//') && !l.includes('://') ? l.slice(0, l.indexOf('//')) : l))
    .join('\n')
  for (const forbidden of ['v-html', 'innerHTML', 'outerHTML']) {
    if (code.includes(forbidden)) {
      return { ok: false, reason: `ToolDetailSheet 出现「${forbidden}」（子进程文本必须文本插值）` }
    }
  }
  const lines = sheet.split('\n')
  const fnStart = lines.findIndex((l) => l.includes('diffTargetPath'))
  if (fnStart < 0) return { ok: false, reason: '缺 diffTargetPath 谓词函数（查看差异渲染判据单源）' }
  const fnBody = lines.slice(fnStart, fnStart + 14).join('\n')
  for (const [needle, label] of [
    ["'write'", 'toolName write 分支'],
    ["'edit'", 'toolName edit 分支'],
    ["typeof path === 'string'", 'input.path string 判定'],
    ["path !== ''", 'input.path 非空判定'],
  ]) {
    if (!fnBody.includes(needle)) {
      return { ok: false, reason: `查看差异谓词缺「${label}」（同一函数内须同时判定 toolName 与 input.path）` }
    }
  }
  for (const timer of ['setTimeout', 'setInterval']) {
    if (code.includes(timer)) {
      return { ok: false, reason: `ToolDetailSheet 出现「${timer}」（禁定时刷新 store，ADR-0190）` }
    }
  }
  if (!code.includes('useCopy')) {
    return { ok: false, reason: '复制参数未经 ui useCopy（反馈以写入成功为准，R-①-2）' }
  }
  if (/clipboard\s*\.\s*writeText/.test(code)) {
    return { ok: false, reason: 'ToolDetailSheet 内出现第二份剪贴板写入（复制只经 ui useCopy）' }
  }
  return { ok: true }
}

/**
 * tool-detail-named-tests（D3-3）：工具详情裁决点用例名钉住（R-① 单测承载层）。
 * 在 mobile-renderer 与 ui 两包 __tests__ 的 it(/test( 标题中按关键字钉住；行为由
 * testCommand 全量执行承载。reject（ui useCopy 写入成功才置位）归 ui 包用例。
 */
function checkToolDetailNamedTests() {
  const titles = [
    ...collectTestTitles(resolve(REPO_ROOT, PATHS.mobileRendererSrc)),
    ...collectTestTitles(resolve(REPO_ROOT, PATHS.uiSrc)),
  ]
  for (const keyword of ['truncated', 'unavailable', '状态', 'clipboard', 'deps', 'reject']) {
    if (!titles.some((title) => title.includes(keyword))) {
      return { ok: false, reason: `missing:${keyword}（两包 __tests__ 用例标题中零命中——缺用例补用例）` }
    }
  }
  return { ok: true }
}

/**
 * tool-detail-wiring（D1）：成员行能力与 detail 路由的静态事实。
 * ① MobileMessageStream 零 supportsToolDetail:false 与 openDrawer 空函数（能力声明在场）；
 * ② openDrawer 分流含 toolCall / detail 两支且分别调 openSheet('toolDetail'…) /
 *    openSheet('diffReview'…)；③ detail 支有变更集白名单匹配（isChangesetPathIn +
 *    collectChangesetPaths——相对化后与变更集路径集合比对，G10 分流处）；
 * ④ tool-call-lookup 调 core findToolCallOwner（无第二份遍历实现）。
 */
function checkToolDetailWiring() {
  const stream = readFileSync(resolve(REPO_ROOT, PATHS.mobileMessageStream), 'utf-8')
  if (stream.includes('supportsToolDetail: false')) {
    return { ok: false, reason: `${PATHS.mobileMessageStream} 仍声明 supportsToolDetail: false（成员行禁用态未下线）` }
  }
  if (stream.includes('openDrawer: () => {}')) {
    return { ok: false, reason: `${PATHS.mobileMessageStream} openDrawer 仍为空函数（路由未接线）` }
  }
  const detailIdx = stream.indexOf("tab === 'detail'")
  if (detailIdx < 0) {
    return { ok: false, reason: 'openDrawer 缺 detail 分支（变更集卡 / Markdown 链接入口未接线）' }
  }
  if (!stream.includes("tab === 'toolCall'") || !stream.includes("openSheet('toolDetail'")) {
    return { ok: false, reason: 'openDrawer 缺 toolCall 分支或未调 openSheet(\'toolDetail\')' }
  }
  if (!stream.includes("openSheet('diffReview'")) {
    return { ok: false, reason: "openDrawer detail 分支未调 openSheet('diffReview')" }
  }
  // detail 分支前有白名单匹配（分流处先判定再开——不命中不开，spec §10.10）
  const wiring = stream.slice(0, detailIdx)
  if (!wiring.includes('isChangesetPathIn') || !wiring.includes('collectChangesetPaths')) {
    return { ok: false, reason: "openDrawer('detail') 分流缺变更集白名单匹配（isChangesetPathIn + collectChangesetPaths 须在分流前在场）" }
  }
  const lookup = readFileSync(resolve(REPO_ROOT, PATHS.toolCallLookup), 'utf-8')
  if (!lookup.includes('findToolCallOwner')) {
    return { ok: false, reason: `${PATHS.toolCallLookup} 未调 core findToolCallOwner（第二份遍历实现）` }
  }
  return { ok: true }
}

/**
 * sheets-readonly（R1）：两 Sheet 只读与降级链的静态事实。
 * ① ToolDetailSheet / DiffReviewSheet / diff-review-loader 零写 RPC 字样（stage/unstage/
 *    commit/checkout/createBranch/editAndResend/revokeMessage/abort）；
 * ② core git/file 域导入面收敛：git 域仅 getDiff、file 域仅 read；
 * ③ diff-review-loader 含请求序号 stale 守卫、unmerged / binary / reject 三条降级分支，
 *    且调 git.diff / file.read 前经 git-path.ts 相对化；
 * ④ DiffReviewSheet footer 仅关闭（footer 槽内单 Button）；locales 零采纳/放弃类 key。
 */
function checkSheetsReadonly() {
  const files = [PATHS.toolDetailSheet, PATHS.diffReviewSheet, PATHS.diffReviewLoader]
  for (const relPath of files) {
    const reason = assertNoWriteRpc(relPath)
    if (reason) return { ok: false, reason }
  }
  const loaderSrc = readFileSync(resolve(REPO_ROOT, PATHS.diffReviewLoader), 'utf-8')
  const sheetSrc = readFileSync(resolve(REPO_ROOT, PATHS.diffReviewSheet), 'utf-8')
  for (const [src, label] of [[loaderSrc, PATHS.diffReviewLoader], [sheetSrc, PATHS.diffReviewSheet]]) {
    const reason = assertCoreImportSurface(src, label)
    if (reason) return { ok: false, reason }
  }
  for (const reason of [assertLoaderDegradationChain(loaderSrc), assertSheetFooterAndLocales(sheetSrc)]) {
    if (reason) return { ok: false, reason }
  }
  return { ok: true }
}

/** R1-①：单文件零写 RPC 字样断言（只读承接物）。返回失败原因，通过返回 null。 */
function assertNoWriteRpc(relPath) {
  let src
  try {
    src = readFileSync(resolve(REPO_ROOT, relPath), 'utf-8')
  } catch {
    return `${relPath} 不存在`
  }
  for (const forbidden of ['stage(', 'unstage(', 'commit(', 'checkout(', 'createBranch', 'editAndResend', 'revokeMessage', 'abort(', "'git.stage'", "'git.unstage'", "'git.commit'", "'git.checkout'"]) {
    if (src.includes(forbidden)) {
      return `${relPath} 出现写 RPC 字样「${forbidden}」（只读承接物，R1）`
    }
  }
  return null
}

/** R1-②：core git/file 域导入面收敛断言（git 域仅 getDiff/status，file 域仅 read）。 */
function assertCoreImportSurface(src, label) {
  for (const m of src.matchAll(/from '@taiji\/core\/transport\/api\/domains\/(git|file)'/g)) {
    // 导入名单取同一 import 语句的具名段（回扫至行首 import）
    const end = m.index ?? 0
    const start = src.lastIndexOf('import', end)
    const stmt = src.slice(start, end + m[0].length)
    const names = [...stmt.matchAll(/\{([^}]*)\}/g)].flatMap((n) => n[1].split(',')).map((s) => s.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean)
    const allowed = m[1] === 'git' ? ['getDiff', 'status'] : ['read']
    const extra = names.filter((n) => !allowed.includes(n))
    if (extra.length > 0) {
      return `${label} 自 ${m[1]} 域导入越面：${extra.join(', ')}（git 域仅 getDiff/status，file 域仅 read）`
    }
  }
  return null
}

/** R1-③：diff-review-loader 的 stale 守卫 / 三降级分支 / git-path 相对化前置断言。 */
function assertLoaderDegradationChain(loaderSrc) {
  if (!loaderSrc.includes('let seq = 0') || !loaderSrc.includes('seq !== current')) {
    return 'diff-review-loader 缺请求序号 stale 守卫（旧回包丢弃）'
  }
  for (const branch of ["'unmerged'", 'binary', 'empty-diff', 'git-error', "kind: 'error'"]) {
    if (!loaderSrc.includes(branch)) {
      return `diff-review-loader 缺降级分支「${branch}」（unmerged/binary/空 patch/reject 兜底链）`
    }
  }
  if (!loaderSrc.includes("from './git-path'") || !loaderSrc.includes('relativeToCwd(')) {
    return 'diff-review-loader 调 RPC 前未经 git-path relativeToCwd 相对化（R-03）'
  }
  return null
}

/** R1-④：DiffReviewSheet footer 仅关闭（单 Button）+ locales diffReview 块零采纳/放弃类词。 */
function assertSheetFooterAndLocales(sheetSrc) {
  // footer 仅关闭：footer 槽内单 Button（diff-review-close）
  const footerIdx = sheetSrc.indexOf('template #footer')
  if (footerIdx < 0) {
    return 'DiffReviewSheet 缺 footer 槽（关闭钮缺席）'
  }
  const footer = sheetSrc.slice(footerIdx, footerIdx + 800)
  const footerButtons = (footer.match(/<Button/g) ?? []).length
  if (footerButtons !== 1 || !footer.includes('diff-review-close')) {
    return `DiffReviewSheet footer 非单关闭钮（${footerButtons} 个 Button；采纳/写回类动作越面）`
  }
  // locales 零采纳/放弃类 key（diffReview 块内）
  for (const [relPath, label] of [[PATHS.localeZh, 'zh-CN'], [PATHS.localeEn, 'en-US']]) {
    const src = readFileSync(resolve(REPO_ROOT, relPath), 'utf-8')
    const blockIdx = src.indexOf('diffReview: {')
    if (blockIdx < 0) return `${label} locale 缺 mobile.diffReview 块`
    const block = src.slice(blockIdx, src.indexOf('},', src.indexOf('close:', blockIdx)))
    for (const word of ['采纳', '放弃', '写回', 'approve', 'discard', 'revert']) {
      if (block.toLowerCase().includes(word.toLowerCase())) {
        return `${label} locale diffReview 块出现采纳/放弃类词「${word}」（只读 Sheet 无动作词表）`
      }
    }
  }
  return null
}

/**
 * pending-predicate-parity（P1，design G11）：待处理同源三断言（均读派生函数源码）。
 * ① 计数谓词（companion-bridge mobileFormPendingCounts：planReview === true / form === true）
 *    与队首谓词（form-request-channel firstFormRequest：find((r) => r.form === true)）同式
 *    （入分区门控 isRichInteractionFrame 便两读口恒同源，A69）；
 * ② 会话行 pill 派生 sessions-runtime mobileRowStatusOf 的未订阅分支读 deps.hasBlockingOverlay
 *    注入口（待办读口）→ 'waiting'；
 * ③ overlay 读口 companion-bridge registerOverlayPendingReader 含 permission pending 源
 *    （permissionController.state.pending，归属活跃会话 activeSessionId）。
 * ④ permission 分量三处一致（2026-12-05 must-fix M3 补面）：permissionPending=true 时
 *    徽标 count=1（pending-todos 计数式）、行 pill waiting（③ 读口归属推断行，经 ② pill
 *    派生同帧）、审批条可见（ChatScreen v-if 同布尔）。归属推断形态裁决登记
 *    docs/todo/mobile-permission-pending-attribution.md。
 * 轻量形态替代的真机路径 = 条与 pill 同帧（T3 承接；permission 同帧由 T3b ②③ 承接）。
 */
function checkPendingPredicateParity() {
  const bridge = readFileSync(resolve(REPO_ROOT, PATHS.companionBridge), 'utf-8')
  const channel = readFileSync(resolve(REPO_ROOT, PATHS.formRequestChannel), 'utf-8')
  const sessions = readFileSync(resolve(REPO_ROOT, PATHS.sessionsRuntime), 'utf-8')
  for (const reason of [assertPendingCountHeadParity(bridge, channel), assertUnsubscribedOverlayRead(sessions), assertPermissionOverlaySource(bridge)]) {
    if (reason) return { ok: false, reason }
  }
  return { ok: true }
}

/** ①：计数谓词与队首谓词同式（form === true 字面双侧；planReview 侧队首走 isPlanReviewFrame——
 *  其本体 = req.planReview === true（form-protocol），与 bridge 计数字面同式）。 */
function assertPendingCountHeadParity(bridge, channel) {
  const countPred = bridge.includes('r.planReview === true') && bridge.includes('r.form === true')
  const headFormPred = channel.includes('r.form === true')
  const headPlanPred = channel.includes('isPlanReviewFrame') || channel.includes('.planReview === true')
  if (!countPred || !headFormPred || !headPlanPred) {
    return `计数谓词与队首谓词不同式：bridge 计数=${countPred} channel form=${headFormPred} planReview=${headPlanPred}（分类谓词必须同式）`
  }
  return null
}

/** ②：未订阅分支读 hasBlockingOverlay 注入口（mobileRowStatusOf 函数体内：未订阅分支与已订阅分支同一注入）。 */
function assertUnsubscribedOverlayRead(sessions) {
  const fnIdx = sessions.indexOf('export function mobileRowStatusOf')
  if (fnIdx < 0) return 'sessions-runtime 缺 mobileRowStatusOf 函数'
  const fnSrc = sessions.slice(fnIdx, sessions.indexOf('\n}', fnIdx))
  const unsubIdx = fnSrc.indexOf('!deps.isSubscribed')
  const overlayIdx = fnSrc.indexOf('deps.hasBlockingOverlay(s.id)')
  if (unsubIdx < 0 || overlayIdx < 0 || overlayIdx < unsubIdx) {
    return 'mobileRowStatusOf 未订阅分支未先问 deps.hasBlockingOverlay（待办读口未并入未订阅派生）'
  }
  if (!fnSrc.includes("return 'waiting'")) {
    return 'mobileRowStatusOf 未订阅分支缺 waiting 返回（pill 同源派生缺位）'
  }
  return null
}

/** ③④：overlay 读口含 permission pending 源（归属活跃会话）+ permission 分量三处一致
 *  （徽标 count=1 + 审批条可见 + pill 归属推断行；M3 补面）。 */
function assertPermissionOverlaySource(bridge) {
  const readerIdx = bridge.indexOf('registerOverlayPendingReader(')
  if (readerIdx < 0) return 'companion-bridge 缺 registerOverlayPendingReader 接线'
  const readerSrc = bridge.slice(readerIdx, readerIdx + 900)
  if (!readerSrc.includes('permissionController.state.pending') || !readerSrc.includes('activeSessionId')) {
    return 'overlay 读口缺 permission pending 源或未归属 activeSessionId（条与 pill 同读口断裂）'
  }
  if (!readerSrc.includes('pending && sid === activeSessionId.value')) {
    return 'overlay 读口 permission 分量缺 activeSessionId 归属推断行（条与 pill 同布尔同帧断裂，登记 docs/todo/mobile-permission-pending-attribution.md）'
  }
  const todos = readFileSync(resolve(REPO_ROOT, PATHS.pendingTodos), 'utf-8')
  if (!todos.includes('permissionCount: input.permissionPending ? 1 : 0')) {
    return '徽标计数式缺 permissionCount: input.permissionPending ? 1 : 0（permissionPending=true → count=1 断裂）'
  }
  const chat = readFileSync(resolve(REPO_ROOT, PATHS.chatScreen), 'utf-8')
  if (!chat.includes('v-if="permissionPending"')) {
    return 'ChatScreen 审批条缺 v-if="permissionPending"（permissionPending=true 条可见断链）'
  }
  return null
}

/**
 * pending-row-derivation（P2-01，design G11 / R-③-1）：会话行 pill 待办判定与已订阅分支同源，
 * 文件内无第二份 pending 计数。同源 = 两分支消费同一 deps.hasBlockingOverlay 注入口
 * （读口 = registerOverlayPendingReader / usePendingTodoSummary 的在场分区）；
 * spec §11.2「不新增本地布尔表；分组与徽标消费同一派生源」——sessions-runtime 文件内
 * 不出现 form/planReview/permission 的字面分类谓词（分类权归 companion-bridge 分区宿主）。
 */
function checkPendingRowDerivation() {
  const sessions = readFileSync(resolve(REPO_ROOT, PATHS.sessionsRuntime), 'utf-8')
  const fnIdx = sessions.indexOf('export function mobileRowStatusOf')
  if (fnIdx < 0) return { ok: false, reason: 'sessions-runtime 缺 mobileRowStatusOf 函数' }
  const fnEnd = sessions.indexOf('\n}', fnIdx)
  const fnSrc = sessions.slice(fnIdx, fnEnd)
  // 两分支同一待办谓词：deps.hasBlockingOverlay(s.id) 恰命中两次（未订阅早退 + 已订阅喂 deriveSessionStatus）
  const hits = fnSrc.split('deps.hasBlockingOverlay(s.id)').length - 1
  if (hits !== 2) {
    return { ok: false, reason: `mobileRowStatusOf 内 deps.hasBlockingOverlay 命中 ${hits} 次（期望 2——两分支同一注入读口，单点判定）` }
  }
  // 无第二份 pending 分类：文件内零字面分类谓词（计数/布尔表外溢即红）
  for (const literal of ['form === true', 'planReview === true', 'permissionController', 'pendingCountBySession']) {
    if (sessions.includes(literal)) {
      return { ok: false, reason: `sessions-runtime 内出现第二份 pending 分类「${literal}」（分组与徽标消费同一派生源，分类权归分区宿主）` }
    }
  }
  return { ok: true }
}

/**
 * diff-review-named-tests（R3-1）：diff 审阅裁决点用例名钉住。
 * mobile-renderer 关键字（stale / unmerged / reject / relative / fold / rail / session /
 * truncated / basename / 恒等）钉在 mobile-renderer src 测试目录（collectTestTitles 递归
 * 收集 it/test 标题）；ui 关键字（density——ChangeSetCard 双密度行为分流）钉在 ui
 * features/chat 测试目录。行为由 testCommand 全量执行承载（R-②-3 改形：定向单测不入 acceptance）。
 */
function checkDiffReviewNamedTests() {
  const mobileTitles = collectTestTitles(resolve(REPO_ROOT, PATHS.mobileRendererSrc))
  const uiChatTitles = collectTestTitles(resolve(REPO_ROOT, `${PATHS.uiSrc}/features/chat`))
  for (const keyword of ['stale', 'unmerged', 'reject', 'relative', 'fold', 'rail', 'session', 'truncated', 'basename', '恒等']) {
    if (!mobileTitles.some((title) => title.includes(keyword))) {
      return { ok: false, reason: `missing:${keyword}（mobile-renderer __tests__ 用例标题中零命中——缺用例补用例）` }
    }
  }
  if (!uiChatTitles.some((title) => title.includes('density'))) {
    return { ok: false, reason: 'missing:density（ui features/chat __tests__ 用例标题中零命中——ChangeSetCard 双密度用例缺席）' }
  }
  return { ok: true }
}

// ── 登记：十三检 id 表（实现映射 + 后续枝骨架） ─────────────────────────

const CHECKS = {
  'shared-unchanged': { impl: checkSharedUnchanged },
  'chat-view-deps-frozen': { impl: checkChatViewDepsFrozen },
  'sheet-vocabulary': { impl: checkSheetVocabulary },
  'tool-detail-wiring': { impl: checkToolDetailWiring },
  'tool-output-readonly': { impl: checkToolOutputReadonly },
  'sheets-readonly': { impl: checkSheetsReadonly },
  'pending-predicate-parity': { impl: checkPendingPredicateParity },
  'sheet-manager-named-tests': { impl: checkSheetManagerNamedTests },
  'tool-detail-status-vocabulary': { impl: checkToolDetailStatusVocabulary },
  'tool-detail-plain-render': { impl: checkToolDetailPlainRender },
  'tool-detail-named-tests': { impl: checkToolDetailNamedTests },
  'diff-review-named-tests': { impl: checkDiffReviewNamedTests },
  'pending-row-derivation': { impl: checkPendingRowDerivation },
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
