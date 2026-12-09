/**
 * providers.json providers 段的 quota 配置读取（扩展侧只读；写方 = runtime
 * ProviderExtrasStore，顶层形状 ProviderExtrasFile：{version, providers, scopedModels?,
 * routes?}——本模块只取 providers[id].quota 窄面，其余键不触碰，config-store 同边界）。
 *
 * 值面：文件缺席 / 无该条目 / 无 quota 域 = 「无配置」（config null / 表空）——解析不出
 * 守望对象，零进程启动。文件在场但读不了（非常规文件 / EACCES 等）/ 解析失败 = 读故障，
 * 分因上浮（fault 字段，词表单源本模块）供 arm 层分流「文件读不了」回执，不再与「无配置」
 * 同判把用户引去重配——值面仍按 absent 收口（磁盘异常不发明额外面），warn 一行含分因。
 * enabled 畸形的告警不在本模块发出（rr-9）：一次 arm 会经 config 与 table 两个入口
 * 读同一文件，模块内直落 logger 会重复两行——畸形事实经 enabledWarning 字段上浮，
 * 由 arm 层经同一去重入口恰发一行。
 */

import { readFileSync } from 'node:fs'

import { getProviderExtrasPath } from '@zhushanwen/extension-protocol/provider-store-paths'
import { getLogger } from '@zhushanwen/pi-extension-logger'

import { probeReadableFile } from './fs-read-guard.ts'

const logger = getLogger('provider-aggregation')

/**
 * providers.json / models.json 读故障分因词表（provider-quota-config 与
 * fetcher-resolve 两个读点共用，单源本模块；比照 overlay 降级分因
 * watch-registry.OverlayDegradeKind 的 non-absent 三值形态——absent 不入表，缺席是
 * 读点正常的「无配置」语义）。detail/description 携带 errno 短词、非常规形态词或
 * 原始异常消息，warn 与 arm 回执共用同一文本函数。
 */
export type QuotaConfigFileReadFault =
  | { kind: 'irregular'; description: string }
  | { kind: 'unreadable'; detail: string }
  | { kind: 'invalid-json'; detail: string }

/** 分因 → 单行诊断文本（warn 与回执的分因词单源）。 */
export function quotaConfigFileReadFaultText(fault: QuotaConfigFileReadFault): string {
  switch (fault.kind) {
    case 'irregular':
      return `not a regular file (${fault.description})`
    case 'unreadable':
      return `read failed (${fault.detail})`
    case 'invalid-json':
      return `not valid JSON (${fault.detail})`
  }
}

/** stat/read 异常的原因位（权限类带 errno 短词，其余带原始 message——与 overlay
 * 读点 overlayReadFailureDetail 同形；收敛归读守卫维度，此处不跨模块 import）。 */
export function configFileReadFailureDetail(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'EACCES' || code === 'EPERM' ? code : err instanceof Error ? err.message : String(err)
}

/** 单 provider 的 quota 配置窄面（ProviderExtras['quota'] 的字段全集，字段注释见 shared provider.ts）。 */
export interface ProviderQuotaConfig { // oe-exempt:20261207:framework:providers.json quota 域读侧窄面，单实现为设计终态
  fetcher?: string
  enabled: boolean
  cookieSet?: boolean
  apiKeySet?: boolean
  credentialSource?: 'provider' | 'exclusive'
  params?: Record<string, string>
  /** @deprecated 旧版单 workspace 字段（2026-10 泛化前持久化）：读侧兼容 = 消费端经
   * shared mapLegacyWorkspaceParams 映射为 params.workspaceUrl（扩展侧消费端是 arm 的
   * buildWatchFrame，runtime fetch 侧同源）；params 在场优先，本字段不覆盖。 */
  workspace?: string
  /** enabled 非布尔畸形时的告警文案（rr-9：文本单源本模块，发送时机与去重在 arm 层
   * ——一次 arm 经 config/table 两读点对同一故障只落一行）。 */
  enabledWarning?: string
}

/** providers.json quota 窄面的单条读结论（config + 同一次读的故障分因；比照 overlay
 * 读点 OverlayReadOutcome 形态：fault 非 null 时 config 恒 null，fault null = 文件
 * 健康读——config 仍可为 null = 无该 provider / 无 quota 域的「无配置」）。 */
export interface ProviderQuotaConfigRead {
  config: ProviderQuotaConfig | null
  fault: QuotaConfigFileReadFault | null
}

