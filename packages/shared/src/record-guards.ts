/**
 * 通用 record 形状守卫（unknown → Record<string, unknown> 收窄）。
 *
 * 为什么驻留 shared：这些是纯形状校验，零领域语义——只回答「这个 unknown 是不是对象」。
 * 消费方跨三个层：能力层（quota-fetchers 的 wire 解析）、runtime 域（remote-config 的
 * 远程配置 guard、subagent-control 帧解析、MCP 配置读侧）、以及 shared 自身的配置
 * guard（retry-rules / quota-presets）。落在任一功能域包（如配额域）会让无关域反向
 * 依赖该域并复制本地副本（dmg-r1-3 的成因）；落在 runtime 又让能力层与扩展够不到。
 *
 * 三档语义，勿互相替代：
 * - isRecord：非 null object，**数组也放行**——「后面还要逐字段校验」的场景用它；
 * - isPlainRecord：非 null 且非数组——「id → 条目」映射段专用。映射段若收数组，
 *   Object.entries 会以数组下标（"0"、"1"）为 id 把条目静默送进下游（card-04-1 漏口）；
 * - isOptionalField：可选字段缺失（undefined）放行，存在则必须匹配 kind（RT-7#5
 *   字段级 guard 语义——防 `"500"` 等字符串数值被静默接受产错数据）。仅用于 wire 形态
 *   已实测稳定的字段；数值字段的宽松归一（数值串也接受）另有 `numericField` 族。
 *
 * 注：`quota-presets.ts` 的 `isOptionalPrimitiveField(record, key, type)` 是三参数
 * 访问器形态（取键再校验），不是本文件的 `isOptionalField(value, kind)`（值直接校验）；
 * 两者签名不同，勿合并。
 */

/** shape guard 公共前置：v 是非 null 对象（数组放行）。 */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

/** shape guard 公共前置：v 是 plain object（非 null 且非数组）。映射段专用，见文件头。 */
export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** shape guard 共享谓词：可选字段缺失（undefined）合法放行，存在则必须匹配 kind。 */
export function isOptionalField(v: unknown, kind: 'number' | 'string' | 'boolean'): boolean {
  return v === undefined || typeof v === kind
}
