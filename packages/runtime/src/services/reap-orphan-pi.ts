/**
 * 孤儿 pi 进程收殓（docs/architecture/integrity-hardening.md §3.4 D4a/D4b，修 M6 / G4；
 * 判据 v2：方案 B 布局对齐后的 spawn 清单四条合取，设计 2026-09-10 §6.12 / 实施计划 U17）。
 *
 * 背景：runtime 被 SIGKILL/OOM 后，它 spawn 的 pi 子进程与 supervisor 拉起的新 runtime
 * 不再是父子关系，无人回收——挂住的 pi 持有 API key、长 turn 继续烧 token（失败模式 F）。
 * pi 自身的 stdin-EOF 自杀链有两个挂起点（dispose handler 串行 await 无超时 /
 * flushRawStdout 遇 EPIPE throw 跳过 exit），均在 pi 源码侧、taiji 不可修，因此需要不依赖
 * 父进程存活的自救兜底：新 runtime 启动后由 startup-background-init.ts 的
 * scheduleOrphanReapChain 立即调度收殓（原 5s 延迟窗已随 ADR-0122 退役——判据
 * argv/ppid=1 事实化后不误杀本 runtime 的子进程，时间窗属纯保险；退役登记见
 * 本文件尾部退役段与 startup-background-init.ts 函数体注释）。
 *
 * 孤儿判据沿革（argv，跨平台统一）：
 * - env 判据（PI_CODING_AGENT_DIR，D4a 原案）被本机探针在案否决：macOS 的 `ps eww` 与
 *   `launchctl procinfo` 均因 SIP 拿不到其他进程的 env（Linux 才有 /proc/<pid>/environ
 *   可用），env 判据无法跨平台——已死，不重开。
 * - v1 argv 判据「--session-dir 值 ≡ getSessionsDir() 精确相等」已死：方案 B（数据布局
 *   完整对齐 pi 0.84.x 默认布局，设计 §6.10-§6.12）删除了 --session-dir argv（pi 走
 *   默认派生），v1 判据失去判别位。
 * - v2（现行）= 四条合取，缺一不可（实现见 matchesOwnPiArgv / findOrphanPiRows）：
 *   ① `--mode rpc`（防误杀用户手跑的交互式 pi）；
 *   ② argv 含 `--no-extensions`——主判别位：taiji spawn 恒带（pi-rpc
 *      buildPiMainAgentArgs 首行，U1 收敛后 rpc-client 经公共包构造），用户裸 pi 与
 *      AGENTS.md 实测命令模板均不带，机器可判的硬分界。已知例外（2026-10-31 终态同步
 *      补登）：btw fork bootstrap 一次性进程（btw-fork-exec.ts 硬编码 argv）不带该
 *      flag——判据②不命中即不在收割射程（fail-safe 方向：只漏收不误杀；该例外是否
 *      收编 spawn 常量单源属 btw 域裁决，登记见 btw-fork-exec.ts 文件头
 *      「关键红线呼应」区块的跨域登记行）；
 *   ③ argv 中任一 `--extension`/`--skill` 值与 spawn 清单中某项精确相等。清单 =
 *      `<dataDir>/run/pi-spawn-markers.json`（写侧 spawn-markers.ts，每次 spawn 全量
 *      覆盖写，仅登记 taiji staged 专属路径；用户配置来源 ~/.pi/、项目 .pi/、~/.agents/
 *      一律不进清单——登记它们 = 为误杀用户进程开门，v5 原案被活体证据否决）；
 *   ④ ppid === 1（防线②，见下）。
 *
 * 原理性极限（设计 §6.12 已声明接受）：四条合取全部是 argv/ppid 可观测量的函数，等价类
 * = 「与 taiji spawn 同形的 argv」。用户排障时从 ps 完整复制 taiji pi 的 argv 重跑并孤儿化，
 * 与真孤儿在判据维度完全同形，原理上不可区分——接受该极限，不为此加机制。
 *
 * 误杀三重防线（D4b，缺一不可）：
 * ① 判据 v2 四条合取（上）；值匹配只走 === 整 token 比较，禁止子串/前缀命中
 *   （/a/b 不得匹配 /a/bc）；
 * ② ppid === 1（reparent 证据，跨实例保护的关键防线）。taiji 直接 spawn pi、无 wrapper，
 *   父 runtime 活着时 pi 的 ppid 恒等于该 runtime pid；父死后内核把孤儿 reparent 到
 *   init/launchd（pid 1）。因此「argv 匹配 + ppid=1」= 原父已死 = 真孤儿。为什么不用
 *   「ppid ≠ 本 runtime pid」排除法：dev 自动隔离 userData 与数据目录（main.ts dev 分支
 *   setPath，TAIJI_AGENT_DATA_DIR 缺省 ~/.taiji-dev），dev/prod 默认并存已天然不同
 *   目录；跨实例误杀的真实场景是 TAIJI_AGENT_DATA_DIR 显式指向同一目录双开，该场景下
 *   两实例可同时合法并存，对方的活跃 pi（ppid=对方 runtime pid）必须不杀（本机实测
 *   形态：打包版 runtime 40842 名下 3 个活跃 pi，ppid=40842）。已知边界：Linux
 *   subreaper 场景（用户级 systemd 等）孤儿 reparent 到 subreaper 而非 1，此时漏收
 *   （fail-safe 方向，宁漏不误杀）。
 * ③ Electron 单实例锁（W0 已落地 requestSingleInstanceLock）：只排除同 userData 的
 *   第二实例；dev/prod userData 不同、并存合法，「另一合法实例的 pi」由防线②的
 *   ppid=1 判据保护，单实例锁不承担该职责。
 *
 * 收殓范围（方案 B 显式声明，设计 §6.12）：v1 判据下孤儿 subagent pi 不被
 * 收殓（其 --session-dir 指向 subagents/… ≠ 主 session 目录）；v2 下 subagent pi
 * 的 argv 由 pi-subagent-cli buildSpawnArgs 构造——恒定 --no-extensions 基座 +
 * --extension 白名单集（宿主自主 pi argv 的 staged 集按 structured-output 白名单收窄，
 * 经 wire ctx.extensionPaths 下发，structured-output 属 mandatory builtin 恒在 staged
 * 集即恒在清单）→ 四条合取①②③
 * 全过，开始被收殓。方向是修复 v1 漏收（孤儿 subagent 同样烧 token），属预期改进。
 * 活跃 subagent pi 的 ppid ≠ 1（父为引擎 CLI 进程或 runtime），不满足④，不受影响。
 * 孤儿收殓时序：pi 的直接父进程退出使其 reparent
 * 到 ppid=1 后，下一轮 reap 收。
 *
 * 清单缺失 fail-safe（宁漏不误杀，方向对齐 D4b）：清单文件缺失/读不到/坏 JSON → 跳过
 * 本轮收殓并记日志。清单读取经组合根注入（readSpawnMarkers，D6c port 纪律——清单文件
 * io 归 infra/spawn-markers.ts 读写两侧 SSOT，services 层不 import infra），注入函数
 * 返回 null 即触发本降级。写侧每次 spawn 全量覆盖写、mandatory builtin 恒传保证清单常态
 * 存在且非空（§11.11）；本降级只覆盖异常态（首启前 / 磁盘故障 / 人为删除）。
 *
 * 处置：SIGKILL 直杀（ADR-0122：kill 族 grace 优雅退出窗退役，含 lstart 复用复验）——原
 * SIGKILL；每条记日志，失败仅记日志 + 崩溃 journal reap-failed 事件不抛（收殓是 best-effort
 * 兜底，不允许阻塞或击穿启动）。幂等：重复执行只是再扫一遍进程表。
 */
