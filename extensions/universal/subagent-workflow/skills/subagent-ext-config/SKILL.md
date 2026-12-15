---
name: subagent-ext-config
description: "使用或排查 @zhushanwen/pi-subagent-workflow 的引擎路由与同步收集配置时加载。说明 config.json 三环境路径与动态推导方法、字段表（defaultEngine / engineDefaults；子代理并发上限已删除——不限制）、三层路由优先级、生效时机（新 session 生效）、probe 缓存语义、验证步骤与常见错误。触发词：subagent 引擎配置、切换 subagent 引擎、defaultEngine、zcode 派发、subagent 配置在哪、engine_not_found、engine_probe_failed、engine_config_unreadable、subagent-ext-config。"
---

# subagent-workflow 引擎路由配置指南

> @zhushanwen/pi-subagent-workflow：subagent 派发扩展。P4 起支持多引擎路由（pi / zcode），路由偏好来自 config.json + 调用点覆盖。本指南讲清配置位置、字段语义、生效时机与排查路径。

**重要前提**：配置在 pi 子进程启动与每次 `session_start` 时读取——**改完 config.json 后必须新建 session 才生效**，当前 session 内不重读。用户问「改了没生效」时先确认这一点，不要怀疑文件路径。

## 配置文件在哪（三环境）

config.json 位于 pi agent 目录下的 `subagents/config.json`，随环境不同：

| 环境 | 路径 |
|------|------|
| 独立 pi CLI | `~/.pi/agent/subagents/config.json` |
| taiji dev | `~/.taiji-dev/agent/subagents/config.json` |
| taiji prod | `~/.taiji/agent/subagents/config.json` |

**动态推导（推荐）**：agentDir 由 pi 核心 `getAgentDir()` 决定（读 `PI_CODING_AGENT_DIR`，默认 `~/.pi/agent`）；taiji 通过 `TAIJI_AGENT_DATA_DIR` 隔离数据目录。排查时先查这两个 env 变量组合出实际路径（`<agentDir>/subagents/config.json`），不要假设单一环境——写错环境的配置文件改了也不生效。

文件不存在（ENOENT，合法缺省）/ 字段缺失 → 回默认配置；**文件存在但读不出来（坏 JSON / 权限）** → 派发前显式拒绝 `engine_config_unreadable`（缺省引擎是未知量，不按内置缺省 pi 执行），修复或删除该文件后重试。旧版 `categories` / `fallback` / `yoloByDefault` 等字段读取时忽略（模型解析已退化为「主 agent model 优先」）。

## 字段表（sanitize 语义）

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `defaultEngine` | string | 缺省由路由层落 `'pi'` | 全局默认引擎。合法值 `'pi'` / `'zcode'`。坏值（非字符串/空串）**静默忽略**回缺省 pi，不报错——排查「改了 defaultEngine 却还在用 pi」时先检查 JSON 值合法性。指向未安装引擎时不回落：派发期报 `engine_not_found` |

示例（最小可用）：

```json
{
  "version": 1,
  "defaultEngine": "zcode"
}
```

## collectSync 节（同步收集）

`collectSync` 控制 subagent 同步收集（`collect:"sync"` 批通知）的默认模式与结果预算。整节缺失 = 不落键，消费方兜底默认（与 defaultEngine 同风格）；逐字段 sanitize——坏字段回该字段默认、好字段透传（部分覆盖合法）；非对象值（字符串/null 等）整节回默认。坏值不炸启动（与 defaultEngine 同判）。

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `collectSync.default` | string | `"async"` | start 未显式传 `collect` 参数时的缺省通知模式。合法值 `"async"` / `"sync"`，其它值回 `"async"`。工具调用显式传 `collect` 时覆盖本值 |
| `collectSync.perItemChars` | number | `4000` | sync 批通知单条目结果正文预算（字符）：超出截断，尾接 `session_read {"action":"result","session":"<id>"}` 指针行。正整数，坏值回默认 |
| `collectSync.totalChars` | number | `24000` | sync 批通知全批正文总量预算（字符）：Σ 超限时统一收紧每条目有效预算 `effectivePerItem = clamp(floor(totalChars/n), 200, perItemChars)`（n = 批成员数；折算低于 200 的条目退化为「头行 + 指针行」纯清单）。正整数，坏值回默认 |

