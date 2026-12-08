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
 * - 逐形态 missing 继续下一形态；读盘异常 = 显式失败（不静默降级，RT-7#7 同语义）。
 */


import { getQuotaSecretPath } from '@zhushanwen/extension-protocol/provider-store-paths'

import type { ProviderQuotaConfig } from './provider-quota-config.ts'
import type { WatchAuthKind } from './protocol.ts'

/** 凭据解析结果（credential 缺失 = 无可用凭据，入口回执报错零进程启动）。 */
export type ResolvedWatchCredential =
  | { ok: true; credential: string; authKind: WatchAuthKind }
  | { ok: false; reason: 'no-credential' | 'credential-unavailable' }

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

/** secrets 单文件读取：缺失（ENOENT）/空 = null；其余读盘异常上抛（链捕获分流
 * unavailable）。注入面只持 readSecretFile——缺失语义由 ENOENT 判别在链内收敛。 */
function readSecret(deps: CredentialLookupDeps, providerId: string, kind: 'apikey' | 'cookie'): string | null {
  const path = getQuotaSecretPath(deps.dataDir, providerId, kind)
  try {
    const value = deps.readSecretFile(path)
    return value !== null && value !== '' ? value : null
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
    throw err
  }
}

/**
 * 凭据解析链（api.md 凭据获取路径）。任何形态都没有可用凭据 → no-credential；
 * secrets 读盘异常 → credential-unavailable（显式失败，不伪装成没有）。
 */
export async function resolveWatchCredential(
  providerId: string,
  auth: readonly WatchAuthKind[],
  quota: ProviderQuotaConfig | null,
  deps: CredentialLookupDeps,
): Promise<ResolvedWatchCredential> {
  // exclusive 收窄（runtime 同语义）：专属 Key 语义只在 auth 声明含 api-key 时成立
  if (resolveQuotaCredentialSource(quota) === 'exclusive' && supportsExclusiveCredential(auth)) {
    try {
      const credential = readSecret(deps, providerId, 'apikey')
      return credential !== null ? { ok: true, credential, authKind: 'api-key' } : { ok: false, reason: 'no-credential' }
    } catch {
      return { ok: false, reason: 'credential-unavailable' }
    }
  }
  try {
    for (const kind of auth) {
      if (kind === 'api-key' || kind === 'oauth') {
        const credential = await deps.getApiKeyForProvider(providerId)
        if (credential !== undefined && credential !== '') return { ok: true, credential, authKind: kind }
        continue
      }
      // cookie：额度专属 Cookie 文件（quota-service.getCredential cookie 分支同源）
      const credential = readSecret(deps, providerId, 'cookie')
      if (credential !== null) return { ok: true, credential, authKind: 'cookie' }
    }
  } catch {
    return { ok: false, reason: 'credential-unavailable' }
  }
  return { ok: false, reason: 'no-credential' }
}
