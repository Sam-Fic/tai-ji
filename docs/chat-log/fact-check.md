# 事实核查文档

## 环境盘点

| 项 | 内容 | 依据 |
|---|---|---|
| 测试入口 | shared / core / ui 从子包运行 vitest；runtime 使用仓内 vitest runner。任务配置的四段 testCommand 已由 trunk、leaf、prune 与 finish 全量执行。 | packages/shared/package.json |
| 类型检查入口 | shared / core / runtime 使用 TypeScript 编译器；ui 与 mobile-renderer 使用 Vue 类型检查。 | packages/runtime/package.json |
| 真机验证入口 | 真实 Electron 实例、faux LLM、CDP 驱动；证据为 verdict、report、summary 三件套。 | docs/chat-log/acceptance.md |
| 登记清单 | 新 e2e / probe / harness 须登记影响面映射；新增数据源须登记数据源台账；新增架构约束须先登记约束表。 | docs/testing/e2e-map.json |

## 核查方法

- 外部依赖语义以本仓实装 node_modules 编译产物为准，不靠网络搜索。
- 源码断言同时检查真实调用形态与字符串/注释误报；静态扫描不能替代真机断言。
- 每个负面结论配一个正对照，证明观测通道确实能红。
- 运行证据由 tree-plant 的 finish 写入入库交付证明；本文件只保留可复现的仓库内依据。

## 论据三分类表

| 编号 | 论据 | 分类 | 证据 | 说明 |
|---|---|---|---|---|
| L01 | 非 transient 帧进入有序 seq 空间，delta 不占记录 seq。 | 事实 | packages/runtime/src/services/message-bus/message-bus.ts:505 | 与订阅快照和记录回放使用同一序号空间。 |
| L02 | pi 先发 message_end，再分配并持久化 entry id。 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:734 | 事件瞬间不能依赖 entry id。 |
| L03 | 首个 user / assistant 消息前只缓冲，首次排他创建并写全量。 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:794 | 首次 flush 前不得由外部代码触碰会话文件。 |
| L04 | RPC 只发 message_update 包装的 delta。 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:265 | 不存在同内容独立 text_delta 双发。 |

## 外部接口核实表

| 接口 | 依据 | case |
|---|---|---|
| session.history 快照扩展 | packages/runtime/src/transport/session-message-handler.ts:971 | T1, T2, R3, S1 |
| message.delta_batch | packages/runtime/src/services/message-bus/delta-batch-coalescer.ts:260 | P1, P2, P4 |
| body.subscribe | packages/runtime/src/transport/session-message-handler.ts:1050 | P4 |
| notice.append | packages/runtime/src/transport/session-message-handler.ts:1400 | R3 |

## 关键事实

