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
 * 带着半表数据做 CRUD 会把损坏记录当合法目标回写，宁可清空让用户重录）。降级前把原
 * 文件另存一份副本（remote-hosts.json.corrupt.bak）——降级后的空表一保存就会覆盖原
 * 存档，副本是手工抢救记录的唯一来源。路径上不是常规文件（FIFO 等）同样降级，但不
 * 读取也不留副本（读 FIFO 会阻塞到有写入方为止，而本 store 在 main.ts 模块顶层构造）。
 *
 * 依赖方向：host-store → node:crypto/fs/path + @taiji/shared + utils/atomic-write-json。
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { RemoteHostRecord, RemoteHostView } from '@taiji/shared'
import { getDataDir } from '@taiji/shared/paths'
import { atomicWriteJsonFile } from '../utils/atomic-write-json.js'
import { isValidRemoteHost, isValidRemotePort, isValidRemoteToken, isNonEmptyString } from './validators.js'

/** 存档文件名（main 侧私有文件，runtime 不读；不像 REMOTE_ACCESS_FILENAME 进 shared）。 */
export const REMOTE_HOSTS_FILENAME = 'remote-hosts.json'

/**
 * 内容损坏时原文件的副本文件名（与存档同目录；每次遇到损坏文件都覆盖上一次的副本）。
 */
const REMOTE_HOSTS_CORRUPT_BACKUP_FILENAME = `${REMOTE_HOSTS_FILENAME}.corrupt.bak`

/**
 * 文件权限 0600：token 等同远程控制凭据（设计文档 §4「token = 完全控制凭据」），
 * 禁 group/other 读取（与 remote-access.json / runtime-token 同级）。
 */
const REMOTE_HOSTS_FILE_MODE = 0o600

/**
 * 存档父目录权限 0700：目录项（文件名、文件大小、写入中的 tmp 文件名）只对本用户可见。
 * 目录已存在时不改权限（mkdirSync recursive 对已存在目录是 no-op）。
 */
const REMOTE_HOSTS_DIR_MODE = 0o700

/** 权限位掩码：stat.mode 的低 9 位（rwxrwxrwx），掩掉文件类型位。 */
const PERMISSION_BITS = 0o777

/** UTF-8 BOM 的码位（编辑器「另存为 UTF-8 with BOM」会在文件开头带上）。 */
const UTF8_BOM = 0xfeff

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

/** 错误的单行描述（Errno 带错误码，其余取字符串形态）。 */
function describeError(error: unknown): string {
  return isErrnoException(error) ? `${error.code}: ${error.message}` : String(error)
}

