/**
 * Provider 实例 CRUD 编排 + 删除链单点编排（provider-instances 设计；api.md「命令」节
 * 4 个专用 RPC 的 runtime 侧编排层，删除链清单 = api.md「挂点」节 ①→⑧）。
 *
 * 职责边界：
 * - id 判定与生成在 runtime 侧（裁决 D-3：三源占用判定——实例清单 ∪ auth.json keys ∪
 *   models.json providers keys；未占用沿用 base id，已占用生成强制递增序号 `${baseId}-<n>`，
 *   不允许自定义后缀）。三源均为 runtime 读取物，前端不重复判定（UI 只展示返回的实际 id）。
 * - 实例写路径零 pi 文件（R7/R8 构造不变量）：本文件对 models.json / auth.json 只有
 *   「删除链清理」与「白名单 pattern 维护」两类既有按 id 机制调用，不落盘实例条目。
 * - 删除链单点编排（R9）：复用既有按 id 机制（不自建第二份删除逻辑）——auth.json 清理
 *   （cleanAuthCredential）、extras + quota 副产物（cleanDeleteTail）、defaultModel 显式重选
 *   （pickEnabledDefaultModel）全部 import 自 provider-config-helper 同源单点；首实例
 *   （id = base id）删除直接走 removeProviderByKind catalog 分支（api.md 步骤 ② 例外行：
 *   与 UI 实际删除通道完全同构，清该 id 全部用户侧状态）。
 * - 删除中断可续删：删除链 ① 删记录之前先写中断登记（进程内 + 恢复记录，落盘失败则删除
 *   不开始）；① 落盘后清理步抛错 = 中断态保留，同 id 的删除请求重试即从 ② 续删（各步按 id
 *   幂等），中断期间该 id 仍视为删除在途。
 * - 默认模型收敛：停用 / 删除的实例是 default 承载者时显式重选并写回 settings.json
 *   （reselectDefault，候选含启用的兄弟实例）——不依赖 getDefaultModel 的惰性 auto-fix，
 *   那条链不认识实例的启停，重选结果也不落盘。
 * - zcode 镜像重同步（步骤 ⑦）与列表广播（步骤 ⑧）在 transport handler 层收尾
 *   （mirrorAfterMutation / broadcastProviderList——与 setProvider/deleteProvider 同型），
 *   本编排层返回结果不含这两步。
 *
 * 失败语义：结构化拒绝（返回判别结构，不抛错——handler 据此 sendError 透传拒绝原因，
 * 拒绝时零文件变更，R2/R10/R12「拒绝不落盘」）；落盘路径异常上抛（server 全局 catch
 * error envelope，fail-visible）。入参校验（白名单 / 判型 / 取值上界）在本层收口：协议
 * payload 的类型是编译期约束，运行时不可见——renderer 之外的客户端（远程互连 / 脚本）
 * 直达 RPC 时，类型错的值原样落盘后会在读侧与 pi 注册期抛错（R4/R6「base 正常」被击穿）。
 */
import { AGGREGATION_PROVIDER_ID, type ProviderId, type ProviderInstance } from '@taiji/shared'
import type { IConfigStore } from './ports/config.js'
import type { IProviderCredentialResolver } from './ports/provider-credential-resolver.js'
import { isCatalogProvider, isCommandCredentialValue } from './provider-catalog.js'
import {
  INSTANCE_ID_OCCUPIED,
  genericProviderWritesInflight,
  isWellFormedInstanceId,
  type InterruptedDeleteRecord,
} from './provider-instances-store.js'
import {
  cleanAuthCredential,
  cleanDeleteTail,
  pickEnabledDefaultModel,
  removeProviderByKind as removeProviderByKindImpl,
  type AuthStorageAccessors,
  type ProviderExtrasServiceDeps,
  type QuotaStateCleaner,
} from './provider-config-helper.js'
import builtinData from '../generated/builtin-providers.json'

/** 实例编排拒绝码（handler 经 sendError 透传；词表收在本文件 = 约定落代码单源）。 */
export type ProviderInstanceErrorCode =
  | 'instance_base_unknown'
  | 'instance_oauth_unsupported'
  | 'instance_api_key_invalid'
  | 'instance_id_reserved'
  | 'instance_not_found'
  | 'instance_field_invalid'

/** 实例编排判别结果：ok = 成功（id = 实际生效 id）；拒绝 = 结构化原因（零文件变更）。 */
export type ProviderInstanceResult =
  | { ok: true; id: string }
  | { ok: false; code: ProviderInstanceErrorCode; reason: string }

/** 默认模型重选结果（default 承载被停用 / 被删实例时才有；透传 handler 广播 config.defaults）。 */
export type InstanceDefaultReselection = { provider: ProviderId; modelId: string }

/** setEnabled 的返回：成功时附带显式重选结果（无重选则不带该键）。 */
export type SetProviderInstanceEnabledResult =
  | ({ ok: true; id: string } & { newDefault?: InstanceDefaultReselection })
  | Extract<ProviderInstanceResult, { ok: false }>

/**
 * 通用 provider 写通道拒收实例 id 的错误码（ConfigService.setProvider 入口快检与
 * store.runIfIdNotInstance 锁内裁决共用）。定义与文案在 store（占用判定的归属层），
 * 此处 re-export 保持既有 import 路径。
 */
export { INSTANCE_ID_OCCUPIED }

/** 创建入参（协议 payload 直传；无 id 入参——id 由 runtime 生成，已裁决不允许自定义后缀）。 */
export interface CreateProviderInstanceInput { // oe-exempt:20261202:framework:函数式编排层的入参形状类型（纯函数依赖注入先例 = provider-config-helper SetProviderInput 形态），非待扩展抽象
  instanceOf: ProviderId
  apiKey?: string
  name?: string
}

