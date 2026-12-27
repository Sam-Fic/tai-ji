/**
 * taiji builtin provider 的模型模板同步（G-extra 存量刷新半边；圈定 = 快照全集）。
 *
 * ── 为什么需要本模块 ────────────────────────────────────────────────
 * 快照 builtin provider（taijiExtra 附加段 ∪ pi catalog）的执行可见性基础是 models.json
 * 实例（pi 唯一加载源）。`seedTaijiExtraInstanceModels` 只在「条目无 models」时播种一次
 * ——**用户已添加过的实例永远停在播种时的快照版本**，快照里修正的 reasoning /
 * thinkingLevelMap / compat / contextWindow / maxTokens / cost 对存量用户全部无效（pi 的
 * supportedLevels 由 models.json 条目的 reasoning+thinkingLevelMap 现算，旧值直接钳成
 * 「只有关档」）。
 *
 * 分体系物化边界（catalog models.json 只承载 override 的既有不变量 + C-ext-32）：
 * - taijiExtra（附加段，不在 pi 上游 catalog，models.json 是唯一执行来源）：全量模板
 *   （⊕ 域 5 补丁）播种/刷新，同 id 未锁定覆盖 + 新 id 追加 + 不删除本地。
 * - 非 taijiExtra 的 catalog provider：只物化域 5 补丁覆盖的 id（models[].id ∪ removeModels），
 *   其余快照模型留在 pi 内置目录不落 override（避免遮蔽 pi 内置更新与直拉退位反向争写）。
 *
 * ── 锁定豁免（覆盖判据统一，D10）─────────────────────────────────────
 * 同 id 覆盖以条目级 `userLocked === true` 为唯一豁免判据（缺键/false = 未锁定）：未锁定
 * 条目跟随模板权威维护（官网新值 / 精修修正 / 快照发版同规则）；已锁定条目对模板覆盖
 * 一律跳过 + log 留痕。**「同 id 覆盖不区分手改」的旧行为已退役**——旧行为下用户手改
 * 的字段会被下一轮模板同步静默抹回；新语义下手改的持久形态 = 显式锁定（UI 模型行
 * toggle），锁定后用户手动编辑永远自由（锁定的对抗方是系统自动写，不是用户自己）。
 * 32k 案例回归保障：configs/remote `deepseek-v4.1-flash-1214` maxTokens=32000 默认未
 * 锁定 → 域 5 修正照常下发，与旧行为等价。
 *
 * ── 触发点（不新增定时器，ADR-0190）─────────────────────────────────
 * 挂在 `ConfigService.refreshRemoteProviders()`（既有两个触发点：runtime 启动 30s 延迟
 * 单次、进设置 Provider 页），与 remote-config 各域同批执行。同步是纯读快照 + 内存比对，
 * 无变化即零写盘（noChange 早退），因此挂在设置页入口的代价可忽略。
 */
import type { IConfigStore } from './ports/config.js'
import type { ProviderExtrasAccessors, SetProviderInput } from './provider-config-helper.js'
import { isCatalogProvider } from './provider-catalog.js'
import { getBuiltinTemplateModels, isTaijiExtraProvider } from './provider-catalog-refresh.js'
import {
  loadProviderModelMetadata,
  getProviderMetadataEntry,
  applyProviderModelMetadata,
  type ProviderModelMetadataConfig,
  type ProviderModelMetadataEntry,
} from './remote-config/remote-provider-metadata.js'

export interface ExtraModelSyncDeps { // oe-exempt:20261122:framework:与 remote-provider-sync 的 RemoteProviderSyncDeps/Result 同族依赖注入面——接口先立单实现常态（本仓架构偏好），写入口收拢为注入的 setProvider，后续共享 provider 域同步变体时复用同形
  configStore: IConfigStore
  extrasStore?: ProviderExtrasAccessors
  /** provider 保存入口（生产 = ConfigService.setProvider：实例占用守卫三道都在它上面，与 UI 保存同一通道）。 */
  setProvider: (providerId: string, data: SetProviderInput) => Promise<unknown>
  /** 域 5 元数据缓存读取（默认 loadProviderModelMetadata 纯缓存读；测试注入内存补丁避免触盘）。 */
  loadMetadata?: () => ProviderModelMetadataConfig | undefined
}

