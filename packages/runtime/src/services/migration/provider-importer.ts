/**
 * Provider 导入器（IF2/IF3 落地）—— previewImport + applyImport 两步数据流。
 *
 * 安全红线（DM1）：**API key 明文绝不进前端**。
 *   - previewImport 返回脱敏 ProviderImportPreview（只 apiKeyExtracted 布尔，无 key 值）。
 *   - 完整配置（含 apiKey 明文）只活在 preview-cache（runtime 内存），applyImport 据此写 models.json。
 *
 * 数据流：
 *   Step1 previewImport(source):
 *     parseProviders(source, homeDir) → ParsedProvider[](含 apiKey 明文 + _ 元数据)
 *     → createPreview(source, providers) 存缓存，得 importId
 *     → 读现有 models.json provider ids ∪ 已占用的实例 id（调用方传入）做冲突检测
 *     → 返回脱敏 preview（_sourceName → id/name，apiKeyExtracted 布尔，conflict 标记）
 *   Step2 applyImport(importId, selectedIds):
 *     → consumePreview(importId) 取完整配置（过期则 PREVIEW_EXPIRED）
 *     → apply 时再次查冲突（preview 后 models.json / 实例清单可能被改）
 *     → 逐个 upsertProvider（剥离 _ 前缀元数据）
 *     → 全成功才删缓存（一次性）；部分失败保留缓存供重试（W4/W5）
 *     → 返回 ProviderImportResult（imported/skipped/failed 三态条目 + failedCount）
 *
 * provider id 语义：_sourceName 是源里的 provider 名（如 Pi 的 'deepseek-router'），
 * 导入后作为 taiji models.json 的 provider id（不重命名）。
 *
 * coding-plan 额度显示自动开启（导入即默认同意）：apply 成功且凭证为明文的条目，若按
 * 完整数据命中 api-key 类 QuotaPreset，则向 providers.json extras 写 quota
 * { enabled: true, fetcher }（用户可随时在设置里关闭；skipped 条目不动）。见
 * matchAutoEnablePreset / autoEnableQuotaDisplay。
 *
 * 日志安全：preview/apply 的日志只记 importId/source/status/count，不记 apiKey（DM1）。
 */
import { homedir } from 'node:os'
import type {
  ProviderSource,
  ProviderImportPreview,
  ProviderPreviewItem,
  ProviderPreviewOrphanItem,
  ProviderImportResult,
  ProviderImportedItem,
  BuiltinProviderTemplate,
} from '@taiji/shared'
import { getProviderNames, upsertProvider, ensureProviderInWhitelist, type PiProviderConfig } from '../../infra/pi/pi-provider-store.js'
// D4 ③ 保留 id 拒绝：导入撞聚合保留 id 的 failed 条目拒绝（与 setProvider 新建分支同规则）
import { AGGREGATION_PROVIDER_ID } from '@taiji/shared'
import { createPreview, consumePreview, deletePreview } from './preview-cache.js'
import { parseProviders } from './provider-parser.js'
import type { ParseResult, ParsedProvider, ParsedOrphanCredential } from './provider-parser.js'
// sa3 F1：内置 provider 模板（B4 铁律——只取 name/api/baseUrl 补全定义，**不复制 models**，
// 内置 model 由 pi catalog 无条件加载，复制会与内置升级漂移）。
import builtinData from '../../generated/builtin-providers.json'
import { isCatalogProvider } from '../provider-catalog.js'
// 防线载体（设计 D1）：importer 直调 infra upsertProvider，不经过 setProvider——两条主路径
// （applyProviderEntry / applyOrphanWithTemplate）都在 upsert 前接载体，防线落在写入点。
import { applyProviderWritePolicy, type ProviderWriteKind } from '../provider-config-helper.js'
import type { CredentialWriter } from '../auth/auth-storage.js'
// 实例占用错误码：凭据写入前的锁内占用裁决（ConfigService 凭据写通道守卫）拒绝时按冲突跳过处置
import { INSTANCE_ID_OCCUPIED } from '../provider-instances-store.js'
import { errorCodeOf } from '../../utils/errors.js'
import type { QuotaPreset } from '@taiji/shared'
import { autoEnableQuotaDisplay, matchAutoEnablePreset, type QuotaExtrasWriter } from '../quota-auto-enable.js'
import { listQuotaPresets } from '../quota-providers/index.js'

