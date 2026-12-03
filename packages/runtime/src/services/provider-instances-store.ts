/**
 * ProviderInstancesStore — provider-instances.json 的唯一读写者（provider-instances 设计）。
 *
 * 文件：`<dataDir>/provider-instances.json`（路径公式 SSOT =
 * @zhushanwen/extension-protocol/provider-store-paths.getProviderInstancesPath，组合根注入）。
 * 承载 provider 实例定义与凭据（同一内置 provider 多账号共存，G1）：实例与 base 平级（G7）、
 * 生命周期全独立；实例凭据唯一落点（G3/D-2）——零 pi models.json / auth.json 写入是
 * 本 store 的构造不变量（R7/R8 阴性断言由 pi-files-hygiene 静态扫描回归）。
 *
 * 并发安全：读-改-写全程统一 mkdir 锁 withFileLockAsync（provider-extras-store.ts 同模式，
 * 磁盘协议与 pi 内嵌锁兼容）；写走原子写（tmp + rename + chmod 0600）。
 *
 * 安全约束：文件含明文 api key，权限 0600（auth-storage.ts OWNER_READ_WRITE_MODE 先例：
 * 写入 mode + chmod 同施）；任何路径不得打印 apiKey。
 *
 * 损坏行为（api.md R6 定稿，与 extras-store quarantine 先例的刻意差异）：损坏（非法
 * JSON / schema 不符）→ fail-visible 原位保留——不清空、不 rename、不自动重建。
 * 为什么不 quarantine：本文件含明文凭据，rename 会让用户失去原位修复入口（extras-store
 * 隔离先例的取舍差异在此）。读侧降级空实例集 + corrupted 置位（config.providers 帧
 * instancesCorrupted 字段的数据源）；写侧锁内重读遇损坏抛错——静默基于空列表写回会
 * 覆盖坏文件中仍可恢复的用户凭据（auth-storage 写路径同语义）。
 *
 * 宽容读：缺字段 = 默认值（enabled 缺省 true 等）、未知字段忽略（读写两侧保留原条目
 * 未知键——只增不改演进，写回不丢用户手工字段）。version 恒写 1、读侧不解读。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ProviderInstance, ProviderInstancesFile } from '@taiji/shared'
import { withFileLockAsync } from '../utils/file-lock.js'

/** provider-instances.json 文件权限：0600 = 仅 owner 可读写（文件内容是明文 api key，见文件头安全约束） */
const OWNER_READ_WRITE_MODE = 0o600

/** JSON 序列化缩进（与 pi models.json / auth.json 输出格式一致，2 空格）。 */
const JSON_INDENT = 2
/** 损坏 shape 诊断消息中的 JSON 快照截断长度（防超长内容刷屏日志）。 */
const SCHEMA_SNIPPET_MAX = 120

const EMPTY_FILE: ProviderInstancesFile = { version: 1, instances: [] }

/**
 * 跨进程写锁：锁协议单点在 utils/file-lock.ts 的 withFileLockAsync（extras-store /
 * auth-storage 同模式）。锁前 ensureFileExists 物化空结构（写路径专用；读路径不持锁
 * 不物化文件）。
 */
async function withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  return withFileLockAsync(
    filePath,
    { ensure: () => ensureFileExists(filePath), logTag: 'provider-instances-store' },
    fn,
  )
}

/** 锁前保证文件存在（0600；对齐 auth-storage / extras-store 的 ensure 惯例——物化空
 * 结构是对齐统一锁惯例而非加锁前置条件）。同时确保父目录存在。 */
