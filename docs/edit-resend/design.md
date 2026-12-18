# 设计文档（四件事，一件不多）

> tree-plant 具名运行 `edit-resend` 的 D1 设计草稿。读者 = 没有参与需求对话的实现者与核实者。
> 需求唯一权威源：.run/tree-plant/edit-resend/requirement-source.md（下文简称「题目」）。本文所有「来源原句」列均从题目逐字抄录。
> 论据清单 E-xx 已于 D2 逐条核实：分类与证据汇总见 docs/edit-resend/fact-check.md，逐字源码与探针输出见 三簇核实产物（D2 阶段）；本文论据行已按核实结论更正。

## 背景与目标

对话流页面支持「编辑最后一条 user 消息并重发」。现状实现只截断 renderer/core 的内存消息数组，再走与普通发送完全相同的投递链；pi 侧把新 user 消息挂在当前 leaf（= 旧 assistant 回复）之下，旧 user 与旧 assistant 仍留在 leaf→root 的活跃链上，因此模型上下文包含旧消息，只是界面不显示。用户裁决采用方向 A「树内回退 + 重发」：runtime 新编排，先经 pi `navigateTree` 把会话树回退到目标 user 消息的父节点，复核后经投递内核投递编辑后文本，使新 prompt 成为父节点的子节点、旧 user/assistant 离开活跃链。同类机制（消息撤回，ADR-0076）已在生产运行，本设计复用其信令通道、临界区模式与复核谓词。面向对象：使用对话流编辑功能的终端用户；动机：修复「界面不显示但模型仍看到旧消息」的上下文污染。

### 概念表（读后文所需的最小名词集）

| 名词 | 含义 | 出处 |
|---|---|---|
| 活跃链 | pi 会话树里从 leafId 沿 parentId 回溯到根的 entry 序列；模型上下文与 history 读侧都按它裁剪 | packages/runtime/src/services/session/revoke-orchestrator.ts:145-157 |
| 树内回退 | 调 pi `navigateTree(targetId, {summarize:false, label})` 把 leaf 移到目标之前；同 session 文件、append-only、不 fork 新文件 | docs/adr/decisions.md:405（ADR-0076） |
| label 锚 | `navigateTree` 的 label 参数经 `appendLabelChange` 追加一条 LabelEntry 到文件尾；文件重放规则是 leaf = 文件尾，没有这条锚，重启后回退会复活 | ADR-0076 node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3300-3302 |
| 信令通道 | runtime `MessageDispatcher.sendSystemCommand` 旁路：不经 BeforeSend hook、不经投递内核，用 `/__taiji_nav__ <entryId>` 触发 pi 扩展命令 | packages/runtime/src/services/session/message-dispatcher.ts:285-314 |
| 投递内核 | `SessionDeliveryRegistry`：受理用户消息、尾附投递标记、按 hold/lane 决定何时 `client.prompt` | packages/runtime/src/services/session/session-delivery-registry.ts |
| revoking hold | 投递内核的私有标志：置位期间该 session 新受理条目的出站被挂起，直到释放边沿 | packages/runtime/src/services/session/session-delivery-registry.ts:855-862（currentHold）、`:2107-2118`（begin/endRevokeHold） |
| 派生态 | 由活跃链重建的面板状态（todo/plan/goal/scheduler）与 runtime `SessionRecords` 缓存；树回退后必须失效重建 | packages/runtime/src/services/session/session-service.ts:607-609 |
| 复核 | 回退信令 resolve 后再读一次 `get_entries`，验证活跃链不含目标 entry 且回溯链到达 expectedParentId | packages/runtime/src/services/session/revoke-orchestrator.ts:395-432 |
| 目标 id 两空间 | live 态消息 id 是 `u-<uuid>`（clientUuid），基线/重开态是 pi entryId（8 位 hex） | packages/shared/src/protocol.ts:1121-1128 |
| 双态路由 | core `editAndResend` 先按内核条目态分流：目标条目未送达（排队/在途/失败）→ `delivery.cancel` + 普通发送（保持现状语义）；已送达或无内核条目 → 树回退编排（撤回 D6 同款） | packages/core/src/domain/chat/useChat.ts（`findDeliveryEntry`；撤回 D6 先例） |

### 目标清单

| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |
|---|---|---|---|---|---|
| G01 | 编辑重发后，agent 处理编辑后消息时的模型上下文不包含被编辑的旧 user 消息及其后的旧 assistant 回复 | 理论上agent收到的新消息后，上下文不会包含旧的消息。但是实际操作仍然包含旧的消息，只是界面不展示旧的消息。 | 机制：「agent收到的新消息后」= 判定对象是模型请求体携带的 messages，不是界面；「旧的消息」= 旧 user 与旧 assistant 两者 | T1 | 题目「题目原话」 |
| G02 | 修复方向为树内回退 + 重发：先回退会话树，再在同一编排内重发 | 修复方向用 A. 树内回退 + 重发（推荐，长期）。 | 机制：「树内」= 同一 session 文件内移动 leaf，不新建文件；「回退 + 重发」= 两步在同一 runtime 编排内先后完成 | T1、T2 | 题目「裁决记录」+ docs/adr/decisions.md:405 ADR-0076 |
| G03 | runtime 编排四步且顺序固定：`get_entries` 定位目标 user entryId → `__taiji_nav__` 回退 leaf 到其父节点 → 复核 → 经投递内核投递编辑后文本 | runtime 新编排：`get_entries` 定位目标 user entryId → `__taiji_nav__` 回退 leaf 到其父节点 → 复核 → `submitToKernel` 投递编辑后文本。 | 机制：「复核」在投递之前；投递经投递内核（`submitToKernel` 同一受理面，含 BeforeSend hook），不走信令旁路 | T1、B9 | 题目「方向 A 定义」 |
| G04 | 新 prompt 成为目标父节点的子节点，旧 user 与旧 assistant 离开活跃链 | 新 prompt 成为父节点的子节点，旧 user/assistant 离开活跃链。 | 机制：「父节点」= 目标 user entry 的 parentId（回退后文件尾多一条 label 锚，新 prompt 挂在锚之下，锚的 parentId 即该父节点）；「活跃链」见概念表 | T1 | 题目「方向 A 定义」+ pi 实装 node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3265-3269 |
| G05 | 回退确认只能用 reply 后的 `get_entries` 校验；不新增 `session_tree` 订阅 | ADR-0076 撤回语义：不 fork 新文件；`session_tree` 事件不经 RPC 流，回退确认必须 reply 后 `get_entries` 校验。 | 机制：「必须」= 投递前必过复核；「不经 RPC 流」= 不以订阅 `session_tree` 作为确认通道 | B5、B9、S1 | 题目「硬约束」+ ADR-0076 |
| G06 | 不 fork 新 session 文件；原文件只追加；回退带非空 label 锚使重启后回退不复活 | 裁决依据 ADR-0076（ docs/adr/decisions.md:403）：树内回退、append-only、不 fork 新文件（用户硬约束）、label 经 `appendLabelChange` 落盘持久化锚。 | 机制：session 文件数不变、既有字节前缀不变、label 非空 | T1、T2 | 题目「已核实根因」第 5 条 + ADR-0076 |
| G07 | 重开 session 与重启应用后，界面与 history 都不再出现旧消息 | 推断（未真机验证）：重开 session 后旧消息会在界面复现（pi 文件读路径按 leafId 活跃链裁剪，而文件尾新消息父链穿过旧消息）。 | 机制：「重开」= 切走再切回；「重启」= 应用实例重启后从文件重放；题目登记的是修复前的推断症状，修复后以「不复现」为判据 | T2 | 题目「已核实根因」第 8 条 + ADR-0076 持久化锚句 |
| G08 | 交互现状保持：仅最后一个 user turn 有编辑入口 | 交互现状：仅最后一个 user turn 可编辑（ packages/renderer/src/components/panel/message-stream/stream-view-items.ts:200 canEdit）；`chat.isActive` 时编辑早退（ packages/core/src/domain/chat/useChat.ts:1410）。 | 机制：「仅最后一个」= UI 入口只出现在最后 user turn；runtime 不另设该校验（见「开关与状态转移」第 13 行取舍） | B2 | 现状行为 packages/renderer/src/components/panel/message-stream/stream-view-items.ts:200 |
| G09 | session 忙时编辑不产生副作用：core 早退保持，runtime 以 occupancy 空闲检查为权威拒绝 | 交互现状：仅最后一个 user turn 可编辑（ packages/renderer/src/components/panel/message-stream/stream-view-items.ts:200 canEdit）；`chat.isActive` 时编辑早退（ packages/core/src/domain/chat/useChat.ts:1410）。 | 机制（取「`chat.isActive` 时编辑早退」分句）：早退 = core 不发 RPC；runtime 侧对命令通道直达的请求同样拒绝（客户端视图不是权威） | B1 | 现状行为 packages/core/src/domain/chat/useChat.ts:1410 + ADR-0076 同步临界区 |
| G10 | 机制全部落在 taiji 侧（core / runtime / extensions / shared），不改 pi 源码、不提 PR、不 fork | **pi 源码禁改、禁提 PR 禁 fork**（ AGENTS.md [MANDATORY]）：机制只能落在 taiji 侧（core / runtime / extensions / shared）。 | 机制：改动集不含 pi 包与补丁 | S1 | 任务仓 AGENTS.md [MANDATORY] 条 + docs/constraints.json C-pi-01 |
| G11 | 不新增任何等待/超时机制 | ADR-0190 时间阈值判死/等待禁令：新增任何等待/超时须对照白名单（远程网络调用超时等五类）。 | 机制：新增代码路径零定时器、零墙钟判定；等待全靠事件边沿（hold 释放边沿、RPC resolve） | S1 | ADR-0190 docs/adr/decisions.md |
| G12 | 复用 navigateTree 时对 ADR-0076 的同步临界区与派生态口径逐条对照适用 | 撤回的同步临界区模式（revoking 置位 + 空闲检查）与派生态口径（todo/plan/goal/scheduler 随树重建）是 ADR-0076 已裁决的机制语义，编辑重发复用 navigateTree 时须逐条对照适用性。 | 机制：对照见「ADR-0076 机制语义对照表」；适用项照搬，不适用项写明理由 | B1、B5、B6、B9 | ADR-0076 |
| G13 | `__taiji_nav__` handler 把 `navigateTree` 的 promise 纳入自身返回链 | extensions/taiji/host-internals/src/host-commands.ts D1 写法契约：handler 必须把 `navigateTree` 的 promise 纳入自身返回链。 | 机制：handler 内显式 `await ctx.navigateTree(...)` | S1、B11 | 现状 extensions/taiji/host-internals/src/host-commands.ts:56-62 注释契约 |
| G14 | `editAndResend` docstring 与新实现一致；孤立 sidecar 条目按题目「现状已接受」 | packages/core/src/domain/chat/useChat.ts `editAndResend` docstring 自述「孤立 sidecar 条目」残留约 200B/条——现状已接受，修复后该注释语义需复核。 | 简化实现 + 代价：注释随实现改写；旧消息的 segments sidecar 条目继续残留（文件旧分支可审计，sidecar 不清理） | 不可机验：注释是否与实现一致只能人读判定；落点 = 人工验收点（见「用户可见结果清单」末行） | 现状 packages/core/src/domain/chat/useChat.ts:1404-1406 |