import { execFile } from 'node:child_process'
import type { CrashJournalEvent } from '@taiji/shared'
// spawn argv 判据常量同引（startup 设计 §7.2「孤儿收割判据单源」）：判据①②的 flag 形态
// 与值承载 flag 名与 pi-rpc spawn 构造共用同一组常量——构造侧改 flag 时本判据同步失效
// 的窗口被对账测试锁住（services-root-bundle spawn argv 判据对账段）。
import { PI_SPAWN_MODE_ARGS, PI_SPAWN_NO_EXTENSIONS, PI_SPAWN_SKILL_FLAG, PI_SPAWN_EXTENSION_FLAG } from '@zhushanwen/pi-rpc'
import { getCrashJournal } from '../infra/crash-journal.js'
import { redactArgvLine } from '../infra/pi/argv-redact.js'
import type { SpawnMarkerEntry } from '../infra/pi/spawn-markers.js'

/**
 * reaped journal 行使用 schema 登记的扩展字段 pid/ppid（偏差 #32③：扩展字段登记 SSOT =
 * shared crash-journal-schema.ts CrashJournalEvent，本地不再重复声明）。设计 D1 矩阵
 * reaped 行验收要求「pid + argv/ppid 判据摘要」可机器消费——pid/ppid 走结构化字段
 * （评估器计数与归因不解析文本），argv 摘要走既有 detailDigest（≤2KB 内嵌，schema 无
 * argv 对应字段）。writer 以 spread 序列化，扩展字段原样落盘 JSONL。
 */

