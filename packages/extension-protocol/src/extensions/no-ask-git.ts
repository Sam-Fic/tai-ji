/**
 * no-ask 必停判定的 git 命令归一化（纯函数，机器闸门单源）。
 *
 * 为什么不用原文相邻正则（设计依据，勿删）：
 * `\bgit\s+<动词>` 相邻锚定的正则会被全局选项插族绕过——`git -C <p> reset --hard`、
 * `git -c k=v reset --hard`、`git --no-pager reset --hard` 里 git 与子命令之间的
 * token 使正则失配放行；同效变体（switch --discard-changes、update-ref -d 等）与
 * 别名两步链（config alias.* 后调用别名）也不被单条正则完备覆盖。
 * 因此 deny 判定基于归一化后的（生效子命令, 参数）：tokenize → 定位 git 命令 token →
 * 跳过全局选项找到生效子命令 → 对（sub, args）跑谓词表。同义破坏在归一化后等价。
 *
 * 判定入口 matchNoAskGitDeny：deny 命中返回必停登记表条目，未命中返回 null。
 * 解释器包裹（C1）：`bash -c "git …"` / `sh -c '…'` / `eval "…"` / `node -e "…"` 的
 * 引号串在分词后合成单 token，串内 git 调用对 token 扫描不可见——判定前先解包一层
 * （首 token 为 bash|sh|zsh 且带 -c、或 eval、或 node -e 时提取内层命令串递归判定；
 * 解包后的内层里引号串 token 含空白即展开扫描，覆盖 node -e 内嵌字符串与嵌套包裹），
 * 嵌套两层以上由内层串扫描兜住，更深的拼接形态属登记残余。
 * 双引号替换与包装执行位：$(: 命令替换、` 在双引号内照常执行——分词时含替换标记的
 * 双引号内容按调用边界重切分拼回主流（`echo "$(git reset --hard)"` 不因引号粘联
 * 漏检）；命令字位置的整串引号形态（`"git reset --hard"`）按命令串扫描；find
 * -exec 族后段与 xargs（管道前段引号串 / 自身参数）是包装执行位，内容按可执行
 * 材料扫描。单引号内容为字面量、良性参数位（echo 文案 / commit message）不扫描，
 * 过杀面收敛在必停类别内。
 * GIT_CONFIG_* env 两步链（C4）：export / 前缀形态的 GIT_CONFIG_* 赋值可定义别名供
 * 后续 git 调用执行（`;` 边界后别名对归一化不可见），且值内容不可静态枚举——同一
 * 命令串内出现 GIT_CONFIG_* 赋值即封堵别名注入通道：任一 git 调用（含包裹内层）
 * 直接 na-009，不解析 env 值。
 * 复杂度防线：本模块只做 deny 判定（放行判定仍走 permission 既有 argv 规则通道），
 * 过杀面收敛在必停类别内（如 git restore 全形态 deny，与既有语义一致）。
 */

import { NO_ASK_DENY_RULES } from './no-ask.js'
import type { NoAskDenyRule } from './no-ask.js'

// -- semantic constants (no-magic-numbers: every literal has a name) --

