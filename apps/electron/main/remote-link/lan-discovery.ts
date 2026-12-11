/**
 * 局域网扫描探针纯函数模块（desktop-remote-connect M2 B 期）。
 *
 * 职责：/health 探针一次性扫描的三个纯环节——探测范围计算（本机网卡 IPv4 + netmask →
 * 目标地址集）、并发调度（上限固定、单次探针超时、abort 信号贯通）、响应判定（JSON +
 * app === 'taiji' + 本机命中标记）。执行方 = gateway 的 rl:discover 处理器（经
 * RemoteLinkController 编排），renderer 不出网硬约束下扫描只落 main 进程。
 *
 * 合规边界（ADR-0190）：用户触发一次性——模块零自持定时器（无 setInterval / 无
 * setTimeout 直调）、零周期轮询、零常驻状态；探针 deadline 经 RequestInit.signal 传入
 * fetch（AbortSignal.timeout 构造，每探一个、到期自回收，ADR-0190 白名单①），函数入口
 * 到出口一次完成；单次探针超时
 * 300ms 属白名单①「远程网络调用超时」（对局域网任意主机的一次 HTTP GET），不是
 * 时间判死机制——探针无响应 = 该地址端口无 taiji 服务，「未命中」是确定性事实而非推测。
 *
 * 不可信输入边界：/health 响应来自局域网任意主机，判定只采信 app === 'taiji' + 字段
 * 形状校验（fail-visible：形状不符按非 taiji 处理不列结果）；伪造响应的后果 = 误标
 * 「taiji 主机」无权限提升（后续连接仍需 token 鉴权），取舍已在设计声明。载荷预算
 * （C2-F1/C6-3/C6-2）：响应体字节数上界 64KB（声明头快拒 + 读入后实际字节复核，超界拒判），
 * hostname/appVersion 判定后截断 128 字符——形状校验不含长度预算，大 body / 超长字段
 * 不能经判定返回值进入结果行与渲染广播。
 *
 * 依赖方向：node:os（网卡枚举）+ 全局 fetch（Node ≥18 内置）；不 import electron，
 * main 单测可全量驱动（nics / targets / probe 全部可注入）。
 */
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { HEALTH_BODY_MAX_BYTES, HEALTH_LAN_BOUND_APP_ID, type DiscoveredHost } from '@taiji/shared'

/** 单次探针超时（ms）：远程网络调用超时，ADR-0190 白名单①（设计规格值 300）。 */
export const PROBE_TIMEOUT_MS = 300

/** 并发探针上限（设计规格值 256）：同网段 /24×10 端口 ≈ 2540 目标，约 10 波收束（ceil(2540/256)）。 */
export const PROBE_CONCURRENCY = 256

/** KB → 字节换算基（载荷上界等字节量常量的构成因子，集中命名免魔数）。 */
const KB_BYTES = 1024

/** /health 响应体上界的 KB 对照值（对外可读形态，不是第二个事实源）。 */
const MAX_HEALTH_BODY_KB = HEALTH_BODY_MAX_BYTES / KB_BYTES

/**
 * /health 响应体上界（字节，判定口径；C2-F1/C6-3/C6-2 修复）：超界拒判、不进 JSON.parse，
 * 恒等于 shared 契约常量 HEALTH_BODY_MAX_BYTES（跨进程契约单源，与 main 的绑定面反查
 * server-binding 同一口径）。
 *
 * 为什么需要上界：taiji /health 载荷是百字节量级定形 JSON（恰 2 或 6 字段），但响应
 * 来自局域网任意主机（不可信）——无上界时超大响应体会全文缓冲 + JSON.parse + 字符串
 * 驻留（实测 16MB body 探针侧堆尖峰 60MB、RSS 轮次累积），且大 body 解析占主事件
 * 循环会让慢探针的迟到响应越过 300ms 截止混入结果集。
 *
 * 实现口径 = 声明头上界 + 实际字节复核，**不是零缓冲**：Content-Length 声明超界直接
 * 拒（快路径，不读 body）；chunked / 无声明头时仍必须先把 body 读进缓冲，再按实际
 * 字节数复核（慢路径兜底）——声明头缺失或偏小时这一次缓冲已经发生，上界只保证其后的
 * 判定与驻留规模可控，不能从根上消除它。
 */
export const MAX_HEALTH_BODY_BYTES = MAX_HEALTH_BODY_KB * KB_BYTES
/**
 * 自报字段截断长度（hostname/appVersion，C6-3）：展示用字段，128 字符远超真实主机名
 * 与版本号形态；判定后截断——超长字符串不进 DiscoveredHost，不经 RL_DISCOVER_RESULT
 * 渲染面广播给 renderer（渐进集无界累积的入口在判定返回值，收在这里即收在全链）。
 */