/** 更新入参（id/instanceOf 不可变——全链身份键与实例化指向，均不在更新域）。 */
export interface UpdateProviderInstanceInput { // oe-exempt:20261202:framework:同上——编排入参形状类型，非待扩展抽象
  name?: string
  apiKey?: string
}

/**
 * 实例载荷字段（create / update 共有的可携带字段）：白名单与取值判定的键集。
 * baseUrl / headers / authHeader 曾是载荷字段，2026-12-04 设计修订移除（端点与请求头属
 * provider 定义层，实例差异 = 凭据 key / 实例 id / 模型启停）——携带即拒绝（instance_field_invalid）。
 */
const INSTANCE_PAYLOAD_FIELDS = ['name', 'apiKey'] as const
type InstancePayloadField = (typeof INSTANCE_PAYLOAD_FIELDS)[number]

/** create 入参白名单：instanceOf + 载荷字段。协议外键（id / baseUrl / headers / authHeader / models / enabled / 任意自定义键）拒绝，不静默丢弃。 */
const CREATE_INPUT_FIELDS: readonly string[] = ['instanceOf', ...INSTANCE_PAYLOAD_FIELDS]
/** update 入参白名单：id / instanceOf 不可变（全链身份键与实例化指向），enabled 走 setEnabled 专用 RPC，models 一期添加流不产生。 */
const UPDATE_INPUT_FIELDS: readonly string[] = INSTANCE_PAYLOAD_FIELDS

/**
 * 实例字段上界：超限即拒绝、不截断——截断会让凭据静默变成另一个值。
 * 数量级取「合法用例远离上界、滥用（MB 级 payload）明确越界」：name 随每次
 * config.providers 帧下发（provider 变更即广播），上界最紧；apiKey 按网关
 * token / JWT 形态留余量。
 */
export const INSTANCE_FIELD_LIMITS = {
  nameMaxLength: 200,
  apiKeyMaxLength: 4096,
} as const

/** 控制字符（C0 与 DEL）：入参字符串含控制字符即拒绝——落盘后会进日志、HTTP 头与行式文本。 */
const CONTROL_CHARACTERS_RE = /[\u0000-\u001F\u007F]/

/** 拒绝原因里回显协议外键名的长度上界（键名是调用方内容，回显须经 JSON 转义且限长）。 */
const UNKNOWN_KEY_ECHO_MAX_LENGTH = 80

/** 依赖注入（结构类型最小能力面，测试桩零依赖；生产组合根注入同一批单例）。configStore 用全量 IConfigStore——首实例删除链直接复用 removeProviderByKind（入参契约）。 */
export interface ProviderInstancesServiceDeps { // oe-exempt:20261202:framework:纯函数编排层的依赖注入形状（最小能力面结构类型，测试桩零依赖），非待扩展抽象
  store: {
    listSync(): ProviderInstance[]
    getSync(id: string): ProviderInstance | undefined
    add(instance: ProviderInstance): Promise<void>
    /**
     * id 在锁内判定的落盘（创建编排用）。入参是实例文件之外两只读源（auth.json keys /
     * models.json keys）的读法——取值发生在锁内，与通用写通道的占用裁决（runIfIdNotInstance）
     * 互斥；占用集 = 锁内实例 id ∪ 读法的返回值。
     */
    addWithId(
      externalOccupied: () => Iterable<string>,
      assign: (occupied: ReadonlySet<string>) => ProviderInstance,
    ): Promise<string>
    update(id: string, patch: Partial<Pick<ProviderInstance, 'name' | 'apiKey' | 'enabled' | 'discoveredModels'>>): Promise<boolean>
    remove(id: string): Promise<boolean>
    /**
     * 降级态查询（实例文件损坏 / 不可读）。删除链用它区分「① 未提交」与「① 已提交后抛错」：
     * 降级读把实例清单读成空，证明不了记录已删。缺省 = 不降级（测试桩零依赖）。
     */
    isCorruptedSync?(): boolean
    /**
     * 删除中断登记的持久面（恢复记录，实现在 ProviderInstancesStore；测试桩可省略 = 仅进程内
     * 登记）。listInterruptedDeletes 读全量登记——创建期占用判定与启动期续删的扫描入口；
     * recordInterruptedDelete / clearInterruptedDelete 写穿。record 落盘失败上抛（登记先于
     * 删除链 ① 写就，写不下登记删除不得开始）；clear 失败只告警。
     */
    listInterruptedDeletes?(): InterruptedDeleteRecord[]
    recordInterruptedDelete?(record: InterruptedDeleteRecord): void
    clearInterruptedDelete?(id: string): void
  }
  configStore: IConfigStore
  authStorage?: AuthStorageAccessors
  extrasStore?: ProviderExtrasServiceDeps
  credentialResolver?: IProviderCredentialResolver
  quotaStateCleaner?: QuotaStateCleaner
}

/** base 内置模板查找（generated 快照，provider-config-helper / pi-provider-store 同款先例；实例化成员判定 F4）。 */
function findBuiltinTemplate(baseId: string): { id: string; name?: string; authMode?: string } | undefined {
  const providers = (builtinData as { providers?: unknown }).providers
  if (!Array.isArray(providers)) return undefined
  for (const entry of providers) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as { id?: unknown; name?: unknown; authMode?: unknown }
    if (record.id === baseId) return record as { id: string; name?: string; authMode?: string }
  }
  return undefined
}

/**
 * 实例凭据形态校验（R12 + C1-7）：只收明文与 $ENV 模板二元形态。
 * - 空串 / 纯空白串拒绝：那不是凭据。落盘后读侧按「有 apiKey 字段」判已配置（设置页显示
 *   已连接、pi 拿空白串当 key 发请求），用户以为配置好了。不配置凭据的合法形态是省略
 *   apiKey 字段（无凭据实例合法，C1-3）。update 传空白串是既定的清除手势（删键），不经
 *   本判定；
 * - `!` 前缀（command 形态）拒绝：不向 pi 注入 shell 执行通道（taiji 侧「不执行 shell」
 *   既有红线，provider-credential-resolver RT-7#4 同源）。判定取 provider-catalog 的
 *   isCommandCredentialValue——与读侧（凭据 resolver / listProviders / 默认模型裁定）同一
 *   单点：R12 是注册面不变量，写侧与读侧各写一份就会在文件条目上分叉；
 * - `$$` / `$!` 转义对拒绝（C1-7 建议：保持「明文或 $ENV 模板」二元判定）。
 * 返回 undefined = 合法；返回 string = 结构化拒绝原因。
 */
