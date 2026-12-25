/**
 * 派发模型档位（model tiers）契约纯模块——零依赖、零 IO、零 env，单列子入口不进
 * 桶出口（aggregation / provider-store-paths 同型：自足纯模块 + 顶层 exports 语义
 * 子入口，dist 对应物见 tsup entry）。
 *
 * 领域（设计 E1-E7）：档位 = 用户自定义的「id → 模型 + 可选自带思考档」映射，按会话
 * 各自生效（会话覆盖文件整表取代全局默认表）。本模块承载两份档位文件共用的契约：
 * 文件形态（`ModelTierTable`）、写侧校验（`validateModelTiers`）、读侧解析
 * （`parseModelTierTable`）、生效表三态（`resolveEffectiveTable`）、档位引用展开
 * （`expandTierRef`）与进程级解析槽（`MODEL_TIER_RESOLVER_SLOT_KEY`）。model 字段的
 * `provider/modelId` 判据消费同包 model-ref 单源（isPureModelRef，白名单透传调用方
 * 枚举），本文件不再自持正则（B-1：手写正则比派发侧判据窄，拒收多斜杠与含非
 * level 冒号的合法 modelId）。仍零外部依赖（model-ref 是同包纯模块）。
 *
 * 为什么 thinkingLevel 枚举由调用方传入（D2 裁决 1）：本包零运行时依赖，不复制第四份
 * 枚举（仓内已有 subagent-core THINKING_ORDER / shared PI_THINKING_LEVELS /
 * session-manager THINKING_LEVELS 三份同值副本）——写侧（validateModelTiers）与读侧
 * （parseModelTierTable）各由调用方传自己的同源常量：写侧 runtime 传 PI_THINKING_LEVELS，
 * 读侧唯一读入口 readEffectiveModelTiers（subagent-core，全读点单源）传 THINKING_ORDER，
 * 本模块只做「∈ 调用方枚举」的成员判定。读侧也闸枚举（B-P1）：手改文件绕过写侧校验，
 * 非法值（换行/标签原文）会在注入段跨行破坏「一行一条目」不变量——整表 invalid + reason。
 *
 * 为什么档位 id 形态收窄到 `^[a-z][a-z0-9_-]{1,23}$`（F16）：解析判据「含 `/` 即
 * 具体模型串」要求 id 不含 `/`；模型目录匹配是大小写敏感全等，id 放开大小写会制造
 * 「Lite ≠ lite」双名误配；id 进 LLM 工具参数与注入段，与 pi 生态系统词汇一致取
 * 小写。名称/数量不设词汇表（G9：纯用户数据，代码零档位名词汇）。
 */

import { isPureModelRef, parseModelRef } from './model-ref'

/** 文件 `version` 字段的唯一合法值（读侧只认 1，其他版本按 invalid，不迁移）。 */
export const MODEL_TIERS_VERSION = 1

/** 档位文件名（两份同构文件共用：全局默认与会话覆盖）。本地常量不导出（R1-N10：
 * 零外部引用——路径公式 getModelTiersConfigPath 是唯一拼装点，外部拿路径经它推导）。 */
const MODEL_TIERS_FILENAME = 'model-tiers.json'

/**
 * 派发工具 `model` 字段的档位用法句（E16 六处 description 共享单源，F13）：追加在
 * subagent_start / subagent_set_model / workflow_run / workflow_control(resume) /
 * create_managed_session / set_session_model 六处 description 末尾，消除「只认
 * provider/modelId」现文案与注入段的指引矛盾。api.md 契约句逐字单源——文案漂移
 * 会让六处工具对 LLM 的说法分叉；不删各处既有 provider/modelId / CASE-SENSITIVE
 * 字样（session-manager tool-schema.test.ts 依赖断言）。
 *
 * 第二句描述裸名失败形态（档位门不终审裁决）：裸 id 未命中档位表时透传既有
 * concrete-ref 裁决链（pi 目录断言 / 引擎 validateModel / session-manager available
 * 清单），错误携带可用档位清单（tierMissHintLine 语境行）与 concrete-ref 候选；
 * tier_table_invalid 是唯一仍以档位错误码终审的形态（表坏 = 真故障）。
 */
