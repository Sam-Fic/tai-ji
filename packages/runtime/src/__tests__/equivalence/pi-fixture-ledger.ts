/**
 * pi-fixture 真进程账本（通道 2 收割加固，设计源 = gates-concurrency-three-channels-analysis
 * §2.3 B；ADR-0190 白名单⑦登记测试基建例外）。
 *
 * 事实模型（ADR-0122/0190 对齐）：
 * - 入账 = spawn 这个事件本身（不轮询）：spawnPiFixture 在 spawn 后登记 {pid, pgid,
 *   ownerPid, sessionDir}，磁盘账本按拉起 worker 分文件（owner 存活期独写，无跨进程竞争）。
 * - 收割 = 两个确定性事件锚：
 *   ① 文件结束（pi-fixture 模块级 afterAll / dispose）：对本 worker 仍在册的存活 fixture
 *      走 SIGTERM → await exit 事件 → 2s 上限升级 SIGKILL（存量时间窗，测试基建例外，
 *      双锚 = pi-fixture.ts KILL_TIMEOUT_MS 注释 + ADR-0190 白名单⑦，只登记不扩大）；
 *   ② 被过继残留（拉起 worker 被强杀、无任何代码可执行）：下次任一 worker 的 afterAll
 *      按「ps 事实表」收割——条目 pid 存活 + 当前 ppid ≠ 登记的 ownerPid（被内核过继）
 *      + ps command 行含登记 sessionDir（mkdtemp 唯一路径 = 身份凭据，防 PID 复用误杀）
 *      → 按登记 pid + pgid SIGKILL（posix 进程组连带 pi 自拉起子进程）。无法 await 非
 *      子进程的 exit 事件，硬杀即收割事实，不轮询不补窗。
 * - 收割完成 clear 账本（本 worker 文件清空，被过继条目从其属主文件移除）。
 *
 * 与 orphan-process-scan 的分工：账本管「测试自己拉起的」（范围精确），扫描网管「域内
 * 弃管」（兜底网）；账本落盘只进 os.tmpdir()（fs-guard 白名单）。
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 单条账本登记（spawn 事实，只含收割所需最小集） */
export interface PiFixtureLedgerEntry { // oe-exempt:20261211:test:jsonl 账本行契约跨模块消费（pi-fixture 写 / 等价测试读），fixture 数据形状接口
  /** pi 进程 pid */
  pid: number
  /** 进程组 id（posix detached 形态下 = pid；win32 无进程组语义记 0） */
  pgid: number
  /** 拉起它的 worker pid（被过继判定的比对锚） */
  ownerPid: number
  /** mkdtemp 唯一 session 目录 = ps command 行身份凭据 */
  sessionDir: string
}

const IS_POSIX = process.platform !== 'win32'
const PS_MAX_BUFFER = 64 * 1024 * 1024

export function ledgerDir(): string {
  return join(tmpdir(), 'taiji-pi-fixture-ledger')
}

function ledgerFile(ownerPid: number): string {
  return join(ledgerDir(), `worker-${ownerPid}.json`)
}

function parseEntries(raw: string, file: string): PiFixtureLedgerEntry[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (e): e is PiFixtureLedgerEntry =>
        typeof e === 'object' &&
        e !== null &&
        typeof (e as PiFixtureLedgerEntry).pid === 'number' &&
        typeof (e as PiFixtureLedgerEntry).pgid === 'number' &&
        typeof (e as PiFixtureLedgerEntry).ownerPid === 'number' &&
        typeof (e as PiFixtureLedgerEntry).sessionDir === 'string',
    )
  } catch (err) {
    console.warn(`[pi-fixture-ledger] 账本文件损坏，按空账处理：${file}（${err instanceof Error ? err.message : String(err)}）`)
    return []
  }
}

function readLedger(ownerPid: number): PiFixtureLedgerEntry[] {
  const file = ledgerFile(ownerPid)
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  return parseEntries(raw, file)
}

function writeLedger(ownerPid: number, entries: PiFixtureLedgerEntry[]): void {
  const file = ledgerFile(ownerPid)
  if (entries.length === 0) {
    // 空账即删文件：不在 tmp 留空壳（收割完成后 clear 账本的字面语义）
    try {
      rmSync(file, { force: true })
    } catch {
      /* tmp 清理失败不影响测试 */
    }
    return
  }
  try {
    mkdirSync(ledgerDir(), { recursive: true })
    writeFileSync(file, JSON.stringify(entries))
  } catch (err) {
    console.warn(`[pi-fixture-ledger] 账本写入失败（收割兜底降级为无账本）：${err instanceof Error ? err.message : String(err)}`)
  }
}

/** spawn 后入账（幂等：同 pid 重复登记按覆盖处理） */
export function registerEntry(entry: PiFixtureLedgerEntry): void {
  const rest = readLedger(entry.ownerPid).filter((e) => e.pid !== entry.pid)
  writeLedger(entry.ownerPid, [...rest, entry])
}