/**
 * catalog provider 导入在 credentialWriter 未注入时的降级 reason（设计 D1④）。
 * catalog 定义来自 pi 内置 catalog、凭据只允许落 auth.json（0600）——无写入通道时
 * 宁丢不写错位，不再把模板 artifact（api/baseUrl）或 apiKey 写进 models.json。
 * imported 状态语义保持只对真实落盘成立。
 */
const CATALOG_CREDENTIAL_WRITER_UNAVAILABLE =
  'built-in provider import requires credential writer: configure credentials via the settings UI'

/**
 * coding-plan 额度显示自动开启的 extras 写入通道（可选注入，对齐 credentialWriter 先例）。
 * 生产由 ConfigService.applyImportProviders 传入 providerExtrasStore（providers.json 唯一
 * 读写者）；未注入（部分测试场景）时跳过写入，不影响导入主语义。
 * 判定 + 落盘实现 = services/quota-auto-enable.ts（与 setProvider 新增路径共用，QuotaExtrasWriter
 * 类型同源）。
 */

/**
 * previewImport 的成功返回（importId 供 Step2 applyImport 用 + 脱敏 preview 供前端渲染）。
 */
export interface PreviewImportSuccess {
  importId: string
  preview: ProviderImportPreview
}

/**
 * previewImport/applyImport 的错误返回（前端按 error.code 分流，error.message 展示）。
 */
export interface ImportError {
  error: { code: string; message: string }
}

/**
 * applyImport 的成功返回。
 */
export interface ApplyImportSuccess {
  result: ProviderImportResult
}

/**
 * 孤儿凭据 → 内置模板匹配（sa3 F1，B.3）。
 *
 * 按 providerId 在 builtin-providers.json 中查找（如 auth.json 的 'openai' → OpenAI 模板）。
 * 生成物损坏（非数组/缺 id）时返回 undefined（与 config-service listBuiltinProviders 同降级策略）。
 */
function matchBuiltinTemplate(providerId: string): BuiltinProviderTemplate | undefined {
  const raw = builtinData.providers
  if (!Array.isArray(raw)) return undefined
  return raw.find((p) => p && typeof p === 'object' && p.id === providerId) as BuiltinProviderTemplate | undefined
}

/** 孤儿凭据的 apiKeyExtracted 计算（与组 1 的 _apiKeyExtracted 同规则：plaintext/env/command=true）。 */
function orphanKeyExtracted(credentialType: ProviderPreviewOrphanItem['credentialType']): boolean {
  return credentialType === 'plaintext' || credentialType === 'env' || credentialType === 'command'
}

/**
 * 冲突跳过集：models.json provider ids ∪ 其它已占用 id。占用判定是双向的——创建实例时
 * 避开 auth.json / models.json 的 id，这两个文件的其它写入口（导入）同样要避开实例 id，
 * 否则不变量只靠一半写路径维持（preview 与 apply 两个时点都取同一集合）。
 */
function collectOccupiedIds(extraOccupiedIds: readonly string[]): Set<string> {
  const ids = new Set(getProviderNames())
  for (const id of extraOccupiedIds) ids.add(id)
  return ids
}

/**
 * Step1：预览导入。
 *
 * 解析源配置 → 存缓存（得 importId）→ 冲突检测 → 返回脱敏 preview。
 *
 * @param source 迁移源（pi/zcode/codex/claude）。
 * @param homeDir 用户主目录（默认 process.env.HOME || os.homedir()）。
 * @param extraOccupiedIds models.json 之外已被 taiji 侧占用的 provider id（provider 实例清单，
 *        provider-instances 设计的导入链挂点）。冲突跳过集 = models.json keys ∪ 本集合：
 *        首实例的 id 就是 base id，不并入时导入凭据会直接把它写进 auth.json——pi 侧 stored
 *        凭据优先于实例注册参数，实例文件里的原 key 静默失效而列表仍显示该实例已连接。
 * @returns 成功 { importId, preview }；源未安装 { error: { code: 'SOURCE_NOT_INSTALLED' } }。
 *
 * 安全：返回的 preview.providers 只含 apiKeyExtracted 布尔，**不含 apiKey 值**；
 * 组 2（orphanCredentials）同样脱敏，只含 credentialType/envVarName/占位信息（B.5）。
 */
