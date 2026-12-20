/**
 * AttachmentStore — session 附件存储域（S1 从 SessionService 迁出，零耦合域先行）。
 *
 * writeImage / migrateImage / writeSegmentsMetadata 与 sessions Map、messageBus、
 * 子模块零共享状态（探针 P1/P2 已验），独立成模块。SessionService 保留一行委托
 * （ISessionService 对外契约不变）。
 *
 * 安全校验语义（原样搬自 main privileged-handlers，TC3 零削弱）随方法体迁移：
 * 20MB 上限 / mimeType image/* / name sanitize 防目录穿越 / fromPath 白名单 /
 * segments.json 原子写 + 损坏隔离。回归保护在 test/session-service.test.ts
 * 「业务持久化写安全检查」（经 Facade 委托，行为等价 = P3）与
 * src/services/session/__tests__/attachment-store.test.ts（模块直接测试入口）。
 *
 * 日志前缀保留 `[session-service]`（G3 行为等价：错误诊断流也是可观察行为，
 * 迁出不改写日志归属——与 quarantineCorruptFile 的 tag 同理）。
 */
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { SegmentsMetadataEntry, SegmentsMetadataFile, Segment } from '@taiji/shared'
import { IMAGE_LIMITS, isMessageId, segmentsEntryMessageId } from '@taiji/shared'
import { SEGMENTS_SIDECAR_MAX_BYTES, SEGMENTS_SIDECAR_MAX_ENTRIES, SEGMENTS_WRITE_ENTRY_MAX_BYTES } from './chat-log-budgets.js'
import { isNotRegularFileError, readRegularFileSync } from './tail-reader-file.js'
// paths.ts 是 Node-only 模块，刻意不从 shared barrel 导出（见 shared/src/index.ts L32 注释），
// Node 端从子路径 import
import { getAttachmentsDir } from '@taiji/shared/paths'
import { isStrictlyUnder } from '../../utils/path-utils.js'
import type { ITrash } from '../ports/trash.js'
import { quarantineCorruptFile } from '../../utils/json-store.js'

export class AttachmentStore {
  // trash 经 ITrash port 构造注入（C-comm-03：services 层不得 value import infra/trash；
  // 实现由组合根 session-service 装配），测试可注入 stub——同 session-data-store B5 先例。
  private readonly trashPort: ITrash
  constructor(trashPort: ITrash) {
    this.trashPort = trashPort
  }

