---
name: provider-live-sync-ext-config
description: "使用或排查 @zhushanwen/pi-provider 的 live-sync 子系统（恒开；运行中 pi 的模型快照同步 + provider 实例注册桥）时加载。说明它为何存在（pi 快照冻结在 spawn 时刻）、两条刷新通道（① 会话加载 session_start 自动同步一次；② 模型切换失败后宿主经内部命令 __taiji_refresh_models__ 按需触发一次，handler await 刷新完成后宿主才重试切换）、零网络保证、models.json 缺失护栏、错误可见性（getError 全文）、日志与排障、没有周期轮询与可配置项的原因。触发词：provider 不刷新、新加模型切不过去、Model not found、模型快照、provider-live-sync、配置变更不生效、refresh 模型、扩展刷新、provider 实例、registerProvider、ENGINE_MODEL_MISSING、__taiji_refresh_models__。"
---

# provider-live-sync 扩展说明

## 它解决什么

pi 的可用模型集合在**进程启动时**冻结：`set_model` 从内存快照 `getAvailableSnapshot()` 解析，
pi 自身没有文件 watcher、也没有 refresh RPC。因此「会话开着 → 在设置页新增 provider / 模型 / 凭据
→ 直接切到新模型」会失败，报 `Model not found`（缺凭据与缺模型是同一句文案），只能重开会话。

本扩展把「配置变更 → 引擎重读」变成常态路径，分两条通道，**共用同一条同步链**
（`syncModelSnapshot`：models.json 护栏 → 零网络刷新）：

- **① 会话加载时（`session_start`）**：调一次 pi 自己的
  `ctx.modelRegistry.refresh({ allowNetwork: false })`。`ModelRuntime.refresh()` 首行重读磁盘配置并
  重组 provider，因此新增 / 删除 provider、模型、凭据都在会话加载时生效。
- **② 模型切换失败后按需触发（内部命令 `__taiji_refresh_models__`）**：宿主 runtime 在
  `set_model` 返回 `Model not found`（且模型确实在 taiji 注册表里）时发这条命令，收到完成回执后
  重试一次切换。**不需要重开会话**——这是「会话开着新增模型 → 直接切」能用的原因。
  handler **`await` 刷新结束**（不是 fire-and-forget）：pi 的 `prompt` RPC 回执在扩展命令 handler
  返回之后才发出，所以宿主侧「命令已送达」意味着刷新已落定（先后序确定；handler 内部失败由
  扩展自身 try/catch 收容、仅落扩展日志与 pi extension error 事件，不改变回执——重试切换
  即事后校验），全程无定时器/轮询/超时。

**没有周期轮询、没有文件 watcher、没有可配置周期**：周期化监视存储模拟实时属仓规禁止形态
（活状态走订阅推送，存储只做恢复源；ADR-0122）；原 2 秒内容比对轮询已整体退役。

第二个职责是 **provider 实例注册桥**：taiji 的实例定义（`<数据目录>/provider-instances.json`）经工厂期
`pi.registerProvider` 注入 pi（同 id 首实例只覆写凭据/展示名，模型集仍由 pi 自身的「内置 ⊕ pi.dev ⊕ models.json」
提供；后缀实例显式携带内置模型清单 + `refreshModels` 钩子跟随），session_start 对账重读文件做增量注册/撤销。

> [HISTORICAL] 本扩展曾有第三个职责「目录投喂（catalog overlay）」——把 taiji 目录缓存经 `registerProvider`
> 注入 pi 注册表补投 upstream 新模型。该职责已删除（2026-12-13）：pi 自身 `withRemoteCatalog` 已合并 pi.dev 目录
> （RPC 启动后台刷新 + `models-store.json` 落盘），补投是重复实现；而 extension 层是映射替换语义，注入会把
> 用户在 `models.json` 给同一内置 provider 手写的自定义模型整体挤出，刷新也救不回来。

## 无配置项（有意）

本扩展**没有任何可配置项**：没有开关、没有阈值、没有排除列表、**没有周期**。触发点只有两个——
会话加载（`session_start`：实例注册对账 + 刷新链）与宿主按需请求（内部命令：只跑刷新链）。
每多一个可配置项都会扩大「配置错了就不生效」的故障面；而「有变化就刷一次」的判定权本来就属于 pi
（本扩展不解析 `models.json` 内容，只交 `ctx.modelRegistry.refresh()`），没有需要用户裁决的参数。

## 实例文件字段表（`<数据目录>/provider-instances.json`）

本扩展仍无自有配置项；排障动作常落到这张**由 runtime 唯一写入**的实例文件上（本桥只读）。
文件形态 `{ "version": 1, "instances": [...] }`：`version` 恒写 1、读侧不解读；`instances` 顺序即设置页呈现序。
字段语义 SSOT 在 `docs/provider-instances/api.md`「存储」节，下表是本桥读侧的消费口径——两侧判定一致，改一侧必须同步另一侧。