function ensureFileExists(filePath: string): void {
  const dir = dirname(filePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  if (!existsSync(filePath)) {
    writeFileSync(filePath, JSON.stringify(EMPTY_FILE, null, JSON_INDENT), { encoding: 'utf-8', mode: OWNER_READ_WRITE_MODE })
    chmodSync(filePath, OWNER_READ_WRITE_MODE)
  }
}

/**
 * 原子写（auth-storage writeFileAtomic 同款）：tmp 文件（0600，同目录保证 rename 同
 * 文件系统）→ rename → chmod 0600 兜底（rename 保留 tmp 的 mode，显式 chmod 使权限位
 * 不依赖实现细节）。
 */
function writeFileAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp`
  writeFileSync(tmpPath, content, { encoding: 'utf-8', mode: OWNER_READ_WRITE_MODE })
  renameSync(tmpPath, filePath)
  chmodSync(filePath, OWNER_READ_WRITE_MODE)
}

/**
 * 单条实例的 schema 形态校验（损坏判定）：
 * 非对象 / 缺 id / 缺 instanceOf（核心字段，缺失无法判定模型源与删除语义）即 schema 不符。
 * 可选字段（name/baseUrl/apiKey/headers/authHeader/models/enabled）缺失走宽容读默认值，
 * 未知字段忽略——不构成损坏。
 */
function isInstanceShapeOk(entry: unknown): boolean {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false
  const record = entry as { id?: unknown; instanceOf?: unknown }
  return typeof record.id === 'string' && record.id !== ''
    && typeof record.instanceOf === 'string' && record.instanceOf !== ''
}

/** 损坏 warn + corrupted 置位的收口（读侧降级语义单点，不隔离不清空）。 */
function warnCorrupt(filePath: string, snapshot: unknown, reason: string): true {
  console.warn(`[provider-instances-store] provider-instances.json 损坏（schema 不符: ${reason}），按无实例处理（fail-visible：文件原位保留待用户修复）: ${filePath} snapshot=${JSON.stringify(snapshot)?.slice(0, SCHEMA_SNIPPET_MAX)}`)
  return true
}

/**
 * 解析 + 形态判定单点（读写两路分叉共用判据）：非法 JSON / schema 不符（含实例 id
 * 重复——R2 唯一性被手工编辑破坏）→ { instances: [], corrupted: true }（原文件字节
 * 不动）；合法 → 宽容读实例集。
 */
function parseInstances(raw: string, filePath: string): { instances: ProviderInstance[]; corrupted: boolean } {
  let parsed: unknown
  try {
    parsed = raw.trim() === '' ? EMPTY_FILE : JSON.parse(raw)
  } catch (cause) {
    console.warn(`[provider-instances-store] provider-instances.json 损坏（非法 JSON），按无实例处理（fail-visible：文件原位保留待用户修复）: ${filePath}`, cause instanceof Error ? cause.message : cause)
    return { instances: [], corrupted: true }
  }
  // 顶层形态：object 非 array；instances 缺失 = 空数组宽容（缺字段 = 默认值）；
  // instances 存在但非数组 = schema 不符；任一条目核心字段缺失 = schema 不符。
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { instances: [], corrupted: warnCorrupt(filePath, parsed, 'top-level shape (expect { version, instances: [] })') }
  }
  const file = parsed as ProviderInstancesFile
  const instances = file.instances ?? []
  if (!Array.isArray(instances)) {
    return { instances: [], corrupted: warnCorrupt(filePath, parsed, 'instances must be an array') }
  }
  const badIndex = instances.findIndex(entry => !isInstanceShapeOk(entry))
  if (badIndex >= 0) {
    return { instances: [], corrupted: warnCorrupt(filePath, instances[badIndex], `instances[${badIndex}] shape (expect { id, instanceOf })`) }
  }
  // 实例 id 全局互异（R2 唯一性）：正常路径由 add 拒重保证，手工编辑出的重复 id 属
  // schema 不符——按损坏 fail-visible（R6），不静默取其一。R3 的同 id 撞名合成只覆盖
  // 「实例 vs models.json」跨文件双定义（那是 pi 注册层既定优先级），不是文件内自相矛盾。
  const seenIds = new Set<string>()
  for (const [index, entry] of (instances as ProviderInstance[]).entries()) {
    if (seenIds.has(entry.id)) {
      return { instances: [], corrupted: warnCorrupt(filePath, entry, `instances[${index}].id duplicates "${entry.id}" (ids must be globally unique)`) }
    }
    seenIds.add(entry.id)
  }
  return { instances: instances as ProviderInstance[], corrupted: false }
}

/** 读并解析 provider-instances.json（同步、不持锁、不物化——先例 AuthStorage 读路径）。文件不存在按空结构。 */
function readInstancesFile(filePath: string): { instances: ProviderInstance[]; corrupted: boolean } {
  if (!existsSync(filePath)) return { instances: [], corrupted: false }
  return parseInstances(readFileSync(filePath, 'utf-8'), filePath)
}

/** 原子写（tmp + rename）+ 确保父目录。恒写 version: 1。 */
function writeInternal(filePath: string, file: ProviderInstancesFile): void {
  const dir = dirname(filePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileAtomic(filePath, JSON.stringify({ ...file, version: 1 }, null, JSON_INDENT))
}

/**
 * 写路径锁内重读（RMW）。与读路径共用 parseInstances 判据，损坏时抛错：静默基于空
 * 列表写回会覆盖坏文件中仍可恢复的用户凭据（读侧降级语义只服务读路径；写侧保留抛错
 * ——auth-storage degradeOnCorrupt 分叉同语义）。
 */
function readForWrite(filePath: string): ProviderInstance[] {
  if (!existsSync(filePath)) return []
  const read = parseInstances(readFileSync(filePath, 'utf-8'), filePath)
  if (read.corrupted) {
    throw new Error(`provider-instances.json 损坏，拒绝写入（原文件原位保留，修复后重试）: ${filePath}`)
  }
  return read.instances
}

/** provider-instances.json 的唯一读写者。所有写入必须经实例方法（RMW 锁内）。 */
export class ProviderInstancesStore {
  constructor(private readonly filePath: string) {}

  /**
   * 同步读全部实例。同步契约的消费方（listProviders 聚合层、resolver sync 形态）用；
   * 读路径不持锁、不缓存，每次调用读盘——先例 AuthStorage.listCredentialIds。
   * 损坏降级空数组（corrupted 态经 isCorruptedSync 独立查询，fail-visible 由
   * config.providers 帧 instancesCorrupted 承载）。
   */
  listSync(): ProviderInstance[] {
    return readInstancesFile(this.filePath).instances
  }

  /** 同步读单实例（无条目 → undefined）。 */
  getSync(id: string): ProviderInstance | undefined {
    return this.listSync().find(i => i.id === id)
  }

  /**
   * 同步查损坏态（无状态纯查询：损坏是文件的事实态，每次读盘重判——不建缓存状态，
   * ADR-0122 同步查询原则）。
   */
  isCorruptedSync(): boolean {
    return readInstancesFile(this.filePath).corrupted
  }

  /**
   * RMW 新增实例（创建编排的唯一落盘点）。id 重复拒绝（写侧防线 R2：自动判定生成使
   * 撞名结构性不可达，此处纵深防御——拒绝时零文件变更）。
   */
  async add(instance: ProviderInstance): Promise<void> {
    await withFileLock(this.filePath, async () => {
      const instances = readForWrite(this.filePath)
      if (instances.some(i => i.id === instance.id)) {
        throw new Error(`provider-instances.json 已存在同 id 实例: ${instance.id}`)
      }
      instances.push(instance)
      writeInternal(this.filePath, { version: 1, instances })
    })
  }

  /**
   * RMW 更新实例字段（name/baseUrl/apiKey/headers/authHeader/enabled；id/instanceOf
   * 不可变——全链身份键改名即断链，实例化指向改写即链式实例化，均不在更新域）。
   * 未知字段保留（只增不改演进）。条目不存在返回 false 不写（幂等）。
   */
  async update(
    id: string,
    patch: Partial<Pick<ProviderInstance, 'name' | 'baseUrl' | 'apiKey' | 'headers' | 'authHeader' | 'enabled'>>,
  ): Promise<boolean> {
    let updated = false
    await withFileLock(this.filePath, async () => {
      const instances = readForWrite(this.filePath)
      const entry = instances.find(i => i.id === id)
      if (!entry) return
      const mutable = entry as unknown as Record<string, unknown>
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) {
          delete mutable[key]
        } else {
          mutable[key] = value
        }
      }
      updated = true
      writeInternal(this.filePath, { version: 1, instances })
    })
    return updated
  }

  /**
   * RMW 删除实例条目（删除链步骤 ①）。幂等：条目不存在时跳过写；文件不存在时直接
   * 返回（不物化 provider-instances.json——对齐 AuthStorage.remove 的「无内容不产生
   * 文件」语义）。返回是否实际删除了条目。
   */
  async remove(id: string): Promise<boolean> {
    if (!existsSync(this.filePath)) return false
    let removed = false
    await withFileLock(this.filePath, async () => {
      const instances = readForWrite(this.filePath)
      const remaining = instances.filter(i => i.id !== id)
      if (remaining.length === instances.length) return
      removed = true
      writeInternal(this.filePath, { version: 1, instances: remaining })
    })
    return removed
  }
}