  // ── wave:runtime-patch ipc-converge-a3 W2：业务持久化写（从 main privileged-handlers 原样搬，安全校验 TC3 零削弱）──
  /**
   * 写入粘贴截图（base64 → attachments 文件）。
   *
   * sessionId 非空 → <root>/<sessionId>/attachments/（session 存储树域 1，ADR-0141，
   * 经 getAttachmentsDir SSOT 推导；持久化，persisted=true）；
   * 空 → OS tmpdir（landing 降级，session 创建后需 migrateImage，persisted=false）。
   *
   * 安全校验（原样搬自 main privileged-handlers，TC3 零削弱）：
   * - mimeType 必须以 image/ 开头（防借道写任意文件）
   * - base64 解码后 <= IMAGE_LIMITS.SINGLE_MAX_BYTES（20MB，防超大输入撑爆内存/磁盘）
   * - name sanitize 剥离路径分隔符 + 控制字符（防目录穿越），uuid 前缀保证唯一性
   */
  async writeImage(
    sessionId: string,
    base64: string,
    mimeType: string,
    name: string,
  ): Promise<{ path: string; fileName: string; displayName: string; id: string; persisted: boolean }> {
    if (!mimeType.startsWith('image/')) {
      throw new Error('mimeType must start with image/')
    }
    // 解码前按 base64 长度估算解码字节数（3/4 比例），超 SINGLE_MAX_BYTES 拒绝。
    // eslint-disable-next-line no-magic-numbers -- 3/4 是 base64 编码比例的协议常量，非业务魔数
    const decodedBytes = Math.ceil((base64.length * 3) / 4)
    if (decodedBytes > IMAGE_LIMITS.SINGLE_MAX_BYTES) {
      // eslint-disable-next-line no-magic-numbers -- 1024² 为字节→MB 单位换算常量，非业务魔数
      const sizeMB = Math.round(decodedBytes / 1024 / 1024)
      throw new Error(`图片过大（${sizeMB}MB），上限 20MB`)
    }
    const extByMime: Record<string, string> = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/gif': 'gif',
      'image/webp': 'webp',
    }
    const ext = extByMime[mimeType] ?? 'png'
    // sanitize name：剥离路径分隔符（/ \ :）和控制字符防目录穿越，trim 首尾空白。
    const extRegExp = new RegExp(`\\.${ext}$`, 'i')
    const sanitized = name.replace(/[/\\:\x00-\x1f]/g, '').trim().replace(extRegExp, '') || 'image'
    try {
      const dir = sessionId ? getAttachmentsDir(sessionId) : tmpdir()
      if (sessionId) mkdirSync(dir, { recursive: true })
      const filename = `${randomUUID()}-${sanitized}.${ext}`
      const fullPath = join(dir, filename)
      writeFileSync(fullPath, Buffer.from(base64, 'base64'))
      const isPlaceholder = sanitized === 'image'
      const displayName = isPlaceholder
        ? `截图-${formatTimestamp()}.${ext}`
        : `${sanitized}.${ext}`
      return { path: fullPath, fileName: filename, displayName, id: randomUUID(), persisted: !!sessionId }
    } catch (err) {
      console.error('[session-service] writeImage failed:', err)
      throw new Error('write-session-image failed')
    }
  }

  /**
   * 迁移 landing 态 tmpdir 图片到 attachments 持久化目录。
   *
   * 安全校验（原样搬自 main，TC3 零削弱）：
   * - sessionId 非空 + fromPath 存在
   * - fileName sanitize 剥离路径分隔符 + 控制字符（防逃逸 attachments 目录）
   * - fromPath 白名单：只允许从 OS tmpdir 或目标 session attachments 目录迁移（防 XSS move 敏感文件外泄）
   *   复用 runtime isStrictlyUnder（比 main isUnderPrefix 多一道 !isAbsolute 跨盘符防线，R1 增强非削弱）
   */
  async migrateImage(
    fromPath: string,
    sessionId: string,
    fileName: string,
  ): Promise<{ path: string }> {
    if (!sessionId) throw new Error('migrate-session-image requires non-empty sessionId')
    if (!existsSync(fromPath)) {
      throw new Error(`source file not found: ${fromPath}`)
    }
    try {
      // getAttachmentsDir 内已校验 sessionId 字符集（防路径穿越）
      const dir = getAttachmentsDir(sessionId)
      mkdirSync(dir, { recursive: true })
      const sanitized = fileName.replace(/[/\\:\x00-\x1f]/g, '').trim() || 'image'
      const newPath = join(dir, sanitized)
      // fromPath 白名单：只允许从 OS tmpdir 或目标 session attachments 迁移。
      const allowedSources = [tmpdir(), dir]
      const resolvedFrom = resolve(fromPath)
      if (!allowedSources.some((prefix) => isStrictlyUnder(prefix, resolvedFrom))) {
        throw new Error(`migrate-session-image fromPath outside allowed sources: ${fromPath}`)
      }
      renameSync(fromPath, newPath)
      return { path: newPath }
    } catch (err) {
      console.error('[session-service] migrateImage failed:', err)
      throw new Error('migrate-session-image failed')
    }
  }

  /**
   * 删除 session 附件文件（mobile 债务 W2：壳层移除附件时同步清理 runtime 落盘，防孤儿）。
   *
   * 防误删契约（回执 reason 语义，removed=false 是裁决不是错误）：
   * - 只收 fileName 不收 path：落点恒由 getAttachmentsDir(sessionId) 推导，调用方无路径话语权
   * - fileName 结构校验（writeImage 生成形态 = `<uuid>-<name>.<ext>`，uuid 前缀与 '..' 形态
   *   天然不相交）：禁路径分隔符 / '..' / 控制字符 / 空串 → throw（调用方 bug/攻击面，fail-fast）
   * - resolve 后 isStrictlyUnder(dir, target)（与 migrateImage fromPath 白名单同款防线；词法
   *   穿越已被上一道剥净，此道兜底 resolve 后形态）
   * - segments.json sidecar 是「已发送附件」的唯一事实源（useChat.send 发送时 fire-and-forget
   *   写入，条目 segments 含 image.fileName）：
   *   · 有条目引用该 fileName → { removed:false, reason:'referenced' }（重开回填需要文件在场）
   *   · sidecar 存在但损坏 / entries 非数组 / 空条目表 → 无法证明未引用（空表与
   *     quarantineCorruptFile 降级重写后的形态不可区分）→ warn + { removed:false,
   *     reason:'unverifiable' }，保守拒删
   *   · sidecar 文件不存在 → 从未有结构化发送（send 时才写 sidecar）→ 可证明未引用，放行删
   *     （若按 unverifiable 处理，「发送前移除」主流程永远删不掉，孤儿问题回到原点）
   * - 文件已不在盘 → { removed:false, reason:'not_found' }（幂等，重复移除无副作用）
   * - 删除通道 = infra/system trash()（mac 废纸篓软删可恢复；非 mac unlink）。trash 失败按其
   *   自身契约保留原地 + 抛结构化错误（含恢复指引），本方法不吞不包装（显式失败不静默）
   *
   * 抛错仅保留给结构性拒绝（入参校验失败 / trash 失败）；裁决性结果一律走回执不抛错。
   */
  async removeAttachment(
    sessionId: string,
    fileName: string,
  ): Promise<{ removed: boolean; reason?: 'referenced' | 'not_found' | 'unverifiable' }> {
    if (!sessionId) throw new Error('remove-session-attachment requires non-empty sessionId')
    assertRemovableFileName(fileName)
    // getAttachmentsDir 内已校验 sessionId 字符集（防路径穿越）
    const dir = getAttachmentsDir(sessionId)
    const target = resolve(dir, fileName)
    if (!isStrictlyUnder(dir, target)) {
      throw new Error('remove-session-attachment: fileName resolves outside attachments dir')
    }
    const sidecarReason = readSidecarReferenceReason(dir, fileName)
    if (sidecarReason) return { removed: false, reason: sidecarReason }
    if (!existsSync(target)) return { removed: false, reason: 'not_found' }
    // mac 走废纸篓（可恢复）；trash 失败保留原地 + 抛结构化错误（含恢复指引），向上透传
    await this.trashPort.trashFile(target)
    return { removed: true }
  }

  /**
   * 追加/覆盖一条 segments 元数据到 sidecar（segments.json）。
   *
   * 主键契约（消息域重构）：条目身份 = messageId（runtime 受理生成的裸 uuid，见
   * attachSegmentsSidecar 受理直写入口）；旧 clientUuid/deferEntryId 键只读兼容——去重
   * 判定经 shared segmentsEntryMessageId 单点（先 messageId，后旧键剥前缀归一），读侧
   * 历史条目（renderer 旧通道写入）不迁移不重写。
   * [prune RV-10] 返回 evicted（本次写入淘汰的最旧条目数，0 = 无淘汰）；写失败仍 throw。
   * atomic 写（tmp + rename），Windows EPERM/ENOTEMPTY 兜底 unlink+retry（原样搬自 main，TC3 零削弱）。
   */
  async writeSegmentsMetadata(sessionId: string, entry: SegmentsMetadataEntry): Promise<{ evicted: number }> {
    return writeSegmentsEntry(sessionId, entry)
  }
}