/** escape pair (\x) occupies 2 chars in the input string. */
const ESCAPE_SEQUENCE_CHARS = 2
/** two-char control operator (&& / ||) length. */
const TWO_CHAR_OPERATOR_LENGTH = 2
/** value-taking option plus its standalone value occupy 2 tokens. */
const OPTION_AND_VALUE_TOKENS = 2
/** minimum short-flag cluster length ('-' + at least one cluster char). */
const MIN_SHORT_FLAG_LENGTH = 2
/** checkout tree+pathspec discard form positional threshold (<tree-ish> <path>). */
const TREEISH_PATHSPEC_POSITIONALS = 2
/** pathspec-form first positional: `.` / `..` / contains a path separator (discard that path's working-tree changes). */
const PATHSPEC_FORM_RE = /^\.\.?$|[/\\]/
/** interpreter-wrap unwrap budget: exactly one layer (deeper nesting falls to string-token scan). */
const MAX_INTERPRETER_UNWRAP_DEPTH = 1
/** scan budget for quoted-string tokens that contain whitespace (inner command strings). */
const MAX_STRING_TOKEN_SCAN_DEPTH = 2
/** node -e long-form eval flag prefix (--eval=<code>). */
const NODE_EVAL_LONG_PREFIX = '--eval='
/** interpreter wrapper commands recognized for -c unwrapping (basename form). */
const INTERPRETER_WRAP_COMMANDS = new Set(['bash', 'sh', 'zsh'])
/** GIT_CONFIG_* env assignment token (alias-injection channel marker; key only, value not parsed). */
const GIT_CONFIG_ENV_ASSIGN_RE = /^GIT_CONFIG[A-Za-z0-9_]*=/i
/** 双引号内仍会执行的替换标记：$(: 命令替换、`: 反引号替换——内容出现即重切分。 */
const QUOTED_SUBSTITUTION_MARKERS = ['$(', '`']
/** env 赋值前缀 token（FOO=1 形态）：命令字位置不被赋值前缀消费。 */
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
/** find 包装执行谓词：其后段 token 是被执行的命令材料（utility + args）。 */
const FIND_EXEC_PREDICATES = new Set(['-exec', '-execdir', '-ok', '-okdir'])
/** xargs（basename 判定）：管道前段引号串与自身参数都会被组装执行。 */
const XARGS_COMMAND = 'xargs'

// ── shell 分词 ───────────────────────────────────────

/**
 * shell 引号感知分词（纯函数）：单引号内字面量、双引号内允许 \" 转义、反斜杠转义
 * 下一字符；shell 元字符（( ) ` | ; &，含 && || 两字符形态）切分为独立 token——
 * 子壳包裹（`echo $(git reset --hard)`）与无空格管道（`a|git reset --hard`）里的
 * git 调用不因粘联而漏检；双引号内容含替换标记（$(` ）时按调用边界重切分拼回主流
 * （命令替换在双引号内照常执行，`echo "$(git reset --hard)"` 同样不漏检；单引号
 * 内容为字面量不重切分）；不展开变量/glob（deny 判定只需保守结构，不需要 shell
 * 语义完整还原；变量展开族属登记残余，见 matchNoAskGitDeny）。
 */
/** 分词扫描的游标状态：已产出 token 序列 + 未冲刷的当前 token + 扫描下标。 */
interface TokenizerCursor {
  tokens: string[]
  cur: string
  hasCur: boolean
  i: number
}

/** 冲刷当前 token（cur 非空才落表），供调用边界（空白 / 元字符 / 引号替换重切分）复用。 */
function flushCursor(cursor: TokenizerCursor): void {
  if (cursor.hasCur) {
    cursor.tokens.push(cursor.cur)
    cursor.cur = ''
    cursor.hasCur = false
  }
}

/** 扫描单引号字面量段：闭引号前逐字拼接（无转义语义），返回段内容与闭引号后的下标。 */
function scanSingleQuoted(command: string, start: number): { content: string; next: number } {
  let content = ''
  let i = start + 1
  while (i < command.length && command[i] !== "'") {
    content += command[i]
    i++
  }
  return { content, next: i + 1 } // 跳过闭引号
}

/** 扫描双引号内容段：\" 与 \\ 转义还原，其余逐字拼接；返回段内容与闭引号后的下标。 */
function scanDoubleQuoted(command: string, start: number): { content: string; next: number } {
  let content = ''
  let i = start + 1
  while (i < command.length && command[i] !== '"') {
    if (command[i] === '\\' && (command[i + 1] === '"' || command[i + 1] === '\\')) {
      content += command[i + 1]!
      i += ESCAPE_SEQUENCE_CHARS
      continue
    }
    content += command[i]!
    i++
  }
  return { content, next: i + 1 } // 跳过闭引号
}

/** 消费双引号段：含替换标记（$( `）的内容按调用边界重切分拼回主流，否则拼为当前 token 内容。 */
function consumeDoubleQuoted(command: string, cursor: TokenizerCursor): void {
  const step = scanDoubleQuoted(command, cursor.i)
  cursor.i = step.next
  if (QUOTED_SUBSTITUTION_MARKERS.some((m) => step.content.includes(m))) {
    // 命令替换在双引号内照常执行：内容按调用边界重切分拼回主流，引号内的 git
    // 调用不因引号粘联而漏检；重切分前冲刷 cur（前缀文本独立成 token，只增加
    // 可见性不减少）。无标记内容（echo 文案 / commit message）保持单 token
    // 不展开，过杀面收敛。
    flushCursor(cursor)
    cursor.tokens.push(...tokenizeCommand(step.content))
    return
  }
  cursor.cur += step.content
  cursor.hasCur = true
}

