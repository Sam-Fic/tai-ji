# API 文档（交付物自身的对外接口）

> D2 核实补全已落稿（文末「D2 补全记录」逐项标注） 标注「建议新增」的名字在本任务之前不存在。
> 与 fact-check.md 的分工：这里写「我们提供什么」 宿主侧接口长什么样由 fact-check.md 登记。

## 命令

### `/__taiji_nav__ <entryId> [label]`（pi 内部扩展命令，host-internals 注册）

- 语义：把 pi 会话树的 leaf 回退到 `<entryId>` 之前。`<entryId>` 指向 user message 时 leaf 落到它的 parentId（根消息时回到空树）。
- 参数：
  - `<entryId>`：必填，pi entry id（8 位 hex）。
  - `<label>`：可选，闭集 `taiji:revoked`、`taiji:edited`。缺省 = `taiji:revoked`（撤回调用点字节不变）。非闭集值 handler 抛错，不调用 `navigateTree`。
- args 解析规范（E-02）：pi 把命令名后首个空格起的原样余串作为 args 传入（ node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1600-1604），不 trim、不折叠多空格；handler 必须以 `args.trim().split(/\s+/)` 解析（首 token = entryId，余为 label；尾随空格经 trim 消化）。handler 类型固定 `(args: string, ctx: ExtensionCommandContext) => Promise<void>`（ node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1133），返回值被 pi 丢弃，不能经返回值向 runtime 传结果。
- 行为契约：`await ctx.navigateTree(entryId, { summarize: false, label })`——navigateTree 的 promise 必须在 handler 自身返回链上（写法契约，见设计文档 G13）；navigateTree 返回值经 pi rpc 包装只透出 `{cancelled}`（ node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:240-248）。
- 调用方：runtime `MessageDispatcher.sendSystemCommand` 旁路，`requireCommand` = `TAIJI_NAV_COMMAND`。前端 slash 浮层过滤 `__` 前缀，用户不可见。
- 失败形态：handler 抛错只产生 pi extension error 事件，`prompt` 照常 resolve；调用方必须事后 `get_entries` 复核（设计文档 G05）。已知可见副作用（与撤回同款现状，登记不新增处理）：core 对 `extension.error{errorEvent:'command'}` 另弹「命令 /__taiji_nav__ 失败」toast（ packages/core/src/domain/chat/useChat.ts:444-472）。
- 写入副作用：label 非空时 pi 追加一条 LabelEntry 到 session 文件尾（持久化锚）；文件其余字节不变。
- 变化点：现状命令只接受 `<entryId>`、label 固定 `taiji:revoked`；本任务新增可选 `<label>` 与闭集校验。host-internals 是 npm 发布包 `@zhushanwen/pi-host-internals`，需 `.changeset/` patch 条目。（[HISTORICAL] pi-host-internals 已并入 @zhushanwen/pi-host-bridge internals 子域，本节为设计档案）

## 工具

不适用：本交付物不注册任何模型可调用工具。

## 配置

不适用：无新增配置键、无 feature flag。

## 存储

- pi session 文件（JSONL，pi 自有格式）：只追加 pi 既有 `label` 类型 entry，新增取值 `taiji:edited`；被编辑的旧 user/assistant entry 留在原位、离开活跃链。无新文件、无格式迁移、无原子写需求（追加由 pi 负责）。
- segments sidecar（`ext-sessions/<sessionId>/` 下 writeSegments 写入的条目）：被编辑旧消息的条目继续残留，不清理（题目「现状已接受」）。
- renderer 内存消息分区：乐观截断后不可变切片；失败时以 `session.history` 基线经 `reconcileHistory` 收敛，不持久化。

## RPC（runtime ↔ 前端 WebSocket）

### `session.editAndResend`（建议新增）

归 session 域（同 `session.revokeMessage` 先例：语义是会话树操作 + 投递，不是单纯投递）。与既有 `delivery.edit`（在途队列条目原位编辑）是两个功能。

请求 payload：