/**
 * sidecar 写入单点（类方法与受理直写入口共用；caps 淘汰 / 去重 / atomic 写全在此）。
 */
async function writeSegmentsEntry(sessionId: string, entry: SegmentsMetadataEntry): Promise<{ evicted: number }> {
  if (!sessionId) throw new Error('write-segments-metadata requires non-empty sessionId')
  try {
    // [prune B6-3] 写入侧上界（对齐 notice.append 预算形态）：sidecar 是渲染端可控输入，
    // 单条超限显式拒绝（throw → handler sendError），不截断；累计条数 / 累计字节超限
    // 由下方 enforceSegmentsSidecarCaps drop-oldest 淘汰（[prune RV-10]）；读侧
    // （快照装配）因此解析体积有界。
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') // PRUNE2-B6-3-WRITE-BOUNDS
    if (entryBytes > SEGMENTS_WRITE_ENTRY_MAX_BYTES) {
      throw new Error(`write-segments-metadata entry exceeds ${SEGMENTS_WRITE_ENTRY_MAX_BYTES} bytes (got ${entryBytes})`)
    }
    const dir = getAttachmentsDir(sessionId)
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, 'segments.json')
    const file = readSegmentsFileForWrite(filePath)
    // 累计上界只约束「追加新 key」；同 key 覆盖（去重重发）不因存量已满而拒绝。
    // 去重身份判定经 segmentsEntryMessageId 单点（messageId 优先，旧 clientUuid/
    // deferEntryId 键只读兼容归一到同一裸 uuid 空间比对）。
    const entryId = segmentsEntryMessageId(entry)
    const idx = entryId === null
      ? -1
      : file.entries.findIndex((e) => segmentsEntryMessageId(e) === entryId)
    // [prune RV-10] 上界失败形态从「静默永久降级」改为 drop-oldest 淘汰：满 512 条 /
    // 4MB 后的新条目不再恒被拒绝（客户端 fire-and-forget，拒绝 = 用户零可见信号、此后
    // 全部结构化消息重载退化纯文本），而是从最旧条目起淘汰到新条目可写入，warn 一次
    // （含淘汰原因与条数）；RPC 回执带 evicted 原因字段。badge 语义影响（最旧结构化段
    // 不再重放）在 api.md「配置」节 segments sidecar 行声明。
    const evicted = idx < 0 ? enforceSegmentsSidecarCaps(file, entryBytes, sessionId) : 0 // PRUNE4-RV10-SIDECAR-DROP-OLDEST
    if (idx >= 0) file.entries[idx] = entry
    else file.entries.push(entry)
    writeSegmentsFileAtomic(filePath, file)
    return { evicted }
  } catch (err) {
    console.error('[session-service] writeSegmentsMetadata failed:', err)
    throw new Error('write-segments-metadata failed')
  }
}

