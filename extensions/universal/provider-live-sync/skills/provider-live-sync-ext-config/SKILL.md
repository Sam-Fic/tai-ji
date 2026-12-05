---
name: provider-live-sync-ext-config
description: "使用或排查 @zhushanwen/pi-provider-live-sync（运行中 pi 的模型快照同步 + 目录投喂）时加载。说明它为何存在（pi 快照冻结在 spawn 时刻）、两条刷新通道（① 会话加载 session_start 自动同步一次；② 模型切换失败后宿主经内部命令 __taiji_refresh_models__ 按需触发一次，handler await 刷新完成后宿主才重试切换）、零网络保证、models.json 缺失护栏、目录投喂三态（fresh 注入 / expired·never-seen 不注入 / 损坏·不可读保留注入）、错误可见性（getError 全文）、日志与排障、没有周期轮询与可配置项的原因。触发词：provider 不刷新、新加模型切不过去、Model not found、模型快照、provider-live-sync、配置变更不生效、refresh 模型、扩展刷新、目录投喂、catalog overlay、catalog cache、registerProvider、ENGINE_MODEL_MISSING、__taiji_refresh_models__。"
---

# provider-live-sync 扩展说明

## 它解决什么

pi 的可用模型集合在**进程启动时**冻结：`set_model` 从内存快照 `getAvailableSnapshot()` 解析，
pi 自身没有文件 watcher、也没有 refresh RPC。因此「会话开着 → 在设置页新增 provider / 模型 / 凭据
→ 直接切到新模型」会失败，报 `Model not found`（缺凭据与缺模型是同一句文案），只能重开会话。

本扩展把「配置变更 → 引擎重读」变成常态路径，分两条通道，**共用同一条同步链**
（`syncModelSnapshot`：注册对账 → models.json 护栏 → 零网络刷新）：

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

第二个职责是**目录投喂（catalog overlay）**：taiji 的模型目录缓存
（`<数据目录>/provider-catalog-overlay.json`）经 pi 官方注册点 `pi.registerProvider` 注入注册表，
修的是「上游目录新模型在 pi 执行侧不可见」那类断裂（`set_model` 报 ENGINE_MODEL_MISSING、
spawn `--model` 近似回退等）。注册发生在扩展工厂函数体内；每次同步（两条通道都）先做一次**注册对账**
（对当前 fresh 且尚未注册的 provider 补 `registerProvider`——工厂期因过期 / 缺失 / 损坏未注入的
provider 没有刷新钩子，单靠刷新重建不了注入），再触发同一次零网络刷新，新目录模型随即可见。此职责只在 taiji 托管环境（`TAIJI_AGENT_DATA_DIR` 存在）生效，原生 pi 用户整条
不挂（pass-through）。

## 无配置项（有意）

本扩展**没有任何可配置项**：没有开关、没有阈值、没有排除列表、**没有周期**。两项职责共用同一条
同步链，触发点只有两个——会话加载（`session_start`）与宿主按需请求（内部命令）。每多一个可配置项
都会扩大「配置错了就不生效」的故障面；而「有变化就刷一次」的判定权本来就属于 pi（本扩展不解析
文件内容，只交 `ctx.modelRegistry.refresh()`），没有需要用户裁决的参数。

## 语义要点（排障时先看这张表）