| 字段 | 类型 | 必填 | 语义 |
|---|---|---|---|
| sessionId | string | 是 | 目标会话 |
| targetId | string | 是 | 被编辑的 user 消息 id 原样：live 态 `u-<uuid>`（clientUuid）或基线/重开态 pi entryId；runtime 按形态分派定位（与撤回同一 `locateTarget`） |
| content | string | 是 | 编辑后文本（`segmentsToPrompt` 产物），经 BeforeSend hook 后由投递内核尾附标记投递 |
| clientUuid | string | 是 | 新消息的 `u-<uuid>`，内核条目 id 与出站标记身份源（与 `delivery.submit` 同义）。形态校验（P-06-03 wave-2.5）：非法形态（非 `u-` + 小写规范 8-4-4-4-12）→ `invalid_payload`，在任何树操作 / 受理之前 fail-closed；不校验 `targetId`（live 态 `u-<uuid>` 与 pi entryId 两空间，形态分派归 `locateTarget`） |
| segments | `Segment[]` | 否 | 原始段快照，受理后经 `registry.attachSegments` 登记供 cancel/drain 回草稿 |

（P-07-5 wave-1：images 字段已删除——全仓零生产者的死契约面；编排恒以无 images 投递，P-06-02 的畸形 images 攻击面随字段删除结构性闭合。）

签发入口 clientUuid 形态校验（P-06-03 wave-2.5，wire 边界 fail-closed 谓词单点 = shared `isMessageClientUuid`，`u-` + 严格小写 8-4-4-4-12）：

| 入口 | 校验 | 拒绝码 |
|---|---|---|
| `message.send` | `clientUuid` 可选——存在即过谓词；缺省放行（无 clientUuid 提交走内核收养发号，既有语义） | `invalid_payload` |
| `delivery.submit` | 必填 + 过谓词（原「非空」检查并入谓词） | `invalid_payload` |
| `session.editAndResend` | 必填 + 过谓词（同上），在任何树操作 / 受理之前 | `invalid_payload` |
| `session.writeSegments` | `entry.clientUuid` 可选键——存在即过同一谓词（sidecar 主键与消息身份同域，防重开对账结构性失配） 缺省放行（defer flush 链条目无 clientUuid） | `invalid_payload` |

不套用范围（ADR-0076 双 id 空间，P-06-03 分析结论）：查找入口（`delivery.cancel` / `peek` / `edit` / `resync`）与定位入参 `targetId` 不校验——队列行 id 与内核收养 id `m-` 形态会误拒；形态分派归 `locateTarget`，失配即 `no-mapping`。core 发号面单点 = `issueMessageClientUuid()`（ packages/core/src/domain/chat/message-client-uuid.ts），与谓词构成「产生集 = 判定集」对账（core 单测锁定）。

reply（`SessionEditAndResendReply`，建议新增，判别字段 `edited`）：

```ts
type SessionEditAndResendReply =
  | { sessionId: string; edited: true; submit: DeliverySubmitReply }
  | { sessionId: string; edited: false; error: RevokeMessageErrorCode | 'content-blocked'; reason?: string }
```

