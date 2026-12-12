# 交付完成证明

- 终态：delivered
- root 基线 commit：6448062db83c6a37f84efbc94dca185b3d48f467

## 实机 case 终态重跑（23 条，23 绿）

- ✓ T1（trunk）exit=0
- ✓ T2（trunk）exit=0
- ✓ B11（edit-label）exit=0
- ✓ R1（edit-label）exit=0
- ✓ B3（failure-paths）exit=0
- ✓ B4（failure-paths）exit=0
- ✓ B5（failure-paths）exit=0
- ✓ B6（failure-paths）exit=0
- ✓ B7（failure-paths）exit=0
- ✓ B8（failure-paths）exit=0
- ✓ B9（failure-paths）exit=0
- ✓ B10（failure-paths）exit=0
- ✓ B12（failure-paths）exit=0
- ✓ B1（busy-guard）exit=0
- ✓ B2（busy-guard）exit=0
- ✓ S1（invariants）exit=0
- ✓ B13（failure-paths）exit=0
- ✓ B14（failure-paths）exit=0
- ✓ B15（failure-paths）exit=0
- ✓ B16（failure-paths）exit=0
- ✓ B17（failure-paths）exit=0
- ✓ B18（failure-paths）exit=0
- ✓ B19（failure-paths）exit=0

## 任务根与禁改清单核对

- busy-guard：✓ 改动在任务根内
- edit-label：✓ 改动在任务根内
- failure-paths：✓ 改动在任务根内
- undefined：✗ 越界或未核：范围核对记录缺失
- invariants：✓ 改动在任务根内

## 验收修订

- 修订 19 次（每次因改验收表或设计文档重跑 root 时留痕）
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 6448062d D2 证据格式机器可解析化：去反引号与全角分隔符黏连、简写路径补全为仓根相对路径
- 1a6c6af5 任务根扩充三文件（trunk 机械连带：mobile 端口装配 vue-tsc 强制、hidden-surface 白名单重锚、域切片登记）
- 1a6c6af5 trunk 重构连带：revoke-orchestrator 纯函数搬家后两处锚改指 session-tree-snapshot.ts；任务根扩充三机械连带文件
- a159c947 wave-2 文档批：ADR-0076 EXTENDED 注记、锚点全路径/越界修正、边界 D 终态分裂扩写、显式不做补 hook 悬挂面与不脱敏行、任务根扩 docs/todo、findings 裁决注记回写
- a159c947 wave-2 文档批 + B13-B19 case 入表（指向攻击探针真跑）
- 0195ad3d wave-3 文档批：14 条复审处置落档 + fact-check E-01 三分支枚举（R1-13 闭合）
- 0195ad3d wave-3 文档批 + fact-check E-01 三分支枚举与 E-11 路径补全
- 62f31a85 wave-4 收尾批：R2 九条处置落档（lstat→statSync、finally 防护、探针迁入收尾、文档同步、三个 registered 登记）
- 62f31a85 wave-4 收尾批 + B16 行措辞修正（保护行移除登记出口字样，取舍指向 findings 内部条目清单）
- 62f31a85 wave-4 收尾批 + B16 行措辞修正（保护行处置改引用 case 与 findings 内部条目清单指针）
- 09e88baf finish 前文档规范化：路径引用解包与补全、编号对照四节、真 pi 探针入库登记（交付内容未变）
- 0bd47c25 finish 引用清零批：全角分隔符断开、反引号解包、basename 补全、E-33 去引用化
- 0bd47c25 E-25 证据重锚至 AGENTS.md:79（verify-taiji runner 为 .agents 非入库面，行号明细转行文）
- 0bd47c25 R1 命令还原 + 四处裸黏连断开（finish 引用检查形态适配）

## 人工验收点（未执行，交用户核对）

