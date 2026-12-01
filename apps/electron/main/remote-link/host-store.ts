/**
 * remote-hosts.json 存档存储（RemoteHostRecord[]，main 侧唯一读写方）。
 *
 * 设计文档 §4：远程主机的 remote token 进 keychain（Electron safeStorage），token
 * 不离开 main 进程——renderer 列表消费 RemoteHostView（剥 token），rl:hosts:list
 * 永远不回裸 token。safeStorage 以适配器接口注入（main.ts 传 electron.safeStorage；
 * 测试传伪实现），本模块不 import electron（对齐 main 测试「无 electron 运行时依赖」
 * 红线）。
 *
 * 落盘形态（<dataDir>/remote-hosts.json，0600，经 atomic-write-json 原子写 + fsync）：
 * - 加密可用（macOS Keychain / Windows DPAPI）：{version:1, encrypted:true,
 *   payload:"<base64(safeStorage.encryptString(JSON(hostsList)))>"}——盘上无明文 token；
 * - 加密不可用（Linux 无 keyring 等形态）：{version:1, encrypted:false, hosts:[...]}
 *   明文兜底 + 响亮告警（功能可用性优先；0600 权限仍是唯一防线，与 remote-access.json
 *   的既有明文取舍一致——ADR-0144 口径，风险文案对齐）。
 *
 * 损坏容错（读路径）：非法 JSON / 结构不合法 / 任一记录字段不合法 / 解密失败 →
 * 空表 + console.error 响亮告警（含恢复指引），不 crash 不部分放行（all-or-nothing：
 * 带着半表数据做 CRUD 会把损坏记录当合法目标回写，宁可清空让用户重录）。
 *
 * 依赖方向：host-store → node:crypto/fs/path + @taiji/shared + utils/atomic-write-json。
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { RemoteHostRecord, RemoteHostView } from '@taiji/shared'
import { getDataDir } from '@taiji/shared/paths'
import { atomicWriteJsonFile } from '../utils/atomic-write-json.js'
import { isValidRemoteHost, isValidRemotePort, isValidRemoteToken, isNonEmptyString } from './validators.js'

/** 存档文件名（main 侧私有文件，runtime 不读；不像 REMOTE_ACCESS_FILENAME 进 shared）。 */
export const REMOTE_HOSTS_FILENAME = 'remote-hosts.json'

/**
 * 文件权限 0600：token 等同远程控制凭据（设计文档 §4「token = 完全控制凭据」），
 * 禁 group/other 读取（与 remote-access.json / runtime-token 同级）。
 */
const REMOTE_HOSTS_FILE_MODE = 0o600

/** 落盘 schema 版本（首版；未来字段演进在此锚定迁移分支）。 */
const STORE_SCHEMA_VERSION = 1

/** safeStorage 适配器（main.ts 注入 electron.safeStorage；测试注入伪实现）。 */
export interface SafeStorageAdapter { // oe-exempt:20261201:framework:Electron safeStorage 注入端口（DI，可测性端口）
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

/** 落盘文件形态（encrypted 两态共用一个 envelope，读侧按 encrypted 分流）。 */
interface RemoteHostsFile { // oe-exempt:20261201:framework:keychain 存档落盘 schema 契约（加密容器 wire 形状）
  version: number
  encrypted: boolean
  /** encrypted=true 时的 base64 密文（内容 = JSON.stringify({hosts})）。 */
  payload?: string
  /** encrypted=false 时的明文记录表（Linux 无 keyring 兜底形态）。 */
  hosts?: unknown
}

/** rl:hosts:save 的入参（validators.parseRlHostsSaveInput 的已收窄形态）。 */
export interface RemoteHostSaveInput { // oe-exempt:20261201:framework:hosts CRUD 保存入参契约（gateway 校验面 wire 形状）
  id?: string
  name: string
  host: string
  port: number
  token?: string
}

/** 记录级结构检查（读侧 all-or-nothing 的判据；写侧记录均由本模块构造，必然合法）。 */
function isValidRemoteHostRecord(value: unknown): value is RemoteHostRecord {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  if (!isNonEmptyString(record.id)) return false
  if (!isNonEmptyString(record.name)) return false
  if (!isValidRemoteHost(record.host)) return false
  if (!isValidRemotePort(record.port)) return false
  if (!isValidRemoteToken(record.token)) return false
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) return false
  if (record.lastConnectedAt !== undefined && (typeof record.lastConnectedAt !== 'number' || !Number.isFinite(record.lastConnectedAt))) return false
  return true
}

