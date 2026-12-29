/** registry 顺序表：复用 release 双源唯一决策表，不复制判断分支。 */
import { readProxyConfig, resolveProxyUrl } from '../download/proxy-config.js'
import { resolveDownloadOrder } from './source-resolver.js'
import { getUpdateSettings } from './update-settings.js'
import { upgradeFetch, isCurlHttpStatusError } from '../download/upgrade-fetch.js'
import { piPackageName, type PiArch, type PiPlatform } from '@taiji/shared'

export type RegistrySource = 'npmjs' | 'npmmirror'
export const REGISTRY_HOSTS: Record<RegistrySource, string> = {
  npmjs: 'registry.npmjs.org',
  npmmirror: 'registry.npmmirror.com',
}
export const REGISTRY_BASES: Record<RegistrySource, string> = {
  npmjs: `https://${REGISTRY_HOSTS.npmjs}`,
  npmmirror: `https://${REGISTRY_HOSTS.npmmirror}`,
}

export type RegistryProbeRequest = {
  method: string
  url: string
  headers: Record<string, string>
}
export type RegistryProbe = (request: RegistryProbeRequest) => Promise<{ status: number }>

const HTTP_ERROR_STATUS = 500
const defaultProbe: RegistryProbe = async ({ url, headers }) => {
  try {
    const result = await upgradeFetch(url, { method: 'GET', headers, timeoutMs: 3_000, disableFlagPersistence: true })
    return { status: result.status }
  } catch (error) {
    if (isCurlHttpStatusError(error)) return { status: error.httpStatusCode ?? HTTP_ERROR_STATUS }
    return { status: 0 }
  }
}

/** 每次重新探测；显式偏好和代理短路不 network。探测没有持久化出口。 */
export async function resolveRegistryOrder(
  platform: PiPlatform,
  arch: PiArch,
  probe: RegistryProbe = defaultProbe,
  proxyUrl: string | undefined = undefined,
  pref: import('@taiji/shared').UpdateSourcePref | undefined = undefined,
  probeUrls?: { primary: string; mirror: string },
): Promise<RegistrySource[]> {
  const pkg = piPackageName(platform, arch)
  const probePath = `/${pkg}/-/pi-binary-${platform}-${arch}-0.0.0.tgz`
  const decision = await resolveDownloadOrder(pref ?? getUpdateSettings().updateSource ?? 'auto', proxyUrl ?? resolveProxyUrl(readProxyConfig()), async (url) => {
    const result = await probe({ method: 'GET', url: url + probePath, headers: { Range: 'bytes=0-0' } })
    return result.status > 0
  }, probeUrls ?? { primary: REGISTRY_BASES.npmjs, mirror: REGISTRY_BASES.npmmirror })
  return decision.order.map((side) => side === 'primary' ? 'npmjs' : 'npmmirror')
}
