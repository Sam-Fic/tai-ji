---
name: artifact-ext-config
description: "使用或排查 @zhushanwen/pi-host-bridge（artifact 子开关）（四个 artifact_* deferred 工具：register / present / comments_list / comment_respond）时加载。含 select 通道挂起语义（无墙钟超时、不重试）、comment_respond 为 applying 态唯一出口、宿主检测（isTaijiGuiHost 不满足时的恢复动作）、artifacts 树与 manifest sidecar 布局、错误码与排障入口。触发词：artifact、artifact_register、artifact_present、artifact_comments_list、artifact_comment_respond、产物登记、产物展示、评论线程、applying、thread_not_found、ambiguous_thread、manifest_invalid、artifact 排障。"
---

# artifact 产物工具使用与排障指南

> @zhushanwen/pi-host-bridge（artifact 子开关）：artifact 工具面。四个 `artifact_*` 工具（全部 deferred，需先 `tool_search` 检索激活）：`artifact_register`（登记产物）、`artifact_present`（在 taiji 评审台展示）、`artifact_comments_list`（列出待响应评论线程）、`artifact_comment_respond`（响应评论线程）。

**本扩展无磁盘配置文件**——没有 `<agentDir>/config/artifact-ext-config.json`，行为不可经文件配置。它的「配置面」就是宿主注入的环境变量（见排障节）；不要去找或创建配置 JSON。

## 通道语义：select 挂起等待 runtime 应答

每个 `artifact_*` 调用的路径：工具 execute 把调用转译为 `ARTIFACT_MARKER` 的 `{action, params}` 嵌套载荷，经 `ctx.ui.select` **挂起**，由 taiji runtime 的 `ArtifactFeatureMessageHandler` 处理并回写 select value JSON。

关键行为（agent 必须知道的三点）：

1. **调用会挂起等待，不是即时返回**：应答要等 runtime 侧处理完才回来。这是设计内形态，不是卡死。
2. **无墙钟超时、不自动重试**：挂起不设时限（任务级正常路径不设限），任意晚的应答都会按 id 解挂。等待期间不要重试同一调用——重试会产生第二个挂起请求。
3. **`artifact_comment_respond` 是 `applying` 态的唯一自动出口**：`applying` 线程只有经 `verdict: 'adopted' | 'rejected'`（可带 `note`）响应才会迁走。`thread_id` 省略 = 当前会话唯一 applying 线程；0 个 → `thread_not_found`，多于 1 个 → `ambiguous_thread`（须显式传 `thread_id`，先 `artifact_comments_list` 取清单）。

## 宿主检测：非 taiji GUI 宿主前置拒绝

artifact 工具只在 taiji GUI 托管的 pi 里可用。前置门在 select 之前（`isTaijiGuiHost` 谓词：`TAIJI_AGENT_EXT_LOG === "1"` 且 `ctx.mode === "rpc"`），不满足时直接抛错、不进入 select：

```
<tool> requires the taiji GUI host (runtime marker channel unavailable)
```

成因两种：① 在独立 pi CLI / TUI 里跑（artifact 工具不可用，属正常拒绝——恢复动作：在 taiji 桌面应用的会话中使用，独立 pi 环境下产物以普通文件形式交付）；② env 泄漏或 mode 异常（在 taiji 里却报此错——检查 pi 进程 env 是否带 `TAIJI_AGENT_EXT_LOG=1`）。

## 错误闭环（失败可区分，按恢复动作处置）

工具报错分四类，全部 throw（isError 消息可见）：

| 错误形态 | 含义 | 处置 |
|---|---|---|
| `... params 不在契约形状内` | 参数形状不满足 `ARTIFACT_MARKER` 契约（如 providerId 不在词表、register 缺 path/kind） | 对照工具 parameters 修正参数；不要原样重发 |
| `cancelled or channel error` | 通道失败（取消 / 断连 / 非 string 回包） | 重试一次；连续失败转排障节查日志 |
| `non-JSON response from runtime` / `应答不是合法 JSON` | runtime 与 extension 版本错配 | 核对两侧同版本后重试 |
| `被拒绝 [<错误码>] <message> 恢复动作：<recover>` | 领域拒绝（runtime 返回的结构化错误） | 按消息里的恢复动作修正后重试 |

常见错误码（恢复动作随消息给出）：

