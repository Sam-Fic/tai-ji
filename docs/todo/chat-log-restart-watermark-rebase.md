# 跨 runtime 重启的消费方折叠水位改基缺口（chat-log T-f 登记，未修）

状态：未修（2026-11-30 登记，chat-log T-f 真机排障副产物——T2 形态 ① 通过不依赖本项；修法需先定契约，见下）

## 现象

runtime 进程被杀后经手动重试换代（新进程）：renderer 的 chat 折叠状态（`foldStates` 的 `watermark` / `appliedSeq` / `epoch`）是**旧进程 seq 空间**的值，而新进程的 bus seqCounter 从 0 起、日志种子段 seq 从 1 起。若 renderer 的 `session.history`（connected 边沿 refreshHistory）早于新进程 reattach 的种子完成（常态：重连 RPC 数百毫秒 vs reattach 含 spawn 约 1-2s），该请求落 **epoch 0 文件直读**分支——`applySnapshotTo` 对 epoch 0 快照不推进 W（规则①），于是 `st.watermark` 保持陈旧高水位；随后新回合的记录（seq 1..N）被 `applyRecord` 的 no-op 门 `seq <= st.watermark` 整体丢弃 = 重启后新对话不上屏（投影停在文件直读内容）。

同进程内的 pi 崩溃恢复不受影响：`clearSession` 登记 seq 高水位、`getOrCreateSession` 继承（`message-bus.ts:1002-1022`），seq 空间延续，种子段与 live 记录的 seq 都高于旧 W。

## 根因

`message.epoch` 记录帧的消费侧处理（`packages/core/src/domain/chat/store.ts` applyRecord 的 epoch 分支）只改 `epoch` / 清记录缓冲 / 复位 turnInFlight，**不改水位**——同进程翻转型态下 seq 空间单调延续，无需改基；跨进程换代形态下 seq 空间归零，水位必须改基。ADR-0210「epoch 翻转不清消费方投影」的取舍（主动清会在 lazy restore 路径闪空聊天）只覆盖投影，未覆盖水位。

## 候选方向（未裁决）

1. epoch 帧处理把 `st.watermark` / `st.appliedSeq` 一并改基（置 0）——对同进程翻转亦安全（新 epoch 记录 seq > 旧 W，live 记录照常应用；新快照到达后重新建立水位），但改的是 S1/S3 探针覆盖的公共路径，需回归；
2. 消费侧在 epoch 帧后主动拉一次 history（新纪元快照）再收敛——多一次 RPC，需挂重试/时机（ADR-0190 禁时间性重试，只能挂 connected 边沿 / epoch 帧到达边沿）；
3. runtime 侧对跨进程换代补推一次快照广播（reattach 种子完成后）——新推送帧，协议面扩大。

## 重审触发条件

1. 用户报告「runtime 重启后发消息不上屏」
2. 折叠水位改基纳入其它改造（S1/S3 探针重写 / epoch 帧契约修订）

## 手动恢复（缺口存续期间）

重启后切到别的 session 再切回（切入链的 history 拉取落到已种子的日志 → 新 epoch 快照整体替换，水位重建）。

## 权威登记

docs/chat-log/t1-rootcause.md §4 F8（同批修复的配套说明）；ADR-0211 关键取舍（新进程翻转写 epoch 2 一节）。
