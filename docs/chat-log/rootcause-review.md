# 对话流重复消息：对抗式审查裁决（已核实）

- 事故：session `01a22231-d95f-761c-9fd3-248b30b31dd7`，2026-11-28 13:21:07Z，回合进行中正文「先回答你的判断…」与过程卡序列重放一遍，轮头「8,604 tokens · 思考 ×15 · 工具 ×15」。
- 审查者：k3.1-pro reviewer（`sa-b6d74b23-a57e-4074-a634-3cf42795a1fb`），全文：`<dataDir>/ext-sessions/01a22252-1231-70d6-ad44-41dbae36c9c6/subagents/sessions/2026-11-28T16-37-07-711Z_01a22304-81ff-7649-a90f-5c4a5772f451.jsonl`
- 本文所有「已核实」= 本人用源码 / 日志 / 会话文件逐条对账过；临时复现文件已删，worktree 干净。

## 1. 总裁决：部分成立

| 项 | 裁决 |
|---|---|
| 本例直接生成机制（`reconcileHistory` → `mergeBaselineWithLive` 把磁盘 mid-turn assistant 与 live 副本双计） | **证实**（真实帧路径独立复现，三个数据签名与截图逐字一致） |
| 「本次由切回 session 触发」 | **无法证实**（可行入口，非现场事实） |
| 根因层级 | 近因 = live 消息无文件侧身份 + 用 `status==='streaming'` 猜「未落盘」；**架构根因 = live 分区与磁盘基线双表示之间没有共享身份与顺序水位，只能启发式拼接** |
| 新发现 | seq-gap 帧回放可独立制造「同一气泡内正文重复」（`ABC → ABCABC`），与本例 7+7 形态不同，属同类第二条缺陷 |
| 短期方案（`textFinalized` 作 live-only 判据） | **拒绝**（三个反证，见 §4） |

## 2. 决定性证据（本人复核）

真实 `message.*` 帧经 `store.applyMessageEvent` 驱动出 live 分区，再 `reconcileHistory(idx183–203 快照)`：

```
合并前：[U183, A184, U186, A187′…A202′, A204′]                 outputTokens = 4471
合并后：[U183, A184, U186, A187…A202(磁盘), A187′…A202′(live), A204′]  outputTokens = 8604
过程段：[0/1, 2/2, 5/5, 2/2, 6/5]  ← 截图前四段逐段一致；轮头 15/15
```

token 签名（会话文件 usage.output 逐条相加）：A187..A202 = `[1757,1784,112,211,123,96,50]` Σ=4133，A204=338；
`2×4133 + 338 = 8604` 与截图**完全相等**——内存里当时就是「磁盘 7 + live 7 + 在飞 1」，不是渲染层复用。

## 3. 逐条核实结果

| 审查断言 | 核实 |
|---|---|
| pi `message_end` 帧不带 entry id | `pi-coding-agent/dist/core/agent-session.js`：`_emit(event)` 先于 `sessionManager.appendMessage()` 分配 entryId ✓ |
| `responseId` 不能作身份契约 | `pi-ai/dist/types.d.ts:379` `responseId?: string`；本会话 A198/A202 的 `message_start` 无该字段，`message_end` 才补上 ✓ |
| 官方身份确认点 | pi 内部 `_findPersistedMessageEntryId()`（`_entryIdsByMessage`）；扩展边界事件 `turn_end` 带 `messageEntryId` / `toolResultEntryIds`（`agent-session.js:476-500`）✓；**RPC 级 `turn_end` 只有 `{message, toolResults}`，不带 id**（tee 实测）——须经 taiji 自有 extension（host-internals）边界钩子或事件触发的增量尾读获取 |
| 基线工具块直接派生 `completed` | `apply-entry-convert.ts:282-286` ✓ |
| 重连对账入口 | `useSidebar.ts:588-591` `registerAuxiliaryRefresh('focused-history' → core.refreshHistory)` ✓ |
| delta 路径不查 `textFinalized` | `effects/registry.ts` 六处 delta handler 仅走 sealed guard（末条 `status==='streaming'`），`textFinalized` 只写不读 → 全量重建后旧 delta 仍可追加 ✓ |
| `get_entries` 全量代价 | `rpc-mode.js:503-513` 先取完整 entries 再切 since——大会话不可每条消息调用 ✓ |
| 自愈 | 仅当**新快照已覆盖完整回合**时成立；旧快照会把 complete 的 A204 丢掉 ✓ |
| 历史修复范围 | `2fcdd497d` U3 / `4989cd190` / `c8302ba4b` 职责如述；「seq 高水位 ⇒ 帧层幂等」不成立（ABCABC 反例）✓ |