// 无时间机制（时间阈值禁令，ADR-0190）：ps 枚举不设墙钟（同步等待自然返回）；杀链 =
// SIGKILL 直杀（无优雅退出宽限）；孤儿收割在启动编排内同步判定，无独立延迟窗——误杀防护
// 由判据本体承载（argv 四条合取 + ppid=1 是事实判据，不靠时间窗区分新旧进程）。

/** ps 单行解析结果（`ps -axo pid=,ppid=,command=` 的一行）。 */
export interface PsRow {
  pid: number
  ppid: number
  /** command 列原始文本（argv 空白连接，个别环境可能保留引号形态）。 */
  command: string
}

/**
 * 解析 `ps -axo pid=,ppid=,command=` 输出（macOS/Linux 通用，`列名=` 抑制表头）。
 * 非数字 pid/ppid 的行（空行、异常输出）跳过——fail-open 只影响扫描覆盖范围，不影响精确性。
 */
export function parsePsOutput(stdout: string): PsRow[] {
  const rows: PsRow[] = []
  for (const line of stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    if (!m) continue
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] })
  }
  return rows
}

/**
 * 引号感知的 argv 分词（纯函数）。
 *
 * 真实 macOS/Linux ps 的 command 列不保留引号、只用空格连接，但测试与个别环境会以
 * 带引号形态呈现——分词按 POSIX 近似规则处理（引号内空格不分词，引号本身剥离）。
 * 真实 ps 不加引号时含空格的路径会被拆碎：v2 判据③要求值级精确相等，拆碎即不匹配，
 * 该进程漏收（fail-safe 方向 = 宁漏不误杀，v1 的尾部整串兜底随 --session-dir 判据
 * 一并退役——taiji argv 里 --extension/--skill 不处尾部，兜底无对应物）。
 *
 * 实现为单字符状态机（consumeArgvChar 转移 + flushArgvToken 截断）。
 */
export function tokenizeArgv(command: string): string[] {
  const st: ArgvTokenizerState = { tokens: [], cur: '', quote: null, hasToken: false }
  for (const ch of command) {
    consumeArgvChar(st, ch)
  }
  flushArgvToken(st)
  return st.tokens
}

/** argv 分词状态机的可变态（tokenizeArgv 局部持有，转移逻辑拆到 consumeArgvChar）。 */
interface ArgvTokenizerState {
  tokens: string[]
  cur: string
  quote: '"' | "'" | null
  hasToken: boolean
}

/** 截断当前 token（hasToken 时入列并复位累积态；连续空白不多产空 token）。 */
function flushArgvToken(st: ArgvTokenizerState): void {
  if (st.hasToken) {
    st.tokens.push(st.cur)
    st.cur = ''
    st.hasToken = false
  }
}

/** 单字符状态转移：引号内累积 / 引号开闭 / 空白截断 / 普通字符累积。 */
function consumeArgvChar(st: ArgvTokenizerState, ch: string): void {
  if (st.quote !== null) {
    // 引号内：同款引号即结束，其余字符（含空白）原样累积
    if (ch === st.quote) st.quote = null
    else st.cur += ch
    return
  }
  if (ch === '"' || ch === "'") {
    st.quote = ch
    st.hasToken = true
    return
  }
  if (ch === ' ' || ch === '\t') {
    flushArgvToken(st)
    return
  }
  st.cur += ch
  st.hasToken = true
}