### 适用性表

| 问 | 答 | 证据 |
|---|---|---|
| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | 有 | 树内回退改写 pi 进程内的会话树 leaf 并向 session 文件追加 LabelEntry（ node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3291-3302：`branch(newLeafId)` / `resetLeaf()` / `appendLabelChange`）；旧 user/assistant 离开活跃链（题目「方向 A 定义」）。renderer 侧 `chat.truncateFrom` 不可变截断内存消息分区（ packages/core/src/domain/chat/mutations.ts:75-86） |
| ② 有没有并发或共享状态？ | 有 | revoking hold 是投递内核的 per-session 私有标志，置位/释放跨多个 await（ packages/runtime/src/services/session/revoke-orchestrator.ts:270-272 `:320-326` packages/runtime/src/services/session/session-delivery-registry.ts:2107-2118）；会话树是 runtime 与 pi 子进程共享的状态；投递内核 FIFO 与 hold 释放边沿决定出站顺序（ packages/runtime/src/services/session/session-delivery-registry.ts:834-847） |
| ③ 有没有不可信输入或外部进程输出？ | 有 | `get_entries` 返回值是 pi 子进程输出，字段按 unknown 逐个检查后才使用（ packages/runtime/src/services/session/revoke-orchestrator.ts:93-101 `:121-142`）；pi 扩展命令的 args 是运行时拼接的字符串（ extensions/taiji/host-internals/src/host-commands.ts:45-49），本设计新增的 label 参数若取非闭集值会写入 session 文件（见「方案对比」表 3）；用户编辑后的文本是用户输入（经既有 BeforeSend hook 链路） |

结论：①有 → full 流程。

### 用户可见结果清单

| 可见结果 | 形态 | case/人工验收点 |
|---|---|---|
| 提交编辑后，对话流里旧 user 气泡与其后的旧 assistant 回复消失，编辑后的 user 气泡出现在同一位置并得到新回复 | 界面 | T1 |
| agent 对编辑后消息的回复不再基于旧消息（用户追问「我上一条说了什么」时 agent 不知情） | 行为 | T1（判定对象 = 模型请求体）；人工验收点：真模型下编辑重发后追问旧消息内容，agent 应无法复述旧消息 |
| 编辑失败时（忙碌 / 定位失败 / 回退未确认 / 提交被插件否决 / 传输失败），对话流回到事实状态，编辑稿回填到输入框，出现对应 toast 或错误气泡 | 界面 | B10；人工验收点：在 dev 实例制造一次失败（如生成中直接经 WS 发 `session.editAndResend`），核对气泡与输入框 |
| session 忙时提交编辑不产生任何副作用（不回退、不投递、无双发） | 行为 | B1 |
| 只有最后一条 user 消息显示编辑按钮；生成中不显示编辑入口 | 界面 | B2 |
| 编辑后的消息可以再次编辑（第二次编辑同样生效） | 界面 | B2 |
| 重开 session、重启应用后，对话流不出现旧消息 | 界面 | T2 |
| 侧栏会话数不变（不新建 session）；旧消息仍留在原文件旧分支可审计 | 侧栏、磁盘 | T1 |
| 撤回功能行为不变 | 界面 | R1 |
| 编辑失败的 toast 文案指向编辑而非撤回 | 界面 | 人工验收点：触发一次 busy 失败，读 toast 文案含「编辑」字样且指引可操作 |
| `editAndResend` docstring 与实现一致 | 源码注释 | 人工验收点：读 packages/core/src/domain/chat/useChat.ts 的 `editAndResend` 注释，确认不再声称「只截断内存」且 sidecar 残留说明仍成立 |

### 边界转录（题目「明确不做」逐条抄录）

| 序号 | 题目原句（逐字） | 落点 |
|---|---|---|
| X1 | **pi 源码禁改、禁提 PR 禁 fork**（ AGENTS.md [MANDATORY]）：机制只能落在 taiji 侧（core / runtime / extensions / shared）。 | 禁改路径 + S1 |
| X2 | 裁决依据 ADR-0076（ docs/adr/decisions.md:403）：树内回退、append-only、不 fork 新文件（用户硬约束）、label 经 `appendLabelChange` 落盘持久化锚。 | 中的「不 fork 新文件」→ T1、T2 |
| X3 | `session_tree` 事件不经 RPC 流，回退确认必须 reply 后 `get_entries` 校验。 | 中的「不经 RPC 流」→ S1（禁新增订阅） |
| X4 | ADR-0190 时间阈值判死/等待禁令：新增任何等待/超时须对照白名单（远程网络调用超时等五类）。 | S1 |
| X5 | packages/core/src/domain/chat/useChat.ts `editAndResend` docstring 自述「孤立 sidecar 条目」残留约 200B/条——现状已接受，修复后该注释语义需复核。 | 中的「现状已接受」→ 不清理 sidecar（G14） |
| X6 | ADR-0076 原文（ docs/adr/decisions.md:405）：已接受代价：旧分支单调累积无清理通道（重审条件 = READ_PRECHECK_MAX_BYTES 阈值） | 显式不做表 |
| X7 | ADR-0076 原文：生成中撤回 = 置灰 + tooltip（自动 abort 待用户拍板） | 显式不做表（生成中编辑同理） |

题目提及的能力（树内回退、重发、`get_entries` 定位、`__taiji_nav__` 回退、复核、经内核投递、label 持久化锚、同步临界区、派生态口径）全部进入目标清单，不列入显式不做。

### 难点与分析思路

**现状链路推演（沿调用链顺时序）**：UI `UserBubble.submitEdit` → core `useChat.editAndResend`（ packages/core/src/domain/chat/useChat.ts:1408）→ `chat.truncateFrom(sessionId, userMessageId, true)`（ 只切片内存数组 packages/core/src/domain/chat/mutations.ts:75-86）→ `submitNewMessage` → `delivery.submit` RPC → runtime `dispatcher.sendMessage`（ packages/runtime/src/services/session/message-dispatcher.ts:182）→ `submitToKernel` → 内核 `client.prompt(text)` → pi `appendMessage` 把新 user 挂在当前 leaf（= 旧 assistant）之下。活跃链因此完整保留旧 user + 旧 assistant，模型上下文包含旧消息（题目已核实根因 1–4）。`ChatApiPort` 没有任何树操作成员（根因 3），pi RPC 也没有 `navigate_tree`（根因 6），`navigateTree` 只经扩展命令上下文暴露——这正是撤回已经打通的通道。

**分析思路**：根因是「新 prompt 到达时 pi 的 leaf 还在旧分支末尾」。修复点只能放在能让 leaf 在新 prompt 之前就移到目标父节点的位置：runtime 既持有信令通道（`sendSystemCommand`），又持有投递内核与 `get_entries`，是唯一能保证「回退 → 复核 → 投递」顺序的层。方向 A 本体已由用户裁决，本设计只在 A 的内部形态上做取舍（见「方案对比」）。

**难点**：

1. **回退与投递的原子性**。两段 RPC（先撤回再提交）之间存在窗口，其他提交可先出站挂到新 leaf。解法 = 单 RPC + 临界区内投递：投递内核在 revoking 置位期把新受理条目的出站挂起到 hold 释放边沿（ packages/runtime/src/services/session/session-delivery-registry.ts:855-862 currentHold 把 revoking 列为第四判定输入；`:841-852` waitDeliverable 等边沿），而释放边沿由编排的 `finally` 产生。时序（c2 outbox 先行重排，wave-2.5）：受理（内核 persist 落盘 outbox record）在回退信令之前、出站在复核通过之后放行；复核 / 信令失败分支经 `finally` 消费 `registry.cancel` 回执撤销已受理条目（撤销成功 = 零出站；撤销未兑现（内核终局记录落盘失败，条目 failed 留守）→ reply 升级 nav-failed 不确定族 + 防御性失效，出站残余归内核 persist 失败期既有暴露面登记——R1-02 wave-3 部分修）——「nav 落盘与内核受理之间」的崩溃窗（A-02-02）由受理先行结构性消除。「新 prompt 是回退后新 leaf 上的第一条」对 cancel 步之后无并发受理成立（E-06，D2 探针 12/12 核实并收窄）：cancel 步之后受理的并发条目与编辑稿在同一释放边沿按受理序出站（并发条目先于编辑稿——破顺序承诺、不破上下文隔离，登记取舍）；`beginRevokeHold` 时已越过 `waitDeliverable`、卡在 `ensureActive`/`inject` 的条目 cancel 后仍出站（内核既有暴露面，撤回同款，登记 docs/todo）。两边界均不破坏 G01（旧消息不回上下文）。
2. **失败后界面与事实一致**。失败分三类：信令前失败（树未动）、复核不过（不确定态）、回退成功但投递失败（树已回退、消息未发）。界面不能靠本地快照回滚——回退成功后被插件否决时 runtime 已广播错误气泡，快照回滚会把这条气泡抹掉。解法 = 失败后重拉 `session.history` 并经 `reconcileHistory` 合并：合并以服务端基线为准，只保护流式尾部（ packages/core/src/domain/chat/store.ts:161-309 mergeBaselineWithLive），树未回退时旧消息由基线补回，树已回退时旧消息自然消失；编辑稿经 `restoreDraft` 回填输入框。
3. **reply 与 live 事件无顺序契约**。`message_end(user)` 送达回执可能先于 RPC reply 到达（ packages/core/src/domain/chat/useChat.ts:1029-1043 已登记该极端时序）。若把本地截断推迟到 reply 之后，`truncateFrom(含)` 可能切掉已入流的新 user 或流式中的 assistant。解法 = 保留现状的乐观截断（RPC 发出前同步切片），成功路径与现状 `submitNewMessage` 序列逐字节同构，不引入新竞态；失败路径按难点 2 收敛。
4. **目标 id 两空间与第二次编辑**。目标可能是 `u-<uuid>`（live）或 pi entryId（重开/基线）；第二次编辑时目标的父链上已有一条 label 锚。撤回的 `locateTarget` 与复核谓词（按 entry.id 集合判定，不按字符串包含）已覆盖这两点，直接共享。
5. **持久化锚必须非空**。`navigateTree` 在 `summarize:false` 且 label 为空时只移指针不落盘（ node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3295-3298），重启后回退复活。编辑重发必须传 label；label 取值见「方案对比」表 3。
6. **插件信号串是单一失效信号**。runtime 回退后经 `pluginService.notifyEntryInvalidation(sessionId, 'taiji:revoked')` 广播派生态失效（ packages/runtime/src/index.ts:1160-1165）。D2 核实：scheduler-manager 插件的该订阅已退役，现仓内无订阅方（ scripts/check-cross-process-literals.mjs:11-13 明文）；编辑重发仍沿用同一串——保持单一失效信号串、未来订阅方零改动，且与撤回共用同一配对调用路径（E-12）。
7. **上下文内容的可观测性**。「模型上下文不含旧消息」只能从模型请求体观测。验收用 verify-taiji 的 mock-http 通道：`instance.mockLlm.requests` 记录每次请求的 messages（ verify-taiji 技能说明（ AGENTS.md 真机验收行登记） §1.1b），是「请求真的打到 mock」的铁证面。
8. **编辑目标的双态路由（未送达 vs 已送达）**。目标消息在投递内核存在条目且未送达（排队 / 在途 / 失败，含 direct lane 失败条目——它保留对话流气泡且无队列区重试行 packages/core/src/domain/chat/useChat.ts:465 / packages/core/src/domain/chat/queue-projection.ts:26-28）时，树回退路径的 `locateTarget` 双通道 miss 会回 `no-mapping`，相对现状「截断后重发 = 事实上的重试」是回退（E-35）。解法 = core `editAndResend` 复刻撤回 D6 双态路由：`findDeliveryEntry(sid, userMessageId)` 存在且 `state !== 'delivered'` → `delivery.cancel`（原文回草稿）+ 普通发送（保持现状语义）；已送达或无内核条目（含基线/重开态）→ 树回退 RPC。case B12。

