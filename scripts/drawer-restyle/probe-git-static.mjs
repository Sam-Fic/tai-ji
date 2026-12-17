#!/usr/bin/env node
/**
 * 枝验收探针（B4）：Git 面板三色状态字母 / 四态 pill / 冲突态 / 提交区禁用条件 / 只读分支 / DESIGN 同步。
 *
 * 纯静态源码扫描（不加载 TS/Vue 模块），自包含可重复运行：
 * - 06 态状态字母映射：M=warn、A=success、D=danger、U=danger+bold、R=info、?=neutral-mid
 *   （单一映射源 lib/git-status-display.ts，GitPanel 消费）；
 * - 四态 pill：clean 中性（非 success 色调）、unstaged warn 软底、staged success 软底、conflict danger 软底；
 * - 冲突态：hasConflict → 整面板 danger-soft + 左 2px 竖条 + commit disabled；
 * - 暂存/取消/提交 disabled 条件绑定未暂存数、已暂存数、提交信息空白与冲突；
 * - 分支只读列表：消费 GitStatusResult.branches + 当前分支 chip「当前」；无 worktree.list /
 *   Worktrees 只读卡 / 切换 / ahead-behind 迹象；
 * - DESIGN.md Git 三色条款已同步（六态字母 + 四态 pill + 冲突态）。
 *
 * 运行：node scripts/drawer-restyle/probe-git-static.mjs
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

const GIT_PANEL = 'packages/renderer/src/components/panel/GitPanel.vue'
const GIT_DISPLAY = 'packages/renderer/src/lib/git-status-display.ts'
const DESIGN = 'docs/DESIGN.md'

check('状态字母六态映射：M→warn / A→success / D→danger / U→danger+bold / R→info / ?→neutral-mid', () => {
  const display = read(GIT_DISPLAY)
  const mapping = [
    [/case 'added':[\s\S]*?return 'A'/, 'A'],
    [/case 'modified':[\s\S]*?return 'M'/, 'M'],
    [/case 'deleted':[\s\S]*?return 'D'/, 'D'],
    [/case 'unmerged':[\s\S]*?return 'U'/, 'U'],
    [/case 'renamed':[\s\S]*?return 'R'/, 'R'],
    [/case 'untracked':[\s\S]*?return '\?'/, '?'],
  ]
  for (const [re, letter] of mapping) {
    assert(re.test(display), `git-status-display 缺状态字母 ${letter} 映射`)
  }
  const tones = [
    [/case 'modified':\s*return 'text-warn'/, 'M→warn'],
    [/case 'added':\s*return 'text-success'/, 'A→success'],
    [/case 'deleted':\s*return 'text-danger'/, 'D→danger'],
    [/case 'unmerged':\s*return 'text-danger font-bold'/, 'U→danger+bold'],
    [/case 'renamed':\s*return 'text-info'/, 'R→info'],
    [/case 'untracked':\s*return 'text-neutral-mid'/, '?→neutral-mid'],
  ]
  for (const [re, label] of tones) {
    assert(re.test(display), `git-status-display 缺色调映射 ${label}`)
  }
  const panel = read(GIT_PANEL)
  assert(/from '@\/lib\/git-status-display'/.test(panel), 'GitPanel 未消费共用状态展示映射')
  assert(/gitStatusLetter\(/.test(panel) && /gitStatusLetterClass\(/.test(panel), 'GitPanel 未调用状态字母/色调映射')
  assert(/h-9|h-\[36px\]/.test(panel), 'GitPanel 文件行高应 36px（h-9 或 h-[36px]）')
  assert(/git-file-staged/.test(panel) && /text-accent/.test(panel), 'GitPanel 缺已暂存 accent 小字')
  assert(/git-file-diffstat/.test(panel) && /\+{{ f\.additions/.test(panel) && /−{{ f\.deletions/.test(panel), 'GitPanel 缺 diffstat +N −M')
  assert(/git-inject-file/.test(panel), 'GitPanel 缺 hover 引用钮')
})

check('四态 pill：clean 中性 / unstaged warn / staged success / conflict danger 软底', () => {
  const panel = read(GIT_PANEL)
  const pillBlock = panel.match(/const pillClass[\s\S]*?\)\[state\.value\]/)
  assert(pillBlock, 'pillClass 未找到')
  const src = pillBlock[0]
  assert(/clean:\s*'bg-surface-hover text-neutral-mid'/.test(src), 'clean pill 应为中性（bg-surface-hover text-neutral-mid）')
  assert(!/clean:\s*'[^']*bg-success-soft/.test(src), 'clean pill 不应用 success 色调')
  assert(/dirty:\s*'bg-warn-soft text-warn'/.test(src), 'unstaged(dirty) pill 应为 warn 软底')
  assert(/staged:\s*'bg-success-soft text-success'/.test(src), 'staged pill 应为 success 软底')
  assert(/conflict:\s*'bg-danger-soft text-danger'/.test(src), 'conflict pill 应为 danger 软底')
})

check('冲突态：hasConflict → 整面板 danger-soft + 左 2px 竖条 + commit disabled', () => {
  const panel = read(GIT_PANEL)
  assert(/result\.hasConflict\s*\?\s*'bg-danger-soft'\s*:\s*''/.test(panel), '冲突态整面板缺 bg-danger-soft')
  assert(/w-0\.5\s+bg-danger/.test(panel) && /v-if="result\.hasConflict"/.test(panel), '冲突态缺左 2px 竖条（w-0.5 bg-danger）')
  const commitDisabled = panel.match(/const commitDisabled[\s\S]*?\n\)/)
  assert(commitDisabled, 'commitDisabled 未找到')
  assert(/result\.value\?\.hasConflict\s*===\s*true/.test(commitDisabled[0]), 'commitDisabled 未绑定冲突')
  assert(/:disabled="commitDisabled"/.test(panel), '提交按钮未绑定 commitDisabled')
})

check('暂存/取消/提交 disabled 条件：未暂存数 / 已暂存数 / 提交信息空白 / 冲突', () => {
  const panel = read(GIT_PANEL)
  assert(/:disabled="pending \|\| result\.unstagedCount === 0"/.test(panel), '暂存按钮 disabled 未绑定 unstagedCount')
  assert(/:disabled="pending \|\| result\.stagedCount === 0"/.test(panel), '取消暂存按钮 disabled 未绑定 stagedCount')
  const commitDisabled = panel.match(/const commitDisabled[\s\S]*?\n\)/)
  assert(commitDisabled, 'commitDisabled 未找到')
  assert(/stagedCount\s*\?\?\s*0\)\s*===\s*0/.test(commitDisabled[0]), 'commitDisabled 未绑定 stagedCount')
  assert(/commitMsg\.value\.trim\(\)\.length === 0/.test(commitDisabled[0]), 'commitDisabled 未绑定提交信息空白')
  assert(/commitError\.value = t\('panel\.git\.commitMessageRequired'\)/.test(panel), '提交信息空白未给出错误行')
  assert(/data-testid="git-commit-error"/.test(panel), '缺提交错误行渲染')
  assert(/panel\.git\.commitSuccessWithHash/.test(panel), '缺提交成功 toast（含 hash）')
  assert(/panel\.git\.emptyClean/.test(panel), '缺空态文案键 panel.git.emptyClean')
})

check('分支只读列表消费 GitStatusResult.branches + 当前分支 chip（无 worktree/切换/同步状态）', () => {
  const panel = read(GIT_PANEL)
  assert(/result\.value\?\.branches/.test(panel), 'GitPanel 未消费 GitStatusResult.branches')
  assert(/git-branch-list/.test(panel) && /git-branch-row/.test(panel) && /git-branch-current/.test(panel), 'GitPanel 缺分支只读列表/当前 chip 标记')
  assert(/panel\.git\.currentBranch/.test(panel), 'GitPanel 缺当前分支 chip 文案键')
  const forbidden = ['worktree.list', 'worktreeList', 'Worktrees', 'worktree', 'ahead', 'behind', 'checkout', 'selectBranch']
  for (const word of forbidden) {
    assert(!panel.includes(word), `GitPanel 出现禁止迹象：${word}`)
  }
  const zh = read('packages/ui/src/locale/zh-CN/panel.ts')
  assert(/currentBranch:\s*'当前'/.test(zh), 'zh-CN 缺 currentBranch=当前')
  assert(/emptyClean:\s*'工作区干净，新的修改会出现在这里'/.test(zh), 'zh-CN 缺空态文案「工作区干净，新的修改会出现在这里」')
  assert(/commitSuccessWithHash:\s*'已提交 \{count\} 个文件 · \{hash\}'/.test(zh), 'zh-CN 缺提交成功 toast 文案')
})

check('DESIGN.md Git 三色条款同步（六态字母 + 四态 pill + 冲突态）', () => {
  const md = read(DESIGN)
  const required = [
    /`M`\s*=\s*`--warn`/,
    /`A`\s*=\s*`--success`/,
    /`D`\s*=\s*`--danger`/,
    /`U`[^\n]*`--danger`\s*\+\s*`font-weight:700`/,
    /`R`\s*=\s*`--info`/,
    /`\?`\s*=\s*`--neutral-mid`/,
    /Git 四态 pill/,
    /clean\s*=\s*中性/,
    /unstaged（dirty）\s*=\s*`--warn-soft`/,
    /staged\s*=\s*`--success-soft`/,
    /conflict\s*=\s*`--danger-soft`/,
    /Git 冲突态[\s\S]*?--danger-soft[\s\S]*?2px[\s\S]*?commit 按钮禁用/,
  ]
  for (const re of required) {
    assert(re.test(md), `DESIGN.md Git 三色条款缺：${re}`)
  }
  assert(!/GitPanel 行级 badge 中性化：M\/A\/D 统一 `neutral-dim`/.test(md), 'DESIGN.md 仍保留旧的 GitPanel 中性化条款')
})

if (failures.length > 0) {
  console.error('DRAWER_B4_FAIL')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('DRAWER_B4_OK')