/** shell 元字符判定（子壳、替换、管道、序列、后台控制）。 */
function isMetaChar(ch: string): boolean {
  return ch === '(' || ch === ')' || ch === '`' || ch === '|' || ch === ';' || ch === '&'
}

/** 消费元字符：先冲刷当前 token，两字符算子（&& / ||）合为单 token，单字符独立落表。 */
function consumeMetaChar(command: string, cursor: TokenizerCursor, ch: string): void {
  flushCursor(cursor)
  // 两字符控制算子（&& / ||）合为单 token；单字符（管道、分号、后台、子壳）独立
  if ((ch === '&' || ch === '|') && command[cursor.i + 1] === ch) {
    cursor.tokens.push(ch + ch)
    cursor.i += TWO_CHAR_OPERATOR_LENGTH
    return
  }
  cursor.tokens.push(ch)
  cursor.i++
}

export function tokenizeCommand(command: string): string[] {
  const cursor: TokenizerCursor = { tokens: [], cur: '', hasCur: false, i: 0 }
  while (cursor.i < command.length) {
    const ch = command[cursor.i]!
    if (ch === "'") {
      const step = scanSingleQuoted(command, cursor.i)
      cursor.cur += step.content
      cursor.i = step.next
      cursor.hasCur = true
      continue
    }
    if (ch === '"') {
      consumeDoubleQuoted(command, cursor)
      continue
    }
    if (ch === '\\' && cursor.i + 1 < command.length) {
      cursor.cur += command[cursor.i + 1]!
      cursor.i += ESCAPE_SEQUENCE_CHARS
      cursor.hasCur = true
      continue
    }
    if (isMetaChar(ch)) {
      consumeMetaChar(command, cursor, ch)
      continue
    }
    if (/\s/.test(ch)) {
      flushCursor(cursor)
      cursor.i++
      continue
    }
    cursor.cur += ch
    cursor.hasCur = true
    cursor.i++
  }
  flushCursor(cursor)
  return cursor.tokens
}

// ── git 命令定位与归一化 ────────────────────────────────

/** 归一化后的 git 调用形态：deny 判定只看（sub, args, configValues）。 */
export interface NormalizedGitCommand { // oe-exempt:20261210:framework:跨包契约数据形状——extension-protocol 单源产出、permission 闸门单消费（生产）+ 单测白盒断言（测试），离开本包即失效的契约形状
	/** 生效子命令（小写；跳过全部全局选项后的首个 token） */
	sub: string
	/** 子命令参数（原样，未小写——pathspec/refspec 大小写敏感） */
	args: string[]
	/** git 配置通道的值：-c/--config-env 独立值、= 内联值、前置 GIT_CONFIG_* env 赋值（别名键检查用） */
	configValues: string[]
}

/** 命令 token 是否为 git 本体（basename 形态 /usr/bin/git、子壳 $(git、`git 也识别）。 */
function isGitCommandToken(token: string): boolean {
  const t = token.toLowerCase()
  return t === 'git' || t.endsWith('/git') || t.endsWith('\\git') || t === '$(git' || t === '`git'
}

/** 命令 token 是否为 git-rwt 包装命令（worktree 删除包装，basename 形态同上）。 */
function isGitRwtToken(token: string): boolean {
  const t = token.toLowerCase()
  return t === 'git-rwt' || t.endsWith('/git-rwt') || t.endsWith('\\git-rwt')
}

/**
 * 归一化单个 git 调用：跳过全部全局选项（首个非选项 token 为生效子命令）。
 * 全局选项一律跳过（未知新全局 flag 也安全——fail-safe：宁可当作全局选项也不当子命令）；
 * 取值形态四类消费独立值：-C <path>、-c <name>=<value>、--config-env <name>=<value>、
 * --git-dir/--work-tree/--namespace/--super-prefix <path>（本机 git 实测接受空格独立
 * 参数形态，不消费则路径被误判为子命令绕过）；其余 = 内联值形态单 token 自含。
 * configValues 收集配置通道值（-c/--config-env）供别名键检查；GIT_CONFIG_* env
 * 通道由上层封堵判定承载（C4），不经本函数。
 */
