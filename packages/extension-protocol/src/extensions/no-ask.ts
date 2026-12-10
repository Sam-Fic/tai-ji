/**
 * no-ask 全托管模式共享契约（单一事实源）
 *
 * 托管依附 goal（goal-state 契约 noAsk 字段）：谓词 = goal status active 且 noAsk true。
 * 本模块承载跨扩展共享的全部字面量与纯函数，消费方（goal / ask-user / permission /
 * plan / scheduler / session-manager / canvas）import 单源，禁止各自复制字面量。
 *
 * 两个激活态来源（进程拓扑决定，slot 与 env 不共存于同一进程）：
 * - 主进程：goal 扩展安装 slot（闭包读内存态），本模块 isNoAskActive() 读 slot；
 * - 孙进程：goal 不在孙进程加载（slot 恒缺席），spawn 时刻 env 快照
 *   TAIJI_AGENT_NO_ASK 携带派发时刻的激活值，仅带 TAIJI_AGENT_SUBAGENT=1 的进程读。
 *
 * fail-open 两个方向：goal 扩展被禁用（slot 缺席且非 subagent 进程）→ false 不拦截；
 * ambient env 泄漏（无 SUBAGENT 标记的进程）→ 不读 env，不误拦截。
 */

// ── slot key（C-ext-06「包名.角色」全限定命名）──────────

/**
 * no-ask 谓词 slot 的 globalThis key。
 *
 * goal 扩展安装（闭包读 session 内存态——状态转移零同步点），其余扩展消费。
 * 与 GOAL_INIT_SLOT_KEY 同形态：两侧不共享运行时模块时靠同一字符串拿到同一 slot，
 * 故改名必须同步全部消费方（本常量即单源，消费方 import 而非复制字面量）。
 */
export const NO_ASK_SLOT_KEY = Symbol.for('@zhushanwen/pi-goal.noAsk')

/** no-ask 谓词 slot 的规范函数签名（零参——闭包自持 goal 状态）。 */
export type NoAskSlotFn = () => boolean

// ── 孙进程 env 快照键 ────────────────────────────────

/**
 * 孙进程 no-ask 激活快照 env 键。
 *
 * 写侧 = pi-subagent-cli buildChildEnv extras（run 参数派生，spawn 时刻快照语义——
 * 快照不回写，派发后主会话的模式变化不覆盖在途孙进程）；读侧仅 isNoAskActive()，
 * 且仅当进程带 TAIJI_AGENT_SUBAGENT=1（SDK 注入的孙进程标记）。
 * 入站放行走既有 TAIJI_ 前缀白名单；出站 deny 名单不含本键。
 */
export const TAIJI_AGENT_NO_ASK = 'TAIJI_AGENT_NO_ASK'

// ── 生效谓词 ────────────────────────────────────────

/**
 * 托管生效谓词（纯函数）：goal active 且 noAsk 显式 true。
 *
 * status === 'active' 使 goal 转入 paused/blocked/终态时托管自动熄灭（C3 零代码）；
 * noAsk 可选字段缺席（新建 goal、旧 entry）按未托管处理（缺省不托管，C3）。
 */
export function deriveNoAskEffective(
  status: string | undefined,
  noAsk: boolean | undefined,
): boolean {
  return status === 'active' && noAsk === true
}

/**
 * 读取当前进程的 no-ask 激活态（全扩展统一入口，勿自读 slot/env）。
 *
 * 优先 slot（主进程，goal 扩展闭包读内存态）；slot 缺席时仅孙进程
 * （TAIJI_AGENT_SUBAGENT=1）回落 env 快照；其余一律 false（fail-open）。
 */
export function isNoAskActive(): boolean {
  const slot = Reflect.get(globalThis, NO_ASK_SLOT_KEY)
  if (typeof slot === 'function') {
    return (slot as NoAskSlotFn)() === true
  }
  if (process.env.TAIJI_AGENT_SUBAGENT === '1') {
    return process.env[TAIJI_AGENT_NO_ASK] === '1'
  }
  return false
}

// ── 必停清单（机器闸门数据 + 注入段文案派生源）────────

