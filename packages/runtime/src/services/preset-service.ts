/**
 * PresetService — Pi 启动参数预设的存储 + CRUD 服务。
 *
 * 设计文档：docs/architecture/pi-launch-presets.md（§1.4 存储 / §3.4 builtin 可编辑边界 / §8.1 API）。
 *
 * 与 ConfigService 对称（独立 service，非 SessionService 内部字段）：
 *   - 构造函数注入 IConfigStore（推导 pi-presets.json 路径）+ IExtensionService（resolve 用，本 wave 不调用）
 *   - 文件 IO 范式参考 config-service.ts L216-248（load 容错 / save atomicWrite + uniqueTmpSuffix）
 *
 * 本 wave 只实现存储 + CRUD（getAllPresets/getPreset/savePreset/deletePreset/defaultPresetId）。
 * resolve(preset, cwd) 留给 wave2（依赖 ExtensionService.getDiscoveredAndDisabled 提取）。
 *
 * 组合根（packages/runtime/src/index.ts）构造，SessionService 加 setPresetService setter
 * （参考 setConfigService session-service.ts L187-189）。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tryStatOrNull } from '../utils/stat-or-null.js'
import { resolveExtensions, dedupeLoadedExtensions, applyPresetMode } from './extension-filter.js'

import { isPlainRecord, BUILTIN_PRESET_IDS, DEFAULT_PRESETS, SYSTEM_PROMPT_MAX_LENGTH, isPiLaunchPreset, type PiLaunchPreset, type PiPresetsFile, type PresetPromptConfig, type PresetPromptSegment, type PresetUsageEntry } from '@taiji/shared'
import type { IConfigStore } from './ports/config.js'
import type { IExtensionService } from '../interfaces.js'
import { logger } from '../infra/logger.js'
import { atomicWrite, ensureDir } from '../utils/fs-utils.js'
import { quarantineCorruptFile, readJsonFileSync } from '../utils/json-store.js'

/** JSON 序列化缩进（与 config-service.ts 共用约定）。 */
const JSON_INDENT = 2

/** 诊断日志里的损坏内容截断长度（对齐 provider-extras-store 的 SCHEMA_SNIPPET_MAX 家族形态）。 */
const SCHEMA_SNIPPET_MAX = 120

/**
 * 生成 atomicWrite 的唯一 tmp 后缀（时间戳 + 随机串），避免并发写入撞固定 .tmp 文件。
 * 复刻 config-service.ts L68-71 模式。
 */
function uniqueTmpSuffix(): string {
  // eslint-disable-next-line no-magic-numbers -- base36 radix + slice 掉 "0." 前缀
  return `${Date.now()}_${Math.random().toString(36).slice(2)}`
}

/**
 * 内置预设保护错误。
 *
 * 触发场景（设计文档 §3.4）：
 *   - savePreset 传入 builtin id 但 builtin:false（试图降级逃逸保护）
 *   - deletePreset 内置 preset（builtin 不可删）
 */
export class PresetGuardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PresetGuardError'
  }
}

/**
 * pi-presets.json 损坏降级态错误（M4/RT-7#2）。
 *
 * 触发场景：读盘解析失败（JSON 畸形 / 顶层非对象）已隔离保现场后，任一写方法
 * （savePreset / deletePreset / setDefaultPresetId / recordUsage / importPresets）
 * 拒绝以空骨架全量覆写时抛出。message 含被隔离副本路径与恢复指引；
 * code 经 preset-message-handler 的 sendPresetError 透传为 error envelope code。
 */
export class PresetStoreCorruptedError extends Error {
  readonly code = 'preset_store_corrupted'
  constructor(presetPath: string, quarantinePath?: string) {
    const copyRef = quarantinePath ?? `${presetPath}.corrupt-<ts>`
    super(
      `pi-presets.json 已损坏并被隔离（副本：${copyRef}），已拒绝本次写入以防空预设覆写。` +
      '恢复指引：对比 .corrupt 副本找回原预设写回 pi-presets.json 后重试',
    )
    this.name = 'PresetStoreCorruptedError'
  }
}

/**
 * 单段校验（validatePresetPrompt 循环体抽出）：段形状 / enabled / prompt 类型 / 段限，
 * 违规即抛 PresetGuardError（整条拒绝语义）；合法段长记入 lengths 供合计判定。
 */
function validatePresetPromptSegment(
  segmentKey: 'replace' | 'append',
  rawSegment: unknown,
  lengths: Record<'replace' | 'append', number>,
): void {
  if (rawSegment === undefined || rawSegment === null) return
  if (typeof rawSegment !== 'object' || Array.isArray(rawSegment)) {
    throw new PresetGuardError(`模式提示词形状非法：prompt.${segmentKey} 必须是对象`)
  }
  const segment = rawSegment as Record<string, unknown>
  const enabled = segment['enabled']
  const prompt = segment['prompt']
  if (typeof enabled !== 'boolean') {
    throw new PresetGuardError(`模式提示词形状非法：prompt.${segmentKey}.enabled 必须是 boolean`)
  }
  if (typeof prompt !== 'string') {
    throw new PresetGuardError(`模式提示词形状非法：prompt.${segmentKey}.prompt 必须是 string`)
  }
  if (prompt.length > SYSTEM_PROMPT_MAX_LENGTH) {
    throw new PresetGuardError(
      `模式提示词 prompt.${segmentKey} 长度 ${prompt.length} / ${SYSTEM_PROMPT_MAX_LENGTH} 字符，超出单段上限，请精简该段`,
    )
  }
  lengths[segmentKey] = prompt.length
}

/**
 * 校验模式提示词（prompt 字段）——**整条拒绝**语义（写路 savePreset / 导入路 importPresets 共用）。
 *
 * 三条约束（设计文档 §7.1 校验接线）：
 *   ① prompt 段形状：prompt 须为对象；replace/append 若存在须为对象，且 enabled 为 boolean、
 *      prompt 为 string；
 *   ② 段限：每段 prompt 长度 ≤ SYSTEM_PROMPT_MAX_LENGTH（16000），超限报错文案含该段实际长度；
 *   ③ 合计限：replace.prompt.length + append.prompt.length ≤ SYSTEM_PROMPT_MAX_LENGTH，
 *      错误文案含实际合计值。
 *
 * 入参为 unknown（而非 PiLaunchPreset）：导入路在 coercePreset 之前先跑本函数（顺序不可颠倒），
 * 此时条目还是文件来的 raw 值。非对象入参直接放行（条目级形状由 coercePreset 负责）。
 *
 * 抛 PresetGuardError（既有检查家族）→ preset-message-handler 的 catch 转成 `preset_guard_error`
 * envelope 回 renderer，handler 无需改动。
 */