export function previewImport(
  source: ProviderSource,
  homeDir: string = process.env.HOME || homedir(),
  extraOccupiedIds: readonly string[] = [],
): PreviewImportSuccess | ImportError {
  const parsed = parseProviders(source, homeDir)
  if (!parsed) {
    return { error: { code: 'SOURCE_NOT_INSTALLED', message: `${source} not installed (source config directory not found)` } }
  }

  // 存完整配置（含 apiKey 明文）到内存缓存，得 importId
  const importId = createPreview(source, parsed.providers, parsed.orphanCredentials ?? [])

  // 冲突检测：读现有 models.json provider ids ∪ 其它已占用 id
  const existingIds = collectOccupiedIds(extraOccupiedIds)

  // 构造脱敏 preview（关键：不含 apiKey 值，只留 apiKeyExtracted 布尔 + credentialType 六态）
  const items = buildPreviewItems(parsed.providers, existingIds)

  // ══ sa3 F1：孤儿凭据 → 组 2（B.3）══（匹配/未匹配分流见 collectOrphanPreviewItems）
  const { orphanItems, extraWarnings } = collectOrphanPreviewItems(parsed.orphanCredentials ?? [])

  // 日志只记 id/source/count（不记 apiKey，DM1）
  console.log(`[provider-importer] preview source=${source} importId=${importId} providerCount=${items.length} orphanCount=${orphanItems.length}`)

  return { importId, preview: buildPreviewPayload(source, parsed, items, orphanItems, extraWarnings) }
}

/**
 * 组 1 脱敏项构造：ParsedProvider → ProviderPreviewItem（不含 apiKey 值，DM1）。
 */
function buildPreviewItems(providers: ParsedProvider[], existingIds: Set<string>): ProviderPreviewItem[] {
  return providers.map((p) => ({
    id: p._sourceName,
    name: p._sourceName,
    protocol: p.api ?? 'unknown',
    modelCount: p.models?.length ?? 0,
    // parser 已按 credentialType 计算 _apiKeyExtracted（computed：plaintext/env/command 时 true；
    // env-bundle 有凭据但 Phase 1 不支持落盘，为 false——preview 语义「有凭据但跳过」），直接透传
    apiKeyExtracted: p._apiKeyExtracted,
    credentialType: p._credentialType,
    ...(p._envVarName !== undefined ? { envVarName: p._envVarName } : {}),
    conflict: existingIds.has(p._sourceName) ? 'duplicate-id' : 'none',
    warnings: p._warnings,
  }))
}

/**
 * 组 2 构造（sa3 F1，B.3）：孤儿凭据逐条匹配内置模板。
 *
 * auth.json 有、models.json 无定义的 providerId（pi 内置 provider 的凭据）：
 * - 匹配到内置模板 → 组 2 可勾选项（凭据 + 模板补全定义）
 * - 匹配不到 → 顶层 warning「未识别的凭据，无法匹配内置模板，跳过」（B.6）
 */
function collectOrphanPreviewItems(
  orphanCredentials: ParsedOrphanCredential[],
): { orphanItems: ProviderPreviewOrphanItem[]; extraWarnings: string[] } {
  const orphanItems: ProviderPreviewOrphanItem[] = []
  const extraWarnings: string[] = []
  for (const oc of orphanCredentials) {
    const tpl = matchBuiltinTemplate(oc.providerId)
    if (!tpl) {
      extraWarnings.push(`credential ${oc.providerId}: no built-in template match, skipped`)
      continue
    }
    orphanItems.push({
      providerId: oc.providerId,
      name: tpl.name,
      credentialType: oc.credentialType,
      ...(oc.envVarName !== undefined ? { envVarName: oc.envVarName } : {}),
      builtinTemplateMatched: true,
      modelCount: tpl.modelCount ?? tpl.models?.length ?? 0,
      modelNames: (tpl.models ?? []).map((m) => m.id),
      apiKeyExtracted: orphanKeyExtracted(oc.credentialType),
      warnings: oc.warnings,
    })
  }
  return { orphanItems, extraWarnings }
}

/**
 * preview 顶层 payload 组装：组 1 / parseError / 合并 warnings / 组 2（有项才出字段，shared SSOT 可选字段）。
 */