/** 必停规则条目（permission 顶部门控按 pattern 对完整命令串匹配；description 为拒绝理由与 goal 注入段清单派生源）。 */
export interface NoAskDenyRule { // oe-exempt:20261210:framework:跨扩展契约数据形状——消费方 permission 闸门与 goal 注入段分属 intercept/trunk 两枝，本枝先立接口单实现
  /** 规则 id（no-ask 前缀，与 permission 内置 bd-* 区分） */
  id: string
  /** RegExp 源字符串，按 new RegExp(pattern, 'i') 编译后对 bash 完整命令串匹配 */
  pattern: string
  /** 规则描述：permission deny 理由 + goal 注入段必停清单文案（单源派生） */
  description: string
}

/**
 * no-ask 必停清单（G7：全托管构成 Git 授权，但以下操作仍不允许）。
 *
 * 六条覆盖用户裁决的必停类别：硬重置丢弃未提交改动（reset --hard）、checkout --
 * 丢弃路径改动、restore 丢弃改动、clean -f 强制清未跟踪、删分支（本地 branch -d/-D
 * 与远端 push --delete / :branch 冒号 refspec）、删 worktree（git worktree remove
 * 与 git-rwt 包装命令）。数据只在本模块登记；拦截执行在 permission 扩展顶部门控
 * （先于档位分支，四档生效），文案派生在 goal 注入段——两端同源，无对账义务。
 */
export const NO_ASK_DENY_RULES: readonly NoAskDenyRule[] = [
  { id: 'na-001', pattern: '\\bgit\\s+reset\\s+--hard\\b', description: 'git reset --hard' },
  { id: 'na-002', pattern: '\\bgit\\s+checkout\\s+--', description: 'git checkout -- <path> (discard changes)' },
  { id: 'na-003', pattern: '\\bgit\\s+restore\\b', description: 'git restore' },
  { id: 'na-004', pattern: '\\bgit\\s+clean\\b.*(\\s-(?:[a-zA-Z]*f)|--force)', description: 'git clean -f / --force' },
  {
    id: 'na-005',
    // 注意：类别动词后用 \b 锚（不用 \s+）——\s+ 贪婪吃掉后面 flag 前的空白后，
    // .* 回溯找不到 \s- 前缀（branch -D 紧随形态失配）；\b 零宽让 .* 含空白回溯。
    pattern:
      '\\bgit\\s+branch\\b.*(\\s-[dD]\\b|\\s--delete\\b)|\\bgit\\s+push\\b.*(\\s--delete\\b|\\s:\\S)',
    description: 'delete branches (git branch -d/-D, git push --delete / :branch)',
  },
  { id: 'na-006', pattern: '\\bgit\\s+worktree\\s+remove\\b|\\bgit-rwt\\b', description: 'git worktree remove / git-rwt' },
]

// ── 无进展双阈值（C4 裁决：软阈值升级文案，硬阈值自动停止）──

/**
 * 无进展软阈值：连续无进展轮数达到本值后，下一轮 continuation 换升级文案
 * （指明 report_blocked 是唯一出口、列出可行动作）。
 *
 * 判据是事实计数（本轮 assistant 消息零 toolCall 内容块），不是墙钟——
 * ADR-0190 禁时间判死，本机制是计数触达后的显式停止，收终归人（可 resume）。
 * 包内常量不开放配置（design 显式不做「软阈值与硬阈值可配置」，无任何修改通道）。
 */
export const NO_PROGRESS_SOFT_LIMIT = 1

/**
 * 无进展硬阈值：连续无进展轮数达到本值即自动停止——goal 转 blocked
 * （复用 report_blocked 同款状态转移）、停发 continuation（停所有轮），
 * /goal resume 或 /no-ask on 可复活。与软阈值同为包内常量，不开放配置。
 */
export const NO_PROGRESS_HARD_LIMIT = 3

// ── 拦截点文案（C5 裁决：中文原句 + 中文行动指引）────────

/** ask_user 类拦截点的固定返回文案核心句（用户 S1 原句，逐字）。 */
export const NO_ASK_INTERCEPT_TEXT = '用户进入了全托管模式，由agent自主决策，不要提问'

/** 拦截点附带的一句中文行动指引（与核心句拼用；确需用户输入或触必停清单时停止）。 */
export const NO_ASK_INTERCEPT_GUIDANCE =
  '请自主决策并继续；确需用户输入或属于必停清单时，说明所需后停止'