### 方案对比

方向 A（树内回退 + 重发）本体已由用户裁决，下列对比只决定 A 的内部形态。所有候选共享同一保护范围，来源统一说明如下，各行只写差异：

- pi 实装由 `pnpm-lock.yaml`（任务仓 git 跟踪）锁定 + `node_modules` 实装副本 本任务禁改路径含 lockfile 与全部 package.json。
- session 文件是验收实例数据目录（`~/.taiji-dev/verify-<run-id>/`）里的 pi JSONL，随实例销毁 探针只以只读方式打开。
- 保护范围的校验层 = tree-plant finish 的范围核对（任务根外改动即红）+ root 基线 baseCommit（tree-plant root 记录，gate 自有，case 命令改不到）+ 静态扫描 S1。

**保护范围来源的可改写性（必答）**：case 命令与被委托执行的子代理拥有仓库写权限，能够改写工作区与 git index——因此不满足模板要求的「不可改写」强形态（来源不是不可变对象，也不是工具自有且已校验的副本）。按弱保护登记：改写发生后由 finish 范围核对（以 root 基线 baseCommit 为锚）与 S1 静态扫描拦截。session 文件本身可被探针写入，故 T1 同时断言「字节数只增、前缀哈希不变」作为第二道核对。

#### 表 1 — 层归属：同类职责（回退 + 投递的编排）候选落点逐层比较

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| A-core：core 编排两次 RPC | `useChat.editAndResend` 先调既有 `session.revokeMessage`，reply 后再调 `delivery.submit` | 不触 runtime 与扩展 pi 包与 session 文件同上 弱保护 + finish 范围核对 | 否决。两次 RPC 之间 revoking hold 已释放（ packages/runtime/src/services/session/revoke-orchestrator.ts:320-326 finally 释放后才 reply），并发提交可插到回退后的新 leaf 上，难点 1 无解；撤回 reply 驱动的草稿回填与 history 刷新（ packages/core/src/domain/chat/useChat.ts:531-549）要另起分支绕开；core 的 `isActive` 不是权威忙闲源。改动量最小，但留下顺序缺口 |
| A-ext：扩展命令侧编排 | host-internals 新增命令，在 pi 进程内 `navigateTree` 后由扩展直接追加 user 消息 | 触扩展包 pi 包同上 | 否决。绕过投递内核：没有 clientUuid ↔ entryId 映射、没有投递标记、没有受理回执、不经 BeforeSend hook、没有 lane 判定，违背题目「`submitToKernel` 投递」原句；扩展侧也没有 `get_entries` 复核后可供 runtime 消费的事实源 |
| A-rt-method：runtime，`RevokeOrchestrator` 加 `editAndResend` 方法 | 类内复用全部私有 helper | 触 packages/runtime/src/services/session/revoke-orchestrator.ts | 层正确，形态不选。类名与文件头注释声明的是「消息撤回六步编排」，塞入第二种产品语义后名实分离；文件已 475 行，两个 reply 契约、两套失败码路由继续堆叠。短期可用，三个月后回看会想骂人 |
| A-rt-class（选定）：runtime，新 `EditResendOrchestrator` + 抽取纯树快照原语为共享模块 | 把 `readTreeSnapshot` / `walkActiveChain` / `locateTarget` / 复核谓词 / 空闲判定搬到新模块 session-tree-snapshot.ts（建议新增，与 packages/runtime/src/services/session/revoke-orchestrator.ts 同目录），两个编排各自持有临界区、reply 语义与失败码路由，只共享纯函数 | 触 packages/runtime/src/services/session/revoke-orchestrator.ts 改为 import 共享模块 + 新模块 | 选定（长期）。按变化原因拆模块：pi 树语义变化只改共享模块一处，产品语义变化各改各的。代价 = 一次约 120 行纯函数搬家，`RevokeOrchestrator` 行为不变，由既有撤回段单测（ packages/runtime/src/services/session/__tests__/message-dispatcher.test.ts）与 R1 回归兜底 |
| A-rt-dup：runtime，新类复制 helper | 复制一份树快照函数到新文件 | 触新文件 | 否决。同一谓词两份实现，下次 pi 语义漂移只修一处；撞 docs/CODE-DUPLICATION-BASELINE.md 重复度基线 |

#### 表 2 — A 内部形态①：回退与投递的编排位置

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| F1（选定）：单 RPC，临界区内投递 | `beginRevokeHold` → 空闲/workflow 检查 → 定位 → role/user 校验 → 信令前校验（链完整性预检）→ cancel active → 二次空闲复查 → 受理 `dispatcher.sendMessage`（hook + `submitToKernel`，c2）→ 受理后 occupancy 复查（R1-01 wave-3）→ 回退信令 → 复核 → 盘面验证 → 派生态失效 → `finally`（撤销受理条目 + `endRevokeHold`）；内核因 revoking 持有把该条目出站挂起到释放边沿 | revoking hold = 投递内核私有标志 packages/runtime/src/services/session/session-delivery-registry.ts:504 session 文件同上 | 选定。投递受理与 hold 释放同在一个 try/finally；「新 prompt 必是回退后第一条」对 cancel 步之后无并发受理成立（E-06 已核并收窄，边界 B/D 见难点 1）；受理先于信令（c2，出站挂起到释放边沿、失败撤销受理条目）；reply 一次往返；hold 泄漏防线照搬撤回的 try/finally 硬契约 |
| F2：先释放 hold 再投递 | 临界区只包回退，`finally` 之后调 `sendMessage` | 同上 | 否决。释放到投递之间无互斥，其他提交可先出站；reply 语义退化为「已回退，投递结果另算」 |
| F3：两段式 RPC（回退专用 RPC + 既有 `delivery.submit`） | 新 RPC 只做回退，core 再调提交 | 同 A-core | 否决。与 A-core 同样的顺序缺口，只是把回退做成了专用接口 |

#### 表 3 — `__taiji_nav__` 复用 vs 参数化改造（含 label 语义）

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| N1（选定）：参数化闭集 label | 命令形态 `/__taiji_nav__ <entryId> [label]`；label 允许值 = `taiji:revoked`、`taiji:edited`；缺省 = `taiji:revoked`（撤回调用点字节不变）；非闭集值 handler 抛错（pi 命令抛错只发 extension error 事件、prompt 照常 resolve，由复核兜成 nav-failed） | label 值最终写入 session 文件的 LabelEntry node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3300-3302 闭集在 handler 内校验 | 选定（长期）。一条命令、一处 `navigateTree` 写法契约；文件审计能区分「用户撤回」与「用户编辑后重发」。代价 = host-internals 包改动 + patch changeset + 既有「参数三件套逐字」单测补一条 |
| N2：原样复用，label 恒为 `taiji:revoked` | 零扩展改动 | 同上 | 不选但保留为降级路径。零改动、零 changeset；代价 = 被编辑过的分支在文件里被标成「已撤回」，排障时误导。D2 已核实生产代码无按 label 值分流的消费方（ E-24 packages/core/src/domain/session-trace/trace-rows.ts 仅展示），N1 前提成立，降级条件不再存在 |
| N3：另注册 `__taiji_edit_nav__` | 第二条命令固定 label `taiji:edited` | 同上 | 不选。语义清楚、无解析改动，但两条命令 = 两处 `navigateTree` 写法契约 + 两个 `requireCommand` 探测名；第三种回退 Flavor 出现时继续翻倍 |

插件信号串 `taiji:revoked` 与 label 是两件事：前者是 `pluginService.notifyEntryInvalidation` 的订阅键（ packages/runtime/src/index.ts:1160-1165），编辑重发沿用不改；后者才是写入文件的审计锚。选 N1 时两者取值不同，属预期。

#### 表 4 — 失败路径形态

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| P1（选定）：乐观截断 + 失败重拉 history + 编辑稿回填 | RPC 发出前同步 `truncateFrom`（现状保留）；失败时：树可能未回退的错误 → `getHistory` + `reconcileHistory` 收敛到事实（c2 后 hook 否决 `message_blocked`、内核未接线 `delivery_unsupported` 亦属本族——两码发生在受理阶段、信令之前，树未动；重拉抹掉 runtime 已广播的错误气泡，toast 承载原因）；nav-failed 不确定态由重拉基线裁决；两类都 `restoreDraft(promptText)` | renderer 内存消息分区 packages/core/src/domain/chat/store.ts:761-787 reconcileHistory session 文件同上 | 选定。成功路径与现状序列同构，不引入 reply/事件竞态；失败后界面 = 服务端事实；编辑稿不丢。代价 = 失败路径多一次 history RPC；草稿回填是纯文本（segments 降级，与撤回在途分支同口径） |
| P2：reply 成功后再截断 | 失败零回滚 | 同上 | 不选。reply 与 `message_end(user)` 异通道无顺序契约，reply 后 `truncateFrom(含)` 可能切掉已入流的新 user 或流式中的 assistant（难点 3） |
| P3：本地快照回滚 | 截断前保存数组快照，失败写回 | 同上 | 否决。回退成功后被插件否决时，runtime 已向分区追加错误气泡，写回快照会抹掉它（难点 2） |
| P4：失败后不收敛 | 只弹 toast | 同上 | 否决。树未回退的失败会让旧消息从界面消失而模型仍看得到，等于把本缺陷换一种形态保留 |