function buildPreviewPayload(
  source: ProviderSource,
  parsed: ParseResult,
  items: ProviderPreviewItem[],
  orphanItems: ProviderPreviewOrphanItem[],
  extraWarnings: string[],
): ProviderImportPreview {
  return {
    source,
    providers: items,
    ...(orphanItems.length > 0 ? { orphanCredentials: orphanItems } : {}),
    // B2：透出 parseError 和顶层 warnings（即使 providers 非空，parseError 也可能存在——
    // 部分损坏场景）。ProviderImportPreview 的 parseError/warnings 是可选字段（shared SSOT）。
    ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
    ...(parsed.warnings?.length || extraWarnings.length ? { warnings: [...(parsed.warnings ?? []), ...extraWarnings] } : {}),
  }
}

/**
 * W1 输入校验（防 WS 异常 payload 导致 crash）。非法返回 ImportError，合法返回 null。
 */
function validateApplyRequest(importId: unknown, selectedIds: unknown): ImportError | null {
  if (typeof importId !== 'string' || !importId.trim()) {
    return { error: { code: 'INVALID_REQUEST', message: 'importId is required' } }
  }
  if (!Array.isArray(selectedIds) || !selectedIds.every((id) => typeof id === 'string')) {
    return { error: { code: 'INVALID_REQUEST', message: 'selectedIds must be a string array' } }
  }
  return null
}

/**
 * 组 1 单条处理：models.json 已定义的 provider（分体系处理）。
 *
 * 返回 null = 未勾选（不产生条目）；否则返回 imported/skipped/failed 三态条目之一。
 * 分解件（metrics-gate 复杂度偿还，编排序不变）：catalog 凭据路径归 applyCatalogCredential、
 * models.json 落盘路径归 upsertProviderViaPolicy，本函数只做勾选/冲突/catalog 分路。
 */
async function applyProviderEntry(
  provider: ParsedProvider,
  selectedIds: string[],
  existingIds: Set<string>,
  credentialWriter: CredentialWriter | undefined,
): Promise<ProviderImportedItem | null> {
  if (!selectedIds.includes(provider._sourceName)) return null

  // D4 ③ 保留 id 拒绝（与 setProvider 新建分支同规则）：导入撞聚合保留 id 会在模型列表
  // 产生两条同 id 条目，failed 条目引导改 id（不静默跳过）。
  if (provider._sourceName === AGGREGATION_PROVIDER_ID) {
    return {
      id: provider._sourceName,
      name: provider._sourceName,
      status: 'failed',
      reason: `provider id "${AGGREGATION_PROVIDER_ID}" 是模型路由的保留 id（路由条目固定用它聚合进模型列表），请改用其他 id 后重试。`,
    }
  }

  // 冲突跳过（不覆写已存在的同名 provider）
  if (existingIds.has(provider._sourceName)) {
    return { id: provider._sourceName, name: provider._sourceName, status: 'skipped', reason: 'duplicate' }
  }

  // catalog 分路：pi 内置 provider 定义的秘钥归 auth.json，不建 models.json 条目
  if (isCatalogProvider(provider._sourceName) && credentialWriter) {
    return applyCatalogCredential(provider, credentialWriter)
  }

  // 自定义 provider 或 credentialWriter 未注入：写 models.json（经防线载体转译）
  return upsertProviderViaPolicy(provider)
}

/** 失败条目构造（异常 reason 统一提取：Error 取 message，其余 String 化）。 */
function toFailedImportItem(id: string, e: unknown): ProviderImportedItem {
  return { id, name: id, status: 'failed', reason: e instanceof Error ? e.message : String(e) }
}

/**
 * 凭据写入被实例占用守卫拒绝（instance_id_occupied）：冲突集取值之后、凭据落盘之前实例才
 * 落盘的竞态走到这里，按冲突跳过集的同一形态呈现（skipped / duplicate，与 preview 时的
 * 判定同一结论）——凭据不写 auth.json，实例 key 不被遮蔽。非占用错误原样交调用方转 failed。
 */
function isOccupiedByInstance(e: unknown): boolean {
  return errorCodeOf(e) === INSTANCE_ID_OCCUPIED
}

/** 实例占用的导入条目（冲突跳过形态）。 */
function toOccupiedImportItem(id: string): ProviderImportedItem {
  return { id, name: id, status: 'skipped', reason: 'duplicate' }
}

/**
 * catalog 分路落盘（组 1）：有 apiKey 才写 auth.json；catalog 提供定义即可用——
 * 即使无 apiKey 也标记 imported。写入异常 → failed 条目（不中断其余条目）。
 */