export function normalizeGitInvocation(tokens: string[]): NormalizedGitCommand | null {
  const values: string[] = []
  let i = 0
  while (i < tokens.length) {
    const t = tokens[i]!
    if (!t.startsWith('-')) break
    const low = t.toLowerCase()
    if (t === '-c' || low === '--config-env') { // 短选项大小写敏感：-c 配置 ≠ -C 切目录
      const value = tokens[i + 1]
      if (value === undefined) return null // 悬空配置参数，无子命令可判
      values.push(value)
      i += OPTION_AND_VALUE_TOKENS
      continue
    }
    if (low.startsWith('--config-env=')) {
      values.push(t.slice('--config-env='.length))
      i++
      continue
    }
    if (t === '-C') {
      i += OPTION_AND_VALUE_TOKENS // -C <path>
      continue
    }
    if (longGlobalTakesSeparateValue(low)) {
      i += OPTION_AND_VALUE_TOKENS
      continue
    }
    i++ // 其余全局选项（含 = 内联值）单 token 跳过
  }
  const sub = tokens[i]
  if (sub === undefined) return null
  return { sub: sub.toLowerCase(), args: tokens.slice(i + 1), configValues: values }
}

/** 接受空格独立参数形态的取值型长全局选项（= 内联形态单 token 已在上游跳过）。 */
function longGlobalTakesSeparateValue(low: string): boolean {
  return low === '--git-dir' || low === '--work-tree' || low === '--namespace' || low === '--super-prefix'
}

// ── 参数形状谓词（表驱动的基础件）────────────────────────

/** 精确长选项判定（小写比较——git 长选项大小写敏感，deny 侧过杀无害）。 */
function hasLongOption(args: string[], name: string): boolean {
  const target = name.toLowerCase()
  return args.some((a) => a.toLowerCase() === target)
}

/**
 * 短选项簇字符判定：`-xyz` 形态 token（单破折号、非 `--`）簇内出现任一目标字符即命中，
 * 覆盖组合形态（clean -fd / -xdf、branch -dD）。大小写敏感（-d 与 -D 是不同选项）。
 */
function shortClusterHas(args: string[], chars: string): boolean {
  return args.some((a) => {
    if (!a.startsWith('-') || a.startsWith('--') || a.length < MIN_SHORT_FLAG_LENGTH) return false
    return a
      .slice(1)
      .split('')
      .some((ch) => chars.includes(ch))
  })
}

/**
 * 位置参数提取：跳过选项及消费的独立值后剩余的非选项 token。
 * - shortWithValue：簇内任一字符 ∈ 集合 → 该簇消费下一个 token（checkout -b <name>）；
 * - longWithValue：精确长选项名（小写）→ 消费下一个 token（checkout --orphan <name>）；
 * - `--` 分隔符后全部是 pathspec，停止提取（调用方按需另行判定）；
 * - = 内联值形态自含单 token。
 */
function positionals(args: string[], shortWithValue: string, longWithValue: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--') break
    if (a.startsWith('--')) {
      if (a.includes('=')) continue
      if (longWithValue.includes(a.toLowerCase())) i++
      continue
    }
    if (a.startsWith('-') && a.length >= MIN_SHORT_FLAG_LENGTH) {
      const cluster = a.slice(1)
      if (cluster.split('').some((ch) => shortWithValue.includes(ch))) i++
      continue
    }
    out.push(a)
  }
  return out
}

// ── 必停谓词表（id 对齐 no-ask.ts 必停登记表，首中即 deny）────────────────

/** branch 删分支形态：-d / -D / --delete。 */
function branchDeletes(args: string[]): boolean {
  return shortClusterHas(args, 'dD') || hasLongOption(args, '--delete')
}

/** push 删远端形态：-d / --delete、--prune（删远端多余分支，--mirror 同族）、--mirror、空 src 冒号 refspec（:ref / +:ref）。
 *  强推 refspec（+src:dst / +src）不在必停类（no-ask 构成 Git 授权，C1/bd-005 剔除语义）。 */
