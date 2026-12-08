# 对抗式审查报告（k3.1-pro reviewer，原文）

审查对象：宿主对「对话流重复消息」事故的根因分析。审查任务书要求证伪而非确认。以下为审查者最终回复原文，未改动；工作区状态、临时产物清理声明见文末。

## 1. 总裁决：**部分成立**

这份分析找对了**本例的直接生成机制**，但没有证明完整的现场因果链，且两个修复方向都不足以根治这一类 bug。

- **已证实**：`mergeBaselineWithLive` 会把磁盘上的 mid-turn assistant 与 live 分区中相同消息双计。我用真实会话 entries 构造 `event-adapter` 产物形态的 WS 帧，经真实 `store.applyMessageEvent` 驱动，精确复现了：
  - 7 条磁盘副本 + 7 条 live 副本 + A204；
  - 过程卡前四段 `0/1、2/2、5/5、2/2`；
  - 轮头 `15 工具 / 15 思考`；
  - **`outputTokens = 8604`，与截图完全一致**。
- **未证实**：本次 reconcile 一定是"切回 session"触发。新建另一任务只能证明用户可能离开，不能证明何时切回，更不能排除 `onConnected → refreshHistory` 等其他入口。
- **根层判定**：直接原因是"无文件侧身份 + 用 `status==='streaming'` 猜测未落盘"；**架构根因是 live 分区与磁盘基线双表示之间没有共享身份和顺序水位，只能靠启发式拼接**。
- **新发现**：真实 seq-gap 帧回放也能制造重复，但形态是**同一气泡内正文重复**，不是本例的 7+7 消息重放。这是另一条独立缺陷，说明"帧层已经修过"也不能视为该类问题已封闭。
- **短期方案裁决**：`textFinalized` 方案明确拒绝。它既能被"磁盘已落盘、renderer 尚未收到 message_end"证伪，也会在本例中把 A204 一并丢弃。

因此，不能再以"这一例测试变绿"作为根因修复的验收标准。

## 2. 逐条裁决表

| 项目 | 裁决 | 证据 |
|---|---|---|
| 1. 会话文件无重复 | **证实** | 流式扫描全文件：目标 8 个 entry id 均仅 1 次；A187 `responseId` 仅 1 次；目标正文只在 idx 187 出现。全文件无重复 entry id、无重复 `responseId`。 |
| 2. UI 反推内存形态 | **证实** | `AggregateSummaryRow.vue:68-70` 的计数口径与反推一致。独立复现得到过程段 `[0/1, 2/2, 5/5, 2/2, 6/5]`，截图覆盖的前四段完全一致；15 条 assistant 各 1 工具、1 思考。 |
| 3. 切回触发 | **无法验证** | `use-session.ts:399-405,469-477` 确实无生成中门控。但日志只能证明 13:20:02 新建了另一任务，不能证明切回。`session.switch` 热路径不会留下 pi `switch_session` 日志，故"没有 switch 日志"也不能反证切回。 |
| 4. 合并规则双计 | **证实** | `store.ts:161-316`；尾部 walk 在 `:251-263`，assistant live-only 判据在 `:257`。`commitMessages` 只做数组替换（`mutations.ts:30`），`truncateToolOutputBatch` 只做输出截断，均不按 id 去重。 |
| 5. live assistant 字段 | **证实** | 真实帧驱动后的 8 条 live assistant 全部满足：`a-*`、无 `piEntryId`、`status='streaming'`、`textFinalized=true`。代码对应 `finalized-rebuild.ts:125-149`。 |
| 6. `responseId` 可作身份 | **部分证实；作为通用方案证伪** | 目标 `message_end` 与磁盘确有相同值；pi 原始 tee 也确认。但 `pi-ai/dist/types.d.ts:379` 是 optional；A198/A202 的原始 `message_start` 没有它，直到 `message_end` 才补上；错误 assistant 也有缺失实例。 |
| 7. 手工 live 复现 | **证实其结论，已消除原弱点** | 我未手工构造 live 分区，而是从 entries 构造 WS 帧并经 `applyMessageEvent` 得出 live 分区，再 reconcile，结果相同且数值闭环。 |
| 8. 回合结束自愈 | **部分证实** | `message.complete` 会将所有 streaming 副本翻 complete；再用覆盖 A204 的新快照 reconcile，双份消失、user 的 live id 仍保留。**但自愈依赖新快照已覆盖完整回合**；若仍拿 idx203 旧快照，complete 的 A204 不再受保护，会被丢弃。 |
| 9. 历史修复只修兄弟症状 | **部分证实** | 三个 commit 的职责范围与描述基本相符；但"seq 高水位让恢复帧安全"不能推导出帧层幂等。我的真实 seq-gap 测试得到 `ABC → ABCABC`。 |
| 长期：回填 entry id / 使用 `responseId` | **有必要但单独不充分** | 可消除一部分 assistant 双计，但不能覆盖 id 尚未确认的窗口，也不能覆盖 user、compaction、模型切换行、btw 和 seq-gap 旧 delta。 |
| 短期：`textFinalized` 判据 | **证伪** | 见第 7 节。 |