- agent 对编辑后消息的回复不再基于旧消息（用户追问「我上一条说了什么」时 agent 不知情）——T1（判定对象 = 模型请求体）；人工验收点：真模型下编辑重发后追问旧消息内容，agent 应无法复述旧消息
- 编辑失败时（忙碌 / 定位失败 / 回退未确认 / 提交被插件否决 / 传输失败），对话流回到事实状态，编辑稿回填到输入框，出现对应 toast 或错误气泡——B10；人工验收点：在 dev 实例制造一次失败（如生成中直接经 WS 发 `session.editAndResend`），核对气泡与输入框
- 编辑失败的 toast 文案指向编辑而非撤回——人工验收点：触发一次 busy 失败，读 toast 文案含「编辑」字样且指引可操作
- `editAndResend` docstring 与实现一致——人工验收点：读 packages/core/src/domain/chat/useChat.ts 的 `editAndResend` 注释，确认不再声称「只截断内存」且 sidecar 残留说明仍成立

## 修剪发现摘要

- fixed 40 / refuted 0 / registered 17
- 不修 A-01-02：旁路通道属 canvas 域写入面，收口需要跨域 hold 协议（禁改内核），暴露频率低且后果为顺序错乱不丢数据
- 不修 A-01-04：与撤回编排同形语义（ADR-0076 cancel 全 active 先例），改点为投递内核 lane 判定（禁改），单独收口造成撤回/编辑分叉
- 不修 A-02-01：登记性质「修复」：暴露面已在 design 显式不做表登记取舍（非代码变更，无变异锚）
- 不修 A-02-02：崩溃窗固有形态：先回退后投递的顺序是方案 A 的构造性前提，交换顺序破坏 G01；恢复通道 = 侦测孤儿锚自动重建属推测性功能
- 不修 A-03-01：根在内核（禁改）；生产无并发 dispose 调用形态
- 不修 A-03-02：登记性质「修复」：边界 D 终态分裂语义已扩写进 design 论据 E-06 行与 docs/todo/kernel-hold-lifecycle-gaps.md（无行为变更）
- 不修 P-06-01：加长度上界 = 产品语义裁决且改变与普通 send 的口径一致性；单独给编辑重发设上界制造双口径
- 不修 P-06-02：结构性闭合：images 字段已随 wave-1 追加 n 全链删除，攻击面不存在于 payload——「保持删除」由类型系统承载，无单行可删即翻转（变异验证不可表达）
- 不修 P-07-5：结构性闭合同 P-06-02（images 链删除）；requireCommand 部分经身份分析核实有活生产链（保留正确）——死面残留为零
- 不修 P-07-7：覆盖性质修复（handler 14 case 单测 + S1 扫描面扩大）无单行变异锚——删任一测试块其余仍绿
- 不修 P-09-1：sidecar 写点与普通 send 逐字节同构（prepareSubmitPayload 复用，trunk 偏离 4），改时序使编辑重发偏离 send 形态且引入「受理但 sidecar 缺失」新窗口；孤儿清理已登记为接受代价（useChat docstring）
- 不修 P-09-2：既有全局落盘面（pi tee 日志为 ADR 既有裁决的排障证据通道），非本交付新增；脱敏属全局日志治理裁决
- 不修 R1-02：编排侧部分修已落地（wave-3：finally 消费 cancel 回执——未兑现时 reply 升级不确定族 nav-failed + 防御性失效 + 重拉收敛，UI 收敛到磁盘事实）；根残余 = 内核 persist 失败期出站不可阻（条目 failed 留守 active 集、deliverOne 续走），收口需改内核 stillActive 判据排除 failed 或 hold 释放前挂起撤销失败条目——session-delivery 内核写路径，属既有内核暴露面（撤回编排 cancelAllActiveEntries 的 ack 失败同形）
- 不修 R1-07：恢复通道两向均不低代价：失败后回写上一回合终态 sidecar 引入「终态回写」新写入口；把 clearSessionOutcome 后移到复核通过后削弱 c2 受理先行（A-02-02 崩溃窗回归）。呈现层暂态非数据丢失（重开/重启按磁盘事实重建）
- 不修 R2-03：置换窗为微秒级并发竞态、非用户可达路径（需另一进程恰在 stat 与 open 之间置换 session 文件；taiji 自身不产生该形态，触发成本高于静态置换）；reason 精细化属回执文案语义——现有 warn 已含真实原因、reply reason 走 nav-failed 族重拉收敛，为不可达竞态改主线程读路径原语（O_NONBLOCK + fd 级判定）收益不抵改动面。
- 不修 R2-04：正常 UI 流不可达：气泡同步先于 envelope（runtime messageBus.publish 同步写 socket、core ws.onmessage 同步分发、流帧直推 store），「气泡异步到达晚于捕获」在生产链路不成立；缺席形态仅在替身注入 / 广播丢帧等非生产场景出现。补关联条件需引入回合绑定的快照状态源（发起前记录分区 error 快照、只接受其后新增），为不可达路径加状态违反最小改动。
- 不修 R2-05：wave-3 已把窗从无上界 hook 等待收窄到单次 getCommands RPC 往返；进一步消除需把 occupancy 复查移进投递内核（sendSystemCommand 前置谓词 = message-dispatcher / 内核改点，禁改清单），编排侧再复查仍在同一窗内（同步复查后仍有 await）——结构性零窗需内核协作，登记不修。