const MAX_HEALTH_FIELD_LENGTH = 128

/**
 * 全网段扫描的网段规模上界（前缀长度阈值，设计规格「/22」）：接口网段前缀 ≥ /22
 *（主机数 ≤ 1022）按整网段扫；更大的网段（企业 /16 等）整扫不可行（65k 探针 × 10 端口），
 * 收敛到本机所在 /24——显式不做跨子网发现（题目 §5），代价已声明。
 */
const FULL_SCAN_MAX_PREFIX = 22
/** 收敛扫描的网段宽度：只扫本机地址所在 /24。 */
const CAPPED_PREFIX = 24

/** IPv4 位宽与掩码常量（点分四段地址的位运算推导用；集中命名免魔数）。 */
const IPV4_BIT_WIDTH = 32
const IPV4_ALL_ONES = 0xffffffff
const IPV4_PART_COUNT = 4
const IPV4_OCTET_MAX = 255
const IPV4_OCTET_BASE = 256

/** 探针目标（一个待探测的 host:port 对）。 */
export interface ProbeTarget { // oe-exempt:20261210:framework:目标集注入契约（单测 / 精确驱动注入面），单实现为契约先行常态
  ip: string
  port: number
}

/**
 * 探测范围计算：本机所有非回环 IPv4（os.networkInterfaces() 形状）× 端口窗口 → 去重
 * 目标集。网段由 netmask 推导（前缀 < /22 的大网段收敛到本机所在 /24）；同网段多网卡
 * 的重叠目标经 Set 去重。纯函数：nics 注入（单测构造任意拓扑）。
 *
 * @param nics 网卡表（缺省 os.networkInterfaces() 实测）
 * @param portStart 端口窗口起点（含）
 * @param portEnd 端口窗口终点（含）
 */
export function lanScanTargets(
  nics: Record<string, NetworkInterfaceInfo[] | undefined> = networkInterfaces(),
  portStart: number,
  portEnd: number,
): ProbeTarget[] {
  const ports: number[] = []
  for (let p = portStart; p <= portEnd; p++) ports.push(p)

  const targets = new Set<string>()
  const result: ProbeTarget[] = []
  for (const entries of Object.values(nics)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      for (const { ip, port } of hostRange(entry.address, entry.netmask).flatMap((ip) => ports.map((port) => ({ ip, port })))) {
        const key = `${ip}:${port}`
        if (targets.has(key)) continue
        targets.add(key)
        result.push({ ip, port })
      }
    }
  }
  return result
}

/**
 * 本机非回环 IPv4 地址集（扫描结果 isSelf 标记的判定源）：探针命中地址 ∈ 本机地址
 * 集即「就是这台机器」。纯函数：nics 注入。
 */
export function lanSelfAddresses(nics: Record<string, NetworkInterfaceInfo[] | undefined> = networkInterfaces()): Set<string> {
  const self = new Set<string>()
  for (const entries of Object.values(nics)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) self.add(entry.address)
    }
  }
  return self
}

/**
 * 单接口的扫描地址序列：netmask → 网段前缀；前缀 ≥ /22 全网段主机位（去网络地址与
 * 广播地址），更大网段收敛到本机地址所在 /24。
 */
function hostRange(address: string, netmask: string): string[] {
  const ip = ipv4ToInt(address)
  const mask = ipv4ToInt(netmask)
  if (ip === null || mask === null) return [address]
  const prefix = popcount(mask)
  // 大网段（前缀 < /22）不整扫：收敛到本机所在 /24（显式不做跨子网，见 FULL_SCAN_MAX_PREFIX）。
  const scanPrefix = prefix < FULL_SCAN_MAX_PREFIX ? CAPPED_PREFIX : prefix
  const scanMask = scanPrefix === 0 ? 0 : (IPV4_ALL_ONES << (IPV4_BIT_WIDTH - scanPrefix)) >>> 0
  // 位运算结果是带符号 32 位（≥0x80000000 的网段为负）：必须归一成无符号再参与算术比较
  const scanNetwork = (ip & scanMask) >>> 0
  // 去网络地址（首）与广播地址（尾）：遍历上界 = broadcast（网络位 + 主机位全 1）
  const broadcast = (scanNetwork | (~scanMask >>> 0)) >>> 0
  const hosts: string[] = []
  for (let hostIp = scanNetwork + 1; hostIp < broadcast; hostIp++) hosts.push(intToIpv4(hostIp))
  return hosts
}

/** 点分 IPv4 → 32 位无符号整数；形状不符返回 null（调用方按原地址单点处理）。 */
function ipv4ToInt(s: string): number | null {
  const parts = s.split('.')
  if (parts.length !== IPV4_PART_COUNT) return null
  let value = 0
  for (const part of parts) {
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > IPV4_OCTET_MAX) return null
    value = value * IPV4_OCTET_BASE + n
  }
  return value >>> 0
}