/**
 * 收集 flag 的全部值（`--flag value` 与 `--flag=value` 两形态，全 argv 扫描、顺序无关）。
 * spawn 的 argv 可重复传同一 flag（`--extension p1 --extension p2 …`，pi-rpc
 * appendSkillArgs / appendExtensionArgs 逐路径 push），判据③「任一值 ∈ 清单」必须遍历全部出现。
 */
function collectFlagValues(tokens: string[], flag: string): string[] {
  const values: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === flag) {
      if (tokens[i + 1] !== undefined) values.push(tokens[i + 1])
    } else if (tokens[i].startsWith(flag + '=')) {
      values.push(tokens[i].slice(flag.length + 1))
    }
  }
  return values
}

/** 取 flag 第一个值（collectFlagValues 薄包装，单值语义消费点：--mode）。 */
function flagValue(tokens: string[], flag: string): string | null {
  return collectFlagValues(tokens, flag)[0] ?? null
}

/** 参与清单匹配的两个值承载 flag（pi-rpc appendSkillArgs / appendExtensionArgs 的注入段，判据③单源同引）。 */
const MARKER_FLAGS = [PI_SPAWN_EXTENSION_FLAG, PI_SPAWN_SKILL_FLAG] as const

/**
 * 判定 ps 行是否「taiji spawn 的 pi RPC 进程」——判据 v2 四条合取的前三条（第四条
 * ppid===1 在 findOrphanPiRows）：
 *
 * ① `--mode rpc`：必要条件——用户在终端手工跑的交互式 pi 不带它，没有这条会误杀
 *   用户自己的调试进程；
 * ② argv 含独立 token `--no-extensions`（主判别位）：taiji spawn 恒带（pi-rpc
 *   buildPiMainAgentArgs 首行），用户裸 pi / AGENTS.md 实测命令模板不带（btw fork
 *   bootstrap 一次性进程除外——argv 不带该 flag，判据②不命中即不在收割射程，
 *   fail-safe 方向，见文件头判据②例外补登）。boolean
 *   flag 只判 token 存在性（精确整
 *   token，`--no-extensions-x` 之类前缀延伸不算）；
 * ③ 任一 `--extension`/`--skill` 值与 markerPaths 中某项【精确相等】（=== 整串，禁
 *   子串/前缀：/a/b 不得匹配 /a/bc）。空清单恒 false（防御：调用方在清单缺失时已
 *   跳过收殓，此处不依赖该前置）。
 */
export function matchesOwnPiArgv(row: PsRow, markerPaths: readonly string[]): boolean {
  const tokens = tokenizeArgv(row.command)
  if (flagValue(tokens, PI_SPAWN_MODE_ARGS[0]) !== PI_SPAWN_MODE_ARGS[1]) return false
  if (!tokens.includes(PI_SPAWN_NO_EXTENSIONS)) return false
  if (markerPaths.length === 0) return false
  const markers = new Set(markerPaths)
  return MARKER_FLAGS.some(flag => collectFlagValues(tokens, flag).some(v => markers.has(v)))
}

/** init/launchd 的 pid——内核 reparent 孤儿的默认归宿（macOS launchd / Linux systemd）。 */
const INIT_PID = 1

/** 只有内核 reparent 到 init 才是孤儿；holder 持有 pi 时 ppid 是 holder，必然不命中。 */
export function isReparentedToInit(row: PsRow): boolean {
  return row.ppid === INIT_PID
}

/**
 * 从 ps 行集合筛出可处置孤儿：判据 v2（防线①，matchesOwnPiArgv 四条合取前三条）且
 * ppid=1（防线②，reparent 证据：原父 runtime 已死）。pid/ppid 等于 ownPid 的行一并
 * 排除——正常场景 runtime pid ≠ 1，该检查恒被 ppid=1 蕴含，仅为 pid namespace 容器内
 * runtime 自身即 pid 1 的异形兜底。返回 PsRow（含 command 供日志摘要）而非裸 pid。
 */