## 3. 独立复现记录

### 3.1 方法

1. 从会话文件 idx 183～205 流式读取 entries。
2. idx 183～185 经 `replayEntries` 形成已有历史。
3. idx 186 使用真实 user overlay + inflight，再喂真实形态的 `message.message_end`。
4. 对 idx 187、190、194、196、198、200、202 构造：
   - `message.message_start`
   - thinking/text delta
   - 无 entry id 的 `message.message_end`
   - `message.tool_call_start`
   - `message.tool_call_end`
   - toolResult 的 `message.message_end`
5. A204 保持在回合级 `streaming`，但消息级已经 `textFinalized=true`。
6. idx 183～203 经 `replayEntries` 形成快照，调用真实 `reconcileHistory`。
7. 另用真实 `configureRouteInbound + subscribeSession + seqGate` 验证帧回放。

WS 帧形态对照了：

- `packages/runtime/src/infra/pi/event-adapter.ts`
- `packages/runtime/src/services/session/event-interpreter.ts`
- `packages/core/src/domain/chat/effects/registry.ts`

原始目标事件也在轮转的 `pi-2026-11-28.jsonl.1.gz` 中逐条核对，确认 `message_end` 字段和事件顺序。

运行命令：

```bash
cd packages/core
npx vitest run src/domain/chat/__tests__/__adv_repro_tmp.test.ts
```

最终结果：**3 个测试全部通过**。

### 3.2 分区结构

合并前：

```text
[U183, A184, U186,
 A187′, A190′, A194′, A196′, A198′, A200′, A202′,
 A204′(回合级 streaming)]
```

合并后：

```text
[U183, A184, U186,
 A187, A190, A194, A196, A198, A200, A202,       // 磁盘副本
 A187′, A190′, A194′, A196′, A198′, A200′, A202′, // live 副本
 A204′]
```

关键输出：

```text
PROCESS_COUNTS [
  {steps:0, thinking:1},
  {steps:2, thinking:2},
  {steps:5, thinking:5},
  {steps:2, thinking:2},
  {steps:6, thinking:5}
]

USAGE_DURING_DUPLICATE 8604
LIVE_BEFORE_RECONCILE 4471
```

即重复态比合并前多出的 4133，恰是 A187～A202 七条消息的第二轮用量。

### 3.3 自愈验证

依次执行：

```text
message.complete
reconcileHistory（覆盖 idx204 的新快照）
```

结果恢复为单份，A187～A204 均只出现一次，user 的已建立 live id 仍保留。

### 3.4 帧回放结论

真实 seq-gap 序列：

```text
seq1 message_start
seq2 text_delta("ABC")       // 初次缺失
seq3 message_end（全量 ABC） // gap 触发帧，先完成权威重建
回放 seq2、seq3
```

结果：

```text
message_end 后：ABC
seq2 旧 delta 补放后：ABCABC
```

`gapDispatchedSeqs` 只防止 seq3 再次 dispatch，**不能阻止 seq2 在 full rebuild 之后重复追加**。该形态不能解释本例的 7+7 消息结构，但它是必须纳入根治范围的同类缺陷。

## 4. 替代假设清单

