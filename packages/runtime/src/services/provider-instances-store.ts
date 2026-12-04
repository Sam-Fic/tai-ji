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
 * 存量端点字段（2026-12-04 设计修订）：baseUrl / headers / authHeader 三键自修订起移除出
 * 实例面（端点与请求头属 provider 定义层）——读侧「已知但忽略」：不判损坏（含类型错）、
 * 不进解析输出（parseInstances 剥除）；写侧白名单序列化不再输出（writeInternal 同剥除），
 * 存量键随下次实例重写自然消失。models override 条目为模型选择（id / enabled），条目上的
 * baseUrl 键同样剥除。pi 侧实例桥同一剥除（字面量镜像）。
 *
 * 宽容读：缺字段 = 默认值（enabled 缺省 true 等）、未知字段忽略（读写两侧保留原条目
 * 未知键——只增不改演进，写回不丢用户手工字段）。类型错不在宽容范围：类型错的条目放行到
 * 消费方会被误读（enabled:"false" 视同启用），按损坏处理。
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
import {
  AGGREGATION_PROVIDER_ID,
  type ProviderInstance,
  type ProviderInstancesCorruption,
  type ProviderInstancesFile,
} from '@taiji/shared'
import type { CredentialWriter } from './auth/auth-storage.js'
import { withFileLockAsync } from '../utils/file-lock.js'
import { errorWithCode } from '../utils/errors.js'

/**
 * 「id 已被 provider 实例占用」的错误码（通用写通道守卫，开关表 R8/R9）：ConfigService 入口
 * 快检与 store 锁内裁决两处判定共用一个码与一段文案——前端 / 导入链按码分派，文案只写一份。
 */
export const INSTANCE_ID_OCCUPIED = 'instance_id_occupied'

/** 通用写通道撞实例 id 的拒绝错误（code = INSTANCE_ID_OCCUPIED；文案指向恢复动作）。 */
export function instanceIdOccupiedError(providerId: string): ReturnType<typeof errorWithCode> {
  return errorWithCode(
    `provider id "${providerId}" 已被 provider 实例占用：通用 provider 写入会往 auth.json / models.json 写同 id 条目，`
      + '遮蔽实例凭据（显示 ≠ 生效）。请编辑该实例行（名称 / API Key），或先删除该实例',
    INSTANCE_ID_OCCUPIED,
  )
}

/**
 * 实例文件降级态（损坏 / 不可读）下的拒写错误——通用写通道的入口快检、锁内裁决与本 store 自身
 * 的写路径共用一份文案（路径 + 原因 + 恢复指引）。为什么通用写通道也拒绝：读不出完整的实例
 * 清单就证明不了「该 id 未被实例占用」，按空实例集放行后通用凭据落盘，文件修复那一刻同 id
 * 实例重新可见即被遮蔽——安全依据读取失败不得降级成空值。corruption = 设置页损坏提示的同一
 * 份定位信息；调用方只有布尔降级态时传 null，用通用原因与恢复指引。
 */
export function instanceStoreDegradedError(corruption: ProviderInstancesCorruption | null): Error {
  const state = corruption?.kind === 'unreadable' ? '不可读' : '损坏'
  const reason = corruption?.reason ?? '内容不是合法的实例文件，或路径不可读'
  const recovery = corruption?.recovery ?? `${CORRUPT_FILE_RECOVERY}；路径不可读时：${READ_ERROR_RECOVERY}`
  return new Error(`provider-instances.json ${state}，拒绝写入（${reason}；原文件原位保留。恢复：${recovery}）: ${corruption?.path ?? 'provider-instances.json'}`)
}

/**
 * 通用 provider 写通道的占用守卫包装（单对象，组合根构造一次后交给全部 auth.json 写消费方：
 * setProvider 的 apiKey 保存 / provider 导入 / legacy 迁移 / OAuth 登录）：saveCredential 落盘前
 * 在实例文件写锁内裁决 id 是否已被实例占用（runIfIdNotInstance）——占用或实例文件降级即拒绝、
 * 零落盘。为什么守卫在写通道上而不在各消费方：消费方有五个、守卫点只能有一个，少包一处就
 * 留一条绕过占用裁决的 auth.json 写入口（OAuth 完成直写 authStorage.set 即先例）。
 */