function pushDeletesRefs(args: string[]): boolean {
  if (
    hasLongOption(args, '--delete') ||
    hasLongOption(args, '--mirror') ||
    hasLongOption(args, '--prune') ||
    shortClusterHas(args, 'd')
  )
    return true
  return positionals(args, 'o', ['push-option']).some((s) => s.replace(/^\+/, '').startsWith(':'))
}

/** checkout 丢改动形态：`--` 路径丢弃、-f/--force 强制、树+pathspec 双位置参数（<branch> <path> 与 <branch> -- <path> 同效）、
 *  pathspec 形态单位置参数（checkout . / ./src / src/a.ts 丢对应路径工作区改动，C2）；
 *  裸词单位置参数（checkout <branch> 纯切换）不拦——静态无法区分 branch/pathspec，
 *  纯切换属 G7 Git 授权（语义保持），创建类 -b/-B/--branch/--orphan 同样放行。 */
function checkoutDiscards(args: string[]): boolean {
  if (args.includes('--')) return true
  if (shortClusterHas(args, 'f') || hasLongOption(args, '--force')) return true
  const positionalList = positionals(args, 'bB', ['orphan', 'branch'])
  if (positionalList.length >= TREEISH_PATHSPEC_POSITIONALS) return true
  return positionalList.length > 0 && PATHSPEC_FORM_RE.test(positionalList[0]!)
}

/** 别名定义通道：git config 的 args 含 alias. 键即拒；-c/--config-env/GIT_CONFIG_* env 值含 alias. 键即拒（两步别名链第一步）。 */
function definesAlias(c: NormalizedGitCommand): boolean {
  const mentionsAliasKey = (v: string) => v.toLowerCase().includes('alias.')
  if (c.sub === 'config' && c.args.some(mentionsAliasKey)) return true
  return c.configValues.some(mentionsAliasKey)
}

const GIT_DENY_PREDICATES: readonly { id: string; match: (c: NormalizedGitCommand) => boolean }[] = [
  { id: 'na-001', match: (c) => c.sub === 'reset' && hasLongOption(c.args, '--hard') },
  { id: 'na-002', match: (c) => c.sub === 'checkout' && checkoutDiscards(c.args) },
  { id: 'na-003', match: (c) => c.sub === 'restore' },
  { id: 'na-004', match: (c) => c.sub === 'clean' && (shortClusterHas(c.args, 'f') || hasLongOption(c.args, '--force')) },
  {
    id: 'na-005',
    match: (c) => (c.sub === 'branch' && branchDeletes(c.args)) || (c.sub === 'push' && pushDeletesRefs(c.args)),
  },
  { id: 'na-006', match: (c) => c.sub === 'worktree' && c.args[0]?.toLowerCase() === 'remove' },
  {
    id: 'na-007',
    match: (c) => c.sub === 'switch' && (shortClusterHas(c.args, 'f') || hasLongOption(c.args, '--discard-changes') || hasLongOption(c.args, '--force')),
  },
  {
    id: 'na-008',
    match: (c) => c.sub === 'update-ref' && (shortClusterHas(c.args, 'd') || hasLongOption(c.args, '--delete') || hasLongOption(c.args, '--stdin')),
  },
  { id: 'na-009', match: (c) => definesAlias(c) },
]

/** shell 边界 token：调用片段收集在此截断（子壳闭合、管道、控制算子）。 */
const INVOCATION_BOUNDARY = new Set(['&&', '||', ';', '|', '&', ')', '`'])

/** token 的命令 basename（/usr/bin/bash、\\usr\\bin\sh 形态归一；小写）。 */
function commandBasename(token: string): string {
  const low = token.toLowerCase()
  const idx = Math.max(low.lastIndexOf('/'), low.lastIndexOf('\\'))
  return idx === -1 ? low : low.slice(idx + 1)
}

/** 短选项簇 token 是否含目标字符（`-lc` 含 c；大小写敏感——-c 与 -C 是不同选项）。 */
function shortFlagClusterContains(token: string, ch: string): boolean {
  if (!token.startsWith('-') || token.startsWith('--') || token.length < MIN_SHORT_FLAG_LENGTH) return false
  return token.slice(1).includes(ch)
}

