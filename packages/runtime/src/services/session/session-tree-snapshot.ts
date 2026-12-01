/**
 * 树快照纯函数共享模块（edit-resend 设计表 1 A-rt-class 落点）：从 revoke-orchestrator.ts
 * 原样搬出的「pi 树语义」纯函数，撤回（RevokeOrchestrator）与编辑重发（EditResendOrchestrator）
 * 两个编排共用。按变化原因拆模块：pi 树语义变化只改本模块一处，产品语义（临界区 / reply
 * 语义 / 失败码路由）各编排自持。
 *
 * 搬家纪律（E-11 / RF-13）：行为逐字节不变——读侧防御口径、uuid 双形态分派、entry.id 集合
 * 谓词全部保持；`REVOKED_SIGNAL_CUSTOM_TYPE` 不搬家（check-cross-process-literals.mjs 钉死
 * revoke-orchestrator.ts 与 host-commands.ts 双文件，E-24）；复核三判定抽纯函数
 * verifyTreeRewind（C-09）：只判定不失效，失效副作用留两编排各自调用点（原 verifyRewind
 * 为 private 且带 invalidateDerived 副作用）。
 *
 * 读者普查（C-proc-28）：本模块的 get_entries 读点在 docs/architecture/session-readers-census.md
 * §6 N13 行登记（原 revoke-orchestrator 内联读点搬家后同 commit 改登记，消费方 = 撤回 +
 * 编辑重发两编排）。
 */
import { BARE_UUID_RE, MSG_ID_TAG_RE } from '@taiji/shared'
import type { IPiEngine } from '../ports/pi-engine.js'
import type { IManagedSessionView } from './types.js'
import { bareMarkerId, piContentText } from './session-delivery-registry.js'

/**
 * msg-id-mapper custom entry 的 customType（双侧同构字面量：SSOT 在 extension 源码 +
 * infra/pi/entry-tree-builder.ts 的同名私有常量——本模块领地不含 entry-tree-builder，
 * 自持；形态变更须三侧同步，禁单侧修改）。
 */
const CLIENT_MSG_ID_TYPE = 'taiji.client-msg-id'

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
 * 末尾锚（注释锚②语义，见 revoke-orchestrator 文件头）：真标记恒尾附构造（内核
 * withDeliveryMarker 对全部投递消息统一尾附——纯文本同样携带），故锚定「entry 文本末尾
 * 位置」命中：用户原文内嵌的标记字面通常不在末尾，构造性区分；「完美布局的内嵌假标记」
 * 极端形态是 D7 层 2 已知边界（信息论不可分），不在此放宽为全文搜索（会破坏防内嵌误命中
 * 设计）。
 */
function endsWithMarkerFor(text: string, bareId: string): boolean {
  const global = new RegExp(MSG_ID_TAG_RE.source, 'gi')
  const want = bareId.toLowerCase()
  for (const m of text.matchAll(global)) {
    const uuid = (m[2] ?? '').toLowerCase()
    if (uuid === want && m.index !== undefined && m.index + m[0].length === text.length) return true
  }
  return false
}

/** 通道 a：msg-id-mapper custom entry 映射（customType 过滤 + data 形状检查——entry-tree-builder 同款防御）。miss（含映射指向 entry 不在文件的数据断链形态）返回 null，调用方落通道 b 继续。 */
function locateViaClientUuidMap(
  snapshot: TreeSnapshot,
  targetId: string,
): { entryId: string; content: string } | null {
  // 末尾锚校验（P-04-02 wave-1 修复，语义对齐 ADR-0076「末尾锚」/ 通道 b 同款判据）：
  // mapper TAG_MATCH 取文本内任意位置的首个标记，用户正文内嵌标记可把任意 entry 登记
  // 为目标 clientUuid 的映射——真标记恒由内核尾附构造（endsWithMarkerFor 注释），故映射
  // entry 必须是该 clientUuid 投递标记在文件序（byId 插入序 = append-only 文件序）的末次
  // 尾锚出现；不满足 = 通道失败，落通道 b（裸标记末尾锚）继续，双通道均 miss → null
  //（调用方回 no-mapping）。
  const bare = bareMarkerId(targetId)
  let lastMarkedEntryId: string | null = null
  for (const entry of snapshot.byId.values()) {
    if (entry.type !== 'message' || entry.message?.role !== 'user') continue
    const text = piContentText(entry.message.content)
    if (text !== '' && endsWithMarkerFor(text, bare)) lastMarkedEntryId = entry.id
  }
  for (const entry of snapshot.byId.values()) {
    if (entry.customType !== CLIENT_MSG_ID_TYPE) continue
    const data = entry.data as Partial<{ clientUuid?: unknown; userEntryId?: unknown }> | null | undefined
    if (data && data.clientUuid === targetId && typeof data.userEntryId === 'string') {
      const target = snapshot.byId.get(data.userEntryId)
      if (target && target.id === lastMarkedEntryId) return { entryId: target.id, content: userEntryText(target) }
      return null
    }
  }
  return null
}

/** 通道 b：user entry 文本裸标记末尾锚（uuid 双形态归一——MSG_ID_TAG_RE 捕获组 2 恒裸形态）。 */
function locateViaBareMarker(
  snapshot: TreeSnapshot,
  targetId: string,
): { entryId: string; content: string } | null {
  const bare = bareMarkerId(targetId)
  for (const entry of snapshot.byId.values()) {
    if (entry.type !== 'message' || entry.message?.role !== 'user') continue
    const text = piContentText(entry.message.content)
    if (text !== '' && endsWithMarkerFor(text, bare)) return { entryId: entry.id, content: text }
  }
  return null
}

/**
 * 定位目标 entryId（targetId 双形态分派）。原前提「renderer 消息 id 两空间互斥使分派
 * 构造性可靠」被 U8 保留原 id 削弱：外来条目 clientUuid 可为裸 uuid 形态（chat store appendUser
 * 无前缀校验），其投递裸标记恰以裸 uuid 落在 transcript——uuid 形态目标统一进分派收编，
 * 仅 pi entryId（8 位 hex）保持直用：
 * - `u-` 前缀形态（live 态 clientUuid）→ 双通道：a) msg-id-mapper custom entry 映射
 *   （富消息；mapper 只写 u- 形态 clientUuid）；b) miss 时 user entry 文本裸标记末尾锚 +
 *   uuid === bareMarkerId(targetId) 校验（纯文本消息无映射 entry 的主导形态）。
 *   双通道均 miss → null（调用方回 no-mapping）。
 * - 裸 uuid 子形态（U8 保留原 id）→ 仅通道 b：mapper 只写 u- 形态，custom entry 映射对裸
 *   uuid 恒 miss（审计候选 1 删除该恒 miss 兜底——通道 b 的末尾锚经 bareMarkerId 恒等
 *   归一同样命中，行为不变）。
 * - 其余形态（基线/重开态 pi entryId，8 位 hex）→ 直接用作 entryId（活跃路径校验兜底
 *   语义错误目标——不在全文件即 no-mapping）；content 尽力查取（目标非 user message 时空串）。
 */
export function locateTarget(
  snapshot: TreeSnapshot,
  targetId: string,
): { entryId: string; content: string } | null {
  if (targetId.startsWith('u-')) {
    const mapped = locateViaClientUuidMap(snapshot, targetId)
    if (mapped) return mapped
  }
  if (targetId.startsWith('u-') || BARE_UUID_RE.test(targetId)) {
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