export function validatePresetPrompt(preset: unknown): void {
  if (typeof preset !== 'object' || preset === null || Array.isArray(preset)) return
  const rawPrompt = (preset as Record<string, unknown>)['prompt']
  if (rawPrompt === undefined || rawPrompt === null) return
  if (typeof rawPrompt !== 'object' || Array.isArray(rawPrompt)) {
    throw new PresetGuardError('模式提示词形状非法：prompt 必须是对象')
  }
  const container = rawPrompt as Record<string, unknown>
  const lengths: Record<'replace' | 'append', number> = { replace: 0, append: 0 }
  for (const segmentKey of ['replace', 'append'] as const) {
    validatePresetPromptSegment(segmentKey, container[segmentKey], lengths)
  }
  const total = lengths.replace + lengths.append
  if (total > SYSTEM_PROMPT_MAX_LENGTH) {
    throw new PresetGuardError(
      `模式提示词合计 ${total} / ${SYSTEM_PROMPT_MAX_LENGTH} 字符，请精简总长`,
    )
  }
}

/**
 * resolve(preset, cwd) 的返回形状（设计文档 §8.1）。
 *
 * 本 wave 只声明类型（供 wave2 实现 + wave3 session-lifecycle 消费），不实现 resolve。
 */
export interface PresetResolution {
  /** builtin 永远前置 + extensionMode 过滤的用户 extension 路径（设计 §2.3/§2.4） */
  extensionPaths: string[]
  /**
   * noSkills=true 时空数组（清空所有 skill）；否则 undefined（B1 修复）。
   *
   * undefined 语义：让 session-lifecycle 的 `resolution?.skillPaths ?? getSkillPaths(cwd)`
   * 触发 `??` fallback 到现有 getSkillPaths 结果（设计 §2.2）。
   *
   * ⚠️ 不能用 []（truthy）表示「不覆盖」——那样 `??` 永远不 fallback，所有用 presetId
   * 启动的 session 都会拿到空 skillPaths，所有 skill 失效（BLOCKER B1 根因）。
   */
  skillPaths: string[] | undefined
  /** 工具相关 args（all/allowlist/denylist/none 四模式，设计 §2.5） */
  toolArgs: { tools?: string[]; excludeTools?: string[]; noTools?: boolean }
  /** 其他 args（noSkills 映射 --no-skills，noContextFiles 映射 --no-context-files） */
  flags: { noSkills: boolean; noContextFiles: boolean }
  /** 覆盖模型（受 Landing Chip 覆盖，设计 §5.2） */
  modelOverride?: string
  /** 覆盖思考级别（受 Landing Chip 覆盖，设计 §5.2） */
  thinkingLevel?: string
  /**
   * 模式提示词（已过读路段级折叠的合法值）。
   *
   * 由 resolve() 填入（直接取类型化 preset.prompt，不重复跑折叠——折叠只属读盘入口
   * coercePreset），供 launch-params 的两个取值 helper 消费（设计 §7.2）。
   * 未配置 / 读路段级折叠后无剩余段时为 undefined。
   *
   * 与 skillPaths 不同，undefined 即「无模式提示词」（无 ?? fallback 语义）。
   */
  prompt?: PresetPromptConfig
  /**
   * 模式回落事实（F1，设计 `mode-system-composer-density` §7.5 E4）：
   * 请求的 presetId 定义不可得、本次 resolve 已回落 builtin:full 时，填原（悬空）presetId。
   *
   * 由 `resolveLaunchPresetOptions`（launch-params.ts）在 fallback 分支附加——**不是**
   * `PresetService.resolve()` 的产物（resolve 只认已到手的 preset 定义）。
   *
   * 两个消费方口径不同，勿混：
   * - **UI 披露位**（`SessionSummary.launchPresetFallbackTo`）仅 restore 置位；create/fork
   *   不置位（回落照常发生但 UI 不披露）。
   * - **trace env 三路同注**：create/restore/fork 均经 `buildPresetFallbackEnv` 出站，
   *   故 fork/create 的 trace entry 仍会带 `presetFallback`。
   */
  fellBackFromPresetId?: string
}

/**
 * PresetService — Pi 启动参数预设的存储 + CRUD + resolve 服务。
 *
 * 设计文档 §8.1 API。本 wave 实现 CRUD，resolve 留给 wave2。
 */
export class PresetService {
  /**
   * S-RT-2：pi-presets.json 的 mtime 缓存（参考 session-file-utils.ts sessionMetaCache 模式）。
   *
   * 动机：getPreset → getAllPresets → readFileSync + JSON.parse 每次都做真实 IO。
   * 频繁 session 创建（每个 create() 触发 getLaunchPresetOptions → getPreset）时多次读盘。
   *
   * 策略：缓存键为 (mtimeMs, size)（INVAR-cache-2 SR4 模式，同 ms 内并发 append mtimeMs
   * 不变但 size 变 → miss 消除竞态）。读取时 statSync，键匹配则用缓存值，否则读盘 + 更新缓存。
   * savePresetsFile 写盘后立即 invalidate（写后必然 size/mtime 变，下次读会 miss 重读——
   * 但 invalidate 让本次已知新值可直接用，避免一次冗余重读）。
   *
   * 缓存值是已 parse + coerce 的 PiPresetsFile（含默认骨架兜底），命中时直接返回，跳过 JSON.parse。
   */
  private presetFileCache: { mtimeMs: number; size: number; file: PiPresetsFile } | undefined

  /**
   * 损坏降级态（M4/RT-7#2）：读盘解析失败已隔离后置位（quarantinePath 供错误消息
   * 指明取证副本入口）；原位文件恢复健康（成功解析出合法顶层对象）时清除。
   * 置位期间 savePresetsFile 拒绝一切写入——空骨架 + 本次变更的全量覆写会把用户
   * 全部自定义预设静默清空。
   */
  private corruptedState: { quarantinePath: string | undefined } | undefined