export function findOrphanPiRows(rows: PsRow[], markerPaths: readonly string[], ownPid: number): PsRow[] {
  return rows.filter(
    r => r.pid !== ownPid && r.ppid !== ownPid && isReparentedToInit(r) && matchesOwnPiArgv(r, markerPaths),
  )
}

export interface ReapOrphanOptions {
  /**
   * 本实例数据目录（getDataDir()）——spawn 清单 <dataDir>/run/pi-spawn-markers.json 的
   * 读取根与收殓日志标识。u17 改名自 sessionsDir：v1 判据的 --session-dir 等值目标已随
   * 方案 B 消亡。
   */
  dataDir: string
  /** 本 runtime 进程 pid（排除其活跃子进程，防线②）。 */
  ownPid: number
  /**
   * 杀链决策日志的「谁触发」（crash-resilience §3.3 D6-⑥，E2 归因缺口修复）：
   * 调用方自述（如 'startup-sweep'）。可选，缺省 'unspecified'——不强制改动既有
   * 调用方（startup-background-init），新调用方应显式传入。
   */
  trigger?: string
  /** 进程枚举注入（测试替身）；缺省真实执行 ps。返回 ps stdout 原文。 */
  listProcesses?: () => Promise<string>
  /** 信号注入（测试替身）；缺省 process.kill。 */
  signal?: (pid: number, signal: 'SIGKILL') => void
  /**
   * spawn 清单读取（必填，D6c port 纪律）：组合根注入 infra/spawn-markers 的
   * readSpawnMarkerList(getDataDir()) 闭包，测试注入替身。返回 null = 清单缺失/读不到/
   * 坏 JSON/格式坏（原因已由 infra 读侧记 warn 日志）→ 本轮跳过收殓（宁漏不误杀）。
   */
  readSpawnMarkers: () => string[] | null
  /**
   * spawn 清单条目视图（E 程序 N3/E10：收割 stopped 定位链的 path→sessionId 反查源）。
   * 可选：未注入 = reapedSessionIds 恒空（不定位不写终态，宁漏不误写）；返回 null
   * （清单缺失/坏）同空处理。
   */
  readSpawnMarkerEntries?: () => SpawnMarkerEntry[] | null
  /**
   * 进程启动时间读取注入（SIGKILL 前 pid 复用复验的防线依赖）；缺省真实执行
   * `ps -p <pid> -o lstart=`。返回 null = ps 不可用/解析失败——防线尽力而为，
   * 调用方按现状继续（不因防线缺席放弃处置）。
   */
  readProcessStartTime?: (pid: number) => Promise<number | null>
}

export interface ReapOrphanResult {
  /** 扫描到的进程行数（诊断用）。 */
  scanned: number
  /** 成功回收（SIGKILL 命中 / 已自行退出 / ESRCH 幂等）的孤儿 pid。 */
  reaped: number[]
  /** 处置失败的孤儿 pid（仅日志，不抛）。 */
  failed: number[]
  /** 平台不支持（Windows / ps 不可用）时为 true——已知边界，非错误。 */
  unsupported: boolean
  /**
   * E 程序 N3/E10：成功回收孤儿按 spawn 清单反查得的 sessionId 清单（去重；定位链 =
   * 孤儿 argv 值 ∩ 清单条目.path → 条目.sessionId）。终态 sidecar 写入与摘要 upsert
   * 归调用方编排（本模块不触 sessionStore/publisher）。定位不可得（未注入 entries /
   * 清单旧形态无 sessionId / fork relabel 指旧 id）= 清单缺项，宁漏不误写。
   */
  reapedSessionIds: string[]
}

/** ESRCH = 目标 pid 不存在（扫描到处置之间自行退出，或探活确认已死）。 */
function isProcessGone(e: unknown): boolean {
  return (e as NodeJS.ErrnoException)?.code === 'ESRCH'
}

/** argv 日志摘要截断长度：防 ps 极端长 command 刷屏，保留头部（pi 路径 + --mode rpc 可辨识）。 */
const ARGV_SUMMARY_MAX = 200

/**
 * argv 摘要：先经共享脱敏（设计 `mode-system-composer-density` §7.2
 * argv 日志脱敏 / §7.6 写侧 / 探针 P15）再做长度封顶——两处回显（本处与 rpc-client spawn
 * 日志）必须共用同一实现，只堵一条等于没堵。脱敏保留非值 token，故 `--mode rpc` 等诊断串
 * 与 `detailDigest` 既有断言不受影响；提示词 flag 的值只记 `<N chars>`。
 */