#### 表 5 — 目标不在活跃链时的处置（撤回幂等分支是否照搬）

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| I1（选定）：拒绝，回 `no-mapping` | 信令前校验发现目标不在活跃链 → 不发信令、不投递，reply `edited:false, error:'no-mapping'`；core 重拉 history 让用户看到当前事实 | 活跃链集合谓词 packages/runtime/src/services/session/session-tree-snapshot.ts:193-221 同款数据（trunk 重构后谓词落共享快照模块） | 选定。适用范围 = 经双态路由分流后进入树回退编排的目标（已送达 / 无内核条目，难点 8）；未送达条目不进本表（core 走 `delivery.cancel` + 普通发送，case B12）。重试（reply 丢失后用户再点）不会在未知 leaf 上投递，也不会双发；用户经刷新看到「编辑后的消息已发出」 |
| I2：照搬撤回幂等成功，继续投递 | 目标不在链但在文件 → 视为「已回退」，直接投递编辑稿 | 同上 | 否决。目标离开活跃链也可能是更早一轮撤回/编辑把 leaf 挪到了别处，继续投递会把编辑稿挂到无关分支 |

### ADR-0076 机制语义对照表（G12 落点）

| ADR-0076 机制项 | 编辑重发适用性 | 处置 |
|---|---|---|
| 同步临界区：revoking 置位先行，封 check-then-act 缝隙；互斥自检 | 适用 | 照搬 `beginRevokeHold`，置位在编排最前 |
| 空闲检查：occupancy 四维（turn / compacting / bash / handingOff） | 适用 | 照搬；core 的 `isActive` 早退保留为第一道，runtime 为权威 |
| workflow running 前置检查（`session_tree` 会触发 subagent-workflow 终止后台 run） | 适用 | 照搬，回 `workflow-running` |
| cancel 内核 active 条目全量 | 适用（空闲态下通常为空；防回退窗口内在途 prompt 挂到新 leaf） | 照搬，且必须在自身投递之前；hold 期新受理条目出站挂起到释放边沿（E-06 机制），cancel 步之后受理的并发条目按受理序先于编辑稿出站（难点 1 收窄后的取舍），已过 `waitDeliverable` 的条目 cancel 后仍出站（登记 docs/todo） |
| 定位 entryId（`u-<uuid>` 双通道 / pi entryId 直用） | 适用 | 共享 `locateTarget` |
| 信令前校验：活跃路径须仍含目标 | 适用 | 照搬 |
| 信令前校验的幂等分支：目标不在链但在文件 → 回成功 | 不适用 | 改为拒绝 `no-mapping`（表 5，I1） |
| 信令通道 `sendSystemCommand` 旁路（不经 hook、不经内核） | 仅回退信令适用 | 回退走旁路；编辑后文本经 `dispatcher.sendMessage`（hook + 内核），与现状 `delivery.submit` 同一受理面 |
| 完成确认 = reply 后 `get_entries` 校验（entry.id 集合谓词、expectedParentId、链完整） | 适用 | 共享复核谓词；复核通过后才投递 |
| 派生态失效：`invalidateDerivedState` 丢 cursor 全量重建 + 插件信号广播 | 适用 | 照搬；时序 = 复核通过后（防御性失效三分支同撤回） |
| revoking 为内核 hold 第四判定输入，try/finally 全路径释放 | 适用 | 照搬；并利用「持有期出站挂起」把投递放进临界区（表 2，F1） |
| reply 携带 transcript 原文供草稿回填（D7 两层切条） | 不适用 | 编辑重发成功不需要原文；失败时回填的是编辑稿自身（`promptText`） |
| 生成中撤回 = 置灰 + tooltip，不自动 abort | 适用 | 编辑入口生成中不显示（ packages/ui/src/features/chat/Turn.vue:603 `isSessionEditable = isActive`），不自动 abort |
| 派生面板口径二分：未来状态随树 / 已发生事实照实 | 适用 | 自动继承：plan/goal/scheduler 的 `session_tree` handler 即时重建，subagent/workflow/usage 照实 |
| U8 送达回执入流保留原 id | 适用 | 自动继承，编辑后消息的第二次编辑定位依赖它 |

### 方案依赖的论据清单（D2 已逐条核实 分类与证据汇总见 fact-check.md）

核实簇取值：外部接口 / 环境 / 方案前提。多仓证据别名：`node_modules/@earendil-works/pi-coding-agent/dist/` = `node_modules/@earendil-works/pi-coding-agent/dist`（ edit-resend 运行配置 的 `evidenceRoots.pi`）。