- 成功臂：树已回退并复核通过，编辑后文本已被投递内核受理；`submit` 与 `delivery.submit` 的 reply 同构（ `DeliverySubmitReply` packages/shared/src/protocol.ts:2550-2562：`clientUuid` / `state` / `lane` / 可选 `isCommand`），内核出站在 hold 释放边沿发生，不等送达。
- 失败臂：`error` 为七码闭集（撤回六码 `busy` / `no-mapping` / `extension-missing` / `nav-failed` / `pi-reclaimed` / `workflow-running` + wave-1 新增 `content-blocked`——编辑稿文本形态守卫：trim 后以 `/` 开头的命令形态文本在进 revoking hold 前拒绝，零树操作零投递；不改写用户内容）。`no-mapping` / `workflow-running` 恒发生在受理之前（零受理零树操作）；`busy` 的受理前形态（入口 / 受理前复查非空闲）零受理零树操作，另有受理后形态（R1-01 wave-3 受理后 occupancy 复查非空闲 → `busy`，已受理条目由编排 `finally` 撤销）；c2 重排后 `extension-missing` / `pi-reclaimed` / `nav-failed` 发生在受理之后——已受理条目由编排 `finally` 撤销（撤销成功 = 零出站；撤销未兑现时 reply 升级为不确定族 `nav-failed` + 防御性失效，R1-02 wave-3；try 段异常在途时升级让位、编排以原异常 reject 并以 log 留痕，R2-01 wave-4）。`reason`（wave-1 新增，可选）= 编排失败点自述短句，前端失败 toast 的原因段数据源（P-05-04）。
- wave-1 守卫行为（失败即拒绝）：目标 role=user 校验（非 user → `no-mapping`，受理前）；信令前活跃链完整性预检（断裂/环 → `nav-failed`，零信令，受理前）；二次空闲复查（入口检查后被绕过 → `busy`，不受理，受理前）；active 清扫集合 = 编排入口快照且置于受理之前（前置拒绝零清扫副作用，不扫 hold 后新受理条目）——以上全部先于受理与树操作；复核段盘面验证（session 文件尾读 label 锚，缺失 / session 文件非常规形态 → `nav-failed`）位于信令与复核之后。c2 时序（wave-2.5）：受理前守卫全部位于受理（`dispatcher.sendMessage`）之前；受理后为 occupancy 复查（R1-01 wave-3，非空闲 → `busy` + `finally` 撤销已受理条目）→ 信令 → 复核（重取 pi 句柄）→ 盘面验证 → 派生态失效 → 放行出站。
  - `busy`：session 忙（occupancy 四维任一非空闲）或 revoking 置位（另一撤回/编辑编排在途）。
  - `no-mapping`：目标定位失败，或目标不在活跃链（不做幂等成功，见设计文档表 5）。
  - `nav-failed`：`get_entries` 读失败（信令前 / 复核段）、活跃链断裂、复核不过（目标仍在链 / 父节点未到达）、nav 信令传输失败（树状态不确定）、盘面验证拒绝（文件尾锚缺失 / session 文件非常规形态，statSync 前置按链接目标真实文件形态判定——R2-02 wave-4）、受理条目撤销未兑现（R1-02 wave-3 升级形态；try 段异常在途时升级让位，编排以原异常 reject——R2-01 wave-4）。
- 复核读取：`get_entries` 返回 `{entries, leafId}`（全文件不过滤，另有可选 `since` 增量过滤；编排走无参全量 node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:503-514）。
- 不走领域 reply、改走统一 error envelope 的情况（前三者与 `delivery.submit` 同码，E-09 三码）：
  - `invalid_payload`：缺 `sessionId` / `targetId` / `content` / `clientUuid`，或 `clientUuid` 形态非法（P-06-03 wave-2.5，`isMessageClientUuid` 谓词单点）。
  - `message_blocked`：BeforeSend hook 否决（ `MESSAGE_BLOCKED_CODE` packages/shared/src/protocol.ts:1799）——c2 outbox 先行重排后发生在受理阶段（信令之前）：树未动、内核零条目；runtime 已广播 `message.error` 错误气泡（载荷含 hook 真实拒绝原因；core 重拉收敛会把气泡抹回基线，重拉前从气泡捕获原因作 toast 原因段——R1-04 wave-3，envelope message 静态串为气泡缺席时兜底）。
  - `delivery_unsupported`：投递内核未接线（组合根异常，受理事实不成立）；c2 后发生在受理阶段（树未动）。
  - 编排抛错：`reportFailure(ws, msg.id, 'edit_resend_failed', ...)`（建议新增码名；`reportFailure` 的 code 为自由参数，约定 snake_case——失败 `<域>_failed`、未装配 `*_unsupported`，先例 `revoke_failed` / `revoke_unsupported` / `delivery_unsupported` packages/runtime/src/transport/session-message-handler.ts:321-331 `edit_resend_failed` / `edit_resend_unsupported` 符合约定）。