function argvSummary(command: string): string {
  return redactArgvLine(command, ARGV_SUMMARY_MAX)
}

function defaultListProcesses(): Promise<string> {
  // -axo 全量进程；列名后缀 `=` 抑制表头；输出走 pipe（非 TTY）时 command 列不按
  // 终端宽度截断。数组参数经 execFile 不经 shell（对齐 git-executor 惯例）。
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      ['-axo', 'pid=,ppid=,command='],
      { encoding: 'utf8' },
      (err, stdout) => {
        if (err) reject(err)
        else resolve(stdout)
      },
    )
  })
}

function defaultSignal(pid: number, signal: 'SIGKILL'): void {
  process.kill(pid, signal)
}

/**
 * 读进程启动时间（epoch ms）；ps 失败/目标不存在/解析失败返回 null（防线尽力而为）。
 * 单目标查询是毫秒级本地操作，10s 只是无 ps/假死兜底。SIGKILL 前 pid 复用复验的
 * 数据源（killOrphan 内两时点比对），与 pid/探活链同名私有实现语义一致。
 */
function defaultReadProcessStartTime(pid: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }, (err, stdout) => {
      if (err) {
        resolve(null)
        return
      }
      const parsed = Date.parse(String(stdout).trim())
      resolve(Number.isNaN(parsed) ? null : parsed)
    })
  })
}

/**
 * 收割定位链（E10/UR-2）：成功回收 pid 集 → 孤儿 argv 值 ∩ 清单条目 path → sessionId。
 * 值匹配同判据③（=== 整 token 精确相等，禁子串/前缀）；entries 未注入/空/无 sessionId
 * = 定位不可得，返回空（宁漏不误写）。
 */
function resolveReapedSessionIds(
  reapedPids: readonly number[],
  rows: readonly PsRow[],
  entries: readonly SpawnMarkerEntry[] | null,
): string[] {
  if (!entries || entries.length === 0) return []
  const pathToSid = new Map<string, string>()
  for (const entry of entries) {
    if (entry.sessionId !== undefined) pathToSid.set(entry.path, entry.sessionId)
  }
  if (pathToSid.size === 0) return []
  const rowByPid = new Map(rows.map((r) => [r.pid, r] as const))
  const located = new Set<string>()
  for (const pid of reapedPids) {
    const row = rowByPid.get(pid)
    if (row === undefined) continue
    const tokens = tokenizeArgv(row.command)
    for (const flag of MARKER_FLAGS) {
      for (const value of collectFlagValues(tokens, flag)) {
        const sid = pathToSid.get(value)
        if (sid !== undefined) located.add(sid)
      }
    }
  }
  return [...located]
}

/**
 * 执行一次孤儿收殓：枚举 → 读清单 → 筛选 → 逐个 SIGKILL 直杀（lstart 复用复验前置）。
 * 清单缺失/坏（readSpawnMarkers 返回 null）→ 跳过本轮（fail-safe，宁漏不误杀）。
 * 本函数不抛（全路径 catch 或降级返回），调用方可安全 fire-and-forget。
 */
/**
 * 逐孤儿处置 + journal 双写（crash-forensics §3.3 D1）：SIGKILL 直杀逐 pid 执行，
 * reaped / reap-failed 两类事件挂处置结果处（事件名语义 = 已收殓 / 处置失败，防误记）。
 * journal best-effort（writer append 自吞错不向收殓链传播）。
 */