  constructor(
    private readonly configStore: IConfigStore,
    // extensionService 本 wave 不用，但 wave2 的 resolve 依赖它（getDiscoveredAndDisabled）。
    // 提前对齐双参构造，避免 wave2 改构造签名 → 破坏 wave3 组合根 + 所有测试构造点。
    private readonly extensionService: IExtensionService,
  ) {}

  // ── 文件 IO（参考 config-service.ts L216-248 范式）──

  /**
   * pi-presets.json 路径：getDataDir 根（与 config.json/system-prompt.json 同级）。
   * 用 configStore.getConfigDir() port 动态推导（设计文档 §1.4 + 架构约定 #2 禁硬编码）。
   */
  private piPresetsPath(): string {
    return join(this.configStore.getConfigDir(), 'pi-presets.json')
  }

  /**
   * 加载 pi-presets.json（容错，S-RT-2：带 mtime 缓存）。
   *
   * 容错策略（M4/RT-7#2：损坏先隔离保现场，写侧拒绝空骨架覆写）：
   *   - 文件不存在 → 空骨架兜底（presets: []），不触碰降级态
   *   - JSON 畸形 / 顶层非对象 → quarantineCorruptFile 隔离 + 空骨架兜底 +
   *     置 corruptedState（savePresetsFile 据此拒绝写入）
   *   - presets 非数组 / 条目畸形 → 逐项折叠丢弃（既有语义，不算损坏）
   *
   * 缓存：statSync 拿 (mtimeMs, size)，命中缓存键则直接返回缓存 file（跳过 readFileSync + JSON.parse）；
   * miss 或 stat 失败则读盘解析并更新缓存。返回的 PiPresetsFile 是深拷贝，避免调用方 mutation 污染缓存。
   */
  private loadPresetsFile(): PiPresetsFile {
    const path = this.piPresetsPath()
    // S-RT-2：先 stat 查缓存（与 session-file-utils.scanSessionMeta 同模式）
    const stat = tryStatOrNull(path)
    if (!stat) {
      // 文件不存在/不可读：清 stale 缓存（INVAR-cache-4 模式），返回空骨架兜底
      this.presetFileCache = undefined
      return { presets: [], version: 1 }
    }
    const cached = this.presetFileCache
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      // 命中：返回深拷贝（调用方会 mutate file 对象，不能返回缓存引用）
      return clonePresetsFile(cached.file)
    }
    const file = this.parsePresetsFileFromDisk(path)
    this.presetFileCache = { mtimeMs: stat.mtimeMs, size: stat.size, file }
    return clonePresetsFile(file)
  }

  /**
   * 从磁盘读取并解析 pi-presets.json（容错，S-RT-2 抽出以便 loadPresetsFile 复用）。
   *
   * 主函数只留编排：读文件容错（readPresetsObject）→ presets 逐项 coerce →
   * usage 逐条目 coerce / defaultPresetId 透传兜底。损坏（JSON 畸形 / 顶层非对象）由
   * readPresetsObject 隔离保现场，本函数置 corruptedState（写侧据此拒绝空骨架覆写，M4/RT-7#2）。
   */
  private parsePresetsFileFromDisk(path: string): PiPresetsFile {
    if (!existsSync(path)) {
      return { presets: [], version: 1 }
    }
    const read = readPresetsObject(path)
    if (!read.obj) {
      this.corruptedState = { quarantinePath: read.quarantinePath }
      return { presets: [], version: 1 }
    }
    this.corruptedState = undefined
    const obj = read.obj
    // 逐项类型检查：只接受形似 PiLaunchPreset 的对象，丢弃畸形项（防御性，不抛错）。
    // W-RT-1：coercePreset 经 shared isPiLaunchPreset 做 toolMode/extensionMode 枚举白名单校验。
    const presets = coercePresetsArray(
      Array.isArray(obj['presets']) ? obj['presets'] as unknown[] : [],
    )
    // usage 逐条目 coerce（FR-14 持久化字段读路折叠，与 coercePresetsArray 同策略：
    // 坏条目丢弃 + warn，不丢整个容器、不抛错；形状检查后即类型化值，无裸断言）
    const usage = coerceUsage(obj['usage'])
    const defaultPresetId = typeof obj['defaultPresetId'] === 'string' ? obj['defaultPresetId'] as string : undefined
    const file: PiPresetsFile = {
      presets,
      defaultPresetId,
      usage,
      version: 1,
    }
    // [HISTORICAL] FR-15（per-cwd 默认预设）已随 state-truth-sync U9 全链删除，perCwdDefaults
    // 字段无消费者。存量数据惰性清除：读盘检出即剥离重写（清除失败只 warn 不抛——驻留数据
    // 本身无害，不应因清除失败拖垮 preset 域全部 RPC）。写盘内容已无该字段，收敛一次不重写。
    if (obj['perCwdDefaults'] !== undefined) {
      try {
        this.savePresetsFile(file)
      } catch (e) {
        // best-effort 降级：存量数据清洗失败不应阻塞 preset 加载；warn 可观测，下次 load 重试。
        console.warn('[preset-service] failed to purge legacy perCwdDefaults field:', e)
      }
    }
    return file
  }

  /**
   * 降级态检查（M4/RT-7#2）：pi-presets.json 损坏隔离后拒绝一切写入语义。
   * savePresetsFile 入口统一拦截实际落盘；deletePreset 另在方法入口拦截（骨架视图里
   * 「预设不存在 → no-op 成功」是对降级态的谎言——被删项可能就在 .corrupt 副本里）。
   */
  private assertNotCorrupted(): void {
    if (this.corruptedState) {
      throw new PresetStoreCorruptedError(this.piPresetsPath(), this.corruptedState.quarantinePath)
    }
  }

  /**
   * 保存 pi-presets.json（atomicWrite + 唯一 tmp 后缀，与 config-service.saveAppConfig 同模式）。
   *
   * [M4/RT-7#2] 损坏降级态下拒绝写入：读盘解析失败回空骨架后，任何 savePresetsFile
   * 都会把「空 presets + 本次变更」全量覆写——用户全部自定义预设静默清空。抛
   * PresetStoreCorruptedError（带 code），经 preset-message-handler 转 error envelope。
   *
   * S-RT-2：写盘后立即 invalidate 缓存（写后 mtime/size 必变，但显式清避免下一次读的 stat 比对冗余，
   * 且防止 atomicWrite 的 tmp rename 时序下读到旧 mtime 的极端竞态——下次 loadPresetsFile 会重新 stat + 读盘）。
   */
  private savePresetsFile(file: PiPresetsFile): void {
    this.assertNotCorrupted()
    const path = this.piPresetsPath()
    const cd = this.configStore.getConfigDir()
    ensureDir(cd)
    atomicWrite(path, JSON.stringify(file, null, JSON_INDENT), uniqueTmpSuffix())
    // S-RT-2：写盘后失效缓存。下次 loadPresetsFile 会重新 stat + 读盘拿到新内容。
    this.presetFileCache = undefined
  }

  // ── 合并逻辑（参考 mergeSystemPromptConfig L573-596 字段级合并范式）──

  /**
   * 合并 DEFAULT_PRESETS 与 user presets（设计文档 §1.4）。
   *
   * 合并规则：
   *   - 以 DEFAULT_PRESETS 为基底
   *   - user presets 中 builtin:true 项按 id 命中 DEFAULT → 字段级合并（user 字段覆盖，缺失字段从 DEFAULT 兜底）
   *   - user presets 中 builtin:false 项追加（自定义预设）
   *   - 按 (order, id) 复合键升序排序（保证全序确定，规避 sort 稳定性依赖）
   *
   * 保护判定：用「id 命中 DEFAULT_PRESETS.id 集合」而非前缀匹配（防用户自定义 'builtin:foo' 误判，r2）。
   */
  private mergePresets(userPresets: PiLaunchPreset[]): PiLaunchPreset[] {
    const defaultById = new Map<string, PiLaunchPreset>(DEFAULT_PRESETS.map(p => [p.id, p]))
    const result: PiLaunchPreset[] = []

    // 1. 合并 DEFAULT（user 中命中 id 的覆盖字段，否则用 DEFAULT 原值）
    for (const def of DEFAULT_PRESETS) {
      const userOverride = userPresets.find(p => p.id === def.id && p.builtin === true)
      if (userOverride) {
        result.push({ ...def, ...userOverride, id: def.id, builtin: true, order: def.order })
      } else {
        result.push({ ...def })
      }
    }

    // 2. 追加 user 自定义（builtin:false，且 id 不与 DEFAULT 冲突）
    for (const u of userPresets) {
      if (defaultById.has(u.id)) continue // 已在 step1 处理（含 builtin:false 的同 id 项也跳过，防 id 冲突）
      if (u.builtin === true) continue // 非 DEFAULT id 的 builtin:true 是脏数据，忽略
      result.push({ ...u })
    }

    // 3. 排序：(order, id) 复合键，规避 sort 稳定性依赖（r1）
    return result.sort((a, b) =>
      a.order !== b.order ? a.order - b.order : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
  }

  // ── 公开 API（设计文档 §8.1）──

  /** 加载所有预设：内置默认 + 用户自定义（含对内置的覆盖合并）。 */
  getAllPresets(): PiLaunchPreset[] {
    return this.mergePresets(this.loadPresetsFile().presets)
  }

  /** 获取单个预设。找不到返回 undefined（builtin:full 总能找到，由 DEFAULT 兜底）。 */
  getPreset(presetId: string): PiLaunchPreset | undefined {
    return this.getAllPresets().find(p => p.id === presetId)
  }

  /**
   * 获取默认预设 ID（pi-presets.json 的 defaultPresetId，缺省 BUILTIN_PRESET_IDS.FULL）。
   *
   * W-RT-3：校验 defaultPresetId 是否存在于 merge 后的 preset 列表（DEFAULT + 用户自定义）。
   * 不存在（指向已删 preset / 历史脏数据）→ 回退 BUILTIN_PRESET_IDS.FULL，避免 Landing 拿到僵尸 id
   * 导致 getLaunchPresetOptions 返回 undefined（无 preset 配置，静默降级到默认 args）。
   */
  getDefaultPresetId(): string {
    const file = this.loadPresetsFile()
    return this.resolveDefaultPresetId(file)
  }

  /**
   * 计算「有效」默认 preset id（W-RT-3 抽出，getDefaultPresetId 共用）。
   *
   * 校验：defaultPresetId 非空且存在于 merge 后的 presets 列表（含 DEFAULT 兜底，builtin:full 总存在）。
   * 不存在 → 回退 BUILTIN_PRESET_IDS.FULL。
   */
  private resolveDefaultPresetId(file: PiPresetsFile): string {
    const candidate = file.defaultPresetId
    if (!candidate) return BUILTIN_PRESET_IDS.FULL
    // 校验存在性：在 merge 后的 presets 里查（DEFAULT_PRESETS 兜底，builtin:full 永远存在）
    const allIds = new Set(this.mergePresets(file.presets).map(p => p.id))
    return allIds.has(candidate) ? candidate : BUILTIN_PRESET_IDS.FULL
  }

  /** 设为默认（写 defaultPresetId 字段）。 */
  setDefaultPresetId(presetId: string): void {
    const file = this.loadPresetsFile()
    file.defaultPresetId = presetId
    this.savePresetsFile(file)
  }

  /**
   * 保存预设（新增或更新）。
   *
   * 内置预设（id 命中 DEFAULT_PRESETS.id 集合）的「不可改」字段保护（设计文档 §3.4）：
   *   - 强制保留 id / builtin / order / name 四字段（用 DEFAULT 的值，忽略传入值）
   *   - 传入 builtin:false 但 id 命中 builtin → 抛 PresetGuardError（防降级逃逸保护）
   *   - 其余字段按传入值覆盖
   *
   * 自定义预设（id 不在 DEFAULT）：
   *   - 强制 builtin:false（防止用户传 builtin:true 伪造内置预设）
   */
  savePreset(preset: PiLaunchPreset): void {
    // 唯一写点入口检查：模式提示词整条拒绝（形状 / 段限 / 合计限），抛 PresetGuardError。
    // 放在 builtin 字段保护之前：非法提示词不应因后续保护逻辑改写而混过（且避免无谓读盘）。
    validatePresetPrompt(preset)
    const file = this.loadPresetsFile()
    const isBuiltinId = DEFAULT_PRESETS.some(p => p.id === preset.id)

    if (isBuiltinId) {
      // 防降级逃逸：builtin id 但传入 builtin:false
      if (preset.builtin !== true) {
        throw new PresetGuardError(
          `cannot change builtin flag of builtin preset '${preset.id}' to false`,
        )
      }
      // 字段保护：id/builtin/order/name 来自 DEFAULT，忽略传入
      const def = DEFAULT_PRESETS.find(p => p.id === preset.id)!
      const protectedPreset: PiLaunchPreset = {
        ...preset,
        id: def.id,
        builtin: true,
        order: def.order,
        name: def.name,
      }
      upsertById(file.presets, protectedPreset)
    } else {
      // 新自定义：强制 builtin:false（防伪造）
      const customPreset: PiLaunchPreset = { ...preset, builtin: false }
      upsertById(file.presets, customPreset)
    }
    this.savePresetsFile(file)
  }

  /**
   * 删除预设。内置 preset 抛 PresetGuardError（设计文档 §3.4 不可删）。
   * 自定义 preset 不存在时 no-op（不抛错）。
   *
   * W-RT-2：删除后清理对被删 preset 的引用：
   *   - 若 file.defaultPresetId === presetId → 清空（回退到 BUILTIN_PRESET_IDS.FULL，下次 getDefaultPresetId 兜底）
   * 避免 Landing / restoreSession 拿到僵尸 id（getLaunchPresetOptions 拿不到 preset 返回 undefined）。
   * [HISTORICAL] perCwdDefaults 条目清理已随 FR-15 删除（state-truth-sync U9）。
   */
  deletePreset(presetId: string): void {
    if (DEFAULT_PRESETS.some(p => p.id === presetId)) {
      throw new PresetGuardError(`cannot delete builtin preset '${presetId}'`)
    }
    // 降级态检查在方法入口而非 savePresetsFile：骨架视图里「条目不存在 → no-op 成功」
    // 是对降级态的谎言（被删项可能就在 .corrupt 副本里），必须拒绝（M4/RT-7#2）
    this.assertNotCorrupted()
    const file = this.loadPresetsFile()
    const before = file.presets.length
    file.presets = file.presets.filter(p => p.id !== presetId)
    let changed = file.presets.length !== before

    // W-RT-2：清理 defaultPresetId 指向被删 preset 的引用
    if (file.defaultPresetId === presetId) {
      file.defaultPresetId = undefined
      changed = true
    }
    // 仅当确实有变更时才写盘（no-op 时不触发 IO + cache invalidate）
    if (changed) {
      this.savePresetsFile(file)
    }
  }

  // ── FR-14：预设使用统计 ──────────────────────────────────────

  /**
   * 记录一次预设使用（session 创建时调用）。
   * 原子操作：load → mutate → save，无并发保护（单用户桌面应用，写冲突概率极低）。
   */
  recordUsage(presetId: string): void {
    const file = this.loadPresetsFile()
    if (!file.usage) file.usage = {}
    const entry = file.usage[presetId]
    if (entry) {
      entry.count += 1
      entry.lastUsed = Date.now()
    } else {
      file.usage[presetId] = { count: 1, lastUsed: Date.now() }
    }
    this.savePresetsFile(file)
  }

  /** 获取全部预设使用统计（供前端展示排序）。 */
  getUsage(): Record<string, import('@taiji/shared').PresetUsageEntry> {
    return this.loadPresetsFile().usage ?? {}
  }

  // ── FR-13：预设导入/导出 ─────────────────────────────────────

  /**
   * 导出全部预设为 JSON 字符串（前端通过 electronAPI 文件对话框保存）。
   * 导出格式：{ presets, defaultPresetId, version }（不含 usage，避免跨机器泄漏）。
   */
  exportPresets(): string {
    const file = this.loadPresetsFile()
    return JSON.stringify({ presets: file.presets, defaultPresetId: file.defaultPresetId, version: 1 }, null, JSON_INDENT)
  }

  /**
   * 从 JSON 字符串导入预设（合并策略：自定义预设追加，内置预设字段级合并）。
   * 返回导入的预设数量。格式校验失败抛 Error。
   */
  importPresets(json: string): number {
    let raw: unknown
    try {
      raw = JSON.parse(json)
    } catch {
      throw new Error('Invalid JSON format')
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error('Import file must be a JSON object')
    }
    const obj = raw as Record<string, unknown>
    const importedRaw = Array.isArray(obj['presets']) ? obj['presets'] as unknown[] : []
    const imported: PiLaunchPreset[] = []
    for (const p of importedRaw) {
      // 校验顺序不可颠倒：先 validatePresetPrompt（整条拒）→ 再 coercePreset（形状折叠）。
      // 反过来会让超限段被段级折叠丢掉并 warn，「导入路整条拒」永不触发，用户以为导入成功
      // 但提示词没了（静默降级）。超限项在此抛出 → 整个 import 中止，不写盘。
      validatePresetPrompt(p)
      const typed = coercePreset(p)
      if (typed) imported.push(typed)
    }
    if (!imported.length) {
      throw new Error('No valid presets found in import file')
    }
    // 合并：load → mergePresets(imported) → save
    const file = this.loadPresetsFile()
    const merged = this.mergePresets([...file.presets, ...imported])
    file.presets = merged
    this.savePresetsFile(file)
    return imported.length
  }

  // ── resolve（设计文档 §8.1，wave2 实现）──

  /**
   * 根据 preset + cwd 解析为 RpcClientOptions 的扩展字段。
   *
   * 设计文档 §8.1：返回值供 session-lifecycle 覆盖现有 getExtensionPaths/getSkillPaths 结果。
   * - extensionPaths：builtin 永远前置 + extensionMode 过滤的用户 extension（§2.3/§2.4）
   * - skillPaths：noSkills=true 时空数组；否则空数组（wave3 session-lifecycle 用 flags.noSkills
   *   决定是否用现有 getSkillPaths 兜底——PresetService 不跨域依赖 ConfigService，见 wave2 设计 t1）
   * - toolArgs：toolMode 4 模式映射（§2.5）
   * - flags：noSkills/noContextFiles 透传
   * - modelOverride/thinkingLevel：透传（受 Landing Chip 覆盖，§5.2 由 wave3 处理）
   */
  async resolve(preset: PiLaunchPreset, cwd: string): Promise<PresetResolution> {
    const extensionPaths = await this.resolveExtensionPaths(preset, cwd)
    return {
      extensionPaths,
      skillPaths: this.resolveSkillPaths(preset),
      toolArgs: this.resolveToolArgs(preset),
      flags: {
        noSkills: preset.noSkills ?? false,
        noContextFiles: preset.noContextFiles ?? false,
      },
      modelOverride: preset.modelOverride,
      thinkingLevel: preset.thinkingLevel,
      // 模式提示词透传：preset 已是类型化对象（非 raw），直接取 preset.prompt。
      // 不在此重复跑 coercePresetPrompt——折叠只属读盘入口（coercePreset）；非法/超限段
      // 在读路（段级折叠）与写路（整条拒）已拦下，不会进入 resolution。
      prompt: preset.prompt,
    }
  }

  /**
   * 解析 extensionPaths（设计文档 §2.3/§2.4）。
   *
   * M1：不调 getExtensionPaths(cwd)（其已做 enabled 过滤，preset 需要原始集合自筛），
   * 改为调 getDiscoveredAndDisabled(cwd) 拿原始 discovered + disabled，本地 resolveExtensions
   * + applyPresetMode 完成过滤。
   *
   * [builtin npm 化（34234fb66）] builtin = mandatory-extensions.json 里 tier=infrastructure
   * 的 npm 包，随 discovery 进入 discovered 集合，由 applyPresetMode 保活——旧文件型
   * getBuiltinExtensionPaths 路径前置已随迁移消亡，本函数无独立 builtin 注入。
   *
   * 用户 extension 按 mode 二次筛选：
   *   - all: 全部 enabled
   *   - allowlist: enabled && name in preset.allowedExtensions
   *   - denylist: enabled && name not in preset.deniedExtensions
   *   - none: 空（仅 infrastructure 存活）
   *
   * tier 语义（applyPresetMode 内置）：
   *   - infrastructure 包（presetOverridable=false）：任何模式都存活，不可覆盖
   *   - feature mandatory / 普通包：presetOverridable=true，按 mode 过滤
   */
  private async resolveExtensionPaths(preset: PiLaunchPreset, cwd: string): Promise<string[]> {
    const { discovered, disabledSet } = await this.extensionService.getDiscoveredAndDisabled(cwd)

    // 一次读盘：disabled 过滤 + tier 推导
    const resolved = resolveExtensions(discovered, disabledSet)
    // P7：加载层同名去重（与 getExtensionPaths 一致——preset 分支同样注入 --extension，
    // discovery 目录与 settings npm 版同名时只保留受管版，避免 pi Tool conflicts）
    const deduped = dedupeLoadedExtensions(resolved)
    // preset mode 二次筛选（infrastructure 在任何模式下都存活）
    const afterPreset = applyPresetMode(
      deduped,
      preset.extensionMode,
      preset.allowedExtensions ?? [],
      preset.deniedExtensions ?? [],
      new Set(deduped.map(r => r.name)),
    )
    // 过滤后可加载的路径（builtin infrastructure 包已在 deduped 内，见函数头注释）。
    // .filter(r => r.loadable) 排除被 disabled 的普通包（applyPresetMode 不过滤 disabled，
    // 只按 preset mode 过滤 presetOverridable/name，disabled 过滤在此完成）
    return afterPreset.filter(r => r.loadable).map(r => r.path)
  }

  /**
   * 解析 skillPaths（设计文档 §2.2，B1 修复）。
   *
   * 返回值语义：
   *   - noSkills=true → 返 []（清空所有 skill；session-lifecycle 用此空数组，不 fallback）
   *   - noSkills=false/undefined → 返 undefined（「不覆盖」语义；session-lifecycle 的
   *     `resolution?.skillPaths ?? getSkillPaths(cwd)` 触发 ?? fallback 到现有 getSkillPaths）
   *
   * ⚠️ BLOCKER B1：原实现两个分支都返 []（truthy），导致 `?? getSkillPaths` 永远不触发，
   * 所有用 presetId 启动的 session 都拿到空 skillPaths，所有 skill 失效。
   */
  private resolveSkillPaths(preset: PiLaunchPreset): string[] | undefined {
    return preset.noSkills === true ? [] : undefined
  }

  /**
   * 解析 toolArgs（设计文档 §2.5）。
   *
   *   - all: {}（不传工具 flag，用 pi 默认）
   *   - allowlist: { tools: allowedTools }（替换语义 --tools）
   *   - denylist: { excludeTools: deniedTools }（叠加语义 --exclude-tools）
   *   - none: { noTools: true }（--no-tools）
   */
  private resolveToolArgs(preset: PiLaunchPreset): PresetResolution['toolArgs'] {
    switch (preset.toolMode) {
      case 'all':
        return {}
      case 'allowlist':
        return { tools: preset.allowedTools ?? [] }
      case 'denylist':
        return { excludeTools: preset.deniedTools ?? [] }
      case 'none':
        return { noTools: true }
      // W-RT-1 兜底：coercePreset 已白名单校验，理论上走不到 default；
      // 防御性兜底（脏数据绕过 coerce）按 'all' 处理（不传任何工具 flag，用 pi 默认），
      // 保证函数有返回值，避免 TS「函数缺少返回语句」与运行时 undefined。
      default:
        return {}
    }
  }
}