| 假设 | 检验 | 结论 |
|---|---|---|
| 切回触发 reconcile | 查 `selectSession`、runtime/main/pi 日志 | **无法证实**。它是可行入口，不是现场事实。 |
| 重连 `refreshHistory` 触发 | 查 `useSidebar.ts:588-591`、移动壳 `App.vue:217-223` | 同样能产生本例形态；当前日志没有重连证据，不能排除。 |
| seq-gap 帧回放 | 真实路由与订阅状态机复现 | 会产生同气泡正文重复，但**不能产生本例 7+7 过程卡结构**。 |
| pi 重复落盘或重复发帧 | 全文件计数 + 原始 tee | **排除本例**。文件仅一份，A187 原始 start/end 各一条。 |
| process 切段或 UI 卡头算错 | 对合并前后分区跑真实 `flattenTurnBlocks/splitProcessSegments` | **排除**。切段忠实反映输入双份，不是切段自行复制。 |
| renderer/virtual list 单纯重复渲染 | 检查 core 分区及用量 | **排除为主因**。core 已含完整双份，且 8604 与截图精确一致；纯 DOM 复用不能解释这一数据签名。 |
| 历史缓存就绪二次精化链（退役通知协议，ADR-0178 修订对象） | 查 ADR-0178 修订及现行代码 | 该链已退役，**不是本版触发器**。 |
| 加载更早 / prepend | `mutations.ts:173` | 只向头部插入并按 id 去重，不能形成当前尾部重放。 |
| btw replay | `btw-replay.ts:66-79` | 写 btw 自己的 session 分区，不能写主会话 `01a22231`。 |
| 撤回后 reconcile | `useChat.ts:531-534` | 生成中撤回受限，现场也无撤回记录，不支持。 |
| LRU 驱逐后重订阅 | `store.ts:578` | 生成中 session 属于 LRU 豁免，且驱逐会清掉 live 分区，不会产生本例双份。 |
| 首次 hydrate 时分区非空 | `store.ts:707` | 算法上同类可达，但目标 session 早已 hydrate，不符合本例。 |

## 5. 根因层级判定

| 层 | 删除判据 | 判定 |
|---|---|---|
| (a) live 消息缺文件侧身份 | 补 `piEntryId/responseId` 后，本例可消失；但身份未确认窗口、其他消息类型和 seq-gap 仍会发生 | **近因，不是根层** |
| (b) 用 `status` 代理"是否已落盘" | 改成 `textFinalized` 仍被"磁盘领先 live 帧"证伪 | **直接算法缺陷** |
| (c) live 与磁盘双表示启发式合并 | 只要仍需猜"哪些 live 在基线里"，就会不断产生新的兄弟症状 | **架构根因** |
| (d) 回合级 working 与消息级 streaming 混用 | 它迫使 mid-turn assistant 永远保持 streaming，为 (b) 提供错误输入 | **重要促成因素** |
| (e) 帧只有传输 seq，没有消息级顺序契约 | 全量 `message_end` 与旧 delta 可交错生效，`gapDispatchedSeqs` 无法阻止 | **另一条独立同类根因** |

另外，当前实际上有三份状态：live `messages`、reducer `entryStates`、磁盘基线。`reconcileHistory` 只合并第一份与第三份，并不统一它们的身份和水位。只修某一个判据，无法证明系统全局一致。

**结论：根在"双表示 + 无共享身份/水位"，不是单纯缺一个字段。**

## 6. 根治方案候选

### 方案 A：单一有序事实日志 + 在飞覆盖层（推荐的长期终态）

形态：runtime 为每个 session 建立单一有序事实日志 `(entrySeq, entryId, entry)`；renderer 只保存已确认日志的派生视图、尚未确认的在飞覆盖层、消费水位；渲染结果 = `project(log[0..watermark]) + inFlightOverlay`，不再存在 `[...baseline, ...protectedSeg]`。

身份获得：`message_end` 本身不带 entry id，不能用时间等待解决；收到该确定事件后，通过事实查询或官方边界确认取得身份（`get_entries`：`rpc-mode.js:503-513`；扩展 `turn_end`：`agent-session.js:475-499`，含 `messageEntryId/toolResultEntryIds`）。`responseId` 只作可选加速键。大文件上不能每个 assistant 都全量 `get_entries`（先复制完整 entries）。

对审查面的覆盖：切回/重连/撤回/hydrate 都变成"按水位替换日志前缀"；删除 protectedSeg 和 status 合并启发式；live、reconcile、seq replay 都消费同一日志，在飞帧带 `messageId + seq + finalizedSeq`，旧 delta 结构性无效；`status` 不再承担落盘判定；身份来自真实 entry。

与 ADR / 登记表的关系：与 `data-source-registry.md #7`「消息列表 = entry 日志纯函数」一致，符合 ADR-0097（拉取返回同一日志及水位；推送只是低延迟加速；多路输入共用同一 reducer）。**不允许**实现成轮询、tail/watch 文件模拟实时。

影响面：shared protocol、runtime event-adapter/event-interpreter/history-reader、host-internals、core store/effects/subscription-state/useChat/use-session、renderer 适配层、mobile `app-runtime`、btw replay。