- 顺序保证：同一 session 内，reply 成功到达时活跃链已不含目标；「新 prompt 是回退后 leaf 上的第一条」对 cancel 步之后无并发受理成立——cancel 步之后受理的并发条目按受理序先于编辑稿出站（不破上下文隔离，设计难点 1 收窄后的取舍）。c2 时序注记：编辑稿受理（内核 persist 落盘）先于回退信令，出站由 revoking hold 挂起、复核通过后放行；受理后任何失败分支 / 异常由编排 `finally` 撤销受理条目（`registry.cancel` 既有管道——撤销成功 = 零出站；撤销未兑现（内核终局记录落盘失败）时 reply 升级 nav-failed 不确定族 + 防御性失效，编辑稿是否已出站的残余不可阻归内核既有暴露面，R1-02 wave-3 登记）。
- 幂等：同一请求重试时若目标已离开活跃链 → `no-mapping`（不会双发）；前端据重拉的 history 看到事实。
- 协议登记点（七处，行号已核，E-15）：① ClientMessage 联合（ packages/shared/src/protocol.ts:170 声明、`:238` 成员）② 方法名清单 `CLIENT_MESSAGE_TYPES`（`:460-557`，成员 `:536`；编译期完备性断言 `:560-562` + runtime route-coverage 对账 packages/runtime/test/route-coverage.test.ts:15,93-119——漏登记必红，登记硬性）③ ClientMessageMap（`:1075`、成员 `:1128`）④ ServerMessage 联合（`:1801`、成员 `:1820`）⑤ ServerMessage 载荷映射 `ServerMessageMapBase`（`:2688`、成员 `:2952`）⑥ 按方法 payload 别名表 `ReplyPayloadMap`（`:3917`、成员 `:4005`）⑦ runtime 分发表认领（ packages/runtime/src/transport/session-message-handler.ts:258 同款）。另在 packages/shared/src/index.ts 导出 reply 类型（撤回先例 `:43`、`:76`）；不需进 `MUTATION_RPC_REGISTRY`（撤回先例 packages/runtime/src/__tests__/wiring-bundle.test.ts:206 无 `session.revokeMessage`）。

## core 端口

### `ChatApiPort.editAndResend(...)`（建议新增）

```ts
editAndResend(
  sessionId: string,
  targetId: string,
  content: string,
  clientUuid: string,
  segments?: Segment[],
): Promise<SessionEditAndResendReply>
```

- 实现：packages/core/src/transport/api/domains/chat.ts（`command('session.editAndResend', payload)`，`images` / `segments` 缺省不带键，与 `submitDelivery` 同约定）。
- 装配： packages/renderer/src/composables/features/chat/useChat.ts 的 `chatApiPort` 对象增一项。
- mock 门面（ packages/core/src/transport/mock/index.ts）：最小委托既有 mock `submitDelivery`（Q8 已裁决：mock 层如实回复受理语义，实现细节留实现枝）。撤回先例形态 packages/core/src/transport/mock/index.ts:1049-1052（如实回 `no-mapping`）；`AssertExact`（ packages/core/src/transport/mock/index.ts:1056）要求 mock 参数表与域接口逐字一致。

### `useChat.editAndResend(sessionId, userMessageId, segments): Promise<boolean>`（签名不变）

行为变化（细节见设计文档「选定方案实现要点」第 4、5 条）：

1. 空稿或 `chat.isActive` → 返回 true，无副作用（不变）。
2. 双态路由（设计难点 8，case B12）：`findDeliveryEntry(sessionId, userMessageId)` 存在且 `state !== 'delivered'` → 调 `delivery.cancel` 并消费 reply（wave-1 / P-07-1：`cancelled:false` = 竞态落败或拒撤 → 不截断不重发 + `editResendCancelRace` toast（原因段 = cancel reply reason），镜像撤回对已送达形态的处置；`cancelled:true` → 走普通发送受理记账，不调树回退 RPC）；已送达或无内核条目（含基线/重开态）→ 继续以下步骤。
3. 同步乐观截断 `chat.truncateFrom(sessionId, userMessageId, true)`（不变）。
4. 生成 clientUuid，调用 `chatApi.editAndResend`（变化：原为 `submitNewMessage` → `delivery.submit`）。
5. 成功：受理后记账（`appendUser` / `bumpSubmitSeq` / inflight / `addPendingSend` / `isCommand` 登记）——从 `submitNewMessage` 尾段提取为内部函数 `applyAcceptedSubmit`（建议新增），send / followUp / editAndResend 三通路共用；随后一次 `reconcileHistory`（wave-1 / A-01-03：数据驱动收敛并发二次编辑的陈旧基线）。
6. 失败：按下表收敛后返回 false（不 throw，W2「内部消化」契约不变）。

