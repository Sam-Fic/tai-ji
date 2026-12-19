import { readFile } from 'node:fs/promises'

import { parseSessionContent, type Entry } from '@zhushanwen/session-core'

/**
 * zcode 锚的 entry 兜底定位（设计 session-reader-shared-core §3.1 第②步）。
 *
 * 定位链第②层：zcode manifest 直读（第①层，zcode-manifest.ts）缺位/残缺时，
 * 在候选主 session 文件里按 sa-id 扫 `subagent-record` custom entry，取其
 * `engineHandle.sessionRef`（zcode 形态 = `{sessionId, dbPath}`）。
 *
 * 边界承载（设计四要素登记）：本函数只认「候选文件列表」，越界语义（不做根内
 * 全扫、liveSessionDir 优先排序）由调用方构造候选集时决定——第一梯队只传
 * liveSessionDir 内的主 session 文件，越界查询返回 not-found 信号（undefined，
 * 调用方映射 `zcode_record_not_found` 错误码，§3.4）。
 */

/**
 * zcode 锚（zcode 引擎自描述定位符的 zcode 形态）。与 manifest 直读产出的锚同形；
 * `sessionRef` 写侧整体透传不枚举内部键（subagent-core subagent-entry.ts
 * engineHandle.sessionRef 注释），本单元按 zcode 形态校验并窄化为双键。
 */
export interface ZcodeAnchor {
  sessionId: string
  dbPath: string
}

/**
 * `subagent-record` custom entry 的 customType 值。
 *
 * 磁盘 JSONL 协议字符串（跨侧契约）：写侧单源 = subagent-core subagent-entry.ts 的
 * SUBAGENT_RECORD_CUSTOM_TYPE。reader 生产依赖范围不引 subagent-core（该包是
 * devDependency + vitest alias 形态），故按协议字符串本地持有；两侧漂移由
 * entry-anchor.test.ts 的跨包断言检查。
 */
const SUBAGENT_RECORD_CUSTOM_TYPE = 'subagent-record'

/**
 * v2 条目 data 的认识版本词表（W1 起 = 2）。与写侧 subagent-core
 * SUBAGENT_RECORD_ENTRY_VERSION 同值、同「本地持有 + 测试检查漂移」模式——写侧
 * 再升 v3 时本检查先红，提醒评估新版本的锚读取范围。
 */
const SUBAGENT_RECORD_ENTRY_V2 = 2

/**
 * 从单条 entry 提取 zcode 锚。形状校验窄而严，任一不满足 = 该条不算命中（返回
 * undefined，调用方继续扫——缺键条目不遮蔽更早的完整条目）：
 * - `type === 'custom'` ∧ `customType === 'subagent-record'`
 * - 版本/判别键（schema 版本检查，不认识的版本跳过而非猜测——写侧
 *   subagent-entry.ts classifySubagentEntryData v2-only 同口径）：
 *   `data.v === 2` ∧ `data.kind === 'settled'`（W1 注册/终态两条小条目——
 *   **锚只取自终态条**：registered 条目不携带 engineHandle，且设计 D1 裁决
 *   「sessionRef 双键取自终态条」；kind 非法 = unknown-kind 跳过。v1 全量快照形态
 *   已随兼容层删除，不再命中，2026-09-30 登记 §3.3）；
 * - `data.id === saId`（record id 即 sa-id，subagent-access.ts `sa-${uuid}`）
 * - `engineHandle.sessionRef.sessionId` / `.dbPath` 均为非空 string（F8 双键齐判据的
 *   锚字段部分；pi record 的 sessionRef 无 dbPath → 天然不命中，无需 engine 判别）
 */
function zcodeAnchorOfEntry(entry: Entry, saId: string): ZcodeAnchor | undefined {
  if (entry.type !== 'custom' || entry.customType !== SUBAGENT_RECORD_CUSTOM_TYPE) return undefined
  const data: unknown = entry.data
  if (typeof data !== 'object' || data === null) return undefined
  const d = data as Record<string, unknown>
  if (d.id !== saId) return undefined
  if (!isAnchorEligibleRecordEntryVersion(d)) return undefined
  return extractZcodeSessionRefAnchor(d.engineHandle)
}

/** [zcodeAnchorOfEntry 拆分] 条目形态判别：当前版本终态条（registered 条目不携带
 *  engineHandle，且设计 D1 裁决「sessionRef 双键取自终态条」；kind 非法 = 跳过。
 *  v1 全量快照形态已随兼容层删除，不再命中）。 */