async function applyCatalogCredential(provider: ParsedProvider, credentialWriter: CredentialWriter): Promise<ProviderImportedItem> {
  try {
    if (provider.apiKey && provider.apiKey !== '') {
      await credentialWriter.saveCredential(provider._sourceName, { type: 'api_key', key: provider.apiKey })
    }
    return { id: provider._sourceName, name: provider._sourceName, status: 'imported' }
  } catch (e) {
    return isOccupiedByInstance(e) ? toOccupiedImportItem(provider._sourceName) : toFailedImportItem(provider._sourceName, e)
  }
}

/**
 * models.json 落盘路径（自定义 provider，或 credentialWriter 未注入的 catalog）：剥离 _
 * 前缀元数据 → 防线载体转译（source='import'）→ upsert；防线拦截（skipUpsert）与
 * 写侧异常统一转 failed 条目，丢弃的非法模型项 surface 到 warnings（U6②）。
 */
function upsertProviderViaPolicy(provider: ParsedProvider): ProviderImportedItem {
  try {
    // 剥离 _ 前缀元数据（对象解构，剩余即干净的 PiProviderConfig）
    const {
      _sourceName, _apiKeyExtracted, _credentialType, _envVarName, _warnings,
      // 载体托管的字段单独取出：name/baseUrl/apiKey/api/models 由 applyProviderWritePolicy
      // 按 kind + source 语义转译后写回；其余字段（headers/compat/modelOverrides/authMethod 等）
      // 原样透传（rest）——不经过载体托管的面保持导入的完整语义。
      name, baseUrl, apiKey, api, models,
      ...rest
    } = provider
    const kind: ProviderWriteKind = isCatalogProvider(_sourceName) ? 'catalog' : 'custom'
    const merged: Record<string, unknown> = { ...rest }
    // models 归一为自由 record（载体入参形态）：spread 出匿名对象类型才具隐式索引签名
    const modelEntries = models?.map((m) => ({ ...m }))
    // 防线载体（设计 D1④）：source='import' 时 catalog 的 provider 级 api/baseUrl 一律剥除
    // （导入数据不是用户在 UI 显式设置的网关，不产生隐形网关）；空串转译同 settings 路径。
    const { skipUpsert, droppedModels } = applyProviderWritePolicy(
      merged,
      { name, baseUrl, apiKey, api, models: modelEntries },
      kind,
      'import',
      _sourceName,
    )
    if (skipUpsert) {
      // 防线③ 不物化空壳：剥除/转译后无实质字段（八字段全缺）→ 不落盘。
      // catalog 在 credentialWriter 未注入时 API key 本也无处安放（宁丢不写错位）——
      // imported 状态语义只对真实落盘成立，故报 failed 并引导经 UI 配置凭据。
      return {
        id: _sourceName,
        name: _sourceName,
        status: 'failed',
        reason: kind === 'catalog' ? CATALOG_CREDENTIAL_WRITER_UNAVAILABLE : 'nothing to import',
      }
    }
    // as 断言约定见 applyProviderWritePolicy JSDoc「维护约定」（形状安全由载体字段族保证）
    upsertProvider(_sourceName, merged as PiProviderConfig)
    // U6②：写侧丢弃的非法模型项 surface 到结果 warnings（用户可见；静默丢弃违反 P0 契约）。
    // 形态如：「已导入，但 2 个模型项因 id 非法被跳过：gpt-4 (dropped: …)、…」
    return {
      id: _sourceName,
      name: _sourceName,
      status: 'imported',
      ...(droppedModels && droppedModels.length > 0
        ? { warnings: [`${droppedModels.length} model(s) skipped (invalid id): ${droppedModels.join('; ')}`] }
        : {}),
    }
  } catch (e) {
    return toFailedImportItem(provider._sourceName, e)
  }
}

/**
 * 组 2 单条处理：孤儿凭据（sa3 F1）——冲突检查 + 内置模板匹配，落盘见 applyOrphanWithTemplate。
 *
 * 返回 null = 未勾选（不产生条目）。
 */
