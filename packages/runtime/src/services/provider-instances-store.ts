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
 * 磁盘协议与 pi 内嵌锁兼容；锁冲突即抛 ELOCKED——不排队不重试，后到的写方报错，重试归
 * 调用方）。写走原子写：唯一名 tmp（pid + 随机段）→ 写入 + fsync → rename → chmod 0600
 * 兜底。写方进程在 tmp 写成后 rename 前被杀，tmp 原位残留且含未提交的明文凭据；唯一名
 * 不自覆盖，故构造时回收本文件 tmp 家族的崩溃残留（sweepStaleTmpFiles），不等下一次写入。
 *
 * 安全约束：文件含明文 api key，权限 0600（auth-storage.ts OWNER_READ_WRITE_MODE 先例：
 * 写入 mode + chmod 同施）；读路径发现既存文件对同组 / 其他用户开放了权限位时收紧到
 * 0600（convergeFileMode），收紧失败只告警不阻断读。任何路径不得打印 apiKey——损坏告警
 * 只记定位信息（条目下标 + 字段名 + 判定），文件内容快照不进日志（pi 侧实例桥对同一判定
 * 同处置）。
 *
 * 损坏行为（api.md R6 定稿，与 extras-store quarantine 先例的刻意差异）：损坏（非法
 * JSON / schema 不符）→ fail-visible 原位保留——不清空、不 rename、不自动重建。
 * 为什么不 quarantine：本文件含明文凭据，rename 会让用户失去原位修复入口（extras-store
 * 隔离先例的取舍差异在此）。读侧降级空实例集 + corrupted 置位（config.providers 帧
 * instancesCorrupted 字段的数据源）；写侧锁内重读遇损坏抛错——静默基于空列表写回会
 * 覆盖坏文件中仍可恢复的用户凭据（auth-storage 写路径同语义）。
 *
 * 读不到与读到的不是合法内容同一处置（R6 的不可读态）：路径上是非常规文件（FIFO /
 * 目录 / socket / 设备 / symlink）或读取报错（权限等）时，读侧同样降级为空实例集 +
 * corrupted 置位，不抛错。为什么读前先判常规文件：FIFO 的 open 不报错，同步 read 会
 * 在调用栈里挂起到对端写入——runtime 主进程的事件循环随之冻结，任何 RPC 都无应答。
 * 为什么读侧不抛：本 store 的同步读面被 listProviders / 凭据 resolver / 默认模型三条
 * 主路径消费，异常上抛会让 config.providers 帧整体装配失败——base provider 行一并
 * 消失、会话建不起来（「宁可没有记忆，不能打断对话」）。降级告警带路径 + 原因 +
 * 恢复指引；写侧遇不可读拒写（不改写、不替换该路径），同样带指引。
 *
 * schema 不符判据（读写两路共用一份）：条目非对象 / 缺 id 或 instanceOf / id 含控制字符
 * （身份键进日志、路径与 pattern，换行可伪造日志独立行）/ id 撞保留字 aggregation
 * （R2：聚合行的身份键不能被实例占用，否则目录同 id 撞名守卫会剔掉聚合行）/ 可选字段
 * 类型错 / 实例 id 重复。pi 侧实例桥（extensions/universal/provider-live-sync/src/
 * instances-bridge.ts）是本判据的字面量镜像——改这里必须同步改桥，两侧损坏判定分叉 =
 * runtime 判损坏隐藏而桥照常注册。
 *
 * 宽容读：缺字段 = 默认值（enabled 缺省 true 等）、未知字段忽略（读写两侧保留原条目
 * 未知键——只增不改演进，写回不丢用户手工字段）。类型错不在宽容范围：类型错的条目放行到
 * 消费方会在下游抛错（baseUrl.trim）或被误读（enabled:"false" 视同启用），按损坏处理。
 * version 恒写 1、读侧不解读。
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { AGGREGATION_PROVIDER_ID, type ProviderInstance, type ProviderInstancesFile } from '@taiji/shared'
import { withFileLockAsync } from '../utils/file-lock.js'