| 编号 | 论据（形态描述） | 预期源码位置 | 覆盖 case | 核实簇 |
|---|---|---|---|---|
| E-01 | pi `navigateTree(targetId, {summarize:false, label})`：target 为 user message 时 newLeafId = targetEntry.parentId（根消息为 null → `resetLeaf`）；不总结时有 label 则 `appendLabelChange(targetId, label)`、无 label 只 `branch(newLeafId)` 不落盘；`isStreaming` / `isCompacting` 时抛错；targetId 等于当前 leaf 时 no-op 返回 `{cancelled:false}`；target 不存在抛错。D2 补充：「根消息 parentId=null → resetLeaf」分支常规会话不可达——首条 user 的 parent 是 message/system setup entry，编辑首条走 branch(U1.parentId)，setup entry 留在链上（符合预期，探针 P11 证实） | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3161-3321 | T1、T2 | 外部接口 |
| E-02 | pi 扩展命令 args = 命令名后首个空格起的原样余串；两参形态 `<entryId> <label>` 下 handler 自行按空白切分（entryId 为 8 位 hex，不含空白）。pi 不 trim、不折叠多空格，handler 须自行 `args.trim().split(/\s+/)` 解析（尾随空格会产出空 token） | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1600-1604（1.0.0 实装 extensions/taiji/host-internals/src/host-commands.ts 注释锚 `:956-958` 为 0.84.4 旧行号） | B11、T1 | 外部接口 |
| E-03 | pi 扩展命令 handler 抛错只发 extension error 事件（errorEvent='command'），`prompt` 照常 resolve；因此命令执行结果必须事后 `get_entries` 复核 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js `_tryExecuteExtensionCommand` catch 分支 packages/core/src/domain/chat/useChat.ts:392-429 | B5 | 外部接口 |
| E-04 | `ExtensionCommandContext.navigateTree` 签名：options `{summarize?, customInstructions?, replaceInstructions?, label?}`，返回 `Promise<{cancelled: boolean}>`；`RegisteredCommand.handler` 类型固定 `(args, ctx) => Promise<void>`（返回值被 pi 丢弃）；rpc 包装只透出 `{cancelled}` | node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1653-1660（命令上下文动作）、`:1128-1134`（RegisteredCommand，handler 在 `:1133`） node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:240-248 | B11 | 外部接口 |
| E-05 | `get_entries` RPC 返回 `{entries, leafId}`，entries 为全文件不过滤；另有可选 `since` 增量过滤（编排走无参全量）；runtime 经 `IPiEngine.getEntries()` 调用；pi RPC case 集合无 `navigate_tree` | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:503-514 packages/runtime/src/services/ports/pi-engine.ts:171 | T1 | 外部接口 |
| E-06 | 投递内核在 revoking 置位期受理的新条目，其出站经 `waitDeliverable` 挂起直到 `endRevokeHold` 的 `notifyWaiters` 边沿；`laneOf` 不把 revoking 计入 lane 判定，空闲 session 下 lane = direct。D2 探针（12/12）收窄派生命题：「新 prompt 是回退后第一条」仅对 cancel 步之后无并发受理成立——边界 B：cancel 后受理的并发条目与编辑稿同释放边沿按受理序先出（登记取舍）；边界 D：`beginRevokeHold` 时已过 `waitDeliverable`、卡在 `ensureActive`/`inject` 的条目 cancel 后仍出站（登记 docs/todo/kernel-hold-lifecycle-gaps.md；终态分裂语义——并发条目文本在新 leaf 活跃链模型可见而内核记 cancelled、界面回滚，live ≠ reload，重启按文件事实收敛） | packages/runtime/src/services/session/session-delivery-registry.ts:841-852（waitDeliverable）、`:855-862`（currentHold）、`:425-443`（holdReasonOf / laneOf）、`:2107-2118`（begin/endRevokeHold） | B9、T1 | 方案前提 |
| E-07 | `MessageDispatcher.sendSystemCommand(sessionId, commandLine, requireCommand)` 返回 `SystemCommandOutcome` 四态（sent / extension-missing / pi-reclaimed / error），不 throw | packages/runtime/src/services/session/message-dispatcher.ts:82-86 `:285-314` | B3、B4 | 外部接口 |
| E-08 | `MessageDispatcher.sendMessage(sessionId, content, images?, clientUuid?, requireCommand?)` = BeforeSend hook + `submitToKernel`，返回 `{blocked, rejected?, receipt?, reason?}`；hook 否决时已广播 `message.error`；per-session 受理串行链保证到达序 = 提交序；「内核未接线」形态 = `blocked:false + receipt:undefined`（编排必须显式处理；编辑重发不传 `requireCommand`，command-missing 形态不可达） | packages/runtime/src/services/session/message-dispatcher.ts:182-238 `:352-374` packages/runtime/src/interfaces.ts:175-186 | B7、B9 | 外部接口 |
| E-09 | `delivery.submit` handler 的 reply 形态（`clientUuid` / `state` / `lane` / 可选 `isCommand`）与两个 error envelope 码：`MESSAGE_BLOCKED_CODE`（hook 否决）、`delivery_unsupported`（内核未接线）；segments 快照经 `registry.attachSegments` 登记 | packages/runtime/src/transport/session-message-handler.ts:1363-1404 | B7 | 外部接口 |
| E-10 | `SessionService` 对 `RevokeOrchestrator` 的 deps 装配七件（getSession / ensureActive / hasRunningWorkflow / invalidateDerivedState / notifyEntryInvalidation / registry / sendSystemCommand）与 `revokeMessage` 转发；handler 侧 `ctx.sessionService.revokeMessage` 为可选成员 | packages/runtime/src/services/session/session-service.ts:598-613 `:1245-1246` packages/runtime/src/transport/session-message-handler.ts:98-110 `:258` | B9 | 方案前提 |
| E-11 | `RevokeOrchestrator` 内待共享的纯函数现状：`readTreeSnapshot`、`walkActiveChain`、`locateTarget`（含通道 a/b）、`isOccupiedForRevoke`、`verifyRewind` 三判定；共享后撤回行为不变（trunk 重构后落共享模块 packages/runtime/src/services/session/session-tree-snapshot.ts：`readTreeSnapshot:58`、`walkActiveChain:81`、`locateTarget:177`、`isOccupiedForTreeRewind:199`、`verifyTreeRewind:225`——行号 2026-12-01 宿主核过 packages/runtime/src/services/session/revoke-orchestrator.ts 仅存编排与信令段） | packages/runtime/src/services/session/session-tree-snapshot.ts:58,81,177,199,225 | R1、B5 | 方案前提 |
| E-12 | 派生态失效两路恒配对：`records.invalidateDerivedState`（丢 cursor 强制全量重建）与 `revocationSignalNotifier` → `pluginService.notifyEntryInvalidation(sid, 'taiji:revoked')`；派发按 (sessionId, customType) 双匹配（ packages/runtime/src/services/plugin-service/plugin-entry-invalidation-dispatch.ts:17-18）。D2 订正：scheduler-manager 插件订阅已退役 现无订阅方（ scripts/check-cross-process-literals.mjs:11-13 明文）；结论保留——沿用同一串保持单一失效信号串，未来订阅方零改动 | packages/runtime/src/services/session/session-service.ts:603-609 packages/runtime/src/index.ts:1160-1165 scripts/check-cross-process-literals.mjs:11-13 | B9、B5 | 方案前提 |
| E-13 | `hasRunningWorkflow` = `records.getWorkflows(sessionId)` 中存在 `status === 'running'`；`session_tree` 事件会触发 subagent-workflow `terminateRunningRuns` | packages/runtime/src/services/session/session-service.ts:601-602 docs/adr/decisions.md:405 | B6 | 方案前提 |
| E-14 | `__taiji_nav__` 现状注册与写法契约（显式 `await ctx.navigateTree`）；既有单测断言参数三件套逐字（entryId 直传 / summarize:false / label:'taiji:revoked'） | extensions/taiji/host-internals/src/host-commands.ts:63-69 extensions/taiji/host-internals/src/__tests__/agent-ext.test.ts:148-160 | B11 | 外部接口 |
| E-15 | `TAIJI_NAV_COMMAND`、`RevokeMessageErrorCode` 六码闭集、`SessionRevokeMessageReply` 判别联合定义；新增 RPC 的登记点七处（ClientMessage 联合、方法名清单 `CLIENT_MESSAGE_TYPES`、ClientMessageMap、ServerMessage 联合、ServerMessage 载荷映射 `ServerMessageMapBase`、按方法 payload 别名表 `ReplyPayloadMap`、runtime 分发表 packages/runtime/src/transport/session-message-handler.ts:258）；方法名清单用途已确认 = 编译期完备性断言（ packages/shared/src/protocol.ts:560-562）+ route-coverage 对账（ packages/runtime/test/route-coverage.test.ts:15,93-119），漏登记直接红，登记硬性 | packages/shared/src/protocol.ts:2434-2467 `:238`、`:536`、`:1128`、`:1820`、`:2688`、`:2952`、`:4005` packages/shared/src/index.ts:42-43 `:76` packages/runtime/src/transport/session-message-handler.ts:258 | T1 | 外部接口 |
| E-16 | `DeliverySubmitReply` 形态（clientUuid / state / lane / 可选 isCommand）可直接嵌入 editAndResend reply 成功臂 | packages/shared/src/protocol.ts:2550-2562 | T1 | 外部接口 |
| E-17 | `ChatApiPort.revokeMessage` 先例：端口成员 → core transport 实现 → renderer 端口装配 → mock 门面四件 | packages/core/src/domain/chat/api-port.ts:74 packages/core/src/transport/api/domains/session.ts:442-443 packages/core/src/transport/api/domains/chat.ts:118（submitDelivery） packages/renderer/src/composables/features/chat/useChat.ts:47-74 packages/core/src/transport/mock/index.ts:1049 | T1 | 方案前提 |
| E-18 | `useChat.editAndResend` 现状（ packages/core/src/domain/chat/useChat.ts:1408-1435）、`submitNewMessage` 受理后记账尾段（appendUser + bumpSubmitSeq + inflight + addPendingSend + isCommand 登记，`:1034-1057`）、`handleRevokeMessage` 的刷新 + 草稿回填形态（`:531-549`）、`REVOKE_ERROR_TOAST_KEYS`（`:68`） | packages/core/src/domain/chat/useChat.ts | B10 | 方案前提 |
| E-19 | `chat.truncateFrom` = `findIndex` + `slice` + `commitMessages`（不可变，旧数组引用不变）；`reconcileHistory` 以服务端基线为准、只保护流式尾部与未确认 user；`appendUser` 无条件尾插（不按 id 去重） | packages/core/src/domain/chat/mutations.ts:75-86 packages/core/src/domain/chat/store.ts:161-309 `:761-787`、`appendUser`（约 `:812`） | B10 | 方案前提 |
| E-20 | `message_end(user)` 送达回执先于 submit reply 到达的极端时序已有处理（派生视图已 delivered → 气泡照常上屏、跳过 inflight 记账）；本设计成功路径与现状序列同构 | packages/core/src/domain/chat/useChat.ts:1029-1043 packages/core/src/domain/chat/effects/registry.ts:112-156 | T1 | 方案前提 |
| E-21 | UI 入口现状：`canEdit` = 最后一个含 user 的 turn；编辑按钮无 data-testid（title = `t('panel.message.editReplace')`）；`isSessionEditable = isActive(sessionId)` 使生成中不渲染编辑按钮（变量名反义：真值 = 生成中，模板以 `!isSessionEditable` 放行）；`submitEdit` / `onEditorSubmit` 先清编辑态再调 `editAndResend`，返回值被忽略 | packages/renderer/src/components/panel/message-stream/stream-view-items.ts:200 packages/ui/src/features/chat/UserBubble.vue:175-183 `:433-453` packages/ui/src/features/chat/Turn.vue:603 | B2 | 环境 |
| E-22 | history 读侧按 leafId 活跃链裁剪（撤回剧本 `p1-chat-revoke` 实测「撤回后 history 不再含该消息」）；编辑重发后 `session.history` 同样不含旧消息（裁剪按 parentId 链、与 label 值无关） | packages/runtime/src/infra/pi/session-entry-mapper.ts:185-246 packages/runtime/src/services/session-history.ts:464-485 verify-taiji 能力覆盖矩阵 第 4 行 | T1、T2 | 外部接口 |
| E-23 | pi `appendMessage` 把新 user 挂在当前 leaf 之下（题目已核实根因 4）；回退后当前 leaf = 目标父节点下的 label 锚，故新 user 的 parentId = 该锚、锚的 parentId = 目标父节点 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js prompt 追加路径 packages/runtime/src/__tests__/session-history-engine-bundle.test.ts:459（label 挂成新叶的形态） | T1 | 外部接口 |
| E-24 | 生产代码对 LabelEntry 的消费按 `type` 分派、不按 label 值分流（ packages/core/src/domain/chat/apply-entry.ts:780 no-op packages/core/src/domain/session-trace/trace-rows.ts:289-294 读 label 值但仅 Trace 展示）；`taiji:revoked` 生产写入点两处：extensions/taiji/host-internals/src/host-commands.ts:67 与 packages/runtime/src/services/session/revoke-orchestrator.ts:44。D2 增量：scripts/check-cross-process-literals.mjs:28 要求新增跨进程契约串在 GROUPS 登记（`taiji:edited` 须登记 packages/shared/src/protocol.ts 与 extensions/taiji/host-internals/src/host-commands.ts 双文件）；`:54-60` 把 `'taiji:revoked'` 钉死在 packages/runtime/src/services/session/revoke-orchestrator.ts 与 extensions/taiji/host-internals/src/host-commands.ts 双文件（抽纯函数时常量必须留在 revoke-orchestrator.ts） | packages/core/src/domain/chat/apply-entry.ts:780-783 packages/core/src/domain/session-trace/trace-rows.ts:289-294 scripts/check-cross-process-literals.mjs:28 `:54-60` | R1、B11 | 环境 |
| E-25 | verify-taiji：`createInstance({repo, name, llm:{responses}, background})` 起隔离实例（mock-http 通道，与 faux 互斥）；`instance.mockLlm.requests` 记录每次请求的 model / messages；`instance.page()` 取 Playwright page；scenario runner stdout 末行为 `JSON.stringify(result)`（含 `"verdict":"pass"`） 字面 `verdict=` 串只写 verdict.json（D2：原「输出含 verdict=pass 行」子句为虚构，已删） | verify-taiji runner 库 instance 件:271 `:483-484` verify-taiji runner 库 protocol 件:76（call / subscribe / send / waitTurnEnd） verify-taiji runner 库 ui 件:68 scripts/runner 输出（:562 `:564` | T1、T2、B1、B2、R1 | 环境 |
| E-26 | e2e-map 登记字段：id（域取现有测试域）/ summary / scope / layer / assets（ref 必须磁盘存在）/ trigger / serial / run / owner / authority；`--staged` 门禁只对「新增进看护目录的文件」产生登记义务 探针经 tsx 直接 import runtime / core / 扩展 TS 源码的可行性 | docs/testing/e2e-map.json `_meta.fields` scripts/select-affected-e2e.mjs:64-90 `:151-157` scripts/validate-e2e-map.mjs | S1 及全部探针 | 环境 |
| E-27 | session 文件读者普查约束：新增读取 pi session 内容的读者须在 docs/architecture/session-readers-census.md 登记归类（新编排调用 `get_entries`，属新增读者） | docs/constraints.json:3133（C-读者普查条目） docs/architecture/session-readers-census.md | S1 | 环境 |
| E-28 | host-internals 是 npm 发布包 `@zhushanwen/pi-host-internals`（1.6.1），源码改动需 `.changeset/` patch 条目；builtin 打包随应用，不需要 npm 发版即可在 taiji 生效 | extensions/taiji/host-internals/package.json scripts/changeset-versionable.mjs | B11 | 环境 |
| E-29 | `IManagedSessionView.occupancy` 四维（turn / compacting / bash / handingOff）是忙闲唯一存储；`isOccupiedForRevoke` 直接读四维 | packages/runtime/src/services/session/types.ts packages/runtime/src/services/session/revoke-orchestrator.ts:251-255 | B1 | 外部接口 |
| E-30 | 既有 `delivery.edit` RPC 是「在途队列条目原位编辑」，与已送达消息的编辑重发是两个功能，命名需避免混淆 | packages/runtime/src/transport/session-message-handler.ts:1497 packages/runtime/src/services/session/session-delivery-registry.ts:1997 | 无（命名依据） | 环境 |
| E-31 | toast 文案：core `useChat` 引用的 i18n 键定义在 packages/ui/src/locale/{zh-CN,en-US}/composable.ts（撤回六键先例），renderer locale 只是转出口（re-export）；对账脚本 check_i18n_locale_sync.py 覆盖两棵树；`restoreDraft(sid, {text})` 是纯文本单值通道（D2：原「键在 renderer locale」为虚构，已更正） | packages/ui/src/locale/zh-CN/composable.ts:20-25 packages/ui/src/locale/en-US/composable.ts:22-27 packages/renderer/src/i18n/locales/zh-CN.ts:13 packages/core/src/domain/chat/useChat.ts:576-580 | B10 | 环境 |
| E-32 | turn 失败后 leaf 形态（D2 已核实收窄）：失败 turn（流错误 / abort）恒写 assistant entry（`stopReason:error` / `aborted`），leaf 不是 user entry，`navigateTree` 正常工作，不触发风险；风险形态唯一可达路径 = turn 中途强杀（SIGKILL / 崩溃）后 user 已落盘、assistant 未落盘，重放 leaf = 该 user → `navigateTree(同 id)` 静默 no-op → 复核必败 → nav-failed（撤回同款暴露，探针 pi-kill-midturn-leaf 6/6 证实，非本任务回归） | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3170-3172 node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:307-320 `.run/tree-plant/edit-resend/probes/pi-kill-midturn-leaf.out.txt` | T2 | 外部接口 |
| E-33 | 已删除（D2：虚构——edit-resend 运行配置的 typecheckCommand 已含 @taiji/frontend 、testCommand 已含 pnpm --filter @taiji/shared test ，前提失效；Q2 / Q10 一并关闭） | — | 无 | 环境 |
| E-34 | `scripts/` 是 e2e-map 看护根（直接登记资产 90 条 scripts/select-affected-e2e.mjs:81-85 目录资产 ≥2 即成根）：`scripts/probes/edit-resend/` 下新探针文件不登记则 pre-commit `--staged` 直接拒绝提交（D2：原文「不是看护根」为虚构，结论反转为登记硬性） | scripts/select-affected-e2e.mjs:81-85 `:91-94` .githooks/install-hooks.sh:2684 探针 `e34-e2e-map-watch-root` 实测 | S1 及全部含探针的枝 | 环境 |
| E-35 | 编辑目标为未送达内核条目（排队 / 在途 / 失败，含 direct lane 失败条目）时 UI 接线可达：失败条目保留对话流气泡且无队列区重试行（ packages/core/src/domain/chat/useChat.ts:465 morph 跳过 direct packages/core/src/domain/chat/queue-projection.ts:26-28 过滤 direct），受理失败清 `pendingSend` 后 `isActive` 复假、编辑按钮放行；处置按双态路由（难点 8）：未送达条目 → `delivery.cancel` + 普通发送（保持现状语义），仅已送达/无内核条目目标走树回退编排——消除相对现状的回退 | packages/core/src/domain/chat/useChat.ts:465 packages/core/src/domain/chat/queue-projection.ts:26-28 packages/core/src/domain/chat/effects/registry.ts:326 | B12 | 方案前提 |
| E-36 | 是否需要新增 docs/constraints.json 条目（「已送达消息的树变更必须经 runtime 树回退编排，禁止只截断 renderer 内存」）：机器检查形态未定，可能只能登记为 review 类约束。D2：review 类合法（ scripts/validate-constraints.mjs:57 `:97-104` 校验 + C-proc-28 先例），已裁决采纳（Q9） | docs/constraints.json `_meta.fields.enforcement` scripts/validate-constraints.mjs | 无（登记裁决） | 环境 |