// ── 内部 helpers ──────────────────────────────────────────────────

/**
 * 读 pi-presets.json 原始内容并校验顶层形状（容错 + 损坏隔离）。
 *
 * 容错策略（M4/RT-7#2 升级：损坏不再只 warn 回 undefined，先隔离保现场）：
 *   - JSON 畸形 / 顶层非对象 / null / 数组 → quarantineCorruptFile 隔离为
 *     `<path>.corrupt-<ts>` + 返回 { obj: undefined, quarantinePath }——调用方
 *     （parsePresetsFileFromDisk）置降级态，写侧拒绝以空骨架覆写
 *   - 隔离 rename 失败（目录只读等）返回 quarantinePath: undefined，原文件保留原位
 */
function readPresetsObject(path: string): { obj: Record<string, unknown> | undefined; quarantinePath: string | undefined } {
  const read = readJsonFileSync(path)
  if (read.kind === 'missing') return { obj: undefined, quarantinePath: undefined }
  if (read.kind === 'corrupt') {
    const quarantinePath = quarantineCorruptFile(path, { tag: 'preset-service', reason: 'parse failed', cause: read.cause })
    console.warn(`[preset-service] pi-presets.json is not valid JSON, quarantined: ${stringifyError(read.cause)}`)
    return { obj: undefined, quarantinePath }
  }
  if (!isPlainRecord(read.value)) {
    const quarantinePath = quarantineCorruptFile(path, {
      tag: 'preset-service',
      reason: 'top-level is not a JSON object',
      cause: new Error(`unexpected shape: ${JSON.stringify(read.value).slice(0, SCHEMA_SNIPPET_MAX)}`),
    })
    console.warn('[preset-service] pi-presets.json top-level is not an object, quarantined')
    return { obj: undefined, quarantinePath }
  }
  return { obj: read.value, quarantinePath: undefined }
}

