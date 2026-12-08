/**
 * 守望凭据解析链（api.md 对比三选定形态：扩展取凭据写进入参帧，CLI 不碰凭据文件）。
 *
 * 链序与 runtime QuotaService.resolveCredential/getCredential 对齐（B40）：
 * - 凭证来源（显式值优先）：credentialSource ?? (apiKeySet → exclusive，否则 provider)
 *   ——shared resolveQuotaCredentialSource 同判据。shared 无 quota 子路径导出、裸根
 *   import 触发 pi 子树 C-ext-31 准入门禁，扩展侧按同字段最小实现（收敛条件：shared
 *   补 quota 子路径导出后改 import 单源）。
 * - exclusive 且 fetcher.auth 含 api-key：只读额度专属 Key 文件（缺失 = 无凭据，不回退
 *   ——「显示用 A、实际用 B」防线，runtime 同语义）。
 * - 其余按 fetcher.auth 数组序逐形态解析：api-key → provider 凭据通道
 *   （modelRegistry.getApiKeyForProvider）；oauth → 同通道（token 形态登记为未核实
 *   风险 I1，真机 oauth provider 首用前核实）；cookie → 额度专属 Cookie 文件。
 * - 逐形态 missing 继续下一形态；读盘异常 = 显式失败带 errno（不静默降级，RT-7#7
 *   同语义）；凭据内容含换行/控制字符/Latin-1 之外字符 = 凭据格式非法显式失败，
 *   不发请求（card-05-5 / rr2-7：不冒充网络失败）。
 */


import { getQuotaSecretPath } from '@zhushanwen/extension-protocol/provider-store-paths'

import type { ProviderQuotaConfig } from './provider-quota-config.ts'
import type { WatchAuthKind } from './protocol.ts'

/** 凭据解析结果（card-05-5：读失败与缺失分开回执，凭据内容畸形显式失败不冒充网络失败）。
 * - no-credential：无凭据（文件缺失，或 provider 通道无值）——入口回执「无凭据」；
 * - credential-unavailable：凭据在但读不到（权限/占位/类型异常）——detail 携带 errno
 *   原文，入口回执「凭据读取失败」+ 日志一行；
 * - credential-invalid-format：凭据内容畸形（空凭据 / 含换行控制字符 / Latin-1 之外
 *   字符——发请求头必炸且会被误归网络失败）——detail 携带分因正文，入口显式回执
 *   「凭据格式非法（<分因>）」（rr2-5：两条通道对同一畸形输入同判同文案）。 */
export type ResolvedWatchCredential =
  | { ok: true; credential: string; authKind: WatchAuthKind }
  | { ok: false; reason: 'no-credential' }
  | { ok: false; reason: 'credential-unavailable'; detail: string }
  | { ok: false; reason: 'credential-invalid-format'; detail: string }

/** 失败半边（入口回执分支的输入形状）。 */
export type ResolvedWatchCredentialFailure = Extract<ResolvedWatchCredential, { ok: false }>

/** 凭据查找的注入面（测试替身 / 生产装配各持一套）。 */
export interface CredentialLookupDeps { // oe-exempt:20261207:framework:凭据链注入契约，单实现为设计终态
  /** provider 凭据通道（pi modelRegistry.getApiKeyForProvider 的装配值）。 */
  getApiKeyForProvider: (providerId: string) => Promise<string | undefined>
  /** secrets 文件读（去空白）；读盘异常上抛由链捕获归 credential-unavailable。 */
  readSecretFile: (path: string) => string | null
  /** taiji 数据根目录（secrets 基址）。 */
  dataDir: string
}

/** 凭证来源解析（显式值优先；shared resolveQuotaCredentialSource 同判据的镜像实现）。 */
export function resolveQuotaCredentialSource(quota: ProviderQuotaConfig | null): 'provider' | 'exclusive' {
  return quota?.credentialSource ?? (quota?.apiKeySet ? 'exclusive' : 'provider')
}

/** 额度专属 Key 对该凭证形态是否适用（shared supportsExclusiveCredential 同判据镜像）。 */
function supportsExclusiveCredential(auth: readonly WatchAuthKind[]): boolean {
  return auth.includes('api-key')
}

/** 凭据内容控制字符面（C0 + DEL）：凭据经 trim 后仍含换行/NUL 等即内容畸形——
 * 作为 HTTP 头值 fetch 必抛且会被误归 network（card-05-5②），显式拒绝。 */
const CREDENTIAL_CONTROL_CHARS = /[\u0000-\u001f\u007f]/

/** 凭据内容请求头不可编码面（rr2-7，rr-10 同类残留）：Node 的 HTTP 客户端只接受
 * Latin-1（U+00FF）以内的头值字符，码点 255 以上的字符（中文/全角混入的粘贴凭据）
 * 在请求发出前即抛错——此前能过格式判定，守望照常启动，首查误归 network。与控制
 * 字符一并在此显式拒绝，不发请求。 */
const CREDENTIAL_NON_LATIN1_CHARS = /[^\u0000-\u00ff]/

/** 凭据格式非法的分因正文（回执括号位单源；rr2-5 三类：空凭据 / 控制字符 / 超出
 * 请求头可编码范围）。 */