### 开关与状态转移

通道取值：自动路径 = UI 编辑提交后编排内的动作；命令通道 = 经 WebSocket 直达的 `session.editAndResend` RPC。会话边界：同会话 = 当前应用实例内；跨会话（重启后）= 应用实例重启、从 session 文件重放之后仍成立。

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| 编辑重发请求 | session 忙（turn 活跃 / compacting / bash / handingOff） | 提交编辑重发 | 命令通道 | 同会话 | 是 | B1 |
| 编辑重发请求 | session 忙 | 提交编辑重发 | 自动路径（UI 编辑按钮） | 同会话 | 是 | B2 |
| 编辑重发请求 | session 由忙转为空闲 | turn 结束后重新提交 | 命令通道 | 同会话 | 是 | B1 |
| 编辑重发请求 | revoking 置位（另一撤回或编辑编排在途） | 提交编辑重发 | 命令通道 | 同会话 | 是 | B8 |
| 编辑重发请求 | session 有 running workflow run | 提交编辑重发 | 命令通道 | 同会话 | 是 | B6 |
| 目标 user 消息 | 不在活跃链（已被前序回退带走，或 id 空间不匹配） | 提交编辑重发 | 命令通道 | 同会话 | 是 | B4 |
| 目标 user 消息 | 在活跃链且为最后一个 user turn | 提交编辑重发 | 自动路径（UI） | 同会话 | 是 | T1 |
| 编辑目标 | 投递内核条目未送达（排队 / 在途 / 失败） | 提交编辑重发 | 自动路径（UI） | 同会话 | 是 | B12 |
| 目标 user 消息 | 在活跃链但不是最后一个 user turn | 提交编辑重发 | 命令通道 | 同会话 | 否 | 登记取舍：runtime 不设「仅最后一条」校验，与现状截断语义一致（目标及其后的消息离开活跃链，文件旧分支保留可审计）；UI 入口已由 canEdit 限制（下一行） |
| 中间 user 消息（非最后一条） | 任意 | 点击编辑 | 自动路径（UI） | 同会话 | 是 | B2 |
| 编辑后文本 | 复核未通过（目标仍在活跃链 / 父节点未到达 / 链断裂） | 放行出站（受理已在信令前完成，失败分支撤销受理条目） | 自动路径（编排内） | 同会话 | 是 | B5 |
| 编辑后文本 | 信令前 `get_entries` 读失败 | 发回退信令与受理 | 自动路径（编排内） | 同会话 | 是 | B3 |
| 编辑后文本 | BeforeSend hook 否决（c2：受理阶段、信令之前） | 受理 | 自动路径（编排内） | 同会话 | 是 | B7 |
| 内核 revoking hold | 任一失败路径（busy / no-mapping / workflow-running / nav-failed / hook 否决 / 编排抛错） | 编排收尾 | 自动路径 | 同会话 | 是 | B3、B4、B5、B6、B7、B8 |
| 派生态（SessionRecords 缓存与插件镜像） | 树已回退且复核通过，或复核不确定态 | 失效重建 | 自动路径 | 同会话 | 是 | B5、B9 |
| renderer 消息分区 | 编辑重发失败且树可能未回退（六码闭集 / 传输级 / 未知） | 回到事实状态 | 自动路径 | 同会话 | 是 | B10 |
| renderer 消息分区 | 编辑重发失败（message_blocked / delivery_unsupported——c2 后发生在受理阶段，树未动族） | 重拉 history（气泡被基线抹回，hook 真实拒绝原因重拉前捕获进 toast——R1-04 wave-3）+ 回填编辑稿 | 自动路径 | 同会话 | 是 | B10 |
| 编辑稿 | 任一失败 | 不丢失（回填输入框） | 自动路径 | 同会话 | 是 | B10 |
| session 文件集合 | 编辑重发成功 | 写入 | 自动路径 | 跨会话（重启后） | 是 | T1 |
| session 文件既有字节 | 编辑重发成功 | 写入 | 自动路径 | 跨会话（重启后） | 是 | T1 |
| 会话树回退结果 | 应用重启后从文件重放 | 读取 | 自动路径 | 跨会话（重启后） | 是 | T2 |
| pi 源码与 pi 包 | 任意 | 本任务任何改动 | 自动路径、命令通道 | 跨会话 | 是 | S1 |
| `session_tree` 事件 | 任意 | 作为回退确认通道订阅 | 自动路径 | 同会话 | 是 | S1 |
| 新增代码路径（runtime 编排与 handler、core editAndResend、host-internals handler） | 任意 | 引入等待 / 超时 / 墙钟判定 | 自动路径 | 同会话 | 是 | S1 |
| `__taiji_nav__` handler 的返回链 | 任意 | 改写 handler | 自动路径 | 同会话 | 是 | S1、B11 |
| label 参数 | 非闭集值 | 经命令通道传入 | 命令通道 | 同会话 | 是 | B11 |
| 撤回功能（既有） | 本任务改动后 | 撤回一条已送达消息 | 命令通道 | 同会话 | 是 | R1 |
| 被编辑旧消息的 segments sidecar 条目 | 任意 | 清理 | 自动路径 | 跨会话 | 否 | 登记取舍：题目「现状已接受」（边界转录 X5），旧条目留在文件旧分支，完整清理随 session 删除统一治理 |
| 编辑稿 content | trim 后以 `/` 开头（命令形态） | 提交编辑重发 | 命令通道、自动路径 | 同会话 | 是 | B13（wave-1 / P-04-01）：编排入口进 hold 前拒绝 `content-blocked`，零树操作零投递，不改写用户内容 |
| 编辑目标 | 非 user entry（assistant / label / custom） | 提交编辑重发 | 命令通道 | 同会话 | 是 | B14（wave-1 / P-07-2 / P-04-03 / A-01-06）：信令前 role=user 校验拒绝 `no-mapping`，零信令零树操作 |
| 活跃链 | 断裂 / 环（信令前快照判定） | 提交编辑重发 | 命令通道、自动路径 | 同会话 | 是 | B15（wave-1 / P-05-02 / P-05-03）：信令前预检拒绝 `nav-failed`，零信令零树操作（原形态依赖 pi 兜底或回退落盘后复核失败） |
| session 忙闲 | 入口空闲但信令前转忙（在途窗口绕过，含 hook 等待窗） | 发回退信令前 | 自动路径 | 同会话 | 是 | B16（wave-1 / A-01-01；R1-01 wave-3 受理后补一次；R2-05 wave-4 残余窗收窄入档）：入口、受理前与受理后各一次空闲复查拒绝 `busy`，不发信令不投递（受理后拒绝经 finally 撤销已受理条目）；受理后复查为同步判定，残余窗 = 一次 getCommands RPC 往返（复查通过后 `sendSystemCommand` 内部 `ensureActive` 与 `getCommands` 两次 await 期间；进一步消除需把复查移进投递内核——禁改，残余窗为既定取舍，取舍三要素见 findings 台账 R2-05 条） |
| label 持久化锚 | 复核通过但 session 文件尾无锚（落盘失败形态）；session 文件非常规形态（FIFO / 目录占位，R1-03 wave-3；符号链接按链接目标真实文件形态判定——链接到常规 JSONL 照常验证，R2-02 wave-4） | 投递前 | 自动路径 | 同会话 | 是 | B17（wave-1 / P-05-01）：盘面验证拒绝 `nav-failed` + 防御性失效，不投递（原形态 edited:true 假成功）；尾读窗 64KB（锚行 + 并发追加余量，不全文读）；增信边界 fail-open 出口两处按内存复核放行——sessionFilePath 缺席（替身装配）与读侧故障（文件被删 / 权限）；非常规文件形态不 fail-open（盘面结构性不可证 → nav-failed），statSync 前置在 openSync 之前（R2-02 wave-4 起，跟随符号链接；FIFO open('r') 同步阻塞主线程） |
| 未送达目标 delivery.cancel reply | `cancelled:false`（竞态落败 / 拒撤） | 截断 + 重发前 | 自动路径 | 同会话 | 是 | B18（wave-1 / P-07-1 / P-08-1）：不截断不重发 + `editResendCancelRace` toast，零静默 |
| 内核 active 条目清扫 | 编排前置拒绝（no-mapping / nav-failed / content-blocked） | cancel 步 | 自动路径 | 同会话 | 是 | B19（wave-1 / P-04-04）：清扫置于信令前校验之后、集合冻结在编排入口——前置拒绝零清扫副作用，不扫 hold 后新受理条目 |

## 验收是什么

本次验收重点：模型请求体不含旧消息（只能经 mock-http 通道的请求记录观测）与回退的持久性（重开 / 重启不复现）；失败路径以进程内驱动真实编排 + 只读外部事实的轻量形态覆盖。验收判据 = docs/edit-resend/acceptance.md 的实机 case 全绿。