function isAnchorEligibleRecordEntryVersion(d: Record<string, unknown>): boolean {
  return d.v === SUBAGENT_RECORD_ENTRY_V2 && d.kind === 'settled'
}

/** [zcodeAnchorOfEntry 拆分] engineHandle.sessionRef 双键提取（sessionId/dbPath
 * 均非空 string 才命中；pi record 的 sessionRef 无 dbPath → 天然不命中）。 */
function extractZcodeSessionRefAnchor(engineHandle: unknown): ZcodeAnchor | undefined {
  if (typeof engineHandle !== 'object' || engineHandle === null) return undefined
  const ref: unknown = (engineHandle as Record<string, unknown>).sessionRef
  if (typeof ref !== 'object' || ref === null) return undefined
  const r = ref as Record<string, unknown>
  const { sessionId, dbPath } = r
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  if (typeof dbPath !== 'string' || dbPath === '') return undefined
  return { sessionId, dbPath }
}

/**
 * 在候选主 session 文件里按 sa-id 定位 zcode 锚。
 *
 * 取条语义（设计 §2.5 裁决，subagent-core collectLastRecordEntries 逐字同构——
 * 「主 session 全文 → 每 id 末条 record data」，subagent-store-rebuild.ts:212-227）：
 * 同一 sa-id 每次状态迁移写一条全量快照 entry 且 sessionRef 每轮覆写（F16），故
 * 同文件内后条覆盖前条 = 文件顺序末条。**禁止另创取首条/合并语义**（附录 B-6）。
 * W1 v2 双形态下末条锚定语义不变：registered 条目不命中（无 engineHandle），
 * 「末条」= 最后一条可命中的 v1 快照条或 v2 终态条（v2 settled 条目也随 reopen
 * 多轮各写一条，后写覆盖前写，与 v1 覆写同构）。
 *
 * 多候选文件：按候选列表顺序逐文件扫，文件内有命中锚（含末条裁决后）即止——
 * 候选顺序 = 调用方声明的优先级（liveSessionDir 优先），不跨文件合并。
 *
 * 行级容错：坏行（非法 JSON/缺 type/id）由基座 parseSessionContent 跳过继续；message
 * 存在但 role 不在词表时基座整文件解析抛 UnknownMessageRoleError（fail-fast，不静默
 * 丢内容）——readParsedEntriesBestEffort 把两类读失败（IO / 解析 fail-fast）统一收敛为
 * undefined，候选跳过。
 *
 * 候选文件读失败（不存在/不可读/解析 fail-fast）= 该候选无命中，跳过继续下一候选；
 * 本函数契约是「锚或 not-found」，IO 错误同样收敛到 not-found 信号（调用方映射错误码），
 * 不向上抛。
 *
 * 读取用 node:fs/promises 的 async readFile——本函数跑在 pi 扩展进程内，同步
 * readFileSync 全文读入会阻塞事件循环（同函数族 classifyIncompleteEntryAnchor
 * 同形态；对照 readSessionHeaderIdSync 只在首行 4KB 有界读时才允许同步）。
 *
 * @returns 命中的锚；所有候选均未命中（或全部候选不可读/解析失败）→ undefined（not-found 信号）
 */
export async function findZcodeEntryAnchor(
  candidateFiles: readonly string[],
  saId: string,
): Promise<ZcodeAnchor | undefined> {
  for (const file of candidateFiles) {
    const entries = await readParsedEntriesBestEffort(file)
    if (entries === undefined) continue
    let anchor: ZcodeAnchor | undefined
    for (const entry of entries) {
      const hit = zcodeAnchorOfEntry(entry, saId)
      if (hit !== undefined) anchor = hit
    }
    if (anchor !== undefined) return anchor
  }
  return undefined
}

/**
 * 读 session 文件并解析为 entries 的 best-effort 形态：读取失败（不存在/不可读）或
 * 解析 fail-fast（message 存在但 role 不在词表等）都返回 undefined——候选扫描语境的
 * 容错读（失败候选不贡献结果）；需要显式报错的主读链不走本函数（tool-handler
 * safeParse 把解析错误转为带 👉 的工具错误）。
 */
export async function readParsedEntriesBestEffort(file: string): Promise<Entry[] | undefined> {
  let content: string
  try {
    content = await readFile(file, 'utf8')
  } catch {
    return undefined
  }
  try {
    return parseSessionContent(content).entries
  } catch {
    return undefined
  }
}
