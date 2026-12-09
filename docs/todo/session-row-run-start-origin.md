# mobile 壳会话行运行起点读数虚高窗口（根治需 runtime 提供回合起点时刻）

状态：已知窗口，登记接受（显示误差不构成状态错误）；根治待 tech-design 立项——runtime 在 session.list / config.sessions 帧提供回合起点时刻。登记于 2026-12-07（P2-E 附带措辞如实化）。

## 现状

SessionRow 时间列「运行 MM:SS」的起点 = 模块级分区 `runningStarts`（`packages/mobile-renderer/src/components/SessionRow.vue` 普通 `<script>` 段；登记表 `docs/architecture/data-source-registry.md` #116）：本端首次观察到 running 的本地时刻，上升沿写（无条目才写）/ 下降沿删 / 会话删除级联清理。

已知窗口：行卸载期间「停止又重启」的会话残留旧起点——观察者（挂载行）只在行挂载期间在场，窗口内的下降沿不可观察。收敛语义（如实登记，2026-12-07 措辞修正——原注释「重启后下一上升沿修正」与实现不符）：**起点残留持续到下一个被挂载行观察到的下降沿才收敛**（`observeRunStart` 有条目即复用旧值，上升沿不修正）；删除会话走级联清理。读数虚高是显示误差，不构成状态错误。

## 为什么没有就地修

- `turnObservationOf`（#115 回合观察分区读口）不能作替代源：其分区随 ChatScreen 卸载移除（`useTurnObservation` 的 `onBeforeUnmount` 挂点①），而会话列表页在场时 ChatScreen 恰好未挂载——替代源在需要它的界面态下恒空。
- 本地无法推导「回合真实起点」：起点只能来自 runtime 侧事实，或接受本端观察时刻口径（现状，P2-11 裁决）。

## 根治方向（需 tech-design 立项，非就地修复）

runtime 在 session.list / config.sessions 帧提供回合起点时刻（字段化事实，替代前端观察时刻）。前置约束：runtime 无便宜事实源——

- `config.sessions` 为 subagent 清单，不承载主会话回合计时；
- history-index sidecar（turn 边界索引）不保证落盘（仅在完整构建/重建后落盘），不能当权威读数源。

立项时需裁决：帧字段加入的协议位（session.list vs config.sessions）、pi 侧起点语义（最新 turn 的 message_start 时刻 vs 本端受理时刻）、与 #116 分区的退役顺序（字段到位后前端分区整体删除，不留双源）。