/** dispose/收割完成后销账 */
export function unregisterEntry(ownerPid: number, pid: number): void {
  writeLedger(
    ownerPid,
    readLedger(ownerPid).filter((e) => e.pid !== pid),
  )
}

/** 清空本 worker 账本（收割完成） */
export function clearOwnLedger(): void {
  writeLedger(process.pid, [])
}

interface PsProcessRow { // oe-exempt:20261211:test:ps 输出行的解析形状接口，字段集由 ps 输出格式决定非设计选择
  pid: number
  ppid: number
  command: string
}

/** ps 事实表一次同步查询（macOS/linux 同语法；win32 无 ps，返回 null → 跳过被过继收割） */
function readProcessTable(): PsProcessRow[] | null {
  if (!IS_POSIX) return null
  let out: string
  try {
    out = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: PS_MAX_BUFFER })
  } catch {
    return null
  }
  const rows: PsProcessRow[] = []
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] })
  }
  return rows
}

function isAlive(rows: PsProcessRow[], pid: number): PsProcessRow | undefined {
  return rows.find((r) => r.pid === pid)
}

/** 组存活性同步查询（进程组不存在/已散 → 不发组杀） */
function groupAlive(pgid: number): boolean {
  if (!IS_POSIX || pgid <= 1) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

function hardKillEntry(entry: PiFixtureLedgerEntry): void {
  if (groupAlive(entry.pgid)) {
    try {
      process.kill(-entry.pgid, 'SIGKILL')
    } catch {
      /* 组已散，pid 兜杀 */
    }
  }
  try {
    process.kill(entry.pid, 'SIGKILL')
  } catch {
    /* 已死，收割完成 */
  }
}

/** 全 worker 账本文件清单 */
function allLedgerFiles(): Array<{ ownerPid: number; entries: PiFixtureLedgerEntry[] }> {
  let files: string[]
  try {
    files = readdirSync(ledgerDir())
  } catch {
    return []
  }
  const out: Array<{ ownerPid: number; entries: PiFixtureLedgerEntry[] }> = []
  for (const f of files) {
    const m = /^worker-(\d+)\.json$/.exec(f)
    if (!m) continue
    const ownerPid = Number(m[1])
    const file = join(ledgerDir(), f)
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    out.push({ ownerPid, entries: parseEntries(raw, file) })
  }
  return out
}

export interface AdoptedHarvestReport { // oe-exempt:20261211:test:收割结果报告形状接口，断言可读性优于内联匿名对象
  /** 按 ppid 事实 + 身份凭据确认并硬杀的残留数 */
  killed: number
  /** 按事实判定已死、只销账的条目数 */
  reaped: number
  /** 事实不足（ps 不可用 / 身份不匹配）保守跳过的条目数 */
  skipped: number
}

/**
 * 被过继残留收割（afterAll 调用）：判定锚 = ps 事实表（pid 存活 + ppid ≠ 登记的
 * ownerPid + command 行含登记 sessionDir），命中即按登记 pid+pgid SIGKILL 并销账。
 * ps 不可用（win32/调用失败）→ 保守跳过，不凭猜测杀进程。
 */
export function harvestAdoptedResidue(): AdoptedHarvestReport {
  const report: AdoptedHarvestReport = { killed: 0, reaped: 0, skipped: 0 }
  const ledgers = allLedgerFiles()
  if (ledgers.length === 0) return report
  const rows = readProcessTable()
  if (rows === null) {
    // 无事实表 → 不杀不销账，事实留给下一次有表的收割轮
    report.skipped = ledgers.reduce((n, l) => n + l.entries.length, 0)
    return report
  }
  for (const { ownerPid, entries } of ledgers) {
    // 属主仍活着 → 整文件跳过（它的条目 ppid == ownerPid 未被过继；且重写会与属主的
    // registerEntry 读改写竞态，可能吞掉刚入账的条目）——活属主自己 dispose/afterAll 清账
    const ownerAlive = isAlive(rows, ownerPid) !== undefined && ownerPid !== process.pid
    if (ownerAlive) continue
    const remaining: PiFixtureLedgerEntry[] = []
    for (const entry of entries) {
      const row = isAlive(rows, entry.pid)
      if (!row) {
        // 进程已死：残留已消失，销账即可
        report.reaped += 1
        continue
      }
      const adopted = row.ppid !== entry.ownerPid
      const identityMatch = row.command.includes(entry.sessionDir)
      if (adopted && identityMatch) {
        hardKillEntry(entry)
        report.killed += 1
        continue
      }
      // 身份不匹配（PID 复用嫌疑）或未被过继（属主仍活着）→ 保守保留，不动
      report.skipped += 1
      remaining.push(entry)
    }
    writeLedger(ownerPid, remaining)
  }
  return report
}