async function applyOrphanCredential(
  oc: ParsedOrphanCredential,
  selectedIds: string[],
  existingIds: Set<string>,
  credentialWriter: CredentialWriter | undefined,
): Promise<ProviderImportedItem | null> {
  if (!selectedIds.includes(oc.providerId)) return null

  // D4 ③ 保留 id 拒绝（与 setProvider 新建分支同规则）：组 2 孤儿凭据路径同款拦截，
  // failed 条目引导改 id（不静默跳过）。
  if (oc.providerId === AGGREGATION_PROVIDER_ID) {
    return {
      id: oc.providerId,
      name: oc.providerId,
      status: 'failed',
      reason: `provider id "${AGGREGATION_PROVIDER_ID}" 是模型路由的保留 id（路由条目固定用它聚合进模型列表），请改用其他 id 后重试。`,
    }
  }

  // 冲突跳过（preview 后 models.json 可能已有该 id）
  if (existingIds.has(oc.providerId)) {
    return { id: oc.providerId, name: oc.providerId, status: 'skipped', reason: 'duplicate' }
  }

  const tpl = matchBuiltinTemplate(oc.providerId)
  if (!tpl) {
    return { id: oc.providerId, name: oc.providerId, status: 'failed', reason: 'no built-in template match' }
  }

  return applyOrphanWithTemplate(oc, tpl, credentialWriter)
}

/**
 * 孤儿凭据按内置模板落盘（分体系处理：catalog → auth.json，否则 → models.json 模板）。
 */
async function applyOrphanWithTemplate(
  oc: ParsedOrphanCredential,
  tpl: BuiltinProviderTemplate,
  credentialWriter: CredentialWriter | undefined,
): Promise<ProviderImportedItem> {
  // catalog 分路：孤儿凭据本质是 pi catalog provider 的 auth.json 凭据
  if (isCatalogProvider(oc.providerId) && credentialWriter) {
    try {
      if (oc.apiKey !== undefined && oc.apiKey !== '') {
        await credentialWriter.saveCredential(oc.providerId, { type: 'api_key', key: oc.apiKey })
      }
      return { id: oc.providerId, name: oc.providerId, status: 'imported' }
    } catch (e) {
      return isOccupiedByInstance(e) ? toOccupiedImportItem(oc.providerId) : toFailedImportItem(oc.providerId, e)
    }
  }

  // credentialWriter 未注入时的降级：catalog provider 定义来自 pi 内置 catalog，凭据只允许
  // 落 auth.json（0600）——无写入通道时无处安放，宁丢不写错位（设计 D1④）：不再把模板
  // artifact（tpl.api/tpl.baseUrl）与 config.apiKey 写进 models.json，返回 failed 引导
  // 用户经 UI 配置凭据（imported 状态语义只对真实落盘成立，不再有「写模板进 models.json」的降级）。
  if (isCatalogProvider(oc.providerId)) {
    return {
      id: oc.providerId,
      name: oc.providerId,
      status: 'failed',
      reason: CATALOG_CREDENTIAL_WRITER_UNAVAILABLE,
    }
  }

  // 非 catalog 孤儿凭据：写 models.json 模板（经防线载体转译，source='import'）
  try {
    const merged: Record<string, unknown> = {}
    const { skipUpsert } = applyProviderWritePolicy(
      merged,
      { name: tpl.name, api: tpl.api, baseUrl: tpl.baseUrl, apiKey: oc.apiKey },
      'custom',
      'import',
      oc.providerId,
    )
    if (!skipUpsert) {
      // as 断言约定见 applyProviderWritePolicy JSDoc「维护约定」（形状安全由载体字段族保证）
      upsertProvider(oc.providerId, merged as PiProviderConfig)
      return { id: oc.providerId, name: oc.providerId, status: 'imported' }
    }
    // 模板无实质字段（八字段全缺）→ 不物化空壳，也不谎报 imported
    return { id: oc.providerId, name: oc.providerId, status: 'failed', reason: 'nothing to import' }
  } catch (e) {
    return {
      id: oc.providerId,
      name: oc.providerId,
      status: 'failed',
      reason: e instanceof Error ? e.message : String(e),
    }
  }
}

/**
 * S6：selectedIds 中不在 imported 条目里的 id（既没 imported 也没 skipped/failed，
 * 即不在 preview 里的）补一条 failed 条目，让用户有反馈。
 */
function collectMissingIdsAsFailed(selectedIds: string[], imported: ProviderImportedItem[]): void {
  const handledIds = new Set(imported.map((i) => i.id))
  for (const id of selectedIds) {
    if (!handledIds.has(id)) {
      imported.push({ id, name: id, status: 'failed', reason: 'not found in preview' })
    }
  }
}