| 事实 | 结论 | 入库依据 |
|---|---|---|
| 消息序号 | 非 transient 帧进入有序 seq 空间；delta 不占记录 seq。 | packages/runtime/src/services/message-bus/message-bus.ts |
| 订阅快照 | 订阅回复同时携带快照、最后水位与 gap；gap 由请求水位和环形缓冲区最旧序号比较得出。 | packages/runtime/src/transport/session-message-handler.ts |
| pi 消息边界 | pi 先发 message_end，再分配并持久化 entry id；因此事件瞬间不能依赖 entry id。 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js |
| turn 边界 | 扩展边界事件可携带 entry id 与 outcome；RPC 公共事件只保证较窄字段。 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js |
| custom entry | appendEntry 走 appendCustomEntry，随后发 entry_appended，事件含完整 entry。 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js |
| 用户身份 | input 钩子提取 clientUuid，message_end 钩子写入消息体身份字段；旧 custom entry 身份通道已退役。 | extensions/taiji/host-internals/src/msg-id-mapper.ts |
| reducer | custom / label / usage / context_edit 与未建模类型显式 no-op；消息与工具结果按 role 分派。 | packages/core/src/domain/chat/apply-entry.ts |
| provider 时间戳 | 主流 provider 的 start 与 done 复用同一消息对象；faux 的 abort 路径会重建时间戳，不能把 timestamp 当唯一身份。 | node_modules/@earendil-works/pi-ai/dist/providers/faux.js |
| faux 形态 | faux 可构造 error / exhausted / abort 等边界，但不产 responseId，覆盖不到真实 provider 的全部身份形态。 | packages/runtime/src/__tests__/fixtures/faux-llm-ext.ts |
| runtime 复用 | runtime 已复用 core 的 entry 折叠实现；live 记录分派是本任务新增部分。 | packages/runtime/src/infra/pi/message-converter.ts |
| 持久化事件 | thinking level、session info、compaction 有公共事件；model / label 变更没有一一对应的公共事件。 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js |
| delta 通道 | RPC 只发 message_update 包装的 text / thinking / toolcall delta，不存在同内容的独立 text_delta 双发。 | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js |
| seq 重建 | 同进程清理继承高水位；runtime 重启后消费方重置基线以适配新 seq 空间。 | packages/core/src/coordination/subscription-state.ts |
| LRU | 会话淘汰发 unsubscribe；重进通过 history 拉取并 reconcile。 | packages/core/src/domain/chat/useChat.ts |
| 撤回刷新 | 撤回成功后重新拉 history，并在 reconcileHistory 汇合。 | packages/core/src/domain/chat/useChat.ts |
| 撤回信令 | host-internals 注册内部导航命令，调用 pi navigateTree 完成树回退。 | extensions/taiji/host-internals/src/host-commands.ts |
| 活跃路径 | 文件腿以文件末条 entry 为 leaf，沿 parentId 回溯后保持文件序过滤。 | packages/runtime/src/infra/pi/session-entry-mapper.ts |
| RPC 历史腿 | get_entries 返回 entries 与 leafId；重建历史时可按 leafId 裁剪活跃路径。 | packages/runtime/src/infra/pi/entry-tree-builder.ts |
| btw 历史 | btw 线历史是注册表取线文件后文件直读，不负责拉起 pi 进程。 | packages/runtime/src/services/session/history-reader.ts |
| mobile 重连 | connected 边沿触发历史刷新；桌面壳经辅助刷新注册表接入。 | packages/mobile-renderer/src/App.vue |
| btw 回放 | renderer 通过 session.history 拉取线会话快照并 hydrate。 | packages/renderer/src/stores/btw-replay.ts |
| pi 首 flush | 首个 user / assistant 消息前只缓冲；首次以排他创建写全量，之后逐 entry append。 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js |
| get_entries | 先取全量 entries，再按 since 定位并切片。 | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js |
| 渲染采样 | 现有采样器可采 DOM、计算样式与截图；长任务和合成层指标由性能对比剧本单独采集。 | scripts/render-sampling/lib.mjs |
| 分区提交 | Proxy 包裹 shallowRef 可观察批量 delta 的分区 ref 赋值次数；P2 探针实测一批 50 条只赋值一次。 | packages/core/src/domain/chat/mutations.ts |

## 验收环境边界

- faux 是零 token 验收环境，不证明真实 provider 的到达节奏与全部身份字段。
- 真机断连用例驱动产品自身的重连路径，不等价于真实网卡分区。
- 文件读取次数由运行时诊断记录与日志快照证据反证，不做系统调用级取证。
- 上述边界均已写入各 case 的 notProvable，不把间接证据当直接证明。

## 编号对照

| 编号 | 含义 |
|---|---|
| P1 / P2 / P4 | 性能对比、批偏移、thinking 按需拉取验收 case。 |
| R1 / R2 / R3 | 记录完备、记录重放、可显示内容重同步验收 case。 |
| S1 / S2 / S3 / S4 / S5 | 静态约束、源码扫描与安全边界验收 case。 |
| D2 / D3 / D4-3 | 设计阶段的事实核查、探针与第三轮深评修复编号。 |
