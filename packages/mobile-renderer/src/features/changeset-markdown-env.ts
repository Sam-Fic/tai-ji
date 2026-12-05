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
 */
import { computed, type ComputedRef, type Ref } from 'vue'
import type { Message } from '@taiji/shared'

/** basename（最后一个 `/` 后段；无 `/` 即原样） */
function basenameOf(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(idx + 1) : path
}

/**
 * 排序后 JSON 序列化串（记忆键：串相等 ⇔ 路径集合相等——排序消除消息顺序抖动；
 * JSON.stringify 对路径内的换行等控制字符转义，消 join('\n') 的跨元素拼接碰撞——
 * 路径 [a, b] 与含换行路径 ["a\nb"] 映射不同键，card-03-2）。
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
 * 变更集白名单 env（组件级 computed；messages 变化时串比对决定是否重建集合）。
 */
export function createChangesetMarkdownEnv(messages: Ref<Message[]>): ComputedRef<{ filePaths: Set<string>; localFiles: Set<string> }> {
  let lastKey: string | null = null
  let lastFilePaths = new Set<string>()
  let lastLocalFiles = new Set<string>()

  return computed<{ filePaths: Set<string>; localFiles: Set<string> }>(() => {
    const paths = collectChangesetPaths(messages.value)
    const key = memoKeyOf(paths)

    if (key !== lastKey) {
      lastFilePaths = new Set(paths)
      lastLocalFiles = new Set(paths.map(basenameOf))
      lastKey = key
    }
    return { filePaths: lastFilePaths, localFiles: lastLocalFiles }
  })
}