export const MODEL_TIER_USAGE_HINT =
	'The model value may also be a tier id listed in <available_model_tiers> for this session; taiji expands it to the concrete model and thinking level shown. '
	+ 'A bare id (no "/") that is not a tier of this session is not rejected by the tier lookup — it falls through to the concrete-ref exact-match checks, and the resulting error lists the session\'s available tier ids (when any) plus the concrete-ref candidates; a corrupted tier table fails with the tier_table_invalid code.'

/**
 * 档位 id 形态：2–24 字符、小写字母开头、只含小写字母/数字/下划线/连字符——构造性
 * 排除 `/` 与 `:`（与「含 `/` 即具体模型串」的解析判据、`provider/id:level` 后缀
 * 语法无歧义）。
 */
export const MODEL_TIER_ID_PATTERN = /^[a-z][a-z0-9_-]{1,23}$/


/** 单个档位：id + 展开目标模型（`provider/modelId`，不带 `:level`）+ 可选自带思考档。 */
export interface ModelTier { // oe-exempt:20261220:framework:档位文件持久化契约类型先立（schema 单实现是契约常态），多形态无需求
	id: string
	model: string
	/** 缺省 = 派发时该模型最高可用档（钳制语义归派发侧模型解析）。 */
	thinkingLevel?: string
}

/** 档位表文件形态（全局默认与会话覆盖两份文件同构）。 */
export interface ModelTierTable { // oe-exempt:20261220:framework:档位文件持久化契约类型先立（schema 单实现是契约常态），多形态无需求
	version: typeof MODEL_TIERS_VERSION
	tiers: ModelTier[]
}

/** 写侧校验结果：ok 携带规范化表（version 已补齐）；errors 逐条可读，直接进错误信封。 */
export type ModelTiersValidation =
	| { ok: true; table: ModelTierTable }
	| { ok: false; errors: string[] }

/**
 * model 字段拒绝 reason 单源（写侧 errors 与读侧 reason 共用一份措辞——两侧文案
 * 漂移会让同一非法值在保存与读回两条链路上说法不一）。分形拒因：
 * - 非 string：笼统形态要求；
 * - `:level` 白名单后缀（parseModelRef 剥出档位）：只对真带白名单后缀的值说
 *   「不带 :level 后缀」（B-1：旧文案对一切拒值都这么说，多斜杠/含冒号 id 被误
 *   指引去删后缀）；恢复动作指向 tier.thinkingLevel 字段（档位思考档的落点）；
 * - 其余（缺 provider 段 / 空 id 段 / 含空白）：形态要求（首个 `/` 切分、两段非空、
 *   无空白；id 自身可含 `/` 与非白名单冒号如 ollama tag）。
 */
function modelRefRejectReason(model: unknown, opts: { allowedThinkingLevels: readonly string[] }): string {
  if (typeof model !== 'string') return 'must be a "provider/modelId" ref'
  const parsed = parseModelRef(model, { allowedThinkingLevels: opts.allowedThinkingLevels })
  if (parsed.thinkingLevel !== undefined) {
    return (
      `must be a "provider/modelId" ref without a ":${parsed.thinkingLevel}" suffix ` +
      `(put the level in the tier's "thinkingLevel" field instead)`
    )
  }
  return (
    'must be a "provider/modelId" ref (the first "/" splits provider and id; both segments non-empty, ' +
    'no whitespace; the id itself may contain "/" and non-level colons like ollama tags)'
  )
}

/**
 * 写侧校验（runtime 唯一写方在落盘前调用；B7 语义单源）。
 *
 * input 接受两种形态：`ModelTier[]` 数组，或 `{ tiers: ModelTier[] }`（带 version 时
 * 必须 = 1）。校验项：id 形态（MODEL_TIER_ID_PATTERN）、表内唯一、model 为
 * `provider/modelId` 两段且无 `:level` 后缀、thinkingLevel ∈ opts.allowedThinkingLevels
 * （调用方传入枚举，见文件头 D2 裁决）。空表合法（= 清空档位）。
 */
