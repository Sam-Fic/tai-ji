# 定时任务浮层列表在运行时创建任务后不自举（待裁决）

状态：未修复，待裁决——scheduler-manager 插件 modal 分区树只在 session_start 装配时推送；运行时任务变更只更新托盘 badge / widget 等 global scope 分区，session-scope 的 modal 分区树不重推。在浮层已打开或打开后（非 session_start 装配路径）读取 `scheduler.list` 等分区时列表为空，见 2026-12-17 overlay 重构 T4 真机取证（三种形态实测：先开浮层后创建、创建后开浮层、快捷面板同 viewId 同分区，均读不到新任务）。

## 现状

- 插件（`resources/plugins/scheduler-manager/index.ts`）只在 `session_start` 从盘读任务分片并装配 modal 分区树；运行时经 `schedule` 工具 / `/schedule` 命令变更的任务只更新托盘 badge 与 widget 行，不重推 modal 分区树。
- 因此产品路径「创建任务后打开定时任务浮层」看不到新任务，必须切换会话/resume（触发 session_start 重读）才可见。
- 既有刷新通道（首拉 / 写后重拉 / 切列表 refreshView / 重连快照重放）在 T4 真机中均未恢复列表（session-scope 分区推送缺失）。

## 候选方向（需裁决，勿直接改）

1. **插件侧变更后重推 modal 树**（任务变更回调里按 session scope 重算并下发分区树）。
2. **宿主侧 session-scope 补拉**（浮层激活时按当前 session 重新拉取分区树，不依赖 session_start 单次装配）。
3. **保持现状 + 产品文档说明**（打开浮层前切走再切回）。

倾向：①（单一事实源在插件，变更后即重推，符合数据同步第一原则的「拉为主、推补充」中推送侧补全）。