async function reapOrphansWithJournal(
  orphans: PsRow[],
  deps: {
    signal: (pid: number, signal: 'SIGKILL') => void
    readProcessStartTime: (pid: number) => Promise<number | null>
  },
): Promise<{ reaped: number[]; failed: number[] }> {
  const reaped: number[] = []
  const failed: number[] = []
  for (const row of orphans) {
    const ok = await killOrphan(row, deps.signal, deps.readProcessStartTime)
    if (ok) {
      reaped.push(row.pid)
      // journal 双写（crash-forensics §3.3 D1 reaped 行：杀链判据命中处置成功处，与既有
      // 逐 pid 处置日志同点）。挂在 ok 分支而非发现处：事件名语义 = 已收殓，处置失败
      // 进 failed 不记 reaped（防误记）。best-effort：writer append 自吞错不向收殓链传播。
      // 经中间变量传入（扩展字段过 schema 闭接口的 excess property check）。
      const journalEvent: CrashJournalEvent = {
        layer: 'pi',
        event: 'reaped',
        pid: row.pid,
        ppid: row.ppid,
        detailDigest: `argv matches spawn marker list (--mode rpc + --no-extensions + staged extension/skill value) AND ppid=1; argv: ${argvSummary(row.command)}`,
      }
      getCrashJournal().append(journalEvent)
    } else {
      failed.push(row.pid)
      // journal 双写（reap-failed 行，与 reaped 同 schema 同挂点阶段）：处置失败率可机器
      // 对账（评估器按 event 计数），失败原因进 detailDigest。best-effort 同 reaped 行。
      const journalEvent: CrashJournalEvent = {
        layer: 'pi',
        event: 'reap-failed',
        pid: row.pid,
        ppid: row.ppid,
        detailDigest: `orphan matched spawn marker list + ppid=1 but disposal failed (signal error, non-ESRCH); argv: ${argvSummary(row.command)}`,
      }
      getCrashJournal().append(journalEvent)
    }
  }
  return { reaped, failed }
}

export async function reapOrphanPiProcesses(options: ReapOrphanOptions): Promise<ReapOrphanResult> {
  const { dataDir, ownPid, readSpawnMarkers } = options
  const listProcesses = options.listProcesses ?? defaultListProcesses
  const signal = options.signal ?? defaultSignal
  const readProcessStartTime = options.readProcessStartTime ?? defaultReadProcessStartTime

  const result: ReapOrphanResult = { scanned: 0, reaped: [], failed: [], unsupported: false, reapedSessionIds: [] }

  // 平台边界：Windows 无 ps（也无 /proc）。降级为单条 warn 的已知边界，不阻塞启动。
  if (process.platform === 'win32') {
    console.warn('[orphan-reap] platform does not support orphan pi reaping (no ps on Windows); known limitation, skipped')
    result.unsupported = true
    return result
  }

  let stdout: string
  try {
    stdout = await listProcesses()
  } catch (e) {
    // ps 缺失/不可执行：与 Windows 同级的已知边界，warn 一次即返回（不重试、不上抛）。
    console.warn('[orphan-reap] process enumeration unavailable, orphan pi reaping skipped (known limitation):', e instanceof Error ? e.message : e)
    result.unsupported = true
    return result
  }

  const rows = parsePsOutput(stdout)
  result.scanned = rows.length
  // 清单缺失/读不到/坏 JSON → 跳过本轮收殓（原因已由注入的读侧——infra readSpawnMarkerList
  // 记 warn 日志；fail-safe 方向 = 宁漏不误杀，绝不回到无清单的宽匹配）。
  const markerPaths = readSpawnMarkers()
  if (markerPaths === null) return result
  if (markerPaths.length === 0) {
    // 合法空数组（写侧零 staged 值也写文件）：判据③「任一值 ∈ 清单」对任何 argv 恒
    // false——本轮收殓结构性全局失效。与「文件缺失/坏」（null 路径，读侧已 warn）区分：
    // 清单在但为空通常是最近一次 spawn 的 staged 集为空（或登记规则收窄），须可诊断。
    console.warn('[orphan-reap] spawn marker list is empty — orphan criterion 3 (marker value match) can never hit, reaping is ineffective this run; check the staged extension/skill set of the most recent spawn')
  }
  const orphans = findOrphanPiRows(rows, markerPaths, ownPid)
  if (orphans.length === 0) return result

  // D5①（session-dead-structural-fixes）：kill 路径全量日志 K7——收殓决策点升级 warn 含
  // 调用源与信号链（下各 pid 级明细 log 保持既有粒度不动）；u17 后判据为 spawn markers，
  // 清单条目数与数据目录一并记入。
  console.warn(`[orphan-reap] found ${orphans.length} orphan pi process(es) matching spawn markers (${markerPaths.length} entries, dataDir=${dataDir}), reaping (kill_source=reap_orphan | who: runtime startup reap, previous runtime died leaving unparented pi | chain: ps scan -> argv + ppid=1 orphan match -> SIGKILL)`)
  // 杀链决策日志（crash-resilience §3.3 D6-⑥，E2 归因缺口的直接修复）：一条结构化
  // 行回答「谁触发 / 杀哪些 pid / 为什么」——动作/目标/原因字段化（console patch 的
  // meta 走 JSON.stringify 单行落盘 runtime 主日志），与下方逐 pid 处置行互为索引。
  console.log('[orphan-reap] kill decision', {
    action: 'reap_orphan_pi',
    trigger: options.trigger ?? 'unspecified',
    scanned: result.scanned,
    targets: orphans.map(r => ({ pid: r.pid, ppid: r.ppid })),
    reason: 'argv matches spawn marker list (--mode rpc + --no-extensions + staged extension/skill value) AND ppid=1 (parent runtime dead, orphan reparented to init)',
  })
  const { reaped, failed } = await reapOrphansWithJournal(orphans, {
    signal, readProcessStartTime,
  })
  result.reaped = reaped
  result.failed = failed
  // E 程序 N3：收割定位链（E10 清单条目 sessionId 反查）——空 entries / 定位不可得 = 空清单。
  result.reapedSessionIds = resolveReapedSessionIds(result.reaped, rows, options.readSpawnMarkerEntries?.() ?? null)
  // 收殓结果汇总（D6-⑥ 配套：决策 → 结果闭环，failed 非空时归因有据）
  console.log('[orphan-reap] reap result', {
    action: 'reap_orphan_pi_result',
    trigger: options.trigger ?? 'unspecified',
    reaped: result.reaped,
    failed: result.failed,
  })
  return result
}