/**
 * 边界1（wave3 TC5 / C2）：为本次导入的新 provider 加 enabledModels 白名单检查。
 *
 * 若 enabledModels 非空（用户已显式启用某些 provider），新 provider 默认不启用——补 <id>/*
 * 让其可用。ensureProviderInWhitelist 内部判空（全可用时 no-op）+ 幂等。catalog（auth.json）
 * 与 custom（models.json）两类导入统一处理（listProviders 双源聚合都会派生 enabled）。
 */
function ensureWhitelistForImported(imported: ProviderImportedItem[]): void {
  for (const item of imported) {
    if (item.status === 'imported') {
      ensureProviderInWhitelist(item.id)
    }
  }
}

/**
 * quota 自动开启的目标：决策用完整数据在主循环收集，写入在主流程成功后统一执行。
 * 携带结果条目引用——写成功才置 quotaAutoEnabled，前端 toast 据此提示。
 */
interface QuotaAutoEnableTarget {
  item: ProviderImportedItem
  fetcher: string
}

/**
 * 批处理骨架（组 1 provider / 组 2 孤儿凭据共用）：逐条串行应用（applyOne 返回 null =
 * 未产生条目），imported 条目经 presetOf 派生 quota 自动开启目标收集（凭证为明文 + 命中
 * api-key 类 preset 才收集）。返回产生的条目（未勾选的不产生条目）。
 */
async function applyBatch<TSrc>(
  sources: TSrc[],
  applyOne: (src: TSrc) => Promise<ProviderImportedItem | null>,
  presetOf: (src: TSrc) => QuotaPreset | undefined,
  autoEnableTargets: QuotaAutoEnableTarget[],
): Promise<ProviderImportedItem[]> {
  const imported: ProviderImportedItem[] = []
  for (const src of sources) {
    const item = await applyOne(src)
    if (!item) continue
    imported.push(item)
    if (item.status === 'imported') {
      const preset = presetOf(src)
      if (preset) autoEnableTargets.push({ item, fetcher: preset.fetcher })
    }
  }
  return imported
}

/**
 * coding-plan 额度显示自动开启（导入即默认同意）落盘：只对本次真实落盘（imported）的条目；
 * skipped（duplicate）不动——不覆盖用户对既存 provider 的配置。写入必须在本函数返回前
 * 完成：handler 随后广播 provider 列表，门禁（renderer quota.enabled）直接消费本次写值。
 * 写成功才在结果条目置 quotaAutoEnabled（写失败不置位，前端不 toast 不实报告）。
 */
async function applyQuotaAutoEnable(targets: QuotaAutoEnableTarget[], store: QuotaExtrasWriter | undefined): Promise<void> {
  for (const target of targets) {
    if (store && await autoEnableQuotaDisplay(store, target.item.id, target.fetcher)) {
      target.item.quotaAutoEnabled = true
    }
  }
}

/** 按 status 计数（failedCount / 日志统计共用）。 */
function countByStatus(items: ProviderImportedItem[], status: ProviderImportedItem['status']): number {
  return items.filter((i) => i.status === status).length
}

/**
 * Step2：应用导入（写入 models.json）。
 *
 * 从缓存取完整配置 → apply 时再次查冲突 → 逐个 upsertProvider（剥离 _ 元数据）→ 全成功才删缓存。
 *
 * W1：入口加输入校验（防 WS 异常 payload 导致 crash）。
 * W4/W5：部分失败保留缓存供用户重试（重试时 conflict 检测会让已导入的 skipped）；全成功才删。
 * S6：selectedIds 中既未 imported 也未 skipped/failed 的 id（不在 preview 里的）补一条 failed 条目。
 *
 * @param importId Step1 previewImport 返回的 importId。
 * @param selectedIds 用户勾选导入的 provider id 列表（对应 _sourceName）。
 * @param credentialWriter catalog 分路的凭据写入通道（A1-4，见上）。
 * @param quotaExtrasStore providers.json 写通道（可选）：导入成功的条目命中 api-key 类
 *          QuotaPreset 且凭证为明文时，写 quota { enabled: true, fetcher } 自动开启
 *          coding-plan 额度显示（导入即默认同意，用户可关闭；skipped/failed 不动）。
 *          未注入时跳过（部分测试场景）。
 * @param extraOccupiedIds models.json 之外已被占用的 provider id（provider 实例清单）：
 *          并入冲突跳过集，语义同 previewImport 的同名参数。
 * @returns 成功 { result }；缓存过期/不存在 { error: { code: 'PREVIEW_EXPIRED' } }；
 *          入参非法 { error: { code: 'INVALID_REQUEST' } }。
 *
 * 安全：upsertProvider 写入的 config 不含 _ 前缀元数据（对象解构剥离）；apiKey 明文从缓存透传。
 */