/** presets 数组逐项 coerce（coercePreset 校验失败的畸形项直接丢弃）。 */
function coercePresetsArray(presets: unknown[]): PiLaunchPreset[] {
  const validPresets: PiLaunchPreset[] = []
  for (const p of presets) {
    const typed = coercePreset(p)
    if (typed) validPresets.push(typed)
  }
  return validPresets
}

/** PresetUsageEntry 形状检查（FR-14 契约范围）：count / lastUsed 均须有限数值。 */
function isPresetUsageEntry(value: unknown): value is PresetUsageEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return typeof entry['count'] === 'number' && Number.isFinite(entry['count'])
    && typeof entry['lastUsed'] === 'number' && Number.isFinite(entry['lastUsed'])
}

/**
 * usage 逐条目 coerce（FR-14 持久化字段读路折叠，与 coercePresetsArray 同策略）：
 * 形如 PresetUsageEntry 的条目原样透传；畸形条目丢弃 + warn（只记 presetId 键名，
 * 不记条目值）；usage 顶层非对象形状（数组/标量）→ 丢弃整个字段为 undefined。
 * load 容错不抛错语义不变，坏条目不再以伪造类型流入 renderer 契约范围（preset.getUsage）。
 */
function coerceUsage(raw: unknown): Record<string, PresetUsageEntry> | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    logger.warn('[preset-service] usage 形状非法（非对象），已丢弃整个 usage 字段')
    return undefined
  }
  const usage: Record<string, PresetUsageEntry> = {}
  const invalidIds: string[] = []
  for (const [presetId, entry] of Object.entries(raw)) {
    if (isPresetUsageEntry(entry)) {
      usage[presetId] = entry
    } else {
      invalidIds.push(presetId)
    }
  }
  if (invalidIds.length > 0) {
    logger.warn(`[preset-service] usage 条目畸形（count/lastUsed 须为有限数值），已丢弃条目：${invalidIds.join(', ')}`)
  }
  return usage
}