export function validateModelTiers(
  input: unknown,
  opts: { allowedThinkingLevels: readonly string[] },
): ModelTiersValidation {
  const extracted = extractTiersInput(input)
  if (!extracted.ok) return extracted
  const { tiers, version } = extracted
  const errors: string[] = []
  if (version !== MODEL_TIERS_VERSION) {
    errors.push(`version must be ${MODEL_TIERS_VERSION}, got ${JSON.stringify(version ?? null)}`)
  }
  const seen = new Set<string>()
  for (let i = 0; i < tiers.length; i++) {
    errors.push(...validateTierEntry(tiers[i], `tiers[${i}]`, seen, opts))
  }
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    table: { version: MODEL_TIERS_VERSION, tiers: (tiers as ModelTier[]).map(normalizeTierProjection) },
  }
}

/** 输入形态抽取（数组 / `{tiers}` 对象两种；其余 = errors 单条）。version 带出供主函数校验。 */
function extractTiersInput(
  input: unknown,
): { ok: true; tiers: unknown[]; version: unknown } | { ok: false; errors: string[] } {
  if (Array.isArray(input)) {
    return { ok: true, tiers: input, version: MODEL_TIERS_VERSION }
  }
  if (typeof input === 'object' && input !== null && Array.isArray((input as { tiers?: unknown }).tiers)) {
    return {
      ok: true,
      tiers: (input as { tiers: unknown[] }).tiers,
      version: (input as { version?: unknown }).version ?? MODEL_TIERS_VERSION,
    }
  }
  return { ok: false, errors: ['input must be a tier array or an object with a "tiers" array'] }
}

/** 单条目写侧校验（错误全量收集，不短路——写侧 errors 逐条可读直接进错误信封）。 */
function validateTierEntry(
  entry: unknown,
  at: string,
  seen: Set<string>,
  opts: { allowedThinkingLevels: readonly string[] },
): string[] {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return [`${at} must be an object with id/model`]
  }
  const errors: string[] = []
  const { id, model, thinkingLevel } = entry as Record<string, unknown>
  if (typeof id !== 'string' || !MODEL_TIER_ID_PATTERN.test(id)) {
    errors.push(
      `${at}.id ${JSON.stringify(id ?? null)} must match /^[a-z][a-z0-9_-]{1,23}$/ (2-24 chars, lowercase first letter, no "/" or ":")`,
    )
  } else if (seen.has(id)) {
    errors.push(`${at}.id ${JSON.stringify(id)} is duplicated in the tier table`)
  } else {
    seen.add(id)
  }
  if (typeof model !== 'string' || !isPureModelRef(model, opts)) {
    errors.push(`${at}.model ${JSON.stringify(model ?? null)} ${modelRefRejectReason(model, opts)}`)
  }
  if (thinkingLevel !== undefined) {
    if (typeof thinkingLevel !== 'string' || !opts.allowedThinkingLevels.includes(thinkingLevel)) {
      errors.push(
        `${at}.thinkingLevel ${JSON.stringify(thinkingLevel ?? null)} is not one of the allowed levels: ${opts.allowedThinkingLevels.join(', ')}`,
      )
    }
  }
  return errors
}

// ---- 被拒字段型 reason 摘要（C-P11 单源；runtime 写服务与 pi 注入器共用）----

/**
 * 被拒字段型 reason 词形（C-P11 结构化摘要的解析对象）：`<字段路径> <JSON 字符串字面量>
 * <静态判据尾串>`——id/model/thinkingLevel 被拒错误共用此形（上方校验器单源产出，
 * 字面量恒 JSON.stringify 单行产物）。只匹配字符串字面量：被拒值可携带密钥样串的
 * 就是用户手填的字符串字段；非字符串字面量（null/数字/对象）无脱敏面，不匹配即
 * 原文透传。单源下沉（S-1）：reason 词形生产者是本文件校验器，runtime 写服务与
 * subagent-workflow 注入器的日志摘要共用本 helper，不再各留镜像副本（改词形只改
 * 此处，两侧消费构造性同步）。
 */
export const REJECTED_FIELD_REASON_RE = /^([\w.[\]]+) ("(?:[^"\\]|\\.)*") (.+)$/

/** 字面量对应的被拒值长度（字符串字面量解引号后长度；非字符串/解析失败保底字面量长度）。 */
export function rejectedValueLen(literal: string): number {
  try {
    const parsed: unknown = JSON.parse(literal)
    if (typeof parsed === 'string') return parsed.length
  } catch {
    // 形态外输入防线（正常仅来自校验器 JSON.stringify 产物，必为合法 JSON）：
    // 摘要降级为字面量长度，不阻断读链。
    return literal.length
  }
  return literal.length
}