export interface ExtraModelSyncResult { // oe-exempt:20261122:framework:同上（返回形状与 RemoteProviderSyncResult 对齐，调用方统一消费 updatedProviders）
  /** 实际发生了模型合并写盘的 provider id（无变化的不在列）。 */
  updatedProviders: string[]
}

/**
 * 快照模板条目 → models.json 模型条目（剥 null 键）。
 *
 * pi 的 models.json 可选字段一律不接受 null（cost/compat/thinkingLevelMap 等对象字段
 * 为 null 即拒载整个 provider）：快照模板对这些字段写 null 是「未声明」的表达，落盘
 * 形态必须是缺键。与 seedTaijiExtraInstanceModels 的剥除逻辑同源（两处共用同一语义，
 * 播种与刷新不得产出不同形态）。
 */
export function templateModelToDefinition(m: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(m)) {
    if (v === null) continue
    out[k] = v
  }
  return out
}

/**
 * 同步快照 builtin provider（taijiExtra ∪ pi catalog）已存在实例的模型：
 * - taijiExtra（附加段如 opendesign，不在 pi 上游 catalog）：快照模板 ⊕ 域 5 补丁全量
 *   物化进 models.json（同 id 未锁定覆盖 + 新 id 追加 + 不删除本地，唯一执行来源）。
 * - 非 taijiExtra 的 catalog provider：models.json 是 override 层，只物化本轮域 5 补丁
 *   覆盖的 id（补丁 models[].id ∪ removeModels；removeModels 项从非锁定实例项移除），
 *   无补丁 = 零物化零写盘——保持 override-only 不变量，不与直拉退位/快照目录争写。
 *
 * 只处理「models.json 里已存在该 provider 条目」的实例——**不创建新条目**（未添加的
 * provider 不出现在 pi 加载源里，凭空造条目会改变用户可见的 provider 集合）。圈定判据
 * = isCatalogProvider（快照成员全集单点，provider-catalog）；用户自建 provider
 * （快照外）不触碰。
 * 无变化 provider 走 noChange 早退，不写盘（防 mtime 抖动触发下游广播）。
 *
 * @returns 实际发生写盘的 provider id 列表（供调用方决定是否 broadcastProviderList）
 */
function hasNonEmptyModelId(m: Record<string, unknown>): boolean {
  return typeof m['id'] === 'string' && (m['id'] as string).trim() !== ''
}

interface TemplateSyncPlan { // oe-exempt:20261226:framework:单 provider 模板物化纯规划（圈定与移除集）
  skip: boolean
  template: Array<Record<string, unknown>>
  removeSet: Set<string>
}

function patchedIdSet(entry: ProviderModelMetadataEntry | undefined): Set<string> {
  return new Set([
    ...(entry?.models ?? []).map(m => m.id),
    ...(entry?.removeModels ?? []),
  ])
}

function inSyncScope(id: string, taijiExtra: boolean, patchedIds: ReadonlySet<string>): boolean {
  return taijiExtra || patchedIds.has(id)
}

function templateEntriesFor(
  providerId: string,
  entry: ProviderModelMetadataEntry | undefined,
  taijiExtra: boolean,
  patchedIds: ReadonlySet<string>,
): Array<Record<string, unknown>> {
  return applyProviderModelMetadata(getBuiltinTemplateModels(providerId), entry)
    .filter(m => inSyncScope(String(m.id), taijiExtra, patchedIds))
    .map(templateModelToDefinition)
    .filter(hasNonEmptyModelId)
}

function removeIdsSet(entry: ProviderModelMetadataEntry | undefined, taijiExtra: boolean): Set<string> {
  if (taijiExtra) return new Set()
  return new Set(entry?.removeModels ?? [])
}