/** providers.json quota 全表读结论（table + 故障分因，分因语义同 ProviderQuotaConfigRead）。 */
export interface ProviderQuotaTableRead {
  table: Record<string, ProviderQuotaConfig>
  fault: QuotaConfigFileReadFault | null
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

/** providers.json 读前守卫（card-05-2）：非常规文件 / stat 异常 = 读故障分因（分因
 * 上浮由消费端裁决回执形态，值面按无配置收口）；返回 null = 可安全继续读。 */
function providersJsonReadFault(path: string): QuotaConfigFileReadFault | null {
  const probe = probeReadableFile(path)
  if (probe.kind === 'absent' || probe.kind === 'regular') return null
  if (probe.kind === 'irregular') return { kind: 'irregular', description: probe.description }
  return { kind: 'unreadable', detail: configFileReadFailureDetail(probe.error) }
}

/** 读盘（open/read）与解析两段分离分因（比照 overlay 读点 watch-registry 同形态）：
 * readFileSync 异常 → unreadable；JSON.parse 异常 → invalid-json。ENOENT = 缺席
 * （probe 后窗口内被移走的 TOCTOU 形态与缺席同语义）→ 按「无配置」收口，不落读故障
 * （文件缺失不是读失败，不得把用户引向权限修复）。 */
function readProviderExtrasParsed(path: string): { parsed: unknown; fault: null } | { parsed: null; fault: QuotaConfigFileReadFault } {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { parsed: undefined, fault: null }
    return { parsed: null, fault: { kind: 'unreadable', detail: configFileReadFailureDetail(err) } }
  }
  try {
    return { parsed: JSON.parse(raw), fault: null }
  } catch (err) {
    return { parsed: null, fault: { kind: 'invalid-json', detail: err instanceof Error ? err.message : String(err) } }
  }
}

/**
 * 读指定 provider 的 quota 配置；文件缺席 / 无该条目 / 无 quota 域 → { config: null,
 * fault: null }（「无配置」）。文件在场但读不了 / 解析失败 → fault 分因（值面 config
 * 恒 null，warn 一行含分因）。
 *
 * @param agentDir pi agent 目录（providers.json = `<agentDir>/config/providers.json`；
 *   由调用方经 getAgentDir() 传入，本模块不读 env）
 */
export function readProviderQuotaConfig(agentDir: string, providerId: string): ProviderQuotaConfigRead {
  const path = getProviderExtrasPath(agentDir)
  const fault = providersJsonReadFault(path)
  if (fault !== null) {
    logger.warn(`providers.json read failed (${quotaConfigFileReadFaultText(fault)}) — quota config treated as absent`)
    return { config: null, fault }
  }
  const read = readProviderExtrasParsed(path)
  if (read.fault !== null) {
    logger.warn(`providers.json read failed (${quotaConfigFileReadFaultText(read.fault)}) — quota config treated as absent`)
    return { config: null, fault: read.fault }
  }
  return { config: readQuotaConfigOf(read.parsed, providerId), fault: null }
}

/**
 * 读全部 provider 的 quota 配置表（providers 键序——可守望 provider 列表的呈现序）。
 * 文件缺席 / 无 providers 域 = 空表 + fault null（「无配置」）；读不了 / 解析失败 =
 * 空表 + fault 分因（warn 一行含分因）。
 */
export function readProviderQuotaTable(agentDir: string): ProviderQuotaTableRead {
  const path = getProviderExtrasPath(agentDir)
  const fault = providersJsonReadFault(path)
  if (fault !== null) {
    logger.warn(`providers.json read failed (${quotaConfigFileReadFaultText(fault)}) — quota config table treated as absent`)
    return { table: {}, fault }
  }
  const read = readProviderExtrasParsed(path)
  if (read.fault !== null) {
    logger.warn(`providers.json read failed (${quotaConfigFileReadFaultText(read.fault)}) — quota config table treated as absent`)
    return { table: {}, fault: read.fault }
  }
  if (!isPlainObject(read.parsed) || !isPlainObject(read.parsed['providers'])) return { table: {}, fault: null }
  const table: Record<string, ProviderQuotaConfig> = {}
  for (const providerId of Object.keys(read.parsed['providers'])) {
    const quota = readQuotaConfigOf(read.parsed, providerId)
    if (quota !== null) table[providerId] = quota
  }
  return { table, fault: null }
}