/**
 * 损坏原因的日志摘要（C-P11 结构化形态）：`<字段路径>: rejected (valueLen=<N>) <静态
 * 判据尾串>`。只留字段路径、被拒值长度与判据文本，不携带任何被拒字段原值片段——
 * 截断≠脱敏（原值位于 reason 开头，前 N 字符截断照样整段进日志）；UI 错误态仍带
 * reason 全文（B18 显式错误态），本摘要只服务日志出口。无字段路径的结构性 reason
 * （"not an object with version/tiers" 等）本身不含用户值，原样透传。
 */
export function summarizeReasonForLog(reason: string): string {
  const match = REJECTED_FIELD_REASON_RE.exec(reason)
  if (match === null) return reason
  const [, fieldPath, literal, causeTail] = match
  return `${fieldPath}: rejected (valueLen=${rejectedValueLen(literal)}) ${causeTail}`
}

/** 读侧解析结果：ok 携带表；reason 单条可读（首错 + 超量计数），进 invalid 快照与日志。 */
export type ModelTierTableParse =
	| { ok: true; table: ModelTierTable }
	| { ok: false; reason: string }

/**
 * 读侧解析（已 JSON.parse 的文件内容）：`version` 必须 = 1（其他版本按 invalid 不猜、
 * 不迁移——非功能设计「存储格式演进」条）；条目校验与写侧同规（首错即 reason），
 * thinkingLevel 查形态也查枚举（∈ opts.allowedThinkingLevels——读侧不持枚举（文件头
 * D2 裁决），枚举由唯一读入口 readEffectiveModelTiers 传 THINKING_ORDER；手改文件
 * 绕过写侧校验的非法值在此整表拒收，堵换行/标签原文进注入段），非法 = 整表 invalid +
 * reason，不静默截断不部分采信。
 */
export function parseModelTierTable(
  raw: unknown,
  opts: { allowedThinkingLevels: readonly string[] },
): ModelTierTableParse {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: 'not an object with version/tiers' }
  }
  const { version, tiers } = raw as Record<string, unknown>
  if (version !== MODEL_TIERS_VERSION) {
    return {
      ok: false,
      reason: `unsupported version ${JSON.stringify(version ?? null)} (expected ${MODEL_TIERS_VERSION})`,
    }
  }
  if (!Array.isArray(tiers)) {
    return { ok: false, reason: '"tiers" is not an array' }
  }
  const seen = new Set<string>()
  for (let i = 0; i < tiers.length; i++) {
    const reason = parseTierEntry(tiers[i], `tiers[${i}]`, seen, opts)
    if (reason !== undefined) return { ok: false, reason }
  }
  return {
    ok: true,
    table: { version: MODEL_TIERS_VERSION, tiers: (tiers as ModelTier[]).map(normalizeTierProjection) },
  }
}

/** 单条目读侧校验（首错即 reason 返回，不部分采信）。 */
function parseTierEntry(
  entry: unknown,
  at: string,
  seen: Set<string>,
  opts: { allowedThinkingLevels: readonly string[] },
): string | undefined {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return `${at} must be an object with id/model`
  }
  const { id, model, thinkingLevel } = entry as Record<string, unknown>
  if (typeof id !== 'string' || !MODEL_TIER_ID_PATTERN.test(id)) {
    return `${at}.id ${JSON.stringify(id ?? null)} must match /^[a-z][a-z0-9_-]{1,23}$/`
  }
  if (seen.has(id)) {
    return `${at}.id ${JSON.stringify(id)} is duplicated in the tier table`
  }
  seen.add(id)
  if (typeof model !== 'string' || !isPureModelRef(model, opts)) {
    return `${at}.model ${JSON.stringify(model ?? null)} ${modelRefRejectReason(model, opts)}`
  }
  return thinkingLevelParseFailure(thinkingLevel, at, opts)
}