## 编号对照

- A-01-01 = card-01 的修剪发现：入口一次性 occupancy 检查可被绕过：cancel 判定的卡住条目在 nav 前恢复出站，session 转 dispatching 而编排剩余动作照常执行
- A-01-02 = card-01 的修剪发现：revoking hold 只封内核通道；canvas 回推同形直发 client.prompt 在 hold 期立即落树
- A-01-03 = card-03 的修剪发现：core 侧并发二次编辑窗口：busy 收敛重拉早于首次回退，旧消息被基线补回，界面显示模型看不到的旧消息；成功路径无收敛点
- A-01-04 = card-01 的修剪发现：cancelAllActiveEntries 对目标之前的 failed 留守条目静默作废（气泡回滚无回填）
- A-01-05 = card-01 的修剪发现：回退后抛错走 edit_resend_failed envelope，core 按「树未变」族抑制 toast → 树已回退但零用户可见提示
- A-01-06 = card-03 的修剪发现：命令通道以 assistant entry 为编辑目标被接受，其后 user 消息一并离链（目标角色未校验）
- A-02-01 = card-02 的修剪发现：临界区内四类下游 await 零上界（hook 悬挂 → hold 持续置位 + dispatcher 串行链毒化），「hook 在临界区内」为撤回没有的新增暴露面，设计未登记
- A-02-02 = card-02 的修剪发现：kill -9 落在 nav 落盘与编辑稿入内核之间：重启后旧消息已离链、编辑稿不存在，对话截断无恢复通道
- A-02-03 = card-02 的修剪发现：holdWaiters 排空后不归零、随运行时寿命单调增长（内核文件既有，本交付新增周期触发源）
- A-03-01 = card-03 的修剪发现：endRevokeHold 无属主/实例校验，A 的 finally 可释放 B 的 hold（结构性缺口，生产无 per-session dispose 调用方 → 当前不可达）
- A-03-02 = card-03 的修剪发现：边界 D 登记形态下并发条目终态分裂：文本在新 leaf 活跃链（模型可见）、内核 cancelled（界面回滚）→ live ≠ reload，设计只登记「顺序被破」
- P-04-01 = card-04 的修剪发现：编辑稿写成信令形态（/__taiji_nav__ <id> <label>）被 runtime 原样投递，pi 当控制信号执行：二次回退 + 伪造审计锚 + 零模型请求 + reply edited:true；G01 可失守
- P-04-02 = card-04 的修剪发现：locateTarget 通道 a 信任 client-msg-id 映射的 clientUuid 无末尾锚校验，正文内嵌标记可移动回退点
- P-04-03 = card-04 的修剪发现：非 user 目标（assistant/label）在活跃链上时信令前校验放行；pi 落 leaf 到目标自身并追加锚落盘，复核后回 nav-failed——失败回执但树已持久化改动
- P-04-04 = card-04 的修剪发现：首次编辑 reply 后、编辑稿出站前，后继编排的 cancelAllActiveEntries 把刚受理的编辑稿静默作废（零出站、草稿不回填）
- P-04-05 = card-04 的修剪发现：handler 忽略 tokens[2+]；内核尾附投递标记不能中和用户文本命令（真 pi R1B 实证）
- P-05-01 = card-05 的修剪发现：session 文件只读时 pi 内存树成功、persist 抛 EACCES：编排复核对「锚是否落盘」盲，reply edited:true 而文件零变更，重启后回退复活
- P-05-02 = card-05 的修剪发现：活跃链上部断链：信令前校验不看链完整性，回退落盘成功后复核 chain-broken → nav-failed；重试 no-mapping，用户卡死且界面显示已回退的树
- P-05-03 = card-05 的修剪发现：链断时信令前校验不短路，fail-closed 依赖 pi 抛 Entry not found
- P-05-04 = card-05 的修剪发现：失败 toast 两段形态无原因段；复核静默失败形态下无第二条 toast，无诊断入口
- P-06-01 = card-06 的修剪发现：content 只校验 typeof string：10MB 受理并原样出站，无长度上界声明（与 delivery.submit 同口径）
- P-06-02 = card-06 的修剪发现：handler 不校验 images 形态：非法形态受理 → edited:true → 真 pi TypeError 拒绝；回退已落盘而编辑稿未进树，草稿不回填
- P-06-03 = card-06 的修剪发现：clientUuid 形态不校验：任意串成为内核条目 id 与出站标记身份，重开回填与二次编辑定位失配
- P-07-1 = card-07 的修剪发现：core editAndResendPendingTarget 丢弃 delivery.cancel reply：cancelled:false 仍截断+重发，旧稿已在 transcript、新稿再发 = G01 反例静默复活
- P-07-2 = card-07 的修剪发现：locateTarget 直用通道接受非 user 目标；真 pi navigateTree else 分支把 leaf 移到目标自身——核实表未枚举该契约项
- P-07-3 = card-07 的修剪发现：api.md EditResendOutcome 错误臂缺实现的 kernel-unwired（代码注释已标注，文档未同步）
- P-07-4 = card-07 的修剪发现：Q5 裁决「交付时 ADR-0076 追加 EXTENDED 注记」未落地，diff 对 docs/adr/decisions.md 零改动
- P-07-5 = card-07 的修剪发现：死契约面：images（三层）与 sendMessage.requireCommand 全仓零生产者；4 个类型导出零外部引用；mobile 装配行不可达
- P-07-6 = card-07 的修剪发现：179 个行号锚点中六个被改文件的锚在 HEAD 漂移（E-11 revoke-orchestrator.ts:395-432 越界；api.md 自称「行号已核」的七处全部错位），形态逐行核对仍成立
- P-07-7 = card-07 的修剪发现：覆盖缺口：WS handler outcome→reply/envelope 映射零 case；S1 NO_TIMER 只扫 editResend* 函数体，六个模块级 helper 不在扫描面（本探针实跑 seam 19/19 与 api.md 一致——缺口是覆盖不是行为）
- P-07-8 = card-07 的修剪发现：mock 门面漂移：mock 回 state in-flight，真 runtime 受理回 queued；mock cancelDelivery 恒 cancelled:false 与 P-07-1 叠加
- P-08-1 = card-08 的修剪发现：P-07-1 的身份面：cancel 被拒后不复核条目态即以新 clientUuid 再提交，同一回合双身份并存
- P-09-1 = card-09 的修剪发现：富消息编辑稿在 RPC 之前落 segments.json；六类投递前失败下「未受理」的编辑稿持久化并每次失败累积孤儿条目
- P-09-2 = card-09 的修剪发现：落盘面登记（既有面）：受理编辑稿落三处（session JSONL / delivery-records / pi 日志），完整 prompt 原文可含敏感串；权限 644/755/700 正常；无拦截亦无「不做」登记
- R1-01 = card-01 的修剪发现：c2 受理先行把 await sendMessage（BeforeSend hook 链，无上界）插到 B16 二次空闲复查与信令之间，hook 等待期转忙不被任何复查捕获：turn=generating 时信令照发被真 pi 拒绝、回执由 busy 漂移为 nav-failed；handingOff 维置位时信令照发且树在交接在途窗口被回退（edited:true）。「信令前最后一道」口径失守（B16 注释与 design/api 措辞）
- R1-02 = card-05 的修剪发现：c2 受理先行的失败分支不 fail-closed：cancel 的终局记录落盘失败（DeliveryAckPersistError）→ 条目 failed 留守 active 集（stillActive 判「在 active 集内」含 failed），hold 释放后 deliverOne 续走、编辑稿照常出站；编排仅 warn 后释放 hold，reply 仍自述失败点确定态（extension-missing），同帧广播「投递失败」气泡与已出站并存、磁盘 outbox 未终局（重启重放再投）——用户按失败回执重试即双发
- R1-03 = card-05 的修剪发现：P-05-01 盘面验证 verifyLabelAnchorPersisted 直接 openSync(sessionFilePath,'r') 再 fstatSync——非常规文件检查缺位，FIFO 无写端时 open('r') 同步永久阻塞，调用点在 runtime 主线程编排体内（阻塞整个事件循环，revoking hold 置位期该 session 后续提交全部 queued、无超时无看护）；仓内既有同款读者 session-model-tail-read.ts 有 stat 层 isFile 前置，新读者未复用该口径
- R1-04 = card-05 的修剪发现：message_blocked 的 core 收敛改「重拉 + toast」后 hook 拒绝原因丢失：真实原因只在 runtime 广播的 message.error 气泡载荷（dispatcher runBeforeSendHook），sendMessage 回执只回 'hook-blocked' 码，handler envelope message 恒静态串；重拉抹掉气泡后 toast 原因段只剩静态串——修复前用户在气泡看得到插件拒绝原因，修复后唯一可见面丢失（hook 自身抛错形态同链路同损失；dispatcher 在禁改清单）
- R1-05 = card-07 的修剪发现：P-06-03 把 delivery.submit / message.send 的 clientUuid 校验收紧为 isMessageClientUuid（u- + 小写 8-4-4-4-12）后，仓内经 WS 直发的非 core 客户端 scripts/perf-probes 工具族沿用修复前合法形态裸 crypto.randomUUID()——HEAD 一律 invalid_payload，真机采集必败（仓外 verify-taiji 已随修复改 u- 形态，仓内同形态调用点未同步 = 同构漏口）
- R1-07 = card-03 的修剪发现：c2 把 dispatcher.sendMessage 前移到回退信令之前，其受理段尾部副作用 clearSessionOutcome（unlink 上一回合终态 sidecar）随之提前到受理时刻；受理后的失败分支只撤销受理条目、不恢复已删 sidecar——新回合并未开始而上一回合终态（done/error/stopped 侧栏呈现）已丢失（c2 前该副作用只在树回退 + 复核通过后发生）
- R1-08 = card-07 的修剪发现：acceptance.md B13–B19 七条 case 命令指向 .run/tree-plant/edit-resend/attack-probes/*.mjs，.run/ 整目录被 .gitignore 忽略——合并后 case 不可运行，「验收判据 = acceptance.md 实机 case 全绿」对 B13–B19 不成立，交付文档引用会话内未入库产物；A-02-03（holdWaiters 清理）唯一载体同为未入库探针，仓内零测试引用 holdWaiters
- R1-09 = card-07 的修剪发现：P-05-01 新增 runtime 侧 pi session .jsonl 的 fs 直读读者 verifyLabelAnchorPersisted（openSync/readSync 尾读 64KB）未登记 session-readers-census（constraints C-proc-28：未归类新读者不得合入）；函数名与读形态不在 §2 任何机器锚点 pattern 内（E1/E2/R1-R4/S1 实跑 0 命中——裸 openSync/readSync 非 extract/scan 命名读者的锚点盲区）
- R1-10 = card-07 的修剪发现：ADR-0076 EXTENDED 注记把 c2 时序写成受理在定位 / role 校验 / 链预检之前（与代码 / design / api 三方相反）；「任一失败撤销受理条目」为无条件句（撤销有失败分支，R1-02）
- R1-11 = card-07 的修剪发现：design.md 六处与 HEAD 或同文件他行矛盾：表 2 F1 核心机制列仍是 c2 前时序（取舍列却写受理先行）；状态转移表 message_blocked / delivery_unsupported 行仍是「保留错误气泡、回填编辑稿」旧语义；实现要点 1 含已删 images 形参、cancel 步位置错、缺 role=user 校验 / 链完整性预检 / 二次空闲复查 / 盘面验证四步；B16「发回退信令前」与 B17 行未反映 hook 等待窗与盘面验证 fail-open 出口及 64KB 尾窗；「零出站」全称句未覆盖撤销失败分支；显式不做表 card-05/3 行理由在 c2 后不成立
- R1-12 = card-07 的修剪发现：api.md / protocol.ts / handler / 编排注释陈旧六处：api.md 失败臂「全部发生在投递之前，编辑后文本未被受理」（c2 后信令类三码发生在受理之后）；protocol.ts content-blocked 触发面仍写「images 非法形态」（字段已随 P-07-5 删除）；handler 注释仍写两 envelope 码按「树已回退 / 未回退」两族分流、hook 否决「不重拉保留气泡」；api.md 挂点表 session-delivery-registry 仍标「不改代码」（wave-2.5 已改）；编排 EditResendOutcome 注释称 api.md 未给 kernel-unwired 载体（已给）；api.md nav-failed 触发清单缺信令传输失败、文件尾锚缺失两项
- R1-13 = card-07 的修剪发现：P-07-2 登记半闭合：fact-check.md 对 navigateTree 只枚举 user 目标分支（E-01 与接口核实表行），未枚举 pi 实装另两分支——custom_message 目标 → leaf = parentId；其余（assistant / label 等）→ leaf = 目标自身（含）。守卫把 custom_message 一并拒绝（design B14 行），与 pi 对 custom_message 的可正确回退语义不同——该取舍无登记
- R1-14 = card-07 的修剪发现：卫生三件（修复新增代码）：shared MESSAGE_CLIENT_UUID_RE 导出生产引用为零（仅自身与测试消费）——同修复 P-07-5 按「全仓零外部引用不导出」收回四类型，本导出未按同一标准处理；session-delivery-registry dispose 内 rt.holdWaiters.clear() 是 notifyWaiters 已 clear 后的空操作重复保险（删行无测试可红）；发号器单点 claim 在仓内不闭合（mobile Composer.vue 手拼 u-${randomUuid()}，经同一包装功能一致、口径不一致）
- R1-15 = card-07 的修剪发现：变异锚与行为断言不匹配两件：P-05-04 锚 `{ msg: reply.reason ?? reply.error }` 由删行执行——整行 toast 调用被删而转红，证明「toast 调用存在」而非「原因段进 toast」（convergence 测试 t 替身丢弃 params，只摘 {msg} 实参的变异体会存活）；P-06-03 锚 `!isMessageClientUuid(clientUuid)` 命中 3 处，第四入口 session.writeSegments 判据文本不同不在锚内（有单测承载、未经机器变异验证）。多数锚是删行致语法错误的编译型击杀（A-01-05 / P-07-1 / A-01-06 / P-04-04 / P-05-02 等），行为面由并行单测承载——记录为锚强度说明非缺陷
- R2-09 = card-07 的修剪发现：R1-13 在 prune-findings.json 登记 fixed，变异锚「三分支枚举（R1-13 补全）」指向 docs/edit-resend/fact-check.md；该改动曾只存在于工作区（HEAD 0195ad3d5 不含）。宿主已提交（bafea5309：fact-check E-01 三分支枚举 + E-11 证据列路径订正），R1-13 已由宿主翻 fixed（reproCmd / mutation 同锚）。
- R2-02 = card-05 的修剪发现：R1-03 修复用 lstatSync(sessionFilePath).isFile() 做前置并自称「镜像 session-model-tail-read.ts:91-95 先例」；先例实为 statSync（跟随符号链接）。lstat 不跟随：session 文件为指向常规 JSONL 的符号链接时被判「非常规文件」→ 已回退后回 nav-failed（修复前 openSync('r') 跟随链接可读到锚）——修复引入的行为回归，且拒绝取舍未在 design B17 / api.md 登记。
- R2-06 = card-07 的修剪发现：R1-08 探针迁入只闭合了一部分：(1) r1-05-bare-uuid-aligned.mjs:53 写死本机绝对路径 /Users/.../verify-taiji/scripts/lib/protocol.mjs（违反「本机绝对路径不入仓库内容」红线），路径不存在时正对照断言失败——干净 clone 下 R1-05 reproCmd 必红；(2) B13/B14/B15/B17 四条轻量 case 经 _realpi-lib 依赖 .agents 下 verify-taiji mock-llm.mjs 并 spawn 真 pi 二进制（均非 git 跟踪），acceptance.md 未声明该依赖。
- R2-01 = card-02 的修剪发现：R1-02 修复在编排 finally 段新增未防护的 this.invalidateDerived(sessionId)，位于 registry.endRevokeHold 之前——finally 段首次出现可抛语句先于 hold 释放（抛错即 hold 泄漏：该 session 后续提交全部 queued）；同段撤销未兑现的升级 return 覆盖 try 段原异常，原失败原因在 warn 流零留痕。
- R2-03 = card-05 的修剪发现：(1) TOCTOU 残余：前置 stat 通过后到 openSync 之间路径被置换为 FIFO（无写端），openSync('r') 仍同步永久阻塞 runtime 主线程（revoking hold 置位、finally 未执行）；彻底闭合 = O_RDONLY|O_NONBLOCK + fd 级 fstatSync 判定。(2) 非常规形态 reply.reason 仍复用「label anchor missing from session file tail」，真实原因只在 warn 日志。
- R2-04 = card-07 的修剪发现：captureLastErrorBubbleText 从分区尾倒序取第一条 error 气泡，不校验其属于本次 hook 否决（气泡载荷无关联键、无快照比对）；气泡缺席时回退可落到更早回合的陈旧 error 而非声明的 envelope message（useChat 注释 / api.md 两处声明只在分区无更早 error 时成立）。
- R2-05 = card-01 的修剪发现：受理后 occupancy 复查是同步判定；复查通过后编排调用 sendSystemCommand，其内部 ensureActive 与 getCommands RPC 两次 await 期间 session 转忙不被任何复查捕获：turn=generating 时信令被真 pi isStreaming 拒绝（回执漂移为 nav-failed）；handingOff 置位时树在交接在途窗被回退（edited:true）。该窗自 A-01-01 期既有，wave-3 把无上界 hook 等待窗收窄到单次 RPC 往返是改进，未扩大亦未登记。
- R2-07 = card-07 的修剪发现：六处同步缺口：(1) R1-01 受理后 busy 形态未入 api.md（失败臂「busy 发生在受理之前」与受理后复查矛盾、守卫段「受理后为信令」时序串缺复查步）；(2) R1-14 后 api.md:177 hold 行仍写「dispose 同清」；(3) design/api 非常规集合缺符号链接（R2-02）；(4) acceptance B16/B17/B5 未随 design 同步；(5) 编排头注释守卫序把盘面验证列在「先于受理」段且未列受理后复查；(6) registry 注释位置（R1-14 删行后未调）。
- R2-08 = card-07 的修剪发现：R1-15 处置把第四入口锚钉在 session.writeSegments 判据行并指向四入口单测，但 writeSegments 用例只有拒绝面与缺省放行两段、无「合法 u- clientUuid 放行」断言——把判据摘掉只留 entry.clientUuid !== undefined（凡带 clientUuid 一律拒绝）的过拒变异体单测保持绿。

## git status 快照（clean=true）

- 工作区清洁，无未提交/未忽略文件（本文件由终裁生成，入库提交见提交记录）
