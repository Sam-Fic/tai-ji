# 变更集卡与 markdown 链接化依赖 fileChanges live 帧，无历史持久化（未解决）

状态：未解决。变更集卡不随会话重载重建、markdown 变更集链接化对 file_changes 帧到达顺序敏感——同一根因的两个表现：fileChanges 只存在于 runtime `message.file_changes` live 帧（git 状态对账产物），没有持久化事实源，历史重载后消息不带 fileChanges。发现于 mobile-v3 P0 枝 3（diffReview Sheet，2026-12-05 真机验收 T2/T2b）。

## 表现一：变更集卡不随历史重载重建

会话内 R1 轮的变更集卡正常渲染；`chat-back` 回列表再重进（历史重载）后，`change-set-card` 数量为 0——回合折叠后卡片随回合内容卸载，且重载后的消息不带 fileChanges，展开回合也不出卡。影响：重进会话看不到任何变更集卡（含本会话早前的变更），变更集审查只能靠工具详情「查看差异」按文件直达。桌面端同源（同一 Turn/ChangeSetCard 渲染链），桌面历史重载后同样无卡。

## 表现二：markdown 变更集链接化对帧序敏感

正文的文件名链接化（`.md-filepath`）取决于该消息**最后一次渲染时** changeset env 的内容；`file_changes` 帧晚于文本首渲到达时（git 状态对账晚于 turn 收尾，实测多数轮次如此），env 变化不会触发已渲消息重渲，文本保持纯文本。实测同一会话内 R1 轮文本链接化成功（帧先到）、R3/R4 轮文本不链接化（帧后到）；根级变更文件（裸 basename，`localFiles` 白名单）同理。重进会话后因 fileChanges 无持久化，链接化整体不存在。

## 为什么现在不修

- 修复表现一需要 fileChanges 的持久化事实源（pi entry 侧无此数据，需 runtime 侧落盘或从 git 状态重建回放），涉及数据面设计裁决，越 mobile-v3 P0 范围。
- 修复表现二需要 ui ChatView 渲染链增加「env 变化触发已渲消息重渲」的触发面——与增量渲染缓存「引用恒等 env 不重渲」的设计目标（流式性能，R3-1 恒等用例锁定的机制）方向相反，需要渲染链级取舍，桌面同源改动须走桌面零回归评估。

## 重审触发

- 用户裁决变更集卡需要跨重载保留（触发表现一的数据面设计）；
- 或 P1 渲染路径改造（虚拟化 / 窗口化）动到渲染链时顺带评估表现二的重渲触发面；
- 或桌面侧先修（两壳共享 ui 渲染链，桌面修复自动惠及移动端）。

## 证据

- 真机：verify-taiji `mobile-diff-review-sheet`（37 断言 pass，--strict）——⑦ 整卡入口在 R1 卡片 live 窗口内驱动（重进后 cards=0 实测记录于剧本 gotcha）；⑩ 双向如实断言（R1 文本 src/app.ts 链接化在场 + R3/R4 文本不链接化）。
- 数据面：`docs/ARCHITECTURE` 域内 fileChanges 挂 `Message.fileChanges`（仅 assistant、live 帧）；runtime `event-interpreter` 的 file_changes 全量替换帧（`isFullSet=true`）。