/** 合计超限丢段：优先丢 append 保留 replace（替换段语义更重且用户更难自恢复）。 */
function dropSegmentOverTotalLimit(value: PresetPromptConfig, total: number, issues: string[]): void {
  // 两段各自 ≤ 段限却合计超限 → 必然两段都在场；优先丢 append 保留 replace。
  if (value.append) {
    delete value.append
    issues.push(
      `模式提示词合计 ${total} / ${SYSTEM_PROMPT_MAX_LENGTH} 字符超限，已丢弃 append 段并保留 replace 段`,
    )
  } else if (value.replace) {
    delete value.replace
    issues.push(
      `模式提示词合计 ${total} / ${SYSTEM_PROMPT_MAX_LENGTH} 字符超限，已丢弃 replace 段`,
    )
  }
}

/** 无可识别段的可观测性补记（仍丢弃，只增可见性；只记键名不记值）。 */
function pushNoRecognizedSegmentIssue(
  container: Record<string, unknown>,
  value: PresetPromptConfig,
  issues: string[],
): void {
  // 可观测契约（设计 §7.1「畸形/超限只丢该段 + warn」）：raw 是普通对象但**无任何可识别段**
  //（如 `{foo:1}`）时当前实现会静默丢整个 prompt 容器——补一条 issue 让丢弃可见（仍丢弃，
  // 只增可观测性）。**只记键名不记值**：值可能是用户提示词正文，不应进日志。
  // 条件用「容器无 replace/append 键」而非「value 为空」：`{replace: <畸形>}` 已由段级 issue
  // 覆盖，再叠一条会误导（键是被识别的，只是值非法）。
  const hasSegment = value.replace !== undefined || value.append !== undefined
  const containerKeys = Object.keys(container)
  const hasKnownSegmentKey = containerKeys.includes('replace') || containerKeys.includes('append')
  if (!hasSegment && !hasKnownSegmentKey && containerKeys.length > 0) {
    issues.push(`prompt 容器无可识别段（键：${containerKeys.join(', ')}），已丢弃全部提示词段`)
  }
}

