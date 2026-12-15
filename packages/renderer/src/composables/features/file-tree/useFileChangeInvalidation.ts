/**
 * useFileChangeInvalidation —— file_changes ready 帧驱动的失效编排共享 helper（D-9，perf W19）。
 *
 * 触发源（R-23）：浅 watch `() => chatStore.messages.get(sid)?.value`（数组替换触发，W11 既有
 * source 不变）+ 回调内扫尾部 N 条 assistant 消息的 changeSetStatus。file_changes 无独立可订阅
 * 的 composable 层事件（WS 帧经 useChat → effect registry 写 store，本 helper 只能读 store 派生），
 * 而 applyFileChanges 每帧（accumulating/ready）都经 commitMessages 替换消息数组，status map
 * 写在其后同步完成——回调扫描时两者均已就绪。
 *
 * 职责（单一）：ready 转变时以该变更集路径清单调 onInvalidate（目录缓存失效）——ready 帧是每
 * turn 一次的权威全集（isFullSet=true），直接用该消息的 fileChanges 路径清单，比旧的「全消息
 * 累积 diff」更准（同文件二次修改也会再失效）；RPC 失败不阻断（本地清单先行，不依赖 RPC 结果）。
 * git 角标 overlay 刷新不在此处（realtime-file-refresh E10 / E11）：已并入 useGitStatus 的尾随
 * 重拉队列（同一 message.complete / file:changed 信号，1 跑 + 1 排、零 timer，与 git 面板同源）。
 *
 * token 路径零副作用：text_delta commit / accumulating 帧同样触发本回调（数组替换），但扫描
 * 无 ready 转变即 no-op——零 RPC、零 onInvalidate（口径与 09 文档 P-D9-3 一致：非零 watch 回调、
 * 零副作用），扫描成本有界（尾部固定窗口，O(窗口) 非 O(全部消息)）。
 *
 * [代码现实偏差，R-23 措辞修正] changeSetStatus 并非消息内嵌字段，而是 chat store 的
 * changeSetStatuses Map（key `${sid}:${messageId}`，changeset.ts 控制器独占）。扫描经
 * chatStore.getChangeSetStatus(sid, messageId) 读 map——「扫末条消息的 changeSetStatus」的
 * 等价实现。hydrate（重开 session 历史回填）不重建该 map，故重开后历史变更集不再触发
 * 失效/刷新（旧实现按累积 paths 在每次切 sid 时全量重失效）；活跃会话的切走切回仍重扫重失效。
 *
 * 多实例隔离：processedReadyKeys 为每次调用的闭包局部状态，多消费方实例各自独立快照。
 *
 * 依赖方向：本 helper 读 chatStore（composable → store 合法方向，非 stores 间互 import）。
 * onInvalidate 回调仍由调用方表达自己的失效语义。
 */
import { watch, type Ref } from 'vue'
import { useChatStore } from '@/stores/chat'

/**
 * 失效回调：检测到新的 ready 变更集时触发（ready 路径清单语义，非全量重扫 diff）。
 * @param sid        当前 session id（已确保非空）
 * @param newPaths   本次新 ready 变更集（可能多个）并集的 paths（非空）
 */
export type FileChangeInvalidateFn = (sid: string, newPaths: string[]) => void

/**
 * 尾部扫描窗口：ready 帧挂在 turn 的最后一条 assistant 消息（agent_end 时 applyFileChanges
 * 按 messageId 定位、miss 时兜底挂最后一条 assistant），turn 结束后只在尾部。固定窗口保证
 * 每 token 回调的扫描成本 O(1) 级（而非旧实现的 O(全部消息)）。
 *
 * 窗口 8 的充分性事实链：pi 每段 assistant 输出都 emit message_start → event-adapter 译为
 * turn-start → runtime currentMessageId 跟随至 turn 最后一段（event-interpreter turn-start
 * 分支）→ ready 到达时挂载 target 距消息尾部 ≈0-2 条（messageId 命中时最多隔最后一段的
 * tool 结果；miss 兜底挂最后一条 assistant 即尾部 0 位）。已知边界：若同一同步块追加
 * >8 条消息（当前 WS 逐宏任务投递 + commitMessages 逐帧替换数组的模型下不会发生——每帧
 * 独立触发 watch 回调并即时消费尾部），ready 会滑出窗口漏检；取 8 而非 2 是抖动余量。
 */