| 失败形态 | 重拉 history | `restoreDraft` | toast |
|---|---|---|---|
| `edited:false`（七码 = 六码 + `content-blocked`） | 是 | 是 | 新键集 `composable.editResendFailed*`（文案指向编辑；映射表 `EDIT_RESEND_ERROR_TOAST_KEYS`），原因段 `{msg}` = reply `reason`（缺席回退码名；P-05-04 wave-1） |
| error envelope `message_blocked` / `delivery_unsupported`（c2：受理阶段、树未动族） | 是 | 是 | `composable.sendFailed`（`message_blocked` 原因段 = 重拉前从 runtime 已广播错误气泡捕获的 hook 拒绝原因，气泡缺席回退 envelope message——R1-04 wave-3；`delivery_unsupported` 原因段 = envelope message，另 console.warn） |
| error envelope `edit_resend_failed`（编排抛错兜底，含树已回退形态；wave-1 / A-01-05） | 是 | 是 | `editResendNavFailed` 同文案 toast（原因段 = envelope message）——移出「抑制 toast」族 |
| 传输级失败 | 是 | 是 | `composable.sendFailed`（既有） |
| 其他已分类 envelope（`invalid_payload` / `edit_resend_unsupported`） | 是 | 是 | 抑制 + console.warn（既有） |

调用方（ packages/ui/src/features/chat/UserBubble.vue 的 `submitEdit` / `onEditorSubmit` packages/renderer/src/composables/panel/useChatViewDeps.ts 的透传）签名与行为不变。

## runtime 内部接口

### `EditResendOrchestrator`（ 建议新增 packages/runtime/src/services/session/edit-resend-orchestrator.ts）

```ts
interface EditResendOrchestratorDeps {
  getSession(sessionId: string): IManagedSessionView | undefined
  ensureActive(sessionId: string): Promise<IPiEngine>
  hasRunningWorkflow(sessionId: string): Promise<boolean>
  invalidateDerivedState(sessionId: string): void
  notifyEntryInvalidation(sessionId: string): void
  registry(): SessionDeliveryRegistry | undefined
  sendSystemCommand(sessionId: string, commandLine: string, requireCommand: string): Promise<SystemCommandOutcome>
  sendMessage(sessionId: string, content: string, images?: Array<{ data: string; mimeType: string }>, clientUuid?: string): Promise<{ blocked: boolean; rejected?: boolean; receipt?: DeliverySubmitResult; reason?: SendPromptReason }>
}

type EditResendOutcome =
  | { ok: true; receipt: DeliverySubmitResult }
  | { ok: false; error: RevokeMessageErrorCode | 'content-blocked' | 'blocked' | 'kernel-unwired'; reason: string }

editAndResend(sessionId: string, targetId: string, content: string, clientUuid: string): Promise<EditResendOutcome>
```

- deps 前七项与 `RevokeOrchestrator` 同形（同一组合根装配点 packages/runtime/src/services/session/session-service.ts:598-613 同款七件，E-10），第八项 `sendMessage` 指向 `dispatcher.sendMessage`（ packages/runtime/src/interfaces.ts:175-186 同形签名，E-08；编排不传 images（P-07-5 wave-1 删除）与 requireCommand（编辑稿非命令，dispatcher 形参保留——message-dispatcher 在禁改清单））。
- error 臂 `reason` = 失败点自述短句，handler 透传到 reply 失败臂（P-05-04）；`content-blocked` 原样落 reply 失败臂（领域码）。`blocked` 由 handler 映射为 `message_blocked` error envelope（`MESSAGE_BLOCKED_CODE` = packages/shared/src/protocol.ts:1799 c2 后 hook 否决在受理阶段短路——树未动零条目）；`receipt` 由 handler 映射为 `submit`（`frameStateOf` / `frameLaneOf` 在 packages/runtime/src/transport/session-delivery-topic.ts:69-76 cancelled → null 映射故 `?? 'queued'` 兜底）并登记 segments 快照；编排不传 `requireCommand`（`command-missing` 形态不可达，E-08）；`blocked:false + receipt:undefined`（内核未接线）必须显式映射为 `delivery_unsupported`（先例 packages/runtime/src/transport/session-message-handler.ts:1381-1384）。

### packages/runtime/src/services/session/session-tree-snapshot.ts（建议新增，同目录）

从 packages/runtime/src/services/session/revoke-orchestrator.ts 原样搬出的纯函数，两个编排共用：