export function validateInstanceApiKey(apiKey: string): string | undefined {
  if (apiKey.trim() === '') return '实例凭据不能是空串或纯空白——不配置凭据请省略 apiKey 字段'
  if (isCommandCredentialValue(apiKey)) {
    return '实例凭据不支持 ! 前缀（command 形态）——实例凭据只支持明文或 $ENV 模板'
  }
  if (apiKey.includes('$$') || apiKey.includes('$!')) {
    return '实例凭据不支持 $$ / $! 转义对——实例凭据只支持明文或 $ENV 模板'
  }
  return undefined
}

function isPayloadObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 字符串字段判定：类型 → 控制字符 → 长度上界。返回 undefined = 合法；返回 string = 拒绝原因。 */
function describeTextProblem(field: string, value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return `${field} 必须是字符串`
  if (CONTROL_CHARACTERS_RE.test(value)) return `${field} 不能含控制字符`
  if (value.length > maxLength) return `${field} 长度超过上界 ${maxLength}`
  return undefined
}

/** 载荷字段 → 取值判定器。字段声明可选，undefined = 未传，不判。 */
const PAYLOAD_FIELD_PROBLEMS: Record<InstancePayloadField, (value: unknown) => string | undefined> = {
  name: value => describeTextProblem('name', value, INSTANCE_FIELD_LIMITS.nameMaxLength),
  apiKey: value => describeTextProblem('apiKey', value, INSTANCE_FIELD_LIMITS.apiKeyMaxLength),
}

/**
 * create / update 入参的运行时校验单点：白名单（协议外键拒绝）+ 判型 + 取值上界。
 * 返回 undefined = 合法；返回 string = 结构化拒绝原因（instance_field_invalid）。
 */
export function describeInstancePayloadProblem(payload: unknown, allowedFields: readonly string[]): string | undefined {
  if (!isPayloadObject(payload)) return '入参必须是对象'
  for (const key of Object.keys(payload)) {
    if (!allowedFields.includes(key)) {
      return `不支持的入参字段 ${JSON.stringify(key).slice(0, UNKNOWN_KEY_ECHO_MAX_LENGTH)}（允许的字段：${allowedFields.join(' / ')}）`
    }
  }
  for (const field of INSTANCE_PAYLOAD_FIELDS) {
    const value = payload[field]
    if (value === undefined) continue
    const problem = PAYLOAD_FIELD_PROBLEMS[field](value)
    if (problem) return problem
  }
  return undefined
}

/** 占用集的查询面（Set 与「Set ∪ 删除在途 id」视图共用；id 生成只消费 has）。 */
export type OccupiedLookup = Readonly<Pick<Set<string>, 'has'>>

/**
 * D-3 占用判定 + id 生成单点：三源并集（实例清单 ∪ auth.json keys ∪ models.json
 * providers keys）内未占用 → 沿用 base id；已占用 → `${baseId}-<n>` 强制递增序号
 * （n 从 2 起取下一可用值，M3 规则 2 原话形态）。
 */
export function resolveNextInstanceId(baseId: string, occupied: OccupiedLookup): string {
  if (!occupied.has(baseId)) return baseId
  let n = 2
  while (occupied.has(`${baseId}-${n}`)) n++
  return `${baseId}-${n}`
}

/**
 * 删除在途的实例 id（进程内集合；runtime 是实例文件及其旁挂文件的唯一写方）。删除链 ① 删
 * 记录之后到清理完成之间有多个 await 窗口，其间到达的同 base 创建若复用被删 id，清理步会
 * 按 id 清掉新实例的白名单 pattern 与 extras。创建期把在途删除的 id 视为已占用——新实例顺延
 * 到下一序号，清理步按旧 id 寻址不再误伤；删除链收尾后该 id 恢复可复用（设计「删实例即删
 * 条目、无墓碑，同 id 可被后续创建复用」）。收尾 = 链尾成功，或 ① 之前失败（记录未删，
 * 删除没有开始）；① 之后清理步抛错是删除中断，登记保留到续删完成（interruptedDeletes）。
 * 上次进程退出前中断的删除不在本集合里（在途窗口不跨进程），由恢复记录承担同一占用——
 * 创建期一并读入（见 createProviderInstance 步骤 ⑥）。
 */
const retiringInstanceIds = new Set<string>()

/** 占用集叠加删除在途 id 的只读视图。interruptedDeleteIds = 恢复记录里的中断登记 id。 */
function withRetiring(occupied: OccupiedLookup, interruptedDeleteIds: readonly string[] = []): OccupiedLookup {
  return {
    has: (candidate: string) => occupied.has(candidate) || retiringInstanceIds.has(candidate) || interruptedDeleteIds.includes(candidate),
  }
}

