# 上游已核实结论（指针清单，供 D1 / D2 直接采用）

每条附「已核实」方式与 文件:行号。D2 可复用为核实表起点，但仍须按任务书要求粘贴原文复核；发现行号漂移以当前源码为准并回写本文件。

## 0. 环境盘点（扎根第 0 步，宿主亲自盘点）

| 项 | 内容 |
|---|---|
| 测试入口 | 子包 vitest（配置在各子包 `vitest.config.ts`，从子包目录运行）：`packages/core/package.json` scripts.test=`vitest run --pool=threads`、`packages/shared/package.json` 同、`packages/runtime/package.json` scripts.test=`node scripts/vitest-run.mjs`（剥 `--` 后透传 vitest，`packages/runtime/scripts/vitest-run.mjs:1-20`）、`packages/ui/package.json` 同 core。根目录是唯一合法全仓入口（`AGENTS.md:133`「禁止从包目录外触发 vitest 扫描式跑测——根目录是唯一合法全仓入口」；D2-B 订正：原引 :125 为行号漂移）。运行配置 `.tree-plant/chat-log.json` testCommand 已按目录过滤。 |
| 类型检查入口 | 子包 `typecheck` 脚本：core/shared/runtime `tsc --noEmit`，ui/renderer `vue-tsc --noEmit`（各 `package.json` scripts.typecheck）；extensions 走 `pnpm extensions:typecheck`（`AGENTS.md` 常用命令节）。pre-commit 另有前端 vue-tsc 三包全量 + 扩展 tsc（`AGENTS.md` 跳过检查表 `SKIP_TYPE_CHECK` / `SKIP_EXTENSION_LINT` 行）。 |
| 真机验证入口 | `AGENTS.md:78`「AI agent 真机验收一律走 verify-taiji 技能（唯一入口：`.agents/skills/verify-taiji/SKILL.md`）」；按改动范围圈定 e2e：`node scripts/select-affected-e2e.mjs --base <ref>`（`AGENTS.md:127`，登记 SSOT `docs/testing/e2e-map.json`）。 |
| 新增测试或探针文件须登记的清单 | ① `docs/testing/e2e-map.json`（pre-commit `--staged` 对暂存文件拦截：看护目录内无 rule 覆盖的文件拒绝提交，`AGENTS.md:127`）；② `scripts/check-domain-map.mjs`（新增挂载文件登记提示，`AGENTS.md:125`）；③ `docs/architecture/data-source-registry.md`（模块级可变缓存 / 新数据源须登记，`AGENTS.md:229` taste-lint `require-data-owner-annotation`）；④ `docs/constraints.json`（新增架构约束先登记再写代码，`AGENTS.md:35`）；⑤ `.githooks/check-test-extremes.mjs` EXEMPT 登记（`AGENTS.md:125`）。 |

## 1. taiji 侧事实

| 事实 | 证据 | 已核实方式 |
|---|---|---|
| `mergeBaselineWithLive` 结果 = `[...基线全量, ...protectedSeg]`；protectedSeg 为分区尾部逆向 walk，遇 identity 确认或 complete assistant 即停；assistant live-only 判据仅 `status === 'streaming'`；文本多重集判据 `if (m.role === 'user')` 仅覆盖 user | `packages/core/src/domain/chat/store.ts:161-316`（walk 约 `:245-265`） | 读源码 |
| `reconcileHistory` 对已 hydrate 分区走整体或窗口合并；`hydrate` 首入也走同一合并函数 | `store.ts:707`（hydrate）、`store.ts:761-790`（reconcileHistory） | 读源码 |
| 切入链步 9 `startEntryHistoryPull` 无 isHydrated/isGenerating 门控；注释「已 hydrate = 静默刷新」 | `packages/core/src/domain/session/use-session.ts:399-411`、`selectSession` `:469-478`、`refreshHistory` `:341-353` | 读源码 |
| 重连对账入口 `refreshHistory`（focused-history） | `packages/renderer/src/composables/features/sidebar/useSidebar.ts:588-591`；`use-session.ts:341-353` | 读源码 |
| 活跃 session 的 history 快照由 `SessionHistoryReader` 文件直读产生（不经 pi `get_entries` RPC） | `packages/runtime/src/services/session/history-reader.ts:247,290`；`session-service.ts:1227` | 读源码 + runtime 日志无 get_entries 痕迹 |
| runtime **不持有**活跃 session 的内存 entry 列表（`entries` 仅 get_entries 响应类型） | `packages/runtime/src/infra/pi/pi-session-data.ts:278-290`；全仓 grep 无 per-session entries 追加 | 读源码 |
| live assistant 在 message_end 定稿重建后：id = runtime `a-uuid`、`piEntryId` 缺省、`status` 保持 streaming 直到回合级 complete、`textFinalized=true` | `packages/core/src/domain/chat/effects/finalized-rebuild.ts:125-149`（`status: stillStreaming ? 'streaming' : 'complete'`）；`apply-entry.ts:90` 注释「pi 在 emit 之后才 appendMessage 分配 id → piEntryId 不回填」 | 读源码 + reviewer 真实帧复现 |
| 六处 delta handler 只走 sealed guard（末条 `status==='streaming'`），`textFinalized` 只写不读 → 全量重建后旧 delta 可追加（`ABC→ABCABC`） | `packages/core/src/domain/chat/effects/registry.ts`（text_delta `:545`、thinking_delta `:593-604`、tool_call_start `:606`、tool_call_end `:644`、message_end `:701`；sealed guard 骨架 `:192-200`） | 读源码 + reviewer 真实 seqGate 复现 |
| 每次 delta 的 reducer 成本：复制 thinking[] → 字符串拼接 → `{...m}` → 整分区替换（shallowRef 触发） | `registry.ts:593-604`；`packages/core/src/domain/chat/mutations.ts:30-37` | 读源码 |
| 基线（文件重放）assistant 的工具块直接派生 `status:'completed'` | `packages/core/src/domain/chat/apply-entry-convert.ts:282-286` | 读源码 |
| seq gap 检测与回拉：`seq > lastSeenSeq+1` → `subscribeSession(sid, lastSeenSeq)` 回放 ring；`gapDispatchedSeqs` 只防触发帧二次 dispatch | `packages/core/src/coordination/route-inbound.ts:1-40`、`applySeqGap` `:189-197`；`subscription-state.ts` `evalSeqGap :184`、`seqGate :233`、`subscribeSession :282-380` | 读源码 |
| pi stdout tee 为 WriteStream 缓冲写（非同步盘写） | `packages/runtime/src/infra/logger.ts:11-20` | 读源码 |
| markdown 渲染 rAF 尾节流；shiki 在 worker；增量 markdown | `packages/ui/src/features/chat/composables/useMarkdownStreaming.ts:10,146-155`；`shiki-highlight-worker.ts` | 读源码 |
| 过程卡流式期间思考链只显示一行折叠卡 + 活动 chip；卡头计数 = 段内工具成员数 + 段内思考数 | `packages/ui/src/features/chat/process-aggregate/AggregateSummaryRow.vue:68-76`；`AggregateTape.vue`（窗口 `mask-image` 渐隐 `.agg-tape-win.is-over-*`） | 读源码 |
| 轮头 usage 计数 = 分区内 assistant usage 求和（重复即双计） | `packages/core/src/domain/chat/turn-derived.ts:69-76`（countThinking/countToolCalls）；事故签名 `2×4133+338=8604` | 读源码 + 会话文件相加 |
| pi 每会话事件量级：message_update 61,533 ≈ text_delta 32,818 + thinking_delta 26,577 + toolcall_delta | `<dataDir>/ext-sessions/<session>/logs/pi-<date>.jsonl*` 计数 | 日志统计 |