/** RemoteHostRecord → RemoteHostView（剥 token——renderer 可见面的唯一出口形态）。 */
function toView(record: RemoteHostRecord): RemoteHostView {
  return {
    id: record.id,
    name: record.name,
    host: record.host,
    port: record.port,
    lastConnectedAt: record.lastConnectedAt,
    createdAt: record.createdAt,
  }
}

/** Node 错误形态收窄（对齐 remote-access/store.ts 同名助手）。 */
function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as { code?: unknown }).code === 'string'
}

/**
 * RemoteHostStore：内存表 + 每次变更原子写盘（0600 + fsync）。读内存、写落盘，
 * 不做读缓存失效问题——本进程是唯一写方，内存表即权威。
 */
export class RemoteHostStore {
  private readonly safeStorage: SafeStorageAdapter
  private readonly dataDir: string | undefined
  private records: RemoteHostRecord[]
  /** 明文兜底告警一次性标志（每进程只响一次，防每连接级别刷屏）。 */
  private plaintextWarned = false

  constructor(deps: { safeStorage: SafeStorageAdapter; dataDir?: string }) {
    this.safeStorage = deps.safeStorage
    this.dataDir = deps.dataDir
    this.records = this.loadFromDisk()
  }

  /** 存档文件绝对路径（dataDir 注入优先，缺省 getDataDir() 动态推导——禁硬编码）。 */
  private resolveFilePath(): string {
    return join(this.dataDir ?? getDataDir(), REMOTE_HOSTS_FILENAME)
  }

  // ── 读路径 ─────────────────────────────────────────────────────