/**
 * 删除中断态（进程内登记 + 持久登记，runtime 是实例文件及其旁挂文件的唯一写方）：删除链
 * 的中断登记先于 ① 写就，它陈述的是「① 即将提交、其后的清理步欠着」——① 提交之后不论是
 * 清理步抛错（如 providers.json 锁冲突 ELOCKED）还是链尾之前进程被杀，清理步都欠着；① 未
 * 提交（remove 失败、或其间的进程退出）时登记被撤回（runDelete 的撤回分支 / 启动扫描）。
 * 此时实例行已从列表消失，残留（视失败步次：auth.json 条目 / extras / 白名单 pattern /
 * scopedModels / 未重选的 default）只能靠再跑一次清理步收回——再收到同 id 的删除请求时不是
 * 「无此实例」的幂等空回，而是从 ② 起续删：各清理步按 id 寻址且幂等，重跑即补齐。
 * 进程内登记随进程退出丢失：登记同时写穿到恢复记录（store.recordInterruptedDelete，
 * provider-instances-store.ts 的 InterruptedDeleteRecord 注释），下次启动由
 * resumeInterruptedDeletes 扫描续删。实例文件 schema 不动，登记不是墓碑——续删完成即清除。
 */
interface InterruptedDelete {
  /** 首实例（id = base id 形态）：续删走 removeProviderByKind catalog 分支，与首删同一分支。 */
  firstInstance: boolean
  /** 首删在 ① 之前预读的 default（MF-2 时序）：续删的步骤 ⑥ 沿用同一判定基准。 */
  oldDefault: { provider: ProviderId; modelId: string } | null
}

const interruptedDeletes = new Map<string, InterruptedDelete>()

/** 恢复记录里的中断登记 id（创建期占用判定的输入；store 未提供持久面时为空——仅进程内登记）。 */
function listInterruptedDeleteIds(deps: ProviderInstancesServiceDeps): string[] {
  return deps.store.listInterruptedDeletes?.().map(record => record.id) ?? []
}

/**
 * 恢复记录里某条中断登记。只在进程内登记缺失时查：上次进程退出前中断的删除只记在盘上。
 * store 读侧已校验 provider 为非空字符串；ProviderId 是运行时不可见的品牌类型，此处断言。
 */
function readInterruptedDelete(deps: ProviderInstancesServiceDeps, id: string): InterruptedDelete | undefined {
  const record = deps.store.listInterruptedDeletes?.().find(entry => entry.id === id)
  if (record === undefined) return undefined
  return {
    firstInstance: record.firstInstance,
    oldDefault: record.oldDefault === null
      ? null
      : { provider: record.oldDefault.provider as ProviderId, modelId: record.oldDefault.modelId },
  }
}

/**
 * 中断登记写就（恢复记录 + 内存）：先于删除链步骤 ① 调用。恢复记录先落盘且写不下即抛——
 * ① 提交之后才登记，提交与登记之间进程退出就留下一条无登记的已删记录（残留永久化）；
 * 抛出时内存不登记、实例文件零变更。
 */
function markInterruptedDelete(deps: ProviderInstancesServiceDeps, id: string, state: InterruptedDelete): void {
  deps.store.recordInterruptedDelete?.({ id, firstInstance: state.firstInstance, oldDefault: state.oldDefault })
  interruptedDeletes.set(id, state)
}

/**
 * 中断登记清除：续删完成 / 中断态了结 / ① 未提交时撤回先行的登记——内存与恢复记录同清
 *（恢复记录留着会让下次启动多跑一遍已完成的清理，或把一条不成立的登记当成欠着的清理）。
 */
function clearInterruptedDelete(deps: ProviderInstancesServiceDeps, id: string): void {
  interruptedDeletes.delete(id)
  deps.store.clearInterruptedDelete?.(id)
}

/** 删除在途 promise：同 id 的并发删除与并发重试合并到同一次链（两条链并行跑清理步会互撞文件锁）。 */
const deleteInflight = new Map<string, Promise<DeleteProviderInstanceResult>>()

/** 锁内生成结果的复核拒绝载体（把结构化拒绝从 store 的 assign 回调里带出，不落盘）。 */
class InstanceRejected extends Error {
  constructor(
    readonly code: Extract<ProviderInstanceErrorCode, 'instance_id_reserved' | 'instance_field_invalid'>,
    readonly reason: string,
  ) {
    super(reason)
  }
}

/** 实例载荷构造（字段白名单；enabled 缺省 true 由读侧宽容读承载，不落盘缺省字段）。 */
function buildInstance(id: string, baseId: ProviderId, input: CreateProviderInstanceInput): ProviderInstance {
  const instance: ProviderInstance = { id, instanceOf: baseId }
  if (input.name !== undefined) instance.name = input.name
  if (input.apiKey !== undefined) instance.apiKey = input.apiKey
  return instance
}

/**
 * 创建实例（config.providerInstances.create 编排）。拒绝全部发生在落盘前（R2/R10/R12
 * 「拒绝不落盘」）；成功落盘后挂 enabledModels 白名单 pattern（簇 1 消费点 #5：白名单
 * 模式下新建 provider 默认启用——ensureProviderInWhitelist 幂等，内部判空白名单 no-op）。
 */