/**
 * 段级折叠模式提示词（读路 / 导入折叠用）。
 *
 * 与 validatePresetPrompt 的「整条拒绝」相对：畸形/超限的 prompt 段**只丢该段**，
 * 记 issues（调用方 warn 日志），不因此丢掉整个 preset、不阻断文件加载。
 *
 * 函数拆分的理由（写进代码）：coercePreset 现有返回类型是 `T | undefined`（整条级），无法同时
 * 表达「段级丢 + 整体报错」——故拆成「段级折叠（本函数）+ 整体校验（validatePresetPrompt）」
 * 两个函数，调用方各自选语义，不靠布尔参数猜。
 *
 * 合计限与丢段顺序（堵直改盘旁路）：直改 pi-presets.json 无 UI 约束，故段级折叠也必须执行
 * 合计判定——合计超限时**优先丢 append 段**（保留 replace：替换段语义更重且用户更难自恢复），
 * issues 记实际合计值与丢弃了哪一段。段级超限（单段 > 16000）同样丢该段。
 */
function coercePresetPrompt(raw: unknown): { value?: PresetPromptConfig; issues: string[] } {
  const issues: string[] = []
  if (raw === undefined || raw === null) return { issues }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    issues.push('prompt 形状非法（非对象），已丢弃全部提示词段')
    return { issues }
  }
  const container = raw as Record<string, unknown>
  const value: PresetPromptConfig = {}
  for (const segmentKey of ['replace', 'append'] as const) {
    const segment = coercePresetPromptSegment(segmentKey, container[segmentKey], issues)
    if (segment) value[segmentKey] = segment
  }
  const total = (value.replace?.prompt.length ?? 0) + (value.append?.prompt.length ?? 0)
  if (total > SYSTEM_PROMPT_MAX_LENGTH) {
    dropSegmentOverTotalLimit(value, total, issues)
  }
  pushNoRecognizedSegmentIssue(container, value, issues)
  const hasSegment = value.replace !== undefined || value.append !== undefined
  return hasSegment ? { value, issues } : { issues }
}