## 树形拆分

任务根：
- packages/shared/src/protocol.ts
- packages/shared/src/index.ts
- packages/shared/src/__tests__/
- packages/core/src/domain/chat/
- packages/core/src/transport/api/domains/chat.ts
- packages/core/src/transport/api/__tests__/
- packages/core/src/transport/mock/index.ts
- packages/core/src/transport/mock/run-send-stream.ts
- packages/core/src/transport/mock/__tests__/
- packages/runtime/src/transport/__tests__/
- packages/renderer/src/composables/features/chat/useChat.ts
- packages/renderer/src/composables/panel/__tests__/
- packages/renderer/src/__tests__/helpers/api-facade-mock.ts
- packages/renderer/src/__tests__/
- packages/renderer/src/i18n/locales/
- packages/runtime/src/services/session/
- packages/runtime/src/transport/session-message-handler.ts
- packages/runtime/src/index.ts
- extensions/taiji/host-internals/src/host-commands.ts
- extensions/taiji/host-internals/src/__tests__/
- packages/ui/src/features/chat/UserBubble.vue
- packages/ui/src/locale/
- .changeset/
- scripts/probes/edit-resend/
- .githooks/check_pi_direct_write.py （wave-3 / R1-08：探针迁入仓内所需的登记例外条目——检查自身设计的豁免闭环，登记表 §4 ㉒）
- docs/architecture/data-source-registry.md （wave-3 / R1-08：同上 §4 ㉒ 条目——探针 tmp 树 pi 配置装配写点登记）
- scripts/perf-probes/ （wave-3 / R1-05：clientUuid 谓词收紧后的仓内 WS 客户端对账面——机械替换对齐 wire 文法）
- scripts/check-cross-process-literals.mjs
- docs/testing/01-chat-panel-composer.md
- docs/testing/e2e-map.json
- docs/architecture/session-readers-census.md
- docs/constraints.json
- docs/adr/decisions.md
- docs/todo/ （仅限本交付相关登记文件：崩溃窗 c2、内核 hold 生命周期缺口、prompt 通道收敛、持久化冗余副本）
- packages/shared/src/message.ts （wave-2.5 / P-06-03：只允许新增 clientUuid 谓词与文法常量，紧邻 MSG_ID_UUID_SEGMENT）
- packages/runtime/src/services/session/session-delivery-registry.ts （wave-2.5 / A-02-03：只允许 holdWaiters 生命周期清理——notifyWaiters 快照→clear→唤醒、dispose 同清；R1-14 wave-3：dispose 独立二次 clear 经核实为空操作（notifyWaiters 内 clear 与其之间无可插入等待者的同步点，resolver 续体走微任务）已移除，dispose 路径清空语义由 notifyWaiters 承载，仓内单测 session-delivery-commands.test.ts（holdWaiters 生命周期段，原 delivery-hold-waiters-lifecycle.test.ts 并簇）钉住）
- packages/mobile-renderer/src/shell/app-runtime.ts
- scripts/check-session-hidden-surface.mjs
- docs/testing/domain-slices/chat.json

说明：`packages/renderer/src/__tests__/` 与 `packages/renderer/src/composables/panel/__tests__/` 只允许改测试文件 packages/ui/src/features/chat/UserBubble.vue 只允许给编辑按钮加 `data-testid`，不改行为；`packages/ui/src/locale/` 只允许新增/修改编辑失败 toast 键集（zh-CN / en-US 两 composable.ts 双侧对齐，Q6） docs/adr/decisions.md 只允许给 ADR-0076 追加一条「编辑重发复用 navigateTree 机制 + label 参数化」的 EXTENDED 注记（Q5） packages/mobile-renderer/src/shell/app-runtime.ts 只允许 ChatApiPort 新必选成员的 mobile 装配行（vue-tsc 强制，镜像桌面 chatApiPort 装配） scripts/check-session-hidden-surface.mjs 只允许 ALLOWLIST 行号随协议插入重锚并追加漂移注记 docs/testing/domain-slices/chat.json 只允许 chat 域切片登记随新文件/新挂载点更新。登记清单（强制）：docs/testing/e2e-map.json——探针文件与登记同 commit，否则 pre-commit `--staged` 拦截（`scripts/` 是看护根，E-34） docs/constraints.json——新约束登记（Q9，edit-label 枝同 commit 并跑 `node scripts/validate-constraints.mjs`） docs/architecture/session-readers-census.md——N13 行随 `readTreeSnapshot` 搬家同 commit 改登记（E-27）。`docs/edit-resend/`、`.tree-plant/`、`.run/`、`.gitignore` 自动在根内。

禁改路径：
- pnpm-lock.yaml
- package.json
- apps/
- packages/session-delivery/
- packages/runtime/src/services/session/message-dispatcher.ts
- packages/runtime/src/infra/pi/
- packages/runtime/src/ports/
- extensions/taiji/host-internals/src/msg-id-mapper.ts
- extensions/taiji/host-internals/src/model-select-forwarder.ts
- scripts/check-pi-semantics.mjs
- e2e/
- patches/

各子包 package.json 均不在任务根内，改动即红（版本号由 changeset 在合并时推进）。

| 枝名 | 目标 | 依赖 | case |
|---|---|---|---|
| trunk | 真实宿主第一条端到端路径：UI 编辑 → runtime 回退 + 复核 + 投递 → 模型上下文不含旧消息；重开与重启不复现 | 无 | T1、T2 |
| edit-label | `__taiji_nav__` 闭集 label 参数化（契约新面）+ 撤回回归 + scripts/check-cross-process-literals.mjs GROUPS 登记 `taiji:edited`（Q1）+ docs/constraints.json 新约束条目（Q9） | trunk | B11、R1 |
| failure-paths | 全部失败路径：不投递、hold 释放、派生态失效、界面收敛、编辑稿回填、调用序、双态路由（未送达目标 → cancel + 普通发送，已送达 → 树回退）、i18n 新键集（Q6） | edit-label | B3、B4、B5、B6、B7、B8、B9、B10、B12 |
| busy-guard | 忙时零副作用与入口约束保持、二次编辑 | trunk | B1、B2 |
| invariants | 静态不变量扫描：pi 未改、无 `session_tree` 订阅、无定时器、promise 返回链 | trunk（扫描范围随枝增长 finish 全量重跑） | S1 |

### 选定方案实现要点（给执行者 契约细节见 api.md）

1. runtime 新增 `EditResendOrchestrator`（ 建议新增 packages/runtime/src/services/session/edit-resend-orchestrator.ts），步骤（c2 outbox 先行时序，wave-2.5；R1-01 / R1-03 wave-3 同步）：`beginRevokeHold` 失败回 busy → 空闲检查 → workflow 检查 → 拉活 + `get_entries` 快照 → `locateTarget` → 目标 role=user 校验（非 user → no-mapping）→ 信令前校验（目标不在活跃链 → no-mapping；链断裂 / 环 → nav-failed，均零信令零树操作）→ 取 expectedParentId → cancel 全部 active 条目（集合 = 编排入口快照）→ 二次空闲复查（非空闲 → busy）→ `dispatcher.sendMessage(sessionId, content, clientUuid)`（受理，出站被 hold 挂起；hook 否决 / 内核未接线在受理阶段短路；images 形参已随 P-07-5 wave-1 删除）→ 受理后 occupancy 复查（R1-01，非空闲 → busy + finally 撤销已受理条目）→ `sendSystemCommand('/__taiji_nav__ <entryId> <label>')` → 复核（重取 pi 句柄；读失败 / 链断裂 / 目标仍在链 / 父节点未到达 → 防御性失效后回 nav-failed）→ 盘面验证（session 文件尾 64KB 读 label 锚；缺失 / 文件非常规形态 → 防御性失效 + nav-failed）→ 派生态失效两路 → 成功放行出站；受理后任何失败分支 / 异常 → `finally` 内消费 `registry.cancel` 回执撤销受理条目（未兑现 → 升级 nav-failed + 防御性失效，R1-02 wave-3）+ `endRevokeHold`。
2. `RevokeOrchestrator` 的纯函数搬到 packages/runtime/src/services/session/session-tree-snapshot.ts（建议新增）后改为 import，行为逐字节不变。其中复核 `verifyRewind` 原为 private 方法且带 `invalidateDerived` 失效副作用（ packages/runtime/src/services/session/revoke-orchestrator.ts:395-432）：三判定抽成纯函数进共享模块，失效副作用留在撤回 / 编辑两编排各自调用点（C-09）。`REVOKED_SIGNAL_CUSTOM_TYPE` 常量留在 packages/runtime/src/services/session/revoke-orchestrator.ts（ scripts/check-cross-process-literals.mjs:54-60 钉死双文件，E-24）。
3. host-internals：`__taiji_nav__` handler 解析 `<entryId> [label]`，label 闭集校验，显式 `await ctx.navigateTree(entryId, { summarize: false, label })`。
4. core `editAndResend`：空稿/忙早退 → 双态路由（难点 8）：`findDeliveryEntry(sid, userMessageId)` 存在且 `state !== 'delivered'` → `delivery.cancel` + 普通发送（保持现状语义，case B12）；否则乐观 `truncateFrom` → 生成 clientUuid → `chatApi.editAndResend(...)` → 成功：受理后记账（从 `submitNewMessage` 尾段提取为内部函数，send / followUp 共用）；失败：按下表收敛后返回 false。
5. 失败收敛表（core）：

| 失败形态 | 树状态 | 重拉 history | 编辑稿回填 | toast |
|---|---|---|---|---|
| reply `edited:false`：busy / no-mapping / extension-missing / pi-reclaimed / workflow-running | 未回退 | 是 | 是 | 按码映射（新键集，文案指向编辑） |
| reply `edited:false`：nav-failed | 不确定 | 是 | 是 | 按码映射 |
| error envelope `message_blocked`（hook 否决） | 已回退 | 否（保留 runtime 已广播的错误气泡） | 是 | 抑制（既有规则：runtime 已出错误气泡） |
| error envelope `delivery_unsupported`（内核未接线） | 已回退 | 否（同上） | 是 | console.warn（既有规则） |
| 传输级失败（断连 / 超时 / 未知码） | 未知 | 是 | 是 | `sendFailed`（既有规则） |

已知行为（不新增处理，failure-paths 枝）：nav 信令 handler 抛错路径（nav-failed）下，除上表 toast 外，core 还会按 `extension.error{errorEvent:'command'}` 另弹「命令 /__taiji_nav__ 失败」toast（ packages/core/src/domain/chat/useChat.ts:391-429）——与撤回同款现状，登记不改；人工验收「只有一条 toast」不要用 nav-failed 触发（用 busy）。

## 非功能设计