/** provider-instances.json 文件权限：0600 = 仅 owner 可读写（文件内容是明文 api key，见文件头安全约束） */
const OWNER_READ_WRITE_MODE = 0o600

/** JSON 序列化缩进（与 pi models.json / auth.json 输出格式一致，2 空格）。 */
const JSON_INDENT = 2

/** 原子写 tmp 名的随机段字节数：pid + 随机段使同进程多次写、跨进程并发写的 tmp 名互不碰撞（infra/subagent-control/pid-file.ts 同形态）。 */
const TMP_RANDOM_BYTES = 6

/** 原子写 tmp 家族的文件名形态：`<文件名>.tmp-<pid>-<随机十六进制>`。 */
const TMP_NAME_RE = /^(.+)\.tmp-(\d+)-([0-9a-f]+)$/

/** 控制字符（C0 与 DEL）：身份键含控制字符按 schema 不符拒绝。 */
const CONTROL_CHARACTERS_RE = /[\u0000-\u001F\u007F]/

/** 可选字段的声明类型：缺字段 = 默认值；字段出现则必须是声明类型（null 不算缺省）。 */
const OPTIONAL_FIELD_TYPES: ReadonlyArray<readonly [field: string, expected: string]> = [
  ['name', 'string'],
  ['baseUrl', 'string'],
  ['apiKey', 'string'],
  ['authHeader', 'boolean'],
  ['enabled', 'boolean'],
]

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
 * 结构是对齐统一锁惯例而非加锁前置条件）。同时确保父目录存在。
 *
 * 物化前先以 lstat 判「路径上没有任何条目」——这是写路径的第一次 open，与读路径同一
 * 判法（lstat 不跟随 symlink）。为什么不用 existsSync：它跟随链接，悬空链接（目标尚不
 * 存在）被判成「文件不存在」，随后的 writeFileSync 沿链接在目标位置凭空建出文件。路径上
 * 已有条目（含非常规文件）时这里不物化也不判形态，交给锁内重读 readForWrite 统一拒写。 */