/** 纯规划：taijiExtra 全量模板；非 taijiExtra 只取补丁 id 集合内条目与 removeModels 移除集。 */
function planTemplateSync(providerId: string, entry: ProviderModelMetadataEntry | undefined): TemplateSyncPlan {
  const taijiExtra = isTaijiExtraProvider(providerId)
  const patchedIds = patchedIdSet(entry)
  if (!taijiExtra && patchedIds.size === 0) return { skip: true, template: [], removeSet: new Set() }
  const template = templateEntriesFor(providerId, entry, taijiExtra, patchedIds)
  if (taijiExtra && template.length === 0) return { skip: true, template: [], removeSet: new Set() }
  return { skip: false, template, removeSet: removeIdsSet(entry, taijiExtra) }
}

function applyRemoveSet(byId: Map<string, Record<string, unknown>>, removeSet: ReadonlySet<string>): boolean {
  let removed = false
  for (const id of removeSet) {
    const cur = byId.get(id)
    if (cur && cur['userLocked'] !== true) {
      byId.delete(id)
      removed = true
    }
  }
  return removed
}

function isTemplateItemSatisfied(t: Record<string, unknown>, cur: Record<string, unknown> | undefined): boolean {
  if (!cur) return false // 新 id = 追加，非 no-op
  return Object.entries(t).every(([k, v]) => JSON.stringify(cur[k]) === JSON.stringify(v))
}

/** 合并计划到当前实例模型数组（纯）：removeSet 先删非锁定项，再按模板覆盖非锁定项，保留其余本地模型。 */
function mergeTemplatePlan(
  current: Array<Record<string, unknown>>,
  plan: TemplateSyncPlan,
): { models: Array<Record<string, unknown>>; changed: boolean; lockedIds: string[] } {
  const currentById = new Map(current.map(m => [String(m['id']), m]))
  const byId = new Map(currentById)
  const removed = applyRemoveSet(byId, plan.removeSet)
  const lockedIds: string[] = []
  for (const t of plan.template) {
    const tid = String(t['id'])
    if (byId.get(tid)?.['userLocked'] === true) {
      lockedIds.push(tid)
      continue
    }
    byId.set(tid, t)
  }
  // noChange 判据与 remote-provider-sync 同源：模板逐字段与现值 JSON 相等且无新 id；锁定项豁免。
  const lockedSet = new Set(lockedIds)
  const noChange = plan.template.every(t =>
    lockedSet.has(String(t['id'])) || isTemplateItemSatisfied(t, currentById.get(String(t['id']))),
  )
  return { models: [...byId.values()], changed: removed || !noChange, lockedIds }
}

async function syncOneBuiltinProvider(
  deps: ExtraModelSyncDeps,
  metadataConfig: ProviderModelMetadataConfig | undefined,
  providerId: string,
  current: Array<Record<string, unknown>>,
): Promise<string | undefined> {
  if (!isCatalogProvider(providerId)) return undefined
  const entry = getProviderMetadataEntry(metadataConfig, providerId)
  const plan = planTemplateSync(providerId, entry)
  if (plan.skip) return undefined
  const merged = mergeTemplatePlan(current, plan)
  if (!merged.changed) return undefined
  await deps.setProvider(providerId, { models: merged.models as NonNullable<SetProviderInput['models']> })
  if (merged.lockedIds.length > 0) {
    console.log(
      `[extra-model-sync] ${providerId}: ${merged.lockedIds.length} locked model(s) skipped: ${merged.lockedIds.join(', ')}`,
    )
  }
  return providerId
}

export async function syncBuiltinProviderModels(
  deps: ExtraModelSyncDeps,
): Promise<ExtraModelSyncResult> {
  const result: ExtraModelSyncResult = { updatedProviders: [] }
  const stored = deps.configStore.readModels().providers ?? {}
  // 远程元数据域读侧（纯缓存，不触网）：域坏配置已被 guard 拒用 → undefined，退化为纯快照。
  const metadataConfig = (deps.loadMetadata ?? loadProviderModelMetadata)()
  for (const providerId of Object.keys(stored)) {
    const current = (stored[providerId]?.models ?? []) as unknown as Array<Record<string, unknown>>
    const updated = await syncOneBuiltinProvider(deps, metadataConfig, providerId, current)
    if (updated !== undefined) result.updatedProviders.push(updated)
  }
  return result
}