export function guardCredentialWriter(
  // 守卫只依赖占用裁决能力、不处理实例数据，按能力结构化定型：Pick<ProviderInstancesStore>
  // 会让 pi-files-clean 阴性扫描按「签名提及实例类型」证据把本函数判成实例处理单元，进而把
  // 下面的 saveCredential 转调误报为「实例单元内调写入入口」。组合根传入真实 store，结构兼容。
  store: { runIfIdNotInstance<T>(providerId: string, write: () => Promise<T>): Promise<T> },
  writer: CredentialWriter,
): CredentialWriter {
  return {
    saveCredential: (providerId, credential) =>
      store.runIfIdNotInstance(providerId, () => writer.saveCredential(providerId, credential)),
  }
}

/**
 * 通用 provider 写通道的在途登记（进程内，模块级）：ConfigService.setProvider 自入口起、到整次
 * 保存结束止，目标 id 在此登记；创建实例的占用判定把在途 id 并入占用集——通用保存进行中到达
 * 的创建顺延到下一序号。为什么需要登记：一次保存跨多个 await（凭据 / providers.json /
 * models.json 依次落盘），models.json 条目落盘之前实例清单、auth.json、models.json 三源都
 * 看不到这次写入，创建会在保存的中途插入并占用同一个 id，随后落盘的 models.json 条目遮蔽它。
 * 反向次序（创建先落）由各落盘点的锁内裁决拒绝。引用计数：同 id 的并发保存各自登记、各自释放。
 */
const inflightGenericProviderWrites = new Map<string, number>()

/** 以「通用 provider 写通道在途」身份执行 write：登记先于一切 await，finally 释放（成功 / 失败同）。 */
export async function runAsGenericProviderWrite<T>(providerId: string, write: () => Promise<T>): Promise<T> {
  inflightGenericProviderWrites.set(providerId, (inflightGenericProviderWrites.get(providerId) ?? 0) + 1)
  try {
    return await write()
  } finally {
    const remaining = (inflightGenericProviderWrites.get(providerId) ?? 1) - 1
    if (remaining <= 0) inflightGenericProviderWrites.delete(providerId)
    else inflightGenericProviderWrites.set(providerId, remaining)
  }
}

/** 通用 provider 写通道在途的 id（创建实例占用判定的进程内来源）。 */
export function genericProviderWritesInflight(): string[] {
  return [...inflightGenericProviderWrites.keys()]
}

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

/** UTF-8 BOM 的码点：文件开头的 BOM 在解析前剥除（见 parseInstances）。 */
const BYTE_ORDER_MARK = 0xFEFF

/** 可选字段的声明类型：缺字段 = 默认值；字段出现则必须是声明类型（null 不算缺省）。 */
const OPTIONAL_FIELD_TYPES: ReadonlyArray<readonly [field: string, expected: string]> = [
  ['name', 'string'],
  ['apiKey', 'string'],
  ['enabled', 'boolean'],
]

/**
 * 存量端点字段的剥除清单（2026-12-04 设计修订，语义见文件头「存量端点字段」段）：
 * 实例条目上的这三个键已知但忽略——读侧剥除不判损坏，写侧不再输出。
 */
const LEGACY_ENDPOINT_FIELDS: readonly string[] = ['baseUrl', 'headers', 'authHeader']

/**
 * 剥除单条实例上的存量端点键（就地改写；调用方传入的都是本次解析 / 构造的新鲜对象，
 * 无共享别名）。models override 条目为模型选择（id / enabled），条目上的 baseUrl 键
 * 同样剥除（非对象条目不动——形态归 describeInstanceShapeProblem / 桥侧守卫管）。
 */