示例：

```json
{
  "collectSync": { "default": "async", "perItemChars": 4000, "totalChars": 24000 }
}
```

**生效时机**：`default` 与 `defaultEngine` 同时机（新 session 生效）。两个预算值在批通知组装（flush）时从配置缓存读取（非派发时定格），但配置文件本身仍按「重要前提」规则缓存——因此改 collectSync 后的可靠生效方式与其它字段一致：**新建 session**。

## 三层路由优先级

一次 subagent 派发用哪个引擎，按以下顺序决定（高优先级覆盖低优先级）：

| 优先级 | 来源 |
|------|------|
| 1 | `subagent_start` 调用的 `engine` 字段（单次指定；`subagent_batch` 批量工具无此字段） |
| 2 | agent `.md` frontmatter 的 `engine` 字段 |
| 3 | config.json 的 `defaultEngine` |

三层（调用字段 / agent frontmatter / 全局缺省）任一指定了引擎，运行期就按该引擎执行——**不可用即结构化失败，不换目标**：probe 失败一律报 `engine_probe_failed`（含逐项 check 摘要与恢复指引），id 未注册报 `engine_not_found`；要换引擎只能由调用方显式指定——`subagent_start` 改传 `engine` 字段，`subagent_batch` 批量派发改 agent frontmatter 或 config `defaultEngine`。三层全缺时落内置缺省 `pi`（免探）。

## 生效时机与 probe 缓存

- **配置读取**：pi 子进程启动 + 每次 `session_start` 各读一次，session 内不重读。改配置 → 新建 session 生效。
- **probe 缓存**：引擎探针（zcode CLI 存在性/版本检查）成功或失败均缓存直返，**进程存活期内不重探**——CLI 刚装好 / 刚损坏都要新建 session 重置缓存才会重新探测。

## 验证步骤

改完配置后：

1. **新建 session**（必须——当前 session 不重读配置）。
2. 让主 agent 派一个 subagent（例：用 `subagent_batch` 工具发一个成员的简单批量 `{"tasks":[{"task":"<任务>"}]}`，或用 `subagent_start` 派单任务并直接传 `engine` 字段）。
3. taiji composer **任务托盘**（task tray）的 Subagents 面板看该项最左的引擎 icon（pi / zcode）——这是统一验证面。
4. journal 落点 `~/.taiji-dev/engines/<engineId>/` **仅适用非 pi 引擎**（zcode 分支建 journal）；pi 分支不建 journal，pi 任务以 icon 为验证面。

## 常见错误排查

| 症状 | 原因与处置 |
|------|------|
| `engine_not_found` | engine id 未注册（含 `defaultEngine` 指向已卸载引擎）。检查拼写，合法值仅 `pi` / `zcode`；不回落其它引擎 |
| `engine_probe_failed` | 引擎探针失败（CLI 缺失/版本不符）。引擎路由不换目标——修好引擎后重试；换引擎由调用方显式指定（`subagent_start` 改传 `engine` 字段，批量派发改 agent frontmatter 或 `defaultEngine`） |
| `engine_config_unreadable` | 全局 config.json 存在但读不出来（坏 JSON / 权限）——修复或删除该文件后重试（不按内置缺省 pi 执行） |
| zcode 任务传了引擎不支持的能力参数被预检拒绝（`engine_capability_unsupported`） | 预检以引擎 manifest 能力位为准：start 场景当前 zcode 仅拒 `maxTurns`（capabilities.maxTurns=false）；`fork` / `worktree` 对 zcode 放行（fork 借 conversation='cold' 通道族判定、worktree 借 sandbox='emulated' 判定）。`conversation` 显式参数已随 modeless 重构从 start schema 删除，传入被静默忽略、不存在拒绝。被拒时去掉对应参数重派，或改用 `engine: pi`（`subagent_start` 字段；批量派发改 agent frontmatter 或 `defaultEngine`）——预检在 record 创建前同步拒绝，可立即换引擎 |
| 改了 `defaultEngine` 没生效 | 两种可能：① 当前 session 不重读配置——新建 session；② 值非法被静默忽略回 pi——核对 JSON 值 |
| probe 结果与 CLI 实际状态不符 | 探针进程存活期内缓存——CLI 刚装好/刚损坏，需新建 session 重置缓存 |
