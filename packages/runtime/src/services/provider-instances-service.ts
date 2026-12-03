/**
 * Provider 实例 CRUD 编排 + 删除链单点编排（provider-instances 设计；api.md「命令」节
 * 4 个专用 RPC 的 runtime 侧编排层，删除链清单 = api.md「挂点」节 ①→⑧）。
 *
 * 职责边界：
 * - id 判定与生成在 runtime 侧（裁决 D-3：三源占用判定——实例清单 ∪ auth.json keys ∪
 *   models.json providers keys；未占用沿用 base id，已占用生成强制递增序号 `${baseId}-<n>`，
 *   不允许自定义后缀）。三源均为 runtime 读取物，前端不重复判定（UI 只展示返回的实际 id）。
 * - 实例写路径零 pi 文件（R7/R8 构造不变量）：本文件对 models.json / auth.json 只有
 *   「删除链清理」与「白名单 pattern 维护」两类既有按 id 机制调用，不物化实例条目。
 * - 删除链单点编排（R9）：复用既有按 id 机制（不自建第二份删除逻辑）——auth.json 清理
 *   （cleanAuthCredential）、extras + quota 副产物（cleanDeleteTail）、defaultModel 显式重选
 *   （pickEnabledDefaultModel）全部 import 自 provider-config-helper 同源单点；首实例
 *   （id = base id）删除直接走 removeProviderByKind catalog 分支（api.md 步骤 ② 例外行：
 *   与 UI 实际删除通道完全同构，清该 id 全部用户侧状态）。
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
import { isWellFormedInstanceId } from './provider-instances-store.js'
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

/** 创建入参（协议 payload 直传；无 id 入参——id 由 runtime 生成，已裁决不允许自定义后缀）。 */
export interface CreateProviderInstanceInput { // oe-exempt:20261202:framework:函数式编排层的入参形状类型（纯函数依赖注入先例 = provider-config-helper SetProviderInput 形态），非待扩展抽象
  instanceOf: ProviderId
  apiKey?: string
  name?: string
  baseUrl?: string
  headers?: Record<string, string>
  authHeader?: boolean
}

/** 更新入参（id/instanceOf 不可变——全链身份键与实例化指向，均不在更新域）。 */
export interface UpdateProviderInstanceInput { // oe-exempt:20261202:framework:同上——编排入参形状类型，非待扩展抽象
  name?: string
  baseUrl?: string
  apiKey?: string
  headers?: Record<string, string>
  authHeader?: boolean
}

/** 实例载荷字段（create / update 共有的可携带字段）：白名单与取值判定的键集。 */
const INSTANCE_PAYLOAD_FIELDS = ['name', 'baseUrl', 'apiKey', 'headers', 'authHeader'] as const
type InstancePayloadField = (typeof INSTANCE_PAYLOAD_FIELDS)[number]

/** create 入参白名单：instanceOf + 载荷字段。协议外键（id / models / enabled / 任意自定义键）拒绝，不静默丢弃。 */
const CREATE_INPUT_FIELDS: readonly string[] = ['instanceOf', ...INSTANCE_PAYLOAD_FIELDS]
/** update 入参白名单：id / instanceOf 不可变（全链身份键与实例化指向），enabled 走 setEnabled 专用 RPC，models 一期添加流不产生。 */
const UPDATE_INPUT_FIELDS: readonly string[] = INSTANCE_PAYLOAD_FIELDS

/**
 * 实例字段上界：超限即拒绝、不截断——截断会让凭据 / 端点 / 请求头静默变成另一个值。
 * 数量级取「合法用例远离上界、滥用（MB 级 payload）明确越界」：name 随每次
 * config.providers 帧下发（provider 变更即广播），上界最紧；apiKey 与请求头值按网关
 * token / JWT 形态留余量。
 */