| 字段 | 必填 | 缺省 / 默认 | 读侧拒收形态 |
|---|---|---|---|
| `id` | 是 | — | 非空字符串之外（含空串 / 非 string）与含控制字符（U+0000–U+001F、U+007F）一律**整文件损坏**，保留字 `aggregation` 与重复 id 同样判损坏。首实例可 = base id；后缀形态由 runtime 创建时按占用规则生成 `baseId-<n>`（手改的其它后缀形态读侧不拦，仅展示名派生回落整 id） |
| `instanceOf` | 是 | — | 非空字符串之外 / 含控制字符 = **整文件损坏**；语义上必须是编译期快照成员（pi 内置目录 ∪ taijiExtra 模板）——**两者都不是 = 该实例跳过**（`instance skipped`，warn），不牵连其余实例；不允许指向另一实例 id |
| `name` | 否 | 派生展示名：同 id 实例 = base 模板名；后缀实例 = `<base 模板名>-<序号>`（别名空白或等于模板名时同走派生） | 出现但非 string（`null` 不算缺省）= **整文件损坏** |
| `apiKey` | 否 | 无（缺凭据照常注册，由 pi 在 compose 期呈现错误，不炸注册） | 非 string = **整文件损坏**；`!` 前缀（pi 的 command 形态凭据）**该实例跳过**并记 error——pi 解析该值会真的执行 shell 命令；`$ENV` 模板原样透传由 pi 展开（变量名由 runtime spawn pi 时按引用名放行）；空白串不构成凭据（写侧 create 拒，update 传空白串 = 删键） |
| `models` | 否 | 继承 base：同 id 实例 = pi 真继承「内置 ⊕ pi.dev ⊕ models.json」；后缀实例 = 内置快照显式携带（挂 `refreshModels` 钩子）；附加段 = 模板 ⊕ 远程元数据 | 存在且非空数组 = **整表覆盖**该实例模型集（不挂钩子）；空数组 / 非数组视同缺省走继承；任一条目缺非空字符串 `id` = **该实例跳过**（warn）；条目 `id` 不在 base 定义集 = 该条丢弃 + warn，全部丢弃 / 只剩操作模型视同缺省 |
| `enabled` | 否 | `true` | 出现但非 boolean = **整文件损坏**；`false` = 注册层过滤（不注册进 pi，定义与凭据保留） |

- `models` 条目是模型选择（`id` / `enabled`）+ 非端点字段覆盖，折叠到 base 定义的完整模型上（`api` / `baseUrl` 等必填随之成立）；条目上的 `baseUrl` 随存量端点键剥除。
- 存量端点字段 `baseUrl` / `headers` / `authHeader`：读侧已知但忽略（不判损坏、不进注册入参），下次实例重写时剥除。端点属 provider 定义层（pi 内置端点或 taijiExtra 模板值），实例不携带端点覆盖。
- 未知字段一律忽略（宽容读），不构成损坏：文件里有、pi 侧不认的键既不会生效也不会让实例消失。
- 生效时机 = 下一次 `session_start` 对账：本桥重读文件做差集（新增 → 注册；删除 / `enabled:false` → 撤销；注册面字段变化 → 撤销 + 重灌），改完文件重新加载会话即生效，**无需重装扩展**。文件整体损坏 / 不可读时本次不注册并在对账时撤销旧注册，原位修好即由对账重建。

两档拒收的差别：**整文件损坏** = 一条都不注册（设置页同时经 runtime 的 `instancesCorrupted` 提示原位修复，不隔离不清空——文件含明文凭据）；**该实例跳过** = 单条隔离，其余实例与 base 行照常。

## 语义要点（排障时先看这张表）

| 观察到的情况 | 行为 | 为什么 |
|---|---|---|
| 宿主发来刷新命令（切换失败后） | 与 `session_start` 共用同一条刷新链（护栏 → 刷新），实例注册对账只在 `session_start`；handler 等刷新结束才返回 | 两条通道若各写一份，护栏/顺序迟早漂移 |
| 刷新命令未注册（扩展被禁用） | 宿主收到 `extension-missing`，**不重试**切换，按原错误提示用户 | 重试必然同样失败，只把等待时间翻倍 |
| `models.json` **不存在**（catalog-only 安装的常态） | **跳过刷新** | refresh 会以「无 override 的空配置」重建可用集合 = 把一次坏写放大成自定义 provider 的真正丢失；此类安装 spawn 快照本就无自定义 provider，跳过无损失 |
| `models.json` 读失败（权限等非 ENOENT） | 按存在处理，刷新照常 | 刷新无害；不因一次探针失败关停同步能力 |
| `models.json` 曾存在、现在缺失（被隔离 / 外部删除） | 每次同步都跳过刷新（护栏按**当前不存在**判定，无需记录历史） | 同上：配置源缺失窗口内绝不 refresh，引擎保留最后一份好快照 |
| 刷新抛错 | 记 ERROR 日志，同步链不抛给调用方（session_start 与按需命令两通道均 try/catch 收容） | 会话加载不被阻断；按需通道回执不变（'sent' = handler 已返回），失败经 `host-triggered refresh failed` 日志可查，宿主重试切换即事后校验 |
| 引擎拒绝配置 | 读 `getError()` 全文记 ERROR（唯一有效判据） | 该退化形态下 `refresh().errors` 为空、`aborted` 为假 |