| 观察到的情况 | 行为 | 为什么 |
|---|---|---|
| 宿主发来刷新命令（切换失败后） | 与 `session_start` 完全同一条链（注册对账 → 护栏 → 刷新），handler 等刷新结束才返回 | 两条通道若各写一份，护栏/顺序迟早漂移 |
| 刷新命令未注册（扩展被禁用） | 宿主收到 `extension-missing`，**不重试**切换，按原错误提示用户 | 重试必然同样失败，只把等待时间翻倍 |
| `models.json` **不存在**（catalog-only 安装的常态） | **跳过刷新** | refresh 会以「无 override 的空配置」重建可用集合 = 把一次坏写放大成自定义 provider 的真正丢失；此类安装 spawn 快照本就无自定义 provider，跳过无损失 |
| `models.json` 读失败（权限等非 ENOENT） | 按存在处理，刷新照常 | 刷新无害；不因一次探针失败关停同步能力 |
| `models.json` 曾存在、现在缺失（被隔离 / 外部删除） | 每次同步都跳过刷新（护栏按**当前不存在**判定，无需记录历史） | 同上：配置源缺失窗口内绝不 refresh，引擎保留最后一份好快照 |
| 刷新抛错 | 记 ERROR 日志，同步链不抛给调用方（session_start 与按需命令两通道均 try/catch 收容） | 会话加载不被阻断；按需通道回执不变（'sent' = handler 已返回），失败经 `host-triggered refresh failed` 日志可查，宿主重试切换即事后校验 |
| 引擎拒绝配置 | 读 `getError()` 全文记 ERROR（唯一有效判据） | 该退化形态下 `refresh().errors` 为空、`aborted` 为假 |
| 目录缓存条目 **fresh**（`lastModified` 晚于内置快照时刻） | 注入「内置基线 ⊕ 缓存条目」全量并集；工厂期未注册的 provider 先补注册再刷新 | 新目录模型立即可见；没有刷新钩子的 provider 不会被 pi 的刷新碰到，必须先补注册 |
| 目录缓存条目 **expired / never-seen**（过期、从未见过、缓存缺失） | 不注入；已注入的经 `refreshModels` 钩子回落纯内置基线（撤销注入） | 无权威数据时凭空造模型禁止（过期含远端 404/501 落盘的否定信号） |
| 目录缓存**损坏 / 不可读——工厂期或对账拍** | 不注入新 provider（已注入的按下一行保留）；恢复 = 修复或删除该文件（下次设置页目录刷新会重写），下一次同步的注册对账自动重建注入 | 尚未注册的 provider 没有已注入的集合可保，损坏即按 never-seen 跳过 |
| 目录缓存**损坏 / 不可读——刷新拍** | 钩子返回 undefined → pi 保留当前注入；文件恢复可读后下一次同步自动恢复 | 宁可保留最后一份好快照，不因瞬时读失败清空可见集合 |

**零网络**：`allowNetwork: false` 让 pi 只跑本地恢复相位，在任何凭据解析 / 入网前返回。

## 日志与排障

日志走 `@zhushanwen/pi-extension-logger`（前缀 `[provider-live-sync]`，不写 pi 不捕获的 stderr）：

- **warn / error 行** → session JSONL 的 `provider-live-sync:log` custom entry（持久化、
  不进 LLM 上下文，重开会话可 grep）+ `TAIJI_AGENT_DEBUG=1` / `TAIJI_AGENT_EXT_LOG=1` 时落
  `<agentDir>/logs/provider-live-sync-YYYY-MM-DD.log`；
- **debug 行**（变更检测与目录投喂的正常观察）→ 仅上述文件日志（裸 pi 默认 no-op；taiji 托管环境
  runtime 恒注入 `TAIJI_AGENT_EXT_LOG=1`，INFO 级落盘）。