| 导出 | 作用 |
|---|---|
| `readTreeSnapshot(client): Promise<TreeSnapshot \| null>` | `get_entries` → `byId` Map + `leafId`；失败或形状不符返回 null |
| `walkActiveChain(snapshot): ActiveChain` | leafId 沿 parentId 回溯；返回 entry.id 集合与 `complete` 标记 |
| `locateTarget(snapshot, targetId)` | `u-` 双通道 / pi entryId 直用；通道 a 映射 entry 须为该 clientUuid 投递标记在文件序的末次末尾锚出现（P-04-02 wave-1），不满足落通道 b |
| `isOccupiedForTreeRewind(view)` | occupancy 四维空闲判定（原名 `isOccupiedForRevoke`） |
| `verifyTreeRewind(after, located, expectedParentId)` | 复核三判定纯函数（C-09）：只判定不失效，返回 `ok` / `read-failed` / `chain-broken` / `target-on-chain` / `parent-not-reached`；`invalidateDerived` 失效副作用留在撤回 / 编辑两编排各自调用点（原 `verifyRewind` 为 private 且带副作用 packages/runtime/src/services/session/revoke-orchestrator.ts:395-432） |

### 共享常量

- `TAIJI_NAV_LABEL_EDITED = 'taiji:edited'`（ 建议新增 packages/shared/src/protocol.ts，与 `TAIJI_NAV_COMMAND` 相邻）——runtime 侧引用。
- host-internals 不能 import `@taiji/shared`，闭集 `['taiji:revoked', 'taiji:edited']` 以同构字面量维护在 extensions/taiji/host-internals/src/host-commands.ts ，注释标注双侧同步纪律（与 `taiji:revoked` 现状同款）。

## 挂点

| 挂点 | 位置 | 职责边界 | 降级行为 |
|---|---|---|---|
| pi 扩展命令注册 | extensions/taiji/host-internals/src/host-commands.ts `registerHostCommands` | 解析 `<entryId> [label]`、闭集校验、`await ctx.navigateTree` | 非闭集 label 抛错；entryId 不存在由 pi 抛错；两者都只产生 extension error 事件，由 runtime 复核兜成 `nav-failed` |
| runtime 组合根 | packages/runtime/src/services/session/session-service.ts | 构造 `EditResendOrchestrator`，转发 `editAndResend` packages/runtime/src/index.ts 的 `revocationSignalNotifier` 接线不变（编辑重发沿用同一信号串） | registry 未接线 → 编排抛错，走 `edit_resend_failed` envelope |
| WS 路由 | packages/runtime/src/transport/session-message-handler.ts | `handleSessionEditAndResend`：payload 校验 → 调编排 → 按 `EditResendOutcome` 回 reply / envelope → 登记 segments 快照 | `ctx.sessionService.editAndResend` 缺席 → `edit_resend_unsupported` envelope（对齐 `revoke_unsupported`） |
| 投递内核 revoking hold | packages/runtime/src/services/session/session-delivery-registry.ts（wave-2.5 限定改动 = holdWaiters 生命周期清理：清空由 notifyWaiters 内快照→clear→唤醒承载；dispose 置位 disposed 后经同一 notifyWaiters 唤醒路径收敛等待者——R1-14 wave-3 移除 dispose 独立二次 clear） | `beginRevokeHold` / `endRevokeHold` 既是互斥也是出站挂起 | 泄漏 = session 提交永久 queued，故编排以 try/finally 释放（finally 内失效调用加防护保证释放必达，R2-01 wave-4） |
| 派生态失效 | `records.invalidateDerivedState` + `pluginService.notifyEntryInvalidation`（不改代码） | 复核通过后或不确定态触发；两路恒配对 | session 无缓存条目时内部 no-op；未接线 notifier 时 no-op |
| core 受理后记账 | packages/core/src/domain/chat/useChat.ts `applyAcceptedSubmit` | 三通路共用的气泡上屏与占位记账 | —— |
| core 失败收敛 | packages/core/src/domain/chat/useChat.ts `editAndResend` catch 段 | 重拉 `session.history` + `reconcileHistory` + `restoreDraft` | 重拉失败只 warn 不重抛（撤回同款 best-effort） |
| i18n | packages/ui/src/locale/{zh-CN,en-US}/composable.ts（键实体所在；renderer locale 只是转出口，E-31） | 新增编辑失败 toast 键集 | 双侧 key 对齐由 check_i18n_locale_sync.py 检查（覆盖 ui locale 与 renderer locale 两棵树） |
| 读者普查登记 | docs/architecture/session-readers-census.md | 新编排是 `get_entries` 读者，归类「未来状态随树」 | 未登记不得合入（constraints 读者普查条目） |

## D2 补全记录（cluster-a A1–A7，已全部落稿）