**零网络**：`allowNetwork: false` 让 pi 只跑本地恢复相位，在任何凭据解析 / 入网前返回。

## 日志与排障

日志走 `@zhushanwen/pi-ext-kit/logger`（前缀 `[provider-live-sync]`，不写 pi 不捕获的 stderr）：

- **warn / error 行** → session JSONL 的 `provider-live-sync:log` custom entry（持久化、
  不进 LLM 上下文，重开会话可 grep）+ `TAIJI_AGENT_DEBUG=1` / `TAIJI_AGENT_EXT_LOG=1` 时落
  `<agentDir>/logs/provider-live-sync-YYYY-MM-DD.log`；
- **debug 行**（变更检测与实例注册的正常观察）→ 仅上述文件日志（裸 pi 默认 no-op；taiji 托管环境
  runtime 恒注入 `TAIJI_AGENT_EXT_LOG=1`，INFO 级落盘）。

| 日志 | 级别 | 含义 |
|---|---|---|
| `session start → refreshing model snapshot (local, no network)` | debug | 会话加载通道执行了零网络刷新 |
| `host-triggered refresh → refreshing model snapshot (local, no network)` | debug | 宿主切换失败后按需通道执行了零网络刷新 |
| `host-triggered refresh failed: <错误>` | error | 按需刷新链内部抛错：已收容不冒泡（pi 对 handler 抛错仍回执，扩展侧不吞则失败无痕），宿主回执不变、重试切换即事后校验 |
| `<trigger> → refresh skipped: models.json absent …` | debug | 护栏命中：配置源缺失，本次不刷新（引擎保留 spawn 期快照） |
| `model config rejected by the engine: <pi 原文>` | error | pi 拒绝了配置（含解析失败与 schema 非法的字段路径）。来源不限——`models.json`、`auth.json` 与实例注册集都可能被拒，归因看 `getError()` 原文里的字段路径。**这是坏配置的唯一机器证据**——该形态下 `refresh()` 返回的 `errors` 为空，只有 `getError()` 有内容 |
| `refresh finished with errors (aborted=…, providers=N)` | error | 通用加固记录（网络 / 凭据 / 取消类；**不是**坏配置判据） |
| `instance skipped: <id> — <原因>` | warn / error | 实例定义被守卫拒绝（凭据形态非法 / `instanceOf` 无模型源 / override 条目缺 id）：该实例不注册，pi 侧保持内置行为；按 provider id 修 `<数据目录>/provider-instances.json`，下一次 session_start 对账重试 |
| `registerProvider failed for instance <id>: <pi 原文>` | error | pi 对注册入参的结构校验失败：该实例保持 pi 内置行为，不阻断其他实例注入；按日志里的 provider id 修 `<数据目录>/provider-instances.json`（条目保留在文件里），下一次 session_start 对账重试注册（重新加载会话同样重试） |

常见问题：

- **切换新加的模型仍报 `Model not found`**：先确认模型定义确实写进了该会话所用的目录
  （`PI_CODING_AGENT_DIR` / taiji 数据目录）。写对了仍失败时，看 session JSONL 里有没有
  `model config rejected by the engine`（那是 pi 的原话，含字段路径）——有就按字段路径修配置；
  没有则看宿主 runtime 日志的 `switchModel self-heal` 三行（它记录是否发了刷新、通道是否可用、
  重试结果）。
- **日志出现 `Invalid models.json schema: - <字段路径>`**：配置文件里有 pi 不接受的内容
  （如模型缺 `id`、`baseUrl` 为空串）。按字段路径修正后保存，下一次模型切换（宿主会按需刷新）
  或重新加载会话即恢复。
- **模型列表里少了某个实例 provider**：看 session JSONL 里的实例日志——`instance skipped: <id> — <原因>`
  表示实例定义被守卫拒绝（凭据形态非法 / `instanceOf` 无模型源 / override 条目缺 id），
  `registerProvider failed for instance <id>: ...` 表示 pi 对注册入参的结构校验失败。两种情况都只是
  该实例不注册（pi 侧保持内置行为、不阻断其他实例），按日志里的 provider id 修
  `<数据目录>/provider-instances.json`（字段 / 默认值 / 拒收形态见上「实例文件字段表」），下一次 session_start 的对账重试注册（重新加载会话同样重试）。
  文件整体损坏 / 不可读时日志为 `provider-instances file corrupt|unreadable ...`，本次不注册并在对账时
  撤销旧注册，修好文件后下一次对账重建。

pi 行为锚点（刷新链语义 / 注册表组合 / R1 门）登记于 `docs/pi-semantics.json`（PS-82 / PS-88 / PS-116 / PS-49 / PS-71）。