export async function createProviderInstance(
  deps: ProviderInstancesServiceDeps,
  input: CreateProviderInstanceInput,
): Promise<ProviderInstanceResult> {
  // ⓪ 入参形态先于一切取值判定：白名单（协议外键拒绝）+ 判型 + 上界。instanceOf 是白名单
  // 成员，本步不改变保留字与成员判定的结构化原因（下方 ① ② 原位）。
  const payloadProblem = describeInstancePayloadProblem(input, CREATE_INPUT_FIELDS)
  if (payloadProblem) return { ok: false, code: 'instance_field_invalid', reason: payloadProblem }
  const baseId = input.instanceOf
  // ① 保留字纵深防御（R2）先于快照成员判定：`aggregation` 不是快照成员，若排在成员判定
  // 之后会被 instance_base_unknown 抢先拒绝——保留字的结构化原因失真（状态转移表要求
  // 「撞保留字返回结构化拒绝原因」）。保留字对生成 id 亦拦（下方 ⑥），自动判定使两者
  // 结构性不可达，防线不依赖可达性。
  if (baseId === AGGREGATION_PROVIDER_ID) {
    return { ok: false, code: 'instance_id_reserved', reason: `"${AGGREGATION_PROVIDER_ID}" 是模型路由保留 id，不能实例化` }
  }
  // ② instanceOf 必须是编译期快照内置 id（快照成员判定 F4；不允许指向另一实例 id——
  // 实例 id 不在快照内，本判定结构性拒绝链式实例化）。
  if (typeof baseId !== 'string' || baseId === '' || !isCatalogProvider(baseId)) {
    return { ok: false, code: 'instance_base_unknown', reason: `instanceOf "${String(baseId)}" 不是内置 provider（编译期快照成员判定失败）` }
  }
  // ③ OAuth-only provider 一期不支持（G9/B4/R10：OAuth 凭据刷新必须写回 auth.json，
  // 与实例凭据零落盘不变量冲突）。无半成品产生（创建前拦截）。
  const builtinP = findBuiltinTemplate(baseId)
  if (builtinP?.authMode === 'oauth') {
    return { ok: false, code: 'instance_oauth_unsupported', reason: `"${baseId}" 是 OAuth 登录 provider，暂不支持多实例（OAuth 凭据须写回 auth.json，与实例凭据独立存储冲突）` }
  }
  // ④ 凭据形态校验（R12；传入才校验——无凭据实例合法，pi 侧以 base 形态在册 C1-3）。
  if (input.apiKey !== undefined) {
    const reason = validateInstanceApiKey(input.apiKey)
    if (reason) return { ok: false, code: 'instance_api_key_invalid', reason }
  }
  // ⑤ 三源占用判定（P-d）的实例文件之外两源：auth.json keys ∪ models.json providers keys，
  // 另加进程内的第四源——在途的通用 provider 写入（ConfigService.setProvider 自入口起登记
  // 目标 id）：保存跨多个 await，models.json 条目落盘之前两源都看不到这次写入，不并入的话
  // 创建会在保存中途插入并占用同一个 id，随后落盘的 models.json 条目遮蔽它。
  // 这里只装配读法，取值在 ⑦ 的锁内发生——通用写通道往 auth.json 写同 id 条目前也要进
  // 同一把锁（store.runIfIdNotInstance），锁外取值会让「通用写入已落盘 → 创建才进锁」的
  // 次序拿到旧快照、把 base id 判成未占用（两条写通道各留一条同 id 记录，auth.json 那条
  // 遮蔽实例凭据）。
  const externalOccupied = (): string[] => [
    ...deps.authStorage?.listCredentialIds() ?? [],
    ...Object.keys(deps.configStore.readModels().providers ?? {}),
    ...genericProviderWritesInflight(),
  ]
  // ⑥ + ⑦ id 生成与落盘同在实例文件的写锁内：判定在锁外、落盘在锁内时，同一内置 provider
  // 的两次添加交叠会各自判出同一个 id，后到者以「已存在同 id 实例」被拒而不是顺延到下一
  // 序号（R2「自动判定生成使撞名结构性不可达」被时序击穿）。生成结果再校验（保留字 +
  // 字符集，与 store 读侧同一判据）：resolveNext 结构性不撞占用、base id 是编译期快照
  // 成员，自动判定使两者结构性不可达——防线不依赖可达性。
  // 恢复记录里的中断登记（上次进程退出前中断、尚未续删的删除）同样视为占用，理由与删除
  // 在途相同：清理步按这些 id 寻址，复用会把残留过户给新实例。占用判定直接读恢复记录，
  // 不依赖启动期续删入口是否已经执行——续删在 listen 之后才跑，期间到达的创建同样受保护。
  const interruptedDeleteIds = listInterruptedDeleteIds(deps)
  let id: string
  try {
    id = await deps.store.addWithId(externalOccupied, occupied => {
      const candidate = resolveNextInstanceId(baseId, withRetiring(occupied, interruptedDeleteIds))
      if (candidate === AGGREGATION_PROVIDER_ID) {
        throw new InstanceRejected('instance_id_reserved', `生成的实例 id "${candidate}" 撞保留字`)
      }
      if (!isWellFormedInstanceId(candidate)) {
        throw new InstanceRejected('instance_field_invalid', `生成的实例 id ${JSON.stringify(candidate)} 不合法（含控制字符）`)
      }
      return buildInstance(candidate, baseId, input)
    })
  } catch (error) {
    if (error instanceof InstanceRejected) return { ok: false, code: error.code, reason: error.reason }
    throw error
  }
  // ⑧ 白名单 pattern 维护（簇 1 消费点 #5）：enabledModels 非空时新实例默认启用，
  // 否则白名单模式下实例模型被静默排除出会话可选集（spawn --model scope）。
  deps.configStore.ensureProviderInWhitelist(id)
  return { ok: true, id }
}

/**
 * defaultModel 显式重选（停用与删除共用；开关表 R1 / api.md 删除链步骤 ⑥）：仅当被停用 /
 * 被删实例是 default 的承载者时才重选，候选 = 排除该 id 后的启用 provider（含启用的兄弟
 * 实例），有凭据者优先。返回 undefined = 无需重选或无可用候选（settings.json 不动）。
 */
function reselectDefault(
  deps: ProviderInstancesServiceDeps,
  excludedId: string,
  oldDefault: { provider: ProviderId; modelId: string } | null,
): InstanceDefaultReselection | undefined {
  if (!oldDefault || oldDefault.provider !== excludedId) return undefined
  if (!deps.credentialResolver) {
    throw new Error('[provider-instances] credentialResolver 未注入：实例变更后的 defaultModel 重选需要凭据解析唯一通道。恢复：组合根构造时注入 resolver')
  }
  const picked = pickEnabledDefaultModel(deps.configStore, deps.authStorage, deps.extrasStore, deps.credentialResolver, excludedId, deps.store)
  if (!picked) return undefined
  deps.configStore.setDefaultModel(picked.provider, picked.modelId)
  return picked
}