## 2. pi 侧事实（权威源 = node_modules 实装 dist）

| 事实 | 证据 | 已核实方式 |
|---|---|---|
| `message_end` 先对 extension emit，再 public `_emit`，之后才 `appendMessage` 分配 entry id → 帧内不可能带 entry id | `node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:734-752` | 读 dist |
| entry 落盘原样 `JSON.stringify(entry)`；首 flush 前缓冲、首 flush 后每次 `appendFileSync` | `.../dist/core/session-manager.js:795-813` | 读 dist |
| assistant `message_start` 发的是 `{ ...partialMessage }` 拷贝，`message_end` 发最终对象 → 流式阶段无法打持久化身份戳 | `node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:286,317,330` | 读 dist |
| `responseId` optional；`message_start` 可能无、`message_end` 才有 | `node_modules/@earendil-works/pi-ai/dist/types.d.ts:379,442`；事故会话 A198/A202 原始帧 | 读 dist + 日志 |
| 内部 `_findPersistedMessageEntryId`（`_entryIdsByMessage`）；扩展边界事件 `turn_end` 含 `messageEntryId`/`toolResultEntryIds`；**RPC 级 `turn_end` 只有 `{message, toolResults, type}`** | `agent-session.js:476-500,798-815`；tee 实测 | 读 dist + 日志 |
| RPC 事件类型全集（agent-session `_emit`）：entry_appended(5 处) / compaction_start / compaction_end / thinking_level_changed / summarization_retry_finished / message_start / message_end / bash_execution_update / agent_settled | `agent-session.js` grep `_emit({ type:`；`entry_appended` 覆盖：extension `pi.appendEntry`（`:2680-2690`）、virtual model state（`:455-464`）、compaction draft（`:620-627`）、branch target（`:826-835`）、cache warmer（`:179`）；**不覆盖** message append、`appendModelChange`/`appendThinkingLevelChange`/`appendSessionInfo`/`appendLabelChange`/`appendCompaction` 的全部路径 | 读 dist |
| `get_entries` RPC 先取完整 entries 再切 `since`（大会话不可每条消息调用） | `.../dist/modes/rpc/rpc-mode.js:503-513` | 读 dist（reviewer 核实） |
| `message_update` 现行形态 `{type, assistantMessageEvent:{type:'text_delta',contentIndex,delta}, usage}`（增量包裹，非全量消息） | tee 实测 | 日志 |
| pi 消息体 `timestamp` 逐条不同（非会话级常量） | 会话文件 idx 187/190/194/202 message.timestamp | 文件核对 |

## 3. 事故与复现事实

见 `docs/chat-log/rootcause-review.md` §2（token 签名）、`docs/chat-log/adversarial-review-k3.md` §3（真实帧复现方法与输出）。三个必须固化为脱敏 fixture 的复现场景：① mid-turn reconcile 双计（7+7）；② seq-gap 旧 delta `ABC→ABCABC`；③ 磁盘领先 live 帧（快照先于 message_end 到达 renderer）。
