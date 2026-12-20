/**
 * 树快照纯函数共享模块（edit-resend 设计表 1 A-rt-class 落点）：从 revoke-orchestrator.ts
 * 原样搬出的「pi 树语义」纯函数，撤回（RevokeOrchestrator）与编辑重发（EditResendOrchestrator）
 * 两个编排共用。按变化原因拆模块：pi 树语义变化只改本模块一处，产品语义（临界区 / reply
 * 语义 / 失败码路由）各编排自持。
 *
 * 搬家纪律（E-11 / RF-13）：行为逐字节不变——读侧防御口径、entry.id 集合
 * 谓词全部保持；`REVOKED_SIGNAL_CUSTOM_TYPE` 不搬家（check-cross-process-literals.mjs 钉死
 * revoke-orchestrator.ts 与 host-commands.ts 双文件，E-24）；复核三判定抽纯函数
 * verifyTreeRewind（C-09）：只判定不失效，失效副作用留两编排各自调用点（原 verifyRewind
 * 为 private 且带 invalidateDerived 副作用）。
 *
 * 读者普查（C-proc-28）：本模块的 get_entries 读点在 docs/architecture/session-readers-census.md
 * §6 N13 行登记（原 revoke-orchestrator 内联读点搬家后同 commit 改登记，消费方 = 撤回 +
 * 编辑重发两编排）。
 */
import { isMessageId, markerLiteral } from '@taiji/shared'
import type { IPiEngine } from '../ports/pi-engine.js'
import type { IManagedSessionView } from './types.js'
import { piContentText } from './session-delivery-registry.js'

/** get_entries entry 的域内宽形态（wire 是 unknown——逐字段检查后使用，与 registry 的 readTranscriptUserTexts 同款防御口径）。数据形状 type alias（非可实现契约接口）。[P-07-5 wave-1] 全仓零外部引用，不导出。 */
type RawTreeEntry = {
  type?: unknown
  id: string
  parentId: string | null
  message?: { role?: unknown; content?: unknown }
  customType?: unknown
  data?: unknown
}

/** get_entries 快照（定位与活跃路径校验共用一次拉取——同一份数据）。[P-07-5 wave-1] 全仓零外部引用，不导出。 */
type TreeSnapshot = {
  byId: Map<string, RawTreeEntry>
  leafId: string | null
}

/** leafId 沿 parentId 回溯的活跃链（校验谓词的数据范围）。[P-07-5 wave-1] 全仓零外部引用，不导出。 */
type ActiveChain = {
  /** 回溯链上的 entry.id 集合（活跃路径派生——谓词按此集合判定，非字符串包含）。 */
  ids: Set<string>
  /** false = parentId 指向缺失 entry / 环（数据断链）——校验不可信，按 nav-failed 处理。 */
  complete: boolean
}

function warn(...args: unknown[]): void {
  console.warn('[session-tree-snapshot]', ...args)
}

/** get_entries → 快照（防御式解析；失败/形状不符返回 null——调用方按 nav-failed 处理）。 */
export async function readTreeSnapshot(client: IPiEngine): Promise<TreeSnapshot | null> {
  try {
    const msg = (await client.getEntries()) as { data?: { entries?: unknown; leafId?: unknown } } | null
    const raw = msg?.data?.entries
    if (!Array.isArray(raw)) return null
    const byId = new Map<string, RawTreeEntry>()
    for (const item of raw) {
      const e = item as { id?: unknown; parentId?: unknown } | null
      if (!e || typeof e.id !== 'string') continue
      byId.set(e.id, {
        ...(e as RawTreeEntry),
        parentId: typeof e.parentId === 'string' ? e.parentId : null,
      })
    }
    const leafId = typeof msg?.data?.leafId === 'string' ? msg.data.leafId : null
    return { byId, leafId }
  } catch (e) {
    warn('get_entries failed:', e)
    return null
  }
}

/** 活跃路径回溯（从 leafId 沿 parentId 到根）。 */
export function walkActiveChain(snapshot: TreeSnapshot): ActiveChain {
  const ids = new Set<string>()
  let cur = snapshot.leafId
  while (cur !== null) {
    if (ids.has(cur)) return { ids, complete: false } // parentId 环（数据异常）
    const entry = snapshot.byId.get(cur)
    if (!entry) return { ids, complete: false } // parentId 悬空（断链）
    ids.add(cur)
    cur = entry.parentId
  }
  // cur === null = 链自然终止（初始 leafId 为空的空 session，或根 entry parentId=null）。
  return { ids, complete: true }
}

/** user message entry → transcript 原文（含投递裸标记，raw 不剥——剥标记与整批切条在 renderer）。 */
function userEntryText(entry: RawTreeEntry): string {
  if (entry.type !== 'message' || entry.message?.role !== 'user') return ''
  return piContentText(entry.message.content)
}

