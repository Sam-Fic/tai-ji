/**
 * provider → quota fetcher 配置解析（design.md「主候选的定义」第 1 步的 fetcher 半边；
 * trunk 遗留归 B-route：quota.fetcher 未配置时按 preset 自动匹配）。
 *
 * 解析序与 runtime QuotaService.getFetcherForProvider 同语义（单源规则
 * shared resolveQuotaFetcherId：手动 quota.fetcher 在册优先 → baseUrl/name 经
 * matchQuotaPreset 匹配 → 第三级 providerId 恰好等于 fetcher id）：
 * - preset 命中但 id 不在合并视图 = 显式失败（下线的 fetcher 不得静默换源——
 *   quota-providers「只增不改名」契约的消费侧镜像），不落第三级兜底；
 * - 解析不出 = 回执报错并列出可守望 provider（design.md 第 1 步）。
 *
 * 纯核心（resolveWatchFetcherId / listWatchableProviderIds）零 IO：quota 配置表 /
 * provider 信息表 / fetcher 视图键集 / preset 表全部注入；fs 适配器只在模块尾部
 * （models.json provider 信息窄面读取）。
 */

import { readFileSync } from 'node:fs'

import { join } from 'node:path'

import type { QuotaPreset } from '@taiji/shared/quota-presets'
import { resolveQuotaFetcherId } from '@taiji/shared/quota-refresh-targets'
import { getLogger } from '@zhushanwen/pi-extension-logger'

import { probeReadableFile } from './fs-read-guard.ts'
import { configFileReadFailureDetail, quotaConfigFileReadFaultText, type QuotaConfigFileReadFault, type ProviderQuotaConfig } from './provider-quota-config.ts'

const logger = getLogger('provider-aggregation')

/** provider 信息窄面（models.json ProviderConfig 的 name/baseUrl 两键——preset 匹配输入）。 */
export interface WatchProviderInfo { // oe-exempt:20261207:framework:models.json 读侧结构窄面，单实现为设计终态
	baseUrl?: string
	name?: string
}

/** fetcher 解析结果：命中（id 在合并视图内）或解析不出。 */
export type WatchFetcherResolution =
	| { ok: true; fetcherId: string }
	| { ok: false }

/**
 * provider → fetcher id 三级解析（纯函数；与 QuotaService.getFetcherForProvider 同序）。
 * 返回 ok:true 时 id 必在 fetcherIds 内（合并视图键集）。
 *
 * 两级规则单源 = shared resolveQuotaFetcherId（G13 并入：runtime QuotaService 与本侧
 * 经同一函数消费「手动 quota.fetcher 在册优先 → preset 匹配」，hasFetcher 语义各自声明
 * ——本侧在册判定 = 合并视图键集成员）。第三级 providerId 兜底是本侧消费策略（shared
 * 函数不含）：preset 命中但不在册的 id 不落第三级——末尾 view.has 统一显式失败。
 */
export function resolveWatchFetcherId(input: {
	quota: ProviderQuotaConfig | null
	providerId: string
	providerInfo: WatchProviderInfo | undefined
	/** 合并视图键集（baseline ⊕ 远程覆盖的 fetcher id 全集）。 */
	fetcherIds: ReadonlySet<string>
	presets: readonly QuotaPreset[]
}): WatchFetcherResolution {
	const view = input.fetcherIds
	const resolved =
		resolveQuotaFetcherId(
			{ baseUrl: input.providerInfo?.baseUrl, name: input.providerInfo?.name, quota: { fetcher: input.quota?.fetcher } },
			input.presets,
			(id) => view.has(id),
		)
		?? (view.has(input.providerId) ? input.providerId : undefined)
	if (resolved === undefined || !view.has(resolved)) return { ok: false }
	return { ok: true, fetcherId: resolved }
}

/**
 * 可守望 provider 全集（design.md 第 1 步「列出可守望的 provider」；providers 键序）：
 * quota 配置在场且未停用，且 fetcher 能解析到合并视图内的 id。
 */