/**
 * 解释器包裹解包（C1，一层）：首 token 为 bash|sh|zsh（basename）且带 -c 簇选项时
 * 返回其后的命令串 token（分词已剥引号）；eval 返回其余 token 空格重组（裸词形态
 * 本就会被直接扫描，重组只为统一走递归）；node 返回 -e / --eval= 的代码串。
 * 非包裹形态返回 null。
 */
function interpreterWrapInner(tokens: string[]): string | null {
  const head = commandBasename(tokens[0] ?? '')
  if (INTERPRETER_WRAP_COMMANDS.has(head)) {
    const flagIdx = tokens.findIndex((t, i) => i > 0 && shortFlagClusterContains(t, 'c'))
    if (flagIdx === -1 || flagIdx + 1 >= tokens.length) return null
    return tokens[flagIdx + 1]!
  }
  if (head === 'eval') {
    return tokens.length > 1 ? tokens.slice(1).join(' ') : null
  }
  if (head === 'node') {
    const flagIdx = tokens.findIndex((t, i) => i > 0 && (t === '-e' || t.toLowerCase().startsWith(NODE_EVAL_LONG_PREFIX)))
    if (flagIdx === -1) return null
    const flag = tokens[flagIdx]!
    if (flag.toLowerCase().startsWith(NODE_EVAL_LONG_PREFIX)) return flag.slice(NODE_EVAL_LONG_PREFIX.length)
    return flagIdx + 1 < tokens.length ? tokens[flagIdx + 1]! : null
  }
  return null
}

/**
 * no-ask 必停判定（纯函数）：对命令串内每个 git 调用（含子壳、解释器包裹与环境变量
 * 前缀形态）归一化后跑谓词表，任一命中即返回登记表条目；无 git 本体 / 无命中 → null。
 *
 * 残余风险（宿主登记，不在本函数覆盖内）：① 既有用户 git 配置里已定义的危险别名
 * 两步链第二步（别名裸调用语义不可静态枚举）；② 变量展开族——`git $G --hard` /
 * `git reset $H`，tokenize 不展开变量，取值不可静态枚举，展开后命中必停形态仍放行；
 * ③ 命令替换输出作参数族——`git reset $(cat f)`，替换命令本身可见（串内 deny 命中
 * 照判），但其输出值不可静态枚举，展开为 --hard 等参数时放行。
 */
export function matchNoAskGitDeny(command: string): NoAskDenyRule | null {
  if (command === '') return null
  // 顶层串扫描预算 0：顶层引号串（echo / commit message 等良性参数）不展开，
  // 过杀面收敛；解包后的内层才携带串扫描预算（C1 内嵌字符串覆盖）。
  return matchGitInvocations(command, MAX_INTERPRETER_UNWRAP_DEPTH, 0)
}

/** 递归判定体：解包预算 + 串扫描预算逐层递减；封堵态（本层 token 含 GIT_CONFIG_* 赋值）
 *  或 xargs 在场（管道前段引号串与自身参数都会被组装执行）打开串扫描预算（内层命令串
 *  也纳入封堵/执行视野），封堵态在首个 git 调用处 na-009。 */
function matchGitInvocations(command: string, unwrapBudget: number, stringBudget: number): NoAskDenyRule | null {
  const tokens = tokenizeCommand(command)
  const gitConfigEnvSealed = tokens.some((t) => GIT_CONFIG_ENV_ASSIGN_RE.test(t))
  const xargsExecutes = tokens.some((t) => commandBasename(t) === XARGS_COMMAND)
  const effectiveStringBudget =
    gitConfigEnvSealed || xargsExecutes ? Math.max(stringBudget, MAX_STRING_TOKEN_SCAN_DEPTH) : stringBudget
  if (unwrapBudget > 0) {
    const inner = interpreterWrapInner(tokens)
    if (inner !== null && inner !== command) {
      const innerHit = matchGitInvocations(inner, unwrapBudget - 1, MAX_STRING_TOKEN_SCAN_DEPTH)
      if (innerHit !== null) return innerHit
    }
  }
  return scanInvocationTokens(tokens, effectiveStringBudget, gitConfigEnvSealed)
}