## 4. 短期方案为何是第 5 个兄弟症状补丁

1. **磁盘领先 live 帧**：pi 先 emit `message_end` 后 append，快照可先于 renderer 处理该帧到达 → `textFinalized=false` 仍双计（已复现 A187 磁盘 + live）。
2. **本例会把 A204 丢掉**：A204 同样 `textFinalized=true` → 8 条 live 全不保护、idx203 快照又无 A204 → A204 消失、`isGenerating` 可能翻 false。
3. **message_end～tool_execution_end 之间运行态失真**：基线工具块 `completed` 盖掉进行中展示（最终 `tool_call_end` 仍回填，非结果必丢）。

## 5. 根治方案

### A（推荐长期终态）：单一有序事实日志 + 在飞覆盖层
- runtime 每 session 一条有序日志 `(entrySeq, entryId, entry)`；renderer 只持「已确认日志的派生视图 + 在飞覆盖层 + 消费水位」，渲染 ≡ `project(log[0..watermark]) + inFlightOverlay`；**删除** `mergeBaselineWithLive` / user 文本多重集 / status 保护段。
- 身份：`message_end` 后由确定事件触发的事实查询取真实 entry id（host-internals `turn_end` 边界 / 增量尾读，**不用 `get_entries` 全量**）；`responseId` 只作可选加速键。
- 覆盖：切回/重连/撤回/hydrate 全部退化为「按水位替换前缀」；帧带 `messageId + seq + finalizedSeq`，旧 delta 结构性无效（封掉 ABCABC）；`status` 不再承担落盘判定。
- 与 ADR-0097「拉为主、推补充」及 `data-source-registry.md #7`「消息列表 = entry 日志纯函数」一致；不得实现成轮询 / tail-watch。

### B（迁移路径）：运行时身份注册表 + 幂等 upsert
`message_start` 注册 `a-uuid`+`streamSeq` → message_end 后绑定 `entryId ↔ a-uuid` → history 返回前必须完成绑定（不能绑定则显式失败，禁止降级拼接）→ 基线复用 live id 并带 `piEntryId`+`throughSeq` → core 按 id 幂等 upsert，旧快照按水位拒绝，旧 delta 按 `finalizedSeq` 拒绝。user/clientUuid、toolCallId、compaction、模型切换行、custom notice 必须各自归类（有文件身份 / 真 live-only），**禁止文本猜测配对**。

### 两方案共同的机器不变量（验收口径，缺一不可）
1. 分区内文件侧身份唯一（durable `entryId` 至多一次）
2. 任意「帧 × reconcile × seq replay」交错下分区 ≡ 磁盘重放到水位 + 在飞尾
3. `snapshotSeq < currentSeq` 不得覆盖较新日志
4. `delta.seq < finalizedSeq` 恒 no-op（ABCABC 用例）
5. live ≡ reload 扩展到 mid-turn：message_end / tool_execution_end / turn_end 前后逐点 reconcile
6. provider 缺 identity（无 `responseId` / start 无 end 有 / error assistant）仍一致
7. usage / 工具 / 思考 / 过程卡计数恰好一次
8. 全消息类型覆盖：steer、同文本双投递、toolResult 滞后、compaction、模型切换、custom、btw、mobile 壳

## 6. 未闭环项
- 实际触发器（切回 vs 重连）未证实 → 无论选哪方案，先在 `startEntryHistoryPull / refreshHistory / reconcileHistory` 加一次诊断记录（callsite reason、sessionId、快照水位、合并前后身份计数；不记正文），否则 root-cause 文档不得写「切回」。
- `responseId` 全局唯一性无上游契约，跨 provider 至少需命名空间。
- 增量尾读 / `turn_end` 身份通道的性能需探针测量后定。
