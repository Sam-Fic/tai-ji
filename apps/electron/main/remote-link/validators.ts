/**
 * rl:* IPC 输入校验（纯函数，gateway input-validators 同款风格）。
 *
 * IPC 边界无类型保障：renderer 传入的 payload 一律 unknown，经此处收窄后才进
 * controller / store。判据与 shared 契约同源：
 * - host 判据对齐 parseConnectionString 的从宽策略（非空且不含冒号/斜杠/空白——
 *   .local mDNS 名与 hosts 文件名都是合法局域网目标；IPv6 括号形式不支持，与
 *   连接串判据一致，防止「连接串能存、表单被拒」的分叉）；
 * - port 判据 = 整数 1..MAX_PORT（与 parseConnectionString / MAX_PORT 同源）；
 * - token 判据 = REMOTE_TOKEN_HEX64（与 server 侧生成判据同源，防「能保存、
 *   连不上」的判据分叉）；
 * - 长度上界：host 253（RFC 1035 域名最大表示长度）、name / id 等字符串 100——
 *   renderer 可控串无上界时，超长 host 的失败 detail 原样回显进错误面板，超长
 *   name 落盘存档后每次 rl:hosts:list 整串回 renderer。
 *
 * 校验失败返回 null（调用方 throw，invoke rejection 归 renderer 编程错误）；
 * 语义失败（连不上）走 controller 的 {ok:false, failure} 结果面，不在此层。
 *
 * 依赖方向：无下游（纯函数 + @taiji/shared 常量）。
 */
import { MAX_PORT, REMOTE_HOST_MAX_LENGTH, REMOTE_LABEL_MAX_LENGTH, REMOTE_TOKEN_HEX64 } from '@taiji/shared'

/** rl:connect 的已收窄输入（recordId 与 直连部件 二选一，见 RL_CONNECT 通道契约）。 */
export type RlConnectInput =
  | { kind: 'record'; recordId: string }
  | { kind: 'direct'; host: string; port: number; token: string; name?: string; save?: boolean }

/** rl:hosts:save 的已收窄输入（id 缺省 = 新建；token 缺省 = 保留原值，仅编辑态合法）。 */
export interface RlHostsSaveInput { // oe-exempt:20261201:framework:rl:hosts:save 入参校验契约（gateway 校验面 wire 形状）
  id?: string
  name: string
  host: string
  port: number
  token?: string
}

/**
 * 连接目标 host 判据：非空字符串且不含冒号/斜杠/空白（parseConnectionString 同判据，
 * 此处独立实现因为入口是表单/直连部件而非连接串；判据漂移由两处注释互指锚定），
 * 外加长度上界（REMOTE_HOST_MAX_LENGTH，shared 单源）。
 */
export function isValidRemoteHost(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= REMOTE_HOST_MAX_LENGTH &&
    !/[\s/:]/.test(value)
  )
}

/** 端口判据：整数 1..MAX_PORT。 */
export function isValidRemotePort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PORT
}

/** remote token 判据：64 位 hex 小写（与 server 侧 REMOTE_TOKEN_HEX64 同一谓词）。 */
export function isValidRemoteToken(value: unknown): value is string {
  return typeof value === 'string' && REMOTE_TOKEN_HEX64.test(value)
}

/**
 * 非空且有上界的字符串（name / recordId / id 等标识类字段共用；上界 = REMOTE_LABEL_MAX_LENGTH
 * 挡 MiB 级串落盘存档与整串回 renderer）。读侧存档记录用同一判据复检（host-store 的
 * isValidRemoteHostRecord），超长记录按损坏降级，不部分放行。
 */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= REMOTE_LABEL_MAX_LENGTH
}

/**
 * rl:connect payload 收窄。两种形态互斥：
 * - { recordId } = 按存档连（token 由 main 从 RemoteHostStore 取，renderer 不持有）；
 * - { host, port, token } = 直连（token 必填——无凭据的直连必然 auth 失败，入参层
 *   直接拒绝比连接层 auth-rejected 更早暴露）；name 仅 save=true 时有意义（缺省
 *   用 hostInfo.hostname，由 controller 落存档时补齐）；save 缺省 false。
 */
export function parseRlConnectInput(value: unknown): RlConnectInput | null {
  if (value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const recordId = record.recordId
  if (recordId !== undefined) {
    if (!isNonEmptyString(recordId)) return null
    return { kind: 'record', recordId }
  }
  const host = record.host
  if (!isValidRemoteHost(host)) return null
  const port = record.port
  if (!isValidRemotePort(port)) return null
  const token = record.token
  if (!isValidRemoteToken(token)) return null
  const name = record.name
  if (name !== undefined && !isNonEmptyString(name)) return null
  const save = record.save
  if (save !== undefined && typeof save !== 'boolean') return null
  return {
    kind: 'direct',
    host,
    port,
    token,
    name: typeof name === 'string' ? name : undefined,
    save: save === true,
  }
}

/**
 * rl:hosts:save payload 收窄。新建（无 id）token 必填——无凭据记录是死数据（连接必
 * auth-rejected），在校验层拒绝（invoke rejection 归 renderer 编程错误）；编辑（有 id）
 * token 可缺省 = 保留原值（RemoteHostStore.save 的缺省保留语义，store 内 throw 是
 * store 直用方的兜底，不经此入口）。
 */
export function parseRlHostsSaveInput(value: unknown): RlHostsSaveInput | null {
  if (value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const id = record.id
  if (id !== undefined && !isNonEmptyString(id)) return null
  const name = record.name
  if (!isNonEmptyString(name)) return null
  const host = record.host
  if (!isValidRemoteHost(host)) return null
  const port = record.port
  if (!isValidRemotePort(port)) return null
  const token = record.token
  if (token !== undefined && !isValidRemoteToken(token)) return null
  if (id === undefined && token === undefined) return null
  return {
    id: typeof id === 'string' ? id : undefined,
    name,
    host,
    port,
    token: typeof token === 'string' ? token : undefined,
  }
}

/** rl:hosts:remove payload 收窄：{ id } 非空字符串。 */
export function parseRlHostsRemoveInput(value: unknown): { id: string } | null {
  if (value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const id = record.id
  if (!isNonEmptyString(id)) return null
  return { id }
}
