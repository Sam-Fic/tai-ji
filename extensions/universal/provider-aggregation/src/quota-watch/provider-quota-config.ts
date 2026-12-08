/**
 * providers.json providers 段的 quota 配置读取（扩展侧只读；写方 = runtime
 * ProviderExtrasStore，顶层形状 ProviderExtrasFile：{version, providers, scopedModels?,
 * routes?}——本模块只取 providers[id].quota 窄面，其余键不触碰，config-store 同边界）。
 *
 * 读失败/损坏按「无配置」处理（入口回执「无额度查询配置」，零进程启动）——磁盘异常
 * 不发明额外面（quota 配置缺失与读不到对命令入口语义一致：解析不出守望对象）。
 * enabled 畸形的告警不在本模块发出（rr-9）：一次 arm 会经 config 与 table 两个入口
 * 读同一文件，模块内直落 logger 会重复两行——畸形事实经 enabledWarning 字段上浮，
 * 由 arm 层经同一去重入口恰发一行。
 */

import { readFileSync } from 'node:fs'

import { getProviderExtrasPath } from '@zhushanwen/extension-protocol/provider-store-paths'
import { getLogger } from '@zhushanwen/pi-extension-logger'

import { probeReadableFile, readableProbeFailureText } from './fs-read-guard.ts'

const logger = getLogger('provider-aggregation')

/** 单 provider 的 quota 配置窄面（ProviderExtras['quota'] 的字段全集，字段注释见 shared provider.ts）。 */
export interface ProviderQuotaConfig { // oe-exempt:20261207:framework:providers.json quota 域读侧窄面，单实现为设计终态
  fetcher?: string
  enabled: boolean
  cookieSet?: boolean
  apiKeySet?: boolean
  credentialSource?: 'provider' | 'exclusive'
  params?: Record<string, string>
  /** @deprecated 旧版单 workspace 字段（读侧映射 params.workspaceUrl 兼容）。 */
  workspace?: string
  /** enabled 非布尔畸形时的告警文案（rr-9：文本单源本模块，发送时机与去重在 arm 层
   * ——一次 arm 经 config/table 两读点对同一故障只落一行）。 */
  enabledWarning?: string
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * quota.enabled 严格判定（card-05-6 fail-closed）：仅布尔 true 为启用；布尔 false 按
 * 停用；缺省按启用（写侧 required、读侧对缺省宽容的既有取舍——语义 = 从未关闭过）；
 * 其余任何值（手改 providers.json 的常见笔误：字符串 "false"、0、null 等）按停用并
 * 产出告警文案（rr-9：发送在 arm 层去重入口）——损坏 config 不得按「开」处理
 * （违背用户关闭意图 = fail-open）。
 */
function strictEnabledOf(quota: Record<string, unknown>): { enabled: boolean; enabledWarning?: string } {
  const raw = quota['enabled']
  if (raw !== undefined && typeof raw !== 'boolean') {
    return { enabled: false, enabledWarning: `quota.enabled is not a boolean (${JSON.stringify(raw)}) — treated as disabled (fail-closed)` }
  }
  return { enabled: raw !== false }
}

function readQuotaConfigOf(parsed: unknown, providerId: string): ProviderQuotaConfig | null {
  if (!isPlainObject(parsed) || !isPlainObject(parsed['providers'])) return null
  const entry = parsed['providers'][providerId]
  if (!isPlainObject(entry) || !isPlainObject(entry['quota'])) return null
  const quota = entry['quota']
  const strictEnabled = strictEnabledOf(quota)
  return {
    ...(quota['fetcher'] !== undefined ? { fetcher: quota['fetcher'] as string } : {}),
    enabled: strictEnabled.enabled,
    ...(quota['cookieSet'] !== undefined ? { cookieSet: quota['cookieSet'] === true } : {}),
    ...(quota['apiKeySet'] !== undefined ? { apiKeySet: quota['apiKeySet'] === true } : {}),
    ...(quota['credentialSource'] === 'provider' || quota['credentialSource'] === 'exclusive'
      ? { credentialSource: quota['credentialSource'] } : {}),
    ...(isPlainObject(quota['params']) ? { params: quota['params'] as Record<string, string> } : {}),
    ...(typeof quota['workspace'] === 'string' ? { workspace: quota['workspace'] } : {}),
    ...(strictEnabled.enabledWarning !== undefined ? { enabledWarning: strictEnabled.enabledWarning } : {}),
  }
}

/** providers.json 读前守卫（card-05-2）：非常规文件 / stat 异常 = 读失败告警一行，
 * 按无配置收口（磁盘异常不发明额外面）；返回 null = 可安全继续读。 */
function providersJsonReadBlocked(path: string): string | null {
  const probe = probeReadableFile(path)
  if (probe.kind === 'absent' || probe.kind === 'regular') return null
  return readableProbeFailureText(probe)
}

/**
 * 读指定 provider 的 quota 配置；文件缺失 / 损坏 / 无该条目 / 无 quota 域 → null。
 *
 * @param agentDir pi agent 目录（providers.json = `<agentDir>/config/providers.json`；
 *   由调用方经 getAgentDir() 传入，本模块不读 env）
 */
export function readProviderQuotaConfig(agentDir: string, providerId: string): ProviderQuotaConfig | null {
  const path = getProviderExtrasPath(agentDir)
  const blocked = providersJsonReadBlocked(path)
  if (blocked !== null) {
    logger.warn(`providers.json read failed — quota config treated as absent (${blocked})`)
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    logger.warn(`providers.json read failed — quota config treated as absent (${err instanceof Error ? err.message : String(err)})`)
    return null
  }
  return readQuotaConfigOf(parsed, providerId)
}

/**
 * 读全部 provider 的 quota 配置表（providers 键序——可守望 provider 列表的呈现序）。
 * 文件缺失 / 损坏 / 无 providers 域 = 空表（读不到与没配置对入口语义一致：无可守望）。
 */
export function readProviderQuotaTable(agentDir: string): Record<string, ProviderQuotaConfig> {
  const path = getProviderExtrasPath(agentDir)
  const blocked = providersJsonReadBlocked(path)
  if (blocked !== null) {
    logger.warn(`providers.json read failed — quota config table treated as absent (${blocked})`)
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    logger.warn(`providers.json read failed — quota config table treated as absent (${err instanceof Error ? err.message : String(err)})`)
    return {}
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed['providers'])) return {}
  const table: Record<string, ProviderQuotaConfig> = {}
  for (const providerId of Object.keys(parsed['providers'])) {
    const quota = readQuotaConfigOf(parsed, providerId)
    if (quota !== null) table[providerId] = quota
  }
  return table
}
