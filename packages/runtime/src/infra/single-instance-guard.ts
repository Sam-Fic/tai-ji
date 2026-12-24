/**
 * 同数据目录单实例互斥检查（唯一「拒绝双 runtime」判定点）。
 *
 * 背景 [HISTORICAL] 2026-09-22 批量 subagent exit 143 事故：独立 runtime 进程
 * （`pnpm --filter @taiji/runtime start` 形态，验收脚本「重启 runtime」场景）与安装版
 * runtime 以同一数据目录 `~/.taiji` 并行双跑（端口不同不互抢）——新实例把旧实例的
 * session 当自己的 reattach + reaping orphan 杀幸存 subagent，退出时 destroyAll +
 * control 通道 kill-on-disconnect 屠杀全部主 pi 与 subagent，单日 17 轮。根因 = 「同数据
 * 目录已有活实例」零互斥；端口探活互斥从根断链（fail-fast 早于任何子进程 spawn）。
 *
 * 判定模型（端口活性为权威，文件只是候选来源）：
 * - probe：读 `<dataDir>/runtime-instance.json`（本机制登记）与
 *   `<dataDir>/runtime.port`（Electron supervisor 通道——兼容未写本文件的旧版实例，
 *   如安装版），对候选端口做 127.0.0.1 TCP 探活。任一可达 = 活实例在场 → 拒绝启动；
 *   全部不可达时，instance.json 候选若携带合法 pid 且进程存活 = 启动窗口内的
 *   预登记实例（probe 通过即登记、listen 前被并发 probe 读到——端口尚未 listen
 *   但持有者活着）→ 拒绝启动；否则 = stale 残留（正常退出/崩溃后未清理）→ 放行接管。
 * - register：probe 通过后立即原子写 runtime-instance.json（tmp + rename），早于
 *   listen——把并发同启漏防窗口从「probe→listen」（秒级：service 构造 + 迁移）
 *   缩到单文件原子写内。刻意不做退出清理：SIGKILL 等无清理钩子的骤死残留由
 *   「pid 死亡 → stale」天然放行接管。
 * - 设计内残差：两实例在彼此写入登记前的毫秒级窗口内并发 probe 仍可双双放行
 *   （文件锁 + 重试可进一步收窄，对「并发同启同目录」的运维异常场景属过度设计）。
 *   同端口并发不受此影响——后到者 listen 即 EADDRINUSE 拒绝；漏防只在两实例
 *   端口不同时可能发生。
 *
 * 探活为纯 TCP connect，不做 token/协议校验：数据目录同源已是强信号，误判方向
 * 取保守侧（拒绝双跑）——pid 复用导致的偶发误拒符合保守取向，恢复动作见
 * 拒绝输出与 TROUBLESHOOTING；文件缺失/损坏不阻塞启动（文件非权威）。
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { ensureDir } from '../utils/fs-utils.js'
import { RUNTIME_INSTANCE_FILE, type RuntimeInstanceRecord } from '@taiji/shared'

// 文件名与记录形状的单一权威在 shared（supervisor port-discoverer 同源消费）；此处
// re-export 保持本模块既有导入侧（测试/调用方）零改动。
export { RUNTIME_INSTANCE_FILE }
export type { RuntimeInstanceRecord }

/** supervisor 写的端口文件名（候选来源②，只读不写——写入权归 Electron 侧）。 */
const SUPERVISOR_PORT_FILE = 'runtime.port'

/** 候选端口合法上界（下界 1 与非法 NaN/非整数一并由 isValidPort 判弃）。 */
const MAX_VALID_PORT = 65535

/** probe 结果：blocked=true 时 holder 必在（拒绝信息需要 pid/port/source/reachable）。 */
export interface InstanceGuardProbeResult {
  blocked: boolean
  holder?: {
    port: number
    pid?: number
    source: 'runtime-instance.json' | 'runtime.port'
    /** 探活时端口是否可达：false = 预登记窗口判定（pid 存活但尚未 listen）。 */
    reachable: boolean
  }
}

/** 依赖注入（测试替换探活/时钟；生产用默认实现）。 */
export interface InstanceGuardDeps {
  isPortReachable?: (port: number) => Promise<boolean>
  isPidAlive?: (pid: number) => boolean
}

/** 候选端口合法性：1-65535（0/NaN/越界的损坏文件值直接丢弃）。 */
function isValidPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= MAX_VALID_PORT
}

/**
 * 读登记候选文件。缺失（ENOENT，含父目录未建）是设计内常态——首启无登记、正常退出/
 * 骤死残留刻意不清理（由「pid 已死 → stale 放行接管」语义消化）——故按 null 正常返回，
 * 不走异常通道不产生留痕。非 ENOENT 读取异常（EACCES 等退化形态）留痕后同样按无候选
 * 继续：文件是 probe 的候选来源而非权威（端口探活才是判定），不因读文件失败阻塞启动。
 */