function stripLegacyEndpointFields(entry: ProviderInstance): ProviderInstance {
  const record = entry as unknown as Record<string, unknown>
  for (const field of LEGACY_ENDPOINT_FIELDS) delete record[field]
  if (Array.isArray(entry.models)) {
    for (const model of entry.models) {
      if (isRecordObject(model)) delete model.baseUrl
    }
  }
  return entry
}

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
 * 构造。返回删除数。holdsSecret = 该文件家族的 tmp 是否含明文凭据（实例文件 = 是，删除
 * 中断登记 = 否）——只决定告警文案，回收判定同一套。
 */
function sweepStaleTmpFiles(filePath: string, holdsSecret: boolean = true): number {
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
      console.warn(`[provider-instances-store] 残留 tmp 回收失败（${holdsSecret ? '该文件含未提交的明文凭据，请手动删除' : '该文件不含凭据，可手动删除'}）: ${tmpPath}`, error instanceof Error ? error.message : error)
    }
  }
  if (removed > 0) {
    console.warn(`[provider-instances-store] 已回收 ${removed} 个写中途崩溃残留的 tmp 文件（${holdsSecret ? '含未提交的明文凭据；实例清单未受影响' : '删除中断登记的残留，不含凭据'}）: ${dir}`)
  }
  return removed
}

/**
 * 删除中断的持久登记（provider-instances 设计「删除中断」）——「恢复记录」旁挂文件：路径 =
 * 实例文件路径 + DELETE_PENDING_SUFFIX（与实例文件同目录，不另立路径公式）。记的是
 * 「哪些实例的删除链还欠着清理步」：被删实例 id、首实例标记、首删在 ① 之前预读的 default
 * （续删步骤 ⑥ 的判定基准）。不记凭据、不记实例字段——它不是实例文件的副本。
 *
 * 为什么落盘：删除链 ①（删记录）已落盘而其后清理步抛错 = 删除中断，残留（auth.json 条目 /
 * extras / 白名单 pattern / scopedModels / 未重选的 default）只能靠再跑一次清理步收回。
 * 进程内登记随进程退出丢失：用户收到错误后重启应用，残留就永久化了。下次启动扫描本文件
 * 逐条续删，续删完成即清除该条；全部清除即删除本文件。它不是墓碑——登记只在清理步欠着
 * 期间存在，不妨碍同 id 在续删完成后被复用。
 *
 * 登记先于 ① 写就：① 的提交（原子写 rename）到登记落盘之间进程退出，记录已删而内存与恢复
 * 记录都没有登记，残留同样永久化——登记放在 ① 之后封不住这条窗口。代价是盘上可能留下一条
 * ① 未提交的登记（① 失败，或其间的进程退出）：启动扫描按「实例记录仍在」识别并撤回。
 *
 * 读写约定：同步读-改-写、不加锁——三步之间没有 await，单进程内两次登记不可能交叠
 * （runtime 是实例文件及其旁挂文件的唯一写方且单实例）。写走同一套原子写（writeFileAtomic），
 * tmp 家族的崩溃残留在构造期回收（sweepStaleTmpFiles，与实例文件同一时点）。
 *
 * 读侧宽容：文件缺失 = 无登记；不可读（非常规文件 / 读报错）或损坏（非法 JSON / 形态不符）
 * = 按无登记处理并告警——此时已中断的删除无法自动续删，恢复动作写在告警里。
 */
export interface InterruptedDeleteRecord {
  /** 被删实例 id（清理步按它寻址）。 */
  id: string
  /** 首实例（id = base id 形态）：续删走 removeProviderByKind catalog 分支，与首删同一分支。 */
  firstInstance: boolean
  /** 首删在 ① 之前预读的 default（续删步骤 ⑥ 的判定基准）；首删时无 default = null。 */
  oldDefault: { provider: string; modelId: string } | null
}

/** 删除中断登记文件的后缀（接在实例文件路径之后，与锁目录 `<file>.lock` 同一种派生）。 */
const DELETE_PENDING_SUFFIX = '.delete-pending.json'