function ensureFileExists(filePath: string): void {
  const dir = dirname(filePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  if (lstatSync(filePath, { throwIfNoEntry: false }) !== undefined) return
  writeFileSync(filePath, JSON.stringify(EMPTY_FILE, null, JSON_INDENT), { encoding: 'utf-8', mode: OWNER_READ_WRITE_MODE })
  chmodSync(filePath, OWNER_READ_WRITE_MODE)
}

/**
 * 原子写（auth-storage writeFileAtomic 同款）：tmp 文件（0600，同目录保证 rename 同
 * 文件系统）→ 写入 + fsync（rename 前内容已落盘——否则断电/内核崩溃后 rename 可能先于
 * 数据持久化，留下空文件）→ rename → chmod 0600 兜底（rename 保留 tmp 的 mode，显式
 * chmod 使权限位不依赖实现细节）。tmp 名带 pid + 随机段：固定名在写方崩溃后留下含明文
 * 凭据的孤儿文件且只被下一次成功写覆盖（唯一名 + 构造期回收见 sweepStaleTmpFiles）。
 * 任一步失败即删除本次 tmp 再上抛（rename 失败留 tmp 是永久垃圾，重试调用方拿到的错误
 * 语义不变；清理自身失败只残留一个 tmp，不掩盖原错误）。
 */
function writeFileAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(TMP_RANDOM_BYTES).toString('hex')}`
  try {
    const fd = openSync(tmpPath, 'wx', OWNER_READ_WRITE_MODE)
    try {
      writeFileSync(fd, content, 'utf-8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmpPath, filePath)
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {
      void 0 // 清理失败不掩盖原错误
    }
    throw error
  }
  chmodSync(filePath, OWNER_READ_WRITE_MODE)
}

/** pid 存活判定：kill(pid, 0) 空信号探测——ESRCH = 不存在；EPERM = 存在但无权限发信号，同样算存活。 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * 残留判定（进程存活是事实查询，不按文件年龄推测）：固定名 tmp（固定名时代的遗留，现行
 * 写法不再产出）恒为残留；唯一名 tmp 的写方进程已死或 pid 段非法即为残留；写方进程仍
 * 存活 = 写入在途，不动。pid 被别的进程复用时本次不回收，该进程退出后的下次构造再回收。
 */
function isStaleTmp(name: string, fileBase: string): boolean {
  if (name === `${fileBase}.tmp`) return true
  const match = TMP_NAME_RE.exec(name)
  if (!match || match[1] !== fileBase) return false
  const pid = Number(match[2])
  if (!Number.isSafeInteger(pid) || pid < 1) return true
  return pid !== process.pid && !isProcessAlive(pid)
}

/**
 * 回收本文件 tmp 家族的崩溃残留（构造时调用一次）：写方进程在 tmp 写成后 rename 前被杀
 * （SIGKILL / 崩溃）留下的文件含未提交的明文凭据，设置页看不到对应实例，用户无从得知
 * 该凭据仍在盘上。只处理本文件 tmp 家族的常规文件（判定见 isStaleTmp），目录不存在 = 无残留。
 * 本进程的在途 tmp 安静跳过；别的进程仍活而在途的 tmp 未回收时出一行告警（runtime 单实例
 * 下这只在 pid 被复用时出现，回收结果可见）；删除与单文件删除失败各出一行告警，不阻塞
 * 构造。返回删除数。
 */
function sweepStaleTmpFiles(filePath: string): number {
  const dir = dirname(filePath)
  const fileBase = basename(filePath)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    // 目录不存在（从未写过）或不可读：无残留可回收，读路径不物化任何东西
    return 0
  }
  let removed = 0
  for (const name of names) {
    const tmpPath = join(dir, name)
    const isFamilyMember = name === `${fileBase}.tmp` || TMP_NAME_RE.exec(name)?.[1] === fileBase
    if (!isFamilyMember) continue
    try {
      const stat = statSync(tmpPath, { throwIfNoEntry: false })
      if (!stat?.isFile()) continue
      if (!isStaleTmp(name, fileBase)) {
        if (TMP_NAME_RE.exec(name)?.[2] !== String(process.pid)) {
          console.warn(`[provider-instances-store] 原子写 tmp 的写方进程仍在，按写入在途未回收（若该进程并非写方，请手动删除）: ${tmpPath}`)
        }
        continue
      }
      unlinkSync(tmpPath)
      removed += 1
    } catch (error) {
      // 单文件失败（权限 / 竞态删除）不影响其余残留；仍需人工处置的文件名与原因可见
      console.warn(`[provider-instances-store] 残留 tmp 回收失败（该文件含未提交的明文凭据，请手动删除）: ${tmpPath}`, error instanceof Error ? error.message : error)
    }
  }
  if (removed > 0) {
    console.warn(`[provider-instances-store] 已回收 ${removed} 个写中途崩溃残留的 tmp 文件（含未提交的明文凭据；实例清单未受影响）: ${dir}`)
  }
  return removed
}

/**
 * 实例 id 字符集判定（身份键专用；读侧损坏判定与写侧生成 id 复核共用）：非空字符串、
 * 不含控制字符、不撞保留字 aggregation。
 */
export function isWellFormedInstanceId(id: unknown): id is string {
  return typeof id === 'string' && id !== '' && !CONTROL_CHARACTERS_RE.test(id) && id !== AGGREGATION_PROVIDER_ID
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 单条实例的 schema 形态判定（损坏判定单点，判据清单见文件头）。返回 null = 合法；
 * 返回 string = 定位原因，只含条目下标之外的字段名与判定——原因进日志，条目值不进。
 * 可选字段缺失走宽容读默认值，未知字段忽略——均不构成损坏。
 */
function describeInstanceShapeProblem(entry: unknown): string | null {
  if (!isRecordObject(entry)) return 'shape (expect { id, instanceOf })'
  const { id, instanceOf } = entry
  if (typeof id !== 'string' || id === '') return 'shape (expect { id, instanceOf }): id must be a non-empty string'
  if (CONTROL_CHARACTERS_RE.test(id)) return 'id contains control characters'
  if (id === AGGREGATION_PROVIDER_ID) return `id "${AGGREGATION_PROVIDER_ID}" is reserved for model routing`
  if (typeof instanceOf !== 'string' || instanceOf === '') return 'shape (expect { id, instanceOf }): instanceOf must be a non-empty string'
  if (CONTROL_CHARACTERS_RE.test(instanceOf)) return 'instanceOf contains control characters'
  for (const [field, expected] of OPTIONAL_FIELD_TYPES) {
    const value = entry[field]
    if (value !== undefined && typeof value !== expected) return `${field} must be a ${expected}`
  }
  const headers = entry.headers
  if (headers !== undefined && !isRecordObject(headers)) return 'headers must be an object of strings'
  if (headers !== undefined && Object.values(headers).some(value => typeof value !== 'string')) {
    return 'headers must be an object of strings'
  }
  return null
}

/** 损坏 warn + corrupted 置位的收口（读侧降级语义单点，不隔离不清空）。reason 只含定位信息，不含条目值。 */
function warnCorrupt(filePath: string, reason: string): true {
  console.warn(`[provider-instances-store] provider-instances.json 损坏（schema 不符: ${reason}），按无实例处理（fail-visible：文件原位保留待用户修复）: ${filePath}`)
  return true
}

/**
 * 解析 + 形态判定单点（读写两路分叉共用判据）：非法 JSON / schema 不符（判据清单见文件头，
 * 含实例 id 重复——R2 唯一性被手工编辑破坏）→ { instances: [], corrupted: true }（原文件
 * 字节不动）；合法 → 宽容读实例集。
 */
function parseInstances(raw: string, filePath: string): { instances: ProviderInstance[]; corrupted: boolean } {
  let parsed: unknown
  try {
    parsed = raw.trim() === '' ? EMPTY_FILE : JSON.parse(raw)
  } catch (cause) {
    // JSON.parse 的语法错误消息只含位置，不含原文
    console.warn(`[provider-instances-store] provider-instances.json 损坏（非法 JSON），按无实例处理（fail-visible：文件原位保留待用户修复）: ${filePath}`, cause instanceof Error ? cause.message : cause)
    return { instances: [], corrupted: true }
  }
  // 顶层形态：object 非 array；instances 缺失 = 空数组宽容（缺字段 = 默认值）；
  // instances 存在但非数组 = schema 不符；任一条目不符 = schema 不符。
  if (!isRecordObject(parsed)) {
    return { instances: [], corrupted: warnCorrupt(filePath, 'top-level shape (expect { version, instances: [] })') }
  }
  const file = parsed as { instances?: unknown }
  const instances = file.instances ?? []
  if (!Array.isArray(instances)) {
    return { instances: [], corrupted: warnCorrupt(filePath, 'instances must be an array') }
  }
  for (const [index, entry] of instances.entries()) {
    const problem = describeInstanceShapeProblem(entry)
    if (problem !== null) {
      return { instances: [], corrupted: warnCorrupt(filePath, `instances[${index}] ${problem}`) }
    }
  }
  // 实例 id 全局互异（R2 唯一性）：正常路径由 add 拒重保证，手工编辑出的重复 id 属
  // schema 不符——按损坏 fail-visible（R6），不静默取其一。R3 的同 id 撞名合成只覆盖
  // 「实例 vs models.json」跨文件双定义（那是 pi 注册层既定优先级），不是文件内自相矛盾。
  // 走到这里 id 已逐条通过字符集判定，原因里内插 id 不会把控制字符带进日志。
  const seenIds = new Set<string>()
  for (const [index, entry] of (instances as ProviderInstance[]).entries()) {
    if (seenIds.has(entry.id)) {
      return { instances: [], corrupted: warnCorrupt(filePath, `instances[${index}].id duplicates "${entry.id}" (ids must be globally unique)`) }
    }
    seenIds.add(entry.id)
  }
  return { instances: instances as ProviderInstance[], corrupted: false }
}

/** 读侧不可用的定位信息（进降级告警与拒写错误；不含文件内容）。 */
interface InstancesReadProblem {
  /** 原因陈述（文件形态或 OS 错误码）。 */
  reason: string
  /** 恢复指引（用户可执行的动作）。 */
  recovery: string
}

/** 一次同步读的结果：problem 仅在不可读态出现（此时 instances 恒空、corrupted 恒真）。 */
interface InstancesRead {
  instances: ProviderInstance[]
  corrupted: boolean
  problem?: InstancesReadProblem
}

const ABSENT_READ: InstancesRead = { instances: [], corrupted: false }

/** 读错误的通用恢复指引（权限 / 目录占位等读报错共用）。 */
const READ_ERROR_RECOVERY = '请确认该路径是当前用户可读的普通文件（权限 0600），修复后重启应用'

/** 读错误码对应的可读说明；表外的错误码原样呈现。 */
const READ_ERROR_HINTS: Readonly<Record<string, string>> = {
  EACCES: '权限不足',
  EPERM: '权限不足',
  EISDIR: '目标是目录',
  ENOTDIR: '路径的某一级是文件而不是目录',
  ELOOP: '符号链接循环',
  ENAMETOOLONG: '路径过长',
}

/** 读错误的定位描述：OS 错误码 + 可读说明（路径在告警行末尾，不再内插 errno 原文里的路径）。 */
function describeReadError(error: unknown): string {
  const errno = error as NodeJS.ErrnoException | null | undefined
  const code = errno?.code
  if (typeof code !== 'string') return error instanceof Error ? error.message : String(error)
  const hint = READ_ERROR_HINTS[code]
  return hint === undefined ? code : `${code}（${hint}）`
}

/** 非常规文件的形态词（lstat 不跟随 symlink：指向普通文件的链接同样按 symlink 计）。 */
function describeFileKind(stat: Stats): string {
  if (stat.isSymbolicLink()) return 'symlink'
  if (stat.isDirectory()) return '目录'
  if (stat.isFIFO()) return 'FIFO'
  if (stat.isSocket()) return 'socket'
  if (stat.isBlockDevice()) return '块设备'
  if (stat.isCharacterDevice()) return '字符设备'
  return '未知形态'
}

/**
 * 不可读态的降级出口（读路径不抛、文件不动）：告警带路径 + 原因 + 恢复指引，返回空实例集
 * 且 corrupted 置位——设置页经 config.providers 帧 instancesCorrupted 提示「实例不可见、
 * 原位修复」，与损坏态同一出口，不新增第三呈现面。
 */
function unreadableRead(filePath: string, reason: string, recovery: string): InstancesRead {
  console.warn(`[provider-instances-store] provider-instances.json 不可读（${reason}），按无实例处理（fail-visible：文件原位保留；${recovery}）: ${filePath}`)
  return {
    instances: [],
    corrupted: true,
    problem: { reason, recovery },
  }
}

/**
 * 非常规文件的降级（FIFO / 目录 / socket / 设备 / symlink）：对其同步读取要么挂起要么
 * 报错，读前即拒——FIFO 挂起的是整个 runtime 主进程，事后无法恢复。
 */
function nonRegularFileRead(filePath: string, stat: Stats): InstancesRead {
  const kind = describeFileKind(stat)
  return unreadableRead(filePath, `路径是非常规文件（${kind}），同步读取会阻塞进程`, `请移除该路径上的${kind}，恢复为普通文件后重启应用`)
}

/** 同组与其他用户的权限位（rwx 各三位）：任一位置位 = 文件对 owner 之外可读或可写。 */
const GROUP_OR_OTHER_MODE = 0o077

/** 权限位掩码（rwx 九位，不含文件类型与 setuid/setgid/sticky 位）与其八进制三位文本形态：告警回显原 mode（如 644）。 */
const PERMISSION_MODE_BITS = 0o777
const OCTAL_RADIX = 8
const MODE_TEXT_LENGTH = 3

/**
 * 宽权限收敛（0600 契约的读侧落点）：路径上是常规文件、且对同组 / 其他用户开放了任何
 * 权限位（手工创建、备份还原的 0644 等）时收紧到 0600。为什么落在读路径：这类文件不是
 * 本 store 写出的，首次经 store 写入前没有别的时机收紧，期间同机其他用户可读明文 api key。
 * 收紧成功出一行告警（改了用户文件的权限位，须可观测）。收紧失败（属主不是当前用户等）
 * 不阻断读：告警带路径 + 原因 + 恢复指引，实例照常可见。
 *
 * chmod 不报错但权限位没变 = 该文件系统不认权限位（Windows 上常规文件恒报 0666，访问控制
 * 归 ACL；store 自己写出的文件在这里同样收不到 0600）：无可收敛，也不是用户能修的状态，
 * 不告警。判定只看事实（回读一次），不判断平台。
 */
function convergeFileMode(filePath: string, stat: Stats): void {
  if ((stat.mode & GROUP_OR_OTHER_MODE) === 0) return
  const mode = (stat.mode & PERMISSION_MODE_BITS).toString(OCTAL_RADIX).padStart(MODE_TEXT_LENGTH, '0')
  const wide = `权限过宽（${mode}，同组或其他用户可读；文件含明文 api key）`
  try {
    chmodSync(filePath, OWNER_READ_WRITE_MODE)
  } catch (error) {
    // best-effort：收紧失败不外抛——读路径被列表装配 / 凭据解析 / 默认模型三条主路径消费，
    // 为权限位抛错会让实例整体不可见；告警带可执行的恢复动作（chmod 600）
    console.warn(`[provider-instances-store] provider-instances.json ${wide}且收紧失败（${describeReadError(error)}）。恢复：对该文件执行 chmod 600 后重启应用: ${filePath}`)
    return
  }
  const after = lstatSync(filePath, { throwIfNoEntry: false })
  if (after === undefined || (after.mode & GROUP_OR_OTHER_MODE) !== 0) return
  console.warn(`[provider-instances-store] provider-instances.json ${wide}，已收紧为 0600: ${filePath}`)
}

/**
 * 读并解析 provider-instances.json（同步、不持锁、不物化——先例 AuthStorage 读路径）。
 * 路径上没有条目按空结构（lstat 不跟随 symlink：悬空链接同样算「有条目」，走非常规文件
 * 降级——existsSync 会把它判成不存在，写路径随之把链接当成可物化的空位）；非常规文件与
 * 读报错走 unreadableRead 降级（理由见文件头）；常规文件权限过宽先收敛到 0600
 * （convergeFileMode，失败不阻断读）。
 */
function readInstancesFile(filePath: string): InstancesRead {
  let raw: string
  try {
    const stat = lstatSync(filePath, { throwIfNoEntry: false })
    if (stat === undefined) return ABSENT_READ
    if (!stat.isFile()) return nonRegularFileRead(filePath, stat)
    convergeFileMode(filePath, stat)
    raw = readFileSync(filePath, 'utf-8')
  } catch (error) {
    return unreadableRead(filePath, `读取失败（${describeReadError(error)}）`, READ_ERROR_RECOVERY)
  }
  return parseInstances(raw, filePath)
}

/** 原子写（唯一名 tmp + fsync + rename）+ 确保父目录。恒写 version: 1。 */
function writeInternal(filePath: string, file: ProviderInstancesFile): void {
  const dir = dirname(filePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileAtomic(filePath, JSON.stringify({ ...file, version: 1 }, null, JSON_INDENT))
}

/**
 * 写路径锁内重读（RMW）。与读路径共用 readInstancesFile 的判定：不可读（非常规文件 /
 * 读报错）与损坏都抛错，错误带路径 + 原因 + 恢复指引。为什么抛而不降级：读侧的空列表
 * 只是「看不见」，写侧若基于它写回，会覆盖坏文件中仍可恢复的用户凭据，或把非常规
 * 路径整个替换掉（auth-storage degradeOnCorrupt 分叉同语义）。
 */
function readForWrite(filePath: string): ProviderInstance[] {
  const read = readInstancesFile(filePath)
  if (read.problem) {
    throw new Error(`provider-instances.json 不可读，拒绝写入（${read.problem.reason}；该路径原样保留。恢复：${read.problem.recovery}）: ${filePath}`)
  }
  if (read.corrupted) {
    throw new Error(`provider-instances.json 损坏，拒绝写入（原文件原位保留，修复后重试）: ${filePath}`)
  }
  return read.instances
}

/** provider-instances.json 的唯一读写者。所有写入必须经实例方法（RMW 锁内）。 */
export class ProviderInstancesStore {
  constructor(private readonly filePath: string) {
    // 构造 = 本文件唯一写方的启动钩子：先回收上一进程写中途崩溃残留的 tmp，再对外提供读写
    sweepStaleTmpFiles(filePath)
  }

  /**
   * 同步读全部实例。同步契约的消费方（listProviders 聚合层、resolver sync 形态）用；
   * 读路径不持锁、不缓存，每次调用读盘——先例 AuthStorage.listCredentialIds。
   * 损坏与不可读均降级空数组（不抛；corrupted 态经 isCorruptedSync 独立查询，fail-visible
   * 由 config.providers 帧 instancesCorrupted 承载）。
   */
  listSync(): ProviderInstance[] {
    return readInstancesFile(this.filePath).instances
  }

  /** 同步读单实例（无条目 → undefined）。 */
  getSync(id: string): ProviderInstance | undefined {
    return this.listSync().find(i => i.id === id)
  }

  /**
   * 同步查降级态（无状态纯查询：文件形态是事实态，每次读盘重判——不建缓存状态，
   * ADR-0122 同步查询原则）。损坏与不可读同置位：两者对用户是同一件事——实例不可见、
   * 原位修复后恢复。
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
   * RMW 新增实例，id 在锁内判定（创建编排的落盘点）：占用集 = 锁内重读的实例 id ∪
   * externalOccupied（与实例文件无写序关系的只读源：auth.json keys / models.json keys）。
   * assign 在锁内按占用集生成带最终 id 的实例，返回实际落盘的 id。
   * 为什么占用判定必须在锁内：判定在锁外、落盘在锁内时，同一内置 provider 的两次添加
   * 交叠会各自判出同一个 id——后到者以「已存在同 id 实例」被拒，而不是顺延到下一序号
   * （R2「自动判定生成使撞名结构性不可达」被时序击穿）。同 id 拒绝保留为纵深防御
   * （assign 无视占用集时兜底），拒绝时零文件变更。
   */
  async addWithId(
    externalOccupied: readonly string[],
    assign: (occupied: ReadonlySet<string>) => ProviderInstance,
  ): Promise<string> {
    return withFileLock(this.filePath, async () => {
      const instances = readForWrite(this.filePath)
      const occupied = new Set<string>([...instances.map(i => i.id), ...externalOccupied])
      const instance = assign(occupied)
      if (instances.some(i => i.id === instance.id)) {
        throw new Error(`provider-instances.json 已存在同 id 实例: ${instance.id}`)
      }
      instances.push(instance)
      writeInternal(this.filePath, { version: 1, instances })
      return instance.id
    })
  }

  /**
   * RMW 更新实例字段（name/baseUrl/apiKey/headers/authHeader/enabled；id/instanceOf
   * 不可变——全链身份键改名即断链，实例化指向改写即链式实例化，均不在更新域——入参
   * 白名单与判型在编排层 provider-instances-service 收口，本方法只接收通过校验的 patch）。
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