/**
 * runtime 受理直写入口（消息域重构：segments sidecar 主键 messageId，写侧从 renderer
 * writeSegments 通道收敛到 runtime 受理链）：投递受理（session-delivery-registry.submit
 * 受理路径）调用本函数，把原始 segments 快照按 messageId 落盘——重开/历史读链按同一
 * messageId 回填 badge（entry-tree-builder backfillSegments 单键链，旧键只读兼容）。
 *
 * 接线点报告（registry 文件不在本节点 writes）：registry 提交受理后、出站投递前，以
 * record.messageId + input.segments 调本入口（fire-and-forget，写失败 warn 不阻断投递——
 * badge 回填是增强面非投递正确性）；接线落地前旧 renderer writeSegments RPC 通道
 * （session-message-handler handleSessionWriteSegments → writeSegmentsMetadata）仍在役。
 */
export async function attachSegmentsSidecar(
  sessionId: string,
  messageId: string,
  segments: readonly Segment[],
): Promise<{ evicted: number }> {
  if (!isMessageId(messageId)) throw new Error(`attach-segments-sidecar: messageId must be bare uuid form, got: ${messageId}`)
  if (segments.length === 0) return { evicted: 0 }
  return writeSegmentsEntry(sessionId, { messageId, segments: [...segments], timestamp: Date.now() })
}