| 错误码 | 含义 |
|---|---|
| `entry_out_of_scope` / `supporting_file_out_of_scope` | 路径越出本会话 artifacts 树（含 `..` 或树外绝对路径） |
| `not_found` | 产物文件不在 artifacts 树（先写文件再登记，核对大小写） |
| `manifest_invalid` | `kind` / `format` / `target` 不在合法取值词表（三张词表见下） |
| `artifact_store_unwritable` | 写 manifest sidecar 失败（检查目录写权限） |
| `artifact_not_found` | `present` 的产物不在清单（先 `artifact_register` 或核对 artifactId） |
| `ownership_mismatch` | `key.sessionId` 指向其它会话（省略或传当前会话 id） |
| `thread_not_found` / `ambiguous_thread` | `comment_respond` 线定位失败（先 `artifact_comments_list`，必要时显式传 `thread_id`） |
| `invalid_transition` | 线程状态不允许本次响应 |

`manifest_invalid` 的三张取值词表（闭集，权威源 = `@zhushanwen/extension-protocol` 的 `manifest.ts`，新增取值须改代码）：

| 字段 | 必填 | 合法取值 |
|---|---|---|
| `kind` | 是 | `html` / `deck` / `canvas-graph` / `plan-document` / `svg` / `markdown` / `image` |
| `format` | 否 | `html` / `markdown` / `svg` / `image` / `text` |
| `target` | 否 | `desktop` / `phone` / `tablet` |

`kind` 是渲染器语义键（宿主按它选渲染器），`format` 是内容格式，两者分表不可互串。`ArtifactKey.providerId` 同为闭集：`file` / `canvas-graph` / `plan-document`（不在词表报「params 不在契约形状内」，`manifest_invalid` 不适用）。

## 存储概览（只读理解用，agent 不直改目录结构）

产物按归属会话隔离，落在会话存储树域内：`<dataDir>/ext-sessions/<sessionId>/artifacts/`。

- 产物文件本体 = 该目录内的相对路径（`artifact_register` 的 `path` 即相对 artifacts 根的 POSIX 相对路径；本会话 artifacts 树内的绝对路径也接受，树外路径拒绝为 `entry_out_of_scope`）。
- 登记后写 manifest sidecar `<entry>.artifact.json`（`kind` / `format` / `target` / `title` / `supportingFiles`）。
- `artifact_present` 的 `artifactId` 对 file provider 可写相对 artifacts 根的 entry 简写，runtime 自动补 `<sessionId>/` 前缀；展示本身是 best-effort（广播 `artifact.present` 给 GUI），不落盘。
- 评论线程状态机 `open → applying → needs_review → resolved`；`applying` 表示用户已提交评论、正在等 agent 响应（`artifact_comments_list` 只返回 `pendingResponse` 为真的 applying 线程）。

`<dataDir>` 按环境：taiji dev = `~/.taiji-dev`，taiji prod = `~/.taiji`（`TAIJI_AGENT_DATA_DIR` 可隔离）。

## 排障入口：扩展日志

文件日志由 pi-extension-logger 双开关分级写 `<agentDir>/logs/pi-artifact-YYYY-MM-DD.log`：

| 开关 | 行为 |
|---|---|
| `TAIJI_AGENT_EXT_LOG=1` | INFO 档落盘（taiji 托管环境 runtime spawn pi 时恒注入）+ 7 天保留期清理 |
| `TAIJI_AGENT_DEBUG=1` | DEBUG 全量（两变量同时注入按更详细的生效） |
| 均未注入 | no-op——零磁盘、无日志文件（裸 pi 默认即此） |

**宿主要求**：`TAIJI_AGENT_EXT_LOG=1` 在 taiji 里由 runtime 统一注入，无需手配；裸 pi 独立用户要文件日志须自己 export（但 artifact 工具本身在裸 pi 下不可用，日志只有宿主门报错可看）。

`<agentDir>` 按环境（`PI_CODING_AGENT_DIR` 决定，taiji 隔离到 `<dataDir>/agent/`）：

| 环境 | 日志路径 | artifacts 树 |
|---|---|---|
| 独立 pi CLI | `~/.pi/agent/logs/` | 不可用（宿主门拒绝） |
| taiji dev | `~/.taiji-dev/agent/logs/` | `~/.taiji-dev/ext-sessions/<sessionId>/artifacts/` |
| taiji prod | `~/.taiji/agent/logs/` | `~/.taiji/ext-sessions/<sessionId>/artifacts/` |

排障顺序：先看工具 isError 消息里的错误码与恢复动作（多数问题到此为止）→ 需要通道级细节再读当日 `pi-artifact-*.log`（marker 调用失败带 action 名落日志）→ 产物疑义以 artifacts 树内文件与 manifest sidecar 为准核对。