export const INSTANCE_FIELD_LIMITS = {
  nameMaxLength: 200,
  baseUrlMaxLength: 2048,
  apiKeyMaxLength: 4096,
  headersMaxCount: 64,
  headerNameMaxLength: 256,
  headerValueMaxLength: 4096,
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
    update(id: string, patch: Partial<Pick<ProviderInstance, 'name' | 'baseUrl' | 'apiKey' | 'headers' | 'authHeader' | 'enabled'>>): Promise<boolean>
    remove(id: string): Promise<boolean>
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
 * - `!` 前缀（command 形态）拒绝：不向 pi 注入 shell 执行通道（taiji 侧「不执行 shell」
 *   既有红线，provider-credential-resolver RT-7#4 同源）。判定取 provider-catalog 的
 *   isCommandCredentialValue——与读侧（凭据 resolver / listProviders / 默认模型裁定）同一
 *   单点：R12 是注册面不变量，写侧与读侧各写一份就会在文件条目上分叉；
 * - `$$` / `$!` 转义对拒绝（C1-7 建议：保持「明文或 $ENV 模板」二元判定）。
 * 返回 undefined = 合法；返回 string = 结构化拒绝原因。
 */
export function validateInstanceApiKey(apiKey: string): string | undefined {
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

function describeHeadersProblem(headers: unknown): string | undefined {
  if (!isPayloadObject(headers)) return 'headers 必须是字符串键值对象'
  const entries = Object.entries(headers)
  if (entries.length > INSTANCE_FIELD_LIMITS.headersMaxCount) {
    return `headers 数量超过上界 ${INSTANCE_FIELD_LIMITS.headersMaxCount}`
  }
  for (const [name, value] of entries) {
    const problem = describeTextProblem('headers 的键', name, INSTANCE_FIELD_LIMITS.headerNameMaxLength)
      ?? describeTextProblem('headers 的值', value, INSTANCE_FIELD_LIMITS.headerValueMaxLength)
    if (problem) return problem
  }
  return undefined
}

/** 载荷字段 → 取值判定器。字段声明可选，undefined = 未传，不判。 */
const PAYLOAD_FIELD_PROBLEMS: Record<InstancePayloadField, (value: unknown) => string | undefined> = {
  name: value => describeTextProblem('name', value, INSTANCE_FIELD_LIMITS.nameMaxLength),
  baseUrl: value => describeTextProblem('baseUrl', value, INSTANCE_FIELD_LIMITS.baseUrlMaxLength),
  apiKey: value => describeTextProblem('apiKey', value, INSTANCE_FIELD_LIMITS.apiKeyMaxLength),
  headers: describeHeadersProblem,
  authHeader: value => (typeof value === 'boolean' ? undefined : 'authHeader 必须是布尔值'),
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

/**
 * D-3 占用判定 + id 生成单点：三源并集（实例清单 ∪ auth.json keys ∪ models.json
 * providers keys）内未占用 → 沿用 base id；已占用 → `${baseId}-<n>` 强制递增序号
 * （n 从 2 起取下一可用值，M3 规则 2 原话形态）。
 */
export function resolveNextInstanceId(baseId: string, occupied: ReadonlySet<string>): string {
  if (!occupied.has(baseId)) return baseId
  let n = 2
  while (occupied.has(`${baseId}-${n}`)) n++
  return `${baseId}-${n}`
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
  // ⑤ 三源占用判定（P-d）：实例清单 ∪ auth.json keys ∪ models.json providers keys。
  const occupied = new Set<string>([
    ...deps.store.listSync().map(i => i.id),
    ...deps.authStorage?.listCredentialIds() ?? [],
    ...Object.keys(deps.configStore.readModels().providers ?? {}),
  ])
  // ⑥ id 生成（D-3）+ 生成结果再校验（保留字 + 字符集，与 store 读侧同一判据）。resolveNext
  // 结构性不撞占用、base id 是编译期快照成员，自动判定使两者结构性不可达——防线不依赖可达性。
  const id = resolveNextInstanceId(baseId, occupied)
  if (id === AGGREGATION_PROVIDER_ID) {
    return { ok: false, code: 'instance_id_reserved', reason: `生成的实例 id "${id}" 撞保留字` }
  }
  if (!isWellFormedInstanceId(id)) {
    return { ok: false, code: 'instance_field_invalid', reason: `生成的实例 id ${JSON.stringify(id)} 不合法（含控制字符）` }
  }
  // ⑦ 落盘（字段白名单构造；enabled 缺省 true 由读侧宽容读承载，不物化缺省字段）。
  const instance: ProviderInstance = { id, instanceOf: baseId }
  if (input.name !== undefined) instance.name = input.name
  if (input.baseUrl !== undefined) instance.baseUrl = input.baseUrl
  if (input.apiKey !== undefined) instance.apiKey = input.apiKey
  if (input.headers !== undefined) instance.headers = input.headers
  if (input.authHeader !== undefined) instance.authHeader = input.authHeader
  await deps.store.add(instance)
  // ⑧ 白名单 pattern 维护（簇 1 消费点 #5）：enabledModels 非空时新实例默认启用，
  // 否则白名单模式下实例模型被静默排除出会话可选集（spawn --model scope）。
  deps.configStore.ensureProviderInWhitelist(id)
  return { ok: true, id }
}

/**
 * 更新实例（config.providerInstances.update 编排）。入参不合法（协议外键 / 类型错 /
 * 超上界）/ 目标不存在 / 凭据形态非法 → 结构化拒绝（校验失败不落盘）。
 */
export async function updateProviderInstance(
  deps: ProviderInstancesServiceDeps,
  id: string,
  patch: UpdateProviderInstanceInput,
): Promise<ProviderInstanceResult> {
  // 入参白名单先于存在性判定：id / instanceOf / models / enabled 与任意自定义键都是协议外键，
  // 透传落盘会改名身份键（全链断链）、改写实例化指向（链式实例化）或注入任意模型定义。
  const patchProblem = describeInstancePayloadProblem(patch, UPDATE_INPUT_FIELDS)
  if (patchProblem) return { ok: false, code: 'instance_field_invalid', reason: patchProblem }
  if (!deps.store.getSync(id)) {
    return { ok: false, code: 'instance_not_found', reason: `实例 "${id}" 不存在` }
  }
  if (patch.apiKey !== undefined) {
    const reason = validateInstanceApiKey(patch.apiKey)
    if (reason) return { ok: false, code: 'instance_api_key_invalid', reason }
  }
  const updated = await deps.store.update(id, patch)
  if (!updated) {
    return { ok: false, code: 'instance_not_found', reason: `实例 "${id}" 不存在` }
  }
  return { ok: true, id }
}

/**
 * 启停实例（config.providerInstances.setEnabled 编排，R1）：写 enabled 字段，注册层过滤；
 * 不删定义与凭据。停用对新会话即刻生效（运行中 session 保持工厂期快照，R11）。
 * default 承载停用实例的重选走 getDefaultModel 惰性 auto-fix（handler 收尾的
 * reconcileDefaultModelAfterProviderChange 会经 getDefaultModel 兜底并广播 config.defaults）。
 */
export async function setProviderInstanceEnabled(
  deps: ProviderInstancesServiceDeps,
  id: string,
  enabled: boolean,
): Promise<ProviderInstanceResult> {
  if (!deps.store.getSync(id)) {
    return { ok: false, code: 'instance_not_found', reason: `实例 "${id}" 不存在` }
  }
  const updated = await deps.store.update(id, { enabled })
  if (!updated) {
    return { ok: false, code: 'instance_not_found', reason: `实例 "${id}" 不存在` }
  }
  return { ok: true, id }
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
 * 普通实例分支的 oldDefault 预读在所有 mutation 之前（MF-2 时序教训：生产
 * PiConfigStore.getDefaultModel 内部 findValidDefaultModel 会 auto-fix 写回——白名单
 * 变更后再读，oldDefault 已被重选，显式重选不可达）。首实例分支的预读由
 * removeProviderByKind catalog 分支内部自含（同一教训已在该分支修过）。
 */
export async function deleteProviderInstance(
  deps: ProviderInstancesServiceDeps,
  id: string,
): Promise<DeleteProviderInstanceResult> {
  const entry = deps.store.getSync(id)
  if (!entry) return { removed: false }
  // ① 删实例记录（后续清理全部以「记录已删」为前提）
  await deps.store.remove(id)

  // 首实例（id = base id 形态）：删除语义 = 清该 id 全部用户侧状态，与 removeProviderByKind
  // catalog 分支完全同构（C3-3）——直接复用（凭据/override/extras/白名单/scoped/default
  // 重选内含，pi 快照定义保留，重新添加即重建）。
  if (id === entry.instanceOf) {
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
    return { removed: true, newDefault: result.newDefault }
  }

  // 普通实例分支：MF-2 预读 default（所有 mutation 之前）
  const oldDefault = deps.configStore.getDefaultModel()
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
  let newDefault: DeleteProviderInstanceResult['newDefault']
  if (oldDefault && oldDefault.provider === id) {
    if (!deps.credentialResolver) {
      throw new Error('[provider-instances] credentialResolver 未注入：删除链 defaultModel 重选需要凭据解析唯一通道。恢复：组合根构造时注入 resolver')
    }
    const picked = pickEnabledDefaultModel(
      deps.configStore,
      deps.authStorage,
      deps.extrasStore,
      deps.credentialResolver,
      id,
    )
    if (picked) {
      deps.configStore.setDefaultModel(picked.provider, picked.modelId)
      newDefault = picked
    }
  }
  return { removed: true, newDefault }
}