/**
 * 更新实例（config.providerInstances.update 编排）。入参不合法（协议外键 / 类型错 /
 * 超上界）/ 目标不存在 / 凭据形态非法 → 结构化拒绝（校验失败不落盘）。
 * apiKey 传空串（纯空白）= 清除：删键而不落空串——空串凭据在 pi 注册面与
 * 「未配置」不同形（catalog 防线②把空串转译为删键，同语义）。
 */
export async function updateProviderInstance(
  deps: ProviderInstancesServiceDeps,
  id: string,
  patch: UpdateProviderInstanceInput,
): Promise<ProviderInstanceResult> {
  // 入参白名单先于存在性判定：id / instanceOf / models / enabled / baseUrl / headers /
  // authHeader 与任意自定义键都是协议外键，透传落盘会改名身份键（全链断链）、改写实例化
  // 指向（链式实例化）、注入任意模型定义，或复活已移除的端点 / 请求头实例面（2026-12-04
  // 设计修订：端点与请求头属 provider 定义层）。
  const patchProblem = describeInstancePayloadProblem(patch, UPDATE_INPUT_FIELDS)
  if (patchProblem) return { ok: false, code: 'instance_field_invalid', reason: patchProblem }
  if (!deps.store.getSync(id)) {
    return { ok: false, code: 'instance_not_found', reason: `实例 "${id}" 不存在` }
  }
  // 空白串 = 清除（删键）：既定的清除手势，不走凭据形态校验（空串 / 空白在那边是拒绝形态）
  const clearApiKey = typeof patch.apiKey === 'string' && patch.apiKey.trim() === ''
  if (patch.apiKey !== undefined && !clearApiKey) {
    const reason = validateInstanceApiKey(patch.apiKey)
    if (reason) return { ok: false, code: 'instance_api_key_invalid', reason }
  }
  const updated = await deps.store.update(id, {
    ...patch,
    ...(clearApiKey ? { apiKey: undefined } : {}),
  })
  if (!updated) {
    return { ok: false, code: 'instance_not_found', reason: `实例 "${id}" 不存在` }
  }
  return { ok: true, id }
}

/**
 * 启停实例（config.providerInstances.setEnabled 编排，R1）：写 enabled 字段，注册层过滤；
 * 不删定义与凭据。停用对新会话即刻生效（运行中 session 保持工厂期快照，R11）。
 *
 * default 承载被停用实例时显式重选（同 toggleProviderEnabled 边界 2 / 删除链步骤 ⑥ 的
 * 同源单点 pickEnabledDefaultModel），候选含启用且带凭据的兄弟实例，结果随返回值透传
 * handler 广播 config.defaults。为什么不交给 getDefaultModel 的惰性 auto-fix：那条链的
 * 兜底只扫内置快照与 models.json——同 id 首实例会被凭据判定重选回自身（实例已停用、
 * 不注册），后缀实例则无候选返回 null，handler 收尾对 null 不广播，settings.json 悬空
 * 指向停用实例，新会话建不起来。无候选时不动 settings.json（与 toggleProviderEnabled
 * 同语义：默认模型无可用承载是事实，由 session.create 报 MODEL_NOT_CONFIGURED）。
 */
export async function setProviderInstanceEnabled(
  deps: ProviderInstancesServiceDeps,
  id: string,
  enabled: boolean,
): Promise<SetProviderInstanceEnabledResult> {
  if (!deps.store.getSync(id)) {
    return { ok: false, code: 'instance_not_found', reason: `实例 "${id}" 不存在` }
  }
  // MF-2 预读 default（mutation 之前）：生产 PiConfigStore.getDefaultModel 内部会 auto-fix
  // 写回——停用后再读，oldDefault 已被改写，「承载被停用实例」的判定就不成立了。
  const oldDefault = enabled ? null : deps.configStore.getDefaultModel()
  const updated = await deps.store.update(id, { enabled })
  if (!updated) {
    return { ok: false, code: 'instance_not_found', reason: `实例 "${id}" 不存在` }
  }
  const newDefault = reselectDefault(deps, id, oldDefault)
  return newDefault ? { ok: true, id, newDefault } : { ok: true, id }
}

/** 删除链返回形态：removed = 实例记录已删；newDefault = default 承载被删实例时显式重选结果（透传 handler 广播 config.defaults）。 */
export interface DeleteProviderInstanceResult { // oe-exempt:20261202:framework:删除链返回形状类型（removed + newDefault 透传面），同文件其余编排类型同性质
  removed: boolean
  newDefault?: { provider: ProviderId; modelId: string }
}

/**
 * 删除实例（config.providerInstances.delete 编排；api.md 删除链清单 ①→⑧ 单点，R9）。
 *
 * 按序（同一编排入口，非散点；「复用」项走既有按 id 机制）：
 *  ① instances store 删记录（原子写 + 锁，本文件唯一直接落盘步）
 *  ② auth.json 防御性残留清理（R-a 纵深防御非主防线——创建期 P-d 三源占用判定保证
 *     不变量上不存在，手工编辑残留防遮蔽）；id = base id 的首实例例外：走
 *     removeProviderByKind catalog 分支既有清理（与 UI 实际删除通道完全同构——
 *     凭据条目 + models.json override 条目 + extras 条目 + enabledModels/scopedModels
 *     残留 + defaultModel 重选全部内含，C3-3），pi 内置/快照定义保留
 *  ③ extras 清理 + quota 副产物（cleanDeleteTail：extras 确认清除后才清 secrets，
 *     排序约束同源单点）
 *  ④ enabledModels 白名单 pattern `<id>/*` 清理
 *  ⑤ scopedModels 残留清理
 *  ⑥ defaultModel 显式重选（default 承载被删实例时 pickEnabledDefaultModel →
 *     setDefaultModel）——惰性 auto-fix 只在下次读默认模型时发生，期间广播仍携带已删
 *     实例的默认，违反 T4「删除后即时更新」，故显式跑；newDefault 透传 handler 广播
 *  ⑦ zcode 镜像重同步 → handler 层 mirrorAfterMutation（映射输入源纳入实例 = zcode-mirror 批）
 *  ⑧ 广播 config.providerUpdated → handler 层 broadcastProviderList + reply
 *
 * ②-⑥ 的函数体 = runDeleteTail（首删与续删共用，MF-2 时序与首实例分支说明见该函数）。
 *
 * 删除在途窗口：① 到链尾之间 id 登记在 retiringInstanceIds——其间到达的同 base 创建
 * 把它视为已占用，顺延到下一序号，清理步按 id 寻址不会误伤新实例（见该集合注释）。
 *
 * 删除中断：① 之前先写中断登记（interruptedDeletes，同时写穿到恢复记录），① 落盘后清理步
 * 抛错 = 中断态保留，id 继续视为删除在途；再收到同 id 的删除请求时从 ② 起续删剩余清理步并
 * 返回 removed:true——不返回 `{ removed: false }`（那是「无此实例」的幂等空回，会把残留永久
 * 化）。重试仍失败则中断态保留，可再次重试。进程退出后登记在恢复记录里，下次启动由
 * resumeInterruptedDeletes 扫描续删。同 id 的并发删除 / 并发重试合并到同一次链（deleteInflight）。
 */
