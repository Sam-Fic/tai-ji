/**
 * 变更集 markdown 白名单 env（mobile-v3 P0 枝 3，design G10 / R-②-1）。
 *
 * 变更集条目 → MarkdownEnv 双集合：
 * - filePaths：全部消息 fileChanges[].filePath（含 `/` 路径精确匹配通路——正文路径形
 *   「src/app.ts」链接化）；
 * - localFiles：变更集 basename 集合（裸文件名链接化通路——根级变更文件「README.md」
 *   命中后经歧义浮层选中打开，R-②-1：只喂 filePaths 时裸名触发 `.md-ambiguous` 而候选
 *   恒空 = 假入口；候选由壳 loadFileCandidates 从当前变更集供给）。
 *
 * Set 引用按值恒等记忆（串不变复用上一引用）：流式 delta 每帧重建 messages 数组但
 * fileChanges 不变时 env 两集合引用稳定——isCacheStable（markdown-incremental）按三项
 * 引用比较，引用恒等 → 增量缓存不失稳，前缀段不重渲染（「恒等」用例承载）。
 * 空变更集返回两个空 Set（collectPathHits 对空集关闭识别——两通路全关，与桌面空 env
 * 形态一致）。
 *
 * 键计算增量化（frontend-incremental M3，Stage 2）：旧实现每帧对全部消息 collectChangesetPaths
 * + 排序 + JSON.stringify 算键（键命中集合引用虽稳，但键计算本身每帧照付）。现按三层递减：
 * ① 流式 delta 快路径——长度不变 ∧ 末条换新引用 ∧ 末条 fileChanges 数组引用不变（含
 *    undefined===undefined；数组不可变 ADR-0039 ⇒ 引用同 ⇔ 内容同）⇒ 带变更集消息引用
 *    序列必然未变，O(1) 直接返回上次 env（零全扫零排序零序列化）；store 契约：text delta
 *    帧只替换末条 streaming assistant 且 spread 复制同引用 fileChanges；
 * ② 全扫路径只读带 fileChanges 的消息，单条提取经闭包 WeakMap<Message, readonly string[]>
 *    缓存（同一消息引用的 fileChanges 终生不变，路径列表算一次永久复用）；
 * ③ 带变更集消息引用序列与上次全等时连键都不重算（引用同 ⇒ 单条路径同 ⇒ 拼接结果同）；
 *    序列真变化才排序 + 序列化，串不变仍复用上一引用（值恒等语义保留）。导出签名与
 * 语义 100% 兼容。
 */
import { computed, type ComputedRef, type Ref } from 'vue'
import type { Message } from '@taiji/shared'

/** basename（最后一个 `/` 后段；无 `/` 即原样） */
function basenameOf(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(idx + 1) : path
}

/**
 * 排序后 JSON 序列化串（集合内容键：串相等 ⇔ 路径集合相等——排序消除消息顺序抖动；
 * JSON.stringify 对路径内的换行等控制字符转义，消 join('\n') 的跨元素拼接碰撞——
 * 路径 [a, b] 与含换行路径 ["a\nb"] 映射不同键，card-03-2）。M3 后仅在带变更集消息
 * 引用序列真变化时调用（增量键的第二层守卫）。
 */
function memoKeyOf(paths: string[]): string {
  return JSON.stringify([...paths].sort())
}

/**
 * 全部消息 fileChanges[].filePath 平铺（assistant 挂 fileChanges；输入数组只读）。
 */
export function collectChangesetPaths(messages: readonly Message[]): string[] {
  const out: string[] = []
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.fileChanges) continue
    for (const c of m.fileChanges) out.push(c.filePath)
  }
  return out
}

/**
 * 变更集白名单 env（组件级 computed；M3 增量键机制见文件头——流式 delta O(1) 快路径、
 * per-message 提取缓存、源引用序列比对三级递减；集合仍按串恒等记忆）。
 * 全部增量状态（msgPathsCache / 源序列快照 / 末条引用基线）收在本工厂闭包内——
 * 零新增模块级可变容器，实例间零共享。
 */
export function createChangesetMarkdownEnv(messages: Ref<Message[]>): ComputedRef<{ filePaths: Set<string>; localFiles: Set<string> }> {
  // per-message 路径缓存：ADR-0039 引用恒等（消息不可变替换）⇒ 同一引用的 fileChanges
  // 终生不变，单条提取一次成算，历史消息零重提取。
  const msgPathsCache = new WeakMap<Message, readonly string[]>()
  let lastSources: readonly Message[] = []
  let lastKey: string | null = null
  let lastFilePaths = new Set<string>()
  let lastLocalFiles = new Set<string>()
  // 流式 delta 快路径判据基线：上次扫描的消息数与末条引用（-1 = 从未扫描）
  let lastSeenLen = -1
  let lastSeenTail: Message | null = null

  return computed<{ filePaths: Set<string>; localFiles: Set<string> }>(() => {
    const msgs = messages.value
    const len = msgs.length
    const tail = len > 0 ? msgs[len - 1] : null

    // 快路径（零全扫零排序零序列化）：长度不变 ∧ 末条换新引用 ∧ 末条 fileChanges 数组
    // 引用不变——store 契约「text delta 帧只替换末条 streaming assistant（spread 复制同
    // 引用 fileChanges）」下带变更集消息引用序列必然未变，上次 env 原样返回。
    if (
      len === lastSeenLen &&
      tail !== null &&
      tail !== lastSeenTail &&
      tail.fileChanges === lastSeenTail?.fileChanges
    ) {
      lastSeenTail = tail
      return { filePaths: lastFilePaths, localFiles: lastLocalFiles }
    }
    lastSeenLen = len
    lastSeenTail = tail

    const { sources, sourcePaths } = scanChangesetSources(msgs, msgPathsCache)

    // 引用序列全等 ⇒ 单条路径全等 ⇒ 拼接与键必然不变：跳过排序与序列化，集合原样复用
    const sameSources =
      sources.length === lastSources.length && sources.every((m, i) => m === lastSources[i])
    if (!sameSources) {
      lastSources = sources
      const flat = flattenSourcePaths(sourcePaths)
      const key = memoKeyOf(flat)
      if (key !== lastKey) {
        lastFilePaths = new Set(flat)
        lastLocalFiles = new Set(flat.map(basenameOf))
        lastKey = key
      }
    }
    return { filePaths: lastFilePaths, localFiles: lastLocalFiles }
  })
}

/** 全扫：只提取带 fileChanges 的消息（单条提取走 msgPathsCache——同一消息引用一次成算）。 */
function scanChangesetSources(
  msgs: readonly Message[],
  cache: WeakMap<Message, readonly string[]>,
): { sources: Message[]; sourcePaths: (readonly string[])[] } {
  const sources: Message[] = []
  const sourcePaths: (readonly string[])[] = []
  for (const m of msgs) {
    if (m.role !== 'assistant' || !m.fileChanges) continue
    let paths = cache.get(m)
    if (paths === undefined) {
      paths = m.fileChanges.map((c) => c.filePath)
      cache.set(m, paths)
    }
    sources.push(m)
    sourcePaths.push(paths)
  }
  return { sources, sourcePaths }
}

/** 变更集条目 filePath 平铺（sourcePaths 按消息序拼接）。 */
function flattenSourcePaths(sourcePaths: readonly (readonly string[])[]): string[] {
  const flat: string[] = []
  for (const paths of sourcePaths) {
    for (const p of paths) flat.push(p)
  }
  return flat
}