/** 去 UTF-8 BOM：JSON.parse 不接受这个首字符，带 BOM 的合法存档会被误判成非法 JSON。 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === UTF8_BOM ? text.slice(1) : text
}

/**
 * RemoteHostStore：盘面存档（<dataDir>/remote-hosts.json，原子写 + 0600 + fsync）是权威，
 * 内存表是它在进程内的投影——读走内存，写先落盘再切换内存表（写盘失败内存表保持
 * 改前状态，见 commit）。本进程是唯一写方，不存在读缓存失效问题。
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
    return join(this.resolveDataDir(), REMOTE_HOSTS_FILENAME)
  }

  /** 存档所在数据目录（读路径与写路径共用的唯一推导点）。 */
  private resolveDataDir(): string {
    return this.dataDir ?? getDataDir()
  }

  // ── 读路径 ─────────────────────────────────────────────────────

  /**
   * 启动读盘 + 解密容错：
   * - ENOENT → 空表（首次启动正常形态，不落盘不告警）；
   * - 路径上不是常规文件（FIFO / 目录 / 符号链接）→ 空表 + 响亮告警，不读取（读 FIFO
   *   会阻塞到有写入方为止，本 store 在 main.ts 模块顶层构造，阻塞即应用启动卡死）；
   * - 其他读失败（EACCES 等）→ 空表 + 响亮告警（降级 ≠ 吞错，对齐 E10 强度）；
   * - 内容损坏（JSON 非法 / envelope 不合法 / 记录不合法 / 解密失败）→ 原文件另存
   *   副本 + 空表 + 响亮告警（all-or-nothing，见模块注释）。
   */
  private loadFromDisk(): RemoteHostRecord[] {
    const filePath = this.resolveFilePath()
    let raw: string
    try {
      // lstat 不跟随符号链接：指向 FIFO 的符号链接在这里同样按「不是常规文件」拦下
      if (!lstatSync(filePath).isFile()) {
        console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 不是常规文件 — 降级为空表（未读取）。恢复：删除或移走该文件后重启应用，再重新保存主机记录`)
        return []
      }
      raw = readFileSync(filePath, 'utf-8')
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return []
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 读取失败（${describeError(error)}）— 降级为空表（本进程内生效，原文件未被改动）。恢复：检查文件权限（chmod 600 归位）后重启应用；或重新保存主机记录（将重写文件）`)
      return []
    }
    const records = this.parseFile(filePath, raw)
    if (records === null) {
      this.quarantineCorruptFile(filePath)
      return []
    }
    return records
  }

  /**
   * envelope 解析 + 解密 + 记录校验（all-or-nothing）。
   * @returns 记录表；null = 内容损坏（已告警），调用方另存副本后降级空表
   */
  private parseFile(filePath: string, raw: string): RemoteHostRecord[] | null {
    let parsed: unknown
    try {
      parsed = JSON.parse(stripBom(raw))
    } catch {
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 内容损坏（非法 JSON）— 降级为空表。恢复：重新保存主机记录（将重写文件）`)
      return null
    }
    if (parsed === null || typeof parsed !== 'object') {
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 内容损坏（结构不合法）— 降级为空表。恢复：重新保存主机记录（将重写文件）`)
      return null
    }
    const envelope = parsed as Record<string, unknown>
    if (envelope.version !== STORE_SCHEMA_VERSION || typeof envelope.encrypted !== 'boolean') {
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 内容损坏（version/encrypted 字段不合法）— 降级为空表。恢复：重新保存主机记录（将重写文件）`)
      return null
    }
    let hosts: unknown
    let plaintext = false
    if (envelope.encrypted) {
      if (typeof envelope.payload !== 'string' || envelope.payload.length === 0) {
        console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 内容损坏（密文 payload 缺失）— 降级为空表。恢复：重新保存主机记录（将重写文件）`)
        return null
      }
      try {
        const decrypted = this.safeStorage.decryptString(Buffer.from(envelope.payload, 'base64'))
        hosts = (JSON.parse(decrypted) as { hosts?: unknown }).hosts
      } catch (error) {
        // 解密失败形态：系统 keyring 换钥匙（重装/换户）/密文被篡改——token 已不可恢复，
        // 空表是唯一诚实态；响亮告警指引用户重录。
        const detail = error instanceof Error ? error.message : String(error)
        console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 解密失败（${detail}）— 降级为空表（token 不可恢复）。恢复：重新保存各主机记录（含 token）`)
        return null
      }
    } else {
      hosts = envelope.hosts
      plaintext = true
      if (!this.plaintextWarned) {
        this.plaintextWarned = true
        console.warn('[remote-link] remote-hosts.json 为明文兜底形态（safeStorage 不可用，如 Linux 无 keyring）——token 以 0600 明文落盘，风险与 remote-access.json 同级（LAN 凭据口径）。下次保存记录时若 safeStorage 恢复可用将自动转加密形态')
      }
    }
    if (!Array.isArray(hosts)) {
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 内容损坏（hosts 非数组）— 降级为空表。恢复：重新保存主机记录（将重写文件）`)
      return null
    }
    if (!hosts.every((entry) => isValidRemoteHostRecord(entry))) {
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 存在字段不合法的记录 — 降级为空表（all-or-nothing，不部分放行）。恢复：重新保存主机记录（将重写文件）`)
      return null
    }
    if (plaintext) this.restoreFileMode(filePath)
    return hosts as RemoteHostRecord[]
  }

  /**
   * 明文形态读侧把文件权限归位 0600：明文存档经外部编辑器或工具保存后权限可能被放宽，
   * 而 0600 是明文 token 的唯一防线，读侧发现即归位（密文形态的内容有 safeStorage 加密
   * 保护，读侧不做权限归位）。
   * 归位失败不影响读取（记录照常可用），错误原样告警。
   */
  private restoreFileMode(filePath: string): void {
    try {
      const currentMode = statSync(filePath).mode & PERMISSION_BITS
      if (currentMode !== REMOTE_HOSTS_FILE_MODE) chmodSync(filePath, REMOTE_HOSTS_FILE_MODE)
    } catch (error) {
      // 归位是读侧的附带动作：失败不改变读取结果（记录已校验可用），只告警不上抛
      console.error(`[remote-link] ${REMOTE_HOSTS_FILENAME} 权限归位 0600 失败（${describeError(error)}）— 明文 token 的可读范围以文件当前权限为准。恢复：chmod 600 归位后重启应用`)
    }
  }

  /**
   * 内容损坏时为原文件留副本（REMOTE_HOSTS_CORRUPT_BACKUP_FILENAME，覆盖上一次的副本）。
   * 为什么需要：降级后的空表一保存就整文件覆盖原存档，而解密失败可能是瞬时的
   * （如 keychain 未解锁）——原字节留一份，记录才有手工抢救的来源。副本权限 0600：
   * 损坏的明文存档里可能仍有可用的 token。另存失败不阻塞降级，告警写明原文件仍在原位。
   * 副本位被换成 FIFO / symlink-to-FIFO 时不尝试复制（copyFileSync 打开 FIFO 写端会
   * 阻塞到有读取方——store 在 main 顶层构造，阻塞即启动卡死；P-乙2-2 同构经备份路径
   * 复发，定向复审 R-复审-1）。
   */
  private quarantineCorruptFile(filePath: string): void {
    const backupPath = join(dirname(filePath), REMOTE_HOSTS_CORRUPT_BACKUP_FILENAME)
    try {
      // lstat 不跟随符号链接；throwIfNoEntry=false 让「副本位不存在」（常态）照常复制
      const backupStat = lstatSync(backupPath, { throwIfNoEntry: false })
      if (backupStat !== undefined && !backupStat.isFile()) {
        console.warn(`[remote-link] 损坏的 ${REMOTE_HOSTS_FILENAME} 副本位 ${REMOTE_HOSTS_CORRUPT_BACKUP_FILENAME} 不是常规文件 — 跳过副本（原文件字节仍在原位；移走或删除该文件后重启应用可再次降级存档）`)
        return
      }
      copyFileSync(filePath, backupPath)
      chmodSync(backupPath, REMOTE_HOSTS_FILE_MODE)
      console.warn(`[remote-link] 损坏的 ${REMOTE_HOSTS_FILENAME} 已另存副本 ${REMOTE_HOSTS_CORRUPT_BACKUP_FILENAME}（原文件字节原样保留，供手工抢救记录；下次遇到损坏文件时覆盖）`)
    } catch (error) {
      // 另存失败不阻塞降级：空表仍是损坏存档的诚实态，告警指明先手工备份再保存
      console.error(`[remote-link] 损坏的 ${REMOTE_HOSTS_FILENAME} 另存副本失败（${describeError(error)}）— 原文件仍在原位，重新保存主机记录会覆盖它。恢复：先手工备份 ${REMOTE_HOSTS_FILENAME}，再保存记录`)
    }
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

  // ── 写路径（先原子写盘再切换内存表；写盘失败抛给调用方——invoke rejection 显形，内存表不变） ──

  /**
   * 新建 / 编辑记录（rl:hosts:save）。
   * - 无 id = 新建：id 由 main 生成（randomUUID），token 必填（守卫在 validators：
   *   无 id 且无 token 的输入返回 null；下方 throw 是 store 直用方的兜底，不经 IPC）；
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
      const updated: RemoteHostRecord = {
        ...existing,
        name: input.name,
        host: input.host,
        port: input.port,
        ...(input.token !== undefined ? { token: input.token } : {}),
      }
      this.commit(this.records.map((record) => (record.id === updated.id ? updated : record)))
      return toView(updated)
    }
    // 新建的 token 守卫在 validators（无 id 无 token 返回 null）；这个 throw 是 store
    // 直用方的兜底，类型收窄显式化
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
    this.commit([...this.records, created])
    return toView(created)
  }

  /** 删除记录（rl:hosts:remove）。id 不存在为幂等 no-op（删除语义：目标态 = 不存在）。 */
  remove(id: string): void {
    const remaining = this.records.filter((record) => record.id !== id)
    if (remaining.length === this.records.length) return
    this.commit(remaining)
  }

  /** 连接成功回写「最后连接时间」（rl:connect 成功路径调用；记录被并发删除时静默跳过）。 */
  recordConnected(id: string, at: number): void {
    const record = this.records.find((entry) => entry.id === id)
    if (!record) return
    this.commit(this.records.map((entry) => (entry.id === id ? { ...entry, lastConnectedAt: at } : entry)))
  }

  /**
   * 写盘成功后才切换内存表：盘面是权威，内存表是它的投影。写盘失败（只读目录 / 磁盘满）
   * 时错误抛给调用方，内存表保持改前状态——listViews 不会显示没落盘的新建 / 改名 / 删除。
   */
  private commit(next: RemoteHostRecord[]): void {
    this.persist(next)
    this.records = next
  }

  /** 原子写盘：父目录 0700 + 文件 0600 + fsync（凭据级文件，对齐 remote-access store 写档）。 */
  private persist(records: RemoteHostRecord[]): void {
    const dataDir = this.resolveDataDir()
    // 先按 0700 建父目录：atomic-write-json 的自动建目录用缺省 0755，同机其他用户能看到
    // 目录项（文件名 / 大小 / 写入中的 tmp 文件名）。目录已存在时这里是 no-op，不改权限。
    mkdirSync(dataDir, { recursive: true, mode: REMOTE_HOSTS_DIR_MODE })
    const filePath = join(dataDir, REMOTE_HOSTS_FILENAME)
    if (this.safeStorage.isEncryptionAvailable()) {
      const payload = this.safeStorage.encryptString(JSON.stringify({ hosts: records }))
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
      hosts: records,
    }
    atomicWriteJsonFile(filePath, file, { mode: REMOTE_HOSTS_FILE_MODE, fsync: true })
  }

  /** 测试/诊断辅助：读文件权限位（0600 断言用）。 */
  fileMode(): number | null {
    try {
      return statSync(this.resolveFilePath()).mode & PERMISSION_BITS
    } catch {
      return null
    }
  }
}