/** 32 位无符号整数 → 点分 IPv4（逐字节取模重组，无位移魔数）。 */
function intToIpv4(value: number): string {
  const parts: number[] = []
  let rest = value >>> 0
  for (let i = 0; i < IPV4_PART_COUNT; i++) {
    parts.unshift(rest % IPV4_OCTET_BASE)
    rest = Math.floor(rest / IPV4_OCTET_BASE)
  }
  return parts.join('.')
}

/** 32 位网络掩码的前缀长度（置位数）。 */
function popcount(mask: number): number {
  let count = 0
  let v = mask
  while (v !== 0) {
    v &= v - 1
    count++
  }
  return count
}

/**
 * /health 响应判定（不可信输入 → taiji 自报字段 | null）：JSON 解析 + app ===
 * 'taiji' 门 + 字段形状校验。hostname/appVersion 非 string 归空串（展示降级）；
 * protocolVersion 非有限数归 -1——与 REMOTE_PROTOCOL_VERSION 恒不等，按「需升级」
 * 安全侧处理（无法确认兼容就不提供连接，不产假兼容）。
 *
 * platform/osVersion（B-④「系统」列）：老版本主机的 /health 没有这两个字段，缺失
 * 不构成拒判——按 undefined 透传，渲染侧跳过该列；非 string 同样按缺失处理（不补造）。
 *
 * @param bodyText 响应体原文（任意长度任意内容，局域网不可信）
 * @param isSelfAddress 命中地址是否本机地址（lanSelfAddresses 成员判定，注入避免本模块持状态）
 */
export function judgeTaijiHealth(bodyText: string, isSelfAddress: boolean): Pick<DiscoveredHost, 'hostname' | 'appVersion' | 'protocolVersion' | 'isSelf' | 'platform' | 'osVersion'> | null {
  let body: unknown
  try {
    body = JSON.parse(bodyText)
  } catch {
    return null
  }
  if (body === null || typeof body !== 'object') return null
  const record = body as Record<string, unknown>
  if (record.app !== HEALTH_LAN_BOUND_APP_ID) return null
  // 自报字段判定后截断（C6-3 / DR-6）：hostname/appVersion 展示用，超长串不进结果行。
  // 按码点截断（Array.from 展开迭代）——String.slice 按 UTF-16 码元劈代理对，emoji
  // 主机名截断会产生无效串。
  const truncateField = (value: string): string => (value.length > MAX_HEALTH_FIELD_LENGTH ? Array.from(value).slice(0, MAX_HEALTH_FIELD_LENGTH).join('') : value)
  // platform/osVersion 缺失（老版本主机）不拒判：undefined 不进结果对象（不补造），
  // 渲染侧按「无系统列」降级；非 string 与缺失同语义。
  const platform = typeof record.platform === 'string' ? truncateField(record.platform) : undefined
  const osVersion = typeof record.osVersion === 'string' ? truncateField(record.osVersion) : undefined
  return {
    hostname: typeof record.hostname === 'string' ? truncateField(record.hostname) : '',
    appVersion: typeof record.appVersion === 'string' ? truncateField(record.appVersion) : '',
    protocolVersion: typeof record.protocolVersion === 'number' && Number.isFinite(record.protocolVersion) ? record.protocolVersion : -1,
    isSelf: isSelfAddress,
    ...(platform !== undefined ? { platform } : {}),
    ...(osVersion !== undefined ? { osVersion } : {}),
  }
}

/** 探针通道（注入形态）：缺省 = 全局 fetch GET /health（signal 经 RequestInit 传入）。
 * 单测以注入替代真出网；接线回归锚 = remote-access-lan-addresses.test.ts 的默认探针用例
 * （曾因把 AbortSignal 直接传进 fetch 的 RequestInit 参数位被静默丢弃，deadline 永不生效——
 * A-01，此处缺省必须保持 `fetch(url, { signal })` 形态）。 */
export type HealthProbe = (url: string, signal: AbortSignal) => Promise<Response>

export interface ScanLanHostsOptions { // oe-exempt:20261210:framework:DI 注入端口契约（单测替身 / 精确驱动注入面，单实现为契约先行常态）
  /** 端口窗口起点（含；getPortRange().start） */
  portStart: number
  /** 端口窗口终点（含；getPortRange().end） */
  portEnd: number
  /** 取消信号（进行中取消通道；当前无取消入口，通道先行贯通到每个探针） */
  signal?: AbortSignal
  /** 每发现一台 taiji 主机回调（渐进推送；顺序 = 命中顺序，非地址序） */
  onHost?: (host: DiscoveredHost) => void
  /** 网卡表注入（单测）；缺省 os.networkInterfaces() 实测 */
  nics?: Record<string, NetworkInterfaceInfo[] | undefined>
  /** 目标集注入（单测 / 精确驱动）；缺省 lanScanTargets 实测计算 */
  targets?: ProbeTarget[]
  /** 本机地址集注入（单测）；缺省 lanSelfAddresses 实测计算 */
  selfAddresses?: Set<string>
  /** 探针通道注入（单测）；缺省全局 fetch */
  probe?: HealthProbe
  /** 单次探针超时（ms，白名单①）；缺省 300 */
  probeTimeoutMs?: number
  /** 并发上限；缺省 256 */
  concurrency?: number
}