迁移：先把三个复现固化为脱敏小 fixture；新协议与日志投影以 shadow read 对照现状；桌面、移动壳、btw 同时切换到水位模型；删除 `mergeBaselineWithLive`、user 文本多重集和 status 保护段；最后清理回合级/消息级状态混用。

### 方案 B：运行时身份注册表 + 幂等 upsert（较小的迁移方案）

`message_start` 时 runtime 注册 `a-uuid` 与消息级 `streamSeq`；message_end 后建立 `entryId ↔ a-uuid` 绑定；history 返回前必须完成绑定（不能绑定则显式失败，禁止降级拼接）；基线消息复用 live `a-uuid` 并携带真实 `piEntryId` 和 `throughSeq`；core 按 id 幂等 upsert，旧快照按水位拒绝，旧 delta 按 `finalizedSeq` 拒绝。user/clientUuid、toolCallId、compaction、模型切换行、custom/visible notice 必须各自明确归类，禁止再用文本猜测配对。

**用户裁决（2026-11-28）：B 族路线不做。** 理由见 `sources.md` §2 与 §3 摘录——B 本质上仍在维护两条日志的一致性，窗口是结构性的。

### 两个方案都必须机器检查的不变量

1. **分区内文件侧身份唯一**：任何 durable `entryId` 至多出现一次。
2. **任意交错等价**：任意「帧序列 × reconcile × seq replay」下，分区 ≡ 磁盘重放到水位 + 在飞尾。
3. **旧快照不删新事实**：`snapshotSeq < currentSeq` 时不能覆盖较新日志。
4. **旧帧不改定稿消息**：`delta.seq < finalizedSeq` 恒为 no-op，覆盖 `ABCABC` 用例。
5. **live ≡ reload 扩展到 mid-turn**：在 message_end 前后、tool_execution_end 前后、turn_end 前后逐点 reconcile。
6. **provider 缺 identity 仍一致**：必须包含无 `responseId`、start 无但 end 有、error assistant 的 fixture。
7. **计数恰好一次**：usage、工具、思考、过程卡均与权威日志一致。
8. **全消息类型覆盖**：steer、重复 user 文本、toolResult 滞后、compaction、模型切换、custom、btw、移动壳。

## 7. 对短期方案的裁决

**拒绝把 `textFinalized` 作为"是否 live-only"的判据。它是第 5 个兄弟症状补丁。**

1. **磁盘领先 live 帧时仍双计**：pi 在 public `message_end` 后才 `appendMessage`（`agent-session.js:734-750`）。快照可能已经包含 assistant，而 renderer 尚未处理该帧，此时 `textFinalized=false`。临时测试已复现 A187 磁盘副本 + live 副本。
2. **本例会把 A204 也丢掉**：真实复现中 A204 同样 `textFinalized=true`。8 条 live assistant 全部不受保护，idx203 基线又没有 A204 → A204 从 UI 消失；所有基线 assistant 都是 complete，`isGenerating` 可能翻 false；后续 `tool_call_start/update` 的进行中展示被 sealed guard 丢弃。
3. **message_end 与 tool_execution_end 之间运行态失真**：基线 assistant 的工具块在 `apply-entry-convert.ts:282-286` 直接派生为 `completed`。最终 `tool_call_end` 仍能回填结果，但运行态和转圈语义会错误。

它也不能解决 seq-gap 旧 delta 重放。

## 8. 未知项与需裁决点

1. **实际触发器仍未确定**。若要闭环事故现场，需要在 `startEntryHistoryPull / refreshHistory / reconcileHistory` 增加一次诊断记录：callsite reason、sessionId、快照身份/水位、合并前后各身份计数；不要记录正文或图片。
2. **renderer console 并非完全无记录**：窗口内有大量 ResizeObserver 错误，但没有 duplicate-key 或 reconcile 诊断。
3. **responseId 的全局唯一性没有上游统一契约**。
4. **全量 `get_entries` 的性能不可直接接受**。
5. 审查者未独立检查截图 DOM，但 core 复现的过程卡、15/15 和 8604 三个独立签名全部一致。
6. **方案选择建议**：长期选 A；若只做 id 回填或 `textFinalized`，不应宣称"这一类 bug 已修复"。

**临时产物已清理**：创建并运行了 `__adv_repro_tmp.test.ts`，随后删除该文件及 `packages/core/test-results/`。最终 `git status --short` **为空**，未修改生产文件、未 commit、未联网。