| 项 | 类别 | 不做会怎样 | 预计多久出问题 |
|---|---|---|---|
| revoking hold 的 try/finally 全路径释放 | 可靠性 | 任一失败路径泄漏 hold，该 session 后续提交永久 queued，恢复只能重启 app | 首个失败路径（busy / no-mapping）即触发 |
| 失败后重拉 history 收敛 + 编辑稿回填 | 可靠性 | 失败后对话流缺消息或显示与模型上下文不一致的状态，用户编辑稿丢失 | 首次 busy 失败即出现 |
| label 闭集 fail-closed 校验 | 业务安全 | 命令通道可把任意文本写入 session 文件的 LabelEntry | 出现第一个非 runtime 调用方（含用户手敲内部命令）即触发 |
| 编辑后文本经 `sendMessage`（hook + 内核）投递 | 业务安全 | 插件 BeforeSend 的 veto / transform 对编辑稿失效，形成第二个提交通道 | 装有 BeforeSend 插件的用户首次编辑即触发 |

持久化存储格式：不新增格式、不迁移；session 文件只追加 pi 既有的 `label` 类型 entry。

### 显式不做

| 项 | 理由 | 题目提及 | 重审触发 |
|---|---|---|---|
| 中间 user 消息的编辑入口 | 现状只允许编辑最后一条（题目列为交互现状） | 否 | 用户明确要求编辑中间消息 |
| session 文件格式演进 | 显式不迁移——本交付零格式变更：session 文件只追加 pi 既有 label 类型 entry（ api.md 存储节），无新文件、无版本字段需求；旧会话无 taiji:edited 条目 = 树回退对其不可用（与未修复前行为一致，无数据损坏），迁移代价为零 | 否 | pi session entry 格式变更（pi-semantics PS-60 门禁复验点） |
| 撤回与编辑重发合并为统一「树回退」RPC | 两者 reply 语义与失败处置不同，先只共享纯函数 | 否 | 出现第三种回退 Flavor |
| 旧分支清理 / 回退垃圾回收 | ADR-0076 已接受代价（边界转录 X6） | 否 | session 文件体积触及 READ_PRECHECK_MAX_BYTES 阈值 |
| 用 pi `context_edit` 原语替代 navigateTree | pi 1.0.0 未把该原语暴露给命令上下文或 RPC（题目已核实根因 7） | 否 | pi 把 `appendContextEdit` 暴露到 ExtensionCommandContextActions 或 RPC（ADR-0076 重审触发条件） |
| 生成中编辑（自动 abort 后编辑） | ADR-0076「自动 abort 待用户拍板」（边界转录 X7） | 否 | 用户拍板 |
| steer / queued lane 下的编辑重发 | 编辑只在空闲态可用 | 否 | 产品允许生成中编辑 |
| turn 中途强杀后 leaf 恰为目标 entry 的缓解（改发 `navigateTree(expectedParentId)`） | 不加推测性功能；风险形态登记 docs/todo（Q7，E-32 探针证实可达但撤回同款） | 否 | 用户报告强杀后编辑失败且要求自动恢复 |
| runtime 侧「仅最后 user turn」校验 | 与现状截断语义一致（状态转移表第 8 行） | 否 | 用户反馈误删中间对话 |
| 临界区内下游 await 零上界（hook 悬挂面，A-02-01） | ADR-0190 禁墙钟使预算化不合法；挂死收终归人（用户手动停止）——暴露面由本行显式登记，恢复指引 = 手动停止后重试 | 否 | pi hook 管线引入超时语义，或编排把 hook 移出临界区 |
| 编辑稿原文多副本落盘不脱敏（P-09-2） | 权威源唯一化（segments 并入 session JSONL、outbox 终局压缩、pi 日志读响应信封化）属持久化单源立项范围（2026-12-01 分析结论 docs/todo/persistence-redundant-copies.md），本交付不修 | 否 | 持久化单源立项落地时 |
| 内核 outbox 写失败注入形态（card-05/3） | c2 受理先行后编排自身有 outbox 写依赖（受理 + 撤销终局记录）；撤销终局记录落盘失败的编排侧消费已落地（R1-02 wave-3 部分修：reply 升级 nav-failed + 防御性失效 + 重拉收敛），内核 persist 失败期出站不可阻为既有内核暴露面（同边界 D 族：cancel 步之后已挂起条目在 hold 释放后出站，撤回编排 cancelAllActiveEntries 的 ack 失败同形）——残余属内核写路径，本交付不注入内核内探针 | 否 | 持久化单源立项触碰 outbox 写路径时（残余处置随内核边界 D 族统一裁决） |
| label 值的功能化消费（树可视化区分编辑与撤回） | 生产代码无按 label 值分流的消费方（ E-24 packages/core/src/domain/session-trace/trace-rows.ts 读 label 值但仅 Trace 展示） | 否 | 出现按 label 值分流的消费方 |
| VITE_MOCK 门面对 `session.editAndResend` 的完整流式模拟 | 验收禁 mock；门面采最小委托既有 mock `submitDelivery`（Q8 已裁决，mock 层如实回复受理语义），完整流式模拟不做 | 否 | mock 演示需要完整编辑重发流式形态 |
| 被编辑旧消息的 segments sidecar 条目清理 | 题目「现状已接受」（边界转录 X5），完整清理随 session 删除统一治理 | 否 | session 删除 / 压缩统一治理立项 |
| pi-semantics 新锚 | 两参 args 解析依赖的 pi 语义已被 PS-63 覆盖（verifiedWith 1.0.0 + guard 探针；两参切分是 handler 侧逻辑，归 host-internals 单测，A6） | 否 | pi 改变扩展命令 args 切分语义 |

### 未决问题（D2 裁决已全部落稿关闭）

| 编号 | 问题 | 影响 | 裁决 |
|---|---|---|---|
| Q1 | N1（参数化闭集 label）需要改 host-internals 并发 patch changeset；N2（沿用 `taiji:revoked`）零扩展改动。这是审计语义与改动面的取舍 | 决定 edit-label 枝是否存在 | 已关闭（D2 裁决）：采纳 N1 参数化闭集 label（已核实生产代码无按 label 值分流，E-24）。`taiji:edited` 字面串与撤回同形态（shared 的 protocol 模块） 与 extensions/taiji/host-internals/src/host-commands.ts 双侧手抄 + scripts/check-cross-process-literals.mjs GROUPS 登记 `{ literal: 'taiji:edited', files: ['packages/shared/src/protocol.ts', 'extensions/taiji/host-internals/src/host-commands.ts'] }`，edit-label 枝同 commit；不新建单源常量模块（一致性优先） |
| Q2 | renderer 类型检查是否被 finish 门禁覆盖 | renderer 类型错误只能靠 pre-commit 兜底 | 已关闭（D2 裁决）：前提失效——edit-resend 运行配置:4 的 typecheckCommand 已含 @taiji/frontend（对应论据行已标删除） |
| Q3 | 新 RPC 命名 `session.editAndResend` 与既有 `delivery.edit`（在途队列条目原位编辑）并存（E-30） | 读者易混 | 已关闭（D2 裁决）：维持 `session.editAndResend` 命名 与 `delivery.edit` 的区别已在 api.md 写明 |
| Q4 | 真机探针目录 `scripts/probes/edit-resend/` 需登记 e2e-map 规则（E-26、E-34），规则 id 的域取值与层需宿主确认 | pre-commit `--staged` 门禁与 CI 消费 | 已关闭（D2 裁决）：强制登记——新 rule id `E2E-EDITRESEND-01`，layer L2、trigger on-diff、serial true、不写 ci 字段、scope `scripts/probes/edit-resend/**`、assets = 探针文件 kind:probe；探针文件与登记同 commit |
| Q5 | ADR-0076 是否追加 EXTENDED 注记（任务根已含 docs/adr/decisions.md） | 文档同步纪律（C-proc-10） | 已关闭（D2 裁决）：采纳——交付时在 docs/adr/decisions.md ADR-0076 追加扩展注记（编辑重发复用 navigateTree 机制 + label 参数化），随交付 commit |
| Q6 | 失败 toast 新键集（文案指向编辑）与复用撤回键集（零 i18n 改动但文案写「撤回失败」） | 用户可见文案 | 已关闭（D2 裁决）：新键集（编辑语义文案），落 `packages/ui/src/locale/`，failure-paths 枝交付，i18n 双侧 key 对齐检查必过 |
| Q7 | E-32：turn 失败后若 leaf 恰为目标 user entry，`navigateTree` 同 id no-op 导致复核必败——D2 已收窄：失败 turn 恒写 assistant entry 不触发；唯一可达路径 = turn 中途强杀（SIGKILL / 崩溃） | 编辑在强杀后的会话里会回 nav-failed（撤回同样暴露） | 已关闭（D2 裁决）：不在本任务解决，登记 docs/todo；缓解「leaf===目标时改发 navigateTree(expectedParentId)」列入显式不做（不加推测性功能） |
| Q8 | mock 门面（VITE_MOCK）对 `session.editAndResend` 的形态（E-17） | 仅影响 mock 演示 | 已关闭（D2 裁决）：VITE_MOCK 下最小委托既有 mock `submitDelivery`（mock 层如实回复受理语义），实现细节留 worker |
| Q9 | 是否新增 docs/constraints.json 条目，把「已送达消息的树变更必须经 runtime 树回退编排」固化为约束（E-36） | 防止未来同类功能（如重新生成）再次只截断 renderer 内存 | 已关闭（D2 裁决）：采纳——新 constraints 条目（review 类，先例 C-proc-28 形态），edit-label 枝登记 docs/constraints.json 并跑 `node scripts/validate-constraints.mjs` |
| Q10 | shared 协议类型测试是否被 finish 门禁覆盖 | 协议登记点的回归只能靠 pre-commit | 已关闭（D2 裁决）：前提失效——edit-resend 运行配置:3 的 testCommand 已含 `pnpm --filter @taiji/shared test`（对应论据行已标删除） |
| Q11 | E-35：编辑目标为在途 / 失败态条目时的可达性与处置 | 若可达，树回退设计对该形态回 `no-mapping`，与现状「截断后重发」不同 | 已关闭（D2 裁决）：采纳双态路由（难点 8）——未送达内核条目 → `delivery.cancel` + 普通发送（保持现状语义），已送达/无条目 → 树回退编排；case B12 覆盖 |

### 编号对照

| 编号 | 含义 |
|---|---|
| D1 / D2 / D5 | tree-plant 流程阶段：D1 = 种子种下（设计）、D2 = 论据核实、D5 = 条件补核 |
| D6 | 撤回编排双态路由设计条目（ADR-0076 语境，本交付难点 8 复用） |
| E-xx | 论据清单编号（逐条核实明细见 fact-check.md） |
| G01–G14 | 目标清单编号 |
| X1–X7 | 边界转录序号 |
| F1 / N1 / P1 / I1 | 方案对比表选定候选编号（表 2 / 表 3 / 表 4 / 表 5） |
| B13–B19 | wave-1 守卫行为状态转移行（对应 acceptance B13–B19 case） |
| card-05/3 | 修剪清单 card-05 检查项 3 的显式不做记号 |
| F31 | pi 消息体时间戳与 entry 时钟不同源事实条目 |