| 编号 | 原 D1 缺口 | 补全结果（已补） |
|---|---|---|
| A1 | packages/shared/src/protocol.ts:536 方法名清单的用途，新 RPC 是否需要加入 | 清单 = `CLIENT_MESSAGE_TYPES`（ packages/shared/src/protocol.ts:460-557 `as const satisfies readonly ClientMessageType[]`）。三个消费方：① 编译期完备性断言 `:560-562`；② runtime 路由对账测试 packages/runtime/test/route-coverage.test.ts:15,93-119；③ packages/shared/src/index.ts 运行时投影导出。结论：必须加入，且 `session.editAndResend` 须同时在 `SessionMessageHandler` 分发表（ packages/runtime/src/transport/session-message-handler.ts:258 同款）认领；不需进 `MUTATION_RPC_REGISTRY`（撤回先例 packages/runtime/src/__tests__/wiring-bundle.test.ts:206 无 `session.revokeMessage`） |
| A2 | `MESSAGE_BLOCKED_CODE` 常量位置；`frameStateOf` / `frameLaneOf` 位置；`reportFailure` 的码命名约定 | `MESSAGE_BLOCKED_CODE` = packages/shared/src/protocol.ts:1799（类型 `MessageBlockedCode` `:1797`）；`frameStateOf` / `frameLaneOf` = packages/runtime/src/transport/session-delivery-topic.ts:69-71 / `:74-76`（映射表 `FRAME_STATE_OF` `:53-59`，cancelled → null 故 handler 用 `?? 'queued'` 兜底；`FRAME_LANE_OF` `:62-66`）。`reportFailure` = packages/runtime/src/transport/session-message-handler.ts:321-331 code 自由参数，snake_case 约定：失败 `<域>_failed`、未装配 `*_unsupported`；`edit_resend_failed` / `edit_resend_unsupported` 符合约定 |
| A3 | `DeliverySubmitResult` 类型来源包与导出名 | packages/runtime/src/services/session/session-delivery-registry.ts:150-162 `export interface DeliverySubmitResult`（state/lane 类型来自 `@zhushanwen/session-delivery` packages/session-delivery/src/types.ts:330 `:348`；该文件禁改但 `import type` 读取不受限）。公共接口 packages/runtime/src/interfaces.ts:61 已 `import type`，`ISessionService.sendMessage` 返回形态（`:175-186`）即编排应引用的形态 |
| A4 | `Segment` 类型在 shared 的导出路径 | packages/shared/src/segments.ts:50 定义；再导出 packages/shared/src/index.ts:122 `delivery.submit` payload packages/shared/src/protocol.ts:1295 同款引用 |
| A5 | mock 门面形态裁决（设计文档 Q8） | 已裁决：最小委托既有 mock `submitDelivery`（mock 层如实回复受理语义，实现细节留实现枝）。撤回先例 packages/core/src/transport/mock/index.ts:1049-1052（如实回 `no-mapping`）；`:1056` `AssertExact` 要求 mock 参数表与域接口逐字一致 |
| A6 | host-internals 两参 args 解析的 pi 侧锚点是否需要 pi-semantics 登记新锚 | 不需要。两参形态依赖的 pi 语义与单参完全相同（「args = 首空格后原样余串」），PS-63 已登记（ docs/pi-semantics.json，verifiedWith 1.0.0，guard 探针 packages/runtime/src/infra/pi/__tests__/pi-semantics-bundle-1.test.ts:429-455）；两参切分是 handler 侧逻辑，归 host-internals 单测。显式不做表已按此更新 |
| A7 | e2e-map 规则 id 与层（设计文档 Q4） | 已裁决：新 rule id `E2E-EDITRESEND-01`，layer L2、trigger on-diff、serial true、不写 ci 字段（CI 消费面只取 L1 scripts/run-affected-e2e-ci.mjs:54 L2 规则永不进 CI）、scope `["scripts/probes/edit-resend/**"]`、assets = 探针文件 `kind:probe`（同一 commit 落盘，ref 强校验磁盘存在）；owner / authority / run 按 `_meta.fields` 必填形态由实现枝补齐（先例 E2E-ACCEPT-01 / E2E-REAL-01） |

### 编号对照

| 编号 | 含义 |
|---|---|
| D1 / D2 | tree-plant 流程阶段编号：D1 = host-internals 写法契约条目、D2 = 论据核实阶段 |