  /**
   * 启动读盘 + 解密容错：
   * - ENOENT → 空表（首次启动正常形态，不落盘不告警）；
   * - 其他读失败（EACCES/EISDIR）→ 空表 + 响亮告警（降级 ≠ 吞错，对齐 E10 强度）；
   * - 内容损坏（JSON 非法 / envelope 不合法 / 记录不合法 / 解密失败）→ 空表 +
   *   响亮告警（all-or-nothing，见模块注释），原文件不动。
   */
  private loadFromDisk(): RemoteHostRecord[] {
    let raw: string
    try {
      raw = readFileSync(this.resolveFilePath(), 'utf-8')
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return []
      const detail = isErrnoException(error) ? `${error.code}: ${error.message}` : String(error)
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 读取失败（${detail}）— 降级为空表（本进程内生效，原文件未被改动）。恢复：检查文件权限（chmod 600 归位）后重启应用；或重新保存主机记录（将重写文件）`)
      return []
    }
    return this.parseFile(raw)
  }

  /** envelope 解析 + 解密 + 记录校验（all-or-nothing）。 */
  private parseFile(raw: string): RemoteHostRecord[] {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 内容损坏（非法 JSON）— 降级为空表。恢复：重新保存主机记录（将重写文件）`)
      return []
    }
    if (parsed === null || typeof parsed !== 'object') {
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 内容损坏（结构不合法）— 降级为空表。恢复：重新保存主机记录（将重写文件）`)
      return []
    }
    const envelope = parsed as Record<string, unknown>
    if (envelope.version !== STORE_SCHEMA_VERSION || typeof envelope.encrypted !== 'boolean') {
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 内容损坏（version/encrypted 字段不合法）— 降级为空表。恢复：重新保存主机记录（将重写文件）`)
      return []
    }
    let hosts: unknown
    if (envelope.encrypted) {
      if (typeof envelope.payload !== 'string' || envelope.payload.length === 0) {
        console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 内容损坏（密文 payload 缺失）— 降级为空表。恢复：重新保存主机记录（将重写文件）`)
        return []
      }
      try {
        const decrypted = this.safeStorage.decryptString(Buffer.from(envelope.payload, 'base64'))
        hosts = (JSON.parse(decrypted) as { hosts?: unknown }).hosts
      } catch (error) {
        // 解密失败形态：系统 keyring 换钥匙（重装/换户）/密文被篡改——token 已不可恢复，
        // 空表是唯一诚实态；响亮告警指引用户重录。
        const detail = error instanceof Error ? error.message : String(error)
        console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 解密失败（${detail}）— 降级为空表（token 不可恢复）。恢复：重新保存各主机记录（含 token）`)
        return []
      }
    } else {
      hosts = envelope.hosts
      if (!this.plaintextWarned) {
        this.plaintextWarned = true
        console.warn('[remote-link] remote-hosts.json 为明文兜底形态（safeStorage 不可用，如 Linux 无 keyring）——token 以 0600 明文落盘，风险与 remote-access.json 同级（LAN 凭据口径）。下次保存记录时若 safeStorage 恢复可用将自动转加密形态')
      }
    }
    if (!Array.isArray(hosts)) {
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 内容损坏（hosts 非数组）— 降级为空表。恢复：重新保存主机记录（将重写文件）`)
      return []
    }
    if (!hosts.every((entry) => isValidRemoteHostRecord(entry))) {
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 存在字段不合法的记录 — 降级为空表（all-or-nothing，不部分放行）。恢复：重新保存主机记录（将重写文件）`)
      return []
    }
    return hosts as RemoteHostRecord[]
  }

  // ── 面向 IPC 的读（永远返回 View，token 不出 main） ────────────────

  /** renderer 列表消费面（rl:hosts:list）：RemoteHostView[]，token 已剥。 */
  listViews(): RemoteHostView[] {
    return this.records.map(toView)
  }

  /** main 内部按 id 取完整记录（rl:connect 按存档连的 token 来源；renderer 不可达）。 */
  get(id: string): RemoteHostRecord | null {
    return this.records.find((record) => record.id === id) ?? null
  }

  // ── 写路径（每次变更原子写盘；写盘失败抛给调用方——invoke rejection 显形） ──

  /**
   * 新建 / 编辑记录（rl:hosts:save）。
   * - 无 id = 新建：id 由 main 生成（randomUUID），token 必填（入参校验已保证——
   *   validators 对无 id 且无 token 的输入返回 null）；
   * - 有 id = 编辑：name/host/port 替换，token 缺省 = 保留原值（编辑时不重抄 token
   *   的表单语义）；id 不存在视为新建错误（renderer 编辑态持过期列表的编程错误，
   *   throw 让 invoke rejection 显形，不静默转新建）。
   *
   * @returns 更新后的 RemoteHostView（renderer 列表刷新直接消费）
   */
  save(input: RemoteHostSaveInput): RemoteHostView {
    const now = Date.now()
    if (input.id !== undefined) {
      const existing = this.records.find((record) => record.id === input.id)
      if (!existing) {
        throw new Error(`remote-hosts: record not found: ${input.id}`)
      }
      existing.name = input.name
      existing.host = input.host
      existing.port = input.port
      if (input.token !== undefined) existing.token = input.token
      this.persist()
      return toView(existing)
    }
    // 新建：validators 已对「无 token」返回 null，此处 token 必然存在；类型收窄显式化
    const token = input.token
    if (token === undefined) {
      throw new Error('remote-hosts: token is required for a new record')
    }
    const created: RemoteHostRecord = {
      id: randomUUID(),
      name: input.name,
      host: input.host,
      port: input.port,
      token,
      createdAt: now,
    }
    this.records.push(created)
    this.persist()
    return toView(created)
  }

  /** 删除记录（rl:hosts:remove）。id 不存在为幂等 no-op（删除语义：目标态 = 不存在）。 */
  remove(id: string): void {
    const before = this.records.length
    this.records = this.records.filter((record) => record.id !== id)
    if (this.records.length !== before) this.persist()
  }

  /** 连接成功回写「最后连接时间」（rl:connect 成功路径调用；记录被并发删除时静默跳过）。 */
  recordConnected(id: string, at: number): void {
    const record = this.records.find((entry) => entry.id === id)
    if (!record) return
    record.lastConnectedAt = at
    this.persist()
  }

  /** 原子写盘：0600 + fsync（凭据级文件，对齐 remote-access store 写档）。 */
  private persist(): void {
    const filePath = this.resolveFilePath()
    if (this.safeStorage.isEncryptionAvailable()) {
      const payload = this.safeStorage.encryptString(JSON.stringify({ hosts: this.records }))
      const file: RemoteHostsFile = {
        version: STORE_SCHEMA_VERSION,
        encrypted: true,
        payload: payload.toString('base64'),
      }
      atomicWriteJsonFile(filePath, file, { mode: REMOTE_HOSTS_FILE_MODE, fsync: true })
      return
    }
    if (!this.plaintextWarned) {
      this.plaintextWarned = true
      console.warn('[remote-link] safeStorage 不可用（如 Linux 无 keyring）——remote-hosts.json 以 0600 明文落盘（token 明文，风险与 remote-access.json 同级）')
    }
    const file: RemoteHostsFile = {
      version: STORE_SCHEMA_VERSION,
      encrypted: false,
      hosts: this.records,
    }
    atomicWriteJsonFile(filePath, file, { mode: REMOTE_HOSTS_FILE_MODE, fsync: true })
  }

  /** 测试/诊断辅助：读文件权限位（0600 断言用）。 */
  fileMode(): number | null {
    // 权限掩码：statSync.mode 的低 9 位（rwxrwxrwx），掩掉文件类型位后与 0600 断言比对
    const permissionMask = 0o777
    try {
      return statSync(this.resolveFilePath()).mode & permissionMask
    } catch {
      return null
    }
  }
}
