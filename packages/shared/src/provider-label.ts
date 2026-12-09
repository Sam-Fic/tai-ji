/**
 * Provider 渠道标签纯投影（provider-instance-identity K3）：同一 providers 列表内的
 * id → 展示标签单点产出。
 *
 * 为什么驻留 shared：ProviderInfo 定义处持有投影规则，ui / renderer / core 三层都已
 * import shared——设置页行名、路由页各标签位与模型选择器分组标题共用同一产出，杜绝
 * 各消费点自行拼接 `name (id)` 造成跨表面标签形态漂移（同名行在路由页带 id 而选择器
 * 不带的分叉）。标签只是渲染串，任何保存载荷仍按 providerId 工作（协议层校验在
 * extension-protocol aggregation），标签不进载荷。
 *
 * 规则：
 * - name 非字符串（models.json 手工编辑产物，读侧无逐条校验）或 trim 后空白 → 标签 = id；
 * - 同列表内 name trim 归一后全等（大小写敏感；扩大到大小写不敏感/模糊匹配属误伤面，
 *   显式不做；首尾空格差异参与碰撞判定——HTML 折叠空白后视觉同名不可辨）的行 ≥2 →
 *   `${name} (${id})`；
 * - 其余 → name trim 原值。所有返回标签均无首尾空白（展示层本就折叠空白，trim 无信息
 *   损失；保留空白会让「trim 归一碰撞」与「显示原值」在同一函数里自相矛盾）。
 * kind='aggregation'（路由聚合条目，无渠道身份）整体排除：不产出标签、不参与同名判定。
 * 纯函数零 IO；碰撞判定只依赖传入的同一份列表，无时序假设。
 *
 * 入参取结构化最小形状（id/name 必需、kind 可选）：core RoutePageProviderIndex 等
 * 消费子集（Pick<ProviderInfo,...>）可直接传入，消费点无需伪造 status 等未用字段。
 */
import type { ProviderId, ProviderInfo } from './provider'

export type ProviderLabelRow = Pick<ProviderInfo, 'id' | 'name'> & Partial<Pick<ProviderInfo, 'kind'>>

// 同名消歧触发线：同列表内 trim 归一全等的行达到 2 行即视为视觉同名不可辨（HTML 折叠
// 空白后用户无法区分），须附 id 后缀；1 行唯一时直接展示原值。
const DUPLICATE_NAME_THRESHOLD = 2

export function buildProviderLabelIndex(providers: readonly ProviderLabelRow[]): Map<ProviderId, string> {
  const eligible = providers.filter((p) => p.kind !== 'aggregation')
  // 碰撞判定键 = name.trim()（trim 归一，F-G2-2）；非字符串 name 视同空白（F-G2-1：
  // unknown 中转绕开类型系统恒真收窄，运行时防御不靠 as 断言）。
  const nameOf = (p: ProviderLabelRow): string => {
    const raw: unknown = p.name
    return typeof raw === 'string' ? raw.trim() : ''
  }
  const nameCounts = new Map<string, number>()
  for (const p of eligible) {
    const name = nameOf(p)
    if (name === '') continue
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
  }
  const labels = new Map<ProviderId, string>()
  for (const p of eligible) {
    const name = nameOf(p)
    if (name === '') {
      labels.set(p.id, p.id)
      continue
    }
    labels.set(p.id, (nameCounts.get(name) ?? 0) >= DUPLICATE_NAME_THRESHOLD ? `${name} (${p.id})`.trim() : name)
  }
  return labels
}