export async function applyImport(
  importId: string,
  selectedIds: string[],
  // A1-4 收敛：catalog 分路写凭据经 CredentialWriter（AuthService.saveCredential），
  // 不再直接持有 authStorage.set——auth.json 写入唯一入口在 AuthService。
  credentialWriter?: CredentialWriter,
  quotaExtrasStore?: QuotaExtrasWriter,
  extraOccupiedIds: readonly string[] = [],
): Promise<ApplyImportSuccess | ImportError> {
  // W1：输入校验（防 WS 异常 payload 导致 crash）
  const validationError = validateApplyRequest(importId, selectedIds)
  if (validationError) return validationError

  const entry = consumePreview(importId)
  if (!entry) {
    return { error: { code: 'PREVIEW_EXPIRED', message: '预览已过期或不存在，请重新检测' } }
  }

  // apply 时再次查冲突（preview 后 models.json 可能被改）
  const existingIds = collectOccupiedIds(extraOccupiedIds)
  const autoEnableTargets: QuotaAutoEnableTarget[] = []
  // preset 决策权威：基线 ⊕ 远程合并视图（apply 内取一次共用，两条收集腿同表判定——
  // 与 quota-service 查询链 / 前端展示链同源，远程 presets 下发后自动开启规则同步生效）
  const quotaPresets = listQuotaPresets()

  // ══ 组 1 → 组 2 顺序应用：收集 imported 条目与 quota 自动开启目标 ══
  // 组 1：models.json 已定义的 provider 逐条应用（分体系处理见 applyProviderEntry），
  // preset 决策用 provider 的 baseUrl/name + 凭证形态。
  // 组 2：孤儿凭据逐条应用（sa3 F1，分体系处理见 applyOrphanCredential），preset 决策用
  // 模板的完整定义（baseUrl/name），凭证形态用 oc 的六态判定。
  const imported = [
    ...(await applyBatch(
      entry.providers,
      (provider) => applyProviderEntry(provider, selectedIds, existingIds, credentialWriter),
      (provider) => matchAutoEnablePreset(
        { baseUrl: provider.baseUrl, name: provider.name ?? provider._sourceName },
        provider._credentialType,
        quotaPresets,
      ),
      autoEnableTargets,
    )),
    ...(await applyBatch(
      entry.orphanCredentials,
      (oc) => applyOrphanCredential(oc, selectedIds, existingIds, credentialWriter),
      (oc) => {
        const tpl = matchBuiltinTemplate(oc.providerId)
        return tpl
          ? matchAutoEnablePreset({ baseUrl: tpl.baseUrl, name: tpl.name }, oc.credentialType, quotaPresets)
          : undefined
      },
      autoEnableTargets,
    )),
  ]

  // S6：selectedIds 中不在 imported 条目里的 id 补 failed 条目（不在 preview 里的给用户反馈）
  collectMissingIdsAsFailed(selectedIds, imported)

  // W4/W5：全成功才删缓存（一次性）；部分失败保留缓存供用户重试
  // （重试时 conflict 检测会让已导入的 skipped，未导入的可继续尝试）
  const failedCount = countByStatus(imported, 'failed')
  if (failedCount === 0) {
    deletePreview(importId)
  }

  // 边界1（wave3 TC5 / C2）：白名单检查
  ensureWhitelistForImported(imported)

  // coding-plan 额度显示自动开启：写入必须在本函数返回前完成（见 applyQuotaAutoEnable）。
  await applyQuotaAutoEnable(autoEnableTargets, quotaExtrasStore)

  // 日志只记 id/source/status/count（不记 apiKey，DM1）
  const importedCount = countByStatus(imported, 'imported')
  const skippedCount = countByStatus(imported, 'skipped')
  const autoEnabledLog = quotaExtrasStore ? autoEnableTargets.length : 0
  console.log(
    `[provider-importer] apply source=${entry.source} importId=${importId} imported=${importedCount} skipped=${skippedCount} failed=${failedCount} quotaAutoEnabled=${autoEnabledLog}`,
  )

  return { result: { source: entry.source, imported, failedCount } }
}