export function deleteProviderInstance(
  deps: ProviderInstancesServiceDeps,
  id: string,
): Promise<DeleteProviderInstanceResult> {
  const inflight = deleteInflight.get(id)
  if (inflight !== undefined) return inflight
  const run = runDelete(deps, id).finally(() => {
    deleteInflight.delete(id)
  })
  deleteInflight.set(id, run)
  return run
}

async function runDelete(deps: ProviderInstancesServiceDeps, id: string): Promise<DeleteProviderInstanceResult> {
  const entry = deps.store.getSync(id)
  // 进程内登记优先；缺失时查恢复记录——上次进程退出前中断的删除只记在盘上
  const interrupted = interruptedDeletes.get(id) ?? readInterruptedDelete(deps, id)
  let firstInstance: boolean
  let oldDefault: { provider: ProviderId; modelId: string } | null
  if (entry === undefined) {
    // 记录不在且无中断态 = 无此实例的幂等空回；有中断态 = 续删（① 已在上次完成）
    if (interrupted === undefined) return { removed: false }
    firstInstance = interrupted.firstInstance
    oldDefault = interrupted.oldDefault
  } else {
    // 普通实例分支与首实例分支的 oldDefault 预读都在 ① 之前（MF-2 时序教训见 runDeleteTail）
    oldDefault = deps.configStore.getDefaultModel()
    firstInstance = id === entry.instanceOf
  }
  retiringInstanceIds.add(id)
  try {
    if (entry !== undefined) {
      // 中断登记先于 ① 落盘：① 提交（原子写 rename）到登记写就之间进程退出，记录已删而内存与
      // 恢复记录都没有登记，残留永久化——登记放在 ① 之后封不住这条窗口。登记写不下则在此
      // 抛出，实例文件零变更。
      markInterruptedDelete(deps, id, { firstInstance, oldDefault })
      try {
        // ① 删实例记录（后续清理全部以「记录已删」为前提）
        await deps.store.remove(id)
      } catch (error) {
        // 记录仍在盘上（或实例文件降级、证明不了记录已删）= ① 未提交、删除没有开始：撤回先行的
        // 登记再抛，重试即一次全新删除。记录确已不在 = ① 提交后抛错，属删除中断，登记保留。
        const committed = deps.store.getSync(id) === undefined && deps.store.isCorruptedSync?.() !== true
        if (!committed) clearInterruptedDelete(deps, id)
        throw error
      }
    }
    const result = await runDeleteTail(deps, id, firstInstance, oldDefault)
    // 中断期间同 id 被旁路重建（直接写 store）后整链重跑成功：中断态一并了结
    clearInterruptedDelete(deps, id)
    return result
  } catch (error) {
    // ① 已落盘而清理步抛错 = 删除中断：中断态已在 ① 之前登记，保留到续删完成，错误上抛。
    // ① 之前失败（登记写不下 / remove 未提交）没有留下登记——不算中断，重试即一次全新删除
    throw error
  } finally {
    // 链尾（成功）或 ① 之前失败：在途登记清除。中断态保留登记——删除仍在途，直到续删完成
    if (!interruptedDeletes.has(id)) retiringInstanceIds.delete(id)
  }
}

/** 启动期续删的回执（组合根与日志消费；不进协议）。 */
export interface InterruptedDeleteResumeReport {
  /** 续删完成的实例 id（残留清尽，登记已清）。 */
  resumed: string[]
  /** 仍欠清理的实例 id 与原因——登记保留在恢复记录里，下次启动再试。 */
  pending: Array<{ id: string; reason: string }>
  /** 撤回登记的实例 id（登记指向的实例记录仍在：登记先于 ① 写就后 ① 未提交即退出，或中断后同 id
   * 被手工写回）。未清理任何残留。 */
  withdrawn: string[]
}

/**
 * 启动期续删入口（provider-instances 设计「删除中断」；组合根在 listen 后的启动后台序列里调用；
 * ADR-0190：只在启动这一个事件点扫描恢复记录，不定时轮询）。恢复记录里的每条中断登记
 * 各跑一次删除链：记录已不在清单 = 从 ② 起续删（runDelete 的续删分支），链尾成功即清除
 * 该条登记；全部清除即恢复记录文件删除。
 * 逐条串行：各链清理步共用文件锁，并行会互撞 ELOCKED（deleteInflight 注释同因）。
 * 单条失败不上抛——其余条目照常续删，失败条目带原因留在回执的 pending 里（登记保留，
 * 下次启动再试），由调用方决定告警与后续动作。三种不续删：
 * - 同 id 删除链在途（deleteInflight 命中；启动扫描与活跃删除并存的窗口）：该链收尾时自会
 *   了结登记（成功清除 / 中断保留），本次扫描不重复跑链也不等待它——等它会把这个启动期
 *   扫描挂在一条可能久悬的用户删除上，重复跑链则两条链的清理步互撞 ELOCKED；
 * - 实例文件降级（损坏 / 不可读）：清单读成空，证明不了「记录已不在」，带原因留在 pending；
 * - 登记指向的 id 现为现存实例：登记陈述的「① 已提交、清理步欠着」不成立（登记先于 ① 写就
 *   后 ① 未提交即退出，或中断后同 id 被手工写回），撤回登记、不清任何残留——自动续删会
 *   连带删掉这个现存实例的按 id 状态；该实例被显式删除时整链重跑。
 */