function readCandidateText(file: string, label: string): string | null {
  try {
    return readFileSync(file, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    console.debug(`[runtime] single-instance guard: read ${label} failed (treated as absent):`, err)
    return null
  }
}

/**
 * 候选收集：本机制登记（instance.json，优先——含 pid 可直接定位持有者）+ Electron supervisor
 * 通道（兼容未写登记文件的旧版/安装版实例），同端口去重（instance.json 先到先占）。
 */
function collectCandidates(
  dataDir: string,
): Map<number, { pid?: number; source: 'runtime-instance.json' | 'runtime.port' }> {
  const candidates = new Map<number, { pid?: number; source: 'runtime-instance.json' | 'runtime.port' }>()
  // 候选 1：本机制登记（缺失 = 首启/清理后，常态静默；损坏 = 异常态，留痕但不阻塞）
  const instanceRaw = readCandidateText(path.join(dataDir, RUNTIME_INSTANCE_FILE), 'runtime-instance.json')
  if (instanceRaw !== null) {
    try {
      const raw = JSON.parse(instanceRaw) as Partial<RuntimeInstanceRecord>
      if (isValidPort(raw.port)) candidates.set(raw.port, { pid: typeof raw.pid === 'number' ? raw.pid : undefined, source: 'runtime-instance.json' })
    } catch (error) {
      // 降级策略：best-effort 解析——损坏文件按无候选继续（文件是 probe 候选来源而非
      // 权威，端口探活才是判定），留痕后不阻塞启动。
      console.debug('[runtime] single-instance guard: runtime-instance.json corrupt (treated as absent):', error)
    }
  }
  // 候选 2：Electron supervisor 通道（兼容未写登记文件的旧版/安装版实例）
  const portRaw = readCandidateText(path.join(dataDir, SUPERVISOR_PORT_FILE), 'runtime.port')
  if (portRaw !== null) {
    const parsed = parseInt(portRaw.trim(), 10)
    if (isValidPort(parsed) && !candidates.has(parsed)) candidates.set(parsed, { source: 'runtime.port' })
  }
  return candidates
}

/**
 * 探活同数据目录是否已有活 runtime 实例。
 *
 * @param dataDir 数据目录（getDataDir() 结果）
 * @param deps 可注入探活实现
 * @returns blocked=true 表示活实例在场，调用方应 fail-fast（含 holder 定位信息）
 */
export async function probeSingleInstance(
  dataDir: string,
  deps: InstanceGuardDeps = {},
): Promise<InstanceGuardProbeResult> {
  const isReachable = deps.isPortReachable ?? defaultIsPortReachable
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive
  for (const [port, meta] of collectCandidates(dataDir)) {
    if (await isReachable(port)) {
      return { blocked: true, holder: { port, pid: meta.pid, source: meta.source, reachable: true } }
    }
    // 预登记窗口判定：instance.json 候选端口未 listen 但持有 pid 存活 = 实例在启动中
    // （probe 通过即登记、listen 前的窗口）——拒绝启动，堵并发同启漏防。supervisor
    // runtime.port 通道无 pid 佐证，维持纯端口判活。pid 损坏值（0/负数）不参与判定。
    if (meta.source === 'runtime-instance.json' && meta.pid !== undefined && meta.pid >= 1 && isPidAlive(meta.pid)) {
      return { blocked: true, holder: { port, pid: meta.pid, source: meta.source, reachable: false } }
    }
  }
  return { blocked: false }
}

/** pid 存活判定：kill(pid, 0) 空信号探测（EPERM = 存在但无权限，也算活）。 */
function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * 登记本实例（probe 通过后立即调用，早于 listen——并发同启时后到实例的 probe
 * 读到本登记即因 pid 存活拒绝，漏防窗口缩到单文件原子写内）。原子写（tmp + rename）
 * 避免半写文件被下轮 probe 读到。写失败仅记录不阻塞：文件是 probe 的候选来源之一
 * 而非权威，且 supervisor 的 runtime.port 通道仍在，双通道全失效才会退化为无互斥
 * （仅剩毫秒级并发窗口）。listen 成功后无需重复登记（登记内容不含 listen 结果）。
 */
export function registerRuntimeInstance(dataDir: string, port: number): void {
  const record: RuntimeInstanceRecord = { pid: process.pid, port, startedAt: new Date().toISOString() }
  const file = path.join(dataDir, RUNTIME_INSTANCE_FILE)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    ensureDir(dataDir)
    // 0600 对齐 runtime-token 先例（supervisor spawn 时 0600 写入）
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 })
    renameSync(tmp, file)
  } catch (err) {
    // 降级策略：best-effort 登记——文件是 probe 候选来源之一而非权威（supervisor 的
    // runtime.port 通道仍在），写失败不阻塞启动；双通道全失效才退化为无互斥。
    console.error('[runtime] single-instance guard: failed to write runtime-instance.json (non-fatal):', err)
  }
}

/**
 * 默认探活：127.0.0.1 TCP connect，连接建立即可达（不发送数据——对 runtime WS 端口
 * 无副作用）。探活墙钟（INSTANCE_PROBE_TIMEOUT_MS 500ms）已随 ADR-0122 退役——
 * connect 挂住时本 promise 悬挂（error 事件覆盖连接失败形态）。
 */
async function defaultIsPortReachable(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    const finish = (reachable: boolean): void => {
      socket.destroy()
      resolve(reachable)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}