/** token 流扫描：git 调用归一化 + 谓词表；含空白的引号串 token 在预算内展开扫描。
 *  包装执行位（内容必被执行，不占串预算）：① 命令字位置（流首/边界或子壳开启后，
 *  env 赋值前缀不失位）的含空白 token——整串引号命令形态（`"git reset --hard"`，
 *  典型 ENOENT，deny 为必停类别内过杀）；② find -exec 族后段的含空白 token——
 *  `find . -exec "git reset --hard" {} +` / `-exec sh -c "…"`（后段提升到串扫描预算）。 */
/** token 流扫描的游标状态：命令字位置（流首/边界或子壳开启后）与 find -exec 后段标记。 */
interface InvocationScanCursor {
  atCommandWord: boolean
  inFindExecTail: boolean
}

/** 非 git token 的扫描处置：含空白 token 在包装执行位（find -exec 后段 / 命令字位置，
 *  不占串预算）或串扫描预算内展开重扫；env 赋值前缀不失命令字位置。
 *  返回命中即短路给调用方。 */
function scanNonGitToken(
  token: string,
  cursor: InvocationScanCursor,
  stringBudget: number,
  gitConfigEnvSealed: boolean,
): NoAskDenyRule | null {
  const hasWhitespace = /\s/.test(token)
  if (hasWhitespace && (cursor.inFindExecTail || cursor.atCommandWord)) {
    // 包装执行位：内容按命令串扫描（find -exec 后段提升到串扫描预算）
    const hit = scanInvocationTokens(
      tokenizeCommand(token),
      cursor.inFindExecTail ? Math.max(stringBudget, MAX_STRING_TOKEN_SCAN_DEPTH) : stringBudget,
      gitConfigEnvSealed,
    )
    if (hit !== null) return hit
  } else if (hasWhitespace && stringBudget > 0) {
    const hit = scanInvocationTokens(tokenizeCommand(token), stringBudget - 1, gitConfigEnvSealed)
    if (hit !== null) return hit
  }
  if (!ENV_ASSIGNMENT_RE.test(token)) cursor.atCommandWord = false
  return null
}

/** git 调用段判定：截取到 shell 边界的参数段归一化后跑谓词表，首中即返回登记条目。
 *  C4：命令串内存在 GIT_CONFIG_* 赋值（export / 前缀形态）→ 别名注入通道封堵，
 *  值内容不解析（不可静态枚举），git 调用即 na-009。 */
function matchGitCallAt(tokens: string[], gitIdx: number, gitConfigEnvSealed: boolean): NoAskDenyRule | null {
  if (gitConfigEnvSealed) return registeredRule('na-009')
  let end = gitIdx + 1
  while (end < tokens.length && !INVOCATION_BOUNDARY.has(tokens[end]!)) end++
  const cmd = normalizeGitInvocation(tokens.slice(gitIdx + 1, end))
  if (!cmd) return null
  for (const predicate of GIT_DENY_PREDICATES) {
    if (predicate.match(cmd)) return registeredRule(predicate.id)
  }
  return null
}

function scanInvocationTokens(tokens: string[], stringBudget: number, gitConfigEnvSealed: boolean): NoAskDenyRule | null {
  const cursor: InvocationScanCursor = { atCommandWord: true, inFindExecTail: false }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token === '(' || INVOCATION_BOUNDARY.has(token)) {
      cursor.atCommandWord = true
      cursor.inFindExecTail = false
      continue
    }
    if (FIND_EXEC_PREDICATES.has(token)) {
      cursor.inFindExecTail = true
      continue
    }
    if (isGitRwtToken(token)) return registeredRule('na-006')
    if (!isGitCommandToken(token)) {
      const hit = scanNonGitToken(token, cursor, stringBudget, gitConfigEnvSealed)
      if (hit !== null) return hit
      continue
    }
    const hit = matchGitCallAt(tokens, i, gitConfigEnvSealed)
    if (hit !== null) return hit
  }
  return null
}

/** 登记表查回（id ↔ description 单源在 no-ask.ts；未登记 id 属编程错误，fail-closed 返回 null 前先兜底构造）。 */
function registeredRule(id: string): NoAskDenyRule {
  const rule = NO_ASK_DENY_RULES.find((r) => r.id === id)
  if (rule !== undefined) return rule
  return { id, description: `no-ask deny predicate ${id}` }
}