// 读已有（文件不存在 → 空；损坏 → 隔离现场后降级为空，best-effort 不阻断写入；
// 非常规文件占位 → 守卫拒绝后降级为空，不隔离不阻塞）
function readSegmentsFileForWrite(filePath: string): SegmentsMetadataFile {
  if (!existsSync(filePath)) return { version: 1, entries: [] }
  try {
    const raw = readRegularFileSync(filePath) // PRUNE5-RV2-1-WRITE-RF-GUARD
    const parsed = JSON.parse(raw) as SegmentsMetadataFile
    return parsed && Array.isArray(parsed.entries) ? parsed : { version: 1, entries: [] }
  } catch (e) {
    // [prune RV2-1] 写路径与快照侧同守卫族：segments.json 被 FIFO / 设备 / 目录占位时，
    // 裸 readFileSync 的 open 会挂死整个 runtime 事件循环（本函数每条结构化消息必经）——
    // readRegularFileSync 的 O_NONBLOCK 打开 + fstat 复核让占位在 open 处即被拒绝，
    // 降级为空后由下方 atomic 写以 tmp+rename 收复路径（占位物被常规文件替换）。
    // 占位不是「半截文件」，不进隔离（quarantine 会把 FIFO 改名保留成 .corrupt 现场物）。
    if (isNotRegularFileError(e)) {
      console.warn(`[session-service] segments sidecar is not a regular file, existing entries degraded to empty before write path=${filePath} error=${e instanceof Error ? e.message : String(e)}`)
    } else {
      // D1c 损坏隔离（integrity-hardening.md §3.1）：半截文件先 rename .corrupt-<ts>
      // 保留取证再降级为空——否则下方写入把「半截」合法化成「全空」，历史 segments
      // 永久丢失且不可恢复（与 JsonStore 共用同一 quarantine 实现，避免行为漂移）
      quarantineCorruptFile(filePath, { tag: 'session-service', reason: 'segments.json malformed', cause: e })
    }
    return { version: 1, entries: [] }
  }
}


function enforceSegmentsSidecarCaps(file: SegmentsMetadataFile, entryBytes: number, sessionId: string): number {
  // 单遍计数 + 指针淘汰：本函数在每条结构化消息的写入口上（热路径），旧实现每轮 while
  // 都 reduce 重算总量并重新 stringify 全部条目、且用 shift() 搬移数组——512 条上限下
  // 是 O(n²) 次序列化与 O(n²) 次搬移。改为每条只序列化一次、总量随淘汰递减、最后一次性
  // 切片，O(n)。
  const entryByteSizes = file.entries.map((e) => Buffer.byteLength(JSON.stringify(e), 'utf8'))
  let totalBytes = entryByteSizes.reduce((sum, size) => sum + size, 0)
  let dropCount = 0
  while (file.entries.length - dropCount >= SEGMENTS_SIDECAR_MAX_ENTRIES
    || totalBytes + entryBytes > SEGMENTS_SIDECAR_MAX_BYTES) {
    // 循环必终止：entryBytes 已过写入口单条 64KB 上界（单条超限在写入口 throw，
    // 上界处置不在本函数），恒 < 4MB 累计上限——字节条件触发时 totalBytes >
    // 4MB - 64KB，sidecar 必有可淘汰条目；条数条件触发时同理。
    totalBytes -= entryByteSizes[dropCount] ?? 0
    dropCount += 1
  }
  const evicted = dropCount
  if (evicted > 0) {
    file.entries = file.entries.slice(dropCount)
    console.warn(`[session-service] segments sidecar cap reached; dropped ${evicted} oldest entr${evicted === 1 ? 'y' : 'ies'} (reason=sidecar-cap-drop-oldest, limits entries=${SEGMENTS_SIDECAR_MAX_ENTRIES}/bytes=${SEGMENTS_SIDECAR_MAX_BYTES}) sid=${sessionId}`)
  }
  return evicted
}