/** 折叠单段模式提示词；畸形/超限返回 undefined 并追加一条 issue。 */
function coercePresetPromptSegment(
  segmentKey: 'replace' | 'append',
  raw: unknown,
  issues: string[],
): PresetPromptSegment | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    issues.push(`prompt.${segmentKey} 形状非法（非对象），已丢弃该段`)
    return undefined
  }
  const segment = raw as Record<string, unknown>
  const enabled = segment['enabled']
  const prompt = segment['prompt']
  if (typeof enabled !== 'boolean' || typeof prompt !== 'string') {
    issues.push(`prompt.${segmentKey} 字段类型非法（enabled 须 boolean / prompt 须 string），已丢弃该段`)
    return undefined
  }
  if (prompt.length > SYSTEM_PROMPT_MAX_LENGTH) {
    issues.push(
      `prompt.${segmentKey} 长度 ${prompt.length} / ${SYSTEM_PROMPT_MAX_LENGTH} 字符超出单段上限，已丢弃该段`,
    )
    return undefined
  }
  return { enabled, prompt }
}

/**
 * 数组型可选字段清单（coercePreset 字段级折叠用）。
 *
 * 下游 resolveToolArgs / resolveExtensionPaths 的 `?? []` 只兜 undefined——字符串等
 * 形态脏数据会原样透传（applyPresetMode 对 string 做 includes = 子串误匹配），故读路折叠。
 */
const STRING_ARRAY_FIELDS = ['allowedTools', 'deniedTools', 'allowedExtensions', 'deniedExtensions'] as const

/**
 * 数组型可选字段折叠（与 coercePresetPrompt 段级折叠同策略）：
 * 值非「string 数组」→ 丢弃该字段 + 记 issue，不丢整个 preset。
 */
function coercePresetStringArrayFields(preset: PiLaunchPreset, issues: string[]): void {
  for (const field of STRING_ARRAY_FIELDS) {
    const value = preset[field]
    if (value === undefined) continue
    if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
      delete preset[field]
      issues.push(`字段 ${field} 形状非法（须 string[]），已丢弃该字段`)
    }
  }
}

/**
 * 把磁盘读到的 raw（unknown）尝试 coerce 成 PiLaunchPreset。
 * 不通过返回 undefined（loadPresetsFile 会丢弃）。
 *
 * 必填契约（id/name/builtin/order + toolMode/extensionMode 枚举白名单）由 shared
 * isPiLaunchPreset 单点检查（W-RT-1 收编：本文件旧 VALID_TOOL_MODES /
 * VALID_EXTENSION_MODES 双轨白名单已删，白名单 SSOT = shared pi-preset.ts）。
 * 脏数据（如导入文件里 toolMode: "DROP TABLE"）不在白名单 → 返回 undefined，preset
 * 被丢弃，避免 resolveToolArgs/resolveExtensionPaths 的 switch 落空。
 *
 * 可选字段是**字段级/段级折叠**（非整条丢弃）：数组型字段（allowedTools 等）非
 * string[] 只丢该字段；模式提示词畸形/超限只丢该段。均记 issue + warn，不丢整个 preset。
 * 整条拒绝只发生在写路/导入路（validatePresetPrompt）。
 */
function coercePreset(raw: unknown): PiLaunchPreset | undefined {
  if (!isPiLaunchPreset(raw)) return undefined
  // 检查已把 raw narrow 到 PiLaunchPreset，直接浅拷贝（无需双重断言）。
  // 可选字段此刻未经校验（isPiLaunchPreset 只保证必填契约），下方逐项折叠。
  const preset: PiLaunchPreset = { ...raw }
  const issues: string[] = []
  coercePresetStringArrayFields(preset, issues)
  // 模式提示词段级折叠：畸形/超限只丢该段 + warn，不丢整个 preset。
  const { value: prompt, issues: promptIssues } = coercePresetPrompt(raw.prompt)
  issues.push(...promptIssues)
  if (issues.length > 0) {
    logger.warn(`[preset-service] preset '${preset.id}' 读路折叠：${issues.join('；')}`)
  }
  if (prompt === undefined) {
    // raw 可能带畸形 prompt（已 spread 进来的非对象/超限值），必须显式移除。
    delete preset.prompt
  } else {
    preset.prompt = prompt
  }
  return preset
}

/** 按 id upsert（存在则替换，不存在则追加）。就地修改 presets 数组。 */
function upsertById(presets: PiLaunchPreset[], preset: PiLaunchPreset): void {
  const idx = presets.findIndex(p => p.id === preset.id)
  if (idx >= 0) {
    presets[idx] = preset
  } else {
    presets.push(preset)
  }
}

/**
 * 深拷贝 PiPresetsFile（S-RT-2）。
 *
 * loadPresetsFile 命中缓存时不能直接返回缓存引用——调用方（savePreset/deletePreset/
 * setDefaultPresetId 等）会 mutate file 对象（push/filter/赋值），返回引用会污染缓存。
 * 用 structuredClone 做完整深拷贝（PiLaunchPreset 是纯数据，无函数/循环引用，安全）。
 */
function clonePresetsFile(file: PiPresetsFile): PiPresetsFile {
  return structuredClone(file)
}

/**
 * 把 Error/unknown 转为字符串（容错 warn 日志用）。
 * 避免直接 String(e) 把对象输出成 [object Object]。
 */
function stringifyError(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}