export function listWatchableProviderIds(input: {
	quotaTable: Record<string, ProviderQuotaConfig>
	providerInfoTable: Record<string, WatchProviderInfo>
	fetcherIds: ReadonlySet<string>
	presets: readonly QuotaPreset[]
}): string[] {
	const watchable: string[] = []
	for (const [providerId, quota] of Object.entries(input.quotaTable)) {
		if (quota.enabled === false) continue
		const resolved = resolveWatchFetcherId({
			quota,
			providerId,
			providerInfo: input.providerInfoTable[providerId],
			fetcherIds: input.fetcherIds,
			presets: input.presets,
		})
		if (resolved.ok) watchable.push(providerId)
	}
	return watchable
}

/** models.json 绝对路径（pi 约定 `<agentDir>/models.json`——agent-session-services 同式拼接）。 */
export function modelsJsonPath(agentDir: string): string {
  return join(agentDir, 'models.json')
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 单 provider 条目的信息窄面（只取 name/baseUrl 两键；其余不触碰）。 */
function providerInfoOf(entry: unknown): WatchProviderInfo | undefined {
	if (!isPlainObject(entry)) return undefined
	const info: WatchProviderInfo = {}
	if (typeof entry['baseUrl'] === 'string') info.baseUrl = entry['baseUrl']
	if (typeof entry['name'] === 'string') info.name = entry['name']
	return info
}

/** models.json 信息窄面的读结论（table + 故障分因；分因词表共用 provider-quota-config）。 */
export interface ProviderInfoTableRead {
  table: Record<string, WatchProviderInfo>
  fault: QuotaConfigFileReadFault | null
}

/**
 * 读 models.json 全部 provider 的信息窄面（preset 匹配输入表）。文件缺失/损坏 =
 * 空表 + fault null（fail-safe：自动匹配看不到 baseUrl/name，不发明匹配事实）；
 * 读不了 / 解析失败 = 空表 + fault 分因（warn 一行含分因，arm 层据此分流回执）。
 * 读前文件类型守卫（card-05-2，助手 fs-read-guard）：FIFO/socket/目录/设备干净失败
 * 回空表。
 */
export function readProviderInfoTable(agentDir: string): ProviderInfoTableRead {
  const path = modelsJsonPath(agentDir)
  const probe = probeReadableFile(path)
  if (probe.kind === 'irregular' || probe.kind === 'failed') {
    const fault: QuotaConfigFileReadFault = probe.kind === 'irregular'
      ? { kind: 'irregular', description: probe.description }
      : { kind: 'unreadable', detail: configFileReadFailureDetail(probe.error) }
    logger.warn(`models.json read failed (${quotaConfigFileReadFaultText(fault)}) — provider info treated as absent`)
    return { table: {}, fault }
  }
  if (probe.kind === 'absent') return { table: {}, fault: null }
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    // probe 后窗口内文件被移走（ENOENT）与缺席同语义：按无配置收口，不落读故障
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { table: {}, fault: null }
    const fault: QuotaConfigFileReadFault = { kind: 'unreadable', detail: configFileReadFailureDetail(err) }
    logger.warn(`models.json read failed (${quotaConfigFileReadFaultText(fault)}) — provider info treated as absent`)
    return { table: {}, fault }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    const fault: QuotaConfigFileReadFault = { kind: 'invalid-json', detail: err instanceof Error ? err.message : String(err) }
    logger.warn(`models.json read failed (${quotaConfigFileReadFaultText(fault)}) — provider info treated as absent`)
    return { table: {}, fault }
  }
  const providers = isPlainObject(parsed) ? parsed['providers'] : undefined
  if (!isPlainObject(providers)) return { table: {}, fault: null }
  const table: Record<string, WatchProviderInfo> = {}
  for (const [id, entry] of Object.entries(providers)) {
    const info = providerInfoOf(entry)
    if (info !== undefined) table[id] = info
  }
  return { table, fault: null }
}