// atomic 写：临时文件 + rename。POSIX 同文件系统 rename 原子；
// Windows 目标已存在时 renameSync 抛 EPERM/ENOTEMPTY → unlink 后重试。
function writeSegmentsFileAtomic(filePath: string, file: SegmentsMetadataFile): void {
  const JSON_INDENT = 2
  const tmpPath = filePath + '.tmp'
  writeFileSync(tmpPath, JSON.stringify(file, null, JSON_INDENT), 'utf-8')
  try {
    renameSync(tmpPath, filePath)
  } catch {
    // eslint-disable-next-line taste/no-silent-catch -- 目标不存在属预期（首次写入）；非 enoent 也无法恢复（后续 rename 会抛）
    try { unlinkSync(filePath) } catch { /* 目标不存在，忽略 */ }
    try {
      renameSync(tmpPath, filePath)
    } catch (retryErr) {
      // eslint-disable-next-line taste/no-silent-catch -- tmpPath 可能已被 rename 消费（并发竞争）；retryErr 才是要抛的真错误
      try { unlinkSync(tmpPath) } catch { /* tmpPath 可能已被 rename 消费，忽略 */ }
      throw retryErr
    }
  }
}

/** removeAttachment 的 fileName 合法性断言（路径分隔符 / .. / 控制字符 / 空串）。 */
function assertRemovableFileName(fileName: string): void {
  if (
    !fileName
    || fileName.includes('/')
    || fileName.includes('\\')
    || fileName.includes('..')
    || /[\x00-\x1f]/.test(fileName)
  ) {
    throw new Error('remove-session-attachment: illegal fileName（路径分隔符 / .. / 控制字符 / 空串）')
  }
}

/**
 * sidecar 引用检查（防误删已发送附件——唯一事实源）。返回拒绝删除的 reason，可删返回 null。
 * segments.json 读不了/解析不了 → unverifiable（无法证明附件未被引用，拒绝删除防误删）。
 */
function readSidecarReferenceReason(dir: string, fileName: string): 'referenced' | 'unverifiable' | null {
  const sidecarPath = join(dir, 'segments.json')
  if (!existsSync(sidecarPath)) return null
  let entries: SegmentsMetadataEntry[] | null = null
  try {
    // 与写路径 readSegmentsFileForWrite 同守卫族：segments.json 被 FIFO / 设备 / 目录
    // 占位时，裸 readFileSync 的 open 会挂死整个 runtime 事件循环（removeAttachment 链）——
    // readRegularFileSync 的 O_NONBLOCK 打开 + fstat 复核让占位在 open 处即被拒绝，
    // 走下方 catch 按「读不了 → unverifiable」拒绝删除（防误删语义不变，不挂死）。
    const parsed = JSON.parse(readRegularFileSync(sidecarPath)) as SegmentsMetadataFile
    if (parsed && Array.isArray(parsed.entries) && parsed.entries.length > 0) entries = parsed.entries
  } catch {
    entries = null
  }
  if (entries === null) {
    console.warn('[session-service] removeAttachment: segments.json 空/损坏，无法证明附件未被引用，拒绝删除（防误删已发送附件）', fileName)
    return 'unverifiable'
  }
  const referenced = entries.some((entry) =>
    entry.segments.some((seg) => seg.type === 'image' && seg.fileName === fileName),
  )
  return referenced ? 'referenced' : null
}

/** 生成 YYYYMMDD-HHMM 时间戳（displayName 用，本地时区；原样搬自 main privileged-handlers） */
function formatTimestamp(): string {
  const d = new Date()
  const PAD_WIDTH = 2
  const JANUARY_OFFSET = 1
  const pad = (n: number) => String(n).padStart(PAD_WIDTH, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + JANUARY_OFFSET)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
}