export interface ScanLanHostsResult { // oe-exempt:20261210:framework:扫描终态 wire 契约（编排方消费面），单实现为契约先行常态
  /** 全部命中（发现顺序） */
  hosts: DiscoveredHost[]
  /** 扫描总耗时（ms；展示用，非判定依据） */
  durationMs: number
}

/**
 * 一次性扫描执行器：函数入口到出口一次完成——零自持定时器（无 setInterval / 无
 * setTimeout 直调）、零周期轮询、零常驻状态；探针 deadline 经 RequestInit.signal 传入
 * fetch（AbortSignal.timeout 构造，每探一个、到期自回收，ADR-0190 白名单①）。
 * worker 池调度：concurrency 个 worker 共享目标游标，探针完成即取下一个；外部 signal
 * abort 时在途探针立即被 abort（AbortSignal.any 贯通），后续目标不再领取，promise 以
 * abort 原因 reject（fail-visible，编排方决定如何呈现）。
 */
export async function scanLanHosts(options: ScanLanHostsOptions): Promise<ScanLanHostsResult> {
  const {
    portStart,
    portEnd,
    signal,
    onHost,
    nics,
    targets = lanScanTargets(nics, portStart, portEnd),
    selfAddresses = lanSelfAddresses(nics),
    // 缺省探针：signal 必须经 RequestInit 传入（fetch(url, AbortSignal) 两参形态会把
    // 信号当 RequestInit 静默丢弃，deadline 永不生效——A-01 修复点，勿改回直接传引用）
    probe = (url, signal) => fetch(url, { signal }),
    probeTimeoutMs = PROBE_TIMEOUT_MS,
    concurrency = PROBE_CONCURRENCY,
  } = options

  const startedAt = Date.now()
  const hosts: DiscoveredHost[] = []
  let cursor = 0

  const probeOne = async (target: ProbeTarget): Promise<void> => {
    // 每探针独立超时信号（白名单①远程网络调用超时），外部取消信号在场时合流贯通
    const timeoutSignal = signal !== undefined ? AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]) : AbortSignal.timeout(probeTimeoutMs)
    let response: Response
    try {
      response = await probe(`http://${target.ip}:${target.port}/health`, timeoutSignal)
    } catch {
      // 超时 / 连接拒绝 / abort：该目标无 taiji 服务（确定性事实），不列结果
      return
    }
    if (!response.ok) return
    // 响应体字节数上界（C2-F1/C6-3/C6-2）：声明头超界直接拒判（快路径不读 body）；
    // 读入后实际字节数复核（chunked / 无声明头时兑底）。超界 = 判定不进行，该目标不列结果。
    const declaredLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(declaredLength) && declaredLength > MAX_HEALTH_BODY_BYTES) return
    let bodyText: string
    try {
      const bodyBuffer = await response.arrayBuffer()
      if (bodyBuffer.byteLength > MAX_HEALTH_BODY_BYTES) return
      bodyText = new TextDecoder().decode(bodyBuffer)
    } catch {
      return
    }
    const host = judgeTaijiHealth(bodyText, selfAddresses.has(target.ip))
    if (host === null) return
    const discovered: DiscoveredHost = { ...host, host: target.ip, port: target.port }
    hosts.push(discovered)
    onHost?.(discovered)
  }

  const worker = async (): Promise<void> => {
    while (cursor < targets.length) {
      if (signal?.aborted === true) return
      const target = targets[cursor++]
      await probeOne(target)
    }
  }

  // worker 间是同构分片（共享游标取目标）非独立数据源：probeOne 已兜尽全部错误分支，
  // worker 只可能因编程错误 reject——allSettled 让全部 worker 收尾后统一 fail-visible，
  // 不留半途孤儿 worker
  const settled = await Promise.allSettled(Array.from({ length: Math.min(concurrency, Math.max(targets.length, 1)) }, () => worker()))
  const failure = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected')
  if (failure !== undefined) throw failure.reason
  if (signal?.aborted === true) {
    // 取消语义 fail-visible：半途结果不冒充完整快照（编排方决定呈现），不静默返回部分集
    throw new Error('lan scan aborted')
  }
  return { hosts, durationMs: Date.now() - startedAt }
}