/** 读侧 thinkingLevel 三段拒因（缺席放行；非串/空串与枚举外分形文案与写侧同源）。 */
function thinkingLevelParseFailure(
  thinkingLevel: unknown,
  at: string,
  opts: { allowedThinkingLevels: readonly string[] },
): string | undefined {
  if (thinkingLevel === undefined) return undefined
  if (typeof thinkingLevel !== 'string' || thinkingLevel === '') {
    return `${at}.thinkingLevel must be a non-empty string when present`
  }
  if (!opts.allowedThinkingLevels.includes(thinkingLevel)) {
    return `${at}.thinkingLevel ${JSON.stringify(thinkingLevel)} is not one of the allowed levels: ${opts.allowedThinkingLevels.join(', ')}`
  }
  return undefined
}

/**
 * 统一投影（C-8）：写侧 normalize 与读侧 parse 同一投影 `= {id, model,
 * thinkingLevel?}`——schema 外多余键两侧一致剥除（旧实现无 level 剥 extra、有 level
 * 原样保留 extra 的偶然不对称退役）。多余键不升级为 invalid（宽容读，逐字段值校验
 * 照常；未知键无语义，投影丢弃即可），保证读回形态与写侧规范化字节一致。
 */
function normalizeTierProjection(tier: ModelTier): ModelTier {
  return tier.thinkingLevel === undefined
    ? { id: tier.id, model: tier.model }
    : { id: tier.id, model: tier.model, thinkingLevel: tier.thinkingLevel }
}

// ---- 路径公式 ---------------------------------------------------------------

/** 零依赖路径拼接（provider-store-paths joinPath 同款纯实现；本模块零 node 内置 import）。 */
function joinPath(base: string, ...segments: string[]): string {
  const sep = base.includes('\\') ? '\\' : '/'
  const head = base.endsWith('/') || base.endsWith('\\') ? base : base + sep
  return head + segments.join(sep)
}

/**
 * 全局默认档位表绝对路径：`<agentDir>/config/model-tiers.json`（与 providers.json
 * 同目录的 taiji 扩展域配置惯例——getProviderExtrasPath 同款）。
 *
 * @param agentDir pi agent 目录（runtime 传 getPiAgentDir()，pi 子树传官方
 *   getAgentDir()，托管形态下两者同值）
 */
export function getModelTiersConfigPath(agentDir: string): string {
  return joinPath(agentDir, 'config', MODEL_TIERS_FILENAME)
}

// ---- 生效表三态解析（E3）-----------------------------------------------------

/** 单份档位文件的读取结果（IO 由调用方做，本模块零 fs）：missing = 文件不存在。 */
export type ModelTiersFileRead =
	| { kind: 'missing' }
	| { kind: 'content'; raw: string; /** 内容来源路径（invalid 态回填用） */ path: string }

/**
 * 生效表读取三态（注入段与派发解析共用同一读结果——知识与决策同地）：
 * - ok：生效表（source = 取代来源；会话覆盖存在即整表取代，不逐条合并）
 * - empty：两份文件都不存在（source none）
 * - invalid：生效文件存在但损坏——**不回落另一张表**（B9：回落会让注入段与派发解析
 *   各自看到不同的表，无从归因），path + reason 显式带上。
 */
export type ModelTierTableRead =
	| { status: 'ok'; source: 'session' | 'global'; table: ModelTierTable }
	| { status: 'empty'; source: 'none' }
	| { status: 'invalid'; source: 'session' | 'global'; path: string; reason: string }

/**
 * 生效表解析纯函数：会话文件存在 → 其内容三态；不存在 → 全局文件三态；都不存在 →
 * empty。存在但损坏（非法 JSON / version ≠ 1 / schema 外 / thinkingLevel 非法枚举）=
 * invalid，不回落。thinkingLevel 枚举由调用方传入（D2 裁决 1，同 parseModelTierTable）。
 */
export function resolveEffectiveTable(
  session: ModelTiersFileRead,
  global: ModelTiersFileRead,
  opts: { allowedThinkingLevels: readonly string[] },
): ModelTierTableRead {
  if (session.kind === 'content') {
    const parsed = parseFileRead(session, opts)
    return parsed.ok
      ? { status: 'ok', source: 'session', table: parsed.table }
      : { status: 'invalid', source: 'session', path: session.path, reason: parsed.reason }
  }
  if (global.kind === 'content') {
    const parsed = parseFileRead(global, opts)
    return parsed.ok
      ? { status: 'ok', source: 'global', table: parsed.table }
      : { status: 'invalid', source: 'global', path: global.path, reason: parsed.reason }
  }
  return { status: 'empty', source: 'none' }
}