/**
 * 末尾锚（注释锚②语义，见 revoke-orchestrator 文件头）：新形态 marker 恒尾附（出站时
 * 追加一次，模板展开后拼接），legacy `u-` 前缀形态同样落文本尾，锚定「entry 文本末尾
 * 位置」命中：用户原文内嵌的标记字面通常不在末尾，构造性区分；「完美布局的内嵌假标记」
 * 极端形态是 D7 层 2 已知边界（信息论不可分），不在此放宽为全文搜索（会破坏防内嵌误命中
 * 设计）。共享常量构造期望字面（不手写 marker 正则），小写归一比较。
 */
function endsWithMarkerFor(text: string, bareId: string): boolean {
  const want = bareId.toLowerCase()
  const current = markerLiteral(want)
  const legacy = markerLiteral(`u-${want}`)
  return text.slice(-current.length).toLowerCase() === current
    || text.slice(-legacy.length).toLowerCase() === legacy
}

/** user entry 文本裸标记末尾锚定位（messageId 裸 uuid 与标记内 uuid 全等）。 */
function locateViaBareMarker(
  snapshot: TreeSnapshot,
  targetId: string,
): { entryId: string; content: string } | null {
  for (const entry of snapshot.byId.values()) {
    if (entry.type !== 'message' || entry.message?.role !== 'user') continue
    const text = piContentText(entry.message.content)
    if (text !== '' && endsWithMarkerFor(text, targetId)) return { entryId: entry.id, content: text }
  }
  return null
}

/**
 * 定位目标 entryId（形态二分）。
 * - messageId（裸 uuid，isMessageId）→ user entry 文本裸标记末尾锚定位；miss → null
 *   （调用方回 no-mapping；legacy `u-` 前缀形态标记同锚兼容）。
 * - 其余形态（pi entryId，8 位 hex）→ 直接用作 entryId（活跃路径校验兜底语义错误目标
 *   ——不在全文件即 no-mapping）；content 尽力查取（目标非 user message 时空串）。
 */
export function locateTarget(
  snapshot: TreeSnapshot,
  targetId: string,
): { entryId: string; content: string } | null {
  if (isMessageId(targetId)) {
    return locateViaBareMarker(snapshot, targetId)
  }
  const direct = snapshot.byId.get(targetId)
  return { entryId: targetId, content: direct ? userEntryText(direct) : '' }
}

/**
 * 空闲判定（busy 触发点：turn 活跃 / compacting / bash / handingOff，原名
 * isOccupiedForRevoke——搬家时按共享模块命名口径更名，判定式不变）。判定式 = occupancy
 * 四维直接读取（chat-flow-consistency D1 后 occupancy 是四维唯一存储），不另设平行标志。
 * handingOff 纳入判定：交接编排在途窗口（置位到 settle）内的树回退会与交接后的暂存投回
 * 路径交错，按 busy 拦截（四维完整域执行，行为语义如有裁决反转，回退点 = 本布尔分支）。
 */
export function isOccupiedForTreeRewind(view: IManagedSessionView | undefined): boolean {
  if (!view) return false // 无视图（测试/异常装配）按空闲——与 holdReasonOf 同款宽容，后续 ensureActive 失败可见
  const occ = view.occupancy ?? { turn: 'idle' as const, compacting: false, bash: false, handingOff: false }
  return occ.turn !== 'idle' || occ.compacting || occ.bash || occ.handingOff
}

/**
 * 复核三判定纯函数（post-signal，prompt resolve 后调用；C-09 抽取——原
 * RevokeOrchestrator.verifyRewind 的判定段）：对 nav 后快照做「读成功 / 链完整 / 目标已
 * 离链 / 父节点到达」四步判定。只判定不失效——失效副作用（含「target-on-chain 刻意不失效」
 * 的不对称）由调用方按裁决表执行：
 * - read-failed / chain-broken / parent-not-reached → 不确定态，调用方做防御性派生态失效
 *   后回 nav-failed（失效幂等：树未回退时全量重算收敛到同态零副作用）；
 * - target-on-chain → 树确证未回退，无残影产生，调用方不失效直接回 nav-failed；
 * - ok → 树回退确证，调用方走确认后失效 + 后续步骤。
 * 谓词（注释锚③语义）：按回溯链 entry.id 集合判定，禁序列化字符串包含判法——
 * LabelEntry.targetId 字段指向目标消息，字符串包含判法会误报「路径仍含目标」。
 * [P-07-5 wave-1] 全仓零外部引用，不导出。
 */
type TreeRewindVerdict =
  | 'ok'
  | 'read-failed'
  | 'chain-broken'
  | 'target-on-chain'
  | 'parent-not-reached'

export function verifyTreeRewind(
  after: TreeSnapshot | null,
  located: { entryId: string },
  expectedParentId: string | null,
): TreeRewindVerdict {
  if (!after) return 'read-failed'
  const post = walkActiveChain(after)
  if (!post.complete) return 'chain-broken'
  if (post.ids.has(located.entryId)) return 'target-on-chain'
  // expectedParentId === null（目标是根）时活跃链自然终止即达成（complete 已判定）；
  // 否则按 entry.id 集合判定。
  return expectedParentId === null || post.ids.has(expectedParentId) ? 'ok' : 'parent-not-reached'
}