/** 恢复记录的文件形态版本（恒写 1、读侧不解读，与实例文件 version 同约定）。 */
const DELETE_PENDING_VERSION = 1

function deletePendingPath(instancesPath: string): string {
  return `${instancesPath}${DELETE_PENDING_SUFFIX}`
}

function describeDeletePendingProblem(entry: unknown): string | null {
  if (!isRecordObject(entry) || !isWellFormedInstanceId(entry.id)) return 'expect { id, firstInstance, oldDefault } with a well-formed id'
  if (typeof entry.firstInstance !== 'boolean') return 'firstInstance must be a boolean'
  const oldDefault = entry.oldDefault
  if (oldDefault === null) return null
  if (
    !isRecordObject(oldDefault)
    || typeof oldDefault.provider !== 'string' || oldDefault.provider === ''
    || typeof oldDefault.modelId !== 'string' || oldDefault.modelId === ''
  ) {
    return 'oldDefault must be null or { provider, modelId } of non-empty strings'
  }
  return null
}

/** 解析恢复记录（判据清单见 InterruptedDeleteRecord 注释）：任一条目不符 = 整份按无登记处理。 */
function parseDeletePending(raw: string, path: string): InterruptedDeleteRecord[] {
  const giveUp = (reason: string): InterruptedDeleteRecord[] => {
    console.warn(`[provider-instances-store] 删除中断登记损坏（${reason}），按无登记处理——已中断的删除不会自动续删。恢复：按删除当时报错的实例 id 手动清理其残留（auth.json 同 id 条目 / extras / 白名单 pattern），再删除本文件: ${path}`)
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    return giveUp(`非法 JSON: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
  if (!isRecordObject(parsed) || !Array.isArray(parsed.deletes)) return giveUp('top-level shape (expect { version, deletes: [] })')
  const seenIds = new Set<string>()
  const records: InterruptedDeleteRecord[] = []
  for (const [index, entry] of parsed.deletes.entries()) {
    const problem = describeDeletePendingProblem(entry)
    if (problem !== null) return giveUp(`deletes[${index}] ${problem}`)
    const record = entry as unknown as InterruptedDeleteRecord
    if (seenIds.has(record.id)) return giveUp(`deletes[${index}].id duplicates "${record.id}"`)
    seenIds.add(record.id)
    records.push({ id: record.id, firstInstance: record.firstInstance, oldDefault: record.oldDefault })
  }
  return records
}

/**
 * 读恢复记录（同步、不持锁）。读前先判常规文件（理由同 readInstancesFile：FIFO 的同步读
 * 会挂起整个 runtime 进程）；读不到与读到的不是合法内容同一处置 = 无登记 + 告警。
 */
function readDeletePending(path: string): InterruptedDeleteRecord[] {
  let raw: string
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat === undefined) return []
    if (!stat.isFile()) {
      console.warn(`[provider-instances-store] 删除中断登记不可读（路径是非常规文件（${describeFileKind(stat)}）），按无登记处理——已中断的删除不会自动续删。恢复：移除该路径上的${describeFileKind(stat)}后重启应用: ${path}`)
      return []
    }
    raw = readFileSync(path, 'utf-8')
  } catch (error) {
    console.warn(`[provider-instances-store] 删除中断登记不可读（读取失败（${describeReadError(error)}）），按无登记处理——已中断的删除不会自动续删。恢复：${READ_ERROR_RECOVERY}: ${path}`)
    return []
  }
  return parseDeletePending(raw, path)
}

/**
 * 写恢复记录（同步、原子写；失败上抛，处置归两个调用点）。空集 = 删除文件（无中断删除时
 * 不留空壳，对齐 remove 的「无内容不产生文件」语义）。
 */
function persistDeletePending(path: string, records: InterruptedDeleteRecord[]): void {
  if (records.length === 0) {
    try {
      unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return
  }
  const dir = dirname(path)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileAtomic(path, JSON.stringify({ version: DELETE_PENDING_VERSION, deletes: records }, null, JSON_INDENT))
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
 * 可选字段缺失走宽容读默认值，未知字段忽略——均不构成损坏；存量端点三键（含类型错）
 * 同样不判损坏，交 stripLegacyEndpointFields 剥除。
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
  return null
}

/** 损坏 warn + 定位信息的收口（读侧降级语义单点，不隔离不清空）。reason 只含定位信息，不含条目值。
 * 返回的定位信息随读结果带出（设置页损坏提示的数据源），与告警同一次判定——两处不会各说各话。 */
function warnCorrupt(filePath: string, reason: string): InstancesReadProblem {
  console.warn(`[provider-instances-store] provider-instances.json 损坏（schema 不符: ${reason}），按无实例处理（fail-visible：文件原位保留待用户修复）: ${filePath}`)
  return { kind: 'corrupt', reason: `schema 不符（${reason}）`, recovery: CORRUPT_FILE_RECOVERY }
}

/**
 * 解析 + 形态判定单点（读写两路分叉共用判据）：非法 JSON / schema 不符（判据清单见文件头，
 * 含实例 id 重复——R2 唯一性被手工编辑破坏）→ { instances: [], corrupted: true }（原文件
 * 字节不动）；合法 → 宽容读实例集。
 * 开头的 BOM 不算损坏：编辑器保存 UTF-8 时写入 BOM 是常见默认（Windows 记事本等），用户
 * 打开文件看到的是一份好 JSON，按损坏报会让人无从修起。读侧剥除，文件字节不动（下一次经
 * store 写入的文件不带 BOM）。pi 侧实例桥读同一文件，同样剥除——两侧判定不分叉。
 */
function parseInstances(raw: string, filePath: string): InstancesRead {
  const text = raw.charCodeAt(0) === BYTE_ORDER_MARK ? raw.slice(1) : raw
  let parsed: unknown
  try {
    parsed = text.trim() === '' ? EMPTY_FILE : JSON.parse(text)
  } catch (cause) {
    // JSON.parse 的语法错误消息只含位置，不含原文
    const detail = cause instanceof Error ? cause.message : String(cause)
    console.warn(`[provider-instances-store] provider-instances.json 损坏（非法 JSON），按无实例处理（fail-visible：文件原位保留待用户修复）: ${filePath}`, detail)
    return { instances: [], problem: { kind: 'corrupt', reason: `非法 JSON（${detail}）`, recovery: CORRUPT_FILE_RECOVERY }, corrupted: true }
  }
  // 顶层形态：object 非 array；instances 缺失 = 空数组宽容（缺字段 = 默认值）；
  // instances 存在但非数组 = schema 不符；任一条目不符 = schema 不符。
  if (!isRecordObject(parsed)) {
    const problem = warnCorrupt(filePath, 'top-level shape (expect { version, instances: [] })')
    return { instances: [], problem, corrupted: true }
  }
  const file = parsed as { instances?: unknown }
  const instances = file.instances ?? []
  if (!Array.isArray(instances)) {
    const problem = warnCorrupt(filePath, 'instances must be an array')
    return { instances: [], problem, corrupted: true }
  }
  for (const [index, entry] of instances.entries()) {
    const problem = describeInstanceShapeProblem(entry)
    if (problem !== null) {
      return { instances: [], problem: warnCorrupt(filePath, `instances[${index}] ${problem}`), corrupted: true }
    }
  }
  // 存量端点三键读侧剥除（2026-12-04 设计修订）：已知但忽略——不判损坏、不进解析输出，
  // RMW 写回的条目随之不再携带（存量键随下次实例重写自然消失）。逐条就地改写，
  // parsed 对象是本次解析的新鲜产物，无共享别名。
  for (const entry of instances) stripLegacyEndpointFields(entry as ProviderInstance)
  // 实例 id 全局互异（R2 唯一性）：正常路径由 add 拒重保证，手工编辑出的重复 id 属
  // schema 不符——按损坏 fail-visible（R6），不静默取其一。R3 的同 id 撞名合成只覆盖
  // 「实例 vs models.json」跨文件双定义（那是 pi 注册层既定优先级），不是文件内自相矛盾。
  // 走到这里 id 已逐条通过字符集判定，原因里内插 id 不会把控制字符带进日志。
  const seenIds = new Set<string>()
  for (const [index, entry] of (instances as ProviderInstance[]).entries()) {
    if (seenIds.has(entry.id)) {
      return { instances: [], problem: warnCorrupt(filePath, `instances[${index}].id duplicates "${entry.id}" (ids must be globally unique)`), corrupted: true }
    }
    seenIds.add(entry.id)
  }
  return { instances: instances as ProviderInstance[], corrupted: false }
}

/**
 * 读侧降级态的定位信息（进降级告警、拒写错误与设置页损坏提示；不含文件内容）。形状取自
 * 协议帧字段 ProviderInstancesCorruption 去掉路径——corruptionSync 补上路径即为帧字段。
 * kind 区分两类降级：corrupt = 读到了内容但不是合法实例文件；unreadable = 路读不了
 * （非常规文件 / 读报错）。两类对用户是同一件事（实例不可见），恢复动作不同（改内容 vs
 * 改路径 / 权限），拒写错误的措辞也不同。
 */
type InstancesReadProblem = Pick<ProviderInstancesCorruption, 'kind' | 'reason' | 'recovery'>

/** 一次同步读的结果：problem 仅在降级态出现（此时 instances 恒空、corrupted 恒真）。 */
interface InstancesRead {
  instances: ProviderInstance[]
  corrupted: boolean
  problem?: InstancesReadProblem
}

const ABSENT_READ: InstancesRead = { instances: [], corrupted: false }

/** 读错误的通用恢复指引（权限 / 目录占位等读报错共用）。 */
const READ_ERROR_RECOVERY = '请确认该路径是当前用户可读的普通文件（权限 0600）；修复后无需重启，设置页重新打开即恢复'

/** 文件内容损坏的恢复指引（非法 JSON / schema 不符共用）。 */
const CORRUPT_FILE_RECOVERY = '修正该文件的内容（或删除该文件后重新添加实例）；修复后无需重启，设置页重新打开即恢复，新会话按修复后的内容加载'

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
    problem: { kind: 'unreadable', reason, recovery },
  }
}

/**
 * 非常规文件的降级（FIFO / 目录 / socket / 设备 / symlink）：对其同步读取要么挂起要么
 * 报错，读前即拒——FIFO 挂起的是整个 runtime 主进程，事后无法恢复。
 */
function nonRegularFileRead(filePath: string, stat: Stats): InstancesRead {
  const kind = describeFileKind(stat)
  return unreadableRead(filePath, `路径是非常规文件（${kind}），同步读取会阻塞进程`, `请移除该路径上的${kind}，恢复为普通文件；修复后无需重启，设置页重新打开即恢复`)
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
    console.warn(`[provider-instances-store] provider-instances.json ${wide}且收紧失败（${describeReadError(error)}）。恢复：对该文件执行 chmod 600（读侧每次读盘重新判定，无需重启）: ${filePath}`)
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

/** 原子写（唯一名 tmp + fsync + rename）+ 确保父目录。恒写 version: 1；序列化白名单
 * 不含存量端点三键（stripLegacyEndpointFields 兜底剥除——正常路径入参已由读侧剥除）。 */
function writeInternal(filePath: string, file: ProviderInstancesFile): void {
  const dir = dirname(filePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const instances = file.instances.map(stripLegacyEndpointFields)
  writeFileAtomic(filePath, JSON.stringify({ ...file, instances, version: 1 }, null, JSON_INDENT))
}

/**
 * 写路径锁内重读（RMW）。与读路径共用 readInstancesFile 的判定：不可读（非常规文件 /
 * 读报错）与损坏都抛错，错误带路径 + 原因 + 恢复指引。为什么抛而不降级：读侧的空列表
 * 只是「看不见」，写侧若基于它写回，会覆盖坏文件中仍可恢复的用户凭据，或把非常规
 * 路径整个替换掉（auth-storage degradeOnCorrupt 分叉同语义）。
 */
function readForWrite(filePath: string): ProviderInstance[] {
  const read = readInstancesFile(filePath)
  if (read.corrupted) {
    const problem = read.problem ?? { kind: 'corrupt' as const, reason: '内容不是合法的实例文件', recovery: '修复后重试' }
    throw instanceStoreDegradedError({ path: filePath, ...problem })
  }
  return read.instances
}

/** provider-instances.json 的唯一读写者。所有写入必须经实例方法（RMW 锁内）。 */
export class ProviderInstancesStore {
  constructor(private readonly filePath: string) {
    // 构造 = 本文件唯一写方的启动钩子：先回收上一进程写中途崩溃残留的 tmp，再对外提供读写。
    // 两个原子写文件各回收自己的 tmp 家族：实例文件（含明文凭据）与删除中断登记（不含凭据）
    sweepStaleTmpFiles(filePath)
    sweepStaleTmpFiles(deletePendingPath(filePath), false)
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
   * 同步查降级态的定位信息（设置页损坏提示的数据源；无状态纯查询，每次读盘重判）：路径 +
   * 原因 + 恢复指引，正常态 = null。与 isCorruptedSync 是同一次判定的两个投影——提示只在
   * 降级态出现，定位到的判定与同一时刻的降级告警同源（warnCorrupt / unreadableRead 同一收口）。
   * 原因只含定位信息（条目下标 + 字段名 + 判定，或 OS 错误码），不含条目值——文件含明文
   * api key，提示文本会进设置页 DOM。
   */
  corruptionSync(): ProviderInstancesCorruption | null {
    const problem = readInstancesFile(this.filePath).problem
    return problem === undefined ? null : { path: this.filePath, ...problem }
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
   * externalOccupied——实例文件之外的两只读源（auth.json keys / models.json keys）的读法，
   * 同样在锁内取值。assign 在锁内按占用集生成带最终 id 的实例，返回实际落盘的 id。
   * 为什么占用判定必须在锁内：判定在锁外、落盘在锁内时，同一内置 provider 的两次添加
   * 交叠会各自判出同一个 id——后到者以「已存在同 id 实例」被拒，而不是顺延到下一序号
   * （R2「自动判定生成使撞名结构性不可达」被时序击穿）。
   * 为什么外部源也在锁内读：占用是跨文件的身份预留。通用写通道（setProvider / 导入）往
   * auth.json 写同 id 条目之前同样要进这把锁（runIfIdNotInstance）；外部源若在锁外读，
   * 「通用写入已落 auth.json → 创建才进锁」的次序下创建拿到的是旧快照，仍判 base id 未占用
   * ——两个文件各留一条同 id 记录，auth.json 那条遮蔽实例凭据。同 id 拒绝保留为纵深防御
   * （assign 无视占用集时兜底），拒绝时零文件变更。
   */
  async addWithId(
    externalOccupied: () => Iterable<string>,
    assign: (occupied: ReadonlySet<string>) => ProviderInstance,
  ): Promise<string> {
    return withFileLock(this.filePath, async () => {
      const instances = readForWrite(this.filePath)
      const occupied = new Set<string>([...instances.map(i => i.id), ...externalOccupied()])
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
   * 通用写通道的占用裁决（开关表 R8「占用是双向的」的落盘点）：实例文件写锁内重读实例
   * 清单，id 已被实例占用 → 抛 instance_id_occupied（零落盘）；未占用 → 在同一临界区内
   * 执行 write（调用方的 auth.json / models.json 写入）。消费方 = guardCredentialWriter 包装
   * 的凭据写通道与 setProvider 的 models.json 落盘点；调用方在途期间目标 id 另经
   * runAsGenericProviderWrite 登记，创建实例据此顺延。
   * 为什么占着实例文件锁写 auth.json：实例清单与 auth.json 的写方各自只在文件锁内看自己
   * 那一份，入口处的一次快检与随后的落盘之间另一方的创建可以插入（首实例 id = base id：
   * 通用保存通过了快检，实例创建同时落盘，auth.json 条目随后写入并遮蔽实例凭据）。两边的
   * 「读对方 + 写自己」同在一把锁内后，两种先后次序各只有一个结局——通用写入先落：创建在
   * 锁内（addWithId）读到 auth.json 占用、顺延到下一序号；创建先落：通用写入在这里被拒。
   * 锁内读的是写路径同一份判定（readForWrite）：损坏 / 不可读一律拒绝，不按空实例集放行——空集
   * 证明不了 id 未被占用，放行后落盘的通用凭据在文件修复那一刻遮蔽同 id 实例（文案见
   * instanceStoreDegradedError）。加锁不物化实例文件（无实例文件时不产生文件，同 remove）。
   * write 内不得再碰实例文件——锁不可重入（嵌套取锁 ELOCKED）；auth.json 自身的文件锁在
   * write 内获取，锁序恒为「实例文件 → auth.json」，反向嵌套的路径不存在。
   */
  async runIfIdNotInstance<T>(providerId: string, write: () => Promise<T>): Promise<T> {
    return withFileLockAsync(
      this.filePath,
      { ensure: () => {}, logTag: 'provider-instances-store' },
      async () => {
        if (readForWrite(this.filePath).some(instance => instance.id === providerId)) {
          throw instanceIdOccupiedError(providerId)
        }
        return write()
      },
    )
  }

  /**
   * RMW 更新实例字段（name/apiKey/enabled；id/instanceOf 不可变——全链身份键改名即断链，
   * 实例化指向改写即链式实例化，均不在更新域——入参白名单与判型在编排层
   * provider-instances-service 收口，本方法只接收通过校验的 patch）。
   * 未知字段保留（只增不改演进）。条目不存在返回 false 不写（幂等）。
   */
  async update(
    id: string,
    patch: Partial<Pick<ProviderInstance, 'name' | 'apiKey' | 'enabled'>>,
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

  /**
   * 读删除中断登记（启动期续删的扫描入口）。无状态查询、每次读盘（ADR-0122 同步查询原则）；
   * 文件缺失 / 不可读 / 损坏均为空数组（不可读与损坏带告警，见 readDeletePending）。
   */
  listInterruptedDeletes(): InterruptedDeleteRecord[] {
    return readDeletePending(deletePendingPath(this.filePath))
  }

  /**
   * 登记一条删除中断（同 id 覆盖）。落盘失败上抛：登记先于删除链步骤 ① 写就（步骤 ① 的提交
   * 与登记写就之间的崩溃窗口由这个次序封住），登记写不下就没有「中断后可续删」的凭据，删除
   * 不得开始——错误带路径 + 原因 + 恢复指引，此时实例文件零变更。
   */
  recordInterruptedDelete(record: InterruptedDeleteRecord): void {
    const path = deletePendingPath(this.filePath)
    const records = readDeletePending(path).filter(existing => existing.id !== record.id)
    try {
      persistDeletePending(path, [...records, record])
    } catch (error) {
      throw new Error(
        `删除中断登记落盘失败（${describeReadError(error)}），删除未开始。恢复：确认该路径可写后重试删除: ${path}`,
        { cause: error },
      )
    }
  }

  /** 清除一条删除中断登记（续删完成 / 中断态了结）。失败只告警不上抛：登记留在盘上的后果只是下次启动多跑一遍幂等清理。 */
  clearInterruptedDelete(id: string): void {
    const path = deletePendingPath(this.filePath)
    const records = readDeletePending(path).filter(record => record.id !== id)
    try {
      persistDeletePending(path, records)
    } catch (error) {
      // best-effort 降级：清除失败不阻断调用方（续删链 / ① 未提交撤回）——登记留在盘上的
      // 后果只是下次启动多跑一遍幂等清理，不丢不损数据
      console.warn(`[provider-instances-store] 删除中断登记清除失败（${describeReadError(error)}）——登记留在盘上，下次启动会多跑一遍幂等清理: ${path}`)
    }
  }
}