/** 单份文件解析：missing → undefined（交给下一张表）；content → 解析结果。 */
function parseFileRead(
  read: ModelTiersFileRead & { kind: 'content' },
  opts: { allowedThinkingLevels: readonly string[] },
): ModelTierTableParse {
  let data: unknown
  try {
    data = JSON.parse(read.raw)
  } catch (err) {
    return { ok: false, reason: `invalid JSON (${err instanceof Error ? err.message : String(err)})` }
  }
  return parseModelTierTable(data, opts)
}

// ---- 档位引用展开（E2）-------------------------------------------------------

export type TierResolutionErrorCode = 'tier_not_found' | 'no_tiers' | 'tier_table_invalid'

/**
 * 档位未命中可透传判据（单源；subagent-core 派发链与 expandTierParam 共用）：
 * no_tiers / tier_not_found 只证「该串不是本会话档位」，不证「该串非法」——裸 id 应
 * 交各域既有 concrete-ref 裁决链终审（pi 目录断言 / 非 pi 引擎 validateModel /
 * session-manager available 清单）。不在透传列：tier_table_invalid（表坏 = 生效表
 * 语义未知，透传 = 掩盖真故障）。
 */
export function isAdjudicableTierMiss(resolution: ModelTierResolution): boolean {
  return (
    resolution.kind === 'error' &&
    (resolution.code === 'no_tiers' || resolution.code === 'tier_not_found')
  )
}

/**
 * 档位引用展开结果：`model` = 含 `/` 的具体模型串透传；`tier` = 命中展开（thinkingLevel
 * 为档位自带值，工具显式值优先的合成在派发侧）；`error` = 三类失败信封（message 含
 * 恢复动作，零派发）。
 */
export type ModelTierResolution =
	| { kind: 'model'; ref: string }
	| { kind: 'tier'; id: string; model: string; thinkingLevel?: string }
	| { kind: 'error'; code: TierResolutionErrorCode; message: string; availableTierIds: string[] }

/**
 * 档位引用展开单点（五个派发入口语义同源）：入参含 `/` → 具体模型串原样透传（档位表
 * 存在也不劫持）；否则按会话生效表查 id——命中展开为 `provider/modelId` + 档位自带
 * thinkingLevel；未命中按表三态分三类失败信封。
 */