/**
 * 单个孤儿的处置序列。返回 false = 处置失败（调用方记入 failed，仅日志不抛）。
 *
 * SIGKILL 直杀（ADR-0122：SIGTERM grace 优雅退出窗退役）。SIGKILL 发射前 pid 复用复验
 * （防线尽力而为）：处置起点锚定一次 ps lstart，SIGKILL 发射前复读比对——lstart 变化 =
 * 原孤儿已死、pid 已被无关进程复用（pid 复用必经原进程退出），跳过 SIGKILL 防「处置窗口
 * 内误杀复用者」。任一时点 ps 失败（null）→ 按现状继续，不因防线缺席放弃处置。原孤儿已随
 * pid 复用确定死亡，按已回收计（对齐「exited before kill」语义），warn 留痕供归因。
 */
async function killOrphan(
  row: PsRow,
  signal: (pid: number, signal: 'SIGKILL') => void,
  readProcessStartTime: (pid: number) => Promise<number | null>,
): Promise<boolean> {
  const summary = argvSummary(row.command)
  const startLstart = await readProcessStartTime(row.pid)

  // SIGKILL 发射前的身份复验：lstart 与处置起点不同 = pid 已复用（原孤儿确定已死），
  // 跳过 SIGKILL——误杀复用者的代价高于少收一个已死孤儿。复验失败（null）不阻断。
  if (startLstart !== null) {
    const currentLstart = await readProcessStartTime(row.pid)
    if (currentLstart !== null && currentLstart !== startLstart) {
      console.warn(`[orphan-reap] pid ${row.pid} reused between scan and SIGKILL (process start time changed), skipping SIGKILL — original orphan already exited ${summary}`)
      return true
    }
  }

  try {
    signal(row.pid, 'SIGKILL')
    console.log(`[orphan-reap] reaped orphan pi pid=${row.pid} (SIGKILL) ${summary}`)
    return true
  } catch (e) {
    if (isProcessGone(e)) {
      // 扫描到处置之间已自行退出（stdin-EOF 自杀链赶到前面）——按已回收计，幂等。
      console.log(`[orphan-reap] reaped orphan pi pid=${row.pid} (exited before SIGKILL) ${summary}`)
      return true
    }
    console.warn(`[orphan-reap] SIGKILL failed for orphan pi pid=${row.pid}:`, e instanceof Error ? e.message : e)
    return false
  }
}