const READY_SCAN_WINDOW = 8

/**
 * 监听 chat store 该 session 的消息分区，扫尾部消息的 changeSetStatus——检测到新的 ready
 * 变更集时用其 fileChanges 路径清单回调 onInvalidate。其余更新（token commit / accumulating
 * 帧）回调内 no-op。
 *
 * [R-16] watch source 保持 W11 版（per-sid 内层分区 ref，无 deep）：同 sid 数组替换触发 /
 * 异 sid 替换不触发（失效收敛）。
 *
 * @param sessionIdRef session id 的 ref（变化时 watch 自动重订阅 + 快照重置，切回重失效）
 * @param onInvalidate 失效回调，调用方在此表达自己的 invalidate 语义
 * @returns unwatch 函数（组件 onBeforeUnmount 调用，避免泄漏）
 */
export function watchFileChangesForInvalidation(
  sessionIdRef: Ref<string>,
  onInvalidate: FileChangeInvalidateFn,
): () => void {
  const chatStore = useChatStore()
  // 已消费的 ready 变更集 messageId 快照（sid 切换时重置 → 切回时尾部 ready 重新失效，
  // 对齐旧实现「切走后切回从全量开始 diff」的语义）
  let processedReadyKeys = new Set<string>()
  let lastSid: string | null = null

  const unwatch = watch(
    [
      () => sessionIdRef.value,
      // [R-16 / D-1 伴生] source 读 per-sid 内层分区 ref（非整 Map）：同 sid 消息数组替换
      // （commitMessages 的不可变新数组）触发本 watcher；异 sid 分区替换不触发（失效收敛）。
      // sid 增删（外层 Map 替换）仍触发，回调内 ready 扫描兜底（无新 ready 时 no-op）。
      () => chatStore.messages.get(sessionIdRef.value)?.value,
    ],
    () => {
      const sid = sessionIdRef.value
      if (!sid) {
        // session 清空 → 重置快照（下次切回从尾部全量重扫）
        processedReadyKeys = new Set()
        lastSid = null
        return
      }
      if (sid !== lastSid) {
        // session 切换 → 重置快照：切回的 session 尾部 ready 变更集重新失效 + 刷新
        processedReadyKeys = new Set()
        lastSid = sid
      }

      // 尾部有界扫描（新到旧）：收集本次新转变为 ready 的变更集路径（职责一数据源）
      const msgs = chatStore.getMessages(sid)
      const newPaths = new Set<string>()
      const start = Math.max(0, msgs.length - READY_SCAN_WINDOW)
      for (let i = msgs.length - 1; i >= start; i--) {
        const m = msgs[i]
        if (m.role !== 'assistant') continue
        if (chatStore.getChangeSetStatus(sid, m.id) !== 'ready') continue
        if (processedReadyKeys.has(m.id)) continue
        processedReadyKeys.add(m.id)
        for (const fc of m.fileChanges ?? []) newPaths.add(fc.filePath)
      }

      // ready 路径清单直接失效（RPC 无关，先行）
      if (newPaths.size > 0) {
        // P-D9-3 探针：ready 驱动失效（目录/搜索缓存）dev 实测观测点，与 P-D9-2 同风格
        console.debug('[fileTree] ready-driven invalidation (D-9)', { sid, paths: newPaths.size })
        onInvalidate(sid, [...newPaths])
      }
    },
    { immediate: true },
  )

  return unwatch
}