export function expandTierRef(read: ModelTierTableRead, raw: string): ModelTierResolution {
  if (raw.includes('/')) return { kind: 'model', ref: raw }
  if (read.status === 'invalid') {
    return {
      kind: 'error',
      code: 'tier_table_invalid',
      message:
				`The model tier table is invalid (${read.path}: ${read.reason}). ` +
				'Repair the file, or reset the session override via the composer tier popover (restores the global default). No dispatch was performed.',
      availableTierIds: [],
    }
  }
  const tiers = read.status === 'ok' ? read.table.tiers : []
  if (read.status !== 'ok' || tiers.length === 0) {
    return {
      kind: 'error',
      code: 'no_tiers',
      message:
				`model "${raw}" is not a tier (this session has no model tiers configured). ` +
				'Pass a concrete "provider/modelId[:thinkingLevel]" instead; to define tiers, add them in the composer tier popover or Settings › Model tiers '
				+ '(UI labels follow the app language), then use a tier id from <available_model_tiers>.',
      availableTierIds: [],
    }
  }
  const hit = tiers.find((t) => t.id === raw)
  if (hit === undefined) {
    const available = [...tiers].map((t) => t.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    return {
      kind: 'error',
      code: 'tier_not_found',
      message:
				`model "${raw}" is not a model tier of this session and not a "provider/modelId" ref. ` +
				`Available tiers: ${available.join(', ')} (see <available_model_tiers>). ` +
				'Pass one of the listed tier ids, or pass a concrete "provider/modelId[:thinkingLevel]".',
      availableTierIds: available,
    }
  }
  return {
    kind: 'tier',
    id: hit.id,
    model: hit.model,
    ...(hit.thinkingLevel !== undefined ? { thinkingLevel: hit.thinkingLevel } : {}),
  }
}

/**
 * 档位溯源行单源（api.md 错误回执表第 4 行「前置一行 tier "<id>" → "<configured model>"
 * 的文案单源）：壳路径（ModelConfigService.expandTierOrFail）与三入口（workflow_run
 * run 级 / 脚本 agent() 成员级 / create_managed_session）共用一份格式——格式漂移会让
 * 各入口归因链形态分叉（C-P1）。
 */
export function modelTierTrailLine(id: string, model: string): string {
  return `tier "${id}" → "${model}"`
}

/**
 * 档位未命中透传语境：no_tiers / tier_not_found 决议在派发链不终审，原串交既有
 * catalog 裁决链后，在其未命中错误上前置语境行（tierMissHintLine）所需的原料——
 * raw = 被透传的原串；availableTierIds 取自失败信封（no_tiers = 空数组）。
 */
export interface TierMissFallthrough {
  raw: string
  availableTierIds: string[]
}

/**
 * 档位未命中语境行单源（api.md 错误回执表第 5 行）：透传串被下游 concrete-ref 裁决
 * 链否决时，错误前置本行——保留「可用档位清单 + LLM 可执行恢复动作」，既有
 * Did-you-mean / 跨引擎候选不被档位门截断。格式漂移会让各入口对「档位未命中透传」
 * 的说法分叉（与 modelTierTrailLine 同纪律）。
 */
export function tierMissHintLine(raw: string, availableTierIds: readonly string[]): string {
  if (availableTierIds.length === 0) {
    return (
      `model-tiers: "${raw}" is not a tier (this session has no model tiers configured); ` +
      'the value was checked against concrete "provider/modelId" refs instead. ' +
      'Pass a concrete "provider/modelId[:thinkingLevel]", or configure tiers first and pass a tier id from <available_model_tiers>.'
    )
  }
  return (
    `model-tiers: "${raw}" is not a tier of this session; the value was checked against concrete "provider/modelId" refs instead. ` +
    `Available tiers: ${availableTierIds.join(', ')} — pass a listed tier id, or a concrete "provider/modelId[:thinkingLevel]".`
  )
}

// ---- 进程级解析槽（C-ext-06 delivery-port 同款）------------------------------

/**
 * 进程级档位解析槽键（C-ext-06：Symbol.for + globalThis，防 jiti 多实例槽分裂）。
 * subagent-core 在 session_start 装配（initModel）注册「快照优先、空则现读」的解析器；
 * 不依赖 subagent-core 的扩展（session-manager 等）经 resolveModelTierRefSync 消费
 * 同一快照语义。
 */
export const MODEL_TIER_RESOLVER_SLOT_KEY = Symbol.for('@zhushanwen/extension-protocol.modelTierResolver')

/** 档位解析器签名（入参 = 工具 model 原串，出参 = expandTierRef 同形决议）。 */
export type ModelTierResolver = (raw: string) => ModelTierResolution

type ModelTierResolverSlot = { current: ModelTierResolver | undefined }

// globalThis 无 symbol 索引签名，Reflect 安全读写（delivery-port 同款）。
function getSlot(): ModelTierResolverSlot {
  let slot = Reflect.get(globalThis, MODEL_TIER_RESOLVER_SLOT_KEY) as ModelTierResolverSlot | undefined
  if (!slot) {
    slot = { current: undefined }
    Reflect.set(globalThis, MODEL_TIER_RESOLVER_SLOT_KEY, slot)
  }
  return slot
}

/** 注册/拆除（传 undefined）进程级档位解析器（subagent-core session_start 装配点调用）。 */
export function registerModelTierResolver(fn: ModelTierResolver | undefined): void {
  getSlot().current = fn
}

/**
 * 经进程级槽同步展开档位引用。未注册（进程未装 subagent-workflow，无装配方）→
 * no_tiers 错误信封（显式，不静默当空表——调用方据此给出可操作回执）。
 */
export function resolveModelTierRefSync(raw: string): ModelTierResolution {
  const viaSlot = resolveTierRefViaSlotDetailed(raw)
  if (!viaSlot.registered) return unregisteredTierResolution(raw)
  return viaSlot.resolution
}

/** 失败信封形（error 成员窄化名）：按 code 分支的调用方免重复 Extract。 */
type ModelTierResolutionError = Extract<ModelTierResolution, { kind: 'error' }>

/** 槽未注册信封（装配缺失 = 设施级故障，与表查询未命中同码不同因，fail-visible）。 */
function unregisteredTierResolution(raw: string): ModelTierResolutionError {
  return {
    kind: 'error',
    code: 'no_tiers',
    message:
				`model "${raw}" looks like a tier id, but no model tier resolver is available in this process ` +
				'(subagent-workflow extension not loaded). Pass a concrete "provider/modelId[:thinkingLevel]".',
    availableTierIds: [],
  }
}

/** 槽读取（区分「未注册」与「已注册决议」——未注册是装配缺失，不是档位查询未命中）。 */
function resolveTierRefViaSlotDetailed(
  raw: string,
): { registered: true; resolution: ModelTierResolution } | { registered: false } {
  const resolver = getSlot().current
  if (resolver === undefined) return { registered: false }
  return { registered: true, resolution: resolver(raw) }
}

/** expandTierParam 的返回（E13/E14 结构体形入口的展开结果三分）：见函数 doc。 */
export type ExpandTierParamOutcome =
  | { kind: 'none' }
  | { kind: 'expanded'; trail: string }
  | { kind: 'miss'; miss: TierMissFallthrough }

/**
 * 工具参数 in-place 档位展开（E13 run 级 / E14 managed session 两个结构体形入口
 * 共用消费形态；workflow-dispatch 脚本逐调用是单串域，合成形态不同，不走本函数）。
 *
 * params.model 为档位名（不含 "/"）时经进程级槽解析：命中档位 → 回写
 * model = provider/modelId（不带 `:level` 后缀——下游消费面按两半拆分，如 workflow
 * 引擎 splitProviderModel 朴素切斜杠）+ thinkingLevel 缺省（调用方显式值优先）；
 * 含 "/" 的具体模型串原样透传（zero-copy 语义，不重建对象）。
 *
 * 返回值三分：
 * - `expanded`：命中展开，trail = 溯源行 `tier "<id>" → "<configured model>"`（C-P1）。
 *   调用方把它与下游失败合成：展开成功后下游（validate / 目录断言 / 引擎启动）以
 *   展开值报错时，前置本行钉回档位名（壳路径 tierTrail 同构）。
 * - `miss`：裸 id 未命中本会话档位（no_tiers / tier_not_found，isAdjudicableTierMiss）
 *   ——不终审不 throw：params 零改动，调用方把原串交下游既有 concrete-ref 裁决链
 *   终审（pi 目录断言 / 引擎 validateModel / session-manager available 清单），并在
 *   其未命中错误上以 tierMissHintLine(miss) 前置档位语境行——既有 Did-you-mean /
 *   跨引擎候选不被档位门截断。
 * - `none`：无 model 位 / 具体串透传。
 *
 * 仅两类设施级故障仍终审 throw `<code>: <message>`：tier_table_invalid（表坏，透传
 * = 掩盖真故障）与槽未注册（装配缺失，B4/C4 fail-visible）——错误文案由 expandTierRef
 * / 本模块统一组装（含恢复动作），调用方语境（pi 工具错误回执 / validate 前置钩子）
 * 承担零派发语义。
 *
 * 本函数不判断「该工具是否接受 model 参数」：无 model 字段（或 undefined）的参数
 * 对象直接返回 none——九工具共用 execute 骨架的调用方按字段存在性天然短路。
 */
export function expandTierParam(params: { model?: string; thinkingLevel?: string }): ExpandTierParamOutcome {
  const raw = params.model
  if (raw === undefined || raw.includes('/')) return { kind: 'none' }
  const viaSlot = resolveTierRefViaSlotDetailed(raw)
  if (!viaSlot.registered) {
    const resolution = unregisteredTierResolution(raw)
    throw new Error(`${resolution.code}: ${resolution.message}`)
  }
  const resolution = viaSlot.resolution
  if (resolution.kind === 'error') {
    if (isAdjudicableTierMiss(resolution)) {
      return { kind: 'miss', miss: { raw, availableTierIds: resolution.availableTierIds } }
    }
    throw new Error(`${resolution.code}: ${resolution.message}`)
  }
  if (resolution.kind === 'model') return { kind: 'none' }
  params.model = resolution.model
  if (params.thinkingLevel === undefined && resolution.thinkingLevel !== undefined) {
    params.thinkingLevel = resolution.thinkingLevel
  }
  return { kind: 'expanded', trail: modelTierTrailLine(resolution.id, resolution.model) }
}