const FORMAT_DETAIL_EMPTY = '空凭据'
const FORMAT_DETAIL_CONTROL_CHARS = '凭据内容含换行或控制字符，不能作为请求头发送'
const FORMAT_DETAIL_NON_LATIN1 = '凭据内容含请求头不可编码字符，不能作为请求头发送'

/** secrets 单文件读取结论（card-05-5：缺失 / 读失败两态分开，不合并丢因；内容畸形
 * 的判定已收敛到通道汇合处的单一检查点——rr-10，provider 通道同样覆盖）。 */
type SecretRead =
  | { kind: 'ok'; value: string }
  | { kind: 'missing' }
  | { kind: 'unavailable'; detail: string }

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** secrets 单文件读取：缺失（ENOENT / 注入面 null）= missing；读盘异常 = unavailable
 * （detail 携带 errno 原文）；在场但为空串照常返回（rr2-5：空凭据的判定在通道汇合处
 * 的格式检查点统一分因——「凭据格式非法（空凭据）」，不再按缺失回「无凭据」与
 * provider 通道分叉）。非常规文件（FIFO 等）的读前守卫在生产装配面（arm
 * readSecretFile → fs-read-guard），此处只对读抛错分因。 */
function readSecret(deps: CredentialLookupDeps, providerId: string, kind: 'apikey' | 'cookie'): SecretRead {
  const path = getQuotaSecretPath(deps.dataDir, providerId, kind)
  let value: string | null
  try {
    value = deps.readSecretFile(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'unavailable', detail: errText(err) }
  }
  if (value === null) return { kind: 'missing' }
  return { kind: 'ok', value }
}

function unavailable(detail: string): ResolvedWatchCredential {
  return { ok: false, reason: 'credential-unavailable', detail }
}

/**
 * 凭据格式单一检查点（rr-10：两条通道汇合处，resolveWatchCredential 的唯一成功出口）：
 * 不能作为请求头发送的凭据在此显式拒绝不发请求，不冒充网络失败——换行/控制字符
 * （card-05-5②）、Latin-1 之外字符（rr2-7）、trim 后为空的纯空白凭据（rr2-5：此前
 * provider 通道把空串放进帧被帧自检拦下且回执误导，文件通道却按缺失回「无凭据」，
 * 两通道同判为格式非法）。provider 通道（modelRegistry Key）与 secrets 文件通道同样
 * 覆盖。首尾空白先归一（与文件通道装配面的 trim 同语义；provider 通道此前靠 HTTP 头
 * 发送时去首尾空白才可用——检查点上移后在此统一，尾部换行的可用凭据不误拒）。
 */
function checkedCredential(credential: string, authKind: WatchAuthKind): ResolvedWatchCredential {
  const normalized = credential.trim()
  if (normalized === '') return { ok: false, reason: 'credential-invalid-format', detail: FORMAT_DETAIL_EMPTY }
  if (CREDENTIAL_CONTROL_CHARS.test(normalized)) return { ok: false, reason: 'credential-invalid-format', detail: FORMAT_DETAIL_CONTROL_CHARS }
  if (CREDENTIAL_NON_LATIN1_CHARS.test(normalized)) return { ok: false, reason: 'credential-invalid-format', detail: FORMAT_DETAIL_NON_LATIN1 }
  return { ok: true, credential: normalized, authKind }
}

/**
 * 凭据解析链（api.md 凭据获取路径）。任何形态都没有可用凭据 → no-credential；
 * secrets 读盘异常 → credential-unavailable（显式失败带 errno，不伪装成没有）；
 * 凭据内容畸形（两通道汇合处统一判定，rr-10 / rr2-5 / rr2-7）→
 * credential-invalid-format 带 detail 分因（不发请求，不冒充网络失败）。
 */
export async function resolveWatchCredential(
  providerId: string,
  auth: readonly WatchAuthKind[],
  quota: ProviderQuotaConfig | null,
  deps: CredentialLookupDeps,
): Promise<ResolvedWatchCredential> {
  // exclusive 收窄（runtime 同语义）：专属 Key 语义只在 auth 声明含 api-key 时成立
  if (resolveQuotaCredentialSource(quota) === 'exclusive' && supportsExclusiveCredential(auth)) {
    const read = readSecret(deps, providerId, 'apikey')
    if (read.kind === 'ok') return checkedCredential(read.value, 'api-key')
    if (read.kind === 'unavailable') return unavailable(read.detail)
    return { ok: false, reason: 'no-credential' }
  }
  try {
    for (const kind of auth) {
      if (kind === 'api-key' || kind === 'oauth') {
        const credential = await deps.getApiKeyForProvider(providerId)
        if (credential !== undefined && credential !== '') return checkedCredential(credential, kind)
        continue
      }
      // cookie：额度专属 Cookie 文件（quota-service.getCredential cookie 分支同源）
      const read = readSecret(deps, providerId, 'cookie')
      if (read.kind === 'ok') return checkedCredential(read.value, 'cookie')
      if (read.kind === 'unavailable') return unavailable(read.detail)
      // missing → 继续下一形态
    }
  } catch (err) {
    // provider 通道抛错（getApiKeyForProvider）：同按不可用收口（文件读失败已在 readSecret 分流）
    return unavailable(errText(err))
  }
  return { ok: false, reason: 'no-credential' }
}