export async function resumeInterruptedDeletes(deps: ProviderInstancesServiceDeps): Promise<InterruptedDeleteResumeReport> {
  const report: InterruptedDeleteResumeReport = { resumed: [], pending: [], withdrawn: [] }
  for (const { id } of deps.store.listInterruptedDeletes?.() ?? []) {
    if (deleteInflight.has(id)) {
      report.pending.push({ id, reason: '该 id 的删除链正在本进程内执行，登记由该链收尾（成功清除 / 失败保留），本次扫描不重复续删' })
      continue
    }
    if (deps.store.isCorruptedSync?.() === true) {
      report.pending.push({ id, reason: '实例文件损坏或不可读，无法判定该条登记是否仍成立（实例记录是否已删），未续删；修复实例文件后下次启动自动重试' })
      continue
    }
    if (deps.store.getSync(id) !== undefined) {
      clearInterruptedDelete(deps, id)
      report.withdrawn.push(id)
      continue
    }
    try {
      const result = await deleteProviderInstance(deps, id)
      if (result.removed) report.resumed.push(id)
      else report.pending.push({ id, reason: '删除链未执行（恢复记录里已无该条登记）' })
    } catch (error) {
      report.pending.push({ id, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  for (const item of report.pending) {
    console.warn(`[provider-instances] 上次中断的实例删除续删未完成，残留仍在（下次启动自动重试）: ${item.id}（${item.reason}）`)
  }
  if (report.resumed.length > 0) {
    console.warn(`[provider-instances] 已续删上次中断的实例删除 ${report.resumed.length} 条（残留清尽）: ${report.resumed.join(', ')}`)
  }
  if (report.withdrawn.length > 0) {
    console.warn(`[provider-instances] 已撤回 ${report.withdrawn.length} 条不成立的删除中断登记（实例记录仍在，未清理残留；显式删除该实例时整链重跑）: ${report.withdrawn.join(', ')}`)
  }
  return report
}

/**
 * 删除链 ②-⑥（① 删记录之后的全部编排步；api.md 步骤号见 deleteProviderInstance）。
 * 首删与续删共用本段——续删不改步序与各步语义，各步按 id 寻址且幂等（重复执行无副作用）。
 * firstInstance = 首实例分支（api.md 步骤 ② 例外行：id = base id 形态走 removeProviderByKind
 * catalog 分支，与 UI 实际删除通道完全同构——凭据条目 + models.json override 条目 + extras
 * 条目 + enabledModels/scopedModels 残留 + defaultModel 重选全部内含，C3-3；pi 内置/快照定义
 * 保留）。
 *
 * MF-2 时序（oldDefault 必须是 ① 之前的预读值）：生产 PiConfigStore.getDefaultModel 内部
 * findValidDefaultModel 会 auto-fix 写回；记录删掉之后才读，默认已被惰性链改写或临时兜底，
 * 「承载被删实例」的判定不成立，步骤 ⑥ 的显式重选就不可达。首实例分支的清理复用
 * removeProviderByKind catalog 分支（其内部的预读发生在 ① 之后），故步骤 ⑥ 的显式重选在
 * 本文件用 ① 之前的预读另跑一次，候选含启用的兄弟实例。
 */
async function runDeleteTail(
  deps: ProviderInstancesServiceDeps,
  id: string,
  firstInstance: boolean,
  oldDefault: { provider: ProviderId; modelId: string } | null,
): Promise<DeleteProviderInstanceResult> {
  if (firstInstance) {
    if (!deps.credentialResolver) {
      throw new Error('[provider-instances] credentialResolver 未注入：首实例删除链 defaultModel 重选需要凭据解析唯一通道。恢复：组合根构造时注入 resolver')
    }
    const result = await removeProviderByKindImpl(
      deps.configStore,
      deps.authStorage,
      deps.extrasStore,
      deps.credentialResolver,
      id,
      'catalog',
      deps.quotaStateCleaner,
    )
    return { removed: true, newDefault: reselectDefault(deps, id, oldDefault) ?? result.newDefault }
  }

  // ② 防御性清 auth.json 残留条目（不变量上不存在；存在即删，防 stored-credential
  // 遮蔽注入凭据——C3-2 stored 存在即独占解析）
  await cleanAuthCredential(deps.authStorage, id, `(providerInstances.delete) ${id}`)
  // ③ extras 清理 + quota 副产物（排序约束同源单点 cleanDeleteTail）
  await cleanDeleteTail(deps.extrasStore, deps.quotaStateCleaner, id, `(providerInstances.delete) ${id}`)
  // ④ enabledModels 白名单 pattern 清理（`<id>/*` 与 `<id>/<model>` 全清）
  deps.configStore.cleanEnabledModelsResidue(id)
  // ⑤ scopedModels 残留清理（C1-6② 补条）
  await deps.extrasStore?.cleanScopedModelsResidue(id)
  // ⑥ defaultModel 显式重选（default 承载被删实例时；重选源 = 删除后的 listProviders
  // 聚合——实例源已不含被删 id，构造性不会重选回自身）
  return { removed: true, newDefault: reselectDefault(deps, id, oldDefault) }
}
