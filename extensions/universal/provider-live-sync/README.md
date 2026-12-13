# @zhushanwen/pi-provider-live-sync

让运行中的 pi 进程看到 provider / 模型 / 凭据的最新配置：会话加载时自动同步一次，模型切换失败时由宿主机按需再触发一次（**不需要重开会话**）。

## 解决的问题

pi 的可用模型集合在**进程启动时**冻结：`set_model` 从内存快照 `getAvailableSnapshot()` 解析，
而 pi 自身没有文件 watcher、也没有 refresh RPC。于是「设置页新增 provider/模型/凭据 →
切换到新模型」会失败并报 `Model not found`（缺凭据与缺模型是同一句文案）。

## 机制

**两条刷新通道共用同一条同步链**（`syncModelSnapshot`：models.json 护栏 → 零网络刷新）：

- **① 会话加载时（`session_start`）**：执行一次 `ctx.modelRegistry.refresh({ allowNetwork: false })`：
  pi 的 `ModelRuntime.refresh()` 首行重读磁盘配置（`<agentDir>/models.json` 与
  `<agentDir>/auth.json`，`getAgentDir()` 解析、尊重 `PI_CODING_AGENT_DIR`）并重组 provider，
  `allowNetwork:false` 保证**零网络请求**（本地恢复相位，凭据解析/入网前返回）；
- **models.json 缺失（ENOENT）时跳过刷新**：refresh 会以「无 override 的空配置」重建可用
  集合，配置源缺失窗口内刷新会把坏写放大成自定义 provider 的真正丢失；catalog-only 安装
  （models.json 从未存在）spawn 快照本就无自定义 provider，跳过无损失；
- 刷新后读 `ctx.modelRegistry.getError()`：非空即原样落 ERROR 日志（模型配置被引擎拒绝的
  唯一有效判据——该退化形态下 `refresh().errors` 为空）；
  `<数据目录>/provider-catalog-overlay.json` 经 `pi.registerProvider` 注入 pi 注册表。删除依据（pi 1.8.0 真实二进制 A/B）：
  pi 自身的内置 provider 已由 `withRemoteCatalog` 合并 pi.dev 目录（RPC 启动后台刷新 + `models-store.json` 落盘），
  补投是重复实现；而 pi 的 extension 层是**映射替换**语义（`applyExtension` 走 `config.models.map`，注入集即最终可见集合），
  注入会把用户在 `models.json` 给同一内置 provider 手写的自定义模型整体挤出，且刷新重读 `models.json` 后仍被替换
  （运行中会话切新模型持续报 `Model not found`）。目录缓存仍由 runtime 维护，只服务设置页展示。
- taiji 托管环境另有 **provider 实例注册桥**职责：`<数据目录>/provider-instances.json` 的实例定义经工厂期
  `pi.registerProvider` 注入（同 id 首实例覆写凭据、后缀实例显式携带内置模型清单），session_start 对账重读文件做增量对齐。
  原生 pi 用户（无 `TAIJI_AGENT_DATA_DIR`）整条不挂（pass-through）。
- **② 模型切换失败时按需触发（内部命令 `__taiji_refresh_models__`）**：宿主 runtime 在
  `set_model` 返回 `Model not found` 且模型确实在 taiji 注册表里时，先发这条内部命令并等它
  完成，再重试一次切换。命令 handler **`await` 刷新结束**（不是 fire-and-forget）——pi 的
  `prompt` RPC 回执在扩展命令 handler 返回后才发出，所以宿主侧「命令已送达」意味着刷新
  已落定（先后序确定；handler 内部失败由扩展自身 try/catch 收容、仅落扩展日志与 pi
  extension error 事件，不改变回执——重试切换即事后校验），全程无定时器、无轮询、无超时。
  命令名与 runtime 侧共用
  `@zhushanwen/extension-protocol` 的 `REFRESH_MODELS_COMMAND` 常量。
- **没有周期轮询、没有文件 watcher、没有可配置周期**：周期化监视存储模拟实时属仓规禁止形态
  （活状态走订阅推送，存储只做恢复源），原 2 秒轮询已整体退役。

## 语义要点（易误解处）

| 情形 | 行为 |
|------|------|
| `models.json` **不存在**（ENOENT，catalog-only 安装的常态） | 跳过刷新（防空配置重建护栏；spawn 快照本就无自定义 provider，无损失） |
| `models.json` 读失败（权限等非 ENOENT） | 按存在处理，刷新照常（刷新无害） |
| 刷新抛错 | 记 ERROR 日志，不阻断会话启动；下次 session_start 重试 |
| 宿主发来刷新命令（切换失败后） | 与 session_start 完全同一条链（含护栏），handler 等刷新结束才返回 |
| 刷新命令未注册（扩展被禁用） | 宿主收到 `extension-missing`，不重试切换（重试必然同样失败），按原错误给用户提示 |
| 目录缓存条目 **fresh** | 注入「内置基线 ⊕ 缓存条目」并集；session_start 刷新生效（工厂期未注册的 provider 由注册对账补注册） |
| 目录缓存条目 **expired / never-seen**（过期、从未见过、缓存缺失） | 不注入；已注入的经 `refreshModels` 钩子撤销、回落 pi 内置基线 |
| 目录缓存**损坏 / 不可读** | 不注入新 provider，已注入的保留当前注入；修复或删除文件（下次目录刷新重写）后下一次 session_start 自动对账重建注入 |

## 安装

作为 taiji 内置扩展随应用打包（`mandatory-extensions.json` 中 tier=infrastructure）。
独立 pi 用户亦可安装：`pi install @zhushanwen/pi-provider-live-sync`。

## 排障

- 日志前缀 `[provider-live-sync]`：`host-triggered refresh → refreshing model snapshot`
  表示宿主切换失败后按需刷新了一次；`host-triggered refresh failed: ...` 表示按需刷新链
  内部抛错（已收容进扩展日志，pi 回执不受影响，宿主重试切换即事后校验）；
  `session start → refreshing model snapshot` 表示会话加载时
  已执行零网络刷新；`models.json absent — refresh skipped` 表示配置源缺失、刷新被护栏跳过
  （引擎保留 spawn 期快照）；`model config rejected by the engine: ...` 表示 pi 拒绝了配置
  （原文含字段路径，来源不限——models.json / auth.json / 实例注册集都可能被拒）。
  缓存损坏/不可读、不注入新 provider（修复或删除该文件后下一次 session_start 自动对账重建注入）；
  不完整或 pi 结构校验失败，等下次设置页目录刷新或按日志里的缓存路径修数据源（缓存重写后
  自动重试注册）。