| 日志 | 级别 | 含义 |
|---|---|---|
| `session start → refreshing model snapshot (local, no network)` | debug | 会话加载通道执行了零网络刷新 |
| `host-triggered refresh → refreshing model snapshot (local, no network)` | debug | 宿主切换失败后按需通道执行了零网络刷新 |
| `host-triggered refresh failed: <错误>` | error | 按需刷新链内部抛错：已收容不冒泡（pi 对 handler 抛错仍回执，扩展侧不吞则失败无痕），宿主回执不变、重试切换即事后校验 |
| `<trigger> → refresh skipped: models.json absent …` | debug | 护栏命中：配置源缺失，本次不刷新（引擎保留 spawn 期快照） |
| `model config rejected by the engine: <pi 原文>` | error | pi 拒绝了配置（含解析失败与 schema 非法的字段路径）。来源不限——`models.json`、`auth.json` 与目录投喂注入集都可能被拒，归因看 `getError()` 原文里的字段路径。**这是坏配置的唯一机器证据**——该形态下 `refresh()` 返回的 `errors` 为空，只有 `getError()` 有内容 |
| `refresh finished with errors (aborted=…, providers=N)` | error | 通用加固记录（网络 / 凭据 / 取消类；**不是**坏配置判据） |
| `catalog cache absent (<label>): <路径> — its providers fall to never-seen …` | debug | 目录缓存文件不存在（首装未开过设置页目录刷新的常态）：该 provider 按 never-seen 不注入 |
| `catalog cache corrupt/unreadable (<label>), overlay injection skipped: <路径>` | warn | 目录缓存损坏（JSON / 结构非法）或不可读（权限等），出现在工厂期或同步的注册对账拍：本次不注入新 provider。恢复 = 修复或删除该文件（下次设置页目录刷新会重写），下一次同步（会话加载或按需刷新）自动对账重建注入 |
| `catalog cache unreadable during refresh for <providerId>, keeping the current injection` | warn | 刷新拍缓存不可读：钩子返回 undefined，pi 保留当前注入；文件恢复可读后下一次同步自动恢复 |
| `catalog overlay model skipped: <providerId>/<modelId> is missing api or baseUrl …` | warn | 目录条目缺 `api` / `baseUrl` 且同 id 无内置模型可继承，被保守档滤掉；等下次目录刷新带来完整数据 |
| `registerProvider failed for <providerId>: <pi 原文>` | error | pi 对注册入参的结构校验失败：该 provider 保持 pi 内置行为，不阻断其他 provider 注入；按日志里的缓存路径修复目录数据源，下次目录刷新重写缓存后自动重试注册（重开会话同样重试） |
| `catalog overlay injected for <providerId>: N models …` | debug | 目录投喂注入成功（内置基线 ⊕ 缓存，state=fresh） |
| `catalog overlay not injected for <providerId>: state=expired/never-seen — falling back to pi's builtin behavior` | debug | 条目过期（含远端 404/501 否定信号）或从未见过：不注入，回落 pi 内置行为 |
| `catalog overlay revoked for <providerId>: state=… — returning the builtin baseline` | debug | 刷新拍条目转为非 fresh：钩子撤销注入，返回纯内置基线 |

常见问题：

- **切换新加的模型仍报 `Model not found`**：先确认模型定义确实写进了该会话所用的目录
  （`PI_CODING_AGENT_DIR` / taiji 数据目录）。写对了仍失败时，看 session JSONL 里有没有
  `model config rejected by the engine`（那是 pi 的原话，含字段路径）——有就按字段路径修配置；
  没有则看宿主 runtime 日志的 `switchModel self-heal` 三行（它记录是否发了刷新、通道是否可用、
  重试结果）。
- **日志出现 `Invalid models.json schema: - <字段路径>`**：配置文件里有 pi 不接受的内容
  （如模型缺 `id`、`baseUrl` 为空串）。按字段路径修正后保存，下一次模型切换（宿主会按需刷新）
  或重新加载会话即恢复。
- **模型列表里少了新加的 provider**：检查目录缓存的注册对账日志——损坏/不可读时本次不注入；
  修复或删除该缓存文件（设置页下次目录刷新会重写）后，下一次同步（会话加载或按需刷新）自动
  对账重建注入。
- **日志出现 `catalog cache unreadable during refresh ... keeping the current injection`**：
  已注入的保留在注册表里，文件恢复可读后下一次同步自动恢复。
- **新目录模型切不过去，日志有 `catalog overlay model skipped` 或 `registerProvider failed`**：
  目录数据不完整（条目缺 `api` / `baseUrl`）或 pi 结构校验失败——`skipped` 等下次设置页目录
  刷新带来完整数据；`registerProvider failed` 按日志里的缓存路径排查数据源，修复后下次目录刷新
  重写缓存即自动重试注册（重新加载会话同样重试）。

pi 行为锚点（刷新链语义 / 目录投喂 / R1 门）登记于 `docs/pi-semantics.json`（PS-49 / PS-71 / PS-88）。
